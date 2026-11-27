import {
  BarChart3, Bot, CalendarClock, Contact, KanbanSquare, LayoutDashboard, Megaphone, MessagesSquare, Plug, Settings, Sparkles, UsersRound, Zap,
  type LucideIcon,
} from 'lucide-react';
import type { Permission } from '@plataforma/shared';

export interface ModuleDef {
  path: string;
  label: string;
  icon: LucideIcon;
  /** Fase do plano em que o módulo é entregue. null = já disponível. */
  phase: number | null;
  permission?: Permission;
  summary: string;
  upcoming?: string[];
}

export const MODULES: ModuleDef[] = [
  { path: '/', label: 'Dashboard', icon: LayoutDashboard, phase: null, summary: 'Visão geral da empresa.' },
  { path: '/atendimento', label: 'Atendimento', icon: MessagesSquare, phase: null, permission: 'conversations.view',
    summary: 'Central compartilhada de conversas do WhatsApp.',
    upcoming: ['Caixa de entrada em 3 colunas com filtros', 'Robô × humano por conversa', 'Transferências, notas internas e prioridade', 'Mídias, respostas citadas e status de leitura'] },
  { path: '/contatos', label: 'Contatos', icon: Contact, phase: null, permission: 'contacts.manage',
    summary: 'Ficha completa de cada cliente.',
    upcoming: ['Campos personalizados e etiquetas', 'Importar e exportar CSV', 'Mesclar duplicados', 'Carteira por vendedor'] },
  { path: '/crm', label: 'CRM', icon: KanbanSquare, phase: null, permission: 'crm.manage',
    summary: 'Pipelines de vendas em Kanban.',
    upcoming: ['Múltiplos pipelines e etapas', 'Arrastar oportunidades', 'Indicadores de conversão', 'Automações por mudança de etapa'] },
  { path: '/chatbots', label: 'Chatbots', icon: Bot, phase: null, permission: 'chatbots.manage',
    summary: 'Construtor visual de fluxos.',
    upcoming: ['Editor de blocos com arrastar e soltar', '25 tipos de bloco e condições', 'Versões, simulador e histórico de execução'] },
  { path: '/ia', label: 'Inteligência Artificial', icon: Sparkles, phase: null, permission: 'ai.manage',
    summary: 'Agentes de IA com base de conhecimento própria.',
    upcoming: ['Vários agentes e provedores', 'Base de conhecimento (textos, PDFs, sites)', 'Regras de transferência para humanos', 'Consumo por empresa'] },
  { path: '/campanhas', label: 'Campanhas', icon: Megaphone, phase: null, permission: 'campaigns.create',
    summary: 'Disparos segmentados com fila segura.',
    upcoming: ['Segmentação por etiquetas e campos', 'Fila com intervalos e limites', 'Descadastramento e consentimento', 'Relatório por destinatário'] },
  { path: '/agendamentos', label: 'Mensagens agendadas', icon: CalendarClock, phase: null, permission: 'conversations.reply',
    summary: 'Envios programados e calendário.',
    upcoming: ['Agendar para um contato ou grupo', 'Calendário visual', 'Funciona com o painel fechado'] },
  { path: '/respostas-rapidas', label: 'Respostas rápidas', icon: Zap, phase: null, permission: 'conversations.reply',
    summary: 'Mensagens padronizadas com atalhos.',
    upcoming: ['Atalhos como /pagamento', 'Variáveis {{nome}}, {{atendente}}…', 'Pessoais, da equipe ou por departamento'] },
  { path: '/equipe', label: 'Equipe', icon: UsersRound, phase: null, permission: 'team.manage', summary: 'Funcionários, papéis e permissões.' },
  { path: '/relatorios', label: 'Relatórios', icon: BarChart3, phase: null, permission: 'reports.view',
    summary: 'Indicadores de atendimento, vendas e automação.',
    upcoming: ['Tempo de resposta e resolução', 'Desempenho por funcionário e departamento', 'Exportação'] },
  { path: '/integracoes', label: 'Integrações', icon: Plug, phase: null, permission: 'integrations.manage',
    summary: 'API, webhooks e sistemas externos.',
    upcoming: ['API REST documentada com tokens', 'Webhooks assinados com reenvio', 'Conectores (Asaas, Pipedrive…)'] },
  { path: '/configuracoes', label: 'Configurações', icon: Settings, phase: null, summary: 'Empresa, conta, assinatura e auditoria.' },
];
