import { defineConfig, devices } from '@playwright/test';

const chromium = { ...devices['Desktop Chrome'], locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' };

export default defineConfig({
  testDir: './jarvis',
  outputDir: './results/jarvis/artifacts',
  timeout: 10 * 60_000,
  workers: 4,
  fullyParallel: true,
  reporter: [['list'], ['html', { outputFolder: 'results/jarvis/html', open: 'never' }], ['json', { outputFile: 'results/jarvis/resultado.json' }]],
  use: { baseURL: 'http://127.0.0.1:5290', screenshot: 'only-on-failure', trace: 'off', actionTimeout: 8_000, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo' },
  webServer: { command: 'node support/start-jarvis.mjs', url: 'http://127.0.0.1:5290', reuseExistingServer: !process.env.CI, timeout: 180_000 },
  projects: [
    { name: 'telas', testMatch: 'telas.spec.ts', use: chromium },
    { name: 'telas-firefox', testMatch: 'telas.spec.ts', use: { ...devices['Desktop Firefox'] } },
    { name: 'telas-webkit', testMatch: 'telas.spec.ts', use: { ...devices['Desktop Safari'] } },
    { name: 'fluxos', testMatch: 'fluxos.spec.ts', use: chromium },
    { name: 'fluxos-iphone', testMatch: 'fluxos.spec.ts', use: { ...devices['iPhone 14'] } },
    { name: 'fluxos-android', testMatch: 'fluxos.spec.ts', use: { ...devices['Pixel 7'] } },
    { name: 'fluxos-firefox', testMatch: 'fluxos.spec.ts', use: { ...devices['Desktop Firefox'] } },
    { name: 'controles', testMatch: 'controles.spec.ts', use: chromium },
  ],
});
