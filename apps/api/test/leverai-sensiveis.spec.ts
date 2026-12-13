import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import type { AiRequest } from '../src/ai/model.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.ai.requests = []; t.ai.script = []; t.deps.ai = t.ai; });

const spDate = (daysAgo: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(Date.now() - daysAgo * 86400000));
const toolUse = (calls: { name: string; input: unknown }[]) => () => ({
  stop_reason: 'tool_use' as const, content: calls.map((c, i) => ({ type: 'tool_use' as const, id: `tu_${i}`, name: c.name, input: c.input })) as any,
});
const answer = (text: string) => () => ({ stop_reason: 'end_turn' as const, content: [{ type: 'text' as const, text }] as any });
const toolResults = (req: AiRequest) => (req.messages[req.messages.length - 1].content as any[]).filter((b) => b.type === 'tool_result');
const ask = (who: Session, q: string) => call(t.app, who, 'POST', '/api/leverai/chat', { messages: [{ role: 'user', content: q }] });

async function customer(who: Session, name: string, phone: string, email: string, boughtDaysAgo: number | null, cnpj?: string) {
  const r = await call(t.app, who, 'POST', '/api/carteira/customers', { name, phone, email, ...(cnpj ? { cnpj } : {}) });
  expect(r.statusCode).toBe(201);
  const id = r.json().id;
  if (boughtDaysAgo !== null) {
    expect((await call(t.app, who, 'POST', `/api/carteira/customers/${id}/purchases`, { purchasedOn: spDate(boughtDaysAgo), amountCents: 1000 })).statusCode).toBe(201);
  }
  return id;
}

async function scenario() {
  const s = await signup(t.app);
  const seller = await addMember(t.app, s, 'seller');
  await customer(seller, 'Parado Ltda', '+5521911110001', 'parado@cli.com', 45);
  await customer(seller, 'Ativo SA', '+5521911110002', 'ativo@cli.com', 5);
  await customer(seller, 'Nunca Comprou ME', '+5521911110003', 'nunca@cli.com', null);
  await customer(s, 'Do Dono Parado', '+5521911110004', 'dono@cli.com', 60);
  return { s, seller };
}

const SECRETS = ['+5521911110001', '+5521911110002', '+5521911110003', '+5521911110004', 'parado@cli.com', 'nunca@cli.com', 'dono@cli.com'];

