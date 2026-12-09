import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const revision = (() => {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 7);
  try {
    return execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'local';
  }
})();
const builtAt = new Date().toISOString();
const appBuild = { version, revision, builtAt, id: `${revision}.${builtAt}` };

function installIcon(size: number, purpose: 'any' | 'any maskable') {
  const source = readFileSync(new URL(`./public/icon-${size}.png`, import.meta.url));
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 12);
  const src = `icon-${size}-${hash}.png`;
  return { source, entry: { src, sizes: `${size}x${size}`, type: 'image/png', purpose } };
}

const touchIcon = installIcon(192, 'any');
const installIcons = [touchIcon, installIcon(512, 'any maskable')];

export default defineConfig({
  // Pages supplies /<repo>/; local development and root deployments default to /.
  base: process.env.VITE_BASE_PATH || '/',
  define: { __APP_BUILD__: JSON.stringify(appBuild) },
  build: { manifest: true },
  worker: { format: 'es' },
  plugins: [
    react(),
    {
      name: 'version-install-icons',
      apply: 'build',
      // Installed web apps detect icon updates when the manifest icon URL changes.
      generateBundle() {
        for (const { entry, source } of installIcons) {
          this.emitFile({ type: 'asset', fileName: entry.src, source });
        }
      },
      transformIndexHtml(html) {
        return html.replace('/icon-192.png"', `/${touchIcon.entry.src}"`);
      },
    },
    {
      name: 'app-version',
      generateBundle() {
        // Keep this outside the offline precache so update checks always reach the server.
        this.emitFile({
          type: 'asset',
          fileName: 'version.json',
          source: JSON.stringify(appBuild),
        });
      },
    },
    {
      name: 'private-local-model',
      // Developer convenience only. Never bundled or served by preview/production.
      configureServer(server) {
        server.middlewares.use('/__local-model', async (req, res) => {
          const remote = req.socket.remoteAddress;
          const origin = req.headers.origin;
          const host = req.headers.host;
          if (
            !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote ?? '') ||
            (origin && new URL(origin).host !== host) ||
            req.headers['sec-fetch-site'] === 'cross-site' ||
            req.headers['x-cookpilot-local'] !== '1'
          ) {
            res.statusCode = 403;
            res.end();
            return;
          }
          try {
            const config = await readFile(new URL('./.local/model.json', import.meta.url), 'utf8');
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Cache-Control', 'no-store');
            res.end(config);
          } catch {
            res.statusCode = 404;
            res.end();
          }
        });
      },
    },
    VitePWA({
      registerType: 'prompt',
      // App owns registration after initialization; avoid a second injected registration.
      injectRegister: false,
      includeAssets: ['fonts/*', 'favicon.svg'],
      manifest: {
        name: 'CookPilot 烹饪助手',
        short_name: 'CookPilot',
        lang: 'zh-CN',
        display: 'standalone',
        background_color: '#f7efe6',
        theme_color: '#fbf5ee',
        icons: installIcons.map(({ entry }) => entry),
      },
      workbox: {
        // assets/*.json carries the offline recipe catalog; version.json must stay uncached.
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}', 'assets/*.json'],
        globIgnores: ['icon-192.png', 'icon-512.png'],
        navigateFallback: 'index.html',
        runtimeCaching: [],
        cleanupOutdatedCaches: true,
      },
    }),
  ],
  server: { port: 5173, strictPort: true },
});
