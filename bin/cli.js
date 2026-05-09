#!/usr/bin/env node
/**
 * live-server CLI v2.0
 *
 * Usage:
 *   live-server [root] [options]
 *
 * New in v2.0:
 *   --compress / --no-compress   Brotli/gzip compression (default: on)
 *   --https                      Enable HTTPS with self-signed cert
 *   --watch <path>               Extra paths to watch (repeatable)
 *   --import-map <file>          Inject import map JSON file
 *   --config <file>              Load config file explicitly
 */

import minimist from 'minimist';
import path from 'path';
import fs from 'fs';
import { LiveServer } from '../src/index.js';
import { logger } from '../src/logger.js';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const argv = minimist(process.argv.slice(2), {
  string:  ['port', 'ws-port', 'host', 'index', 'proxy', 'ignore', 'log-level', 'define', 'header', 'ext', 'watch', 'import-map', 'config'],
  boolean: ['open', 'spa', 'cors', 'transform', 'sourcemaps', 'dir-listing', 'polling', 'version', 'help', 'compress', 'https'],
  alias: {
    p: 'port',
    o: 'open',
    h: 'help',
    v: 'version',
    w: 'watch',
  },
  default: {
    spa:           true,
    cors:          true,
    transform:     true,
    sourcemaps:    true,
    'dir-listing': true,
    polling:       false,
    'log-level':   'info',
    compress:      true,
    https:         false,
  },
});

// ─── Version / Help ───────────────────────────────────────────────────────
if (argv.version) {
  console.log(`live-server v${pkg.version} (upgraded to v2.0)`);
  process.exit(0);
}

if (argv.help) {
  console.log(`
  live-server v2.0

  Usage: live-server [root] [options]

  Options:
    -p, --port <n>        HTTP port (default: 3000, auto-increments if in use)
        --ws-port <n>     WebSocket HMR port (default: port+1)
        --host <h>        Bind host (default: 0.0.0.0)
    -o, --open            Auto-open browser
        --no-spa          Disable SPA fallback
        --no-cors         Disable CORS
        --no-transform    Serve files as-is (no esbuild)
        --no-sourcemaps   Disable inline source maps
        --no-dir-listing  Disable directory listing
        --no-compress     Disable brotli/gzip compression
        --https           Enable HTTPS (self-signed cert)
        --index <file>    Index file (default: index.html)
        --proxy <rule>    Proxy: /api=http://localhost:4000
        --ignore <glob>   Additional ignore patterns (repeatable)
    -w, --watch <path>    Extra paths to watch (repeatable)
        --import-map <f>  Import map JSON file to inject
        --config <file>   Explicit config file path
        --debounce <ms>   Debounce delay (default: 50)
        --polling         Use polling watcher
        --log-level       silent|error|warn|info
        --define <kv>     esbuild define: KEY=VALUE (repeatable)
        --header <kv>     Response header: Key=Value (repeatable)
    -v, --version         Print version
    -h, --help            Show this help

  Config file (auto-loaded from root):
    live-server.config.js   module.exports = { port, proxy, plugins, ... }
    live-server.config.json { "port": 3000, "proxy": { ... } }

  Examples:
    live-server ./src --port 8080 --open
    live-server --proxy /api=http://localhost:4000 --no-spa
    live-server --https --open
    live-server --watch ./shared --watch ./assets
    live-server --import-map importmap.json
  `);
  process.exit(0);
}

// ─── Build Options ────────────────────────────────────────────────────────
const root = argv._[0] ? path.resolve(argv._[0]) : process.cwd();

if (!fs.existsSync(root)) {
  logger.error(`Root directory not found: ${root}`);
  process.exit(1);
}

const port   = parseInt(argv.port) || 3000;
const wsPort = parseInt(argv['ws-port']) || port + 1;

function parseKV(val) {
  if (!val) return {};
  const items = Array.isArray(val) ? val : [val];
  const result = {};
  for (const item of items) {
    const idx = item.indexOf('=');
    if (idx > 0) {
      result[item.slice(0, idx)] = item.slice(idx + 1);
    }
  }
  return result;
}

const proxy   = parseKV(argv.proxy);
const define  = parseKV(argv.define);
const headers = parseKV(argv.header);

const ignored = argv.ignore
  ? (Array.isArray(argv.ignore) ? argv.ignore : [argv.ignore])
  : [];

const watchPaths = argv.watch
  ? (Array.isArray(argv.watch) ? argv.watch : [argv.watch]).map(p => path.resolve(p))
  : [];

// HTTPS: generate self-signed cert if needed
let httpsOptions = null;
if (argv.https) {
  try {
    // Try to use @vitejs/plugin-basic-ssl or generate inline
    const { execSync } = await import('child_process');
    const certDir = path.join(root, '.live-server-certs');
    const keyFile = path.join(certDir, 'server.key');
    const certFile = path.join(certDir, 'server.crt');

    if (!fs.existsSync(certDir)) fs.mkdirSync(certDir, { recursive: true });

    if (!fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
      logger.dim('Generating self-signed certificate...');
      execSync(
        `openssl req -x509 -newkey rsa:2048 -keyout "${keyFile}" -out "${certFile}" -days 365 -nodes -subj "/CN=localhost"`,
        { stdio: 'pipe' }
      );
      logger.ok('Certificate generated');
    }

    httpsOptions = {
      key:  fs.readFileSync(keyFile),
      cert: fs.readFileSync(certFile),
    };
  } catch (e) {
    logger.warn(`HTTPS setup failed: ${e.message} — starting without HTTPS`);
  }
}

const options = {
  root,
  port,
  wsPort,
  host:        argv.host || '0.0.0.0',
  open:        argv.open,
  spa:         argv.spa,
  cors:        argv.cors,
  transform:   argv.transform,
  sourcemaps:  argv.sourcemaps,
  dirListing:  argv['dir-listing'],
  compress:    argv.compress,
  index:       argv.index || 'index.html',
  proxy,
  define,
  headers,
  ignored,
  debounce:    parseInt(argv.debounce) || 50,
  usePolling:  argv.polling,
  logLevel:    argv['log-level'],
  watch:       watchPaths,
  importMap:   argv['import-map'] || null,
  https:       httpsOptions,
};

// ─── Start Server ─────────────────────────────────────────────────────────
const server = new LiveServer(options);

server.on('error', (err) => {
  logger.error('Server error:', err.message);
});

// ─── Graceful Shutdown ────────────────────────────────────────────────────
const shutdown = async (signal) => {
  console.log('');
  logger.dim(`Received ${signal}, shutting down...`);
  try {
    await server.stop();
    process.exit(0);
  } catch (e) {
    process.exit(1);
  }
};

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception:', err.message);
  if (process.env.DEBUG) console.error(err);
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection:', reason?.message || reason);
  if (process.env.DEBUG) console.error(reason);
});

// ─── Boot ─────────────────────────────────────────────────────────────────
server.start().catch((err) => {
  logger.error('Failed to start:', err.message);
  if (process.env.DEBUG) console.error(err);
  process.exit(1);
});
