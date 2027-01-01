import type { ComponentType } from 'react';
import { Clientes } from './telas/Clientes';
import { Pedidos } from './telas/Pedidos';
import { Despesas } from './telas/Despesas';
import { Receitas } from './telas/Receitas';
import { EmissorNfe } from './telas/EmissorNfe';
import { Produtos } from './telas/Produtos';
import { Migracoes } from './telas/Migracoes';
import { PainelEstoque } from './telas/PainelEstoque';
import { Dre } from './telas/Dre';
import { FluxoCaixa } from './telas/FluxoCaixa';
import { Extrato } from './telas/Extrato';
import { Conciliacao } from './telas/Conciliacao';
import { Resgates } from './telas/Resgates';
import { Regua } from './telas/Regua';

/**
 * Telas já construídas do Lever Gestão, pela chave do menu (src/gestao/menu.ts).
 * Item sem tela aqui aparece como "Em breve".
 */
export const GESTAO_SCREENS: Record<string, ComponentType> = {
  'vendas.pedidos': Pedidos,
  'cadastros.clientes': Clientes,
  'financeiro.receitas': Receitas,
  'financeiro.despesas': Despesas,
  'financeiro.dre': Dre,
  'financeiro.fluxo': FluxoCaixa,
  'financeiro.extrato': Extrato,
  'financeiro.conciliacao': Conciliacao,
  'financeiro.resgates': Resgates,
  'financeiro.regua': Regua,
  'fiscal.emissor': EmissorNfe,
  'produtos.produtos': Produtos,
  'produtos.painel': PainelEstoque,
  migracoes: Migracoes,
};
