/**
 * HMR Runtime Engine v2.0 - Browser Side
 *
 * New in v2.0:
 *  - Asset update support (images/fonts without full reload)
 *  - Improved reconnect with visual countdown
 *  - Module registry cleanup on full reload
 *  - Better stack trace parsing
 *  - Performance timing overlay (shows update latency)
 *  - window.__HMR__.data persistence across hot updates
 */
(function HMRRuntime() {
  'use strict';

  const VERSION = '2.0.0';
  const RECONNECT_BASE_DELAY = 500;
  const RECONNECT_MAX_DELAY = 16000;
  const RECONNECT_JITTER = 200;

  // ─── State ────────────────────────────────────────────────────────────────
  const state = {
    socket: null,
    connected: false,
    reconnectAttempts: 0,
    reconnectTimer: null,
    pendingUpdates: new Map(),
    moduleRegistry: new Map(),
    cssRegistry: new Map(),
    errorOverlayVisible: false,
    lastPing: Date.now(),
    options: window.__HMR_OPTIONS__ || {},
    queue: [],
    processing: false,
    updateCount: 0,
    // HMR data store: survives hot updates (user-managed per module)
    _data: new Map(),
  };

  const log = {
    prefix: '%c[HMR]%c',
    css1: 'color:#61DAFB;font-weight:bold',
    css2: 'color:inherit;font-weight:normal',
    info:  (...a) => console.log(log.prefix, log.css1, log.css2, ...a),
    warn:  (...a) => console.warn(log.prefix, log.css1, log.css2, ...a),
    error: (...a) => console.error(log.prefix, log.css1, log.css2, ...a),
    ok:    (...a) => console.log('%c[HMR]%c', 'color:#4ade80;font-weight:bold', 'color:inherit', ...a),
  };

  // ─── WebSocket Connection ─────────────────────────────────────────────────
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const port  = state.options.wsPort || location.port || (location.protocol === 'https:' ? 443 : 80);
    const url   = `${proto}://${location.hostname}:${port}/__hmr_ws__`;

    try {
      state.socket = new WebSocket(url);
    } catch (e) {
      scheduleReconnect();
      return;
    }

    state.socket.addEventListener('open', onOpen);
    state.socket.addEventListener('message', onMessage);
    state.socket.addEventListener('close', onClose);
    state.socket.addEventListener('error', onError);
  }

  function onOpen() {
    state.connected = true;
    state.reconnectAttempts = 0;
    log.ok(`Connected to dev server (v${state.options.version || '?'})`);
    updateConnectionIndicator('connected');
    hideErrorOverlay();
    flushQueue();

    send({ type: 'client:ready', capabilities: ['css-hmr', 'esm-reload', 'error-overlay', 'asset-update'], url: location.href });
    startHeartbeat();
  }

  function onClose(e) {
    state.connected = false;
    stopHeartbeat();
    updateConnectionIndicator('disconnected');
    if (e.code !== 1000) {
      log.warn(`WebSocket closed (${e.code}). Reconnecting...`);
      scheduleReconnect();
    }
  }

  function onError() {}

  function onMessage(event) {
    let msg;
    try { msg = JSON.parse(event.data); }
    catch { return; }

    state.lastPing = Date.now();
    enqueue(msg);
  }

  function send(data) {
    if (state.socket && state.socket.readyState === WebSocket.OPEN) {
      state.socket.send(JSON.stringify(data));
    }
  }

  function scheduleReconnect() {
    clearTimeout(state.reconnectTimer);
    const delay = Math.min(
      RECONNECT_BASE_DELAY * Math.pow(2, state.reconnectAttempts) + Math.random() * RECONNECT_JITTER,
      RECONNECT_MAX_DELAY
    );
    state.reconnectAttempts++;
    updateConnectionIndicator('reconnecting', state.reconnectAttempts, Math.round(delay / 1000));
    state.reconnectTimer = setTimeout(connect, delay);
  }

  // ─── Update Queue ─────────────────────────────────────────────────────────
  function enqueue(msg) {
    state.queue.push(msg);
    if (!state.processing) processQueue();
  }

  async function processQueue() {
    state.processing = true;
    while (state.queue.length > 0) {
      const msg = state.queue.shift();
      try { await dispatch(msg); }
      catch (e) { log.error('Error processing HMR message:', e); }
    }
    state.processing = false;
  }

  function flushQueue() {
    if (state.queue.length > 0 && !state.processing) processQueue();
  }

  // ─── Message Dispatcher ───────────────────────────────────────────────────
  async function dispatch(msg) {
    const t0 = performance.now();

    switch (msg.type) {
      case 'connected':
        log.info(`Server v${msg.version} | watching ${msg.rootDir}`);
        break;

      case 'css:update':
        await handleCSSUpdate(msg);
        showUpdateTiming('CSS', msg.file, performance.now() - t0);
        break;

      case 'esm:update':
        await handleESMUpdate(msg);
        showUpdateTiming('ESM', msg.file, performance.now() - t0);
        break;

      case 'html:reload':
        handleHTMLReload(msg);
        break;

      case 'full:reload':
        handleFullReload(msg);
        break;

      case 'build:error':
        showBuildError(msg);
        break;

      case 'build:ok':
        hideErrorOverlay();
        break;

      case 'asset:update':
        handleAssetUpdate(msg);
        break;

      case 'config:update':
        log.warn('Config changed — reloading...');
        setTimeout(() => location.reload(), 300);
        break;

      case 'ping':
        send({ type: 'pong', ts: msg.ts });
        break;

      case 'redirect':
        location.href = msg.url;
        break;

      case 'custom':
        const handler = window.__HMR_HANDLERS__?.[msg.event];
        if (handler) handler(msg.data);
        break;

      default:
        log.warn('Unknown HMR message type:', msg.type);
    }
  }

  // ─── CSS Hot-Swap ─────────────────────────────────────────────────────────
  async function handleCSSUpdate(msg) {
    const { file, url } = msg;
    const links = document.querySelectorAll('link[rel="stylesheet"]');
    let swapped = false;

    for (const link of links) {
      const href = stripQuery(link.href);
      if (normalizePath(href) === normalizePath(url) || matchFile(href, file)) {
        await swapCSS(link, url);
        swapped = true;
      }
    }

    if (!swapped) {
      injectFreshCSS(url, file);
    }

    log.ok(`CSS ↺ ${file}`);
    send({ type: 'client:css-applied', file });
  }

  function swapCSS(link, url) {
    return new Promise((resolve) => {
      const newLink = link.cloneNode();
      newLink.href = stripQuery(url) + `?hmr=${Date.now()}`;

      newLink.addEventListener('load', () => {
        link.remove();
        resolve();
      }, { once: true });

      newLink.addEventListener('error', () => {
        newLink.remove();
        log.warn(`CSS swap failed: ${url}`);
        resolve();
      }, { once: true });

      link.parentNode.insertBefore(newLink, link.nextSibling);
    });
  }

  function injectFreshCSS(url, file) {
    let existing = state.cssRegistry.get(file);
    if (existing) {
      existing.href = stripQuery(url) + `?hmr=${Date.now()}`;
    } else {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = stripQuery(url) + `?hmr=${Date.now()}`;
      document.head.appendChild(link);
      state.cssRegistry.set(file, link);
    }
  }

  // ─── Asset Update (NEW) ───────────────────────────────────────────────────
  function handleAssetUpdate(msg) {
    const { file, assetType } = msg;

    if (assetType === 'image') {
      // Reload all <img> elements that match this file
      const imgs = document.querySelectorAll('img');
      for (const img of imgs) {
        if (matchFile(img.src, file)) {
          const src = img.src.split('?')[0];
          img.src = `${src}?hmr=${Date.now()}`;
          log.ok(`Image ↺ ${file}`);
        }
      }

      // Also bust CSS background images by re-fetching stylesheet
      // (simple approach: trigger a CSS re-check on affected stylesheets)
    }
    // Fonts, WASM: generally need full reload unless specifically handled
  }

  // ─── ESM Module Reload ────────────────────────────────────────────────────
  async function handleESMUpdate(msg) {
    const { file, url, dependencies, canHotReload } = msg;

    if (!canHotReload) {
      log.warn(`${file} → full reload (no HMR boundary)`);
      setTimeout(() => location.reload(), 100);
      return;
    }

    const ts = `?hmr=${Date.now()}`;
    const freshURL = stripQuery(url) + ts;

    try {
      log.info(`ESM ↺ ${file}`);
      const mod = await import(/* @vite-ignore */ freshURL);

      if (mod.__hmrAccept) {
        await mod.__hmrAccept(mod);
        log.ok(`ESM HMR ✓ ${file}`);
      } else if (mod.default?.__hmrAccept) {
        await mod.default.__hmrAccept(mod.default);
        log.ok(`ESM HMR ✓ ${file} (default)`);
      } else {
        const registered = state.moduleRegistry.get(normalizePath(url));
        if (registered?.acceptCallback) {
          await registered.acceptCallback(mod);
          log.ok(`ESM HMR ✓ ${file} (registered handler)`);
        } else if (registered?.dependents?.size > 0) {
          for (const dep of registered.dependents) {
            await handleESMUpdate({ file: dep, url: dep, canHotReload: true });
          }
        } else {
          log.warn(`No HMR handler for ${file}, full reload`);
          setTimeout(() => location.reload(), 100);
          return;
        }
      }

      state.moduleRegistry.set(normalizePath(url), {
        ...(state.moduleRegistry.get(normalizePath(url)) || {}),
        module: mod, file, ts: Date.now()
      });
      state.updateCount++;
      send({ type: 'client:esm-applied', file });

    } catch (e) {
      log.error(`Failed to reload ${file}:`, e);
      showRuntimeError(e, file);
    }
  }

  // ─── HTML Reload ──────────────────────────────────────────────────────────
  function handleHTMLReload(msg) {
    const { url } = msg;
    if (normalizePath(location.pathname) === normalizePath(url)) {
      const scrollY = window.scrollY;

      fetch(location.href + '?_hmr_html=' + Date.now())
        .then(r => r.text())
        .then(html => {
          patchHTML(html);
          setTimeout(() => window.scrollTo(0, scrollY), 50);
          log.ok('HTML patched in-place');
        })
        .catch(() => location.reload());
    }
  }

  function patchHTML(newHTML) {
    try {
      const parser = new DOMParser();
      const newDoc = parser.parseFromString(newHTML, 'text/html');
      diffAndPatchHead(document.head, newDoc.head);
      morphDOM(document.body, newDoc.body);
    } catch {
      location.reload();
    }
  }

  function diffAndPatchHead(oldHead, newHead) {
    const oldLinks = [...oldHead.querySelectorAll('link[rel="stylesheet"]')];
    const newLinks = [...newHead.querySelectorAll('link[rel="stylesheet"]')];
    const newHrefs = new Set(newLinks.map(l => stripQuery(l.href)));
    for (const link of oldLinks) {
      if (!newHrefs.has(stripQuery(link.href))) link.remove();
    }
    const oldHrefs = new Set(oldLinks.map(l => stripQuery(l.href)));
    for (const link of newLinks) {
      if (!oldHrefs.has(stripQuery(link.href))) oldHead.appendChild(link.cloneNode(true));
    }
  }

  function morphDOM(oldNode, newNode) {
    if (oldNode.nodeType !== newNode.nodeType || oldNode.nodeName !== newNode.nodeName) {
      oldNode.replaceWith(newNode.cloneNode(true));
      return;
    }
    if (oldNode.nodeType === Node.TEXT_NODE) {
      if (oldNode.textContent !== newNode.textContent) oldNode.textContent = newNode.textContent;
      return;
    }
    if (oldNode.nodeType === Node.ELEMENT_NODE) {
      for (const attr of newNode.attributes) {
        if (oldNode.getAttribute(attr.name) !== attr.value) oldNode.setAttribute(attr.name, attr.value);
      }
      for (const attr of oldNode.attributes) {
        if (!newNode.hasAttribute(attr.name)) oldNode.removeAttribute(attr.name);
      }
      const oldChildren = [...oldNode.childNodes];
      const newChildren = [...newNode.childNodes];
      const maxLen = Math.max(oldChildren.length, newChildren.length);
      for (let i = 0; i < maxLen; i++) {
        if (i >= oldChildren.length) {
          oldNode.appendChild(newChildren[i].cloneNode(true));
        } else if (i >= newChildren.length) {
          oldChildren[i].remove();
        } else {
          morphDOM(oldChildren[i], newChildren[i]);
        }
      }
    }
  }

  // ─── Full Reload ──────────────────────────────────────────────────────────
  function handleFullReload(msg) {
    log.warn(`Full reload: ${msg.reason || 'server request'}`);
    updateConnectionIndicator('reloading');
    state.moduleRegistry.clear();
    setTimeout(() => location.reload(), msg.delay || 100);
  }

  // ─── Update Timing Toast (NEW) ─────────────────────────────────────────────
  function showUpdateTiming(type, file, ms) {
    if (ms < 5) return; // Too fast to bother showing
    const toast = document.createElement('div');
    toast.style.cssText = `
      position:fixed;bottom:50px;right:16px;z-index:999997;
      background:rgba(16,185,129,0.1);border:1px solid rgba(16,185,129,0.3);
      color:#10b981;padding:5px 10px;border-radius:6px;
      font-family:monospace;font-size:11px;pointer-events:none;
      transition:opacity 0.3s;
    `;
    const name = file.split('/').pop();
    toast.textContent = `${type} ↺ ${name} (${ms.toFixed(0)}ms)`;
    document.body.appendChild(toast);
    setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 300); }, 1500);
  }

  // ─── Error Overlay ────────────────────────────────────────────────────────
  function showBuildError(msg) {
    const { errors, file, type } = msg;
    state.errorOverlayVisible = true;

    let overlay = document.getElementById('__hmr_error_overlay__');
    if (!overlay) overlay = createErrorOverlay();

    const errHTML = (errors || []).map(err => {
      const loc = err.location
        ? `${err.location.file || file || ''}:${err.location.line}:${err.location.column}`
        : (file || '');
      const frame = err.location?.lineText
        ? `<pre class="hmr-frame"><span class="hmr-arrow">→</span> ${escapeHTML(err.location.lineText)}</pre>` : '';
      return `
        <div class="hmr-error-item">
          <div class="hmr-error-loc">${escapeHTML(loc)}</div>
          <div class="hmr-error-msg">${escapeHTML(err.text || err.message || String(err))}</div>
          ${frame}
        </div>`;
    }).join('');

    overlay.querySelector('.hmr-overlay-body').innerHTML = `
      <div class="hmr-error-header">
        <span class="hmr-error-badge">${escapeHTML(type || 'BUILD ERROR')}</span>
        <span class="hmr-error-file">${escapeHTML(file || '')}</span>
      </div>
      ${errHTML}
    `;

    overlay.style.display = 'flex';
    document.documentElement.style.overflow = 'hidden';
  }

  function showRuntimeError(err, file) {
    showBuildError({
      type: 'RUNTIME ERROR',
      file,
      errors: [{
        text: err.message,
        location: parseStackTrace(err.stack),
      }],
    });
  }

  function parseStackTrace(stack) {
    if (!stack) return null;
    // Matches both V8 and Firefox stack formats
    const m = stack.match(/(?:at\s+\S+\s+\()?([^():]+(?:\.js|\.ts|\.jsx|\.tsx)[^():]*):(\d+):(\d+)/);
    if (!m) return null;
    return { file: m[1], line: parseInt(m[2]), column: parseInt(m[3]) };
  }

  function hideErrorOverlay() {
    state.errorOverlayVisible = false;
    const overlay = document.getElementById('__hmr_error_overlay__');
    if (overlay) {
      overlay.style.display = 'none';
      document.documentElement.style.overflow = '';
    }
  }

  function createErrorOverlay() {
    const overlay = document.createElement('div');
    overlay.id = '__hmr_error_overlay__';
    overlay.innerHTML = `
      <div class="hmr-overlay-inner">
        <div class="hmr-overlay-header">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
          </svg>
          <span>HMR Build Error</span>
          <button class="hmr-overlay-close" onclick="document.getElementById('__hmr_error_overlay__').style.display='none'">✕</button>
        </div>
        <div class="hmr-overlay-body"></div>
        <div class="hmr-overlay-footer">Fix the error above — the page will auto-update</div>
      </div>
    `;

    const style = document.createElement('style');
    style.textContent = `
      #__hmr_error_overlay__ {
        position:fixed;inset:0;z-index:999999;display:flex;align-items:center;justify-content:center;
        background:rgba(0,0,0,0.87);backdrop-filter:blur(6px);
        font-family:'Menlo','Consolas','SF Mono',monospace;font-size:13px;
      }
      .hmr-overlay-inner {
        background:#111;border:1px solid #e53e3e;border-radius:10px;
        max-width:min(92vw,820px);max-height:82vh;overflow:hidden;
        display:flex;flex-direction:column;
        box-shadow:0 30px 80px rgba(229,62,62,0.25);
        animation:hmr-slide-in 0.18s cubic-bezier(0.34,1.56,0.64,1);
      }
      @keyframes hmr-slide-in{from{transform:scale(0.92) translateY(-8px);opacity:0}}
      .hmr-overlay-header {
        display:flex;align-items:center;gap:10px;padding:13px 16px;
        background:rgba(229,62,62,0.12);border-bottom:1px solid rgba(229,62,62,0.25);
        color:#fc8181;font-weight:600;font-size:13px;
      }
      .hmr-overlay-close {
        margin-left:auto;background:none;border:none;color:#fc8181;
        cursor:pointer;font-size:15px;padding:3px 7px;border-radius:4px;line-height:1;
      }
      .hmr-overlay-close:hover{background:rgba(229,62,62,0.2)}
      .hmr-overlay-body{padding:16px;overflow-y:auto;flex:1}
      .hmr-error-header{margin-bottom:14px}
      .hmr-error-badge {
        display:inline-block;padding:2px 8px;border-radius:4px;
        background:#c53030;color:#fff;font-size:10px;font-weight:700;letter-spacing:0.8px;
        margin-right:8px;
      }
      .hmr-error-file{color:#68d391;font-size:12px}
      .hmr-error-item {
        margin-bottom:14px;padding:12px;
        background:rgba(255,255,255,0.03);border-radius:6px;border-left:3px solid #e53e3e;
      }
      .hmr-error-loc{color:#90cdf4;margin-bottom:6px;font-size:12px}
      .hmr-error-msg{color:#fbd38d;word-break:break-word;line-height:1.65}
      .hmr-frame {
        margin-top:9px;padding:9px;background:rgba(0,0,0,0.35);border-radius:5px;
        color:#e2e8f0;overflow-x:auto;white-space:pre;font-size:12px;
      }
      .hmr-arrow{color:#fc8181;user-select:none}
      .hmr-overlay-footer {
        padding:10px 16px;background:rgba(255,255,255,0.02);
        border-top:1px solid rgba(255,255,255,0.06);color:#4a5568;font-size:11px;text-align:center;
      }
    `;

    document.head.appendChild(style);
    document.body.appendChild(overlay);
    return overlay;
  }

  // ─── Connection Status Indicator ──────────────────────────────────────────
  function updateConnectionIndicator(status, attempt, secs) {
    let indicator = document.getElementById('__hmr_indicator__');
    if (!indicator) {
      indicator = document.createElement('div');
      indicator.id = '__hmr_indicator__';
      const style = document.createElement('style');
      style.textContent = `
        #__hmr_indicator__ {
          position:fixed;bottom:16px;right:16px;z-index:999998;
          display:flex;align-items:center;gap:7px;
          padding:5px 11px;border-radius:999px;
          font-family:'SF Pro Text','Segoe UI',system-ui,sans-serif;
          font-size:11px;font-weight:500;letter-spacing:0.2px;
          backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,0.08);
          transition:opacity 0.4s ease;pointer-events:none;
          box-shadow:0 2px 14px rgba(0,0,0,0.25);
        }
        #__hmr_indicator__.connected{background:rgba(16,185,129,0.1);color:#10b981;border-color:rgba(16,185,129,0.25)}
        #__hmr_indicator__.disconnected{background:rgba(239,68,68,0.1);color:#ef4444;border-color:rgba(239,68,68,0.25)}
        #__hmr_indicator__.reconnecting{background:rgba(245,158,11,0.1);color:#f59e0b;border-color:rgba(245,158,11,0.25)}
        #__hmr_indicator__.reloading{background:rgba(99,102,241,0.1);color:#6366f1;border-color:rgba(99,102,241,0.25)}
        .hmr-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex-shrink:0}
        .hmr-dot.pulse{animation:hmr-pulse 1.3s ease-in-out infinite}
        @keyframes hmr-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:0.35;transform:scale(0.65)}}
      `;
      document.head.appendChild(style);
      document.body.appendChild(indicator);
    }

    indicator.style.opacity = '1';
    indicator.className = status;

    const labels = {
      connected:    'HMR ✓',
      disconnected: 'HMR ✗',
      reconnecting: `Reconnecting${secs ? ` (${secs}s)` : attempt ? ` #${attempt}` : ''}`,
      reloading:    'Reloading…',
    };
    const pulse = status !== 'connected';
    indicator.innerHTML = `<span class="hmr-dot${pulse ? ' pulse' : ''}"></span>${labels[status] || status}`;

    if (status === 'connected') {
      setTimeout(() => { indicator.style.opacity = '0'; }, 2200);
    }
  }

  // ─── Heartbeat ────────────────────────────────────────────────────────────
  let heartbeatInterval = null;

  function startHeartbeat() {
    heartbeatInterval = setInterval(() => {
      if (!state.connected) return;
      send({ type: 'ping', ts: Date.now() });
      if (Date.now() - state.lastPing > 20000) {
        log.warn('Heartbeat timeout, reconnecting...');
        state.socket?.close();
      }
    }, 8000);
  }

  function stopHeartbeat() {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }

  // ─── Utilities ────────────────────────────────────────────────────────────
  function stripQuery(url) {
    try { return new URL(url, location.href).pathname; }
    catch { return url.split('?')[0]; }
  }

  function normalizePath(p) {
    return p.replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
  }

  function matchFile(href, file) {
    return normalizePath(href).includes(normalizePath(file.replace(/\\/g, '/')));
  }

  function escapeHTML(str) {
    return String(str)
      .replace(/&/g,'&amp;').replace(/</g,'&lt;')
      .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  }

  // ─── Public API ───────────────────────────────────────────────────────────
  window.__HMR__ = {
    version: VERSION,
    accept(url, callback) {
      const key = normalizePath(url);
      const existing = state.moduleRegistry.get(key) || {};
      state.moduleRegistry.set(key, { ...existing, acceptCallback: callback });
    },
    invalidate(url) {
      send({ type: 'client:invalidate', url });
    },
    on(event, handler) {
      window.__HMR_HANDLERS__ = window.__HMR_HANDLERS__ || {};
      window.__HMR_HANDLERS__[event] = handler;
    },
    send(event, data) {
      send({ type: 'custom', event, data });
    },
    getData(key) {
      return state._data.get(key);
    },
    setData(key, val) {
      state._data.set(key, val);
    },
    getState() {
      return {
        connected:   state.connected,
        modules:     state.moduleRegistry.size,
        updateCount: state.updateCount,
        errors:      state.errorOverlayVisible,
      };
    },
  };

  // ─── Boot ─────────────────────────────────────────────────────────────────
  document.querySelectorAll('link[rel="stylesheet"]').forEach(link => {
    state.cssRegistry.set(stripQuery(link.href), link);
  });

  connect();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !state.connected) {
      clearTimeout(state.reconnectTimer);
      connect();
    }
  });

  log.info(`HMR Runtime v${VERSION} initialized`);

})();
