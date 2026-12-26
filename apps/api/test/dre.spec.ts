import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { todaySP } from '../src/lib/carteira.js';

/** Financeiro › DRE (migration 065): demonstrativo a partir de receitas, despesas e baixas de estoque. */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const TODAY = todaySP();
const Y = Number(TODAY.slice(0, 4));
const CM = Number(TODAY.slice(5, 7)); // mês corrente (vendas com nota e baixas caem aqui)
const M = CM === 1 ? 2 : 1;          // outro mês do ano, para os lançamentos manuais
const day = (d: number) => `${Y}-${String(M).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

const nfKey = (number: number, series = 1, model = '55') => {
  const body = `33${TODAY.slice(2, 4)}${TODAY.slice(5, 7)}33751327000154${model}${String(series).padStart(3, '0')}${String(number).padStart(9, '0')}1${String(number).padStart(8, '0')}`;
  let sum = 0; let w = 2;
  for (let i = body.length - 1; i >= 0; i--) { sum += Number(body[i]) * w; w = w === 9 ? 2 : w + 1; }
  const r = sum % 11;
  return body + String(r < 2 ? 0 : 11 - r);
};

const options = async (s: Session) => (await call(t.app, s, 'GET', '/api/finance/options')).json().items as { id: string; kind: string; name: string }[];
const opt = (o: { id: string; kind: string; name: string }[], kind: string, name: string) => o.find((x) => x.kind === kind && x.name === name)!.id;
const dre = async (s: Session, qs = '') => {
  const r = await call(t.app, s, 'GET', `/api/gestao/dre?year=${Y}${qs}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};
const line = (d: any, key: string) => d.lines.find((l: any) => l.key === key);
const at = (d: any, key: string, month: number) => line(d, key).values[month - 1];
const child = (d: any, key: string, name: string) => line(d, key).children.find((c: any) => c.name === name);
const title = async (s: Session, kind: 'receitas' | 'despesas', body: Record<string, unknown>) => {
  const r = await call(t.app, s, 'POST', `/api/finance/${kind}`, { dueDate: `${Y}-12-31`, ...body });
  expect(r.statusCode, r.body).toBe(201);
  return r.json()[0] as { id: string };
};

/** Venda com nota hoje: 2 × R$ 48 do produto com custo R$ 30 + 1 × R$ 10 sem custo, categoria e centro na cobrança. */
async function saleWithInvoice(s: Session, o: { id: string; kind: string; name: string }[]) {
  const a = await createProduct(t.app, s, { priceCents: 4800, taxRateBp: 0, costCents: 3000 });
  const b = await createProduct(t.app, s, { priceCents: 1000, taxRateBp: 0 });
  const lead = await createLead(t.app, s, { name: '021 Dental' });
  const payment = { mode: 'cash', baseDate: TODAY, methodId: opt(o, 'method', 'Pix'), accountId: opt(o, 'account', 'Caixa'), centerId: opt(o, 'center', 'Comercial'), categoryId: opt(o, 'category_in', 'Venda de produtos') };
  const p = await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: a.id, quantity: 2 }, { productId: b.id, quantity: 1 }], payment },
    { 'idempotency-key': randomUUID() });
  expect(p.statusCode, p.body).toBe(201);
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.json().id}/send`)).statusCode).toBe(200);
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.json().id}/accept`)).statusCode).toBe(200);
  const orderId = ((await call(t.app, s, 'GET', '/api/orders')).json() as any[]).find((x) => x.proposal_id === p.json().id).id;
  const d = (await call(t.app, s, 'GET', `/api/orders/${orderId}`)).json();
  const cid = d.customer.id;
  expect((await call(t.app, s, 'PATCH', `/api/carteira/customers/${cid}`, { cnpj: '33.751.327/0001-54', stateRegistration: 'ISENTO' })).statusCode).toBe(200);
  expect((await call(t.app, s, 'PUT', `/api/carteira/customers/${cid}/address`, {
    zip: '24430-000', street: 'Rua Gôndola', number: '243', district: 'Raul Veiga', city: 'São Gonçalo', state: 'RJ',
  })).statusCode).toBe(200);
  expect((await call(t.app, s, 'PUT', `/api/gestao/customers/${cid}/credit`, { creditCents: 200000 })).statusCode).toBe(200);
  expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '5102' })).statusCode).toBe(200);
  const inv = await call(t.app, s, 'POST', `/api/orders/${orderId}/invoice`, { number: 7, series: 1, key: nfKey(7), issuedOn: TODAY });
  expect(inv.statusCode, inv.body).toBe(200);
  return orderId;
}

