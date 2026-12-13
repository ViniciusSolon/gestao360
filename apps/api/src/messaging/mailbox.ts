import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ProviderError, type EmailMessage } from './providers.js';

/**
 * Caixas de e-mail próprias (migration 029): IMAP para ler, SMTP para enviar.
 *
 * Segurança da conexão (o servidor é digitado pela empresa → risco de SSRF):
 *  - só nome de servidor (nada de IP digitado), resolvido aqui; endereço privado,
 *    de loopback, link-local etc. é recusado;
 *  - a conexão vai para o IP já conferido (o nome não é resolvido de novo, então não dá
 *    para trocar o DNS no meio), e o certificado TLS é conferido contra o nome;
 *  - portas fixas: IMAP 993 (TLS), SMTP 465 (TLS) ou 587 (STARTTLS obrigatório);
 *  - tempo máximo de conexão e de leitura; nada de certificado inválido.
 */

export interface MailServer { host: string; port: number }
export interface MailboxConfig {
  email: string;
  displayName: string;
  username: string;
  password: string;
  imap: MailServer;
  smtp: MailServer;
}
/** Onde a leitura parou: UIDVALIDITY da INBOX e o último UID lido. */
export interface MailboxState { uidValidity: string | null; lastUid: number }
/** Releitura manual: busca também os e-mails dos últimos N dias (já lidos não duplicam). */
export interface FetchOptions { sinceDays?: number }
export interface FetchedMail {
  uid: number;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string | null;
  html: string | null;
  messageId: string | null;
  inReplyTo: string | null;
  date: Date | null;
  /** Lista de e-mails, resposta automática ou "bulk": não vira conversa. */
  automated: boolean;
  attachments: { filename: string | null; size: number; contentType: string }[];
  /** E-mail grande demais: só o cabeçalho foi lido. */
  truncated: boolean;
}
export interface FetchResult { uidValidity: string; lastUid: number; messages: FetchedMail[] }

/** Leitura máxima por rodada (o resto vem na próxima). */
export const FETCH_BATCH = 50;
/** Acima disso o e-mail não é baixado inteiro (só o cabeçalho). */
export const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

export const IMAP_PORTS = [993] as const;
export const SMTP_PORTS = [465, 587] as const;
export const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** Nome de servidor aceito: com ponto, só letras/números/hífen, e não pode ser um IP. */
export const validHost = (h: string) => HOST_RE.test(h) && h.length <= 253 && !isIP(h) && !/^[\d.]+$/.test(h);

/** IP que não pode ser alvo (rede interna, loopback, link-local, multicast, reservado). */
export function isBlockedIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedIp(mapped[1]);
    return (
      s === '::' || s === '::1' ||
      s.startsWith('fc') || s.startsWith('fd') || // ULA
      /^fe[89ab]/.test(s) ||                       // link-local
      s.startsWith('ff') ||                         // multicast
      s.startsWith('64:ff9b:') || s.startsWith('2001:db8')
    );
  }
  return true;
}

/** Confere o nome do servidor e devolve um IP público para conectar. */
export async function resolvePublicHost(host: string): Promise<string> {
  if (!validHost(host)) throw new ProviderError('Servidor inválido. Use o nome (ex.: imap.hostinger.com).', 400);
  let addrs: { address: string }[];
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new ProviderError(`Servidor ${host} não encontrado. Confira o nome.`, 400);
  }
  if (!addrs.length || addrs.some((a) => isBlockedIp(a.address))) {
    throw new ProviderError(`Servidor ${host} não é permitido (endereço de rede interna).`, 400);
  }
  return addrs[0].address;
}

/** Erro do servidor de e-mail → mensagem que a pessoa entende (sem detalhes técnicos sensíveis). */
export function friendlyMailError(e: unknown, where: 'IMAP' | 'SMTP'): ProviderError {
  if (e instanceof ProviderError) return e;
  const err = e as { message?: string; code?: string; authenticationFailed?: boolean; responseCode?: number; responseText?: string };
  const msg = String(err?.message ?? '');
  const code = String(err?.code ?? '');
  if (err?.authenticationFailed || code === 'EAUTH' || /auth|login|credential|password|senha/i.test(msg + (err?.responseText ?? ''))) {
    return new ProviderError(`${where}: usuário ou senha recusados. No Google/Microsoft use uma "senha de app".`, 401);
  }
  if (code === 'ETIMEDOUT' || code === 'ETIMEOUT' || code === 'ECONNECTION' || /timeout|timed out/i.test(msg)) {
    return new ProviderError(`${where}: o servidor não respondeu a tempo. Confira o servidor e a porta.`, 504);
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ESOCKET') {
    return new ProviderError(`${where}: não foi possível conectar ao servidor. Confira o servidor e a porta.`, 502);
  }
  if (/certificate|self.signed|CERT_/i.test(msg + code)) {
    return new ProviderError(`${where}: o certificado de segurança do servidor não é válido para esse nome.`, 502);
  }
  return new ProviderError(`${where}: ${msg.replace(/[\r\n]+/g, ' ').slice(0, 160) || 'falha na conexão'}`, 502);
}

