import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import './index.css';
import { ApiError } from './lib/api';
import { AuthProvider, useAuth } from './lib/auth';
import { applyTheme } from './lib/theme';
import { LoadingBlock, ToastProvider } from './components/ui';
import { AppShell } from './components/AppShell';
import { MODULES } from './components/modules';
import { LoginPage } from './pages/auth/Login';
import { SignupPage } from './pages/auth/Signup';
import { ForcedPasswordChange } from './pages/auth/ChangePassword';
import { ForgotPasswordPage } from './pages/auth/ForgotPassword';
import { AcceptInvitePage } from './pages/auth/AcceptInvite';
import { DashboardPage } from './pages/app/Dashboard';
import { TeamPage } from './pages/app/Team';
import { InboxPage } from './pages/app/inbox/InboxPage';
import { QuickRepliesPage } from './pages/app/QuickReplies';
import { ContactsPage } from './pages/app/crm/ContactsPage';
import { CrmPage } from './pages/app/crm/CrmPage';
import { ChatbotsPage } from './pages/app/bots/ChatbotsPage';
import { ChatbotEditorPage } from './pages/app/bots/EditorPage';
import { RealtimeProvider } from './lib/realtime';
import { SettingsPage } from './pages/app/Settings';
import { ModulePlaceholder } from './pages/app/ModulePlaceholder';
import { AiPage } from './pages/app/ai/AiPage';
import { CampaignsPage } from './pages/app/campaigns/CampaignsPage';
import { SchedulesPage } from './pages/app/campaigns/SchedulesPage';
import { ReportsPage } from './pages/app/reports/ReportsPage';
import { IntegrationsPage } from './pages/app/integrations/IntegrationsPage';
import { PlatformApp } from './pages/platform/PlatformApp';

applyTheme();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      // Erro de permissão/validação não melhora tentando de novo.
      retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 2,
    },
  },
});

function TenantRoutes() {
  const { status, me, can } = useAuth();
  if (status === 'loading') return <div className="h-full"><LoadingBlock /></div>;
  if (status === 'anon') {
    return (
      <Routes>
        <Route path="/cadastro" element={<SignupPage />} />
        <Route path="/esqueci-senha" element={<ForgotPasswordPage />} />
        <Route path="/convite/:token" element={<AcceptInvitePage />} />
        <Route path="*" element={<LoginPage />} />
      </Routes>
    );
  }
  if (me?.user.mustChangePassword) return <ForcedPasswordChange />;
  const pending = MODULES.filter(m => m.phase !== null && (!m.permission || can(m.permission)));
  return (
    <Routes>
      <Route path="convite/:token" element={<AcceptInvitePage />} />
      <Route element={<RealtimeProvider><AppShell /></RealtimeProvider>}>
        <Route index element={<DashboardPage />} />
        {can('team.manage') && <Route path="equipe" element={<TeamPage />} />}
        {can('conversations.view') && <Route path="atendimento" element={<InboxPage />} />}
        {can('conversations.reply') && <Route path="respostas-rapidas" element={<QuickRepliesPage />} />}
        {can('contacts.manage') && <Route path="contatos" element={<ContactsPage />} />}
        {can('crm.manage') && <Route path="crm" element={<CrmPage />} />}
        {can('chatbots.manage') && <Route path="chatbots" element={<ChatbotsPage />} />}
        {can('chatbots.manage') && <Route path="chatbots/:id" element={<ChatbotEditorPage />} />}
        {can('ai.manage') && <Route path="ia" element={<AiPage />} />}
        {can('campaigns.create') && <Route path="campanhas" element={<CampaignsPage />} />}
        {can('conversations.reply') && <Route path="agendamentos" element={<SchedulesPage />} />}
        {can('reports.view') && <Route path="relatorios" element={<ReportsPage />} />}
        {can('integrations.manage') && <Route path="integracoes" element={<IntegrationsPage />} />}
        <Route path="configuracoes" element={<SettingsPage />} />
        {pending.map(m => <Route key={m.path} path={m.path.slice(1)} element={<ModulePlaceholder module={m} />} />)}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/saas/*" element={<PlatformApp />} />
            <Route path="*" element={<AuthProvider><TenantRoutes /></AuthProvider>} />
          </Routes>
        </BrowserRouter>
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
