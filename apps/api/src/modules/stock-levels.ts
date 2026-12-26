/**
 * Indicadores de estoque (migration 063): EA, SC, ED, EM e necessidade (NP/NC), com tudo
 * personalizável pelo administrador em stock_settings.
 *
 *   EA = soma do livro de movimentos       SC = pedidos aceitos sem nota, a partir da fase escolhida
 *   ED = EA − SC                           EM = mínimo do produto
 *   necessidade = máx(0, EM − ED): NP (produção própria) ou NC (terceiros: compra)
 *
 * Quem não tem a permissão "ver saldos" enxerga só o disponível (ED).
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { guard, idParam, params } from './common.js';

// (sem importar de stock.ts: ele importa este arquivo)
const MAX_QTY = 1_000_000_000;
const round3 = (v: number) => Math.round(v * 1000) / 1000;

export const INDICATORS = ['ea', 'sc', 'ed', 'em', 'np', 'nc'] as const;
export type Indicator = (typeof INDICATORS)[number];
export const DEFAULT_LABELS: Record<Indicator, string> = { ea: 'EA', sc: 'SC', ed: 'ED', em: 'EM', np: 'NP', nc: 'NC' };
export const INDICATOR_NAMES: Record<Indicator, string> = {
  ea: 'Estoque atual', sc: 'Saldo comprometido', ed: 'Estoque disponível', em: 'Estoque mínimo',
  np: 'Necessidade de produção', nc: 'Necessidade de compra',
};
export type Oversell = 'none' | 'warn' | 'block';
export type StockPerm = 'view' | 'move' | 'min' | 'alert';

export interface StockSettings {
  labels: Record<Indicator, string>;
  hidden: Indicator[];
  commitStageId: string | null;
  oversell: Oversell;
  minAlert: boolean;
  perm: Record<StockPerm, string[] | null>;
}

export async function loadStockSettings(c: Client): Promise<StockSettings> {
  const r = (await c.query('SELECT * FROM stock_settings')).rows[0];
  const raw = (r?.labels ?? {}) as { hidden?: unknown } & Record<string, unknown>;
  const labels = { ...DEFAULT_LABELS };
  for (const k of INDICATORS) if (typeof raw[k] === 'string' && raw[k]) labels[k] = raw[k] as string;
  const hidden = Array.isArray(raw.hidden) ? INDICATORS.filter((k) => (raw.hidden as unknown[]).includes(k) && k !== 'ed') : [];
  return {
    labels, hidden,
    commitStageId: r?.commit_stage_id ?? null,
    oversell: r?.oversell ?? 'warn',
    minAlert: r?.min_alert ?? true,
    perm: { view: r?.perm_view ?? null, move: r?.perm_move ?? null, min: r?.perm_min ?? null, alert: r?.perm_alert ?? null },
  };
}

/** O que a pessoa logada pode fazer no estoque (a mesma regra que o banco aplica). */
export async function stockPerms(c: Client) {
  const r = (await c.query(`SELECT stock_can('view') AS view, stock_can('move') AS move, stock_can('min') AS min`)).rows[0];
  return { view: !!r.view, move: !!r.move, min: !!r.min };
}

export async function requireStock(c: Client, p: 'view' | 'move' | 'min', msg: string) {
  if (!(await c.query('SELECT stock_can($1) AS ok', [p])).rows[0].ok) throw forbidden(msg);
}

/** SQL do comprometido (SC) por produto, para juntar nas consultas: `LEFT JOIN (...) cm ON cm.product_id = p.id`. */
export const committedSql = 'SELECT product_id, qty FROM stock_committed(NULL::uuid[])';

export interface Level { ea: number; sc: number; ed: number; em: number | null; need: number; needKind: 'np' | 'nc' }

export const levelOf = (ea: number, sc: number, em: number | null, production: string | null): Level => {
  const ed = round3(ea - sc);
  return { ea: round3(ea), sc: round3(sc), ed, em, need: em === null ? 0 : Math.max(0, round3(em - ed)), needKind: production === 'third' ? 'nc' : 'np' };
};

