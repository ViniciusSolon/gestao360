import OpenAI, { toFile } from 'openai';
import type { Config } from '../config.js';

/**
 * Modelo de linguagem do LeverAI. O LeverAI fala um formato neutro (abaixo) e o adaptador
 * traduz para o provedor (hoje a OpenAI, Chat Completions com ferramentas). Nos testes, um
 * modelo roteirizado implementa a mesma interface (o serviço externo é o único "dublê").
 */
export type AiBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown };
export interface AiToolResult { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }
export interface AiMessageParam { role: 'user' | 'assistant'; content: string | (AiBlock | AiToolResult)[] }
export interface AiTool { name: string; description: string; input_schema: Record<string, unknown> }
export interface AiRequest { system: string; messages: AiMessageParam[]; tools: AiTool[]; max_tokens: number }
export interface AiMessage {
  stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal';
  content: AiBlock[];
  /** Tokens cobrados pelo provedor (base do custo do bloco IA das automações) */
  usage?: { input: number; output: number };
}

/** Falha do provedor, já classificada (sem conteúdo da conversa). */
export type AiErrorKind = 'auth' | 'quota' | 'rate_limit' | 'model' | 'bad_request' | 'network' | 'provider';
export class AiProviderError extends Error {
  constructor(readonly kind: AiErrorKind, readonly status: number | undefined, readonly detail: string, readonly param?: string) { super(detail); }
}

export function classifyOpenAiError(e: unknown): AiProviderError {
  if (e instanceof OpenAI.APIConnectionError) return new AiProviderError('network', undefined, e.message);
  if (e instanceof OpenAI.APIError) {
    const detail = [e.status, e.type, e.code, e.param, e.message].filter(Boolean).join(' | ').replace(/sk-[A-Za-z0-9_*-]+/g, 'sk-***');
    const modelIssue = e.code === 'model_not_found' || /model/i.test(String(e.param ?? '')) || (e.status === 403 && /model/i.test(e.message));
    const kind: AiErrorKind = modelIssue || e.status === 404 ? 'model'
      : e.status === 401 || e.status === 403 ? 'auth'
      : e.status === 429 && (e.code === 'insufficient_quota' || e.type === 'insufficient_quota') ? 'quota'
      : e.status === 429 ? 'rate_limit'
      : e.status === 400 ? 'bad_request' : 'provider';
    return new AiProviderError(kind, e.status, detail, e.param ?? undefined);
  }
  return new AiProviderError('provider', undefined, e instanceof Error ? e.message : String(e));
}

export interface AiModel {
  readonly model: string;
  /** Modelos que podem ser tentados (para a mensagem de erro) */
  readonly tried?: string;
  create(req: AiRequest): Promise<AiMessage>;
  /** Fala → texto (português). O áudio não é guardado em lugar nenhum. */
  transcribe?(audio: Buffer, mime: string): Promise<string>;
}

/** Converte o formato neutro para mensagens da OpenAI. */
export function toOpenAiMessages(req: AiRequest): OpenAI.Chat.ChatCompletionMessageParam[] {
  const out: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: 'system', content: req.system }];
  for (const m of req.messages) {
    if (typeof m.content === 'string') { out.push({ role: m.role, content: m.content }); continue; }
    if (m.role === 'assistant') {
      const text = m.content.filter((b): b is Extract<AiBlock, { type: 'text' }> => b.type === 'text').map((b) => b.text).join('\n');
      const calls = m.content.filter((b): b is Extract<AiBlock, { type: 'tool_use' }> => b.type === 'tool_use');
      out.push({
        role: 'assistant', content: text || null,
        ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: typeof c.input === 'string' ? c.input : JSON.stringify(c.input ?? {}) } })) } : {}),
      });
      continue;
    }
    // respostas das ferramentas: uma mensagem "tool" por chamada, na ordem
    for (const b of m.content) {
      if (b.type === 'tool_result') out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: b.is_error ? `ERRO: ${b.content}` : b.content });
      else if (b.type === 'text') out.push({ role: 'user', content: b.text });
    }
  }
  return out;
}

/** Converte a resposta da OpenAI para o formato neutro. */
export function fromOpenAi(res: OpenAI.Chat.ChatCompletion): AiMessage {
  const choice = res.choices[0];
  if (!choice) return { stop_reason: 'end_turn', content: [] };
  const msg = choice.message;
  if (msg.refusal || choice.finish_reason === 'content_filter') return { stop_reason: 'refusal', content: [] };
  const content: AiBlock[] = [];
  if (msg.content) content.push({ type: 'text', text: msg.content });
  for (const c of msg.tool_calls ?? []) {
    if (c.type !== 'function') continue;
    let input: unknown;
    try { input = JSON.parse(c.function.arguments || '{}'); } catch { input = c.function.arguments; } // inválido: a validação devolve erro ao modelo
    content.push({ type: 'tool_use', id: c.id, name: c.function.name, input });
  }
  const hasCalls = content.some((b) => b.type === 'tool_use');
  const stop = choice.finish_reason === 'length' ? 'max_tokens' : hasCalls ? 'tool_use' : 'end_turn';
  const usage = res.usage ? { input: res.usage.prompt_tokens ?? 0, output: res.usage.completion_tokens ?? 0 } : undefined;
  return { stop_reason: stop, content, ...(usage ? { usage } : {}) };
}

