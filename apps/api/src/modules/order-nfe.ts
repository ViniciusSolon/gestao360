/**
 * Emissão da NF-e do pedido pelo emissor Focus NFe (migration 060).
 *
 *  1. POST /orders/:id/nfe — confere o que falta, monta a nota e envia (a SEFAZ responde em
 *     segundo plano). O pedido fica "em processamento" e os dados da nota travam.
 *  2. POST /orders/:id/nfe/refresh — consulta o emissor. Autorizada em produção: a nota é
 *     registrada e as parcelas entram em Receitas (como no registro manual). Autorizada em
 *     homologação: é nota de teste, sem valor fiscal — nada é lançado e dá para emitir de novo.
 *     Rejeitada: mostra o motivo da SEFAZ para corrigir e emitir de novo (nova referência).
 *  3. GET /orders/:id/nfe/danfe e /xml — baixa os arquivos pelo servidor (o token não sai daqui).
 *
 * Sem resposta do emissor ao enviar, o pedido continua em processamento: a consulta pela
 * referência diz se a nota chegou (assim nunca se emite duas vezes a mesma venda).
 */
import type { FastifyInstance } from 'fastify';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { focusErrorText, focusJson, safeFocusPath, type FocusEnv } from '../lib/focusnfe.js';
import { buildNfe, NfeDataError, nowSaoPaulo } from '../lib/nfe-payload.js';
import { guard, idParam, params } from './common.js';
import { FiscalNotConfigured, focusOf, loadFiscal, requireFiscalKey } from './fiscal.js';
import { detail, loadOrder, nfKeyDigitOk, registerIssued } from './order-detail.js';

const STATUS_PROCESSING = 'processando_autorizacao';

async function setEmission(c: Client, id: string, ref: string, status: 'processing' | 'error' | 'authorized', message: string | null, paths: { danfe?: string | null; xml?: string | null } = {}) {
  await c.query(
    `UPDATE orders SET nf_emission = $3, nf_message = $4, nf_danfe_path = coalesce($5, nf_danfe_path), nf_xml_path = coalesce($6, nf_xml_path), updated_at = now()
      WHERE id = $1 AND nf_ref = $2`,
    [id, ref, status, message, paths.danfe ?? null, paths.xml ?? null],
  );
}

/** Lê a resposta do emissor e grava no pedido (idempotente: só age se ainda está em processamento). */
async function applyResult(deps: Deps, a: TenantAuth, id: string, ref: string, env: FocusEnv, httpStatus: number, j: Record<string, any>, via: 'user' | 'webhook' = 'user') {
  return deps.db.withAuth(a, async (c) => {
    const o = await loadOrder(c, id, true);
    if (o.nf_ref !== ref || o.nf_emission !== 'processing') return;
    if (httpStatus === 404) {
      await setEmission(c, id, ref, 'error', 'A nota não chegou ao emissor. Confira os dados e emita de novo.');
      return;
    }
    const st = String(j.status ?? '');
    if (st === STATUS_PROCESSING || !st) return;
    if (st === 'autorizado') {
      const key = String(j.chave_nfe ?? '').replace(/\D/g, '');
      const number = Number(j.numero);
      const series = Number(j.serie);
      if (!/^[0-9]{44}$/.test(key) || !nfKeyDigitOk(key) || !(number >= 1) || !(series >= 0)) {
        await setEmission(c, id, ref, 'error', 'O emissor respondeu autorizado, mas sem uma chave de acesso válida. Consulte a nota no painel da Focus NFe.');
        return;
      }
      const paths = { danfe: safeFocusPath(j.caminho_danfe), xml: safeFocusPath(j.caminho_xml_nota_fiscal) };
      if (env === 'homologacao') {
        await setEmission(c, id, ref, 'authorized',
          `Nota de TESTE autorizada em homologação (nº ${number}, série ${series}) — sem valor fiscal. Nada foi lançado em Receitas; mude o emissor para produção para emitir a nota de verdade.`,
          paths);
        // conta do Lever: a primeira nota de teste autorizada libera a produção
        await c.query("UPDATE tenant_fiscal SET homolog_ok_at = coalesce(homolog_ok_at, now()) WHERE mode = 'platform'");
        await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'order.nfe_test_authorized', targetId: id, metadata: { number, series, via } });
        return;
      }
      // primeiro o andamento (com a nota ainda pendente), depois o registro, que trava tudo
      await setEmission(c, id, ref, 'authorized', null, paths);
      const d = await detail(c, a, id);
      const created = await registerIssued(c, a, o, d, { number, series, key, issuedOn: nowSaoPaulo().date });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'order.nfe_authorized', targetId: id,
        metadata: { number, series, receivables: created, via } });
      return;
    }
    const reason = focusErrorText(j);
    const msg = st === 'denegado' ? `Nota DENEGADA pela SEFAZ (o número foi usado e não pode ser reaproveitado). ${reason}`
      : st === 'cancelado' ? 'A nota consta como cancelada no emissor.'
      : `Nota rejeitada. ${reason}`;
    await setEmission(c, id, ref, 'error', msg.slice(0, 2000));
    await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'order.nfe_rejected', targetId: id, metadata: { status: st, status_sefaz: j.status_sefaz ?? null, via } });
  });
}