/** Indicadores dos produtos (só os que controlam estoque). excludeOrder: o próprio pedido não conta no SC. */
export async function stockLevels(c: Client, ids: string[], excludeOrder: string | null = null): Promise<Map<string, Level>> {
  const out = new Map<string, Level>();
  if (!ids.length) return out;
  const rows = (await c.query(
    `SELECT p.id, p.min_stock::float8 AS em, p.production_type,
            coalesce((SELECT sum(m.quantity) FROM stock_movements m WHERE m.product_id = p.id), 0)::float8 AS ea,
            coalesce(cm.qty, 0)::float8 AS sc
       FROM products p LEFT JOIN stock_committed($1::uuid[], $2::uuid) cm ON cm.product_id = p.id
      WHERE p.id = ANY($1::uuid[]) AND p.inventoriable AND p.product_type <> 'service'`, [ids, excludeOrder],
  )).rows;
  for (const r of rows) out.set(r.id, levelOf(r.ea, r.sc, r.em, r.production_type));
  return out;
}

/** Linha de produto com os indicadores, cortada para quem só pode ver o disponível. */
export function levelFields(l: Level | undefined, canView: boolean) {
  if (!l) return { ed: null };
  return canView ? { ea: l.ea, sc: l.sc, ed: l.ed, em: l.em, need: l.need, need_kind: l.needKind } : { ed: l.ed };
}

/**
 * Avisa quem cuida do estoque quando o produto passou a ficar abaixo do mínimo (o disponível
 * caiu, ou o mínimo subiu). Enquanto continua abaixo, não repete. Uma notificação por produto e pessoa.
 */
export async function alertBelowMin(c: Client, a: TenantAuth, before: Map<string, Level>, after: Map<string, Level>) {
  const crossed = [...after].filter(([id, l]) => {
    const b = before.get(id);
    const below = (x: Level) => x.em !== null && x.em > 0 && x.ed < x.em;
    return below(l) && (!b || !below(b));
  });
  if (!crossed.length) return 0;
  const st = await loadStockSettings(c);
  if (!st.minAlert) return 0;
  const to = (await c.query(
    `SELECT u.id FROM users u WHERE u.active AND (
        ($1::uuid[] IS NULL AND u.role IN ('owner', 'admin', 'manager')) OR u.profile_id = ANY($1::uuid[]))`, [st.perm.alert],
  )).rows.map((r) => r.id as string);
  if (!to.length) return 0;
  const names = new Map((await c.query('SELECT id, name, unit FROM products WHERE id = ANY($1::uuid[])', [crossed.map(([id]) => id)])).rows
    .map((r) => [r.id, r] as const));
  const fmt = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
  const L = st.labels;
  for (const [id, l] of crossed) {
    const p = names.get(id);
    if (!p) continue;
    const un = p.unit ? ` ${p.unit}` : '';
    const title = `Estoque abaixo do mínimo: ${p.name}`.slice(0, 200);
    const body = `${L.ed} (disponível) ${fmt(l.ed)}${un} · ${L.em} (mínimo) ${fmt(l.em!)}${un} · `
      + `${L[l.needKind]} (${l.needKind === 'np' ? 'produzir' : 'comprar'}) ${fmt(l.need)}${un}. `
      + `${L.ea} (atual) ${fmt(l.ea)}${un}, ${L.sc} (comprometido) ${fmt(l.sc)}${un}.`;
    for (const u of to) {
      await c.query('INSERT INTO notifications (tenant_id, user_id, title, body) VALUES ($1, $2, $3, $4)', [a.tenantId, u, title, body]);
    }
  }
  return crossed.length;
}

/** Produtos de estoque do pedido, com a quantidade de cada um. */
async function orderItems(c: Client, orderId: string) {
  return (await c.query(
    `SELECT pi.product_id, pr.name, pr.unit, sum(pi.quantity)::float8 AS q
       FROM orders o JOIN proposal_items pi ON pi.proposal_id = o.proposal_id
       JOIN products pr ON pr.id = pi.product_id AND pr.inventoriable AND pr.product_type <> 'service'
      WHERE o.id = $1 GROUP BY pi.product_id, pr.name, pr.unit`, [orderId],
  )).rows as { product_id: string; name: string; unit: string | null; q: number }[];
}

