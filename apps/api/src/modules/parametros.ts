/**
 * Configurações › Parâmetros (migration 072).
 *
 *  - Parâmetros gerais da empresa (tenant_params): o que antes era fixo no código. Quem não mexeu
 *    fica com o padrão. Todos leem; proprietário e admin alteram.
 *  - Excluir opções das listas (conta, forma de pagamento, centro, categoria financeira e
 *    categoria de produto) criadas errado: sem uso, some; em uso, passa tudo para outra.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { atLeast } from '../auth/roles.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { canSetCredit } from './credit.js';
import { guard, idParam, params } from './common.js';

export const DEFAULT_LOST_REASONS = [
  'Preço alto', 'Comprou do concorrente', 'Sem orçamento no momento', 'Prazo de entrega',
  'Condição de pagamento', 'Produto não atende', 'Cliente não respondeu', 'Desistiu ou adiou a compra',
];

const uniqueList = (max: number, item: z.ZodString) => z.array(item).min(1, 'Deixe ao menos um item').max(max)
  .refine((xs) => new Set(xs.map((x) => x.toLocaleLowerCase('pt-BR'))).size === xs.length, 'Há itens repetidos');

export const paramsSchema = z.object({
  conciliacao: z.object({
    /** sugere um movimento do mesmo valor até N dias de diferença */
    movementDays: z.number().int().min(0).max(30),
    /** sugere um título em aberto do mesmo valor até N dias do vencimento */
    titleDays: z.number().int().min(0).max(90),
    /** "Conciliar sugestões sem dúvida": até N dias */
    autoDays: z.number().int().min(0).max(10),
  }).strict(),
  extrato: z.object({
    /** período ao abrir: mês atual, últimos 30 dias ou próximos 30 dias */
    period: z.enum(['month', 'last30', 'next30']),
  }).strict(),
  fluxo: z.object({
    horizon: z.union([z.literal(30), z.literal(60), z.literal(90)]),
    scenario: z.enum(['confirmed', 'all']),
  }).strict(),
  vendas: z.object({
    /** motivos de perda na janela de Perdido/Recusada ("Outro" sempre aparece) */
    lostReasons: uniqueList(30, z.string().trim().min(1).max(60).refine((s) => s.toLowerCase() !== 'outro', '"Outro" já aparece sempre')),
  }).strict(),
}).strict();
export type Params = z.infer<typeof paramsSchema>;

export const DEFAULT_PARAMS: Params = {
  conciliacao: { movementDays: 5, titleDays: 15, autoDays: 3 },
  extrato: { period: 'month' },
  fluxo: { horizon: 30, scenario: 'confirmed' },
  vendas: { lostReasons: DEFAULT_LOST_REASONS },
};

/** Parâmetros da empresa: o gravado por cima do padrão, seção por seção (o que não valer, fica o padrão). */
export async function loadParams(c: Client): Promise<Params> {
  const stored = (await c.query<{ data: Record<string, unknown> }>('SELECT data FROM tenant_params')).rows[0]?.data ?? {};
  const out = structuredClone(DEFAULT_PARAMS) as Record<string, unknown>;
  for (const k of Object.keys(DEFAULT_PARAMS) as (keyof Params)[]) {
    const merged = { ...(DEFAULT_PARAMS[k] as object), ...((stored[k] as object) ?? {}) };
    const ok = paramsSchema.shape[k].safeParse(merged);
    if (ok.success) out[k] = ok.data;
  }
  return out as Params;
}

const USAGE_LABEL: Record<string, [string, string]> = {
  receivables: ['receita', 'receitas'], payables: ['despesa', 'despesas'], payments: ['baixa', 'baixas'],
  cash_entries: ['lançamento avulso', 'lançamentos avulsos'], proposals: ['proposta ou pedido', 'propostas e pedidos'],
  transfers: ['transferência', 'transferências'], bank_lines: ['linha de extrato do banco', 'linhas de extrato do banco'],
  products: ['produto', 'produtos'],
};
const usageLabel = (what: string, n: number) => (USAGE_LABEL[what] ?? [what, what])[n === 1 ? 0 : 1];

