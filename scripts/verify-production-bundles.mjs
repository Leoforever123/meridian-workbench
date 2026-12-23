#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'acorn';
import * as css from 'css-tree';
import { parse as parseHtml } from 'parse5';

const namesSet = (s) => new Set(s.split(' '));
const nodeBuiltins = namesSet(
  '_http_agent _http_client _http_common _http_incoming _http_outgoing _http_server _stream_duplex _stream_passthrough _stream_readable _stream_transform _stream_wrap _stream_writable _tls_common _tls_wrap assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises domain events fs fs/promises http http2 https inspector inspector/promises module net original-fs original-fs/promises os path path/posix path/win32 perf_hooks process punycode querystring readline readline/promises repl stream stream/consumers stream/promises stream/web string_decoder sys timers timers/promises tls trace_events tty url util util/types v8 vm wasi worker_threads zlib'
);
const prefixOnly = namesSet('node:sea node:sqlite node:test node:test/reporters');
const ELECTRON40_API_EXPORTS = namesSet(
  'BaseWindow BrowserView BrowserWindow Menu MenuItem MessageChannelMain Notification ShareMenu TouchBar Tray View WebContentsView app autoUpdater clipboard contentTracing contextBridge crashReporter desktopCapturer dialog globalShortcut inAppPurchase ipcMain ipcRenderer nativeImage nativeTheme net netLog powerMonitor powerSaveBlocker protocol pushNotifications safeStorage screen session shell systemPreferences utilityProcess webContents webFrame webFrameMain webUtils default'
);
// Node 26+ exports absent from Electron 40 (Node 24.15.0)
export const POST_ELECTRON40_BUILTIN_EXPORTS = {
  buffer: namesSet('isLatin1'),
  crypto: namesSet('createMac getMacs parsePKCS12 randomUUIDv7'),
  fs: namesSet('mkstemp mkstempSync openAsBlobSync'),
  'fs/promises': namesSet('mkstemp'),
  http: namesSet('isValidHeaderName isValidHeaderValue websocketMask websocketUnmask'),
  net: namesSet('BoundSocket _TransferredBoundSocket'),
  perf_hooks: namesSet('createSlidingWindowHistogram importHistogram'),
  process: namesSet('addUncaughtExceptionCaptureCallback'),
  sqlite: namesSet('Database Statement'),
  tls: namesSet('getCertificateCompressionAlgorithms'),
  util: namesSet('debounce isPartialDeepStrictEqual markPromiseAsHandled throttle'),
  v8: namesSet('setHeapProfileNearHeapLimit startHeapProfile'),
  zlib: namesSet(
    'ZipBuffer ZipEntry ZipFile crc32c createZipArchive createZipArchiveSync getMaxZipContentSize setMaxZipContentSize zipFiles'
  ),
};
const isElectron40Builtin = (s) =>
  s === 'electron' ||
  s === 'electron/main' ||
  s === 'electron/renderer' ||
  s === 'electron/common' ||
  (s.startsWith('node:') ? prefixOnly.has(s) || nodeBuiltins.has(s.slice(5)) : nodeBuiltins.has(s));

const required = [
  'dist-electron/electron/main.js',
  'dist-electron/electron/preload.cjs',
  'dist-electron/core/ledger-worker.js',
  'dist-electron/core/dsh-runner.js',
  'src/dsh-plugin/zero-tool-guard.mjs',
  'src/dsh-plugin/memory-session-data.mjs',
  'src/dsh-plugin/allowed-tools.mjs',
];

function literal(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked;
}

const nameOf = (node) => node?.name ?? literal(node);
const isRelative = (spec) => /^\.{1,2}(?:\/|$)/.test(spec);

// Resolve Windows 8.3 temp paths consistently and preserve casing below the drive.
function realPath(file) {
  const resolved = fs.realpathSync.native(file);
  return process.platform === 'win32' ? resolved.replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : resolved;
}

