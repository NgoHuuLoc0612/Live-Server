/**
 * Transform Pipeline — esbuild-powered transpilation with:
 * - In-memory LRU cache keyed by file+mtime
 * - Import graph extraction for HMR dependency tracking
 * - TypeScript, JSX, TSX support
 * - Source maps
 * - CSS modules (basic)
 */

import * as esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';

const MAX_CACHE_SIZE = 512;

class LRUCache {
  constructor(maxSize) {
    this.maxSize = maxSize;
    this.map = new Map();
  }

  get(key) {
    const val = this.map.get(key);
    if (val !== undefined) {
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  set(key, val) {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.maxSize) {
      this.map.delete(this.map.keys().next().value);
    }
    this.map.set(key, val);
  }

  invalidate(key) { this.map.delete(key); }
  clear()         { this.map.clear(); }
  get size()      { return this.map.size; }
}

// Extract static imports from JS/TS source
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /import\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

function extractImports(code, file, root) {
  const imports = new Set();
  const dir = path.dirname(file);

  const processSpecifier = (spec) => {
    if (spec.startsWith('.')) {
      // Relative import — resolve to absolute
      const resolved = path.resolve(dir, spec);
      // Try adding extensions
      for (const ext of ['', '.js', '.ts', '.tsx', '.jsx', '.mjs']) {
        const candidate = resolved + ext;
        if (fs.existsSync(candidate)) {
          imports.add(candidate);
          return;
        }
        // index file
        const indexCandidate = path.join(resolved, 'index' + ext);
        if (ext && fs.existsSync(indexCandidate)) {
          imports.add(indexCandidate);
          return;
        }
      }
    }
    // Bare specifier — track as module id but don't watch node_modules
  };

  let m;
  while ((m = IMPORT_RE.exec(code)) !== null)         processSpecifier(m[1]);
  while ((m = DYNAMIC_IMPORT_RE.exec(code)) !== null) processSpecifier(m[1]);

  return [...imports];
}

export class Transformer {
  constructor(options = {}) {
    this.options = {
      root:       options.root || process.cwd(),
      sourcemaps: options.sourcemaps !== false,
      target:     options.target || 'esnext',
      minify:     options.minify || false,
      define:     { 'process.env.NODE_ENV': '"development"', ...(options.define || {}) },
      plugins:    options.plugins || [],
      jsxFactory: options.jsxFactory,
      jsxFragment: options.jsxFragment,
      tsconfig:   options.tsconfig,
    };

    this.cache    = new LRUCache(MAX_CACHE_SIZE);
    this.mtimeMap = new Map();   // file → mtime when last transformed
  }

  // ─── Transform a Single File ──────────────────────────────────────────────
  async transform(filePath, options = {}) {
    const ext      = path.extname(filePath).toLowerCase();
    const loader   = this._loaderFor(ext);
    const mtime    = this._mtime(filePath);
    const cacheKey = `${filePath}:${mtime}:${loader}`;

    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    let code;
    try {
      code = fs.readFileSync(filePath, 'utf8');
    } catch (e) {
      throw new TransformError(`Cannot read file: ${filePath}`, [], filePath);
    }

    return this.transformCode(code, filePath, { loader, ...options });
  }

  // ─── Transform Code String ────────────────────────────────────────────────
  async transformCode(code, filePath, options = {}) {
    const ext    = path.extname(filePath).toLowerCase();
    const loader = options.loader || this._loaderFor(ext);
    const mtime  = this._mtime(filePath);
    const cacheKey = `${filePath}:${mtime}:${loader}`;

    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    try {
      const result = await esbuild.transform(code, {
        sourcefile:   filePath,
        loader,
        format:       loader === 'css' ? undefined : 'esm',
        target:       this.options.target,
        sourcemap:    this.options.sourcemaps ? 'inline' : false,
        minify:       this.options.minify,
        define:       this.options.define,
        jsx:          (loader === 'jsx' || loader === 'tsx') ? 'automatic' : undefined,
        jsxFactory:   this.options.jsxFactory,
        jsxFragment:  this.options.jsxFragment,
        tsconfigRaw:  this.options.tsconfig,
        logLevel:     'silent',
      });

      if (result.warnings.length > 0) {
        for (const w of result.warnings) {
          console.warn(`[esbuild] ${w.text} (${filePath}:${w.location?.line})`);
        }
      }

      // Extract import graph
      const imports = loader !== 'css' ? extractImports(result.code || code, filePath, this.options.root) : [];

      const output = {
        code:    result.code,
        map:     result.map,
        loader,
        imports,
        warnings: result.warnings,
      };

      this.cache.set(cacheKey, output);
      this.mtimeMap.set(filePath, mtime);
      return output;

    } catch (e) {
      throw new TransformError(
        e.message,
        e.errors || [],
        filePath
      );
    }
  }

  // ─── Bundle Entry Point ───────────────────────────────────────────────────
  async bundle(entryPoint, options = {}) {
    const result = await esbuild.build({
      entryPoints:  [entryPoint],
      bundle:       true,
      write:        false,
      format:       'esm',
      splitting:    options.splitting ?? false,
      outdir:       options.outdir || '/tmp/__esbuild_out__',
      sourcemap:    this.options.sourcemaps ? 'inline' : false,
      minify:       this.options.minify,
      define:       this.options.define,
      target:       this.options.target,
      plugins:      this.options.plugins,
      logLevel:     'silent',
      metafile:     true,
      ...options,
    });

    return {
      outputs:  result.outputFiles,
      metafile: result.metafile,
      errors:   result.errors,
      warnings: result.warnings,
    };
  }

  // ─── CSS Transform ────────────────────────────────────────────────────────
  async transformCSS(filePath) {
    return this.transform(filePath, { loader: 'css' });
  }

  // ─── Invalidate Cache ─────────────────────────────────────────────────────
  invalidate(filePath) {
    // Remove all cache entries for this file
    for (const key of [...this.cache.map.keys()]) {
      if (key.startsWith(filePath + ':')) {
        this.cache.invalidate(key);
      }
    }
    this.mtimeMap.delete(filePath);
  }

  invalidateAll() {
    this.cache.clear();
    this.mtimeMap.clear();
  }

  // ─── Loader Detection ─────────────────────────────────────────────────────
  _loaderFor(ext) {
    const map = {
      '.js':   'js',
      '.mjs':  'js',
      '.cjs':  'js',
      '.jsx':  'jsx',
      '.ts':   'ts',
      '.tsx':  'tsx',
      '.css':  'css',
      '.json': 'json',
      '.txt':  'text',
      '.svg':  'text',
    };
    return map[ext] || 'js';
  }

  _mtime(filePath) {
    try { return fs.statSync(filePath).mtimeMs; }
    catch { return 0; }
  }

  get stats() {
    return {
      cacheSize: this.cache.size,
      trackedFiles: this.mtimeMap.size,
    };
  }
}

export class TransformError extends Error {
  constructor(message, errors, file) {
    super(message);
    this.name   = 'TransformError';
    this.errors = errors;
    this.file   = file;
  }
}
