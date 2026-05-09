/**
 * HTTP Server v2.0 — Fastify-based with:
 * - Static file serving with correct MIME types
 * - On-the-fly esbuild transpilation for JS/TS/JSX/TSX
 * - CSS serving (with optional transform)
 * - HMR runtime injection into HTML
 * - Proxy support (API forwarding)
 * - SPA fallback routing
 * - Brotli / Gzip compression
 * - CORS headers
 * - Range requests for media
 * - ETag caching
 * - Directory listing
 * - Import map injection
 * - HTTPS support
 * - Custom 404 page with directory suggestion
 */

import Fastify from 'fastify';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { createReadStream } from 'fs';
import { promisify } from 'util';
import mime from 'mime-types';
import { Transformer, TransformError } from './transformer.js';

const brotliCompress = promisify(zlib.brotliCompress);
const gzipCompress   = promisify(zlib.gzip);

const HMR_RUNTIME_COMMENT = '<!-- __HMR_INJECT__ -->';
const CACHE_CONTROL_STATIC = 'no-cache, must-revalidate';

// Extensions worth compressing
const COMPRESSIBLE_TYPES = /^(text\/|application\/(javascript|json|xml|wasm|manifest))/;

export class HTTPServer {
  constructor(options = {}) {
    this.options = {
      root:        options.root || process.cwd(),
      port:        options.port || 3000,
      host:        options.host || '0.0.0.0',
      wsPort:      options.wsPort || (options.port ? options.port + 1 : 3001),
      cors:        options.cors !== false,
      spa:         options.spa !== false,
      index:       options.index || 'index.html',
      proxy:       options.proxy || {},
      headers:     options.headers || {},
      compress:    options.compress !== false,
      dirListing:  options.dirListing !== false,
      https:       options.https || null,
      logLevel:    options.logLevel || 'warn',
      transform:   options.transform !== false,
      hmrScript:   options.hmrScript || '',
      importMap:   options.importMap || null,
      ...options,
    };

    this.transformer = new Transformer({
      root:       this.options.root,
      sourcemaps: this.options.sourcemaps !== false,
      minify:     false,
      define:     options.define,
      tsconfig:   options.tsconfig,
    });

    this.hmrServer   = null;
    this.fastify     = null;
    this._buildErrors = new Map();
    this._compressCache = new Map(); // etag → compressed buffer
  }

  // ─── Initialize Fastify ───────────────────────────────────────────────────
  async init() {
    const fastifyOpts = {
      logger: {
        level: this.options.logLevel === 'info' ? 'warn' : (this.options.logLevel || 'warn'),
      },
      trustProxy: true,
    };

    // HTTPS
    if (this.options.https) {
      fastifyOpts.https = this.options.https;
    }

    this.fastify = Fastify(fastifyOpts);

    // Global error handler
    this.fastify.setErrorHandler((error, request, reply) => {
      if (error.statusCode) {
        reply.status(error.statusCode).send({ error: error.message });
      } else {
        console.error('[server]', error);
        reply.status(500).send({ error: 'Internal Server Error' });
      }
    });

    // Hooks
    this.fastify.addHook('onRequest', async (request, reply) => {
      // CORS
      if (this.options.cors) {
        reply.header('Access-Control-Allow-Origin', '*');
        reply.header('Access-Control-Allow-Methods', 'GET,HEAD,OPTIONS');
        reply.header('Access-Control-Allow-Headers', '*');
      }
      // Custom headers
      for (const [k, v] of Object.entries(this.options.headers)) {
        reply.header(k, v);
      }
      if (request.method === 'OPTIONS') {
        reply.status(204).send();
      }
    });

    // Register routes
    await this._registerProxyRoutes();
    await this._registerHMRStatusRoute();
    await this._registerStaticRoutes();

    return this;
  }

