/**
 * Leitor de extrato OFX (1.x SGML, sem tags de fechamento, e 2.x XML), do jeito que os bancos
 * brasileiros exportam: valores com ponto ou vírgula, datas AAAAMMDD[hhmmss[.xxx]][-3:BRT],
 * arquivo em Windows-1252 ou UTF-8.
 */
import { createHash } from 'node:crypto';

export interface OfxLine { fitid: string; postedOn: string; amountCents: number; description: string; doc: string | null; type: string | null }
export interface OfxStatement {
  bankId: string | null; acctRef: string | null; currency: string | null;
  dateStart: string | null; dateEnd: string | null;
  ledgerCents: number | null; ledgerDate: string | null;
  lines: OfxLine[];
}

export class OfxError extends Error {}

/** Bytes do arquivo → texto: o cabeçalho diz o charset; sem ele, UTF-8 válido ou Windows-1252. */
export function decodeOfx(buf: Buffer): string {
  const head = buf.subarray(0, 600).toString('latin1');
  const declared = /CHARSET:\s*(\S+)/i.exec(head)?.[1] ?? /encoding="([^"]+)"/i.exec(head)?.[1] ?? '';
  if (/1252|8859|latin/i.test(declared)) return new TextDecoder('windows-1252').decode(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const unescape = (s: string) => s.replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e: string) => {
  if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
  return ENTITIES[e.toLowerCase()] ?? m;
});

/** Valor de uma tag simples dentro de um bloco (SGML: até a próxima tag ou fim da linha). */
function tag(block: string, name: string): string | null {
  const m = new RegExp(`<${name}>([^<\\r\\n]*)`, 'i').exec(block);
  const v = m ? unescape(m[1]).trim() : '';
  return v ? v : null;
}
/** Blocos <NAME>…</NAME>; no SGML a transação pode não fechar: termina na próxima ou no fim da lista. */
function blocks(text: string, name: string): string[] {
  const out: string[] = [];
  const stop = name === 'STMTTRN' ? `</STMTTRN>|<STMTTRN>|</BANKTRANLIST>` : `</${name}>`;
  const re = new RegExp(`<${name}>([\\s\\S]*?)(?=${stop}|$)`, 'gi');
  for (let m = re.exec(text); m; m = re.exec(text)) { out.push(m[1]); if (m[0].length === 0) re.lastIndex++; }
  return out;
}

/** "20261215", "20261215120000[-3:BRT]" → "2026-12-15" (data do banco, sem converter fuso). */
export function ofxDate(v: string | null): string | null {
  const m = v ? /^(\d{4})(\d{2})(\d{2})/.exec(v) : null;
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}

/** "-1.234,56", "-1234.56", "1,234.56", "+50" → centavos com sinal. */
export function ofxAmount(v: string | null): number | null {
  if (!v) return null;
  let s = v.replace(/\s/g, '');
  if (!/^[+-]?[\d.,]+$/.test(s)) return null;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

export function parseOfx(text: string): OfxStatement {
  if (!/<OFX>/i.test(text) || !/<STMTTRN>/i.test(text) && !/<BANKTRANLIST>/i.test(text)) {
    throw new OfxError('Arquivo não parece um extrato OFX. No internet banking, exporte o extrato em "OFX" (Money/Quicken).');
  }
  const stmt = blocks(text, 'STMTRS')[0] ?? blocks(text, 'CCSTMTRS')[0] ?? text;
  const acct = blocks(stmt, 'BANKACCTFROM')[0] ?? blocks(stmt, 'CCACCTFROM')[0] ?? '';
  const ledger = blocks(stmt, 'LEDGERBAL')[0] ?? '';
  const list = blocks(stmt, 'BANKTRANLIST')[0] ?? stmt;
  const seen = new Map<string, number>();
  const lines: OfxLine[] = [];
  for (const b of blocks(list, 'STMTTRN')) {
    const postedOn = ofxDate(tag(b, 'DTPOSTED')) ?? ofxDate(tag(b, 'DTUSER'));
    const amountCents = ofxAmount(tag(b, 'TRNAMT'));
    if (!postedOn || amountCents === null) throw new OfxError('Transação do OFX sem data ou valor válido.');
    if (amountCents === 0) continue;
    const name = tag(b, 'NAME');
    const memo = tag(b, 'MEMO');
    const description = [name, memo && memo !== name ? memo : null].filter(Boolean).join(' · ').slice(0, 400) || (amountCents > 0 ? 'Crédito' : 'Débito');
    const doc = (tag(b, 'CHECKNUM') ?? tag(b, 'REFNUM'))?.slice(0, 60) ?? null;
    // sem FITID (raro), um id estável pelo conteúdo, contando repetições idênticas no arquivo
    let fitid = tag(b, 'FITID');
    if (!fitid) {
      const base = createHash('sha256').update(`${postedOn}|${amountCents}|${description}|${doc ?? ''}`).digest('hex').slice(0, 32);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      fitid = `h:${base}:${n}`;
    }
    lines.push({ fitid: fitid.slice(0, 255), postedOn, amountCents, description, doc, type: tag(b, 'TRNTYPE') });
  }
  const tranList = blocks(stmt, 'BANKTRANLIST')[0] ?? '';
  return {
    bankId: tag(acct, 'BANKID')?.slice(0, 40) ?? null,
    acctRef: [tag(acct, 'BRANCHID'), tag(acct, 'ACCTID')].filter(Boolean).join('/').slice(0, 60) || null,
    currency: tag(stmt, 'CURDEF'),
    dateStart: ofxDate(tag(tranList, 'DTSTART')),
    dateEnd: ofxDate(tag(tranList, 'DTEND')),
    ledgerCents: ofxAmount(tag(ledger, 'BALAMT')),
    ledgerDate: ofxDate(tag(ledger, 'DTASOF')),
    lines,
  };
}
