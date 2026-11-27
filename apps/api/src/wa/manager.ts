import type { PresenceState } from './driver.js';
import { CONVERSATION_SELECT } from './dto.js';
import { convMeta } from '../services/attendance.js';
import { Worker as BullWorker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import QRCode from 'qrcode';
import { config } from '../config.js';
import { systemPool, withSystem } from '../db/pool.js';
import { redis } from '../lib/redis.js';
import { storage } from '../lib/storage.js';
import { publishTenant } from '../lib/realtime-bus.js';
import { clearDbAuthState } from './auth-state.js';
import { BaileysDriver } from './baileys-driver.js';
import { SimDriver } from './sim-driver.js';
import type { DriverContext, DriverStatus, WaDriver } from './driver.js';
import { applyReceipt, ingestInbound, publishMessage } from './ingest.js';
import { SEND_ATTEMPTS, bullConnection, sendQueueName } from './queue.js';
import { kindForMime, saveMedia } from '../services/media.js';

const LEASE_SEC = 45;
const TICK_MS = 10_000;
export const qrKey = (connectionId: string) => `wa:qr:${connectionId}`;

type DriverFactory = (ctx: DriverContext) => WaDriver;
export const defaultDriverFactory: DriverFactory = ctx => (config.waDriver === 'simulator' ? new SimDriver(ctx) : new BaileysDriver(ctx));

/** Uma sessão = um número de uma empresa rodando neste worker. */
class Session {
  driver: WaDriver;
  private sender: BullWorker;
  private lastStatus = '';

  constructor(readonly connectionId: string, readonly tenantId: string, factory: DriverFactory, private log: (m: string) => void) {
    const ref = { connectionId, tenantId };
    this.driver = factory({
      connectionId, tenantId, log: m => log(`[${connectionId.slice(0, 8)}] ${m}`),
      handlers: {
        onStatus: s => { void this.onStatus(s); },
        onMessage: async m => {
          const r = await ingestInbound(ref, m, msg => log(msg));
          if (r?.contactCreated) void this.fetchAvatar(r.contactId);
        },
        onReceipt: (id, st) => applyReceipt(ref, id, st),
        onPresence: (who, st) => this.onPresence(who, st),
      },
    });
    // Envio: um por vez por número, na ordem.
    this.sender = new BullWorker(sendQueueName(connectionId), job => (job.name === 'read' ? this.processRead(job) : job.name === 'presence' ? this.processPresence(job) : this.processSend(job)), { connection: bullConnection(), concurrency: 1, autorun: false });
    this.sender.on('failed', (job, err) => { if (job?.name === 'send' && job.attemptsMade >= SEND_ATTEMPTS) void this.markFailed(job.data.messageId, err.message); });
  }

  async start() {
    await this.driver.start();
    void this.sender.run();
  }

  async stop(mode: 'stop' | 'logout') {
    await this.sender.close().catch(() => {});
    if (mode === 'logout') await this.driver.logout();
    else await this.driver.stop();
  }

  private async event(type: string, detail: object = {}) {
    await systemPool.query('INSERT INTO wa_events (tenant_id, connection_id, type, detail) VALUES ($1,$2,$3,$4)', [this.tenantId, this.connectionId, type, JSON.stringify(detail)]);
  }

  private async onStatus(s: DriverStatus) {
    const id = this.connectionId;
    try {
      if (s.status === 'qr') {
        await redis.set(qrKey(id), s.qr, 'EX', 90);
        await systemPool.query(`UPDATE wa_connections SET status = 'qr', last_error = NULL WHERE id = $1`, [id]);
        await publishTenant(this.tenantId, 'whatsapp.qr', { connectionId: id, qr: await QRCode.toDataURL(s.qr, { margin: 1, width: 280 }) }, 'tenant');
        if (this.lastStatus !== 'qr') await this.event('qr');
      } else if (s.status === 'connected') {
        await redis.del(qrKey(id));
        // Evento antes do status: quem vê "conectado" já encontra o registro no histórico.
        await this.event('connected', { phone: s.phone });
        await systemPool.query(
          `UPDATE wa_connections SET status = 'connected', phone = COALESCE($2, phone), connected_at = now(), last_error = NULL WHERE id = $1`, [id, s.phone],
        );
      } else if (s.status === 'connecting') {
        await systemPool.query(`UPDATE wa_connections SET status = CASE WHEN status = 'connected' THEN 'connecting' ELSE status END WHERE id = $1 AND status <> 'qr'`, [id]);
      } else if (s.status === 'closed') {
        await systemPool.query(`UPDATE wa_connections SET status = 'connecting' WHERE id = $1`, [id]);
        await this.event('closed', { code: s.code, willReconnect: s.willReconnect });
      } else if (s.status === 'logged_out') {
        await redis.del(qrKey(id));
        // Desvinculado pelo celular: fica parado até alguém pedir para conectar de novo (novo QR).
        await systemPool.query(`UPDATE wa_connections SET status = 'logged_out', desired_state = 'stopped', worker_id = NULL, lease_until = NULL WHERE id = $1`, [id]);
        await this.event('logged_out');
      } else if (s.status === 'error') {
        await systemPool.query(`UPDATE wa_connections SET status = 'error', last_error = $2 WHERE id = $1`, [id, s.error.slice(0, 500)]);
        await this.event('error', { error: s.error.slice(0, 500) });
      }
      this.lastStatus = s.status;
      const row = (await systemPool.query('SELECT id, name, phone, status, last_error FROM wa_connections WHERE id = $1', [id])).rows[0];
      if (row) await publishTenant(this.tenantId, 'whatsapp.status', { connectionId: id, status: row.status, phone: row.phone, lastError: row.last_error }, 'tenant');
    } catch (err) {
      this.log(`falha ao registrar status: ${(err as Error).message}`);
    }
  }

  private async waitOpen(ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    while (!this.driver.isOpen() && Date.now() < end) await new Promise(r => setTimeout(r, 300));
    return this.driver.isOpen();
  }

  private async processSend(job: Job<{ tenantId: string; messageId: string }>) {
    const { messageId } = job.data;
    const m = (await systemPool.query(
      `SELECT m.*, ct.phone, ct.lid, f.storage_key, f.mime AS media_mime, f.filename AS media_filename,
              q.wa_message_id AS q_wa_id, q.direction AS q_direction, q.body AS q_body
         FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN contacts ct ON ct.id = c.contact_id
         LEFT JOIN media_files f ON f.id = m.media_id LEFT JOIN messages q ON q.id = m.quoted_message_id
        WHERE m.id = $1 AND m.tenant_id = $2 AND m.connection_id = $3`, [messageId, this.tenantId, this.connectionId],
    )).rows[0];
    if (!m || !['queued', 'sending'].includes(m.status)) return;   // já enviada/cancelada: nada a fazer
    if (!(await this.waitOpen(30_000))) throw new Error('WhatsApp desconectado');

    // O id do WhatsApp é gravado ANTES de enviar: o "eco" da própria mensagem é reconhecido e não duplica.
    const waId: string = m.wa_message_id ?? this.driver.newMessageId();
    await systemPool.query(`UPDATE messages SET status = 'sending', wa_message_id = $2 WHERE id = $1 AND status IN ('queued','sending')`, [messageId, waId]);

    let media;
    if (m.media_id) {
      const buffer = await storage.get(this.tenantId, m.storage_key);
      if (!buffer) { await this.markFailed(messageId, 'Arquivo não encontrado'); return; }
      const kind = m.type === 'sticker' ? 'sticker' : kindForMime(m.media_mime);
      media = { kind, buffer, mime: m.media_mime, filename: m.media_filename ?? undefined } as const;
    }
    await this.driver.send({ phone: m.phone, lid: m.lid }, {
      text: (m.metadata?.sent_text as string | undefined) ?? m.body ?? undefined, media,
      quoted: m.q_wa_id ? { waMessageId: m.q_wa_id, fromMe: m.q_direction === 'out', text: m.q_body ?? '' } : undefined,
    }, waId);
    const r = await systemPool.query(`UPDATE messages SET status = 'sent', error = NULL WHERE id = $1 AND status IN ('queued','sending') RETURNING conversation_id`, [messageId]);
    if (r.rowCount) await publishTenant(this.tenantId, 'message.status', { id: messageId, conversationId: r.rows[0].conversation_id, status: 'sent', error: null });
  }

  /** "digitando" para o cliente ou assinatura da presença dele (melhor esforço). */
  private async processPresence(job: Job<{ tenantId: string; conversationId: string; action: 'composing' | 'paused' | 'subscribe' }>) {
    if (!this.driver.isOpen()) return;
    const c = (await systemPool.query(
      `SELECT ct.phone, ct.lid FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE c.id = $1 AND c.tenant_id = $2 AND c.connection_id = $3`,
      [job.data.conversationId, this.tenantId, this.connectionId],
    )).rows[0];
    if (!c) return;
    const to = { phone: c.phone, lid: c.lid };
    if (job.data.action === 'subscribe') await this.driver.subscribePresence(to).catch(() => {});
    else await this.driver.sendPresence(to, job.data.action).catch(() => {});
  }

  /** Cliente digitando: avisa no painel quem pode ver a conversa. */
  private async onPresence(who: { phone: string | null; lid: string | null }, state: PresenceState) {
    const conv = (await systemPool.query(
      `${CONVERSATION_SELECT} WHERE c.tenant_id = $1 AND c.connection_id = $2 AND c.status = 'open'
          AND ((ct.phone IS NOT NULL AND ct.phone = $3) OR (ct.lid IS NOT NULL AND ct.lid = $4)) LIMIT 1`,
      [this.tenantId, this.connectionId, who.phone, who.lid],
    )).rows[0];
    if (!conv) return;
    await publishTenant(this.tenantId, 'conversation.typing', { conversationId: conv.id, typing: state === 'composing' || state === 'recording', recording: state === 'recording' }, 'conversations', convMeta(conv));
  }

  /** Confirmação de leitura para o cliente (melhor esforço: não tenta de novo). */
  private async processRead(job: Job<{ tenantId: string; conversationId: string; waMessageIds: string[] }>) {
    if (!this.driver.isOpen()) return;
    const c = (await systemPool.query(
      `SELECT ct.phone, ct.lid FROM conversations c JOIN contacts ct ON ct.id = c.contact_id WHERE c.id = $1 AND c.tenant_id = $2`,
      [job.data.conversationId, this.tenantId],
    )).rows[0];
    if (c) await this.driver.markRead({ phone: c.phone, lid: c.lid }, job.data.waMessageIds).catch(() => {});
  }

  /** Foto de perfil do contato novo (se a pessoa permitir), guardada no armazenamento da empresa. */
  private async fetchAvatar(contactId: string) {
    try {
      const c = (await systemPool.query('SELECT phone, lid FROM contacts WHERE id = $1 AND tenant_id = $2', [contactId, this.tenantId])).rows[0];
      if (!c) return;
      const url = await this.driver.profilePictureUrl({ phone: c.phone, lid: c.lid });
      let mediaId: string | null = null;
      if (url && url.startsWith('https://')) {
        const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        const type = res.headers.get('content-type') ?? 'image/jpeg';
        const buf = Buffer.from(await res.arrayBuffer());
        if (res.ok && type.startsWith('image/') && buf.length < 2 * 1024 * 1024) {
          mediaId = await withSystem(db => saveMedia(db, this.tenantId, buf, type, 'avatar', 'inbound'));
        }
      }
      await systemPool.query('UPDATE contacts SET avatar_media_id = COALESCE($2, avatar_media_id), avatar_checked_at = now() WHERE id = $1', [contactId, mediaId]);
    } catch (err) {
      this.log(`foto de perfil: ${(err as Error).message}`);
    }
  }

  private async markFailed(messageId: string, error: string) {
    const r = await systemPool.query(
      `UPDATE messages SET status = 'failed', error = $2 WHERE id = $1 AND status IN ('queued','sending') RETURNING conversation_id`,
      [messageId, error.slice(0, 300)],
    );
    if (r.rowCount) await publishTenant(this.tenantId, 'message.status', { id: messageId, conversationId: r.rows[0].conversation_id, status: 'failed', error });
  }
}

/**
 * Gerencia as sessões deste processo. Cada número é "alugado" (lease) por um
 * worker de cada vez: com vários workers, nenhum número roda em dois lugares
 * (o que faria o WhatsApp derrubar a sessão). Se um worker morre, outro assume
 * quando o aluguel expira.
 */
export class WaManager {
  private sessions = new Map<string, Session>();
  get sessionCount(): number { return this.sessions.size; }
  private timer: NodeJS.Timeout | null = null;
  private sub: Redis | null = null;
  private ticking = false;
  private again = false;

  constructor(readonly workerId: string, private opts: { factory?: DriverFactory; capacity?: number; log?: (m: string) => void } = {}) {}

  private log = (m: string) => (this.opts.log ?? console.log)(`[wa ${this.workerId}] ${m}`);

  async start() {
    this.sub = new Redis(config.redisUrl);
    await this.sub.subscribe('wa:cmd');
    this.sub.on('message', () => void this.tick());
    await this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  /** Um ciclo: renova aluguéis, aplica pedidos (parar/sair), assume números livres. */
  async tick(): Promise<void> {
    if (this.ticking) { this.again = true; return; }
    this.ticking = true;
    try {
      do {
        this.again = false;
        await this.cycle();
      } while (this.again);
    } catch (err) {
      this.log(`erro no ciclo: ${(err as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  private async cycle() {
    const owned = [...this.sessions.keys()];
    if (owned.length) {
      const renewed = (await systemPool.query(
        `UPDATE wa_connections SET lease_until = now() + make_interval(secs => $3)
          WHERE id = ANY($1) AND worker_id = $2 RETURNING id, desired_state`, [owned, this.workerId, LEASE_SEC],
      )).rows as { id: string; desired_state: string }[];
      const still = new Set(renewed.map(r => r.id));
      for (const id of owned) if (!still.has(id)) await this.drop(id, 'stop', 'aluguel perdido ou conexão excluída');
      for (const r of renewed) {
        if (r.desired_state === 'stopped') await this.release(r.id, 'stop');
        else if (r.desired_state === 'logout') await this.release(r.id, 'logout');
      }
    }

    // Pedido de "sair" para número que não está rodando em lugar nenhum: só apaga a sessão.
    const orphanLogouts = (await systemPool.query(
      `UPDATE wa_connections SET desired_state = 'stopped', status = 'logged_out'
        WHERE desired_state = 'logout' AND (lease_until IS NULL OR lease_until < now()) RETURNING id, tenant_id`,
    )).rows;
    for (const r of orphanLogouts) {
      await clearDbAuthState(r.id);
      await redis.del(qrKey(r.id));
      await publishTenant(r.tenant_id, 'whatsapp.status', { connectionId: r.id, status: 'logged_out' }, 'tenant');
    }

    const free = (this.opts.capacity ?? config.waWorkerCapacity) - this.sessions.size;
    if (free <= 0) return;
    const claimed = (await systemPool.query(
      `UPDATE wa_connections SET worker_id = $1, lease_until = now() + make_interval(secs => $3), status = 'connecting', last_error = NULL
        WHERE id IN (
          SELECT w.id FROM wa_connections w JOIN tenants t ON t.id = w.tenant_id
            LEFT JOIN subscriptions s ON s.tenant_id = t.id
           WHERE w.desired_state = 'connected' AND (w.lease_until IS NULL OR w.lease_until < now())
             AND t.status = 'active' AND t.deleted_at IS NULL AND s.status NOT IN ('suspended','cancelled')
           ORDER BY w.updated_at LIMIT $2 FOR UPDATE OF w SKIP LOCKED)
        RETURNING id, tenant_id`, [this.workerId, free, LEASE_SEC],
    )).rows as { id: string; tenant_id: string }[];
    for (const c of claimed) {
      const s = new Session(c.id, c.tenant_id, this.opts.factory ?? defaultDriverFactory, this.log);
      this.sessions.set(c.id, s);
      this.log(`assumiu ${c.id}`);
      s.start().catch(async err => {
        this.log(`falha ao iniciar ${c.id}: ${(err as Error).message}`);
        await systemPool.query(`UPDATE wa_connections SET status = 'error', last_error = $2 WHERE id = $1`, [c.id, (err as Error).message.slice(0, 500)]);
        await this.drop(c.id, 'stop', 'falha ao iniciar');
        await systemPool.query(`UPDATE wa_connections SET worker_id = NULL, lease_until = now() + interval '30 seconds' WHERE id = $1 AND worker_id = $2`, [c.id, this.workerId]);
      });
    }

    // Empresa suspensa/cancelada: os números dela param.
    if (this.sessions.size) {
      const blocked = (await systemPool.query(
        `SELECT w.id FROM wa_connections w JOIN tenants t ON t.id = w.tenant_id LEFT JOIN subscriptions s ON s.tenant_id = t.id
          WHERE w.id = ANY($1) AND (t.status <> 'active' OR t.deleted_at IS NOT NULL OR s.status IN ('suspended','cancelled'))`,
        [[...this.sessions.keys()]],
      )).rows;
      for (const b of blocked) await this.release(b.id, 'stop', 'disconnected');
    }
  }

  private async drop(id: string, mode: 'stop' | 'logout', reason: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    await s.stop(mode).catch(() => {});
    this.log(`soltou ${id} (${reason})`);
  }

  /** Para a sessão e devolve o número (sem dono). */
  private async release(id: string, mode: 'stop' | 'logout', status = mode === 'logout' ? 'logged_out' : 'disconnected') {
    const s = this.sessions.get(id);
    await this.drop(id, mode, mode === 'logout' ? 'saída pedida' : 'parada pedida');
    await redis.del(qrKey(id));
    const r = await systemPool.query(
      `UPDATE wa_connections SET worker_id = NULL, lease_until = NULL, status = $3,
              desired_state = CASE WHEN desired_state = 'logout' THEN 'stopped' ELSE desired_state END
        WHERE id = $1 AND (worker_id = $2 OR worker_id IS NULL) RETURNING tenant_id`, [id, this.workerId, status],
    );
    const tenantId = r.rows[0]?.tenant_id ?? s?.tenantId;
    if (tenantId) {
      await systemPool.query('INSERT INTO wa_events (tenant_id, connection_id, type) VALUES ($1,$2,$3)', [tenantId, id, mode === 'logout' ? 'logged_out' : 'stopped']);
      await publishTenant(tenantId, 'whatsapp.status', { connectionId: id, status }, 'tenant');
    }
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.sub?.disconnect();
    const ids = [...this.sessions.keys()];
    for (const id of ids) await this.drop(id, 'stop', 'worker encerrando');
    if (ids.length) {
      // Devolve na hora para outro worker assumir sem esperar o aluguel vencer.
      await systemPool.query(`UPDATE wa_connections SET worker_id = NULL, lease_until = NULL WHERE id = ANY($1) AND worker_id = $2`, [ids, this.workerId]);
    }
  }

  ownedCount() { return this.sessions.size; }
}

export { publishMessage };
