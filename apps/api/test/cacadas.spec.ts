import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, cookieOf, createTestApp, MFA_KEY, ORIGIN, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';
import { provisionPlatformAdmin } from '../src/lib/platform-admin.js';
import { totp } from '../src/lib/totp.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  t.places.calls.length = 0;
  t.places.pages = 2;
  t.places.perPage = 20;
});

const KEY = 'AIzaSyTESTE_chave_google_1234567890abc';

async function admin(role: 'superadmin' | 'support' = 'superadmin') {
  const email = `${role}-cacada@nossaempresa.com`;
  const { secret } = await provisionPlatformAdmin(t.db.platform, { email, name: role, role, password: 'senha-admin-forte-1' }, MFA_KEY);
  const login = await t.app.inject({ method: 'POST', url: '/api/platform/auth/login', headers: { origin: ORIGIN }, payload: { email, password: 'senha-admin-forte-1' } });
  const r = await t.app.inject({ method: 'POST', url: '/api/platform/auth/mfa', headers: { origin: ORIGIN }, payload: { challenge: login.json().challenge, code: totp(secret) } });
  return cookieOf(r, 'g360_admin_sid');
}
const pcall = (cookie: string, method: string, url: string, payload?: unknown) =>
  t.app.inject({ method: method as any, url: `/api/platform${url}`, payload: payload as any, headers: { origin: ORIGIN, cookie } });

async function enable(s: Session, extra: Record<string, unknown> = {}) {
  const ck = await admin();
  const r = await pcall(ck, 'PUT', `/tenants/${s.tenantId}/prospect`, { enabled: true, apiKey: KEY, dailyLimit: 300, costPer1000Cents: 3500, ...extra });
  expect(r.statusCode, r.body).toBe(200);
  return ck;
}
async function areas(s: Session, city = 'Porto Alegre, RS') {
  const r = await call(t.app, s, 'POST', '/api/prospect/areas', { city });
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
}
async function hunt(s: Session, body: Record<string, unknown>) {
  const r = await call(t.app, s, 'POST', '/api/prospect/hunts', body);
  expect(r.statusCode, r.body).toBe(201);
  return r.json();
}
const poll = async (s: Session, id: string, after = 0) => (await call(t.app, s, 'GET', `/api/prospect/hunts/${id}?after=${after}`)).json();

describe('Caçadas: ativação pela plataforma', () => {
  it('sem chave cadastrada não caça; a plataforma ativa; a chave nunca aparece', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    expect((await call(t.app, s, 'GET', '/api/prospect/status')).json()).toMatchObject({ enabled: false });
    expect((await call(t.app, s, 'POST', '/api/prospect/areas', { city: 'Porto Alegre' })).json().error).toBe('prospect_disabled');

    const ck = await admin();
    // ativar sem chave: recusado
    expect((await pcall(ck, 'PUT', `/tenants/${s.tenantId}/prospect`, { enabled: true, dailyLimit: 10, costPer1000Cents: 3500 })).json().error).toBe('key_required');
    // suporte (só leitura) não grava
    const sup = await admin('support');
    expect((await pcall(sup, 'PUT', `/tenants/${s.tenantId}/prospect`, { enabled: true, apiKey: KEY, dailyLimit: 10, costPer1000Cents: 3500 })).statusCode).toBe(403);
    expect((await pcall(ck, 'PUT', `/tenants/${s.tenantId}/prospect`, { enabled: true, apiKey: KEY, dailyLimit: 10, costPer1000Cents: 3500 })).statusCode).toBe(200);

    const view = await pcall(ck, 'GET', `/tenants/${s.tenantId}/prospect`);
    expect(view.json().settings).toMatchObject({ enabled: true, has_key: true, daily_limit: 10, secret_hint: '••••0abc' });
    expect(view.body).not.toContain(KEY);
    const st = await call(t.app, s, 'GET', '/api/prospect/status');
    expect(st.json()).toEqual({ enabled: true, dailyLimit: 10, usedToday: 0 });
    expect(st.body).not.toContain(KEY);
    const aud = (await t.db.platform.query(`SELECT metadata::text AS m FROM audit_log WHERE action = 'platform.prospect_settings'`)).rows;
    expect(aud.length).toBe(1);
    expect(aud[0].m).not.toContain('AIza');

    // editar o limite sem mandar a chave mantém a chave
    expect((await pcall(ck, 'PUT', `/tenants/${s.tenantId}/prospect`, { enabled: true, dailyLimit: 50, costPer1000Cents: 3500 })).statusCode).toBe(200);
    expect((await call(t.app, s, 'GET', '/api/prospect/status')).json()).toMatchObject({ enabled: true, dailyLimit: 50 });
    // remover a chave desliga
    expect((await pcall(ck, 'PUT', `/tenants/${s.tenantId}/prospect`, { enabled: true, clearKey: true, dailyLimit: 50, costPer1000Cents: 3500 })).json().error).toBe('key_required');
    expect((await pcall(ck, 'PUT', `/tenants/${s.tenantId}/prospect`, { enabled: false, clearKey: true, dailyLimit: 50, costPer1000Cents: 3500 })).statusCode).toBe(200);
    expect((await call(t.app, s, 'GET', '/api/prospect/status')).json().enabled).toBe(false);
  });

  it('vendedor não caça', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await enable(s);
    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, seller, 'GET', '/api/prospect/status')).statusCode).toBe(403);
    expect((await call(t.app, seller, 'POST', '/api/prospect/areas', { city: 'Porto Alegre' })).statusCode).toBe(403);
  });
});

