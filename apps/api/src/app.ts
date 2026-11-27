import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import multipart from '@fastify/multipart';
import { config } from './config.js';
import { redis } from './lib/redis.js';
import { AppError } from './lib/errors.js';
import { appPool } from './db/pool.js';
import { authEmailRoutes } from './routes/auth-email.js';
import { inviteRoutes } from './routes/invites.js';
import { authRoutes } from './routes/auth.js';
import { teamRoutes } from './routes/team.js';
import { tenantAdminRoutes } from './routes/tenant-admin.js';
import { platformRoutes } from './routes/platform.js';
import { whatsappRoutes } from './routes/whatsapp.js';
import { conversationRoutes } from './routes/conversations.js';
import { quickReplyRoutes } from './routes/quick-replies.js';
import { departmentRoutes } from './routes/departments.js';
import { contactRoutes } from './routes/contacts.js';
import { crmRoutes } from './routes/crm.js';
import { chatbotRoutes } from './routes/chatbots.js';
import { aiRoutes } from './routes/ai.js';
import { campaignRoutes } from './routes/campaigns.js';
import { integrationRoutes } from './routes/integrations.js';
import { publicApiRoutes } from './routes/public-api.js';
import { reportRoutes } from './routes/reports.js';
import { systemRoutes } from './routes/system.js';
import { teamChatRoutes } from './routes/team-chat.js';
import { openApiDocument } from './routes/openapi.js';
import { attachRealtime } from './http/realtime.js';

export async function buildApp() {
  const app = Fastify({
    trustProxy: true,
    bodyLimit: 256 * 1024,
    logger: config.isTest ? false : {
      level: config.isProd ? 'info' : 'debug',
      // Nunca registrar credenciais nem tokens nos logs.
      redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', '*.password', '*.newPassword', '*.currentPassword'],
      ...(config.isProd ? {} : { transport: undefined }),
    },
    genReqId: () => crypto.randomUUID(),
  });

  await app.register(helmet, { contentSecurityPolicy: false, crossOriginResourcePolicy: { policy: 'same-site' } });
  await app.register(cors, { origin: config.webOrigin, credentials: true });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: config.maxMediaBytes, files: 1 } });
  await app.register(rateLimit, {
    global: true, max: 600, timeWindow: '1 minute',
    redis: config.isTest ? undefined : redis,
    nameSpace: 'rl:ip:',
    // F-04: com o Redis fora, deixa passar em vez de responder 500 em tudo
    // (o limite por empresa e os bloqueios de login continuam no banco/memória).
    skipOnError: true,
    // Nos testes automáticos todas as requisições vêm do mesmo IP.
    allowList: () => config.isTest,
    errorResponseBuilder: (_req, ctx) => ({ statusCode: 429, error: 'rate_limited', message: `Muitas requisições. Tente de novo em ${Math.ceil(ctx.ttl / 1000)} s.` }),
  });

  // Documentação pública: só a API v1 (as rotas internas do painel não são contrato para terceiros).
  await app.register(swagger, { mode: 'static', specification: { document: openApiDocument as never } });
  await app.register(swaggerUi, { routePrefix: '/api/v1/docs', uiConfig: { docExpansion: 'list', deepLinking: true } });
  app.get('/api/v1/openapi.json', async () => openApiDocument);

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send({ error: err.code, message: err.message, details: err.details });
    }
    const fe = err as FastifyError;
    if (fe.statusCode === 429) return reply.code(429).send(fe);
    if (fe.validation || fe.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' || fe.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return reply.code(400).send({ error: 'bad_request', message: 'Requisição inválida.' });
    }
    if (fe.statusCode === 413) return reply.code(413).send({ error: 'too_large', message: 'Conteúdo grande demais.' });
    // Qualquer outro erro do cliente detectado pelo Fastify (JSON malformado, cabeçalho inválido...): 4xx sem detalhes internos.
    if (fe.statusCode && fe.statusCode >= 400 && fe.statusCode < 500) {
      return reply.code(fe.statusCode).send({ error: 'bad_request', message: 'Requisição inválida.' });
    }
    if ((err as { code?: string }).code === '23505') {
      return reply.code(409).send({ error: 'conflict', message: 'Registro duplicado.' });
    }
    // Banco ou Redis fora do ar / reiniciando: 503 (temporário) em vez de 500.
    const code = String((err as { code?: string }).code ?? '');
    if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', '57P01', '57P02', '57P03', '08006', '08001'].includes(code)
      || /Connection terminated|connection timeout|Connection is closed|max retries per request/i.test(err.message ?? '')) {
      req.log.warn({ code }, 'serviço dependente indisponível');
      return reply.code(503).header('retry-after', '5').send({ error: 'unavailable', message: 'Serviço temporariamente indisponível. Tente de novo em instantes.' });
    }
    req.log.error({ err }, 'erro não tratado');
    return reply.code(500).send({ error: 'internal', message: 'Erro interno. Tente novamente.' });
  });

  // F-04: responde 503 quando o banco ou o Redis estão fora, para o balanceador/monitor perceber.
  const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  app.get('/api/health', async (_req, reply) => {
    const [db, cache] = await Promise.all([
      within(appPool.query('SELECT 1'), 2000).then(() => 'ok', () => 'down'),
      within(redis.ping(), 1000).then(() => 'ok', () => 'down'),
    ]);
    const ok = db === 'ok' && cache === 'ok';
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', db, redis: cache, time: new Date().toISOString() });
  });

  await app.register(authRoutes);
  await app.register(authEmailRoutes);
  await app.register(inviteRoutes);
  await app.register(teamRoutes);
  await app.register(tenantAdminRoutes);
  await app.register(platformRoutes);
  await app.register(whatsappRoutes);
  await app.register(conversationRoutes);
  await app.register(quickReplyRoutes);
  await app.register(departmentRoutes);
  await app.register(contactRoutes);
  await app.register(crmRoutes);
  await app.register(chatbotRoutes);
  await app.register(aiRoutes);
  await app.register(campaignRoutes);
  await app.register(reportRoutes);
  await app.register(integrationRoutes);
  await app.register(publicApiRoutes);
  await app.register(systemRoutes);
  await app.register(teamChatRoutes);

  const realtime = attachRealtime(app);
  app.addHook('onClose', async () => { await realtime.close(); });

  return app;
}