  // ─── Proxy Routes ─────────────────────────────────────────────────────────
  async _registerProxyRoutes() {
    const proxyEntries = Object.entries(this.options.proxy || {});
    if (proxyEntries.length === 0) return;

    let undici;
    try {
      undici = await import('undici');
    } catch {
      console.warn('[server] undici not available, proxy disabled');
      return;
    }

    for (const [prefix, target] of proxyEntries) {
      const targetURL = new URL(target);

      this.fastify.all(`${prefix}/*`, async (request, reply) => {
        const upstream = `${targetURL.origin}${request.url}`;
        try {
          const resp = await undici.fetch(upstream, {
            method:  request.method,
            headers: { ...request.headers, host: targetURL.host },
            body:    ['GET','HEAD'].includes(request.method) ? null : request.body,
            redirect: 'follow',
          });

          reply.status(resp.status);
          for (const [k,v] of resp.headers) reply.header(k,v);
          reply.send(Buffer.from(await resp.arrayBuffer()));
        } catch (e) {
          reply.status(502).send({ error: 'Bad Gateway', detail: e.message });
        }
      });
    }
  }

  // ─── HMR / Dev Routes ─────────────────────────────────────────────────────
  async _registerHMRStatusRoute() {
    this.fastify.get('/__live_server_status__', async (request, reply) => {
      reply.header('Content-Type', 'application/json');
      return {
        status:   'running',
        version:  '2.0.0',
        root:     this.options.root,
        port:     this.options.port,
        wsPort:   this.options.wsPort,
        ws:       this.hmrServer?.stats || null,
        transform: this.transformer.stats,
        errors:   [...this._buildErrors.entries()].map(([f, e]) => ({ file: f, errors: e })),
        uptime:   process.uptime(),
        memory:   process.memoryUsage(),
      };
    });

    // HMR runtime script endpoint
    this.fastify.get('/__hmr_runtime__.js', async (request, reply) => {
      reply.header('Content-Type', 'application/javascript; charset=utf-8');
      reply.header('Cache-Control', 'no-store');
      return this.options.hmrScript || '/* HMR runtime not loaded */';
    });

    // Favicon fallback
    this.fastify.get('/favicon.ico', async (request, reply) => {
      const faviconPath = path.join(this.options.root, 'favicon.ico');
      if (fs.existsSync(faviconPath)) {
        return reply.type('image/x-icon').send(fs.readFileSync(faviconPath));
      }
      // Return a minimal transparent 1x1 favicon instead of 204
      const miniFavicon = Buffer.from(
        'AAABAAEAAQEAAAEAGAAwAAAAFgAAACgAAAABAAAAAgAAAAEAGAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAACAgIAAAAA=',
        'base64'
      );
      reply.type('image/x-icon').send(miniFavicon);
    });
  }

  // ─── Static File Routes ───────────────────────────────────────────────────
  async _registerStaticRoutes() {
    this.fastify.get('/*', async (request, reply) => {
      let urlPath = decodeURIComponent(request.url.split('?')[0]);

      const filePath = this._resolveFile(urlPath);
      if (!filePath) {
        return this._handleNotFound(request, reply, urlPath);
      }

      const stat = fs.statSync(filePath);

      // Directory
      if (stat.isDirectory()) {
        const index = path.join(filePath, this.options.index);
        if (fs.existsSync(index)) {
          return this._serveHTML(index, request, reply);
        } else if (this.options.dirListing) {
          return this._serveDirectoryListing(filePath, urlPath, reply);
        } else {
          return reply.status(403).send('Forbidden');
        }
      }

      const ext = path.extname(filePath).toLowerCase();

      // Route by file type
      if (ext === '.html' || ext === '.htm') {
        return this._serveHTML(filePath, request, reply);
      }

      if (['.js','.mjs','.ts','.tsx','.jsx'].includes(ext) && this.options.transform) {
        return this._serveESM(filePath, request, reply);
      }

      if (ext === '.css' && this.options.transform) {
        return this._serveCSS(filePath, request, reply);
      }

      return this._serveStatic(filePath, stat, request, reply);
    });
  }

