import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

/**
 * Bloco API das automações: chamada HTTP de SAÍDA para um endereço que o cliente escolheu.
 *
 * Proteções (SSRF):
 *  - só https://, sem usuário/senha no endereço;
 *  - o nome é resolvido aqui e TODOS os IPs precisam ser públicos (sem rede interna, loopback,
 *    link-local/metadados da nuvem, faixas reservadas);
 *  - a conexão vai para o IP já conferido (o nome não é resolvido de novo: sem DNS rebinding);
 *  - não segue redirecionamento; tempo limite de 10 s; resposta lida até 64 KB.
 */
export const HTTP_TIMEOUT_MS = 10_000;
export const HTTP_MAX_BYTES = 64 * 1024;

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(net, bits, 'ipv6');

/** IP pode receber chamada da automação? (público, fora das faixas internas/reservadas) */
export function isPublicIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !blocked.check(ip, 'ipv4');
  if (v === 6) {
    const low = ip.toLowerCase();
    // IPv4 dentro de IPv6 (::ffff:10.0.0.1, ::ffff:a00:1): confere como IPv4
    const mapped = /^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(low);
    if (mapped) return isPublicIp(mapped[1]);
    const hex = /^(?:0*:)*:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(low);
    if (hex) {
      const a = parseInt(hex[1], 16), b = parseInt(hex[2], 16);
      return isPublicIp(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
    }
    return !blocked.check(ip, 'ipv6');
  }
  return false;
}

export class HttpBlockError extends Error {}

export interface HttpRequest { method: string; url: URL; ip: string; headers: Record<string, string>; body?: string }
export interface HttpResponse { status: number; contentType: string; body: string; truncated: boolean }

/** Partes trocáveis nos testes: resolver nomes e enviar. A checagem de endereço nunca é trocada. */
export interface HttpTransport {
  resolve(host: string): Promise<string[]>;
  send(r: HttpRequest): Promise<HttpResponse>;
}

export const realTransport: HttpTransport = {
  async resolve(host) {
    return (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  },
  send(r) {
    return new Promise((resolve, reject) => {
      const req = request({
        host: r.ip, servername: r.url.hostname, port: r.url.port || 443, method: r.method,
        path: `${r.url.pathname}${r.url.search}`,
        headers: { ...r.headers, host: r.url.host },
        timeout: HTTP_TIMEOUT_MS,
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        res.on('data', (c: Buffer) => {
          if (size >= HTTP_MAX_BYTES) { truncated = true; res.destroy(); return; }
          chunks.push(c.subarray(0, HTTP_MAX_BYTES - size));
          size += c.length;
          if (size > HTTP_MAX_BYTES) truncated = true;
        });
        const done = () => resolve({
          status: res.statusCode ?? 0, contentType: String(res.headers['content-type'] ?? ''),
          body: Buffer.concat(chunks).toString('utf8'), truncated,
        });
        res.on('end', done);
        res.on('close', done);
        res.on('error', reject);
      });
      const timer = setTimeout(() => req.destroy(new Error('Tempo limite de 10 s esgotado')), HTTP_TIMEOUT_MS);
      req.on('timeout', () => req.destroy(new Error('Tempo limite de 10 s esgotado')));
      req.on('error', (e) => { clearTimeout(timer); reject(e); });
      req.on('close', () => clearTimeout(timer));
      if (r.body !== undefined) req.write(r.body);
      req.end();
    });
  },
};

/** Confere o endereço e devolve o IP (público) para onde conectar. */
export async function checkTarget(rawUrl: string, t: HttpTransport): Promise<{ url: URL; ip: string }> {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new HttpBlockError('Endereço inválido'); }
  if (url.protocol !== 'https:') throw new HttpBlockError('Só endereços https:// são permitidos');
  if (url.username || url.password) throw new HttpBlockError('Não coloque usuário e senha no endereço (use um cabeçalho)');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || /(^|\.)(localhost|local|internal|intranet|lan)$/i.test(host)) throw new HttpBlockError('Endereço interno não é permitido');
  const ips = isIP(host) ? [host] : await t.resolve(host).catch(() => { throw new HttpBlockError('Não foi possível encontrar o endereço'); });
  if (!ips.length) throw new HttpBlockError('Não foi possível encontrar o endereço');
  if (!ips.every(isPublicIp)) throw new HttpBlockError('Endereço interno não é permitido');
  return { url, ip: ips[0] };
}

export async function callHttp(t: HttpTransport, o: { method: string; url: string; headers: Record<string, string>; body?: string }): Promise<HttpResponse> {
  const { url, ip } = await checkTarget(o.url, t);
  const forbidden = new Set(['host', 'content-length', 'transfer-encoding', 'connection']);
  const headers: Record<string, string> = { 'user-agent': 'Lever360-Automacao/1.0', accept: 'application/json, text/plain, */*' };
  for (const [k, v] of Object.entries(o.headers)) if (!forbidden.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
  const hasBody = o.body !== undefined && o.method !== 'GET';
  if (hasBody) {
    headers['content-type'] ??= 'application/json';
    headers['content-length'] = String(Buffer.byteLength(o.body!));
  }
  return t.send({ method: o.method, url, ip, headers, body: hasBody ? o.body : undefined });
}
