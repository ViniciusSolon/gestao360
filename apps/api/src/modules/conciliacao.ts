/**
 * Lever Gestão › Financeiro › Conciliação bancária (OFX, migration 069).
 *
 *  - Importar: o arquivo OFX do internet banking vira linhas da conta escolhida. Importar o mesmo
 *    período de novo não duplica (o banco identifica cada transação: FITID).
 *  - Conciliar: cada linha do banco casa com um movimento do sistema da mesma conta e do mesmo
 *    valor: baixa de receita/despesa, lançamento avulso ou perna de transferência. O sistema sugere
 *    o mais provável (mesmo valor, data mais próxima); sem movimento, dá para baixar um título em
 *    aberto, lançar um avulso (tarifa, rendimento) ou registrar a transferência, já conciliando.
 *  - Ignorar: linha que não vira movimento (ex.: aplicação automática que volta no mesmo dia).
 *  - Saldo: o saldo do banco no arquivo × o saldo da conta no sistema na mesma data.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf } from '../auth/guards.js';
import { conflict, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { addDays, todaySP } from '../lib/carteira.js';
import { decodeOfx, OfxError, parseOfx } from '../lib/ofx.js';
import { accountBalances, movementsSql, PAY, Params, REC } from '../lib/fin-filtros.js';
import { fromDb, mustBeFinance, seedOptions } from './finance.js';
import { canSetCredit } from './credit.js';
import { guard, idParam, optionalText, params } from './common.js';
import { loadParams } from './parametros.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data no formato AAAA-MM-DD')
  .refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), 'Data inválida');
const MKINDS = ['receivable_payment', 'payable_payment', 'cash_entry', 'transfer'] as const;
type MKind = (typeof MKINDS)[number];
const MAX_FILE = 4 * 1024 * 1024;
const MAX_LINES = 20_000;
/*
 * Prazos (Configurações › Parâmetros › conciliação; padrão 5/15/3): sugestão com mesmo valor até
 * N dias de diferença (movimento) ou do vencimento (título); "Conciliar sugestões" só casa o que
 * não tem dúvida (um candidato só) até N dias.
 */

const fileBody = z.object({
  fileName: z.string().trim().min(1).max(200),
  // conteúdo do arquivo em base64 (o OFX pode vir em Windows-1252)
  content: z.string().min(1).max(Math.ceil(MAX_FILE / 3) * 4 + 4),
});
const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

function readFile(content: string) {
  const buf = Buffer.from(content, 'base64');
  if (!buf.length) throw unprocessable('Arquivo vazio', 'ofx_invalid');
  if (buf.length > MAX_FILE) throw unprocessable('Arquivo maior que 4 MB. Exporte um período menor.', 'ofx_too_big');
  try {
    const st = parseOfx(decodeOfx(buf));
    if (!st.lines.length) throw new OfxError('O extrato não tem transações no período.');
    if (st.lines.length > MAX_LINES) throw new OfxError(`O extrato tem mais de ${MAX_LINES.toLocaleString('pt-BR')} transações. Exporte um período menor.`);
    if (st.currency && st.currency.toUpperCase() !== 'BRL') throw new OfxError(`Extrato em ${st.currency}: só contas em reais.`);
    return st;
  } catch (e) {
    if (e instanceof OfxError) throw unprocessable(e.message, 'ofx_invalid');
    throw e;
  }
}

interface Mov { d: string; signed: number; mkind: MKind; mid: string; src: string; ref: string; description: string | null; party: string | null }
interface OpenTitle { kind: 'receitas' | 'despesas'; id: string; due: string; signed: number; description: string | null; party: string | null; document: string | null; installment: string | null; accountId: string | null }
interface Line { id: string; posted_on: string; amount_cents: number; description: string; doc: string | null; status: string; match_kind: MKind | null; match_id: string | null; ignore_note: string | null; matched_at: string | null; matched_by_name: string | null }