  // ─── HTML Serving with HMR + Import Map Injection ─────────────────────────
  async _serveHTML(filePath, request, reply) {
    let html = fs.readFileSync(filePath, 'utf8');

    html = this._injectHMR(html);
    html = this._injectImportMap(html);

    reply
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(html);
  }

  _injectHMR(html) {
    const wsPort = this.options.wsPort;
    const script = `
<script>
window.__HMR_OPTIONS__ = { wsPort: ${wsPort}, version: '2.0.0' };
</script>
<script src="/__hmr_runtime__.js" defer></script>`;

    if (html.includes(HMR_RUNTIME_COMMENT)) {
      return html.replace(HMR_RUNTIME_COMMENT, script);
    }
    if (html.includes('</head>')) {
      return html.replace('</head>', `${script}\n</head>`);
    }
    if (html.includes('<body')) {
      return html.replace(/(<body[^>]*>)/, `$1${script}`);
    }
    return script + html;
  }

  _injectImportMap(html) {
    if (!this.options.importMap) return html;

    const mapPath = path.join(this.options.root, this.options.importMap);
    if (!fs.existsSync(mapPath)) return html;

    try {
      const map = fs.readFileSync(mapPath, 'utf8');
      const tag = `<script type="importmap">\n${map}\n</script>`;

      // Must be before any module scripts
      if (html.includes('<script type="module"')) {
        return html.replace('<script type="module"', `${tag}\n<script type="module"`);
      }
      if (html.includes('</head>')) {
        return html.replace('</head>', `${tag}\n</head>`);
      }
    } catch {}

    return html;
  }

  // ─── ESM Serving with esbuild ─────────────────────────────────────────────
  async _serveESM(filePath, request, reply) {
    try {
      const result = await this.transformer.transform(filePath);
      const etag   = this._etag(result.code);

      if (request.headers['if-none-match'] === etag) {
        return reply.status(304).send();
      }

      if (this.hmrServer && result.imports.length > 0) {
        this.emit?.('module:imports', { file: filePath, imports: result.imports });
      }

      this._buildErrors.delete(filePath);

      const body = await this._maybeCompress(result.code, request, reply, 'application/javascript; charset=utf-8');
      reply
        .header('Cache-Control', CACHE_CONTROL_STATIC)
        .header('ETag', etag)
        .header('X-Source-File', path.relative(this.options.root, filePath))
        .send(body);

    } catch (e) {
      if (e instanceof TransformError) {
        this._buildErrors.set(filePath, e.errors);
        this.hmrServer?.sendBuildError(e.errors, path.relative(this.options.root, filePath));
        reply
          .header('Content-Type', 'application/javascript; charset=utf-8')
          .status(200)
          .send(`/* Transform error: ${e.message.replace(/\*\//g,'')} */\nconsole.error('[HMR] Transform error in ${path.basename(filePath)}');`);
      } else {
        throw e;
      }
    }
  }

  // ─── CSS Serving ──────────────────────────────────────────────────────────
  async _serveCSS(filePath, request, reply) {
    try {
      const result = await this.transformer.transformCSS(filePath);
      const etag   = this._etag(result.code);

      if (request.headers['if-none-match'] === etag) {
        return reply.status(304).send();
      }

      const body = await this._maybeCompress(result.code, request, reply, 'text/css; charset=utf-8');
      reply
        .header('Cache-Control', CACHE_CONTROL_STATIC)
        .header('ETag', etag)
        .send(body);

    } catch (e) {
      reply
        .header('Content-Type', 'text/css; charset=utf-8')
        .send(fs.readFileSync(filePath, 'utf8'));
    }
  }

