import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { addDays, todaySP } from '../src/lib/carteira.js';

/** Financeiro › Fluxo de caixa e filtros da DRE (migration 067). */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const TODAY = todaySP();
const D = (n: number) => addDays(TODAY, n);
type Opt = { id: string; kind: string; name: string };
const options = async (s: Session) => (await call(t.app, s, 'GET', '/api/finance/options')).json().items as Opt[];
const opt = (o: Opt[], kind: string, name: string) => o.find((x) => x.kind === kind && x.name === name)!.id;
const ok = async (p: Promise<{ statusCode: number; body: string; json: () => any }>, code = 200) => {
  const r = await p;
  expect(r.statusCode, r.body).toBe(code);
  return r.json();
};
const title = async (s: Session, kind: 'receitas' | 'despesas', body: Record<string, unknown>) =>
  (await ok(call(t.app, s, 'POST', `/api/finance/${kind}`, { issueDate: D(-30), ...body }), 201))[0] as { id: string };
const settle = (s: Session, kind: 'receitas' | 'despesas', id: string, body: Record<string, unknown>) =>
  call(t.app, s, 'POST', `/api/finance/${kind}/${id}/payments`, body);
const flow = (s: Session, qs = '') => ok(call(t.app, s, 'GET', `/api/gestao/fluxo-caixa?${qs}`));
const bal = (d: any, name: string) => d.accounts.find((a: any) => a.name === name).balanceCents;

async function setup() {
  const s = await signup(t.app, { planCode: 'pro' });
  const o = await options(s);
  const cust = (await call(t.app, s, 'POST', '/api/carteira/customers', { name: 'Mercado Bom Preço' })).json().id;
  const sup = (await call(t.app, s, 'POST', '/api/suppliers', { name: 'Papelaria Central' })).json().id;
  return { s, o, cust, sup, caixa: opt(o, 'account', 'Caixa'), cc: opt(o, 'account', 'Conta corrente') };
}

