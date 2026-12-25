/**
 * Modelos de importação (template Lever) e conversão dos valores de planilha.
 *
 * A tela baixa estes modelos para gerar o .xlsx e para reconhecer as colunas da planilha do
 * cliente pelo nome (com nomes alternativos), não pela posição. Os valores chegam como texto
 * (ou número, quando a célula do Excel é numérica) e são convertidos aqui, no formato brasileiro.
 */

export type ImportKind = 'clientes' | 'produtos' | 'financas' | 'centros' | 'categorias' | 'inventario';
export const IMPORT_KINDS: ImportKind[] = ['clientes', 'produtos', 'financas', 'centros', 'categorias', 'inventario'];
export const MAX_ROWS = 5000;

export interface Column {
  key: string;
  label: string;
  required?: boolean;
  /** Formato / regra, mostrado na aba de instruções do modelo. */
  help: string;
  example: string;
  /** Outros nomes de cabeçalho aceitos (planilhas de outros sistemas). */
  aliases?: string[];
  width?: number;
}
export interface Layout { kind: ImportKind; label: string; sheet: string; title: string; intro: string; columns: Column[] }

const SIM_NAO = 'Sim ou Não';
export const LAYOUTS: Layout[] = [
  {
    kind: 'clientes', label: 'Clientes', sheet: 'Clientes', title: 'Migração de Cliente',
    intro: 'Cadastra os clientes na Carteira. CNPJ já cadastrado não é importado de novo.',
    columns: [
      { key: 'name', label: 'Nome / Razão social', required: true, help: 'Até 160 caracteres', example: 'Mercado Bom Preço Ltda', aliases: ['nome', 'razao social', 'cliente', 'nome do cliente', 'razao'], width: 34 },
      { key: 'cnpj', label: 'CNPJ / CPF', help: 'Com ou sem pontuação. CPF vai para as observações (o cadastro de cliente usa CNPJ)', example: '11.222.333/0001-81', aliases: ['cnpj', 'cpf', 'cpf cnpj', 'cnpj cpf', 'documento', 'cnpj/cpf', 'cpf/cnpj'], width: 20 },
      { key: 'stateRegistration', label: 'Inscrição estadual', help: 'Só números, ou ISENTO', example: 'ISENTO', aliases: ['ie', 'inscricao estadual', 'insc estadual'], width: 18 },
      { key: 'email', label: 'E-mail', help: 'Um e-mail', example: 'compras@bompreco.com.br', aliases: ['email', 'e-mail', 'email principal'], width: 28 },
      { key: 'phone', label: 'Telefone', help: 'Até 40 caracteres', example: '(21) 3333-4444', aliases: ['telefone', 'fone', 'tel', 'telefone fixo'], width: 16 },
      { key: 'mobile', label: 'Celular', help: 'Até 40 caracteres', example: '(21) 99999-8888', aliases: ['celular', 'whatsapp', 'cel'], width: 16 },
      { key: 'zip', label: 'CEP', help: '8 dígitos', example: '24430-000', aliases: ['cep'], width: 11 },
      { key: 'street', label: 'Endereço', help: 'Rua, avenida…', example: 'Rua das Flores', aliases: ['endereco', 'logradouro', 'rua'], width: 28 },
      { key: 'number', label: 'Número', help: 'Até 20 caracteres', example: '120', aliases: ['numero', 'n', 'nro', 'num'], width: 9 },
      { key: 'complement', label: 'Complemento', help: 'Até 80 caracteres', example: 'Loja 2', aliases: ['complemento'], width: 14 },
      { key: 'district', label: 'Bairro', help: 'Até 80 caracteres', example: 'Centro', aliases: ['bairro'], width: 16 },
      { key: 'city', label: 'Cidade', help: 'Até 80 caracteres', example: 'São Gonçalo', aliases: ['cidade', 'municipio'], width: 18 },
      { key: 'state', label: 'UF', help: 'Sigla do estado (o nome por extenso também é aceito)', example: 'RJ', aliases: ['uf', 'estado'], width: 6 },
      { key: 'seller', label: 'Vendedor (e-mail)', help: 'E-mail de um usuário do Lever 360. Em branco: cliente sem vendedor', example: 'ana@suaempresa.com', aliases: ['vendedor', 'email do vendedor', 'responsavel'], width: 26 },
      { key: 'cycleDays', label: 'Ciclo de compra (dias)', help: 'De 7 a 365. Em branco: 30', example: '30', aliases: ['ciclo', 'ciclo de compra'], width: 12 },
      { key: 'notes', label: 'Observações', help: 'Até 2.000 caracteres', example: '', aliases: ['observacoes', 'obs', 'observacao'], width: 30 },
    ],
  },
  {
    kind: 'produtos', label: 'Produtos', sheet: 'Produtos', title: 'Migração de Produto',
    intro: 'Cadastra os produtos. Código de produto já cadastrado não é importado de novo. Para trazer saldos, use a aba Inventário depois.',
    columns: [
      { key: 'sku', label: 'Código do produto', required: true, help: 'Até 60 caracteres, único', example: '1862', aliases: ['codigo', 'cod', 'sku', 'referencia', 'codigo do produto', 'ref'], width: 14 },
      { key: 'name', label: 'Descrição', required: true, help: 'Até 200 caracteres', example: 'Caixa hortifruti preta 52 lts', aliases: ['descricao', 'nome', 'produto', 'nome do produto'], width: 36 },
      { key: 'price', label: 'Preço de venda', required: true, help: 'Em reais: 32,90', example: '32,90', aliases: ['preco', 'preco venda', 'valor', 'valor de venda', 'preco de venda'], width: 12 },
      { key: 'cost', label: 'Preço de custo', help: 'Em reais', example: '20,00', aliases: ['custo', 'preco custo', 'valor de custo'], width: 12 },
      { key: 'minPrice', label: 'Preço mínimo', help: 'Em reais', example: '', aliases: ['preco minimo'], width: 12 },
      { key: 'unit', label: 'Unidade', help: 'UN, CX, KG… Em branco: UN', example: 'UN', aliases: ['unidade', 'un', 'und', 'unid'], width: 8 },
      { key: 'ncm', label: 'NCM', help: '8 dígitos', example: '3924.90.00', aliases: ['ncm', 'classificacao fiscal'], width: 12 },
      { key: 'cest', label: 'CEST', help: '7 dígitos', example: '', aliases: ['cest'], width: 10 },
      { key: 'origin', label: 'Origem', help: '0 a 8 (0 = nacional). Em branco: 0', example: '0', aliases: ['origem', 'origem da mercadoria'], width: 8 },
      { key: 'barcode', label: 'Código de barras', help: 'GTIN/EAN: 8, 12, 13 ou 14 dígitos', example: '7891234567895', aliases: ['codigo de barras', 'ean', 'gtin', 'cod barras'], width: 16 },
      { key: 'originalCode', label: 'Código original', help: 'Código do fabricante', example: '', aliases: ['codigo original', 'codigo do fabricante', 'codigo fabricante'], width: 14 },
      { key: 'category', label: 'Categoria', help: 'Nome; se não existir, é criada', example: 'Caixas', aliases: ['categoria', 'grupo', 'familia'], width: 16 },
      { key: 'productType', label: 'Tipo de produto', help: 'Normal, Matéria-prima, Uso e consumo ou Serviço. Em branco: Normal', example: 'Normal', aliases: ['tipo', 'tipo de produto', 'tipo do produto'], width: 14 },
      { key: 'productionType', label: 'Tipo de produção', help: 'Própria ou Terceiros. Em branco: Terceiros', example: 'Terceiros', aliases: ['tipo de producao', 'producao'], width: 14 },
      { key: 'inventoriable', label: 'Controla estoque', help: `${SIM_NAO}. Em branco: Sim (serviço nunca controla)`, example: 'Sim', aliases: ['inventariavel', 'controla estoque', 'estoque'], width: 10 },
      { key: 'manufacturerCnpj', label: 'CNPJ do fabricante', help: '14 dígitos', example: '', aliases: ['cnpj fabricante', 'cnpj do fabricante'], width: 18 },
      { key: 'icms', label: 'ICMS (%)', help: 'Percentual: 18 ou 18,5', example: '', aliases: ['icms', 'aliquota icms'], width: 8 },
      { key: 'ipi', label: 'IPI (%)', help: 'Percentual', example: '', aliases: ['ipi', 'aliquota ipi'], width: 8 },
      { key: 'pisCofins', label: 'PIS/COFINS (%)', help: 'Percentual', example: '', aliases: ['pis cofins', 'pis/cofins'], width: 10 },
      { key: 'commission', label: 'Comissão (%)', help: 'Percentual', example: '', aliases: ['comissao', 'comissao %'], width: 10 },
      { key: 'grossWeight', label: 'Peso bruto (kg)', help: 'Número: 1,250', example: '', aliases: ['peso bruto', 'peso'], width: 10 },
      { key: 'netWeight', label: 'Peso líquido (kg)', help: 'Número', example: '', aliases: ['peso liquido'], width: 10 },
      { key: 'height', label: 'Altura (cm)', help: 'Número', example: '', aliases: ['altura'], width: 9 },
      { key: 'width', label: 'Largura (cm)', help: 'Número', example: '', aliases: ['largura'], width: 9 },
      { key: 'length', label: 'Comprimento (cm)', help: 'Número', example: '', aliases: ['comprimento', 'profundidade'], width: 11 },
      { key: 'size', label: 'Tamanho', help: 'Até 40 caracteres', example: '52 L', aliases: ['tamanho'], width: 9 },
      { key: 'extraInfo', label: 'Informações adicionais', help: 'Até 2.000 caracteres', example: '', aliases: ['informacoes adicionais', 'observacoes', 'obs'], width: 26 },
      { key: 'active', label: 'Ativo', help: `${SIM_NAO}. Em branco: Sim`, example: 'Sim', aliases: ['ativo', 'situacao', 'status'], width: 8 },
    ],
  },
  {
    kind: 'financas', label: 'Finanças', sheet: 'Finanças', title: 'Migração de Financeiro',
    intro: 'Lança contas a receber e a pagar. Cliente ou fornecedor que não existe é cadastrado. Título igual (mesma pessoa, descrição, documento, vencimento e valor) não entra duas vezes.',
    columns: [
      { key: 'type', label: 'Tipo', required: true, help: 'Receber ou Pagar', example: 'Receber', aliases: ['tipo', 'natureza', 'receber pagar', 'tipo de conta'], width: 10 },
      { key: 'party', label: 'Cliente / Fornecedor', required: true, help: 'Nome. Se não houver CNPJ/CPF, procura pelo nome exato', example: 'Mercado Bom Preço Ltda', aliases: ['cliente', 'fornecedor', 'cliente fornecedor', 'nome', 'favorecido', 'sacado', 'pessoa'], width: 30 },
      { key: 'partyDoc', label: 'CNPJ / CPF', help: 'Do cliente ou fornecedor', example: '11.222.333/0001-81', aliases: ['cnpj', 'cpf', 'cpf cnpj', 'cnpj cpf', 'documento do cliente'], width: 20 },
      { key: 'description', label: 'Descrição', required: true, help: 'Até 200 caracteres', example: 'Venda NF 1234', aliases: ['descricao', 'historico', 'referente'], width: 28 },
      { key: 'document', label: 'Documento', help: 'NF, boleto… até 60 caracteres', example: 'NF 1234', aliases: ['documento', 'nf', 'numero do documento', 'n documento'], width: 14 },
      { key: 'issueDate', label: 'Emissão', help: 'DD/MM/AAAA. Em branco: hoje (ou o vencimento, se for antes)', example: '01/12/2026', aliases: ['emissao', 'data de emissao', 'data emissao', 'competencia', 'lancamento'], width: 12 },
      { key: 'dueDate', label: 'Vencimento', required: true, help: 'DD/MM/AAAA', example: '15/12/2026', aliases: ['vencimento', 'data de vencimento', 'data vencimento', 'venc'], width: 12 },
      { key: 'amount', label: 'Valor', required: true, help: 'Em reais: 1.250,00', example: '1.250,00', aliases: ['valor', 'valor total', 'valor do titulo', 'valor original'], width: 12 },
      { key: 'paidAmount', label: 'Valor pago', help: 'Em reais. Em branco: em aberto', example: '', aliases: ['valor pago', 'pago', 'valor recebido', 'recebido'], width: 12 },
      { key: 'paidOn', label: 'Data do pagamento', help: 'DD/MM/AAAA, não pode ser no futuro. Em branco com valor pago: o vencimento (ou hoje, se ele for no futuro)', example: '', aliases: ['data do pagamento', 'data pagamento', 'pagamento', 'data de recebimento', 'data baixa', 'baixa'], width: 12 },
      { key: 'installment', label: 'Parcela', help: 'Ex.: 2/5. Em branco: 1/1', example: '1/1', aliases: ['parcela', 'parc'], width: 8 },
      { key: 'account', label: 'Conta financeira', help: 'Nome; se não existir, é criada', example: 'Conta corrente', aliases: ['conta', 'conta financeira', 'banco', 'conta bancaria'], width: 16 },
      { key: 'method', label: 'Forma de pagamento', help: 'Nome; se não existir, é criada', example: 'Boleto', aliases: ['forma de pagamento', 'forma', 'meio de pagamento'], width: 16 },
      { key: 'center', label: 'Centro de custo', help: 'Nome; se não existir, é criado', example: 'Comercial', aliases: ['centro de custo', 'centro de resultado', 'centro'], width: 16 },
      { key: 'category', label: 'Categoria', help: 'Nome; se não existir, é criada (de receita ou despesa, conforme o tipo)', example: 'Venda de produtos', aliases: ['categoria', 'plano de contas', 'conta contabil'], width: 18 },
      { key: 'notes', label: 'Observações', help: 'Até 2.000 caracteres', example: '', aliases: ['observacoes', 'obs', 'observacao'], width: 26 },
    ],
  },
  {
    kind: 'centros', label: 'Centro de Custo', sheet: 'Centros de custo', title: 'Migração de Centro de Custo',
    intro: 'Cadastra os centros de custo (centros de resultado) do financeiro. Nome já cadastrado não entra de novo.',
    columns: [
      { key: 'name', label: 'Nome', required: true, help: 'Até 80 caracteres', example: 'Comercial', aliases: ['nome', 'centro de custo', 'centro', 'descricao'], width: 30 },
      { key: 'active', label: 'Ativo', help: `${SIM_NAO}. Em branco: Sim`, example: 'Sim', aliases: ['ativo', 'situacao'], width: 8 },
    ],
  },
  {
    kind: 'categorias', label: 'Categoria', sheet: 'Categorias', title: 'Migração de Categoria',
    intro: 'Cadastra categorias de produto, de receita e de despesa. Nome já cadastrado no mesmo tipo não entra de novo.',
    columns: [
      { key: 'name', label: 'Nome', required: true, help: 'Até 80 caracteres', example: 'Venda de produtos', aliases: ['nome', 'categoria', 'descricao'], width: 30 },
      { key: 'type', label: 'Tipo', required: true, help: 'Produto, Receita ou Despesa', example: 'Receita', aliases: ['tipo', 'natureza'], width: 12 },
      { key: 'active', label: 'Ativo', help: `${SIM_NAO}. Em branco: Sim`, example: 'Sim', aliases: ['ativo', 'situacao'], width: 8 },
    ],
  },
  {
    kind: 'inventario', label: 'Inventário', sheet: 'Inventário', title: 'Migração de Inventário',
    intro: 'Acerta o saldo de estoque: informe a quantidade contada e o sistema lança a diferença (ajuste). Cadastre os produtos antes.',
    columns: [
      { key: 'sku', label: 'Código do produto', required: true, help: 'O mesmo código do cadastro de produtos', example: '1862', aliases: ['codigo', 'cod', 'sku', 'referencia', 'codigo do produto', 'ref'], width: 14 },
      { key: 'name', label: 'Descrição', help: 'Só para conferência; não é importada', example: 'Caixa hortifruti preta 52 lts', aliases: ['descricao', 'produto', 'nome'], width: 34 },
      { key: 'location', label: 'Local (sigla)', help: 'Sigla do local de estoque. Em branco: o local padrão', example: 'EST', aliases: ['local', 'deposito', 'almoxarifado', 'sigla'], width: 10 },
      { key: 'quantity', label: 'Quantidade', required: true, help: 'Saldo contado, até 3 casas: 12,5', example: '120', aliases: ['quantidade', 'qtd', 'qtde', 'saldo', 'estoque', 'saldo atual'], width: 12 },
      { key: 'note', label: 'Observação', help: 'Até 300 caracteres. Em branco: "Inventário importado"', example: '', aliases: ['observacao', 'obs'], width: 26 },
    ],
  },
];
export const layoutOf = (k: ImportKind) => LAYOUTS.find((l) => l.kind === k)!;

