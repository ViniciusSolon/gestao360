/**
 * Monta a NF-e (modelo 55) no formato da API da Focus NFe a partir do pedido.
 *
 * Regras de valor (iguais às da proposta, lib/pricing.ts):
 *  - produto = quantidade × preço; desconto por item;
 *  - frete do pedido rateado pelos itens (pelo valor líquido; o resto vai no último);
 *  - IPI destacado no item (soma no total da nota);
 *  - "outros impostos" da proposta (alíquota única antiga, por fora) vão como outras despesas
 *    acessórias do item, para o total da nota ser o total do pedido;
 *  - ICMS e PIS/COFINS estão no preço (por dentro): só destacados conforme o regime.
 * Se o total da nota não bater com o do pedido, não envia.
 *
 * Erros de dado viram NfeDataError (mensagem para a pessoa corrigir na tela).
 */
import type { Installment } from './payment-plan.js';

export class NfeDataError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

export interface FiscalSettings {
  environment: 'homologacao' | 'producao';
  cnpj: string;
  uf: string;
  regime: 'simples' | 'normal';
  icms_code: string;
  pis_cofins_cst: string;
  pis_bp: number;
  cofins_bp: number;
  nature: string;
}

export interface NfeItemIn {
  sku: string | null;
  product_id: string | null;
  description: string;
  ncm: string | null;
  quantity: number | string;
  unit_price_cents: number | string;
  discount_bp: number;
  tax_rate_bp: number;
  ipi_bp: number;
  icms_bp: number;
  reform_charged: boolean;
  unit?: string | null;
  origin?: number | null;
  cest?: string | null;
  cbs_bp?: number;
  ibs_bp?: number;
  is_bp?: number;
}

export interface NfeOrderIn {
  number: number | string;
  cfop: string | null;
  nf_model: string;
  nf_purpose: number;
  nf_presence: number;
  extra_info: string | null;
  freight_cents: number;
  total_cents: number;
}

export interface NfeCustomerIn {
  name: string;
  cnpj: string | null;
  state_registration: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  address: { zip: string | null; street: string | null; number: string | null; complement: string | null; district: string | null; city: string | null; state: string | null };
}

export interface NfePaymentIn {
  mode: 'cash' | 'term';
  methodName: string | null;
  installments: Installment[];
}

/** Homologação: a SEFAZ exige este nome no destinatário. */
export const HOMOLOG_NAME = 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL';

const SIMPLES_CODES = ['102', '103', '300', '400'];
const NORMAL_CODES = ['00', '40', '41'];
const PIS_WITH_RATE = ['01', '02'];
const PIS_NO_FIELDS = ['04', '05', '06', '07', '08', '09'];
const PIS_OTHER = ['49', '99'];
export const PIS_COFINS_CODES = [...PIS_WITH_RATE, ...PIS_NO_FIELDS, ...PIS_OTHER];
export const ICMS_CODES = { simples: SIMPLES_CODES, normal: NORMAL_CODES };

/** Meio de pagamento da NF-e (tPag) pelo nome da forma de pagamento da empresa. */
export function paymentCode(name: string | null): string {
  const n = (name ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (/boleto/.test(n)) return '15';
  if (/pix/.test(n)) return '17';
  if (/debito/.test(n)) return '04';
  if (/credito|cartao/.test(n)) return '03';
  if (/dinheiro|especie/.test(n)) return '01';
  if (/cheque/.test(n)) return '02';
  if (/transfer|ted|doc\b|deposito/.test(n)) return '18';
  return '99';
}

const money = (cents: number) => (cents / 100).toFixed(2);
const pct = (bp: number) => (bp / 100).toFixed(2);
const digits = (v: string | null | undefined) => (v ?? '').replace(/\D/g, '');

function mulDiv(a: bigint, b: bigint, d: bigint): bigint {
  return (a * b * 2n + d) / (2n * d);
}

/** Data e hora de agora em São Paulo, no formato da NF-e (AAAA-MM-DDThh:mm:ss-03:00). */
export function nowSaoPaulo(d: Date = new Date()): { dateTime: string; date: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, dateTime: `${date}T${p.hour}:${p.minute}:${p.second}-03:00` };
}

