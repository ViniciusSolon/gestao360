import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { addDays, todaySP } from '../src/lib/carteira.js';

/** Organização › Parâmetros: padrões da empresa e exclusão de opções criadas errado. */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const TODAY = todaySP();
const D = (n: number) => addDays(TODAY, n);
type Opt = { id: string; kind: string; name: string; active: boolean };
const ok = async (p: Promise<{ statusCode: number; body: string; json: () => any }>, code = 200) => {
  const r = await p;
  expect(r.statusCode, r.body).toBe(code);
  return r.json();
};
const opts = async (s: Session) => (await ok(call(t.app, s, 'GET', '/api/finance/options'))).items as Opt[];
const optId = async (s: Session, kind: string, name: string) => (await opts(s)).find((o) => o.kind === kind && o.name === name)!.id;

describe('Parâmetros da empresa', () => {
  it('padrões; só admin altera; seção validada e guardada; Extrato e Fluxo abrem no padrão da empresa', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    const manager = await addMember(t.app, s, 'manager');

    const d = await ok(call(t.app, seller, 'GET', '/api/params'));
    expect(d.canEdit).toBe(false);
    expect(d.params.conciliacao).toEqual({ movementDays: 5, titleDays: 15, autoDays: 3 });
    expect(d.params.extrato).toEqual({ period: 'month' });
    expect(d.params.vendas.lostReasons).toContain('Preço alto');

    const body = { conciliacao: { movementDays: 7, titleDays: 20, autoDays: 1 } };
    expect((await call(t.app, seller, 'PUT', '/api/params', body)).statusCode).toBe(403);
    expect((await call(t.app, manager, 'PUT', '/api/params', body)).statusCode).toBe(403);
    // fora dos limites, seção incompleta, motivo repetido ou "Outro": recusado
    expect((await call(t.app, s, 'PUT', '/api/params', { conciliacao: { movementDays: 99, titleDays: 20, autoDays: 1 } })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/params', { conciliacao: { movementDays: 7 } })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/params', { vendas: { lostReasons: ['Preço', 'preço'] } })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/params', { vendas: { lostReasons: ['Outro'] } })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/params', { qualquer: 1 })).statusCode).toBe(400);

    const saved = await ok(call(t.app, s, 'PUT', '/api/params', body));
    expect(saved.params.conciliacao).toEqual(body.conciliacao);
    await ok(call(t.app, s, 'PUT', '/api/params', { extrato: { period: 'next30' }, fluxo: { horizon: 90, scenario: 'all' }, vendas: { lostReasons: ['Sem estoque', 'Preço alto'] } }));
    const after = await ok(call(t.app, seller, 'GET', '/api/params'));
    // a seção salva antes continua (uma seção não apaga a outra)
    expect(after.params).toEqual({
      conciliacao: body.conciliacao,
      extrato: { period: 'next30' },
      fluxo: { horizon: 90, scenario: 'all' },
      vendas: { lostReasons: ['Sem estoque', 'Preço alto'] },
    });

    const ext = await ok(call(t.app, s, 'GET', '/api/gestao/extrato'));
    expect([ext.from, ext.to]).toEqual([TODAY, D(29)]);
    // período pedido explicitamente vence o padrão
    const ext2 = await ok(call(t.app, s, 'GET', `/api/gestao/extrato?from=${D(-3)}&to=${D(3)}`));
    expect([ext2.from, ext2.to]).toEqual([D(-3), D(3)]);
    const fc = await ok(call(t.app, s, 'GET', '/api/gestao/fluxo-caixa'));
    expect([fc.horizon, fc.scenario]).toEqual([90, 'all']);
    const fc2 = await ok(call(t.app, s, 'GET', '/api/gestao/fluxo-caixa?horizon=30&scenario=confirmed'));
    expect([fc2.horizon, fc2.scenario]).toEqual([30, 'confirmed']);

    const audit = (await t.db.platform.query(`SELECT metadata FROM audit_log WHERE action = 'params.updated' ORDER BY created_at`)).rows;
    expect(audit.map((r) => r.metadata.sections)).toEqual([['conciliacao'], ['extrato', 'fluxo', 'vendas']]);
  });

  it('a conciliação usa os prazos da empresa', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const cc = await optId(s, 'account', 'Conta corrente');
    // lançamento avulso 4 dias antes da linha do banco
    await ok(call(t.app, s, 'POST', '/api/gestao/fluxo-caixa/lancamentos', { direction: 'out', accountId: cc, amountCents: 42_00, date: D(-5), description: 'Tarifa' }), 201);
    const ofx = `OFXHEADER:100\nDATA:OFXSGML\nCHARSET:1252\n\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${D(-1).replaceAll('-', '')}<TRNAMT>-42.00<FITID>A1<MEMO>TARIFA</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
    await ok(call(t.app, s, 'POST', '/api/gestao/conciliacao/importar', { accountId: cc, fileName: 'x.ofx', content: Buffer.from(ofx, 'latin1').toString('base64') }), 201);
    const sug = async () => (await ok(call(t.app, s, 'GET', `/api/gestao/conciliacao?accountId=${cc}&tab=pending`))).lines[0].suggestion;
    expect(await sug()).toBeTruthy(); // padrão: até 5 dias
    await ok(call(t.app, s, 'PUT', '/api/params', { conciliacao: { movementDays: 2, titleDays: 15, autoDays: 1 } }));
    expect(await sug()).toBeFalsy();
  });
});

describe('Excluir opção das listas', () => {
  it('sem uso some; em uso pede a substituta e passa tudo para ela; regras de conta e de lista', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    const cust = (await call(t.app, s, 'POST', '/api/carteira/customers', { name: 'Cliente A' })).json().id;
    await opts(s); // as listas iniciais são criadas na primeira leitura

    // criada errado e sem uso: some
    const wrong = (await ok(call(t.app, s, 'POST', '/api/finance/options', { kind: 'center', name: 'Lojja 1' }), 201)).id;
    expect((await ok(call(t.app, s, 'GET', `/api/finance/options/${wrong}/uso`))).inUse).toBe(false);
    expect((await call(t.app, seller, 'DELETE', `/api/finance/options/${wrong}`)).statusCode).toBe(403);
    await ok(call(t.app, s, 'DELETE', `/api/finance/options/${wrong}`));
    expect((await opts(s)).some((o) => o.id === wrong)).toBe(false);
    expect((await call(t.app, s, 'DELETE', `/api/finance/options/${wrong}`)).statusCode).toBe(404);

    // em uso: título, baixa e proposta
    const pix = await optId(s, 'method', 'Pix');
    const boleto = await optId(s, 'method', 'Boleto');
    const caixa = await optId(s, 'account', 'Caixa');
    const cc = await optId(s, 'account', 'Conta corrente');
    const cat = (await ok(call(t.app, s, 'POST', '/api/finance/options', { kind: 'category_in', name: 'Venda errada' }), 201)).id;
    const catOk = await optId(s, 'category_in', (await opts(s)).find((o) => o.kind === 'category_in' && o.id !== cat)!.name);
    const rec = (await ok(call(t.app, s, 'POST', '/api/finance/receitas', { partyId: cust, description: 'Venda', issueDate: D(-5), dueDate: D(-1), subtotalCents: 100_00, accountId: caixa, methodId: pix, categoryId: cat }), 201))[0].id;
    await ok(call(t.app, s, 'POST', `/api/finance/receitas/${rec}/payments`, { amountCents: 40_00, paidOn: D(-1) }), 201);

    const uso = await ok(call(t.app, s, 'GET', `/api/finance/options/${pix}/uso`));
    expect(uso).toMatchObject({ inUse: true, blocked: false, canReplace: true, items: [{ what: 'receivables', n: 1 }] });
    const del = (id: string, q = '') => call(t.app, s, 'DELETE', `/api/finance/options/${id}${q}`);
    expect((await del(pix)).json().error).toBe('in_use');
    // substituta de outra lista, ela mesma, ou desativada: recusada
    expect((await del(pix, `?replaceWith=${caixa}`)).statusCode).toBe(422);
    expect((await del(pix, `?replaceWith=${pix}`)).statusCode).toBe(422);
    await ok(call(t.app, s, 'PATCH', `/api/finance/options/${boleto}`, { active: false }));
    expect((await del(pix, `?replaceWith=${boleto}`)).statusCode).toBe(422);
    await ok(call(t.app, s, 'PATCH', `/api/finance/options/${boleto}`, { active: true }));

    await ok(del(pix, `?replaceWith=${boleto}`));
    await ok(del(cat, `?replaceWith=${catOk}`));
    const r = (await t.db.platform.query('SELECT method_id, category_id, paid_cents FROM receivables WHERE id = $1', [rec])).rows[0];
    expect(r).toEqual({ method_id: boleto, category_id: catOk, paid_cents: '4000' });
    expect((await opts(s)).some((o) => o.id === pix || o.id === cat)).toBe(false);
    const a = (await t.db.platform.query(`SELECT metadata FROM audit_log WHERE action = 'finance.option_deleted' ORDER BY created_at`)).rows.map((x) => x.metadata);
    expect(a).toEqual([
      { kind: 'center', name: 'Lojja 1', replaceWith: null },
      { kind: 'method', name: 'Pix', replaceWith: boleto },
      { kind: 'category_in', name: 'Venda errada', replaceWith: catOk },
    ]);

    // conta em uso: título e baixa passam juntos para a outra conta
    const banco = (await ok(call(t.app, s, 'POST', '/api/finance/options', { kind: 'account', name: 'Banco errado' }), 201)).id;
    const rec2 = (await ok(call(t.app, s, 'POST', '/api/finance/receitas', { partyId: cust, description: 'Venda 2', issueDate: D(-5), dueDate: D(-1), subtotalCents: 50_00, accountId: banco }), 201))[0].id;
    await ok(call(t.app, s, 'POST', `/api/finance/receitas/${rec2}/payments`, { amountCents: 50_00, paidOn: D(-1) }), 201);
    await ok(del(banco, `?replaceWith=${cc}`));
    expect((await t.db.platform.query('SELECT account_id FROM receivables WHERE id = $1', [rec2])).rows[0].account_id).toBe(cc);
    expect((await t.db.platform.query('SELECT account_id FROM receivable_payments WHERE receivable_id = $1', [rec2])).rows[0].account_id).toBe(cc);

    // conta com saldo inicial ou transferência: não sai (desativar)
    await ok(call(t.app, s, 'PUT', `/api/gestao/fluxo-caixa/contas/${caixa}/saldo-inicial`, { openingCents: 10_00, openingDate: D(-10) }));
    expect((await ok(call(t.app, s, 'GET', `/api/finance/options/${caixa}/uso`))).blocked).toBe(true);
    expect((await del(caixa, `?replaceWith=${cc}`)).json().error).toBe('account_has_history');

    // a lista não fica vazia
    const centers = (await opts(s)).filter((o) => o.kind === 'center');
    for (const c of centers.slice(1)) await ok(del(c.id));
    expect((await del(centers[0].id)).json().error).toBe('last_option');
  });

  it('categoria de produto: em uso passa para outra ou deixa os produtos sem categoria', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const mk = async (name: string) => (await ok(call(t.app, s, 'POST', '/api/gestao/product-categories', { name }), 201)).id as string;
    const a = await mk('Bebiddas');
    const b = await mk('Bebidas');
    const c = await mk('Limpeza');
    const prod = async (name: string, categoryId: string) => (await ok(call(t.app, s, 'POST', '/api/gestao/products', { name, sku: name.toUpperCase(), priceCents: 10_00, categoryId }), 201));
    const p1 = await prod('Suco', a);
    const p2 = await prod('Sabão', c);
    const pid = (x: any) => x.product?.id ?? x.id;
    const catOf = async (x: any) => (await t.db.platform.query('SELECT category_id FROM products WHERE id = $1', [pid(x)])).rows[0].category_id;

    const del = (id: string, q = '') => call(t.app, s, 'DELETE', `/api/gestao/product-categories/${id}${q}`);
    expect((await ok(call(t.app, s, 'GET', `/api/gestao/product-categories/${a}/uso`))).items).toEqual([{ what: 'products', label: 'produto', n: 1 }]);
    expect((await del(a)).json().error).toBe('in_use');
    await ok(del(a, `?replaceWith=${b}`));
    expect(await catOf(p1)).toBe(b);
    await ok(del(c, '?clear=1'));
    expect(await catOf(p2)).toBeNull();
    const left = (await ok(call(t.app, s, 'GET', '/api/gestao/product-categories'))).items.map((x: any) => x.name);
    expect(left).toEqual(['Bebidas']);
  });

  it('pedido com nota emitida: a troca da opção excluída vale (só o rótulo); a cobrança continua travada', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await opts(s);
    const pix = await optId(s, 'method', 'Pix');
    const boleto = await optId(s, 'method', 'Boleto');
    const prod = await createProduct(t.app, s, { priceCents: 4800, taxRateBp: 0, ncm: '03028990' });
    const lead = (await createLead(t.app, s, { name: '021 Dental' })).id;
    const p = await ok(call(t.app, s, 'POST', '/api/proposals', { leadId: lead, items: [{ productId: prod.id, quantity: 2 }], payment: { mode: 'cash', methodId: pix } },
      { 'idempotency-key': randomUUID() }), 201);
    await ok(call(t.app, s, 'POST', `/api/proposals/${p.id}/send`));
    await ok(call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`));
    const orderId = ((await ok(call(t.app, s, 'GET', '/api/orders'))) as any[]).find((x) => x.proposal_id === p.id).id;
    const cid = (await ok(call(t.app, s, 'GET', `/api/orders/${orderId}`))).customer.id;
    await ok(call(t.app, s, 'PATCH', `/api/carteira/customers/${cid}`, { cnpj: '33.751.327/0001-54', stateRegistration: 'ISENTO' }));
    await ok(call(t.app, s, 'PUT', `/api/carteira/customers/${cid}/address`, { zip: '24430-000', street: 'Rua Gôndola', number: '243', district: 'Raul Veiga', city: 'São Gonçalo', state: 'RJ' }));
    await ok(call(t.app, s, 'PUT', `/api/gestao/customers/${cid}/credit`, { creditCents: 200000 }));
    await ok(call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '5102' }));
    await ok(call(t.app, s, 'POST', `/api/orders/${orderId}/invoice`, { number: 11, series: 1, key: nfKey(11), issuedOn: '2026-12-26' }));

    await ok(call(t.app, s, 'DELETE', `/api/finance/options/${pix}?replaceWith=${boleto}`));
    expect((await t.db.platform.query('SELECT pay_method_id, pay_mode FROM proposals WHERE id = $1', [p.id])).rows[0]).toEqual({ pay_method_id: boleto, pay_mode: 'cash' });
    const recs = (await t.db.platform.query('SELECT DISTINCT method_id FROM receivables')).rows;
    expect(recs).toEqual([{ method_id: boleto }]);
    // pelo app, a cobrança do pedido com nota continua sem mudar
    expect((await call(t.app, s, 'PATCH', `/api/proposals/${p.id}`, { payment: { mode: 'term', occurrence: '2x', methodId: boleto } })).json().error).toBe('invoice_issued');
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { payment: { mode: 'cash', methodId: await optId(s, 'method', 'Dinheiro') } })).json().error).toBe('invoice_issued');
  });
});

/** Chave de acesso com dígito verificador certo (mesma conta de pedido-nota.spec.ts). */
function nfKey(number: number, series = 1, model = '55') {
  const body = `33` + `2612` + `11222333000181` + model + String(series).padStart(3, '0') + String(number).padStart(9, '0') + '1' + '12345678';
  let sum = 0;
  let w = 2;
  for (let i = body.length - 1; i >= 0; i--) { sum += Number(body[i]) * w; w = w === 9 ? 2 : w + 1; }
  const r = sum % 11;
  return body + String(r < 2 ? 0 : 11 - r);
}
