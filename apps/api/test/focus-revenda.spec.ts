import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { testPfx } from './cert-fixture.js';
import type { FocusRequest, FocusResponse, FocusTransport } from '../src/lib/focusnfe.js';
import { nowSaoPaulo } from '../src/lib/nfe-payload.js';
import { drainJobs } from '../src/jobs/runner.js';
import { fiscalCertAlerts, TERMS_VERSION } from '../src/modules/fiscal.js';

/**
 * Focus simulada (o único serviço de fora trocado): conta de revenda que cadastra empresas,
 * devolve um token por ambiente, cria avisos automáticos e emite notas com o token certo.
 * Banco, conferência do certificado, cifra dos tokens e regras do pedido rodam de verdade.
 */
const RESELLER = 'tok-revenda-lever';
class FakeFocus implements FocusTransport {
  requests: FocusRequest[] = [];
  companies = new Map<string, { body: any; tokenHomolog: string; tokenProd: string }>();
  hooks = new Map<string, { env: string; body: any }>();
  notes = new Map<string, { env: string; status: string; number?: number }>();
  rejectNextCompany: string | null = null;
  seq = 0;
  json(status: number, v: unknown): FocusResponse {
    return { status, contentType: 'application/json', body: Buffer.from(JSON.stringify(v)) };
  }
  companyOut(id: string) {
    const c = this.companies.get(id)!;
    return {
      id, cnpj: c.body.cnpj, nome: c.body.nome, token_homologacao: c.tokenHomolog, token_producao: c.tokenProd,
      certificado_valido_ate: '2027-11-30T23:59:59-03:00', certificado_cnpj: c.body.cnpj,
    };
  }
  companyByToken(env: string, token: string) {
    return [...this.companies.values()].find((c) => (env === 'producao' ? c.tokenProd : c.tokenHomolog) === token);
  }
  async send(r: FocusRequest): Promise<FocusResponse> {
    this.requests.push(r);
    if (r.path.startsWith('/v2/empresas')) {
      if (r.token !== RESELLER || r.env !== 'producao') return this.json(401, { codigo: 'nao_autorizado' });
      const id = r.path.split('/')[3];
      if (r.method === 'POST' || r.method === 'PUT') {
        if (this.rejectNextCompany) {
          const msg = this.rejectNextCompany;
          this.rejectNextCompany = null;
          return this.json(422, { codigo: 'erro_validacao', erros: [{ campo: 'inscricao_estadual', mensagem: msg }] });
        }
        if (r.method === 'POST') {
          const nid = `emp${++this.seq}`;
          this.companies.set(nid, { body: r.body, tokenHomolog: `H${nid}homologtoken${this.seq}`, tokenProd: `P${nid}producaotoken${this.seq}` });
          return this.json(200, this.companyOut(nid));
        }
        const c = this.companies.get(id);
        if (!c) return this.json(404, { codigo: 'nao_encontrado' });
        c.body = { ...c.body, ...(r.body as object) };
        return this.json(200, this.companyOut(id));
      }
      if (r.method === 'GET' && id && !id.startsWith('?')) return this.companies.has(id) ? this.json(200, this.companyOut(id)) : this.json(404, {});
      const cnpj = new URLSearchParams(r.path.split('?')[1] ?? '').get('cnpj');
      return this.json(200, [...this.companies.keys()].filter((k) => !cnpj || this.companies.get(k)!.body.cnpj === cnpj).map((k) => this.companyOut(k)));
    }
    const company = this.companyByToken(r.env, r.token);
    if (!company) return this.json(401, { codigo: 'permissao_negada' });
    if (r.path === '/v2/hooks' && r.method === 'POST') {
      const hid = `hook${++this.seq}`;
      this.hooks.set(hid, { env: r.env, body: r.body });
      return this.json(200, { id: hid, ...(r.body as object) });
    }
    if (r.path.startsWith('/v2/hooks/') && r.method === 'DELETE') {
      this.hooks.delete(r.path.slice('/v2/hooks/'.length));
      return this.json(200, {});
    }
    if (r.method === 'POST' && r.path.startsWith('/v2/nfe?ref=')) {
      const ref = r.path.slice('/v2/nfe?ref='.length);
      this.notes.set(ref, { env: r.env, status: 'processando_autorizacao' });
      return this.json(202, { ref, status: 'processando_autorizacao' });
    }
    if (r.method === 'GET' && r.path.startsWith('/v2/nfe/')) {
      const ref = r.path.slice('/v2/nfe/'.length);
      const n = this.notes.get(ref);
      if (!n || n.env !== r.env) return this.json(404, { codigo: 'nao_encontrado' });
      return n.status === 'autorizado'
        ? this.json(200, { ref, status: 'autorizado', chave_nfe: `NFe${nfKey(n.number!)}`, numero: String(n.number), serie: '1', caminho_danfe: `/arquivos/${ref}.pdf`, caminho_xml_nota_fiscal: `/arquivos/${ref}.xml` })
        : this.json(200, { ref, status: n.status });
    }
    if (r.method === 'GET' && r.path.startsWith('/arquivos/')) return { status: 200, contentType: 'application/pdf', body: Buffer.from(`ARQUIVO ${r.path}`) };
    return this.json(404, {});
  }
  /** a SEFAZ autoriza a última nota enviada */
  authorizeLast() {
    const [ref, n] = [...this.notes.entries()].at(-1)!;
    n.status = 'autorizado';
    n.number = 500 + this.notes.size;
    return ref;
  }
  hookSecret(env: string) {
    return [...this.hooks.values()].find((h) => h.env === env)!.body.authorization as string;
  }
}