export function buildNfe(
  s: FiscalSettings, o: NfeOrderIn, cu: NfeCustomerIn, items: NfeItemIn[], pay: NfePaymentIn, now: Date = new Date(),
): Record<string, unknown> {
  if (o.nf_model !== 'nfe') throw new NfeDataError('model_not_supported', 'Por enquanto a emissão pelo emissor é só de NF-e (modelo 55). Troque o modelo na aba Conclusão.');
  if (o.nf_purpose !== 1) throw new NfeDataError('purpose_not_supported', 'Por enquanto a emissão pelo emissor é só de nota normal (finalidade 1). Complementar, ajuste e devolução precisam da nota de referência.');
  if (!items.length) throw new NfeDataError('no_items', 'O pedido não tem itens');
  if (items.some((i) => i.reform_charged && ((i.cbs_bp ?? 0) > 0 || (i.ibs_bp ?? 0) > 0 || (i.is_bp ?? 0) > 0))) {
    throw new NfeDataError('reform_not_supported', 'Este pedido cobra CBS/IBS por fora (reforma tributária): a emissão desses valores na nota ainda não está disponível.');
  }
  const codes = ICMS_CODES[s.regime];
  if (!codes.includes(s.icms_code)) throw new NfeDataError('invalid_tax_setup', `Código de ICMS ${s.icms_code} não é aceito para o regime escolhido (use ${codes.join(', ')}).`);
  if (!PIS_COFINS_CODES.includes(s.pis_cofins_cst)) throw new NfeDataError('invalid_tax_setup', `CST de PIS/COFINS ${s.pis_cofins_cst} não é aceito.`);

  const cfop = o.cfop ?? '';
  const ufDest = (cu.address.state ?? '').toUpperCase();
  const sameUf = ufDest === s.uf;
  if (cfop[0] === '5' && !sameUf) throw new NfeDataError('cfop_mismatch', `CFOP ${cfop} é de venda dentro do estado, mas o cliente é de ${ufDest} e a empresa de ${s.uf}: use um CFOP que começa com 6.`);
  if (cfop[0] === '6' && sameUf) throw new NfeDataError('cfop_mismatch', `CFOP ${cfop} é de venda para outro estado, mas cliente e empresa são de ${s.uf}: use um CFOP que começa com 5.`);
  if (!['5', '6'].includes(cfop[0])) throw new NfeDataError('cfop_mismatch', `CFOP ${cfop} não é de saída (venda): use um que começa com 5 (dentro do estado) ou 6 (outro estado).`);

  // Destinatário
  const doc = (cu.cnpj ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  const ie = cu.state_registration;
  const contributor = doc.length === 14 && !!ie && ie !== 'ISENTO';
  const finalConsumer = !contributor;
  const homolog = s.environment === 'homologacao';
  const dest: Record<string, unknown> = {
    nome_destinatario: homolog ? HOMOLOG_NAME : cu.name.slice(0, 60),
    ...(doc.length === 14 ? { cnpj_destinatario: doc } : doc.length === 11 ? { cpf_destinatario: doc } : {}),
    indicador_inscricao_estadual_destinatario: contributor ? '1' : '9',
    ...(contributor ? { inscricao_estadual_destinatario: ie } : {}),
    logradouro_destinatario: cu.address.street,
    numero_destinatario: cu.address.number,
    ...(cu.address.complement ? { complemento_destinatario: cu.address.complement } : {}),
    bairro_destinatario: cu.address.district,
    municipio_destinatario: cu.address.city,
    uf_destinatario: ufDest,
    cep_destinatario: digits(cu.address.zip),
    pais_destinatario: 'Brasil',
    ...(digits(cu.phone || cu.mobile) ? { telefone_destinatario: digits(cu.phone || cu.mobile).slice(-14) } : {}),
    ...(cu.email ? { email_destinatario: cu.email } : {}),
  };
  if (!dest.cnpj_destinatario && !dest.cpf_destinatario) throw new NfeDataError('invalid_document', 'CNPJ ou CPF do cliente inválido');

  // Itens: valores em centavos, como na proposta
  const lines = items.map((it) => {
    const unit = BigInt(Math.round(Number(it.unit_price_cents)));
    const qtyMilli = BigInt(Math.round(Number(it.quantity) * 1000));
    const gross = mulDiv(unit, qtyMilli, 1000n);
    const discount = mulDiv(gross, BigInt(it.discount_bp), 10000n);
    const net = gross - discount;
    const on = (bp: number) => Number(mulDiv(net, BigInt(bp), 10000n));
    return { it, gross: Number(gross), discount: Number(discount), net: Number(net), other: on(it.tax_rate_bp), ipi: on(it.ipi_bp), freight: 0 };
  });
  const netSum = lines.reduce((t, l) => t + l.net, 0);
  let freightLeft = o.freight_cents;
  lines.forEach((l, i) => {
    const share = i === lines.length - 1 ? freightLeft : netSum > 0 ? Number(mulDiv(BigInt(o.freight_cents), BigInt(l.net), BigInt(netSum))) : 0;
    l.freight = Math.min(share, freightLeft);
    freightLeft -= l.freight;
  });

  const nfeItems = lines.map((l, i) => {
    const it = l.it;
    if (!it.ncm) throw new NfeDataError('pending_data', `Falta o NCM do produto “${it.description}”`);
    const item: Record<string, unknown> = {
      numero_item: String(i + 1),
      codigo_produto: (it.sku || it.product_id || String(i + 1)).slice(0, 60),
      descricao: it.description.slice(0, 120),
      cfop,
      codigo_ncm: it.ncm,
      unidade_comercial: it.unit || 'UN',
      quantidade_comercial: Number(it.quantity).toFixed(4),
      valor_unitario_comercial: money(Number(it.unit_price_cents)),
      unidade_tributavel: it.unit || 'UN',
      quantidade_tributavel: Number(it.quantity).toFixed(4),
      valor_unitario_tributavel: money(Number(it.unit_price_cents)),
      valor_bruto: money(l.gross),
      ...(l.discount ? { valor_desconto: money(l.discount) } : {}),
      ...(l.freight ? { valor_frete: money(l.freight) } : {}),
      ...(l.other ? { valor_outras_despesas: money(l.other) } : {}),
      ...(it.cest ? { cest: it.cest } : {}),
      icms_origem: String(it.origin ?? 0),
      icms_situacao_tributaria: s.icms_code,
    };
    if (s.regime === 'normal' && s.icms_code === '00') {
      const base = l.net + l.freight + l.other + (finalConsumer ? l.ipi : 0);
      item.icms_modalidade_base_calculo = '3';
      item.icms_base_calculo = money(base);
      item.icms_aliquota = pct(it.icms_bp);
      item.icms_valor = money(Math.round((base * it.icms_bp) / 10000));
    }
    const cst = s.pis_cofins_cst;
    item.pis_situacao_tributaria = cst;
    item.cofins_situacao_tributaria = cst;
    if (PIS_WITH_RATE.includes(cst) || PIS_OTHER.includes(cst)) {
      const pisBp = PIS_WITH_RATE.includes(cst) ? s.pis_bp : 0;
      const cofinsBp = PIS_WITH_RATE.includes(cst) ? s.cofins_bp : 0;
      const base = pisBp || cofinsBp ? l.net : 0;
      Object.assign(item, {
        pis_base_calculo: money(base), pis_aliquota_porcentual: pct(pisBp), pis_valor: money(Math.round((base * pisBp) / 10000)),
        cofins_base_calculo: money(base), cofins_aliquota_porcentual: pct(cofinsBp), cofins_valor: money(Math.round((base * cofinsBp) / 10000)),
      });
    }
    if (l.ipi) {
      Object.assign(item, {
        ipi_situacao_tributaria: '50', ipi_codigo_enquadramento_legal: '999',
        ipi_base_calculo: money(l.net), ipi_aliquota: pct(it.ipi_bp), ipi_valor: money(l.ipi),
      });
    }
    return item;
  });

  const products = lines.reduce((t, l) => t + l.gross, 0);
  const discount = lines.reduce((t, l) => t + l.discount, 0);
  const other = lines.reduce((t, l) => t + l.other, 0);
  const ipi = lines.reduce((t, l) => t + l.ipi, 0);
  const total = products - discount + o.freight_cents + other + ipi;
  if (total !== o.total_cents) {
    throw new NfeDataError('total_mismatch', `O total da nota (R$ ${money(total)}) não bate com o do pedido (R$ ${money(o.total_cents)}). Confira os itens da proposta.`);
  }

  // Pagamento e duplicatas
  const { dateTime, date } = nowSaoPaulo(now);
  const tPag = paymentCode(pay.methodName);
  const term = pay.mode === 'term';
  if (term && pay.installments.some((p) => p.due_date < date)) {
    throw new NfeDataError('past_due_installment', 'Há parcela com vencimento antes de hoje: mude a data de lançamento na aba Conclusão.');
  }
  const forma: Record<string, unknown> = { indicador_pagamento: term ? '1' : '0', forma_pagamento: tPag, valor_pagamento: money(total) };
  if (tPag === '99') forma.descricao_pagamento = (pay.methodName || 'Outros').slice(0, 60);

  const nfe: Record<string, unknown> = {
    natureza_operacao: s.nature,
    data_emissao: dateTime,
    data_entrada_saida: dateTime,
    tipo_documento: '1',
    local_destino: sameUf ? '1' : '2',
    finalidade_emissao: '1',
    consumidor_final: finalConsumer ? '1' : '0',
    presenca_comprador: String(o.nf_presence),
    cnpj_emitente: s.cnpj,
    ...dest,
    modalidade_frete: o.freight_cents > 0 ? '0' : '9',
    ...(o.freight_cents ? { valor_frete: money(o.freight_cents) } : {}),
    valor_produtos: money(products),
    ...(discount ? { valor_desconto: money(discount) } : {}),
    ...(other ? { valor_outras_despesas: money(other) } : {}),
    ...(ipi ? { valor_ipi: money(ipi) } : {}),
    valor_total: money(total),
    items: nfeItems,
    formas_pagamento: [forma],
  };
  if (term) {
    Object.assign(nfe, {
      numero_fatura: String(o.number),
      valor_original_fatura: money(total),
      valor_desconto_fatura: '0.00',
      valor_liquido_fatura: money(total),
      duplicatas: pay.installments.map((p) => ({ numero: String(p.number).padStart(3, '0'), data_vencimento: p.due_date, valor: money(p.amount_cents) })),
    });
  }
  if (o.extra_info) nfe.informacoes_adicionais_contribuinte = o.extra_info.slice(0, 5000);
  return nfe;
}
