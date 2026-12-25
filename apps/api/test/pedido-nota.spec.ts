import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { describePlan, parseOccurrence, schedule } from '../src/lib/payment-plan.js';
import { nfKeyDigitOk } from '../src/modules/order-detail.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

/** Chave de acesso com dígito verificador certo: modelo, série e número nas posições da SEFAZ. */
function nfKey(number: number, series = 1, model = '55') {
  const body = `33` + `2612` + `11222333000181` + model + String(series).padStart(3, '0') + String(number).padStart(9, '0') + '1' + '12345678';
  let sum = 0;
  let w = 2;
  for (let i = body.length - 1; i >= 0; i--) { sum += Number(body[i]) * w; w = w === 9 ? 2 : w + 1; }
  const r = sum % 11;
  return body + String(r < 2 ? 0 : 11 - r);
}

const options = async (s: Session) => {
  const r = await call(t.app, s, 'GET', '/api/proposals/payment-options');
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { canManage: boolean; items: { id: string; kind: string; name: string }[] };
};
const opt = (o: Awaited<ReturnType<typeof options>>, kind: string, name: string) => o.items.find((x) => x.kind === kind && x.name === name)!.id;

/** Proposta de R$ 96,00 (2 x R$ 48,00, sem imposto) com a cobrança dada, enviada e aceita. */
async function sale(s: Session, payment: Record<string, unknown> | undefined, seller: Session = s, opts: { ncm?: string | null; leadId?: string } = {}) {
  const prod = await createProduct(t.app, s, { priceCents: 4800, taxRateBp: 0, ...(opts.ncm !== undefined ? { ncm: opts.ncm } : {}) });
  const leadId = opts.leadId ?? (await createLead(t.app, seller, { name: '021 Dental' })).id;
  const r = await call(t.app, seller, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: 2 }], ...(payment ? { payment } : {}) },
    { 'idempotency-key': randomUUID() });
  expect(r.statusCode, r.body).toBe(201);
  const p = r.json();
  expect((await call(t.app, seller, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
  expect((await call(t.app, seller, 'POST', `/api/proposals/${p.id}/accept`)).statusCode).toBe(200);
  const o = ((await call(t.app, s, 'GET', '/api/orders')).json() as any[]).find((x) => x.proposal_id === p.id);
  return { proposalId: p.id as string, orderId: o.id as string, productId: prod.id as string };
}
const detail = async (s: Session, id: string) => {
  const r = await call(t.app, s, 'GET', `/api/orders/${id}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};
const keys = (d: any) => d.pending.map((p: any) => p.key);

/** Preenche o que a nota pede: documento, IE, endereço, crédito e CFOP. */
async function completeFiscal(s: Session, orderId: string, cnpj = '33.751.327/0001-54') {
  const d = await detail(s, orderId);
  const cid = d.customer.id;
  expect((await call(t.app, s, 'PATCH', `/api/carteira/customers/${cid}`, { cnpj, stateRegistration: '12.345.678' })).statusCode).toBe(200);
  expect((await call(t.app, s, 'PUT', `/api/carteira/customers/${cid}/address`, {
    zip: '24430-000', street: 'Rua Gôndola', number: '243', district: 'Raul Veiga', city: 'São Gonçalo', state: 'RJ',
  })).statusCode).toBe(200);
  expect((await call(t.app, s, 'PUT', `/api/gestao/customers/${cid}/credit`, { creditCents: 200000 })).statusCode).toBe(200);
  const p = await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '5102' });
  expect(p.statusCode, p.body).toBe(200);
  return p.json();
}

describe('Regra de parcelamento (ocorrência)', () => {
  it('"2x" é mensal a partir do mês seguinte; "23/30/40" são prazos em dias; à vista vence no lançamento', () => {
    expect(schedule('term', '2x', '2026-12-25', 9600)).toEqual([
      { number: 1, installments: 2, due_date: '2027-01-25', amount_cents: 4800 },
      { number: 2, installments: 2, due_date: '2027-02-25', amount_cents: 4800 },
    ]);
    expect(schedule('term', '23/30/40', '2026-12-25', 9600)!.map((p) => [p.due_date, p.amount_cents])).toEqual([
      ['2027-01-17', 3200], ['2027-01-24', 3200], ['2027-02-03', 3200],
    ]);
    expect(schedule('term', '30/40/51', '2026-12-25', 10000)!.map((p) => p.amount_cents)).toEqual([3334, 3333, 3333]);
    expect(schedule('cash', null, '2026-12-25', 9600)).toEqual([{ number: 1, installments: 1, due_date: '2026-12-25', amount_cents: 9600 }]);
    // fim de mês: 31/01 + 1 mês = 28/02
    expect(schedule('term', '1x', '2027-01-31', 100)![0].due_date).toBe('2027-02-28');
    expect(parseOccurrence('30, 60 e 90 dias')).toEqual({ kind: 'days', days: [30, 60, 90] });
    for (const bad of ['', '0x', '61x', '30/20', 'combinar', '2x30', '800']) expect(parseOccurrence(bad), bad).toBeNull();
    expect(schedule('term', '3x', '2026-12-25', 2)).toBeNull();
    expect(describePlan('term', '23/30/40')).toBe('23/30/40 dias');
    expect(describePlan('term', '2X')).toBe('2x mensal');
    expect(describePlan('cash', null)).toBe('À vista');
  });

  it('chave de acesso: confere o dígito verificador', () => {
    expect(nfKeyDigitOk(nfKey(11))).toBe(true);
    const k = nfKey(11);
    expect(nfKeyDigitOk(k.slice(0, 43) + String((Number(k[43]) + 1) % 10))).toBe(false);
  });
});

describe('Cobrança na proposta', () => {
  it('a proposta nasce com conta, forma, centro, categoria e parcelas; o vendedor também escolhe', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const o = await options(s);
    expect(o.canManage).toBe(true);
    const payment = {
      mode: 'term', occurrence: '23/30/40', baseDate: '2026-12-25',
      accountId: opt(o, 'account', 'Conta corrente'), methodId: opt(o, 'method', 'Boleto'),
      centerId: opt(o, 'center', 'Comercial'), categoryId: opt(o, 'category_in', 'Venda de produtos'),
    };
    const lead = await createLead(t.app, s, { name: 'Cliente' });
    const prod = await createProduct(t.app, s, { priceCents: 4800, taxRateBp: 0 });
    const body = { leadId: lead.id, items: [{ productId: prod.id, quantity: 2 }] };
    const bad = (p: Record<string, unknown>) => call(t.app, s, 'POST', '/api/proposals', { ...body, payment: { ...payment, ...p } }, { 'idempotency-key': randomUUID() });
    expect((await bad({ occurrence: '40/30' })).json().error).toBe('invalid_occurrence');
    expect((await bad({ occurrence: null })).json().error).toBe('invalid_occurrence');
    expect((await bad({ methodId: payment.accountId })).json().error).toBe('invalid_option');
    expect((await bad({ categoryId: opt(o, 'account', 'Caixa') })).json().error).toBe('invalid_option');
    expect((await bad({ occurrence: '99999x' })).statusCode).toBe(422);

    const r = await call(t.app, s, 'POST', '/api/proposals', { ...body, payment }, { 'idempotency-key': randomUUID() });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().payment_terms).toBe('23/30/40 dias');
    const p = (await call(t.app, s, 'GET', `/api/proposals/${r.json().id}`)).json();
    expect(p.payment).toMatchObject({
      mode: 'term', occurrence: '23/30/40', base_date: '2026-12-25', account: { name: 'Conta corrente' }, method: { name: 'Boleto' },
      center: { name: 'Comercial' }, category: { name: 'Venda de produtos' },
    });
    expect(p.payment.installments.map((i: any) => [i.due_date, i.amount_cents])).toEqual([['2027-01-17', 3200], ['2027-01-24', 3200], ['2027-02-03', 3200]]);
    expect(p.order).toBeNull();

    // editar a cobrança antes de aceitar
    const e = await call(t.app, s, 'PATCH', `/api/proposals/${p.id}`, { payment: { mode: 'term', occurrence: '2x', baseDate: '2026-12-25', methodId: payment.methodId } });
    expect(e.statusCode, e.body).toBe(200);
    expect(e.json().payment.installments.map((i: any) => i.due_date)).toEqual(['2027-01-25', '2027-02-25']);
    expect(e.json().payment.account).toBeNull();

    // vendedor vê as opções (não cadastra) e cria proposta com a cobrança
    const vend = await addMember(t.app, s, 'seller');
    const ov = await options(vend);
    expect(ov.canManage).toBe(false);
    expect(ov.items.some((x) => x.kind === 'category_out')).toBe(false);
    const { proposalId } = await sale(s, { mode: 'cash', methodId: opt(ov, 'method', 'Pix') }, vend);
    const pv = (await call(t.app, vend, 'GET', `/api/proposals/${proposalId}`)).json();
    expect(pv.payment).toMatchObject({ mode: 'cash', method: { name: 'Pix' } });
    expect(pv.payment.installments).toHaveLength(1);
    expect(pv.order).toMatchObject({ nf_status: 'pending' });
  });
});

describe('Tela do pedido e nota fiscal', () => {
  it('aponta o que falta, registra a nota e lança as parcelas em Receitas', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const o = await options(s);
    const methodId = opt(o, 'method', 'Boleto');
    const { orderId, proposalId, productId } = await sale(s, { mode: 'term', occurrence: '23/30/40', baseDate: '2026-12-25', methodId, accountId: opt(o, 'account', 'Conta corrente') }, s, { ncm: null });

    let d = await detail(s, orderId);
    expect(d.order).toMatchObject({ nf_status: 'pending', nf_model: 'nfe', nf_purpose: 1, nf_presence: 1, cfop: null });
    expect(d.proposal.items[0]).toMatchObject({ quantity: expect.anything(), ncm: null });
    expect(d.proposal.total_cents).toBe(9600);
    expect(d.customer).toMatchObject({ name: d.lead.company, credit: { status: 'undefined' } });
    expect(keys(d)).toEqual(['cnpj', 'address', 'credit', 'cfop', `ncm:${productId}`]);
    expect(d.pending.find((p: any) => p.key === 'cfop').tab).toBe('itens');

    // nota com dados faltando é recusada
    const inv = (body: Record<string, unknown> = {}) => call(t.app, s, 'POST', `/api/orders/${orderId}/invoice`, { number: 11, series: 1, key: nfKey(11), issuedOn: '2026-12-26', ...body });
    expect((await inv()).json().error).toBe('pending_data');

    d = await completeFiscal(s, orderId);
    expect(keys(d)).toEqual([`ncm:${productId}`]);
    expect((await call(t.app, s, 'PATCH', `/api/products/${productId}`, { ncm: '03028990' })).statusCode).toBe(200);
    // CNPJ sem IE pede a inscrição; ISENTO vale
    expect((await call(t.app, s, 'PATCH', `/api/carteira/customers/${d.customer.id}`, { stateRegistration: '' })).statusCode).toBe(200);
    expect(keys(await detail(s, orderId))).toEqual(['ie']);
    expect((await call(t.app, s, 'PATCH', `/api/carteira/customers/${d.customer.id}`, { stateRegistration: 'abc' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PATCH', `/api/carteira/customers/${d.customer.id}`, { stateRegistration: 'isento', mobile: '(21) 99999-0000' })).statusCode).toBe(200);
    d = await detail(s, orderId);
    expect(d.pending).toEqual([]);
    expect(d.customer).toMatchObject({ state_registration: 'ISENTO', mobile: '(21) 99999-0000', address: { city: 'São Gonçalo', state: 'RJ' } });

    // dados da nota e a cobrança mudam pela tela do pedido
    const pt = await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { nfPresence: 9, tracking: 'BR123', extraInfo: 'Email: contas@021dental.com.br', internalNotes: 'entregar de manhã' });
    expect(pt.statusCode, pt.body).toBe(200);
    expect(pt.json().order).toMatchObject({ nf_presence: 9, tracking: 'BR123', cfop: '5102', extra_info: 'Email: contas@021dental.com.br' });
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '9999' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { payment: { mode: 'term', occurrence: 'nada' } })).json().error).toBe('invalid_occurrence');

    // a chave precisa conferir com dígito, modelo, série e número
    const k = nfKey(11);
    expect((await inv({ key: k.slice(0, 43) + String((Number(k[43]) + 1) % 10) })).json().error).toBe('invalid_key');
    expect((await inv({ key: nfKey(11, 1, '65') })).json().error).toBe('invalid_key');
    expect((await inv({ number: 12 })).json().error).toBe('invalid_key');
    expect((await inv({ series: 2 })).json().error).toBe('invalid_key');
    expect((await inv({ key: '123' })).statusCode).toBe(400);

    const ok = await inv();
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().receivablesCreated).toBe(3);
    expect(ok.json().order).toMatchObject({ nf_status: 'issued', nf_number: 11, nf_series: 1, nf_key: k, nf_issued_on: '2026-12-26' });
    expect(ok.json().receivables.map((r: any) => [r.number, r.due_date, r.amount_cents])).toEqual([[1, '2027-01-17', 3200], [2, '2027-01-24', 3200], [3, '2027-02-03', 3200]]);

    // as parcelas estão em Financeiro › Receitas, com a forma, a conta e a nota
    const rec = (await call(t.app, s, 'GET', '/api/finance/receitas?situations=open,overdue')).json();
    const mine = rec.rows.filter((r: any) => r.order_id === orderId);
    expect(mine).toHaveLength(3);
    expect(mine[0]).toMatchObject({ method_name: 'Boleto', account_name: 'Conta corrente', document: 'NF-e 11', issue_date: '2026-12-26' });

    // depois da nota: não registra de novo, não muda dados da nota nem a cobrança; rastreio e observações sim
    expect((await inv()).statusCode).toBe(409);
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '6102' })).json().error).toBe('invoice_issued');
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { nfModel: 'nfce' })).json().error).toBe('invoice_issued');
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { payment: { mode: 'cash', methodId } })).json().error).toBe('invoice_issued');
    expect((await call(t.app, s, 'PATCH', `/api/proposals/${proposalId}`, { payment: { mode: 'cash', methodId } })).json().error).toBe('invoice_issued');
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { tracking: 'BR999' })).json().order.tracking).toBe('BR999');
    // o banco também segura: o app não troca a chave direto
    await expect(t.db.withAuth({ tenantId: s.tenantId, userId: s.userId, role: 'owner' } as any,
      (c) => c.query('UPDATE orders SET nf_number = 99 WHERE id = $1', [orderId]))).rejects.toThrow(/nota emitida/);

    // a mesma chave não vale em outro pedido; lista de pedidos mostra a nota
    const second = await sale(s, { mode: 'cash', methodId });
    const d2 = await detail(s, second.orderId);
    if (d2.customer.id !== d.customer.id) await completeFiscal(s, second.orderId, '11.222.333/0001-81');
    else expect((await call(t.app, s, 'PATCH', `/api/orders/${second.orderId}`, { cfop: '5102' })).statusCode).toBe(200);
    expect((await call(t.app, s, 'POST', `/api/orders/${second.orderId}/invoice`, { number: 11, series: 1, key: k, issuedOn: '2026-12-26' })).json().error).toBe('duplicate_key');
    const listed = ((await call(t.app, s, 'GET', '/api/orders')).json() as any[]).find((x) => x.id === orderId);
    expect(listed).toMatchObject({ nf_status: 'issued', nf_number: 11 });
  });

  it('pedido que já tinha parcelas geradas não ganha parcelas repetidas ao registrar a nota', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const o = await options(s);
    const { orderId } = await sale(s, { mode: 'term', occurrence: '2x', baseDate: '2026-12-25', methodId: opt(o, 'method', 'Pix') });
    expect((await call(t.app, s, 'POST', `/api/orders/${orderId}/receivables`, { condition: '30/60' })).statusCode).toBe(201);
    await completeFiscal(s, orderId);
    const ok = await call(t.app, s, 'POST', `/api/orders/${orderId}/invoice`, { number: 5, series: 1, key: nfKey(5), issuedOn: '2026-12-26' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().receivablesCreated).toBe(0);
    expect(ok.json().receivables.filter((r: any) => r.status !== 'canceled')).toHaveLength(2);
  });

  it('pedido sem cobrança pede pagamento e forma; vendedor só vê o próprio pedido e não altera', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const vend = await addMember(t.app, s, 'seller');
    const { orderId } = await sale(s, undefined, vend);
    const d = await detail(vend, orderId);
    expect(d.canEdit).toBe(false);
    expect(keys(d)).toEqual(expect.arrayContaining(['pay_mode', 'method']));
    expect((await call(t.app, vend, 'PATCH', `/api/orders/${orderId}`, { cfop: '5102' })).statusCode).toBe(403);
    expect((await call(t.app, vend, 'POST', `/api/orders/${orderId}/invoice`, { number: 1, series: 1, key: nfKey(1), issuedOn: '2026-12-26' })).statusCode).toBe(403);
    const outro = await addMember(t.app, s, 'seller');
    expect((await call(t.app, outro, 'GET', `/api/orders/${orderId}`)).statusCode).toBe(404);

    // gerente completa a cobrança pela tela do pedido
    const o = await options(s);
    const p = await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { payment: { mode: 'term', occurrence: '30/40/51', methodId: opt(o, 'method', 'Boleto') } });
    expect(p.statusCode, p.body).toBe(200);
    expect(p.json().payment.installments).toHaveLength(3);
    expect(keys(p.json())).not.toContain('pay_mode');
  });

  it('uma empresa não vê o pedido de outra', async () => {
    const a = await signup(t.app);
    const b = await signup(t.app);
    const { orderId } = await sale(a, undefined);
    expect((await call(t.app, b, 'GET', `/api/orders/${orderId}`)).statusCode).toBe(404);
    expect((await call(t.app, b, 'PATCH', `/api/orders/${orderId}`, { cfop: '5102' })).statusCode).toBe(404);
  });
});
