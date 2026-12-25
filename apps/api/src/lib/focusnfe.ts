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

export interface FocusRequest { env: FocusEnv; token: string; method: 'GET' | 'POST' | 'DELETE'; path: string; body?: unknown }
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