/**
 * Consulta a nota na Focus pela referência e grava o resultado. Usado pelo botão Atualizar e
 * pelo aviso automático da Focus (que só serve de gatilho: a verdade vem desta consulta).
 */
export async function consultNfe(deps: Deps, a: TenantAuth, id: string, via: 'user' | 'webhook' = 'user') {
  const key = requireFiscalKey(deps);
  const { o, fiscal } = await deps.db.withAuth(a, async (c) => {
    const o = await loadOrder(c, id);
    const fiscal = o.nf_emission === 'processing' ? await loadFiscal(c, key) : null;
    return { o, fiscal };
  });
  if (o.nf_emission !== 'processing') return;
  if (!fiscal) throw new FiscalNotConfigured();
  if (fiscal.mode === 'own' && fiscal.settings.environment !== o.nf_env) {
    throw unprocessable('A nota foi enviada em outro ambiente do emissor. Volte o emissor para o ambiente de envio para consultar.', 'fiscal_env_changed');
  }
  const token = fiscal.tokenFor(o.nf_env);
  if (!token) throw new FiscalNotConfigured('O emissor não tem o token do ambiente em que a nota foi enviada.');
  let res;
  try {
    res = await focusOf(deps).send({ env: o.nf_env, token, method: 'GET', path: `/v2/nfe/${o.nf_ref}` });
  } catch {
    throw unprocessable('Não foi possível falar com o emissor agora. Tente de novo em instantes.', 'fiscal_unreachable');
  }
  if (res.status < 500) await applyResult(deps, a, id, o.nf_ref, o.nf_env, res.status, focusJson(res), via);
}

