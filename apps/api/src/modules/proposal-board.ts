/**
 * Funil com propostas (migration 050).
 *
 * Até a "etapa da proposta" o card do funil é o LEAD; dali em diante (inclusive Ganho) o card
 * é a PROPOSTA (proposals.stage_id). Perdido aceita os dois (lead perdido sem proposta).
 *
 *  - proposta marcada como enviada, por qualquer caminho, ganha card na etapa da proposta;
 *  - arrastar o card para Ganho aceita a proposta (vira pedido); para Perdido, recusa;
 *  - o lead acompanha os cards: vai para a etapa mais avançada das propostas abertas; se todas
 *    forem recusadas, fica perdido; se alguma foi aceita, fica ganho (e não volta).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { guard, idParam, optionalText, params } from './common.js';
import { loadVisibleLead, moveLead } from './leads.js';
import { createOrderForProposal } from './orders.js';
import { orderStockCheck } from './stock-levels.js';

interface StageRow { id: string; pipeline_id: string; name: string; kind: 'open' | 'won' | 'lost'; position: number; requires_proposal: boolean }

/** Busca proposta visível ao usuário (vendedor: só as que ele é responsável, de leads dele). */
export async function loadVisibleProposal(c: Client, a: TenantAuth, id: string, forUpdate = false) {
  const p = (await c.query(`SELECT * FROM proposals WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id])).rows[0];
  if (!p) throw notFound('Proposta não encontrada');
  if (!atLeast(a.role, 'manager') && p.owner_id !== a.userId) throw notFound('Proposta não encontrada');
  await loadVisibleLead(c, a, p.lead_id).catch(() => {
    throw notFound('Proposta não encontrada');
  });
  return p;
}

async function stagesOfPipeline(c: Client, pipelineId: string): Promise<StageRow[]> {
  return (await c.query(
    `SELECT id, pipeline_id, name, kind, position, requires_proposal FROM pipeline_stages WHERE pipeline_id = $1 ORDER BY position, created_at`,
    [pipelineId],
  )).rows;
}

/** Etapas do funil em que o lead está. */
async function leadPipelineStages(c: Client, leadId: string) {
  const r = (await c.query(`SELECT s.pipeline_id FROM leads l JOIN pipeline_stages s ON s.id = l.stage_id WHERE l.id = $1`, [leadId])).rows[0];
  return r ? stagesOfPipeline(c, r.pipeline_id) : [];
}

/** Da etapa da proposta para frente (abertas) e Ganho: ali o card é a proposta. */
export function inProposalZone(stages: StageRow[], stage: StageRow) {
  const ps = stages.find((s) => s.requires_proposal);
  if (!ps) return false;
  return stage.kind === 'won' || (stage.kind === 'open' && stage.position >= ps.position);
}

/** Efeitos de aceitar: lead ganho (no Ganho do funil dele), valor, histórico, Carteira e pedido. */
export async function acceptEffects(c: Client, a: TenantAuth, p: any) {
  // Trava o lead: duas vendas do mesmo lead aceitas juntas somam certo (cada uma espera a outra)
  await c.query('SELECT id FROM leads WHERE id = $1 FOR UPDATE', [p.lead_id]);
  const won = (
    await c.query(
      `SELECT w.id, w.name, l.stage_id AS from_stage FROM leads l JOIN pipeline_stages cur ON cur.id = l.stage_id
         JOIN pipeline_stages w ON w.pipeline_id = cur.pipeline_id AND w.kind = 'won'
        WHERE l.id = $1 ORDER BY w.position LIMIT 1`,
      [p.lead_id],
    )
  ).rows[0];
  // O lead pode ter mais de uma venda (migration 051): o valor do lead é a soma das propostas aceitas
  await c.query(
    `UPDATE leads SET status = 'won', stage_id = coalesce($2, stage_id), closed_at = now(), updated_at = now(),
            value_cents = (SELECT coalesce(sum(total_cents), 0) FROM proposals WHERE lead_id = $1 AND status = 'accepted')
      WHERE id = $1`,
    [p.lead_id, won?.id ?? null],
  );
  // Mudou de etapa: as automações "Lead ganho" / "Mudou de etapa" também disparam no aceite
  if (won && won.from_stage !== won.id) {
    await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1, $2, $3, 'stage_changed', $4)`, [
      a.tenantId, p.lead_id, a.userId, JSON.stringify({ from: won.from_stage, to: won.id, stageName: won.name }),
    ]);
  }
  await c.query(`INSERT INTO lead_events (tenant_id, lead_id, user_id, type, data) VALUES ($1,$2,$3,'proposal_accepted',$4)`, [
    a.tenantId, p.lead_id, a.userId, JSON.stringify({ proposalId: p.id, number: p.number }),
  ]);
  // Carteira: a proposta aceita vira compra do cliente (cria o cliente na carteira de quem vendeu)
  await c.query('SELECT carteira_register_sale($1)', [p.id]);
  // Pedido: toda proposta aceita vira um pedido (Lever Gestão → Pedidos)
  await createOrderForProposal(c, a, p.id);
  // Estoque: o pedido pode já comprometer (SC); com "bloquear", sem disponível não aceita
  const order = (await c.query('SELECT id FROM orders WHERE proposal_id = $1', [p.id])).rows[0];
  if (order) await orderStockCheck(c, a, order.id);
}