function contained(base, target) {
  const rel = path.relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Only prune direct target guards. An unknown condition always retains both branches.
function targetGuard(node, options) {
  if (node.type === 'LogicalExpression') {
    const left = targetGuard(node.left, options);
    const right = targetGuard(node.right, options);
    if (node.operator === '&&') return left === false || right === false ? false : left && right;
    if (node.operator === '||')
      return left === true || right === true ? true : left === false ? right : undefined;
  }
  if (node.type !== 'BinaryExpression' || !['===', '!==', '==', '!='].includes(node.operator)) return;
  const field = node.left;
  if (field.object?.name !== 'process' || field.computed) return;
  const key = field.property?.name;
  if (!['arch', 'platform'].includes(key) || !options[key] || !literal(node.right)) return;
  return (options[key] === literal(node.right)) !== node.operator.startsWith('!');
}

function walk(root, options, visit) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    visit(node);
    if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') {
      const guard = targetGuard(node.test, options);
      if (guard !== undefined) {
        stack.push(node.test);
        const branch = guard ? node.consequent : node.alternate;
        if (branch) stack.push(branch);
        continue;
      }
    }
    if (node.type === 'LogicalExpression') {
      const guard = targetGuard(node.left, options);
      if ((guard === false && node.operator === '&&') || (guard === true && node.operator === '||')) {
        stack.push(node.left);
        continue;
      }
    }
    for (const key in node) {
      const value = node[key];
      if (Array.isArray(value)) {
        for (const entry of value) if (entry?.type) stack.push(entry);
      } else if (value?.type) stack.push(value);
    }
  }
}

function importType(node) {
  let attrs = node.attributes;
  if (node.options) {
    if (node.options.properties?.length === 0) return null;
    const props = node.options.properties;
    if (props?.length !== 1 || nameOf(props[0].key) !== 'with') return 'invalid';
    attrs = props[0].value.properties;
    if (!attrs) return 'invalid';
  }
  if (!attrs?.length) return null;
  return attrs.length === 1 && nameOf(attrs[0].key) === 'type' && literal(attrs[0].value) === 'json'
    ? 'json'
    : 'invalid';
}

function importedNames(node) {
  return (node.specifiers ?? []).flatMap((s) => {
    if (s.type === 'ImportNamespaceSpecifier') return [];
    if (s.type === 'ImportDefaultSpecifier') return ['default'];
    return [nameOf(s.imported ?? s.local)];
  });
}

function exportedNames(body) {
  const names = new Set();
  const stars = [];
  for (const node of body) {
    if (node.type === 'ExportDefaultDeclaration') names.add('default');
    if (node.type === 'ExportAllDeclaration') {
      if (node.exported) names.add(nameOf(node.exported));
      else stars.push(node.source.value);
    }
    if (node.type !== 'ExportNamedDeclaration') continue;
    for (const spec of node.specifiers) names.add(nameOf(spec.exported));
    if (node.declaration?.id) names.add(node.declaration.id.name);
    for (const declaration of node.declaration?.declarations ?? []) {
      walk(declaration.id, {}, (n) => {
        if (n.type === 'Identifier') names.add(n.name);
      });
    }
  }
  return { names, stars };
}