/**
 * O pedido passou a comprometer estoque (proposta aceita, ou pedido chegou na fase escolhida):
 * com "bloquear", recusa se algum produto não tem disponível; e avisa quem cuida do mínimo.
 * Chame depois de gravar a mudança, dentro da mesma transação (o erro desfaz tudo).
 */
export async function orderStockCheck(c: Client, a: TenantAuth, orderId: string, wasCommitting = false) {
  if (wasCommitting) return;
  if (!(await c.query('SELECT order_commits_stock($1) AS ok', [orderId])).rows[0].ok) return;
  const items = await orderItems(c, orderId);
  if (!items.length) return;
  const ids = items.map((i) => i.product_id);
  const before = await stockLevels(c, ids, orderId);
  const st = await loadStockSettings(c);
  if (st.oversell === 'block') {
    const short = items.filter((i) => (before.get(i.product_id)?.ed ?? 0) < i.q - 1e-9);
    if (short.length) {
      const fmt = (v: number) => v.toLocaleString('pt-BR', { maximumFractionDigits: 3 });
      const list = short.slice(0, 5).map((i) => `${i.name} (pedido ${fmt(i.q)}, disponível ${fmt(Math.max(0, before.get(i.product_id)?.ed ?? 0))})`).join('; ');
      throw unprocessable(`Estoque disponível insuficiente: ${list}${short.length > 5 ? ` e mais ${short.length - 5}` : ''}.`, 'insufficient_stock');
    }
  }
  await alertBelowMin(c, a, before, await stockLevels(c, ids));
}

export const orderCommits = async (c: Client, orderId: string) =>
  !!(await c.query('SELECT order_commits_stock($1) AS ok', [orderId])).rows[0]?.ok;

// ---------------------------------------------------------------------------------------------

const sigla = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{1,4}$/, 'Sigla com 1 a 4 letras ou números');
const permList = z.array(z.string().uuid()).max(100).nullable();
const settingsBody = z.object({
  labels: z.object(Object.fromEntries(INDICATORS.map((k) => [k, sigla])) as Record<Indicator, typeof sigla>).partial().strict(),
  hidden: z.array(z.enum(INDICATORS)).max(INDICATORS.length),
  commitStageId: z.string().uuid().nullable(),
  oversell: z.enum(['none', 'warn', 'block']),
  minAlert: z.boolean(),
  perm: z.object({ view: permList, move: permList, min: permList, alert: permList }).partial().strict(),
}).partial().strict();

const minBody = z.object({
  minStock: z.number().finite().min(0).max(MAX_QTY)
    .refine((v) => Math.abs(Math.round(v * 1000) - v * 1000) < 1e-6, 'Até 3 casas decimais').nullable(),
}).strict();

