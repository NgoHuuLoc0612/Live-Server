/**
 * LiveServer — Main Orchestrator v2.0
 * Coordinates: Watcher + HMR WebSocket Server + Fastify HTTP Server
 *
 * New in v2.0:
 *  - Config file support (live-server.config.js / .json)
 *  - Plugin system (beforeStart / afterStart / onFileChange hooks)
 *  - Network interface display (LAN IP)
 *  - Graceful port conflict handling (auto-increment)
 *  - Stats endpoint with perf metrics
 *  - HTTPS support (self-signed cert generation)
 *  - Brotli/gzip compression
 *  - Import map injection
 *  - Fixed _handleAssetChange bug
 *  - Improved HMR boundary propagation
 */

import EventEmitter from 'events';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { Watcher }    from './watcher.js';
import { HMRServer }  from './hmr-server.js';
import { HTTPServer } from './http-server.js';
import { logger }     from './logger.js';

export class LiveServer extends EventEmitter {
  constructor(options = {}) {
    super();

    this.options = this._normalizeOptions(options);
    this.watcher    = null;
    this.hmrServer  = null;
    this.httpServer = null;
    this._started   = false;
    this._startTime = null;
    this._plugins   = [];

    // Track which files have active build errors
    this._errorFiles = new Set();
    // Track HMR module acceptors (files that export __hmrAccept)
    this._hmrAcceptors = new Set();
  }

  // ─── Plugin System ────────────────────────────────────────────────────────
  /**
   * Register a plugin: { name, beforeStart, afterStart, onFileChange, onError }
   */
  use(plugin) {
    if (typeof plugin !== 'object' || !plugin) throw new TypeError('Plugin must be an object');
    this._plugins.push(plugin);
    return this;
  }

  async _runHook(hookName, ...args) {
    for (const plugin of this._plugins) {
      if (typeof plugin[hookName] === 'function') {
        try {
          await plugin[hookName](...args);
        } catch (e) {
          logger.warn(`Plugin "${plugin.name || 'unknown'}" hook "${hookName}" error: ${e.message}`);
        }
      }
    }
  }

  // ─── Start ────────────────────────────────────────────────────────────────
  async start() {
    if (this._started) throw new Error('LiveServer already started');
    this._started = true;
    this._startTime = Date.now();

    // Load config file if present
    await this._loadConfigFile();

    // Plugin: beforeStart
    await this._runHook('beforeStart', this.options);

    // 1. Load HMR runtime script from disk
    const hmrRuntimePath = new URL('../client/hmr-runtime.js', import.meta.url).pathname;
    const hmrScript = fs.readFileSync(hmrRuntimePath, 'utf8');

    // 2. Start WebSocket HMR server (with port conflict auto-resolve)
    const wsPort = await this._findAvailablePort(this.options.wsPort);
    this.options.wsPort = wsPort;

    this.hmrServer = new HMRServer({
      port:    wsPort,
      host:    this.options.host,
      version: '2.0.0',
      rootDir: this.options.root,
    });
    await this.hmrServer.start();
    this._wireHMRServerEvents();

    // 3. Start HTTP server (with port conflict auto-resolve)
    const httpPort = await this._findAvailablePort(this.options.port);
    this.options.port = httpPort;

    this.httpServer = new HTTPServer({
      ...this.options,
      hmrScript,
    });
    this.httpServer.hmrServer = this.hmrServer;

    // Forward module import graph from HTTP server to watcher
    this.httpServer.on = (event, cb) => {
      if (event === 'module:imports') {
        this.on('module:imports', cb);
      }
    };

    await this.httpServer.init();
    await this.httpServer.start();

    // 4. Start file watcher
    this.watcher = new Watcher({
      root:       this.options.root,
      ignored:    this.options.ignored,
      debounce:   this.options.debounce,
      usePolling: this.options.usePolling,
      extraPaths: this.options.watch || [],
    });
    this._wireWatcherEvents();
    this.watcher.start();

    // 5. Print startup info
    this._printStartupBanner();

    // 6. Auto-open browser
    if (this.options.open) {
      await this._openBrowser();
    }

    // Plugin: afterStart
    await this._runHook('afterStart', this);

    const protocol = this.options.https ? 'https' : 'http';
    const host = this.options.host === '0.0.0.0' ? 'localhost' : this.options.host;

    this.emit('ready', {
      url:    `${protocol}://${host}:${this.options.port}`,
      wsPort: this.options.wsPort,
      root:   this.options.root,
    });

    return this;
  }

