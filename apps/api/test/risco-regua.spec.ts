import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { addDays, todaySP } from '../src/lib/carteira.js';
import { assessRisk } from '../src/lib/payment-risk.js';
import { DEFAULT_SETTINGS, runDunning, stepFor } from '../src/modules/dunning.js';
import { drainJobs } from '../src/jobs/runner.js';

/**
 * Risco de atraso (lib/payment-risk.ts) e régua de cobrança (migration 072).
 * Banco e regras reais; o único dublê é o provedor de WhatsApp/e-mail (FakeProviders).
 */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.messaging.sent = []; });

const T = '2027-03-01';
const d = (n: number, base = T) => addDays(base, n);
/** Parcelas pagas: vencimento há `ago` dias, pagas `late` dias depois (negativo = adiantado). */
const paid = (list: [ago: number, late: number][], base = T) => list.map(([ago, late]) => ({ due: d(-ago, base), paidOn: d(-ago + late, base) }));

describe('Risco de atraso com históricos conhecidos', () => {
  it('sempre em dia (ou adiantado) é risco baixo', () => {
    const r = assessRisk({ paid: paid([[150, 0], [120, -2], [90, 0], [60, 0], [30, -5]]), overdue: [] }, T);
    expect(r.level).toBe('low');
    expect(r.reason).toBe('Pagou em dia as últimas 5 parcelas');
    expect(r.stats).toMatchObject({ paid_count: 5, recent_count: 5, avg_delay_days: 0, stddev_delay_days: 0, on_time_rate: 1, trend_days: 0, overdue_count: 0 });
  });

  it('atrasa 6 dias todo mês: médio, com a média e a taxa em dia no motivo', () => {
    const r = assessRisk({ paid: paid([[150, 6], [120, 6], [90, 6], [60, 6], [30, 6]]), overdue: [] }, T);
    expect(r.level).toBe('medium');
    expect(r.reason).toBe('Atrasou em média 6 dias nas últimas 5 parcelas; pagou em dia 0 de 5');
    expect(r.stats.avg_delay_days).toBe(6);
    expect(r.stats.on_time_rate).toBe(0);
  });

  it('atraso médio de 10 dias ou mais é alto; a variação aparece no motivo', () => {
    const r = assessRisk({ paid: paid([[150, 8], [120, 16], [90, 10], [60, 12], [30, 14]]), overdue: [] }, T);
    expect(r.level).toBe('high');
    expect(r.stats.avg_delay_days).toBe(12);
    expect(r.stats.stddev_delay_days).toBe(2.8);
    expect(r.reason).toMatch(/^Atrasou em média 12 dias \(variação de ±3\) nas últimas 5 parcelas/);
  });

  it('usa só as 5 parcelas mais recentes para a média', () => {
    // 3 antigas com 40 dias de atraso, 5 recentes em dia
    const r = assessRisk({ paid: paid([[400, 40], [370, 40], [340, 40], [150, 0], [120, 0], [90, 0], [60, 0], [30, 0]]), overdue: [] }, T);
    expect(r.stats.paid_count).toBe(8);
    expect(r.stats.recent_count).toBe(5);
    expect(r.level).toBe('low');
  });

  it('atrasos que aumentam nos últimos 3 meses sobem uma faixa, com explicação', () => {
    // 3 a 6 meses atrás: 1 dia; últimos 3 meses: 7 e 8 dias -> média recente 4,6 (médio) + tendência de +6,5 -> alto
    const r = assessRisk({ paid: paid([[170, 1], [140, 1], [110, 1], [60, 7], [30, 8]]), overdue: [] }, T);
    expect(r.stats.trend_days).toBe(6.5);
    expect(r.level).toBe('high');
    expect(r.reason).toContain('atraso aumentando nos últimos 3 meses (de 1 para 8 dias em média)');
  });

  it('parcela vencida em aberto conta: até 15 dias é médio, mais que isso é alto', () => {
    const bom = paid([[150, 0], [120, 0], [90, 0], [60, 0], [30, 0]]);
    expect(assessRisk({ paid: bom, overdue: [d(-10)] }, T)).toMatchObject({ level: 'medium', reason: 'Pagou em dia as últimas 5 parcelas; tem 1 parcela vencida há 10 dias' });
    expect(assessRisk({ paid: bom, overdue: [d(-20), d(-5)] }, T)).toMatchObject({
      level: 'high', reason: 'Pagou em dia as últimas 5 parcelas; tem 2 parcelas vencidas (a mais antiga há 20 dias)',
    });
  });

  it('sem histórico suficiente não chuta faixa', () => {
    expect(assessRisk({ paid: [], overdue: [] }, T)).toMatchObject({ level: null, reason: 'Sem histórico: nenhuma parcela paga ainda' });
    expect(assessRisk({ paid: paid([[30, 20]]), overdue: [] }, T).level).toBeNull();
    // mas uma parcela vencida há muito tempo já diz alguma coisa
    expect(assessRisk({ paid: [], overdue: [d(-40)] }, T).level).toBe('high');
  });

  it('parcelas pagas há mais de 2 anos ficam de fora', () => {
    const r = assessRisk({ paid: paid([[900, 30], [870, 30], [840, 30]]), overdue: [] }, T);
    expect(r.stats.paid_count).toBe(0);
    expect(r.level).toBeNull();
  });
});

