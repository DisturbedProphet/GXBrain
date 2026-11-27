import { defineConfig } from 'vite';

const backend = 'http://127.0.0.1:47840';
const proxy = { '/api': backend, '/version.json': backend };

export default defineConfig({
  server: { proxy },
  preview: { proxy },
});
