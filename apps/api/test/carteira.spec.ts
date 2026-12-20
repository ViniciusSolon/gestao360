import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createLead, createProduct, createTestApp, pipelineWithoutProposalStage, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { cnpjCheckDigits, isValidCnpj, normalizeCnpj } from '../src/lib/cnpj.js';
import { addDays, cycleOf, dueAutoTasks, parseMoney, parsePurchasesCsv, suggestedCycle, todaySP } from '../src/lib/carteira.js';
import { runCarteiraAutomations } from '../src/jobs/carteira.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

let cnpjSeq = 0;
const newCnpj = () => {
  const body = `11${String(Date.now() % 1e6).padStart(6, '0')}${String(++cnpjSeq).padStart(4, '0')}`;
  return body + cnpjCheckDigits(body);
};
const today = () => todaySP();
const ago = (n: number) => addDays(today(), -n);

async function newCustomer(s: Session, body: Record<string, unknown> = {}) {
  const r = await call(t.app, s, 'POST', '/api/carteira/customers', { name: 'Cliente', ...body });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
}
async function buy(s: Session, id: string, daysAgo: number, amountCents = 100000, reference?: string) {
  const r = await call(t.app, s, 'POST', `/api/carteira/customers/${id}/purchases`, { purchasedOn: ago(daysAgo), amountCents, reference });
  expect(r.statusCode, r.body).toBe(201);
  return r.json();
}
const list = async (s: Session, qs = '') => (await call(t.app, s, 'GET', `/api/carteira/customers${qs}`)).json() as any[];
const detail = async (s: Session, id: string) => (await call(t.app, s, 'GET', `/api/carteira/customers/${id}`)).json();
async function acceptProposal(seller: Session, owner: Session, leadId: string) {
  const prod = await createProduct(t.app, owner, { priceCents: 50000 });
  const r = await call(t.app, seller, 'POST', '/api/proposals', { leadId, items: [{ productId: prod.id, quantity: 2 }] }, { 'idempotency-key': randomUUID() });
  expect(r.statusCode, r.body).toBe(201);
  const p = r.json();
  expect((await call(t.app, seller, 'POST', `/api/proposals/${p.id}/send`)).statusCode).toBe(200);
  const acc = await call(t.app, seller, 'POST', `/api/proposals/${p.id}/accept`);
  expect(acc.statusCode, acc.body).toBe(200);
  return p;
}
const autoTasks = (tenantId: string) =>
  t.db.withPlatform(async (c) => (await c.query(
    `SELECT auto_key, title, assigned_to, done_at, customer_id FROM activities WHERE tenant_id = $1 AND auto_key IS NOT NULL ORDER BY auto_key`, [tenantId],
  )).rows);