/** Modelos de raciocínio aceitam reasoning_effort; os outros (ex.: gpt-4.1-nano) recusam o parâmetro. */
const isReasoningModel = (m: string) => /^(gpt-5|o\d)/.test(m);

/**
 * Tenta os modelos na ordem configurada; se a conta não tiver acesso a um (404/403 de modelo),
 * passa para o próximo e lembra o primeiro que funcionou.
 */
export class OpenAiModel implements AiModel {
  private client: OpenAI;
  private current = 0;
  /** Esforço de raciocínio aceito por modelo (alguns recusam raciocínio junto com ferramentas) */
  private effort = new Map<string, OpenAI.ReasoningEffort | null>();
  private currentAudio = 0;
  constructor(apiKey: string, private models: string[], private reasoning: OpenAI.ReasoningEffort | undefined,
    opts: { baseURL?: string; maxRetries?: number; transcribeModels?: string[] } = {}) {
    this.audioModels = opts.transcribeModels?.length ? opts.transcribeModels : ['gpt-4o-mini-transcribe', 'whisper-1'];
    this.client = new OpenAI({ apiKey, timeout: 120_000, maxRetries: opts.maxRetries ?? 2, ...(opts.baseURL ? { baseURL: opts.baseURL } : {}) });
  }
  private audioModels: string[];
  get model() { return this.models[this.current]; }
  get transcribeModel() { return this.audioModels[this.currentAudio]; }

  /** Transcrição; se o projeto da OpenAI não tiver o modelo, tenta o próximo da lista. */
  async transcribe(audio: Buffer, mime: string): Promise<string> {
    const ext = mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac') ? 'm4a' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : mime.includes('mpeg') ? 'mp3' : 'webm';
    for (;;) {
      const model = this.audioModels[this.currentAudio];
      try {
        const r = await this.client.audio.transcriptions.create({
          file: await toFile(audio, `fala.${ext}`, { type: mime }), model, language: 'pt',
        });
        return (r.text ?? '').trim();
      } catch (e) {
        const err = classifyOpenAiError(e);
        if (err.kind === 'model' && this.currentAudio < this.audioModels.length - 1) { this.currentAudio++; continue; }
        throw err;
      }
    }
  }
  get tried() { return this.models.join(', '); }
  /** Ordem de tentativa: o configurado, depois 'none' (sem raciocínio), depois sem o parâmetro. */
  private efforts(model: string): (OpenAI.ReasoningEffort | null)[] {
    if (this.effort.has(model)) return [this.effort.get(model)!];
    if (!isReasoningModel(model)) return [null];
    return [...new Set<OpenAI.ReasoningEffort | null>([this.reasoning ?? null, 'none', null])];
  }
  async create(req: AiRequest): Promise<AiMessage> {
    for (;;) {
      const model = this.models[this.current];
      const options = this.efforts(model);
      let lastErr: AiProviderError | null = null;
      let moved = false;
      for (const eff of options) {
        try {
          const msg = await this.call(model, eff, req);
          this.effort.set(model, eff);
          return msg;
        } catch (e) {
          lastErr = e as AiProviderError;
          if (lastErr.kind === 'bad_request' && lastErr.param === 'reasoning_effort') continue;
          if (lastErr.kind === 'model' && this.current < this.models.length - 1) { this.current++; moved = true; break; }
          throw lastErr;
        }
      }
      if (moved) continue;
      throw lastErr!;
    }
  }
  private async call(model: string, eff: OpenAI.ReasoningEffort | null, req: AiRequest): Promise<AiMessage> {
    try {
      const res = await this.client.chat.completions.create({
        model,
        messages: toOpenAiMessages(req),
        tools: req.tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.input_schema } })),
        tool_choice: 'auto',
        max_completion_tokens: req.max_tokens,
        ...(eff ? { reasoning_effort: eff } : {}),
        // não guardar as conversas no painel da OpenAI
        store: false,
      });
      return fromOpenAi(res);
    } catch (e) {
      throw classifyOpenAiError(e);
    }
  }
}

export function createAiModel(config: Config): AiModel | null {
  const models = config.LEVERAI_MODEL.split(',').map((m) => m.trim()).filter(Boolean);
  const transcribeModels = config.LEVERAI_TRANSCRIBE_MODEL.split(',').map((m) => m.trim()).filter(Boolean);
  return config.OPENAI_API_KEY ? new OpenAiModel(config.OPENAI_API_KEY, models, config.LEVERAI_REASONING || undefined, { transcribeModels }) : null;
}
