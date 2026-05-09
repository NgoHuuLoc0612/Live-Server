/**
 * live-server as a Fastify Plugin
 *
 * Embed live-server HMR into an existing Fastify application.
 *
 * Usage:
 *   import liveServerPlugin from '@devtools/live-server/plugin';
 *   await fastify.register(liveServerPlugin, { root: './public', wsPort: 3001 });
 */

import fp from 'fastify-plugin';
import { LiveServer } from './index.js';

async function liveServerPlugin(fastify, options) {
  const server = new LiveServer({
    ...options,
    // Don't start own HTTP server — embed in existing Fastify
    _embedded: true,
  });

  // Start only WS + watcher
  const hmrRuntimePath = new URL('../client/hmr-runtime.js', import.meta.url).pathname;
  const fs = await import('fs');
  const hmrScript = fs.readFileSync(hmrRuntimePath, 'utf8');

  const { HMRServer } = await import('./hmr-server.js');
  server.hmrServer = new HMRServer({
    port:    options.wsPort || 3001,
    host:    options.host || '0.0.0.0',
    version: '1.0.0',
    rootDir: options.root || process.cwd(),
  });
  await server.hmrServer.start();

  // Register HMR runtime endpoint
  fastify.get('/__hmr_runtime__.js', async (req, reply) => {
    reply.type('application/javascript').send(hmrScript);
  });

  fastify.get('/__live_server_status__', async () => server.stats);

  // Add to fastify context
  fastify.decorate('liveServer', server);
  fastify.addHook('onClose', async () => server.stop());

  // Start watcher
  const { Watcher } = await import('./watcher.js');
  server.watcher = new Watcher({ root: options.root || process.cwd() });
  server._wireWatcherEvents?.();
  server.watcher.start();
}

export default fp(liveServerPlugin, {
  name:       'live-server',
  fastify:    '4.x',
  decorators: { fastify: [] },
});