describe('Etapa da régua pelo risco', () => {
  const s = { ...DEFAULT_SETTINGS, enabled: true }; // baixo 1, médio 3, alto 7 dias antes; no dia; 3 dias depois
  it('risco alto é avisado antes que o baixo', () => {
    expect(stepFor(s, 'high', d(7), T)).toBe('before');
    expect(stepFor(s, 'medium', d(7), T)).toBeNull();
    expect(stepFor(s, 'medium', d(3), T)).toBe('before');
    expect(stepFor(s, 'low', d(3), T)).toBeNull();
    expect(stepFor(s, 'low', d(1), T)).toBe('before');
    expect(stepFor(s, null, d(3), T)).toBe('before'); // sem histórico: como médio
    expect(stepFor(s, 'high', d(8), T)).toBeNull();
  });
  it('no dia e depois do vencimento', () => {
    expect(stepFor(s, 'low', T, T)).toBe('due');
    expect(stepFor({ ...s, on_due: false }, 'low', T, T)).toBeNull();
    expect(stepFor(s, 'low', d(-2), T)).toBeNull();
    expect(stepFor(s, 'low', d(-3), T)).toBe('after');
    expect(stepFor(s, 'low', d(-10), T)).toBe('after');
    expect(stepFor(s, 'low', d(-11), T)).toBeNull();
    expect(stepFor({ ...s, days_after: null }, 'low', d(-3), T)).toBeNull();
  });
});

// ---------------------------------------------------------------------------- com o banco