/** Movimentos da conta ainda não conciliados (data entre from e to). */
async function openMovements(c: Client, accountId: string, from: string, to: string): Promise<Mov[]> {
  const p = new Params();
  const acc = p.add(accountId);
  const sql = `SELECT m.d::text AS d, CASE m.dir WHEN 'in' THEN m.v ELSE -m.v END::text AS signed, m.mkind, m.mid, m.src, m.ref, m.description, m.party
                 FROM (${movementsSql(p, { accounts: [accountId] }, { from, to }, { allTransfers: true })}) m
                WHERE m.acc = ${acc}::uuid AND NOT EXISTS (
                  SELECT 1 FROM bank_lines bl WHERE bl.status = 'matched' AND bl.match_kind = m.mkind AND bl.match_id = m.mid AND bl.account_id = m.acc)
                ORDER BY m.d`;
  return (await c.query<Mov & { signed: string }>(sql, p.values)).rows.map((r) => ({ ...r, signed: Number(r.signed) }));
}

/** Títulos em aberto que podem cair nessa conta (a do título ou sem conta), vencendo entre from e to. */
async function openTitles(c: Client, accountId: string, from: string, to: string): Promise<OpenTitle[]> {
  const p = new Params();
  const acc = p.add(accountId); const f = p.add(from); const t2 = p.add(to);
  const where = (K: typeof REC | typeof PAY) => `t.status = 'open' AND t.amount_cents > t.paid_cents AND t.due_date BETWEEN ${f}::date AND ${t2}::date
    AND (${K.account} = ${acc}::uuid OR ${K.account} IS NULL)`;
  return (await c.query(
    `SELECT 'receitas' AS kind, t.id, t.due_date::text AS due, (t.amount_cents - t.paid_cents)::text AS signed, ${REC.description} AS description,
            cu.name AS party, t.document, CASE WHEN t.installments > 1 THEN t.number || '/' || t.installments END AS installment, ${REC.account} AS "accountId"
       FROM ${REC.from} LEFT JOIN customers cu ON cu.id = t.customer_id WHERE ${where(REC)}
     UNION ALL
     SELECT 'despesas', t.id, t.due_date::text, (-(t.amount_cents - t.paid_cents))::text, ${PAY.description}, su.name, t.document,
            CASE WHEN t.installments > 1 THEN t.number || '/' || t.installments END, ${PAY.account}
       FROM ${PAY.from} LEFT JOIN suppliers su ON su.id = t.supplier_id WHERE ${where(PAY)}
      ORDER BY 3`,
    p.values,
  )).rows.map((r) => ({ ...r, signed: Number(r.signed) }));
}

/** Descrição dos movimentos já conciliados (para mostrar com o que cada linha casou). */
async function describe(c: Client, refs: { kind: MKind; id: string; accountId: string }[]) {
  const out = new Map<string, { date: string; description: string; party: string | null; src: string }>();
  const ids = (k: MKind) => refs.filter((r) => r.kind === k).map((r) => r.id);
  const add = (k: MKind, rows: { id: string; date: string; description: string | null; party: string | null }[], src: string) =>
    rows.forEach((r) => out.set(`${k}:${r.id}`, { date: r.date, description: r.description ?? '—', party: r.party, src }));
  if (ids('receivable_payment').length) add('receivable_payment', (await c.query(
    `SELECT pp.id, pp.paid_on::text AS date, ${REC.description} AS description, cu.name AS party FROM receivable_payments pp
       JOIN ${REC.from} ON t.id = pp.receivable_id LEFT JOIN customers cu ON cu.id = t.customer_id WHERE pp.id = ANY($1::uuid[])`, [ids('receivable_payment')])).rows, 'receivable');
  if (ids('payable_payment').length) add('payable_payment', (await c.query(
    `SELECT pp.id, pp.paid_on::text AS date, t.description, su.name AS party FROM payable_payments pp
       JOIN payables t ON t.id = pp.payable_id LEFT JOIN suppliers su ON su.id = t.supplier_id WHERE pp.id = ANY($1::uuid[])`, [ids('payable_payment')])).rows, 'payable');
  if (ids('cash_entry').length) add('cash_entry', (await c.query(
    `SELECT id, entry_date::text AS date, description, NULL AS party FROM cash_entries WHERE id = ANY($1::uuid[])`, [ids('cash_entry')])).rows, 'cash');
  if (ids('transfer').length) add('transfer', (await c.query(
    `SELECT x.id, x.transfer_date::text AS date, 'Transferência ' || fa.name || ' → ' || ta.name AS description, NULL AS party
       FROM fin_transfers x JOIN fin_options fa ON fa.id = x.from_account_id JOIN fin_options ta ON ta.id = x.to_account_id WHERE x.id = ANY($1::uuid[])`, [ids('transfer')])).rows, 'transfer');
  return out;
}

