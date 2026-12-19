import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import type { TenantAuth } from '../auth/guards.js';
import { atLeast, type Role } from '../auth/roles.js';
import { enqueue } from '../jobs/queue.js';
import { unprocessable } from '../lib/errors.js';
import { normalizeBrPhone } from '../lib/phone.js';
import { fill, varsFor } from '../messaging/render.js';
import { CHANNELS, moveLead, updateLead } from '../modules/leads.js';
import { setLeadTags } from '../modules/tags.js';
import { createActivity } from '../modules/activities.js';
import { ensureOutboundConversation, windowOpenSql } from '../modules/wa-numbers.js';
import {
  graphSchema, inWindow, nextNode, nextWindowStart, triggerOf,
  type Action, type FlowNode, type Graph, type Rule,
} from './graph.js';

/**
 * Motor das automações (migration 041). Roda no worker.
 *
 *  - automation.event: um evento (lead_events ou mensagem recebida) chegou e existe automação
 *    ligada para aquele tipo. Confere o filtro do gatilho e cria a execução (run). A execução é
 *    única por (automação, evento): o job repetido não cria outra.
 *  - automation.step: executa os blocos da execução, um por transação. Cada transação trava a
 *    execução, faz o bloco, grava o log e avança para o próximo bloco: se o worker cair no meio,
 *    nada fica pela metade e o bloco não roda duas vezes. Espera = job agendado para depois.
 *
 * As ações rodam com a sessão de quem salvou a automação por último (gerente ou acima, ainda
 * ativo) e reaproveitam as funções das telas (mover etapa, etiquetas, atividade, WhatsApp).
 * Laço: evento causado por uma automação carrega a execução de origem (app.automation_run);
 * a mesma automação não dispara de novo na mesma cadeia e a cadeia para em MAX_DEPTH.
 */
export const MAX_DEPTH = 3;
export const MAX_STEPS = 200;
const NODES_PER_JOB = 25;
const ACTIVE_TENANT = ['active', 'past_due', 'trialing'];

type Outcome = 'entered' | 'success' | 'alert' | 'canceled' | 'error';
interface RunRow { id: string; tenant_id: string; automation_id: string; lead_id: string; node_id: string | null; status: string; steps: number; depth: number; chain: string[]; context: any; wait_until: string | null }

