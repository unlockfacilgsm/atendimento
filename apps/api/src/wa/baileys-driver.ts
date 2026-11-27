import makeWASocket, {
  DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion, generateMessageIDV2, makeCacheableSignalKeyStore,
  normalizeMessageContent, type WAMessage, type WASocket, type proto,
} from '@whiskeysockets/baileys';
import type { Boom } from '@hapi/boom';
import { config } from '../config.js';
import { clearDbAuthState, useDbAuthState } from './auth-state.js';
import { jidFor, type DriverContext, type InboundMessage, type MediaKind, type OutboundContent, type ReceiptStatus, type WaDriver, fromJid, type PresenceState } from './driver.js';

// Logger mudo no formato que o Baileys espera (os logs dele são muito verbosos).
const silent: any = { level: 'silent', child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };

const RECEIPT: Record<number, ReceiptStatus> = { 0: 'failed', 2: 'sent', 3: 'delivered', 4: 'read', 5: 'read' };
const LATE_WINDOW_MS = 30 * 60_000;   // mensagens que chegaram com a conexão caída: só até 30 min
const OWN_ECHO_WINDOW_MS = 5 * 60_000;

function textOf(m: proto.IMessage | null | undefined): string {
  if (!m) return '';
  return m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || m.documentMessage?.caption || '';
}

function preview(m: proto.IMessage | null | undefined): string {
  const c = normalizeMessageContent(m);
  if (!c) return '';
  const t = textOf(c);
  if (t) return t;
  if (c.imageMessage) return '📷 Foto';
  if (c.videoMessage) return '🎬 Vídeo';
  if (c.audioMessage) return '🎤 Áudio';
  if (c.documentMessage) return `📄 ${c.documentMessage.fileName || 'Documento'}`;
  if (c.stickerMessage) return 'Figurinha';
  return '';
}

/**
 * Driver Baileys — mesma biblioteca e versão (7.0.0-rc14) da integração auditada.
 * Uma instância = um número de WhatsApp de uma empresa.
 */
export class BaileysDriver implements WaDriver {
  private sock: WASocket | null = null;
  private open = false;
  private generation = 0;
  private stopped = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private failures = 0;

  constructor(private ctx: DriverContext) {}

  isOpen() { return this.open && !!this.sock; }

