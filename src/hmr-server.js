/**
 * HMR WebSocket Server — powered by uWebSockets.js
 * Ultra-low latency pub/sub for HMR events.
 * Falls back to 'ws' if uWS is not available.
 */

import EventEmitter from 'events';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

let uWS = null;
let WS  = null;

// Try uWebSockets.js first (much faster), fall back to ws
try {
  uWS = require('uWebSockets.js');
} catch {
  try {
    const wsModule = await import('ws');
    WS = wsModule.WebSocketServer || wsModule.Server;
  } catch {
    throw new Error('Neither uWebSockets.js nor ws is available');
  }
}

const TOPIC_ALL     = 'hmr:all';
const TOPIC_CSS     = 'hmr:css';
const TOPIC_ESM     = 'hmr:esm';
const TOPIC_HTML    = 'hmr:html';

export class HMRServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = {
      port:      options.port || 3001,
      host:      options.host || '0.0.0.0',
      path:      options.path || '/__hmr_ws__',
      version:   options.version || '1.0.0',
      rootDir:   options.rootDir || process.cwd(),
      heartbeat: options.heartbeat !== false,
      ...options,
    };

    this.clients    = new Set();
    this.clientMeta = new Map();  // client socket → { id, url, capabilities, connectedAt }
    this._clientId  = 0;
    this.app        = null;      // uWS app or ws.Server
    this.listenSocket = null;
    this.useUWS     = !!uWS;
    this._pingInterval = null;
  }

  // ─── Start ────────────────────────────────────────────────────────────────
  async start() {
    if (this.useUWS) {
      await this._startUWS();
    } else {
      await this._startWS();
    }

    if (this.options.heartbeat) this._startHeartbeat();
    return this;
  }

  // ─── uWebSockets.js Implementation ───────────────────────────────────────
  async _startUWS() {
    return new Promise((resolve, reject) => {
      const app = uWS.App();

      app.ws(this.options.path, {
        compression:      uWS.SHARED_COMPRESSOR,
        maxPayloadLength: 16 * 1024 * 1024,   // 16MB
        idleTimeout:      30,
        maxBackpressure:  1024 * 1024,

        open: (ws) => {
          const id = ++this._clientId;
          ws.__id = id;

          ws.subscribe(TOPIC_ALL);
          ws.subscribe(TOPIC_CSS);
          ws.subscribe(TOPIC_ESM);
          ws.subscribe(TOPIC_HTML);

          this.clients.add(ws);
          this.clientMeta.set(id, {
            id,
            connectedAt: Date.now(),
            capabilities: [],
            url: null,
          });

          // Send initial handshake
          this._send(ws, {
            type:    'connected',
            version: this.options.version,
            rootDir: this.options.rootDir,
          });

          this.emit('client:connect', { id, count: this.clients.size });
        },

        message: (ws, message, isBinary) => {
          if (isBinary) return;
          try {
            const msg  = JSON.parse(Buffer.from(message).toString('utf8'));
            const meta = this.clientMeta.get(ws.__id);
            this._handleClientMessage(ws, msg, meta);
          } catch {}
        },

        close: (ws, code, message) => {
          const id = ws.__id;
          this.clients.delete(ws);
          this.clientMeta.delete(id);
          this.emit('client:disconnect', { id, code, count: this.clients.size });
        },

        drain: (ws) => {
          // Backpressure handling
          if (ws.getBufferedAmount() > 512 * 1024) {
            this.emit('client:backpressure', { id: ws.__id });
          }
        },
      });

      // Health check route
      app.get('/__hmr_health__', (res) => {
        res.writeHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          status:  'ok',
          clients: this.clients.size,
          version: this.options.version,
          engine:  'uWebSockets.js',
        }));
      });

      app.listen(this.options.host, this.options.port, (socket) => {
        if (socket) {
          this.listenSocket = socket;
          this.app = app;
          resolve();
        } else {
          reject(new Error(`Failed to listen on port ${this.options.port}`));
        }
      });
    });
  }

  // ─── ws Fallback Implementation ───────────────────────────────────────────
  async _startWS() {
    return new Promise((resolve) => {
      const wss = new WS({
        port: this.options.port,
        host: this.options.host,
        path: this.options.path,
        perMessageDeflate: true,
      });

      this.app = wss;

      wss.on('connection', (ws, req) => {
        const id = ++this._clientId;
        ws.__id = id;
        ws.__topics = new Set([TOPIC_ALL]);

        this.clients.add(ws);
        this.clientMeta.set(id, {
          id,
          connectedAt: Date.now(),
          capabilities: [],
          url: req.url || null,
        });

        this._send(ws, {
          type:    'connected',
          version: this.options.version,
          rootDir: this.options.rootDir,
        });

        this.emit('client:connect', { id, count: this.clients.size });

        ws.on('message', (data) => {
          try {
            const msg  = JSON.parse(data.toString('utf8'));
            const meta = this.clientMeta.get(id);
            this._handleClientMessage(ws, msg, meta);
          } catch {}
        });

        ws.on('close', (code) => {
          this.clients.delete(ws);
          this.clientMeta.delete(id);
          this.emit('client:disconnect', { id, code, count: this.clients.size });
        });

        ws.on('error', () => {});
      });

      wss.on('listening', resolve);
    });
  }

  // ─── Client → Server Messages ─────────────────────────────────────────────
  _handleClientMessage(ws, msg, meta) {
    switch (msg.type) {
      case 'client:ready':
        if (meta) {
          meta.capabilities = msg.capabilities || [];
          meta.url = msg.url || null;
        }
        this.emit('client:ready', { id: ws.__id, ...msg });
        break;

      case 'client:css-applied':
        this.emit('client:css-applied', { id: ws.__id, ...msg });
        break;

      case 'client:esm-applied':
        this.emit('client:esm-applied', { id: ws.__id, ...msg });
        break;

      case 'client:invalidate':
        this.emit('client:invalidate', { id: ws.__id, url: msg.url });
        break;

      case 'ping':
        this._send(ws, { type: 'pong', ts: msg.ts });
        break;

      case 'pong':
        if (meta) meta.lastPong = Date.now();
        break;

      case 'custom':
        this.emit('custom', { id: ws.__id, event: msg.event, data: msg.data });
        break;
    }
  }

  // ─── Broadcast Methods ────────────────────────────────────────────────────
  /**
   * Broadcast to all connected clients
   */
  broadcast(message) {
    const json = JSON.stringify(message);

    if (this.useUWS && this.app) {
      this.app.publish(TOPIC_ALL, json, false, false);
    } else {
      for (const ws of this.clients) {
        if (ws.readyState === 1 /* OPEN */) {
          try { ws.send(json); } catch {}
        }
      }
    }
  }

  /**
   * Broadcast to clients on a topic
   */
  broadcastTopic(topic, message) {
    const json = JSON.stringify(message);

    if (this.useUWS && this.app) {
      this.app.publish(topic, json, false, false);
    } else {
      // Fallback: all clients
      this.broadcast(message);
    }
  }

  /**
   * Send CSS update
   */
  sendCSSUpdate(file, url) {
    const msg = { type: 'css:update', file, url, ts: Date.now() };
    this.broadcastTopic(TOPIC_CSS, msg);
    this.emit('sent:css', msg);
  }

  /**
   * Send ESM update
   */
  sendESMUpdate(file, url, canHotReload = false, dependencies = []) {
    const msg = { type: 'esm:update', file, url, canHotReload, dependencies, ts: Date.now() };
    this.broadcastTopic(TOPIC_ESM, msg);
    this.emit('sent:esm', msg);
  }

  /**
   * Send HTML reload
   */
  sendHTMLReload(url) {
    const msg = { type: 'html:reload', url, ts: Date.now() };
    this.broadcastTopic(TOPIC_HTML, msg);
    this.emit('sent:html', msg);
  }

  /**
   * Trigger full page reload
   */
  sendFullReload(reason, delay = 100) {
    const msg = { type: 'full:reload', reason, delay, ts: Date.now() };
    this.broadcast(msg);
    this.emit('sent:reload', msg);
  }

  /**
   * Send build error
   */
  sendBuildError(errors, file, type = 'BUILD ERROR') {
    const msg = { type: 'build:error', errors, file, buildErrorType: type, ts: Date.now() };
    this.broadcast(msg);
    this.emit('sent:error', msg);
  }

  /**
   * Clear build error
   */
  sendBuildOk() {
    this.broadcast({ type: 'build:ok', ts: Date.now() });
  }

  /**
   * Send custom event
   */
  sendCustom(event, data) {
    this.broadcast({ type: 'custom', event, data, ts: Date.now() });
  }

  /**
   * Send to specific client
   */
  sendToClient(id, message) {
    for (const [clientId, meta] of this.clientMeta) {
      if (meta.id === id) {
        const ws = [...this.clients].find(ws => ws.__id === id);
        if (ws) this._send(ws, message);
        break;
      }
    }
  }

  // ─── Heartbeat ────────────────────────────────────────────────────────────
  _startHeartbeat() {
    this._pingInterval = setInterval(() => {
      const now = Date.now();
      this.broadcast({ type: 'ping', ts: now });

      // Detect stale connections (ws fallback)
      if (!this.useUWS) {
        for (const ws of this.clients) {
          const meta = this.clientMeta.get(ws.__id);
          if (meta?.lastPong && now - meta.lastPong > 30000) {
            ws.terminate?.();
          }
        }
      }
    }, 10000);
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────
  _send(ws, data) {
    const json = JSON.stringify(data);
    try {
      if (this.useUWS) {
        ws.send(json, false);
      } else if (ws.readyState === 1) {
        ws.send(json);
      }
    } catch {}
  }

  // ─── Stats ────────────────────────────────────────────────────────────────
  get stats() {
    return {
      connected: this.clients.size,
      engine:    this.useUWS ? 'uWebSockets.js' : 'ws',
      clients:   [...this.clientMeta.values()].map(m => ({
        id:           m.id,
        url:          m.url,
        capabilities: m.capabilities,
        connectedMs:  Date.now() - m.connectedAt,
      })),
    };
  }

  // ─── Stop ─────────────────────────────────────────────────────────────────
  stop() {
    clearInterval(this._pingInterval);

    if (this.useUWS) {
      if (this.listenSocket) {
        uWS.us_listen_socket_close(this.listenSocket);
        this.listenSocket = null;
      }
    } else {
      this.app?.close();
    }
  }
}
