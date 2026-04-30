import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// During `vite` (dev), client runs on 5173 and proxies /api to Express on 8080.
// During `vite build`, output goes to ./dist which Express serves in production.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
});