  newMessageId() { return generateMessageIDV2(this.sock?.user?.id); }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const gen = ++this.generation;
    const { handlers, connectionId, tenantId, log } = this.ctx;
    handlers.onStatus({ status: 'connecting' });
    const { state, saveCreds } = await useDbAuthState(connectionId, tenantId);
    let version: [number, number, number] | undefined;
    try { version = (await fetchLatestBaileysVersion()).version; } catch { /* usa a versão embutida */ }

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, silent) },
      logger: silent,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      // Grupos, status e canais ficam fora do atendimento.
      shouldIgnoreJid: (jid: string) => jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter'),
      retryRequestDelayMs: 250,
      keepAliveIntervalMs: 20_000,
      connectTimeoutMs: 60_000,
    });
    this.sock = sock;
    sock.ev.on('creds.update', () => { void saveCreds().catch(err => log(`falha ao salvar sessão: ${(err as Error).message}`)); });

    sock.ev.on('connection.update', update => {
      if (gen !== this.generation) return;
      const { connection, lastDisconnect, qr } = update;
      if (qr) handlers.onStatus({ status: 'qr', qr });
      if (connection === 'open') {
        this.open = true;
        this.failures = 0;
        const phone = sock.user?.id?.split(':')[0]?.split('@')[0] ?? null;
        handlers.onStatus({ status: 'connected', phone });
      }
      if (connection === 'close') {
        this.open = false;
        const code = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        if (code === DisconnectReason.loggedOut) {
          // Desvinculado pelo celular: a sessão não vale mais.
          this.sock = null;
          void clearDbAuthState(connectionId).finally(() => handlers.onStatus({ status: 'logged_out' }));
          return;
        }
        const willReconnect = !this.stopped;
        handlers.onStatus({ status: 'closed', code, willReconnect });
        if (willReconnect) this.scheduleReconnect(code === DisconnectReason.restartRequired ? 0 : 1500);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const msg of messages) {
        try {
          const parsed = await this.parse(sock, msg, type !== 'notify');
          if (parsed) await handlers.onMessage(parsed);
        } catch (err) {
          log(`erro ao processar mensagem: ${(err as Error).message}`);
        }
      }
    });

    sock.ev.on('presence.update', async ({ id, presences }) => {
      const who = fromJid(id);
      if (!who || !handlers.onPresence) return;
      for (const p of Object.values(presences ?? {})) {
        const st = p?.lastKnownPresence;
        if (st) await handlers.onPresence(who, st as PresenceState).catch(() => {});
      }
    });

    sock.ev.on('messages.update', async updates => {
      for (const { key, update } of updates) {
        if (!key.fromMe || !key.id || update.status == null) continue;
        const st = RECEIPT[update.status as number];
        if (st) await handlers.onReceipt(key.id, st).catch(() => {});
      }
    });
  }

  private scheduleReconnect(baseMs: number) {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    // Quedas curtas são normais (código 428): volta rápido. Falhas seguidas: espera crescente.
    const delay = Math.min(60_000, baseMs + this.failures * 5_000);
    this.failures++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect().catch(err => {
        this.ctx.handlers.onStatus({ status: 'error', error: (err as Error).message });
        this.scheduleReconnect(10_000);
      });
    }, delay);
  }

  private async parse(sock: WASocket, msg: WAMessage, isAppend: boolean): Promise<InboundMessage | null> {
    const jid = msg.key.remoteJid;
    if (!msg.message || !jid || !(jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid'))) return null;
    const content = normalizeMessageContent(msg.message);
    if (!content || content.protocolMessage || content.reactionMessage) return null;
    const ts = Number(msg.messageTimestamp) * 1000 || Date.now();
    const fromMe = !!msg.key.fromMe;
    if (fromMe && Date.now() - ts > OWN_ECHO_WINDOW_MS) return null;
    if (isAppend && Date.now() - ts > LATE_WINDOW_MS) return null;

    // Telefone: direto do JID ou, quando o WhatsApp manda LID, pelo número alternativo.
    let phone: string | null = null;
    let lid: string | null = null;
    if (jid.endsWith('@s.whatsapp.net')) phone = jid.split('@')[0];
    else {
      lid = jid.split('@')[0];
      const alt = (msg.key as any).remoteJidAlt ?? (msg.key as any).senderPn;
      if (alt && String(alt).endsWith('@s.whatsapp.net')) phone = String(alt).split('@')[0];
    }

    let type: InboundMessage['type'] = 'text';
    let media: InboundMessage['media'];
    let ctxInfo: proto.IContextInfo | null | undefined = content.extendedTextMessage?.contextInfo;
    const pick = (kind: MediaKind, m: any) => {
      type = kind;
      ctxInfo = m.contextInfo;
      media = {
        kind, mime: m.mimetype || 'application/octet-stream', filename: m.fileName || undefined, size: Number(m.fileLength) || undefined,
        download: async () => (await downloadMediaMessage(msg, 'buffer', {}, { logger: silent, reuploadRequest: sock.updateMediaMessage })) as Buffer,
      };
    };
    if (content.imageMessage) pick('image', content.imageMessage);
    else if (content.videoMessage) pick('video', content.videoMessage);
    else if (content.audioMessage) pick('audio', content.audioMessage);
    else if (content.documentMessage) pick('document', content.documentMessage);
    else if (content.stickerMessage) pick('sticker', content.stickerMessage);
    else if (content.locationMessage) type = 'location';
    else if (content.contactMessage || content.contactsArrayMessage) type = 'contact';

    let text = textOf(content) || undefined;
    if (type === 'location') {
      const l = content.locationMessage!;
      text = `📍 ${l.name || 'Localização'} https://maps.google.com/?q=${l.degreesLatitude},${l.degreesLongitude}`;
    } else if (type === 'contact') {
      text = `👤 ${content.contactMessage?.displayName ?? 'Contato compartilhado'}`;
    } else if (type === 'text' && !text) {
      type = 'unsupported';
      text = 'Mensagem de um tipo que a plataforma ainda não exibe';
    }

    const id = msg.key.id ?? `bail-${ts}`;
    return {
      waMessageId: id, phone, lid, fromMe, timestamp: new Date(ts), pushName: fromMe ? undefined : msg.pushName ?? undefined,
      type, text, media, quotedWaId: ctxInfo?.stanzaId ?? undefined,
      quotedPreview: ctxInfo?.quotedMessage ? preview(ctxInfo.quotedMessage) : undefined,
      late: isAppend,
      // IA/automação do próprio WhatsApp Business: ids curtos começando com "CE" (observado em produção).
      automated: fromMe && /^CE[0-9A-F]{18}$/.test(id),
    };
  }

  async send(to: { phone: string | null; lid: string | null }, content: OutboundContent, waMessageId: string): Promise<void> {
    if (!this.sock || !this.open) throw new Error('WhatsApp desconectado');
    const jid = jidFor(to);
    let payload: any;
    const m = content.media;
    if (m) {
      const caption = content.text || undefined;
      if (m.kind === 'image') payload = { image: m.buffer, caption, mimetype: m.mime };
      else if (m.kind === 'video') payload = { video: m.buffer, caption, mimetype: m.mime };
      else if (m.kind === 'audio') payload = { audio: m.buffer, mimetype: m.mime, ptt: /ogg|opus/.test(m.mime) };
      else if (m.kind === 'sticker') payload = { sticker: m.buffer };
      else payload = { document: m.buffer, mimetype: m.mime, fileName: m.filename || 'arquivo', caption };
    } else {
      payload = { text: content.text ?? '' };
    }
    const options: any = { messageId: waMessageId };
    if (content.quoted) {
      options.quoted = { key: { remoteJid: jid, fromMe: content.quoted.fromMe, id: content.quoted.waMessageId }, message: { conversation: content.quoted.text } };
    }
    await this.sock.sendMessage(jid, payload, options);
  }

  async profilePictureUrl(to: { phone: string | null; lid: string | null }): Promise<string | null> {
    if (!this.sock || !this.open) return null;
    try { return (await this.sock.profilePictureUrl(jidFor(to), 'preview', 8000)) ?? null; } catch { return null; }
  }

  async sendPresence(to: { phone: string | null; lid: string | null }, state: 'composing' | 'paused'): Promise<void> {
    if (!this.sock || !this.isOpen()) return;
    await this.sock.sendPresenceUpdate(state, jidFor(to));
  }

  async subscribePresence(to: { phone: string | null; lid: string | null }): Promise<void> {
    if (!this.sock || !this.isOpen()) return;
    await this.sock.presenceSubscribe(jidFor(to));
  }

  async markRead(to: { phone: string | null; lid: string | null }, waMessageIds: string[]): Promise<void> {
    if (!this.sock || !this.open || !waMessageIds.length) return;
    const remoteJid = jidFor(to);
    await this.sock.readMessages(waMessageIds.map(id => ({ remoteJid, id, fromMe: false })));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.generation++;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.open = false;
    try { this.sock?.end(undefined); } catch { /* */ }
    this.sock = null;
  }

  async logout(): Promise<void> {
    this.stopped = true;
    this.generation++;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    try { await this.sock?.logout(); } catch { /* sem conexão: só apaga a sessão local */ }
    try { this.sock?.end(undefined); } catch { /* */ }
    this.sock = null;
    this.open = false;
    await clearDbAuthState(this.ctx.connectionId);
  }
}

export const isRealDriver = () => config.waDriver === 'baileys';