/** Erro de uma linha: vira a mensagem na planilha de correção. */
export class RowError extends Error {}
/** Linha que não entra mas não é erro (já existia). */
export class RowSkip extends Error {}

export type Cell = string | number | boolean | null | undefined;

export function text(v: Cell, label: string, max: number): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (s.length > max) throw new RowError(`${label}: até ${max} caracteres`);
  return s;
}
export function required(v: Cell, label: string, max: number): string {
  const s = text(v, label, max);
  if (!s) throw new RowError(`${label}: obrigatório`);
  return s;
}

/** Número no formato brasileiro ("1.234,56"), americano ("1234.56") ou célula numérica. */
export function decimal(v: Cell, label: string): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new RowError(`${label}: número inválido`);
    return v;
  }
  let s = String(v).trim().replace(/^R\$\s*/i, '').replace(/\s|%/g, '');
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  const lastComma = s.lastIndexOf(','), lastDot = s.lastIndexOf('.');
  if (lastComma >= 0 && lastDot >= 0) {
    // o último separador é o decimal
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma >= 0) {
    if ((s.match(/,/g) ?? []).length > 1) throw new RowError(`${label}: número inválido ("${v}")`);
    s = s.replace(',', '.');
  } else if (lastDot >= 0 && /^\d{1,3}(\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, ''); // 1.234 ou 1.234.567: milhar
  }
  if (!/^\d+(\.\d+)?$/.test(s)) throw new RowError(`${label}: número inválido ("${v}")`);
  const n = Number(s);
  return neg ? -n : n;
}
export function cents(v: Cell, label: string): number | null {
  const n = decimal(v, label);
  if (n === null) return null;
  if (n < 0) throw new RowError(`${label}: não pode ser negativo`);
  if (n > 1e9) throw new RowError(`${label}: valor alto demais`);
  return Math.round(n * 100);
}
/** Percentual → pontos-base (18,5 → 1850). */
export function percentBp(v: Cell, label: string): number | null {
  const n = decimal(v, label);
  if (n === null) return null;
  if (n < 0 || n > 100) throw new RowError(`${label}: percentual entre 0 e 100`);
  return Math.round(n * 100);
}