describe('Carteira — regras do ciclo (sem banco)', () => {
  it('situação do ciclo e faixas de tempo sem comprar', () => {
    const T = '2026-12-13';
    expect(cycleOf(null, 30, T).status).toBe('nunca_comprou');
    expect(cycleOf(addDays(T, -10), 30, T)).toMatchObject({ status: 'em_dia', daysToNext: 20, idleDays: 10, band: 'ate29' });
    expect(cycleOf(addDays(T, -23), 30, T)).toMatchObject({ status: 'a_vencer', daysToNext: 7 });
    expect(cycleOf(addDays(T, -30), 30, T)).toMatchObject({ status: 'a_vencer', daysToNext: 0, band: 'd30' });
    expect(cycleOf(addDays(T, -31), 30, T)).toMatchObject({ status: 'atrasado', daysToNext: -1, band: 'd30' });
    expect(cycleOf(addDays(T, -61), 30, T)).toMatchObject({ status: 'atrasado', band: 'd60' });
    expect(cycleOf(addDays(T, -90), 30, T)).toMatchObject({ status: 'inativo', band: 'd90' });
    // ciclo de 45 dias: 31 dias sem comprar ainda não está atrasado, mas já está na faixa de 30
    expect(cycleOf(addDays(T, -31), 45, T)).toMatchObject({ status: 'em_dia', band: 'd30' });
  });

  it('tarefas automáticas: D-5, D-1, em risco, 60 dias; nada com 90+', () => {
    const T = '2026-12-13';
    const kinds = (daysAgo: number, cycle = 30) => dueAutoTasks('c1', 'ACME', addDays(T, -daysAgo), cycle, T).map((x) => x.kind);
    expect(kinds(20)).toEqual([]);
    expect(kinds(25)).toEqual(['d5']);
    expect(kinds(29)).toEqual(['d5', 'd1']);
    expect(kinds(30)).toEqual(['d5', 'd1']);
    expect(kinds(31)).toEqual(['risco']);
    expect(kinds(59)).toEqual(['risco']);
    expect(kinds(60)).toEqual(['d60']);
    expect(kinds(89)).toEqual(['d60']);
    expect(kinds(90)).toEqual([]);
    const [d5] = dueAutoTasks('c1', 'ACME', addDays(T, -25), 30, T);
    expect(d5.key).toBe(`cart:c1:${addDays(T, -25)}:d5`);
    expect(d5.dueOn).toBe(T);
    // Entrou atrasado no D-5 (ex.: worker parado): a tarefa vence hoje, não no passado
    expect(dueAutoTasks('c1', 'ACME', addDays(T, -27), 30, T)[0].dueOn).toBe(T);
  });

  it('ciclo sugerido pela média dos intervalos (mínimo 3 compras)', () => {
    expect(suggestedCycle(['2026-12-01', '2026-11-01'])).toBeNull();
    expect(suggestedCycle(['2026-12-01', '2026-11-01', '2026-10-02'])).toBe(30);
    expect(suggestedCycle(['2026-12-01', '2026-11-16', '2026-11-01'])).toBe(15);
  });

  it('planilha: separador ; ou , , valores e datas no formato brasileiro, erros por linha', () => {
    const c1 = newCnpj();
    const csv = [
      'CNPJ;Cliente;Data;Valor;Pedido;Vendedor',
      `${c1.slice(0, 2)}.${c1.slice(2, 5)}.${c1.slice(5, 8)}/${c1.slice(8, 12)}-${c1.slice(12)};ACME Ltda;05/11/2026;"1.234,56";NF 100;Ana@Empresa.com`,
      ';Padaria Sol;2026-11-10;890;P-7;',
      '12345678000100;X;05/11/2026;10;NF 1;',
      ';Sem Data;;10;NF 2;',
      ';Sem Pedido;05/11/2026;10;;',
      ';Valor Ruim;05/11/2026;abc;NF 3;',
    ].join('\n');
    const { rows, errors } = parsePurchasesCsv(csv, normalizeCnpj, isValidCnpj);
    expect(rows).toEqual([
      { line: 2, cnpj: c1, name: 'ACME Ltda', date: '2026-11-05', amountCents: 123456, reference: 'NF 100', sellerEmail: 'ana@empresa.com' },
      { line: 3, cnpj: null, name: 'Padaria Sol', date: '2026-11-10', amountCents: 89000, reference: 'P-7', sellerEmail: null },
    ]);
    expect(errors.map((e) => e.line)).toEqual([4, 5, 6, 7]);
    expect(parseMoney('R$ 2.500')).toBe(250000);
    expect(parseMoney('2500.5')).toBe(250050);
    expect(parsePurchasesCsv('cliente,valor\nA,10', normalizeCnpj, isValidCnpj).errors.length).toBeGreaterThan(0);
  });
});

