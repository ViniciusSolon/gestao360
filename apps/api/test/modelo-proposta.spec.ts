import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { pdfImageCount, pdfText } from './pdf-text.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent = []; });

// PNG de verdade (4x4, vermelho) montado aqui, e um WebP (só o cabeçalho) para o tipo pelos bytes
function makePng(w = 4, h = 4) {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; // 8 bits, RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, Buffer.from([220, 30, 30]))]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const PNG = makePng();
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(16)]);

const text = (pdf: Buffer) => pdfText(pdf).replace(/\u00a0/g, ' ');

const modelo = (over: Record<string, unknown> = {}) => ({
  template: 'classico',
  primaryColor: '#2F8F3A',
  accentColor: '#22c55e',
  font: 'helvetica',
  company: {
    legalName: 'Usaplast Indústria de Plásticos Ltda',
    cnpj: '11.222.333/0001-81',
    ie: '123.456.789.110',
    address: 'Rua das Indústrias, 100 - Jundiaí/SP',
    phone: '(11) 3333-4444',
    email: 'Vendas@Usaplast.com.br',
    site: 'www.usaplast.com.br',
    slogan: 'Plástico com Propósito, Mundo com Futuro.',
    headline: 'Soluções para coleta de resíduos',
    footer: 'Frete CIF acima de R$ 5.000,00.',
  },
  options: { showSku: true, showNcm: true },
  ...over,
});

const save = (s: Session, body: unknown) => call(t.app, s, 'PUT', '/api/proposal-branding', body);
const putLogo = (s: Session, body: Buffer | string, type = 'image/png') => call(t.app, s, 'PUT', '/api/proposal-branding/logo', body, { 'content-type': type });

async function proposalOf(s: Session, admin: Session = s) {
  const lead = await createLead(t.app, s, { name: 'Marcos Pereira', company: 'Global Shipping', email: 'marcos@global.com', phone: '(11) 98888-1111' });
  const prod = await createProduct(t.app, admin, { sku: 'LX-120', name: 'Lixeira 120 L', priceCents: 28900, taxRateBp: 325, ncm: '39249000' });
  const p = (await call(t.app, s, 'POST', '/api/proposals', {
    leadId: lead.id, items: [{ productId: prod.id, quantity: 10, discountPercent: 5 }], freightCents: 15000, paymentTerms: '28/35/42 dias',
  }, { 'idempotency-key': randomUUID() })).json();
  return { lead, prod, p };
}

