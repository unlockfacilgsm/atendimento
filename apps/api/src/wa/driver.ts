// Contrato entre o gerenciador de sessões e a tecnologia de conexão.
// Hoje: Baileys (WhatsApp real) e simulador (testes). O resto do sistema não
// conhece o Baileys, só este contrato.

export type MediaKind = 'image' | 'video' | 'audio' | 'document' | 'sticker';
export type MessageType = MediaKind | 'text' | 'location' | 'contact' | 'unsupported';
export type ReceiptStatus = 'sent' | 'delivered' | 'read' | 'failed';

export interface InboundMedia {
  kind: MediaKind;
  mime: string;
  filename?: string;
  size?: number;
  /** Baixa o arquivo sob demanda (só depois de confirmar que a mensagem é nova). */
  download: () => Promise<Buffer>;
}

export interface InboundMessage {
  waMessageId: string;
  phone: string | null;     // só dígitos, quando conhecido
  lid: string | null;       // identificador LID do WhatsApp, quando é o caso
  fromMe: boolean;          // enviada pelo próprio número (celular / WhatsApp Web)
  timestamp: Date;
  pushName?: string;
  type: MessageType;
  text?: string;
  media?: InboundMedia;
  quotedWaId?: string;
  quotedPreview?: string;
  /** Chegou atrasada (conexão estava caída): não disparar automações velhas. */
  late: boolean;
  /** Gerada por automação do próprio aparelho (ex.: IA do WhatsApp Business). */
  automated?: boolean;
}

export interface OutboundContent {
  text?: string;
  media?: { kind: MediaKind; buffer: Buffer; mime: string; filename?: string };
  quoted?: { waMessageId: string; fromMe: boolean; text: string };
}

export type DriverStatus =
  | { status: 'connecting' }
  | { status: 'qr'; qr: string }
  | { status: 'connected'; phone: string | null }
  | { status: 'closed'; code?: number; willReconnect: boolean }
  | { status: 'logged_out' }
  | { status: 'error'; error: string };

export interface DriverHandlers {
  onStatus: (s: DriverStatus) => void;
  onMessage: (m: InboundMessage) => Promise<void>;
  onReceipt: (waMessageId: string, status: ReceiptStatus) => Promise<void>;
  /** Cliente digitando / gravando áudio / parou (só chega de quem foi "assinado" com subscribePresence). */
  onPresence?: (who: { phone: string | null; lid: string | null }, state: PresenceState) => Promise<void>;
}

export type PresenceState = 'composing' | 'recording' | 'paused' | 'available' | 'unavailable';

export interface WaDriver {
  start(): Promise<void>;
  /** Encerra a conexão mantendo a sessão (volta sem QR). */
  stop(): Promise<void>;
  /** Desvincula o aparelho no WhatsApp (precisa de QR para voltar). */
  logout(): Promise<void>;
  isOpen(): boolean;
  newMessageId(): string;
  send(to: { phone: string | null; lid: string | null }, content: OutboundContent, waMessageId: string): Promise<void>;
  profilePictureUrl(to: { phone: string | null; lid: string | null }): Promise<string | null>;
  /** Avisa o cliente que as mensagens foram lidas (tiques azuis do lado dele). */
  markRead(to: { phone: string | null; lid: string | null }, waMessageIds: string[]): Promise<void>;
  /** "digitando…" do lado do cliente enquanto o atendente escreve. */
  sendPresence(to: { phone: string | null; lid: string | null }, state: 'composing' | 'paused'): Promise<void>;
  /** Pede ao WhatsApp para avisar quando este contato estiver digitando. */
  subscribePresence(to: { phone: string | null; lid: string | null }): Promise<void>;
}

/** Converte um JID do WhatsApp em telefone/LID (null para grupos e outros). */
export function fromJid(jid: string): { phone: string | null; lid: string | null } | null {
  const [user, server] = jid.split('@');
  const id = user?.split(':')[0];
  if (!id || !server) return null;
  if (server === 's.whatsapp.net') return { phone: id, lid: null };
  if (server === 'lid') return { phone: null, lid: id };
  return null;
}

export interface DriverContext {
  connectionId: string;
  tenantId: string;
  handlers: DriverHandlers;
  log: (msg: string) => void;
}

export function jidFor(to: { phone: string | null; lid: string | null }): string {
  if (to.phone) return `${to.phone}@s.whatsapp.net`;
  if (to.lid) return `${to.lid}@lid`;
  throw new Error('Contato sem identificador do WhatsApp');
}
