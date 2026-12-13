import { describe, expect, it } from 'vitest';
import { fromOpenAi, toOpenAiMessages } from '../src/ai/model.js';

const res = (message: Record<string, unknown>, finish_reason = 'stop') =>
  ({ id: 'x', object: 'chat.completion', created: 0, model: 'gpt-5-nano', choices: [{ index: 0, finish_reason, logprobs: null, message: { role: 'assistant', content: null, refusal: null, ...message } }] }) as any;

describe('LeverAI ↔ OpenAI', () => {
  it('traduz sistema, histórico, chamadas de ferramenta e respostas na ordem', () => {
    const out = toOpenAiMessages({
      system: 'Você é o LeverAI', max_tokens: 100, tools: [],
      messages: [
        { role: 'user', content: 'pergunta 1' },
        { role: 'assistant', content: 'resposta 1' },
        { role: 'user', content: 'pergunta 2' },
        { role: 'assistant', content: [{ type: 'text', text: 'Vou consultar' }, { type: 'tool_use', id: 'c1', name: 'produtos', input: { texto: 'bob' } }, { type: 'tool_use', id: 'c2', name: 'agenda', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '[1]' }, { type: 'tool_result', tool_use_id: 'c2', content: 'falhou', is_error: true }] },
      ],
    });
    expect(out).toEqual([
      { role: 'system', content: 'Você é o LeverAI' },
      { role: 'user', content: 'pergunta 1' },
      { role: 'assistant', content: 'resposta 1' },
      { role: 'user', content: 'pergunta 2' },
      { role: 'assistant', content: 'Vou consultar', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'produtos', arguments: '{"texto":"bob"}' } },
        { id: 'c2', type: 'function', function: { name: 'agenda', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: '[1]' },
      { role: 'tool', tool_call_id: 'c2', content: 'ERRO: falhou' },
    ]);
  });

  it('traduz a resposta: texto, chamadas (JSON inválido segue como texto para dar erro), corte e recusa', () => {
    expect(fromOpenAi(res({ content: 'Olá' }))).toEqual({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Olá' }] });
    expect(fromOpenAi(res({ tool_calls: [
      { id: 'a', type: 'function', function: { name: 'produtos', arguments: '{"texto":"x"}' } },
      { id: 'b', type: 'function', function: { name: 'agenda', arguments: '{quebrado' } },
    ] }, 'tool_calls'))).toEqual({ stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'a', name: 'produtos', input: { texto: 'x' } },
      { type: 'tool_use', id: 'b', name: 'agenda', input: '{quebrado' },
    ] });
    expect(fromOpenAi(res({ content: 'parcial' }, 'length')).stop_reason).toBe('max_tokens');
    expect(fromOpenAi(res({ refusal: 'não posso' })).stop_reason).toBe('refusal');
    expect(fromOpenAi(res({}, 'content_filter')).stop_reason).toBe('refusal');
  });
});

import OpenAI from 'openai';
import { classifyOpenAiError } from '../src/ai/model.js';

