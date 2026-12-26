import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

async function sql(text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: inject('dbUrls').owner });
  await c.connect();
  try { return (await c.query(text, values)).rows; } finally { await c.end(); }
}

const newProduct = async (s: Session, body: Record<string, unknown> = {}) => {
  const r = await call(t.app, s, 'POST', '/api/gestao/products', { sku: `P-${randomUUID().slice(0, 6)}`, name: 'Caixa 52 lts', priceCents: 1000, ...body });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().product as { id: string; name: string };
};
const defaultLoc = async (s: Session) => ((await call(t.app, s, 'GET', '/api/stock/locations')).json().items as any[]).find((l) => l.is_default).id as string;
const stockIn = async (s: Session, productId: string, quantity: number) => {
  const r = await call(t.app, s, 'POST', '/api/stock/movements', { kind: 'in', productId, locationId: await defaultLoc(s), quantity });
  expect(r.statusCode, r.body).toBe(201);
};
const setMin = (s: Session, id: string, minStock: number | null) => call(t.app, s, 'PUT', `/api/gestao/products/${id}/min-stock`, { minStock });
const settings = (s: Session, body: Record<string, unknown>) => call(t.app, s, 'PUT', '/api/stock/settings', body);
const row = async (s: Session, id: string, qs = '') => {
  const r = await call(t.app, s, 'GET', `/api/gestao/products?status=all${qs}`);
  expect(r.statusCode, r.body).toBe(200);
  return (r.json().rows as any[]).find((x) => x.id === id);
};
/** Proposta enviada; accept=true aceita (vira pedido). Devolve a proposta e a resposta do aceite. */
async function sell(s: Session, items: { productId: string; quantity: number }[], accept = true, extra: Record<string, unknown> = {}) {
  const lead = await createLead(t.app, s, { name: `Cliente ${randomUUID().slice(0, 4)}` });
  const p = await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items, ...extra }, { 'idempotency-key': randomUUID() });
  expect(p.statusCode, p.body).toBe(201);
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.json().id}/send`)).statusCode).toBe(200);
  const acc = accept ? await call(t.app, s, 'POST', `/api/proposals/${p.json().id}/accept`) : null;
  return { proposal: p.json(), accepted: acc };
}
const orderOf = async (s: Session, proposalId: string) =>
  ((await call(t.app, s, 'GET', '/api/orders')).json() as any[]).find((o) => o.proposal_id === proposalId);
const profileOf = async (userId: string) => (await sql('SELECT profile_id FROM users WHERE id = $1', [userId]))[0].profile_id as string;

describe('Indicadores de estoque (EA, SC, ED, EM, NP/NC)', () => {
  it('SC soma os pedidos aceitos sem nota; ED = EA − SC; necessidade = EM − ED, de produção ou de compra', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const own = await newProduct(s, { productionType: 'own' });
    const third = await newProduct(s, { productionType: 'third' });
    const svc = await newProduct(s, { productType: 'service' });
    await stockIn(s, own.id, 10);
    await stockIn(s, third.id, 4);
    expect((await setMin(s, own.id, 8)).json()).toEqual({ ea: 10, sc: 0, ed: 10, em: 8, need: 0, need_kind: 'np' });
    expect((await setMin(s, third.id, 5)).statusCode).toBe(200);

    // proposta só enviada não compromete; aceita (vira pedido) compromete
    const a = await sell(s, [{ productId: own.id, quantity: 3 }, { productId: own.id, quantity: 1.5 }, { productId: svc.id, quantity: 1 }], false);
    expect(await row(s, own.id)).toMatchObject({ ea: 10, sc: 0, ed: 10 });
    expect((await call(t.app, s, 'POST', `/api/proposals/${a.proposal.id}/accept`)).statusCode).toBe(200);
    await sell(s, [{ productId: third.id, quantity: 6 }]);

    expect(await row(s, own.id)).toMatchObject({ ea: 10, sc: 4.5, ed: 5.5, em: 8, need: 2.5, need_kind: 'np', total_stock: 10 });
    expect(await row(s, third.id)).toMatchObject({ ea: 4, sc: 6, ed: -2, em: 5, need: 7, need_kind: 'nc' });
    expect(await row(s, svc.id)).toMatchObject({ ed: null });
    expect('sc' in (await row(s, svc.id))).toBe(false);

    // detalhe do produto e de onde vem o SC
    const d = (await call(t.app, s, 'GET', `/api/gestao/products/${own.id}`)).json();
    expect(d.levels).toEqual({ ea: 10, sc: 4.5, ed: 5.5, em: 8, need: 2.5, need_kind: 'np' });
    expect(d.product.min_stock).toBe(8);
    expect(d.stock).toEqual({ view: true, move: true, min: true });
    const cm = (await call(t.app, s, 'GET', `/api/gestao/products/${own.id}/commitments`)).json();
    expect(cm).toHaveLength(1);
    expect(cm[0]).toMatchObject({ proposal_number: a.proposal.number, qty: 4.5 });

    // filtros e ordem pelos indicadores
    const ids = async (qs: string) => ((await call(t.app, s, 'GET', `/api/gestao/products?${qs}`)).json().rows as any[]).map((r) => r.id);
    expect((await ids('level=below_min')).sort()).toEqual([own.id, third.id].sort());
    expect(await ids('level=short')).toEqual([third.id]);
    expect((await ids('level=committed')).sort()).toEqual([own.id, third.id].sort());
    expect((await ids('sort=need&dir=desc')).slice(0, 2)).toEqual([third.id, own.id]);
    expect((await ids('sort=ed&dir=asc'))[0]).toBe(third.id);

    // disponível para a proposta e o pedido (o próprio pedido não conta)
    const av = (await call(t.app, s, 'GET', `/api/stock/availability?ids=${own.id},${svc.id}`)).json();
    expect(av).toEqual({ oversell: 'warn', label: 'ED', items: { [own.id]: 5.5 } });
    const av2 = (await call(t.app, s, 'GET', `/api/stock/availability?ids=${own.id}&proposalId=${a.proposal.id}`)).json();
    expect(av2.items[own.id]).toBe(10);

    // mínimo inválido
    for (const v of [-1, 1.0001, 2e9]) expect((await setMin(s, own.id, v)).statusCode, String(v)).toBe(400);
    expect((await setMin(s, randomUUID(), 1)).statusCode).toBe(404);
    expect(await row(s, own.id)).toMatchObject({ em: 8 });
    expect((await setMin(s, own.id, null)).json()).toMatchObject({ em: null, need: 0 });
  });

  it('a fase do pedido que compromete é escolhida pelo administrador; a nota tira do SC e do EA', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const p = await newProduct(s);
    await stockIn(s, p.id, 10);
    const st1 = (await call(t.app, s, 'POST', '/api/order-stages', { name: 'Análise' })).json();
    const st2 = (await call(t.app, s, 'POST', '/api/order-stages', { name: 'Separação' })).json();
    expect((await settings(s, { commitStageId: st2.id })).statusCode).toBe(200);

    const { proposal } = await sell(s, [{ productId: p.id, quantity: 4 }]);
    const o = await orderOf(s, proposal.id);
    expect(o.stage_id).toBe(st1.id);
    expect(await row(s, p.id)).toMatchObject({ ea: 10, sc: 0, ed: 10 });

    const d = (await call(t.app, s, 'GET', `/api/orders/${o.id}`)).json();
    await call(t.app, s, 'PUT', `/api/gestao/customers/${d.customer.id}/credit`, { creditCents: 0 });
    expect((await call(t.app, s, 'POST', `/api/orders/${o.id}/stage`, { stageId: st2.id })).statusCode).toBe(200);
    expect(await row(s, p.id)).toMatchObject({ ea: 10, sc: 4, ed: 6 });
    // voltou de fase: deixa de comprometer
    expect((await call(t.app, s, 'POST', `/api/orders/${o.id}/stage`, { stageId: st1.id })).statusCode).toBe(200);
    expect(await row(s, p.id)).toMatchObject({ sc: 0 });

    // sem fase escolhida (padrão): compromete desde o aceite
    expect((await settings(s, { commitStageId: null })).statusCode).toBe(200);
    expect(await row(s, p.id)).toMatchObject({ sc: 4, ed: 6 });

    // fase apagada: volta ao padrão sozinha
    expect((await settings(s, { commitStageId: st2.id })).statusCode).toBe(200);
    await sql('DELETE FROM order_stages WHERE id = $1', [st2.id]);
    expect((await call(t.app, s, 'GET', '/api/stock/settings')).json().commitStageId).toBeNull();

    // nota registrada (rota real): sai do comprometido e do estoque atual; o disponível não muda
    await sql('UPDATE stock_settings SET commit_stage_id = NULL');
    const opts = (await call(t.app, s, 'GET', '/api/proposals/payment-options')).json();
    const method = opts.items.find((x: any) => x.kind === 'method' && x.name === 'Pix').id;
    const prod = await newProduct(s, { ncm: '90184912' });
    await stockIn(s, prod.id, 10);
    const { proposal: pr } = await sell(s, [{ productId: prod.id, quantity: 4 }], false, { payment: { mode: 'cash', methodId: method } });
    expect((await call(t.app, s, 'POST', `/api/proposals/${pr.id}/accept`)).statusCode).toBe(200);
    const on = await orderOf(s, pr.id);
    const dn = (await call(t.app, s, 'GET', `/api/orders/${on.id}`)).json();
    await call(t.app, s, 'PATCH', `/api/carteira/customers/${dn.customer.id}`, { cnpj: '33.751.327/0001-54', stateRegistration: 'isento' });
    await call(t.app, s, 'PUT', `/api/carteira/customers/${dn.customer.id}/address`, { zip: '24430-000', street: 'Rua A', number: '1', district: 'Centro', city: 'São Gonçalo', state: 'RJ' });
    await call(t.app, s, 'PUT', `/api/gestao/customers/${dn.customer.id}/credit`, { creditCents: 0 });
    await call(t.app, s, 'PATCH', `/api/orders/${on.id}`, { cfop: '5102' });
    expect(await row(s, prod.id)).toMatchObject({ ea: 10, sc: 4, ed: 6 });
    const key = (() => {
      const body = '33' + '2612' + '11222333000181' + '55' + '001' + '000000077' + '1' + '12345678';
      let sum = 0; let w = 2;
      for (let i = body.length - 1; i >= 0; i--) { sum += Number(body[i]) * w; w = w === 9 ? 2 : w + 1; }
      const r = sum % 11; return body + String(r < 2 ? 0 : 11 - r);
    })();
    const inv = await call(t.app, s, 'POST', `/api/orders/${on.id}/invoice`, { number: 77, series: 1, key, issuedOn: '2026-12-25' });
    expect(inv.statusCode, inv.body).toBe(200);
    expect(await row(s, prod.id)).toMatchObject({ ea: 6, sc: 0, ed: 6 });
  });

  it('venda além do disponível: não avisar, avisar (padrão) ou bloquear o aceite e a fase que compromete', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const p = await newProduct(s);
    await stockIn(s, p.id, 5);

    // avisar (padrão): aceita mesmo sem disponível
    const w = await sell(s, [{ productId: p.id, quantity: 4 }]);
    expect(w.accepted!.statusCode).toBe(200);

    expect((await settings(s, { oversell: 'block' })).statusCode).toBe(200);
    const b = await sell(s, [{ productId: p.id, quantity: 2 }]);
    expect(b.accepted!.statusCode).toBe(422);
    expect(b.accepted!.json()).toMatchObject({ error: 'insufficient_stock' });
    expect(b.accepted!.json().message).toContain('disponível 1');
    // nada ficou pela metade: a proposta continua enviada e sem pedido
    expect((await call(t.app, s, 'GET', `/api/proposals/${b.proposal.id}`)).json().status).toBe('sent');
    expect(await orderOf(s, b.proposal.id)).toBeUndefined();
    // cabe no disponível: aceita
    expect((await sell(s, [{ productId: p.id, quantity: 1 }])).accepted!.statusCode).toBe(200);
    expect(await row(s, p.id)).toMatchObject({ ea: 5, sc: 5, ed: 0 });

    // com fase que compromete: o aceite passa e o bloqueio fica na fase
    const st1 = (await call(t.app, s, 'POST', '/api/order-stages', { name: 'Análise' })).json();
    const st2 = (await call(t.app, s, 'POST', '/api/order-stages', { name: 'Separação' })).json();
    expect((await settings(s, { commitStageId: st2.id })).statusCode).toBe(200);
    const c = await sell(s, [{ productId: p.id, quantity: 3 }]);
    expect(c.accepted!.statusCode).toBe(200);
    const o = await orderOf(s, c.proposal.id);
    const d = (await call(t.app, s, 'GET', `/api/orders/${o.id}`)).json();
    await call(t.app, s, 'PUT', `/api/gestao/customers/${d.customer.id}/credit`, { creditCents: 0 });
    // os outros pedidos estão na primeira fase (antes de comprometer): há 5 disponíveis
    expect(await row(s, p.id)).toMatchObject({ sc: 0, ed: 5 });
    expect((await call(t.app, s, 'POST', `/api/orders/${o.id}/stage`, { stageId: st2.id })).statusCode).toBe(200);
    const other = await orderOf(s, w.proposal.id);
    await call(t.app, s, 'PUT', `/api/gestao/customers/${(await call(t.app, s, 'GET', `/api/orders/${other.id}`)).json().customer.id}/credit`, { creditCents: 0 });
    const r = await call(t.app, s, 'POST', `/api/orders/${other.id}/stage`, { stageId: st2.id });
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('insufficient_stock');
    expect((await orderOf(s, w.proposal.id)).stage_id).toBe(st1.id);

    // não avisar nem bloquear
    expect((await settings(s, { oversell: 'none' })).statusCode).toBe(200);
    expect((await call(t.app, s, 'POST', `/api/orders/${other.id}/stage`, { stageId: st2.id })).statusCode).toBe(200);
    expect(await row(s, p.id)).toMatchObject({ sc: 7, ed: -2 });
    expect((await call(t.app, s, 'GET', `/api/stock/availability?ids=${p.id}`)).json()).toMatchObject({ oversell: 'none', items: { [p.id]: -2 } });
  });

  it('aviso de mínimo: só quando o disponível cruza para baixo; para quem o administrador escolher', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const manager = await addMember(t.app, s, 'manager');
    const seller = await addMember(t.app, s, 'seller');
    const p = await newProduct(s, { name: 'Caixa hortifruti', unit: 'cx', productionType: 'own' });
    await stockIn(s, p.id, 10);
    await setMin(s, p.id, 6);
    const notes = async (u: Session) => ((await call(t.app, u, 'GET', '/api/notifications')).json().notifications as any[])
      .filter((n) => n.title.startsWith('Estoque abaixo do mínimo'));

    await sell(s, [{ productId: p.id, quantity: 3 }]); // ED 7: ainda acima
    expect(await notes(manager)).toHaveLength(0);
    await sell(s, [{ productId: p.id, quantity: 2 }]); // ED 5: cruzou
    const [n] = await notes(manager);
    expect(n.title).toBe('Estoque abaixo do mínimo: Caixa hortifruti');
    expect(n.body).toBe('ED (disponível) 5 CX · EM (mínimo) 6 CX · NP (produzir) 1 CX. EA (atual) 10 CX, SC (comprometido) 5 CX.');
    expect(await notes(s)).toHaveLength(1);
    expect(await notes(seller)).toHaveLength(0);
    // continua abaixo: não repete
    await call(t.app, s, 'POST', '/api/stock/movements', { kind: 'out', productId: p.id, locationId: await defaultLoc(s), quantity: 1 });
    expect(await notes(manager)).toHaveLength(1);
    // voltou para cima e caiu de novo (saída manual): avisa de novo
    await stockIn(s, p.id, 5);
    await call(t.app, s, 'POST', '/api/stock/movements', { kind: 'adjust', productId: p.id, locationId: await defaultLoc(s), quantity: 8 });
    expect(await notes(manager)).toHaveLength(2);

    // aviso só para o perfil do vendedor; e depois desligado
    await stockIn(s, p.id, 10);
    expect((await settings(s, { perm: { alert: [await profileOf(seller.userId)] } })).statusCode).toBe(200);
    await setMin(s, p.id, 20); // subir o mínimo também pode cruzar
    expect(await notes(seller)).toHaveLength(1);
    expect(await notes(manager)).toHaveLength(2);
    expect((await settings(s, { minAlert: false })).statusCode).toBe(200);
    await setMin(s, p.id, 0);
    await setMin(s, p.id, 30);
    expect(await notes(seller)).toHaveLength(1);
  });

  it('quem vê o quê: sem "ver saldos" só o disponível; administrador libera por perfil o que cada um faz', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    const manager = await addMember(t.app, s, 'manager');
    const admin = await addMember(t.app, s, 'admin');
    const p = await newProduct(s);
    await stockIn(s, p.id, 10);
    await setMin(s, p.id, 4);
    await sell(s, [{ productId: p.id, quantity: 3 }]);

    // padrão: todos veem os saldos; movimentar e mínimo, gerente para cima
    expect(await row(seller, p.id)).toMatchObject({ ea: 10, sc: 3, ed: 7, em: 4 });
    expect((await call(t.app, seller, 'POST', '/api/stock/movements', { kind: 'in', productId: p.id, locationId: await defaultLoc(s), quantity: 1 })).statusCode).toBe(403);
    expect((await setMin(seller, p.id, 1)).statusCode).toBe(403);
    expect((await call(t.app, seller, 'GET', '/api/stock/settings')).json().can).toEqual({ view: true, move: false, min: false, configure: false });
    expect((await setMin(manager, p.id, 5)).statusCode).toBe(200);

    // só o administrador configura; o gerente e o vendedor não veem perfis nem regras internas
    expect((await settings(manager, { oversell: 'block' })).statusCode).toBe(403);
    expect((await settings(seller, { oversell: 'block' })).statusCode).toBe(403);
    const sv = (await call(t.app, seller, 'GET', '/api/stock/settings')).json();
    expect('profiles' in sv || 'perm' in sv).toBe(false);
    expect((await settings(admin, { labels: { ea: 'ATU' } })).statusCode).toBe(200);

    // ver saldos só para o perfil do gerente: vendedor vê só o disponível
    const mp = await profileOf(manager.userId);
    const sp = await profileOf(seller.userId);
    expect((await settings(s, { perm: { view: [mp] } })).statusCode).toBe(200);
    const sr = await row(seller, p.id);
    expect(sr.ed).toBe(7);
    for (const k of ['ea', 'sc', 'em', 'need', 'total_stock', 'balances']) expect(k in sr, k).toBe(false);
    const list = (await call(t.app, seller, 'GET', '/api/gestao/products?sort=total&level=below_min&balance=negative')).json();
    expect(list.rows.map((r: any) => r.id)).toEqual([p.id]); // filtros que revelam o saldo são ignorados
    expect(list.locations).toEqual([]);
    const sd = (await call(t.app, seller, 'GET', `/api/gestao/products/${p.id}`)).json();
    expect(sd.levels).toEqual({ ed: 7 });
    expect('balances' in sd).toBe(false);
    expect(sd.product.min_stock).toBeUndefined();
    expect((await call(t.app, seller, 'GET', `/api/gestao/products/${p.id}/commitments`)).statusCode).toBe(403);
    expect((await call(t.app, seller, 'GET', `/api/gestao/products/${p.id}/movements`)).statusCode).toBe(403);
    expect((await call(t.app, seller, 'GET', `/api/stock/availability?ids=${p.id}`)).json().items[p.id]).toBe(7);
    expect(await row(manager, p.id)).toMatchObject({ ea: 10, sc: 3 });

    // movimentar e definir o mínimo: só o perfil do vendedor (o gerente perde)
    expect((await settings(s, { perm: { move: [sp], min: [sp] } })).statusCode).toBe(200);
    const loc = await defaultLoc(s);
    expect((await call(t.app, seller, 'POST', '/api/stock/movements', { kind: 'in', productId: p.id, locationId: loc, quantity: 1 })).statusCode).toBe(201);
    expect((await call(t.app, manager, 'POST', '/api/stock/movements', { kind: 'in', productId: p.id, locationId: loc, quantity: 1 })).statusCode).toBe(403);
    expect((await call(t.app, manager, 'POST', '/api/stock/locations', { code: 'FIL', name: 'Filial' })).statusCode).toBe(403);
    expect((await setMin(seller, p.id, 2)).statusCode).toBe(200);
    expect((await setMin(manager, p.id, 2)).statusCode).toBe(403);
    // o vendedor com "mínimo" e sem "ver saldos" enxerga o mínimo que define, não o resto
    expect(await row(seller, p.id)).toMatchObject({ ed: 8, em: 2 });
    // o banco segura também: o gerente não grava movimento direto
    await expect(sql(`SET ROLE g360_app; SELECT set_config('app.tenant_id', $1, false), set_config('app.user_id', $2, false), set_config('app.role', 'manager', false);
      INSERT INTO stock_movements (tenant_id, product_id, location_id, quantity, kind) VALUES ($1, $3, $4, 1, 'in')`, [s.tenantId, manager.userId, p.id, loc]))
      .rejects.toThrow();
    // administrador e proprietário sempre podem
    expect((await call(t.app, admin, 'POST', '/api/stock/movements', { kind: 'in', productId: p.id, locationId: loc, quantity: 1 })).statusCode).toBe(201);
    // migração de inventário segue a mesma permissão
    expect((await call(t.app, manager, 'POST', '/api/migrations', { kind: 'inventario', fileName: 'a.csv', total: 1 })).statusCode).toBe(403);

    // validações
    expect((await settings(s, { labels: { ea: 'ED' } })).json().error).toBe('duplicate_label');
    expect((await settings(s, { labels: { ea: 'ESTOQUE' } })).statusCode).toBe(400);
    expect((await settings(s, { commitStageId: randomUUID() })).json().error).toBe('invalid_stage');
    expect((await settings(s, { perm: { view: [randomUUID()] } })).json().error).toBe('invalid_profile');
    expect((await settings(s, { oversell: 'talvez' })).statusCode).toBe(400);
    expect((await settings(s, { hidden: ['sc', 'ed'] })).statusCode).toBe(200);
    const got = (await call(t.app, s, 'GET', '/api/stock/settings')).json();
    expect(got).toMatchObject({ labels: { ea: 'ATU', ed: 'ED' }, hidden: ['sc'], perm: { view: [mp], move: [sp], min: [sp], alert: null } });
    // volta ao padrão
    expect((await settings(s, { perm: { view: null } })).statusCode).toBe(200);
    expect(await row(seller, p.id)).toMatchObject({ ea: 12 });

    // outra empresa: nada disso vaza
    const s2 = await signup(t.app, { planCode: 'pro' });
    const g2 = (await call(t.app, s2, 'GET', '/api/stock/settings')).json();
    expect(g2).toMatchObject({ labels: { ea: 'EA' }, hidden: [], oversell: 'warn', perm: { view: null, move: null } });
    expect((await call(t.app, s2, 'GET', `/api/gestao/products/${p.id}/commitments`)).json()).toEqual([]);
    expect((await call(t.app, s2, 'GET', `/api/stock/availability?ids=${p.id}`)).json().items).toEqual({});
  });
});
