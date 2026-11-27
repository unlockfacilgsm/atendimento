import { Queue } from 'bullmq';
import { config } from '../config.js';

// Uma fila por número de WhatsApp: a ordem das mensagens de cada número é
// preservada e um número com problema não atrasa os outros (nem de outra empresa).
export const sendQueueName = (connectionId: string) => `wa-send-${connectionId}`;
export const bullConnection = () => ({ url: config.redisUrl, maxRetriesPerRequest: null as null });

export const SEND_ATTEMPTS = 6;

const queues = new Map<string, Queue>();

function queueFor(connectionId: string): Queue {
  let q = queues.get(connectionId);
  if (!q) {
    q = new Queue(sendQueueName(connectionId), { connection: bullConnection() });
    queues.set(connectionId, q);
  }
  return q;
}

/** Coloca a mensagem na fila. jobId = id da mensagem: enfileirar duas vezes não envia duas vezes. */
export async function enqueueSend(connectionId: string, tenantId: string, messageId: string): Promise<void> {
  await queueFor(connectionId).add('send', { tenantId, messageId }, {
    jobId: messageId,
    attempts: SEND_ATTEMPTS,
    backoff: { type: 'exponential', delay: 3000 },
    removeOnComplete: { age: 3600, count: 1000 },
    removeOnFail: { age: 7 * 86400 },
  });
}

/** Confirmação de leitura para o cliente (sem novas tentativas: é só cortesia). */
export async function enqueueRead(connectionId: string, tenantId: string, conversationId: string, waMessageIds: string[]): Promise<void> {
  if (!waMessageIds.length) return;
  await queueFor(connectionId).add('read', { tenantId, conversationId, waMessageIds }, {
    jobId: `read-${conversationId}-${waMessageIds[waMessageIds.length - 1]}`,
    attempts: 1, removeOnComplete: true, removeOnFail: true,
  });
}

/** "digitando" / assinatura de presença (efêmero: sem novas tentativas, some da fila logo). */
export async function enqueuePresence(connectionId: string, tenantId: string, conversationId: string, action: 'composing' | 'paused' | 'subscribe'): Promise<void> {
  await queueFor(connectionId).add('presence', { tenantId, conversationId, action }, { attempts: 1, removeOnComplete: true, removeOnFail: true });
}

/** Reenvio manual: o job antigo (falhado) precisa sair, senão o BullMQ ignora o novo com o mesmo id. */
export async function requeueSend(connectionId: string, tenantId: string, messageId: string): Promise<void> {
  const job = await queueFor(connectionId).getJob(messageId);
  if (job) await job.remove().catch(() => {});
  await enqueueSend(connectionId, tenantId, messageId);
}

/** Mensagens esperando na fila do número (monitoramento). */
export async function sendQueueCounts(connectionId: string): Promise<{ waiting: number; delayed: number; failed: number }> {
  const c = await queueFor(connectionId).getJobCounts('waiting', 'delayed', 'failed');
  return { waiting: c.waiting ?? 0, delayed: c.delayed ?? 0, failed: c.failed ?? 0 };
}

export async function closeQueues(): Promise<void> {
  await Promise.all([...queues.values()].map(q => q.close()));
  queues.clear();
}
