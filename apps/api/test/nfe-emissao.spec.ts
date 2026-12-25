import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import type { FocusRequest, FocusResponse, FocusTransport } from '../src/lib/focusnfe.js';
import { buildNfe, HOMOLOG_NAME, NfeDataError, nowSaoPaulo, paymentCode, type FiscalSettings } from '../src/lib/nfe-payload.js';

/**
 * Emissor simulado: só a Focus NFe (serviço de fora) é trocada. Banco, regras de pedido,
 * travas e o lançamento em Receitas rodam de verdade.
 */
class FakeFocus implements FocusTransport {
  tokens = new Set(['tok-homolog', 'tok-prod']);
  notes = new Map<string, { env: string; body: any; status: string; number?: number; reason?: string }>();
  requests: FocusRequest[] = [];
  /** o que acontece no próximo envio */
  next: 'accept' | 'reject' | 'down' | 'timeout' | 'authorize_now' = 'accept';
  seq = 100;

  json(status: number, v: unknown): FocusResponse {
    return { status, contentType: 'application/json', body: Buffer.from(JSON.stringify(v)) };
  }

  async send(r: FocusRequest): Promise<FocusResponse> {
    this.requests.push(r);
    if (!this.tokens.has(r.token)) return this.json(401, { codigo: 'permissao_negada', mensagem: 'Token inválido' });
    if (r.method === 'POST' && r.path.startsWith('/v2/nfe?ref=')) {
      const ref = r.path.slice('/v2/nfe?ref='.length);
      const mode = this.next;
      this.next = 'accept';
      if (mode === 'timeout') { this.notes.set(ref, { env: r.env, body: r.body, status: 'processando_autorizacao' }); throw new Error('timeout'); }
      if (mode === 'down') return this.json(503, { mensagem: 'fora do ar' });
      if (mode === 'reject') return this.json(422, { codigo: 'requisicao_invalida', mensagem: 'Erro de validação', erros: [{ campo: 'cep_destinatario', mensagem: 'CEP inválido' }] });
      this.notes.set(ref, { env: r.env, body: r.body, status: 'processando_autorizacao' });
      if (mode === 'authorize_now') return this.consult(ref, true);
      return this.json(202, { cnpj_emitente: (r.body as any).cnpj_emitente, ref, status: 'processando_autorizacao' });
    }
    if (r.method === 'GET' && r.path.startsWith('/v2/nfe/')) return this.consult(r.path.slice('/v2/nfe/'.length), false);
    if (r.method === 'GET' && r.path.startsWith('/arquivos/')) {
      return { status: 200, contentType: r.path.endsWith('.pdf') ? 'application/pdf' : 'application/xml', body: Buffer.from(`ARQUIVO ${r.path}`) };
    }
    return this.json(404, { codigo: 'nao_encontrado' });
  }

  /** a SEFAZ decide: autoriza, ou rejeita se marcado */
  consult(ref: string, now: boolean): FocusResponse {
    const n = this.notes.get(ref);
    if (!n) return this.json(404, { codigo: 'nao_encontrado', mensagem: 'Nota fiscal não encontrada' });
    if (n.status === 'processando_autorizacao' && (now || !n.reason)) {
      n.status = 'autorizado';
      n.number = ++this.seq;
    }
    if (n.reason && n.status === 'processando_autorizacao') {
      n.status = 'erro_autorizacao';
    }
    if (n.status === 'erro_autorizacao') {
      return this.json(200, { ref, status: 'erro_autorizacao', status_sefaz: '539', mensagem_sefaz: n.reason });
    }
    return this.json(200, {
      ref, status: n.status, status_sefaz: '100', mensagem_sefaz: 'Autorizado o uso da NF-e',
      chave_nfe: `NFe${nfKey(n.number!)}`, numero: String(n.number), serie: '1',
      caminho_xml_nota_fiscal: `/arquivos/${ref}-nfe.xml`, caminho_danfe: `/arquivos/${ref}.pdf`,
    });
  }

  /** marca a próxima consulta desta nota como rejeitada pela SEFAZ */
  rejectAtSefaz(reason: string) {
    const last = [...this.notes.values()].at(-1)!;
    last.reason = reason;
  }
}

function nfKey(number: number, series = 1, model = '55') {
  const body = `33` + `2612` + `11222333000181` + model + String(series).padStart(3, '0') + String(number).padStart(9, '0') + '1' + '12345678';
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
});

const today = () => nowSaoPaulo().date;

