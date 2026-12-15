import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { drainJobs } from '../src/jobs/runner.js';

const APP_SECRET = 'meta-app-secret-' + 't'.repeat(24);
let t: TestCtx;
beforeAll(async () => { t = await createTestApp({ WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_VERIFY_TOKEN: 'verifica-' + 't'.repeat(20) }); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const newTag = (s: Session, name: string, color = '#22aa55') => call(t.app, s, 'POST', '/api/tags', { name, color });
const setTags = (s: Session, leadId: string, tagIds: string[]) => call(t.app, s, 'PUT', `/api/leads/${leadId}/tags`, { tagIds });

describe('Etiquetas', () => {
  it('cria, renomeia, muda a cor e exclui; nome repetido (sem diferenciar maiúsculas) é recusado', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const seller = await addMember(t.app, s, 'seller');
    const vip = await newTag(seller, 'VIP', '#FF0000');
    expect(vip.statusCode, vip.body).toBe(201);
    expect(vip.json()).toMatchObject({ name: 'VIP', color: '#ff0000' });
    expect((await newTag(s, 'vip')).json().error).toBe('tag_exists');
    expect((await newTag(s, 'Cor ruim', 'vermelho')).statusCode).toBe(400);
    // editar e excluir: gerente ou acima
    expect((await call(t.app, seller, 'PATCH', `/api/tags/${vip.json().id}`, { name: 'Cliente VIP' })).statusCode).toBe(403);
    expect((await call(t.app, seller, 'DELETE', `/api/tags/${vip.json().id}`)).statusCode).toBe(403);
    const r = await call(t.app, s, 'PATCH', `/api/tags/${vip.json().id}`, { name: 'Cliente VIP', color: '#0000ff' });
    expect(r.json()).toMatchObject({ name: 'Cliente VIP', color: '#0000ff' });
    await newTag(s, 'Urgente');
    expect((await call(t.app, s, 'PATCH', `/api/tags/${vip.json().id}`, { name: 'URGENTE' })).json().error).toBe('tag_exists');
    expect((await call(t.app, s, 'DELETE', `/api/tags/${vip.json().id}`)).statusCode).toBe(200);
    expect((await call(t.app, s, 'GET', '/api/tags')).json().map((x: any) => x.name)).toEqual(['Urgente']);
    // outra empresa não vê nem usa
    const other = await signup(t.app);
    expect((await call(t.app, other, 'GET', '/api/tags')).json()).toEqual([]);
  });

  it('várias etiquetas no lead, histórico, filtro na lista de leads; excluir a etiqueta tira dos leads', async () => {
    const s = await signup(t.app);
    const [vip, ind] = [(await newTag(s, 'VIP')).json(), (await newTag(s, 'Indicação')).json()];
    const a = await createLead(t.app, s, { name: 'Lead A' });
    const b = await createLead(t.app, s, { name: 'Lead B' });
    const r = await setTags(s, a.id, [vip.id, ind.id, vip.id]);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().map((x: any) => x.name)).toEqual(['Indicação', 'VIP']);
    await setTags(s, b.id, [ind.id]);
    const detail = (await call(t.app, s, 'GET', `/api/leads/${a.id}`)).json();
    expect(detail.tags.map((x: any) => x.name)).toEqual(['Indicação', 'VIP']);
    expect(detail.events.find((e: any) => e.type === 'tags_changed').data).toEqual({ added: ['Indicação', 'VIP'], removed: [] });
    // tirar uma
    await setTags(s, a.id, [ind.id]);
    expect((await call(t.app, s, 'GET', `/api/leads/${a.id}`)).json().events.filter((e: any) => e.type === 'tags_changed')[0].data).toEqual({ added: [], removed: ['VIP'] });
    // filtro
    const byInd = (await call(t.app, s, 'GET', `/api/leads?tags=${ind.id}`)).json();
    expect(byInd.map((l: any) => l.name).sort()).toEqual(['Lead A', 'Lead B']);
    expect(byInd[0].tags.map((x: any) => x.name)).toEqual(['Indicação']);
    expect((await call(t.app, s, 'GET', `/api/leads?tags=${vip.id}`)).json()).toEqual([]);
    expect((await call(t.app, s, 'GET', '/api/tags')).json().find((x: any) => x.id === ind.id).leads).toBe(2);
    await call(t.app, s, 'DELETE', `/api/tags/${ind.id}`);
    expect((await call(t.app, s, 'GET', `/api/leads/${a.id}`)).json().tags).toEqual([]);
    // etiqueta de outra empresa: inválida
    const other = await signup(t.app);
    const alien = (await newTag(other, 'Alheia')).json();
    expect((await setTags(s, a.id, [alien.id])).json().error).toBe('invalid_tag');
    expect((await setTags(s, a.id, Array.from({ length: 21 }, () => vip.id))).statusCode).toBe(400);
  });

  it('vendedor só põe etiqueta nos leads dele (API e banco)', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const ana = await addMember(t.app, s, 'seller');
    const bia = await addMember(t.app, s, 'seller');
    const tag = (await newTag(s, 'Quente')).json();
    const leadDaBia = await createLead(t.app, s, { name: 'Da Bia', ownerId: bia.userId });
    expect((await setTags(ana, leadDaBia.id, [tag.id])).statusCode).toBe(404);
    const asAna = { tenantId: s.tenantId, userId: ana.userId, role: 'seller' };
    await expect(t.db.withAuth(asAna, (c) => c.query('INSERT INTO lead_tags (tenant_id, lead_id, tag_id) VALUES ($1, $2, $3)', [s.tenantId, leadDaBia.id, tag.id]))).rejects.toThrow();
    expect((await setTags(bia, leadDaBia.id, [tag.id])).statusCode).toBe(200);
    expect((await call(t.app, ana, 'GET', `/api/leads?tags=${tag.id}`)).json()).toEqual([]);
  });

  it('Atendimento: conversa mostra etiquetas e etapa do lead; filtra por etiqueta ou etapa', async () => {
    const s = await signup(t.app);
    const pn = `50987654${String(Date.now()).slice(-4)}`;
    expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId: pn, accessToken: 'EAAG-segredo-meta-999999' })).statusCode).toBe(200);
    const inbound = async (from: string, id: string) => {
      const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp', metadata: { display_phone_number: '5511900000000', phone_number_id: pn },
        contacts: [{ wa_id: from, profile: { name: 'Cli' } }],
        messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'oi' } }] } }] }] });
      const sig = `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;
      await t.app.inject({ method: 'POST', url: '/api/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: raw });
      await drainJobs(t.deps);
    };
    await inbound('5511955550001', 'wamid.TAG1');
    await inbound('5511955550002', 'wamid.TAG2');
    const list = async (qs = '') => (await call(t.app, s, 'GET', `/api/whatsapp/conversations?box=meus${qs}`)).json() as any[];
    const convs = await list();
    expect(convs).toHaveLength(2);
    expect(convs[0]).toMatchObject({ stage_name: expect.any(String), tags: [] });
    const vip = (await newTag(s, 'VIP', '#aa00aa')).json();
    const c1 = convs.find((c) => c.phone === '5511955550001');
    await setTags(s, c1.lead_id, [vip.id]);
    const f = await list(`&tags=${vip.id}`);
    expect(f.map((c) => c.phone)).toEqual(['5511955550001']);
    expect(f[0].tags).toEqual([{ id: vip.id, name: 'VIP', color: '#aa00aa' }]);
    // muda a etapa no CRM: a "etiqueta" de etapa acompanha
    const stages = (await call(t.app, s, 'GET', '/api/stages')).json().filter((x: any) => x.kind === 'open');
    const c2 = convs.find((c) => c.phone === '5511955550002');
    await call(t.app, s, 'POST', `/api/leads/${c2.lead_id}/move`, { stageId: stages[1].id });
    const byStage = await list(`&stages=${stages[1].id}`);
    expect(byStage.map((c) => [c.phone, c.stage_name])).toEqual([['5511955550002', stages[1].name]]);
    // etiqueta OU etapa
    expect((await list(`&tags=${vip.id}&stages=${stages[1].id}`)).length).toBe(2);
    const detail = (await call(t.app, s, 'GET', `/api/whatsapp/conversations/${c1.id}`)).json();
    expect(detail.lead.tags.map((x: any) => x.name)).toEqual(['VIP']);
  });
});
