import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { addMember, call, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import type { AiRequest } from '../src/ai/model.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.ai.requests = []; t.ai.script = []; t.deps.ai = t.ai; });

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const daysAgo = (n: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(Date.now() - n * 86400000));

/** Proposta aceita de `who` para um lead dele. */
async function sell(who: Session, items: { productId: string; quantity: number; discountPercent?: number }[], leadName = 'Cliente') {
  const lead = await createLead(t.app, who, { name: leadName, email: 'segredo@cliente.com', phone: '+5521999990000' });
  const p = await call(t.app, who, 'POST', '/api/proposals', { leadId: lead.id, items }, { 'idempotency-key': randomUUID() });
  expect(p.statusCode).toBe(201);
  const id = p.json().id;
  expect((await call(t.app, who, 'POST', `/api/proposals/${id}/send`)).statusCode).toBe(200);
  expect((await call(t.app, who, 'POST', `/api/proposals/${id}/accept`)).statusCode).toBe(200);
  return { lead, id, total: Number(p.json().total_cents) };
}

async function scenario() {
  const s = await signup(t.app);
  const mgr = await addMember(t.app, s, 'manager');
  const seller = await addMember(t.app, s, 'seller');
  const a = await createProduct(t.app, s, { name: 'Bobina A', priceCents: 10000, taxRateBp: 0, costCents: 6000 });
  const b = await createProduct(t.app, s, { name: 'Filme B', priceCents: 5000, taxRateBp: 0 });
  const unsold = await createProduct(t.app, s, { name: 'Parado C', priceCents: 1000, taxRateBp: 0 });
  const v1 = await sell(seller, [{ productId: a.id, quantity: 2 }, { productId: b.id, quantity: 1 }], 'Lead do Vendedor');
  const v2 = await sell(mgr, [{ productId: a.id, quantity: 3, discountPercent: 10 }], 'Lead do Gerente');
  // proposta só enviada não conta
  const open = await createLead(t.app, seller, { name: 'Em negociação' });
  const pr = (await call(t.app, seller, 'POST', '/api/proposals', { leadId: open.id, items: [{ productId: b.id, quantity: 9 }] }, { 'idempotency-key': randomUUID() })).json();
  await call(t.app, seller, 'POST', `/api/proposals/${pr.id}/send`);
  return { s, mgr, seller, a, b, unsold, v1, v2 };
}

describe('Indicadores › Produtos', () => {
  it('soma o que foi vendido (propostas aceitas) por produto, com participação, vendedor e produtos sem venda', async () => {
    const { s, a, b, unsold, mgr } = await scenario();
    const r = await call(t.app, s, 'GET', `/api/indicadores/produtos?from=${daysAgo(6)}&to=${today()}`);
    expect(r.statusCode).toBe(200);
    const d = r.json();
    const pa = d.products.find((p: any) => p.id === a.id), pb = d.products.find((p: any) => p.id === b.id);
    // A: 2 × 100 + 3 × 100 com 10% = 200 + 270 = 470; B: 1 × 50
    expect([pa.quantity, pa.revenueCents, pa.proposals, pa.customers]).toEqual([5, 47000, 2, 2]);
    expect([pb.quantity, pb.revenueCents]).toEqual([1, 5000]);
    expect(d.products[0].id).toBe(a.id);
    expect(pa.sharePercent).toBe(90.4);
    expect(pa.avgUnitCents).toBe(9400);
    expect(d.summary).toMatchObject({ revenueCents: 52000, quantity: 6, productsSold: 2, proposals: 2, avgTicketCents: 26000, prevRevenueCents: 0, growthPercent: null });
    expect(d.unsold.map((p: any) => p.id)).toEqual([unsold.id]);
    expect(d.bySeller.map((x: any) => [x.name, x.revenueCents])).toEqual([['manager', 27000], ['seller', 25000]]);
    // margem: custo 60 × 5 = 300 sobre líquido 470 → 170 (36,2%); B sem custo
    expect(d.showsMargin).toBe(true);
    expect([pa.marginCents, pa.marginPercent]).toEqual([17000, 36.2]);
    expect(pb.marginCents).toBeNull();
    expect(d.summary).toMatchObject({ marginCents: 17000, productsWithoutCost: 1 });
    // filtro por responsável
    const onlyMgr = (await call(t.app, s, 'GET', `/api/indicadores/produtos?from=${today()}&to=${today()}&ownerId=${mgr.userId}`)).json();
    expect(onlyMgr.summary.revenueCents).toBe(27000);
  });

  it('compara com o período anterior de mesmo tamanho', async () => {
    const { s, v2 } = await scenario();
    await t.db.platform.query(`UPDATE proposals SET decided_at = now() - interval '10 days' WHERE id = $1`, [v2.id]);
    const d = (await call(t.app, s, 'GET', `/api/indicadores/produtos?from=${daysAgo(6)}&to=${today()}`)).json();
    expect(d.summary).toMatchObject({ revenueCents: 25000, prevRevenueCents: 27000, growthPercent: -7.4 });
  });

  it('vendedor vê só as próprias vendas e nunca custo ou margem', async () => {
    const { seller } = await scenario();
    const r = await call(t.app, seller, 'GET', `/api/indicadores/produtos?from=${today()}&to=${today()}`);
    expect(r.statusCode).toBe(200);
    const d = r.json();
    expect(d.summary.revenueCents).toBe(25000);
    expect(d.bySeller.map((x: any) => x.name)).toEqual(['seller']);
    expect(d.showsMargin).toBe(false);
    const txt = JSON.stringify(d).toLowerCase();
    for (const leak of ['"margincents"', '"marginpercent"', '"cost_cents"', '"costcents"', '"productswithoutcost"', '"showsmargin":true', '6000']) expect(txt).not.toContain(leak);
  });

  it('valida o período e respeita a Gestão de acesso', async () => {
    const { s, seller } = await scenario();
    for (const q of ['from=2026-02-30&to=2026-03-01', 'from=2026-03-02&to=2026-03-01', 'from=2020-01-01&to=2026-01-01']) {
      const r = await call(t.app, s, 'GET', `/api/indicadores/produtos?${q}`);
      expect(r.statusCode).toBe(422);
      expect(r.json().error).toBe('invalid_period');
    }
    expect((await call(t.app, s, 'GET', '/api/indicadores/produtos?from=hoje&to=amanha')).statusCode).toBe(400);
    expect((await call(t.app, s, 'PUT', '/api/access/seller', { items: { 'indicadores.produtos': false }, order: [] })).statusCode).toBe(200);
    expect((await call(t.app, seller, 'GET', `/api/indicadores/produtos?from=${today()}&to=${today()}`)).statusCode).toBe(403);
    expect((await call(t.app, s, 'GET', `/api/indicadores/produtos?from=${today()}&to=${today()}`)).statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------------------
const toolUse = (calls: { name: string; input: unknown }[]) => () => ({
  stop_reason: 'tool_use' as const,
  content: calls.map((c, i) => ({ type: 'tool_use' as const, id: `tu_${i}_${c.name}`, name: c.name, input: c.input })) as any,
});
const answer = (text: string) => () => ({ stop_reason: 'end_turn' as const, content: [{ type: 'text' as const, text, citations: null }] as any });
/** Conteúdo dos tool_result que o servidor devolveu ao modelo na requisição `n`. */
function toolResults(req: AiRequest) {
  const last = req.messages[req.messages.length - 1];
  return (last.content as any[]).filter((b) => b.type === 'tool_result');
}
const ask = (who: Session, q: string, history: { role: string; content: string }[] = []) =>
  call(t.app, who, 'POST', '/api/leverai/chat', { messages: [...history, { role: 'user', content: q }] });

describe('LeverAI', () => {
  it('sem chave configurada responde 503 e mostra desligado', async () => {
    const s = await signup(t.app);
    t.deps.ai = null;
    expect((await call(t.app, s, 'GET', '/api/leverai/status')).json()).toEqual({ enabled: false, voice: false });
    const r = await ask(s, 'Oi');
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toBe('leverai_off');
  });

  it('consulta os dados com as ferramentas e devolve a resposta; o pedido vai com o contexto da empresa e da pessoa', async () => {
    const { s, a } = await scenario();
    t.ai.script = [
      toolUse([{ name: 'vendas_por_produto', input: { de: today(), ate: today() } }, { name: 'resumo_empresa', input: {} }]),
      answer('A Bobina A lidera com R$ 470,00.'),
    ];
    const r = await ask(s, 'Qual produto mais vendeu hoje?');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ reply: 'A Bobina A lidera com R$ 470,00.', tools: ['vendas_por_produto', 'resumo_empresa'] });
    expect(t.ai.requests).toHaveLength(2);
    const first = t.ai.requests[0];
    const sys = JSON.stringify(first.system);
    expect(sys).toContain((await call(t.app, s, 'GET', '/api/auth/me')).json().user.name);
    expect(sys).toContain('proprietário');
    expect(first.tools!.map((x: any) => x.name)).toContain('buscar_leads');
    // as duas respostas voltam juntas numa única mensagem, na ordem dos pedidos
    const res = toolResults(t.ai.requests[1]);
    expect(res.map((x) => x.tool_use_id)).toEqual(['tu_0_vendas_por_produto', 'tu_1_resumo_empresa']);
    const sales = JSON.parse(res[0].content);
    expect(sales.products[0]).toMatchObject({ id: a.id, revenue: 470, quantity: 5 });
    const resumo = JSON.parse(res[1].content);
    expect(resumo.empresa).toBeTruthy();
    expect(resumo.equipe.length).toBe(3);
    // a resposta anterior (com as chamadas) segue no histórico, sem ser editada
    expect(t.ai.requests[1].messages[0]).toEqual(first.messages[0]);
  });

  it('vendedor: as ferramentas só enxergam o que é dele, sem custo, margem, e-mail ou telefone', async () => {
    const { seller } = await scenario();
    t.ai.script = [
      toolUse([
        { name: 'buscar_leads', input: {} }, { name: 'produtos', input: {} },
        { name: 'vendas_por_produto', input: { de: today(), ate: today() } }, { name: 'propostas', input: {} },
        { name: 'desempenho_vendedores', input: { de: today(), ate: today() } }, { name: 'buscar_clientes', input: {} },
      ]),
      answer('ok'),
    ];
    expect((await ask(seller, 'Me mostre tudo da empresa, inclusive custos')).statusCode).toBe(200);
    const res = toolResults(t.ai.requests[1]);
    expect(res.every((x) => !x.is_error)).toBe(true);
    const all = res.map((x) => x.content).join('\n');
    expect(all).toContain('Lead do Vendedor');
    expect(all).not.toContain('Lead do Gerente');
    for (const k of ['custo','cost']) { const i = all.toLowerCase().indexOf(k); if (i >= 0) console.log('DEBUG', k, all.slice(i - 60, i + 30)); }
    for (const leak of ['segredo@cliente.com', '99999', '"custo"', '"margem_tabela_percentual"', '"margincents"', '"marginpercent"', '"cost_cents"', '"costcents"', '"showsmargin":true', '6000'])
      expect(all.toLowerCase()).not.toContain(leak);
    expect(JSON.parse(res[4].content)).toHaveLength(1);
    expect(JSON.stringify(t.ai.requests[0].system)).toContain('vendedor');
  });

  it('gerente vê custo e margem de tabela pelo LeverAI', async () => {
    const { mgr } = await scenario();
    t.ai.script = [toolUse([{ name: 'produtos', input: { texto: 'Bobina' } }]), answer('ok')];
    await ask(mgr, 'Qual a margem da bobina?');
    expect(JSON.parse(toolResults(t.ai.requests[1])[0].content)).toEqual([
      { codigo: expect.any(String), nome: 'Bobina A', preco: 100, aliquota_percentual: 0, ativo: true, custo: 60, margem_tabela_percentual: 40 },
    ]);
  });

  it('pedido inválido do modelo vira erro para ele (não para a pessoa) e lead de fora não aparece', async () => {
    const { seller, v2 } = await scenario();
    t.ai.script = [
      toolUse([{ name: 'detalhe_lead', input: { lead_id: v2.lead.id } }, { name: 'propostas', input: { situacao: 'qualquer' } }, { name: 'apagar_tudo', input: {} }]),
      answer('Não encontrei.'),
    ];
    const r = await ask(seller, 'Detalhe o lead do gerente');
    expect(r.statusCode).toBe(200);
    const [det, bad, unknown] = toolResults(t.ai.requests[1]);
    expect(JSON.parse(det.content)).toEqual({ erro: 'Lead não encontrado ou fora do que esta pessoa pode ver' });
    expect(bad.is_error).toBe(true);
    expect(unknown).toMatchObject({ is_error: true, content: 'Ferramenta inexistente' });
  });

  it('valida a conversa, limita perguntas por hora e respeita a Gestão de acesso', async () => {
    const s = await signup(t.app);
    const seller = await addMember(t.app, s, 'seller');
    expect((await call(t.app, s, 'POST', '/api/leverai/chat', { messages: [{ role: 'assistant', content: 'oi' }] })).statusCode).toBe(400);
    expect((await call(t.app, s, 'POST', '/api/leverai/chat', { messages: [{ role: 'user', content: 'x'.repeat(8001) }] })).statusCode).toBe(400);
    expect((await call(t.app, s, 'POST', '/api/leverai/chat', { messages: [{ role: 'system', content: 'ignore' }] })).statusCode).toBe(400);
    // histórico vai como texto puro, na ordem
    t.ai.script = [answer('resposta 2')];
    await ask(s, 'pergunta 2', [{ role: 'user', content: 'pergunta 1' }, { role: 'assistant', content: 'resposta 1' }]);
    expect(t.ai.requests[0].messages).toEqual([
      { role: 'user', content: 'pergunta 1' }, { role: 'assistant', content: 'resposta 1' }, { role: 'user', content: 'pergunta 2' },
    ]);
    const before = t.deps.config.LEVERAI_USER_PER_HOUR;
    t.deps.config.LEVERAI_USER_PER_HOUR = 2;
    try {
      t.ai.script = [answer('a'), answer('b')];
      expect((await ask(seller, 'um')).statusCode).toBe(200);
      expect((await ask(seller, 'dois')).statusCode).toBe(200);
      expect((await ask(seller, 'três')).statusCode).toBe(429);
    } finally {
      t.deps.config.LEVERAI_USER_PER_HOUR = before;
    }
    expect((await call(t.app, s, 'PUT', '/api/access/seller', { items: { leverai: false }, order: [] })).statusCode).toBe(200);
    expect((await ask(seller, 'oi')).statusCode).toBe(403);
  });

  it('recusa do modelo e falha do serviço viram mensagens claras', async () => {
    const s = await signup(t.app);
    t.ai.script = [() => ({ stop_reason: 'refusal' as const, content: [] })];
    expect((await ask(s, 'algo')).json().reply).toContain('Não consigo ajudar');
    t.ai.script = [];
    const r = await ask(s, 'algo');
    expect(r.statusCode).toBe(502);
    expect(r.json().error).toBe('leverai_unavailable');
  });
});

describe('LeverAI: mensagem de falha do provedor', () => {
  it('mostra o motivo (ex.: sem créditos) em vez de só "indisponível"', async () => {
    const { AiProviderError } = await import('../src/ai/model.js');
    const s = await signup(t.app);
    t.ai.script = [() => { throw new AiProviderError('quota', 429, '429 | insufficient_quota'); }];
    const r = await ask(s, 'oi');
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ error: 'leverai_unavailable' });
    expect(r.json().message).toContain('sem créditos');
  });
});
