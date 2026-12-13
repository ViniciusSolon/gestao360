/**
 * Carteira de clientes (recompra): regras puras, sem banco.
 *
 * D = data prevista da próxima compra = última compra + ciclo (dias).
 *  - Situação do ciclo: "em_dia" (antes de D-7), "a_vencer" (D-7 até D), "atrasado"
 *    (depois de D) e "inativo" (90+ dias sem comprar: fora da carteira ativa).
 *  - Tempo sem comprar (independe do ciclo): 0–29, 30–59, 60–89, 90+.
 * Datas em dias corridos no fuso de São Paulo (as compras são guardadas como date).
 */

export const A_VENCER_DIAS = 7;
export const INATIVO_DIAS = 90;
export const RISCO_GESTOR_DIAS = 3;

export type CycleStatus = 'nunca_comprou' | 'em_dia' | 'a_vencer' | 'atrasado' | 'inativo';
export type IdleBand = 'ate29' | 'd30' | 'd60' | 'd90' | null;

const DAY = 86_400_000;

/** Hoje (yyyy-mm-dd) no fuso de São Paulo (UTC−3, sem horário de verão). */
export function todaySP(now = new Date()): string {
  return new Date(now.getTime() - 3 * 3600_000).toISOString().slice(0, 10);
}

export function addDays(iso: string, n: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

export function diffDays(a: string, b: string): number {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY);
}

/** 9h da manhã de São Paulo daquele dia, em ISO (hora das tarefas automáticas). */
export function nineAmSP(iso: string): string {
  return `${iso}T12:00:00.000Z`;
}

export function isoDate(v: string | Date | null | undefined): string | null {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  // pg devolve date como Date à meia-noite local do processo: usa os campos locais
  return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
}

export interface CycleInfo {
  nextOn: string | null;
  daysToNext: number | null;
  idleDays: number | null;
  status: CycleStatus;
  band: IdleBand;
}

export function cycleOf(lastOn: string | null, cycleDays: number, today: string): CycleInfo {
  if (!lastOn) return { nextOn: null, daysToNext: null, idleDays: null, status: 'nunca_comprou', band: null };
  const nextOn = addDays(lastOn, cycleDays);
  const idleDays = diffDays(today, lastOn);
  const daysToNext = diffDays(nextOn, today);
  const band: IdleBand = idleDays >= 90 ? 'd90' : idleDays >= 60 ? 'd60' : idleDays >= 30 ? 'd30' : 'ate29';
  let status: CycleStatus;
  if (idleDays >= INATIVO_DIAS) status = 'inativo';
  else if (daysToNext < 0) status = 'atrasado';
  else if (daysToNext <= A_VENCER_DIAS) status = 'a_vencer';
  else status = 'em_dia';
  return { nextOn, daysToNext, idleDays, status, band };
}

export type AutoKind = 'd5' | 'd1' | 'risco' | 'd60';
export interface AutoTask {
  kind: AutoKind;
  key: string;
  title: string;
  type: 'task' | 'call';
  dueOn: string;
  notes: string;
}

/**
 * Tarefas automáticas do ciclo que já devem existir HOJE para um cliente.
 * A chave inclui a data da última compra: comprou de novo = ciclo novo = tarefas novas.
 *  - D-5: levantamento do pedido (de D-5 até D)
 *  - D-1: follow-up do pedido (de D-1 até D)
 *  - Em risco (a partir de D+1, enquanto < 60 dias sem comprar): contato direto
 *  - 60 dias sem comprar: ligação de reativação (gestor acompanha)
 * 90+ dias: nada automático (sai da carteira ativa; reativação é decisão do gestor).
 */
