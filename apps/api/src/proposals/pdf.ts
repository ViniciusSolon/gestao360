/**
 * PDF da proposta com a identidade visual da empresa (migration 048).
 *
 * Dois modelos:
 *  - "moderno": faixa escura com logo e frase, seções numeradas (01 Dados do cliente,
 *    02 Produtos, 03 Resumo financeiro, 04 Condições comerciais) e caixa de total em destaque;
 *  - "classico": estilo de pedido de ERP, cabeçalho com dados da empresa, faixas coloridas
 *    (PRODUTOS, TOTAL GERAL, FORMA DE PAGAMENTO, OUTRAS INFORMAÇÕES) e tabela por item.
 *
 * Os valores vêm SEMPRE do que está gravado na proposta (preço, desconto, tributo, total).
 * O tributo de cada item é refeito com a mesma conta do servidor (priceItem) só para
 * exibir — nada aqui muda valor. Não separamos IPI/ICMS: o sistema guarda uma alíquota só.
 */
import PDFDocument from 'pdfkit';
import { formatCnpj } from '../lib/cnpj.js';
import { priceItem, reformChargedAt, storedItemTaxes, taxSummary, TAX_KEYS, TAX_LABEL, type TaxBreakdown, type TaxSummaryLine } from '../lib/pricing.js';

export const TEMPLATES = ['moderno', 'classico'] as const;
export const FONTS = ['helvetica', 'times', 'courier'] as const;
export type Template = (typeof TEMPLATES)[number];
export type FontName = (typeof FONTS)[number];

export interface BrandingCompany {
  legalName?: string;
  cnpj?: string;
  ie?: string;
  address?: string;
  phone?: string;
  email?: string;
  site?: string;
  slogan?: string;
  headline?: string;
  footer?: string;
}

export interface BrandingOptions {
  showImages: boolean;
  showSku: boolean;
  showNcm: boolean;
  showTaxes: boolean;
  showSeller: boolean;
  showDiscount: boolean;
}

export const DEFAULT_OPTIONS: BrandingOptions = {
  showImages: true, showSku: true, showNcm: true, showTaxes: true, showSeller: true, showDiscount: true,
};

export interface Branding {
  template: Template;
  primaryColor: string;
  accentColor: string;
  font: FontName;
  logo: { mime: string; data: Buffer } | null;
  company: BrandingCompany;
  options: BrandingOptions;
}

export const DEFAULT_BRANDING: Omit<Branding, 'company'> = {
  template: 'moderno', primaryColor: '#0f2a4a', accentColor: '#22c55e', font: 'helvetica', logo: null, options: DEFAULT_OPTIONS,
};

/** Linha do banco (proposal_branding) → Branding; sem linha, o padrão com o nome da empresa. */
export function brandingFromRow(row: any | null | undefined, tenantName: string): Branding {
  const company: BrandingCompany = { ...(row?.company ?? {}) };
  if (!company.legalName) company.legalName = tenantName;
  if (!row) return { ...DEFAULT_BRANDING, company };
  return {
    template: TEMPLATES.includes(row.template) ? row.template : 'moderno',
    primaryColor: row.primary_color ?? DEFAULT_BRANDING.primaryColor,
    accentColor: row.accent_color ?? DEFAULT_BRANDING.accentColor,
    font: FONTS.includes(row.font) ? row.font : 'helvetica',
    logo: row.logo && row.logo_mime ? { mime: row.logo_mime, data: row.logo } : null,
    company,
    options: { ...DEFAULT_OPTIONS, ...(row.options ?? {}) },
  };
}

export interface ProposalPdfData {
  proposal: any;
  lead: { name: string; company?: string | null; cnpj?: string | null; email?: string | null; phone?: string | null };
  seller?: { name: string; email?: string | null } | null;
  items: any[];
  /** fotos dos produtos (PNG/JPEG) por product_id */
  images?: Map<string, Buffer>;
}

const FONT_FILES: Record<FontName, [string, string]> = {
  helvetica: ['Helvetica', 'Helvetica-Bold'],
  times: ['Times-Roman', 'Times-Bold'],
  courier: ['Courier', 'Courier-Bold'],
};

export const brl = (cents: number | string) =>
  (Number(cents) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dateBr = (v: any) => (v ? new Date(v).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '');
const pct = (bp: number) => `${(Number(bp) / 100).toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;
const qty = (q: any) => Number(q).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
const phoneBr = (p?: string | null) => {
  const d = String(p ?? '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return p ?? '';
};
const cnpjOf = (v?: string | null) => {
  if (!v) return '';
  const d = v.replace(/\D/g, '');
  return d.length === 14 ? formatCnpj(d) : v;
};

/** Texto escuro ou claro, conforme a cor de fundo (contraste). */
function onColor(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 0.4 ? '#0f172a' : '#ffffff';
}

/** Mistura a cor com branco (para fundos claros). */
function tint(hex: string, amount: number) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (v: number) => Math.round(v + (255 - v) * amount).toString(16).padStart(2, '0');
  return `#${mix((n >> 16) & 255)}${mix((n >> 8) & 255)}${mix(n & 255)}`;
}

