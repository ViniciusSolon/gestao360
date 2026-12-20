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
/**
 * Credenciais de um número. `provider` 'evolution' = conexão não oficial (QR Code pela
 * EvolutionAPI): `instance` é o nome da instância e `accessToken` a chave dela.
 */
export interface WhatsAppCreds { accessToken: string; phoneNumberId: string; provider?: 'meta' | 'evolution'; instance?: string }

/** Estado de uma conexão não oficial na EvolutionAPI. */
export interface EvoStatus { state: 'qr' | 'connecting' | 'open' | 'close'; qr: string | null; pairingCode: string | null }

/** Funções da EvolutionAPI (servidor interno, conexão não oficial por QR Code). */
export interface EvolutionSetup {
  /** Cria a instância com o webhook interno (o token vai num cabeçalho). Devolve a chave da instância. */
  evoCreate(instance: string, webhook: { url: string; token: string }): Promise<{ key: string }>;
  /** Pede/atualiza o QR Code (ou diz que já está conectado). */
  evoConnect(instance: string, key: string): Promise<EvoStatus>;
  evoLogout(instance: string, key: string): Promise<void>;
  evoDelete(instance: string): Promise<void>;
}
const NOT_OFFICIAL = 'Número não oficial (QR Code): só envia texto. Modelos, campanhas e ligações só pelo WhatsApp oficial.';
const isEvo = (c: WhatsAppCreds) => c.provider === 'evolution';
export interface SmsCreds { apiToken: string; from: string }

export interface SendResult { id: string }

export interface WhatsAppNumberInfo { displayNumber: string | null; verifiedName: string | null; quality: 'GREEN' | 'YELLOW' | 'RED' | 'UNKNOWN' }

/** Número de uma conta do WhatsApp Business (WABA), visto pela Meta. */
export interface WabaPhone { id: string; displayNumber: string | null; verifiedName: string | null }
/** Modelo de mensagem como a Meta devolve, já no formato da Lever. */
export interface MetaTemplate {
  id: string; name: string; language: string; status: string;
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION' | null;
  rejectedReason: string | null; body: string; params: number;
  /** false = tem partes que a Lever ainda não preenche (mídia/variável no cabeçalho, botão com variável…) */
  sendable: boolean;
}
export interface NewMetaTemplate { name: string; language: string; category: 'MARKETING' | 'UTILITY'; body: string; examples: string[] }
/** Resultado da conferência de um token da Meta (debug_token). */
export interface MetaTokenInfo { appId: string | null; valid: boolean; wabaIds: string[] | null }

/** Funções da Meta usadas no "Conectar com a Meta" (cadastro incorporado) e nos modelos. */
export interface MetaSetup {
  /** Troca o código do cadastro incorporado pelo token da empresa (não expira). */
  exchangeMetaCode(appId: string, appSecret: string, code: string): Promise<string>;
  /** Confere de qual app é o token e a quais contas do WhatsApp ele dá acesso. */
  inspectMetaToken(appId: string, appSecret: string, token: string): Promise<MetaTokenInfo>;
  listWabaPhones(token: string, wabaId: string): Promise<WabaPhone[]>;
  /** Assina o app nos avisos (webhook) da conta do WhatsApp. */
  subscribeWaba(token: string, wabaId: string): Promise<void>;
  /** Registra o número na Cloud API (com o PIN de verificação em duas etapas). */
  registerWaNumber(token: string, phoneNumberId: string, pin: string): Promise<void>;
  listWaTemplates(token: string, wabaId: string): Promise<MetaTemplate[]>;
  createWaTemplate(token: string, wabaId: string, t: NewMetaTemplate): Promise<{ id: string; status: string; category: string | null }>;
}

const TEMPLATE_BUTTONS_OK = new Set(['QUICK_REPLY', 'PHONE_NUMBER', 'URL']);