/** Datas: AAAA-MM-DD, DD/MM/AAAA, DD/MM/AA, DD-MM-AAAA, DD.MM.AAAA. */
export function date(v: Cell, label: string): string | null {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  if (!s) return null;
  let y: number, m: number, d: number;
  let r = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s);
  if (r) { y = +r[1]; m = +r[2]; d = +r[3]; } else {
    r = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(s);
    if (!r) throw new RowError(`${label}: data inválida ("${s}"), use DD/MM/AAAA`);
    d = +r[1]; m = +r[2]; y = r[3].length === 2 ? 2000 + +r[3] : +r[3];
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (y < 1900 || y > 2100 || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) throw new RowError(`${label}: data inválida ("${s}")`);
  return dt.toISOString().slice(0, 10);
}

/** Texto sem acento, minúsculo, só letras e números separados por espaço (para comparar nomes). */
export const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function bool(v: Cell, label: string, dflt: boolean): boolean {
  if (typeof v === 'boolean') return v;
  if (v === null || v === undefined || String(v).trim() === '') return dflt;
  const s = norm(String(v));
  if (['sim', 's', 'yes', 'y', 'true', 'verdadeiro', '1', 'x', 'ativo', 'ativa'].includes(s)) return true;
  if (['nao', 'n', 'no', 'false', 'falso', '0', 'inativo', 'inativa'].includes(s)) return false;
  throw new RowError(`${label}: use Sim ou Não ("${v}")`);
}

/** Escolhe entre opções pelo nome (sem acento/caixa). */
export function choice<T extends string>(v: Cell, label: string, options: Record<string, T>, dflt?: T): T {
  const s = v === null || v === undefined ? '' : norm(String(v));
  if (!s) {
    if (dflt !== undefined) return dflt;
    throw new RowError(`${label}: obrigatório`);
  }
  const hit = options[s];
  if (!hit) throw new RowError(`${label}: valor não reconhecido ("${v}")`);
  return hit;
}

export const fmtMoney = (c: number | null | undefined) => (c === null || c === undefined ? '' : (Number(c) / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
export const fmtNum = (n: number | null | undefined, digits = 3) => (n === null || n === undefined ? '' : Number(n).toLocaleString('pt-BR', { maximumFractionDigits: digits }));
export const fmtDate = (d: string | null | undefined) => (d ? `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}` : '');
export const fmtBp = (bp: number | null | undefined) => (bp ? fmtNum(Number(bp) / 100, 2) : '');