export function dueAutoTasks(customerId: string, name: string, lastOn: string, cycleDays: number, today: string): AutoTask[] {
  const c = cycleOf(lastOn, cycleDays, today);
  if (!c.nextOn || c.idleDays === null || c.daysToNext === null || c.idleDays >= INATIVO_DIAS) return [];
  const D = c.nextOn;
  const key = (k: AutoKind) => `cart:${customerId}:${lastOn}:${k}`;
  const out: AutoTask[] = [];
  if (c.daysToNext <= 5 && c.daysToNext >= 0) {
    out.push({ kind: 'd5', key: key('d5'), type: 'task', dueOn: addDays(D, -5) < today ? today : addDays(D, -5),
      title: `Carteira: levantar o pedido do mês — ${name}`,
      notes: `Próxima compra prevista em ${br(D)}. Revise o histórico (o que comprou, ticket médio) e levante a necessidade: estoque, consumo, o que mudou e prazo de entrega.` });
  }
  if (c.daysToNext <= 1 && c.daysToNext >= 0) {
    out.push({ kind: 'd1', key: key('d1'), type: 'task', dueOn: addDays(D, -1) < today ? today : addDays(D, -1),
      title: `Carteira: follow-up do pedido — ${name}`,
      notes: `Compra prevista para ${br(D)}. Confirme o pedido para não atrasar a entrega.` });
  }
  if (c.daysToNext < 0 && c.idleDays < 60) {
    out.push({ kind: 'risco', key: key('risco'), type: 'call', dueOn: today,
      title: `Carteira: cliente em risco, contato direto hoje — ${name}`,
      notes: `Passou da data prevista (${br(D)}) e não comprou. Entenda o motivo (estoque, preço, prazo, comprou de outro, financeiro, insatisfação) e registre na Carteira.` });
  }
  if (c.idleDays >= 60) {
    out.push({ kind: 'd60', key: key('d60'), type: 'call', dueOn: today,
      title: `Carteira: 60 dias sem comprar, ligar — ${name}`,
      notes: 'Risco alto: ligação (não só mensagem) com oferta de reativação: condição, item de entrada ou pedido menor. O gestor acompanha esta lista toda semana.' });
  }
  return out;
}

export function posVendaKey(purchaseId: string) {
  return `cart:pos:${purchaseId}`;
}