/**
 * Põe o card da proposta no lugar certo depois que a situação dela mudou
 * (enviada → etapa da proposta, se ainda não tem card; aceita → Ganho; recusada → Perdido)
 * e leva o lead junto. Funil sem etapa da proposta: nada muda (comportamento antigo).
 */
export async function placeProposal(c: Client, a: TenantAuth, proposalId: string, lostReason?: string | null) {
  const p = (await c.query('SELECT id, lead_id, status, stage_id, number FROM proposals WHERE id = $1', [proposalId])).rows[0];
  if (!p) return;
  const stages = await leadPipelineStages(c, p.lead_id);
  if (!stages.some((s) => s.requires_proposal)) return;
  let target: string | undefined = p.stage_id ?? undefined;
  if (p.status === 'sent' && !p.stage_id) target = stages.find((s) => s.requires_proposal)?.id;
  if (p.status === 'accepted') target = stages.find((s) => s.kind === 'won')?.id ?? target;
  if (p.status === 'rejected') target = stages.find((s) => s.kind === 'lost')?.id ?? target;
  if (p.status === 'draft') target = undefined;
  if ((target ?? null) !== (p.stage_id ?? null)) await c.query('UPDATE proposals SET stage_id = $2 WHERE id = $1', [p.id, target ?? null]);
  await syncLead(c, a, p.lead_id, lostReason ?? (p.status === 'rejected' ? `Proposta nº ${p.number} recusada` : null));
}

/** O lead acompanha os cards das propostas dele. */
export async function syncLead(c: Client, a: TenantAuth, leadId: string, lostReason?: string | null) {
  const cards = (await c.query(
    `SELECT p.status, s.id AS stage_id, s.position, s.kind FROM proposals p JOIN pipeline_stages s ON s.id = p.stage_id WHERE p.lead_id = $1`,
    [leadId],
  )).rows;
  if (!cards.length || cards.some((x) => x.status === 'accepted')) return; // aceita: o lead já está ganho
  const lead = (await c.query('SELECT stage_id, status FROM leads WHERE id = $1', [leadId])).rows[0];
  if (!lead) return;
  const open = cards.filter((x) => x.status === 'sent' && x.kind === 'open').sort((x, y) => y.position - x.position);
  let target: string | undefined;
  if (open.length) target = open[0].stage_id;
  else if (cards.every((x) => x.status === 'rejected')) {
    target = (await c.query(
      `SELECT x.id FROM pipeline_stages x JOIN pipeline_stages cur ON cur.pipeline_id = x.pipeline_id
        WHERE cur.id = $1 AND x.kind = 'lost' ORDER BY x.position LIMIT 1`, [lead.stage_id],
    )).rows[0]?.id;
  }
  if (target && target !== lead.stage_id) await moveLead(c, a, leadId, target, lostReason || 'Proposta recusada');
}

