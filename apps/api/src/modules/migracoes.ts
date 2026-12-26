/**
 * Lever Gestão › Migrações (migration 062): importa planilhas no modelo Lever e faz backup.
 *
 * A tela lê o .xlsx/.csv, reconhece as colunas pelo nome (LAYOUTS) e manda as linhas em lotes.
 * Cada linha é gravada num SAVEPOINT próprio: a que falha não derruba as outras e fica guardada
 * com o motivo, para a planilha de correção. Um lote só é aceito começando em `processed`
 * (reenvio do mesmo lote devolve o estado sem importar de novo).
 *
 * As regras são as dos cadastros: CNPJ e código de produto únicos, opções do financeiro por
 * nome (criadas se faltarem), baixa pela função do banco, estoque por ajuste (livro de movimentos).
 * Importar e ver importações: gerente para cima; Finanças: também quem pode lançar títulos.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../deps.js';
import type { Client } from '../db/db.js';
import { authOf, type TenantAuth } from '../auth/guards.js';
import { conflict, forbidden, notFound, unprocessable } from '../lib/errors.js';
import { audit } from '../lib/limits.js';
import { todaySP } from '../lib/carteira.js';
import { isValidCnpj, normalizeCnpj } from '../lib/cnpj.js';
import {
  IMPORT_KINDS, LAYOUTS, MAX_ROWS, RowError, RowSkip, bool, cents, choice, date, decimal, fmtBp, fmtDate, fmtMoney, fmtNum,
  layoutOf, norm, percentBp, required, text, type Cell, type ImportKind,
} from '../lib/migracao.js';
import { guard, params } from './common.js';
import { canSetCredit } from './credit.js';
import { seedOptions } from './finance.js';
import { PRODUCT_COLS, productCreateBody, saveCost } from './gestao-products.js';
import { MAX_QTY, balancesOf, defaultLocation, listLocations, round3, type StockLocation } from './stock.js';

type Values = Record<string, Cell>;

const UFS = new Set('AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' '));
/** Nome do estado por extenso (como vem de outros sistemas) → sigla. */
const UF_NAMES: Record<string, string> = {
  acre: 'AC', alagoas: 'AL', amapa: 'AP', amazonas: 'AM', bahia: 'BA', ceara: 'CE', 'distrito federal': 'DF', 'espirito santo': 'ES',
  goias: 'GO', maranhao: 'MA', 'mato grosso': 'MT', 'mato grosso do sul': 'MS', 'minas gerais': 'MG', para: 'PA', paraiba: 'PB',
  parana: 'PR', pernambuco: 'PE', piaui: 'PI', 'rio de janeiro': 'RJ', 'rio grande do norte': 'RN', 'rio grande do sul': 'RS',
  rondonia: 'RO', roraima: 'RR', 'santa catarina': 'SC', 'sao paulo': 'SP', sergipe: 'SE', tocantins: 'TO',
};

