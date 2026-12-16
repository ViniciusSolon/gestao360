/**
 * Provedores de envio. Cada empresa cliente usa as PRÓPRIAS credenciais:
 *  - E-mail:   Resend (https://resend.com) — domínio verificado no Resend
 *  - WhatsApp: WhatsApp Cloud API da Meta — só templates aprovados (marketing)
 *  - SMS:      Zenvia (https://zenvia.com) — remetente cadastrado na Zenvia
 *
 * "Fake" (desenvolvimento e testes) só registra em memória. É o único mock permitido:
 * serviço externo.
 */
import type { FetchOptions, FetchResult, MailboxConfig, MailboxState, FetchedMail } from './mailbox.js';
import { FETCH_BATCH, liveFetchMailbox, liveSendMailbox, liveVerifyMailbox, validHost } from './mailbox.js';

export type Channel = 'email' | 'whatsapp' | 'sms';

export interface EmailAttachment { filename: string; contentBase64: string }
export interface EmailMessage {
  to: string; subject: string; html: string; text: string; headers: Record<string, string>; attachments?: EmailAttachment[]; replyTo?: string;
  /** Só caixa própria (SMTP): Message-ID já escolhido (fica gravado para encadear as respostas). */
  messageId?: string;
}
/** E-mail recebido pela Resend (conteúdo buscado depois do aviso do webhook). */
export interface ReceivedEmail {
  from: string; to: string[]; cc: string[]; subject: string; text: string | null; html: string | null;
  messageId: string | null; headers: Record<string, string>; attachments: { filename: string | null; size: number; contentType: string }[];
}
export interface SmsMessage { to: string; text: string }
export interface WhatsAppMessage { to: string; template: string; language: string; params: string[] }
export interface WhatsAppText { to: string; text: string }
/** Ação numa ligação do WhatsApp. pre_accept/accept levam a resposta de conexão (SDP) do navegador. */
/** Mensagem interativa de ligação: pedido de permissão para ligar ou botão "Ligar no WhatsApp". */
export type WhatsAppCallMessage = { to: string; kind: 'call_permission'; text: string } | { to: string; kind: 'call_button'; text: string; buttonText: string };
/** Permissão do cliente para a empresa ligar (como a Meta informa). */
export interface WhatsAppCallPermission {
  status: 'no_permission' | 'temporary' | 'permanent';
  expiresAt: string | null;
  canRequest: boolean;   // ainda dá para mandar pedido (limite: 1/dia, 2/semana)
  canCall: boolean;      // dá para ligar agora
  nextRequestAt: string | null;
}
export interface WhatsAppCallAction { callId: string; action: 'pre_accept' | 'accept' | 'reject' | 'terminate'; sdp?: string }

export interface EmailCreds { apiKey: string; fromEmail: string; fromName: string }
export interface WhatsAppCreds { accessToken: string; phoneNumberId: string }
export interface SmsCreds { apiToken: string; from: string }

export interface SendResult { id: string }

