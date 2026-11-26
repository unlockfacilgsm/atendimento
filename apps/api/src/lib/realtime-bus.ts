import { redis } from './redis.js';

// Barramento de eventos em tempo real entre processos (API e workers).
// Quem publica: API e worker de WhatsApp. Quem entrega ao navegador: a API (Socket.IO).
// O canal SEMPRE carrega a empresa: um evento nunca sai da sala dela.
// Eventos de conversa levam "meta" (departamento, responsável, privada) para o
// servidor entregar só a quem pode ver aquela conversa.
export type RealtimeScope = 'tenant' | 'conversations';

export interface EventMeta { conversationId: string; departmentId: string | null; assignedUserId: string | null; isPrivate: boolean }
export interface RealtimeEnvelope { event: string; scope: RealtimeScope; data: unknown; meta?: EventMeta }

export const channelFor = (tenantId: string) => `rt:${tenantId}`;

export async function publishTenant(tenantId: string, event: string, data: unknown, scope: RealtimeScope = 'conversations', meta?: EventMeta): Promise<void> {
  try {
    await redis.publish(channelFor(tenantId), JSON.stringify({ event, scope, data, meta } satisfies RealtimeEnvelope));
  } catch (err) {
    console.error('[realtime] falha ao publicar', (err as Error).message);
  }
}

/** Avisa os workers de WhatsApp que algo mudou (conectar, parar, sair). */
export async function nudgeWorkers(connectionId: string): Promise<void> {
  await redis.publish('wa:cmd', connectionId).catch(() => {});
}
