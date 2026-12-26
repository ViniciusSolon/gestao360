/**
 * Cliente da API v2 da Focus NFe (emissor de NF-e).
 *
 *  - autenticação HTTP Basic: usuário = token da empresa, senha vazia;
 *  - POST /v2/nfe?ref=REF → 202 (a SEFAZ processa em segundo plano);
 *  - GET  /v2/nfe/REF     → situação: processando_autorizacao, autorizado, erro_autorizacao,
 *                           denegado ou cancelado, com chave, número, série e mensagem da SEFAZ;
 *  - caminho_danfe / caminho_xml_nota_fiscal: caminhos no mesmo servidor.
 *
 * Os dois endereços são fixos (não vêm do usuário). O envio é trocável nos testes.
 */
export type FocusEnv = 'homologacao' | 'producao';

export const FOCUS_BASE: Record<FocusEnv, string> = {
  homologacao: 'https://homologacao.focusnfe.com.br',
  producao: 'https://api.focusnfe.com.br',
};

export interface FocusRequest { env: FocusEnv; token: string; method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string; body?: unknown }
export interface FocusResponse { status: number; contentType: string; body: Buffer }

export interface FocusTransport {
  send(r: FocusRequest): Promise<FocusResponse>;
}

const TIMEOUT_MS = 20_000;
const MAX_BYTES = 10 * 1024 * 1024;

