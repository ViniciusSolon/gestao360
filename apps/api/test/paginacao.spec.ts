import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type TestCtx } from './helpers.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

/** Percorre as páginas seguindo o cabeçalho X-Next-Offset. */
async function all(s: any, path: string, limit: number) {
  const seen: any[] = [];
  let offset: string | undefined = '0';
  let pages = 0;
  while (offset !== undefined) {
    const sep = path.includes('?') ? '&' : '?';
    const r = await call(t.app, s, 'GET', `${path}${sep}limit=${limit}&offset=${offset}`);
    expect(r.statusCode).toBe(200);
    seen.push(...r.json());
    offset = r.headers['x-next-offset'] as string | undefined;
    pages++;
  }
  return { seen, pages };
}

describe('Paginação das listas', () => {
  it('leads: as páginas trazem todos os leads, sem repetir e sem cortar', async () => {
    const s = await signup(t.app);
    for (let i = 0; i < 7; i++) await createLead(t.app, s, { name: `Lead ${i}` });
    const { seen, pages } = await all(s, '/api/leads', 3);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(7);
    expect(new Set(seen.map((l) => l.id)).size).toBe(7);
    const one = await call(t.app, s, 'GET', '/api/leads');
    expect(one.json()).toHaveLength(7);
    expect(one.headers['x-next-offset']).toBeUndefined();
  });

  it('atividades e propostas: mesmo comportamento; vendedor continua vendo só o que é dele', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    const lead = await createLead(t.app, s, { name: 'Lead A' });
    for (let i = 0; i < 5; i++) {
      await call(t.app, s, 'POST', '/api/activities', { leadId: lead.id, type: 'task', title: `Tarefa ${i}`, assignedTo: i < 2 ? seller.userId : s.userId });
    }
    const acts = await all(s, '/api/activities', 2);
    expect(acts.seen).toHaveLength(5);
    expect(new Set(acts.seen.map((x) => x.id)).size).toBe(5);
    const mine = await all(seller, '/api/activities', 1);
    expect(mine.seen).toHaveLength(2);

    const r = await call(t.app, s, 'GET', '/api/proposals?limit=0');
    expect(r.statusCode).toBe(400);
    const big = await call(t.app, s, 'GET', '/api/leads?limit=5000');
    expect(big.statusCode).toBe(400);
  });
});
