/**
 * Variáveis dos blocos de automação: {{nome}}, {{primeiro_nome}}, {{empresa}}, {{lead.email}},
 * {{lead.telefone}}, {{lead.valor}}, {{lead.campanha}}, {{lead.origem}}, {{lead.aniversario}},
 * {{var.x}} (guardadas pelos blocos API, Operações e IA), {{webhook.campo.sub}} (corpo do webhook
 * de entrada), {{conexao.numero}} / {{conexao.nome}} e {{hoje}}. Variável desconhecida vira vazio.
 */
export interface VarScope {
  lead: Record<string, any> | null;
  context: Record<string, any>;
}

const MAX_DEPTH = 6;

function dig(obj: unknown, path: string[]): unknown {
  let cur: any = obj;
  for (const k of path.slice(0, MAX_DEPTH)) {
    if (cur == null || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
}

const str = (v: unknown) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

export function todaySP(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(d); // AAAA-MM-DD
}

export function lookupVar(name: string, s: VarScope): string {
  const parts = name.split('.');
  const l = s.lead;
  const nome = String(l?.name ?? '').trim();
  switch (parts[0]) {
    case 'nome': return nome;
    case 'primeiro_nome': return nome.split(/\s+/)[0] ?? '';
    case 'empresa': return String(l?.company ?? '').trim();
    case 'hoje': return todaySP();
    case 'lead': {
      if (!l) return '';
      const map: Record<string, unknown> = {
        nome, email: l.email, telefone: l.phone, empresa: l.company, campanha: l.campaign, origem: l.channel,
        valor: l.value_cents != null ? (Number(l.value_cents) / 100).toFixed(2) : '', id: l.id,
        aniversario: l.birth_date ? String(l.birth_date instanceof Date ? l.birth_date.toISOString().slice(0, 10) : l.birth_date).slice(0, 10) : '',
        cnpj: l.cnpj, instagram: l.instagram,
      };
      return str(map[parts[1] ?? '']);
    }
    case 'var': return str(dig(s.context.vars ?? {}, parts.slice(1)));
    case 'webhook': return str(dig(s.context.webhook ?? {}, parts.slice(1)));
    case 'conexao': return str(dig(s.context.connection ?? {}, parts.slice(1)));
    default: return '';
  }
}

/** Troca as variáveis do texto. `escape` trata o valor (ex.: JSON no corpo da API). */
export function render(template: string, s: VarScope, escape: (v: string) => string = (v) => v): string {
  return template.replace(/\{\{\s*([a-z_][a-zA-Z0-9_.-]{0,80})\s*\}\}/g, (_m, k: string) => escape(lookupVar(k, s)));
}

/** Para o corpo JSON: o valor entra escapado como conteúdo de string JSON (sem aspas). */
export const jsonEscape = (v: string) => JSON.stringify(v).slice(1, -1);

/** Guarda uma variável da execução (texto de até 4.000 caracteres). */
export function setVar(context: Record<string, any>, name: string, value: unknown) {
  context.vars = { ...(context.vars ?? {}), [name]: typeof value === 'string' ? value.slice(0, 4000) : value };
}

// -------------------------------------------------------------------------------------------
// Operações de campos (contas, textos, datas)
// -------------------------------------------------------------------------------------------
const num = (v: string) => {
  const t = v.trim();
  // "1.234,56" (BR) ou "1234.56"
  const n = /,\d{1,}$/.test(t) ? Number(t.replace(/\./g, '').replace(',', '.')) : Number(t);
  return Number.isFinite(n) ? n : NaN;
};
const round2 = (n: number) => Math.round(n * 100) / 100;

function parseDate(v: string): Date | null {
  const t = v.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(t);
  if (m) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  return null;
}

/** Executa uma operação; erro claro quando a entrada não serve. */
export function fieldOp(op: string, a: string, b = '', c = ''): string {
  switch (op) {
    case 'set': return a;
    case 'concat': return a + b;
    case 'upper': return a.toLocaleUpperCase('pt-BR');
    case 'lower': return a.toLocaleLowerCase('pt-BR');
    case 'trim': return a.trim().replace(/\s+/g, ' ');
    case 'replace': return b ? a.split(b).join(c) : a;
    case 'add': case 'sub': case 'mul': case 'div': {
      const x = num(a);
      const y = num(b);
      if (Number.isNaN(x) || Number.isNaN(y)) throw new Error(`Conta com valor que não é número ("${a.slice(0, 30)}", "${b.slice(0, 30)}")`);
      if (op === 'div' && y === 0) throw new Error('Divisão por zero');
      const r = op === 'add' ? x + y : op === 'sub' ? x - y : op === 'mul' ? x * y : x / y;
      return String(round2(r));
    }
    case 'date_add_days': {
      const d = parseDate(a || todaySP());
      const n = num(b || '0');
      if (!d || Number.isNaN(n)) throw new Error('Data ou número de dias inválido');
      return new Date(d.getTime() + Math.trunc(n) * 86400000).toISOString().slice(0, 10);
    }
    case 'date_format': {
      const d = parseDate(a);
      if (!d) throw new Error('Data inválida');
      const dd = String(d.getUTCDate()).padStart(2, '0');
      const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
      return (b || 'DD/MM/AAAA').replace('DD', dd).replace('MM', mm).replace('AAAA', String(d.getUTCFullYear()));
    }
  }
  throw new Error('Operação desconhecida');
}
