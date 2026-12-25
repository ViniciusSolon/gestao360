import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ORIGIN, addMember, call, cookieOf, createLead, createProduct, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';

/** Financeiro › Receitas e Despesas (migration 057): títulos, opções personalizáveis e permissões. */
let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

const options = async (s: Session) => {
  const r = await call(t.app, s, 'GET', '/api/finance/options');
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { canManage: boolean; items: { id: string; kind: string; name: string; active: boolean }[] };
};
const opt = (o: Awaited<ReturnType<typeof options>>, kind: string, name: string) => o.items.find((x) => x.kind === kind && x.name === name)!;
const customer = async (s: Session, name = 'Mercado Bom Preço') => {
  const r = await call(t.app, s, 'POST', '/api/carteira/customers', { name });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string };
};
const supplier = async (s: Session, name = 'Papelaria Central', cnpj: string | null = null) => {
  const r = await call(t.app, s, 'POST', '/api/suppliers', { name, cnpj });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string };
};
const base = (partyId: string, extra: Record<string, unknown> = {}) => ({
  partyId, description: 'Serviço de manutenção', issueDate: '2026-12-01', dueDate: '2027-01-10', subtotalCents: 100_00, ...extra,
});
const create = async (s: Session, kind: 'receitas' | 'despesas', body: Record<string, unknown>) => {
  const r = await call(t.app, s, 'POST', `/api/finance/${kind}`, body);
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as any[];
};
const list = async (s: Session, kind: 'receitas' | 'despesas', qs = '') => {
  const r = await call(t.app, s, 'GET', `/api/finance/${kind}${qs}`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json();
};

/** Usuário com um perfil próprio da empresa (ex.: "Financeiro"), já logado. */
async function userWithProfile(owner: Session, profileName: string, role: 'manager' | 'admin' | 'seller') {
  const prof = (await call(t.app, owner, 'POST', '/api/profiles', { name: profileName, role })).json();
  const email = `${randomUUID().slice(0, 8)}@exemplo.com`;
  const r = await call(t.app, owner, 'POST', '/api/users', { email, name: profileName, profileId: prof.id });
  expect(r.statusCode, r.body).toBe(201);
  const token = new URL(r.json().url).searchParams.get('token')!;
  const acc = await t.app.inject({ method: 'POST', url: '/api/auth/accept-invite', headers: { origin: ORIGIN }, payload: { token, password: 'senha-forte-123' } });
  expect(acc.statusCode, acc.body).toBe(201);
  const me = await t.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: cookieOf(acc) } });
  return { profileId: prof.id as string, session: { cookie: cookieOf(acc), tenantId: owner.tenantId, userId: me.json().user.id } as Session };
}

describe('Opções personalizáveis dos títulos', () => {
  it('empresa começa com listas prontas; gerente cadastra, renomeia e desativa; vendedor não', async () => {
    const s = await signup(t.app);
    const o = await options(s);
    expect(o.canManage).toBe(true);
    for (const kind of ['account', 'method', 'center', 'category_in', 'category_out']) expect(o.items.some((x) => x.kind === kind)).toBe(true);
    expect(opt(o, 'method', 'Pix')).toBeTruthy();
    // abrir de novo não duplica as listas
    expect((await options(s)).items.length).toBe(o.items.length);

    const ger = await addMember(t.app, s, 'manager');
    const novo = await call(t.app, ger, 'POST', '/api/finance/options', { kind: 'account', name: 'Banco do Brasil' });
    expect(novo.statusCode, novo.body).toBe(201);
    expect((await call(t.app, ger, 'POST', '/api/finance/options', { kind: 'account', name: ' banco do brasil ' })).statusCode).toBe(409);
    // mesmo nome em outra lista pode
    expect((await call(t.app, ger, 'POST', '/api/finance/options', { kind: 'center', name: 'Banco do Brasil' })).statusCode).toBe(201);
    const ren = await call(t.app, ger, 'PATCH', `/api/finance/options/${novo.json().id}`, { name: 'BB Empresas' });
    expect(ren.json()).toMatchObject({ name: 'BB Empresas', active: true });
    expect((await call(t.app, ger, 'PATCH', `/api/finance/options/${novo.json().id}`, { active: false })).json().active).toBe(false);

    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'POST', '/api/finance/options', { kind: 'account', name: 'X' })).statusCode).toBe(403);
    expect((await call(t.app, vend, 'GET', '/api/finance/options')).statusCode).toBe(403);
    // e o banco recusa mesmo se o vendedor tentar gravar direto
    await expect(t.db.withAuth({ tenantId: s.tenantId, userId: vend.userId, role: 'seller' } as any,
      (c) => c.query("INSERT INTO fin_options (tenant_id, kind, name) VALUES ($1, 'account', 'Y')", [s.tenantId]))).rejects.toThrow(/row-level security/);
  });
});