function validCpf(d: string): boolean {
  if (!/^\d{11}$/.test(d) || /^(\d)\1{10}$/.test(d)) return false;
  const dv = (n: number) => {
    let s = 0;
    for (let i = 0; i < n; i++) s += Number(d[i]) * (n + 1 - i);
    const r = (s * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return dv(9) === Number(d[9]) && dv(10) === Number(d[10]);
}

/** CNPJ (14, também alfanumérico) ou CPF (11). */
function personDoc(v: Cell, label: string): { cnpj: string | null; cpf: string | null } {
  const s = text(v, label, 30);
  if (!s) return { cnpj: null, cpf: null };
  const raw = s.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
  if (/^\d{11}$/.test(raw)) {
    if (!validCpf(raw)) throw new RowError(`${label}: CPF inválido (confira os dígitos)`);
    return { cnpj: null, cpf: raw };
  }
  const n = normalizeCnpj(s);
  if (!isValidCnpj(n)) throw new RowError(`${label}: CNPJ inválido (confira os dígitos)`);
  return { cnpj: n, cpf: null };
}
const fmtCpf = (d: string) => d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');

/** Caches de uma importação (dentro da transação do lote). */
interface Ctx {
  a: TenantAuth;
  today: string;
  users?: Map<string, string>;
  prodCats?: Map<string, string>;
  finOpts?: Map<string, { id: string }>;
  locations?: StockLocation[];
}

async function usersByEmail(c: Client, ctx: Ctx) {
  if (!ctx.users) {
    const rows = (await c.query('SELECT id, lower(email) AS email FROM users WHERE active')).rows as { id: string; email: string }[];
    ctx.users = new Map(rows.map((u) => [u.email, u.id]));
  }
  return ctx.users;
}

async function productCategory(c: Client, ctx: Ctx, name: string): Promise<string> {
  if (!ctx.prodCats) {
    const rows = (await c.query('SELECT id, name FROM product_categories')).rows as { id: string; name: string }[];
    ctx.prodCats = new Map(rows.map((r) => [norm(r.name), r.id]));
  }
  const k = norm(name);
  const hit = ctx.prodCats.get(k);
  if (hit) return hit;
  const id = (await c.query('INSERT INTO product_categories (tenant_id, name) VALUES ($1, $2) RETURNING id', [ctx.a.tenantId, name])).rows[0].id;
  ctx.prodCats.set(k, id);
  return id;
}

type FinKind = 'account' | 'method' | 'center' | 'category_in' | 'category_out';
async function finOption(c: Client, ctx: Ctx, kind: FinKind, name: string, create = true): Promise<string | null> {
  if (!ctx.finOpts) {
    await seedOptions(c, ctx.a.tenantId);
    const rows = (await c.query('SELECT id, kind, name FROM fin_options')).rows as { id: string; kind: string; name: string }[];
    ctx.finOpts = new Map(rows.map((r) => [`${r.kind}:${norm(r.name)}`, { id: r.id }]));
  }
  const k = `${kind}:${norm(name)}`;
  const hit = ctx.finOpts.get(k);
  if (hit) return hit.id;
  if (!create) return null;
  const id = (await c.query('INSERT INTO fin_options (tenant_id, kind, name) VALUES ($1, $2, $3) RETURNING id', [ctx.a.tenantId, kind, name])).rows[0].id;
  ctx.finOpts.set(k, { id });
  return id;
}

async function customerEvent(c: Client, a: TenantAuth, customerId: string) {
  await c.query('INSERT INTO customer_events (tenant_id, customer_id, user_id, type, data) VALUES ($1,$2,$3,$4,$5)',
    [a.tenantId, customerId, a.userId, 'created', JSON.stringify({ from: 'migration', ownerId: null })]);
}

// --------------------------------------------------------------------------- uma linha por aba

async function rowCliente(c: Client, ctx: Ctx, v: Values) {
  const name = required(v.name, 'Nome / Razão social', 160);
  const { cnpj, cpf } = personDoc(v.cnpj, 'CNPJ / CPF');
  let notes = text(v.notes, 'Observações', 2000);
  if (cpf) notes = [notes, `CPF: ${fmtCpf(cpf)}`].filter(Boolean).join('\n');
  if (notes && notes.length > 2000) throw new RowError('Observações: até 2.000 caracteres (contando o CPF)');
  if (cnpj && (await c.query('SELECT 1 FROM customers WHERE cnpj = $1', [cnpj])).rowCount) throw new RowSkip('Já cadastrado (mesmo CNPJ)');
  const email = text(v.email, 'E-mail', 200)?.toLowerCase() ?? null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new RowError(`E-mail inválido ("${email}")`);
  let ie = text(v.stateRegistration, 'Inscrição estadual', 30);
  if (ie) {
    ie = /^isento$/i.test(ie) ? 'ISENTO' : ie.replace(/\D/g, '');
    if (ie !== 'ISENTO' && !/^\d{2,14}$/.test(ie)) throw new RowError('Inscrição estadual: só números, ou ISENTO');
  }
  const zipRaw = text(v.zip, 'CEP', 12);
  const zip = zipRaw ? zipRaw.replace(/\D/g, '') : null;
  if (zip && zip.length !== 8) throw new RowError('CEP: 8 dígitos');
  const ufRaw = text(v.state, 'UF', 40);
  const uf = ufRaw ? (UF_NAMES[norm(ufRaw)] ?? ufRaw.toUpperCase()) : null;
  if (uf && !UFS.has(uf)) throw new RowError(`UF inválida ("${ufRaw}")`);
  let owner: string | null = null;
  const seller = text(v.seller, 'Vendedor (e-mail)', 200)?.toLowerCase();
  if (seller) {
    owner = (await usersByEmail(c, ctx)).get(seller) ?? null;
    if (!owner) throw new RowError(`Vendedor não encontrado entre os usuários ativos: ${seller}`);
  }
  const cycle = decimal(v.cycleDays, 'Ciclo de compra (dias)') ?? 30;
  if (!Number.isInteger(cycle) || cycle < 7 || cycle > 365) throw new RowError('Ciclo de compra: número inteiro de 7 a 365');
  const id = (await c.query(
    `INSERT INTO customers (tenant_id, name, cnpj, email, phone, mobile, owner_id, cycle_days, notes, state_registration,
       address_zip, address_street, address_number, address_complement, address_district, address_city, address_state, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
    [ctx.a.tenantId, name, cnpj, email, text(v.phone, 'Telefone', 40), text(v.mobile, 'Celular', 40), owner, cycle, notes, ie,
      zip, text(v.street, 'Endereço', 160), text(v.number, 'Número', 20), text(v.complement, 'Complemento', 80),
      text(v.district, 'Bairro', 80), text(v.city, 'Cidade', 80), uf, ctx.a.userId],
  )).rows[0].id;
  await customerEvent(c, ctx.a, id);
}

const PRODUCT_TYPES = { normal: 'normal', 'materia prima': 'raw_material', 'uso e consumo': 'consumption', consumo: 'consumption', servico: 'service', 'mercadoria para revenda': 'normal', revenda: 'normal' } as const;
const PRODUCTION = { propria: 'own', proprio: 'own', terceiros: 'third', terceiro: 'third', 'de terceiros': 'third' } as const;
const PRODUCT_LABELS: Record<string, string> = Object.fromEntries(layoutOf('produtos').columns.map((col) => [col.key, col.label]));
const API_TO_COL: Record<string, string> = {
  priceCents: 'price', costCents: 'cost', minPriceCents: 'minPrice', commissionBp: 'commission', icmsBp: 'icms', ipiBp: 'ipi',
  pisCofinsBp: 'pisCofins', grossWeightKg: 'grossWeight', netWeightKg: 'netWeight', heightCm: 'height', widthCm: 'width', lengthCm: 'length',
};

async function rowProduto(c: Client, ctx: Ctx, v: Values) {
  const sku = required(v.sku, 'Código do produto', 60);
  if ((await c.query('SELECT 1 FROM products WHERE sku = $1', [sku])).rowCount) throw new RowSkip('Já cadastrado (mesmo código)');
  const price = cents(v.price, 'Preço de venda');
  if (price === null) throw new RowError('Preço de venda: obrigatório');
  const productType = choice(v.productType, 'Tipo de produto', PRODUCT_TYPES, 'normal');
  const measure = (k: string, label: string) => {
    const n = decimal(v[k], label);
    if (n !== null && n < 0) throw new RowError(`${label}: não pode ser negativo`);
    return n;
  };
  const origin = decimal(v.origin, 'Origem');
  if (origin !== null && (!Number.isInteger(origin) || origin < 0 || origin > 8)) throw new RowError('Origem: de 0 a 8');
  const categoryName = text(v.category, 'Categoria', 80);
  const raw: Record<string, unknown> = {
    sku, name: required(v.name, 'Descrição', 200), priceCents: price,
    costCents: cents(v.cost, 'Preço de custo'), minPriceCents: cents(v.minPrice, 'Preço mínimo'),
    unit: text(v.unit, 'Unidade', 6)?.toUpperCase() ?? 'UN',
    ncm: text(v.ncm, 'NCM', 20), cest: text(v.cest, 'CEST', 20), origin: origin ?? 0,
    barcode: v.barcode === null || v.barcode === undefined ? null : String(typeof v.barcode === 'number' ? BigInt(Math.round(v.barcode)) : v.barcode),
    originalCode: text(v.originalCode, 'Código original', 60),
    categoryId: categoryName ? await productCategory(c, ctx, categoryName) : null,
    productType, productionType: choice(v.productionType, 'Tipo de produção', PRODUCTION, 'third'),
    inventoriable: productType === 'service' ? false : bool(v.inventoriable, 'Controla estoque', true),
    manufacturerCnpj: text(v.manufacturerCnpj, 'CNPJ do fabricante', 20),
    icmsBp: percentBp(v.icms, 'ICMS (%)') ?? 0, ipiBp: percentBp(v.ipi, 'IPI (%)') ?? 0, pisCofinsBp: percentBp(v.pisCofins, 'PIS/COFINS (%)') ?? 0,
    commissionBp: percentBp(v.commission, 'Comissão (%)') ?? 0,
    grossWeightKg: measure('grossWeight', 'Peso bruto (kg)'), netWeightKg: measure('netWeight', 'Peso líquido (kg)'),
    heightCm: measure('height', 'Altura (cm)'), widthCm: measure('width', 'Largura (cm)'), lengthCm: measure('length', 'Comprimento (cm)'),
    size: text(v.size, 'Tamanho', 40), extraInfo: text(v.extraInfo, 'Informações adicionais', 2000),
    active: bool(v.active, 'Ativo', true),
  };
  const p = productCreateBody.safeParse(raw);
  if (!p.success) {
    const issue = p.error.issues[0];
    const key = String(issue.path[0] ?? '');
    const label = PRODUCT_LABELS[API_TO_COL[key] ?? key] ?? key;
    throw new RowError(issue.code === 'custom' || /dígitos|Unidade/.test(issue.message) ? `${label}: ${issue.message}` : `${label}: valor inválido`);
  }
  const b = p.data;
  const entries = Object.entries(b).filter(([k, x]) => k in PRODUCT_COLS && x !== undefined);
  const cols = ['tenant_id', ...entries.map(([k]) => PRODUCT_COLS[k])];
  const id = (await c.query(`INSERT INTO products (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    [ctx.a.tenantId, ...entries.map(([, x]) => x)])).rows[0].id;
  await saveCost(c, ctx.a, id, b.costCents);
}

const FIN_TYPES = { receber: 'receitas', receita: 'receitas', r: 'receitas', entrada: 'receitas', 'a receber': 'receitas', 'conta a receber': 'receitas', credito: 'receitas',
  pagar: 'despesas', despesa: 'despesas', p: 'despesas', saida: 'despesas', 'a pagar': 'despesas', 'conta a pagar': 'despesas', debito: 'despesas' } as const;

async function rowFinanca(c: Client, ctx: Ctx, v: Values) {
  const kind = choice(v.type, 'Tipo', FIN_TYPES);
  const rec = kind === 'receitas';
  const partyName = required(v.party, 'Cliente / Fornecedor', 160);
  const { cnpj, cpf } = personDoc(v.partyDoc, 'CNPJ / CPF');
  const description = required(v.description, 'Descrição', 200);
  const document = text(v.document, 'Documento', 60);
  const due = date(v.dueDate, 'Vencimento');
  if (!due) throw new RowError('Vencimento: obrigatório');
  const issue = date(v.issueDate, 'Emissão') ?? (due < ctx.today ? due : ctx.today);
  if (due < issue) throw new RowError('Vencimento antes da emissão');
  const amount = cents(v.amount, 'Valor');
  if (!amount) throw new RowError('Valor: obrigatório e maior que zero');
  const paid = cents(v.paidAmount, 'Valor pago') ?? 0;
  if (paid > amount) throw new RowError('Valor pago maior que o valor do título');
  let paidOn = date(v.paidOn, 'Data do pagamento');
  if (paid > 0 && !paidOn) paidOn = due <= ctx.today ? due : ctx.today;
  if (paid > 0 && paidOn! > ctx.today) throw new RowError('Data do pagamento no futuro');
  let number = 1, installments = 1;
  const inst = text(v.installment, 'Parcela', 10);
  if (inst) {
    const m = /^(\d{1,2})\s*(?:\/|de)\s*(\d{1,2})$/i.exec(inst);
    if (!m || +m[1] < 1 || +m[1] > +m[2] || +m[2] > 60) throw new RowError('Parcela: use o formato 2/5 (até 60)');
    number = +m[1]; installments = +m[2];
  }
  const notes = text(v.notes, 'Observações', 2000);

  // cliente ou fornecedor: pelo documento; sem documento (ou CPF de cliente), pelo nome exato
  let partyId: string | undefined;
  if (rec) {
    if (cnpj) partyId = (await c.query('SELECT id FROM customers WHERE cnpj = $1', [cnpj])).rows[0]?.id;
    if (!partyId && !cnpj) partyId = (await c.query('SELECT id FROM customers WHERE lower(btrim(name)) = lower($1) ORDER BY created_at LIMIT 1', [partyName])).rows[0]?.id;
    if (!partyId) {
      partyId = (await c.query('INSERT INTO customers (tenant_id, name, cnpj, notes, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [ctx.a.tenantId, partyName, cnpj, cpf ? `CPF: ${fmtCpf(cpf)}` : null, ctx.a.userId])).rows[0].id as string;
      await customerEvent(c, ctx.a, partyId);
    }
  } else {
    const doc = cnpj ?? cpf;
    if (doc) partyId = (await c.query('SELECT id FROM suppliers WHERE cnpj = $1', [doc])).rows[0]?.id;
    if (!partyId && !doc) partyId = (await c.query('SELECT id FROM suppliers WHERE lower(btrim(name)) = lower($1) ORDER BY created_at LIMIT 1', [partyName])).rows[0]?.id;
    if (!partyId) {
      partyId = (await c.query('INSERT INTO suppliers (tenant_id, name, cnpj, created_by) VALUES ($1,$2,$3,$4) RETURNING id',
        [ctx.a.tenantId, partyName, doc, ctx.a.userId])).rows[0].id as string;
    }
  }
  const table = rec ? 'receivables' : 'payables';
  const partyCol = rec ? 'customer_id' : 'supplier_id';
  const dup = await c.query(
    `SELECT 1 FROM ${table} WHERE ${partyCol} = $1 AND due_date = $2 AND amount_cents = $3 AND lower(btrim(description)) = lower($4)
        AND coalesce(document, '') = coalesce($5, '') AND number = $6 AND status <> 'canceled'`,
    [partyId, due, amount, description, document, number],
  );
  if (dup.rowCount) throw new RowSkip('Já lançado (mesma pessoa, descrição, documento, vencimento e valor)');
  const opt = async (k: string, kindOpt: FinKind) => {
    const name = text(v[k], layoutOf('financas').columns.find((x) => x.key === k)!.label, 80);
    return name ? finOption(c, ctx, kindOpt, name) : null;
  };
  const vals = [ctx.a.tenantId, partyId, description, number, installments, issue, due,
    await opt('account', 'account'), await opt('method', 'method'), await opt('center', 'center'),
    await opt('category', rec ? 'category_in' : 'category_out'), amount, document, notes, ctx.a.userId];
  const id = (await c.query(
    `INSERT INTO ${table} (tenant_id, ${partyCol}, description, number, installments, issue_date, due_date,
        account_id, method_id, center_id, category_id, subtotal_cents, amount_cents, document, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13,$14,$15) RETURNING id`, vals,
  )).rows[0].id;
  if (paid > 0) {
    await c.query(`SELECT 1 FROM ${rec ? 'receivable_settle' : 'payable_settle'}($1, $2, $3, $4)`, [id, paid, paidOn, 'Baixa importada na migração']);
  }
}

async function rowCentro(c: Client, ctx: Ctx, v: Values) {
  const name = required(v.name, 'Nome', 80);
  const active = bool(v.active, 'Ativo', true);
  if (await finOption(c, ctx, 'center', name, false)) throw new RowSkip('Já cadastrado (mesmo nome)');
  const id = await finOption(c, ctx, 'center', name);
  if (!active) await c.query('UPDATE fin_options SET active = false WHERE id = $1', [id]);
}

const CAT_TYPES = { produto: 'product', produtos: 'product', receita: 'category_in', receitas: 'category_in', entrada: 'category_in', 'a receber': 'category_in',
  despesa: 'category_out', despesas: 'category_out', saida: 'category_out', 'a pagar': 'category_out' } as const;

async function rowCategoria(c: Client, ctx: Ctx, v: Values) {
  const name = required(v.name, 'Nome', 80);
  const type = choice(v.type, 'Tipo', CAT_TYPES);
  const active = bool(v.active, 'Ativo', true);
  if (type === 'product') {
    if ((await c.query('SELECT 1 FROM product_categories WHERE lower(btrim(name)) = lower(btrim($1))', [name])).rowCount) throw new RowSkip('Já cadastrada (mesmo nome)');
    const id = await productCategory(c, ctx, name);
    if (!active) await c.query('UPDATE product_categories SET active = false WHERE id = $1', [id]);
    return;
  }
  if (await finOption(c, ctx, type, name, false)) throw new RowSkip('Já cadastrada (mesmo nome)');
  const id = await finOption(c, ctx, type, name);
  if (!active) await c.query('UPDATE fin_options SET active = false WHERE id = $1', [id]);
}

async function rowInventario(c: Client, ctx: Ctx, v: Values) {
  const sku = required(v.sku, 'Código do produto', 60);
  const p = (await c.query(
    `SELECT id, inventoriable, product_type FROM products WHERE lower(sku) = lower($1)
      ORDER BY (sku = $1) DESC, code LIMIT 1 FOR UPDATE`, [sku])).rows[0];
  if (!p) throw new RowError(`Produto não encontrado: ${sku} (importe os produtos antes)`);
  if (!p.inventoriable || p.product_type === 'service') throw new RowError('Este produto não controla estoque (serviço ou "não inventariável")');
  const q = decimal(v.quantity, 'Quantidade');
  if (q === null) throw new RowError('Quantidade: obrigatória');
  if (q < 0 || q > MAX_QTY) throw new RowError('Quantidade: saldo contado não pode ser negativo');
  if (Math.abs(Math.round(q * 1000) - q * 1000) > 1e-6) throw new RowError('Quantidade: até 3 casas decimais');
  if (!ctx.locations) {
    await defaultLocation(c, ctx.a.tenantId); // empresa sem locais ganha o padrão (EST) antes de procurar a sigla
    ctx.locations = await listLocations(c);
  }
  const code = text(v.location, 'Local (sigla)', 6)?.toUpperCase();
  let loc: StockLocation | undefined;
  if (code) {
    loc = ctx.locations.find((l) => l.code === code);
    if (!loc) throw new RowError(`Local de estoque não encontrado: ${code} (cadastre em Produtos › ⋯ › Locais de estoque)`);
    if (!loc.active) throw new RowError(`O local ${code} está desativado`);
  } else {
    loc = await defaultLocation(c, ctx.a.tenantId);
  }
  const before = await balancesOf(c, p.id);
  const diff = round3(q - (before.by[loc.id] ?? 0));
  if (!diff) throw new RowSkip('O saldo já era este');
  await c.query(
    `INSERT INTO stock_movements (tenant_id, product_id, location_id, quantity, kind, note, created_by) VALUES ($1,$2,$3,$4,'adjust',$5,$6)`,
    [ctx.a.tenantId, p.id, loc.id, diff, text(v.note, 'Observação', 300) ?? 'Inventário importado', ctx.a.userId],
  );
}

const HANDLERS: Record<ImportKind, (c: Client, ctx: Ctx, v: Values) => Promise<void>> = {
  clientes: rowCliente, produtos: rowProduto, financas: rowFinanca, centros: rowCentro, categorias: rowCategoria, inventario: rowInventario,
};

/** Erro do banco numa linha (restrição, formato): vira erro da linha; o resto sobe. */
function dbRowError(e: unknown): RowError | RowSkip | null {
  const code = (e as { code?: string }).code ?? '';
  const msg = (e as Error).message ?? '';
  if (code === '23505') return new RowSkip('Já cadastrado');
  if (code === '22023' && /pagamento/.test(msg)) return new RowError('Data do pagamento inválida (não pode ser no futuro)');
  if (code === '22023') return new RowError('Valor pago maior que o saldo do título');
  if (code.startsWith('22') || code.startsWith('23')) return new RowError('Valor fora do formato aceito em algum campo');
  return null;
}

// --------------------------------------------------------------------------- backup (mesmo formato)

async function exportRows(c: Client, kind: ImportKind): Promise<Record<string, string>[]> {
  const yes = (b: boolean) => (b ? 'Sim' : 'Não');
  if (kind === 'clientes') {
    return (await c.query(
      `SELECT cu.*, lower(u.email) AS seller_email FROM customers cu LEFT JOIN users u ON u.id = cu.owner_id ORDER BY cu.name LIMIT 50000`,
    )).rows.map((r) => ({
      name: r.name, cnpj: r.cnpj ?? '', stateRegistration: r.state_registration ?? '', email: r.email ?? '', phone: r.phone ?? '', mobile: r.mobile ?? '',
      zip: r.address_zip ?? '', street: r.address_street ?? '', number: r.address_number ?? '', complement: r.address_complement ?? '',
      district: r.address_district ?? '', city: r.address_city ?? '', state: r.address_state ?? '', seller: r.seller_email ?? '',
      cycleDays: String(r.cycle_days), notes: r.notes ?? '',
    }));
  }
  if (kind === 'produtos') {
    const TYPE: Record<string, string> = { normal: 'Normal', raw_material: 'Matéria-prima', consumption: 'Uso e consumo', service: 'Serviço' };
    return (await c.query(
      `SELECT p.*, pc.cost_cents, cat.name AS category_name FROM products p
         LEFT JOIN product_costs pc ON pc.product_id = p.id LEFT JOIN product_categories cat ON cat.id = p.category_id
        ORDER BY p.code LIMIT 50000`,
    )).rows.map((r) => ({
      sku: r.sku, name: r.name, price: fmtMoney(r.price_cents), cost: fmtMoney(r.cost_cents), minPrice: fmtMoney(r.min_price_cents),
      unit: r.unit, ncm: r.ncm ?? '', cest: r.cest ?? '', origin: String(r.origin), barcode: r.barcode ?? '', originalCode: r.original_code ?? '',
      category: r.category_name ?? '', productType: TYPE[r.product_type], productionType: r.production_type === 'own' ? 'Própria' : 'Terceiros',
      inventoriable: yes(r.inventoriable), manufacturerCnpj: r.manufacturer_cnpj ?? '', icms: fmtBp(r.icms_bp), ipi: fmtBp(r.ipi_bp),
      pisCofins: fmtBp(r.pis_cofins_bp), commission: fmtBp(r.commission_bp), grossWeight: fmtNum(r.gross_weight_kg), netWeight: fmtNum(r.net_weight_kg),
      height: fmtNum(r.height_cm), width: fmtNum(r.width_cm), length: fmtNum(r.length_cm), size: r.size ?? '', extraInfo: r.extra_info ?? '', active: yes(r.active),
    }));
  }
  if (kind === 'financas') {
    const q = (rec: boolean) => `
      SELECT '${rec ? 'Receber' : 'Pagar'}' AS type, pa.name AS party, pa.cnpj AS party_doc,
             ${rec ? `coalesce(t.description, 'Pedido nº ' || pr.number)` : 't.description'} AS description, t.document,
             coalesce(t.issue_date, t.created_at::date)::text AS issue_date, t.due_date::text AS due_date, t.amount_cents, t.paid_cents,
             t.paid_on::text AS paid_on, t.number, t.installments, ac.name AS account, me.name AS method, ce.name AS center, ca.name AS category, t.notes
        FROM ${rec ? 'receivables' : 'payables'} t
        JOIN ${rec ? 'customers' : 'suppliers'} pa ON pa.id = t.${rec ? 'customer_id' : 'supplier_id'}
        ${rec ? 'LEFT JOIN orders o ON o.id = t.order_id LEFT JOIN proposals pr ON pr.id = o.proposal_id' : ''}
        LEFT JOIN fin_options ac ON ac.id = t.account_id LEFT JOIN fin_options me ON me.id = t.method_id
        LEFT JOIN fin_options ce ON ce.id = t.center_id LEFT JOIN fin_options ca ON ca.id = t.category_id
       WHERE t.status <> 'canceled'`;
    return (await c.query(`${q(true)} UNION ALL ${q(false)} ORDER BY due_date, party LIMIT 50000`)).rows.map((r) => ({
      type: r.type, party: r.party, partyDoc: r.party_doc ?? '', description: r.description, document: r.document ?? '',
      issueDate: fmtDate(r.issue_date), dueDate: fmtDate(r.due_date), amount: fmtMoney(r.amount_cents),
      paidAmount: Number(r.paid_cents) ? fmtMoney(r.paid_cents) : '', paidOn: Number(r.paid_cents) ? fmtDate(r.paid_on) : '',
      installment: `${r.number}/${r.installments}`, account: r.account ?? '', method: r.method ?? '', center: r.center ?? '',
      category: r.category ?? '', notes: r.notes ?? '',
    }));
  }
  if (kind === 'centros') {
    return (await c.query(`SELECT name, active FROM fin_options WHERE kind = 'center' ORDER BY name`)).rows.map((r) => ({ name: r.name, active: yes(r.active) }));
  }
  if (kind === 'categorias') {
    return (await c.query(
      `SELECT name, 'Produto' AS type, active FROM product_categories
       UNION ALL SELECT name, CASE kind WHEN 'category_in' THEN 'Receita' ELSE 'Despesa' END, active FROM fin_options WHERE kind IN ('category_in', 'category_out')
       ORDER BY type DESC, name`,
    )).rows.map((r) => ({ name: r.name, type: r.type, active: yes(r.active) }));
  }
  return (await c.query(
    `SELECT p.sku, p.name, l.code, sum(m.quantity)::float8 AS qty
       FROM stock_movements m JOIN products p ON p.id = m.product_id JOIN stock_locations l ON l.id = m.location_id
      GROUP BY p.sku, p.name, p.code, l.code, l.position HAVING sum(m.quantity) <> 0
      ORDER BY p.code, l.position, l.code LIMIT 50000`,
  )).rows.map((r) => ({ sku: r.sku, name: r.name, location: r.code, quantity: fmtNum(r.qty), note: '' }));
}

// --------------------------------------------------------------------------- rotas

const kindEnum = z.enum(IMPORT_KINDS as [ImportKind, ...ImportKind[]]);
const startBody = z.object({
  kind: kindEnum,
  fileName: z.string().trim().min(1).max(200),
  total: z.number().int().min(1).max(MAX_ROWS),
}).strict();
const cell = z.union([z.string().max(5000), z.number().finite(), z.boolean(), z.null()]);
const rowsBody = z.object({
  start: z.number().int().min(0).max(MAX_ROWS),
  rows: z.array(z.object({
    line: z.number().int().min(2).max(1_000_000),
    values: z.record(z.string().max(40), cell).refine((r) => Object.keys(r).length <= 80, 'Colunas demais'),
  }).strict()).min(1).max(500),
}).strict();
const idParam = z.object({ id: z.string().uuid() });

async function mustFinance(c: Client, kind: ImportKind) {
  if (kind === 'financas' && !(await canSetCredit(c))) {
    throw forbidden('Seu cargo pode ver, mas não lançar títulos. O administrador libera em Organização › Gestão de acesso.');
  }
  if (kind === 'inventario' && !(await c.query(`SELECT stock_can('move') AS ok`)).rows[0].ok) {
    throw forbidden('Seu perfil não movimenta o estoque. O administrador libera em Organização › Gestão de acesso › Estoque.');
  }
}

const importRow = (r: Record<string, unknown>) => ({
  id: r.id, kind: r.kind, file_name: r.file_name, total: r.total, processed: r.processed, imported: r.imported, skipped: r.skipped,
  failed: r.failed, status: r.status, created_at: r.created_at, finished_at: r.finished_at, user_name: r.user_name ?? null,
});

export async function migracoesRoutes(app: FastifyInstance, deps: Deps) {
  const { db } = deps;

  app.get('/migrations/layouts', { preHandler: guard(deps, 'manager') }, async () => ({ maxRows: MAX_ROWS, layouts: LAYOUTS }));

  app.get('/migrations', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const q = z.object({ kind: kindEnum.optional() }).parse(req.query);
    return db.withAuth(a, async (c) => ({
      items: (await c.query(
        `SELECT i.*, u.name AS user_name FROM data_imports i LEFT JOIN users u ON u.id = i.created_by
          WHERE ($1::text IS NULL OR i.kind = $1) ORDER BY i.created_at DESC LIMIT 100`, [q.kind ?? null],
      )).rows.map(importRow),
    }));
  });

  app.post('/migrations', { preHandler: guard(deps, 'manager') }, async (req, reply) => {
    const a = authOf(req);
    const b = startBody.parse(req.body);
    const out = await db.withAuth(a, async (c) => {
      await mustFinance(c, b.kind);
      return importRow((await c.query(
        'INSERT INTO data_imports (tenant_id, kind, file_name, total, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *',
        [a.tenantId, b.kind, b.fileName, b.total, a.userId],
      )).rows[0]);
    });
    return reply.status(201).send(out);
  });

  app.post('/migrations/:id/rows', { preHandler: guard(deps, 'manager'), bodyLimit: 6_000_000 }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    const b = rowsBody.parse(req.body);
    return db.withAuth(a, async (c) => {
      const imp = (await c.query('SELECT * FROM data_imports WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!imp) throw notFound('Importação não encontrada');
      const kind = imp.kind as ImportKind;
      await mustFinance(c, kind);
      // reenvio de um lote já gravado: devolve o estado, sem importar de novo
      if (b.start < imp.processed && b.start + b.rows.length <= imp.processed) return { ...importRow(imp), replay: true, results: [] };
      if (imp.status !== 'running') throw conflict('Esta importação já foi encerrada', 'import_closed');
      if (b.start !== imp.processed) throw conflict(`Lote fora de ordem: a importação está na linha ${imp.processed}`, 'out_of_order');
      if (imp.processed + b.rows.length > imp.total) throw unprocessable('Mais linhas do que o informado no início', 'too_many_rows');
      const keys = new Set(layoutOf(kind).columns.map((col) => col.key));
      const ctx: Ctx = { a, today: todaySP() };
      const handler = HANDLERS[kind];
      let imported = 0, skipped = 0, failed = 0;
      const results: { line: number; status: 'imported' | 'skipped' | 'failed'; message?: string }[] = [];
      for (const row of b.rows) {
        const values: Values = Object.fromEntries(Object.entries(row.values).filter(([k]) => keys.has(k)));
        await c.query('SAVEPOINT mig_row');
        let outcome: RowError | RowSkip | null = null;
        try {
          await handler(c, ctx, values);
        } catch (e) {
          outcome = e instanceof RowError || e instanceof RowSkip ? e : dbRowError(e);
          if (!outcome) throw e;
        }
        if (!outcome) {
          await c.query('RELEASE SAVEPOINT mig_row');
          imported++; results.push({ line: row.line, status: 'imported' });
          continue;
        }
        await c.query('ROLLBACK TO SAVEPOINT mig_row');
        // as caches podem ter guardado algo criado dentro da linha desfeita
        ctx.prodCats = undefined; ctx.finOpts = undefined; ctx.locations = undefined;
        if (outcome instanceof RowSkip) { skipped++; results.push({ line: row.line, status: 'skipped', message: outcome.message }); continue; }
        failed++;
        results.push({ line: row.line, status: 'failed', message: outcome.message });
        await c.query(
          'INSERT INTO data_import_errors (tenant_id, import_id, line, message, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
          [a.tenantId, id, row.line, outcome.message.slice(0, 500), JSON.stringify(values)],
        );
      }
      const upd = (await c.query(
        `UPDATE data_imports SET processed = processed + $2, imported = imported + $3, skipped = skipped + $4, failed = failed + $5
          WHERE id = $1 RETURNING *`, [id, b.rows.length, imported, skipped, failed],
      )).rows[0];
      return { ...importRow(upd), replay: false, results };
    });
  });

  app.post('/migrations/:id/finish', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const imp = (await c.query('SELECT * FROM data_imports WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!imp) throw notFound('Importação não encontrada');
      if (imp.status === 'running') {
        const r = (await c.query(`UPDATE data_imports SET status = 'done', finished_at = now() WHERE id = $1 RETURNING *`, [id])).rows[0];
        await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'migration.imported', targetId: id,
          metadata: { kind: r.kind, total: r.total, processed: r.processed, imported: r.imported, skipped: r.skipped, failed: r.failed } });
        return importRow(r);
      }
      return importRow(imp);
    });
  });

  app.get('/migrations/:id/errors', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { id } = params(idParam, req);
    return db.withAuth(a, async (c) => {
      const imp = (await c.query('SELECT * FROM data_imports WHERE id = $1', [id])).rows[0];
      if (!imp) throw notFound('Importação não encontrada');
      const rows = (await c.query('SELECT line, message, data FROM data_import_errors WHERE import_id = $1 ORDER BY line', [id])).rows;
      return { import: importRow(imp), rows };
    });
  });

  app.get('/migrations/export/:kind', { preHandler: guard(deps, 'manager') }, async (req) => {
    const a = authOf(req);
    const { kind } = params(z.object({ kind: kindEnum }), req);
    return db.withAuth(a, async (c) => {
      const rows = await exportRows(c, kind);
      await audit(c, { tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'migration.exported', metadata: { kind, rows: rows.length } });
      return { kind, rows };
    });
  });
}