describe('Carteira — base de clientes e donos', () => {
  it('um cliente por CNPJ; vendedor vê só os clientes dele; sem dono só o gestor vê', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await addMember(t.app, s, 'seller');
    const b = await addMember(t.app, s, 'seller');
    const mgr = await addMember(t.app, s, 'manager');
    const cnpj = newCnpj();
    const ca = await newCustomer(a, { name: 'ACME', cnpj });
    // outro vendedor tenta cadastrar o mesmo CNPJ: recusado sem revelar de quem é
    const dup = await call(t.app, b, 'POST', '/api/carteira/customers', { name: 'ACME de novo', cnpj });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toBe('duplicate_cnpj');
    // vendedor não cadastra cliente para outra pessoa nem sem dono
    expect((await call(t.app, a, 'POST', '/api/carteira/customers', { name: 'X', ownerId: b.userId })).statusCode).toBe(403);
    expect((await call(t.app, a, 'POST', '/api/carteira/customers', { name: 'X', ownerId: null })).statusCode).toBe(403);
    const free = await newCustomer(mgr, { name: 'Sem dono', ownerId: null });
    expect((await list(a)).map((x) => x.id)).toEqual([ca]);
    expect(await list(b)).toEqual([]);
    expect((await list(mgr)).map((x) => x.name).sort()).toEqual(['ACME', 'Sem dono']);
    expect((await list(mgr, '?unowned=true')).map((x) => x.id)).toEqual([free]);
    expect((await call(t.app, b, 'GET', `/api/carteira/customers/${ca}`)).statusCode).toBe(404);
    // Outra empresa não vê nada
    const other = await signup(t.app);
    expect(await list(other)).toEqual([]);
    expect((await call(t.app, other, 'GET', `/api/carteira/customers/${ca}`)).statusCode).toBe(404);
  });

  it('transferência só pelo gestor, com histórico; tarefas automáticas abertas vão junto; carteira em bloco', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await addMember(t.app, s, 'seller');
    const b = await addMember(t.app, s, 'seller');
    const mgr = await addMember(t.app, s, 'manager');
    const c1 = await newCustomer(a, { name: 'C1' });
    const c2 = await newCustomer(a, { name: 'C2' });
    await buy(a, c1, 26, 50000, 'NF-1');
    await runCarteiraAutomations(t.deps);
    expect((await autoTasks(s.tenantId)).filter((x) => x.customer_id === c1 && x.auto_key.endsWith(':d5'))[0].assigned_to).toBe(a.userId);
    expect((await call(t.app, a, 'POST', `/api/carteira/customers/${c1}/transfer`, { ownerId: b.userId })).statusCode).toBe(403);
    const tr = await call(t.app, mgr, 'POST', `/api/carteira/customers/${c1}/transfer`, { ownerId: b.userId });
    expect(tr.statusCode, tr.body).toBe(200);
    const d = await detail(b, c1);
    expect(d.purchase_list).toHaveLength(1); // quem recebe vê as compras anteriores
    expect(d.events.map((e: any) => e.type)).toContain('transferred');
    expect((await autoTasks(s.tenantId)).filter((x) => x.customer_id === c1 && x.done_at === null).every((x) => x.assigned_to === b.userId)).toBe(true);
    // vendedor saiu: carteira inteira em bloco
    const bulk = await call(t.app, mgr, 'POST', '/api/carteira/transfer-all', { fromUserId: a.userId, toUserId: b.userId });
    expect(bulk.json()).toEqual({ moved: 1 });
    expect((await list(b)).map((x) => x.id).sort()).toEqual([c1, c2].sort());
    expect(await list(a)).toEqual([]);
  });

  it('curva ABC automática pela empresa toda (80/15/5) e ajuste manual só do gestor', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await addMember(t.app, s, 'seller');
    const mgr = await addMember(t.app, s, 'manager');
    const big = await newCustomer(mgr, { name: 'Grande' });
    const mid = await newCustomer(mgr, { name: 'Médio' });
    const small = await newCustomer(a, { name: 'Pequeno' });
    const none = await newCustomer(a, { name: 'Nunca comprou' });
    await buy(mgr, big, 10, 800000);
    await buy(mgr, mid, 10, 150000);
    await buy(a, small, 10, 50000);
    const abc = Object.fromEntries((await list(mgr)).map((x) => [x.id, x.abc]));
    expect(abc).toEqual({ [big]: 'A', [mid]: 'B', [small]: 'C', [none]: 'C' });
    // o vendedor vê a curva calculada sobre a empresa, mas só dos clientes dele
    expect((await list(a)).map((x) => [x.name, x.abc])).toEqual([['Nunca comprou', 'C'], ['Pequeno', 'C']]);
    expect((await call(t.app, a, 'PATCH', `/api/carteira/customers/${small}`, { abcManual: 'A' })).statusCode).toBe(403);
    expect((await call(t.app, mgr, 'PATCH', `/api/carteira/customers/${small}`, { abcManual: 'A' })).statusCode).toBe(200);
    expect((await detail(a, small)).abc).toBe('A');
  });
});