/** Impostos que somam no total (por fora) no item, com a mesma conta da criação (só para exibir). */
function itemTax(it: any): number {
  return storedItemTaxes(it)?.taxCents ?? 0;
}

type TaxGroup = 'added' | 'included' | 'informative';
const RATE_COL: Record<keyof TaxBreakdown, string> = {
  other: 'tax_rate_bp', ipi: 'ipi_bp', is: 'is_bp', cbs: 'cbs_bp', ibs: 'ibs_bp', icms: 'icms_bp', pisCofins: 'pis_cofins_bp',
};
const GROUP_SUFFIX: Record<TaxGroup, string> = { added: '', included: ' (INCL.)', informative: ' (INF.)' };

/** Impostos presentes na proposta, na ordem de exibição, com o grupo (soma / incluso / informativo). */
function presentTaxes(items: any[]): { key: keyof TaxBreakdown; group: TaxGroup }[] {
  const sum = taxSummary(items);
  const out: { key: keyof TaxBreakdown; group: TaxGroup }[] = [];
  for (const g of ['added', 'included', 'informative'] as const) for (const l of sum[g]) out.push({ key: l.key, group: g });
  return out;
}

const ratesText = (lines: TaxSummaryLine[]) => lines.map((l) => `${l.label} ${l.rates.map(pct).join('/')}`).join(' · ');

/** Linhas de rodapé dos impostos que NÃO somam no total. */
function nonAddedNotes(items: any[], withRates: boolean): string[] {
  const s = taxSummary(items);
  const fmt = (lines: TaxSummaryLine[]) => lines.map((l) => `${l.label}${withRates ? ` ${l.rates.map(pct).join('/')}` : ''} ${brl(l.cents)}`).join(' · ');
  return [
    s.included.length ? `Inclusos no preço (destacados): ${fmt(s.included)}` : '',
    s.informative.length ? `Reforma tributária, fase de teste 2026 (informativo, compensado; não soma): ${fmt(s.informative)}` : '',
  ].filter(Boolean);
}

type Doc = PDFKit.PDFDocument;

interface Ctx {
  doc: Doc;
  b: Branding;
  d: ProposalPdfData;
  regular: string;
  bold: string;
  left: number;
  right: number;
  width: number;
  bottom: number;
}

/** Desenha imagem sem derrubar o PDF se o arquivo tiver algo que o pdfkit não lê. */
function safeImage(doc: Doc, data: Buffer | undefined, x: number, y: number, opts: PDFKit.Mixins.ImageOption) {
  if (!data) return false;
  try {
    doc.image(data, x, y, opts);
    return true;
  } catch {
    return false;
  }
}

function ensureSpace(ctx: Ctx, h: number, onNewPage?: () => void) {
  if (ctx.doc.y + h > ctx.bottom) {
    ctx.doc.addPage();
    ctx.doc.y = ctx.doc.page.margins.top;
    onNewPage?.();
  }
}

function companyLine(c: BrandingCompany) {
  return [c.legalName, c.cnpj && `CNPJ ${cnpjOf(c.cnpj)}`, c.phone && phoneBr(c.phone), c.email, c.site].filter(Boolean).join('  ·  ');
}

const DISCLAIMER = 'Tributos estimados com base no cadastro do produto. Não substitui documento fiscal.';

/** Rodapé com número da página (desenhado no fim, em todas as páginas). */
function footers(ctx: Ctx, leftText: string) {
  const { doc } = ctx;
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const saved = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - 30;
    doc.moveTo(ctx.left, y - 6).lineTo(ctx.right, y - 6).lineWidth(0.5).strokeColor('#e2e8f0').stroke();
    doc.font(ctx.regular).fontSize(7).fillColor('#64748b');
    doc.text(leftText, ctx.left, y, { width: ctx.width - 80, lineBreak: false, ellipsis: true });
    doc.text(`Página ${i - range.start + 1} de ${range.count}`, ctx.right - 80, y, { width: 80, align: 'right', lineBreak: false });
    doc.page.margins.bottom = saved;
  }
}