function deleteError(e: unknown, what: 'option' | 'category'): never {
  const code = (e as { code?: string }).code;
  const msg = (e as Error).message;
  if (code === 'P0002') throw notFound(what === 'option' ? 'Opção não encontrada' : 'Categoria não encontrada');
  if (code === '42501') {
    throw forbidden(msg === 'sem permissão do financeiro'
      ? 'Essa opção já está em lançamentos. Trocar em lançamentos feitos pede a permissão do financeiro (Organização › Gestão de acesso).'
      : 'Só gerente, administrador ou proprietário exclui opções.');
  }
  if (code === '23503') throw conflict('Está em uso: escolha para qual opção passar o que a usa.', 'in_use');
  if (code === '22023') throw unprocessable('Escolha outra opção ativa da mesma lista para ficar no lugar', 'replacement_invalid');
  if (code === '55000' && msg === 'última opção da lista') throw conflict('É a última opção ativa da lista: cadastre outra antes de excluir.', 'last_option');
  if (code === '55000' && msg === 'conta com movimento próprio') {
    throw conflict('Conta com saldo inicial, transferência ou extrato do banco não pode ser excluída: desative para ela sumir das listas.', 'account_has_history');
  }
  if (code === '55000') throw conflict('Há pedido com nota emitida usando essa opção', 'locked');
  throw e;
}

export async function parametrosRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/params', { preHandler: guard(deps) }, async (req) => {
    const a = authOf(req);
    return db.withAuth(a, async (c) => ({ canEdit: atLeast(a.role, 'admin'), params: await loadParams(c), defaults: DEFAULT_PARAMS }));
  });

  /** Altera uma ou mais seções (cada seção inteira). */
  app.put('/params', { preHandler: guard(deps, 'admin') }, async (req) => {
    const a = authOf(req);
    const b = paramsSchema.partial().parse(req.body);
    const keys = Object.keys(b);
    if (!keys.length) throw unprocessable('Nada para alterar', 'empty');
    return db.withAuth(a, async (c) => {
      await c.query(
        `INSERT INTO tenant_params (tenant_id, data, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id) DO UPDATE SET data = tenant_params.data || EXCLUDED.data, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, JSON.stringify(b), a.userId],
      );
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'params.updated', metadata: { sections: keys } });
      return { params: await loadParams(c) };
    });
  });

  // ------------------------------------------------------------ excluir opções das listas
  app.get('/finance/options/:id/uso', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const o = (await c.query('SELECT id, kind, name, opening_cents FROM fin_options WHERE id = $1', [id])).rows[0];
      if (!o) throw notFound('Opção não encontrada');
      const items = (await c.query<{ what: string; n: string }>('SELECT what, n FROM fin_option_usage($1)', [id])).rows
        .map((r) => ({ what: r.what, label: usageLabel(r.what, Number(r.n)), n: Number(r.n) }));
      const blocked = o.kind === 'account' && (o.opening_cents !== null || items.some((x) => x.what === 'transfers' || x.what === 'bank_lines'));
      return { id, kind: o.kind, name: o.name, items, inUse: items.length > 0, blocked, canReplace: await canSetCredit(c) };
    });
  });

  app.delete('/finance/options/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const q = z.object({ replaceWith: z.string().uuid().optional() }).parse(req.query);
    return db.withAuth(a, async (c) => {
      const o = (await c.query('SELECT kind, name FROM fin_options WHERE id = $1', [id])).rows[0];
      await c.query('SAVEPOINT opt_del');
      await c.query('SELECT fin_option_delete($1, $2)', [id, q.replaceWith ?? null])
        .catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT opt_del'); deleteError(e, 'option'); });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'finance.option_deleted', targetId: id,
        metadata: { kind: o?.kind, name: o?.name, replaceWith: q.replaceWith ?? null } });
      return { ok: true };
    });
  });

  app.get('/gestao/product-categories/:id/uso', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const cat = (await c.query('SELECT id, name FROM product_categories WHERE id = $1', [id])).rows[0];
      if (!cat) throw notFound('Categoria não encontrada');
      const n = Number((await c.query('SELECT count(*) AS n FROM products WHERE category_id = $1', [id])).rows[0].n);
      return { id, name: cat.name, items: n ? [{ what: 'products', label: usageLabel('products', n), n }] : [], inUse: n > 0, blocked: false, canReplace: true };
    });
  });

  app.delete('/gestao/product-categories/:id', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const q = z.object({ replaceWith: z.string().uuid().optional(), clear: z.enum(['1']).optional() }).parse(req.query);
    return db.withAuth(a, async (c) => {
      const cat = (await c.query('SELECT name FROM product_categories WHERE id = $1', [id])).rows[0];
      await c.query('SAVEPOINT cat_del');
      await c.query('SELECT product_category_delete($1, $2, $3)', [id, q.replaceWith ?? null, q.clear === '1'])
        .catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT cat_del'); deleteError(e, 'category'); });
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'products.category_deleted', targetId: id,
        metadata: { name: cat?.name, replaceWith: q.replaceWith ?? null, clear: q.clear === '1' } });
      return { ok: true };
    });
  });
}
