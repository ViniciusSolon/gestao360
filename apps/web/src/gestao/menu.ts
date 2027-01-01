/**
 * Módulo Lever Gestão (ERP): menu e catálogo das telas.
 *
 * Cada tela nasce aqui como "Em breve" e é construída uma por uma. Para construir uma tela:
 *  1. crie o componente em src/gestao/telas/<Nome>.tsx;
 *  2. aponte `screen` do item abaixo para ele (em src/gestao/screens.ts);
 *  3. o item deixa de mostrar "Em breve" sozinho.
 * `integra` diz com o que a tela conversa no Lever Vendas (CRM), para não duplicar cadastro.
 */
export interface GestaoItem {
  key: string;
  label: string;
  /** endereço depois de /app/gestao/ */
  path: string;
  desc: string;
  integra?: string;
  /** a partir de qual plano do Lever Gestão */
  plano: 'Starter' | 'Essencial' | 'Pro' | 'Business';
}
export interface GestaoGroup { key: string; label: string; icon: string; items: GestaoItem[] }

export const GESTAO_BASE = '/app/gestao';

export const GESTAO_MENU: GestaoGroup[] = [
  { key: 'dashboard', label: 'Dashboard', icon: '📊', items: [
    { key: 'dashboard', label: 'Dashboard', path: 'dashboard', plano: 'Starter', desc: 'Visão geral: vendas, contas a pagar e a receber, saldo e notas do mês.' },
  ] },
  { key: 'vendas', label: 'Vendas', icon: '🧾', items: [
    { key: 'vendas.pedidos', label: 'Pedidos', path: 'vendas/pedidos', plano: 'Starter', desc: 'Toda proposta aceita vira um pedido.', integra: 'Proposta arrastada para Ganho no funil (ou marcada como aceita) vira pedido aqui.' },
    { key: 'vendas.devolucoes', label: 'Devolução de Vendas', path: 'vendas/devolucoes', plano: 'Essencial', desc: 'Nota de devolução e volta do produto ao estoque.' },
    { key: 'vendas.outras-saidas', label: 'Outras Saídas', path: 'vendas/outras-saidas', plano: 'Essencial', desc: 'Remessas, bonificações, consumo interno e outras saídas sem venda.' },
  ] },
  { key: 'compras', label: 'Compras', icon: '🛒', items: [
    { key: 'compras.cotacao', label: 'Cotação', path: 'compras/cotacao', plano: 'Essencial', desc: 'Pede preço a vários fornecedores e compara.' },
    { key: 'compras.compras', label: 'Compras', path: 'compras/compras', plano: 'Essencial', desc: 'Pedido de compra e entrada da nota do fornecedor (XML).' },
    { key: 'compras.devolucoes', label: 'Devolução de Compras', path: 'compras/devolucoes', plano: 'Essencial', desc: 'Devolução ao fornecedor com nota.' },
    { key: 'compras.outras-entradas', label: 'Outras Entradas', path: 'compras/outras-entradas', plano: 'Essencial', desc: 'Ajustes de estoque, retornos e entradas sem compra.' },
  ] },
  { key: 'servicos', label: 'Serviços', icon: '🔧', items: [
    { key: 'servicos.os', label: 'Ordem de Serviço', path: 'servicos/ordens', plano: 'Essencial', desc: 'Abertura, andamento e fechamento da OS, com peças e serviços.' },
    { key: 'servicos.nfse', label: 'Serviços (NFS-e)', path: 'servicos/nfse', plano: 'Starter', desc: 'Emissão de nota fiscal de serviço.' },
    { key: 'servicos.planos', label: 'Planos', path: 'servicos/planos', plano: 'Pro', desc: 'Planos de cobrança recorrente (mensal, anual).' },
    { key: 'servicos.contratos', label: 'Contratos', path: 'servicos/contratos', plano: 'Pro', desc: 'Contratos com cliente, reajuste e faturamento automático.' },
  ] },
  { key: 'financeiro', label: 'Financeiro', icon: '💰', items: [
    { key: 'financeiro.receitas', label: 'Receitas', path: 'financeiro/receitas', plano: 'Starter', desc: 'Contas a receber: parcelas dos pedidos, vencidas e baixas.', integra: 'As parcelas nascem dos pedidos (Vendas › Pedidos); o que é recebido volta para o crédito do cliente.' },
    { key: 'financeiro.despesas', label: 'Despesas', path: 'financeiro/despesas', plano: 'Starter', desc: 'Contas a pagar por categoria e centro de custo.' },
    { key: 'financeiro.fluxo', label: 'Fluxo de caixa', path: 'financeiro/fluxo', plano: 'Starter', desc: 'Saldo de cada conta hoje, projeção de 30/60/90 dias e o realizado dia a dia.', integra: 'Usa as baixas de Receitas e Despesas, as transferências (Resgates) e os lançamentos avulsos.' },
    { key: 'financeiro.extrato', label: 'Extrato', path: 'financeiro/extrato', plano: 'Starter', desc: 'Movimento de cada conta linha a linha, com o saldo correndo: pago, em aberto e vencido.', integra: 'Usa as baixas de Receitas e Despesas, os lançamentos avulsos e as transferências do Fluxo de caixa.' },
    { key: 'financeiro.conciliacao', label: 'Conciliação', path: 'financeiro/conciliacao', plano: 'Pro', desc: 'Importa o extrato do banco (OFX) e casa cada linha com os lançamentos, com a diferença de saldo entre o banco e o sistema.', integra: 'Concilia baixas de Receitas e Despesas, lançamentos avulsos e transferências; o que falta vira lançamento na hora. No Extrato, aparece como Conciliado.' },
    { key: 'financeiro.resgates', label: 'Resgates', path: 'financeiro/resgates', plano: 'Pro', desc: 'Transferências e resgates entre contas.' },
    { key: 'financeiro.dre', label: 'DRE', path: 'financeiro/dre', plano: 'Pro', desc: 'Demonstrativo de resultado do mês e do ano.' },
    { key: 'financeiro.regua', label: 'Régua', path: 'financeiro/regua', plano: 'Pro', desc: 'Régua de cobrança: lembretes antes, no dia e depois do vencimento, mais cedo para quem costuma atrasar.', integra: 'Envia pelo WhatsApp e e-mail do Atendimento, respeitando o descadastro; o risco de atraso vem do histórico de pagamento em Receitas.' },
  ] },
  { key: 'cadastros', label: 'Cadastros', icon: '🗂', items: [
    { key: 'cadastros.clientes', label: 'Clientes', path: 'cadastros/clientes', plano: 'Starter', desc: 'Clientes que viraram pedido, com o limite de crédito definido pelo financeiro.', integra: 'Mesmo cliente da Carteira do CRM (um cadastro só); o lead entra aqui quando vira pedido.' },
    { key: 'cadastros.fornecedores', label: 'Fornecedores', path: 'cadastros/fornecedores', plano: 'Starter', desc: 'Fornecedores com CNPJ, contatos e condições.' },
    { key: 'cadastros.servicos', label: 'Serviços', path: 'cadastros/servicos', plano: 'Starter', desc: 'Serviços prestados, com código e alíquota.' },
    { key: 'cadastros.cnae', label: 'CNAE', path: 'cadastros/cnae', plano: 'Starter', desc: 'Atividades da empresa para a nota de serviço.' },
    { key: 'cadastros.tributacao', label: 'Class. Tributária', path: 'cadastros/tributacao', plano: 'Essencial', desc: 'Regras de imposto (CFOP, CST, alíquotas) por operação.' },
    { key: 'cadastros.transportadoras', label: 'Transportadoras', path: 'cadastros/transportadoras', plano: 'Essencial', desc: 'Transportadoras para o frete da nota.' },
    { key: 'cadastros.whatsapp', label: 'WhatsApp', path: 'cadastros/whatsapp', plano: 'Starter', desc: 'Envio de nota, boleto e cobrança pelo WhatsApp.', integra: 'Usa os números de Canais de atendimento.' },
  ] },
  { key: 'produtos', label: 'Produtos', icon: '📦', items: [
    { key: 'produtos.produtos', label: 'Produtos', path: 'produtos/produtos', plano: 'Starter', desc: 'Produtos com estoque, custo e dados fiscais.', integra: 'Mesmo cadastro de Produtos do CRM.' },
    { key: 'produtos.painel', label: 'Painel do estoque', path: 'produtos/painel', plano: 'Starter', desc: 'Valor em estoque, giro, curva ABC, entradas × saídas, reposição e ruptura.', integra: 'Usa os indicadores (EA, SC, ED, EM, NP/NC) e as movimentações de Produtos.' },
    { key: 'produtos.ncm', label: 'NCM', path: 'produtos/ncm', plano: 'Essencial', desc: 'Tabela NCM e tributação por produto.' },
    { key: 'produtos.lotes', label: 'Lotes', path: 'produtos/lotes', plano: 'Essencial', desc: 'Controle de lote e validade.' },
    { key: 'produtos.categorias', label: 'Categoria e Marcações', path: 'produtos/categorias', plano: 'Starter', desc: 'Categorias, marcas e margens de preço.' },
    { key: 'produtos.grade', label: 'Grade', path: 'produtos/grade', plano: 'Essencial', desc: 'Variações por tamanho e cor.' },
  ] },
  { key: 'relatorios', label: 'Relatórios', icon: '📄', items: [
    { key: 'relatorios.cadastros', label: 'Cadastros', path: 'relatorios/cadastros', plano: 'Essencial', desc: 'Listas de clientes, fornecedores e produtos.' },
    { key: 'relatorios.produtos', label: 'Produtos', path: 'relatorios/produtos', plano: 'Essencial', desc: 'Estoque, giro e curva ABC.' },
    { key: 'relatorios.administrativos', label: 'Administrativos', path: 'relatorios/administrativos', plano: 'Essencial', desc: 'Vendas, compras e financeiro por período.' },
  ] },
  { key: 'fiscal', label: 'Fiscal', icon: '🏛', items: [
    { key: 'fiscal.emissor', label: 'Emissor de NF-e', path: 'fiscal/emissor', plano: 'Starter', desc: 'Conecta a conta da Focus NFe para emitir a nota direto do pedido.', integra: 'A nota sai de Vendas › Pedidos; autorizada, as parcelas entram em Financeiro › Receitas.' },
    { key: 'fiscal.sintegra', label: 'Sintegra', path: 'fiscal/sintegra', plano: 'Pro', desc: 'Arquivo do Sintegra para a contabilidade.' },
    { key: 'fiscal.sped', label: 'SPED Fiscal', path: 'fiscal/sped', plano: 'Pro', desc: 'Arquivo do SPED Fiscal (EFD ICMS/IPI).' },
    { key: 'fiscal.xml', label: 'Exportar Notas (XML)', path: 'fiscal/xml', plano: 'Pro', desc: 'Envia os XMLs do mês para o contador.' },
  ] },
  { key: 'migracoes', label: 'Migrações', icon: '📥', items: [
    { key: 'migracoes', label: 'Migrações', path: 'migracoes', plano: 'Business', desc: 'Importa clientes, produtos e saldos de outro sistema.' },
  ] },
  { key: 'loja', label: 'Loja Virtual', icon: '🏪', items: [
    { key: 'loja', label: 'Loja Virtual', path: 'loja', plano: 'Business', desc: 'Loja on-line ligada ao estoque e às notas.' },
  ] },
  { key: 'store', label: 'Lever Store', icon: '🧩', items: [
    { key: 'store.apps', label: 'Loja de aplicativos', path: 'store/apps', plano: 'Starter', desc: 'Integrações prontas (bancos, marketplaces, contabilidade).' },
    { key: 'store.utilitarios', label: 'Utilitários', path: 'store/utilitarios', plano: 'Starter', desc: 'Ferramentas de apoio (consultas de CNPJ, CEP, certificados).' },
  ] },
];

export const GESTAO_ITEMS = GESTAO_MENU.flatMap((g) => g.items.map((i) => ({ ...i, group: g })));
export const gestaoItemByPath = (path: string) => GESTAO_ITEMS.find((i) => i.path === path) ?? null;
