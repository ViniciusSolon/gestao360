import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addedTaxes, priceItem, reformChargedAt, sumTotals, taxSummary } from '../src/lib/pricing.js';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type TestCtx } from './helpers.js';
import { pdfText } from './pdf-text.js';

// ---------------------------------------------------------------------------
describe('Regra dos impostos (atuais + reforma)', () => {
  const base = { id: 'p', name: 'P', priceCents: 10000, taxRateBp: 0 };
  const q = { productId: 'p', quantity: 2, discountBp: 1000 }; // bruto 200,00; desconto 20,00; líquido 180,00

  it('sem as alíquotas novas, a conta é igual à de antes (outros impostos por fora)', () => {
    const old = priceItem({ ...base, taxRateBp: 1800 }, q);
    expect(old.taxCents).toBe(3240);
    expect(old.totalCents).toBe(18000 + 3240);
    expect(old.taxes.other).toBe(3240);
  });

  it('IPI soma por fora; ICMS e PIS/COFINS ficam dentro do preço (só destacados)', () => {
    const it1 = priceItem({ ...base, ipiBp: 500, icmsBp: 1800, pisCofinsBp: 925 }, q);
    expect(it1.taxes).toMatchObject({ ipi: 900, icms: 3240, pisCofins: 1665 });
    expect(it1.taxCents).toBe(900);
    expect(it1.totalCents).toBe(18000 + 900);
  });

  it('CBS, IBS e Imposto Seletivo: em 2026 só informativos; a partir de 2027 somam por fora', () => {
    const p = { ...base, cbsBp: 90, ibsBp: 10, isBp: 200 };
    const teste = priceItem(p, q, { reformCharged: false });
    expect(teste.taxes).toMatchObject({ cbs: 162, ibs: 18, is: 360 });
    expect(teste.totalCents).toBe(18000);
    const cobrado = priceItem(p, q, { reformCharged: true });
    expect(cobrado.taxCents).toBe(162 + 18 + 360);
    expect(cobrado.totalCents).toBe(18000 + 540);
    expect(addedTaxes(false)).toEqual(['other', 'ipi']);
  });

  it('a virada é 1º de janeiro de 2027 no horário de Brasília', () => {
    expect(reformChargedAt(new Date('2026-12-31T23:59:00-03:00'))).toBe(false);
    expect(reformChargedAt(new Date('2027-01-01T00:00:00-03:00'))).toBe(true);
    expect(reformChargedAt(new Date('2027-01-01T02:30:00Z'))).toBe(false); // ainda 31/12 em Brasília
  });

  it('arredonda cada imposto separado (half-up) e o total da proposta soma só os que são por fora', () => {
    const a = priceItem({ ...base, priceCents: 1999, ipiBp: 325, icmsBp: 1800 }, { productId: 'p', quantity: 1.5, discountBp: 500 });
    expect(a.grossCents - a.discountCents).toBe(2849);
    expect(a.taxes.ipi).toBe(93); // 92,59 → 93
    expect(a.taxes.icms).toBe(513); // 512,82 → 513
    const t = sumTotals([a, a], 100);
    expect(t.taxCents).toBe(186);
    expect(t.totalCents).toBe(2 * 2849 + 186 + 100);
  });

  it('resumo separa o que soma, o que está incluso e o que é informativo, com as alíquotas', () => {
    const row = (o: Record<string, unknown>) => ({ unit_price_cents: 10000, quantity: '1.000', discount_bp: 0, tax_rate_bp: 0, ...o });
    const s = taxSummary([row({ ipi_bp: 500, icms_bp: 1800, cbs_bp: 90 }), row({ icms_bp: 1200, cbs_bp: 90 })]);
    expect(s.added).toEqual([{ key: 'ipi', label: 'IPI', cents: 500, rates: [500] }]);
    expect(s.included).toEqual([{ key: 'icms', label: 'ICMS', cents: 3000, rates: [1200, 1800] }]);
    expect(s.informative).toEqual([{ key: 'cbs', label: 'CBS', cents: 180, rates: [90] }]);
  });
});

// ---------------------------------------------------------------------------
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const reforma = { ipiBp: 325, icmsBp: 1800, pisCofinsBp: 925, cbsBp: 90, ibsBp: 10, isBp: 0, cclassTrib: '000001', cstIbsCbs: '000' };

