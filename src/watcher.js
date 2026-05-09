/**
 * Watcher v2.0 — chokidar wrapper with:
 * - Debouncing, module graph tracking
 * - Intelligent change classification
 * - Extra watch paths support
 * - Deleted file handling (clears graph entries)
 * - Better symlink support
 */

import chokidar from 'chokidar';
import path from 'path';
import EventEmitter from 'events';

// File categories
const FILE_TYPES = {
  CSS:    ['.css', '.scss', '.sass', '.less', '.styl', '.pcss'],
  ESM:    ['.js', '.mjs', '.ts', '.tsx', '.jsx', '.cjs'],
  HTML:   ['.html', '.htm', '.xhtml', '.svelte', '.vue'],
  IMAGE:  ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.avif', '.ico', '.bmp', '.tiff'],
  FONT:   ['.woff', '.woff2', '.ttf', '.otf', '.eot'],
  JSON:   ['.json', '.jsonc', '.json5'],
  CONFIG: ['vite.config', 'webpack.config', 'rollup.config', 'tsconfig', '.babelrc', '.eslintrc', 'postcss.config', 'tailwind.config', '.env'],
  WASM:   ['.wasm'],
};

function classifyFile(filePath) {
  const ext  = path.extname(filePath).toLowerCase();
  const base = path.basename(filePath).toLowerCase();

  if (FILE_TYPES.CONFIG.some(c => base.includes(c))) return 'config';
  if (FILE_TYPES.CSS.includes(ext))   return 'css';
  if (FILE_TYPES.ESM.includes(ext))   return 'esm';
  if (FILE_TYPES.HTML.includes(ext))  return 'html';
  if (FILE_TYPES.IMAGE.includes(ext)) return 'image';
  if (FILE_TYPES.FONT.includes(ext))  return 'font';
  if (FILE_TYPES.JSON.includes(ext))  return 'json';
  if (FILE_TYPES.WASM.includes(ext))  return 'wasm';
  return 'other';
}

export class Watcher extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = {
      root: process.cwd(),
      ignored: [
        '**/node_modules/**',
        '**/.git/**',
        '**/.DS_Store',
        '**/dist/**',
        '**/.cache/**',
        '**/*.map',
        '**/coverage/**',
        '**/.next/**',
        '**/.nuxt/**',
        ...( options.ignored || []),
      ],
      debounce: options.debounce ?? 50,
      extraPaths: options.extraPaths || [],
      ...options,
    };

    this.watcher = null;
    this._debounceMap = new Map();
    this.ready        = false;

    // Module dependency graph
    this.graph = {
      deps:       new Map(),   // file → Set of files it imports
      dependents: new Map(),   // file → Set of files that import it
    };
  }

  start() {
    const watchPaths = [this.options.root, ...this.options.extraPaths];

    this.watcher = chokidar.watch(watchPaths, {
      ignored:        this.options.ignored,
      persistent:     true,
      ignoreInitial:  true,
      usePolling:     this.options.usePolling ?? false,
      interval:       this.options.pollingInterval ?? 100,
      binaryInterval: this.options.pollingInterval ?? 300,
      awaitWriteFinish: {
        stabilityThreshold: 80,
        pollInterval: 20,
      },
      disableGlobbing: false,
      followSymlinks: true,
    });

    this.watcher
      .on('ready',     ()    => { this.ready = true; this.emit('ready'); })
      .on('change',    (f)   => this._schedule(f, 'change'))
      .on('add',       (f)   => this._schedule(f, 'add'))
      .on('unlink',    (f)   => this._onUnlink(f))
      .on('addDir',    (d)   => this._schedule(d, 'addDir'))
      .on('unlinkDir', (d)   => this._schedule(d, 'unlinkDir'))
      .on('error',     (err) => this.emit('error', err));

    return this;
  }

  stop() {
    for (const t of this._debounceMap.values()) clearTimeout(t);
    this._debounceMap.clear();
    return this.watcher?.close();
  }

  add(paths) {
    this.watcher?.add(paths);
    return this;
  }

  unwatch(paths) {
    this.watcher?.unwatch(paths);
    return this;
  }

  getWatched() {
    return this.watcher?.getWatched() ?? {};
  }

  // ─── Deleted File Handling ────────────────────────────────────────────────
  _onUnlink(file) {
    // Clean up graph entries for deleted files
    const normalized = this._norm(file);
    const oldDeps = this.graph.deps.get(normalized);
    if (oldDeps) {
      for (const dep of oldDeps) {
        this.graph.dependents.get(dep)?.delete(normalized);
      }
      this.graph.deps.delete(normalized);
    }
    this.graph.dependents.delete(normalized);

    this._schedule(file, 'unlink');
  }

  // ─── Dependency Graph ─────────────────────────────────────────────────────
  registerDeps(file, deps) {
    const normalized = this._norm(file);

    const oldDeps = this.graph.deps.get(normalized);
    if (oldDeps) {
      for (const dep of oldDeps) {
        this.graph.dependents.get(dep)?.delete(normalized);
      }
    }

    const depSet = new Set(deps.map(d => this._norm(d)));
    this.graph.deps.set(normalized, depSet);

    for (const dep of depSet) {
      if (!this.graph.dependents.has(dep)) this.graph.dependents.set(dep, new Set());
      this.graph.dependents.get(dep).add(normalized);
    }
  }

  getAffected(file) {
    const normalized = this._norm(file);
    const visited = new Set();
    const queue = [normalized];

    while (queue.length > 0) {
      const curr = queue.shift();
      if (visited.has(curr)) continue;
      visited.add(curr);

      const deps = this.graph.dependents.get(curr);
      if (deps) {
        for (const dep of deps) queue.push(dep);
      }
    }

    visited.delete(normalized);
    return [...visited];
  }

  findHMRBoundary(file, acceptors) {
    const normalized = this._norm(file);
    const visited = new Set();
    const queue = [[normalized, [normalized]]];

    while (queue.length > 0) {
      const [curr, chain] = queue.shift();
      if (visited.has(curr)) continue;
      visited.add(curr);

      if (acceptors.has(curr)) return { boundary: curr, chain };

      const deps = this.graph.dependents.get(curr);
      if (deps) {
        for (const dep of deps) {
          queue.push([dep, [...chain, dep]]);
        }
      }
    }
    return null;
  }

  // ─── Debounced Event Scheduling ───────────────────────────────────────────
  _schedule(file, event) {
    const abs = path.resolve(file);

    if (this._debounceMap.has(abs)) {
      clearTimeout(this._debounceMap.get(abs));
    }

    const timer = setTimeout(() => {
      this._debounceMap.delete(abs);
      this._fire(abs, event);
    }, this.options.debounce);

    this._debounceMap.set(abs, timer);
  }

  _fire(file, event) {
    const type = classifyFile(file);
    const rel  = path.relative(this.options.root, file).replace(/\\/g, '/');

    const payload = {
      file,
      rel,
      type,
      event,
      affected: event !== 'unlink' ? this.getAffected(file) : [],
      ts: Date.now(),
    };

    this.emit('change', payload);
    this.emit(`change:${type}`, payload);
    this.emit(`change:${event}`, payload);
  }

  _norm(file) {
    return path.resolve(file).replace(/\\/g, '/').toLowerCase();
  }

  get graphStats() {
    return {
      files:  this.graph.deps.size,
      edges:  [...this.graph.deps.values()].reduce((n, s) => n + s.size, 0),
    };
  }
}

export { classifyFile };