export interface WhatsAppNumberInfo { displayNumber: string | null; verifiedName: string | null; quality: 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN' }

export interface MessagingProviders {
  readonly mode: 'live' | 'fake';
  sendEmail(c: EmailCreds, m: EmailMessage, idempotencyKey: string): Promise<SendResult>;
  /** Conteúdo de um e-mail recebido (conta de recebimento da plataforma). */
  getReceivedEmail(apiKey: string, id: string): Promise<ReceivedEmail>;
  sendWhatsApp(c: WhatsAppCreds, m: WhatsAppMessage): Promise<SendResult>;
  /** Texto livre: a Meta só aceita até 24 h depois da última mensagem do cliente. */
  sendWhatsAppText(c: WhatsAppCreds, m: WhatsAppText): Promise<SendResult>;
  sendSms(c: SmsCreds, m: SmsMessage): Promise<SendResult>;
  /** Ligações (API de chamadas da Meta): atender, recusar, desligar. */
  whatsAppCallAction(c: WhatsAppCreds, a: WhatsAppCallAction): Promise<void>;
  /** Ligações ligadas no número? (configuração do número na Meta) */
  getWhatsAppCalling(c: WhatsAppCreds): Promise<{ enabled: boolean; callback: boolean; displayNumber: string | null }>;
  /** Dados do número na Meta: número exibido, nome verificado e qualidade (verde/amarelo/vermelho). */
  getWhatsAppNumberInfo(c: WhatsAppCreds): Promise<WhatsAppNumberInfo>;
  /** Liga para o cliente com a oferta de conexão (SDP) do navegador. Devolve o id da ligação na Meta. */
  startWhatsAppCall(c: WhatsAppCreds, m: { to: string; sdp: string }): Promise<SendResult>;
  getWhatsAppCallPermission(c: WhatsAppCreds, to: string): Promise<WhatsAppCallPermission>;
  sendWhatsAppCallMessage(c: WhatsAppCreds, m: WhatsAppCallMessage): Promise<SendResult>;
  setWhatsAppCalling(c: WhatsAppCreds, enabled: boolean): Promise<void>;
  /** Caixa própria (IMAP/SMTP): testa o login nos dois servidores. */
  verifyMailbox(c: MailboxConfig): Promise<void>;
  /** Caixa própria: e-mails novos da INBOX a partir de onde parou. */
  fetchMailbox(c: MailboxConfig, s: MailboxState, o?: FetchOptions): Promise<FetchResult>;
  /** Caixa própria: envia pelo SMTP. Devolve o Message-ID. */
  sendMailbox(c: MailboxConfig, m: EmailMessage): Promise<SendResult>;
}

/** Erro do provedor com mensagem curta e segura para mostrar ao cliente. */
export class ProviderError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
  }
}

async function getJson(url: string, headers: Record<string, string>, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctrl.signal });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* resposta não-JSON */ }
    return { ok: res.ok, status: res.status, json };
  } catch (e) {
    throw new ProviderError((e as Error).name === 'AbortError' ? 'Provedor não respondeu a tempo' : 'Falha de rede ao falar com o provedor');
  } finally {
    clearTimeout(timer);
  }
}

const metaError = (r: { status: number; json: any }) => new ProviderError(`WhatsApp ${r.status}: ${String(r.json?.error?.message ?? 'erro').slice(0, 200)}`, r.status);

async function postJson(url: string, headers: Record<string, string>, body: unknown, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ctrl.signal });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* resposta não-JSON */ }
    return { ok: res.ok, status: res.status, json };
  } catch (e) {
    throw new ProviderError((e as Error).name === 'AbortError' ? 'Provedor não respondeu a tempo' : 'Falha de rede ao falar com o provedor');
  } finally {
    clearTimeout(timer);
  }
}

/** Resposta de GET /call_permissions da Meta → formato simples para a tela. */
export function parseCallPermission(j: any): WhatsAppCallPermission {
  const st = j?.permission?.status;
  const status: WhatsAppCallPermission['status'] = st === 'temporary' || st === 'permanent' ? st : 'no_permission';
  const exp = Number(j?.permission?.expiration_time);
  const actions: any[] = Array.isArray(j?.actions) ? j.actions : [];
  const act = (name: string) => actions.find((a) => a?.action_name === name);
  const req = act('send_call_permission_request');
  const call = act('start_call');
  const blocked = (Array.isArray(req?.limits) ? req.limits : []).map((l: any) => Number(l?.limit_expiration_time)).filter((n: number) => Number.isFinite(n) && n > 0);
  return {
    status,
    expiresAt: Number.isFinite(exp) && exp > 0 ? new Date(exp * 1000).toISOString() : null,
    canRequest: req ? req.can_perform_action === true : true,
    canCall: status !== 'no_permission' && (call ? call.can_perform_action === true : true),
    nextRequestAt: req && req.can_perform_action === false && blocked.length ? new Date(Math.max(...blocked) * 1000).toISOString() : null,
  };
}

const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
/** Resposta de GET /emails/receiving/{id} → formato interno (tolerante a campos ausentes). */
export function parseReceivedEmail(j: any): ReceivedEmail {
  const headers: Record<string, string> = {};
  if (j?.headers && typeof j.headers === 'object') {
    for (const [k, v] of Object.entries(j.headers)) if (typeof v === 'string') headers[k.toLowerCase()] = v;
  }
  return {
    from: String(j?.from ?? ''),
    to: strArr(j?.to), cc: strArr(j?.cc),
    subject: String(j?.subject ?? ''),
    text: typeof j?.text === 'string' ? j.text : null,
    html: typeof j?.html === 'string' ? j.html : null,
    messageId: typeof j?.message_id === 'string' && j.message_id ? j.message_id : null,
    headers,
    attachments: (Array.isArray(j?.attachments) ? j.attachments : []).map((a: any) => ({
      filename: typeof a?.filename === 'string' ? a.filename : null,
      size: Number.isFinite(a?.size) ? Number(a.size) : 0,
      contentType: String(a?.content_type ?? 'application/octet-stream'),
    })),
  };
}