const today = () => todaySP();
const customer = async (s: Session, name: string, extra: Record<string, unknown> = {}) => {
  const r = await call(t.app, s, 'POST', '/api/carteira/customers', { name, ...extra });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string };
};
async function receita(s: Session, partyId: string, dueDate: string, cents = 100_00) {
  const r = await call(t.app, s, 'POST', '/api/finance/receitas', {
    partyId, description: 'Mensalidade', issueDate: addDays(dueDate, -30), dueDate, subtotalCents: cents,
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json()[0] as { id: string };
}
/** Histórico pago: vencimentos há `ago` dias (antes de hoje), pagos `late` dias depois. */
async function history(s: Session, partyId: string, list: [ago: number, late: number][]) {
  for (const [ago, late] of list) {
    const due = addDays(today(), -ago);
    const x = await receita(s, partyId, due);
    const r = await call(t.app, s, 'POST', `/api/finance/receitas/${x.id}/payments`, { amountCents: 100_00, paidOn: addDays(due, late) });
    expect(r.statusCode, r.body).toBe(201);
  }
}
const LATE: [number, number][] = [[150, 12], [120, 12], [90, 12], [60, 12], [30, 12]];
const ON_TIME: [number, number][] = [[150, 0], [120, 0], [90, 0], [60, 0], [30, 0]];

let pn = 0;
async function connectChannels(s: Session) {
  expect((await call(t.app, s, 'PUT', '/api/channels/whatsapp', { phoneNumberId: `30987654${String(++pn).padStart(4, '0')}`, accessToken: 'EAAG-segredo-meta-777777' })).statusCode).toBe(200);
  expect((await call(t.app, s, 'PUT', '/api/channels/email', { fromName: 'Loja Teste', fromEmail: 'cobranca@loja.com.br', apiKey: 're_segredo_regua_1' })).statusCode).toBe(200);
}
const enable = (s: Session, extra: Record<string, unknown> = {}) => call(t.app, s, 'PUT', '/api/dunning/settings', {
  ...DEFAULT_SETTINGS, enabled: true, send_hour: 6, wa_template: 'lembrete_parcela', wa_language: 'pt_BR', ...extra,
});
const sends = async (s: Session, qs = '') => {
  const r = await call(t.app, s, 'GET', `/api/dunning/sends${qs}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as any[];
};
/** Meio-dia em Brasília de hoje (depois da hora de envio). */
const noon = () => new Date(`${today()}T15:00:00Z`);

describe('Risco na lista de Receitas e na ficha do cliente', () => {
  it('cada título em aberto traz o risco do cliente com o motivo; filtro "risco alto vencendo em 7 dias"', async () => {
    const s = await signup(t.app);
    const atrasa = await customer(s, 'Atrasa Sempre');
    const pontual = await customer(s, 'Pontual Ltda');
    await history(s, atrasa.id, LATE);
    await history(s, pontual.id, ON_TIME);
    const a5 = await receita(s, atrasa.id, addDays(today(), 5));
    await receita(s, atrasa.id, addDays(today(), 20));
    await receita(s, pontual.id, addDays(today(), 5));

    const all = (await call(t.app, s, 'GET', '/api/finance/receitas?situations=open')).json().rows as any[];
    expect(all).toHaveLength(3);
    const mine = all.find((r) => r.id === a5.id);
    expect(mine.risk).toEqual({ level: 'high', reason: 'Atrasou em média 12 dias nas últimas 5 parcelas; pagou em dia 0 de 5' });
    expect(all.find((r) => r.party_id === pontual.id).risk.level).toBe('low');
    // títulos pagos não carregam risco
    const pagos = (await call(t.app, s, 'GET', '/api/finance/receitas?situations=paid')).json().rows as any[];
    expect(pagos.length).toBe(10);
    expect(pagos.every((r) => r.risk === null)).toBe(true);

    const filtro = (await call(t.app, s, 'GET', '/api/finance/receitas?risk=high&dueWithin=7')).json().rows as any[];
    expect(filtro.map((r) => r.id)).toEqual([a5.id]);

    const ficha = (await call(t.app, s, 'GET', `/api/carteira/customers/${atrasa.id}`)).json();
    expect(ficha.payment_risk).toMatchObject({ level: 'high', stats: { paid_count: 5, avg_delay_days: 12, on_time_rate: 0 } });
    expect(ficha.payment_risk.reason).toContain('atrasou em média 12 dias'.replace(/^a/, 'A'));
  });

  it('exporta o histórico em CSV sem nome, documento ou contato do cliente', async () => {
    const s = await signup(t.app);
    const c = await customer(s, 'Cliente Sigiloso SA', { email: 'financeiro@sigiloso.com.br', phone: '(11) 98888-1234', cnpj: '11.222.333/0001-81' });
    await history(s, c.id, LATE);
    await receita(s, c.id, addDays(today(), -4));
    const r = await call(t.app, s, 'GET', '/api/receivables/risk-export.csv');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    const lines = r.body.trim().split('\r\n');
    expect(lines[0]).toBe('cliente_ref,parcela,parcelas,plano,origem,emissao,vencimento,pagamento,valor_centavos,pago_centavos,situacao,dias_atraso,risco_atual,atraso_medio_dias,variacao_dias,taxa_em_dia,tendencia_dias');
    expect(lines).toHaveLength(7);
    expect(r.body).not.toMatch(/Sigiloso|sigiloso|98888|11222333|Mensalidade/);
    expect(r.body).not.toContain(c.id);
    const cols = lines[1].split(',');
    expect(cols[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(cols[10]).toBe('paga');
    expect(cols[11]).toBe('12');
    expect(lines[6].split(',')[10]).toBe('vencida');
    expect(lines[6].split(',')[11]).toBe('4');
    // vendedor não exporta
    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'GET', '/api/receivables/risk-export.csv')).statusCode).toBe(403);
  });
});

describe('Régua de cobrança', () => {
  it('avisa antes do vencimento, mais cedo para risco alto, por WhatsApp e e-mail, uma vez só', async () => {
    const s = await signup(t.app);
    await connectChannels(s);
    const alto = await customer(s, 'Atrasa Sempre', { email: 'pagar@atrasa.com.br', phone: '(11) 98888-0001' });
    const baixo = await customer(s, 'Pontual Ltda', { email: 'pagar@pontual.com.br', phone: '(11) 98888-0002' });
    await history(s, alto.id, LATE);
    await history(s, baixo.id, ON_TIME);
    const rAlto = await receita(s, alto.id, addDays(today(), 5), 250_00);
    await receita(s, baixo.id, addDays(today(), 5));

    // desligada: nada sai
    expect(await runDunning(t.deps, noon())).toMatchObject({ tenants: 0, queued: 0 });
    // antes da hora de envio (11h), nada sai
    expect((await enable(s, { send_hour: 11 })).statusCode).toBe(200);
    expect(await runDunning(t.deps, new Date(`${today()}T13:00:00Z`))).toMatchObject({ tenants: 0 }); // 10h em Brasília
    expect((await enable(s)).statusCode).toBe(200);

    const r1 = await runDunning(t.deps, noon());
    expect(r1).toMatchObject({ tenants: 1, queued: 2, skipped: 0 });
    const h = await sends(s);
    expect(h.map((x) => [x.customer_id, x.step, x.channel, x.status, x.risk_level]).sort()).toEqual([
      [alto.id, 'before', 'email', 'queued', 'high'],
      [alto.id, 'before', 'whatsapp', 'queued', 'high'],
    ]);
    expect(h.every((x) => x.receivable_id === rAlto.id)).toBe(true);
    const email = h.find((x) => x.channel === 'email');
    expect(email.subject).toBe(`Lembrete: parcela de R$ 250,00 vence em ${addDays(today(), 5).split('-').reverse().join('/')}`);
    expect(email.body).toContain('Olá, Atrasa!');
    expect(email.risk_reason).toContain('Atrasou em média 12 dias');

    // sai pelo provedor (fila do Atendimento); o histórico mostra a entrega
    await drainJobs(t.deps);
    expect(t.messaging.sent.map((m) => [m.channel, m.to]).sort()).toEqual([['email', 'pagar@atrasa.com.br'], ['whatsapp', '5511988880001']]);
    const wa = t.messaging.sent.find((m) => m.channel === 'whatsapp')!.payload as any;
    expect(wa.template).toBe('lembrete_parcela');
    expect(wa.params).toEqual(['Atrasa Sempre', 'R$ 250,00', addDays(today(), 5).split('-').reverse().join('/')]);
    const mail = t.messaging.sent.find((m) => m.channel === 'email')!.payload as any;
    expect(mail.text).toContain('/descadastro?token=');
    expect((await sends(s)).map((x) => x.delivery)).toEqual(['sent', 'sent']);

    // rodar de novo (ou com outro worker) não repete
    expect(await runDunning(t.deps, noon())).toMatchObject({ queued: 0, skipped: 0 });
    expect(await sends(s)).toHaveLength(2);

    // o cliente pontual recebe só 1 dia antes
    const amanha4 = new Date(Date.parse(noon().toISOString()) + 4 * 86_400_000);
    expect(await runDunning(t.deps, amanha4)).toMatchObject({ queued: 2 });
    const h2 = await sends(s);
    expect(h2.filter((x) => x.customer_id === baixo.id).map((x) => x.step)).toEqual(['before', 'before']);
    // no dia do vencimento: lembrete "vence hoje" para os dois
    const noDia = new Date(Date.parse(noon().toISOString()) + 5 * 86_400_000);
    expect(await runDunning(t.deps, noDia)).toMatchObject({ queued: 4 });
    // parcela paga não recebe o lembrete de atraso
    expect((await call(t.app, s, 'POST', `/api/finance/receitas/${rAlto.id}/payments`, { amountCents: 250_00 })).statusCode).toBe(201);
    const depois = new Date(Date.parse(noon().toISOString()) + 8 * 86_400_000);
    const r4 = await runDunning(t.deps, depois);
    expect(r4).toMatchObject({ queued: 2 });
    expect((await sends(s)).filter((x) => x.step === 'after').every((x) => x.customer_id === baixo.id)).toBe(true);
  });

  it('respeita o descadastro (opt-out) e registra o motivo no histórico', async () => {
    const s = await signup(t.app);
    await connectChannels(s);
    const c = await customer(s, 'Não Quer Mensagem', { email: 'Saiu@Cliente.com.br', phone: '(11) 98888-0003' });
    await history(s, c.id, LATE);
    await receita(s, c.id, addDays(today(), 2));
    expect((await call(t.app, s, 'POST', '/api/opt-outs', { channel: 'whatsapp', address: '(11) 98888-0003' })).statusCode).toBe(201);
    expect((await call(t.app, s, 'POST', '/api/opt-outs', { channel: 'email', address: 'saiu@cliente.com.br' })).statusCode).toBe(201);
    const en = await enable(s);
    expect(en.statusCode, en.body).toBe(200);

    expect(await runDunning(t.deps, noon())).toMatchObject({ queued: 0, skipped: 2 });
    const h = await sends(s);
    expect(h.map((x) => [x.channel, x.status, x.note]).sort()).toEqual([
      ['email', 'skipped', 'O contato pediu para não receber e-mails (descadastro)'],
      ['whatsapp', 'skipped', 'O contato pediu para não receber mensagens (descadastro)'],
    ]);
    await drainJobs(t.deps);
    expect(t.messaging.sent).toEqual([]);
    expect(Number((await t.db.platform.query('SELECT count(*) FROM wa_messages WHERE tenant_id = $1', [s.tenantId])).rows[0].count)).toBe(0);
    expect(Number((await t.db.platform.query('SELECT count(*) FROM email_messages WHERE tenant_id = $1', [s.tenantId])).rows[0].count)).toBe(0);
  });

  it('respeita a empresa: só avisa os clientes de quem ligou a régua, e cada empresa vê só o próprio histórico', async () => {
    const a = await signup(t.app);
    const b = await signup(t.app);
    await connectChannels(a);
    await connectChannels(b);
    const ca = await customer(a, 'Cliente da A', { email: 'a@cliente.com.br', phone: '(11) 98888-0004' });
    const cb = await customer(b, 'Cliente da B', { email: 'b@cliente.com.br', phone: '(11) 98888-0005' });
    await history(a, ca.id, LATE);
    await history(b, cb.id, LATE);
    await receita(a, ca.id, addDays(today(), 3));
    await receita(b, cb.id, addDays(today(), 3));
    // o mesmo contato bloqueado na B não bloqueia na A (descadastro é por empresa)
    expect((await call(t.app, b, 'POST', '/api/opt-outs', { channel: 'email', address: 'a@cliente.com.br' })).statusCode).toBe(201);

    await enable(a, { channel: 'email' });
    expect(await runDunning(t.deps, noon())).toMatchObject({ tenants: 1, queued: 1 });
    expect((await sends(a)).map((x) => x.customer_id)).toEqual([ca.id]);
    expect(await sends(b)).toEqual([]);
    await drainJobs(t.deps);
    expect(t.messaging.sent.map((m) => m.to)).toEqual(['a@cliente.com.br']);
    // a B não enxerga configuração nem textos da A
    expect((await call(t.app, b, 'GET', '/api/dunning')).json().settings.enabled).toBe(false);
    expect(Number((await t.db.platform.query('SELECT count(*) FROM dunning_sends WHERE tenant_id = $1', [b.tenantId])).rows[0].count)).toBe(0);

    // a B liga: só os clientes dela, com os textos dela
    await call(t.app, b, 'PUT', '/api/dunning/messages/before/email', { subject: 'Aviso da B: {{valor}}', body: 'Oi {{primeiro_nome}}, lembrete da B.' });
    await enable(b, { channel: 'email' });
    expect(await runDunning(t.deps, noon())).toMatchObject({ tenants: 2, queued: 1 });
    const hb = await sends(b);
    expect(hb.map((x) => [x.customer_id, x.subject])).toEqual([[cb.id, 'Aviso da B: R$ 100,00']]);
    expect((await sends(a)).map((x) => x.subject)).toEqual(['Lembrete: parcela de R$ 100,00 vence em ' + addDays(today(), 3).split('-').reverse().join('/')]);
  });

  it('mensagens editáveis (e voltam ao padrão); vendedor não configura nem vê o histórico; ninguém logado grava envio', async () => {
    const s = await signup(t.app);
    const put = await call(t.app, s, 'PUT', '/api/dunning/messages/after/whatsapp', { body: 'Oi {{primeiro_nome}}, a parcela {{parcela}} venceu há {{dias}} dias.' });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json()).toMatchObject({ custom: true, body: 'Oi {{primeiro_nome}}, a parcela {{parcela}} venceu há {{dias}} dias.' });
    expect((await call(t.app, s, 'PUT', '/api/dunning/messages/after/email', { body: 'sem assunto' })).statusCode).toBe(422);
    const del = await call(t.app, s, 'DELETE', '/api/dunning/messages/after/whatsapp');
    expect(del.json()).toMatchObject({ custom: false });
    expect(del.json().body).toContain('Ainda não identificamos o pagamento');
    // prazos fora de ordem (alto avisando depois do baixo) são recusados
    expect((await enable(s, { days_before_low: 5, days_before_high: 2 })).statusCode).toBe(400);

    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'GET', '/api/dunning')).statusCode).toBe(403);
    expect((await call(t.app, vend, 'PUT', '/api/dunning/settings', { ...DEFAULT_SETTINGS, enabled: true })).statusCode).toBe(403);
    expect((await call(t.app, vend, 'GET', '/api/dunning/sends')).statusCode).toBe(403);

    // o histórico só é gravado pela régua (sessão sem usuário): o banco recusa um gerente gravando direto
    const c = await customer(s, 'Qualquer');
    const r = await receita(s, c.id, addDays(today(), 2));
    await expect(t.db.withAuth({ tenantId: s.tenantId, userId: s.userId, role: 'owner' }, (cl) => cl.query(
      `INSERT INTO dunning_sends (tenant_id, receivable_id, customer_id, step, channel, due_date, status) VALUES ($1, $2, $3, 'before', 'email', $4, 'queued')`,
      [s.tenantId, r.id, c.id, addDays(today(), 2)],
    ))).rejects.toThrow(/row-level security/);
  });
});
