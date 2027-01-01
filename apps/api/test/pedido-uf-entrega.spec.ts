import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { csvCell } from '../src/modules/orders.js';

/**
 * UF de entrega no pedido (migration 074): campo próprio no lugar de "entrega MG" na observação,
 * com filtro na lista/kanban e exportação para o BI. Banco real, com RLS.
 */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

/** Proposta enviada e aceita (vira pedido). */
async function sale(s: Session, leadId: string, productBy: Session = s) {
  const prod = await createProduct(t.app, productBy);
  const p = (await call(t.app, s, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
  const r = await call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`);
  expect(r.statusCode, r.body).toBe(200);
  return p;
}
const orders = async (s: Session, qs = '') => {
  const r = await call(t.app, s, 'GET', `/api/orders${qs}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as any[];
};
const orderOf = async (s: Session, proposalId: string) => (await orders(s)).find((x) => x.proposal_id === proposalId);
const setUf = (s: Session, orderId: string, deliveryState: string | null) =>
  call(t.app, s, 'PUT', `/api/orders/${orderId}/delivery-state`, { deliveryState });
const exportJson = async (s: Session, qs = '') => {
  const r = await call(t.app, s, 'GET', `/api/orders/export?format=json${qs}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as any[];
};

describe('UF de entrega do pedido', () => {
  it('nasce com a UF do endereço do cliente; sem endereço, fica vazia', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Atacado Mineiro' });
    const p1 = await sale(s, lead.id);
    const o1 = await orderOf(s, p1.id);
    expect(o1.delivery_state).toBeNull(); // cliente acabou de nascer, sem endereço
    expect(o1.customer_state).toBeNull();

    const addr = await call(t.app, s, 'PUT', `/api/carteira/customers/${o1.customer_id}/address`, { city: 'Belo Horizonte', state: 'MG' });
    expect(addr.statusCode, addr.body).toBe(200);
    const p2 = await sale(s, lead.id); // mesmo cliente, agora com endereço
    const o2 = await orderOf(s, p2.id);
    expect(o2).toMatchObject({ delivery_state: 'MG', customer_state: 'MG' });
    // o pedido antigo não muda sozinho quando o endereço do cliente muda
    expect((await orderOf(s, p1.id)).delivery_state).toBeNull();
    // o detalhe do pedido mostra o campo
    expect((await call(t.app, s, 'GET', `/api/orders/${o2.id}`)).json().order.delivery_state).toBe('MG');
  });

  it('grava, normaliza a sigla, recusa UF inválida e limpa com null', async () => {
    const s = await signup(t.app);
    const p = await sale(s, (await createLead(t.app, s)).id);
    const o = await orderOf(s, p.id);

    const r = await setUf(s, o.id, ' mg ');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ id: o.id, delivery_state: 'MG' });
    expect((await orderOf(s, p.id)).delivery_state).toBe('MG');

    for (const bad of ['XX', 'Minas', '', 'entrega MG']) expect((await setUf(s, o.id, bad)).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', `/api/orders/${o.id}/delivery-state`, { deliveryState: 'SP', outro: 1 })).statusCode).toBe(400);
    expect((await orderOf(s, p.id)).delivery_state).toBe('MG');

    expect((await setUf(s, o.id, null)).json().delivery_state).toBeNull();
    expect((await setUf(s, randomUUID(), 'SP')).statusCode).toBe(404);

    // O banco também barra UF fora da lista, mesmo fora da API
    await expect(t.db.withAuth({ tenantId: s.tenantId, userId: s.userId, role: 'owner' },
      (c) => c.query("UPDATE orders SET delivery_state = 'XX' WHERE id = $1", [o.id]))).rejects.toThrow(/check constraint/);
  });

  it('filtra a lista (e o kanban, que usa a mesma lista) por UF de entrega e por "sem UF"', async () => {
    const s = await signup(t.app);
    const stage = (await call(t.app, s, 'POST', '/api/order-stages', { name: 'Aguardando' })).json();
    const mg1 = await sale(s, (await createLead(t.app, s, { name: 'Mineira 1' })).id);
    const mg2 = await sale(s, (await createLead(t.app, s, { name: 'Mineira 2' })).id);
    const sp = await sale(s, (await createLead(t.app, s, { name: 'Paulista' })).id);
    await sale(s, (await createLead(t.app, s, { name: 'Sem UF' })).id);
    for (const p of [mg1, mg2]) expect((await setUf(s, (await orderOf(s, p.id)).id, 'MG')).statusCode).toBe(200);
    expect((await setUf(s, (await orderOf(s, sp.id)).id, 'SP')).statusCode).toBe(200);

    expect((await orders(s, '?deliveryState=MG')).map((x) => x.lead_name).sort()).toEqual(['Mineira 1', 'Mineira 2']);
    expect((await orders(s, '?deliveryState=mg')).length).toBe(2);
    expect((await orders(s, '?deliveryState=SP')).map((x) => x.lead_name)).toEqual(['Paulista']);
    expect((await orders(s, '?deliveryState=none')).map((x) => x.lead_name)).toEqual(['Sem UF']);
    expect(await orders(s, '?deliveryState=RJ')).toEqual([]);
    // combina com a busca e com a fase
    expect((await orders(s, '?deliveryState=MG&q=mineira 2')).map((x) => x.lead_name)).toEqual(['Mineira 2']);
    expect((await orders(s, `?deliveryState=MG&stageId=${stage.id}`)).length).toBe(2);
    expect((await call(t.app, s, 'GET', '/api/orders?deliveryState=XX')).statusCode).toBe(400);
  });

  it('exporta CSV para o BI com os campos estruturados, filtros e células seguras', async () => {
    const s = await signup(t.app);
    await call(t.app, s, 'POST', '/api/order-stages', { name: 'Aguardando' });
    const pMg = await sale(s, (await createLead(t.app, s, { name: 'Loja; "Centro"', company: 'Centro Ltda' })).id);
    const pOut = await sale(s, (await createLead(t.app, s, { name: '=HYPERLINK("x")', company: 'Outra' })).id);
    const oMg = await orderOf(s, pMg.id);
    await call(t.app, s, 'PUT', `/api/carteira/customers/${oMg.customer_id}/address`, { city: 'Uberlândia', state: 'MG' });
    expect((await setUf(s, oMg.id, 'MG')).statusCode).toBe(200);

    const r = await call(t.app, s, 'GET', '/api/orders/export');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers['content-type']).toMatch(/^text\/csv; charset=utf-8/);
    expect(r.headers['content-disposition']).toMatch(/^attachment; filename="pedidos-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect(r.body.startsWith('\uFEFF')).toBe(true);
    const lines = r.body.slice(1).trimEnd().split('\r\n');
    expect(lines[0]).toBe('numero;data;fase;uf_entrega;uf_cliente;cidade_cliente;cliente;razao_social;cnpj;vendedor;valor;nota_status;nota_modelo;nota_numero;pedido_id');
    expect(lines).toHaveLength(3);
    const mgLine = lines.find((l) => l.includes(oMg.id))!;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
    const valor = (Number(pMg.total_cents) / 100).toFixed(2).replace('.', ',');
    expect(mgLine).toBe(`${pMg.number};${today};Aguardando;MG;MG;Uberlândia;"Loja; ""Centro""";Centro Ltda;;${oMg.owner_name};${valor};pending;nfe;;${oMg.id}`);
    // nome que começa com "=" não vira fórmula na planilha
    expect(lines.find((l) => l.startsWith(`${pOut.number};`))).toContain(`;"'=HYPERLINK(""x"")";`);

    // filtro por UF no CSV
    const onlyMg = (await call(t.app, s, 'GET', '/api/orders/export?deliveryState=MG')).body.slice(1).trimEnd().split('\r\n');
    expect(onlyMg).toHaveLength(2);
    expect(onlyMg[1]).toBe(mgLine);
  });

  it('exporta JSON com período, UF e paginação', async () => {
    const s = await signup(t.app);
    const p1 = await sale(s, (await createLead(t.app, s, { name: 'A' })).id);
    const p2 = await sale(s, (await createLead(t.app, s, { name: 'B' })).id);
    const o1 = await orderOf(s, p1.id);
    await setUf(s, o1.id, 'MG');
    // pedido 2 aceito em 2026-12-20 (data do pedido = aceite da proposta, fuso de São Paulo)
    await t.db.platform.query("UPDATE proposals SET decided_at = '2026-12-20T15:00:00Z' WHERE id = $1", [p2.id]);

    const all = await exportJson(s);
    expect(all).toHaveLength(2);
    const row1 = all.find((x) => x.pedido_id === o1.id);
    expect(row1).toMatchObject({ numero: p1.number, uf_entrega: 'MG', uf_cliente: null, cliente: 'A', valor: Number(p1.total_cents) / 100, nota_status: 'pending', fase: null });

    expect((await exportJson(s, '&to=2026-12-31')).map((x) => x.cliente)).toEqual(['B']);
    expect((await exportJson(s, '&from=2026-12-21')).map((x) => x.cliente)).toEqual(['A']);
    expect((await exportJson(s, '&from=2026-12-20&to=2026-12-20')).map((x) => x.cliente)).toEqual(['B']);
    expect((await exportJson(s, '&deliveryState=none')).map((x) => x.cliente)).toEqual(['B']);

    const page = await call(t.app, s, 'GET', '/api/orders/export?format=json&limit=1');
    expect(page.json()).toHaveLength(1);
    expect(page.headers['x-next-offset']).toBe('1');
    expect((await exportJson(s, '&limit=1&offset=1'))).toHaveLength(1);
    expect((await call(t.app, s, 'GET', '/api/orders/export?format=xml')).statusCode).toBe(400);
    expect((await call(t.app, s, 'GET', '/api/orders/export?from=20-12-2026')).statusCode).toBe(400);
  });

  it('vendedor marca a UF só nos pedidos dele e exporta só os dele', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const mine = await sale(seller, (await createLead(t.app, seller, { name: 'Do vendedor' })).id, s);
    const theirs = await sale(s, (await createLead(t.app, s, { name: 'Do dono' })).id);
    const oMine = await orderOf(s, mine.id);
    const oTheirs = await orderOf(s, theirs.id);

    expect((await setUf(seller, oMine.id, 'MG')).statusCode).toBe(200);
    expect((await setUf(seller, oTheirs.id, 'MG')).statusCode).toBe(404);
    expect((await orderOf(s, theirs.id)).delivery_state).toBeNull();
    expect((await exportJson(seller)).map((x) => x.cliente)).toEqual(['Do vendedor']);
    expect((await exportJson(s)).length).toBe(2);
  });

  it('isola por empresa (RLS): outra empresa não lê, não filtra, não exporta e não altera', async () => {
    const s1 = await signup(t.app);
    const s2 = await signup(t.app);
    const p = await sale(s1, (await createLead(t.app, s1, { name: 'Empresa 1' })).id);
    const o = await orderOf(s1, p.id);
    expect((await setUf(s1, o.id, 'MG')).statusCode).toBe(200);

    expect((await setUf(s2, o.id, 'SP')).statusCode).toBe(404);
    expect((await orderOf(s1, p.id)).delivery_state).toBe('MG');
    expect(await orders(s2, '?deliveryState=MG')).toEqual([]);
    expect(await exportJson(s2)).toEqual([]);
    expect(await exportJson(s2, '&deliveryState=MG')).toEqual([]);
    const csv = await call(t.app, s2, 'GET', '/api/orders/export');
    expect(csv.body.slice(1).trimEnd().split('\r\n')).toHaveLength(1); // só o cabeçalho
    expect((await call(t.app, null, 'GET', '/api/orders/export')).statusCode).toBe(401);
  });
});

describe('csvCell', () => {
  it('escapa separador, aspas e quebra de linha; neutraliza fórmula; mantém número negativo', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell('MG')).toBe('MG');
    expect(csvCell('a;b')).toBe('"a;b"');
    expect(csvCell('diz "oi"')).toBe('"diz ""oi"""');
    expect(csvCell('l1\nl2')).toBe('"l1\nl2"');
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell('-12,50')).toBe('-12,50');
    expect(csvCell(42)).toBe('42');
  });
});
