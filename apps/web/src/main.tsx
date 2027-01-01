import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import './styles.css';
import { SessionProvider } from './lib/session';
import { SelectSearchHost } from './lib/selectSearch';
import { PublicLayout } from './lib/company';
import { AuthPage, ForgotPassword, ResetPassword } from './pages/Auth';
import { Landing } from './pages/Landing';
import { Privacy, Terms } from './pages/Legal';
import { AcceptInvite } from './pages/AcceptInvite';
import { AppLayout } from './pages/Layout';
import { Kanban, KanbanIndex } from './pages/Kanban';
import { LeadDetail } from './pages/LeadDetail';
import { Agenda } from './pages/Agenda';
import { GoalsAdmin } from './pages/Metas';
import { Parametros } from './pages/Parametros';
import { CarteiraDetail, CarteiraHealth, CarteiraList } from './pages/Carteira';
import { AdminOnly, AppIndex, GroupIndex, ManagerOnly, OrgIndex, RequireFeature } from './pages/Guards';
import { AccessAdmin } from './pages/AccessAdmin';
import { LeverAI } from './pages/LeverAI';
import { Automacoes } from './pages/Automacoes';
import { ProductMetrics } from './pages/ProductMetrics';
import { Atendimento } from './pages/Atendimento';
import { Gestao, Pessoal } from './pages/Pessoal';
import { Products } from './pages/Products';
import { LeadsRegistry } from './pages/LeadsRegistry';
import { Proposals, ProposalEdit, ProposalNew, ProposalView } from './pages/Proposals';
import { ProposalTemplate } from './pages/ProposalTemplate';
import { Dashboard } from './pages/Dashboard';
import { IndicadoresIndex, Marketing } from './pages/Marketing';
import { UserForm, Users } from './pages/Users';
import { CampaignEditor, CampaignsHome, CampaignView, Unsubscribe } from './pages/Campaigns';
import { Channels } from './pages/Channels';
import { Conta } from './pages/Conta';
import { GestaoModule } from './gestao/GestaoModule';
import { AdminLayout, AdminLogin } from './admin/AdminLayout';
import { AdminTenants } from './admin/AdminTenants';
import { AdminTenant } from './admin/AdminTenant';
import { AdminAudit } from './admin/AdminAudit';
import { AdminForgotPassword, AdminResetPassword } from './admin/AdminSenha';
import { AdminEquipe } from './admin/AdminEquipe';
import { AdminConvite } from './admin/AdminConvite';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SelectSearchHost />
    <BrowserRouter>
      <Routes>
        <Route element={<PublicLayout />}>
          <Route path="/" element={<Landing />} />
          <Route path="/privacidade" element={<Privacy />} />
          <Route path="/termos" element={<Terms />} />
          <Route path="/login" element={<AuthPage mode="login" />} />
        {/* Não há cadastro público: links antigos vão para o login */}
          <Route path="/cadastro" element={<Navigate to="/login" replace />} />
          <Route path="/convite" element={<AcceptInvite />} />
          <Route path="/esqueci-senha" element={<ForgotPassword />} />
          <Route path="/redefinir-senha" element={<ResetPassword />} />
          <Route path="/descadastro" element={<Unsubscribe />} />
        </Route>
        <Route path="/app" element={<SessionProvider><AppLayout /></SessionProvider>}>
          {/* Atendimento é o primeiro item do menu; o app abre nele */}
          <Route index element={<AppIndex />} />
          <Route path="atendimento" element={<GroupIndex group="atendimento" />} />
          <Route path="atendimento/whatsapp" element={<RequireFeature k="atendimento.whatsapp"><Atendimento channel="whatsapp" /></RequireFeature>} />
          <Route path="atendimento/email" element={<RequireFeature k="atendimento.email"><Atendimento channel="email" /></RequireFeature>} />
          <Route path="atendimento/meu-email" element={<Navigate to="/app/atendimento/email" replace />} />
          <Route path="leverai" element={<RequireFeature k="leverai"><LeverAI /></RequireFeature>} />
          <Route path="automacoes" element={<ManagerOnly><RequireFeature k="automacoes"><Automacoes /></RequireFeature></ManagerOnly>} />
          <Route path="automacoes/:id" element={<ManagerOnly><RequireFeature k="automacoes"><Automacoes /></RequireFeature></ManagerOnly>} />
          <Route path="indicadores" element={<IndicadoresIndex />} />
          <Route path="indicadores/produtos" element={<RequireFeature k="indicadores.produtos"><ProductMetrics /></RequireFeature>} />
          <Route path="indicadores/pessoal" element={<RequireFeature k="indicadores.pessoal"><Pessoal /></RequireFeature>} />
          <Route path="indicadores/gestao" element={<RequireFeature k="indicadores.gestao"><Gestao /></RequireFeature>}>
            <Route index element={<Navigate to="/app/indicadores/gestao/comercial" replace />} />
            <Route path="comercial" element={<Dashboard />} />
            <Route path="marketing" element={<Marketing />} />
          </Route>
          {/* endereços antigos */}
          <Route path="indicadores/marketing" element={<Navigate to="/app/indicadores/gestao/marketing" replace />} />
          <Route path="indicadores/comercial" element={<Navigate to="/app/indicadores/gestao/comercial" replace />} />
          <Route path="marketing" element={<GroupIndex group="marketing" />} />
          <Route path="marketing/campanhas" element={<RequireFeature k="marketing.campanhas"><CampaignsHome /></RequireFeature>} />
          <Route path="marketing/campanhas/nova" element={<RequireFeature k="marketing.campanhas"><CampaignEditor /></RequireFeature>} />
          <Route path="marketing/campanhas/:id" element={<RequireFeature k="marketing.campanhas"><CampaignView /></RequireFeature>} />
          <Route path="marketing/campanhas/:id/editar" element={<RequireFeature k="marketing.campanhas"><CampaignEditor /></RequireFeature>} />
          <Route path="marketing/canais" element={<RequireFeature k="marketing.canais"><Channels /></RequireFeature>} />
          <Route path="funil" element={<RequireFeature k="funil"><KanbanIndex /></RequireFeature>} />
          <Route path="funil/:pipelineId" element={<RequireFeature k="funil"><Kanban /></RequireFeature>} />
          <Route path="leads/:id" element={<LeadDetail />} />
          <Route path="agenda" element={<RequireFeature k="agenda"><Agenda /></RequireFeature>} />
          <Route path="carteira" element={<RequireFeature k="carteira.clientes"><CarteiraList /></RequireFeature>} />
          <Route path="carteira/:id" element={<RequireFeature k="carteira.clientes"><CarteiraDetail /></RequireFeature>} />
          <Route path="carteira-saude" element={<RequireFeature k="carteira.saude"><CarteiraHealth /></RequireFeature>} />
          <Route path="produtos" element={<Navigate to="/app/cadastros/produtos" replace />} />
          <Route path="cadastros" element={<GroupIndex group="cadastros" />} />
          <Route path="cadastros/produtos" element={<RequireFeature k="cadastros.produtos"><Products /></RequireFeature>} />
          <Route path="cadastros/leads" element={<RequireFeature k="cadastros.leads"><LeadsRegistry /></RequireFeature>} />
          <Route path="propostas" element={<RequireFeature k="propostas"><Proposals /></RequireFeature>} />
          <Route path="propostas/nova" element={<RequireFeature k="propostas"><ProposalNew /></RequireFeature>} />
          <Route path="propostas/modelo" element={<RequireFeature k="propostas"><ProposalTemplate /></RequireFeature>} />
          <Route path="propostas/:id" element={<RequireFeature k="propostas"><ProposalView /></RequireFeature>} />
          <Route path="propostas/:id/editar" element={<RequireFeature k="propostas"><ProposalEdit /></RequireFeature>} />
          <Route path="equipe" element={<Navigate to="/app/organizacao/usuarios" replace />} />
          <Route path="organizacao" element={<OrgIndex />} />
          <Route path="organizacao/acesso" element={<AdminOnly><RequireFeature k="organizacao.acesso"><AccessAdmin /></RequireFeature></AdminOnly>} />
          <Route path="organizacao/metas" element={<ManagerOnly><RequireFeature k="organizacao.metas"><GoalsAdmin /></RequireFeature></ManagerOnly>} />
          <Route path="organizacao/parametros" element={<ManagerOnly><RequireFeature k="organizacao.parametros"><Parametros /></RequireFeature></ManagerOnly>} />
          <Route path="organizacao/usuarios" element={<AdminOnly><RequireFeature k="organizacao.usuarios"><Users /></RequireFeature></AdminOnly>} />
          <Route path="organizacao/usuarios/novo" element={<AdminOnly><RequireFeature k="organizacao.usuarios"><UserForm /></RequireFeature></AdminOnly>} />
          <Route path="organizacao/usuarios/:id" element={<AdminOnly><RequireFeature k="organizacao.usuarios"><UserForm /></RequireFeature></AdminOnly>} />
          {/* Assinatura saiu do app dos clientes: links antigos voltam para o início */}
          <Route path="conta" element={<AdminOnly><Conta /></AdminOnly>} />
          <Route path="gestao/*" element={<ManagerOnly><GestaoModule /></ManagerOnly>} />
          <Route path="assinatura/*" element={<Navigate to="/app/conta" replace />} />
        </Route>
        <Route path="/admin/login" element={<AdminLogin />} />
        <Route path="/admin/esqueci-senha" element={<AdminForgotPassword />} />
        <Route path="/admin/redefinir-senha" element={<AdminResetPassword />} />
        <Route path="/admin/convite" element={<AdminConvite />} />
        <Route path="/admin" element={<AdminLayout />}>
          <Route index element={<AdminTenants />} />
          <Route path="clientes/:id" element={<AdminTenant />} />
          <Route path="auditoria" element={<AdminAudit />} />
          <Route path="equipe" element={<AdminEquipe />} />
        </Route>
        <Route path="*" element={<div className="center">Página não encontrada</div>} />
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