/**
 * Sugestão para cada linha pendente: primeiro um movimento de mesmo valor com a data mais próxima
 * (até 5 dias); sem ele, um título em aberto do mesmo valor perto do vencimento (até 15 dias).
 * Cada movimento/título sugerido uma vez só.
 */
function suggest(lines: Line[], movs: Mov[], titles: OpenTitle[], SUGGEST_DAYS: number, TITLE_DAYS: number) {
  const usedM = new Set<string>(); const usedT = new Set<string>();
  const out = new Map<string, { type: 'movement'; mkind: MKind; mid: string; date: string; description: string | null; party: string | null; src: string; days: number }
    | { type: 'title'; kind: 'receitas' | 'despesas'; id: string; date: string; description: string | null; party: string | null; document: string | null; installment: string | null; days: number }>();
  for (const l of lines) {
    const m = movs.filter((x) => x.signed === l.amount_cents && !usedM.has(`${x.mkind}:${x.mid}`) && Math.abs(dayDiff(x.d, l.posted_on)) <= SUGGEST_DAYS)
      .sort((x, y) => Math.abs(dayDiff(x.d, l.posted_on)) - Math.abs(dayDiff(y.d, l.posted_on)))[0];
    if (m) {
      usedM.add(`${m.mkind}:${m.mid}`);
      out.set(l.id, { type: 'movement', mkind: m.mkind, mid: m.mid, date: m.d, description: m.description, party: m.party, src: m.src, days: Math.abs(dayDiff(m.d, l.posted_on)) });
      continue;
    }
    const t = titles.filter((x) => x.signed === l.amount_cents && !usedT.has(x.id) && Math.abs(dayDiff(x.due, l.posted_on)) <= TITLE_DAYS)
      .sort((x, y) => Math.abs(dayDiff(x.due, l.posted_on)) - Math.abs(dayDiff(y.due, l.posted_on)))[0];
    if (t) {
      usedT.add(t.id);
      out.set(l.id, { type: 'title', kind: t.kind, id: t.id, date: t.due, description: t.description, party: t.party, document: t.document, installment: t.installment, days: Math.abs(dayDiff(t.due, l.posted_on)) });
    }
  }
  return out;
}

const LINE_SQL = `SELECT bl.id, bl.account_id, bl.posted_on::text AS posted_on, bl.amount_cents::text AS amount_cents, bl.description, bl.doc, bl.status,
                         bl.match_kind, bl.match_id, bl.ignore_note, bl.matched_at, u.name AS matched_by_name
                    FROM bank_lines bl LEFT JOIN users u ON u.id = bl.matched_by`;
const toLine = (r: any): Line & { account_id: string } => ({ ...r, amount_cents: Number(r.amount_cents) });