describe('Carteira — compras', () => {
  it('proposta aceita vira compra; cliente novo entra na carteira de quem vendeu; recompra pelo mesmo CNPJ não duplica o cliente', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await addMember(t.app, s, 'seller');
    const b = await addMember(t.app, s, 'seller');
    const cnpj = newCnpj();
    const lead = await createLead(t.app, a, { name: 'Compras', company: 'Metalúrgica Sul', cnpj });
    await acceptProposal(a, s, lead.id);
    const [cu] = await list(a);
    expect(cu).toMatchObject({ name: 'Metalúrgica Sul', cnpj, owner_id: a.userId, purchases: 1, last_on: today(), last_cents: 110000, status: 'em_dia' }); // total com impostos
    expect(cu.nextOn).toBe(addDays(today(), 30));
    // Nova oportunidade do mesmo CNPJ, agora do vendedor B: a compra vai para o MESMO cliente (dono continua A)
    const lead2 = await createLead(t.app, b, { name: 'Compras 2', company: 'Metalúrgica Sul', cnpj });
    await acceptProposal(b, s, lead2.id);
    expect(await list(b)).toEqual([]);
    const all = await list(s);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ owner_id: a.userId, purchases: 2 });
    const d = await detail(s, cu.id);
    expect(d.purchase_list.map((p: any) => p.source)).toEqual(['proposal', 'proposal']);
    expect(d.leads).toHaveLength(2);
  });

  it('compra manual: data no futuro recusada, pedido/NF repetido recusado, pós-venda criado; só o gestor remove lançamento manual', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await addMember(t.app, s, 'seller');
    const id = await newCustomer(a, { name: 'Padaria' });
    expect((await call(t.app, a, 'POST', `/api/carteira/customers/${id}/purchases`, { purchasedOn: addDays(today(), 1), amountCents: 1 })).statusCode).toBe(422);
    const p = await buy(a, id, 1, 35000, 'NF-9');
    expect((await call(t.app, a, 'POST', `/api/carteira/customers/${id}/purchases`, { purchasedOn: ago(1), amountCents: 1, reference: 'NF-9' })).statusCode).toBe(409);
    const tasks = await autoTasks(s.tenantId);
    expect(tasks.map((x) => x.auto_key)).toEqual([`cart:pos:${p.id}`]);
    expect(tasks[0].assigned_to).toBe(a.userId);
    expect((await call(t.app, a, 'DELETE', `/api/carteira/purchases/${p.id}`)).statusCode).toBe(403);
    expect((await call(t.app, s, 'DELETE', `/api/carteira/purchases/${p.id}`)).statusCode).toBe(200);
    const d = await detail(s, id);
    expect(d.purchase_list).toEqual([]);
    expect(d.events.map((e: any) => e.type)).toEqual(expect.arrayContaining(['purchase', 'purchase_removed']));
  });

  it('planilha do ERP: simula, importa, e reimportar não duplica; cliente novo vai para o vendedor do e-mail', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const ana = await addMember(t.app, s, 'seller', 'ana.vendas@exemplo.com');
    const cnpj = newCnpj();
    const csv = `cnpj;cliente;data;valor;nota fiscal;vendedor\n${cnpj};ACME;${ago(40)};1.000,00;NF-1;ana.vendas@exemplo.com\n${cnpj};ACME;${ago(10)};2.000,00;NF-2;ana.vendas@exemplo.com\n;Sem dono SA;${ago(5)};300;NF-3;\n;Erro;${ago(5)};x;NF-4;`;
    expect((await call(t.app, ana, 'POST', '/api/carteira/import', { csv })).statusCode).toBe(403);
    const dry = (await call(t.app, s, 'POST', '/api/carteira/import', { csv, dryRun: true })).json();
    expect(dry).toMatchObject({ dryRun: true, inserted: 3, duplicates: 0, createdCustomers: 2, errorCount: 1 });
    expect(await list(s)).toEqual([]);
    const real = (await call(t.app, s, 'POST', '/api/carteira/import', { csv })).json();
    expect(real).toMatchObject({ inserted: 3, duplicates: 0, createdCustomers: 2, errorCount: 1 });
    const again = (await call(t.app, s, 'POST', '/api/carteira/import', { csv })).json();
    expect(again).toMatchObject({ inserted: 0, duplicates: 3, createdCustomers: 0 });
    const mine = await list(ana);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ name: 'ACME', purchases: 2, last_on: ago(10), last_cents: 200000 });
    expect((await list(s, '?unowned=true')).map((x) => x.name)).toEqual(['Sem dono SA']);
  });

  it('leads ganhos antigos: mesmo CNPJ com donos diferentes fica de fora até o gestor escolher; nada é apagado', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await addMember(t.app, s, 'seller');
    const b = await addMember(t.app, s, 'seller');
    const pf = await pipelineWithoutProposalStage(t.app, s); // leads ganhos "antigos": sem proposta
    const won = pf.won;
    const cnpj = newCnpj();
    const winLead = async (who: Session, payload: Record<string, unknown>) => {
      const l = await createLead(t.app, who, { ...payload, stageId: pf.open.id });
      const r = await call(t.app, who, 'POST', `/api/leads/${l.id}/move`, { stageId: won.id });
      expect(r.statusCode, r.body).toBe(200);
      return l;
    };
    await winLead(a, { name: 'L1', company: 'Dupla', cnpj, valueCents: 1000 });
    await winLead(b, { name: 'L2', company: 'Dupla', cnpj, valueCents: 2000 });
    const solo = await winLead(a, { name: 'Solo', company: 'Solo ME', valueCents: 5000 });
    // Solo com proposta aceita também (o accept já cria o cliente)
    const pre = await call(t.app, s, 'GET', '/api/carteira/won-leads');
    expect(pre.statusCode).toBe(200);
    expect(pre.json().conflicts).toBe(1);
    const r1 = (await call(t.app, s, 'POST', '/api/carteira/won-leads', {})).json();
    expect(r1).toEqual({ customers: 1, purchases: 1, skipped: 2 });
    expect((await list(a)).map((x) => x.name)).toEqual(['Solo ME']);
    const r2 = (await call(t.app, s, 'POST', '/api/carteira/won-leads', { owners: { [cnpj]: b.userId } })).json();
    expect(r2).toEqual({ customers: 1, purchases: 2, skipped: 0 });
    const dupla = (await list(b))[0];
    expect(dupla).toMatchObject({ name: 'Dupla', purchases: 2, owner_id: b.userId });
    // os leads continuam existindo
    expect((await call(t.app, s, 'GET', `/api/leads/${solo.id}`)).statusCode).toBe(200);
    expect((await call(t.app, s, 'GET', '/api/carteira/won-leads')).json().groups).toEqual([]);
  });
});

