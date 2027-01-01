import { useSession } from './session';

/**
 * Gestão de acesso: itens do menu (mesmas chaves do servidor, apps/api/src/lib/access.ts).
 * O servidor devolve em /auth/me o que o cargo vê e a ordem; aqui ficam nome e endereço.
 */
export interface Access { items: Record<string, boolean>; order: string[] }

export const GROUPS: Record<string, { label: string; base: string }> = {
  atendimento: { label: 'Atendimento', base: '/app/atendimento' },
  carteira: { label: 'Carteira', base: '/app/carteira' },
  indicadores: { label: 'Indicadores', base: '/app/indicadores' },
  marketing: { label: 'Marketing', base: '/app/marketing' },
  organizacao: { label: 'Organização', base: '/app/organizacao' },
  funil: { label: 'Funil (Kanban)', base: '/app/funil' },
  cadastros: { label: 'Cadastros', base: '/app/cadastros' },
  agenda: { label: 'Agenda', base: '/app/agenda' },
  propostas: { label: 'Propostas', base: '/app/propostas' },
  leverai: { label: 'LeverAI', base: '/app/leverai' },
  automacoes: { label: 'Automações', base: '/app/automacoes' },
};

export const ITEMS: Record<string, { group: string; label: string; to: string }> = {
  'atendimento.whatsapp': { group: 'atendimento', label: 'WhatsApp', to: '/app/atendimento/whatsapp' },
  'atendimento.email': { group: 'atendimento', label: 'Caixa de e-mail', to: '/app/atendimento/email' },
  'carteira.clientes': { group: 'carteira', label: 'Clientes', to: '/app/carteira' },
  'carteira.saude': { group: 'carteira', label: 'Saúde da carteira', to: '/app/carteira-saude' },
  'indicadores.gestao': { group: 'indicadores', label: 'Gestão', to: '/app/indicadores/gestao' },
  'indicadores.pessoal': { group: 'indicadores', label: 'Pessoal', to: '/app/indicadores/pessoal' },
  'indicadores.produtos': { group: 'indicadores', label: 'Produtos', to: '/app/indicadores/produtos' },
  'marketing.campanhas': { group: 'marketing', label: 'Campanhas', to: '/app/marketing/campanhas' },
  'marketing.canais': { group: 'marketing', label: 'Canais', to: '/app/marketing/canais' },
  'organizacao.usuarios': { group: 'organizacao', label: 'Usuários', to: '/app/organizacao/usuarios' },
  'organizacao.metas': { group: 'organizacao', label: 'Gestão de metas', to: '/app/organizacao/metas' },
  'organizacao.acesso': { group: 'organizacao', label: 'Gestão de acesso', to: '/app/organizacao/acesso' },
  'organizacao.parametros': { group: 'organizacao', label: 'Parâmetros', to: '/app/organizacao/parametros' },
  funil: { group: 'funil', label: 'Funil (Kanban)', to: '/app/funil' },
  'cadastros.produtos': { group: 'cadastros', label: 'Produtos', to: '/app/cadastros/produtos' },
  'cadastros.leads': { group: 'cadastros', label: 'Cadastro de Leads', to: '/app/cadastros/leads' },
  agenda: { group: 'agenda', label: 'Agenda', to: '/app/agenda' },
  propostas: { group: 'propostas', label: 'Propostas', to: '/app/propostas' },
  leverai: { group: 'leverai', label: 'LeverAI', to: '/app/leverai' },
  automacoes: { group: 'automacoes', label: 'Automações', to: '/app/automacoes' },
};

/** Menu do cargo: grupos na ordem, cada um com as abas visíveis na ordem. Grupo sem aba visível some. */
export function menuOf(a: Access) {
  const pos = (k: string) => { const i = a.order.indexOf(k); return i < 0 ? 999 : i; };
  const groups = Object.keys(GROUPS).sort((x, y) => pos(x) - pos(y));
  return groups
    .map((g) => ({
      key: g, ...GROUPS[g],
      tabs: Object.entries(ITEMS).filter(([k, it]) => it.group === g && a.items[k]).sort(([x], [y]) => pos(x) - pos(y)).map(([key, it]) => ({ key, ...it })),
    }))
    .filter((g) => g.tabs.length > 0);
}

export function useAccess() {
  const { me } = useSession();
  return { access: me.access, has: (k: string) => !!me.access?.items?.[k] };
}

/** Primeira aba visível de um grupo (para os endereços "índice", ex.: /app/indicadores). */
export function firstOf(a: Access, group: string): string | null {
  return menuOf(a).find((g) => g.key === group)?.tabs[0]?.to ?? null;
}