export class LiveProviders implements MessagingProviders {
  readonly mode = 'live' as const;
  constructor(private readonly graphVersion: string) {}

  verifyMailbox(c: MailboxConfig) { return liveVerifyMailbox(c); }
  fetchMailbox(c: MailboxConfig, s: MailboxState, o?: FetchOptions) { return liveFetchMailbox(c, s, o); }
  sendMailbox(c: MailboxConfig, m: EmailMessage) { return liveSendMailbox(c, m); }

  async sendEmail(c: EmailCreds, m: EmailMessage, idempotencyKey: string) {
    const r = await postJson(
      'https://api.resend.com/emails',
      { Authorization: `Bearer ${c.apiKey}`, 'Idempotency-Key': idempotencyKey },
      {
        from: `${c.fromName} <${c.fromEmail}>`, to: [m.to], subject: m.subject, html: m.html, text: m.text, headers: m.headers,
        ...(m.replyTo ? { reply_to: m.replyTo } : {}),
        ...(m.attachments?.length ? { attachments: m.attachments.map((x) => ({ filename: x.filename, content: x.contentBase64 })) } : {}),
      },
    );
    if (!r.ok || !r.json?.id) throw new ProviderError(`Resend ${r.status}: ${String(r.json?.message ?? 'erro').slice(0, 200)}`, r.status);
    return { id: String(r.json.id) };
  }

