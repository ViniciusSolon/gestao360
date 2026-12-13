import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import './styles.css';
import { SessionProvider } from './lib/session';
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
import { CarteiraDetail, CarteiraHealth, CarteiraList } from './pages/Carteira';
import { AdminOnly, ManagerOnly, OrgIndex } from './pages/Guards';
import { Atendimento } from './pages/Atendimento';
import { Gestao, Pessoal } from './pages/Pessoal';
import { Products } from './pages/Products';
import { LeadsRegistry } from './pages/LeadsRegistry';
import { Proposals, ProposalNew, ProposalView } from './pages/Proposals';
import { Dashboard } from './pages/Dashboard';
import { IndicadoresIndex, Marketing } from './pages/Marketing';
import { UserForm, Users } from './pages/Users';
import { CampaignEditor, CampaignsHome, CampaignView, Unsubscribe } from './pages/Campaigns';
import { Channels } from './pages/Channels';
import { MyMailbox } from './pages/Mailboxes';
import { AdminLayout, AdminLogin } from './admin/AdminLayout';
import { AdminTenants } from './admin/AdminTenants';
import { AdminTenant } from './admin/AdminTenant';
import { AdminAudit } from './admin/AdminAudit';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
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
          <Route index element={<Navigate to="/app/atendimento/whatsapp" replace />} />
          <Route path="atendimento" element={<Navigate to="/app/atendimento/whatsapp" replace />} />
          <Route path="atendimento/whatsapp" element={<Atendimento channel="whatsapp" />} />
          <Route path="atendimento/email" element={<Atendimento channel="email" />} />
          <Route path="atendimento/meu-email" element={<MyMailbox />} />
          <Route path="indicadores" element={<IndicadoresIndex />} />
          <Route path="indicadores/pessoal" element={<Pessoal />} />
          <Route path="indicadores/gestao" element={<Gestao />}>
            <Route index element={<Navigate to="/app/indicadores/gestao/comercial" replace />} />
            <Route path="comercial" element={<Dashboard />} />
            <Route path="marketing" element={<Marketing />} />
          </Route>
          {/* endereços antigos */}
          <Route path="indicadores/marketing" element={<Navigate to="/app/indicadores/gestao/marketing" replace />} />
          <Route path="indicadores/comercial" element={<Navigate to="/app/indicadores/gestao/comercial" replace />} />
          <Route path="marketing" element={<Navigate to="/app/marketing/campanhas" replace />} />
          <Route path="marketing/campanhas" element={<CampaignsHome />} />
          <Route path="marketing/campanhas/nova" element={<CampaignEditor />} />
          <Route path="marketing/campanhas/:id" element={<CampaignView />} />
          <Route path="marketing/campanhas/:id/editar" element={<CampaignEditor />} />
          <Route path="marketing/canais" element={<Channels />} />
          <Route path="funil" element={<KanbanIndex />} />
          <Route path="funil/:pipelineId" element={<Kanban />} />
          <Route path="leads/:id" element={<LeadDetail />} />
          <Route path="agenda" element={<Agenda />} />
          <Route path="carteira" element={<CarteiraList />} />
          <Route path="carteira/:id" element={<CarteiraDetail />} />
          <Route path="carteira-saude" element={<ManagerOnly><CarteiraHealth /></ManagerOnly>} />
          <Route path="produtos" element={<Navigate to="/app/cadastros/produtos" replace />} />
          <Route path="cadastros" element={<Navigate to="/app/cadastros/produtos" replace />} />
          <Route path="cadastros/produtos" element={<Products />} />
          <Route path="cadastros/leads" element={<LeadsRegistry />} />
          <Route path="propostas" element={<Proposals />} />
          <Route path="propostas/nova" element={<ProposalNew />} />
          <Route path="propostas/:id" element={<ProposalView />} />
          <Route path="equipe" element={<Navigate to="/app/organizacao/usuarios" replace />} />
          <Route path="organizacao" element={<OrgIndex />} />
          <Route path="organizacao/metas" element={<ManagerOnly><GoalsAdmin /></ManagerOnly>} />
          <Route path="organizacao/usuarios" element={<AdminOnly><Users /></AdminOnly>} />
          <Route path="organizacao/usuarios/novo" element={<AdminOnly><UserForm /></AdminOnly>} />
          <Route path="organizacao/usuarios/:id" element={<AdminOnly><UserForm /></AdminOnly>} />
          {/* Assinatura saiu do app dos clientes: links antigos voltam para o início */}
          <Route path="assinatura/*" element={<Navigate to="/app" replace />} />
        </Route>
        <Route path="/admin/login" element={<AdminLogin />} />
        <Route path="/admin" element={<AdminLayout />}>
          <Route index element={<AdminTenants />} />
          <Route path="clientes/:id" element={<AdminTenant />} />
          <Route path="auditoria" element={<AdminAudit />} />
        </Route>
        <Route path="*" element={<div className="center">Página não encontrada</div>} />
      </Routes>
    </BrowserRouter>
  </StrictMode>,
);