/** Modelo da Meta (GET /{waba}/message_templates) → formato da Lever. null = sem texto no corpo. */
export function parseMetaTemplate(j: any): MetaTemplate | null {
  const comps: any[] = Array.isArray(j?.components) ? j.components : [];
  const bodyC = comps.find((x) => String(x?.type).toUpperCase() === 'BODY');
  const body = typeof bodyC?.text === 'string' ? bodyC.text.slice(0, 1024) : '';
  const id = String(j?.id ?? '');
  const name = String(j?.name ?? '');
  const language = String(j?.language ?? '');
  if (!body || !/^\d{1,30}$/.test(id) || !/^[a-z0-9_]{1,512}$/.test(name) || !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(language)) return null;
  const nums = [...body.matchAll(/\{\{(\d{1,3})\}\}/g)].map((m) => Number(m[1]));
  const params = nums.length ? Math.max(...nums) : 0;
  let sendable = params <= 10 && !/\{\{[^}]*[^\d}][^}]*\}\}/.test(body); // variáveis com nome ({{nome}}) a Lever não preenche
  const cat = String(j?.category ?? '').toUpperCase();
  if (cat === 'AUTHENTICATION') sendable = false;
  for (const c of comps) {
    const t = String(c?.type).toUpperCase();
    if (t === 'HEADER' && (String(c?.format ?? 'TEXT').toUpperCase() !== 'TEXT' || /\{\{/.test(String(c?.text ?? '')))) sendable = false;
    if (t === 'BUTTONS') {
      for (const b of Array.isArray(c?.buttons) ? c.buttons : []) {
        if (!TEMPLATE_BUTTONS_OK.has(String(b?.type).toUpperCase()) || /\{\{/.test(String(b?.url ?? ''))) sendable = false;
      }
    }
    if (t === 'CAROUSEL' || t === 'LIMITED_TIME_OFFER') sendable = false;
  }
  const status = String(j?.status ?? 'PENDING').toUpperCase().replace(/[^A-Z_]/g, '').slice(0, 30) || 'PENDING';
  const reason = typeof j?.rejected_reason === 'string' && j.rejected_reason !== 'NONE' ? j.rejected_reason.slice(0, 500) : null;
  return {
    id, name, language, status, body, params: Math.min(params, 10), sendable, rejectedReason: reason,
    category: cat === 'MARKETING' || cat === 'UTILITY' || cat === 'AUTHENTICATION' ? cat : null,
  };
}

export interface MessagingProviders extends MetaSetup, EvolutionSetup {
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

/** Token recusado pela Meta (HTTP 401 ou código 190): expirou, foi revogado ou é de outro app. */
export const TOKEN_REJECTED =
  'a Meta recusou o acesso deste número (token expirado, revogado ou de outro app). Reconecte o número em Canais de atendimento › “Conectar com a Meta”, que gera um token que não expira.';
const metaError = (r: { status: number; json: any }) =>
  r.status === 401 || r.json?.error?.code === 190
    ? new ProviderError(`WhatsApp ${r.status}: ${TOKEN_REJECTED}`, 401)
    : new ProviderError(`WhatsApp ${r.status}: ${String(r.json?.error?.message ?? 'erro').slice(0, 200)}`, r.status);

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
  constructor(private readonly graphVersion: string, private readonly evo: { url: string; apiKey: string; origin?: string } | null = null) {}

  // ---------- EvolutionAPI (conexão não oficial) ----------
  private evoBase() {
    if (!this.evo) throw new ProviderError('A conexão não oficial não está ativada no servidor');
    return this.evo.url.replace(/\/+$/, '');
  }
  private async evoCall(method: 'GET' | 'POST' | 'DELETE', path: string, key: string, body?: unknown) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(`${this.evoBase()}${path}`, {
        method, signal: ctrl.signal,
        // Origin: sem ela a EvolutionAPI responde 500 "Not allowed by CORS" (veja EVOLUTION_ORIGIN)
        headers: { apikey: key, Origin: this.evo?.origin ?? 'http://api:3333', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* não-JSON */ }
      if (!res.ok) {
        const msg = json?.response?.message ?? json?.message ?? json?.error ?? 'erro';
        throw new ProviderError(`Servidor de QR Code ${res.status}: ${String(Array.isArray(msg) ? msg[0] : msg).slice(0, 200)}`, res.status);
      }
      return json;
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      throw new ProviderError((e as Error).name === 'AbortError' ? 'O servidor de QR Code não respondeu a tempo' : 'O servidor de QR Code está fora do ar');
    } finally {
      clearTimeout(timer);
    }
  }
  async evoCreate(instance: string, webhook: { url: string; token: string }) {
    const j = await this.evoCall('POST', '/instance/create', this.evo?.apiKey ?? '', {
      instanceName: instance, integration: 'WHATSAPP-BAILEYS', qrcode: false,
      groupsIgnore: true, rejectCall: false, alwaysOnline: false, readMessages: false, readStatus: false, syncFullHistory: false,
      webhook: { enabled: true, url: webhook.url, byEvents: false, base64: false, headers: { 'x-lever-token': webhook.token },
        events: ['CONNECTION_UPDATE', 'MESSAGES_UPSERT', 'MESSAGES_UPDATE'] },
    });
    const key = typeof j?.hash === 'string' ? j.hash : j?.hash?.apikey;
    if (typeof key !== 'string' || key.length < 8) throw new ProviderError('O servidor de QR Code não devolveu a chave da instância');
    return { key };
  }
  async evoConnect(instance: string, key: string): Promise<EvoStatus> {
    const j = await this.evoCall('GET', `/instance/connect/${encodeURIComponent(instance)}`, key);
    if (j?.instance?.state === 'open') return { state: 'open', qr: null, pairingCode: null };
    const qr = typeof j?.base64 === 'string' && j.base64.startsWith('data:image/') ? j.base64 : null;
    return { state: qr ? 'qr' : 'connecting', qr, pairingCode: typeof j?.pairingCode === 'string' ? j.pairingCode : null };
  }
  async evoLogout(instance: string, key: string) {
    await this.evoCall('DELETE', `/instance/logout/${encodeURIComponent(instance)}`, key);
  }
  async evoDelete(instance: string) {
    await this.evoCall('DELETE', `/instance/delete/${encodeURIComponent(instance)}`, this.evo?.apiKey ?? '');
  }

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
    if (isEvo(c)) throw new ProviderError(NOT_OFFICIAL, 400);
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
    if (isEvo(c)) {
      const j = await this.evoCall('POST', `/message/sendText/${encodeURIComponent(c.instance ?? '')}`, c.accessToken, { number: m.to, text: m.text });
      const id = j?.key?.id;
      if (typeof id !== 'string' || !id) throw new ProviderError('O servidor de QR Code não confirmou o envio');
      return { id: id.slice(0, 200) };
    }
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
    if (isEvo(c)) throw new ProviderError(NOT_OFFICIAL, 400);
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
    if (isEvo(c)) throw new ProviderError(NOT_OFFICIAL, 400);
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
    if (isEvo(c)) throw new ProviderError(NOT_OFFICIAL, 400);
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
    if (isEvo(c)) throw new ProviderError(NOT_OFFICIAL, 400);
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
    if (isEvo(c)) throw new ProviderError(NOT_OFFICIAL, 400);
    const r = await getJson(
      `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}/call_permissions?user_wa_id=${encodeURIComponent(to)}`,
      { Authorization: `Bearer ${c.accessToken}` },
    );
    if (!r.ok) throw metaError(r);
    return parseCallPermission(r.json);
  }

  async sendWhatsAppCallMessage(c: WhatsAppCreds, m: WhatsAppCallMessage) {
    if (isEvo(c)) throw new ProviderError(NOT_OFFICIAL, 400);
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
    if (isEvo(c)) throw new ProviderError(NOT_OFFICIAL, 400);
    const r = await postJson(
      `https://graph.facebook.com/${this.graphVersion}/${encodeURIComponent(c.phoneNumberId)}/settings`,
      { Authorization: `Bearer ${c.accessToken}` },
      // Ligado: botão de ligar visível e retorno automático (quem liga já autoriza a empresa a ligar de volta)
      { calling: enabled ? { status: 'ENABLED', call_icon_visibility: 'DEFAULT', callback_permission_status: 'ENABLED' } : { status: 'DISABLED' } },
    );
    if (!r.ok || r.json?.success === false) throw metaError(r);
  }

  // ---------- Cadastro incorporado e modelos (Meta) ----------
  private graph(path: string) { return `https://graph.facebook.com/${this.graphVersion}/${path}`; }

  async exchangeMetaCode(appId: string, appSecret: string, code: string) {
    const q = new URLSearchParams({ client_id: appId, client_secret: appSecret, code });
    const r = await getJson(this.graph(`oauth/access_token?${q}`), {});
    const token = r.json?.access_token;
    if (!r.ok || typeof token !== 'string' || !token) throw metaError(r);
    return token;
  }

  async inspectMetaToken(appId: string, appSecret: string, token: string): Promise<MetaTokenInfo> {
    const q = new URLSearchParams({ input_token: token, access_token: `${appId}|${appSecret}` });
    const r = await getJson(this.graph(`debug_token?${q}`), {});
    if (!r.ok) throw metaError(r);
    const d = r.json?.data ?? {};
    const scopes: any[] = Array.isArray(d.granular_scopes) ? d.granular_scopes : [];
    const waba = scopes.filter((x) => x?.scope === 'whatsapp_business_management' || x?.scope === 'whatsapp_business_messaging');
    const ids = waba.flatMap((x) => (Array.isArray(x?.target_ids) ? x.target_ids.map(String) : []));
    // sem target_ids = a Meta não restringiu (vale para todas as contas que o token enxerga)
    return { appId: d.app_id ? String(d.app_id) : null, valid: d.is_valid === true, wabaIds: waba.length && ids.length ? [...new Set(ids)] : null };
  }

  async listWabaPhones(token: string, wabaId: string): Promise<WabaPhone[]> {
    const r = await getJson(this.graph(`${encodeURIComponent(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name&limit=100`), { Authorization: `Bearer ${token}` });
    if (!r.ok) throw metaError(r);
    return (Array.isArray(r.json?.data) ? r.json.data : []).map((p: any) => {
      const display = String(p?.display_phone_number ?? '').replace(/\D/g, '');
      return { id: String(p?.id ?? ''), displayNumber: /^\d{8,15}$/.test(display) ? display : null, verifiedName: typeof p?.verified_name === 'string' ? p.verified_name : null };
    }).filter((p: WabaPhone) => /^\d{5,30}$/.test(p.id));
  }

  async subscribeWaba(token: string, wabaId: string) {
    const r = await postJson(this.graph(`${encodeURIComponent(wabaId)}/subscribed_apps`), { Authorization: `Bearer ${token}` }, {});
    if (!r.ok || r.json?.success !== true) throw metaError(r);
  }

  async registerWaNumber(token: string, phoneNumberId: string, pin: string) {
    const r = await postJson(this.graph(`${encodeURIComponent(phoneNumberId)}/register`), { Authorization: `Bearer ${token}` }, { messaging_product: 'whatsapp', pin });
    if (!r.ok || r.json?.success !== true) throw metaError(r);
  }

  async listWaTemplates(token: string, wabaId: string) {
    const out: MetaTemplate[] = [];
    let url: string | null = this.graph(`${encodeURIComponent(wabaId)}/message_templates?fields=id,name,language,status,category,rejected_reason,components&limit=100`);
    // até 5 páginas (500 modelos): evita laço sem fim se a Meta devolver paginação estranha
    for (let page = 0; url && page < 5; page++) {
      const r = await getJson(url, { Authorization: `Bearer ${token}` }, 20000);
      if (!r.ok) throw metaError(r);
      for (const j of Array.isArray(r.json?.data) ? r.json.data : []) {
        const t = parseMetaTemplate(j);
        if (t) out.push(t);
      }
      const next = r.json?.paging?.next;
      url = typeof next === 'string' && next.startsWith('https://graph.facebook.com/') ? next : null;
    }
    return out;
  }

  async createWaTemplate(token: string, wabaId: string, t: NewMetaTemplate) {
    const body: Record<string, unknown> = { type: 'BODY', text: t.body };
    if (t.examples.length) body.example = { body_text: [t.examples] };
    const r = await postJson(this.graph(`${encodeURIComponent(wabaId)}/message_templates`), { Authorization: `Bearer ${token}` },
      { name: t.name, language: t.language, category: t.category, components: [body] });
    const id = r.json?.id;
    if (!r.ok || !id) throw new ProviderError(`Meta ${r.status}: ${String(r.json?.error?.error_user_msg ?? r.json?.error?.message ?? 'erro').slice(0, 300)}`, r.status);
    return { id: String(id), status: String(r.json?.status ?? 'PENDING').toUpperCase(), category: r.json?.category ? String(r.json.category).toUpperCase() : null };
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
    if (isEvo(c)) throw new ProviderError(NOT_OFFICIAL, 400);
    this.maybeFail(m.to);
    this.sent.push({ channel: 'whatsapp', to: m.to, payload: m, from: c.phoneNumberId });
    return { id: `fake-wa-${this.nextId()}` };
  }
  async sendWhatsAppText(c: WhatsAppCreds, m: WhatsAppText) {
    this.maybeFail(m.to);
    if (isEvo(c)) {
      const inst = this.evoInstances.get(c.instance ?? '');
      if (!inst || inst.key !== c.accessToken) throw new ProviderError('Servidor de QR Code 401: Unauthorized', 401);
      if (inst.state !== 'open') throw new ProviderError('Servidor de QR Code 400: instância não conectada', 400);
      this.sent.push({ channel: 'whatsapp', to: m.to, payload: m, from: c.instance });
      return { id: `3EB0${this.nextId().replace(/[^a-z0-9]/gi, '').toUpperCase()}` };
    }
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
    if (c.accessToken.includes('invalido')) throw new ProviderError(`WhatsApp 401: ${TOKEN_REJECTED}`, 401);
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
    if (c.accessToken.includes('invalido')) throw new ProviderError(`WhatsApp 401: ${TOKEN_REJECTED}`, 401);
    this.calling.set(c.phoneNumberId, enabled);
  }

  /**
   * Meta simulada para o cadastro incorporado: contas (WABA) com números e modelos.
   * Código com "invalido" = recusado; `metaGrants` limita as contas que um código libera
   * (padrão: todas); `metaRegisterFail` = números cujo registro a Meta recusa.
   */
  /** EvolutionAPI simulada: instâncias criadas (com o webhook) e o estado de cada uma. */
  evoInstances = new Map<string, { key: string; webhook: { url: string; token: string }; state: EvoStatus['state'] }>();
  evoDown = false;
  private evoUp() { if (this.evoDown) throw new ProviderError('O servidor de QR Code está fora do ar'); }
  async evoCreate(instance: string, webhook: { url: string; token: string }) {
    this.evoUp();
    const key = `EVOKEY-${this.nextId()}`;
    this.evoInstances.set(instance, { key, webhook, state: 'qr' });
    return { key };
  }
  async evoConnect(instance: string, key: string): Promise<EvoStatus> {
    this.evoUp();
    const i = this.evoInstances.get(instance);
    if (!i || i.key !== key) throw new ProviderError('Servidor de QR Code 401: Unauthorized', 401);
    if (i.state === 'open') return { state: 'open', qr: null, pairingCode: null };
    // só no ambiente de dev: simula o celular lendo o QR depois de algumas consultas
    if (this.evoAutoOpenAfter > 0 && (this.evoPolls.set(instance, (this.evoPolls.get(instance) ?? 0) + 1).get(instance)! >= this.evoAutoOpenAfter)) {
      i.state = 'open';
      return { state: 'open', qr: null, pairingCode: null };
    }
    i.state = 'qr';
    return { state: 'qr', qr: 'data:image/png;base64,iVBORw0KGgo=', pairingCode: null };
  }
  async evoLogout(instance: string, key: string) {
    this.evoUp();
    const i = this.evoInstances.get(instance);
    if (i && i.key === key) { i.state = 'close'; this.evoPolls.delete(instance); }
  }
  async evoDelete(instance: string) { this.evoUp(); this.evoInstances.delete(instance); }
  /** Dev: quantas consultas ao QR até “conectar” sozinho (0 = nunca; os testes mudam o estado direto). */
  evoAutoOpenAfter = 0;
  private evoPolls = new Map<string, number>();

  metaWabas = new Map<string, { phones: WabaPhone[]; templates: MetaTemplate[] }>();
  metaGrants = new Map<string, string[]>();
  metaRegisterFail = new Set<string>();
  metaSubscribed: string[] = [];
  metaRegistered: { phoneNumberId: string; pin: string }[] = [];
  metaAppId = '';
  private metaWaba(id: string) {
    const w = this.metaWabas.get(id);
    if (!w) throw new ProviderError('WhatsApp 400: conta do WhatsApp não encontrada (simulado)', 400);
    return w;
  }
  async exchangeMetaCode(_appId: string, _appSecret: string, code: string) {
    if (code.includes('invalido')) throw new ProviderError('WhatsApp 400: código expirado ou já usado (simulado)', 400);
    return `fake-biz-token.${code}`;
  }
  async inspectMetaToken(appId: string, _appSecret: string, token: string): Promise<MetaTokenInfo> {
    const code = token.replace(/^fake-biz-token\./, '');
    return { appId: this.metaAppId || appId, valid: token.startsWith('fake-biz-token.'), wabaIds: this.metaGrants.get(code) ?? [...this.metaWabas.keys()] };
  }
  async listWabaPhones(_token: string, wabaId: string) { return this.metaWaba(wabaId).phones; }
  async subscribeWaba(_token: string, wabaId: string) { this.metaWaba(wabaId); this.metaSubscribed.push(wabaId); }
  async registerWaNumber(_token: string, phoneNumberId: string, pin: string) {
    if (this.metaRegisterFail.has(phoneNumberId)) throw new ProviderError('WhatsApp 400: o número já tem verificação em duas etapas com outro PIN (simulado)', 400);
    this.metaRegistered.push({ phoneNumberId, pin });
  }
  async listWaTemplates(_token: string, wabaId: string) { return this.metaWaba(wabaId).templates; }
  async createWaTemplate(_token: string, wabaId: string, t: NewMetaTemplate) {
    const w = this.metaWaba(wabaId);
    if (t.name.includes('recusado')) throw new ProviderError('Meta 400: o conteúdo do modelo viola as políticas (simulado)', 400);
    const id = String(900000 + w.templates.length + 1);
    w.templates.push({ id, name: t.name, language: t.language, status: 'PENDING', category: t.category, rejectedReason: null, body: t.body,
      params: t.examples.length, sendable: true });
    return { id, status: 'PENDING', category: t.category };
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