describe('DRE', () => {
  it('competência e caixa, linhas por categoria, custo pelo estoque ou pelas despesas, centro de resultado e fora do resultado', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const o = await options(s);
    const cust = (await call(t.app, s, 'POST', '/api/carteira/customers', { name: 'Mercado Bom Preço' })).json().id;
    const sup = (await call(t.app, s, 'POST', '/api/suppliers', { name: 'Papelaria Central' })).json().id;

    // DRE vazia: todas as linhas e totais, zerados
    const empty = await dre(s);
    expect(empty.lines.map((l: any) => l.key)).toEqual(['revenue', 'deduction', 'net_revenue', 'cogs', 'gross_profit', 'opex', 'operating',
      'financial_in', 'financial_out', 'other_in', 'other_out', 'before_tax', 'income_tax', 'net_income']);
    expect(empty.lines.every((l: any) => l.total === 0 && l.values.length === 12)).toBe(true);
    expect(empty).toMatchObject({ year: Y, regime: 'accrual', cogsSource: 'stock', productsWithoutCost: 0, outside: [] });

    // categorias próprias com linha escolhida
    const juros = (await call(t.app, s, 'POST', '/api/finance/options', { kind: 'category_out', name: 'Juros bancários' })).json().id;
    const emprestimo = (await call(t.app, s, 'POST', '/api/finance/options', { kind: 'category_in', name: 'Empréstimo' })).json().id;
    expect((await call(t.app, s, 'PUT', '/api/gestao/dre/settings', { groups: [{ id: juros, group: 'financial_out' }, { id: emprestimo, group: 'outside' }] })).statusCode).toBe(200);

    await saleWithInvoice(s, o);
    const serv = await title(s, 'receitas', { partyId: cust, description: 'Manutenção', issueDate: day(10), subtotalCents: 500_00, deductionsCents: 50_00, categoryId: opt(o, 'category_in', 'Prestação de serviços') });
    await title(s, 'receitas', { partyId: cust, description: 'Sucata', issueDate: day(15), subtotalCents: 10_00, categoryId: opt(o, 'category_in', 'Outras receitas') });
    await title(s, 'receitas', { partyId: cust, description: 'Empréstimo do banco', issueDate: day(2), subtotalCents: 1000_00, categoryId: emprestimo });
    const aluguel = await title(s, 'despesas', { partyId: sup, description: 'Aluguel', issueDate: day(5), subtotalCents: 200_00, categoryId: opt(o, 'category_out', 'Aluguel') });
    await title(s, 'despesas', { partyId: sup, description: 'DAS', issueDate: day(20), subtotalCents: 30_00, categoryId: opt(o, 'category_out', 'Impostos e taxas') });
    await title(s, 'despesas', { partyId: sup, description: 'Compra de mercadoria', issueDate: day(1), subtotalCents: 150_00, categoryId: opt(o, 'category_out', 'Fornecedores') });
    await title(s, 'despesas', { partyId: sup, description: 'Tarifa', issueDate: day(8), subtotalCents: 7_00, categoryId: juros });
    await title(s, 'despesas', { partyId: sup, description: 'Material', issueDate: day(9), subtotalCents: 4_00 }); // sem categoria: operacional
    const cancelada = await title(s, 'despesas', { partyId: sup, description: 'Lançada errado', issueDate: day(5), subtotalCents: 999_00, categoryId: opt(o, 'category_out', 'Aluguel') });
    expect((await call(t.app, s, 'POST', `/api/finance/despesas/${cancelada.id}/cancel`)).statusCode).toBe(200);
    await title(s, 'despesas', { partyId: sup, description: 'Ano passado', issueDate: `${Y - 1}-06-01`, subtotalCents: 80_00, categoryId: opt(o, 'category_out', 'Aluguel') });

    // ---- competência, custo pelo estoque
    let d = await dre(s);
    // mês da venda: R$ 106 de receita; custo = 2 × R$ 30 (o produto sem custo conta 0 e é avisado)
    expect(child(d, 'revenue', 'Venda de produtos').values[CM - 1]).toBe(106_00);
    expect(at(d, 'cogs', CM)).toBe(-60_00);
    expect(child(d, 'cogs', 'Custo dos produtos vendidos (estoque)')).toBeTruthy();
    expect(d.productsWithoutCost).toBe(1);
    expect(at(d, 'gross_profit', CM)).toBe(46_00);
    // mês dos lançamentos
    expect(at(d, 'revenue', M)).toBe(500_00); // bruto: subtotal antes do desconto
    expect(line(d, 'deduction').children.map((c: any) => [c.name, c.values[M - 1]]).sort()).toEqual([['Descontos concedidos', -50_00], ['Impostos e taxas', -30_00]]);
    expect(at(d, 'net_revenue', M)).toBe(420_00);
    expect(at(d, 'cogs', M)).toBe(0); // compra de mercadoria não é custo: vira custo quando vende
    expect(at(d, 'opex', M)).toBe(-204_00);
    expect(child(d, 'opex', 'Despesas sem categoria').total).toBe(-4_00);
    expect(at(d, 'operating', M)).toBe(216_00);
    expect(at(d, 'financial_out', M)).toBe(-7_00);
    expect(at(d, 'other_in', M)).toBe(10_00);
    expect(at(d, 'before_tax', M)).toBe(219_00);
    expect(at(d, 'net_income', M)).toBe(219_00);
    expect(line(d, 'net_income').total).toBe(219_00 + 46_00);
    expect(d.outside.map((x: any) => [x.name, x.total]).sort()).toEqual([['Empréstimo', 1000_00], ['Fornecedores', -150_00]]);
    // cancelada e de outro ano ficam fora
    expect(child(d, 'opex', 'Aluguel').total).toBe(-200_00);

    // ---- caixa: só o que entrou e saiu (baixas de hoje); custo do estoque segue no mês da venda
    expect((await call(t.app, s, 'POST', `/api/finance/despesas/${aluguel.id}/payments`, { amountCents: 200_00, paidOn: TODAY })).statusCode).toBe(201);
    expect((await call(t.app, s, 'POST', `/api/finance/receitas/${serv.id}/payments`, { amountCents: 100_00, paidOn: TODAY })).statusCode).toBe(201);
    d = await dre(s, '&regime=cash');
    expect(d.regime).toBe('cash');
    expect(at(d, 'revenue', CM)).toBe(100_00);
    expect(line(d, 'revenue').total).toBe(100_00); // a venda com nota ainda não foi recebida
    expect(line(d, 'deduction').total).toBe(0);
    expect(at(d, 'opex', CM)).toBe(-200_00);
    expect(at(d, 'cogs', CM)).toBe(-60_00);
    expect(line(d, 'net_income').total).toBe(100_00 - 200_00 - 60_00);

    // ---- centro de resultado: só a venda (Comercial veio da cobrança do pedido)
    d = await dre(s, `&center=${opt(o, 'center', 'Comercial')}`);
    expect(line(d, 'revenue').total).toBe(106_00);
    expect(line(d, 'cogs').total).toBe(-60_00);
    expect(line(d, 'opex').total).toBe(0);

    // ---- custo pelas despesas; imposto mudado para IR e CSLL
    const put = await call(t.app, s, 'PUT', '/api/gestao/dre/settings', { cogsSource: 'expenses', groups: [{ id: opt(o, 'category_out', 'Impostos e taxas'), group: 'income_tax' }] });
    expect(put.statusCode, put.body).toBe(200);
    d = await dre(s);
    expect(d.cogsSource).toBe('expenses');
    expect(at(d, 'cogs', M)).toBe(-150_00);
    expect(at(d, 'cogs', CM)).toBe(0);
    expect(child(d, 'cogs', 'Custo dos produtos vendidos (estoque)')).toBeUndefined();
    expect(d.productsWithoutCost).toBe(0);
    expect(at(d, 'deduction', M)).toBe(-50_00);
    expect(at(d, 'income_tax', M)).toBe(-30_00);
    expect(d.outside.map((x: any) => x.name)).toEqual(['Empréstimo']);
    expect(d.categories.find((c: any) => c.name === 'Impostos e taxas')).toMatchObject({ group: 'income_tax', effective: 'income_tax' });
    expect(d.categories.find((c: any) => c.name === 'Aluguel')).toMatchObject({ group: null, effective: 'opex' });
    // voltar ao padrão
    expect((await call(t.app, s, 'PUT', '/api/gestao/dre/settings', { groups: [{ id: juros, group: null }] })).statusCode).toBe(200);
    expect(child(await dre(s), 'opex', 'Juros bancários').total).toBe(-7_00);

    // validação: linha errada para o tipo, opção que não é categoria, campo desconhecido
    const bad = (body: unknown) => call(t.app, s, 'PUT', '/api/gestao/dre/settings', body);
    expect((await bad({ groups: [{ id: opt(o, 'category_in', 'Prestação de serviços'), group: 'cogs' }] })).json().error).toBe('dre_group_invalid');
    expect((await bad({ groups: [{ id: opt(o, 'category_out', 'Aluguel'), group: 'revenue' }] })).json().error).toBe('dre_group_invalid');
    expect((await bad({ groups: [{ id: opt(o, 'account', 'Caixa'), group: 'opex' }] })).json().error).toBe('category_not_found');
    expect((await bad({ cogsSource: 'chute' })).statusCode).toBe(400);
    expect((await bad({ extra: 1 })).statusCode).toBe(400);
    expect((await call(t.app, s, 'GET', `/api/gestao/dre?year=${Y}&regime=x`)).statusCode).toBe(400);
  });

  it('empresa nova já tem linhas nas categorias iniciais; vendedor não vê nem configura; outra empresa não enxerga nada', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const d = await dre(s);
    const eff = (name: string) => d.categories.find((c: any) => c.name === name).effective;
    expect([eff('Fornecedores'), eff('Impostos e taxas'), eff('Outras receitas'), eff('Aluguel'), eff('Venda de produtos')])
      .toEqual(['cogs', 'deduction', 'other_in', 'opex', 'revenue']);
    expect(d.groups.out).toContain('income_tax');

    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'GET', `/api/gestao/dre?year=${Y}`)).statusCode).toBe(403);
    expect((await call(t.app, vend, 'PUT', '/api/gestao/dre/settings', { cogsSource: 'expenses' })).statusCode).toBe(403);

    const o = await options(s);
    const sup = (await call(t.app, s, 'POST', '/api/suppliers', { name: 'Fornecedor' })).json().id;
    await title(s, 'despesas', { partyId: sup, description: 'Aluguel', issueDate: day(5), subtotalCents: 200_00, categoryId: opt(o, 'category_out', 'Aluguel') });
    const other = await signup(t.app, { planCode: 'pro' });
    const od = await dre(other);
    expect(od.lines.every((l: any) => l.total === 0)).toBe(true);
    expect(od.categories.some((c: any) => c.id === opt(o, 'category_out', 'Aluguel'))).toBe(false);
    expect((await call(t.app, other, 'PUT', '/api/gestao/dre/settings', { groups: [{ id: opt(o, 'category_out', 'Aluguel'), group: 'outside' }] })).json().error).toBe('category_not_found');
    expect(line(await dre(s), 'opex').total).toBe(-200_00);
  });
});
