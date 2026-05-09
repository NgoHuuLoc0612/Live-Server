/**
 * Logger v2.0 — colorful, structured, minimal
 * New: timing display, network URL, plugin list
 */

import c from 'ansi-colors';

const TYPE_COLOR = {
  css:    c.cyan,
  esm:    c.yellow,
  html:   c.magenta,
  json:   c.blue,
  image:  c.green,
  font:   c.green,
  config: c.red,
  wasm:   c.blue,
  other:  c.gray,
};

const TYPE_LABEL = {
  css:    'CSS ',
  esm:    'ESM ',
  html:   'HTML',
  json:   'JSON',
  image:  'IMG ',
  font:   'FONT',
  config: 'CFG ',
  wasm:   'WASM',
  other:  '... ',
};

function timestamp() {
  return c.gray(new Date().toLocaleTimeString('en-US', { hour12: false }));
}

export const logger = {
  info(msg, ...args) {
    console.log(`${timestamp()} ${c.cyan('ℹ')} ${msg}`, ...args);
  },

  warn(msg, ...args) {
    console.warn(`${timestamp()} ${c.yellow('⚠')} ${c.yellow(msg)}`, ...args);
  },

  error(msg, ...args) {
    console.error(`${timestamp()} ${c.red('✖')} ${c.red(msg)}`, ...args);
  },

  dim(msg, ...args) {
    console.log(`${timestamp()} ${c.gray('·')} ${c.gray(msg)}`, ...args);
  },

  ok(msg, ...args) {
    console.log(`${timestamp()} ${c.green('✔')} ${msg}`, ...args);
  },

  change(type, file) {
    const color = TYPE_COLOR[type] || c.gray;
    const label = TYPE_LABEL[type] || '    ';
    const arrow = c.gray('→');
    console.log(`${timestamp()} ${c.bold(color(label))} ${arrow} ${c.white(file)}`);
  },

  banner({ url, networkURLs = [], root, wsPort, features, wsEngine, plugins = [] }) {
    const W = 56;
    const line = c.gray('─'.repeat(W));

    console.log('');
    console.log(line);
    console.log(`  ${c.bold(c.cyan('⚡ live-server'))}  ${c.gray('v2.0 · HMR dev server')}`);
    console.log(line);
    console.log(`  ${c.bold('Local')}   ${c.green(c.bold(url))}`);

    if (networkURLs.length > 0) {
      for (const netURL of networkURLs.slice(0, 2)) {
        console.log(`  ${c.bold('Network')} ${c.cyan(netURL)}`);
      }
    }

    console.log(`  ${c.bold('Root')}    ${c.gray(root)}`);
    console.log(`  ${c.bold('WS')}      ${c.gray(`ws://localhost:${wsPort}/__hmr_ws__`)} ${c.gray(`[${wsEngine}]`)}`);
    console.log(`  ${c.bold('HMR')}     ${features.map(f => c.cyan(f)).join(c.gray(', '))}`);

    if (plugins.length > 0) {
      console.log(`  ${c.bold('Plugins')} ${plugins.map(p => c.magenta(p)).join(c.gray(', '))}`);
    }

    console.log(line);
    console.log(`  ${c.gray('Press')} ${c.bold('Ctrl+C')} ${c.gray('to stop')}`);
    console.log('');
  },
};
