import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp({ WHATSAPP_APP_SECRET: 'meta-app-secret-' + 'v'.repeat(24), WHATSAPP_VERIFY_TOKEN: 'verifica-' + 'v'.repeat(20) }); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent.length = 0; });

let pnSeq = 0;
const newPn = () => `50944444${String(++pnSeq).padStart(4, '0')}`;
const TOKEN = 'EAAG-segredo-meta-123456';
const add = async (s: Session, label: string, ownerUserId?: string) => {
  const r = await call(t.app, s, 'POST', '/api/whatsapp/numbers', { label, phoneNumberId: newPn(), accessToken: TOKEN, ...(ownerUserId ? { ownerUserId } : {}) });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string };
};
const visible = async (s: Session) => ((await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json() as { id: string }[]).map((n) => n.id);
const restrict = (s: Session, id: string, restricted: boolean, sellerIds: string[]) =>
  call(t.app, s, 'PUT', `/api/access/wa-numbers/${id}`, { restricted, sellerIds });
const open = (s: Session, phone: string, numberId?: string) =>
  call(t.app, s, 'POST', '/api/whatsapp/conversations/open', { phone, ...(numberId ? { numberId } : {}) });
const convNumber = async (tenantId: string, phone: string) =>
  (await t.db.platform.query(`SELECT number_id FROM wa_conversations WHERE tenant_id = $1 AND phone = $2 ORDER BY created_at DESC LIMIT 1`, [tenantId, phone])).rows[0]?.number_id;

describe('Números de WhatsApp por vendedor (Gestão de acesso)', () => {
  it('sem restrição, todo vendedor vê e usa todos os números da empresa (nada muda para quem já usa)', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const ana = await addMember(t.app, s, 'seller');
    const a = await add(s, 'Vendas');
    const b = await add(s, 'Suporte');
    expect((await visible(ana)).sort()).toEqual([a.id, b.id].sort());
    const cfg = (await call(t.app, s, 'GET', '/api/access/wa-numbers')).json();
    expect(cfg.numbers.map((n: { restricted: boolean }) => n.restricted)).toEqual([false, false]);
    expect(cfg.sellers.map((v: { id: string }) => v.id)).toEqual([ana.userId]);
    const r = await open(ana, '5511955551111', b.id);
    expect(r.statusCode, r.body).toBeLessThan(300);
  });

  it('número restrito a Ana: Beto não vê nem abre conversa por ele; Ana vê e usa', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const ana = await addMember(t.app, s, 'seller');
    const beto = await addMember(t.app, s, 'seller');
    const geral = await add(s, 'Geral');
    const vip = await add(s, 'VIP');
    const r = await restrict(s, vip.id, true, [ana.userId]);
    expect(r.statusCode, r.body).toBe(200);

    expect(await visible(beto)).toEqual([geral.id]);
    expect((await visible(ana)).sort()).toEqual([geral.id, vip.id].sort());
    const neg = await open(beto, '5511955552222', vip.id);
    expect(neg.statusCode).toBe(403);
    expect(neg.json().message).toContain('Gestão de acesso');
    expect((await open(ana, '5511955553333', vip.id)).statusCode).toBeLessThan(300);
    expect(await convNumber(s.tenantId, '5511955553333')).toBe(vip.id);
    // admin continua vendo tudo
    expect((await visible(s)).length).toBe(2);
    const cfg = (await call(t.app, s, 'GET', '/api/access/wa-numbers')).json();
    expect(cfg.numbers.find((n: { id: string }) => n.id === vip.id)).toMatchObject({ restricted: true, seller_ids: [ana.userId] });
  });

  it('principal restrito: o vendedor sem acesso cai no primeiro número liberado; sem nenhum, 422 claro', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const beto = await addMember(t.app, s, 'seller');
    const principal = await add(s, 'Principal');
    const outro = await add(s, 'Outro');
    expect((await call(t.app, s, 'GET', '/api/access/wa-numbers')).json().numbers
      .find((n: { id: string }) => n.id === principal.id).is_default).toBe(true);
    await restrict(s, principal.id, true, []);
    expect((await open(beto, '5511955554444')).statusCode).toBeLessThan(300);
    expect(await convNumber(s.tenantId, '5511955554444')).toBe(outro.id);

    await restrict(s, outro.id, true, []);
    const r = await open(beto, '5511955555555');
    expect(r.statusCode).toBe(422);
    expect(r.json().error).toBe('no_number_allowed');
    expect(await visible(beto)).toEqual([]);
    // liberar de novo devolve o acesso
    await restrict(s, outro.id, false, []);
    expect(await visible(beto)).toEqual([outro.id]);
  });

  it('o número próprio do vendedor continua dele, mesmo com os da empresa restritos', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const ana = await addMember(t.app, s, 'seller');
    const empresa = await add(s, 'Empresa');
    await restrict(s, empresa.id, true, []);
    const meu = await add(s, 'Número da Ana', ana.userId);
    expect(await visible(ana)).toEqual([meu.id]);
    expect((await open(ana, '5511955556666')).statusCode).toBeLessThan(300);
    expect(await convNumber(s.tenantId, '5511955556666')).toBe(meu.id);
    // o número da vendedora não aparece na Gestão de acesso (só os da empresa)
    expect((await call(t.app, s, 'GET', '/api/access/wa-numbers')).json().numbers.map((n: { id: string }) => n.id)).toEqual([empresa.id]);
    expect((await restrict(s, meu.id, true, [])).statusCode).toBe(404);
  });

  it('só administrador configura; só aceita vendedores; número de outra empresa não existe', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const ana = await addMember(t.app, s, 'seller');
    const gerente = await addMember(t.app, s, 'manager');
    const n = await add(s, 'Vendas');
    expect((await call(t.app, ana, 'GET', '/api/access/wa-numbers')).statusCode).toBe(403);
    expect((await restrict(ana, n.id, true, [ana.userId])).statusCode).toBe(403);
    expect((await restrict(gerente, n.id, true, [])).statusCode).toBe(403);
    const bad = await restrict(s, n.id, true, [gerente.userId]);
    expect(bad.statusCode).toBe(422);

    const other = await signup(t.app, { planCode: 'pro' });
    const alheio = await add(other, 'Alheio');
    expect((await restrict(s, alheio.id, true, [])).statusCode).toBe(404);
    const audit = await t.db.platform.query(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'access.wa_number_updated'`, [s.tenantId]);
    expect(audit.rows[0].n).toBe(0);
    expect((await restrict(s, n.id, true, [ana.userId])).statusCode).toBe(200);
    const audit2 = await t.db.platform.query(`SELECT count(*)::int AS n FROM audit_log WHERE tenant_id = $1 AND action = 'access.wa_number_updated'`, [s.tenantId]);
    expect(audit2.rows[0].n).toBe(1);
  });
});
