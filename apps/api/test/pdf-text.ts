import { inflateSync } from 'node:zlib';

/**
 * Texto de um PDF gerado pelo pdfkit (fontes padrão, WinAnsi): abre os streams comprimidos
 * e junta as strings hex dos operadores TJ/Tj. Só para conferir conteúdo nos testes.
 */
export function pdfText(pdf: Buffer): string {
  const s = pdf.toString('latin1');
  const out: string[] = [];
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) break;
    let body: Buffer;
    try {
      body = inflateSync(pdf.subarray(start, end));
    } catch {
      continue; // imagem ou stream não comprimido
    }
    const txt = body.toString('latin1');
    for (const arr of txt.matchAll(/\[([^\]]*)\]\s*TJ|<([0-9a-fA-F]*)>\s*Tj/g)) {
      const hexes = arr[1] !== undefined ? [...arr[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => x[1]) : [arr[2]];
      out.push(hexes.map((h) => Buffer.from(h, 'hex').toString('latin1')).join(''));
    }
  }
  return out.join('\n');
}

/** Quantas imagens o PDF desenha (XObjects de imagem). */
export const pdfImageCount = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Subtype \/Image/g) ?? []).length;
