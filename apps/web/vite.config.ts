import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// O painel conversa com a API pelo mesmo endereço (/api → :3200), então os
// cookies de sessão funcionam sem CORS no desenvolvimento.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5190,
    strictPort: true,
    proxy: { '/api': { target: 'http://localhost:3200', changeOrigin: false, ws: true } },
  },
});