describe('Carteira — automações e saúde', () => {
  it('worker: cria D-5 uma única vez, em risco e 60 dias; nada para sem dono ou 90+; nova compra limpa lembretes do ciclo antigo', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await addMember(t.app, s, 'seller');
    const mgr = await addMember(t.app, s, 'manager');
    const avencer = await newCustomer(a, { name: 'A vencer' });
    const risco = await newCustomer(a, { name: 'Em risco' });
    const d60 = await newCustomer(a, { name: 'Sessenta' });
    const inativo = await newCustomer(a, { name: 'Inativo' });
    const semDono = await newCustomer(mgr, { name: 'Sem dono', ownerId: null });
    await buy(a, avencer, 26, 1000, 'a');
    await buy(a, risco, 35, 1000, 'b');
    await buy(a, d60, 65, 1000, 'c');
    await buy(a, inativo, 95, 1000, 'd');
    await buy(mgr, semDono, 26, 1000, 'e');
    const r1 = await runCarteiraAutomations(t.deps);
    const r2 = await runCarteiraAutomations(t.deps);
    expect(r2.created).toBe(0);
    const keys = (await autoTasks(s.tenantId)).filter((x) => !x.auto_key.startsWith('cart:pos:')).map((x) => [x.customer_id, x.auto_key.split(':').at(-1)]);
    expect(keys.sort()).toEqual([[avencer, 'd5'], [risco, 'risco'], [d60, 'd60']].sort());
    expect(r1.created).toBe(3);
    // comprou de novo: o lembrete aberto do ciclo antigo some; o concluído fica
    await buy(a, avencer, 0, 1000, 'f');
    await buy(a, risco, 0, 1000, 'g');
    const riscoTask = (await call(t.app, a, 'GET', `/api/activities?customerId=${risco}`)).json()[0];
    expect((await call(t.app, a, 'POST', `/api/activities/${riscoTask.id}/complete`)).statusCode).toBe(200);
    const r3 = await runCarteiraAutomations(t.deps);
    expect(r3.removed).toBe(1);
    const left = (await autoTasks(s.tenantId)).filter((x) => !x.auto_key.startsWith('cart:pos:'));
    expect(left.map((x) => x.auto_key.split(':').at(-1)).sort()).toEqual(['d60', 'risco']);
  });

  it('saúde da carteira: taxa de recompra, sem próxima ação, alertas de 60 dias e risco; vendedor não acessa', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const a = await addMember(t.app, s, 'seller');
    const c1 = await newCustomer(a, { name: 'Recomprou' });
    const c2 = await newCustomer(a, { name: 'Atrasado' });
    const c3 = await newCustomer(a, { name: 'Sessenta' });
    const start = `${today().slice(0, 7)}-01`;
    await buy(a, c1, 0, 10000, 'x1'); // comprou este mês
    const before = addDays(start, -20);
    for (const [id, ref] of [[c1, 'o1'], [c2, 'o2']]) {
      const r = await call(t.app, a, 'POST', `/api/carteira/customers/${id}/purchases`, { purchasedOn: before, amountCents: 5000, reference: ref });
      expect(r.statusCode, r.body).toBe(201);
    }
    await buy(a, c3, 65, 5000, 'o3');
    await call(t.app, a, 'PATCH', `/api/carteira/customers/${c3}`, { delayReason: 'preco', delayNote: 'achou caro' });
    expect((await call(t.app, a, 'GET', '/api/carteira/health')).statusCode).toBe(403);
    const h = (await call(t.app, s, 'GET', '/api/carteira/health')).json();
    // os três já eram carteira ativa no início do mês (compra nos 90 dias anteriores); só um recomprou
    expect(h.totals.active).toBe(3);
    expect(h.totals.rebuyRate).toBeCloseTo(1 / 3);
    expect(h.totals.noAction).toBe(2); // Recomprou já tem o pós-venda agendado
    expect(h.totals.reasons).toEqual([{ reason: 'preco', label: 'Preço', n: 1 }]);
    expect(h.alerts.filter((x: any) => x.kind === 'd60').map((x: any) => x.name)).toEqual(['Sessenta']);
    expect(h.sellers).toHaveLength(1);
    expect(h.sellers[0]).toMatchObject({ ownerId: a.userId, total: 3, active: 3, rebought: 1 });
    // próxima ação agendada tira o cliente da lista "sem próxima ação"
    const act = await call(t.app, a, 'POST', '/api/activities', { customerId: c1, type: 'call', title: 'Ligar', dueAt: new Date(Date.now() + 86400000).toISOString() });
    expect(act.statusCode, act.body).toBe(201);
    const act2 = await call(t.app, a, 'POST', '/api/activities', { customerId: c2, type: 'call', title: 'Retomar', dueAt: new Date(Date.now() + 86400000).toISOString() });
    expect(act2.statusCode, act2.body).toBe(201);
    expect((await call(t.app, s, 'GET', '/api/carteira/health')).json().totals.noAction).toBe(1);
    expect((await detail(a, c1)).next_action_title).toBe('Ligar');
    // vendedor não cria tarefa em cliente de outro
    const b = await addMember(t.app, s, 'seller');
    expect((await call(t.app, b, 'POST', '/api/activities', { customerId: c1, type: 'call', title: 'x' })).statusCode).toBe(404);
  });
});