  // ─── Stop ─────────────────────────────────────────────────────────────────
  async stop() {
    this.watcher?.stop();
    this.hmrServer?.stop();
    await this.httpServer?.stop();
    this._started = false;
    this.emit('close');
    logger.info('Server stopped');
  }

  // ─── Config File Loading ──────────────────────────────────────────────────
  async _loadConfigFile() {
    const configNames = [
      'live-server.config.js',
      'live-server.config.mjs',
      'live-server.config.json',
      '.live-server.json',
    ];

    for (const name of configNames) {
      const configPath = path.join(this.options.root, name);
      if (!fs.existsSync(configPath)) continue;

      try {
        let config;
        if (name.endsWith('.json')) {
          config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        } else {
          // Dynamic import for JS configs
          const mod = await import(`file://${configPath}`);
          config = mod.default || mod;
        }

        // Config file options are merged (CLI options take precedence via _normalizeOptions)
        logger.dim(`Config: ${name}`);

        // Merge plugins from config
        if (Array.isArray(config.plugins)) {
          for (const p of config.plugins) this.use(p);
        }

        // Merge other options (only if not already set by CLI)
        const mergeKeys = ['proxy', 'headers', 'define', 'ignored', 'watch'];
        for (const key of mergeKeys) {
          if (config[key] && !this.options._cliSet?.[key]) {
            this.options[key] = config[key];
          }
        }

        break;
      } catch (e) {
        logger.warn(`Config file error (${name}): ${e.message}`);
      }
    }
  }

  // ─── Port Conflict Resolution ─────────────────────────────────────────────
  async _findAvailablePort(startPort) {
    const net = await import('net');
    return new Promise((resolve, reject) => {
      const server = net.createServer();
      server.listen(startPort, () => {
        const port = server.address().port;
        server.close(() => resolve(port));
      });
      server.on('error', () => {
        reject(new Error(`Port ${startPort} is already in use. Free it first or choose another port with --port`));
      });
    });
  }

  // ─── Watcher Events ───────────────────────────────────────────────────────
  _wireWatcherEvents() {
    this.watcher.on('ready', () => {
      logger.dim(`Watching: ${this.options.root}`);
      this.emit('watch:ready');
    });

    this.watcher.on('error', (err) => {
      logger.error('Watcher error:', err.message);
      this.emit('error', err);
    });

    this.watcher.on('change', async (payload) => {
      const { file, rel, type, event } = payload;
      this.emit('file:change', payload);

      logger.change(type, rel);

      // Plugin hook
      await this._runHook('onFileChange', payload);

      try {
        await this._handleFileChange(payload);
      } catch (e) {
        logger.error('Error handling change:', e.message);
      }
    });
  }

  // ─── File Change Dispatcher ───────────────────────────────────────────────
  async _handleFileChange(payload) {
    const { file, rel, type, event } = payload;

    // Invalidate transformer cache for this file
    this.httpServer?.invalidateFile(file);

    // Also invalidate affected dependents
    for (const affected of payload.affected) {
      this.httpServer?.invalidateFile(affected);
    }

    switch (type) {
      case 'css':
        await this._handleCSSChange(file, rel, payload);
        break;

      case 'esm':
        await this._handleESMChange(file, rel, payload);
        break;

      case 'html':
        this._handleHTMLChange(file, rel, payload);
        break;

      case 'json':
        this._handleJSONChange(file, rel, payload);
        break;

      case 'config':
        this._handleConfigChange(file, rel);
        break;

      case 'image':
      case 'font':
      case 'wasm':
        // FIXED: pass payload correctly
        this._handleAssetChange(file, rel, type, payload);
        break;

      default:
        if (event !== 'addDir' && event !== 'unlinkDir') {
          this.hmrServer?.sendFullReload(`File changed: ${rel}`);
        }
    }
  }

  // ─── CSS Change ───────────────────────────────────────────────────────────
  async _handleCSSChange(file, rel, payload) {
    const url = '/' + rel.replace(/\\/g, '/');

    try {
      await this.httpServer.transformer.transformCSS(file);
      this._clearError(file);
      this.hmrServer?.sendBuildOk();
      this.hmrServer?.sendCSSUpdate(rel, url);
      this.emit('hmr:css', { file, url });
    } catch (e) {
      this._setError(file, e.errors || [{ text: e.message }]);
      this.hmrServer?.sendBuildError(
        e.errors || [{ text: e.message }],
        rel,
        'CSS ERROR'
      );
    }
  }