describe('Impostos no cadastro e na proposta', () => {
  it('produto guarda as alíquotas e a classificação; formatos inválidos dão 400', async () => {
    const s = await signup(t.app);
    const p = await createProduct(t.app, s, { taxRateBp: 0, ...reforma });
    expect(p).toMatchObject({ ipi_bp: 325, icms_bp: 1800, pis_cofins_bp: 925, cbs_bp: 90, ibs_bp: 10, cclass_trib: '000001', cst_ibs_cbs: '000' });
    const list = (await call(t.app, s, 'GET', '/api/products')).json();
    expect(list[0]).toMatchObject({ ipi_bp: 325, cclass_trib: '000001' });
    for (const bad of [{ ipiBp: -1 }, { cbsBp: 10001 }, { icmsBp: 1.5 }, { cclassTrib: '12345' }, { cstIbsCbs: '1a1' }]) {
      expect((await call(t.app, s, 'PATCH', `/api/products/${p.id}`, bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    // editar outro campo não zera os impostos; null apaga a classificação
    await call(t.app, s, 'PATCH', `/api/products/${p.id}`, { name: 'Novo nome' });
    expect((await call(t.app, s, 'PATCH', `/api/products/${p.id}`, { cclassTrib: null })).json()).toMatchObject({ name: 'Novo nome', ipi_bp: 325, cclass_trib: null });
  });

  it('vendedor não altera imposto do produto', async () => {
    const owner = await signup(t.app);
    const p = await createProduct(t.app, owner, reforma);
    const seller = await addMember(t.app, owner, 'seller');
    expect((await call(t.app, seller, 'PATCH', `/api/products/${p.id}`, { ipiBp: 0 })).statusCode).toBe(403);
  });

  it('proposta copia as alíquotas; IPI soma, ICMS e PIS/COFINS não; CBS/IBS conforme o ano', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s);
    const prod = await createProduct(t.app, s, { priceCents: 10000, taxRateBp: 0, ...reforma });
    const r = await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: prod.id, quantity: 2, discountPercent: 10 }], freightCents: 500 }, { 'idempotency-key': randomUUID() });
    expect(r.statusCode, r.body).toBe(201);
    const charged = reformChargedAt();
    const expectedTax = 585 + (charged ? 162 + 18 : 0); // IPI 3,25% de 180,00 (+ CBS/IBS a partir de 2027)
    expect(Number(r.json().tax_cents)).toBe(expectedTax);
    expect(Number(r.json().total_cents)).toBe(18000 + expectedTax + 500);

    const det = (await call(t.app, s, 'GET', `/api/proposals/${r.json().id}`)).json();
    expect(det.items[0]).toMatchObject({ ipi_bp: 325, icms_bp: 1800, pis_cofins_bp: 925, cbs_bp: 90, ibs_bp: 10, cclass_trib: '000001', reform_charged: charged });
    expect(det.taxes.added.map((l: any) => l.key)).toEqual(charged ? ['ipi', 'cbs', 'ibs'] : ['ipi']);
    expect(det.taxes.included).toEqual([
      { key: 'icms', label: 'ICMS', cents: 3240, rates: [1800] },
      { key: 'pisCofins', label: 'PIS/COFINS', cents: 1665, rates: [925] },
    ]);
    expect(det.taxes.added.reduce((a: number, l: any) => a + l.cents, 0)).toBe(expectedTax);

    // mudar o produto depois não muda a proposta já feita
    await call(t.app, s, 'PATCH', `/api/products/${prod.id}`, { ipiBp: 1500, icmsBp: 0 });
    const again = (await call(t.app, s, 'GET', `/api/proposals/${r.json().id}`)).json();
    expect(again.items[0]).toMatchObject({ ipi_bp: 325, icms_bp: 1800 });
    expect(Number(again.total_cents)).toBe(18000 + expectedTax + 500);
  });

  it('produto sem as alíquotas novas: proposta com o mesmo valor de antes', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s);
    const prod = await createProduct(t.app, s, { priceCents: 10000, taxRateBp: 1000 });
    const r = (await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
    expect([Number(r.tax_cents), Number(r.total_cents)]).toEqual([1000, 11000]);
  });

  it('PDF mostra cada imposto: IPI no total, ICMS e PIS/COFINS como inclusos, nos dois modelos', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s);
    const prod = await createProduct(t.app, s, { priceCents: 10000, taxRateBp: 0, ...reforma });
    const p = (await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: prod.id, quantity: 2, discountPercent: 10 }] }, { 'idempotency-key': randomUUID() })).json();
    for (const template of ['classico', 'moderno']) {
      await call(t.app, s, 'PUT', '/api/proposal-branding', { template, primaryColor: '#0f2a4a', accentColor: '#22c55e', font: 'helvetica', company: {}, options: {} });
      const pdf = pdfText((await call(t.app, s, 'GET', `/api/proposals/${p.id}/pdf`)).rawPayload).replace(/\u00a0/g, ' ');
      expect(pdf, template).toContain('IPI');
      expect(pdf, template).toContain('R$ 5,85');
      expect(pdf, template).toMatch(/Inclusos no preço \(destacados\): ICMS.*R\$ 32,40 · PIS\/COFINS.*R\$ 16,65/);
      if (!reformChargedAt()) expect(pdf, template).toMatch(/informativo.*CBS.*R\$ 1,62 · IBS.*R\$ 0,18/);
    }
  });
});
