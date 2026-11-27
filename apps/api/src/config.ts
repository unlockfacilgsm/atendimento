import { z } from 'zod';

const env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3200),
  WEB_ORIGIN: z.string().default('http://localhost:5190'),
  DATABASE_URL_OWNER: z.string().min(1),
  DATABASE_URL_APP: z.string().min(1),
  DATABASE_URL_SYSTEM: z.string().min(1),
  REDIS_URL: z.string().default('redis://localhost:6381'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET precisa de pelo menos 32 caracteres'),
  ENCRYPTION_KEY: z.string().refine(v => Buffer.from(v, 'base64').length === 32, 'ENCRYPTION_KEY precisa ser 32 bytes em base64'),
  STORAGE_DIR: z.string().default('.data/storage'),
  PLATFORM_REQUIRE_TOTP: z.enum(['0', '1']).default('0'),
  // baileys = WhatsApp de verdade; simulator = testes/desenvolvimento (nada sai para o WhatsApp).
  WA_DRIVER: z.enum(['baileys', 'simulator']).default('baileys'),
  WA_WORKER_CAPACITY: z.coerce.number().int().min(1).max(500).default(50),
  // IA: endereços de rede interna (ex.: Ollama no mesmo servidor) só com liberação explícita.
  AI_ALLOW_PRIVATE_URLS: z.enum(['0', '1']).default('0'),
  // E-mail (Resend). Sem chave, fora de produção, os e-mails vão para o log / caixa de saída de dev.
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().optional(),
  APP_URL: z.string().url().optional(),
  APP_NAME: z.string().trim().min(2).max(60).default('Central de Atendimento'),
  EMAIL_DRIVER: z.enum(['resend', 'log']).optional(),
  // Código por e-mail depois da senha (1 = ligado). Nos testes automáticos antigos fica desligado.
  AUTH_LOGIN_EMAIL_CODE: z.enum(['0', '1']).optional(),
  TRUSTED_DEVICE_DAYS: z.coerce.number().int().min(0).max(90).default(30),
});

const parsed = env.safeParse(process.env);
if (!parsed.success) {
  console.error('Configuração inválida:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}
const e = parsed.data;

const emailDriver = e.EMAIL_DRIVER ?? (e.RESEND_API_KEY ? 'resend' : 'log');

export const config = {
  env: e.NODE_ENV,
  isProd: e.NODE_ENV === 'production',
  isTest: e.NODE_ENV === 'test',
  port: e.PORT,
  webOrigin: e.WEB_ORIGIN.split(',').map(s => s.trim()),
  db: { owner: e.DATABASE_URL_OWNER, app: e.DATABASE_URL_APP, system: e.DATABASE_URL_SYSTEM, schema: 'app' },
  redisUrl: e.REDIS_URL,
  jwtSecret: new TextEncoder().encode(e.JWT_SECRET),
  encryptionKey: Buffer.from(e.ENCRYPTION_KEY, 'base64'),
  storageDir: e.STORAGE_DIR,
  platformRequireTotp: e.PLATFORM_REQUIRE_TOTP === '1',
  waDriver: e.WA_DRIVER,
  waWorkerCapacity: e.WA_WORKER_CAPACITY,
  // Provedor "Teste" (respostas simuladas, sem IA real) só existe fora de produção.
  aiMockAllowed: e.NODE_ENV !== 'production',
  aiAllowPrivateUrls: e.AI_ALLOW_PRIVATE_URLS === '1' || e.NODE_ENV !== 'production',
  aiTimeoutMs: 45_000,
  // Mídia: limite de envio/recebimento (o WhatsApp aceita até ~16 MB para fotos/vídeos).
  maxMediaBytes: 16 * 1024 * 1024,
  mediaUrlTtlSec: 6 * 3600,
  accessTokenTtlSec: 15 * 60,
  refreshTtlDays: 30,
  // Bloqueio por tentativas de login erradas.
  maxFailedLogins: 8,
  lockMinutes: 15,
  // Inadimplência: dias após o vencimento até "em atraso" e até suspender.
  graceDaysPastDue: 3,
  graceDaysSuspend: 15,
  // Exclusão de empresa: dados ficam retidos por este período antes de apagar.
  retentionDays: 30,
  email: {
    driver: emailDriver as 'resend' | 'log',
    resendKey: e.RESEND_API_KEY ?? '',
    from: e.RESEND_FROM_EMAIL ?? '',
  },
  appUrl: (e.APP_URL ?? e.WEB_ORIGIN.split(',')[0]!.trim()).replace(/\/$/, ''),
  appName: e.APP_NAME,
  trustedDeviceDays: e.TRUSTED_DEVICE_DAYS,
  // Códigos por e-mail: validade, tentativas e limites de envio.
  codes: { ttlMin: 10, maxAttempts: 5, resendCooldownSec: 60, perEmailHour: 6, perIpHour: 30, accountFailHour: 15 } as { ttlMin: number; maxAttempts: number; resendCooldownSec: number; perEmailHour: number; perIpHour: number; accountFailHour: number },
  // F-11: bloqueio por e-mail+IP (rápido) e por conta inteira (bem mais alto, contra ataque distribuído).
  lockPerIpFails: 8,
  lockAccountFails: 40,
  inviteTtlDays: 7,
} as const;

// Nos testes automáticos todas as requisições vêm do mesmo IP (127.0.0.1).
if (e.NODE_ENV === 'test') config.codes.perIpHour = 100_000;

// Ajustável em tempo de execução só pelos testes automáticos.
export const authFlags = { loginEmailCode: e.AUTH_LOGIN_EMAIL_CODE ? e.AUTH_LOGIN_EMAIL_CODE === '1' : e.NODE_ENV !== 'test' };

if (config.isProd && (config.email.driver !== 'resend' || !config.email.resendKey || !config.email.from)) {
  console.error('Em produção é obrigatório configurar RESEND_API_KEY e RESEND_FROM_EMAIL (e-mails de verificação e recuperação).');
  process.exit(1);
}
if (config.isProd && !e.APP_URL) {
  console.error('Em produção é obrigatório configurar APP_URL (endereço público do painel, usado nos links dos e-mails).');
  process.exit(1);
}
if (config.isProd && config.waDriver === 'simulator') {
  console.error('WA_DRIVER=simulator não é permitido em produção.');
  process.exit(1);
}