describe('LeverAI: dados sensíveis só na tela', () => {
  it('"telefones de quem não comprou nos últimos 30 dias": a tabela vai para a pessoa e o modelo só recebe a contagem', async () => {
    const { s } = await scenario();
    t.ai.script = [
      toolUse([{ name: 'contatos_clientes', input: { campos: ['telefone'], sem_compra_ha_dias: 30 } }]),
      answer('Encontrei 3 clientes sem compra nos últimos 30 dias; a lista está na tabela abaixo.'),
    ];
    const r = await ask(s, 'me dê o número de telefone de todos os clientes que não compraram nos últimos 30 dias');
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.reply).toContain('tabela abaixo');
    expect(body.attachments).toHaveLength(1);
    const tab = body.attachments[0];
    expect(tab.columns.map((c: any) => c.label)).toEqual(['Cliente', 'Telefone', 'Última compra', 'Responsável']);
    expect(tab.rows.map((x: any) => [x.nome, x.telefone])).toEqual([
      ['Nunca Comprou ME', '+5521911110003'], ['Do Dono Parado', '+5521911110004'], ['Parado Ltda', '+5521911110001'],
    ]);
    expect(tab.rows[0].ultima_compra).toBe('nunca');
    expect(tab.rows.some((x: any) => 'email' in x)).toBe(false);
    // o que voltou para o modelo: só contagem e colunas, nenhum valor
    const res = toolResults(t.ai.requests[1]);
    expect(JSON.parse(res[0].content)).toMatchObject({ tabela_mostrada_ao_usuario: true, linhas: 3, colunas: ['Cliente', 'Telefone', 'Última compra', 'Responsável'] });
    const toModel = JSON.stringify(t.ai.requests);
    for (const v of [...SECRETS, 'Parado Ltda', 'Nunca Comprou ME', 'Do Dono Parado']) expect(toModel).not.toContain(v);
    // fica registrado (sem os valores)
    const log = (await t.db.platform.query(`SELECT actor_id, metadata FROM audit_log WHERE action = 'leverai.sensitive_data'`)).rows;
    expect(log).toHaveLength(1);
    expect(log[0].actor_id).toBe(s.userId);
    expect(log[0].metadata).toMatchObject({ dataset: 'clientes', fields: ['telefone'], rows: 3 });
    for (const v of SECRETS) expect(JSON.stringify(log[0].metadata)).not.toContain(v);
  });

  it('sem os que nunca compraram, e com e-mail; vendedor só recebe os próprios clientes', async () => {
    const { seller } = await scenario();
    t.ai.script = [
      toolUse([{ name: 'contatos_clientes', input: { campos: ['telefone', 'email'], sem_compra_ha_dias: 30, incluir_quem_nunca_comprou: false } }]),
      answer('ok'),
    ];
    const body = (await ask(seller, 'contatos de quem parou de comprar')).json();
    expect(body.attachments[0].rows.map((x: any) => [x.nome, x.telefone, x.email])).toEqual([['Parado Ltda', '+5521911110001', 'parado@cli.com']]);
  });

  it('contatos de leads com filtro; o modelo não recebe telefone nem e-mail', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    await createLead(t.app, seller, { name: 'Lead Aberto', phone: '+5521922220001', email: 'lead1@x.com' });
    await createLead(t.app, s, { name: 'Lead do Dono', phone: '+5521922220002', email: 'lead2@x.com' });
    t.ai.script = [toolUse([{ name: 'contatos_leads', input: { campos: ['telefone', 'email'], situacao: 'open' } }]), answer('ok')];
    const body = (await ask(seller, 'telefone dos meus leads em aberto')).json();
    expect(body.attachments[0].rows.map((x: any) => [x.nome, x.telefone, x.email])).toEqual([['Lead Aberto', '+5521922220001', 'lead1@x.com']]);
    const toModel = JSON.stringify(t.ai.requests);
    for (const v of ['+5521922220001', 'lead1@x.com', '+5521922220002', 'lead2@x.com']) expect(toModel).not.toContain(v);
  });

  it('contatos da equipe só para administrador ou proprietário', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    t.ai.script = [toolUse([{ name: 'contatos_equipe', input: {} }]), answer('Não posso.')];
    const asSeller = (await ask(seller, 'e-mail de todo mundo da equipe')).json();
    expect(asSeller.attachments).toBeUndefined();
    expect(JSON.parse(toolResults(t.ai.requests[1])[0].content).erro).toContain('Só administrador');
    t.ai.requests = [];
    t.ai.script = [toolUse([{ name: 'contatos_equipe', input: { cargo: 'seller' } }]), answer('ok')];
    const asOwner = (await ask(s, 'e-mail dos vendedores')).json();
    expect(asOwner.attachments[0].rows).toEqual([{ nome: 'seller', cargo: 'vendedor', email: expect.stringContaining('@'), celular: null, telefone: null }]);
    expect(JSON.stringify(t.ai.requests)).not.toContain(asOwner.attachments[0].rows[0].email);
  });

  it('pedido mal formado vira erro para o modelo e não gera tabela', async () => {
    const { s } = await scenario();
    t.ai.script = [toolUse([{ name: 'contatos_clientes', input: { campos: ['cpf'] } }]), answer('não deu')];
    const body = (await ask(s, 'cpf de todos')).json();
    expect(body.attachments).toBeUndefined();
    expect(toolResults(t.ai.requests[1])[0].is_error).toBe(true);
  });
});