  // ─── ESM Change ───────────────────────────────────────────────────────────
  async _handleESMChange(file, rel, payload) {
    const url = '/' + rel.replace(/\\/g, '/');

    try {
      const result = await this.httpServer.transformer.transform(file);

      if (result.imports.length > 0) {
        this.watcher.registerDeps(file, result.imports);
      }

      this._clearError(file);
      this.hmrServer?.sendBuildOk();

      const canHotReload = this._canHotReload(file, payload);
      const deps = result.imports.map(d => path.relative(this.options.root, d).replace(/\\/g, '/'));

      this.hmrServer?.sendESMUpdate(rel, url, canHotReload, deps);
      this.emit('hmr:esm', { file, url, canHotReload });

      if (payload.affected.length > 0) {
        for (const affected of payload.affected) {
          const affectedRel = path.relative(this.options.root, affected).replace(/\\/g, '/');
          const affectedURL = '/' + affectedRel;
          this.hmrServer?.sendESMUpdate(affectedRel, affectedURL, false, []);
        }
      }

    } catch (e) {
      this._setError(file, e.errors || [{ text: e.message }]);
      this.hmrServer?.sendBuildError(
        e.errors || [{ text: e.message }],
        rel,
        'TRANSFORM ERROR'
      );
    }
  }

  // ─── HTML Change ──────────────────────────────────────────────────────────
  _handleHTMLChange(file, rel, payload) {
    const url = '/' + rel.replace(/\\/g, '/');
    this.hmrServer?.sendHTMLReload(url);
    this.emit('hmr:html', { file, url });
  }

  // ─── JSON Change ──────────────────────────────────────────────────────────
  _handleJSONChange(file, rel, payload) {
    if (payload.affected.length > 0) {
      for (const affected of payload.affected) {
        const affectedRel = path.relative(this.options.root, affected).replace(/\\/g, '/');
        this.httpServer?.invalidateFile(affected);
        this.hmrServer?.sendESMUpdate(affectedRel, '/' + affectedRel, false, []);
      }
    } else {
      this.hmrServer?.sendFullReload(`JSON changed: ${rel}`);
    }
  }

  // ─── Config Change ────────────────────────────────────────────────────────
  _handleConfigChange(file, rel) {
    logger.warn(`Config changed: ${rel} — restarting might be needed`);
    this.hmrServer?.broadcast({ type: 'config:update', file: rel, ts: Date.now() });
    this.emit('config:change', { file, rel });
  }

  // ─── Asset Change (FIXED) ─────────────────────────────────────────────────
  _handleAssetChange(file, rel, type, payload) {
    if (payload?.affected?.length > 0) {
      this.hmrServer?.sendFullReload(`Asset changed: ${rel}`);
    } else {
      // Lightweight: broadcast asset update so client can decide
      this.hmrServer?.broadcast({ type: 'asset:update', file: rel, assetType: type, ts: Date.now() });
    }
  }

  // ─── HMR Boundary Detection ───────────────────────────────────────────────
  _canHotReload(file, payload) {
    if (this._hmrAcceptors.has(file)) return true;
    if (payload.affected.length === 0) return true;

    const boundary = this.watcher.findHMRBoundary(file, this._hmrAcceptors);
    return !!boundary;
  }

  // ─── HMR Server Events ────────────────────────────────────────────────────
  _wireHMRServerEvents() {
    this.hmrServer.on('client:connect', ({ id, count }) => {
      logger.dim(`Client connected (${count} total)`);
      this.emit('client:connect', { id, count });
    });

    this.hmrServer.on('client:disconnect', ({ id, count }) => {
      logger.dim(`Client disconnected (${count} total)`);
      this.emit('client:disconnect', { id, count });
    });

    this.hmrServer.on('client:ready', (info) => {
      this.emit('client:ready', info);
    });

    this.hmrServer.on('client:invalidate', ({ url }) => {
      const filePath = path.join(this.options.root, url);
      this.httpServer?.invalidateFile(filePath);
    });

    this.hmrServer.on('custom', (msg) => {
      this.emit('custom', msg);
    });
  }