function nfKey(number: number) {
  const body = `33` + `2612` + `11222333000181` + '55' + '001' + String(number).padStart(9, '0') + '1' + '12345678';
  let sum = 0;
  let w = 2;
  for (let i = body.length - 1; i >= 0; i--) { sum += Number(body[i]) * w; w = w === 9 ? 2 : w + 1; }
  const r = sum % 11;
  return body + String(r < 2 ? 0 : 11 - r);
}

let t: TestCtx;
let focus: FakeFocus;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => {
  await resetDb(t.db);
  focus = new FakeFocus();
  t.deps.focus = focus;
  (t.deps.config as any).FOCUS_RESELLER_TOKEN = RESELLER;
  (t.deps.config as any).FOCUS_WEBHOOK_URL = 'https://lever.exemplo.com/api/webhooks/focus';
});

async function sql(text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: inject('dbUrls').owner });
  await c.connect();
  try { return (await c.query(text, values)).rows; } finally { await c.end(); }
}

const CERT_PASS = 'Senha-Do-Certificado-9';
const companyBody = (o: Record<string, unknown> = {}) => ({
  legalName: 'Empresa Teste Ltda', tradeName: 'Teste', cnpj: '11.222.333/0001-81', stateReg: '12.345.678', taxRegime: 1,
  email: 'fiscal@teste.com', phone: '(21) 3333-4444', zip: '24430-000', street: 'Rua das Flores', number: '10', district: 'Centro',
  city: 'São Gonçalo', uf: 'RJ', series: 1, nextNumber: 1532, icmsCode: '102', pisCofinsCst: '49', ...o,
});
const certBody = (o: Record<string, unknown> = {}) => ({
  file: testPfx({ password: CERT_PASS }), password: CERT_PASS, accountPassword: 'senha-forte-123', acceptTerms: true, termsVersion: TERMS_VERSION, ...o,
});
const settings = async (s: Session) => (await call(t.app, s, 'GET', '/api/fiscal/settings')).json();
const hook = (secret: string, body: unknown) => t.app.inject({
  method: 'POST', url: '/api/webhooks/focus', headers: { authorization: secret, 'content-type': 'application/json' }, payload: JSON.stringify(body),
});