describe('Fluxo de caixa', () => {
  it('saldo por conta: saldo inicial, baixa na conta escolhida (ou na do título), transferência e lançamento avulso', async () => {
    const { s, o, cust, sup, caixa, cc } = await setup();
    // pago antes do saldo inicial: já está dentro do saldo informado
    const old = await title(s, 'despesas', { partyId: sup, description: 'Antiga', issueDate: D(-20), dueDate: D(-15), subtotalCents: 50_00, accountId: caixa });
    expect((await settle(s, 'despesas', old.id, { amountCents: 50_00, paidOn: D(-15) })).statusCode).toBe(201);

    await ok(call(t.app, s, 'PUT', `/api/gestao/fluxo-caixa/contas/${caixa}/saldo-inicial`, { openingCents: 1000_00, openingDate: D(-10) }));
    await ok(call(t.app, s, 'PUT', `/api/gestao/fluxo-caixa/contas/${cc}/saldo-inicial`, { openingCents: 500_00, openingDate: D(-10) }));

    // receita do Caixa recebida na Conta corrente (conta da baixa vale mais que a do título)
    const rec = await title(s, 'receitas', { partyId: cust, description: 'Venda balcão', dueDate: D(0), subtotalCents: 300_00, accountId: caixa });
    expect((await settle(s, 'receitas', rec.id, { amountCents: 300_00, paidOn: D(-5), accountId: cc })).statusCode).toBe(201);
    // despesa paga sem informar conta: vale a do título
    const dsp = await title(s, 'despesas', { partyId: sup, description: 'Material', dueDate: D(0), subtotalCents: 200_00, accountId: caixa });
    expect((await settle(s, 'despesas', dsp.id, { amountCents: 200_00, paidOn: D(-3) })).statusCode).toBe(201);
    const accs = (await t.db.platform.query(
      `SELECT (SELECT account_id FROM receivable_payments WHERE receivable_id = $1) AS r, (SELECT account_id FROM payable_payments WHERE payable_id = $2) AS p`,
      [rec.id, dsp.id])).rows[0];
    expect(accs).toEqual({ r: cc, p: caixa });

    let d = await flow(s);
    expect([bal(d, 'Caixa'), bal(d, 'Conta corrente'), d.totalBalance]).toEqual([800_00, 800_00, 1600_00]);

    // transferência: muda cada conta, não o total
    const tr = await ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/transferencias', { fromAccountId: caixa, toAccountId: cc, amountCents: 100_00, date: D(-1) }), 201);
    // avulso: tarifa bancária na Conta corrente, com categoria
    const tarifa = opt(o, 'category_out', 'Outras despesas');
    await ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'out', accountId: cc, amountCents: 10_00, description: 'Tarifa bancária', categoryId: tarifa }), 201);
    d = await flow(s, `from=${D(-10)}&to=${D(0)}`);
    expect([bal(d, 'Caixa'), bal(d, 'Conta corrente'), d.totalBalance]).toEqual([700_00, 890_00, 1590_00]);

    // realizado de todas as contas: transferência fica fora das entradas/saídas
    expect(d.realized).toMatchObject({ opening: 1500_00, in: 300_00, out: 210_00, closing: 1590_00 });
    expect(d.realized.days).toHaveLength(11);
    expect(d.realized.days.find((x: any) => x.date === D(-5))).toEqual({ date: D(-5), in: 300_00, out: 0, net: 300_00, balance: 1800_00 });
    expect(d.realized.byCategory.find((x: any) => x.name === 'Outras despesas')).toMatchObject({ in: 0, out: 10_00 });
    // só a Conta corrente: a transferência entra
    const ccOnly = await flow(s, `from=${D(-10)}&to=${D(0)}&accounts=${cc}`);
    expect(ccOnly.realized).toMatchObject({ opening: 500_00, in: 400_00, out: 10_00, closing: 890_00 });
    // as duas contas: a transferência se anula
    expect((await flow(s, `from=${D(-10)}&to=${D(0)}&accounts=${caixa},${cc}`)).realized).toMatchObject({ in: 300_00, out: 210_00, closing: 1590_00 });
    // por mês e por semana: as mesmas somas
    for (const g of ['week', 'month']) {
      const x = await flow(s, `from=${D(-10)}&to=${D(0)}&group=${g}`);
      expect(x.realized.periods.reduce((a: number, p: any) => a + p.in, 0)).toBe(300_00);
      expect(x.realized.periods.at(-1).balance).toBe(1590_00);
    }
    // o dia mostra o que entrou e saiu
    const dia = await ok(call(t.app, s, 'GET', `/api/gestao/fluxo-caixa/dia?date=${D(-5)}`));
    expect(dia.realized).toEqual([expect.objectContaining({ dir: 'in', v: 300_00, src: 'receivable', description: 'Venda balcão', party: 'Mercado Bom Preço', account: 'Conta corrente' })]);

    // cancelar a transferência devolve os saldos; cancelar de novo, não
    await ok(call(t.app, s, 'POST', `/api/gestao/fluxo-caixa/transferencias/${tr.id}/cancelar`));
    expect((await call(t.app, s, 'POST', `/api/gestao/fluxo-caixa/transferencias/${tr.id}/cancelar`)).statusCode).toBe(409);
    d = await flow(s);
    expect([bal(d, 'Caixa'), bal(d, 'Conta corrente')]).toEqual([800_00, 790_00]);
    const list = await ok(call(t.app, s, 'GET', '/api/gestao/fluxo-caixa/transferencias'));
    expect(list.items).toEqual([expect.objectContaining({ fromAccount: 'Caixa', toAccount: 'Conta corrente', amountCents: 100_00, status: 'canceled' })]);

    // limpar o saldo inicial: volta a somar só os movimentos
    await ok(call(t.app, s, 'PUT', `/api/gestao/fluxo-caixa/contas/${caixa}/saldo-inicial`, { openingCents: null, openingDate: null }));
    expect(bal(await flow(s), 'Caixa')).toBe(-250_00);
    const audit = (await t.db.platform.query(`SELECT action FROM audit_log WHERE tenant_id = $1 AND action LIKE 'cashflow.%' ORDER BY id`, [s.tenantId])).rows.map((r) => r.action);
    expect(audit).toEqual(['cashflow.opening_set', 'cashflow.opening_set', 'cashflow.transfer_created', 'cashflow.entry_created', 'cashflow.transfer_canceled', 'cashflow.opening_set']);
  });

  it('projeção: saldo de hoje + a receber − a pagar pelo vencimento, dia em que fica negativo, vencidos à parte e cenários', async () => {
    const { s, cust, sup, caixa } = await setup();
    await ok(call(t.app, s, 'PUT', `/api/gestao/fluxo-caixa/contas/${caixa}/saldo-inicial`, { openingCents: 100_00, openingDate: D(0) }));
    const rec = await title(s, 'receitas', { partyId: cust, description: 'Parcela cliente', dueDate: D(5), subtotalCents: 300_00, accountId: caixa });
    // recebido em parte: entra no saldo de hoje, e só o resto fica na projeção
    expect((await settle(s, 'receitas', rec.id, { amountCents: 100_00, paidOn: D(0) })).statusCode).toBe(201);
    await title(s, 'despesas', { partyId: sup, description: 'Fornecedor grande', dueDate: D(10), subtotalCents: 500_00, accountId: caixa });
    // vencidos e não baixados
    await title(s, 'receitas', { partyId: cust, description: 'Atrasada', dueDate: D(-3), subtotalCents: 70_00 });
    await title(s, 'despesas', { partyId: sup, description: 'Conta atrasada', dueDate: D(-2), subtotalCents: 40_00 });
    // recorrente: R$ 1.000 todo mês (só no cenário com previstos)
    await title(s, 'despesas', { partyId: sup, description: 'Aluguel', dueDate: D(20), subtotalCents: 1000_00, plan: 'monthly', count: 3 });

    let d = await flow(s, 'horizon=30');
    expect(d.projection).toMatchObject({
      start: 200_00, in: 200_00, out: 500_00, until: D(29),
      firstNegative: { date: D(10), balance: -100_00 },
      overdue: { receivableCents: 70_00, receivableCount: 1, payableCents: 40_00, payableCount: 1 },
    });
    expect(d.projection.days).toHaveLength(30);
    expect(d.projection.days[5]).toEqual({ date: D(5), in: 200_00, out: 0, net: 200_00, balance: 400_00 });

    // pedido aceito e ainda sem nota: previsto pela cobrança do pedido
    const prod = await createProduct(t.app, s, { priceCents: 150_00, taxRateBp: 0 });
    const lead = await createLead(t.app, s, { name: 'Cliente do pedido' });
    const p = await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: prod.id, quantity: 1 }], payment: { mode: 'cash', baseDate: D(7), accountId: caixa } },
      { 'idempotency-key': randomUUID() });
    expect(p.statusCode, p.body).toBe(201);
    expect((await call(t.app, s, 'POST', `/api/proposals/${p.json().id}/send`)).statusCode).toBe(200);
    expect((await call(t.app, s, 'POST', `/api/proposals/${p.json().id}/accept`)).statusCode).toBe(200);

    // só confirmados: sem o aluguel recorrente e sem o pedido
    expect((await flow(s, 'horizon=30')).projection).toMatchObject({ in: 200_00, out: 500_00 });
    d = await flow(s, 'horizon=30&scenario=all');
    expect(d.projection).toMatchObject({ in: 350_00, out: 1500_00, firstNegative: { date: D(20), balance: 200_00 + 200_00 + 150_00 - 500_00 - 1000_00 } });
    expect((await flow(s, 'horizon=60&scenario=all')).projection.out).toBe(2500_00);
    const dia = await ok(call(t.app, s, 'GET', `/api/gestao/fluxo-caixa/dia?date=${D(7)}&scenario=all`));
    expect(dia.projected).toEqual([expect.objectContaining({ dir: 'in', v: 150_00, src: 'order', account: 'Caixa' })]);
    expect((await ok(call(t.app, s, 'GET', `/api/gestao/fluxo-caixa/dia?date=${D(7)}`))).projected).toEqual([]);

    // filtro de conta: a despesa sem conta (Conta atrasada) sai
    expect((await flow(s, `accounts=${caixa}`)).projection.overdue).toMatchObject({ payableCount: 0, receivableCount: 0 });
    expect((await flow(s, 'accounts=none')).projection.overdue).toMatchObject({ payableCount: 1, receivableCount: 1 });
    expect((await call(t.app, s, 'GET', '/api/gestao/fluxo-caixa?horizon=45')).statusCode).toBe(400);
    expect((await call(t.app, s, 'GET', `/api/gestao/fluxo-caixa?from=${D(-800)}&to=${D(0)}`)).statusCode).toBe(422);
  });

  it('quem pode: vendedor não vê; gerente sem liberação vê mas não lança; datas, contas e categorias inválidas; outra empresa não enxerga', async () => {
    const { s, o, caixa, cc } = await setup();
    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'GET', '/api/gestao/fluxo-caixa')).statusCode).toBe(403);
    const ger = await addMember(t.app, s, 'manager');
    expect((await flow(ger)).canWrite).toBe(false);
    expect((await call(t.app, ger, 'POST', '/api/gestao/fluxo-caixa/transferencias', { fromAccountId: caixa, toAccountId: cc, amountCents: 1 })).statusCode).toBe(403);
    expect((await call(t.app, ger, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'in', accountId: caixa, amountCents: 1, description: 'x' })).statusCode).toBe(403);
    expect((await call(t.app, ger, 'PUT', `/api/gestao/fluxo-caixa/contas/${caixa}/saldo-inicial`, { openingCents: 1, openingDate: D(0) })).statusCode).toBe(403);
    // direto no banco, com a credencial do app: o gerente também não grava
    const mgr = { tenantId: ger.tenantId, userId: ger.userId, role: 'manager' } as any;
    await expect(t.db.withAuth(mgr, (c) => c.query(
      `INSERT INTO cash_entries (tenant_id, direction, account_id, entry_date, amount_cents, description) VALUES ($1, 'in', $2, current_date, 1, 'x')`, [s.tenantId, caixa]))).rejects.toThrow();
    await expect(t.db.withAuth(mgr, (c) => c.query('UPDATE fin_options SET opening_cents = 1, opening_date = current_date WHERE id = $1', [caixa]))).rejects.toThrow(/permissão/);
    // nem o dono grava data no futuro ou conta que não é conta
    const own = { tenantId: s.tenantId, userId: s.userId, role: 'owner' } as any;
    await expect(t.db.withAuth(own, (c) => c.query(
      `INSERT INTO cash_entries (tenant_id, direction, account_id, entry_date, amount_cents, description) VALUES ($1, 'in', $2, current_date + 5, 1, 'x')`, [s.tenantId, caixa]))).rejects.toThrow(/futuro/);
    await expect(t.db.withAuth(own, (c) => c.query(
      `INSERT INTO fin_transfers (tenant_id, from_account_id, to_account_id, amount_cents, transfer_date) VALUES ($1, $2, $3, 1, current_date)`,
      [s.tenantId, caixa, opt(o, 'center', 'Comercial')]))).rejects.toThrow(/inválido/);

    const bad = (path: string, body: unknown) => call(t.app, s, 'POST', `/api/gestao/fluxo-caixa/${path}`, body);
    expect((await bad('transferencias', { fromAccountId: caixa, toAccountId: caixa, amountCents: 1 })).statusCode).toBe(400);
    expect((await bad('transferencias', { fromAccountId: caixa, toAccountId: cc, amountCents: 1, date: D(1) })).json().error).toBe('date_in_future');
    expect((await bad('transferencias', { fromAccountId: caixa, toAccountId: opt(o, 'method', 'Pix'), amountCents: 1 })).json().error).toBe('account_invalid');
    expect((await bad('lancamentos', { direction: 'in', accountId: caixa, amountCents: 1, description: 'x', categoryId: opt(o, 'category_out', 'Aluguel') })).json().error).toBe('category_invalid');
    expect((await bad('lancamentos', { direction: 'in', accountId: caixa, amountCents: 0, description: 'x' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', `/api/gestao/fluxo-caixa/contas/${caixa}/saldo-inicial`, { openingCents: 1, openingDate: null })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', `/api/gestao/fluxo-caixa/contas/${opt(o, 'center', 'Comercial')}/saldo-inicial`, { openingCents: 1, openingDate: D(0) })).statusCode).toBe(404);
    // baixa com conta que não é conta financeira
    const cust = (await call(t.app, s, 'POST', '/api/carteira/customers', { name: 'C' })).json().id;
    const r = await title(s, 'receitas', { partyId: cust, description: 'R', dueDate: D(0), subtotalCents: 10_00 });
    expect((await settle(s, 'receitas', r.id, { amountCents: 10_00, accountId: opt(o, 'center', 'Comercial') })).json().error).toBe('account_invalid');

    // outra empresa: não vê nem cancela, nem usa as contas daqui
    const e = await ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'in', accountId: caixa, amountCents: 5_00, description: 'Suprimento' }), 201);
    const other = await signup(t.app, { planCode: 'pro' });
    expect((await ok(call(t.app, other, 'GET', '/api/gestao/fluxo-caixa/lancamentos'))).items).toEqual([]);
    expect((await call(t.app, other, 'POST', `/api/gestao/fluxo-caixa/lancamentos/${e.id}/cancelar`)).statusCode).toBe(404);
    expect((await call(t.app, other, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'in', accountId: caixa, amountCents: 1, description: 'x' })).json().error).toBe('account_invalid');
    expect((await flow(other)).totalBalance).toBe(0);
    expect((await flow(s)).totalBalance).toBe(5_00);
  });
});

