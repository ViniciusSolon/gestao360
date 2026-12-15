import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type TestCtx } from './helpers.js';
import { templateParams } from '../src/modules/wa-library.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

describe('Respostas rápidas', () => {
  it('gerente cria, edita e exclui; vendedor só usa; atalho repetido e inválido recusados; outra empresa não vê', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, seller, 'POST', '/api/whatsapp/quick-replies', { shortcut: 'oi', body: 'Olá' })).statusCode).toBe(403);
    const r = await call(t.app, s, 'POST', '/api/whatsapp/quick-replies', { shortcut: '/Bom-Dia', body: 'Bom dia, {nome}! Aqui é {vendedor}.' });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ shortcut: 'bom-dia' });
    expect((await call(t.app, s, 'POST', '/api/whatsapp/quick-replies', { shortcut: 'bom-dia', body: 'x' })).json().error).toBe('shortcut_exists');
    expect((await call(t.app, s, 'POST', '/api/whatsapp/quick-replies', { shortcut: 'com espaço', body: 'x' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'POST', '/api/whatsapp/quick-replies', { shortcut: 'vazio', body: '  ' })).statusCode).toBe(400);
    const list = (await call(t.app, seller, 'GET', '/api/whatsapp/quick-replies')).json();
    expect(list).toEqual([{ id: r.json().id, shortcut: 'bom-dia', body: 'Bom dia, {nome}! Aqui é {vendedor}.' }]);
    expect((await call(t.app, seller, 'PATCH', `/api/whatsapp/quick-replies/${r.json().id}`, { body: 'x' })).statusCode).toBe(403);
    expect((await call(t.app, seller, 'DELETE', `/api/whatsapp/quick-replies/${r.json().id}`)).statusCode).toBe(403);
    expect((await call(t.app, s, 'PATCH', `/api/whatsapp/quick-replies/${r.json().id}`, { body: 'Bom dia!' })).json()).toMatchObject({ shortcut: 'bom-dia', body: 'Bom dia!' });
    expect((await call(t.app, await signup(t.app), 'GET', '/api/whatsapp/quick-replies')).json()).toEqual([]);
    expect((await call(t.app, s, 'DELETE', `/api/whatsapp/quick-replies/${r.json().id}`)).statusCode).toBe(200);
    expect((await call(t.app, s, 'GET', '/api/whatsapp/quick-replies')).json()).toEqual([]);
    // o banco também recusa atalho inválido
    await expect(t.db.platform.query(`INSERT INTO wa_quick_replies (tenant_id, shortcut, body) VALUES ($1, 'A B', 'x')`, [s.tenantId])).rejects.toThrow();
  });
});

describe('Catálogo de modelos', () => {
  it('conta as variáveis pelo texto; nome+idioma único; vendedor só lista', async () => {
    expect(templateParams('Olá {{1}}, sua proposta {{2}} vence em {{2}}')).toBe(2);
    expect(templateParams('Sem variáveis')).toBe(0);
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    const body = { name: 'retomar_contato', label: 'Retomar contato', body: 'Olá {{1}}, tudo bem? Podemos continuar sobre {{2}}?' };
    expect((await call(t.app, seller, 'POST', '/api/whatsapp/templates', body)).statusCode).toBe(403);
    const r = await call(t.app, s, 'POST', '/api/whatsapp/templates', body);
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ name: 'retomar_contato', language: 'pt_BR', params: 2 });
    expect((await call(t.app, s, 'POST', '/api/whatsapp/templates', body)).json().error).toBe('template_exists');
    expect((await call(t.app, s, 'POST', '/api/whatsapp/templates', { ...body, language: 'en_US' })).statusCode).toBe(201);
    expect((await call(t.app, s, 'POST', '/api/whatsapp/templates', { ...body, name: 'Nome Ruim' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'POST', '/api/whatsapp/templates', { ...body, name: 'muitas', body: 'a {{11}}' })).json().error).toBe('too_many_params');
    const p = await call(t.app, s, 'PATCH', `/api/whatsapp/templates/${r.json().id}`, { body: 'Olá {{1}}!' });
    expect(p.json()).toMatchObject({ params: 1, label: 'Retomar contato' });
    expect((await call(t.app, seller, 'GET', '/api/whatsapp/templates')).json()).toHaveLength(2);
    expect((await call(t.app, s, 'DELETE', `/api/whatsapp/templates/${r.json().id}`)).statusCode).toBe(200);
    expect((await call(t.app, await signup(t.app), 'GET', '/api/whatsapp/templates')).json()).toEqual([]);
  });
});
