/**
 * Planilhas no navegador: lê .xlsx e .csv e escreve .xlsx (modelo Lever, backup, planilha de correção).
 *
 * O .xlsx é um zip de XMLs: o fflate descompacta e o DOMParser do navegador lê. Assim não usamos o
 * SheetJS do npm (versão parada, com falhas conhecidas ao ler arquivos). Datas do Excel viram
 * AAAA-MM-DD; células numéricas seguem como número (sem ambiguidade de vírgula e ponto).
 */
import { strToU8, unzipSync, zipSync } from 'fflate';

export type Cell = string | number | boolean | null;
export interface Sheet { name: string; rows: { line: number; cells: Cell[] }[] }

export const MAX_FILE_BYTES = 15 * 1024 * 1024;

export const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// ------------------------------------------------------------------------------------- leitura

/** Lê o arquivo e devolve as abas com as linhas não vazias (com o número da linha na planilha). */
export async function readSpreadsheet(file: File): Promise<Sheet[]> {
  if (file.size > MAX_FILE_BYTES) throw new Error('Arquivo maior que 15 MB. Divida a planilha em partes.');
  const buf = new Uint8Array(await file.arrayBuffer());
  const name = file.name.toLowerCase();
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  if (name.endsWith('.xls') && !isZip) throw new Error('Arquivo .xls (Excel antigo) não é aceito: abra no Excel e salve como .xlsx ou .csv.');
  if (isZip) return readXlsx(buf);
  if (name.endsWith('.xlsx')) throw new Error('Este arquivo .xlsx está corrompido ou não é do Excel.');
  return [{ name: 'CSV', rows: readCsv(buf) }];
}

function decodeText(buf: Uint8Array): string {
  let s: string;
  try { s = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { s = new TextDecoder('windows-1252').decode(buf); }
  return s.replace(/^\uFEFF/, '');
}

export function readCsv(buf: Uint8Array): { line: number; cells: Cell[] }[] {
  const text = decodeText(buf);
  const first = text.slice(0, text.search(/\r?\n|$/));
  const count = (ch: string) => first.split('"').filter((_, i) => i % 2 === 0).join('').split(ch).length - 1;
  const delim = [';', ',', '\t'].reduce((best, ch) => (count(ch) > count(best) ? ch : best), ';');
  const out: { line: number; cells: Cell[] }[] = [];
  let row: string[] = [], field = '', q = false, line = 1, rowLine = 1;
  const push = () => {
    row.push(field); field = '';
    if (row.some((c) => c.trim() !== '')) out.push({ line: rowLine, cells: row.map((c) => c.trim() === '' ? null : c) });
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else { if (ch === '\n') line++; field += ch; }
    } else if (ch === '"' && field === '') q = true;
    else if (ch === delim) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      push(); line++; rowLine = line;
    } else field += ch;
  }
  if (field !== '' || row.length) push();
  return out;
}

const parseXml = (bytes: Uint8Array | undefined) => (bytes ? new DOMParser().parseFromString(new TextDecoder().decode(bytes), 'application/xml') : null);
const all = (n: Document | Element, tag: string) => Array.from(n.getElementsByTagNameNS('*', tag));
const textOf = (el: Element) => all(el, 't').map((t) => t.textContent ?? '').join('');

function colIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? 'A';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Formatos numéricos que são data (padrões do Excel e formatos com d/m/a). */
function dateStyles(styles: Document | null): Set<number> {
  const out = new Set<number>();
  if (!styles) return out;
  const custom = new Map<number, string>();
  for (const f of all(styles, 'numFmt')) custom.set(Number(f.getAttribute('numFmtId')), f.getAttribute('formatCode') ?? '');
  const xfs = all(styles, 'cellXfs')[0];
  if (!xfs) return out;
  all(xfs, 'xf').forEach((xf, i) => {
    const id = Number(xf.getAttribute('numFmtId') ?? 0);
    const code = (custom.get(id) ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '').toLowerCase();
    // 14–17 e 22: datas padrão do Excel; personalizado: tem dia ou ano ("mm" sozinho pode ser minuto)
    if ((id >= 14 && id <= 17) || id === 22 || /[dy]/.test(code)) out.add(i);
  });
  return out;
}

function serialToIso(n: number, date1904: boolean): string {
  const ms = Math.round((n + (date1904 ? 1462 : 0) - 25569) * 86400_000);
  return new Date(ms).toISOString().slice(0, 10);
}