export async function orderNfeRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.post('/orders/:id/nfe', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const key = requireFiscalKey(deps);
    const sent = await db.withAuth(a, async (c) => {
      const fiscal = await loadFiscal(c, key);
      if (!fiscal) throw new FiscalNotConfigured();
      const token = fiscal.tokenFor(fiscal.settings.environment);
      if (!token) throw new FiscalNotConfigured('Envie o certificado digital A1 em Fiscal › Emissor de NF-e antes de emitir.');
      if (fiscal.mode === 'platform' && fiscal.certValidUntil && new Date(fiscal.certValidUntil).getTime() <= Date.now()) {
        throw unprocessable('O certificado digital da empresa venceu. Envie o certificado renovado em Fiscal › Emissor de NF-e.', 'cert_expired');
      }
      const o = await loadOrder(c, id, true);
      if (o.nf_status === 'issued') throw conflict('Este pedido já tem nota registrada', 'already_issued');
      if (o.nf_emission === 'processing') throw conflict('A nota deste pedido já está em processamento no emissor', 'emission_processing');
      const d = await detail(c, a, id);
      if (d.pending.length) throw unprocessable(`Falta preencher para a nota: ${d.pending.map((p) => p.label).join('; ')}.`, 'pending_data');
      let payload: Record<string, unknown>;
      try {
        payload = buildNfe(fiscal.settings, {
          number: o.number, cfop: o.cfop, nf_model: o.nf_model, nf_purpose: o.nf_purpose, nf_presence: o.nf_presence, extra_info: o.extra_info,
          freight_cents: Number(o.freight_cents), total_cents: Number(o.total_cents),
        }, d.customer!, d.proposal.items, { mode: d.payment!.mode!, methodName: d.payment!.method?.name ?? null, installments: d.payment!.installments });
      } catch (e) {
        if (e instanceof NfeDataError) throw unprocessable(e.message, e.code);
        throw e;
      }
      const attempts = Number(o.nf_attempts) + 1;
      const ref = `lv-${id.replace(/-/g, '')}-${attempts}`;
      await c.query(
        `UPDATE orders SET nf_emission = 'processing', nf_env = $2, nf_ref = $3, nf_attempts = $4, nf_message = NULL, nf_sent_at = now(),
                nf_danfe_path = NULL, nf_xml_path = NULL, nf_sent_by = $5, updated_at = now() WHERE id = $1`,
        [id, fiscal.settings.environment, ref, attempts, a.userId],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'order.nfe_sent', targetId: id,
        metadata: { ref, environment: fiscal.settings.environment } });
      return { ref, env: fiscal.settings.environment, token, payload };
    });

    const focus = focusOf(deps);
    try {
      const res = await focus.send({ env: sent.env, token: sent.token, method: 'POST', path: `/v2/nfe?ref=${sent.ref}`, body: sent.payload });
      const j = focusJson(res);
      if (res.status >= 400 && res.status < 500) {
        await db.withAuth(a, (c) => setEmission(c, id, sent.ref, 'error', `O emissor recusou a nota. ${focusErrorText(j)}`.slice(0, 2000)));
      } else if (res.status < 300 && j.status && j.status !== STATUS_PROCESSING) {
        await applyResult(deps, a, id, sent.ref, sent.env, res.status, j);
      }
      // 5xx: fica em processamento; a consulta pela referência diz se chegou
    } catch {
      await db.withAuth(a, (c) => c.query("UPDATE orders SET nf_message = 'Sem resposta do emissor ao enviar. Clique em Atualizar para conferir se a nota chegou.' WHERE id = $1 AND nf_ref = $2", [id, sent.ref]));
    }
    return db.withAuth(a, (c) => detail(c, a, id));
  });

  app.post('/orders/:id/nfe/refresh', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    await consultNfe(deps, a, id);
    return db.withAuth(a, (c) => detail(c, a, id));
  });

  for (const kind of ['danfe', 'xml'] as const) {
    app.get(`/orders/:id/nfe/${kind}`, { preHandler: guard(deps) }, async (req, reply) => {
      const a = authOf(req);
      const { id } = params(idParam, req);
      const key = requireFiscalKey(deps);
      const { o, fiscal } = await db.withAuth(a, async (c) => ({ o: await loadOrder(c, id), fiscal: await loadFiscal(c, key) }));
      const path = kind === 'danfe' ? o.nf_danfe_path : o.nf_xml_path;
      if (!path || !o.nf_env) throw notFound('Arquivo da nota não disponível');
      const token = fiscal?.tokenFor(o.nf_env);
      if (!token) throw new FiscalNotConfigured();
      let res;
      try {
        res = await focusOf(deps).send({ env: o.nf_env, token, method: 'GET', path });
      } catch {
        throw unprocessable('Não foi possível baixar o arquivo do emissor agora.', 'fiscal_unreachable');
      }
      if (res.status !== 200) throw unprocessable('O emissor não entregou o arquivo da nota.', 'fiscal_file_unavailable');
      const name = `${o.nf_env === 'homologacao' ? 'TESTE-' : ''}NFe-pedido-${o.number}.${kind === 'danfe' ? 'pdf' : 'xml'}`;
      return reply
        .header('content-type', kind === 'danfe' ? 'application/pdf' : 'application/xml')
        .header('content-disposition', `attachment; filename="${name}"`)
        .header('cache-control', 'private, no-store')
        .send(res.body);
    });
  }
}