/** Linhas dos impostos que somam no total; se a soma não bater com a proposta (dado antigo), mostra o total gravado. */
function addedTaxRows(items: any[], p: any): [string, string][] {
  const added = taxSummary(items).added;
  const total = added.reduce((s, l) => s + l.cents, 0);
  if (!added.length) return Number(p.tax_cents) > 0 ? [['Impostos', brl(p.tax_cents)]] : [];
  if (total !== Number(p.tax_cents)) return [['Impostos', brl(p.tax_cents)]];
  return added.map((l) => [l.label, brl(l.cents)]);
}

// ───────────────────────────── Moderno ─────────────────────────────

function renderModerno(ctx: Ctx) {
  const { doc, b, d } = ctx;
  const p = d.proposal;
  const c = b.company;
  const o = b.options;
  const primary = b.primaryColor;
  const accent = b.accentColor;
  const onPrimary = onColor(primary);
  const pageW = doc.page.width;

  // Faixa do topo
  const bandH = 92;
  doc.rect(0, 0, pageW, bandH).fill(primary);
  doc.rect(0, bandH, pageW, 4).fill(accent);
  let leftEnd = ctx.left;
  if (b.logo && safeImage(doc, b.logo.data, ctx.left, 18, { fit: [160, 52], valign: 'center' })) {
    leftEnd = ctx.left + 170;
  } else {
    doc.font(ctx.bold).fontSize(18).fillColor(onPrimary).text(c.legalName ?? '', ctx.left, 30, { width: 300, lineBreak: false, ellipsis: true });
  }
  if (c.slogan) {
    doc.font(ctx.regular).fontSize(8.5).fillColor(onPrimary).opacity(0.85)
      .text(c.slogan, ctx.left, 74, { width: 330, lineBreak: false, ellipsis: true }).opacity(1);
  }
  void leftEnd;
  doc.font(ctx.bold).fontSize(9).fillColor(accent).text('PROPOSTA COMERCIAL', ctx.right - 200, 28, { width: 200, align: 'right', characterSpacing: 1 });
  doc.font(ctx.regular).fontSize(8).fillColor(onPrimary).text('Referência', ctx.right - 200, 44, { width: 200, align: 'right' });
  doc.font(ctx.bold).fontSize(18).fillColor(onPrimary).text(String(p.number), ctx.right - 200, 55, { width: 200, align: 'right' });

  // Título
  doc.y = bandH + 26;
  doc.font(ctx.bold).fontSize(20).fillColor(primary).text(c.headline || 'Proposta comercial', ctx.left, doc.y, { width: ctx.width });
  const sub = [dateBr(p.created_at), p.valid_until && `Validade: até ${dateBr(p.valid_until)}`, p.expected_close_date && `Previsão: ${dateBr(p.expected_close_date)}`]
    .filter(Boolean).join('   |   ');
  doc.moveDown(0.2).font(ctx.regular).fontSize(9.5).fillColor('#64748b').text(sub, ctx.left, doc.y, { width: ctx.width });

  const section = (n: string, title: string, need = 60) => {
    ensureSpace(ctx, need);
    doc.moveDown(1.2);
    const y = doc.y;
    doc.font(ctx.bold).fontSize(11).fillColor(accent).text(n, ctx.left, y, { continued: true })
      .fillColor(primary).text(`  /  ${title}`);
    doc.moveDown(0.5);
  };

  // 01 Dados do cliente
  section('01', 'DADOS DO CLIENTE', 110);
  {
    const y0 = doc.y;
    const pad = 12;
    const colW = (ctx.width - pad * 3) / 2;
    const leftLines: [string, boolean][] = [
      [d.lead.company || d.lead.name, true],
      ...(d.lead.cnpj ? [[`CNPJ: ${cnpjOf(d.lead.cnpj)}`, false] as [string, boolean]] : []),
    ];
    const rightLines: [string, boolean][] = [
      [d.lead.company ? d.lead.name : 'Contato', true],
      ...(d.lead.phone ? [[phoneBr(d.lead.phone), false] as [string, boolean]] : []),
      ...(d.lead.email ? [[d.lead.email, false] as [string, boolean]] : []),
    ];
    const lineH = 14;
    const h = pad * 2 + Math.max(leftLines.length, rightLines.length) * lineH;
    doc.roundedRect(ctx.left, y0, ctx.width, h, 6).fill('#f1f5f9');
    const write = (lines: [string, boolean][], x: number) =>
      lines.forEach(([t, bold], i) =>
        doc.font(bold ? ctx.bold : ctx.regular).fontSize(bold ? 10.5 : 9).fillColor(bold ? '#0f172a' : '#475569')
          .text(t, x, y0 + pad + i * lineH, { width: colW, lineBreak: false, ellipsis: true }));
    write(leftLines, ctx.left + pad);
    write(rightLines, ctx.left + pad * 2 + colW);
    doc.y = y0 + h;
  }

  // 02 Produtos
  section('02', 'PRODUTOS', 90);
  {
    const cols = o.showTaxes
      ? [{ k: 'p', w: 0.46 }, { k: 'q', w: 0.1 }, { k: 'u', w: 0.15 }, { k: 't', w: 0.12 }, { k: 's', w: 0.17 }]
      : [{ k: 'p', w: 0.55 }, { k: 'q', w: 0.11 }, { k: 'u', w: 0.16 }, { k: 's', w: 0.18 }];
    const labels: Record<string, string> = { p: 'Produto', q: 'Qtd.', u: 'Unitário', t: 'Impostos', s: 'Subtotal' };
    const xs: number[] = [];
    let acc = ctx.left;
    for (const col of cols) { xs.push(acc); acc += col.w * ctx.width; }
    const ws = cols.map((col) => col.w * ctx.width);
    const header = () => {
      const y = doc.y;
      doc.rect(ctx.left, y, ctx.width, 22).fill(primary);
      cols.forEach((col, i) =>
        doc.font(ctx.bold).fontSize(8.5).fillColor(onPrimary)
          .text(labels[col.k], xs[i] + 8, y + 7, { width: ws[i] - 16, align: i === 0 ? 'left' : 'right', lineBreak: false }));
      doc.y = y + 22;
    };
    header();
    d.items.forEach((it, idx) => {
      const img = o.showImages && it.product_id ? d.images?.get(it.product_id) : undefined;
      const sub = [
        o.showSku && it.sku && `Cód. ${it.sku}`,
        o.showNcm && it.ncm && `NCM ${it.ncm}`,
        o.showDiscount && Number(it.discount_bp) > 0 && `Desconto ${pct(it.discount_bp)}`,
      ].filter(Boolean).join('   ·   ');
      const imgW = img ? 40 : 0;
      const textX = xs[0] + 8 + (img ? imgW + 8 : 0);
      const textW = ws[0] - 16 - (img ? imgW + 8 : 0);
      doc.font(ctx.bold).fontSize(9.5);
      const nameH = doc.heightOfString(String(it.description), { width: textW });
      const rowH = Math.max(img ? imgW + 12 : 0, 12 + nameH + (sub ? 13 : 0));
      ensureSpace(ctx, rowH, header);
      const y = doc.y;
      if (idx % 2 === 1) doc.rect(ctx.left, y, ctx.width, rowH).fill('#f8fafc');
      if (img) safeImage(doc, img, xs[0] + 8, y + 6, { fit: [imgW, imgW], align: 'center', valign: 'center' });
      doc.font(ctx.bold).fontSize(9.5).fillColor('#0f172a').text(String(it.description), textX, y + 6, { width: textW });
      if (sub) doc.font(ctx.regular).fontSize(7.5).fillColor('#64748b').text(sub, textX, doc.y + 1, { width: textW, lineBreak: false, ellipsis: true });
      const tax = itemTax(it);
      const vals: Record<string, string> = {
        q: qty(it.quantity), u: brl(it.unit_price_cents), t: tax ? brl(tax) : '—', s: brl(it.total_cents),
      };
      cols.forEach((col, i) => {
        if (col.k === 'p') return;
        doc.font(col.k === 's' ? ctx.bold : ctx.regular).fontSize(9).fillColor('#0f172a')
          .text(vals[col.k], xs[i] + 8, y + 6, { width: ws[i] - 16, align: 'right', lineBreak: false });
      });
      doc.y = y + rowH;
      doc.moveTo(ctx.left, doc.y).lineTo(ctx.right, doc.y).lineWidth(0.5).strokeColor('#e2e8f0').stroke();
    });
    const sum = taxSummary(d.items);
    if (o.showTaxes && (sum.added.length || sum.included.length || sum.informative.length)) {
      const parts = [
        sum.added.length ? `Impostos (somam no total): ${ratesText(sum.added)}` : '',
        sum.included.length ? `Inclusos no preço: ${ratesText(sum.included)}` : '',
        sum.informative.length ? `2026, informativo: ${ratesText(sum.informative)}` : '',
      ].filter(Boolean);
      doc.moveDown(0.4).font(ctx.regular).fontSize(7.5).fillColor('#64748b')
        .text(`${parts.join('   |   ')}. Estimativa sobre o valor com desconto.`, ctx.left, doc.y, { width: ctx.width });
    }
  }

  // 03 Resumo financeiro
  section('03', 'RESUMO FINANCEIRO', 120);
  {
    const y0 = doc.y;
    const gap = 12;
    const leftW = ctx.width * 0.55;
    const rightW = ctx.width - leftW - gap;
    const rows: [string, string][] = [
      ['Produtos', brl(p.subtotal_cents)],
      ...(Number(p.discount_cents) > 0 ? [['Descontos', `- ${brl(p.discount_cents)}`] as [string, string]] : []),
      ...(o.showTaxes ? addedTaxRows(d.items, p) : []),
      ['Frete', Number(p.freight_cents) > 0 ? brl(p.freight_cents) : 'Sem frete'],
    ];
    const h = Math.max(78, 20 + rows.length * 16);
    doc.roundedRect(ctx.left, y0, leftW, h, 6).fill('#f1f5f9');
    rows.forEach(([k, v], i) => {
      const y = y0 + 12 + i * 16;
      doc.font(ctx.regular).fontSize(9.5).fillColor('#475569').text(k, ctx.left + 12, y, { width: leftW / 2, lineBreak: false });
      doc.font(ctx.bold).fontSize(9.5).fillColor('#0f172a').text(v, ctx.left + leftW / 2, y, { width: leftW / 2 - 12, align: 'right', lineBreak: false });
    });
    const bx = ctx.left + leftW + gap;
    doc.roundedRect(bx, y0, rightW, h, 6).fill(primary);
    doc.font(ctx.bold).fontSize(8.5).fillColor(accent).text('TOTAL DA PROPOSTA', bx + 14, y0 + h / 2 - 20, { width: rightW - 28, characterSpacing: 1, lineBreak: false });
    doc.font(ctx.bold).fontSize(20).fillColor(onPrimary).text(brl(p.total_cents), bx + 14, y0 + h / 2 - 4, { width: rightW - 28, lineBreak: false, ellipsis: true });
    doc.y = y0 + h;
    const notes = o.showTaxes ? nonAddedNotes(d.items, false) : [];
    if (notes.length) doc.moveDown(0.4).font(ctx.regular).fontSize(7.5).fillColor('#64748b').text(notes.join('\n'), ctx.left, doc.y, { width: ctx.width });
  }

  // 04 Condições comerciais
  const conds: [string, string][] = [
    ...(p.payment_terms ? [['Pagamento', String(p.payment_terms)] as [string, string]] : []),
    ...(p.valid_until ? [['Validade', `Proposta válida até ${dateBr(p.valid_until)}`] as [string, string]] : []),
    ...(o.showSeller && d.seller ? [['Vendedor', [d.seller.name, d.seller.email].filter(Boolean).join(' · ')] as [string, string]] : []),
    ...(p.notes ? [['Observações', String(p.notes)] as [string, string]] : []),
  ];
  if (conds.length) {
    section('04', 'CONDIÇÕES COMERCIAIS', 70);
    for (const [k, v] of conds) {
      ensureSpace(ctx, 30);
      const y = doc.y;
      doc.font(ctx.bold).fontSize(9.5).fillColor(primary).text(k, ctx.left, y, { width: 100 });
      doc.font(ctx.regular).fontSize(9.5).fillColor('#334155').text(v, ctx.left + 105, y, { width: ctx.width - 105 });
      doc.y = Math.max(doc.y, y + 14) + 6;
    }
  }

  doc.moveDown(1.2);
  ensureSpace(ctx, 30);
  doc.font(ctx.regular).fontSize(7.5).fillColor('#94a3b8').text([c.footer, DISCLAIMER].filter(Boolean).join('\n'), ctx.left, doc.y, { width: ctx.width });
  footers(ctx, companyLine(c));
}