const TIMEOUTS = { connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000 };

async function openImap(cfg: MailboxConfig) {
  const { ImapFlow } = await import('imapflow');
  const ip = await resolvePublicHost(cfg.imap.host);
  const client = new ImapFlow({
    host: ip, port: cfg.imap.port, secure: true, servername: cfg.imap.host,
    auth: { user: cfg.username, pass: cfg.password },
    tls: { servername: cfg.imap.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    logger: false, disableAutoIdle: true, ...TIMEOUTS,
  });
  client.on('error', () => {}); // erro de socket depois do uso não derruba o worker
  try {
    await client.connect();
  } catch (e) {
    client.close();
    throw friendlyMailError(e, 'IMAP');
  }
  return client;
}

async function openSmtp(cfg: MailboxConfig) {
  const nodemailer = (await import('nodemailer')).default;
  const ip = await resolvePublicHost(cfg.smtp.host);
  return nodemailer.createTransport({
    host: ip, port: cfg.smtp.port, secure: cfg.smtp.port === 465, requireTLS: cfg.smtp.port === 587,
    auth: { user: cfg.username, pass: cfg.password },
    tls: { servername: cfg.smtp.host, rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000,
  });
}

const AUTOMATED_HEADERS = (h: Map<string, unknown>) => {
  const auto = String(h.get('auto-submitted') ?? '').toLowerCase();
  const prec = String(h.get('precedence') ?? '').toLowerCase();
  return (auto !== '' && auto !== 'no') || ['bulk', 'list', 'junk'].includes(prec) || h.has('list') || h.has('list-id') || h.has('list-unsubscribe'); // o leitor junta List-* em "list"
};

function addrTexts(v: any): string[] {
  const groups = Array.isArray(v) ? v : v ? [v] : [];
  const out: string[] = [];
  for (const g of groups) for (const a of g?.value ?? []) if (a?.address) out.push(a.name ? `${a.name} <${a.address}>` : a.address);
  return out.slice(0, 50);
}

/** Converte o e-mail cru (RFC 822) no formato interno. */
export async function parseRawMail(uid: number, source: Buffer, truncated = false): Promise<FetchedMail> {
  const { simpleParser } = await import('mailparser');
  const p = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
  return {
    uid,
    from: addrTexts(p.from)[0] ?? '',
    to: addrTexts(p.to), cc: addrTexts(p.cc),
    subject: p.subject ?? '',
    text: typeof p.text === 'string' ? p.text : null,
    html: typeof p.html === 'string' ? p.html : null,
    messageId: p.messageId ?? null,
    inReplyTo: typeof p.inReplyTo === 'string' ? p.inReplyTo : null,
    date: p.date ?? null,
    automated: AUTOMATED_HEADERS(p.headers as Map<string, unknown>),
    attachments: (p.attachments ?? []).slice(0, 50).map((a) => ({ filename: a.filename ?? null, size: a.size ?? 0, contentType: a.contentType ?? 'application/octet-stream' })),
    truncated,
  };
}

/** Testa IMAP e SMTP (login) sem ler nem enviar nada. */
export async function liveVerifyMailbox(cfg: MailboxConfig) {
  const imap = await openImap(cfg);
  try {
    await imap.mailboxOpen('INBOX', { readOnly: true });
  } catch (e) {
    throw friendlyMailError(e, 'IMAP');
  } finally {
    await imap.logout().catch(() => imap.close());
  }
  const smtp = await openSmtp(cfg);
  try {
    await smtp.verify();
  } catch (e) {
    throw friendlyMailError(e, 'SMTP');
  } finally {
    smtp.close();
  }
}

/**
 * Lê os e-mails novos da INBOX (sem marcar como lido: abre só para leitura).
 * Primeira leitura (ou caixa recriada no servidor): só marca o ponto de partida.
 */
export async function liveFetchMailbox(cfg: MailboxConfig, state: MailboxState, opts: FetchOptions = {}): Promise<FetchResult> {
  const imap = await openImap(cfg);
  try {
    const mb = await imap.mailboxOpen('INBOX', { readOnly: true });
    const uidValidity = String(mb.uidValidity);
    const top = Math.max(0, Number(mb.uidNext ?? 1) - 1);
    const days = Math.min(Math.max(Math.trunc(opts.sinceDays ?? 0), 0), 30);
    if (!days && state.uidValidity !== uidValidity) return { uidValidity, lastUid: top, messages: [] };
    if (!mb.exists) return { uidValidity, lastUid: Math.max(top, state.uidValidity === uidValidity ? state.lastUid : 0), messages: [] };
    // Releitura: UIDs dos últimos N dias. Normal: só os UIDs depois do último lido.
    const newAfter = state.uidValidity === uidValidity ? state.lastUid : top;
    let fromUid = newAfter;
    // Releitura: só os UIDs do período (SINCE) + os novos depois do último lido
    let wanted: Set<number> | null = null;
    if (days) {
      const found = await imap.search({ since: new Date(Date.now() - days * 86_400_000) }, { uid: true });
      const uids = (found || []).sort((a, b) => a - b).slice(-FETCH_BATCH);
      wanted = new Set(uids);
      if (uids.length) fromUid = Math.min(uids[0] - 1, fromUid);
    }
    if (top <= fromUid) return { uidValidity, lastUid: Math.max(fromUid, newAfter), messages: [] };
    // 1º passo: só UID e tamanho (não dá para mandar outro comando no meio de um FETCH)
    const heads: { uid: number; size: number }[] = [];
    for await (const m of imap.fetch(`${fromUid + 1}:*`, { uid: true, size: true }, { uid: true })) {
      if (m.uid > fromUid && (m.uid > newAfter || !wanted || wanted.has(m.uid))) heads.push({ uid: m.uid, size: m.size ?? 0 });
    }
    heads.sort((a, b) => a.uid - b.uid);
    const batch = heads.slice(0, FETCH_BATCH);
    const messages: FetchedMail[] = [];
    for (const h of batch) {
      const big = h.size > MAX_SOURCE_BYTES;
      const one = await imap.fetchOne(String(h.uid), big ? { uid: true, headers: true } : { uid: true, source: true }, { uid: true });
      if (!one) continue;
      const raw = big ? Buffer.concat([one.headers ?? Buffer.alloc(0), Buffer.from('\r\n')]) : one.source;
      if (!raw) continue;
      messages.push(await parseRawMail(h.uid, raw, big));
    }
    const lastUid = batch.length ? batch[batch.length - 1].uid : fromUid;
    return { uidValidity, lastUid, messages };
  } catch (e) {
    throw friendlyMailError(e, 'IMAP');
  } finally {
    await imap.logout().catch(() => imap.close());
  }
}

/** Message-ID novo no domínio da caixa (aleatório; não usa dado pessoal). */
export const newMessageId = (email: string) => `<${randomUUID()}@${email.split('@')[1]}>`;

/** Envia pelo SMTP da caixa. Guarda uma cópia em "Enviados" (melhor esforço). Devolve o Message-ID. */
export async function liveSendMailbox(cfg: MailboxConfig, m: EmailMessage): Promise<{ id: string }> {
  const MailComposer = (await import('nodemailer/lib/mail-composer/index.js')).default;
  const messageId = m.messageId ?? newMessageId(cfg.email);
  const mail = {
    from: { name: cfg.displayName, address: cfg.email },
    to: m.to, subject: m.subject, text: m.text, html: m.html, headers: m.headers, messageId,
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.attachments?.length ? { attachments: m.attachments.map((x) => ({ filename: x.filename, content: x.contentBase64, encoding: 'base64' })) } : {}),
  };
  const smtp = await openSmtp(cfg);
  try {
    await smtp.sendMail(mail);
  } catch (e) {
    throw friendlyMailError(e, 'SMTP');
  } finally {
    smtp.close();
  }
  // Cópia em "Enviados": o vendedor vê no próprio e-mail o que mandou pelo sistema.
  // Google/Microsoft já guardam sozinhos; falha aqui não desfaz o envio.
  try {
    const raw = await new MailComposer(mail).compile().build();
    const imap = await openImap(cfg);
    try {
      const sent = (await imap.list()).find((f) => f.specialUse === '\\Sent');
      const gmailOrMs = /(^|\.)(gmail\.com|googlemail\.com|office365\.com|outlook\.com)$/.test(cfg.imap.host);
      if (sent && !gmailOrMs) await imap.append(sent.path, raw, ['\\Seen']);
    } finally {
      await imap.logout().catch(() => imap.close());
    }
  } catch {
    /* melhor esforço */
  }
  return { id: messageId };
}