function br(iso: string) {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/** Ciclo sugerido: média dos intervalos entre as últimas compras (mín. 2 intervalos). */
export function suggestedCycle(datesDesc: string[]): number | null {
  const d = datesDesc.slice(0, 7);
  if (d.length < 3) return null;
  const gaps: number[] = [];
  for (let i = 0; i < d.length - 1; i++) {
    const g = diffDays(d[i], d[i + 1]);
    if (g > 0) gaps.push(g);
  }
  if (gaps.length < 2) return null;
  const avg = Math.round(gaps.reduce((s, g) => s + g, 0) / gaps.length);
  return Math.min(365, Math.max(7, avg));
}

export const DELAY_REASONS = {
  estoque: 'Estoque cheio',
  preco: 'Preço',
  prazo: 'Prazo de entrega',
  concorrente: 'Comprou de outro',
  financeiro: 'Problema financeiro',
  insatisfacao: 'Insatisfação',
  outro: 'Outro',
} as const;

/* ---------------- Importação de planilha (CSV do ERP) ---------------- */

export interface CsvRow {
  line: number;
  cnpj: string | null;
  name: string | null;
  date: string;
  amountCents: number;
  reference: string;
  sellerEmail: string | null;
}
export interface CsvError {
  line: number;
  error: string;
}

const HEADERS: Record<string, keyof Omit<CsvRow, 'line'>> = {
  cnpj: 'cnpj', 'cpf/cnpj': 'cnpj', documento: 'cnpj',
  cliente: 'name', nome: 'name', 'razao social': 'name', 'razão social': 'name',
  data: 'date', 'data da compra': 'date', 'data de emissao': 'date', 'data de emissão': 'date', emissao: 'date', emissão: 'date',
  valor: 'amountCents', total: 'amountCents', 'valor total': 'amountCents',
  pedido: 'reference', 'nota fiscal': 'reference', nf: 'reference', 'nf-e': 'reference', numero: 'reference', número: 'reference', referencia: 'reference', referência: 'reference',
  vendedor: 'sellerEmail', 'e-mail do vendedor': 'sellerEmail', 'email do vendedor': 'sellerEmail', vendedor_email: 'sellerEmail',
};

function splitLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/** "1.234,56" | "1234.56" | "R$ 1.234" → centavos. */
export function parseMoney(v: string): number | null {
  let s = v.replace(/R\$|\s/g, '');
  if (!s) return null;
  if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  else s = s.replace(/,/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const cents = Math.round(Number(s) * 100);
  return Number.isFinite(cents) && cents <= 1e13 ? cents : null;
}

/** "31/12/2026" | "2026-12-31" → "2026-12-31". */
export function parseDate(v: string): string | null {
  let m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v);
  let iso: string | null = null;
  if (m) iso = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (m) iso = `${m[1]}-${m[2]}-${m[3]}`;
  if (!iso) return null;
  const t = Date.parse(`${iso}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

export function parsePurchasesCsv(text: string, normalizeCnpj: (s: string) => string, isValidCnpj: (s: string) => boolean) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const headerLine = lines.findIndex((l) => l.trim() !== '');
  if (headerLine < 0) return { rows: [] as CsvRow[], errors: [{ line: 1, error: 'Planilha vazia' }] as CsvError[] };
  const head = lines[headerLine];
  const sep = (head.match(/;/g)?.length ?? 0) >= (head.match(/,/g)?.length ?? 0) ? ';' : ',';
  const cols = splitLine(head, sep).map((h) => HEADERS[h.toLowerCase().trim()] ?? null);
  const errors: CsvError[] = [];
  for (const need of ['date', 'amountCents', 'reference'] as const) {
    if (!cols.includes(need)) errors.push({ line: headerLine + 1, error: `Falta a coluna ${need === 'date' ? '"data"' : need === 'amountCents' ? '"valor"' : '"pedido" (ou "nota fiscal")'}` });
  }
  if (!cols.includes('cnpj') && !cols.includes('name')) errors.push({ line: headerLine + 1, error: 'Falta a coluna "cnpj" ou "cliente"' });
  if (errors.length) return { rows: [] as CsvRow[], errors };
  const rows: CsvRow[] = [];
  for (let i = headerLine + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cells = splitLine(lines[i], sep);
    const get = (k: keyof Omit<CsvRow, 'line'>) => {
      const idx = cols.indexOf(k);
      return idx >= 0 ? (cells[idx] ?? '').trim() : '';
    };
    const line = i + 1;
    const rawCnpj = get('cnpj');
    const cnpj = rawCnpj ? normalizeCnpj(rawCnpj) : null;
    if (cnpj && !isValidCnpj(cnpj)) { errors.push({ line, error: `CNPJ inválido: ${rawCnpj}` }); continue; }
    const name = get('name').slice(0, 160) || null;
    if (!cnpj && !name) { errors.push({ line, error: 'Sem CNPJ e sem nome do cliente' }); continue; }
    const date = parseDate(get('date'));
    if (!date) { errors.push({ line, error: `Data inválida: ${get('date') || '(vazia)'}` }); continue; }
    const amountCents = parseMoney(get('amountCents'));
    if (amountCents === null) { errors.push({ line, error: `Valor inválido: ${get('amountCents') || '(vazio)'}` }); continue; }
    const reference = get('reference').slice(0, 60);
    if (!reference) { errors.push({ line, error: 'Sem número do pedido/NF (evita importar duas vezes)' }); continue; }
    const se = get('sellerEmail').toLowerCase();
    rows.push({ line, cnpj, name, date, amountCents, reference, sellerEmail: se && /^[^@\s]+@[^@\s]+$/.test(se) ? se : null });
  }
  return { rows, errors };
}