  // ─── Generic Static File Serving ─────────────────────────────────────────
  async _serveStatic(filePath, stat, request, reply) {
    const ext      = path.extname(filePath).toLowerCase();
    const mimeType = mime.lookup(ext) || 'application/octet-stream';
    const etag     = `"${stat.size}-${stat.mtimeMs}"`;

    if (request.headers['if-none-match'] === etag) {
      return reply.status(304).send();
    }

    // Range requests for media
    const range = request.headers.range;
    if (range && /^(video|audio|application\/octet)/.test(mimeType)) {
      return this._serveRange(filePath, stat, range, mimeType, reply);
    }

    reply
      .header('Content-Type', mimeType)
      .header('Content-Length', stat.size)
      .header('Cache-Control', this._cacheControl(ext))
      .header('ETag', etag)
      .send(createReadStream(filePath));
  }

  // ─── Compression Helper ───────────────────────────────────────────────────
  async _maybeCompress(content, request, reply, contentType) {
    if (!this.options.compress) {
      reply.header('Content-Type', contentType);
      return content;
    }

    const accept = request.headers['accept-encoding'] || '';
    const buf    = Buffer.isBuffer(content) ? content : Buffer.from(content);

    if (accept.includes('br')) {
      try {
        const compressed = await brotliCompress(buf);
        reply
          .header('Content-Type', contentType)
          .header('Content-Encoding', 'br')
          .header('Vary', 'Accept-Encoding');
        return compressed;
      } catch {}
    }

    if (accept.includes('gzip')) {
      try {
        const compressed = await gzipCompress(buf);
        reply
          .header('Content-Type', contentType)
          .header('Content-Encoding', 'gzip')
          .header('Vary', 'Accept-Encoding');
        return compressed;
      } catch {}
    }

    reply.header('Content-Type', contentType);
    return content;
  }

  // ─── Range Request Support ────────────────────────────────────────────────
  _serveRange(filePath, stat, range, mimeType, reply) {
    const parts  = range.replace('bytes=', '').split('-');
    const start  = parseInt(parts[0], 10);
    const end    = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
    const length = end - start + 1;

    reply
      .status(206)
      .header('Content-Range', `bytes ${start}-${end}/${stat.size}`)
      .header('Accept-Ranges', 'bytes')
      .header('Content-Length', length)
      .header('Content-Type', mimeType)
      .send(createReadStream(filePath, { start, end }));
  }

  // ─── SPA Fallback / 404 ───────────────────────────────────────────────────
  async _handleNotFound(request, reply, urlPath) {
    if (this.options.spa && !path.extname(urlPath)) {
      const index = path.join(this.options.root, this.options.index);
      if (fs.existsSync(index)) {
        return this._serveHTML(index, request, reply);
      }
    }

    reply.status(404).type('text/html').send(this._404Page(urlPath));
  }

  _404Page(urlPath) {
    // Suggest similar files if possible
    let suggestion = '';
    try {
      const entries = fs.readdirSync(this.options.root);
      const name = path.basename(urlPath);
      const close = entries.find(e => e.toLowerCase().includes(name.toLowerCase().replace(/\.[^.]+$/, '')));
      if (close) suggestion = `<p class="hint">Did you mean: <a href="/${close}">${close}</a>?</p>`;
    } catch {}

    return `<!DOCTYPE html>
<html>
<head><title>404 — Not Found</title>
<style>
  *{box-sizing:border-box}
  body{font-family:'SF Mono','Fira Code',monospace;background:#0d0d0d;color:#eee;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
  .box{text-align:center;padding:2rem}
  h1{font-size:7rem;margin:0;color:#1a1a1a;text-shadow:0 0 40px rgba(97,218,251,0.15)}
  p{color:#555}
  .hint{margin-top:1rem;font-size:14px}
  code,a{background:#111;padding:4px 10px;border-radius:6px;color:#61dafb;text-decoration:none;border:1px solid #1e1e1e}
  a:hover{border-color:#61dafb}
  .badge{margin-top:3rem;font-size:11px;color:#2a2a2a}
</style></head>
<body><div class="box">
  <h1>404</h1>
  <p>Not found: <code>${urlPath}</code></p>
  ${suggestion}
  <p class="badge">⚡ live-server v2.0 / HMR active</p>
</div></body>
</html>`;
  }

