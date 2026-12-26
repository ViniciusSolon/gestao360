import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { addDays, todaySP } from '../src/lib/carteira.js';

/** Financeiro › Extrato: movimento linha a linha com o saldo correndo. */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const TODAY = todaySP();
const D = (n: number) => addDays(TODAY, n);
type Opt = { id: string; kind: string; name: string };
const ok = async (p: Promise<{ statusCode: number; body: string; json: () => any }>, code = 200) => {
  const r = await p;
  expect(r.statusCode, r.body).toBe(code);
  return r.json();
};
const title = async (s: Session, kind: 'receitas' | 'despesas', body: Record<string, unknown>) =>
  (await ok(call(t.app, s, 'POST', `/api/finance/${kind}`, { issueDate: D(-30), ...body }), 201))[0] as { id: string };
const settle = (s: Session, kind: 'receitas' | 'despesas', id: string, body: Record<string, unknown>) =>
  ok(call(t.app, s, 'POST', `/api/finance/${kind}/${id}/payments`, body), 201);
const extrato = (s: Session, qs = '') => ok(call(t.app, s, 'GET', `/api/gestao/extrato?from=${D(-10)}&to=${D(10)}${qs}`));
const view = (d: any) => d.items.map((r: any) => [r.date, r.status, r.dir, r.description, r.value, r.balance]);

async function setup() {
  const s = await signup(t.app, { planCode: 'pro' });
  const o = (await call(t.app, s, 'GET', '/api/finance/options')).json().items as Opt[];
  const id = (kind: string, name: string) => o.find((x) => x.kind === kind && x.name === name)!.id;
  const cust = (await call(t.app, s, 'POST', '/api/carteira/customers', { name: 'Mercado Bom Preço' })).json().id;
  const sup = (await call(t.app, s, 'POST', '/api/suppliers', { name: 'Papelaria Central' })).json().id;
  const caixa = id('account', 'Caixa');
  const cc = id('account', 'Conta corrente');
  await ok(call(t.app, s, 'PUT', `/api/gestao/fluxo-caixa/contas/${caixa}/saldo-inicial`, { openingCents: 1000_00, openingDate: D(-20) }));

  // recebida no período (com acréscimo e desconto no título)
  const r1 = await title(s, 'receitas', { partyId: cust, description: 'Venda balcão', dueDate: D(-2), subtotalCents: 300_00, additionsCents: 20_00, deductionsCents: 10_00, document: 'NF 123', accountId: caixa });
  await settle(s, 'receitas', r1.id, { amountCents: 310_00, paidOn: D(-2) });
  // em aberto, vence no período
  await title(s, 'receitas', { partyId: cust, description: 'Venda a prazo', dueDate: D(5), subtotalCents: 200_00, accountId: caixa });
  // vencida e paga em parte
  const p1 = await title(s, 'despesas', { partyId: sup, description: 'Material', dueDate: D(-3), subtotalCents: 150_00, accountId: caixa });
  await settle(s, 'despesas', p1.id, { amountCents: 50_00, paidOn: D(-3) });
  // fora do período
  await title(s, 'despesas', { partyId: sup, description: 'Aluguel futuro', dueDate: D(20), subtotalCents: 999_00, accountId: caixa });
  // avulso e transferência
  await ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'out', accountId: caixa, amountCents: 30_00, date: D(-1), description: 'Tarifa bancária' }), 201);
  await ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/transferencias', { fromAccountId: caixa, toAccountId: cc, amountCents: 100_00, date: D(-1) }), 201);
  return { s, caixa, cc };
}