describe('Receitas', () => {
  it('receita avulsa parcelada: divide o valor, vence mês a mês e aparece com conta, forma, centro e categoria', async () => {
    const s = await signup(t.app);
    const o = await options(s);
    const cli = await customer(s);
    const rows = await create(s, 'receitas', base(cli.id, {
      subtotalCents: 1000_00, deductionsCents: 50_00, additionsCents: 10_01, plan: 'installments', count: 3,
      accountId: opt(o, 'account', 'Caixa').id, methodId: opt(o, 'method', 'Boleto').id,
      centerId: opt(o, 'center', 'Comercial').id, categoryId: opt(o, 'category_in', 'Prestação de serviços').id,
      sellerId: s.userId, document: 'NF 123', notes: 'Contrato anual',
    }));
    expect(rows.map((r) => [r.number, r.installments, r.due_date])).toEqual([[1, 3, '2027-01-10'], [2, 3, '2027-02-10'], [3, 3, '2027-03-10']]);
    expect(rows.reduce((a, r) => a + r.amount_cents, 0)).toBe(1000_00 - 50_00 + 10_01);
    for (const r of rows) expect(r.amount_cents).toBe(r.subtotal_cents - r.deductions_cents + r.additions_cents);
    expect(rows[0]).toMatchObject({ party_name: 'Mercado Bom Preço', account_name: 'Caixa', method_name: 'Boleto', center_name: 'Comercial',
      category_name: 'Prestação de serviços', document: 'NF 123', situation: 'open', plan: 'installments' });
    expect(new Set(rows.map((r) => r.group_id)).size).toBe(1);

    const d = (await call(t.app, s, 'GET', `/api/finance/receitas/${rows[1].id}`)).json();
    expect(d.group.map((g: any) => g.number)).toEqual([1, 2, 3]);

    // categoria de despesa não serve para receita; opção desativada não entra em título novo
    expect((await call(t.app, s, 'POST', '/api/finance/receitas', base(cli.id, { categoryId: opt(o, 'category_out', 'Aluguel').id }))).json().error).toBe('invalid_option');
    await call(t.app, s, 'PATCH', `/api/finance/options/${opt(o, 'method', 'Pix').id}`, { active: false });
    expect((await call(t.app, s, 'POST', '/api/finance/receitas', base(cli.id, { methodId: opt(o, 'method', 'Pix').id }))).json().error).toBe('inactive_option');
    // deduções maiores que o subtotal e vencimento antes do lançamento
    expect((await call(t.app, s, 'POST', '/api/finance/receitas', base(cli.id, { deductionsCents: 200_00 }))).json().error).toBe('invalid_total');
    expect((await call(t.app, s, 'POST', '/api/finance/receitas', base(cli.id, { dueDate: '2026-11-01' }))).json().error).toBe('invalid_due');
  });

  it('lista filtra por situação, busca e opção; baixa parcial e total; cancelamento; valor não muda depois de pagamento', async () => {
    const s = await signup(t.app);
    const o = await options(s);
    const cli = await customer(s);
    const [venc] = await create(s, 'receitas', base(cli.id, { description: 'Mensalidade antiga', issueDate: '2026-01-01', dueDate: '2026-01-10' }));
    const [aberta] = await create(s, 'receitas', base(cli.id, { description: 'Projeto novo', dueDate: '2099-01-10', methodId: opt(o, 'method', 'Pix').id }));

    expect((await list(s, 'receitas', '?situations=overdue')).rows.map((r: any) => r.id)).toEqual([venc.id]);
    expect((await list(s, 'receitas', '?situations=open,overdue')).rows.length).toBe(2);
    expect((await list(s, 'receitas', '?q=projeto')).rows.map((r: any) => r.id)).toEqual([aberta.id]);
    expect((await list(s, 'receitas', `?methodId=${opt(o, 'method', 'Pix').id}`)).rows.map((r: any) => r.id)).toEqual([aberta.id]);
    const totals = (await list(s, 'receitas')).totals;
    expect(totals).toMatchObject({ open_cents: 100_00, overdue_cents: 100_00, overdue_count: 1 });

    // editar antes de pagar: muda valor e dados
    const ed = await call(t.app, s, 'PATCH', `/api/finance/receitas/${aberta.id}`, { subtotalCents: 150_00, additionsCents: 5_00, description: 'Projeto novo (revisado)' });
    expect(ed.statusCode, ed.body).toBe(200);
    expect(ed.json()).toMatchObject({ amount_cents: 155_00, description: 'Projeto novo (revisado)' });

    // baixa parcial: valor não muda mais; descrição ainda muda
    expect((await call(t.app, s, 'POST', `/api/finance/receitas/${aberta.id}/payments`, { amountCents: 55_00 })).statusCode).toBe(201);
    expect((await call(t.app, s, 'PATCH', `/api/finance/receitas/${aberta.id}`, { subtotalCents: 10_00 })).statusCode).toBe(409);
    const r9 = await call(t.app, s, 'PATCH', `/api/finance/receitas/${aberta.id}`, { document: 'Recibo 9' });
    expect(r9.statusCode, r9.body).toBe(200);
    // mudar um campo não apaga os outros (forma de pagamento, acréscimos, descrição)
    expect(r9.json()).toMatchObject({ document: 'Recibo 9', method_name: 'Pix', additions_cents: 5_00, amount_cents: 155_00, description: 'Projeto novo (revisado)' });
    // null limpa
    expect((await call(t.app, s, 'PATCH', `/api/finance/receitas/${aberta.id}`, { methodId: null })).json().method_id).toBeNull();
    expect((await call(t.app, s, 'POST', `/api/finance/receitas/${aberta.id}/payments`, { amountCents: 100_01 })).json().error).toBe('invalid_amount');
    const quit = await call(t.app, s, 'POST', `/api/finance/receitas/${aberta.id}/payments`, { amountCents: 100_00 });
    expect(quit.json()).toMatchObject({ status: 'paid', paid_cents: 155_00 });
    const det = (await call(t.app, s, 'GET', `/api/finance/receitas/${aberta.id}`)).json();
    expect(det.payments.map((p: any) => p.amount_cents)).toEqual([55_00, 100_00]);
    expect((await call(t.app, s, 'PATCH', `/api/finance/receitas/${aberta.id}`, { document: 'X' })).statusCode).toBe(409);

    expect((await call(t.app, s, 'POST', `/api/finance/receitas/${venc.id}/cancel`)).statusCode).toBe(200);
    expect((await list(s, 'receitas', '?situations=canceled')).rows.map((r: any) => r.id)).toEqual([venc.id]);

    // o app não grava pagamento direto na tabela
    await expect(t.db.withAuth({ tenantId: s.tenantId, userId: s.userId, role: 'owner' } as any,
      (c) => c.query('UPDATE receivables SET paid_cents = amount_cents WHERE id = $1', [venc.id]))).rejects.toThrow(/permission denied/);
  });

  it('parcela gerada do pedido aparece em Receitas com o nº do pedido e não muda de valor nem de cliente', async () => {
    const s = await signup(t.app);
    const lead = await createLead(t.app, s, { name: 'Atacado Norte' });
    const prod = await createProduct(t.app, s);
    const p = (await call(t.app, s, 'POST', '/api/proposals', { leadId: lead.id, items: [{ productId: prod.id, quantity: 1 }] }, { 'idempotency-key': randomUUID() })).json();
    await call(t.app, s, 'POST', `/api/proposals/${p.id}/send`);
    await call(t.app, s, 'POST', `/api/proposals/${p.id}/accept`);
    const order = (await call(t.app, s, 'GET', '/api/orders')).json()[0];
    expect((await call(t.app, s, 'POST', `/api/orders/${order.id}/receivables`, { condition: '30/60' })).statusCode).toBe(201);
    const rows = (await list(s, 'receitas')).rows;
    expect(rows.map((r: any) => [r.description, r.order_number])).toEqual([[`Pedido nº ${p.number}`, p.number], [`Pedido nº ${p.number}`, p.number]]);
    expect((await call(t.app, s, 'PATCH', `/api/finance/receitas/${rows[0].id}`, { subtotalCents: 1 })).json().error).toBe('order_amount');
    const other = await customer(s, 'Outro cliente');
    expect((await call(t.app, s, 'PATCH', `/api/finance/receitas/${rows[0].id}`, { partyId: other.id })).json().error).toBe('order_party');
    // dados de classificação podem ser completados
    const o = await options(s);
    const bo = await call(t.app, s, 'PATCH', `/api/finance/receitas/${rows[0].id}`, { methodId: opt(o, 'method', 'Boleto').id });
    expect(bo.statusCode, bo.body).toBe(200);
    expect(bo.json().method_name).toBe('Boleto');
    // a ficha do cliente continua vendo as parcelas, e também a receita avulsa
    await create(s, 'receitas', base(order.customer_id ?? rows[0].party_id));
    expect((await call(t.app, s, 'GET', `/api/receivables?customerId=${rows[0].party_id}`)).json().rows.length).toBe(3);
  });
});

