import { defineConfig } from 'vitest/config';

// Testes de integração: API real (fastify.inject) + Postgres/Redis reais do Docker,
// no banco SEPARADO jarvis_test (recriado do zero a cada execução).
const TEST_DB = 'localhost:5441/jarvis_test';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL_OWNER: `postgres://jarvis_owner:dev_owner_pw@${TEST_DB}`,
      DATABASE_URL_APP: `postgres://jarvis_app:dev_app_pw@${TEST_DB}`,
      DATABASE_URL_SYSTEM: `postgres://jarvis_system:dev_system_pw@${TEST_DB}`,
      REDIS_URL: 'redis://localhost:6381/1',
      JWT_SECRET: 'segredo-de-teste-com-pelo-menos-32-caracteres!!',
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
      STORAGE_DIR: '.data/test-storage',
      WA_DRIVER: 'simulator',
    },
  },
});