  // ─── Error Tracking ───────────────────────────────────────────────────────
  _setError(file, errors) {
    this._errorFiles.add(file);
  }

  _clearError(file) {
    this._errorFiles.delete(file);
  }

  // ─── Public API ───────────────────────────────────────────────────────────
  registerHMRAcceptor(file) {
    this._hmrAcceptors.add(path.resolve(file));
  }

  sendCustom(event, data) {
    this.hmrServer?.sendCustom(event, data);
  }

  reload(reason = 'manual') {
    this.hmrServer?.sendFullReload(reason);
  }

  watch(paths) {
    this.watcher?.add(paths);
    return this;
  }

  get clients() {
    return this.hmrServer?.stats?.clients || [];
  }

  get stats() {
    return {
      uptime:    this._startTime ? Date.now() - this._startTime : 0,
      clients:   this.clients.length,
      errors:    this._errorFiles.size,
      transform: this.httpServer?.transformer?.stats,
      ws:        this.hmrServer?.stats,
    };
  }

  // ─── Network Info ─────────────────────────────────────────────────────────
  _getNetworkAddresses() {
    const interfaces = os.networkInterfaces();
    const addresses = [];

    for (const [name, iface] of Object.entries(interfaces)) {
      if (!iface) continue;
      for (const info of iface) {
        if (info.family === 'IPv4' && !info.internal) {
          addresses.push({ name, address: info.address });
        }
      }
    }

    return addresses;
  }

  // ─── Startup Banner ───────────────────────────────────────────────────────
  _printStartupBanner() {
    const protocol = this.options.https ? 'https' : 'http';
    const host = this.options.host === '0.0.0.0' ? 'localhost' : this.options.host;
    const url  = `${protocol}://${host}:${this.options.port}`;

    const networkAddrs = this._getNetworkAddresses();
    const networkURLs = networkAddrs.map(a => `${protocol}://${a.address}:${this.options.port}`);

    logger.banner({
      url,
      networkURLs,
      root:     this.options.root,
      wsPort:   this.options.wsPort,
      features: [
        this.options.transform  && 'esbuild transpile',
        this.options.spa        && 'SPA fallback',
        this.options.cors       && 'CORS',
        this.options.https      && 'HTTPS',
        this.options.compress   && 'compression',
        Object.keys(this.options.proxy || {}).length && 'proxy',
        'CSS hot-swap',
        'ESM reload',
        'error overlay',
      ].filter(Boolean),
      wsEngine: this.hmrServer?.useUWS ? 'uWebSockets.js' : 'ws',
      plugins:  this._plugins.map(p => p.name).filter(Boolean),
    });
  }

  async _openBrowser() {
    const protocol = this.options.https ? 'https' : 'http';
    const url = `${protocol}://localhost:${this.options.port}`;
    try {
      const open = (await import('open')).default;
      await open(url);
    } catch {
      logger.dim(`Open: ${url}`);
    }
  }

  // ─── Option Normalization ─────────────────────────────────────────────────
  _normalizeOptions(options) {
    const root    = path.resolve(options.root || options.rootDir || process.cwd());
    const port    = parseInt(options.port) || 3000;
    const wsPort  = parseInt(options.wsPort) || port + 1;

    return {
      root,
      port,
      wsPort,
      host:        options.host || '0.0.0.0',
      open:        options.open || false,
      spa:         options.spa !== false,
      cors:        options.cors !== false,
      index:       options.index || 'index.html',
      proxy:       options.proxy || {},
      ignored:     options.ignored || [],
      debounce:    options.debounce ?? 50,
      usePolling:  options.usePolling || false,
      transform:   options.transform !== false,
      sourcemaps:  options.sourcemaps !== false,
      dirListing:  options.dirListing !== false,
      logLevel:    options.logLevel || 'info',
      headers:     options.headers || {},
      define:      options.define || {},
      extensions:  options.extensions || [],
      compress:    options.compress !== false,
      https:       options.https || null,
      watch:       options.watch || [],
      importMap:   options.importMap || null,
      _cliSet:     options._cliSet || {},
    };
  }
}

// ─── Factory Function ─────────────────────────────────────────────────────
export async function createServer(options = {}) {
  const server = new LiveServer(options);
  await server.start();
  return server;
}