function readXlsx(buf: Uint8Array): Sheet[] {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(buf, { filter: (f) => /^(xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml))$/i.test(f.name) });
  } catch { throw new Error('Não foi possível abrir este arquivo .xlsx.'); }
  const wb = parseXml(files['xl/workbook.xml']);
  const rels = parseXml(files['xl/_rels/workbook.xml.rels']);
  if (!wb || !rels) throw new Error('Este arquivo não parece ser uma planilha do Excel.');
  const date1904 = all(wb, 'workbookPr')[0]?.getAttribute('date1904') === '1' || all(wb, 'workbookPr')[0]?.getAttribute('date1904') === 'true';
  const target = new Map(all(rels, 'Relationship').map((r) => [r.getAttribute('Id'), (r.getAttribute('Target') ?? '').replace(/^\/?(xl\/)?/, 'xl/')]));
  const sst = parseXml(files['xl/sharedStrings.xml']);
  const shared = sst ? all(sst, 'si').map(textOf) : [];
  const dates = dateStyles(parseXml(files['xl/styles.xml']));
  return all(wb, 'sheet').map((s) => {
    const rid = s.getAttribute('r:id') ?? s.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
    const doc = parseXml(files[target.get(rid) ?? '']);
    const rows: Sheet['rows'] = [];
    if (doc) {
      let next = 1;
      for (const r of all(doc, 'row')) {
        const line = Number(r.getAttribute('r')) || next;
        next = line + 1;
        const cells: Cell[] = [];
        let col = 0;
        for (const c of all(r, 'c')) {
          const ref = c.getAttribute('r');
          col = ref ? colIndex(ref) : col;
          const t = c.getAttribute('t');
          const v = all(c, 'v')[0]?.textContent ?? null;
          let val: Cell = null;
          if (t === 's') val = v === null ? null : shared[Number(v)] ?? null;
          else if (t === 'inlineStr') val = textOf(c);
          else if (t === 'str') val = v;
          else if (t === 'b') val = v === '1';
          else if (t === 'e') val = null;
          else if (v !== null && v !== '') {
            const n = Number(v);
            val = Number.isFinite(n) ? (dates.has(Number(c.getAttribute('s') ?? 0)) ? serialToIso(n, date1904) : n) : v;
          }
          if (typeof val === 'string' && val.trim() === '') val = null;
          cells[col] = val;
          col++;
        }
        for (let i = 0; i < cells.length; i++) if (cells[i] === undefined) cells[i] = null;
        if (cells.some((x) => x !== null)) rows.push({ line, cells });
      }
    }
    return { name: s.getAttribute('name') ?? '', rows };
  });
}

// ------------------------------------------------------------------------------------- escrita

const esc = (s: string) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (i: number) => { let s = ''; i++; while (i) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };

/** Estilos: 0 normal, 1 cabeçalho, 2 cabeçalho obrigatório, 3 cabeçalho de erro, 4 texto quebrando linha, 5 título, 6 negrito, 7 texto de erro. */
export const ST = { normal: 0, header: 1, required: 2, error: 3, wrap: 4, title: 5, bold: 6, errorText: 7 } as const;

export interface OutSheet {
  name: string;
  rows: { cells: (string | number | null)[]; style?: number; styles?: (number | undefined)[] }[];
  widths?: number[];
  freezeHeader?: boolean;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="5"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="14"/><color rgb="FF1D4ED8"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><sz val="11"/><color rgb="FFB91C1C"/><name val="Calibri"/></font></fonts>
<fills count="5"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1D4ED8"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0F2A80"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFB91C1C"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="8"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="4" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;

function sheetXml(s: OutSheet): string {
  const cols = s.widths?.length ? `<cols>${s.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : '';
  const pane = s.freezeHeader ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : '';
  const rows = s.rows.map((r, ri) => {
    const cells = r.cells.map((v, ci) => {
      if (v === null || v === '') return '';
      const st = r.styles?.[ci] ?? r.style ?? 0;
      const ref = `${colName(ci)}${ri + 1}`;
      const sAttr = st ? ` s="${st}"` : '';
      return typeof v === 'number' && Number.isFinite(v)
        ? `<c r="${ref}"${sAttr}><v>${v}</v></c>`
        : `<c r="${ref}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${esc(String(v))}</t></is></c>`;
    }).join('');
    return `<row r="${ri + 1}">${cells}</row>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${pane}${cols}<sheetData>${rows}</sheetData></worksheet>`;
}

export const safeSheetName = (s: string) => s.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31) || 'Planilha';

export function buildXlsx(sheets: OutSheet[]): Blob {
  const names = sheets.map((s) => safeSheetName(s.name));
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`),
    '_rels/.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
    'xl/workbook.xml': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`),
    'xl/styles.xml': strToU8(STYLES),
  };
  sheets.forEach((s, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(s)); });
  return new Blob([zipSync(files, { level: 6 })], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

export function download(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = fileName;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