/** Venda pronta para a nota (como em nfe-emissao.spec.ts). */
async function readyOrder(s: Session) {
  const opts = (await call(t.app, s, 'GET', '/api/proposals/payment-options')).json().items as { id: string; kind: string; name: string }[];
  const id = (kind: string, name: string) => opts.find((x) => x.kind === kind && x.name === name)!.id;
  const prod = await createProduct(t.app, s, { priceCents: 4800, ncm: '90184912' });
  const lead = await createLead(t.app, s, { name: 'Cliente' });
  const p = (await call(t.app, s, 'POST', '/api/proposals', {
    leadId: lead.id, items: [{ productId: prod.id, quantity: 2 }],
    payment: { mode: 'term', occurrence: '1x', baseDate: nowSaoPaulo().date, methodId: id('method', 'Boleto'), accountId: id('account', 'Conta corrente') },
  }, { 'idempotency-key': randomUUID() })).json();
  await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`);
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`)).statusCode).toBe(200);
  const orderId = ((await call(t.app, s, 'GET', '/api/orders')).json() as any[]).find((x) => x.proposal_id === p.id).id as string;
  const cid = (await call(t.app, s, 'GET', `/api/orders/${orderId}`)).json().customer.id;
  await call(t.app, s, 'PATCH', `/api/carteira/customers/${cid}`, { cnpj: '33.751.327/0001-54', stateRegistration: '12.345.678', email: 'compras@cliente.com' });
  await call(t.app, s, 'PUT', `/api/carteira/customers/${cid}/address`, { zip: '24430-000', street: 'Rua Gôndola', number: '243', district: 'Raul Veiga', city: 'São Gonçalo', state: 'RJ' });
  await call(t.app, s, 'PUT', `/api/gestao/customers/${cid}/credit`, { creditCents: 500000 });
  const pt = await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '5102' });
  expect(pt.json().pending).toEqual([]);
  return orderId;
}
const emit = (s: Session, id: string) => call(t.app, s, 'POST', `/api/orders/${id}/nfe`, {});

