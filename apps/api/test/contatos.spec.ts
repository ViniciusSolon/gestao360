import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

describe('Contatos', () => {
  it('novo contato com Instagram e notas internas; edição; valores inválidos recusados', async () => {
    const s = await signup(t.app);
    const r = await call(t.app, s, 'POST', '/api/leads', { name: 'Maria Souza', phone: '5521977772222', email: 'maria@ex.com', channel: 'whatsapp', instagram: '@maria.souza', notes: 'Prefere contato à tarde' });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ instagram: 'maria.souza', notes: 'Prefere contato à tarde' });
    const id = r.json().id;
    // link do perfil vira o usuário
    const u = await call(t.app, s, 'PATCH', `/api/leads/${id}`, { instagram: 'https://www.instagram.com/maria_s/' });
    expect(u.statusCode, u.body).toBe(200);
    expect(u.json()).toMatchObject({ instagram: 'maria_s', notes: 'Prefere contato à tarde' });
    // não mexer no campo mantém o valor; null apaga
    expect((await call(t.app, s, 'PATCH', `/api/leads/${id}`, { name: 'Maria S.' })).json()).toMatchObject({ instagram: 'maria_s' });
    expect((await call(t.app, s, 'PATCH', `/api/leads/${id}`, { notes: null })).json().notes).toBeNull();
    expect((await call(t.app, s, 'PATCH', `/api/leads/${id}`, { instagram: 'nome com espaço' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'PATCH', `/api/leads/${id}`, { notes: 'x'.repeat(2001) })).statusCode).toBe(400);
    // o banco também recusa direto
    await expect(t.db.platform.query(`UPDATE leads SET instagram = 'a b' WHERE id = $1`, [id])).rejects.toThrow();
  });

  it('lista de contatos: ordem alfabética, busca por nome/telefone/Instagram, conversa ligada, vendedor só vê os seus', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    await createLead(t.app, s, { name: 'bruno Lima', phone: '5511988887777' });
    await createLead(t.app, s, { name: 'Ana Paula', phone: '5521977772222', instagram: 'anapaula' });
    await createLead(t.app, seller, { name: 'Carlos do Vendedor', phone: '5531966665555' });
    const all = (await call(t.app, s, 'GET', '/api/contacts')).json();
    expect(all.map((x: any) => x.name)).toEqual(['Ana Paula', 'bruno Lima', 'Carlos do Vendedor']);
    expect(all[0]).toMatchObject({ instagram: 'anapaula', conversation_id: null, tags: [] });
    expect((await call(t.app, s, 'GET', '/api/contacts?q=8888')).json().map((x: any) => x.name)).toEqual(['bruno Lima']);
    expect((await call(t.app, s, 'GET', '/api/contacts?q=anapa')).json().map((x: any) => x.name)).toEqual(['Ana Paula']);
    expect((await call(t.app, s, 'GET', '/api/contacts?q=100%25')).json()).toEqual([]);
    // vendedor: só os dele
    expect((await call(t.app, seller, 'GET', '/api/contacts')).json().map((x: any) => x.name)).toEqual(['Carlos do Vendedor']);
    // outra empresa: nada
    expect((await call(t.app, await signup(t.app), 'GET', '/api/contacts')).json()).toEqual([]);
  });
});