export async function stockLevelRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  /** Configuração (siglas, regra de venda...) e o que a pessoa pode. Administrador recebe também os perfis. */
  app.get('/stock/settings', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => {
      const st = await loadStockSettings(c);
      const admin = a.role === 'owner' || a.role === 'admin';
      return {
        names: INDICATOR_NAMES,
        labels: st.labels, hidden: st.hidden, oversell: st.oversell,
        can: { ...(await stockPerms(c)), configure: admin },
        ...(admin ? {
          commitStageId: st.commitStageId, minAlert: st.minAlert, perm: st.perm,
          stages: (await c.query('SELECT id, name FROM order_stages ORDER BY position, created_at')).rows,
          profiles: (await c.query(
            `SELECT p.id, p.name, p.role, (SELECT count(*)::int FROM users u WHERE u.profile_id = p.id AND u.active) AS users
               FROM user_profiles p ORDER BY p.name`,
          )).rows,
        } : {}),
      };
    });
  });

  app.put('/stock/settings', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const b = settingsBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const cur = await loadStockSettings(c);
      const labels = { ...cur.labels, ...(b.labels ?? {}) };
      const used = new Set<string>();
      for (const k of INDICATORS) {
        if (used.has(labels[k])) throw unprocessable(`A sigla ${labels[k]} está repetida`, 'duplicate_label');
        used.add(labels[k]);
      }
      const commitStageId = b.commitStageId === undefined ? cur.commitStageId : b.commitStageId;
      if (commitStageId && !(await c.query('SELECT 1 FROM order_stages WHERE id = $1', [commitStageId])).rowCount) {
        throw unprocessable('Fase do pedido inválida', 'invalid_stage');
      }
      const perm = { ...cur.perm };
      for (const k of ['view', 'move', 'min', 'alert'] as const) {
        const v = b.perm?.[k];
        if (v === undefined) continue;
        const ids = v === null ? null : [...new Set(v)];
        if (ids?.length && (await c.query('SELECT id FROM user_profiles WHERE id = ANY($1::uuid[])', [ids])).rowCount !== ids.length) {
          throw unprocessable('Perfil inválido', 'invalid_profile');
        }
        perm[k] = ids;
      }
      const hidden = b.hidden ? [...new Set(b.hidden)].filter((k) => k !== 'ed') : cur.hidden;
      const oversell = b.oversell ?? cur.oversell;
      const minAlert = b.minAlert ?? cur.minAlert;
      await c.query(
        `INSERT INTO stock_settings (tenant_id, labels, commit_stage_id, oversell, min_alert, perm_view, perm_move, perm_min, perm_alert, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (tenant_id) DO UPDATE SET labels = EXCLUDED.labels, commit_stage_id = EXCLUDED.commit_stage_id,
           oversell = EXCLUDED.oversell, min_alert = EXCLUDED.min_alert, perm_view = EXCLUDED.perm_view, perm_move = EXCLUDED.perm_move,
           perm_min = EXCLUDED.perm_min, perm_alert = EXCLUDED.perm_alert, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, JSON.stringify({ ...labels, hidden }), commitStageId, oversell, minAlert, perm.view, perm.move, perm.min, perm.alert, a.userId],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'stock.settings_updated', metadata: b });
      return { ok: true };
    });
  });

  /** Disponível (ED) dos produtos, para a proposta e o pedido. proposalId: o próprio pedido não conta. */
  app.get('/stock/availability', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const q = z.object({ ids: z.string().max(40_000), proposalId: z.string().uuid().optional() }).parse(req.query);
    const ids = [...new Set(q.ids.split(',').map((s) => s.trim()).filter(Boolean))];
    if (ids.length > 500 || ids.some((s) => !z.string().uuid().safeParse(s).success)) throw unprocessable('Produtos inválidos', 'invalid_ids');
    return db.withAuth(a, async (c) => {
      const order = q.proposalId ? (await c.query('SELECT id FROM orders WHERE proposal_id = $1', [q.proposalId])).rows[0]?.id ?? null : null;
      const st = await loadStockSettings(c);
      const lv = await stockLevels(c, ids, order);
      return { oversell: st.oversell, label: st.labels.ed, items: Object.fromEntries([...lv].map(([id, l]) => [id, l.ed])) };
    });
  });

  /** Pedidos que comprometem o produto (o detalhe do SC). */
  app.get('/gestao/products/:id/commitments', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      await requireStock(c, 'view', 'Sem permissão para ver os saldos de estoque');
      const rows = (await c.query('SELECT * FROM stock_commitments($1)', [id])).rows;
      return rows.map((r) => ({ ...r, qty: round3(Number(r.qty)) }));
    });
  });

  /** Estoque mínimo (EM) do produto. */
  app.put('/gestao/products/:id/min-stock', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const { minStock } = minBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      await requireStock(c, 'min', 'Sem permissão para definir o estoque mínimo');
      const p = (await c.query('SELECT min_stock::float8 AS em FROM products WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!p) throw notFound('Produto não encontrado');
      const before = await stockLevels(c, [id]);
      await c.query('UPDATE products SET min_stock = $2, updated_at = now() WHERE id = $1', [id, minStock]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'stock.min_set', targetId: id, metadata: { from: p.em, to: minStock } });
      const after = await stockLevels(c, [id]);
      await alertBelowMin(c, a, before, after);
      return levelFields(after.get(id), (await stockPerms(c)).view);
    });
  });
}
