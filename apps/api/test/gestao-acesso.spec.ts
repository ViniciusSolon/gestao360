import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const me = async (s: Session) => (await call(t.app, s, 'GET', '/api/auth/me')).json().access as { items: Record<string, boolean>; order: string[] };
const put = (s: Session, role: string, items: Record<string, boolean>, order: string[] = []) => call(t.app, s, 'PUT', `/api/access/${role}`, { items, order });

async function company() {
  const owner = await signup(t.app, { planCode: 'pro' });
  const admin = await addMember(t.app, owner, 'admin');
  const manager = await addMember(t.app, owner, 'manager');
  const seller = await addMember(t.app, owner, 'seller');
  return { owner, admin, manager, seller };
}

describe('Gestão de acesso', () => {
  it('quando não há configuração, então cada cargo vê o padrão de hoje', async () => {
    const { owner, manager, seller } = await company();
    const s = await me(seller);
    expect(s.items).toMatchObject({ 'carteira.clientes': true, 'carteira.saude': false, 'marketing.campanhas': false, 'organizacao.usuarios': false, 'agenda': true });
    expect((await me(manager)).items).toMatchObject({ 'carteira.saude': true, 'marketing.campanhas': true, 'organizacao.usuarios': false });
    expect(Object.values((await me(owner)).items).every(Boolean)).toBe(true);
    expect((await call(t.app, seller, 'GET', '/api/carteira/health')).statusCode).toBe(403);
    expect((await call(t.app, seller, 'GET', '/api/campaigns')).statusCode).toBe(403);
  });

  it('quando o admin libera telas de gerente para o vendedor, então ele abre, mas as ações de gestão continuam bloqueadas', async () => {
    const { admin, seller } = await company();
    const r = await put(admin, 'seller', { 'carteira.saude': true, 'marketing.campanhas': true, 'indicadores.gestao': true });
    expect(r.statusCode, r.body).toBe(200);
    expect((await me(seller)).items).toMatchObject({ 'carteira.saude': true, 'marketing.campanhas': true, 'indicadores.gestao': true });
    expect((await call(t.app, seller, 'GET', '/api/carteira/health')).statusCode).toBe(200);
    expect((await call(t.app, seller, 'GET', '/api/campaigns')).statusCode).toBe(200);
    expect((await call(t.app, seller, 'GET', '/api/channels')).statusCode).toBe(200);
    expect((await call(t.app, seller, 'GET', '/api/marketing?from=2026-01-01&to=2026-12-31&scope=all')).statusCode).toBe(200);
    // Ações de gestão dentro das telas liberadas seguem só para gerente
    expect((await call(t.app, seller, 'POST', '/api/marketing/spend', { source: 'google_ads', spentOn: '2026-12-01', amountCents: 100 })).statusCode).toBe(403);
    expect((await call(t.app, seller, 'GET', '/api/opt-outs')).statusCode).toBe(403);
    expect((await call(t.app, seller, 'POST', '/api/carteira/import', { csv: 'x', dryRun: true })).statusCode).toBe(403);
    expect((await call(t.app, seller, 'PUT', '/api/channels/email', { fromName: 'x', fromEmail: 'a@b.com', apiKey: 'segredo-123456' })).statusCode).toBe(403);
  });

  it('quando o vendedor tem Campanhas liberado, então o público continua só com os leads dele (regra do banco)', async () => {
    const { admin, manager, seller } = await company();
    await put(admin, 'seller', { 'marketing.campanhas': true });
    await createLead(t.app, seller, { name: 'Meu', email: 'meu@x.com' });
    await createLead(t.app, manager, { name: 'Outro', email: 'outro@x.com' });
    const p = (await call(t.app, seller, 'POST', '/api/campaigns/audience-preview', { channel: 'email', audience: {} })).json();
    expect(p).toMatchObject({ matched: 1, reachable: 1 });
    const pm = (await call(t.app, manager, 'POST', '/api/campaigns/audience-preview', { channel: 'email', audience: {} })).json();
    expect(pm.reachable).toBe(2);
  });

  it('quando tenta liberar item sensível ou esconder a própria Gestão de acesso, então recusa', async () => {
    const { admin } = await company();
    for (const k of ['organizacao.usuarios', 'marketing.canais', 'organizacao.metas', 'organizacao.acesso']) {
      const r = await put(admin, 'seller', { [k]: true });
      expect(r.statusCode, k).toBe(422);
      expect(r.json().error).toBe('item_not_grantable');
    }
    expect((await put(admin, 'manager', { 'organizacao.usuarios': true })).json().error).toBe('item_not_grantable');
    const lock = await put(admin, 'admin', { 'organizacao.acesso': false });
    expect([lock.statusCode, lock.json().error]).toEqual([422, 'item_locked']);
    expect((await put(admin, 'seller', { 'nao.existe': true })).json().error).toBe('invalid_item');
    expect((await put(admin, 'owner', {})).statusCode).toBe(400);
  });

  it('quando esconde uma tela do gerente, então ela fica bloqueada para ele, mas o proprietário sempre vê', async () => {
    const { owner, admin, manager } = await company();
    expect((await put(admin, 'manager', { 'marketing.campanhas': false, 'carteira.saude': false })).statusCode).toBe(200);
    expect((await me(manager)).items['marketing.campanhas']).toBe(false);
    expect((await call(t.app, manager, 'GET', '/api/campaigns')).statusCode).toBe(403);
    expect((await call(t.app, manager, 'GET', '/api/carteira/health')).statusCode).toBe(403);
    expect((await call(t.app, owner, 'GET', '/api/campaigns')).statusCode).toBe(200);
  });

  it('quando define a ordem do menu do cargo, então ela vale só para ele e completa com o resto', async () => {
    const { admin, manager, seller } = await company();
    expect((await put(admin, 'seller', {}, ['propostas', 'agenda', 'carteira.saude', 'carteira.clientes'])).statusCode).toBe(200);
    const o = (await me(seller)).order;
    expect(o.slice(0, 4)).toEqual(['propostas', 'agenda', 'carteira.saude', 'carteira.clientes']);
    expect(o).toContain('atendimento');
    expect(new Set(o).size).toBe(o.length);
    expect((await me(manager)).order[0]).toBe('atendimento');
    expect((await put(admin, 'seller', {}, ['menu-falso'])).statusCode).toBe(422);
  });

  it('quando não é administrador, então não vê nem altera; e o banco também recusa', async () => {
    const { owner, manager, seller } = await company();
    expect((await call(t.app, manager, 'GET', '/api/access')).statusCode).toBe(403);
    expect((await put(manager, 'seller', {})).statusCode).toBe(403);
    expect((await put(seller, 'seller', { 'carteira.saude': true })).statusCode).toBe(403);
    const asSeller = { tenantId: owner.tenantId, userId: seller.userId, role: 'seller' };
    await expect(t.db.withAuth(asSeller, (c) => c.query(`INSERT INTO role_access (tenant_id, role, items) VALUES ($1, 'seller', '{"carteira.saude": true}')`, [owner.tenantId]))).rejects.toThrow();
    const view = (await call(t.app, owner, 'GET', '/api/access')).json();
    expect(view.roles.seller.rules['carteira.saude']).toEqual({ canShow: true, canHide: true });
    expect(view.roles.seller.rules['organizacao.usuarios']).toEqual({ canShow: false, canHide: true });
  });
});