export const realFocusTransport: FocusTransport = {
  async send(r) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${FOCUS_BASE[r.env]}${r.path}`, {
        method: r.method,
        headers: {
          authorization: `Basic ${Buffer.from(`${r.token}:`).toString('base64')}`,
          accept: 'application/json, application/pdf, application/xml, */*',
          ...(r.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: r.body !== undefined ? JSON.stringify(r.body) : undefined,
        signal: ctl.signal,
        redirect: 'follow',
      });
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_BYTES) throw new Error('Resposta do emissor grande demais');
      return { status: res.status, contentType: res.headers.get('content-type') ?? '', body: buf };
    } finally {
      clearTimeout(timer);
    }
  },
};

export class FocusUnavailable extends Error {}

export function focusJson(r: FocusResponse): Record<string, any> {
  try {
    const v = JSON.parse(r.body.toString('utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** Texto do erro devolvido pelo emissor, para mostrar na tela (sem nada do token). */
export function focusErrorText(j: Record<string, any>): string {
  const parts: string[] = [];
  if (typeof j.mensagem === 'string') parts.push(j.mensagem);
  if (typeof j.mensagem_sefaz === 'string') parts.push(`SEFAZ: ${j.status_sefaz ? `${j.status_sefaz} – ` : ''}${j.mensagem_sefaz}`);
  if (Array.isArray(j.erros)) {
    for (const e of j.erros.slice(0, 10)) {
      if (e && typeof e.mensagem === 'string') parts.push(e.campo ? `${e.campo}: ${e.mensagem}` : e.mensagem);
    }
  }
  return (parts.join(' · ') || 'O emissor recusou a nota').slice(0, 2000);
}

/** Caminho de arquivo do emissor (DANFE, XML) — só caminho relativo, nada de outro servidor. */
export function safeFocusPath(p: unknown): string | null {
  if (typeof p !== 'string') return null;
  const path = p.startsWith(FOCUS_BASE.producao) ? p.slice(FOCUS_BASE.producao.length)
    : p.startsWith(FOCUS_BASE.homologacao) ? p.slice(FOCUS_BASE.homologacao.length) : p;
  return /^\/[A-Za-z0-9/_.-]{1,400}$/.test(path) && !path.includes('..') ? path : null;
}

// ---------------------------------------------------------------------------
// Conta de revenda: cadastro das empresas emitentes (API de Empresas da Focus)
//
// Conforme a documentação da Focus (doc.focusnfe.com.br, Empresas e Webhooks, 2026):
//  - POST /v2/empresas cria, PUT /v2/empresas/ID altera, GET /v2/empresas/ID lê e
//    GET /v2/empresas?cnpj=X procura; só no endereço de produção, com o token da revenda
//    no HTTP Basic (empresa de outra revenda: 422 permissao_negada);
//  - corpo JSON com os campos soltos (sem { empresa: ... });
//  - certificado em arquivo_certificado_base64 + senha_certificado;
//  - a resposta traz id, token_producao, token_homologacao, certificado_valido_ate e
//    certificado_cnpj;
//  - POST /v2/hooks { cnpj, event: 'nfe', url, authorization } cria o aviso automático.
// ---------------------------------------------------------------------------
export interface FocusCompanyData {
  legal_name: string; trade_name: string | null; cnpj: string; state_reg: string; city_reg: string | null;
  tax_regime: number; email: string; phone: string; zip: string; street: string; street_number: string;
  complement: string | null; district: string; city: string; uf: string; series: number; next_number: number | null;
}

/** Corpo do cadastro/alteração da empresa na Focus. O certificado só vai quando é enviado. */
export function focusCompanyBody(d: FocusCompanyData, cert?: { base64: string; password: string }): Record<string, unknown> {
  return {
    nome: d.legal_name,
    nome_fantasia: d.trade_name || d.legal_name,
    cnpj: d.cnpj,
    inscricao_estadual: d.state_reg,
    ...(d.city_reg ? { inscricao_municipal: d.city_reg } : {}),
    regime_tributario: d.tax_regime,
    email: d.email,
    telefone: d.phone,
    cep: d.zip,
    logradouro: d.street,
    numero: d.street_number,
    ...(d.complement ? { complemento: d.complement } : {}),
    bairro: d.district,
    municipio: d.city,
    uf: d.uf,
    habilita_nfe: true,
    serie_nfe_producao: String(d.series),
    serie_nfe_homologacao: String(d.series),
    ...(d.next_number ? { proximo_numero_nfe_producao: String(d.next_number) } : {}),
    // o certificado vale só para esta empresa (não altera filiais com a mesma raiz de CNPJ)
    certificado_especifico: true,
    ...(cert ? { arquivo_certificado_base64: cert.base64, senha_certificado: cert.password } : {}),
  };
}

export interface FocusCompany {
  id: string;
  tokenProd: string | null;
  tokenHomolog: string | null;
  certValidUntil: Date | null;
  certCnpj: string | null;
}

/** Acha na lista (GET /v2/empresas?cnpj=X) a empresa deste CNPJ. */
export function focusCompanyInList(j: unknown, cnpj: string): FocusCompany | null {
  if (!Array.isArray(j)) return null;
  const hit = j.find((e) => e && typeof e === 'object' && String(e.cnpj ?? '').replace(/\D/g, '') === cnpj);
  return hit ? focusCompanyOf(hit) : null;
}

const tokenOf = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_-]{8,200}$/.test(v) ? v : null);

/** Lê a resposta da API de Empresas (o que não vier no formato esperado vira null). */
export function focusCompanyOf(j: Record<string, any>): FocusCompany | null {
  const e = j && typeof j.empresa === 'object' && j.empresa ? j.empresa : j;
  const id = e.id === undefined || e.id === null ? '' : String(e.id);
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(id)) return null;
  const until = typeof e.certificado_valido_ate === 'string' ? new Date(e.certificado_valido_ate) : null;
  const cnpj = typeof e.certificado_cnpj === 'string' ? e.certificado_cnpj.replace(/\D/g, '') : '';
  return {
    id,
    tokenProd: tokenOf(e.token_producao),
    tokenHomolog: tokenOf(e.token_homologacao),
    certValidUntil: until && !Number.isNaN(until.getTime()) ? until : null,
    certCnpj: /^[0-9]{14}$/.test(cnpj) ? cnpj : null,
  };
}
