import { defineConfig, loadEnv, type Plugin } from 'vite';

declare const process: { env: { VITE_BASE_PATH?: string } };

const backend = 'http://127.0.0.1:47840';

function emitVersionJson(): Plugin {
  return {
    name: 'gxbrain-version-json',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ version: new Date().toISOString() }),
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', 'VITE_');
  const proxy: Record<string, string> = { '/api': backend };
  if (env.VITE_BACKEND_MODE === '1') proxy['/version.json'] = backend;
  return {
    base: process.env.VITE_BASE_PATH || './',
    plugins: [emitVersionJson()],
    server: { proxy },
    preview: { proxy },
  };
});