  async getReceivedEmail(apiKey: string, id: string) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw new ProviderError('Id de e-mail inválido', 400);
    // html_format=cid: imagens embutidas ficam como referência (não incham o HTML com base64)
    const r = await getJson(`https://api.resend.com/emails/receiving/${id}?html_format=cid`, { Authorization: `Bearer ${apiKey}` }, 20000);
    if (!r.ok || !r.json) throw new ProviderError(`Resend ${r.status}: ${String(r.json?.message ?? 'erro').slice(0, 200)}`, r.status);
    return parseReceivedEmail(r.json);
  }

  async sendWhatsApp(c: WhatsAppCreds, m: WhatsAppMessage) {
    const r = await postJson(
      `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}/messages`,
      { Authorization: `Bearer ${c.accessToken}` },
      {
        messaging_product: 'whatsapp',
        to: m.to,
        type: 'template',
        template: {
          name: m.template,
          language: { code: m.language },
          ...(m.params.length ? { components: [{ type: 'body', parameters: m.params.map((text) => ({ type: 'text', text })) }] } : {}),
        },
      },
    );
    const id = r.json?.messages?.[0]?.id;
    if (!r.ok || !id) throw new ProviderError(`WhatsApp ${r.status}: ${String(r.json?.error?.message ?? 'erro').slice(0, 200)}`, r.status);
    return { id: String(id) };
  }

  async sendWhatsAppText(c: WhatsAppCreds, m: WhatsAppText) {
    const r = await postJson(
      `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}/messages`,
      { Authorization: `Bearer ${c.accessToken}` },
      { messaging_product: 'whatsapp', recipient_type: 'individual', to: m.to, type: 'text', text: { preview_url: false, body: m.text } },
    );
    const id = r.json?.messages?.[0]?.id;
    if (!r.ok || !id) throw new ProviderError(`WhatsApp ${r.status}: ${String(r.json?.error?.message ?? 'erro').slice(0, 200)}`, r.status);
    return { id: String(id) };
  }

  async whatsAppCallAction(c: WhatsAppCreds, a: WhatsAppCallAction) {
    const r = await postJson(
      `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}/calls`,
      { Authorization: `Bearer ${c.accessToken}` },
      {
        messaging_product: 'whatsapp',
        call_id: a.callId,
        action: a.action,
        ...(a.sdp ? { session: { sdp_type: 'answer', sdp: a.sdp } } : {}),
      },
    );
    if (!r.ok || r.json?.success !== true) throw metaError(r);
  }

  async getWhatsAppCalling(c: WhatsAppCreds) {
    const auth = { Authorization: `Bearer ${c.accessToken}` };
    const base = `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}`;
    const r = await getJson(`${base}/settings`, auth);
    if (!r.ok) throw metaError(r);
    const n = await getJson(`${base}?fields=display_phone_number`, auth);
    const display = String(n.json?.display_phone_number ?? '').replace(/\D/g, '');
    return {
      enabled: r.json?.calling?.status === 'ENABLED',
      callback: r.json?.calling?.callback_permission_status === 'ENABLED',
      displayNumber: /^\d{8,15}$/.test(display) ? display : null,
    };
  }

  async getWhatsAppNumberInfo(c: WhatsAppCreds): Promise<WhatsAppNumberInfo> {
    const r = await getJson(
      `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}?fields=display_phone_number,verified_name,quality_rating`,
      { Authorization: `Bearer ${c.accessToken}` },
    );
    if (!r.ok) throw metaError(r);
    const display = String(r.json?.display_phone_number ?? '').replace(/\D/g, '');
    const q = String(r.json?.quality_rating ?? '').toUpperCase();
    return {
      displayNumber: /^\d{8,15}$/.test(display) ? display : null,
      verifiedName: typeof r.json?.verified_name === 'string' ? r.json.verified_name : null,
      quality: q === 'GREEN' || q === 'YELLOW' || q === 'RED' ? q : 'UNKNOWN',
    };
  }

  async startWhatsAppCall(c: WhatsAppCreds, m: { to: string; sdp: string }) {
    const r = await postJson(
      `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}/calls`,
      { Authorization: `Bearer ${c.accessToken}` },
      { messaging_product: 'whatsapp', to: m.to, action: 'connect', session: { sdp_type: 'offer', sdp: m.sdp } },
    );
    const id = r.json?.calls?.[0]?.id;
    // 138006 = o cliente não deu permissão para esta empresa ligar
    if (r.json?.error?.code === 138006) throw new ProviderError('O cliente ainda não autorizou ligações da empresa. Peça permissão na conversa.', 403);
    if (!r.ok || !id) throw metaError(r);
    return { id: String(id) };
  }

  async getWhatsAppCallPermission(c: WhatsAppCreds, to: string) {
    const r = await getJson(
      `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}/call_permissions?user_wa_id=${encodeURIComponent(to)}`,
      { Authorization: `Bearer ${c.accessToken}` },
    );
    if (!r.ok) throw metaError(r);
    return parseCallPermission(r.json);
  }

  async sendWhatsAppCallMessage(c: WhatsAppCreds, m: WhatsAppCallMessage) {
    const interactive = m.kind === 'call_permission'
      ? { type: 'call_permission_request', action: { name: 'call_permission_request' }, body: { text: m.text } }
      : { type: 'voice_call', body: { text: m.text }, action: { name: 'voice_call', parameters: { display_text: m.buttonText } } };
    const r = await postJson(
      `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}/messages`,
      { Authorization: `Bearer ${c.accessToken}` },
      { messaging_product: 'whatsapp', recipient_type: 'individual', to: m.to, type: 'interactive', interactive },
    );
    const id = r.json?.messages?.[0]?.id;
    if (!r.ok || !id) throw metaError(r);
    return { id: String(id) };
  }

  async setWhatsAppCalling(c: WhatsAppCreds, enabled: boolean) {
    const r = await postJson(
      `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}/settings`,
      { Authorization: `Bearer ${c.accessToken}` },
      // Ligado: botão de ligar visível e retorno automático (quem liga já autoriza a empresa a ligar de volta)
      { calling: enabled ? { status: 'ENABLED', call_icon_visibility: 'DEFAULT', callback_permission_status: 'ENABLED' } : { status: 'DISABLED' } },
    );
    if (!r.ok || r.json?.success === false) throw metaError(r);
  }

  async sendSms(c: SmsCreds, m: SmsMessage) {
    const r = await postJson(
      'https://api.zenvia.com/v2/channels/sms/messages',
      { 'X-API-TOKEN': c.apiToken },
      { from: c.from, to: m.to, contents: [{ type: 'text', text: m.text }] },
    );
    if (!r.ok || !r.json?.id) throw new ProviderError(`Zenvia ${r.status}: ${String(r.json?.message ?? 'erro').slice(0, 200)}`, r.status);
    return { id: String(r.json.id) };
  }
}