  // ─── Directory Listing ────────────────────────────────────────────────────
  _serveDirectoryListing(dirPath, urlPath, reply) {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true })
      .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));

    const rows = entries.map(e => {
      const href  = `${urlPath}/${e.name}`.replace(/\/+/g, '/');
      const icon  = e.isDirectory() ? '📁' : '📄';
      const stat  = fs.statSync(path.join(dirPath, e.name));
      const size  = e.isDirectory() ? '—' : formatBytes(stat.size);
      const ext   = path.extname(e.name).slice(1) || (e.isDirectory() ? 'dir' : '');
      return `<tr><td>${icon} <a href="${href}">${e.name}${e.isDirectory() ? '/' : ''}</a></td><td><span class="ext">${ext}</span></td><td>${size}</td><td>${stat.mtime.toLocaleString()}</td></tr>`;
    }).join('\n');

    reply.header('Content-Type', 'text/html; charset=utf-8').send(`
<!DOCTYPE html><html><head><title>Index of ${urlPath}</title>
<style>
  *{box-sizing:border-box}
  body{font-family:'SF Mono','Fira Code',monospace;background:#0d0d0d;color:#ccc;padding:2rem;margin:0}
  h1{color:#61dafb;font-size:1.1rem;margin:0 0 1rem;display:flex;align-items:center;gap:8px}
  h1 span{color:#333}
  table{width:100%;border-collapse:collapse}
  td,th{text-align:left;padding:7px 14px;border-bottom:1px solid #111}
  th{color:#444;font-size:11px;letter-spacing:0.5px;text-transform:uppercase}
  a{color:#61dafb;text-decoration:none}
  a:hover{text-decoration:underline}
  .ext{background:#111;padding:2px 6px;border-radius:4px;font-size:11px;color:#555}
  tr:hover{background:#0f0f0f}
  .badge{margin-top:2rem;font-size:11px;color:#1a1a1a}
</style></head>
<body>
<h1>📂 <span>Index of</span> ${urlPath}</h1>
<table><tr><th>Name</th><th>Type</th><th>Size</th><th>Modified</th></tr>
${urlPath !== '/' ? `<tr><td>📁 <a href="${path.dirname(urlPath) || '/'}">..</a></td><td></td><td>—</td><td></td></tr>` : ''}
${rows}
</table>
<div class="badge">⚡ live-server v2.0</div>
</body></html>`);
  }

  // ─── File Resolution ──────────────────────────────────────────────────────
  _resolveFile(urlPath) {
    const safe = path.normalize(urlPath).replace(/^(\.\.[\\/])+/, '');
    const abs  = path.join(this.options.root, safe);

    if (!abs.startsWith(this.options.root)) return null;
    if (fs.existsSync(abs)) return abs;

    // Try adding extensions for extensionless imports
    for (const ext of ['.html', '.htm']) {
      if (fs.existsSync(abs + ext)) return abs + ext;
    }

    return null;
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────
  _etag(content) {
    return '"' + crypto.createHash('md5').update(content).digest('hex').slice(0,16) + '"';
  }

  _cacheControl(ext) {
    const immutable = ['.woff','.woff2','.ttf','.otf'];
    if (immutable.includes(ext)) return 'public, max-age=31536000, immutable';
    return CACHE_CONTROL_STATIC;
  }

  invalidateFile(filePath) {
    this.transformer.invalidate(filePath);
    this._buildErrors.delete(filePath);
  }

  // ─── Start / Stop ─────────────────────────────────────────────────────────
  async start() {
    await this.fastify.listen({ port: this.options.port, host: this.options.host });
    return this;
  }

  async stop() {
    await this.fastify.close();
  }

  get address() {
    return this.fastify?.server?.address();
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)}MB`;
}
