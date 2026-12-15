import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ORIGIN, createTestApp, resetDb, signup, type Session, type TestCtx } from './helpers.js';
import { AiProviderError, OpenAiModel } from '../src/ai/model.js';

let t: TestCtx;
beforeAll(async () => { t = await createTestApp(); });
afterAll(async () => { await t.app.close(); await t.db.close(); });
beforeEach(async () => { await resetDb(t.db); t.ai.audios = []; t.ai.transcripts = []; t.deps.ai = t.ai; });

/** Começo de um arquivo WebM/Opus real (assinatura EBML) + preenchimento. */
const webm = (size = 2000) => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]), Buffer.alloc(size, 7)]);
const sendAudio = (who: Session | null, body: Buffer, type = 'audio/webm;codecs=opus') => t.app.inject({
  method: 'POST', url: '/api/leverai/transcribe', payload: body,
  headers: { 'content-type': type, origin: ORIGIN, ...(who ? { cookie: who.cookie } : {}) },
});

describe('LeverAI: falar em vez de digitar', () => {
  it('transcreve o áudio gravado e devolve o texto (o áudio vai só para a transcrição)', async () => {
    const s = await signup(t.app);
    t.ai.transcripts = ['Mande WhatsApp para os meus leads sem resposta há 30 dias.'];
    const audio = webm();
    const r = await sendAudio(s, audio);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ text: 'Mande WhatsApp para os meus leads sem resposta há 30 dias.' });
    expect(t.ai.audios).toHaveLength(1);
    expect(t.ai.audios[0].mime).toBe('audio/webm');
    expect(t.ai.audios[0].audio.equals(audio)).toBe(true);
    // nada de áudio guardado no banco
    const cols = (await t.db.platform.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND (column_name ILIKE '%audio%')`)).rows[0].n;
    expect(cols).toBe(0);
    expect((await t.app.inject({ method: 'GET', url: '/api/leverai/status', headers: { cookie: s.cookie } })).json()).toEqual({ enabled: true, voice: true });
  });

  it('recusa o que não é áudio, áudio grande demais e pedido sem login, sem chamar a OpenAI', async () => {
    const s = await signup(t.app);
    const fake = await sendAudio(s, Buffer.from('isto não é um áudio, é texto disfarçado'));
    expect(fake.statusCode).toBe(400);
    expect(fake.json().message).toBe('Formato de áudio não reconhecido');
    expect((await sendAudio(s, webm(2 * 1024 * 1024))).statusCode).toBe(413);
    expect((await sendAudio(null, webm())).statusCode).toBe(401);
    expect(t.ai.audios).toHaveLength(0);
  });

  it('áudio sem fala entendível e falha da OpenAI viram mensagens claras', async () => {
    const s = await signup(t.app);
    t.ai.transcripts = ['   '.trim(), new AiProviderError('quota', 429, 'insufficient_quota')];
    const empty = await sendAudio(s, webm());
    expect(empty.statusCode).toBe(422);
    expect(empty.json().error).toBe('empty_transcript');
    const quota = await sendAudio(s, webm());
    expect(quota.statusCode).toBe(502);
    expect(quota.json().message).toContain('sem créditos');
  });

  it('sem OpenAI configurada, a voz avisa que está desligada', async () => {
    const s = await signup(t.app);
    t.deps.ai = null;
    const r = await sendAudio(s, webm());
    expect(r.statusCode).toBe(503);
  });
});

describe('LeverAI: transcrição na OpenAI', () => {
  it('manda o arquivo em português, pula o modelo que a conta não tem e lembra o que funcionou', async () => {
    const seen: { url: string; model: string | null; language: string | null; filename: string | null; size: number }[] = [];
    const srv = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('latin1');
        const field = (n: string) => new RegExp(`name="${n}"\\r\\n\\r\\n([^\\r]*)`).exec(raw)?.[1] ?? null;
        const model = field('model');
        seen.push({ url: req.url ?? '', model, language: field('language'), filename: /filename="([^"]+)"/.exec(raw)?.[1] ?? null, size: raw.length });
        res.setHeader('content-type', 'application/json');
        if (model !== 'whisper-1') {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: { message: `The model \`${model}\` does not exist or you do not have access to it.`, type: 'invalid_request_error', code: 'model_not_found' } }));
          return;
        }
        res.end(JSON.stringify({ text: ' Mova o lead Alfa para negociação. ' }));
      });
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    try {
      const port = (srv.address() as AddressInfo).port;
      const m = new OpenAiModel('sk-teste-0000000000000000', ['gpt-4.1-nano'], undefined,
        { baseURL: `http://127.0.0.1:${port}/v1`, maxRetries: 0, transcribeModels: ['gpt-4o-mini-transcribe', 'whisper-1'] });
      expect(await m.transcribe(webm(), 'audio/webm')).toBe('Mova o lead Alfa para negociação.');
      expect(seen.map((x) => [x.url, x.model, x.language, x.filename])).toEqual([
        ['/v1/audio/transcriptions', 'gpt-4o-mini-transcribe', 'pt', 'fala.webm'],
        ['/v1/audio/transcriptions', 'whisper-1', 'pt', 'fala.webm'],
      ]);
      expect(m.transcribeModel).toBe('whisper-1');
      await m.transcribe(webm(), 'audio/mp4');
      expect(seen.slice(2).map((x) => [x.model, x.filename])).toEqual([['whisper-1', 'fala.m4a']]);
    } finally {
      srv.close();
    }
  });
});
