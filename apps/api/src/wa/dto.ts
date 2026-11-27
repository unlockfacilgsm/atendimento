import { mediaUrl } from '../lib/signed-url.js';

// Formato único de mensagem/conversa enviado ao painel (API e tempo real usam o mesmo).

export const MESSAGE_SELECT = `
  SELECT m.*, f.mime AS media_mime, f.filename AS media_filename, f.size_bytes AS media_size, u.name AS sender_name
    FROM messages m
    LEFT JOIN media_files f ON f.id = m.media_id
    LEFT JOIN users u ON u.id = m.sender_user_id`;

export interface MessageDto {
  id: string; conversationId: string; direction: 'in' | 'out'; senderType: string; senderName: string | null;
  type: string; body: string | null; status: string; error: string | null; createdAt: string; waTimestamp: string | null;
  media: { id: string; url: string; downloadUrl: string; mime: string; filename: string | null; size: number } | null;
  quoted: { id: string | null; preview: string | null } | null;
  automated: boolean;
  aiAgent: string | null;
}

export function messageDto(r: any): MessageDto {
  return {
    id: r.id, conversationId: r.conversation_id, direction: r.direction, senderType: r.sender_type, senderName: r.sender_name ?? null,
    type: r.type, body: r.body, status: r.status, error: r.error, createdAt: new Date(r.created_at).toISOString(),
    waTimestamp: r.wa_timestamp ? new Date(r.wa_timestamp).toISOString() : null,
    media: r.media_id ? {
      id: r.media_id, url: mediaUrl(r.tenant_id, r.media_id), downloadUrl: mediaUrl(r.tenant_id, r.media_id, true),
      mime: r.media_mime, filename: r.media_filename, size: Number(r.media_size),
    } : null,
    quoted: r.quoted_message_id || r.quoted_wa_id ? { id: r.quoted_message_id, preview: r.quoted_preview } : null,
    automated: !!r.metadata?.automated,
    aiAgent: typeof r.metadata?.aiAgent === 'string' ? r.metadata.aiAgent : null,
  };
}

export const CONVERSATION_SELECT = `
  SELECT c.*, ct.name AS contact_name, ct.push_name, ct.phone, ct.lid, ct.avatar_media_id, ct.wa_id,
         w.name AS connection_name, w.status AS connection_status,
         au.name AS assigned_name, d.name AS department_name, d.color AS department_color, ag.name AS ai_agent_name
    FROM conversations c
    JOIN contacts ct ON ct.id = c.contact_id
    LEFT JOIN wa_connections w ON w.id = c.connection_id
    LEFT JOIN users au ON au.id = c.assigned_user_id
    LEFT JOIN departments d ON d.id = c.department_id
    LEFT JOIN ai_agents ag ON ag.id = c.ai_agent_id`;

export function contactDisplayName(r: { contact_name?: string | null; push_name?: string | null; phone?: string | null; lid?: string | null }): string {
  return r.contact_name || r.push_name || (r.phone ? `+${r.phone}` : 'Contato sem número');
}

export function conversationDto(r: any) {
  return {
    id: r.id, status: r.status, unreadCount: r.unread_count,
    lastMessageAt: r.last_message_at ? new Date(r.last_message_at).toISOString() : null,
    lastMessagePreview: r.last_message_preview, lastMessageDirection: r.last_message_direction,
    contact: {
      id: r.contact_id, name: contactDisplayName(r), savedName: r.contact_name, pushName: r.push_name, phone: r.phone,
      avatarUrl: r.avatar_media_id ? mediaUrl(r.tenant_id, r.avatar_media_id) : null,
    },
    connection: r.connection_id ? { id: r.connection_id, name: r.connection_name, status: r.connection_status } : null,
    handler: r.handler as "bot" | "waiting" | "human",
    assignedUser: r.assigned_user_id ? { id: r.assigned_user_id, name: r.assigned_name } : null,
    department: r.department_id ? { id: r.department_id, name: r.department_name, color: r.department_color } : null,
    aiAgent: r.ai_agent_id && r.handler === 'bot' ? { id: r.ai_agent_id, name: r.ai_agent_name } : null,
    priority: !!r.priority, onHold: !!r.on_hold, isPrivate: !!r.is_private, transferPending: !!r.transfer_pending,
    closedAt: r.closed_at ? new Date(r.closed_at).toISOString() : null,
    waitingSince: r.waiting_since ? new Date(r.waiting_since).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

export function previewOf(type: string, body: string | null | undefined, filename?: string | null): string {
  if (body && type === 'text') return body.slice(0, 160);
  const label: Record<string, string> = { image: '📷 Foto', video: '🎬 Vídeo', audio: '🎤 Áudio', document: `📄 ${filename || 'Documento'}`, sticker: 'Figurinha' };
  return (label[type] ? `${label[type]}${body ? ` ${body}` : ''}` : body ?? '').slice(0, 160);
}