/** Desenvolvimento/testes: não envia nada; endereços com "falha" simulam erro do provedor. */
export class FakeProviders implements MessagingProviders {
  readonly mode = 'fake' as const;
  /** `from`: ID do número de WhatsApp que enviou (vários números por empresa). */
  sent: { channel: Channel; to: string; payload: unknown; idempotencyKey?: string; from?: string }[] = [];
  private n = 0;
  /** Ids únicos entre reinícios do servidor de desenvolvimento (o banco guarda os ids antigos). */
  private readonly run = Date.now().toString(36);
  private nextId() { return `${this.run}-${++this.n}`; }
  private maybeFail(to: string) {
    if (to.includes('falha') || to.endsWith('0000000')) throw new ProviderError('Destinatário recusado pelo provedor (simulado)', 400);
  }
  async sendEmail(_c: EmailCreds, m: EmailMessage, idempotencyKey: string) {
    this.maybeFail(m.to);
    this.sent.push({ channel: 'email', to: m.to, payload: m, idempotencyKey });
    return { id: `fake-email-${this.nextId()}` };
  }
  /** E-mails "recebidos" pela Resend simulada: os testes colocam o conteúdo aqui pelo id. */
  receivedEmails = new Map<string, ReceivedEmail>();
  async getReceivedEmail(_apiKey: string, id: string) {
    const e = this.receivedEmails.get(id);
    if (!e) throw new ProviderError('E-mail não encontrado (simulado)', 404);
    return e;
  }
  async sendWhatsApp(c: WhatsAppCreds, m: WhatsAppMessage) {
    this.maybeFail(m.to);
    this.sent.push({ channel: 'whatsapp', to: m.to, payload: m, from: c.phoneNumberId });
    return { id: `fake-wa-${this.nextId()}` };
  }
  async sendWhatsAppText(c: WhatsAppCreds, m: WhatsAppText) {
    this.maybeFail(m.to);
    this.sent.push({ channel: 'whatsapp', to: m.to, payload: m, from: c.phoneNumberId });
    return { id: `fake-wa-${this.nextId()}` };
  }
  async sendSms(_c: SmsCreds, m: SmsMessage) {
    this.maybeFail(m.to);
    this.sent.push({ channel: 'sms', to: m.to, payload: m });
    return { id: `fake-sms-${this.nextId()}` };
  }
  /** Ligações simuladas: SDP com "falha" simula a Meta recusando a conexão. */
  callActions: (WhatsAppCallAction & { phoneNumberId: string })[] = [];
  calling = new Map<string, boolean>();
  /** Permissão simulada por número do cliente (padrão: sem permissão, como na Meta). */
  callPermissions = new Map<string, WhatsAppCallPermission['status']>();
  callsStarted: { to: string; sdp: string; id: string }[] = [];
  async whatsAppCallAction(c: WhatsAppCreds, a: WhatsAppCallAction) {
    if (a.sdp?.includes('falha')) throw new ProviderError('Conexão da ligação recusada pelo provedor (simulado)', 400);
    this.callActions.push({ ...a, phoneNumberId: c.phoneNumberId });
  }
  /** Token com "invalido" simula token recusado pela Meta. */
  async getWhatsAppNumberInfo(c: WhatsAppCreds): Promise<WhatsAppNumberInfo> {
    if (c.accessToken.includes('invalido')) throw new ProviderError('Token inválido ou expirado (simulado)', 401);
    return { displayNumber: `55219${c.phoneNumberId.slice(-8).padStart(8, '0')}`, verifiedName: 'Empresa Teste', quality: 'GREEN' };
  }
  async getWhatsAppCalling(c: WhatsAppCreds) {
    const on = this.calling.get(c.phoneNumberId) ?? false;
    return { enabled: on, callback: on, displayNumber: '5511900000000' };
  }
  async startWhatsAppCall(_c: WhatsAppCreds, m: { to: string; sdp: string }) {
    this.maybeFail(m.to);
    if (m.sdp.includes('falha')) throw new ProviderError('Conexão da ligação recusada pelo provedor (simulado)', 400);
    if ((this.callPermissions.get(m.to) ?? 'no_permission') === 'no_permission') throw new ProviderError('O cliente ainda não autorizou ligações da empresa. Peça permissão na conversa.', 403);
    const id = `wacid.fake-${this.nextId()}`;
    this.callsStarted.push({ ...m, id });
    return { id };
  }
  async getWhatsAppCallPermission(_c: WhatsAppCreds, to: string) {
    const status = this.callPermissions.get(to) ?? 'no_permission';
    return { status, expiresAt: null, canRequest: true, canCall: status !== 'no_permission', nextRequestAt: null };
  }
  async sendWhatsAppCallMessage(_c: WhatsAppCreds, m: WhatsAppCallMessage) {
    this.maybeFail(m.to);
    this.sent.push({ channel: 'whatsapp', to: m.to, payload: m });
    return { id: `fake-wa-${this.nextId()}` };
  }
  async setWhatsAppCalling(c: WhatsAppCreds, enabled: boolean) {
    this.calling.set(c.phoneNumberId, enabled);
  }