describe('DRE: filtros', () => {
  it('conta, categoria, centro, vendedor e forma de pagamento; data de lançamento, vencimento ou pagamento; totalização; lançamentos avulsos', async () => {
    const { s, o, cust, sup, caixa, cc } = await setup();
    const ger = await addMember(t.app, s, 'manager');
    const pix = opt(o, 'method', 'Pix'); const boleto = opt(o, 'method', 'Boleto');
    const com = opt(o, 'center', 'Comercial'); const adm = opt(o, 'center', 'Administrativo');
    const venda = opt(o, 'category_in', 'Venda de produtos'); const serv = opt(o, 'category_in', 'Prestação de serviços');
    // A: lançada há 40 dias, vence há 10, recebida há 5 (Caixa, Pix, Comercial, dono)
    const a = await title(s, 'receitas', { partyId: cust, description: 'A', issueDate: D(-40), dueDate: D(-10), subtotalCents: 100_00,
      accountId: caixa, methodId: pix, centerId: com, categoryId: venda });
    expect((await settle(s, 'receitas', a.id, { amountCents: 100_00, paidOn: D(-5) })).statusCode).toBe(201);
    // B: Conta corrente, Boleto, Administrativo, serviço, vendedor = gerente
    await title(s, 'receitas', { partyId: cust, description: 'B', issueDate: D(-40), dueDate: D(-2), subtotalCents: 30_00,
      accountId: cc, methodId: boleto, centerId: adm, categoryId: serv, sellerId: ger.userId });
    await title(s, 'despesas', { partyId: sup, description: 'Aluguel', issueDate: D(-40), dueDate: D(-10), subtotalCents: 20_00,
      accountId: caixa, centerId: adm, categoryId: opt(o, 'category_out', 'Aluguel') });
    // avulsos: tarifa com categoria (entra na DRE) e suprimento sem categoria (fora do resultado)
    await ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'out', accountId: cc, amountCents: 3_00, description: 'Tarifa', categoryId: opt(o, 'category_out', 'Outras despesas'), date: D(-1) }), 201);
    await ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'in', accountId: caixa, amountCents: 50_00, description: 'Suprimento', date: D(-1) }), 201);

    const get = async (qs: string) => ok(call(t.app, s, 'GET', `/api/gestao/dre?from=${D(-45)}&to=${D(0)}&totalization=day${qs}`));
    const L = (d: any, key: string) => d.lines.find((l: any) => l.key === key);
    const col = (d: any, date: string) => d.columns.findIndex((c: any) => c.key === date);

    let d = await get('');
    expect(d.columns).toHaveLength(46);
    expect(d).toMatchObject({ basis: 'issue', regime: 'accrual', from: D(-45), to: D(0) });
    expect(L(d, 'revenue').total).toBe(130_00);
    expect(L(d, 'revenue').values[col(d, D(-40))]).toBe(130_00);
    expect(L(d, 'opex').total).toBe(-23_00);
    expect(d.outside).toEqual([expect.objectContaining({ name: 'Entradas avulsas sem categoria', total: 50_00 })]);
    expect(d.options.accounts.map((x: any) => [x.name, x.balanceCents])).toEqual([['Caixa', 150_00], ['Conta corrente', -3_00]]);
    expect(d.options.sellers.map((x: any) => x.id)).toContain(ger.userId);

    // data de vencimento e de pagamento
    d = await get('&basis=due');
    expect([L(d, 'revenue').values[col(d, D(-10))], L(d, 'revenue').values[col(d, D(-2))]]).toEqual([100_00, 30_00]);
    d = await get('&basis=paid');
    expect(d.regime).toBe('cash');
    expect([L(d, 'revenue').total, L(d, 'revenue').values[col(d, D(-5))], L(d, 'opex').total]).toEqual([100_00, 100_00, -3_00]);

    // filtros (lista ou repetido; "none" = sem o campo)
    expect(L(await get(`&accounts=${cc}`), 'revenue').total).toBe(30_00);
    expect(L(await get(`&accounts=${cc}`), 'opex').total).toBe(-3_00);
    expect(L(await get(`&categories=${venda}&categories=${serv}`), 'revenue').total).toBe(130_00);
    expect(L(await get(`&categories=${serv}`), 'opex').total).toBe(0);
    expect(L(await get(`&centers=${adm}`), 'net_income').total).toBe(30_00 - 20_00);
    // vendedor/forma: avulsos não têm, ficam fora
    d = await get(`&sellers=${ger.userId}`);
    expect([L(d, 'revenue').total, L(d, 'opex').total, d.outside]).toEqual([30_00, 0, []]);
    expect(L(await get(`&methods=${pix}`), 'revenue').total).toBe(100_00);
    expect(L(await get('&sellers=none'), 'revenue').total).toBe(100_00);

    // totalização: trimestre e ano; período longo demais para dia; período invertido
    const q = await ok(call(t.app, s, 'GET', `/api/gestao/dre?from=2025-02-10&to=2026-03-05&totalization=quarter`));
    expect(q.columns.map((c: any) => [c.label, c.from, c.to])).toEqual([
      ['1º tri/25', '2025-02-10', '2025-03-31'], ['2º tri/25', '2025-04-01', '2025-06-30'], ['3º tri/25', '2025-07-01', '2025-09-30'],
      ['4º tri/25', '2025-10-01', '2025-12-31'], ['1º tri/26', '2026-01-01', '2026-03-05']]);
    expect((await ok(call(t.app, s, 'GET', `/api/gestao/dre?from=2024-06-01&to=2026-01-31&totalization=year`))).columns.map((c: any) => c.key)).toEqual(['2024', '2025', '2026']);
    expect((await ok(call(t.app, s, 'GET', `/api/gestao/dre?from=2026-01-01&to=2026-12-31&totalization=month`))).columns.map((c: any) => c.label).slice(0, 2)).toEqual(['jan/26', 'fev/26']);
    expect((await call(t.app, s, 'GET', `/api/gestao/dre?from=2026-01-01&to=2026-12-31&totalization=day`)).json().error).toBe('period_too_long');
    expect((await call(t.app, s, 'GET', `/api/gestao/dre?from=2026-02-01&to=2026-01-01`)).statusCode).toBe(400);
    expect((await call(t.app, s, 'GET', `/api/gestao/dre?from=2026-02-01`)).statusCode).toBe(400);
    expect((await call(t.app, s, 'GET', `/api/gestao/dre?accounts=xyz`)).statusCode).toBe(400);
  });
});
