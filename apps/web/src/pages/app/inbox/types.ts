// Tipos iguais aos que a API devolve.
export interface Contact { id: string; name: string; savedName: string | null; phone: string | null; avatarUrl: string | null; pushName: string | null }

export interface Conversation {
  id: string; status: 'open' | 'closed'; unreadCount: number;
  lastMessageAt: string | null; lastMessagePreview: string | null; lastMessageDirection: string | null;
  contact: Contact;
  connection: { id: string; name: string; status: string } | null;
  handler: 'bot' | 'waiting' | 'human';
  assignedUser: { id: string; name: string } | null;
  department: { id: string; name: string; color: string } | null;
  aiAgent?: { id: string; name: string } | null;
  priority: boolean; onHold: boolean; isPrivate: boolean; transferPending: boolean;
  closedAt: string | null; waitingSince: string | null; createdAt: string;
}

export interface Message {
  id: string; conversationId: string; direction: 'in' | 'out'; senderType: string; senderName: string | null; type: string; body: string | null;
  status: string; error: string | null; createdAt: string; waTimestamp: string | null; automated: boolean; aiAgent?: string | null;
  media: { id: string; url: string; downloadUrl: string; mime: string; filename: string | null; size: number } | null;
  quoted: { id: string | null; preview: string | null } | null;
}

export interface ConvEvent { id: number; type: string; data: any; created_at: string; actor_name: string | null; target_name: string | null }
export interface Note { id: string; body: string; created_at: string; author_user_id: string; author_name: string | null; conversation_id: string }
export interface Department { id: string; name: string; color: string; active: boolean; distribution: string; members: { id: string; name: string }[]; waiting: number }
export interface Agent { id: string; name: string; role_name: string; availability: 'available' | 'paused'; online: boolean; open_conversations: number; department_ids: string[] }
export interface QuickReply {
  id: string; shortcut: string; title: string; body: string; category: string; scope: 'team' | 'department' | 'personal';
  department: { id: string; name: string } | null; ownerUserId: string | null; createdBy: string | null; useCount: number;
  media: { id: string; mime: string; url: string } | null;
}

export type ConvPage = { conversations: Conversation[]; nextBefore: string | null };
export type MsgPage = { messages: Message[]; hasMore: boolean };

export const TABS = [
  { value: 'all', label: 'Todas' },
  { value: 'mine', label: 'Minhas' },
  { value: 'unassigned', label: 'Não atribuídas' },
  { value: 'waiting', label: 'Aguardando' },
  { value: 'in_progress', label: 'Em atendimento' },
  { value: 'waiting_customer', label: 'Aguardando cliente' },
  { value: 'bot', label: 'Robô' },
  { value: 'transferred', label: 'Transferidas' },
  { value: 'on_hold', label: 'Em espera' },
  { value: 'priority', label: 'Prioritárias' },
  { value: 'closed', label: 'Finalizadas' },
] as const;
export type Tab = (typeof TABS)[number]['value'];

export const HANDLER_LABEL: Record<Conversation['handler'], { label: string; tone: 'primary' | 'warning' | 'success' }> = {
  bot: { label: 'Robô', tone: 'primary' },
  waiting: { label: 'Aguardando atendente', tone: 'warning' },
  human: { label: 'Em atendimento', tone: 'success' },
};