describe('LeverAI: falhas da OpenAI', () => {
  const gen = (status: number, body: Record<string, unknown>) => OpenAI.APIError.generate(status, { error: body }, undefined, new Headers());
  it('classifica chave, crédito, limite, modelo e rede, sem expor a chave', () => {
    const auth = classifyOpenAiError(gen(401, { message: 'Incorrect API key provided: sk-proj-abc123XYZ', type: 'invalid_request_error', code: 'invalid_api_key' }));
    expect(auth.kind).toBe('auth');
    expect(auth.detail).not.toContain('abc123XYZ');
    expect(classifyOpenAiError(gen(429, { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' })).kind).toBe('quota');
    expect(classifyOpenAiError(gen(429, { message: 'Rate limit reached', type: 'requests', code: 'rate_limit_exceeded' })).kind).toBe('rate_limit');
    expect(classifyOpenAiError(gen(404, { message: 'The model does not exist', code: 'model_not_found' })).kind).toBe('model');
    expect(classifyOpenAiError(gen(400, { message: "Unsupported value: 'reasoning_effort'", param: 'reasoning_effort' }))).toMatchObject({ kind: 'bad_request', status: 400 });
    expect(classifyOpenAiError(new OpenAI.APIConnectionError({ message: 'Connection error.' })).kind).toBe('network');
  });
});

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenAiModel } from '../src/ai/model.js';

describe('LeverAI: escolha do modelo', () => {
  it('pula modelo que a conta não tem, lembra o que funcionou e só manda raciocínio para modelos GPT-5', async () => {
    const seen: { model: string; reasoning?: string; store?: boolean }[] = [];
    const available = new Set(['gpt-4.1-nano']);
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const b = JSON.parse(body);
        seen.push({ model: b.model, reasoning: b.reasoning_effort, store: b.store });
        res.setHeader('content-type', 'application/json');
        if (!available.has(b.model)) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: { message: `The model \`${b.model}\` does not exist or you do not have access to it.`, type: 'invalid_request_error', code: 'model_not_found' } }));
          return;
        }
        res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 0, model: b.model, choices: [{ index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', content: 'ok', refusal: null } }] }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    try {
      const port = (srv.address() as AddressInfo).port;
      const m = new OpenAiModel('sk-teste-0000000000000000', ['gpt-5.4-nano', 'gpt-5-nano', 'gpt-4.1-nano'], 'low', { baseURL: `http://127.0.0.1:${port}/v1`, maxRetries: 0 });
      const req = { system: 's', max_tokens: 100, tools: [], messages: [{ role: 'user' as const, content: 'oi' }] };
      expect(await m.create(req)).toEqual({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] });
      expect(seen).toEqual([
        { model: 'gpt-5.4-nano', reasoning: 'low', store: false },
        { model: 'gpt-5-nano', reasoning: 'low', store: false },
        { model: 'gpt-4.1-nano', reasoning: undefined, store: false },
      ]);
      expect(m.model).toBe('gpt-4.1-nano');
      await m.create(req);
      expect(seen.slice(3).map((x) => x.model)).toEqual(['gpt-4.1-nano']);
      // nenhum disponível: erro de modelo com a lista tentada
      available.clear();
      const none = new OpenAiModel('sk-teste-0000000000000000', ['a-1', 'b-2'], 'low', { baseURL: `http://127.0.0.1:${port}/v1`, maxRetries: 0 });
      await expect(none.create(req)).rejects.toMatchObject({ kind: 'model', status: 404 });
      expect(none.tried).toBe('a-1, b-2');
    } finally {
      srv.close();
    }
  });
});

describe('LeverAI: raciocínio + ferramentas', () => {
  it('quando o modelo recusa reasoning_effort com ferramentas, tenta "none" e depois sem o parâmetro, e lembra', async () => {
    const seen: (string | undefined)[] = [];
    const srv = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const b = JSON.parse(body);
        seen.push(b.reasoning_effort);
        res.setHeader('content-type', 'application/json');
        if (b.reasoning_effort && b.reasoning_effort !== 'none' && b.tools?.length) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: "Function tools with reasoning_effort are not supported for gpt-5.4-nano in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.", type: 'invalid_request_error', param: 'reasoning_effort', code: null } }));
          return;
        }
        res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 0, model: b.model, choices: [{ index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', content: 'ok', refusal: null } }] }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    try {
      const port = (srv.address() as AddressInfo).port;
      const m = new OpenAiModel('sk-teste-0000000000000000', ['gpt-5.4-nano'], 'low', { baseURL: `http://127.0.0.1:${port}/v1`, maxRetries: 0 });
      const req = { system: 's', max_tokens: 100, tools: [{ name: 'agenda', description: 'd', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user' as const, content: 'oi' }] };
      expect((await m.create(req)).content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(seen).toEqual(['low', 'none']);
      await m.create(req);
      expect(seen).toEqual(['low', 'none', 'none']);
    } finally {
      srv.close();
    }
  });
});