/** Consulta direta no banco (dono), para conferir o que foi gravado e as travas do próprio banco. */
async function sql(text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: inject('dbUrls').owner });
  await c.connect();
  try { return (await c.query(text, values)).rows; } finally { await c.end(); }
}

const fiscalBody = (o: Record<string, unknown> = {}) => ({
  token: 'tok-homolog', environment: 'homologacao', cnpj: '11.222.333/0001-81', uf: 'RJ', regime: 'simples',
  icmsCode: '102', pisCofinsCst: '49', ...o,
});

async function connect(s: Session, o: Record<string, unknown> = {}) {
  const r = await call(t.app, s, 'PUT', '/api/fiscal/settings', fiscalBody(o));
  expect(r.statusCode, r.body).toBe(200);
}

const optionsOf = async (s: Session) => (await call(t.app, s, 'GET', '/api/proposals/payment-options')).json() as { items: { id: string; kind: string; name: string }[] };

/** Venda pronta para a nota: 2 × R$ 48,00 + frete R$ 10,00, boleto 2x, cliente com tudo preenchido. */
async function readyOrder(s: Session, o: { freightCents?: number; occurrence?: string; baseDate?: string; cnpj?: string; ipiBp?: number; taxRateBp?: number } = {}) {
  const opts = await optionsOf(s);
  const id = (kind: string, name: string) => opts.items.find((x) => x.kind === kind && x.name === name)!.id;
  const prod = await createProduct(t.app, s, { priceCents: 4800, taxRateBp: o.taxRateBp ?? 0, ipiBp: o.ipiBp ?? 0, ncm: '90184912' });
  const lead = await createLead(t.app, s, { name: 'Cliente' });
  const r = await call(t.app, s, 'POST', '/api/proposals', {
    leadId: lead.id, items: [{ productId: prod.id, quantity: 2 }], freightCents: o.freightCents ?? 1000,
    payment: { mode: 'term', occurrence: o.occurrence ?? '2x', baseDate: o.baseDate ?? today(), methodId: id('method', 'Boleto'), accountId: id('account', 'Conta corrente') },
  }, { 'idempotency-key': randomUUID() });
  expect(r.statusCode, r.body).toBe(201);
  const p = r.json();
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
  expect((await call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`)).statusCode).toBe(200);
  const orderId = ((await call(t.app, s, 'GET', '/api/orders')).json() as any[]).find((x) => x.proposal_id === p.id).id as string;
  const d = (await call(t.app, s, 'GET', `/api/orders/${orderId}`)).json();
  const cid = d.customer.id;
  expect((await call(t.app, s, 'PATCH', `/api/carteira/customers/${cid}`, { cnpj: o.cnpj ?? '33.751.327/0001-54', stateRegistration: '12.345.678', email: 'compras@cliente.com' })).statusCode).toBe(200);
  expect((await call(t.app, s, 'PUT', `/api/carteira/customers/${cid}/address`, {
    zip: '24430-000', street: 'Rua Gôndola', number: '243', district: 'Raul Veiga', city: 'São Gonçalo', state: 'RJ',
  })).statusCode).toBe(200);
  expect((await call(t.app, s, 'PUT', `/api/gestao/customers/${cid}/credit`, { creditCents: 500000 })).statusCode).toBe(200);
  const pt = await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '5102', extraInfo: 'Pedido do cliente 4512' });
  expect(pt.statusCode, pt.body).toBe(200);
  expect(pt.json().pending).toEqual([]);
  return { orderId, proposalId: p.id as string };
}

const emit = (s: Session, id: string) => call(t.app, s, 'POST', `/api/orders/${id}/nfe`, {});
const refresh = (s: Session, id: string) => call(t.app, s, 'POST', `/api/orders/${id}/nfe/refresh`, {});
const receivables = async (_s: Session, orderId: string) =>
  sql('SELECT number, due_date::text AS due_date, amount_cents, document FROM receivables WHERE order_id = $1 ORDER BY number', [orderId]);

describe('Emissor de NF-e: conexão', () => {
  it('admin conecta a Focus NFe; o token é conferido, fica cifrado e só o final aparece', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const bad = await call(t.app, s, 'PUT', '/api/fiscal/settings', fiscalBody({ token: 'token-errado-123' }));
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error).toBe('fiscal_bad_token');
    expect((await call(t.app, s, 'PUT', '/api/fiscal/settings', fiscalBody({ icmsCode: '00' }))).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/fiscal/settings', fiscalBody({ cnpj: '123' }))).statusCode).toBe(400);

    await connect(s);
    const g = (await call(t.app, s, 'GET', '/api/fiscal/settings')).json();
    expect(g.configured).toBe(true);
    expect(g.settings).toMatchObject({ environment: 'homologacao', cnpj: '11222333000181', uf: 'RJ', regime: 'simples', tokenHint: '••••olog' });
    expect(JSON.stringify(g)).not.toContain('tok-homolog');
    const row = (await sql('SELECT token_enc FROM tenant_fiscal'))[0];
    expect(row.token_enc).not.toContain('tok-homolog');
    const auditRows = await sql("SELECT metadata::text AS m FROM audit_log WHERE action = 'fiscal.saved'");
    expect(auditRows.length).toBe(1);
    expect(auditRows[0].m).not.toContain('tok-homolog');

    // trocar o ambiente sem trocar o token: confere o token no novo ambiente
    focus.tokens.delete('tok-homolog');
    expect((await call(t.app, s, 'PUT', '/api/fiscal/settings', fiscalBody({ token: undefined, environment: 'producao' }))).json().error).toBe('fiscal_bad_token');
    focus.tokens.add('tok-homolog');

    // gerente e vendedor não mexem no emissor
    for (const role of ['manager', 'seller'] as const) {
      const m = await addMember(t.app, s, role);
      expect((await call(t.app, m, 'GET', '/api/fiscal/settings')).statusCode).toBe(403);
      expect((await call(t.app, m, 'PUT', '/api/fiscal/settings', fiscalBody())).statusCode).toBe(403);
    }
    const adm = await addMember(t.app, s, 'admin');
    expect((await call(t.app, adm, 'GET', '/api/fiscal/settings')).statusCode).toBe(200);
    expect((await call(t.app, adm, 'DELETE', '/api/fiscal/settings')).statusCode).toBe(200);
    expect((await call(t.app, s, 'GET', '/api/fiscal/settings')).json().configured).toBe(false);
  });
});

describe('Montagem da nota (regras de valor)', () => {
  const settings: FiscalSettings = { environment: 'producao', cnpj: '11222333000181', uf: 'RJ', regime: 'simples', icms_code: '102', pis_cofins_cst: '49', pis_bp: 0, cofins_bp: 0, nature: 'Venda de mercadoria' };
  const customer = {
    name: 'Clínica X', cnpj: '33751327000154', state_registration: '12345678', email: null, phone: '(21) 99999-0000', mobile: null,
    address: { zip: '24430-000', street: 'Rua A', number: '1', complement: null, district: 'Centro', city: 'São Gonçalo', state: 'RJ' },
  };
  const item = (o: Record<string, unknown> = {}) => ({
    sku: 'P1', product_id: 'x', description: 'Produto', ncm: '90184912', quantity: '3', unit_price_cents: '1000', discount_bp: 1000,
    tax_rate_bp: 0, ipi_bp: 0, icms_bp: 0, reform_charged: false, ...o,
  });
  const order = (o: Record<string, unknown> = {}) => ({ number: 7, cfop: '5102', nf_model: 'nfe', nf_purpose: 1, nf_presence: 1, extra_info: null, freight_cents: 0, total_cents: 0, ...o });
  const now = new Date('2026-12-26T15:00:00Z');
  const cash = { mode: 'cash' as const, methodName: 'Pix', installments: [{ number: 1, installments: 1, due_date: '2026-12-26', amount_cents: 0 }] };

  it('frete rateado, desconto, IPI e outros impostos fecham com o total do pedido', () => {
    // 3 × 10,00 − 10% = 27,00 ; outro item 1 × 5,00 ; frete 1,00 rateado 27:5 ; IPI 10% no 2º = 0,50 ; outros 5% no 1º = 1,35
    const items = [item({ tax_rate_bp: 500 }), item({ sku: 'P2', quantity: '1', unit_price_cents: '500', discount_bp: 0, ipi_bp: 1000 })];
    const total = 2700 + 500 + 100 + 50 + 135;
    const n = buildNfe(settings, order({ freight_cents: 100, total_cents: total }), customer, items, { ...cash, installments: [{ ...cash.installments[0], amount_cents: total }] }, now) as any;
    expect(n.valor_total).toBe((total / 100).toFixed(2));
    expect(n.valor_produtos).toBe('35.00');
    expect(n.valor_desconto).toBe('3.00');
    expect(n.valor_frete).toBe('1.00');
    expect(n.valor_ipi).toBe('0.50');
    expect(n.valor_outras_despesas).toBe('1.35');
    expect(n.items.map((i: any) => i.valor_frete)).toEqual(['0.84', '0.16']);
    expect(n.items[1]).toMatchObject({ ipi_situacao_tributaria: '50', ipi_aliquota: '10.00', ipi_valor: '0.50' });
    expect(n.items[0]).toMatchObject({ icms_situacao_tributaria: '102', pis_situacao_tributaria: '49', pis_valor: '0.00', cfop: '5102', codigo_ncm: '90184912' });
    expect(n).toMatchObject({
      data_emissao: '2026-12-26T12:00:00-03:00', local_destino: '1', consumidor_final: '0', indicador_inscricao_estadual_destinatario: '1',
      inscricao_estadual_destinatario: '12345678', cnpj_destinatario: '33751327000154', nome_destinatario: 'Clínica X', modalidade_frete: '0',
      formas_pagamento: [{ indicador_pagamento: '0', forma_pagamento: '17', valor_pagamento: (total / 100).toFixed(2) }],
    });
    expect(n.duplicatas).toBeUndefined();
    // total que não bate com o pedido não sai
    expect(() => buildNfe(settings, order({ freight_cents: 100, total_cents: total + 1 }), customer, items, cash, now)).toThrow(NfeDataError);
  });

  it('a prazo leva fatura e duplicatas; homologação usa o nome de teste; CFOP tem de bater com a UF', () => {
    const inst = [{ number: 1, installments: 2, due_date: '2027-01-26', amount_cents: 1350 }, { number: 2, installments: 2, due_date: '2027-02-26', amount_cents: 1350 }];
    const n = buildNfe({ ...settings, environment: 'homologacao' }, order({ total_cents: 2700 }), { ...customer, state_registration: 'ISENTO' }, [item()],
      { mode: 'term', methodName: 'Boleto', installments: inst }, now) as any;
    expect(n.nome_destinatario).toBe(HOMOLOG_NAME);
    expect(n).toMatchObject({ indicador_inscricao_estadual_destinatario: '9', consumidor_final: '1', modalidade_frete: '9', numero_fatura: '7', valor_liquido_fatura: '27.00' });
    expect(n.inscricao_estadual_destinatario).toBeUndefined();
    expect(n.formas_pagamento[0]).toMatchObject({ indicador_pagamento: '1', forma_pagamento: '15' });
    expect(n.duplicatas).toEqual([{ numero: '001', data_vencimento: '2027-01-26', valor: '13.50' }, { numero: '002', data_vencimento: '2027-02-26', valor: '13.50' }]);
    const sp = { ...customer, address: { ...customer.address, state: 'SP' } };
    expect(() => buildNfe(settings, order({ total_cents: 2700 }), sp, [item()], cash, now)).toThrow(/começa com 6/);
    const n6 = buildNfe(settings, order({ cfop: '6102', total_cents: 2700 }), sp, [item()], cash, now) as any;
    expect(n6.local_destino).toBe('2');
    expect(() => buildNfe(settings, order({ cfop: '6102', total_cents: 2700 }), customer, [item()], cash, now)).toThrow(/começa com 5/);
    // parcela vencida antes da emissão: a SEFAZ recusaria
    expect(() => buildNfe(settings, order({ total_cents: 2700 }), customer, [item()], { mode: 'term', methodName: 'Boleto', installments: [{ ...inst[0], due_date: '2026-12-01', amount_cents: 2700 }] }, now))
      .toThrow(/vencimento antes de hoje/);
    // regime normal com ICMS 00 destaca base, alíquota e valor
    const nn = buildNfe({ ...settings, regime: 'normal', icms_code: '00', pis_cofins_cst: '01', pis_bp: 65, cofins_bp: 300 }, order({ total_cents: 2700 }), customer,
      [item({ icms_bp: 1800 })], cash, now) as any;
    expect(nn.items[0]).toMatchObject({ icms_base_calculo: '27.00', icms_aliquota: '18.00', icms_valor: '4.86', pis_valor: '0.18', cofins_valor: '0.81', cofins_aliquota_porcentual: '3.00' });
    // NFC-e e finalidades com nota de referência ainda não
    expect(() => buildNfe(settings, order({ nf_model: 'nfce', total_cents: 2700 }), customer, [item()], cash, now)).toThrow(NfeDataError);
    expect(() => buildNfe(settings, order({ nf_purpose: 4, total_cents: 2700 }), customer, [item()], cash, now)).toThrow(NfeDataError);
    // reforma: proposta de 2027 sem CBS/IBS no produto emite normal; com CBS cobrada, ainda não
    expect(() => buildNfe(settings, order({ total_cents: 2700 }), customer, [item({ reform_charged: true })], cash, now)).not.toThrow();
    expect(() => buildNfe(settings, order({ total_cents: 2700 }), customer, [item({ reform_charged: true, cbs_bp: 90 })], cash, now)).toThrow(/reforma/);
  });

  it('forma de pagamento da empresa vira o código da NF-e', () => {
    expect(['Boleto', 'Pix', 'Cartão de crédito', 'Cartão de débito', 'Dinheiro', 'Transferência', 'Permuta'].map(paymentCode))
      .toEqual(['15', '17', '03', '04', '01', '18', '99']);
  });
});

describe('Emissão do pedido', () => {
  it('produção: envia, a SEFAZ autoriza, a nota é registrada e as parcelas entram em Receitas', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const { orderId, proposalId } = await readyOrder(s);
    // sem emissor conectado
    expect((await emit(s, orderId)).json().error).toBe('fiscal_not_configured');
    await connect(s, { token: 'tok-prod', environment: 'producao' });

    const e = await emit(s, orderId);
    expect(e.statusCode, e.body).toBe(200);
    expect(e.json().emission).toMatchObject({ status: 'processing', env: 'producao', attempts: 1 });
    const sent = focus.requests.find((r) => r.method === 'POST')!;
    expect(sent.token).toBe('tok-prod');
    expect(sent.env).toBe('producao');
    const body = sent.body as any;
    expect(body).toMatchObject({ cnpj_emitente: '11222333000181', valor_total: '106.00', valor_frete: '10.00', cnpj_destinatario: '33751327000154',
      nome_destinatario: 'ACME', informacoes_adicionais_contribuinte: 'Pedido do cliente 4512', email_destinatario: 'compras@cliente.com' });
    expect(body.duplicatas.map((d: any) => d.valor)).toEqual(['53.00', '53.00']);

    // em processamento: os dados da nota e a cobrança não mudam; não emite de novo; não registra à mão
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '5405' })).json().error).toBe('emission_processing');
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { tracking: 'BR123' })).statusCode).toBe(200);
    expect((await emit(s, orderId)).json().error).toBe('emission_processing');
    expect((await call(t.app, s, 'POST', `/api/orders/${orderId}/invoice`, { number: 1, series: 1, key: nfKey(1), issuedOn: today() })).json().error).toBe('emission_processing');
    expect((await call(t.app, s, 'PATCH', `/api/proposals/${proposalId}`, { payment: { mode: 'cash' } })).statusCode).toBe(422);
    // o banco também trava (não só a API)
    await expect(sql("UPDATE orders SET cfop = '5405' WHERE id = $1", [orderId])).rejects.toThrow(/processamento/);
    expect(await receivables(s, orderId)).toEqual([]);

    const r = await refresh(s, orderId);
    expect(r.statusCode, r.body).toBe(200);
    const d = r.json();
    expect(d.emission).toMatchObject({ status: 'authorized', env: 'producao', has_danfe: true, has_xml: true });
    expect(d.order).toMatchObject({ nf_status: 'issued', nf_number: 101, nf_series: 1, nf_key: nfKey(101), nf_issued_on: today() });
    const rec = await receivables(s, orderId);
    expect(rec.map((x: any) => [Number(x.amount_cents), x.document])).toEqual([[5300, 'NF-e 101'], [5300, 'NF-e 101']]);
    // consultar de novo não lança nada de novo
    expect((await refresh(s, orderId)).statusCode).toBe(200);
    expect(await receivables(s, orderId)).toHaveLength(2);
    expect((await emit(s, orderId)).json().error).toBe('already_issued');

    // DANFE e XML pelo servidor (vendedor também baixa do pedido que vê)
    const pdf = await call(t.app, s, 'GET', `/api/orders/${orderId}/nfe/danfe`);
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.headers['content-disposition']).toContain('NFe-pedido-');
    expect(pdf.body).toContain('ARQUIVO /arquivos/');
    expect((await call(t.app, s, 'GET', `/api/orders/${orderId}/nfe/xml`)).headers['content-type']).toBe('application/xml');
  });

  it('homologação: nota de teste autorizada não lança nada e deixa emitir em produção depois', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const { orderId } = await readyOrder(s);
    await connect(s);
    focus.next = 'authorize_now';
    const e = await emit(s, orderId);
    expect(e.statusCode, e.body).toBe(200);
    expect(e.json().emission).toMatchObject({ status: 'authorized', env: 'homologacao', has_danfe: true });
    expect(e.json().emission.message).toMatch(/TESTE/);
    expect(e.json().order.nf_status).toBe('pending');
    expect((focus.requests.find((r) => r.method === 'POST')!.body as any).nome_destinatario).toBe(HOMOLOG_NAME);
    expect(await receivables(s, orderId)).toEqual([]);
    expect((await call(t.app, s, 'GET', `/api/orders/${orderId}/nfe/danfe`)).headers['content-disposition']).toContain('TESTE-');

    await connect(s, { token: 'tok-prod', environment: 'producao' });
    const p = await emit(s, orderId);
    expect(p.json().emission).toMatchObject({ status: 'processing', env: 'producao', attempts: 2 });
    expect(focus.requests.filter((r) => r.method === 'POST').map((r) => r.path)).toEqual([
      `/v2/nfe?ref=lv-${orderId.replace(/-/g, '')}-1`, `/v2/nfe?ref=lv-${orderId.replace(/-/g, '')}-2`,
    ]);
    expect((await refresh(s, orderId)).json().order.nf_status).toBe('issued');
    expect(await receivables(s, orderId)).toHaveLength(2);
  });

  it('rejeição: mostra o motivo, deixa corrigir e emitir de novo com nova referência', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const { orderId } = await readyOrder(s);
    await connect(s, { token: 'tok-prod', environment: 'producao' });

    // recusada já no envio (validação do emissor)
    focus.next = 'reject';
    const e = await emit(s, orderId);
    expect(e.json().emission).toMatchObject({ status: 'error' });
    expect(e.json().emission.message).toContain('cep_destinatario: CEP inválido');
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '5405' })).statusCode).toBe(200);
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '5102' })).statusCode).toBe(200);

    // aceita pelo emissor, rejeitada pela SEFAZ
    expect((await emit(s, orderId)).json().emission.status).toBe('processing');
    focus.rejectAtSefaz('Rejeição: IE do destinatário não cadastrada');
    const r = await refresh(s, orderId);
    expect(r.json().emission.status).toBe('error');
    expect(r.json().emission.message).toContain('539 – Rejeição: IE do destinatário não cadastrada');
    expect(r.json().order.nf_status).toBe('pending');
    expect(await receivables(s, orderId)).toEqual([]);

    // emissor fora do ar no envio: fica em processamento e a consulta resolve (nunca dobra a nota)
    focus.next = 'down';
    expect((await emit(s, orderId)).json().emission).toMatchObject({ status: 'processing', attempts: 3 });
    const gone = await refresh(s, orderId);
    expect(gone.json().emission.status).toBe('error');
    expect(gone.json().emission.message).toMatch(/não chegou/);

    // sem resposta, mas a nota chegou: a consulta encontra e registra
    focus.next = 'timeout';
    const tmo = await emit(s, orderId);
    expect(tmo.json().emission).toMatchObject({ status: 'processing', attempts: 4 });
    expect(tmo.json().emission.message).toMatch(/Sem resposta/);
    expect((await refresh(s, orderId)).json().order.nf_status).toBe('issued');
    expect(await receivables(s, orderId)).toHaveLength(2);
  });

  it('não envia com dado faltando ou inconsistente; vendedor não emite; outra empresa não vê', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await connect(s, { token: 'tok-prod', environment: 'producao' });
    const { orderId } = await readyOrder(s);
    await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: null });
    expect((await emit(s, orderId)).json().error).toBe('pending_data');
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '6102' })).statusCode).toBe(200);
    const mm = await emit(s, orderId);
    expect(mm.json().error).toBe('cfop_mismatch');
    expect(focus.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    expect((await call(t.app, s, 'PATCH', `/api/orders/${orderId}`, { cfop: '5102' })).statusCode).toBe(200);

    const vend = await addMember(t.app, s, 'seller');
    expect((await emit(vend, orderId)).statusCode).toBe(403);
    expect((await refresh(vend, orderId)).statusCode).toBe(403);

    const other = await signup(t.app, { planCode: 'pro' });
    await connect(other, { token: 'tok-prod', environment: 'producao' });
    expect((await emit(other, orderId)).statusCode).toBe(404);
    expect((await call(t.app, other, 'GET', `/api/orders/${orderId}/nfe/danfe`)).statusCode).toBe(404);
    expect(focus.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });
});
