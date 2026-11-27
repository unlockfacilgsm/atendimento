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
});

const parsed = env.safeParse(process.env);
if (!parsed.success) {
  console.error('Configuração inválida:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}
const e = parsed.data;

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
} as const;

if (config.isProd && config.waDriver === 'simulator') {
  console.error('WA_DRIVER=simulator não é permitido em produção.');
  process.exit(1);
}