describe('Extrato', () => {
  it('pago, em aberto e vencido na ordem das datas, com o saldo correndo a partir do saldo das contas', async () => {
    const { s } = await setup();
    const d = await extrato(s);
    expect(view(d)).toEqual([
      [D(-3), 'paid', 'out', 'Material', 50_00, 950_00],
      [D(-3), 'overdue', 'out', 'Material', 100_00, 850_00],
      [D(-2), 'paid', 'in', 'Venda balcão', 310_00, 1160_00],
      [D(-1), 'paid', 'in', 'Transferência de Caixa', 100_00, 1260_00],
      [D(-1), 'paid', 'out', 'Tarifa bancária', 30_00, 1230_00],
      [D(-1), 'paid', 'out', 'Transferência para Conta corrente', 100_00, 1130_00],
      [D(5), 'open', 'in', 'Venda a prazo', 200_00, 1330_00],
    ]);
    expect(d.totals).toEqual({ opening: 1000_00, income: 610_00, expense: 280_00, net: 330_00, closing: 1330_00, realizedClosing: 1230_00 });
    expect(d.counts).toEqual({ open: 1, overdue: 1, paid: 5 });
    // documento, acréscimo/desconto e o que já foi pago
    const venda = d.items.find((r: any) => r.description === 'Venda balcão');
    expect(venda).toMatchObject({ document: 'NF 123', kind: 'receitas', account: 'Caixa', party: 'Mercado Bom Preço', subtotal: 310_00, adjust: null });
    expect(d.items.find((r: any) => r.status === 'overdue')).toMatchObject({ subtotal: 150_00, adjust: 0, value: 100_00, paidBefore: 50_00, party: 'Papelaria Central', kind: 'despesas' });
    const aberto = d.items.find((r: any) => r.status === 'open');
    expect(aberto).toMatchObject({ dueDate: D(5), account: 'Caixa' });
  });

  it('filtros de situação, conta e busca; acréscimo e desconto do título em aberto', async () => {
    const { s, caixa, cc } = await setup();
    const paid = await extrato(s, '&status=paid');
    expect(paid.items.every((r: any) => r.status === 'paid')).toBe(true);
    expect(paid.items).toHaveLength(5);
    expect(paid.totals.closing).toBe(1230_00);
    const due = await extrato(s, '&status=open,overdue');
    expect(view(due)).toEqual([
      [D(-3), 'overdue', 'out', 'Material', 100_00, 900_00],
      [D(5), 'open', 'in', 'Venda a prazo', 200_00, 1100_00],
    ]);
    // só a Conta corrente: começa em zero e só tem a perna de entrada da transferência
    const conta = await extrato(s, `&accounts=${cc}`);
    expect(view(conta)).toEqual([[D(-1), 'paid', 'in', 'Transferência de Caixa', 100_00, 100_00]]);
    const cx = await extrato(s, `&accounts=${caixa}`);
    expect(cx.totals).toMatchObject({ opening: 1000_00, closing: 1230_00 });
    expect(cx.items.some((r: any) => r.description === 'Transferência de Caixa')).toBe(false);
    // busca sem acento e por documento
    expect(view(await extrato(s, '&q=nf%20123')).map((r: any) => r[3])).toEqual(['Venda balcão']);
    expect(view(await extrato(s, '&q=balcao')).map((r: any) => r[3])).toEqual(['Venda balcão']);
    expect((await extrato(s, '&q=papelaria')).items).toHaveLength(2);
    // título em aberto com acréscimo e desconto
    await title(s, 'receitas', { partyId: (await call(t.app, s, 'POST', '/api/carteira/customers', { name: 'Outro' })).json().id, description: 'Com juros', dueDate: D(1), subtotalCents: 100_00, additionsCents: 5_00, deductionsCents: 2_00 });
    expect((await extrato(s, '&q=juros')).items[0]).toMatchObject({ subtotal: 100_00, adjust: 3_00, value: 103_00, account: 'Sem conta' });
  });

  it('período padrão, validação e permissão', async () => {
    const { s } = await setup();
    const d = await ok(call(t.app, s, 'GET', '/api/gestao/extrato'));
    expect(d.from).toBe(`${TODAY.slice(0, 7)}-01`);
    expect(d.to.slice(0, 7)).toBe(TODAY.slice(0, 7));
    expect(d.options.accounts.map((a: any) => a.name)).toEqual(expect.arrayContaining(['Caixa', 'Conta corrente']));
    expect((await call(t.app, s, 'GET', `/api/gestao/extrato?from=${D(1)}&to=${D(0)}`)).statusCode).toBe(400);
    expect((await call(t.app, s, 'GET', `/api/gestao/extrato?from=${D(-800)}&to=${D(0)}`)).json().error).toBe('period_too_long');
    expect((await call(t.app, s, 'GET', '/api/gestao/extrato?status=pago')).statusCode).toBe(400);
    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'GET', '/api/gestao/extrato')).statusCode).toBe(403);
  });
});
