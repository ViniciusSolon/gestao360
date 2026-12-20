import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type TestCtx } from './helpers.js';

/**
 * Em produção a API pública roda com API_SURFACE=tenant e SEM DATABASE_PLATFORM_URL (o papel
 * que ignora o RLS fica só no painel da plataforma e no worker). Aqui, se uma rota tentar usar o
 * banco da plataforma, responde 500 como respondia em produção (productionSurface).
 */
let t: TestCtx;
beforeAll(async () => {
  t = await createTestApp({ EVOLUTION_API_KEY: 'evo-global-key-' + 'p'.repeat(30) }, { productionSurface: true });
});
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.evoInstances.clear(); });

describe('API pública sem o banco da plataforma (como em produção)', () => {
  it('cadastrar número por QR Code, manual e remover funciona; o limite olha a empresa toda', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const qr = await call(t.app, s, 'POST', '/api/whatsapp/numbers/unofficial', { label: 'Celular', acceptRisk: true });
    expect(qr.statusCode, qr.body).toBe(201);
    const manual = await call(t.app, s, 'POST', '/api/whatsapp/numbers', { phoneNumberId: '1234567890', accessToken: 'EAAG' + 'x'.repeat(60), label: 'Loja' });
    expect(manual.statusCode, manual.body).toBeLessThan(300);
    // de novo o mesmo ID de número: recusa (a checagem olha a empresa toda)
    const again = await call(t.app, s, 'POST', '/api/whatsapp/numbers', { phoneNumberId: '1234567890', accessToken: 'EAAG' + 'y'.repeat(60) });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.json().error).toBe('number_exists');
    // remover olha as conversas da empresa toda; o vendedor continua listando
    const seller = await addMember(t.app, s, 'seller');
    const del = await call(t.app, s, 'DELETE', `/api/whatsapp/numbers/${qr.json().id}`);
    expect(del.statusCode, del.body).toBe(200);
    const list = (await call(t.app, s, 'GET', '/api/whatsapp/numbers')).json();
    expect(list.map((n: any) => n.id)).toEqual([manual.json().id]);
    expect((await call(t.app, seller, 'GET', '/api/whatsapp/numbers')).statusCode).toBe(200);
  });
});