// Resolve all package imports in one pass with the target's import conditions. The
// helper only resolves names. No application code or dependency code is executed.
function packageResolver(root, specs, custom) {
  if (custom) return custom;
  if (
    typeof import.meta.resolve === 'function' &&
    root === path.resolve(fileURLToPath(new URL('..', import.meta.url)))
  ) {
    return (spec) => import.meta.resolve(spec);
  }
  if (!specs.length) return () => undefined;
  const result = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import fs from 'node:fs';
    const specs = JSON.parse(fs.readFileSync(0, 'utf8'));
    console.log(JSON.stringify(specs.map(s => {
      try { return import.meta.resolve(s); } catch { return null; }
    })));
  `,
    ],
    { cwd: root, input: JSON.stringify(specs), encoding: 'utf8' }
  );
  const urls = JSON.parse(result);
  return (spec) => urls[specs.indexOf(spec)];
}

export async function verifyProductionBundles(targetRoot, options = {}) {
  const root = path.resolve(targetRoot);
  const absolute = (rel) => path.resolve(root, rel);
  const relative = (file) => path.relative(root, file).split(path.sep).join('/');
  const problems = new Set();
  const missing = (label) => problems.add(label);
  const visited = new Set();
  const esm = new Set();
  const cjs = new Set();
  const esmDetails = [];
  const modules = new Map();
  const links = [];
  const assets = new Set();
  const ownRequire = createRequire(absolute('package.json'));
  if (!fs.existsSync(root))
    return {
      missing: ['package.json', 'dist/index.html', ...required],
      specs: { esm: [], cjs: [], esmDetails: [] },
    };
  const realRoot = realPath(root);

  function matchesRealPath(file, rel) {
    return path.relative(realRoot, realPath(file)) === path.normalize(rel);
  }

  function check(file, renderer = false) {
    const rel = relative(file);
    if (!(
      rel.startsWith('dist/') ||
      (!renderer && (rel.startsWith('dist-electron/') || rel === 'package.json' || required.includes(rel)))
    )) {
      missing(`${rel} (outside packaged payload)`);
      return false;
    }
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !matchesRealPath(file, rel)) {
        missing(`${rel} (symlink)`);
        return false;
      }
      if (!stat.isFile() || !stat.size) throw new Error();
      return true;
    } catch {
      missing(rel);
      return false;
    }
  }

  function read(file, renderer) {
    if (!check(file, renderer)) return;
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (text.trim()) return text;
    missing(`${relative(file)} (empty)`);
  }

  function json(file) {
    const text = read(file);
    if (!text) return;
    try {
      return JSON.parse(text);
    } catch {
      missing(`${relative(file)} (invalid JSON)`);
    }
  }

  const pkg = json(absolute('package.json'));
  const dependencies = new Set(Object.keys(pkg?.dependencies ?? {}));

  for (const dep of dependencies) {
    try {
      if (!/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(dep)) throw new Error();
      const rel = `node_modules/${dep}/package.json`;
      const file = absolute(rel);
      if (fs.lstatSync(file).isSymbolicLink() || !matchesRealPath(file, rel)) throw new Error();
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error();
    } catch {
      missing(`node_modules/${dep}/package.json (missing, invalid or escaped)`);
    }
  }

  function bare(callerRel, spec, isEsm, type, names) {
    const builtin = isElectron40Builtin(spec);
    if (builtin) {
      const base = spec.replace(/^node:/, '');
      if (type) missing(`${callerRel} (invalid attribute for ${spec})`);
      for (const name of names) {
        let valid = false;
        try {
          valid = base.startsWith('electron')
            ? ELECTRON40_API_EXPORTS.has(name)
            : name === 'default' ||
              (!POST_ELECTRON40_BUILTIN_EXPORTS[base]?.has(name) &&
                Object.hasOwn(ownRequire('node:' + base.replace(/^original-fs/, 'fs')), name));
        } catch {
          /* The host may lack this runtime module. */
        }
        if (!valid) missing(`${callerRel} (Electron 40: ${spec} has no export ${name})`);
      }
    } else {
      const packageName = spec
        .split('/')
        .slice(0, spec.startsWith('@') ? 2 : 1)
        .join('/');
      if (!dependencies.has(packageName) || /[:\\]/.test(spec)) {
        missing(`${callerRel} (undeclared production dependency: ${spec})`);
        return;
      }
      (isEsm ? esm : cjs).add(spec);
    }
    if (isEsm && (!builtin || names.length)) {
      esmDetails.push({ callerRel, spec, importType: type, importedNames: names, isBuiltin: builtin });
    }
  }

  function validateType(file, type, names) {
    const isJson = file.endsWith('.json');
    if (
      type === 'invalid' ||
      isJson !== (type === 'json') ||
      (isJson && names.some((n) => n !== 'default'))
    ) {
      missing(`${relative(file)} (invalid JSON import attributes or exports)`);
    }
  }

  function local(spec, caller) {
    try {
      const url = new URL(spec, pathToFileURL(caller));
      if (url.protocol === 'file:') return fileURLToPath(url);
    } catch {
      /* diagnosed at the call site */
    }
    missing(`${relative(caller)} (invalid local URL: ${spec})`);
  }

  function javascript(file, source, renderer, module) {
    const callerRel = relative(file);
    let ast;
    try {
      ast = parse(source, {
        ecmaVersion: 'latest',
        sourceType: module ? 'module' : 'script',
        allowReturnOutsideFunction: !module && !renderer,
      });
    } catch (err) {
      missing(`${callerRel} (syntax error: ${err.message})`);
      return;
    }
    if (module) modules.set(file, exportedNames(ast.body));

    walk(ast, renderer ? {} : options, (node) => {
      let isEsm = true;
      let spec;
      if (
        ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(
          node.type
        )
      ) {
        spec = literal(node.source);
      } else if (!renderer && node.type === 'CallExpression') {
        const callee = node.callee;
        if (
          callee.name !== 'require' &&
          !(callee.object?.name === 'require' && nameOf(callee.property) === 'resolve')
        )
          return;
        isEsm = false;
        spec = literal(node.arguments[0]);
      } else if (
        node.type === 'NewExpression' &&
        node.callee.name === 'URL' &&
        node.arguments[1]?.object?.type === 'MetaProperty' &&
        nameOf(node.arguments[1].property) === 'url'
      ) {
        const ref = literal(node.arguments[0]);
        if (ref && isRelative(ref)) asset(ref, file, renderer);
        return;
      }
      if (spec === undefined) return;
      const type = importType(node);
      const names = importedNames(node);
      if (!isRelative(spec)) {
        if (renderer) missing(`${callerRel} (non-local renderer module: ${spec})`);
        else bare(callerRel, spec, isEsm, type, names);
        return;
      }
      let target;
      if (isEsm) {
        target = local(spec, file);
        if (!target) return;
        validateType(target, type, names);
        links.push({ callerRel, target, names });
      } else {
        try {
          target = createRequire(file).resolve(spec);
        } catch {
          missing(relative(path.resolve(path.dirname(file), spec)));
          return;
        }
      }
      script(target, renderer);
    });
  }

  function script(file, renderer = false, classic = false) {
    const key = file + (classic ? ':classic' : ':script');
    if (visited.has(key)) return;
    visited.add(key);
    if (file.endsWith('.json')) {
      if (check(file, renderer)) json(file);
      return;
    }
    if (!/\.[mc]?js$/.test(file)) {
      missing(`${relative(file)} (invalid JavaScript extension)`);
      return;
    }
    const text = read(file, renderer);
    if (!text) return;
    const module = renderer
      ? !classic
      : file.endsWith('.mjs') || (file.endsWith('.js') && pkg?.type === 'module');
    javascript(file, text, renderer, module);
  }

  function asset(ref, caller, renderer = true, kind = '') {
    if (/^(?:data:|#)/i.test(ref) && !kind) return;
    const file = local(ref, caller);
    if (!file || !check(file, renderer)) return;
    assets.add(file);
    if (kind === 'module' || kind === 'classic') {
      if (!/\.[mc]?js$/.test(file)) return missing(`${relative(file)} (invalid script entry)`);
      return script(file, renderer, kind === 'classic');
    }
    if (kind === 'style' || file.endsWith('.css')) {
      if (visited.has(file)) return;
      visited.add(file);
      const text = read(file, true);
      if (text) stylesheet(text, file);
    }
  }

  function stylesheet(text, file, context = 'stylesheet') {
    try {
      const tree = css.parse(text, {
        context,
        parseCustomProperty: true,
        onParseError(error) {
          throw error;
        },
      });
      css.walk(tree, (node) => {
        if (node.type === 'Url') asset(node.value, file);
        if (node.type === 'Atrule' && node.name.toLowerCase() === 'import') {
          const first = node.prelude?.children.first;
          if (first?.type === 'String') asset(first.value, file, true, 'style');
        }
      });
    } catch (error) {
      missing(`${relative(file)} (CSS syntax: ${error.message})`);
    }
  }

  function rendererHtml(file) {
    const html = read(file, true);
    if (!html) return;
    let entry = false;
    function visit(node) {
      const tag = node.tagName;
      const attrs = Object.fromEntries((node.attrs ?? []).map((a) => [a.name, a.value]));
      const children = node.childNodes ?? [];
      const inline = () => children.map((n) => n.value ?? '').join('');
      const type = attrs.type?.trim().toLowerCase();
      if (
        tag === 'script' &&
        (!type || type === 'module' || /^(?:text|application)\/(?:java|ecma)script$/.test(type))
      ) {
        if (attrs.src) {
          entry = true;
          asset(attrs.src, file, true, type === 'module' ? 'module' : 'classic');
        } else if (inline().trim()) javascript(file, inline(), true, type === 'module');
        else missing('dist/index.html (empty script)');
      } else if (tag === 'link') {
        const rel = attrs.rel?.toLowerCase().split(/\s+/) ?? [];
        if (rel.includes('stylesheet')) asset(attrs.href ?? '', file, true, 'style');
        else if (rel.includes('modulepreload')) asset(attrs.href ?? '', file, true, 'module');
        else if (rel.some((r) => ['icon', 'preload', 'prefetch', 'manifest'].includes(r)))
          asset(attrs.href ?? '', file);
      } else if (tag === 'style') stylesheet(inline(), file);
      else if (tag === 'object' && attrs.data) asset(attrs.data, file);
      else if (attrs.src) asset(attrs.src, file);
      if (attrs.style) stylesheet(attrs.style, file, 'declarationList');
      if (attrs.poster) asset(attrs.poster, file);
      if (attrs.srcset && !attrs.srcset.startsWith('data:')) {
        for (const candidate of attrs.srcset.split(',')) asset(candidate.trim().split(/\s+/)[0], file);
      }
      for (const child of children) visit(child);
    }
    visit(parseHtml(html));
    if (!entry) missing('dist/index.html (missing local script entry)');
    for (const ext of [/\.css$/, /\.(?:woff2?|ttf|otf)$/]) {
      if (![...assets].some((a) => ext.test(a))) missing(`dist/index.html (missing asset ${ext})`);
    }
  }

  if (
    typeof pkg?.main !== 'string' ||
    !/\.[mc]?js$/.test(pkg.main) ||
    path.isAbsolute(pkg.main) ||
    !relative(absolute(pkg.main)).startsWith('dist-electron/')
  ) {
    missing('package.json (invalid main)');
  } else script(absolute(pkg.main));
  for (const rel of required) script(absolute(rel));
  // Include independently launched workers and other compiled entry points.
  function scan(dir) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
    if (fs.lstatSync(dir).isSymbolicLink()) return missing(`${relative(dir)} (symlink)`);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(file);
      else if (entry.isSymbolicLink()) missing(`${relative(file)} (symlink)`);
      else if (/\.[mc]?js$/.test(file)) script(file);
    }
  }
  scan(absolute('dist-electron'));
  rendererHtml(absolute('dist/index.html'));

  function exportsName(file, name, seen = new Set()) {
    if (seen.has(file)) return false;
    seen.add(file);
    const info = modules.get(file);
    if (!info || info.names.has(name)) return true;
    return (
      name !== 'default' &&
      info.stars.some((spec) => !isRelative(spec) || exportsName(local(spec, file), name, seen))
    );
  }
  for (const { callerRel, target, names } of links) {
    for (const name of names) {
      if (!exportsName(target, name)) missing(`${callerRel} (${relative(target)} has no export ${name})`);
    }
  }

  let resolveEsm;
  try {
    resolveEsm = packageResolver(root, [...esm], options.esmResolve);
  } catch {
    missing('could not resolve production dependency graph');
  }
  for (const [set, isEsm] of [
    [esm, true],
    [cjs, false],
  ]) {
    for (const spec of set) {
      try {
        const file = isEsm ? fileURLToPath(resolveEsm(spec)) : ownRequire.resolve(spec);
        const stat = fs.lstatSync(file);
        if (
          !stat.isFile() ||
          !stat.size ||
          !contained(path.join(realRoot, 'node_modules'), realPath(file))
        ) {
          throw new Error('empty or escaped dependency');
        }
        if (isEsm) {
          for (const detail of esmDetails.filter((d) => d.spec === spec)) {
            validateType(file, detail.importType, detail.importedNames);
          }
        }
      } catch {
        missing(`unresolved or escaped production dependency: ${spec}`);
      }
    }
  }
  return { missing: [...problems].sort(), specs: { esm: [...esm].sort(), cjs: [...cjs].sort(), esmDetails } };
}

if (
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  realPath(fileURLToPath(import.meta.url)) === realPath(process.argv[1])
) {
  const { missing } = await verifyProductionBundles(process.argv[2] || process.cwd());
  if (missing.length) {
    process.stderr.write(
      `[Meridian] Incomplete production build (${missing.length} missing): ${missing.slice(0, 6).join(', ')}\n`
    );
    process.exitCode = 1;
  }
}