// ───────────────────────────── Clássico ─────────────────────────────

function renderClassico(ctx: Ctx) {
  const { doc, b, d } = ctx;
  const p = d.proposal;
  const c = b.company;
  const o = b.options;
  const primary = b.primaryColor;
  const onPrimary = onColor(primary);
  const border = '#94a3b8';
  const light = tint(primary, 0.88);

  // Cabeçalho com os dados da empresa
  const y0 = ctx.doc.page.margins.top;
  const headH = 86;
  doc.rect(ctx.left, y0, ctx.width, headH).lineWidth(0.8).strokeColor(border).stroke();
  const hasLogo = !!b.logo && safeImage(doc, b.logo.data, ctx.left + 10, y0 + 8, { fit: [150, 70], align: 'center', valign: 'center' });
  const infoX = ctx.left + (hasLogo ? 175 : 12);
  const infoW = ctx.right - infoX - 10;
  doc.font(ctx.bold).fontSize(11).fillColor('#0f172a').text(c.legalName ?? '', infoX, y0 + 10, { width: infoW, lineBreak: false, ellipsis: true });
  const info = [
    [c.ie && `IE: ${c.ie}`, c.cnpj && `CNPJ: ${cnpjOf(c.cnpj)}`].filter(Boolean).join('     '),
    c.address ?? '',
    [c.phone && `Telefone: ${phoneBr(c.phone)}`, c.email && `E-mail: ${c.email}`].filter(Boolean).join('     '),
    c.site ?? '',
  ].filter(Boolean);
  info.forEach((t, i) => doc.font(ctx.regular).fontSize(8.5).fillColor('#334155').text(t, infoX, y0 + 27 + i * 12, { width: infoW, lineBreak: false, ellipsis: true }));

  const band = (title: string, need = 50) => {
    ensureSpace(ctx, need);
    doc.moveDown(0.6);
    const y = doc.y;
    doc.rect(ctx.left, y, ctx.width, 18).fill(primary);
    doc.font(ctx.bold).fontSize(9.5).fillColor(onPrimary).text(title, ctx.left, y + 5, { width: ctx.width, align: 'center', lineBreak: false });
    doc.y = y + 18;
  };

  doc.y = y0 + headH;
  band(`PROPOSTA: ${p.number}`);

  // Dados do cliente (duas colunas, rótulo: valor)
  {
    const leftRows: [string, string][] = [
      ['Cliente', d.lead.company || d.lead.name],
      ['CNPJ', cnpjOf(d.lead.cnpj)],
      ['Contato', d.lead.name],
      ['Telefone', phoneBr(d.lead.phone)],
      ['E-mail', d.lead.email ?? ''],
      ...(o.showSeller && d.seller ? [['Vendedor', d.seller.name] as [string, string]] : []),
    ];
    const rightRows: [string, string][] = [
      ['Data inclusão', dateBr(p.created_at)],
      ['Validade', dateBr(p.valid_until)],
      ...(p.expected_close_date ? [['Previsão', dateBr(p.expected_close_date)] as [string, string]] : []),
    ];
    const y = doc.y + 4;
    const lineH = 13;
    const h = Math.max(leftRows.length, rightRows.length) * lineH + 10;
    doc.rect(ctx.left, y, ctx.width, h).lineWidth(0.8).strokeColor(border).stroke();
    const colW = ctx.width * 0.62;
    const draw = (rows: [string, string][], x: number, w: number) =>
      rows.forEach(([k, v], i) => {
        const yy = y + 6 + i * lineH;
        doc.font(ctx.bold).fontSize(8.5).fillColor('#0f172a').text(`${k}:`, x, yy, { width: 70, lineBreak: false });
        doc.font(ctx.regular).fontSize(8.5).fillColor('#334155').text(v || '—', x + 72, yy, { width: w - 80, lineBreak: false, ellipsis: true });
      });
    draw(leftRows, ctx.left + 8, colW);
    draw(rightRows, ctx.left + colW + 8, ctx.width - colW);
    doc.y = y + h;
  }

  band('PRODUTOS', 120);
  {
    const cols = [
      ...(o.showImages ? [{ k: 'img', l: 'IMAGEM', w: 0.16 }] : []),
      { k: 'q', l: 'QTDE', w: 0.1 },
      { k: 'u', l: 'VALOR UNITÁRIO', w: 0.16 },
      ...(o.showDiscount ? [{ k: 'd', l: '% DESC.', w: 0.1 }] : []),
      ...(o.showTaxes ? presentTaxes(d.items).map((t) => ({ k: `tax:${t.key}`, l: `${TAX_LABEL[t.key].toUpperCase()}${GROUP_SUFFIX[t.group]}`, w: 0.13 })) : []),
      { k: 's', l: 'VALOR TOTAL', w: 0.17 },
    ];
    const sum = cols.reduce((s, x) => s + x.w, 0);
    const ws = cols.map((x) => (x.w / sum) * ctx.width);
    const xs: number[] = [];
    let acc = ctx.left;
    for (const w of ws) { xs.push(acc); acc += w; }

    d.items.forEach((it, idx) => {
      const img = o.showImages && it.product_id ? d.images?.get(it.product_id) : undefined;
      const details: [string, string][] = [
        ['Item', String(idx + 1)],
        ...(o.showSku && it.sku ? [['Código', String(it.sku)] as [string, string]] : []),
        ['Descrição', String(it.description)],
        ...(o.showNcm && it.ncm ? [['NCM', String(it.ncm)] as [string, string]] : []),
      ];
      doc.font(ctx.regular).fontSize(8.5);
      const descH = doc.heightOfString(String(it.description), { width: ctx.width - 90 });
      const valueH = o.showImages ? 58 : 18;
      const detailsH = (details.length - 1) * 13 + Math.max(13, descH + 3) + 6;
      const blockH = 16 + valueH + detailsH;
      ensureSpace(ctx, blockH + 8);
      const y = doc.y + 6;
      // cabeçalho da tabela do item
      doc.rect(ctx.left, y, ctx.width, 16).fill(light);
      cols.forEach((col, i) =>
        doc.font(ctx.bold).fontSize(col.k.startsWith('tax:') ? 6.5 : 7.5).fillColor('#0f172a').text(col.l, xs[i] + 1, y + 5, { width: ws[i] - 2, align: 'center', lineBreak: false, ellipsis: true }));
      // valores
      const taxes = storedItemTaxes(it)?.taxes;
      const vals: Record<string, string> = {
        q: qty(it.quantity), u: brl(it.unit_price_cents), d: pct(it.discount_bp), s: brl(it.total_cents),
      };
      for (const k of TAX_KEYS) {
        const bp = Number(it[RATE_COL[k]] ?? 0);
        vals[`tax:${k}`] = bp ? `${pct(bp)}\n${brl(taxes?.[k] ?? 0)}` : '—';
      }
      const vy = y + 16;
      cols.forEach((col, i) => {
        if (col.k === 'img') {
          if (img) safeImage(doc, img, xs[i] + 6, vy + 4, { fit: [ws[i] - 12, valueH - 8], align: 'center', valign: 'center' });
          return;
        }
        const isTax = col.k.startsWith('tax:');
        const v = vals[col.k] ?? '';
        doc.font(col.k === 's' ? ctx.bold : ctx.regular).fontSize(isTax ? 7.5 : 8.5).fillColor('#0f172a')
          .text(v, xs[i] + 2, vy + valueH / 2 - (v.includes('\n') ? 8 : 4), { width: ws[i] - 4, align: 'center' });
      });
      // grade
      doc.lineWidth(0.6).strokeColor(border);
      doc.rect(ctx.left, y, ctx.width, 16 + valueH).stroke();
      for (let i = 1; i < xs.length; i++) doc.moveTo(xs[i], y).lineTo(xs[i], y + 16 + valueH).stroke();
      doc.moveTo(ctx.left, vy).lineTo(ctx.right, vy).stroke();
      // detalhes
      let dy = vy + valueH + 4;
      for (const [k, v] of details) {
        doc.font(ctx.bold).fontSize(8.5).fillColor('#0f172a').text(`${k}:`, ctx.left + 6, dy, { width: 70, lineBreak: false });
        doc.font(ctx.regular).fontSize(8.5).fillColor('#334155').text(v, ctx.left + 80, dy, { width: ctx.width - 90 });
        dy = Math.max(doc.y, dy + 13);
      }
      doc.rect(ctx.left, y, ctx.width, dy - y + 2).lineWidth(0.6).strokeColor(border).stroke();
      doc.y = dy + 2;
    });
  }

  band('TOTAL GERAL', 70);
  {
    const cells: [string, string][] = [
      ['Produtos', brl(p.subtotal_cents)],
      ...(o.showDiscount || Number(p.discount_cents) > 0 ? [['Descontos', brl(p.discount_cents)] as [string, string]] : []),
      ...(o.showTaxes ? addedTaxRows(d.items, p) : []),
      ['Frete', brl(p.freight_cents)],
      ['TOTAL', brl(p.total_cents)],
    ];
    const y = doc.y + 4;
    const w = ctx.width / cells.length;
    doc.rect(ctx.left, y, ctx.width, 34).lineWidth(0.8).strokeColor(border).stroke();
    cells.forEach(([k, v], i) => {
      const x = ctx.left + i * w;
      const last = i === cells.length - 1;
      if (last) doc.rect(x, y, w, 34).fill(light);
      if (i) doc.moveTo(x, y).lineTo(x, y + 34).lineWidth(0.6).strokeColor(border).stroke();
      doc.font(ctx.bold).fontSize(7.5).fillColor('#475569').text(k.toUpperCase(), x, y + 6, { width: w, align: 'center', lineBreak: false });
      doc.font(ctx.bold).fontSize(last ? 11 : 9).fillColor('#0f172a').text(v, x, y + 18, { width: w, align: 'center', lineBreak: false });
    });
    doc.y = y + 34;
    const notes = o.showTaxes ? nonAddedNotes(d.items, true) : [];
    if (notes.length) doc.font(ctx.regular).fontSize(7.5).fillColor('#475569').text(notes.join('\n'), ctx.left, doc.y + 4, { width: ctx.width });
  }

  const textBox = (title: string, text: string) => {
    band(title, 60);
    doc.font(ctx.regular).fontSize(9);
    const h = doc.heightOfString(text, { width: ctx.width - 16 }) + 12;
    ensureSpace(ctx, h + 4);
    const y = doc.y + 4;
    doc.rect(ctx.left, y, ctx.width, h).lineWidth(0.8).strokeColor(border).stroke();
    doc.font(ctx.regular).fontSize(9).fillColor('#334155').text(text, ctx.left + 8, y + 6, { width: ctx.width - 16 });
    doc.y = y + h;
  };
  if (p.payment_terms) textBox('FORMA DE PAGAMENTO', String(p.payment_terms));
  const other = [p.notes && `Observações: ${p.notes}`, o.showSeller && d.seller?.email && `Vendedor: ${d.seller.name} · ${d.seller.email}`]
    .filter(Boolean).join('\n');
  if (other) textBox('OUTRAS INFORMAÇÕES', other);

  doc.moveDown(0.8);
  ensureSpace(ctx, 30);
  const validity = p.valid_until ? `*Validade da proposta: até ${dateBr(p.valid_until)}` : '';
  doc.font(ctx.bold).fontSize(8.5).fillColor('#0f172a').text(validity, ctx.left, doc.y, { width: ctx.width });
  doc.font(ctx.regular).fontSize(7.5).fillColor('#94a3b8').text([c.footer, DISCLAIMER].filter(Boolean).join('\n'), ctx.left, doc.y + 2, { width: ctx.width });
  footers(ctx, companyLine(c));
}