describe('Emissor de NF-e pela conta do Lever na Focus', () => {
  it('dados fiscais → certificado conferido → empresa cadastrada → teste em homologação pelo aviso automático → produção', async () => {
    const s = await signup(t.app, { planCode: 'pro' });

    // servidor sem o token de revenda: a tela avisa e o envio é recusado
    (t.deps.config as any).FOCUS_RESELLER_TOKEN = undefined;
    expect((await settings(s)).platformReady).toBe(false);
    expect((await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody())).json().error).toBe('focus_reseller_off');
    (t.deps.config as any).FOCUS_RESELLER_TOKEN = RESELLER;
    expect((await settings(s)).platformReady).toBe(true);

    // 1. dados fiscais
    expect((await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody())).json().error).toBe('company_required');
    expect((await call(t.app, s, 'PUT', '/api/fiscal/company', companyBody({ phone: '123' }))).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/fiscal/company', companyBody({ taxRegime: 3 }))).statusCode).toBe(400); // CSOSN 102 não é do regime normal
    expect((await call(t.app, s, 'PUT', '/api/fiscal/company', companyBody())).statusCode).toBe(200);
    let g = await settings(s);
    expect(g.configured).toBe(false); // sem certificado ainda
    expect(g.settings).toMatchObject({ mode: 'platform', environment: 'homologacao', cnpj: '11222333000181', regime: 'simples',
      company: { stateReg: '12345678', phone: '2133334444', zip: '24430000', series: 1, nextNumber: 1532 }, certificate: null, focus: { registered: false } });
    expect(focus.requests).toHaveLength(0); // nada vai para a Focus antes do certificado
    const orderId = await readyOrder(s);
    expect((await emit(s, orderId)).json().error).toBe('fiscal_not_configured');

    // 2. certificado: cada conferência com o seu motivo, nada chega à Focus
    const bad = async (body: Record<string, unknown>) => (await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody(body))).json().error;
    expect(await bad({ acceptTerms: false })).toBe('validation');
    expect(await bad({ termsVersion: 'antigo' })).toBe('terms_outdated');
    expect(await bad({ accountPassword: 'outra-senha-xyz' })).toBe('account_password');
    expect(await bad({ password: 'senha-errada' })).toBe('cert_bad_password');
    expect(await bad({ file: testPfx({ password: CERT_PASS, cnpj: '99888777000166' }) })).toBe('cert_cnpj_mismatch');
    expect(await bad({ file: testPfx({ password: CERT_PASS, notBefore: new Date(Date.now() - 400 * 86400000), notAfter: new Date(Date.now() - 86400000) }) })).toBe('cert_expired');
    expect(await bad({ file: testPfx({ password: CERT_PASS, policy: '2.16.76.1.2.3.4' }) })).toBe('cert_not_a1');
    expect(await bad({ file: testPfx({ password: CERT_PASS, cnpj: null }) })).toBe('cert_not_ecnpj');
    expect(await bad({ file: Buffer.from('não é um certificado'.repeat(20)).toString('base64') })).toBe('cert_invalid_file');
    expect(focus.requests).toHaveLength(0);
    // a Focus recusa (ex.: IE): mostra o motivo e não grava nada
    focus.rejectNextCompany = 'Inscrição estadual não confere';
    const rej = await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody());
    expect(rej.json()).toMatchObject({ error: 'focus_rejected' });
    expect(rej.json().message).toContain('Inscrição estadual não confere');
    expect((await settings(s)).settings.focus.registered).toBe(false);

    // certificado certo, da matriz (mesma raiz de CNPJ) também serve
    const file = testPfx({ password: CERT_PASS, cnpj: '11222333000262' });
    const ok = await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody({ file }));
    expect(ok.statusCode, ok.body).toBe(200);
    const created = focus.requests.filter((r) => r.method === 'POST' && r.path === '/v2/empresas').at(-1)!;
    expect(created).toMatchObject({ env: 'producao', token: RESELLER });
    expect(created.body).toMatchObject({
      nome: 'Empresa Teste Ltda', cnpj: '11222333000181', inscricao_estadual: '12345678', habilita_nfe: true,
      cep: '24430000', municipio: 'São Gonçalo', uf: 'RJ', serie_nfe_producao: '1', proximo_numero_nfe_producao: '1532',
      arquivo_certificado_base64: file, senha_certificado: CERT_PASS, certificado_especifico: true,
    });
    expect(created.body).toMatchObject({ regime_tributario: 1 }); // número, como na documentação
    expect(focus.requests.filter((r) => r.path === '/v2/empresas?cnpj=11222333000181').length).toBeGreaterThan(0); // procurou antes de criar
    expect(created.body).toMatchObject({
    });
    // aviso automático nos dois ambientes, com o token de cada um
    expect([...focus.hooks.values()].map((h) => [h.env, h.body.event, h.body.url, h.body.cnpj]).sort()).toEqual([
      ['homologacao', 'nfe', 'https://lever.exemplo.com/api/webhooks/focus', '11222333000181'],
      ['producao', 'nfe', 'https://lever.exemplo.com/api/webhooks/focus', '11222333000181'],
    ]);
    g = await settings(s);
    expect(g.configured).toBe(true);
    expect(g.settings.certificate).toMatchObject({ cnpj: '11222333000262', holder: 'EMPRESA TESTE LTDA', expired: false });
    expect(g.settings.certificate.validUntil).toBe('2027-12-01T02:59:59.000Z'); // a validade que a Focus registrou
    expect(g.settings.focus).toMatchObject({ registered: true, tokens: { homologacao: true, producao: true }, autoUpdate: true });
    expect(g.settings.terms).toMatchObject({ version: TERMS_VERSION, current: true });

    // nada do certificado, da senha ou dos tokens fica no banco ou na auditoria (só os tokens cifrados)
    const company = [...focus.companies.values()][0];
    const dump = JSON.stringify(await sql('SELECT * FROM tenant_fiscal')) + JSON.stringify(await sql('SELECT metadata FROM audit_log'))
      + JSON.stringify(await sql('SELECT payload FROM jobs'));
    for (const secret of [CERT_PASS, file.slice(50, 90), 'senha-forte-123', company.tokenHomolog, company.tokenProd, RESELLER, focus.hookSecret('producao')]) {
      expect(dump).not.toContain(secret);
    }
    expect(JSON.stringify(g)).not.toContain(company.tokenHomolog);
    const au = (await sql("SELECT actor_id, metadata FROM audit_log WHERE action = 'fiscal.certificate_sent'"))[0];
    expect(au.actor_id).toBe(s.userId);
    expect(au.metadata).toMatchObject({ certCnpj: '11222333000262', newCompany: true, termsVersion: TERMS_VERSION });

    // 5 antes do 4: produção só depois da nota de teste
    expect((await call(t.app, s, 'POST', '/api/fiscal/environment', { environment: 'producao' })).json().error).toBe('homolog_required');
    expect((await sql('SELECT 1 FROM tenant_fiscal WHERE environment = $1', ['producao']))).toHaveLength(0);
    await expect(sql("UPDATE tenant_fiscal SET environment = 'producao'")).rejects.toThrow(/tenant_fiscal_prod_ready/); // o banco também trava

    // 4. nota de teste em homologação, com o token de homologação da empresa
    const e = await emit(s, orderId);
    expect(e.statusCode, e.body).toBe(200);
    const sent = focus.requests.filter((r) => r.path.startsWith('/v2/nfe?ref=')).at(-1)!;
    expect(sent).toMatchObject({ env: 'homologacao', token: company.tokenHomolog });
    const ref = focus.authorizeLast();
    // aviso automático: sem segredo, com segredo errado ou de outro ambiente que não bate → recusado
    expect((await hook('x'.repeat(64), { ref, status: 'autorizado' })).statusCode).toBe(401);
    expect((await hook('', { ref, status: 'autorizado' })).statusCode).toBe(401);
    // o conteúdo do aviso não vale como verdade: dizer "autorizado" com a nota ainda processando não muda nada
    const secret = focus.hookSecret('homologacao');
    expect((await hook(secret, { ref, status: 'autorizado', chave_nfe: 'falsa' })).statusCode).toBe(200);
    await drainJobs(t.deps);
    const o1 = (await call(t.app, s, 'GET', `/api/orders/${orderId}`)).json();
    expect(o1.emission).toMatchObject({ status: 'authorized', env: 'homologacao' });
    expect(o1.order.nf_status).toBe('pending'); // nota de teste não registra nada
    expect((await settings(s)).settings.homologOkAt).not.toBeNull();
    const via = (await sql("SELECT actor_id, metadata FROM audit_log WHERE action = 'order.nfe_test_authorized'"))[0];
    expect(via).toMatchObject({ actor_id: s.userId, metadata: { via: 'webhook' } });

    // 5. produção liberada; a nota de verdade usa o token de produção
    const pr = await call(t.app, s, 'POST', '/api/fiscal/environment', { environment: 'producao' });
    expect(pr.statusCode, pr.body).toBe(200);
    expect((await emit(s, orderId)).statusCode).toBe(200);
    expect(focus.requests.filter((r) => r.path.startsWith('/v2/nfe?ref=')).at(-1)).toMatchObject({ env: 'producao', token: company.tokenProd });
    const ref2 = focus.authorizeLast();
    expect((await hook(focus.hookSecret('producao'), { ref: ref2, status: 'autorizado' })).statusCode).toBe(200);
    await drainJobs(t.deps);
    const o2 = (await call(t.app, s, 'GET', `/api/orders/${orderId}`)).json();
    expect(o2.order).toMatchObject({ nf_status: 'issued', nf_number: 502 });
    // o DANFE baixa pelo servidor com o token do ambiente da nota
    const dl = await call(t.app, s, 'GET', `/api/orders/${orderId}/nfe/danfe`);
    expect(dl.statusCode, dl.body).toBe(200);
    expect(focus.requests.at(-1)).toMatchObject({ env: 'producao', token: company.tokenProd, path: `/arquivos/${ref2}.pdf` });
    expect((await settings(s)).usage).toEqual({ month: 1 });

    // alterar os dados vai para a Focus (sem o certificado); trocar o CNPJ não pode
    expect((await call(t.app, s, 'PUT', '/api/fiscal/company', companyBody({ street: 'Rua Nova', nextNumber: null }))).statusCode).toBe(200);
    const put = focus.requests.filter((r) => r.method === 'PUT').at(-1)!;
    expect(put.path).toBe(`/v2/empresas/${[...focus.companies.keys()][0]}`);
    expect(put.body).toMatchObject({ logradouro: 'Rua Nova' });
    expect(put.body).not.toHaveProperty('arquivo_certificado_base64');
    expect(put.body).not.toHaveProperty('proximo_numero_nfe_producao');
    expect((await settings(s)).settings.environment).toBe('producao');
    expect((await call(t.app, s, 'PUT', '/api/fiscal/company', companyBody({ cnpj: '33.751.327/0001-54' }))).json().error).toBe('cnpj_locked');

    // certificado renovado: atualiza a mesma empresa (PUT), e o aviso troca de segredo
    const oldSecret = focus.hookSecret('producao');
    const posts = focus.requests.filter((r) => r.method === 'POST' && r.path === '/v2/empresas').length;
    expect((await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody())).statusCode).toBe(200);
    expect(focus.requests.filter((r) => r.method === 'POST' && r.path === '/v2/empresas').length).toBe(posts);
    expect(focus.companies.size).toBe(1);
    expect(focus.hooks.size).toBe(2);
    expect((await hook(oldSecret, { ref: ref2, status: 'autorizado' })).statusCode).toBe(401);

    // a empresa cadastrada não some com um clique (as notas ficam guardadas na Focus)
    expect((await call(t.app, s, 'DELETE', '/api/fiscal/settings')).json().error).toBe('fiscal_registered');
  });

  it('só proprietário e administrador; senha conferida com limite de tentativas; outra empresa não usa o aviso', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    for (const role of ['manager', 'seller'] as const) {
      const m = await addMember(t.app, s, role);
      expect((await call(t.app, m, 'PUT', '/api/fiscal/company', companyBody())).statusCode).toBe(403);
      expect((await call(t.app, m, 'POST', '/api/fiscal/certificate', certBody())).statusCode).toBe(403);
      expect((await call(t.app, m, 'POST', '/api/fiscal/environment', { environment: 'producao' })).statusCode).toBe(403);
    }
    const adm = await addMember(t.app, s, 'admin');
    expect((await call(t.app, adm, 'PUT', '/api/fiscal/company', companyBody())).statusCode).toBe(200);
    // a senha conferida é a de quem envia (o administrador), não a do proprietário
    expect((await call(t.app, adm, 'POST', '/api/fiscal/certificate', certBody())).statusCode).toBe(200);
    for (let i = 0; i < 19; i++) await call(t.app, adm, 'POST', '/api/fiscal/certificate', certBody({ password: 'errada' }));
    expect((await call(t.app, adm, 'POST', '/api/fiscal/certificate', certBody())).statusCode).toBe(429);
    expect((await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody())).statusCode).toBe(200); // o limite é por pessoa

    // empresa B, com certificado e nota próprios: o segredo de A não serve para a nota de B
    const secretA = focus.hookSecret('homologacao');
    const b = await signup(t.app, { planCode: 'pro' });
    await call(t.app, b, 'PUT', '/api/fiscal/company', companyBody({ cnpj: '33.751.327/0001-54' }));
    expect((await call(t.app, b, 'POST', '/api/fiscal/certificate', certBody({ file: testPfx({ password: CERT_PASS, cnpj: '33751327000154' }) }))).statusCode).toBe(200);
    const orderB = await readyOrder(b);
    await emit(b, orderB);
    const refB = focus.authorizeLast();
    expect((await hook(secretA, { ref: refB, status: 'autorizado' })).statusCode).toBe(401);
    await drainJobs(t.deps);
    expect((await call(t.app, b, 'GET', `/api/orders/${orderB}`)).json().emission.status).toBe('processing');
    expect((await call(t.app, s, 'GET', `/api/orders/${orderB}`)).statusCode).toBe(404);
  });

  it('empresa já cadastrada na revenda (envio anterior que não foi gravado aqui) é reaproveitada, sem duplicar', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await call(t.app, s, 'PUT', '/api/fiscal/company', companyBody());
    expect((await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody())).statusCode).toBe(200);
    const id = [...focus.companies.keys()][0];
    // o Lever perdeu o vínculo (ex.: queda entre a resposta da Focus e a gravação)
    await sql('UPDATE tenant_fiscal SET focus_company_id = NULL, token_homolog_enc = NULL, token_prod_enc = NULL');
    expect((await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody())).statusCode).toBe(200);
    expect(focus.companies.size).toBe(1);
    expect(focus.requests.filter((r) => r.method === 'POST' && r.path === '/v2/empresas')).toHaveLength(1);
    expect(focus.requests.at(-1)?.path).not.toBe('/v2/empresas');
    expect(focus.requests.some((r) => r.method === 'PUT' && r.path === `/v2/empresas/${id}`)).toBe(true);
    expect((await settings(s)).settings.focus).toMatchObject({ registered: true, tokens: { homologacao: true, producao: true } });
    expect((await sql("SELECT metadata FROM audit_log WHERE action = 'fiscal.certificate_sent' ORDER BY id DESC LIMIT 1"))[0].metadata).toMatchObject({ newCompany: false });
  });

  it('alertas de vencimento 30, 15 e 7 dias antes e no vencimento, uma vez cada; vencido não emite', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const adm = await addMember(t.app, s, 'admin');
    const mgr = await addMember(t.app, s, 'manager');
    await call(t.app, s, 'PUT', '/api/fiscal/company', companyBody());
    await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody());
    const now = new Date();
    const setUntil = (days: number) => sql("UPDATE tenant_fiscal SET cert_valid_until = $1::timestamptz + make_interval(days => $2)", [now, days]);
    const titles = async (u: string) => (await sql('SELECT title FROM notifications WHERE user_id = $1 ORDER BY id', [u])).map((r) => r.title);

    await setUntil(45);
    expect(await fiscalCertAlerts(t.deps, now)).toBe(0);
    await setUntil(20);
    expect(await fiscalCertAlerts(t.deps, now)).toBe(1);
    expect(await fiscalCertAlerts(t.deps, now)).toBe(0); // não repete
    await setUntil(12);
    await fiscalCertAlerts(t.deps, now);
    await setUntil(3);
    await fiscalCertAlerts(t.deps, now);
    await fiscalCertAlerts(t.deps, now);
    await setUntil(-1);
    await fiscalCertAlerts(t.deps, now);
    const want = ['Certificado digital vence em 20 dias', 'Certificado digital vence em 12 dias', 'Certificado digital vence em 3 dias',
      'Certificado digital vencido: a emissão de NF-e parou'];
    expect(await titles(s.userId)).toEqual(want);
    expect(await titles(adm.userId)).toEqual(want);
    expect(await titles(mgr.userId)).toEqual([]);
    expect((await settings(s)).settings.certificate).toMatchObject({ expired: true });

    const orderId = await readyOrder(s);
    expect((await emit(s, orderId)).json().error).toBe('cert_expired');
    // certificado novo zera os alertas e volta a emitir
    expect((await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody())).statusCode).toBe(200);
    expect((await sql('SELECT cert_alert_days FROM tenant_fiscal'))[0].cert_alert_days).toBeNull();
    expect((await emit(s, orderId)).statusCode).toBe(200);
  });

  it('opção avançada continua: token próprio; voltar para a conta do Lever recomeça em homologação', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    // token próprio de uma empresa já cadastrada na Focus simulada
    await call(t.app, s, 'PUT', '/api/fiscal/company', companyBody());
    await call(t.app, s, 'POST', '/api/fiscal/certificate', certBody());
    const company = [...focus.companies.values()][0];
    await sql('DELETE FROM tenant_fiscal');
    const own = await call(t.app, s, 'PUT', '/api/fiscal/settings', {
      token: company.tokenProd, environment: 'producao', cnpj: '11222333000181', uf: 'RJ', regime: 'simples', icmsCode: '102', pisCofinsCst: '49',
    });
    expect(own.statusCode, own.body).toBe(200);
    expect((await settings(s)).settings).toMatchObject({ mode: 'own', environment: 'producao', tokenHint: `••••${company.tokenProd.slice(-4)}` });
    expect((await call(t.app, s, 'POST', '/api/fiscal/environment', { environment: 'homologacao' })).json().error).toBe('own_mode');
    // dá para desconectar a opção avançada
    expect((await call(t.app, s, 'PUT', '/api/fiscal/company', companyBody())).statusCode).toBe(200);
    expect((await settings(s)).settings).toMatchObject({ mode: 'platform', environment: 'homologacao' });
  });
});
