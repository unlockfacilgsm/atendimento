import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './site',
  outputDir: './results/site/artifacts',
  timeout: 10 * 60_000,
  workers: 4,
  fullyParallel: true,
  reporter: [['list'], ['html', { outputFolder: 'results/site/html', open: 'never' }], ['json', { outputFile: 'results/site/resultado.json' }]],
  use: { baseURL: 'http://127.0.0.1:5291', screenshot: 'only-on-failure', actionTimeout: 8_000, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', serviceWorkers: 'block' },
  webServer: { command: 'node support/start-site.mjs', url: 'http://127.0.0.1:5291', reuseExistingServer: !process.env.CI },
  projects: [
    { name: 'site', use: { ...devices['Desktop Chrome'] } },
    { name: 'site-firefox', testMatch: 'telas.spec.ts', use: { ...devices['Desktop Firefox'] } },
    { name: 'site-webkit', testMatch: 'telas.spec.ts', use: { ...devices['Desktop Safari'] } },
  ],
});