const pdfOf = async (s: Session, id: string) => {
  const r = await call(t.app, s, 'GET', `/api/proposals/${id}/pdf`);
  expect(r.statusCode, r.body).toBe(200);
  expect(r.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
  return r.rawPayload;
};

// ---------------------------------------------------------------------------
describe('Modelo da proposta: configuração', () => {
  it('sem configuração, então vem o modelo moderno com o nome da empresa', async () => {
    const s = await signup(t.app, { companyName: 'Lar Plásticos' });
    const r = (await call(t.app, s, 'GET', '/api/proposal-branding')).json();
    expect(r).toMatchObject({ template: 'moderno', primaryColor: '#0f2a4a', font: 'helvetica', hasLogo: false, company: { legalName: 'Lar Plásticos' } });
    expect(r.options).toMatchObject({ showImages: true, showTaxes: true });
  });

  it('quando o admin salva, então todos da empresa leem o modelo; cor e e-mail normalizados, CNPJ só dígitos', async () => {
    const owner = await signup(t.app);
    const admin = await addMember(t.app, owner, 'admin');
    const seller = await addMember(t.app, owner, 'seller');
    const r = await save(admin, modelo({ options: { showNcm: false } }));
    expect(r.statusCode, r.body).toBe(200);
    const got = (await call(t.app, seller, 'GET', '/api/proposal-branding')).json();
    expect(got).toMatchObject({ template: 'classico', primaryColor: '#2f8f3a', company: { cnpj: '11222333000181', email: 'vendas@usaplast.com.br' } });
    expect(got.options).toMatchObject({ showNcm: false, showImages: true });
  });

  it('vendedor e gerente não mudam o modelo nem o logo', async () => {
    const owner = await signup(t.app);
    for (const role of ['seller', 'manager'] as const) {
      const m = await addMember(t.app, owner, role);
      expect((await save(m, modelo())).statusCode).toBe(403);
      expect((await putLogo(m, PNG)).statusCode).toBe(403);
      expect((await call(t.app, m, 'DELETE', '/api/proposal-branding/logo')).statusCode).toBe(403);
      expect((await call(t.app, m, 'POST', '/api/proposal-branding/preview', modelo())).statusCode).toBe(403);
    }
    expect(Number((await t.db.platform.query('SELECT count(*) FROM proposal_branding')).rows[0].count)).toBe(0);
  });

  it('dados inválidos dão 400 e nada é salvo', async () => {
    const s = await signup(t.app);
    const bad = [
      modelo({ primaryColor: 'red' }),
      modelo({ accentColor: '#12345' }),
      modelo({ template: 'futurista' }),
      modelo({ font: 'comic' }),
      modelo({ company: { cnpj: '11.222.333/0001-00' } }),
      modelo({ company: { email: 'sem-arroba' } }),
      modelo({ company: { slogan: 'x'.repeat(121) } }),
      modelo({ company: { campoExtra: 'x' } }),
      modelo({ options: { showMargem: true } }),
    ];
    for (const b of bad) expect((await save(s, b)).statusCode, JSON.stringify(b)).toBe(400);
    expect(Number((await t.db.platform.query('SELECT count(*) FROM proposal_branding')).rows[0].count)).toBe(0);
  });

  it('logo: aceita PNG/JPEG conferindo os bytes; recusa WebP, HTML e arquivo acima de 1 MB; pode remover', async () => {
    const s = await signup(t.app);
    expect((await putLogo(s, PNG)).statusCode).toBe(200);
    const img = await call(t.app, s, 'GET', '/api/proposal-branding/logo');
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.headers['x-content-type-options']).toBe('nosniff');
    expect(img.rawPayload.equals(PNG)).toBe(true);
    expect((await call(t.app, s, 'GET', '/api/proposal-branding')).json().hasLogo).toBe(true);

    expect((await putLogo(s, WEBP, 'image/webp')).statusCode).toBe(400);
    expect((await putLogo(s, '<svg onload="alert(1)"/>', 'image/png')).statusCode).toBe(400);
    expect((await putLogo(s, Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]))).statusCode).toBe(413);
    expect((await call(t.app, s, 'GET', '/api/proposal-branding/logo')).rawPayload.equals(PNG)).toBe(true);

    // salvar o resto do modelo não apaga o logo
    await save(s, modelo());
    expect((await call(t.app, s, 'GET', '/api/proposal-branding')).json().hasLogo).toBe(true);

    expect((await call(t.app, s, 'DELETE', '/api/proposal-branding/logo')).statusCode).toBe(200);
    expect((await call(t.app, s, 'GET', '/api/proposal-branding/logo')).statusCode).toBe(404);
    expect((await call(t.app, s, 'GET', '/api/proposal-branding')).json()).toMatchObject({ hasLogo: false, template: 'classico' });
  });

  it('pré-visualização usa o que está na tela, sem salvar', async () => {
    const s = await signup(t.app);
    const r = await call(t.app, s, 'POST', '/api/proposal-branding/preview', modelo({ template: 'moderno', company: { headline: 'Título ainda não salvo' } }));
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers['content-type']).toBe('application/pdf');
    expect(text(r.rawPayload)).toContain('Título ainda não salvo');
    expect((await call(t.app, s, 'GET', '/api/proposal-branding')).json().template).toBe('moderno');
    expect(Number((await t.db.platform.query('SELECT count(*) FROM proposal_branding')).rows[0].count)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
describe('Modelo da proposta: PDF', () => {
  it('modelo clássico: cabeçalho com os dados da empresa, faixa "PROPOSTA", código/NCM e os valores gravados', async () => {
    const s = await signup(t.app);
    await save(s, modelo());
    const { p } = await proposalOf(s);
    const pdf = text(await pdfOf(s, p.id));
    expect(pdf).toContain('Usaplast Indústria de Plásticos Ltda');
    expect(pdf).toContain('CNPJ: 11.222.333/0001-81');
    expect(pdf).toContain('IE: 123.456.789.110');
    expect(pdf).toContain(`PROPOSTA: ${p.number}`);
    expect(pdf).toContain('Global Shipping');
    expect(pdf).toContain('LX-120');
    expect(pdf).toContain('39249000');
    expect(pdf).toContain('FORMA DE PAGAMENTO');
    expect(pdf).toContain('28/35/42 dias');
    // valores: os da proposta, sem recalcular nada
    const brl = (c: number) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\u00a0/g, ' ');
    const row = (await t.db.platform.query('SELECT * FROM proposals WHERE id = $1', [p.id])).rows[0];
    for (const v of ['subtotal_cents', 'discount_cents', 'tax_cents', 'freight_cents', 'total_cents']) expect(pdf).toContain(brl(Number(row[v])));
    const item = (await t.db.platform.query('SELECT * FROM proposal_items WHERE proposal_id = $1', [p.id])).rows[0];
    expect(pdf).toContain(brl(Number(item.total_cents)));
    expect(pdf).toContain(brl(Number(row.tax_cents))); // um item só: imposto do item = imposto da proposta
  });

  it('modelo moderno: frase, título, seções numeradas e o total em destaque; opções escondem NCM e impostos', async () => {
    const s = await signup(t.app);
    await save(s, modelo({ template: 'moderno', options: { showNcm: false, showTaxes: false } }));
    const { p } = await proposalOf(s);
    const pdf = text(await pdfOf(s, p.id));
    expect(pdf).toContain('Soluções para coleta de resíduos');
    expect(pdf).toContain('Plástico com Propósito, Mundo com Futuro.');
    expect(pdf).toContain('DADOS DO CLIENTE');
    expect(pdf).toContain('RESUMO FINANCEIRO');
    expect(pdf).toContain('TOTAL DA PROPOSTA');
    expect(pdf).toContain('LX-120');
    expect(pdf).not.toContain('39249000');
    expect(pdf).not.toContain('Impostos');
  });

  it('logo e foto do produto (PNG) entram no PDF; foto WebP é ignorada sem quebrar', async () => {
    const s = await signup(t.app);
    const { p, prod } = await proposalOf(s);
    expect(pdfImageCount(await pdfOf(s, p.id))).toBe(0);
    await putLogo(s, PNG);
    expect(pdfImageCount(await pdfOf(s, p.id))).toBe(1);
    await call(t.app, s, 'PUT', `/api/products/${prod.id}/image`, PNG, { 'content-type': 'image/png' });
    expect(pdfImageCount(await pdfOf(s, p.id))).toBe(2);
    await call(t.app, s, 'PUT', `/api/products/${prod.id}/image`, WEBP, { 'content-type': 'image/webp' });
    expect(pdfImageCount(await pdfOf(s, p.id))).toBe(1);
  });

  it('vendedor gera o PDF da própria proposta com o modelo da empresa', async () => {
    const owner = await signup(t.app);
    await save(owner, modelo());
    const seller = await addMember(t.app, owner, 'seller');
    const { p } = await proposalOf(seller, owner);
    expect(text(await pdfOf(seller, p.id))).toContain('Usaplast Indústria de Plásticos Ltda');
  });

  it('o modelo de uma empresa nunca aparece no PDF de outra', async () => {
    const a = await signup(t.app);
    await save(a, modelo({ company: { legalName: 'Empresa A Secreta' } }));
    await putLogo(a, PNG);
    const b = await signup(t.app, { companyName: 'Empresa B' });
    const { p } = await proposalOf(b);
    const pdf = await pdfOf(b, p.id);
    expect(text(pdf)).not.toContain('Empresa A Secreta');
    expect(text(pdf)).toContain('Empresa B');
    expect(pdfImageCount(pdf)).toBe(0);
  });

  it('link público (sem login) usa o modelo, o logo e a foto do produto; e-mail leva o mesmo PDF', async () => {
    const s = await signup(t.app);
    await save(s, modelo({ template: 'moderno' }));
    await putLogo(s, PNG);
    const { p, prod } = await proposalOf(s);
    await call(t.app, s, 'PUT', `/api/products/${prod.id}/image`, PNG, { 'content-type': 'image/png' });
    const { url } = (await call(t.app, s, 'POST', `/api/proposals/${p.id}/share/whatsapp`)).json();
    const r = await t.app.inject({ method: 'GET', url: `/api/public/propostas/${url.split('/').pop()}` });
    expect(r.statusCode).toBe(200);
    const pdf = r.rawPayload;
    expect(text(pdf)).toContain('Soluções para coleta de resíduos');
    expect(text(pdf)).toContain('marcos@global.com');
    expect(text(pdf)).toContain('LX-120');
    expect(pdfImageCount(pdf)).toBe(2);

    await call(t.app, s, 'PUT', '/api/channels/email', { fromName: 'Usaplast', fromEmail: 'vendas@usaplast.com.br', apiKey: 're_chave_teste_1234' });
    const e = await call(t.app, s, 'POST', `/api/proposals/${p.id}/share/email`, {}, { 'idempotency-key': randomUUID() });
    expect(e.statusCode, e.body).toBe(200);
    const att = Buffer.from((t.messaging.sent.at(-1)!.payload as any).attachments[0].contentBase64, 'base64');
    expect(text(att)).toContain('Soluções para coleta de resíduos');
    expect(pdfImageCount(att)).toBe(2);
  });

  it('proposta com muitos itens quebra em páginas e numera "Página x de y" nos dois modelos', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s);
    const prods = [];
    for (let i = 0; i < 14; i++) prods.push(await createProduct(t.app, s, { name: `Produto ${i} com um nome bem comprido para ocupar espaço na linha` }));
    const p = (await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: prods.map((x) => ({ productId: x.id, quantity: 1 })) }, { 'idempotency-key': randomUUID() })).json();
    for (const template of ['moderno', 'classico']) {
      await save(s, modelo({ template }));
      const pdf = text(await pdfOf(s, p.id));
      expect(pdf, template).toMatch(/Página 1 de [2-9]/);
      expect(pdf, template).toContain('Produto 13 com um nome');
    }
  });
});