async function log(c: Client, run: { tenant_id: string; automation_id: string; id: string; lead_id: string }, nodeId: string, outcome: Outcome, message?: string | null) {
  await c.query(
    `INSERT INTO automation_logs (tenant_id, automation_id, run_id, lead_id, node_id, outcome, message) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [run.tenant_id, run.automation_id, run.id, run.lead_id, nodeId, outcome, message ? message.slice(0, 500) : null],
  );
}

/**
 * Cria a execução de uma automação para um lead (gatilho, execução manual ou "iniciar outra
 * automação"). Devolve null se não deve rodar (laço, cadeia longa, fluxo sem próximo bloco ou
 * evento já usado).
 */
export async function startRun(
  c: Client,
  o: { tenantId: string; automationId: string; graph: Graph; leadId: string; sourceKey: string; context?: Record<string, unknown>; parent?: { id: string; automation_id: string; depth: number; chain: string[] } | null },
): Promise<string | null> {
  const depth = o.parent ? o.parent.depth + 1 : 0;
  const chain = o.parent ? [...o.parent.chain, o.parent.automation_id] : [];
  if (depth > MAX_DEPTH || chain.includes(o.automationId)) return null;
  const t = triggerOf(o.graph);
  const first = t ? nextNode(o.graph, t.id, 'next') : null;
  if (!t || !first) return null;
  const r = await c.query(
    `INSERT INTO automation_runs (tenant_id, automation_id, lead_id, source_key, node_id, depth, chain, context)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (automation_id, source_key) DO NOTHING RETURNING id, tenant_id, automation_id, lead_id`,
    [o.tenantId, o.automationId, o.leadId, o.sourceKey, first, depth, chain, JSON.stringify(o.context ?? {})],
  );
  const run = r.rows[0];
  if (!run) return null;
  await log(c, run, t.id, 'entered');
  await log(c, run, t.id, 'success', 'Gatilho disparado');
  await enqueue(c, { type: 'automation.step', tenantId: o.tenantId, payload: { tenantId: o.tenantId, runId: run.id }, dedupeKey: `auto-run:${run.id}:0` });
  return run.id;
}

/** O evento combina com o filtro do gatilho? */
async function triggerMatches(c: Client, t: Extract<FlowNode, { type: 'trigger' }>['data'], ev: { type: string; data: any; inboundCount?: number }) {
  switch (t.kind) {
    case 'stage_changed':
      return !t.stageIds?.length || t.stageIds.includes(ev.data?.to);
    case 'lead_won':
    case 'lead_lost': {
      const k = (await c.query('SELECT kind FROM pipeline_stages WHERE id = $1', [ev.data?.to])).rows[0]?.kind;
      return k === (t.kind === 'lead_won' ? 'won' : 'lost');
    }
    case 'tag_added':
    case 'tag_removed': {
      const changed: string[] = (t.kind === 'tag_added' ? ev.data?.added : ev.data?.removed) ?? [];
      if (!changed.length) return false;
      if (!t.tagIds?.length) return true;
      const names = (await c.query('SELECT name FROM tags WHERE id = ANY($1)', [t.tagIds])).rows.map((r) => r.name);
      return changed.some((n) => names.includes(n));
    }
    case 'message_received':
      return !t.firstOnly || ev.inboundCount === 1;
    default:
      return true;
  }
}

/** Job automation.event. */
export async function dispatchAutomationEvent(deps: Deps, p: { tenantId: string; source: 'lead' | 'wa'; id: number | string; parentRun?: string | null }) {
  await deps.db.withTenant(p.tenantId, async (c) => {
    let ev: { type: string; data: any; leadId: string | null; inboundCount?: number; context: Record<string, unknown> } | null = null;
    if (p.source === 'lead') {
      const r = (await c.query('SELECT type, lead_id, data FROM lead_events WHERE id = $1', [p.id])).rows[0];
      if (r) ev = { type: r.type, data: r.data, leadId: r.lead_id, context: {} };
    } else {
      const r = (await c.query(
        `SELECT m.conversation_id, w.lead_id,
                (SELECT count(*)::int FROM wa_messages x WHERE x.conversation_id = m.conversation_id AND x.direction = 'in' AND x.id <= m.id) AS n
           FROM wa_messages m JOIN wa_conversations w ON w.id = m.conversation_id WHERE m.id = $1 AND m.direction = 'in'`, [p.id])).rows[0];
      if (r) ev = { type: 'wa_in', data: {}, leadId: r.lead_id, inboundCount: r.n, context: { conversationId: r.conversation_id } };
    }
    if (!ev?.leadId) return;
    const autos = (await c.query('SELECT id, graph FROM automations WHERE enabled AND $1 = ANY(trigger_events) ORDER BY created_at', [ev.type])).rows;
    const parent = p.parentRun
      ? (await c.query('SELECT id, automation_id, depth, chain FROM automation_runs WHERE id = $1', [p.parentRun])).rows[0] ?? null
      : null;
    for (const a of autos) {
      const g = graphSchema.safeParse(a.graph);
      if (!g.success) continue;
      const t = triggerOf(g.data);
      if (!t || !(await triggerMatches(c, t.data, ev))) continue;
      await startRun(c, { tenantId: p.tenantId, automationId: a.id, graph: g.data, leadId: ev.leadId, sourceKey: `ev:${p.source}:${p.id}`, context: ev.context, parent });
    }
  }, undefined, 'owner');
}

/** Job automation.step: executa até NODES_PER_JOB blocos; espera agenda outro job. */
export async function automationStep(deps: Deps, p: { tenantId: string; runId: string }) {
  for (let i = 0; i < NODES_PER_JOB; i++) {
    const r = await oneNode(deps, p.tenantId, p.runId);
    if (r === 'stop') return;
  }
  await deps.db.withTenant(p.tenantId, async (c) => {
    const s = (await c.query(`SELECT steps FROM automation_runs WHERE id = $1 AND status = 'running'`, [p.runId])).rows[0];
    if (s) await enqueue(c, { type: 'automation.step', tenantId: p.tenantId, payload: p, dedupeKey: `auto-run:${p.runId}:${s.steps}` });
  }, undefined, 'owner');
}

function waitUntil(n: Extract<FlowNode, { type: 'wait' }>, now = new Date()): Date {
  const d = n.data;
  if (d.mode === 'delay') {
    const ms = { seconds: 1000, minutes: 60000, hours: 3600000, days: 86400000 }[d.unit];
    return new Date(now.getTime() + d.amount * ms);
  }
  if (d.mode === 'window') return nextWindowStart(d, now);
  return new Date(d.at);
}

async function oneNode(deps: Deps, tenantId: string, runId: string): Promise<'continue' | 'stop'> {
  // Quem executa: o último que salvou a automação (precisa continuar ativo e ser gerente+)
  const pre = (await deps.db.platform.query(
    `SELECT r.status, a.updated_by, u.role, u.active, u.name, u.email, t.status AS tenant_status, t.name AS tenant_name, t.trial_ends_at
       FROM automation_runs r JOIN automations a ON a.id = r.automation_id JOIN tenants t ON t.id = r.tenant_id
       LEFT JOIN users u ON u.id = a.updated_by
      WHERE r.id = $1 AND r.tenant_id = $2`, [runId, tenantId])).rows[0];
  if (!pre || !['running', 'waiting'].includes(pre.status)) return 'stop';
  const actorOk = !!pre.updated_by && pre.active && atLeast(pre.role as Role, 'manager');
  const actor: TenantAuth = {
    userId: pre.updated_by, tenantId, name: pre.name, email: pre.email, role: pre.role,
    tenantName: pre.tenant_name, tenantStatus: pre.tenant_status, trialEndsAt: pre.trial_ends_at,
  } as TenantAuth;

  return deps.db.withTenant(tenantId, async (c) => {
    await c.query(`SELECT set_config('app.automation_run', $1, true)`, [runId]);
    const run = (await c.query<RunRow>('SELECT * FROM automation_runs WHERE id = $1 FOR UPDATE', [runId])).rows[0];
    if (!run || !['running', 'waiting'].includes(run.status)) return 'stop';
    const finish = async (status: 'done' | 'failed' | 'canceled', error?: string) => {
      await c.query(`UPDATE automation_runs SET status = $2, error = $3, finished_at = now(), updated_at = now(), wait_until = NULL WHERE id = $1`,
        [run.id, status, error ? error.slice(0, 500) : null]);
      return 'stop' as const;
    };
    const auto = (await c.query('SELECT id, name, enabled, graph FROM automations WHERE id = $1', [run.automation_id])).rows[0];
    const here = run.node_id ?? 'fim';
    if (!auto?.enabled) {
      await log(c, run, here, 'canceled', 'Automação desligada');
      return finish('canceled', 'Automação desligada');
    }
    if (!ACTIVE_TENANT.includes(pre.tenant_status)) {
      await log(c, run, here, 'canceled', 'Conta suspensa ou cancelada');
      return finish('canceled', 'Conta suspensa ou cancelada');
    }
    if (!actorOk) {
      const m = 'Quem salvou a automação não está mais ativo como gerente. Abra e salve a automação de novo.';
      await log(c, run, here, 'error', m);
      return finish('failed', m);
    }
    const parsed = graphSchema.safeParse(auto.graph);
    const g = parsed.success ? parsed.data : null;
    const node = g?.nodes.find((n) => n.id === run.node_id);
    if (!g || !node) {
      await log(c, run, here, 'canceled', 'O bloco foi removido do fluxo');
      return finish('canceled', 'O bloco foi removido do fluxo');
    }
    if (run.steps >= MAX_STEPS) {
      await log(c, run, node.id, 'error', 'Limite de passos por execução atingido (possível laço no fluxo)');
      return finish('failed', 'Limite de passos por execução atingido');
    }
    const lead = (await c.query('SELECT * FROM leads WHERE id = $1', [run.lead_id])).rows[0];
    if (!lead) return finish('canceled', 'Lead removido');

    let handle: string;
    if (run.status === 'waiting') {
      if (run.wait_until && new Date(run.wait_until).getTime() > Date.now() + 500) return 'stop';
      await log(c, run, node.id, 'success', 'Espera concluída');
      handle = 'next';
    } else {
      await log(c, run, node.id, 'entered');
      if (node.type === 'wait') {
        const until = waitUntil(node);
        if (until.getTime() > Date.now() + 1000) {
          await c.query(`UPDATE automation_runs SET status = 'waiting', wait_until = $2, updated_at = now() WHERE id = $1`, [run.id, until]);
          await enqueue(c, { type: 'automation.step', tenantId, payload: { tenantId, runId }, dedupeKey: `auto-run:${run.id}:${run.steps}:w`, runAt: until });
          return 'stop';
        }
        await log(c, run, node.id, 'success', 'Sem espera (já está no horário)');
        handle = 'next';
      } else {
        await c.query('SAVEPOINT auto_node');
        try {
          const res = await execNode(c, actor, node, lead, run, auto.name);
          await c.query('RELEASE SAVEPOINT auto_node');
          await log(c, run, node.id, res.outcome, res.message);
          handle = res.handle;
        } catch (e) {
          await c.query('ROLLBACK TO SAVEPOINT auto_node');
          const msg = (e as Error).message || 'Erro ao executar o bloco';
          await log(c, run, node.id, 'error', msg);
          const errNext = nextNode(g, node.id, 'error');
          if (!errNext) return finish('failed', msg);
          handle = 'error';
        }
      }
    }
    const next = nextNode(g, node.id, handle);
    if (!next) return finish('done');
    await c.query(`UPDATE automation_runs SET node_id = $2, status = 'running', wait_until = NULL, steps = steps + 1, updated_at = now() WHERE id = $1`, [run.id, next]);
    return 'continue';
  }, actorOk ? pre.updated_by : undefined, actorOk ? pre.role : 'owner');
}

interface NodeResult { handle: string; outcome: Outcome; message?: string }

async function execNode(c: Client, a: TenantAuth, node: FlowNode, lead: any, run: RunRow, autoName: string): Promise<NodeResult> {
  switch (node.type) {
    case 'condition': {
      const results: boolean[] = [];
      for (const r of node.data.rules) results.push(await checkRule(c, r, lead));
      const ok = node.data.mode === 'any' ? results.some(Boolean) : results.every(Boolean);
      return { handle: ok ? 'yes' : 'no', outcome: 'success', message: ok ? 'Condição atendida' : 'Condição não atendida' };
    }
    case 'action': {
      const done: string[] = [];
      let alert = false;
      for (const act of node.data.actions) {
        const r = await runAction(c, a, act, lead, run, autoName);
        if (r.alert) alert = true;
        done.push(r.text);
        // as ações seguintes enxergam o lead já alterado
        Object.assign(lead, (await c.query('SELECT * FROM leads WHERE id = $1', [lead.id])).rows[0] ?? {});
      }
      return { handle: 'next', outcome: alert ? 'alert' : 'success', message: done.join(' · ') };
    }
    case 'message':
      return { handle: 'next', outcome: 'success', message: await queueWhatsApp(c, a, node.data, lead) };
    case 'random': {
      const total = node.data.branches.reduce((s, b) => s + b.weight, 0);
      let x = Math.random() * total;
      const pick = node.data.branches.find((b) => (x -= b.weight) < 0) ?? node.data.branches[node.data.branches.length - 1];
      return { handle: pick.id, outcome: 'success', message: `Caminho ${pick.label || pick.id}` };
    }
    default:
      return { handle: 'next', outcome: 'success' };
  }
}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

async function checkRule(c: Client, r: Rule, lead: any): Promise<boolean> {
  switch (r.type) {
    case 'has_tag':
    case 'not_has_tag': {
      const has = !!(await c.query('SELECT 1 FROM lead_tags WHERE lead_id = $1 AND tag_id = ANY($2) LIMIT 1', [lead.id, r.tagIds])).rowCount;
      return r.type === 'has_tag' ? has : !has;
    }
    case 'in_stage': return r.stageIds.includes(lead.stage_id);
    case 'status': return lead.status === r.status;
    case 'has_owner': return !!lead.owner_id === r.value;
    case 'owner_is': return !!lead.owner_id && r.userIds.includes(lead.owner_id);
    case 'time_window': return inWindow(r);
    case 'wa_window_open':
      return !!(await c.query(`SELECT 1 FROM wa_conversations w LEFT JOIN wa_numbers n ON n.id = w.number_id WHERE w.lead_id = $1 AND ${windowOpenSql('w', 'n')} LIMIT 1`, [lead.id])).rowCount;
    case 'has_conversation':
      return !!(await c.query(`SELECT 1 FROM wa_conversations WHERE lead_id = $1 AND status = 'open' LIMIT 1`, [lead.id])).rowCount;
    case 'field': {
      const raw = r.field === 'value' ? Number(lead.value_cents) / 100 : lead[r.field];
      const v = norm(raw);
      const want = norm(r.value);
      const num = (s: unknown) => Number(String(s ?? '').replace(/\./g, '').replace(',', '.'));
      switch (r.op) {
        case 'equals': return v === want;
        case 'contains': return !!want && v.includes(want);
        case 'any_of': return want.split(',').map((x) => x.trim()).filter(Boolean).some((x) => v.includes(x));
        case 'has_value': return r.field === 'value' ? Number(raw) > 0 : v !== '';
        case 'empty': return r.field === 'value' ? !(Number(raw) > 0) : v === '';
        case 'gt': return Number(raw) > num(r.value);
        case 'lt': return Number(raw) < num(r.value);
        case 'between': return Number(raw) >= num(r.value) && Number(raw) <= num(r.value2);
      }
    }
  }
  return false;
}

async function activeUser(c: Client, id: string) {
  return (await c.query('SELECT id, name FROM users WHERE id = $1 AND active', [id])).rows[0] ?? null;
}

async function runAction(c: Client, a: TenantAuth, act: Action, lead: any, run: RunRow, autoName: string): Promise<{ text: string; alert?: boolean }> {
  switch (act.type) {
    case 'add_tags':
    case 'remove_tags': {
      const cur = (await c.query('SELECT tag_id FROM lead_tags WHERE lead_id = $1', [lead.id])).rows.map((r) => r.tag_id as string);
      const next = act.type === 'add_tags' ? [...new Set([...cur, ...act.tagIds])] : cur.filter((t) => !act.tagIds.includes(t));
      await setLeadTags(c, a, lead.id, next);
      return { text: act.type === 'add_tags' ? 'Etiquetas adicionadas' : 'Etiquetas removidas' };
    }
    case 'move_stage': {
      const st = (await c.query('SELECT kind, name FROM pipeline_stages WHERE id = $1', [act.stageId])).rows[0];
      if (!st) throw unprocessable('A etapa escolhida não existe mais');
      await moveLead(c, a, lead.id, act.stageId, st.kind === 'lost' ? act.lostReason || `Automação: ${autoName}`.slice(0, 300) : null);
      return { text: `Movido para ${st.name}` };
    }
    case 'assign_owner': {
      const u = await activeUser(c, act.userId);
      if (!u) throw unprocessable('O usuário escolhido não está ativo');
      await updateLead(c, a, lead.id, { ownerId: u.id });
      return { text: `Responsável: ${u.name}` };
    }
    case 'distribute': {
      const u = (await c.query(
        `SELECT u.id, u.name FROM users u LEFT JOIN leads l ON l.owner_id = u.id AND l.status = 'open'
          WHERE u.id = ANY($1) AND u.active GROUP BY u.id ORDER BY count(l.id), min(u.created_at), u.id LIMIT 1`, [act.userIds])).rows[0];
      if (!u) return { text: 'Nenhum dos atendentes está ativo', alert: true };
      await updateLead(c, a, lead.id, { ownerId: u.id });
      return { text: `Distribuído para ${u.name}` };
    }
    case 'remove_owner':
      await updateLead(c, a, lead.id, { ownerId: null });
      return { text: 'Responsável removido' };
    case 'create_activity': {
      const assignee = act.assignTo === 'owner' ? (lead.owner_id ?? a.userId) : act.assignTo;
      if (!(await activeUser(c, assignee))) throw unprocessable('O responsável pela atividade não está ativo');
      await createActivity(c, a, {
        leadId: lead.id, type: act.activityType, title: act.title, notes: act.notes ?? null,
        dueAt: act.dueInHours !== undefined ? new Date(Date.now() + act.dueInHours * 3600000).toISOString() : null,
        assignedTo: assignee,
      });
      return { text: `Atividade criada: ${act.title}` };
    }
    case 'add_note':
      await createActivity(c, a, { leadId: lead.id, type: 'note', title: act.text.slice(0, 200), notes: act.text, assignedTo: lead.owner_id ?? a.userId });
      return { text: 'Nota adicionada' };
    case 'set_field': {
      if (act.field === 'value') {
        const cents = Math.round(Number(act.value.replace(/\./g, '').replace(',', '.')) * 100);
        if (!Number.isFinite(cents) || cents < 0) throw unprocessable('Valor inválido');
        await updateLead(c, a, lead.id, { valueCents: cents });
      } else if (act.field === 'channel') {
        if (!(CHANNELS as readonly string[]).includes(act.value)) throw unprocessable('Origem inválida');
        await updateLead(c, a, lead.id, { channel: act.value as any });
      } else {
        await updateLead(c, a, lead.id, { [act.field]: act.value || null });
      }
      return { text: 'Campo atualizado' };
    }
    case 'start_automation': {
      const t = (await c.query('SELECT id, graph, enabled FROM automations WHERE id = $1', [act.automationId])).rows[0];
      if (!t?.enabled) return { text: 'A automação a iniciar está desligada', alert: true };
      const g = graphSchema.safeParse(t.graph);
      if (!g.success) throw unprocessable('A automação a iniciar tem um fluxo inválido');
      const id = await startRun(c, { tenantId: a.tenantId, automationId: t.id, graph: g.data, leadId: lead.id, sourceKey: `run:${run.id}:${run.steps}`, parent: run });
      return id ? { text: 'Outra automação iniciada' } : { text: 'Não iniciou (laço ou cadeia de automações longa demais)', alert: true };
    }
  }
}

async function queueWhatsApp(c: Client, a: TenantAuth, d: Extract<FlowNode, { type: 'message' }>['data'], lead: any): Promise<string> {
  const phone = normalizeBrPhone(lead.phone);
  if (!phone) throw unprocessable('O lead não tem um celular válido');
  const conv = await ensureOutboundConversation(c, a, { phone, name: String(lead.name), leadId: lead.id, assignee: lead.owner_id ?? null });
  if (!conv) throw unprocessable('A conversa de WhatsApp deste contato não está disponível');
  const v = varsFor(lead);
  const isText = d.mode === 'text';
  if (isText && !d.text?.trim()) throw unprocessable('Mensagem sem texto');
  if (!isText && !d.template) throw unprocessable('Escolha o modelo da mensagem');
  if (isText && !conv.window_open) throw unprocessable('Fora da janela de 24 h: só dá para enviar um modelo aprovado');
  const params = (d.params ?? []).map((x) => fill(x, v).slice(0, 1024));
  const body = isText ? fill(d.text!, v).slice(0, 4096) : (params.length ? params.join(' · ').slice(0, 4096) : null);
  const msg = (await c.query(
    `INSERT INTO wa_messages (tenant_id, conversation_id, direction, type, body, template, status, sent_by)
     VALUES ($1, $2, 'out', $3, $4, $5, 'sending', NULL) RETURNING id, created_at`,
    [a.tenantId, conv.id, isText ? 'text' : 'template', body, isText ? null : d.template])).rows[0];
  await c.query(`UPDATE wa_conversations SET last_outbound_at = $2, last_message_at = $2, last_message_preview = $3 WHERE id = $1`,
    [conv.id, msg.created_at, (body ?? `Modelo: ${d.template}`).slice(0, 200)]);
  await enqueue(c, { type: 'leverai.whatsapp', tenantId: a.tenantId, payload: { messageId: String(msg.id), params, language: d.language }, dedupeKey: `auto-wa:${msg.id}` });
  return 'Mensagem na fila de envio';
}
