import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LiveProviders } from '../src/messaging/providers.js';

/**
 * Servidor que reproduz a regra de CORS da EvolutionAPI v2.3.7 (src/main.ts): origem fora do
 * CORS_ORIGIN, ou ausente (pedido servidor→servidor), responde 500 "Not allowed by CORS".
 */
const ALLOWED = ['http://api:3333'];
let server: http.Server;
let url = '';
const seen: (string | undefined)[] = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push(req.headers.origin);
    if (!ALLOWED.includes(req.headers.origin as string)) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 500, message: 'Not allowed by CORS' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('EvolutionAPI: pedidos da API passam pelo CORS dela', () => {
  it('manda a origem configurada (a mesma do CORS_ORIGIN) e o pedido é aceito', async () => {
    const p = new LiveProviders('v21.0', { url, apiKey: 'k'.repeat(32), origin: 'http://api:3333' });
    await expect(p.evoDelete('inst-1')).resolves.toBeUndefined();
    expect(seen.at(-1)).toBe('http://api:3333');
  });

  it('com origem diferente do CORS_ORIGIN, o erro aparece com a mensagem do servidor', async () => {
    const p = new LiveProviders('v21.0', { url, apiKey: 'k'.repeat(32), origin: 'http://outra:1' });
    await expect(p.evoDelete('inst-1')).rejects.toThrow('Servidor de QR Code 500: Not allowed by CORS');
  });
});
