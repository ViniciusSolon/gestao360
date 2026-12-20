/**
 * Catálogo de planos da Lever 360 (fonte única para a tela "Minha conta" e, depois, a página de preços).
 *
 * Dois produtos que a empresa contrata juntos ou separados:
 *  - Lever Vendas (CRM): tudo o que já existe (funil, atendimento, carteira, propostas, LeverAI…).
 *  - Lever Gestão (ERP): vendas com nota, compras, serviços, financeiro, fiscal… (em construção).
 * Quem contrata os dois ganha o desconto do combo.
 *
 * Os planos do CRM com `dbCode` são os que já existem na tabela `plans` (cobrança de hoje): o
 * teste billing-catalog garante que preço e limites aqui são os mesmos do banco. Os demais
 * (Essencial do CRM e todo o Gestão) ainda não são vendidos: entram no banco e no Stripe quando
 * os preços forem aprovados.
 */

export type ProductCode = 'crm' | 'gestao';
export type Tier = 'starter' | 'essential' | 'pro' | 'business';

export interface PlanLimits {
  users: number | null; // null = ilimitado
  leads?: number | null;
  pipelines?: number | null;
  waNumbers?: number | null;
  automations?: number | null;
  invoicesPerMonth?: number | null;
}

export interface CatalogPlan {
  product: ProductCode;
  tier: Tier;
  name: string;
  tagline: string;
  priceCents: number;
  /** Código do plano já cobrado hoje (tabela plans). Sem ele = ainda não à venda. */
  dbCode?: string;
  popular?: boolean;
  limits: PlanLimits;
  /** Recursos do plano (cada um já inclui os dos planos abaixo). */
  features: string[];
}

export interface CatalogProduct { code: ProductCode; name: string; description: string; available: boolean }

export const PRODUCTS: CatalogProduct[] = [
  { code: 'crm', name: 'Lever Vendas', description: 'CRM: funil, atendimento por WhatsApp e e-mail, carteira, propostas, campanhas e LeverAI.', available: true },
  { code: 'gestao', name: 'Lever Gestão', description: 'ERP: vendas com nota fiscal, compras, serviços, financeiro, estoque e fiscal.', available: false },
];

/** Desconto quando a empresa contrata os dois produtos. */
export const COMBO_DISCOUNT_PCT = 15;

export const PLANS: CatalogPlan[] = [
  // ---------------------------------------------------------------- Lever Vendas (CRM)
  {
    product: 'crm', tier: 'starter', name: 'Starter', tagline: 'Para começar a organizar o comercial.', priceCents: 14900, dbCode: 'starter',
    limits: { users: 3, leads: 1000, pipelines: 2, waNumbers: 1, automations: 5 },
    features: [
      'Funil (Kanban) e cadastro de leads', 'Atendimento por WhatsApp e e-mail', 'Propostas com link e PDF', 'Agenda e atividades',
      'Carteira de clientes', 'Indicadores pessoais e de produtos', 'LeverAI: perguntas sobre os seus dados',
    ],
  },
  {
    product: 'crm', tier: 'essential', name: 'Essencial', tagline: 'Para equipes em crescimento.', priceCents: 24900,
    limits: { users: 5, leads: 10000, pipelines: 5, waNumbers: 3, automations: 20 },
    features: [
      'Campanhas de e-mail e SMS', 'Respostas rápidas e modelos de WhatsApp', 'Saúde da carteira (recompra e curva ABC)',
      'Gestão de metas', 'Gestão de acesso por cargo', 'Número de WhatsApp por vendedor',
    ],
  },
  {
    product: 'crm', tier: 'pro', name: 'Pro', tagline: 'Para operações que escalam com volume.', priceCents: 39900, dbCode: 'pro', popular: true,
    limits: { users: 10, leads: null, pipelines: 20, waNumbers: 10, automations: 80 },
    features: [
      'LeverAI no modo agente (age no sistema)', 'Caçadas ao vivo (garimpo de leads)', 'Ligações pelo WhatsApp',
      'Menu automático e fora do horário', 'Indicadores de gestão e marketing',
    ],
  },
  {
    product: 'crm', tier: 'business', name: 'Business', tagline: 'Para grandes operações.', priceCents: 89900, dbCode: 'business',
    limits: { users: 30, leads: null, pipelines: null, waNumbers: 20, automations: null },
    features: ['Funis e automações ilimitados', 'Até 20 números de WhatsApp', 'Atendimento prioritário'],
  },

  // ---------------------------------------------------------------- Lever Gestão (ERP)
  {
    product: 'gestao', tier: 'starter', name: 'Starter', tagline: 'Para prestador de serviço e MEI.', priceCents: 12900,
    limits: { users: 3, invoicesPerMonth: 30 },
    features: ['Orçamentos', 'Serviços com NFS-e', 'Receitas, despesas e extrato', 'Clientes, fornecedores e produtos'],
  },
  {
    product: 'gestao', tier: 'essential', name: 'Essencial', tagline: 'Para comércio e indústria pequenos.', priceCents: 24900,
    limits: { users: 5, invoicesPerMonth: 200 },
    features: ['Vendas com NF-e e NFC-e', 'Compras, cotações e devoluções', 'Estoque com lotes e grade', 'Ordem de serviço', 'Relatórios'],
  },
  {
    product: 'gestao', tier: 'pro', name: 'Pro', tagline: 'Para quem quer o financeiro e o fiscal em dia.', priceCents: 44900, popular: true,
    limits: { users: 15, invoicesPerMonth: 1000 },
    features: ['Conciliação bancária e DRE', 'Régua de cobrança', 'Planos e contratos recorrentes', 'SPED Fiscal, Sintegra e exportação de XML'],
  },
  {
    product: 'gestao', tier: 'business', name: 'Business', tagline: 'Para grandes operações, sem limites.', priceCents: 89900,
    limits: { users: null, invoicesPerMonth: null },
    features: ['Notas fiscais ilimitadas', 'Loja virtual', 'Migração assistida dos dados', 'Atendimento prioritário'],
  },
];

/** Total mensal de uma combinação (um plano de cada produto, ou só um). */
export function monthlyTotal(crm: CatalogPlan | null, gestao: CatalogPlan | null) {
  const gross = (crm?.priceCents ?? 0) + (gestao?.priceCents ?? 0);
  const discount = crm && gestao ? Math.round((gross * COMBO_DISCOUNT_PCT) / 100) : 0;
  return { grossCents: gross, discountCents: discount, totalCents: gross - discount };
}

export const planByDbCode = (code: string) => PLANS.find((p) => p.dbCode === code) ?? null;
