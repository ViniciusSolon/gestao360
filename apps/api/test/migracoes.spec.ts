import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import pg from 'pg';
import { addMember, call, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { date, decimal, cents, bool } from '../src/lib/migracao.js';
import { todaySP } from '../src/lib/carteira.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); });

async function sql(text: string, values: unknown[] = []) {
  const c = new pg.Client({ connectionString: inject('dbUrls').owner });
  await c.connect();
  try { return (await c.query(text, values)).rows; } finally { await c.end(); }
}

type Row = Record<string, string | number | boolean | null>;
/** Importa as linhas (linha 2 em diante, como na planilha) em lotes e encerra. */
async function importar(s: Session, kind: string, rows: Row[], batch = 500) {
  const start = await call(t.app, s, 'POST', '/api/migrations', { kind, fileName: `${kind}.xlsx`, total: rows.length });
  expect(start.statusCode, start.body).toBe(201);
  const id = start.json().id as string;
  const results: { line: number; status: string; message?: string }[] = [];
  for (let i = 0; i < rows.length; i += batch) {
    const r = await call(t.app, s, 'POST', `/api/migrations/${id}/rows`, { start: i, rows: rows.slice(i, i + batch).map((values, j) => ({ line: i + j + 2, values })) });
    expect(r.statusCode, r.body).toBe(200);
    results.push(...r.json().results);
  }
  const done = (await call(t.app, s, 'POST', `/api/migrations/${id}/finish`)).json();
  return { id, done, results, by: (line: number) => results.find((x) => x.line === line)! };
}

describe('Conversão dos valores da planilha', () => {
  it('números no formato brasileiro e americano, datas e Sim/Não', () => {
    expect(['1.234,56', 'R$ 1.234,56', '1234,56', '1234.56', '1,234.56', 1234.56].map((v) => decimal(v, 'x'))).toEqual(Array(6).fill(1234.56));
    expect(decimal('1.234', 'x')).toBe(1234);
    expect(decimal('12.5', 'x')).toBe(12.5);
    expect(decimal(123.456, 'x')).toBe(123.456); // célula numérica não passa pela regra do milhar
    expect(decimal('', 'x')).toBeNull();
    expect(() => decimal('12,3,4', 'Valor')).toThrow(/Valor: número inválido/);
    expect(() => decimal('abc', 'Valor')).toThrow(/número inválido/);
    expect(cents('32,9', 'x')).toBe(3290);
    expect(() => cents('-5', 'Preço')).toThrow(/negativo/);
    expect(['15/12/2026', '15/12/26', '15-12-2026', '15.12.2026', '2026-12-15', '2026-12-15T00:00:00'].map((v) => date(v, 'x'))).toEqual(Array(6).fill('2026-12-15'));
    expect(() => date('31/02/2026', 'Vencimento')).toThrow(/Vencimento: data inválida/);
    expect(() => date('12/2026', 'Vencimento')).toThrow(/DD\/MM\/AAAA/);
    expect([bool('Sim', 'x', false), bool('não', 'x', true), bool('', 'x', true), bool('X', 'x', false)]).toEqual([true, false, true, true]);
    expect(() => bool('talvez', 'Ativo', true)).toThrow(/Ativo: use Sim ou Não/);
  });
});

describe('Migrações', () => {
  it('modelos e histórico: gerente para cima; outra empresa não vê', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const l = (await call(t.app, s, 'GET', '/api/migrations/layouts')).json();
    expect(l.maxRows).toBe(5000);
    expect(l.layouts.map((x: any) => x.kind)).toEqual(['clientes', 'produtos', 'financas', 'centros', 'categorias', 'inventario']);
    expect(l.layouts[0].columns[0]).toMatchObject({ key: 'name', label: 'Nome / Razão social', required: true });
    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'GET', '/api/migrations/layouts')).statusCode).toBe(403);
    expect((await call(t.app, vend, 'POST', '/api/migrations', { kind: 'clientes', fileName: 'a.csv', total: 1 })).statusCode).toBe(403);
    const { id } = await importar(s, 'centros', [{ name: 'Logística' }, { name: '' }]);
    const other = await signup(t.app, { planCode: 'pro' });
    expect((await call(t.app, other, 'GET', '/api/migrations')).json().items).toEqual([]);
    expect((await call(t.app, other, 'GET', `/api/migrations/${id}/errors`)).statusCode).toBe(404);
    expect((await call(t.app, other, 'POST', `/api/migrations/${id}/rows`, { start: 0, rows: [{ line: 2, values: { name: 'x' } }] })).statusCode).toBe(404);
    expect((await call(t.app, s, 'POST', '/api/migrations', { kind: 'clientes', fileName: 'a.csv', total: 5001 })).statusCode).toBe(400);
  });

  it('clientes: cadastra com endereço; CPF vai para observações; CNPJ repetido fica de fora; erros guardados para correção', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const vend = await addMember(t.app, s, 'seller');
    const vendEmail = (await sql('SELECT email FROM users WHERE id = $1', [vend.userId]))[0].email;
    const { done, by, id } = await importar(s, 'clientes', [
      { name: 'Mercado Bom Preço Ltda', cnpj: '11.222.333/0001-81', stateRegistration: 'isento', email: 'Compras@BomPreco.com.br', phone: '(21) 3333-4444',
        zip: '24430-000', street: 'Rua das Flores', number: 120, district: 'Centro', city: 'São Gonçalo', state: 'rj', seller: vendEmail.toUpperCase(), cycleDays: '15' },
      { name: 'João da Silva', cnpj: '529.982.247-25', notes: 'Cliente antigo' },
      { name: 'Repetido', cnpj: '11222333000181' },
      { name: 'CNPJ errado', cnpj: '11.222.333/0001-82' },
      { name: 'Vendedor errado', seller: 'ninguem@x.com' },
      { name: '', email: 'sem-nome@x.com' },
      { name: 'UF errada', state: 'XX' },
      { name: 'UF por extenso', state: 'são paulo' },
    ]);
    expect(done).toMatchObject({ status: 'done', total: 8, processed: 8, imported: 3, skipped: 1, failed: 4 });
    expect(by(4)).toEqual({ line: 4, status: 'skipped', message: 'Já cadastrado (mesmo CNPJ)' });
    expect(by(5).message).toMatch(/CNPJ inválido/);
    expect(by(6).message).toMatch(/Vendedor não encontrado/);
    expect(by(7).message).toBe('Nome / Razão social: obrigatório');
    const rows = await sql('SELECT * FROM customers WHERE tenant_id = $1 ORDER BY name', [s.tenantId]);
    expect(rows.map((r) => r.name)).toEqual(['João da Silva', 'Mercado Bom Preço Ltda', 'UF por extenso']);
    expect(rows[2].address_state).toBe('SP');
    expect(rows[1]).toMatchObject({ cnpj: '11222333000181', state_registration: 'ISENTO', email: 'compras@bompreco.com.br', address_zip: '24430000',
      address_number: '120', address_state: 'RJ', owner_id: vend.userId, cycle_days: 15 });
    expect(rows[0]).toMatchObject({ cnpj: null, notes: 'Cliente antigo\nCPF: 529.982.247-25' });
    // a planilha de correção traz os valores originais e o motivo
    const err = (await call(t.app, s, 'GET', `/api/migrations/${id}/errors`)).json();
    expect(err.rows.map((r: any) => [r.line, r.message])).toEqual([
      [5, 'CNPJ / CPF: CNPJ inválido (confira os dígitos)'], [6, 'Vendedor não encontrado entre os usuários ativos: ninguem@x.com'],
      [7, 'Nome / Razão social: obrigatório'], [8, 'UF inválida ("XX")'],
    ]);
    expect(err.rows[0].data).toEqual({ name: 'CNPJ errado', cnpj: '11.222.333/0001-82' });
    const hist = (await call(t.app, s, 'GET', '/api/migrations?kind=clientes')).json().items;
    expect(hist[0]).toMatchObject({ file_name: 'clientes.xlsx', imported: 3, skipped: 1, failed: 4, status: 'done' });
  });

  it('lotes: reenvio do mesmo lote não importa de novo; fora de ordem e importação encerrada são recusados', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const id = (await call(t.app, s, 'POST', '/api/migrations', { kind: 'centros', fileName: 'c.csv', total: 3 })).json().id;
    const lote = { start: 0, rows: [{ line: 2, values: { name: 'A' } }, { line: 3, values: { name: 'B' } }] };
    expect((await call(t.app, s, 'POST', `/api/migrations/${id}/rows`, lote)).json()).toMatchObject({ processed: 2, imported: 2, replay: false });
    expect((await call(t.app, s, 'POST', `/api/migrations/${id}/rows`, lote)).json()).toMatchObject({ processed: 2, imported: 2, replay: true });
    expect((await sql("SELECT count(*)::int AS n FROM fin_options WHERE kind = 'center' AND name IN ('A','B')"))[0].n).toBe(2);
    const fora = await call(t.app, s, 'POST', `/api/migrations/${id}/rows`, { start: 3, rows: [{ line: 5, values: { name: 'C' } }] });
    expect(fora.json().error).toBe('out_of_order');
    expect((await call(t.app, s, 'POST', `/api/migrations/${id}/rows`, { start: 2, rows: [{ line: 4, values: { name: 'C' } }, { line: 5, values: { name: 'D' } }] })).json().error).toBe('too_many_rows');
    await call(t.app, s, 'POST', `/api/migrations/${id}/finish`);
    expect((await call(t.app, s, 'POST', `/api/migrations/${id}/rows`, { start: 2, rows: [{ line: 4, values: { name: 'C' } }] })).json().error).toBe('import_closed');
    // o registro do que falhou só acrescenta
    await expect(t.db.withTenant(s.tenantId, (c) => c.query('DELETE FROM data_import_errors'), s.userId, 'owner')).rejects.toThrow(/permission/);
  });

  it('produtos: números brasileiros, categoria criada pelo nome, código repetido de fora, validação fiscal', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const { done, by } = await importar(s, 'produtos', [
      { sku: '1862', name: 'Caixa hortifruti preta 52 lts', price: 'R$ 1.032,90', cost: '20', unit: 'cx', ncm: '3924.90.00', origin: '2',
        barcode: 7891234567895, category: 'Caixas', productionType: 'Própria', icms: '18,5', grossWeight: '1,250', active: 'Sim' },
      { sku: '1917', name: 'Montagem', price: 150, productType: 'serviço', inventoriable: 'Sim', category: ' caixas ' },
      { sku: '1862', name: 'Repetido', price: 1 },
      { sku: 'X1', name: 'NCM curto', price: 1, ncm: '3924' },
      { sku: 'X2', name: 'Sem preço' },
      { sku: 'X3', name: 'Tipo estranho', price: 1, productType: 'Brinde' },
      { sku: 'X4', name: 'Inativo', price: '10', active: 'Não', ipi: '150' },
    ]);
    expect(done).toMatchObject({ imported: 2, skipped: 1, failed: 4 });
    expect(by(5).message).toBe('NCM: NCM tem 8 dígitos');
    expect(by(6).message).toBe('Preço de venda: obrigatório');
    expect(by(7).message).toBe('Tipo de produto: valor não reconhecido ("Brinde")');
    expect(by(8).message).toBe('IPI (%): percentual entre 0 e 100');
    const p = (await sql('SELECT p.*, c.name AS cat, pc.cost_cents FROM products p LEFT JOIN product_categories c ON c.id = p.category_id LEFT JOIN product_costs pc ON pc.product_id = p.id WHERE p.tenant_id = $1 ORDER BY p.sku', [s.tenantId]));
    expect(p.map((r) => [r.sku, Number(r.price_cents), r.unit, r.ncm, r.origin, r.barcode, r.cat, r.production_type, r.icms_bp, r.gross_weight_kg && Number(r.gross_weight_kg), r.inventoriable, r.cost_cents && Number(r.cost_cents)])).toEqual([
      ['1862', 103290, 'CX', '39249000', 2, '7891234567895', 'Caixas', 'own', 1850, 1.25, true, 2000],
      ['1917', 15000, 'UN', null, 0, null, 'Caixas', 'third', 0, null, false, null],
    ]);
    expect((await sql('SELECT count(*)::int AS n FROM product_categories WHERE tenant_id = $1', [s.tenantId]))[0].n).toBe(1);
  });

  it('finanças: receber e pagar com baixa; pessoa e opções criadas pelo nome; título repetido de fora; permissão do financeiro', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const today = todaySP();
    const br = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
    const { done, by } = await importar(s, 'financas', [
      { type: 'Receber', party: 'Mercado Bom Preço', partyDoc: '11.222.333/0001-81', description: 'Venda NF 1234', document: 'NF 1234',
        issueDate: '01/01/2026', dueDate: '15/01/2026', amount: '1.250,00', paidAmount: '1250', paidOn: '16/01/2026', account: 'Banco Inter', method: 'boleto', center: 'Comercial', category: 'Venda de produtos', installment: '1/2' },
      { type: 'Receber', party: 'Mercado Bom Preço', partyDoc: '11222333000181', description: 'Venda NF 1234', document: 'NF 1234',
        issueDate: '01/01/2026', dueDate: '15/02/2026', amount: '1250', installment: '2/2' },
      { type: 'pagar', party: 'Papelaria Central', description: 'Material de escritório', dueDate: br(today), amount: 300.5, paidAmount: '100', category: 'Material' },
      { type: 'Receber', party: 'Mercado Bom Preço', partyDoc: '11.222.333/0001-81', description: 'Venda NF 1234', document: 'NF 1234',
        dueDate: '15/01/2026', amount: '1250,00', installment: '1/2' },
      { type: 'Pagar', party: 'Papelaria Central', description: 'Futuro', dueDate: '10/01/2099', amount: '10', paidAmount: '10', paidOn: '01/01/2099' },
      { type: 'Pagar', party: 'X', description: 'Pago a mais', dueDate: '10/01/2026', amount: '10', paidAmount: '11' },
      { type: 'Transferência', party: 'X', description: 'x', dueDate: '10/01/2026', amount: '10' },
      { type: 'Pagar', party: 'X', description: 'Sem vencimento', amount: '10' },
    ]);
    expect(done).toMatchObject({ imported: 3, skipped: 1, failed: 4 });
    expect(by(5).message).toMatch(/^Já lançado/);
    expect(by(6).message).toBe('Data do pagamento no futuro');
    expect(by(7).message).toBe('Valor pago maior que o valor do título');
    expect(by(8).message).toBe('Tipo: valor não reconhecido ("Transferência")');
    expect(by(9).message).toBe('Vencimento: obrigatório');
    const rec = await sql(
      `SELECT r.*, c.name AS cname, a.name AS acc, m.name AS meth, ce.name AS cen, ca.name AS cat FROM receivables r JOIN customers c ON c.id = r.customer_id
        LEFT JOIN fin_options a ON a.id = r.account_id LEFT JOIN fin_options m ON m.id = r.method_id LEFT JOIN fin_options ce ON ce.id = r.center_id
        LEFT JOIN fin_options ca ON ca.id = r.category_id WHERE r.tenant_id = $1 ORDER BY r.number`, [s.tenantId]);
    expect(rec.map((r) => [r.cname, r.number, r.installments, Number(r.amount_cents), Number(r.paid_cents), r.status, r.acc, r.meth, r.cen, r.cat])).toEqual([
      ['Mercado Bom Preço', 1, 2, 125000, 125000, 'paid', 'Banco Inter', 'Boleto', 'Comercial', 'Venda de produtos'],
      ['Mercado Bom Preço', 2, 2, 125000, 0, 'open', null, null, null, null],
    ]);
    expect((await sql('SELECT count(*)::int AS n FROM customers WHERE tenant_id = $1', [s.tenantId]))[0].n).toBe(1);
    // forma "boleto" usou a opção existente; conta nova foi criada (e a lista padrão continua lá)
    expect((await sql("SELECT count(*)::int AS n FROM fin_options WHERE tenant_id = $1 AND kind = 'method' AND lower(name) = 'boleto'", [s.tenantId]))[0].n).toBe(1);
    expect((await sql("SELECT name FROM fin_options WHERE tenant_id = $1 AND kind = 'account' ORDER BY name", [s.tenantId])).map((r) => r.name)).toEqual(['Banco Inter', 'Caixa', 'Conta corrente']);
    const pay = (await sql('SELECT p.*, s.name AS sname FROM payables p JOIN suppliers s ON s.id = p.supplier_id WHERE p.tenant_id = $1', [s.tenantId]))[0];
    expect(pay).toMatchObject({ sname: 'Papelaria Central', status: 'open' });
    expect([Number(pay.amount_cents), Number(pay.paid_cents), pay.paid_on.toISOString().slice(0, 10)]).toEqual([30050, 10000, today]);
    expect((await sql('SELECT count(*)::int AS n FROM payable_payments WHERE tenant_id = $1', [s.tenantId]))[0].n).toBe(1);

    // gerente sem perfil de financeiro não importa finanças (mas importa o resto)
    const ger = await addMember(t.app, s, 'manager');
    expect((await call(t.app, ger, 'POST', '/api/migrations', { kind: 'financas', fileName: 'f.xlsx', total: 1 })).statusCode).toBe(403);
    expect((await call(t.app, ger, 'POST', '/api/migrations', { kind: 'centros', fileName: 'c.xlsx', total: 1 })).statusCode).toBe(201);
  });

  it('centros e categorias: nome repetido de fora, desativado entra desativado', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    const c1 = await importar(s, 'centros', [{ name: 'Logística' }, { name: 'comercial' }, { name: 'Antigo', active: 'Não' }]);
    expect(c1.done).toMatchObject({ imported: 2, skipped: 1 }); // "Comercial" já vem na lista padrão
    expect((await sql("SELECT active FROM fin_options WHERE tenant_id = $1 AND name = 'Antigo'", [s.tenantId]))[0].active).toBe(false);
    const c2 = await importar(s, 'categorias', [
      { name: 'Caixas', type: 'Produto' }, { name: 'Consultoria', type: 'Receita' }, { name: 'Frete', type: 'despesa', active: 'não' },
      { name: 'caixas', type: 'produto' }, { name: 'Aluguel', type: 'Despesa' }, { name: 'X', type: 'Outro' },
    ]);
    expect(c2.done).toMatchObject({ imported: 3, skipped: 2, failed: 1 });
    expect(c2.by(7).message).toBe('Tipo: valor não reconhecido ("Outro")');
    expect((await sql("SELECT kind, active FROM fin_options WHERE tenant_id = $1 AND name IN ('Consultoria', 'Frete') ORDER BY name", [s.tenantId]))).toEqual([
      { kind: 'category_in', active: true }, { kind: 'category_out', active: false },
    ]);
  });

  it('inventário: ajusta ao saldo contado por local; igual fica de fora; produto e local conferidos', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await importar(s, 'produtos', [{ sku: 'A1', name: 'Produto A', price: 10 }, { sku: 'S1', name: 'Serviço', price: 10, productType: 'Serviço' }]);
    const loc = (await call(t.app, s, 'POST', '/api/stock/locations', { code: 'SC', name: 'Filial' })).json();
    const { done, by } = await importar(s, 'inventario', [
      { sku: 'A1', quantity: '12,5' },
      { sku: 'a1', location: 'sc', quantity: 3 },
      { sku: 'A1', quantity: '12.5' },
      { sku: 'ZZ', quantity: 1 },
      { sku: 'S1', quantity: 1 },
      { sku: 'A1', location: 'XX', quantity: 1 },
      { sku: 'A1', quantity: '-1' },
    ]);
    expect(done).toMatchObject({ imported: 2, skipped: 1, failed: 4 });
    expect(by(4)).toMatchObject({ status: 'skipped', message: 'O saldo já era este' });
    expect(by(5).message).toMatch(/Produto não encontrado: ZZ/);
    expect(by(6).message).toMatch(/não controla estoque/);
    expect(by(7).message).toMatch(/Local de estoque não encontrado: XX/);
    const list = (await call(t.app, s, 'GET', '/api/gestao/products?sort=code')).json();
    const a = list.rows.find((r: any) => r.sku === 'A1');
    const est = list.locations.find((l: any) => l.is_default).id;
    expect([a.balances[est], a.balances[loc.id], a.total_stock]).toEqual([12.5, 3, 15.5]);
    // segunda contagem lança só a diferença
    await importar(s, 'inventario', [{ sku: 'A1', quantity: 10, note: 'Contagem de dezembro' }]);
    const h = (await call(t.app, s, 'GET', `/api/gestao/products/${a.id}/movements`)).json().rows;
    expect(h[0]).toMatchObject({ kind: 'adjust', quantity: -2.5, balance_after: 10, note: 'Contagem de dezembro' });
  });

  it('backup: exporta no mesmo modelo e a planilha volta para outra empresa igual', async () => {
    const s = await signup(t.app, { planCode: 'pro' });
    await importar(s, 'clientes', [{ name: 'Cliente A', cnpj: '11.222.333/0001-81', city: 'Niterói', state: 'RJ' }]);
    await importar(s, 'produtos', [{ sku: 'P1', name: 'Produto 1', price: '1.234,5', cost: '10', ncm: '39249000', category: 'Caixas', grossWeight: '1,5' }]);
    await importar(s, 'inventario', [{ sku: 'P1', quantity: '7,25' }]);
    await importar(s, 'financas', [{ type: 'Pagar', party: 'Fornecedor X', description: 'Conta', dueDate: '10/01/2026', amount: '99,90', paidAmount: '99,9', paidOn: '10/01/2026' }]);
    const exp = async (sess: Session, kind: string) => (await call(t.app, sess, 'GET', `/api/migrations/export/${kind}`)).json().rows;
    const prods = await exp(s, 'produtos');
    expect(prods[0]).toMatchObject({ sku: 'P1', price: '1.234,50', cost: '10,00', ncm: '39249000', category: 'Caixas', grossWeight: '1,5', productType: 'Normal', active: 'Sim' });
    expect(await exp(s, 'inventario')).toEqual([{ sku: 'P1', name: 'Produto 1', location: 'EST', quantity: '7,25', note: '' }]);
    const fin = await exp(s, 'financas');
    expect(fin[0]).toMatchObject({ type: 'Pagar', party: 'Fornecedor X', dueDate: '10/01/2026', amount: '99,90', paidAmount: '99,90', paidOn: '10/01/2026', installment: '1/1' });

    const o = await signup(t.app, { planCode: 'pro' });
    for (const kind of ['clientes', 'produtos', 'inventario', 'financas']) {
      const rows = await exp(s, kind);
      const r = await importar(o, kind, rows);
      expect(r.done, kind).toMatchObject({ imported: rows.length, failed: 0 });
    }
    for (const kind of ['clientes', 'produtos', 'inventario', 'financas']) expect(await exp(o, kind), kind).toEqual(await exp(s, kind));
    const vend = await addMember(t.app, s, 'seller');
    expect((await call(t.app, vend, 'GET', '/api/migrations/export/clientes')).statusCode).toBe(403);
  });
});