export function renderProposalPdf(data: ProposalPdfData, branding: Branding): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4', margin: 40, bufferPages: true,
      info: { Title: `Proposta ${data.proposal.number}`, Author: branding.company.legalName ?? '' },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (ch: Buffer) => chunks.push(ch));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      const [regular, bold] = FONT_FILES[branding.font] ?? FONT_FILES.helvetica;
      const ctx: Ctx = {
        doc, b: branding, d: data, regular, bold,
        left: 40, right: doc.page.width - 40, width: doc.page.width - 80, bottom: doc.page.height - 50,
      };
      if (branding.template === 'classico') renderClassico(ctx);
      else renderModerno(ctx);
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

/** Proposta de exemplo para a pré-visualização na tela de modelo. */
export function sampleProposal(): ProposalPdfData {
  const now = new Date();
  const valid = new Date(now.getTime() + 7 * 86400_000);
  const items = [
    { description: 'Lixeira 120 L com pedal', quantity: 10, unit_price_cents: 28900, discount_bp: 500, ipi_bp: 325, icms_bp: 1800, sku: 'LX-120', ncm: '39249000' },
    { description: 'Contêiner 240 L com rodas', quantity: 4, unit_price_cents: 54900, discount_bp: 0, ipi_bp: 325, icms_bp: 1800, sku: 'CT-240', ncm: '39249000' },
    { description: 'Saco de lixo reforçado 100 L (pacote com 100)', quantity: 20, unit_price_cents: 6490, discount_bp: 0, ipi_bp: 0, icms_bp: 1200, sku: 'SC-100', ncm: '39232190' },
  ].map((it, i) => {
    const row = { ...it, tax_rate_bp: 0, pis_cofins_bp: 0, cbs_bp: 90, ibs_bp: 10, is_bp: 0, reform_charged: reformChargedAt(), product_id: null };
    const pr = priceItem(
      { id: `s${i}`, name: it.description, priceCents: it.unit_price_cents, taxRateBp: 0, ipiBp: it.ipi_bp, icmsBp: it.icms_bp, cbsBp: 90, ibsBp: 10 },
      { productId: `s${i}`, quantity: it.quantity, discountBp: it.discount_bp }, { reformCharged: row.reform_charged },
    );
    return { ...row, total_cents: pr.totalCents, _gross: pr.grossCents, _disc: pr.discountCents, _tax: pr.taxCents };
  });
  const subtotal = items.reduce((s, i) => s + i._gross, 0);
  const discount = items.reduce((s, i) => s + i._disc, 0);
  const tax = items.reduce((s, i) => s + i._tax, 0);
  const freight = 15000;
  return {
    proposal: {
      number: 1024, created_at: now, valid_until: valid, expected_close_date: null,
      subtotal_cents: subtotal, discount_cents: discount, tax_cents: tax, freight_cents: freight,
      total_cents: subtotal - discount + tax + freight,
      payment_terms: '28/35/42 dias no boleto', notes: 'Exemplo de proposta para visualizar o modelo.',
    },
    lead: { name: 'Maria Souza', company: 'Cliente Exemplo Ltda', cnpj: '11222333000181', email: 'compras@exemplo.com.br', phone: '11987654321' },
    seller: { name: 'Vendedor Exemplo', email: 'vendas@suaempresa.com.br' },
    items,
  };
}
