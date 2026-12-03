import webConfig from '../apps/web/vite.config.ts';
import { fileURLToPath } from 'node:url';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Mesmo build de produção, com a mesma CSP, apontando para a API de testes.
export default {
  ...(webConfig as object),
  root: here('../apps/web'),
  build: { outDir: here('./.web'), emptyOutDir: true },
  preview: {
    port: 5290,
    strictPort: true,
    host: '127.0.0.1',
    proxy: { '/api': { target: 'http://127.0.0.1:3290', ws: true } },
    headers: {
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws://127.0.0.1:5290; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    },
  },
};