describe('Despesas', () => {
  it('fornecedor cadastrado na hora; recorrente repete o valor por mês; agendar pagamento; baixa e filtros', async () => {
    const s = await signup(t.app);
    const o = await options(s);
    const sup = await supplier(s, 'Imobiliária Lar', '11.222.333/0001-81');
    expect((await call(t.app, s, 'POST', '/api/suppliers', { name: 'Outra', cnpj: '11222333000181' })).statusCode).toBe(409);
    expect((await call(t.app, s, 'POST', '/api/suppliers', { name: 'Inválido', cnpj: '11.222.333/0001-00' })).statusCode).toBe(400);
    expect((await call(t.app, s, 'GET', '/api/finance/despesas/parties?q=lar')).json().map((x: any) => x.name)).toEqual(['Imobiliária Lar']);
    expect((await call(t.app, s, 'GET', '/api/finance/despesas/parties?q=11222')).json().length).toBe(1);

    const rows = await create(s, 'despesas', base(sup.id, {
      description: 'Aluguel do galpão', subtotalCents: 3500_00, plan: 'monthly', count: 12, scheduled: true,
      categoryId: opt(o, 'category_out', 'Aluguel').id, centerId: opt(o, 'center', 'Administrativo').id,
    }));
    expect(rows.length).toBe(12);
    expect(rows.every((r) => r.amount_cents === 3500_00 && r.scheduled === true && r.category_name === 'Aluguel')).toBe(true);
    expect(rows[11].due_date).toBe('2027-12-10');
    // receita não aceita fornecedor como cliente
    expect((await call(t.app, s, 'POST', '/api/finance/receitas', base(sup.id))).json().error).toBe('invalid_party');

    expect((await call(t.app, s, 'POST', `/api/finance/despesas/${rows[0].id}/payments`, { amountCents: 3500_00, paidOn: '2026-12-20' })).json().status).toBe('paid');
    expect((await list(s, 'despesas', '?situations=paid')).rows.map((r: any) => r.id)).toEqual([rows[0].id]);
    expect((await list(s, 'despesas', `?categoryId=${opt(o, 'category_out', 'Aluguel').id}&to=2027-03-31`)).rows.length).toBe(3);
    expect((await call(t.app, s, 'PATCH', `/api/finance/despesas/${rows[1].id}`, { scheduled: false })).json().scheduled).toBe(false);
    // editar outro campo não desmarca o agendamento nem tira a categoria
    const ed = (await call(t.app, s, 'PATCH', `/api/finance/despesas/${rows[2].id}`, { notes: 'Reajuste em março' })).json();
    expect(ed).toMatchObject({ scheduled: true, category_name: 'Aluguel', notes: 'Reajuste em março' });
  });

  it('vendedor não vê despesas nem fornecedores; gerente sem cargo do financeiro vê mas não lança; perfil do financeiro lança', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const sup = await supplier(s);
    const [d] = await create(s, 'despesas', base(sup.id));

    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'GET', '/api/finance/despesas')).statusCode).toBe(403);
    const asSeller = (sql: string) => t.db.withAuth({ tenantId: s.tenantId, userId: vend.userId, role: 'seller' } as any, async (c) => (await c.query(sql)).rows);
    expect(await asSeller('SELECT id FROM payables')).toEqual([]);
    expect(await asSeller('SELECT id FROM suppliers')).toEqual([]);

    const ger = await userWithProfile(s, 'Gerente comercial', 'manager');
    expect((await list(ger.session, 'despesas')).canEdit).toBe(false);
    expect((await call(t.app, ger.session, 'POST', '/api/finance/despesas', base(sup.id))).statusCode).toBe(403);
    expect((await call(t.app, ger.session, 'PATCH', `/api/finance/despesas/${d.id}`, { description: 'x' })).statusCode).toBe(403);
    expect((await call(t.app, ger.session, 'POST', `/api/finance/despesas/${d.id}/payments`, { amountCents: 1 })).statusCode).toBe(403);
    // o banco também recusa: inserir e alterar despesa direto, sem ser do financeiro
    await expect(t.db.withAuth({ tenantId: s.tenantId, userId: ger.session.userId, role: 'manager' } as any,
      (c) => c.query('UPDATE payables SET description = $2 WHERE id = $1', [d.id, 'y']))).rejects.toThrow(/sem permissão/);

    const fin = await userWithProfile(s, 'Financeiro', 'manager');
    expect((await call(t.app, s, 'PUT', '/api/access/credit-approvers', { profileIds: [fin.profileId] })).statusCode).toBe(200);
    expect((await list(fin.session, 'despesas')).canEdit).toBe(true);
    await create(fin.session, 'despesas', base(sup.id, { description: 'Material de escritório' }));

    // administrador pode tudo no financeiro, mesmo sem o perfil liberado em Gestão de acesso
    const adm = await userWithProfile(s, 'Administrativo', 'admin');
    expect((await list(adm.session, 'despesas')).canEdit).toBe(true);
    expect((await list(adm.session, 'receitas')).canEdit).toBe(true);
    const [dAdm] = await create(adm.session, 'despesas', base(sup.id, { description: 'Lançada pelo administrador' }));
    expect((await call(t.app, adm.session, 'PATCH', `/api/finance/despesas/${dAdm.id}`, { notes: 'ok' })).statusCode).toBe(200);
    expect((await call(t.app, adm.session, 'POST', `/api/finance/despesas/${dAdm.id}/payments`, { amountCents: 100 })).statusCode).toBe(201);
    const cliAdm = await customer(adm.session, 'Cliente do administrador');
    await create(adm.session, 'receitas', base(cliAdm.id, { description: 'Receita do administrador' }));
  });

  it('uma empresa não vê nem usa títulos, fornecedores e opções de outra', async () => {
    const a = await signup(t.app);
    const b = await signup(t.app);
    const supA = await supplier(a);
    const [dA] = await create(a, 'despesas', base(supA.id));
    const optA = (await options(a)).items[0];
    await options(b);
    expect((await list(b, 'despesas')).rows).toEqual([]);
    expect((await call(t.app, b, 'GET', `/api/finance/despesas/${dA.id}`)).statusCode).toBe(404);
    expect((await call(t.app, b, 'POST', '/api/finance/despesas', base(supA.id))).json().error).toBe('invalid_party');
    const supB = await supplier(b);
    expect((await call(t.app, b, 'POST', '/api/finance/despesas', base(supB.id, { accountId: optA.id }))).json().error).toBe('invalid_option');
    expect((await call(t.app, b, 'PATCH', `/api/finance/options/${optA.id}`, { name: 'Invadido' })).statusCode).toBe(404);
  });
});