const moveBody = z.object({ stageId: z.string().uuid(), lostReason: optionalText(300) });
const boardQuery = z.object({ pipelineId: z.string().uuid() });
const BOARD_MAX = 2000;

export async function proposalBoardRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Cards de proposta de um funil (o vendedor vê só os dele). */
  app.get('/proposals/board', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { pipelineId } = boardQuery.parse(req.query);
    const mine = !atLeast(a.role, 'manager');
    return db.withAuth(a, async (c) =>
      (await c.query(
        `SELECT p.id, p.number, p.status, p.lost_reason, p.total_cents, p.stage_id, p.sent_at, p.decided_at, p.valid_until, p.temperature, p.created_at, p.stage_entered_at,
                p.lead_id, l.name AS lead_name, l.company, l.cnpj, l.phone, u.name AS owner_name
           FROM proposals p
           JOIN pipeline_stages s ON s.id = p.stage_id AND s.pipeline_id = $1
           JOIN leads l ON l.id = p.lead_id
           LEFT JOIN users u ON u.id = p.owner_id
          WHERE ($2::uuid IS NULL OR (p.owner_id = $2 AND l.owner_id = $2))
          ORDER BY coalesce(p.decided_at, p.sent_at, p.created_at) DESC
          LIMIT ${BOARD_MAX}`,
        [pipelineId, mine ? a.userId : null],
      )).rows,
    );
  });

  /**
   * Arrastar o card da proposta (ou vincular uma proposta ao lead, no popup):
   *  - etapa aberta da etapa da proposta para frente: card vai para lá (rascunho vira enviada);
   *  - Ganho: aceita (vira pedido); Perdido: recusa (motivo vai para o lead, se ele ficar perdido);
   *  - antes da etapa da proposta: não pode (ali o card é o lead).
   */
  app.post('/proposals/:id/stage', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = moveBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const p = await loadVisibleProposal(c, a, id, true);
      const stages = await leadPipelineStages(c, p.lead_id);
      const stage = stages.find((s) => s.id === b.stageId);
      if (!stage) throw unprocessable('Etapa inválida para o funil deste lead', 'invalid_stage');
      if (!stages.some((s) => s.requires_proposal)) throw unprocessable('Este funil não tem etapa da proposta', 'no_proposal_stage');
      if (stage.kind !== 'lost' && !inProposalZone(stages, stage)) {
        throw unprocessable('Antes da etapa da proposta o card é o lead; a proposta não volta para lá', 'before_proposal_stage');
      }
      if (p.stage_id === stage.id) return p;
      if (p.status === 'accepted' || (p.status === 'rejected' && stage.kind !== 'lost')) {
        throw conflict(`A proposta nº ${p.number} já foi ${p.status === 'accepted' ? 'aceita' : 'recusada'}`, 'proposal_decided');
      }
      let row: any;
      if (stage.kind === 'won') {
        row = (await c.query(
          `UPDATE proposals SET status = 'accepted', decided_at = now(), sent_at = coalesce(sent_at, now()), stage_id = $2 WHERE id = $1 RETURNING *`,
          [id, stage.id],
        )).rows[0];
        await acceptEffects(c, a, row);
      } else if (stage.kind === 'lost') {
        if (!b.lostReason) throw unprocessable('Informe o motivo da perda', 'lost_reason_required');
        row = (await c.query(
          `UPDATE proposals SET status = 'rejected', decided_at = coalesce(decided_at, now()), stage_id = $2, lost_reason = $3 WHERE id = $1 RETURNING *`,
          [id, stage.id, b.lostReason],
        )).rows[0];
        await syncLead(c, a, p.lead_id, b.lostReason);
      } else {
        row = (await c.query(
          `UPDATE proposals SET status = 'sent', sent_at = coalesce(sent_at, now()), stage_id = $2 WHERE id = $1 RETURNING *`,
          [id, stage.id],
        )).rows[0];
        await syncLead(c, a, p.lead_id);
      }
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'proposal.stage_changed', targetType: 'proposal', targetId: id, ip: req.ip, metadata: { stage: stage.name, status: row.status } });
      const { share_token: _t, ...rest } = row;
      return rest;
    });
  });
}