  /**
   * Servidores de e-mail simulados, por endereço da caixa. Senha com "errada" = login recusado;
   * servidor com "falha" = não conecta. Os testes colocam e-mails na INBOX com deliver().
   */
  mailServers = new Map<string, { uidValidity: string; nextUid: number; inbox: FetchedMail[] }>();
  mailboxSent: { from: string; message: EmailMessage; id: string }[] = [];
  private checkMailbox(c: MailboxConfig) {
    for (const h of [c.imap.host, c.smtp.host]) {
      if (!validHost(h)) throw new ProviderError('Servidor inválido. Use o nome (ex.: imap.hostinger.com).', 400);
      if (h.includes('falha')) throw new ProviderError('IMAP: não foi possível conectar ao servidor. Confira o servidor e a porta.', 502);
    }
    if (c.password.includes('errada')) throw new ProviderError('IMAP: usuário ou senha recusados. No Google/Microsoft use uma "senha de app".', 401);
  }
  private server(email: string) {
    let s = this.mailServers.get(email);
    if (!s) { s = { uidValidity: '1', nextUid: 1, inbox: [] }; this.mailServers.set(email, s); }
    return s;
  }
  /** Coloca um e-mail na INBOX simulada da caixa. */
  deliver(mailbox: string, m: Partial<FetchedMail> & { from: string }) {
    const s = this.server(mailbox);
    const mail: FetchedMail = {
      uid: s.nextUid++, to: [mailbox], cc: [], subject: '', text: null, html: null, messageId: null, inReplyTo: null,
      date: new Date(), automated: false, attachments: [], truncated: false, ...m,
    };
    s.inbox.push(mail);
    return mail;
  }
  async verifyMailbox(c: MailboxConfig) {
    this.checkMailbox(c);
  }
  async fetchMailbox(c: MailboxConfig, st: MailboxState, o: FetchOptions = {}): Promise<FetchResult> {
    this.checkMailbox(c);
    const s = this.server(c.email);
    const top = s.nextUid - 1;
    const days = o.sinceDays ?? 0;
    if (!days && st.uidValidity !== s.uidValidity) return { uidValidity: s.uidValidity, lastUid: top, messages: [] };
    const newAfter = st.uidValidity === s.uidValidity ? st.lastUid : top;
    let fromUid = newAfter;
    let wanted: Set<number> | null = null;
    if (days) {
      const since = Date.now() - days * 86_400_000;
      const recent = s.inbox.filter((m) => (m.date?.getTime() ?? 0) >= since).map((m) => m.uid);
      wanted = new Set(recent);
      if (recent.length) fromUid = Math.min(Math.min(...recent) - 1, fromUid);
    }
    const messages = s.inbox.filter((m) => m.uid > fromUid && (m.uid > newAfter || !wanted || wanted.has(m.uid)))
      .sort((a, b) => a.uid - b.uid).slice(0, FETCH_BATCH);
    return { uidValidity: s.uidValidity, lastUid: messages.length ? messages[messages.length - 1].uid : Math.max(fromUid, top), messages };
  }
  async sendMailbox(c: MailboxConfig, m: EmailMessage) {
    this.checkMailbox(c);
    this.maybeFail(m.to);
    const id = m.messageId ?? `<fake-${this.nextId()}@${c.email.split('@')[1]}>`;
    this.mailboxSent.push({ from: c.email, message: m, id });
    return { id };
  }
}
