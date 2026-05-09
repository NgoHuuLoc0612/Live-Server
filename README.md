# ⚡ live-server

Production-grade development server with real-time HMR (Hot Module Replacement).

```
Stack:  uWebSockets.js · Fastify · chokidar · esbuild
HMR:    CSS hot-swap · ESM reload via import() · HTML morphing
DX:     Error overlay · TypeScript · JSX/TSX · source maps · proxy
```

---

## Installation

```bash
npm install @devtools/live-server
# or global
npm install -g @devtools/live-server
```

---

## CLI

```bash
live-server [root] [options]

# Serve current directory
live-server

# Serve ./src, open browser, proxy /api
live-server ./src --port 8080 --open --proxy /api=http://localhost:4000

# TypeScript / React project
live-server ./src --open --spa

# Disable transform (serve raw files)
live-server ./dist --no-transform
```

### Options

| Flag | Default | Description |
|------|---------|-------------|
| `-p, --port` | `3000` | HTTP port |
| `--ws-port` | `port+1` | WebSocket HMR port |
| `--host` | `0.0.0.0` | Bind host |
| `-o, --open` | `false` | Auto-open browser |
| `--no-spa` | — | Disable SPA fallback |
| `--no-cors` | — | Disable CORS headers |
| `--no-transform` | — | Serve files as-is |
| `--no-sourcemaps` | — | Disable inline source maps |
| `--no-dir-listing` | — | Disable directory listing |
| `--index` | `index.html` | Default index file |
| `--proxy /a=http://b` | — | Proxy rules (repeatable) |
| `--ignore <glob>` | — | Ignore patterns (repeatable) |
| `--debounce <ms>` | `50` | File change debounce |
| `--polling` | `false` | Use polling watcher |
| `--log-level` | `info` | `silent\|error\|warn\|info` |
| `--define KEY=VAL` | — | esbuild define (repeatable) |
| `--header Key=Val` | — | Extra response header |

---

## Programmatic API

```js
import { createServer, LiveServer } from '@devtools/live-server';

// Quick start
const server = await createServer({
  root:    './src',
  port:    3000,
  open:    true,
  proxy:   { '/api': 'http://localhost:4000' },
  define:  { 'process.env.NODE_ENV': '"development"' },
});

// Events
server.on('ready',           ({ url }) => console.log(`Listening: ${url}`));
server.on('file:change',     ({ type, rel }) => console.log(`Changed: ${rel}`));
server.on('hmr:css',         ({ file }) => {});
server.on('hmr:esm',         ({ file, canHotReload }) => {});
server.on('client:connect',  ({ id, count }) => {});
server.on('config:change',   ({ rel }) => {});

// API
server.sendCustom('my-event', { data: 42 });
server.reload('manual trigger');
server.watch('./extra-dir');
await server.stop();
```

---

## HMR Browser API

The HMR runtime is automatically injected into every served HTML page.

```js
// Accept hot updates for this module
window.__HMR__.accept('/src/app.js', (newModule) => {
  // called with freshly-imported module
  newModule.default.mount('#app');
});

// Send a custom event to the server
window.__HMR__.send('client-event', { foo: 'bar' });

// Listen for custom events from server
window.__HMR__.on('deploy', (data) => console.log('Deployed!', data));

// Force invalidation
window.__HMR__.invalidate('/src/app.js');

// Runtime state
const { connected, modules } = window.__HMR__.getState();
```

### Module-level HMR accept hook

Export `__hmrAccept` from any ESM module to accept hot updates:

```js
// src/counter.js
let count = 0;

export function increment() { count++; }
export function getCount()  { return count; }

// HMR accept — preserve state across reloads
export async function __hmrAccept(newModule) {
  // newModule is the freshly imported version
  // Optionally re-mount / re-render
  console.log('[HMR] counter updated');
}
```

---

## Architecture

```
                    ┌──────────────────────────────────┐
                    │           LiveServer              │
                    │    (orchestrator / event hub)     │
                    └────────────┬─────────────────────┘
                                 │
            ┌────────────────────┼────────────────────┐
            ▼                    ▼                    ▼
  ┌─────────────────┐  ┌─────────────────┐  ┌──────────────────┐
  │   Watcher       │  │   HMRServer     │  │   HTTPServer     │
  │  (chokidar)     │  │ (uWS / ws)      │  │   (Fastify)      │
  │                 │  │                 │  │                  │
  │ • Dep graph     │  │ • WebSocket pub │  │ • Static serve   │
  │ • HMR boundary  │  │ • Topics/rooms  │  │ • esbuild xform  │
  │ • Debounce      │  │ • Heartbeat     │  │ • HMR inject     │
  │ • File classify │  │ • Client meta   │  │ • SPA fallback   │
  └─────────────────┘  └─────────────────┘  │ • Proxy          │
                                             │ • Dir listing    │
                                             │ • Range req      │
                                             └──────────────────┘
                                                      │
                                             ┌────────▼──────────┐
                                             │   Transformer     │
                                             │   (esbuild)       │
                                             │                   │
                                             │ • LRU cache       │
                                             │ • TS/JSX/TSX      │
                                             │ • Import graph    │
                                             │ • Source maps     │
                                             └───────────────────┘

  Browser:
  ┌───────────────────────────────────────────────────────────────┐
  │                     HMR Runtime (injected)                    │
  │                                                               │
  │  WebSocket client → dispatch → CSS swap / ESM reload /        │
  │  HTML morph / Error overlay / Connection indicator            │
  │  Module registry · Reconnect with backoff · Heartbeat         │
  └───────────────────────────────────────────────────────────────┘
```

---

## Supported File Types

| Extension | Behavior |
|-----------|----------|
| `.html` | HMR script injected, served with morphing reload |
| `.css` | Hot-swapped without page reload |
| `.js` `.mjs` | Served as ESM, hot-reloaded via `import()` |
| `.ts` `.tsx` `.jsx` | esbuild transpilation → ESM, then hot-reloaded |
| `.json` | Triggers ESM reload on importers |
| `.png` `.jpg` `.svg` etc. | Static, cache-friendly |
| `.woff2` `.ttf` etc. | Static, immutable cache headers |
| `.wasm` | Static binary |

---

## Fastify Plugin

Embed into an existing Fastify application:

```js
import Fastify from 'fastify';
import liveServerPlugin from '@devtools/live-server/plugin';

const app = Fastify();

if (process.env.NODE_ENV === 'development') {
  await app.register(liveServerPlugin, {
    root:   './public',
    wsPort: 3001,
  });
}

await app.listen({ port: 3000 });
```

---

## WebSocket Engine

By default, **uWebSockets.js** is used for ultra-low-latency HMR messaging.  
Falls back to **ws** if uWS is unavailable (e.g. unsupported platform).

Check which engine is active:

```js
const { engine } = server.stats.ws;
// 'uWebSockets.js' or 'ws'
```

---

## Dependency Graph & HMR Boundaries

`live-server` builds a module dependency graph as files are served.  
When a file changes, it:

1. Finds all **dependents** recursively
2. Looks for the closest **HMR boundary** (a module exporting `__hmrAccept`)
3. If found → hot-reloads from the boundary outward
4. If not found → falls back to full page reload

This means most changes in deeply nested modules can be handled without a full reload.

---

## Error Overlay

Build errors (TypeScript, syntax, CSS) are shown as a full-screen overlay in the browser.  
The overlay:
- Shows file, line, column, and error message
- Displays the problematic source line
- Auto-dismisses when the error is fixed
- Never blocks re-connection

---

## License

MIT
