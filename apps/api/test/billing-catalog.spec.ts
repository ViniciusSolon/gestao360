import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type TestCtx } from './helpers.js';
import { COMBO_DISCOUNT_PCT, monthlyTotal, PLANS } from '../src/billing/catalog.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

describe('Catálogo de planos', () => {
  it('os planos já cobrados têm no catálogo o mesmo preço e limites do banco (a cobrança não muda)', async () => {
    const db = (await t.db.platform.query('SELECT code, price_cents, max_users, max_leads FROM plans')).rows;
    const sold = PLANS.filter((p) => p.dbCode);
    expect(sold.map((p) => p.dbCode).sort()).toEqual(['business', 'pro', 'starter']);
    for (const p of sold) {
      const row = db.find((r) => r.code === p.dbCode);
      expect(row, p.dbCode).toBeTruthy();
      expect({ price: p.priceCents, users: p.limits.users, leads: p.limits.leads ?? null })
        .toEqual({ price: row.price_cents, users: row.max_users, leads: row.max_leads });
    }
    // cada produto tem os 4 níveis, em ordem crescente de preço
    for (const product of ['crm', 'gestao'] as const) {
      const ps = PLANS.filter((p) => p.product === product);
      expect(ps.map((p) => p.tier)).toEqual(['starter', 'essential', 'pro', 'business']);
      expect([...ps].sort((x, y) => x.priceCents - y.priceCents)).toEqual(ps);
    }
  });

  it('combo: desconto só com os dois produtos', () => {
    const crm = PLANS.find((p) => p.product === 'crm' && p.tier === 'pro')!;
    const erp = PLANS.find((p) => p.product === 'gestao' && p.tier === 'pro')!;
    expect(monthlyTotal(crm, null)).toEqual({ grossCents: crm.priceCents, discountCents: 0, totalCents: crm.priceCents });
    const both = monthlyTotal(crm, erp);
    expect(both.discountCents).toBe(Math.round(((crm.priceCents + erp.priceCents) * COMBO_DISCOUNT_PCT) / 100));
    expect(both.totalCents).toBe(crm.priceCents + erp.priceCents - both.discountCents);
  });

  it('Minha conta: dono e administrador veem plano, uso e catálogo; os demais não', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const r = await call(t.app, s, 'GET', '/api/billing/account');
    expect(r.statusCode, r.body).toBe(200);
    const b = r.json();
    expect(b.subscriptions).toEqual([{ product: 'crm', tier: 'pro', planName: 'Pro', priceCents: 39900 }]);
    expect(b.totals).toEqual({ grossCents: 39900, discountCents: 0, totalCents: 39900 });
    expect(b.usage).toMatchObject({ users: 1, waNumbers: 0, automations: 0 });
    expect(b.catalog.plans).toHaveLength(8);
    const admin = await addMember(t.app, s, 'admin');
    expect((await call(t.app, admin, 'GET', '/api/billing/account')).statusCode).toBe(200);
    for (const role of ['manager', 'seller'] as const) {
      expect((await call(t.app, await addMember(t.app, s, role), 'GET', '/api/billing/account')).statusCode).toBe(403);
    }
  });
});