export async function conciliacaoRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;
  const read = { preHandler: guard(deps, 'manager') };
  const upload = { preHandler: guard(deps, 'manager'), bodyLimit: 6 * 1024 * 1024 };

  /** Contas com o que falta conciliar; com accountId, as linhas da aba. */
  app.get('/gestao/conciliacao', read, async (req) => {
    const a = authOf(req);
    const q = z.object({
      accountId: z.string().uuid().optional(),
      tab: z.enum(['pending', 'matched', 'ignored']).default('pending'),
      from: isoDate.optional(), to: isoDate.optional(),
    }).parse(req.query);
    return db.withAuth(a, async (c) => {
      await seedOptions(c, a.tenantId);
      const today = todaySP();
      const accs = (await c.query<{ id: string; name: string; active: boolean; pending: number; matched: number; ignored: number; last_import: string | null; ledger_cents: string | null; ledger_date: string | null }>(
        `SELECT o.id, o.name, o.active,
                (SELECT count(*)::int FROM bank_lines bl WHERE bl.account_id = o.id AND bl.status = 'pending') AS pending,
                (SELECT count(*)::int FROM bank_lines bl WHERE bl.account_id = o.id AND bl.status = 'matched') AS matched,
                (SELECT count(*)::int FROM bank_lines bl WHERE bl.account_id = o.id AND bl.status = 'ignored') AS ignored,
                (SELECT max(bi.created_at)::text FROM bank_imports bi WHERE bi.account_id = o.id) AS last_import,
                li.ledger_cents::text, li.ledger_date::text
           FROM fin_options o
           LEFT JOIN LATERAL (SELECT bi.ledger_cents, bi.ledger_date FROM bank_imports bi
                               WHERE bi.account_id = o.id AND bi.ledger_date IS NOT NULL AND bi.ledger_cents IS NOT NULL
                               ORDER BY bi.ledger_date DESC, bi.created_at DESC LIMIT 1) li ON true
          WHERE o.kind = 'account'
          ORDER BY o.active DESC, o.name`,
      )).rows;
      // saldo do sistema na data do saldo do banco (uma consulta por data diferente)
      const byDate = new Map<string, Map<string | null, number>>();
      for (const d of new Set(accs.map((x) => x.ledger_date).filter((x): x is string => !!x))) {
        byDate.set(d, new Map((await accountBalances(c, d)).map((b) => [b.id, b.balanceCents])));
      }
      const accounts = accs.filter((x) => x.active || x.pending + x.matched + x.ignored > 0).map((x) => {
        const sys = x.ledger_date ? byDate.get(x.ledger_date)?.get(x.id) ?? 0 : null;
        const bank = x.ledger_cents === null ? null : Number(x.ledger_cents);
        return {
          id: x.id, name: x.name, active: x.active, pending: x.pending, matched: x.matched, ignored: x.ignored, lastImport: x.last_import,
          ledger: x.ledger_date && bank !== null ? { date: x.ledger_date, bankCents: bank, systemCents: sys!, diffCents: bank - sys! } : null,
        };
      });
      const base = { today, canWrite: await canSetCredit(c), accounts };
      if (!q.accountId) return base;
      if (!accounts.some((x) => x.id === q.accountId)) throw notFound('Conta não encontrada');

      const p: unknown[] = [q.accountId, q.tab];
      let range = '';
      if (q.tab !== 'pending' && q.from) { p.push(q.from); range += ` AND bl.posted_on >= $${p.length}`; }
      if (q.tab !== 'pending' && q.to) { p.push(q.to); range += ` AND bl.posted_on <= $${p.length}`; }
      const lines = (await c.query(`${LINE_SQL} WHERE bl.account_id = $1 AND bl.status = $2 ${range}
        ORDER BY bl.posted_on ${q.tab === 'pending' ? 'ASC' : 'DESC'}, bl.fitid LIMIT 2000`, p)).rows.map(toLine);
      const imports = (await c.query(
        `SELECT bi.id, bi.file_name, bi.date_start::text, bi.date_end::text, bi.lines_total, bi.lines_new, bi.ledger_cents::text, bi.ledger_date::text,
                bi.created_at, u.name AS created_by_name
           FROM bank_imports bi LEFT JOIN users u ON u.id = bi.created_by WHERE bi.account_id = $1 ORDER BY bi.created_at DESC LIMIT 10`, [q.accountId],
      )).rows.map((r) => ({ ...r, ledger_cents: r.ledger_cents === null ? null : Number(r.ledger_cents) }));

      let suggestions = new Map<string, unknown>();
      let matches = new Map<string, unknown>();
      if (q.tab === 'pending' && lines.length) {
        const first = lines[0].posted_on; const last = lines.at(-1)!.posted_on;
        const { movementDays, titleDays } = (await loadParams(c)).conciliacao;
        const movs = await openMovements(c, q.accountId, addDays(first, -movementDays), addDays(last, movementDays));
        const titles = await openTitles(c, q.accountId, addDays(first, -titleDays), addDays(last, titleDays));
        suggestions = suggest(lines, movs, titles, movementDays, titleDays);
      }
      if (q.tab === 'matched' && lines.length) {
        matches = await describe(c, lines.map((l) => ({ kind: l.match_kind!, id: l.match_id!, accountId: q.accountId! })));
      }
      return {
        ...base, accountId: q.accountId, tab: q.tab, imports,
        lines: lines.map((l) => ({
          id: l.id, date: l.posted_on, amountCents: l.amount_cents, description: l.description, doc: l.doc, status: l.status,
          ignoreNote: l.ignore_note, matchedAt: l.matched_at, matchedBy: l.matched_by_name,
          match: l.match_kind ? { kind: l.match_kind, id: l.match_id, ...(matches.get(`${l.match_kind}:${l.match_id}`) ?? {}) } : null,
          suggestion: suggestions.get(l.id) ?? null,
        })),
      };
    });
  });

  /** Lê o arquivo sem gravar: banco, conta, período, quantas transações e a conta usada da última vez. */
  app.post('/gestao/conciliacao/ler', upload, async (req) => {
    const a = authOf(req);
    const b = fileBody.parse(req.body);
    const st = readFile(b.content);
    const last = await db.withAuth(a, async (c) => (await c.query(
      `SELECT bi.account_id FROM bank_imports bi JOIN fin_options o ON o.id = bi.account_id AND o.active
        WHERE bi.bank_id IS NOT DISTINCT FROM $1 AND bi.acct_ref IS NOT DISTINCT FROM $2 AND $2 IS NOT NULL
        ORDER BY bi.created_at DESC LIMIT 1`, [st.bankId, st.acctRef],
    )).rows[0]?.account_id ?? null);
    const credits = st.lines.filter((l) => l.amountCents > 0);
    const debits = st.lines.filter((l) => l.amountCents < 0);
    return {
      bankId: st.bankId, acctRef: st.acctRef, dateStart: st.dateStart ?? st.lines.map((l) => l.postedOn).sort()[0],
      dateEnd: st.dateEnd ?? st.lines.map((l) => l.postedOn).sort().at(-1), ledgerCents: st.ledgerCents, ledgerDate: st.ledgerDate,
      count: st.lines.length, creditsCents: credits.reduce((s, l) => s + l.amountCents, 0), debitsCents: debits.reduce((s, l) => s + l.amountCents, 0),
      suggestedAccountId: last,
    };
  });

  app.post('/gestao/conciliacao/importar', upload, async (req, reply) => {
    const a = authOf(req);
    const b = fileBody.extend({ accountId: z.string().uuid() }).strict().parse(req.body);
    const st = readFile(b.content);
    const res = await db.withAuth(a, async (c) => {
      await mustBeFinance(c);
      const acc = (await c.query(`SELECT id FROM fin_options WHERE id = $1 AND kind = 'account' AND active`, [b.accountId])).rows[0];
      if (!acc) throw unprocessable('Conta financeira inválida', 'account_invalid');
      const dates = st.lines.map((l) => l.postedOn).sort();
      const imp = (await c.query(
        `INSERT INTO bank_imports (tenant_id, account_id, file_name, bank_id, acct_ref, date_start, date_end, ledger_cents, ledger_date, lines_total, lines_new, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, $11) RETURNING id`,
        [a.tenantId, b.accountId, b.fileName, st.bankId, st.acctRef, st.dateStart ?? dates[0], st.dateEnd ?? dates.at(-1),
          st.ledgerCents, st.ledgerCents === null ? null : st.ledgerDate, st.lines.length, a.userId],
      )).rows[0];
      let added = 0;
      for (let i = 0; i < st.lines.length; i += 500) {
        const chunk = st.lines.slice(i, i + 500);
        const r = await c.query(
          `INSERT INTO bank_lines (tenant_id, import_id, account_id, fitid, posted_on, amount_cents, description, doc)
           SELECT $1, $2, $3, x.fitid, x.posted_on, x.amount_cents, x.description, x.doc
             FROM unnest($4::text[], $5::date[], $6::bigint[], $7::text[], $8::text[]) AS x(fitid, posted_on, amount_cents, description, doc)
           ON CONFLICT (tenant_id, account_id, fitid) DO NOTHING`,
          [a.tenantId, imp.id, b.accountId, chunk.map((l) => l.fitid), chunk.map((l) => l.postedOn), chunk.map((l) => l.amountCents),
            chunk.map((l) => l.description), chunk.map((l) => l.doc)],
        );
        added += r.rowCount ?? 0;
      }
      await c.query('UPDATE bank_imports SET lines_new = $2 WHERE id = $1', [imp.id, added]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'bank.imported', targetId: imp.id,
        metadata: { accountId: b.accountId, lines: st.lines.length, added } });
      return { importId: imp.id, total: st.lines.length, added, duplicates: st.lines.length - added };
    });
    return reply.status(201).send(res);
  });

  // ------------------------------------------------------------ ações numa linha
  /** Linha pendente da empresa, travada para a ação. */
  async function pendingLine(c: Client, id: string) {
    const l = (await c.query(`${LINE_SQL} WHERE bl.id = $1 FOR UPDATE OF bl`, [id])).rows[0];
    if (!l) throw notFound('Linha do extrato não encontrada');
    if (l.status !== 'pending') throw conflict('Essa linha já foi conciliada ou ignorada', 'not_pending');
    return toLine(l);
  }
  async function match(c: Client, a: { tenantId: string; userId: string }, lineId: string, kind: MKind, mid: string, how: string) {
    await c.query('SAVEPOINT bank_match');
    try {
      await c.query(`UPDATE bank_lines SET status = 'matched', match_kind = $2, match_id = $3, matched_by = $4, matched_at = now() WHERE id = $1`,
        [lineId, kind, mid, a.userId]);
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT bank_match');
      const code = (e as { code?: string }).code;
      if (code === '23505') throw conflict('Esse movimento já está conciliado com outra linha do extrato', 'already_matched');
      if (code === '22023') throw unprocessable('O movimento precisa ser da mesma conta, do mesmo valor e no mesmo sentido (entrada ou saída)', 'match_invalid');
      throw e;
    }
    await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'bank.matched', targetId: lineId, metadata: { kind, id: mid, how } });
  }
  const action = (path: string, body: z.ZodTypeAny, fn: (c: Client, a: { tenantId: string; userId: string }, l: Line & { account_id: string }, b: any) => Promise<unknown>) =>
    app.post(`/gestao/conciliacao/linhas/:id/${path}`, read, async (req) => {
      const a = authOf(req);
      const { id } = params(idParam, req);
      const b = body.parse(req.body ?? {});
      return db.withAuth(a, async (c) => {
        await mustBeFinance(c);
        const l = await pendingLine(c, id);
        await fn(c, a, l, b);
        return { ok: true };
      });
    });

  /** Casar com um movimento que já existe. */
  action('conciliar', z.object({ kind: z.enum(MKINDS), id: z.string().uuid() }).strict(), (c, a, l, b) => match(c, a, l.id, b.kind, b.id, 'existing'));

  /** Dar baixa num título em aberto com o valor e a data do banco, e conciliar. */
  action('baixar', z.object({ kind: z.enum(['receitas', 'despesas']), id: z.string().uuid() }).strict(), async (c, a, l, b) => {
    if ((l.amount_cents > 0) !== (b.kind === 'receitas')) throw unprocessable(l.amount_cents > 0 ? 'Crédito no banco: escolha uma receita' : 'Débito no banco: escolha uma despesa', 'match_invalid');
    const settle = b.kind === 'receitas' ? 'receivable_settle' : 'payable_settle';
    await c.query('SAVEPOINT bank_settle');
    await c.query(`SELECT 1 FROM ${settle}($1, $2, $3, $4, $5)`, [b.id, Math.abs(l.amount_cents), l.posted_on, `Conciliação bancária: ${l.description}`.slice(0, 300), l.account_id])
      .catch(async (e) => { await c.query('ROLLBACK TO SAVEPOINT bank_settle'); fromDb(e); });
    const pay = (await c.query(
      b.kind === 'receitas'
        ? 'SELECT id FROM receivable_payments WHERE receivable_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1'
        : 'SELECT id FROM payable_payments WHERE payable_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1', [b.id],
    )).rows[0];
    await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: `${b.kind === 'receitas' ? 'receivable' : 'payable'}.settled`, targetId: b.id,
      metadata: { amountCents: Math.abs(l.amount_cents), bankLine: l.id } });
    await match(c, a, l.id, b.kind === 'receitas' ? 'receivable_payment' : 'payable_payment', pay.id, 'settled');
  });

  /** Lançamento avulso com o valor e a data do banco (tarifa, rendimento, IOF…), já conciliado. */
  action('lancar', z.object({
    description: z.string().trim().min(1).max(200).optional(),
    categoryId: z.string().uuid().nullish(), centerId: z.string().uuid().nullish(),
  }).strict(), async (c, a, l, b) => {
    const dir = l.amount_cents > 0 ? 'in' : 'out';
    const kinds = (await c.query<{ id: string; kind: string; active: boolean }>('SELECT id, kind, active FROM fin_options WHERE id = ANY($1::uuid[])',
      [[b.categoryId, b.centerId].filter(Boolean)])).rows;
    const is = (id: string | null | undefined, kind: string) => !id || kinds.some((k) => k.id === id && k.kind === kind && k.active);
    if (!is(b.categoryId, dir === 'in' ? 'category_in' : 'category_out')) throw unprocessable('Categoria inválida para esse tipo de lançamento', 'category_invalid');
    if (!is(b.centerId, 'center')) throw unprocessable('Centro de resultado inválido', 'center_invalid');
    await c.query('SAVEPOINT bank_entry');
    const r = (await c.query(
      `INSERT INTO cash_entries (tenant_id, direction, account_id, entry_date, amount_cents, description, category_id, center_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [a.tenantId, dir, l.account_id, l.posted_on, Math.abs(l.amount_cents), (b.description ?? l.description).slice(0, 200), b.categoryId ?? null, b.centerId ?? null, a.userId],
    ).catch(async (e) => {
      await c.query('ROLLBACK TO SAVEPOINT bank_entry');
      if ((e as Error).message === 'data no futuro') throw unprocessable('A linha do banco tem data no futuro', 'date_in_future');
      throw e;
    })).rows[0];
    await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'cashflow.entry_created', targetId: r.id,
      metadata: { direction: dir, amountCents: Math.abs(l.amount_cents), bankLine: l.id } });
    await match(c, a, l.id, 'cash_entry', r.id, 'entry');
  });

  /** Transferência para/de outra conta da empresa (aplicação, resgate, TED entre contas), já conciliada. */
  action('transferir', z.object({ otherAccountId: z.string().uuid(), note: optionalText(300) }).strict(), async (c, a, l, b) => {
    if (b.otherAccountId === l.account_id) throw unprocessable('Escolha a outra conta da transferência', 'account_invalid');
    const ok = (await c.query(`SELECT 1 FROM fin_options WHERE id = $1 AND kind = 'account' AND active`, [b.otherAccountId])).rowCount;
    if (!ok) throw unprocessable('Conta financeira inválida', 'account_invalid');
    const [from, to] = l.amount_cents < 0 ? [l.account_id, b.otherAccountId] : [b.otherAccountId, l.account_id];
    await c.query('SAVEPOINT bank_transfer');
    const r = (await c.query(
      `INSERT INTO fin_transfers (tenant_id, from_account_id, to_account_id, amount_cents, transfer_date, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [a.tenantId, from, to, Math.abs(l.amount_cents), l.posted_on, b.note ?? `Conciliação bancária: ${l.description}`.slice(0, 300), a.userId],
    ).catch(async (e) => {
      await c.query('ROLLBACK TO SAVEPOINT bank_transfer');
      if ((e as Error).message === 'data no futuro') throw unprocessable('A linha do banco tem data no futuro', 'date_in_future');
      throw e;
    })).rows[0];
    await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'cashflow.transfer_created', targetId: r.id,
      metadata: { amountCents: Math.abs(l.amount_cents), bankLine: l.id } });
    await match(c, a, l.id, 'transfer', r.id, 'transfer');
  });

  action('ignorar', z.object({ note: optionalText(300) }).strict(), async (c, a, l, b) => {
    await c.query(`UPDATE bank_lines SET status = 'ignored', ignore_note = $2, matched_by = $3, matched_at = now() WHERE id = $1`, [l.id, b.note ?? null, a.userId]);
    await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'bank.ignored', targetId: l.id });
  });

  /** Volta a linha para pendente (o movimento do sistema continua lá). */
  app.post('/gestao/conciliacao/linhas/:id/desfazer', read, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      await mustBeFinance(c);
      const l = (await c.query('SELECT status, match_kind, match_id FROM bank_lines WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!l) throw notFound('Linha do extrato não encontrada');
      if (l.status === 'pending') throw conflict('A linha já está pendente', 'already_pending');
      await c.query(`UPDATE bank_lines SET status = 'pending', match_kind = NULL, match_id = NULL, matched_by = NULL, matched_at = NULL, ignore_note = NULL WHERE id = $1`, [id]);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'bank.unmatched', targetId: id, metadata: { was: l.status, kind: l.match_kind, matchId: l.match_id } });
      return { ok: true };
    });
  });

  /** O que pode casar com a linha: movimentos não conciliados da conta e títulos em aberto (busca opcional). */
  app.get('/gestao/conciliacao/linhas/:id/candidatos', read, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const q = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
    return db.withAuth(a, async (c) => {
      const l = (await c.query(`${LINE_SQL} WHERE bl.id = $1`, [id])).rows.map(toLine)[0];
      if (!l) throw notFound('Linha do extrato não encontrada');
      const fold = (s: string | null) => (s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
      const needle = q.q ? fold(q.q) : null;
      const hit = (...xs: (string | null)[]) => !needle || xs.some((x) => fold(x).includes(needle));
      const sameDir = (v: number) => (v > 0) === (l.amount_cents > 0);
      const rank = (v: number, d: string) => (v === l.amount_cents ? 0 : 1) * 10_000 + Math.abs(dayDiff(d, l.posted_on));
      const movs = (await openMovements(c, l.account_id, addDays(l.posted_on, -45), addDays(l.posted_on, 45)))
        .filter((m) => sameDir(m.signed) && hit(m.description, m.party)).sort((x, y) => rank(x.signed, x.d) - rank(y.signed, y.d)).slice(0, 30);
      const titles = (await openTitles(c, l.account_id, addDays(l.posted_on, -90), addDays(l.posted_on, 90)))
        .filter((t) => sameDir(t.signed) && hit(t.description, t.party, t.document))
        .filter((t) => Math.abs(t.signed) >= Math.abs(l.amount_cents))
        .sort((x, y) => rank(x.signed, x.due) - rank(y.signed, y.due)).slice(0, 30);
      return {
        line: { id: l.id, date: l.posted_on, amountCents: l.amount_cents, description: l.description, status: l.status },
        movements: movs.map((m) => ({ kind: m.mkind, id: m.mid, date: m.d, amountCents: m.signed, description: m.description, party: m.party, src: m.src })),
        titles: titles.map((t) => ({ kind: t.kind, id: t.id, due: t.due, openCents: t.signed, description: t.description, party: t.party, document: t.document, installment: t.installment })),
      };
    });
  });

  /** Concilia de uma vez as sugestões sem dúvida: mesmo valor, até 3 dias, um candidato só de cada lado. */
  app.post('/gestao/conciliacao/auto', read, async (req) => {
    const a = authOf(req);
    const b = z.object({ accountId: z.string().uuid() }).strict().parse(req.body);
    return db.withAuth(a, async (c) => {
      await mustBeFinance(c);
      const lines = (await c.query(`${LINE_SQL} WHERE bl.account_id = $1 AND bl.status = 'pending' ORDER BY bl.posted_on, bl.fitid FOR UPDATE OF bl`, [b.accountId])).rows.map(toLine);
      if (!lines.length) return { matched: 0 };
      const AUTO_DAYS = (await loadParams(c)).conciliacao.autoDays;
      const movs = await openMovements(c, b.accountId, addDays(lines[0].posted_on, -AUTO_DAYS), addDays(lines.at(-1)!.posted_on, AUTO_DAYS));
      const near = (l: Line, m: Mov) => m.signed === l.amount_cents && Math.abs(dayDiff(m.d, l.posted_on)) <= AUTO_DAYS;
      let matched = 0;
      for (const l of lines) {
        const cands = movs.filter((m) => near(l, m));
        if (cands.length !== 1) continue;
        const m = cands[0];
        if (lines.filter((x) => near(x, m)).length !== 1) continue;
        await match(c, a, l.id, m.mkind, m.mid, 'auto');
        matched++;
      }
      return { matched };
    });
  });
}
