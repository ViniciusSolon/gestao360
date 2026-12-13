import OpenAI from 'openai';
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
export interface AiMessage { stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal'; content: AiBlock[] }

/** Falha do provedor, já classificada (sem conteúdo da conversa). */
export type AiErrorKind = 'auth' | 'quota' | 'rate_limit' | 'model' | 'bad_request' | 'network' | 'provider';
export class AiProviderError extends Error {
  constructor(readonly kind: AiErrorKind, readonly status: number | undefined, readonly detail: string) { super(detail); }
}

export function classifyOpenAiError(e: unknown): AiProviderError {
  if (e instanceof OpenAI.APIConnectionError) return new AiProviderError('network', undefined, e.message);
  if (e instanceof OpenAI.APIError) {
    const detail = [e.status, e.type, e.code, e.param, e.message].filter(Boolean).join(' | ').replace(/sk-[A-Za-z0-9_*-]+/g, 'sk-***');
    const kind: AiErrorKind = e.status === 401 || e.status === 403 ? 'auth'
      : e.status === 429 && (e.code === 'insufficient_quota' || e.type === 'insufficient_quota') ? 'quota'
      : e.status === 429 ? 'rate_limit'
      : e.status === 404 || e.code === 'model_not_found' ? 'model'
      : e.status === 400 ? 'bad_request' : 'provider';
    return new AiProviderError(kind, e.status, detail);
  }
  return new AiProviderError('provider', undefined, e instanceof Error ? e.message : String(e));
}

export interface AiModel {
  readonly model: string;
  create(req: AiRequest): Promise<AiMessage>;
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
  return { stop_reason: stop, content };
}

export class OpenAiModel implements AiModel {
  private client: OpenAI;
  constructor(apiKey: string, readonly model: string, private reasoning: OpenAI.ReasoningEffort | undefined) {
    this.client = new OpenAI({ apiKey, timeout: 120_000, maxRetries: 2 });
  }
  async create(req: AiRequest): Promise<AiMessage> {
    let res: OpenAI.Chat.ChatCompletion;
    try {
      res = await this.client.chat.completions.create({
      model: this.model,
      messages: toOpenAiMessages(req),
      tools: req.tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.input_schema } })),
      tool_choice: 'auto',
      max_completion_tokens: req.max_tokens,
      ...(this.reasoning ? { reasoning_effort: this.reasoning } : {}),
      // não guardar as conversas no painel da OpenAI
      store: false,
      });
    } catch (e) {
      throw classifyOpenAiError(e);
    }
    return fromOpenAi(res);
  }
}

export function createAiModel(config: Config): AiModel | null {
  return config.OPENAI_API_KEY ? new OpenAiModel(config.OPENAI_API_KEY, config.LEVERAI_MODEL, config.LEVERAI_REASONING || undefined) : null;
}