describe('Caçadas ao vivo', () => {
  it('cidade + bairros; varredura bairro a bairro grava os lugares aos poucos, sem repetir', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await enable(s);
    const a = await areas(s);
    expect(a.source).toBe('osm');
    expect(a.bairros.map((b: any) => b.name)).toContain('Moinhos de Vento');
    expect(t.places.calls.filter((c) => c.kind === 'geocode').length).toBe(1);
    expect(t.places.calls[0].key).toBe(KEY);

    await drainJobs(t.deps); // jobs do cadastro da empresa: a fila fica só com a caçada
    const h = await hunt(s, { query: 'dentista', city: a.city, mode: 'bairros', bairros: a.bairros.slice(0, 3) });
    expect(h.status).toBe('running');
    expect(h.sweeps_total).toBe(3);
    // um passo por vez: depois de 1 job, só a primeira página chegou
    await drainJobs(t.deps, 1);
    let p = await poll(s, h.id);
    expect(p.places.length).toBe(20);
    expect(p.sweeps[0]).toMatchObject({ status: 'running', pages: 1, label: a.bairros[0].name });
    const cursor = p.places.at(-1).id;
    await drainJobs(t.deps);
    p = await poll(s, h.id, cursor);
    expect(p.hunt).toMatchObject({ status: 'done', sweeps_done: 3, requests: 6 });
    expect(p.places.length).toBe(100); // 3 bairros × 2 páginas × 20 − 20 já vistos
    expect(p.places.every((x: any) => x.id > cursor)).toBe(true);
    expect(p.sweeps.every((x: any) => x.status === 'done' && x.found === 40)).toBe(true);
    // cada busca ficou dentro do quadrado do bairro
    const searches = t.places.calls.filter((c) => c.kind === 'search');
    expect(searches.length).toBe(6);
    expect(searches.every((c) => c.query === 'dentista' && c.key === KEY)).toBe(true);
    expect(searches[1].pageToken).toBe('p1');

    // consumo: 1 (cidade) + 6 (buscas)
    expect((await call(t.app, s, 'GET', '/api/prospect/status')).json().usedToday).toBe(7);
    const ck = await admin();
    const u = (await pcall(ck, 'GET', `/tenants/${s.tenantId}/prospect`)).json();
    expect(u.days[0]).toMatchObject({ requests: 7, places: 120 });
    expect(u.days[0].costCents).toBe(25); // 7 × US$ 35 / 1000 ≈ 24,5 centavos
    expect((await call(t.app, s, 'GET', '/api/prospect/hunts')).json()[0]).toMatchObject({ id: h.id, places_found: 120 });
  });

  it('para no limite diário e avisa; cidade inteira busca no contorno da cidade', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await enable(s, { dailyLimit: 3 });
    const a = await areas(s); // usa 1
    t.places.pages = 3;
    const h = await hunt(s, { query: 'pizzaria', city: a.city, mode: 'cidade' });
    await drainJobs(t.deps);
    const p = await poll(s, h.id);
    expect(p.hunt.status).toBe('limit');
    expect(p.hunt.error).toMatch(/Limite diário/);
    expect(p.places.length).toBe(40); // só 2 chamadas couberam
    const search = t.places.calls.find((c) => c.kind === 'search')!;
    expect(search.rect).toEqual(a.city.viewport);
    expect((await call(t.app, s, 'POST', '/api/prospect/areas', { city: 'Canoas' })).json().error).toBe('prospect_limit');
  });

  it('chave recusada pelo Google encerra a caçada com o motivo; parar uma caçada', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await enable(s);
    const a = await areas(s);
    const ck = await admin();
    await pcall(ck, 'PUT', `/tenants/${s.tenantId}/prospect`, { enabled: true, apiKey: 'AIzaSy_chave_invalida_0000000000', dailyLimit: 300, costPer1000Cents: 3500 });
    const h = await hunt(s, { query: 'dentista', city: a.city, mode: 'cidade' });
    await drainJobs(t.deps);
    const p = await poll(s, h.id);
    expect(p.hunt.status).toBe('failed');
    expect(p.hunt.error).toMatch(/Google recusou/);

    await pcall(ck, 'PUT', `/tenants/${s.tenantId}/prospect`, { enabled: true, apiKey: KEY, dailyLimit: 300, costPer1000Cents: 3500 });
    const h2 = await hunt(s, { query: 'dentista', city: a.city, mode: 'bairros', bairros: a.bairros });
    await drainJobs(t.deps, 1);
    expect((await call(t.app, s, 'POST', `/api/prospect/hunts/${h2.id}/cancel`)).statusCode).toBe(200);
    await drainJobs(t.deps);
    const p2 = await poll(s, h2.id);
    expect(p2.hunt.status).toBe('canceled');
    expect(p2.places.length).toBe(20);
  });

  it('no máximo 2 caçadas rodando; validações', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await enable(s);
    const a = await areas(s);
    await hunt(s, { query: 'a1', city: a.city, mode: 'cidade' });
    await hunt(s, { query: 'a2', city: a.city, mode: 'cidade' });
    expect((await call(t.app, s, 'POST', '/api/prospect/hunts', { query: 'a3', city: a.city, mode: 'cidade' })).json().error).toBe('too_many_hunts');
    const huge = { ...a.city, viewport: { south: -35, west: -60, north: -20, east: -40 } };
    expect((await call(t.app, s, 'POST', '/api/prospect/hunts', { query: 'x', city: huge, mode: 'cidade' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'POST', '/api/prospect/hunts', { query: 'xx', city: a.city, mode: 'bairros', bairros: [] })).json().error).toBe('no_bairros');
    expect((await call(t.app, s, 'POST', '/api/prospect/areas', { city: 'Cidade Inexistente' })).statusCode).toBe(404);
  });

  it('cidade sem bairros no OpenStreetMap vira zonas', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await enable(s);
    const a = await areas(s, 'Vila Sem Bairros');
    expect(a.source).toBe('zonas');
    expect(a.bairros.length).toBeGreaterThan(4);
    expect(a.bairros.length).toBeLessThanOrEqual(60);
    expect(a.bairros[0].name).toBe('Zona 1');
  });

  it('lugar vira lead uma vez; outra empresa não vê a caçada', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await enable(s);
    const a = await areas(s);
    const h = await hunt(s, { query: 'dentista', city: a.city, mode: 'cidade' });
    await drainJobs(t.deps);
    const p = await poll(s, h.id);
    const pl = p.places.find((x: any) => x.phone) ?? p.places[0];
    const r = await call(t.app, s, 'POST', `/api/prospect/places/${pl.id}/lead`);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ name: pl.name, campaign: 'Caçada: dentista', channel: 'outro', owner_id: s.userId });
    expect((await call(t.app, s, 'POST', `/api/prospect/places/${pl.id}/lead`)).json().error).toBe('already_lead');
    expect((await poll(s, h.id)).places.find((x: any) => x.id === pl.id).lead_id).toBe(r.json().id);

    const other = await signup(t.app, { planCode: 'pro' });
    await enable(other);
    expect((await call(t.app, other, 'GET', `/api/prospect/hunts/${h.id}`)).statusCode).toBe(404);
    expect((await call(t.app, other, 'GET', '/api/prospect/hunts')).json()).toEqual([]);
    expect((await call(t.app, other, 'POST', `/api/prospect/places/${pl.id}/lead`)).statusCode).toBe(404);
    expect((await call(t.app, other, 'POST', `/api/prospect/hunts/${h.id}/cancel`)).statusCode).toBe(404);
  });
});
