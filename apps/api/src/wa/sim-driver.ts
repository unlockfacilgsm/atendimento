import { randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import { config } from '../config.js';
import { redis } from '../lib/redis.js';
import { clearDbAuthState, useDbAuthState } from './auth-state.js';
import type { DriverContext, InboundMessage, MediaKind, OutboundContent, ReceiptStatus, WaDriver } from './driver.js';

// Simulador de WhatsApp para testes e desenvolvimento. Nada sai para o WhatsApp.
// Comandos chegam pelo Redis (canal wa:sim:<conexão>), publicados pela rota de
// desenvolvimento /api/dev/wa/... ou pelos testes. Envios saem em wa:sim-out:<conexão>.

export type SimCommand =
  | { type: 'scan'; phone?: string }
  | { type: 'drop' }                                         // derruba a conexão (como um código 428)
  | { type: 'logout_from_phone' }
  | { type: 'receipt'; waMessageId: string; status: ReceiptStatus }
  | { type: 'presence'; phone?: string; lid?: string; state: 'composing' | 'recording' | 'paused' }
  | { type: 'inbound'; phone?: string; lid?: string; pushName?: string; text?: string; waMessageId?: string; fromMe?: boolean;
      media?: { kind: MediaKind; mime: string; filename?: string; base64: string }; quotedWaId?: string; late?: boolean };

const drivers = new Map<string, SimDriver>();
let sub: Redis | null = null;

function ensureSubscriber() {
  if (sub) return;
  sub = new Redis(config.redisUrl);
  void sub.psubscribe('wa:sim:*');
  sub.on('pmessage', (_p, channel, raw) => {
    const d = drivers.get(channel.slice('wa:sim:'.length));
    if (!d) return;
    try { void d.command(JSON.parse(raw) as SimCommand); } catch { /* comando inválido */ }
  });
}

export async function closeSimSubscriber(): Promise<void> {
  if (sub) { sub.disconnect(); sub = null; }
}

export class SimDriver implements WaDriver {
  private open = false;
  constructor(private ctx: DriverContext) {}

  isOpen() { return this.open; }
  newMessageId() { return `SIM${randomBytes(8).toString('hex').toUpperCase()}`; }

  async start(): Promise<void> {
    ensureSubscriber();
    drivers.set(this.ctx.connectionId, this);
    this.ctx.handlers.onStatus({ status: 'connecting' });
    const { state } = await useDbAuthState(this.ctx.connectionId, this.ctx.tenantId);
    if (state.creds.me?.id) {
      this.open = true;
      this.ctx.handlers.onStatus({ status: 'connected', phone: state.creds.me.id.split(':')[0] });
    } else {
      this.ctx.handlers.onStatus({ status: 'qr', qr: `SIMULADOR-${this.ctx.connectionId}-${Date.now()}` });
    }
  }

  async command(c: SimCommand): Promise<void> {
    const h = this.ctx.handlers;
    if (c.type === 'scan') {
      const { state, saveCreds } = await useDbAuthState(this.ctx.connectionId, this.ctx.tenantId);
      const phone = c.phone ?? '5511900000000';
      state.creds.me = { id: `${phone}:1@s.whatsapp.net`, name: 'Simulador' };
      state.creds.registered = true;
      await saveCreds();
      this.open = true;
      h.onStatus({ status: 'connected', phone });
    } else if (c.type === 'drop') {
      this.open = false;
      h.onStatus({ status: 'closed', code: 428, willReconnect: true });
      setTimeout(() => { this.open = true; h.onStatus({ status: 'connected', phone: null }); }, 300);
    } else if (c.type === 'logout_from_phone') {
      this.open = false;
      await clearDbAuthState(this.ctx.connectionId);
      h.onStatus({ status: 'logged_out' });
    } else if (c.type === 'receipt') {
      await h.onReceipt(c.waMessageId, c.status);
    } else if (c.type === 'presence') {
      await h.onPresence?.({ phone: c.phone ?? null, lid: c.lid ?? null }, c.state);
    } else if (c.type === 'inbound') {
      const buffer = c.media ? Buffer.from(c.media.base64, 'base64') : null;
      const msg: InboundMessage = {
        waMessageId: c.waMessageId ?? this.newMessageId(),
        phone: c.phone ?? null, lid: c.lid ?? null, fromMe: !!c.fromMe, timestamp: new Date(), pushName: c.pushName,
        type: c.media ? c.media.kind : 'text', text: c.text,
        media: c.media && buffer ? { kind: c.media.kind, mime: c.media.mime, filename: c.media.filename, size: buffer.length, download: async () => buffer } : undefined,
        quotedWaId: c.quotedWaId, late: !!c.late,
      };
      await h.onMessage(msg);
    }
  }

  async send(to: { phone: string | null; lid: string | null }, content: OutboundContent, waMessageId: string): Promise<void> {
    if (!this.open) throw new Error('WhatsApp desconectado');
    await redis.publish(`wa:sim-out:${this.ctx.connectionId}`, JSON.stringify({
      to, waMessageId, text: content.text, media: content.media ? { kind: content.media.kind, mime: content.media.mime, size: content.media.buffer.length } : undefined,
      quoted: content.quoted?.waMessageId,
    }));
    // Confirmações como no WhatsApp real: entregue e depois lida.
    setTimeout(() => { void this.ctx.handlers.onReceipt(waMessageId, 'delivered'); }, 150);
    setTimeout(() => { void this.ctx.handlers.onReceipt(waMessageId, 'read'); }, 400);
  }

  async profilePictureUrl(): Promise<string | null> { return null; }

  async sendPresence(to: { phone: string | null; lid: string | null }, state: 'composing' | 'paused'): Promise<void> {
    if (!this.open) return;
    await redis.publish(`wa:sim-out:${this.ctx.connectionId}`, JSON.stringify({ to, presence: state }));
  }

  async subscribePresence(to: { phone: string | null; lid: string | null }): Promise<void> {
    if (!this.open) return;
    await redis.publish(`wa:sim-out:${this.ctx.connectionId}`, JSON.stringify({ to, presenceSubscribe: true }));
  }

  async markRead(to: { phone: string | null; lid: string | null }, waMessageIds: string[]): Promise<void> {
    await redis.publish(`wa:sim-out:${this.ctx.connectionId}`, JSON.stringify({ to, read: waMessageIds }));
  }

  async stop(): Promise<void> {
    this.open = false;
    drivers.delete(this.ctx.connectionId);
  }

  async logout(): Promise<void> {
    await this.stop();
    await clearDbAuthState(this.ctx.connectionId);
  }
}
