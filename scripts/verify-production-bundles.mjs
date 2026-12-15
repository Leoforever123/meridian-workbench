#!/usr/bin/env node
import Vn from 'node:crypto';
import G from 'node:fs';
import Dn from 'node:module';
import A from 'node:path';
import { fileURLToPath as ut, pathToFileURL as ge } from 'node:url';
import et from 'node:vm';
import { spawnSync } from 'node:child_process';
import * as Vt from 'acorn';
import * as re from 'css-tree';
import * as er from 'parse5';

// Shared CSS/JS AST node type constants used by both backend and renderer verifiers
const Oe = 'ArrowFunctionExpression';
const Tn = 'ExportNamedDeclaration';
const qn = 'ImportDefaultSpecifier';
const An = 'ImportNamespaceSpecifier';
const Cn = 'ExportDefaultDeclaration';
const En = 'ExportAllDeclaration';
const Mn = 'ConditionalExpression';
const Ln = 'SupportsDeclaration';
const Nn = 'PseudoElementSelector';
const Wn = 'PseudoClassSelector';
const be = 'FunctionDeclaration';
const Ae = 'VariableDeclaration';
const Nt = 'AssignmentExpression';
const je = 'FunctionExpression';
const Rn = 'ImportDeclaration';
const pt = 'AssignmentPattern';
const Wt = 'ContinueStatement';
const Fn = 'LogicalExpression';
const Rt = 'TemplateLiteral';
const Be = 'MemberExpression';
const zn = 'ImportExpression';
const Ft = 'ObjectExpression';
const zt = 'UpdateExpression';
const at = 'LabeledStatement';
const Ht = 'DoWhileStatement';
const dt = 'UnaryExpression';
const Hn = 'BinaryExpression';
const On = 'ImportSpecifier';
const Ot = 'ExportSpecifier';
const Bt = 'SwitchStatement';
const Jt = 'ReturnStatement';
const Pt = 'GeneralEnclosed';
const Bn = 'FeatureFunction';
const Jn = 'SequenceExpression';
const mt = 'ArrayExpression';
const Ce = 'BlockStatement';
const It = 'BreakStatement';
const Ut = 'ThrowStatement';
const Zt = 'WhileStatement';
const Ge = 'ForInStatement';
const Ke = 'ForOfStatement';
const Qt = 'CallExpression';
const Pn = 'ObjectPattern';
const Xt = 'SpreadElement';
const In = 'AwaitExpression';
const Un = 'ArrayPattern';
const yt = 'TryStatement';
const Ve = 'ForStatement';
const Yt = 'FeatureRange';
const Zn = 'CatchClause';
const ht = 'IfStatement';
const Gt = 'RestElement';
const Qn = 'Declaration';
const Xn = 'Parentheses';
const P = 'Identifier';
const Yn = 'Percentage';
const gt = 'WhiteSpace';
const bt = 'Dimension';
const Kt = 'Condition';
const De = 'Operator';
const Gn = 'Property';
const _e = 'Function';
const le = 'Literal';
const Kn = 'Feature';

const Z = (s) => new Set(s.split(' '));
const Dt = Z(
  '_http_agent _http_client _http_common _http_incoming _http_outgoing _http_server _stream_duplex _stream_passthrough _stream_readable _stream_transform _stream_wrap _stream_writable _tls_common _tls_wrap assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises domain events fs fs/promises http http2 https inspector inspector/promises module net original-fs original-fs/promises os path path/posix path/win32 perf_hooks process punycode querystring readline readline/promises repl stream stream/consumers stream/promises stream/web string_decoder sys timers timers/promises tls trace_events tty url util util/types v8 vm wasi worker_threads zlib'
);
const tr = Z('node:sea node:sqlite node:test node:test/reporters');
const ELECTRON40_API_EXPORTS = Z(
  'BaseWindow BrowserView BrowserWindow Menu MenuItem MessageChannelMain Notification ShareMenu TouchBar Tray View WebContentsView app autoUpdater clipboard contentTracing contextBridge crashReporter desktopCapturer dialog globalShortcut inAppPurchase ipcMain ipcRenderer nativeImage nativeTheme net netLog powerMonitor powerSaveBlocker protocol pushNotifications safeStorage screen session shell systemPreferences utilityProcess webContents webFrame webFrameMain webUtils default'
);
// Node 26+ exports absent from Electron 40 (Node 24.15.0)
export const POST_ELECTRON40_BUILTIN_EXPORTS = {
  buffer: Z('isLatin1'),
  crypto: Z('createMac getMacs parsePKCS12 randomUUIDv7'),
  fs: Z('mkstemp mkstempSync openAsBlobSync'),
  'fs/promises': Z('mkstemp'),
  http: Z('isValidHeaderName isValidHeaderValue websocketMask websocketUnmask'),
  net: Z('BoundSocket _TransferredBoundSocket'),
  perf_hooks: Z('createSlidingWindowHistogram importHistogram'),
  process: Z('addUncaughtExceptionCaptureCallback'),
  sqlite: Z('Database Statement'),
  tls: Z('getCertificateCompressionAlgorithms'),
  util: Z('debounce isPartialDeepStrictEqual markPromiseAsHandled throttle'),
  v8: Z('setHeapProfileNearHeapLimit startHeapProfile'),
  zlib: Z('ZipBuffer ZipEntry ZipFile crc32c createZipArchive createZipArchiveSync getMaxZipContentSize setMaxZipContentSize zipFiles'),
};
const isElectron40Builtin = (s) =>
  s === 'electron' ||
  s === 'electron/main' ||
  s === 'electron/renderer' ||
  s === 'electron/common' ||
  (s.startsWith('node:') ? tr.has(s) || Dt.has(s.slice(5)) : Dt.has(s));

const isCap = (v) =>
  v?.k === 'req' ||
  v?.k === 'reqres' ||
  v?.k === 'creq' ||
  v?.k === 'nmod' ||
  v?.k === 'npath' ||
  v?.k === 'npath_fn' ||
  v?.k === 'nurl' ||
  v?.k === 'nurl_fn' ||
  v?.k === 'url_ctor' ||
  v?.k === 'get_builtin' ||
  v?.k === 'refl_apply' ||
  v?.k === 'obj_assign' ||
  v?.k === 'call_m' ||
  v?.k === 'apply_m' ||
  v?.k === 'bind_m' ||
  v?.k === 'arr_push' ||
  (v?.k === 'choice' && Array.isArray(v.vals) && v.vals.some((x) => isCap(x) || x?.k === 'fn'));

function stripBom(s) {
  return typeof s === 'string' && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function collectPatternNames(pat, out) {
  if (!pat || typeof pat !== 'object') return;
  if (pat.type === P && typeof pat.name === 'string') {
    out.add(pat.name);
  } else if (pat.type === Pn) {
    for (const r of pat.properties ?? []) {
      collectPatternNames(r.type === Gt ? r.argument : r.value, out);
    }
  } else if (pat.type === Un) {
    for (const r of pat.elements ?? []) {
      if (r) collectPatternNames(r, out);
    }
  } else if (pat.type === Gt) {
    collectPatternNames(pat.argument, out);
  } else if (pat.type === pt) {
    collectPatternNames(pat.left, out);
  }
}

function propKeyName(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === P && typeof node.name === 'string') return node.name;
  if (
    node.type === le &&
    (typeof node.value === 'string' ||
      typeof node.value === 'number' ||
      typeof node.value === 'boolean' ||
      typeof node.value === 'bigint')
  ) {
    return String(node.value);
  }
  return null;
}

function staticLiteralString(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === le && typeof node.value === 'string') return node.value;
  if (
    node.type === Rt &&
    node.expressions.length === 0 &&
    node.quasis.length === 1 &&
    typeof node.quasis[0].value?.cooked === 'string'
  ) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

function parseStaticImportAttributes(attrs) {
  let importType = null;
  let badAttr = false;
  for (const p of attrs ?? []) {
    const k = propKeyName(p?.key);
    const v = staticLiteralString(p?.value);
    if (k === 'type' && v === 'json') importType = 'json';
    else badAttr = true;
  }
  return { importType, badAttr };
}

function materializeObj(objVal) {
  const m = new Map();
  let dyn = false;
  for (const p of objVal?.props ?? []) {
    if (p.dyn) {
      dyn = true;
      m.clear();
    } else if (p.val?.k === 'del') {
      m.delete(p.key);
    } else {
      m.set(p.key, p.val);
    }
  }
  return { m, dyn };
}

function valEquals(a, b, seen = new Set()) {
  if (a === b) return true;
  if (!a || !b || a.k !== b.k) return false;
  if (a.k === 'str') return a.v === b.v;
  if (a.k === 'url') return a.href === b.href;
  if (a.k === 'prim') return a.num === b.num;
  if (a.k === 'imeta') return (a.modCtx?.modHref ?? null) === (b.modCtx?.modHref ?? null);
  if (a.k === 'fn') {
    if (
      a.node !== b.node ||
      !!a.boundUnknownSpread !== !!b.boundUnknownSpread ||
      !!a.hasBoundThis !== !!b.hasBoundThis
    ) {
      return false;
    }
    if (a.hasBoundThis && !valEquals(a.boundThis, b.boundThis, seen)) return false;
    const ba = a.boundArgs ?? [];
    const bb = b.boundArgs ?? [];
    if (ba.length !== bb.length) return false;
    for (let i = 0; i < ba.length; i += 1) if (!valEquals(ba[i], bb[i], seen)) return false;
    return true;
  }
  if (a.k === 'choice') {
    if (a.vals.length !== b.vals.length) return false;
    return a.vals.every((av, i) => valEquals(av, b.vals[i], seen));
  }
  if (a.k === 'req' || a.k === 'reqres') {
    if (a.base !== b.base || !!a.dynBase !== !!b.dynBase || !!a.boundUnknownSpread !== !!b.boundUnknownSpread) {
      return false;
    }
    if (!!a.boundArg0 !== !!b.boundArg0) return false;
    if (a.boundArg0 && !valEquals(a.boundArg0, b.boundArg0, seen)) return false;
    return true;
  }
  if (a.k === 'creq' || a.k === 'get_builtin') {
    if (!!a.boundUnknownSpread !== !!b.boundUnknownSpread) return false;
    if (!!a.boundArg0 !== !!b.boundArg0) return false;
    if (a.boundArg0 && !valEquals(a.boundArg0, b.boundArg0, seen)) return false;
    return true;
  }
  if (a.k === 'npath_fn' || a.k === 'nurl_fn' || a.k === 'prom_static') {
    if (a.op !== b.op || !!a.boundUnknownSpread !== !!b.boundUnknownSpread) return false;
    const ba = a.boundArgs ?? [];
    const bb = b.boundArgs ?? [];
    if (ba.length !== bb.length) return false;
    return ba.every((v, i) => valEquals(v, bb[i], seen));
  }
  if (a.k === 'url_tostr') return a.href === b.href;
  if (a.k === 'bind_m' || a.k === 'call_m' || a.k === 'apply_m') {
    return valEquals(a.target, b.target, seen);
  }
  if (a.k === 'prom') {
    return (
      (a.state ?? 'maybe') === (b.state ?? 'maybe') &&
      valEquals(a.val ?? { k: 'undef' }, b.val ?? { k: 'undef' }, seen) &&
      valEquals(a.rejVal ?? { k: 'undef' }, b.rejVal ?? { k: 'undef' }, seen)
    );
  }
  if (a.k === 'prom_then' || a.k === 'prom_catch' || a.k === 'prom_finally') {
    return valEquals(a.prom, b.prom, seen);
  }
  if (a.k === 'gen') return false;
  if (a.k === 'arr') {
    const pair = 'a:' + (a.id ?? 0) + ':' + (b.id ?? 0);
    if (seen.has(pair)) return true;
    seen.add(pair);
    const lenA = a.explicitLen ?? a.elems.length;
    const lenB = b.explicitLen ?? b.elems.length;
    if (!!a.dyn !== !!b.dyn || lenA !== lenB) return false;
    const maxDense = Math.max(a.elems.length, b.elems.length);
    for (let i = 0; i < maxDense; i += 1) {
      if (!valEquals(getArrayElem(a, i), getArrayElem(b, i), seen)) return false;
    }
    if (a.sparse || b.sparse) {
      const spKeys = new Set([...(a.sparse ? a.sparse.keys() : []), ...(b.sparse ? b.sparse.keys() : [])]);
      for (const sk of spKeys) {
        if (sk < maxDense) continue;
        if (!valEquals(getArrayElem(a, sk), getArrayElem(b, sk), seen)) return false;
      }
    }
    return true;
  }
  if (a.k === 'obj') {
    const pair = a.id + ':' + b.id;
    if (seen.has(pair)) return true;
    seen.add(pair);
    const sa = materializeObj(a);
    const sb = materializeObj(b);
    if (sa.dyn !== sb.dyn || sa.m.size !== sb.m.size) return false;
    for (const [k, va] of sa.m) {
      if (!sb.m.has(k) || !valEquals(va, sb.m.get(k), seen)) return false;
    }
    return true;
  }
  return a.k !== 'dyn';
}

const MAX_DENSE_ARR = 64;
const MAX_SPARSE_ARR_ENTRIES = 2048;
const MAX_ARRAY_SPREAD = 128;
const SYNTAX_PARSE_CACHE = new Map();

function clearAstAnnotations(n) {
  if (!n || typeof n !== 'object') return;
  delete n.__retVal;
  delete n.__thrownInfo;
  delete n.__mut;
  delete n.__lbl;
  delete n.__genEnvs;
  for (const k of Object.keys(n)) {
    if (k === 'loc' || k === 'range' || k === 'start' || k === 'end') continue;
    const ch = n[k];
    if (Array.isArray(ch)) {
      for (const item of ch) if (item && typeof item === 'object') clearAstAnnotations(item);
    } else if (ch && typeof ch.type === 'string') {
      clearAstAnnotations(ch);
    }
  }
}

function getArrayElem(arr, idx) {
  if (idx < arr.elems.length) return arr.elems[idx];
  if (arr.sparse && arr.sparse.has(idx)) return arr.sparse.get(idx);
  return arr.dyn ? { k: 'dyn' } : { k: 'undef' };
}

function setArrayElem(arr, idx, val) {
  const curLen = arr.explicitLen ?? arr.elems.length;
  if (val?.k === 'del') {
    if (idx < MAX_DENSE_ARR) {
      if (idx < arr.elems.length) arr.elems[idx] = { k: 'undef' };
    } else if (arr.sparse) {
      arr.sparse.delete(idx);
    }
    return;
  }
  if (idx < MAX_DENSE_ARR) {
    while (arr.elems.length < idx) arr.elems.push({ k: 'undef' });
    arr.elems[idx] = val;
    if (arr.sparse) arr.sparse.delete(idx);
  } else {
    if (!arr.sparse) arr.sparse = new Map();
    if (arr.sparse.size < MAX_SPARSE_ARR_ENTRIES || arr.sparse.has(idx)) {
      arr.sparse.set(idx, val);
    } else {
      arr.dyn = true;
    }
  }
  if (!arr.dyn && (arr.explicitLen !== undefined || idx >= curLen)) {
    if (idx >= curLen) arr.explicitLen = idx + 1;
  }
}

function snapshotArrayVal(sv) {
  return {
    k: 'arr',
    id: sv.id,
    fn: sv.fn,
    elems: sv.elems.slice(),
    sparse: sv.sparse ? new Map(sv.sparse) : null,
    dyn: !!sv.dyn,
    ...(sv.explicitLen !== undefined ? { explicitLen: sv.explicitLen } : {}),
  };
}

function copyArrayInto(dstArr, startOffset, srcArr) {
  const srcElems = srcArr.elems.slice();
  const srcSparse = srcArr.sparse ? Array.from(srcArr.sparse.entries()) : null;
  const srcDyn = !!srcArr.dyn;
  const srcLen = srcArr.explicitLen ?? srcElems.length;
  let nextIdx = startOffset;
  for (let i = 0; i < srcElems.length; i += 1) {
    setArrayElem(dstArr, startOffset + i, srcElems[i]);
  }
  if (srcSparse) {
    for (const [sk, sv] of srcSparse) {
      setArrayElem(dstArr, startOffset + sk, sv);
    }
  }
  if (!srcDyn) {
    nextIdx = startOffset + srcLen;
    dstArr.explicitLen = Math.max(dstArr.explicitLen ?? dstArr.elems.length, nextIdx);
    return { nextIdx, becameDyn: false };
  }
  dstArr.dyn = true;
  delete dstArr.explicitLen;
  return { nextIdx, becameDyn: true };
}

function getArraySpreadInfo(arr) {
  const totalLen = arr.explicitLen ?? arr.elems.length;
  if (!arr.dyn && totalLen <= MAX_ARRAY_SPREAD) {
    const items = [];
    for (let i = 0; i < totalLen; i += 1) items.push(getArrayElem(arr, i));
    return { items, hasDynTail: false };
  }
  const items = arr.elems.slice(0, MAX_ARRAY_SPREAD);
  if (arr.sparse && items.length < MAX_ARRAY_SPREAD) {
    const sortedKeys = [...arr.sparse.keys()].sort((a, b) => a - b);
    for (const sk of sortedKeys) {
      if (items.length >= MAX_ARRAY_SPREAD) break;
      items.push(arr.sparse.get(sk));
    }
  }
  return { items, hasDynTail: true };
}

function extractPossibleStrings(val) {
  if (!val) return [];
  if (val.k === 'str') return [val.v];
  if (val.k === 'choice') {
    const out = [];
    for (const opt of val.vals) {
      for (const s of extractPossibleStrings(opt)) {
        if (!out.includes(s)) out.push(s);
      }
    }
    return out;
  }
  return [];
}

function evalLogicalVal(op, lv, rv) {
  if (op === '||') {
    if (lv?.k === 'str') return lv.v.length > 0 ? lv : rv;
    if (lv?.k === 'undef') return rv;
    if (lv?.k === 'obj' || lv?.k === 'arr' || lv?.k === 'fn' || lv?.k === 'url' || lv?.k === 'prom' || isCap(lv)) {
      return lv;
    }
    return mergeBranchVals(lv, rv);
  }
  if (op === '??') {
    if (lv?.k === 'undef') return rv;
    if (
      lv?.k === 'str' ||
      lv?.k === 'prim' ||
      lv?.k === 'obj' ||
      lv?.k === 'arr' ||
      lv?.k === 'fn' ||
      lv?.k === 'url' ||
      lv?.k === 'prom' ||
      isCap(lv)
    ) {
      return lv;
    }
    return mergeBranchVals(lv, rv);
  }
  if (op === '&&') {
    if (lv?.k === 'undef') return lv;
    if (lv?.k === 'str') return lv.v.length === 0 ? lv : rv;
    if (lv?.k === 'obj' || lv?.k === 'arr' || lv?.k === 'fn' || lv?.k === 'url' || lv?.k === 'prom' || isCap(lv)) {
      return rv;
    }
    return mergeBranchVals(lv, rv);
  }
  return mergeBranchVals(lv, rv);
}

function isTrackableBranchVal(v) {
  if (!v || v.k === 'dyn' || v.k === 'del') return false;
  return (
    isCap(v) ||
    v.k === 'fn' ||
    v.k === 'str' ||
    v.k === 'url' ||
    v.k === 'url_ctor' ||
    v.k === 'url_tostr' ||
    v.k === 'imeta' ||
    v.k === 'obj' ||
    v.k === 'arr' ||
    v.k === 'arr_push' ||
    v.k === 'gen' ||
    v.k === 'gen_next' ||
    v.k === 'gen_return' ||
    v.k === 'prom' ||
    v.k === 'nprom_ctor' ||
    v.k === 'prom_static' ||
    v.k === 'prom_then' ||
    v.k === 'prom_catch' ||
    v.k === 'prom_finally' ||
    v.k === 'prom_res_cb' ||
    v.k === 'bind_m' ||
    v.k === 'call_m' ||
    v.k === 'apply_m' ||
    v.k === 'refl_apply' ||
    v.k === 'obj_assign' ||
    v.k === 'undef' ||
    v.k === 'prim'
  );
}

function mergeBranchVals(vc, va) {
  if (!vc) return va ?? { k: 'dyn' };
  if (!va) return vc;
  if (valEquals(vc, va)) return vc;
  const listC = vc.k === 'choice' ? vc.vals : [vc];
  const listA = va.k === 'choice' ? va.vals : [va];
  const merged = [];
  let sawDyn = false;
  for (const item of [...listC, ...listA]) {
    if (!item || item.k === 'dyn') {
      sawDyn = true;
      continue;
    }
    if (!merged.some((m) => valEquals(m, item))) {
      merged.push(item);
    }
  }
  const hasUseful = merged.some(
    (m) => m.k !== 'undef' && m.k !== 'prim' && isTrackableBranchVal(m)
  );
  if (!hasUseful) return { k: 'dyn' };
  if (sawDyn) merged.push({ k: 'dyn' });
  if (merged.length === 1) return merged[0];
  return { k: 'choice', vals: merged.slice(0, 8) };
}

function unwrapExportDecl(stmt) {
  if (stmt?.type === Tn && !stmt.source && stmt.declaration) return stmt.declaration;
  if (stmt?.type === Cn && stmt.declaration) return stmt.declaration;
  return stmt;
}

export async function verifyProductionBundles(Mt, options = {}) {
  const C = [];
  const ce = (p) => {
    try {
      return G.realpathSync(p);
    } catch {
      return p;
    }
  };
  const ve = (p) => {
    try {
      return G.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const wt = (p) => {
    try {
      const st = G.statSync(p);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  };
  const K = ce(A.resolve(Mt));
  const We = (rel) => {
    const full = A.resolve(K, rel);
    if (wt(full)) return true;
    C.push(rel);
    return false;
  };
  const jt = (rel) => {
    if (!We(rel)) return false;
    const full = A.resolve(K, rel);
    try {
      JSON.parse(stripBom(G.readFileSync(full, 'utf8')));
      return true;
    } catch {
      C.push(`${rel} (JSON syntax error)`);
      return false;
    }
  };

  let objSeq = 0;
  const jsCache = new Map();

  function lookupEnv(env, name) {
    for (let cur = env; cur; cur = cur.p) {
      if (cur.m.has(name)) return cur.m.get(name);
    }
    return undefined;
  }

  function assignVar(env, name, val, fnOwner, condDepth, dead) {
    if (dead) return;
    for (let cur = env; cur; cur = cur.p) {
      if (cur.m.has(name)) {
        if (cur.f !== fnOwner) return;
        const prev = cur.m.get(name);
        if (condDepth <= (cur.d ?? 0) || isCap(val)) {
          cur.m.set(name, val);
        } else if (!isCap(prev)) {
          cur.m.set(name, { k: 'dyn' });
        }
        return;
      }
    }
    if (env && condDepth <= (env.d ?? 0)) {
      env.m.set(name, val);
    }
  }

  function isUndefinedExpr(node) {
    return (node?.type === P && node.name === 'undefined') || (node?.type === dt && node.operator === 'void');
  }

  function isPrimExpr(node) {
    return (
      node?.type === le ||
      node?.type === Rt ||
      (node?.type === dt && node.operator !== 'void') ||
      node?.type === Hn ||
      node?.type === zt
    );
  }

  function builtinNamespaceForSpec(spec) {
    if (spec === 'module' || spec === 'node:module') return { k: 'nmod' };
    if (spec === 'path' || spec === 'node:path' || spec === 'path/posix' || spec === 'node:path/posix') {
      return { k: 'npath' };
    }
    if (spec === 'url' || spec === 'node:url') return { k: 'nurl' };
    return null;
  }

  function enumerablePropsOf(v) {
    if (!v || typeof v !== 'object') return { entries: [], dyn: true };
    if (v.k === 'obj') {
      const snap = materializeObj(v);
      return { entries: [...snap.m], dyn: snap.dyn };
    }
    if (v.k === 'nmod') {
      return {
        entries: [
          ['createRequire', { k: 'creq' }],
          ['Module', v],
          ['default', v],
        ],
        dyn: false,
      };
    }
    if (v.k === 'req') {
      return {
        entries: [['resolve', { k: 'reqres', base: v.base, dynBase: v.dynBase }]],
        dyn: false,
      };
    }
    if (v.k === 'cjsmod') {
      const entries = [['require', { k: 'req', base: v.base, dynBase: v.dynBase }]];
      if (v.base) {
        entries.push(['filename', { k: 'str', v: v.base }], ['path', { k: 'str', v: A.dirname(v.base) }]);
      }
      return { entries, dyn: false };
    }
    if (v.k === 'npath') {
      return {
        entries: [
          ['join', { k: 'npath_fn', op: 'join' }],
          ['resolve', { k: 'npath_fn', op: 'resolve' }],
          ['dirname', { k: 'npath_fn', op: 'dirname' }],
          ['posix', v],
          ['default', v],
        ],
        dyn: false,
      };
    }
    if (v.k === 'nurl') {
      return {
        entries: [
          ['URL', { k: 'url_ctor' }],
          ['fileURLToPath', { k: 'nurl_fn', op: 'fileURLToPath' }],
          ['pathToFileURL', { k: 'nurl_fn', op: 'pathToFileURL' }],
          ['default', v],
        ],
        dyn: false,
      };
    }
    if (v.k === 'imeta') {
      const entries = [];
      if (v.modCtx?.modHref) entries.push(['url', { k: 'str', v: v.modCtx.modHref }]);
      if (v.modCtx?.modPath) entries.push(['filename', { k: 'str', v: v.modCtx.modPath }]);
      if (v.modCtx?.modDir) entries.push(['dirname', { k: 'str', v: v.modCtx.modDir }]);
      return { entries, dyn: false };
    }
    if (v.k === 'undef' || v.k === 'prim') return { entries: [], dyn: false };
    return { entries: [], dyn: true };
  }

  function propVal(target, key, modCtx) {
    if (!target || key === null) return { k: 'dyn' };
    if (target.k === 'choice') {
      let acc = null;
      for (const opt of target.vals) {
        const pv = propVal(opt, key, modCtx);
        acc = acc ? mergeBranchVals(acc, pv) : pv;
      }
      return acc ?? { k: 'dyn' };
    }
    if (target.k === 'req') {
      if (key === 'resolve') return { k: 'reqres', base: target.base, dynBase: target.dynBase };
      if (key === 'bind' || key === 'call' || key === 'apply') return { k: key + '_m', target };
    }
    if (
      target.k === 'reqres' ||
      target.k === 'creq' ||
      target.k === 'fn' ||
      target.k === 'get_builtin' ||
      target.k === 'npath_fn' ||
      target.k === 'nurl_fn' ||
      target.k === 'url_tostr' ||
      target.k === 'prom_static' ||
      target.k === 'prom_then' ||
      target.k === 'prom_catch' ||
      target.k === 'prom_finally' ||
      target.k === 'prom_res_cb'
    ) {
      if (key === 'bind' || key === 'call' || key === 'apply') return { k: key + '_m', target };
    }
    if (target.k === 'cjsmod') {
      if (key === 'require') return { k: 'req', base: target.base, dynBase: target.dynBase };
      if (key === 'filename') return target.base ? { k: 'str', v: target.base } : { k: 'dyn' };
      if (key === 'path') return target.base ? { k: 'str', v: A.dirname(target.base) } : { k: 'dyn' };
    }
    if (target.k === 'nmod') {
      if (key === 'createRequire') return { k: 'creq' };
      if (key === 'Module' || key === 'default') return target;
    }
    if (target.k === 'npath') {
      if (key === 'join' || key === 'resolve' || key === 'dirname') return { k: 'npath_fn', op: key };
      if (key === 'posix' || key === 'default') return target;
    }
    if (target.k === 'nurl') {
      if (key === 'URL') return { k: 'url_ctor' };
      if (key === 'fileURLToPath' || key === 'pathToFileURL') return { k: 'nurl_fn', op: key };
      if (key === 'default') return target;
    }
    if (target.k === 'npos') {
      if (key === 'getBuiltinModule') return { k: 'get_builtin' };
    }
    if (target.k === 'nobj_ctor') {
      if (key === 'assign') return { k: 'obj_assign' };
    }
    if (target.k === 'nrefl') {
      if (key === 'apply') return { k: 'refl_apply' };
    }
    if (target.k === 'nprom_ctor') {
      if (
        key === 'resolve' ||
        key === 'reject' ||
        key === 'all' ||
        key === 'race' ||
        key === 'any' ||
        key === 'allSettled'
      ) {
        return { k: 'prom_static', op: key };
      }
    }
    if (target.k === 'prom') {
      if (key === 'then') return { k: 'prom_then', prom: target, val: target.val };
      if (key === 'catch') return { k: 'prom_catch', prom: target, val: target.val };
      if (key === 'finally') return { k: 'prom_finally', prom: target, val: target.val };
    }
    if (target.k === 'nglob') {
      if (key === 'process') return { k: 'npos' };
      if (key === 'Object') return { k: 'nobj_ctor' };
      if (key === 'Reflect') return { k: 'nrefl' };
      if (key === 'URL') return { k: 'url_ctor' };
      if (key === 'Promise') return { k: 'nprom_ctor' };
    }
    if (target.k === 'imeta') {
      const imCtx = target.modCtx ?? modCtx;
      if (key === 'url') return imCtx?.modHref ? { k: 'str', v: imCtx.modHref } : { k: 'dyn' };
      if (key === 'filename') return imCtx?.modPath ? { k: 'str', v: imCtx.modPath } : { k: 'dyn' };
      if (key === 'dirname') return imCtx?.modDir ? { k: 'str', v: imCtx.modDir } : { k: 'dyn' };
    }
    if (target.k === 'url') {
      if (key === 'href') return { k: 'str', v: target.href };
      if (key === 'toString') return { k: 'url_tostr', href: target.href };
    }
    if (target.k === 'gen') {
      if (key === 'next') return { k: 'gen_next', gen: target };
      if (key === 'return') return { k: 'gen_return', gen: target };
    }
    if (target.k === 'arr') {
      if (key === 'push') return { k: 'arr_push', arr: target };
      if (key === 'length') {
        return !target.dyn ? { k: 'prim', num: target.explicitLen ?? target.elems.length } : { k: 'dyn' };
      }
      if (/^\d+$/.test(key)) {
        return getArrayElem(target, Number(key));
      }
    }
    if (target.k === 'obj') {
      const snap = materializeObj(target);
      return snap.m.get(key) ?? (snap.dyn ? { k: 'dyn' } : { k: 'undef' });
    }
    return { k: 'dyn' };
  }

  function expandArgValues(rawArgs, env, modCtx, depth = 0) {
    const vals = [];
    let hasUnknownSpread = false;
    let firstUnknownSpreadIdx = -1;
    for (const an of rawArgs ?? []) {
      if (!an) {
        vals.push({ k: 'undef' });
      } else if (an.type === Xt) {
        const sv = evalExpr(an.argument, env, modCtx, depth + 1);
        if (sv.k === 'arr') {
          const spInfo = getArraySpreadInfo(sv);
          vals.push(...spInfo.items);
          if (spInfo.hasDynTail) {
            if (firstUnknownSpreadIdx === -1) firstUnknownSpreadIdx = vals.length;
            hasUnknownSpread = true;
          }
        } else if (sv.k === 'str') {
          for (const ch of Array.from(sv.v)) vals.push({ k: 'str', v: ch });
        } else {
          if (firstUnknownSpreadIdx === -1) firstUnknownSpreadIdx = vals.length;
          hasUnknownSpread = true;
        }
      } else {
        vals.push(evalExpr(an, env, modCtx, depth + 1));
      }
    }
    return { vals, hasUnknownSpread, firstUnknownSpreadIdx };
  }

  function evalExpr(e, env, modCtx, depth = 0) {
    if (!e || typeof e !== 'object' || depth > 10) return { k: 'dyn' };
    if (Object.prototype.hasOwnProperty.call(e, '__retVal') && e.__retVal) {
      return e.__retVal;
    }
    if (e.type === P) {
      const v = lookupEnv(env, e.name);
      if (v !== undefined) return v;
      if (e.name === 'undefined') return { k: 'undef' };
      if (e.name === 'process') return { k: 'npos' };
      if (e.name === 'Object') return { k: 'nobj_ctor' };
      if (e.name === 'Reflect') return { k: 'nrefl' };
      if (e.name === 'URL') return { k: 'url_ctor' };
      if (e.name === 'Promise') return { k: 'nprom_ctor' };
      if (e.name === 'globalThis' || e.name === 'global') return { k: 'nglob' };
      return { k: 'dyn' };
    }
    if (e.type === 'ThisExpression') {
      return lookupEnv(env, 'this') ?? { k: 'dyn' };
    }
    if (e.type === 'MetaProperty' && e.meta?.name === 'import' && e.property?.name === 'meta') {
      return { k: 'imeta', modCtx };
    }
    if (e.type === zn) {
      const sv = evalExpr(e.source, env, modCtx, depth + 1);
      const candList = sv?.k === 'choice' ? sv.vals : [sv];
      let nsAcc = null;
      for (const opt of candList) {
        const sp = opt?.k === 'str' ? opt.v : opt?.k === 'url' ? opt.href : null;
        let nsVal = sp ? builtinNamespaceForSpec(sp) : null;
        if (!nsVal && sp && modCtx?.resolveLocalImportedVal) {
          const starMap = modCtx.resolveLocalImportedVal(modCtx.modHref, sp, '*');
          if (starMap instanceof Map) {
            nsVal = {
              k: 'obj',
              id: ++objSeq,
              fn: 0,
              props: Array.from(starMap, ([key, val]) => ({ key, val })),
            };
          }
        }
        const curNs = nsVal ?? { k: 'dyn' };
        nsAcc = nsAcc ? mergeBranchVals(nsAcc, curNs) : curNs;
      }
      return { k: 'prom', val: nsAcc ?? { k: 'dyn' }, rejVal: { k: 'dyn' }, state: 'maybe' };
    }
    if (e.type === Mn) {
      if (e.test?.type === le) {
        return evalExpr(e.test.value ? e.consequent : e.alternate, env, modCtx, depth + 1);
      }
      return mergeBranchVals(
        evalExpr(e.consequent, env, modCtx, depth + 1),
        evalExpr(e.alternate, env, modCtx, depth + 1)
      );
    }
    if (e.type === Fn) {
      const lv = evalExpr(e.left, env, modCtx, depth + 1);
      if (e.left?.type === le) {
        if (e.operator === '&&') return !e.left.value ? lv : evalExpr(e.right, env, modCtx, depth + 1);
        if (e.operator === '||') return e.left.value ? lv : evalExpr(e.right, env, modCtx, depth + 1);
        if (e.operator === '??') {
          return e.left.value !== null && e.left.value !== undefined
            ? lv
            : evalExpr(e.right, env, modCtx, depth + 1);
        }
      }
      const rv = evalExpr(e.right, env, modCtx, depth + 1);
      return evalLogicalVal(e.operator, lv, rv);
    }
    if (e.type === In) {
      const inner = evalExpr(e.argument, env, modCtx, depth + 1);
      if (inner?.k === 'prom') return inner.val ?? { k: 'undef' };
      if (inner?.k === 'choice') {
        return inner.vals
          .map((opt) => (opt?.k === 'prom' ? (opt.val ?? { k: 'undef' }) : opt))
          .reduce((a, b) => mergeBranchVals(a, b));
      }
      return inner;
    }
    if (e.type === Nt && e.operator === '=') return evalExpr(e.right, env, modCtx, depth + 1);
    if (e.type === Jn && Array.isArray(e.expressions) && e.expressions.length > 0) {
      return evalExpr(e.expressions[e.expressions.length - 1], env, modCtx, depth + 1);
    }
    if (e.type === Be) {
      const obj = evalExpr(e.object, env, modCtx, depth + 1);
      const key = e.computed
        ? (evalStr(e.property, env, modCtx, depth + 1) ?? propKeyName(e.property))
        : propKeyName(e.property);
      return propVal(obj, key, modCtx);
    }
    if (e.type === 'NewExpression') {
      const ctorVal = evalExpr(e.callee, env, modCtx, depth + 1);
      if (ctorVal?.k === 'url_ctor') {
        const { vals: urlVals, firstUnknownSpreadIdx } = expandArgValues(e.arguments, env, modCtx, depth);
        if (firstUnknownSpreadIdx === 0 || (firstUnknownSpreadIdx === 1 && urlVals.length > 1)) {
          return { k: 'dyn' };
        }
        const a0 = urlVals[0];
        const a1 =
          urlVals.length > 1 && (firstUnknownSpreadIdx === -1 || firstUnknownSpreadIdx >= 2)
            ? urlVals[1]
            : firstUnknownSpreadIdx === 1
              ? { k: 'dyn' }
              : null;
        if (a1?.k === 'dyn') return { k: 'dyn' };
        const a0List = a0?.k === 'choice' ? a0.vals : [a0];
        const a1List = a1?.k === 'choice' ? a1.vals : [a1];
        let urlAcc = null;
        for (const opt0 of a0List) {
          for (const opt1 of a1List) {
            const s0 = opt0?.k === 'str' ? opt0.v : opt0?.k === 'url' ? opt0.href : null;
            const s1 =
              opt1 === null || opt1?.k === 'undef'
                ? undefined
                : opt1?.k === 'str'
                  ? opt1.v
                  : opt1?.k === 'url'
                    ? opt1.href
                    : null;
            let curUrl = { k: 'dyn' };
            if (s0 !== null && (opt1 === null || opt1?.k === 'undef' || s1 !== null)) {
              try {
                curUrl = { k: 'url', href: new URL(s0, s1).href };
              } catch {
                curUrl = { k: 'invalid_url' };
              }
            }
            urlAcc = urlAcc ? mergeBranchVals(urlAcc, curUrl) : curUrl;
          }
        }
        if (urlAcc) return urlAcc;
      }
      if (ctorVal?.k === 'nprom_ctor') {
        return { k: 'prom', val: { k: 'dyn' } };
      }
      return { k: 'dyn' };
    }
    if (e.type === Qt) {
      const cal = evalExpr(e.callee, env, modCtx, depth + 1);
      const args = e.arguments ?? [];
      const expanded = expandArgValues(args, env, modCtx, depth);
      const preBound = cal?.boundArgs ?? [];
      const argVals = preBound.length ? [...preBound, ...expanded.vals] : expanded.vals;
      const firstUnknownSpreadIdx = cal?.boundUnknownSpread
        ? preBound.length
        : expanded.firstUnknownSpreadIdx === -1
          ? -1
          : preBound.length + expanded.firstUnknownSpreadIdx;
      const hasUnknownSpread = firstUnknownSpreadIdx !== -1;
      const arg0Known = argVals.length >= 1 && (firstUnknownSpreadIdx === -1 || firstUnknownSpreadIdx >= 1);
      if (cal?.k === 'url_tostr') return { k: 'str', v: cal.href };
      if (cal?.k === 'bind_m' && cal.target) {
        if (firstUnknownSpreadIdx === 0) {
          return { ...cal.target, boundUnknownSpread: true };
        }
        const thisArgVal = argVals.length >= 1 ? argVals[0] : { k: 'undef' };
        const sliceEnd = firstUnknownSpreadIdx === -1 ? argVals.length : firstUnknownSpreadIdx;
        const addedBound = argVals.slice(1, sliceEnd);
        const mergedBound = [...(cal.target.boundArgs ?? []), ...addedBound];
        const nextUnk = !!(cal.target.boundUnknownSpread || firstUnknownSpreadIdx !== -1);
        const boundArg0 = cal.target.boundArg0 ?? mergedBound[0];
        return {
          ...cal.target,
          hasBoundThis: true,
          boundThis: cal.target.hasBoundThis ? cal.target.boundThis : thisArgVal,
          boundArgs: mergedBound,
          boundUnknownSpread: nextUnk,
          ...(boundArg0 !== undefined ? { boundArg0 } : {}),
        };
      }
      if (cal?.k === 'prom_static') {
        if (cal.op === 'resolve') {
          const v0 = arg0Known ? argVals[0] : { k: 'undef' };
          return v0?.k === 'prom' ? v0 : { k: 'prom', val: v0, rejVal: { k: 'undef' }, state: 'fulfilled' };
        }
        if (cal.op === 'reject') {
          const r0 = arg0Known ? argVals[0] : { k: 'undef' };
          return { k: 'prom', val: { k: 'undef' }, rejVal: r0, state: 'rejected' };
        }
        if (cal.op === 'all' && arg0Known && argVals[0]?.k === 'arr') {
          const srcArr = argVals[0];
          const spInfo = getArraySpreadInfo(srcArr);
          const unwrapped = spInfo.items.map((el) => (el?.k === 'prom' ? el.val : el));
          return {
            k: 'prom',
            val: { k: 'arr', id: ++objSeq, fn: env?.f ?? 0, elems: unwrapped, dyn: spInfo.hasDynTail },
            rejVal: { k: 'dyn' },
            state: 'maybe',
          };
        }
        return { k: 'prom', val: { k: 'dyn' }, rejVal: { k: 'dyn' }, state: 'maybe' };
      }
      if (cal?.k === 'prom_then' || cal?.k === 'prom_catch' || cal?.k === 'prom_finally') {
        return { k: 'prom', val: cal.val ?? { k: 'dyn' }, rejVal: { k: 'dyn' }, state: 'maybe' };
      }
      if (cal?.k === 'creq') {
        if (!cal.boundArg0 && !arg0Known && hasUnknownSpread) {
          return { k: 'req', base: modCtx?.modPath ?? null, dynBase: true };
        }
        const argVal = cal.boundArg0 ?? (arg0Known ? argVals[0] : null);
        return resolveCreateRequireVal(argVal, modCtx, false);
      }
      if (cal?.k === 'req' && (cal.boundArg0 || arg0Known)) {
        const sp = cal.boundArg0?.k === 'str' ? cal.boundArg0.v : argVals[0]?.k === 'str' ? argVals[0].v : null;
        const bn = sp ? builtinNamespaceForSpec(sp) : null;
        if (bn) return bn;
      }
      if (cal?.k === 'get_builtin' && arg0Known) {
        const sp = argVals[0]?.k === 'str' ? argVals[0].v : null;
        const bn = sp ? builtinNamespaceForSpec(sp) : null;
        if (bn) return bn;
      }
      if (cal?.k === 'npath_fn') {
        if (hasUnknownSpread) return { k: 'dyn' };
        const strs = [];
        for (const av of argVals) {
          if (av?.k !== 'str') return { k: 'dyn' };
          strs.push(av.v);
        }
        try {
          if (cal.op === 'join' && strs.length > 0) return { k: 'str', v: A.join(...strs) };
          if (cal.op === 'resolve') return { k: 'str', v: A.resolve(K, ...strs) };
          if (cal.op === 'dirname' && strs.length >= 1) return { k: 'str', v: A.dirname(strs[0]) };
        } catch {
          return { k: 'dyn' };
        }
      }
      if (cal?.k === 'nurl_fn' && arg0Known) {
        const a0 = argVals[0];
        try {
          if (cal.op === 'fileURLToPath' && (a0.k === 'str' || a0.k === 'url')) {
            return { k: 'str', v: ut(a0.k === 'url' ? a0.href : a0.v) };
          }
          if (cal.op === 'pathToFileURL' && a0.k === 'str') {
            return { k: 'url', href: ge(a0.v).href };
          }
        } catch {
          return { k: 'dyn' };
        }
      }
      if (cal?.k === 'fn' && cal.node.generator) {
        if ((cal.genInstCount = (cal.genInstCount ?? 0) + 1) > 16) return { k: 'dyn' };
        const genArgs = preBound.length
          ? [...preBound.map((bv) => ({ type: '__Val', __retVal: bv })), ...args]
          : args;
        return {
          k: 'gen',
          fn: cal,
          args: genArgs,
          callEnv: env,
          callerModCtx: modCtx,
          step: 0,
          c: 0,
          done: false,
          frame: null,
          delegatedMap: new Map(),
        };
      }
    }
    if (e.type === je || e.type === Oe) return { k: 'fn', node: e, env, modCtx };
    if (isUndefinedExpr(e)) return { k: 'undef' };
    const litStr = staticLiteralString(e);
    if (litStr !== null) return { k: 'str', v: litStr };
    if (e.type === Rt) {
      let accList = [''];
      let sawDynPart = false;
      for (let idx = 0; idx < e.quasis.length; idx += 1) {
        const q = e.quasis[idx]?.value?.cooked;
        if (typeof q !== 'string') return { k: 'dyn' };
        accList = accList.map((prefix) => prefix + q);
        if (idx < e.expressions.length) {
          const ev = evalExpr(e.expressions[idx], env, modCtx, depth + 1);
          const evList = ev?.k === 'choice' ? ev.vals : [ev];
          const nextAcc = [];
          for (const opt of evList) {
            if (opt?.k === 'str' || opt?.k === 'url') {
              const s = opt.k === 'str' ? opt.v : opt.href;
              for (const p of accList) {
                if (nextAcc.length < 8 && !nextAcc.includes(p + s)) nextAcc.push(p + s);
              }
            } else {
              sawDynPart = true;
            }
          }
          if (nextAcc.length === 0) return { k: 'dyn' };
          accList = nextAcc;
        }
      }
      let res = accList.map((s) => ({ k: 'str', v: s })).reduce((a, b) => mergeBranchVals(a, b));
      if (sawDynPart) res = mergeBranchVals(res, { k: 'dyn' });
      return res;
    }
    if (e.type === Hn && (e.operator === '+' || e.operator === '-')) {
      const lv = evalExpr(e.left, env, modCtx, depth + 1);
      const rv = evalExpr(e.right, env, modCtx, depth + 1);
      if (e.operator === '+') {
        const lList = lv?.k === 'choice' ? lv.vals : [lv];
        const rList = rv?.k === 'choice' ? rv.vals : [rv];
        if (lList.some((x) => x?.k === 'str') && rList.some((x) => x?.k === 'str')) {
          let strAcc = null;
          for (const lo of lList) {
            for (const ro of rList) {
              const cur = lo?.k === 'str' && ro?.k === 'str' ? { k: 'str', v: lo.v + ro.v } : { k: 'dyn' };
              strAcc = strAcc ? mergeBranchVals(strAcc, cur) : cur;
            }
          }
          if (strAcc) return strAcc;
        }
      }
      if (lv.k === 'prim' && typeof lv.num === 'number' && rv.k === 'prim' && typeof rv.num === 'number') {
        return { k: 'prim', num: e.operator === '+' ? lv.num + rv.num : lv.num - rv.num };
      }
    }
    if (e.type === le && typeof e.value === 'number') return { k: 'prim', num: e.value };
    if (isPrimExpr(e)) return { k: 'prim' };
    if (e.type === mt) {
      const arrObj = { k: 'arr', id: ++objSeq, fn: env?.f ?? 0, elems: [], sparse: null, dyn: false, explicitLen: 0 };
      let writeIdx = 0;
      for (const el of e.elements ?? []) {
        if (!el) {
          if (!arrObj.dyn) {
            if (writeIdx < MAX_DENSE_ARR) arrObj.elems.push({ k: 'undef' });
            writeIdx += 1;
            arrObj.explicitLen = writeIdx;
          }
        } else if (el.type === Xt) {
          const sv = evalExpr(el.argument, env, modCtx, depth + 1);
          if (sv.k === 'arr') {
            if (!arrObj.dyn) {
              const cp = copyArrayInto(arrObj, writeIdx, sv);
              writeIdx = cp.nextIdx;
            } else {
              delete arrObj.explicitLen;
            }
          } else if (sv.k === 'str') {
            if (!arrObj.dyn) {
              for (const ch of Array.from(sv.v)) {
                setArrayElem(arrObj, writeIdx, { k: 'str', v: ch });
                writeIdx += 1;
                arrObj.explicitLen = writeIdx;
              }
            }
          } else {
            arrObj.dyn = true;
            delete arrObj.explicitLen;
          }
        } else {
          const ev = evalExpr(el, env, modCtx, depth + 1);
          if (!arrObj.dyn) {
            setArrayElem(arrObj, writeIdx, ev);
            writeIdx += 1;
            arrObj.explicitLen = writeIdx;
          }
        }
      }
      return arrObj;
    }
    if (e.type === Ft) {
      const props = [];
      for (const d of e.properties ?? []) {
        if (d?.type === Xt) {
          const sv = evalExpr(d.argument, env, modCtx, depth + 1);
          const ep = enumerablePropsOf(sv);
          if (ep.dyn) props.push({ dyn: true });
          for (const [qk, qv] of ep.entries) props.push({ key: qk, val: qv });
        } else if (d?.type === Gn) {
          let key = null;
          if (d.computed) {
            const kv = evalExpr(d.key, env, modCtx, depth + 1);
            key = kv.k === 'str' ? kv.v : propKeyName(d.key);
          } else {
            key = propKeyName(d.key);
          }
          if (key === null) props.push({ dyn: true });
          else props.push({ key, val: evalExpr(d.value, env, modCtx, depth + 1) });
        }
      }
      return { k: 'obj', id: ++objSeq, fn: env?.f ?? 0, props };
    }
    return { k: 'dyn' };
  }

  function evalStr(e, env, modCtx, depth = 0) {
    const r = evalExpr(e, env, modCtx, depth);
    return r.k === 'str' ? r.v : null;
  }

  function resolveCreateRequireVal(argVal, modCtx, recordErr) {
    const fallbackBase = modCtx?.modPath ?? null;
    if (argVal?.k === 'choice') {
      let acc = null;
      for (const opt of argVal.vals) {
        const rv = resolveCreateRequireVal(opt, modCtx, recordErr);
        acc = acc ? mergeBranchVals(acc, rv) : rv;
      }
      return acc ?? { k: 'req', base: fallbackBase, dynBase: true };
    }
    if (!argVal) {
      if (recordErr) modCtx?.errors?.push('ERR_INVALID_ARG_VALUE in createRequire()');
      return { k: 'req', base: fallbackBase, dynBase: true };
    }
    if (argVal.k === 'dyn') {
      return { k: 'req', base: fallbackBase, dynBase: true };
    }
    if (argVal.k === 'url' || argVal.k === 'str') {
      try {
        const raw = argVal.k === 'url' ? new URL(argVal.href) : argVal.v;
        Dn.createRequire(raw);
        let fp = argVal.k === 'url' ? ut(argVal.href) : argVal.v.startsWith('file:') ? ut(argVal.v) : argVal.v;
        if (fp.endsWith('/') || fp.endsWith(A.sep)) fp = A.join(fp, 'noop.js');
        return { k: 'req', base: fp, dynBase: false };
      } catch {
        if (recordErr) modCtx?.errors?.push('ERR_INVALID_ARG_VALUE in createRequire()');
        return { k: 'req', base: fallbackBase, dynBase: true };
      }
    }
    if (recordErr) modCtx?.errors?.push('ERR_INVALID_ARG_VALUE in createRequire()');
    return { k: 'req', base: fallbackBase, dynBase: true };
  }

  function mutateMemberProp(memberNode, val, env, fnOwner, condDepth, dead, modCtx) {
    if (dead) return;
    const keys = [];
    let cur = memberNode;
    while (cur?.type === Be) {
      const k = cur.computed
        ? (evalStr(cur.property, env, modCtx) ?? propKeyName(cur.property))
        : propKeyName(cur.property);
      keys.unshift(k);
      cur = cur.object;
    }
    if (cur?.type !== P || !keys.length) return;
    for (let scope = env; scope; scope = scope.p) {
      if (scope.m.has(cur.name)) {
        const rootObj = scope.m.get(cur.name);
        if (rootObj?.k !== 'obj' && rootObj?.k !== 'arr') return;
        let target = rootObj;
        for (let idx = 0; idx < keys.length - 1; idx += 1) {
          if (keys[idx] === null) {
            if (target.fn === fnOwner) {
              if (target.k === 'obj') target.props.push({ dyn: true });
              else target.dyn = true;
            }
            return;
          }
          const next =
            target.k === 'obj'
              ? materializeObj(target).m.get(keys[idx])
              : /^\d+$/.test(keys[idx])
                ? getArrayElem(target, Number(keys[idx]))
                : null;
          if (next?.k !== 'obj' && next?.k !== 'arr') return;
          target = next;
        }
        if (target.fn !== fnOwner) return;
        const lastKey = keys[keys.length - 1];
        if (target.k === 'arr') {
          if (lastKey === 'length') {
            if (condDepth <= (scope.d ?? 0) && Number.isInteger(val?.num) && val.num >= 0) {
              if (val.num < target.elems.length) {
                target.elems.length = val.num;
              }
              if (target.sparse) {
                for (const sk of [...target.sparse.keys()]) {
                  if (sk >= val.num) target.sparse.delete(sk);
                }
              }
              target.explicitLen = val.num;
            } else {
              for (let i = 0; i < target.elems.length; i += 1) {
                target.elems[i] = mergeBranchVals(target.elems[i], { k: 'undef' });
              }
              if (target.sparse) {
                for (const [sk, sv] of [...target.sparse.entries()]) {
                  target.sparse.set(sk, mergeBranchVals(sv, { k: 'undef' }));
                }
              }
              delete target.explicitLen;
              target.dyn = true;
            }
            return;
          }
          if (condDepth > (scope.d ?? 0) || lastKey === null || !/^\d+$/.test(lastKey)) {
            target.dyn = true;
            delete target.explicitLen;
          } else {
            setArrayElem(target, Number(lastKey), val);
          }
          return;
        }
        if (condDepth > (scope.d ?? 0) || lastKey === null) {
          target.props.push({ dyn: true });
          return;
        }
        target.props.push({ key: lastKey, val });
        return;
      }
    }
  }

  function parseSingleDynamicImportOptionVal(r) {
    if (r.k === 'undef' || r.k === 'nonwith' || r.k === 'arr' || r.k === 'fn') {
      return { importType: null, badAttr: false };
    }
    if (r.k === 'prim' || r.k === 'str') return { importType: null, badAttr: true };
    if (r.k !== 'obj') return { importType: 'dynamic', badAttr: false };
    const top = materializeObj(r);
    const w = top.m.get('with');
    if (w === undefined) return { importType: top.dyn ? 'dynamic' : null, badAttr: false };
    if (w.k === 'undef' || w.k === 'nonwith' || w.k === 'arr' || w.k === 'fn') {
      return { importType: null, badAttr: false };
    }
    if (w.k === 'prim' || w.k === 'str') return { importType: null, badAttr: true };
    if (w.k !== 'obj') return { importType: 'dynamic', badAttr: false };
    const inner = materializeObj(w);
    let importType = null;
    let badType = false;
    let extraKey = false;
    for (const [k, v] of inner.m) {
      if (k === 'type') {
        if (v.k === 'str') {
          importType = v.v;
          badType = v.v !== 'json';
        } else if (
          v.k === 'undef' ||
          v.k === 'prim' ||
          v.k === 'obj' ||
          v.k === 'arr' ||
          v.k === 'nonwith' ||
          v.k === 'fn'
        ) {
          importType = null;
          badType = true;
        } else {
          importType = 'dynamic';
          badType = false;
        }
      } else {
        extraKey = true;
      }
    }
    return { importType: importType ?? (inner.dyn ? 'dynamic' : null), badAttr: extraKey || badType };
  }

  function parseDynamicImportOptionsList(optNode, env, modCtx) {
    if (!optNode) return [{ importType: null, badAttr: false }];
    const r = evalExpr(optNode, env, modCtx);
    const opts = r?.k === 'choice' ? r.vals : [r];
    const out = [];
    for (const o of opts) {
      const parsed = parseSingleDynamicImportOptionVal(o);
      if (!out.some((x) => x.importType === parsed.importType && x.badAttr === parsed.badAttr)) {
        out.push(parsed);
      }
    }
    return out.length > 0 ? out : [{ importType: null, badAttr: false }];
  }

  function mustTerminate(stmt, loopDepth = 0, switchDepth = 0, tryCatchDepth = 0, labels = new Set()) {
    if (!stmt || typeof stmt !== 'object') return false;
    if (stmt.type === Jt) return true;
    if (stmt.type === Ut) return tryCatchDepth === 0;
    if (
      tryCatchDepth === 0 &&
      (stmt.__thrownInfo?.onlyThrow === true ||
        (stmt.type === 'ExpressionStatement' && stmt.expression?.__thrownInfo?.onlyThrow === true))
    ) {
      return true;
    }
    if (stmt.type === It) return stmt.label?.name ? !labels.has(stmt.label.name) : loopDepth === 0 && switchDepth === 0;
    if (stmt.type === Wt) return stmt.label?.name ? !labels.has(stmt.label.name) : loopDepth === 0;
    if (stmt.type === Ce) return (stmt.body ?? []).some((d) => mustTerminate(d, loopDepth, switchDepth, tryCatchDepth, labels));
    if (stmt.type === at) {
      const next = new Set(labels);
      if (stmt.label?.name) next.add(stmt.label.name);
      return mustTerminate(stmt.body, loopDepth, switchDepth, tryCatchDepth, next);
    }
    if (stmt.type === ht) {
      if (stmt.test?.type === le) {
        return mustTerminate(stmt.test.value ? stmt.consequent : stmt.alternate, loopDepth, switchDepth, tryCatchDepth, labels);
      }
      return (
        !!stmt.alternate &&
        mustTerminate(stmt.consequent, loopDepth, switchDepth, tryCatchDepth, labels) &&
        mustTerminate(stmt.alternate, loopDepth, switchDepth, tryCatchDepth, labels)
      );
    }
    if (stmt.type === yt) {
      return (
        (mustTerminate(stmt.block, loopDepth, switchDepth, stmt.handler ? tryCatchDepth + 1 : tryCatchDepth, labels) &&
          (!stmt.handler || mustTerminate(stmt.handler.body, loopDepth, switchDepth, tryCatchDepth, labels))) ||
        !!(stmt.finalizer && mustTerminate(stmt.finalizer, loopDepth, switchDepth, tryCatchDepth, labels))
      );
    }
    return false;
  }

  function mustExitLoopFirstIter(
    stmt,
    ownLabel = null,
    innerLoopDepth = 0,
    switchDepth = 0,
    tryCatchDepth = 0,
    innerLabels = new Set()
  ) {
    if (!stmt || typeof stmt !== 'object') return false;
    if (stmt.type === Jt) return true;
    if (stmt.type === Ut) return tryCatchDepth === 0;
    if (stmt.type === It) {
      return stmt.label?.name ? !innerLabels.has(stmt.label.name) : innerLoopDepth === 0 && switchDepth === 0;
    }
    if (stmt.type === Wt) {
      return !!(stmt.label?.name && stmt.label.name !== ownLabel && !innerLabels.has(stmt.label.name));
    }
    if (stmt.type === Ce) {
      return (stmt.body ?? []).some((d) =>
        mustExitLoopFirstIter(d, ownLabel, innerLoopDepth, switchDepth, tryCatchDepth, innerLabels)
      );
    }
    if (stmt.type === at) {
      const next = new Set(innerLabels);
      if (stmt.label?.name) next.add(stmt.label.name);
      return mustExitLoopFirstIter(stmt.body, ownLabel, innerLoopDepth, switchDepth, tryCatchDepth, next);
    }
    if (stmt.type === ht) {
      if (stmt.test?.type === le) {
        return mustExitLoopFirstIter(
          stmt.test.value ? stmt.consequent : stmt.alternate,
          ownLabel,
          innerLoopDepth,
          switchDepth,
          tryCatchDepth,
          innerLabels
        );
      }
      return (
        !!stmt.alternate &&
        mustExitLoopFirstIter(stmt.consequent, ownLabel, innerLoopDepth, switchDepth, tryCatchDepth, innerLabels) &&
        mustExitLoopFirstIter(stmt.alternate, ownLabel, innerLoopDepth, switchDepth, tryCatchDepth, innerLabels)
      );
    }
    if (stmt.type === yt) {
      return (
        (mustExitLoopFirstIter(
          stmt.block,
          ownLabel,
          innerLoopDepth,
          switchDepth,
          stmt.handler ? tryCatchDepth + 1 : tryCatchDepth,
          innerLabels
        ) &&
          (!stmt.handler ||
            mustExitLoopFirstIter(
              stmt.handler.body,
              ownLabel,
              innerLoopDepth,
              switchDepth,
              tryCatchDepth,
              innerLabels
            ))) ||
        !!(
          stmt.finalizer &&
          mustExitLoopFirstIter(stmt.finalizer, ownLabel, innerLoopDepth, switchDepth, tryCatchDepth, innerLabels)
        )
      );
    }
    return false;
  }

  function mayJumpOut(stmt, forUpdateMode = 0, ownLabel = null, loopDepth = 0, switchDepth = 0, tryDepth = 0, labels = new Set()) {
    if (!stmt || typeof stmt !== 'object' || stmt.type === be || stmt.type === je || stmt.type === Oe) return false;
    if (stmt.type === Jt) return true;
    if (stmt.type === Ut) return tryDepth === 0;
    if (stmt.type === It) return stmt.label?.name ? !labels.has(stmt.label.name) : loopDepth === 0 && switchDepth === 0;
    if (stmt.type === Wt) {
      return forUpdateMode
        ? !!(stmt.label?.name && stmt.label.name !== ownLabel && !labels.has(stmt.label.name))
        : stmt.label?.name
          ? !labels.has(stmt.label.name)
          : loopDepth === 0;
    }
    if (stmt.type === at) {
      const next = new Set(labels);
      if (stmt.label?.name) next.add(stmt.label.name);
      return mayJumpOut(stmt.body, forUpdateMode, ownLabel, loopDepth, switchDepth, tryDepth, next);
    }
    if (stmt.type === ht && stmt.test?.type === le) {
      return mayJumpOut(stmt.test.value ? stmt.consequent : stmt.alternate, forUpdateMode, ownLabel, loopDepth, switchDepth, tryDepth, labels);
    }
    if (stmt.type === yt) {
      return (
        mayJumpOut(stmt.block, forUpdateMode, ownLabel, loopDepth, switchDepth, stmt.handler ? tryDepth + 1 : tryDepth, labels) ||
        mayJumpOut(stmt.handler, forUpdateMode, ownLabel, loopDepth, switchDepth, tryDepth, labels) ||
        mayJumpOut(stmt.finalizer, forUpdateMode, ownLabel, loopDepth, switchDepth, tryDepth, labels)
      );
    }
    if (stmt.type === Ve || stmt.type === Zt) {
      return stmt.test?.type === le && !stmt.test.value
        ? mayJumpOut(stmt.init, forUpdateMode, ownLabel, loopDepth, switchDepth, tryDepth, labels)
        : mayJumpOut(stmt.init, forUpdateMode, ownLabel, loopDepth, switchDepth, tryDepth, labels) ||
            mayJumpOut(stmt.body, forUpdateMode, ownLabel, loopDepth + 1, switchDepth, tryDepth, labels);
    }
    if (stmt.type === Ht || stmt.type === Ge || stmt.type === Ke) {
      return mayJumpOut(stmt.body, forUpdateMode, ownLabel, loopDepth + 1, switchDepth, tryDepth, labels);
    }
    if (stmt.type === Bt) {
      for (const cs of stmt.cases ?? []) {
        for (const q of cs.consequent ?? []) {
          if (mayJumpOut(q, forUpdateMode, ownLabel, loopDepth, switchDepth + 1, tryDepth, labels)) return true;
        }
      }
      return false;
    }
    for (const k of Object.keys(stmt)) {
      if (k === 'loc' || k === 'range' || k === 'start' || k === 'end' || k === '__retVal' || k === '__thrownInfo') continue;
      const child = stmt[k];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (mayJumpOut(item, forUpdateMode, ownLabel, loopDepth, switchDepth, tryDepth, labels)) return true;
        }
      } else if (child && typeof child.type === 'string' && mayJumpOut(child, forUpdateMode, ownLabel, loopDepth, switchDepth, tryDepth, labels)) {
        return true;
      }
    }
    return false;
  }

  function collectHoistedVars(root, out) {
    if (!root || typeof root !== 'object') return;
    for (const raw of Array.isArray(root.body) ? root.body : []) {
      const p = unwrapExportDecl(raw);
      if (p?.type === be && p.id?.name) out.add(p.id.name);
    }
    const visit = (node) => {
      if (!node || typeof node !== 'object' || node.type === be || node.type === je || node.type === Oe) return;
      if (node.type === Ae && node.kind === 'var') {
        for (const decl of node.declarations ?? []) collectPatternNames(decl.id, out);
      }
      for (const k of Object.keys(node)) {
        if (k === 'loc' || k === 'range' || k === 'start' || k === 'end' || k === '__retVal' || k === '__thrownInfo') continue;
        const d = node[k];
        if (Array.isArray(d)) {
          for (const g of d) if (g && typeof g.type === 'string') visit(g);
        } else if (d && typeof d.type === 'string') {
          visit(d);
        }
      }
    };
    visit(root);
  }

  function collectLexicalDecls(stmts, out) {
    for (const raw of stmts ?? []) {
      const r = unwrapExportDecl(raw);
      if (!r || typeof r !== 'object') continue;
      if (r.type === Ae && r.kind !== 'var') {
        for (const p of r.declarations ?? []) collectPatternNames(p.id, out);
      } else if ((r.type === 'ClassDeclaration' || r.type === be) && r.id?.name) {
        out.add(r.id.name);
      }
    }
  }

  function hoistFunctionDecls(stmts, env, modCtx) {
    for (const raw of stmts ?? []) {
      const r = unwrapExportDecl(raw);
      if (r?.type === be && r.id?.name) {
        env.m.set(r.id.name, { k: 'fn', node: r, env, modCtx });
      }
    }
  }

  function analyzeAst(ast, mode, moduleFilePath, resolveLocalImportedVal = null) {
    const isModule = mode === 'module';
    const isCjs = mode === 'cjs';
    const modPath = moduleFilePath ? A.resolve(moduleFilePath) : null;
    const modDir = modPath ? A.dirname(modPath) : null;
    const modHref = modPath ? ge(modPath).href : null;
    const rootModCtx = { modPath, modDir, modHref, errors: [], resolveLocalImportedVal };
    let activeModCtx = rootModCtx;

    const esmSpecs = [];
    const cjsRequireSpecs = [];
    const cjsResolveSpecs = [];
    const builtinProbes = [];
    const importBindings = new Map();
    const localExportMap = new Map();
    const reExportMap = new Map();
    const starExports = [];
    const nsStarExports = [];
    const requiredImports = [];
    const preboundImports = new Map();
    let defaultExportExpr = null;
    let defaultExportVal = null;
    let hasTopLevelAwait = false;

    if (isModule) {
      const checkTla = (node) => {
        if (!node || typeof node !== 'object' || hasTopLevelAwait || node.type === be || node.type === je || node.type === Oe) {
          return;
        }
        if (node.type === In || (node.type === Ke && node.await === true)) {
          hasTopLevelAwait = true;
          return;
        }
        for (const k of Object.keys(node)) {
          if (k === 'loc' || k === 'range' || k === 'start' || k === 'end') continue;
          const child = node[k];
          if (Array.isArray(child)) {
            for (const item of child) if (item && typeof item.type === 'string') checkTla(item);
          } else if (child && typeof child.type === 'string') {
            checkTla(child);
          }
        }
      };
      checkTla(ast);

      for (const stmt of ast.body ?? []) {
        if (!stmt || typeof stmt !== 'object') continue;
        if (stmt.type === Rn && typeof stmt.source?.value === 'string') {
          const spec = stmt.source.value;
          const { importType, badAttr } = parseStaticImportAttributes(stmt.attributes);
          const bns = builtinNamespaceForSpec(spec);
          esmSpecs.push({ spec, importType, badAttr, isStatic: true });
          for (const sp of stmt.specifiers ?? []) {
            if (sp.type === qn) {
              if (sp.local?.name) {
                importBindings.set(sp.local.name, { spec, importedName: 'default' });
                if (bns) preboundImports.set(sp.local.name, bns);
                else if (resolveLocalImportedVal) {
                  const rv = resolveLocalImportedVal(modHref, spec, 'default');
                  if (rv) preboundImports.set(sp.local.name, rv);
                }
              }
              requiredImports.push({ spec, importedName: 'default' });
            } else if (sp.type === An) {
              if (sp.local?.name) {
                importBindings.set(sp.local.name, { spec, importedName: '*ns*' });
                if (bns) preboundImports.set(sp.local.name, bns);
                else if (resolveLocalImportedVal) {
                  const starMap = resolveLocalImportedVal(modHref, spec, '*');
                  if (starMap instanceof Map) {
                    preboundImports.set(sp.local.name, {
                      k: 'obj',
                      id: ++objSeq,
                      fn: 0,
                      props: Array.from(starMap, ([key, val]) => ({ key, val })),
                    });
                  }
                }
              }
            } else if (sp.type === On) {
              const imported = propKeyName(sp.imported);
              if (imported !== null) {
                if (sp.local?.name) {
                  importBindings.set(sp.local.name, { spec, importedName: imported });
                  if (bns) {
                    const pv = propVal(bns, imported, rootModCtx);
                    if (pv.k !== 'dyn') preboundImports.set(sp.local.name, pv);
                  } else if (resolveLocalImportedVal) {
                    const rv = resolveLocalImportedVal(modHref, spec, imported);
                    if (rv) preboundImports.set(sp.local.name, rv);
                  }
                }
                requiredImports.push({ spec, importedName: imported });
              }
            }
          }
        } else if (stmt.type === Cn) {
          const decl = stmt.declaration;
          if ((decl?.type === be || decl?.type === 'ClassDeclaration') && decl.id?.name) {
            localExportMap.set('default', decl.id.name);
          } else {
            localExportMap.set('default', '*default*');
            defaultExportExpr = decl ?? null;
          }
        } else if (stmt.type === Tn) {
          if (typeof stmt.source?.value === 'string') {
            const spec = stmt.source.value;
            const { importType, badAttr } = parseStaticImportAttributes(stmt.attributes);
            esmSpecs.push({ spec, importType, badAttr, isStatic: true });
            for (const sp of stmt.specifiers ?? []) {
              if (sp.type === Ot) {
                const localName = propKeyName(sp.local);
                const exportedName = propKeyName(sp.exported);
                if (localName !== null && exportedName !== null) {
                  reExportMap.set(exportedName, { spec, importedName: localName });
                  requiredImports.push({ spec, importedName: localName });
                }
              }
            }
          } else {
            for (const sp of stmt.specifiers ?? []) {
              if (sp.type === Ot) {
                const localName = propKeyName(sp.local);
                const exportedName = propKeyName(sp.exported);
                if (localName !== null && exportedName !== null) {
                  localExportMap.set(exportedName, localName);
                }
              }
            }
            const decl = stmt.declaration;
            if (decl) {
              if ((decl.type === be || decl.type === 'ClassDeclaration') && decl.id?.name) {
                localExportMap.set(decl.id.name, decl.id.name);
              } else if (decl.type === Ae) {
                const names = new Set();
                for (const d of decl.declarations ?? []) collectPatternNames(d.id, names);
                for (const nm of names) localExportMap.set(nm, nm);
              }
            }
          }
        } else if (stmt.type === En && typeof stmt.source?.value === 'string') {
          const spec = stmt.source.value;
          const { importType, badAttr } = parseStaticImportAttributes(stmt.attributes);
          esmSpecs.push({ spec, importType, badAttr, isStatic: true });
          if (stmt.exported) {
            const exportedName = propKeyName(stmt.exported);
            if (exportedName !== null) {
              localExportMap.set(exportedName, `*ns*:${exportedName}`);
              nsStarExports.push({ exportedName, spec });
            }
          } else {
            starExports.push(spec);
          }
        }
      }
    }

    const isRendererBundle = !!(modPath && modPath.startsWith(A.join(K, 'dist') + A.sep));
    const cjsWrapperBody = isCjs ? ast.body?.[0]?.expression?.body : null;
    let fnSeq = 0;
    let inUncalledPass = false;
    let activeReturnBucket = null;
    let activeReturnSettleBucket = null;
    let activeThrowSettleBucket = null;
    let activeThrowBucket = null;
    let activeTryCatchDepth = 0;
    let activePromSettlement = null;
    let branchUncertainDepth = 0;
    let activeGenState = null;
    let activeGenInstance = null;
    let topModuleEnv = null;
    const allFns = [];
    const calledFnNodes = new Set();

    const flattenCallArgNodes = (rawArgs, env, mCtx) => {
      const out = [];
      for (const an of rawArgs ?? []) {
        if (!an) {
          out.push({ type: '__Val', __retVal: { k: 'undef' } });
        } else if (an.type === '__ArrSpread' && an.arr) {
          const spInfo = getArraySpreadInfo(an.arr);
          for (const el of spInfo.items) out.push({ type: '__Val', __retVal: el });
          if (spInfo.hasDynTail) out.push({ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } });
        } else if (an.type === Xt) {
          const sv = evalExpr(an.argument, env, mCtx);
          if (sv.k === 'arr') {
            const spInfo = getArraySpreadInfo(sv);
            for (const el of spInfo.items) out.push({ type: '__Val', __retVal: el });
            if (spInfo.hasDynTail) out.push({ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } });
          } else if (sv.k === 'str') {
            for (const ch of Array.from(sv.v)) out.push({ type: '__Val', __retVal: { k: 'str', v: ch } });
          } else {
            out.push({ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } });
          }
        } else {
          out.push(
            Object.prototype.hasOwnProperty.call(an, '__retVal')
              ? an
              : { type: '__Val', __retVal: evalExpr(an, env, mCtx) }
          );
        }
      }
      return out;
    };

    const walkStmts = (stmts, fnOwner, condDepth, lexEnv, varEnv, dead, callDepth) => {
      let curDepth = condDepth;
      let isDead = dead;
      for (const s of stmts ?? []) {
        const rawDecl = unwrapExportDecl(s);
        walkNode(s, fnOwner, curDepth, lexEnv, varEnv, rawDecl?.type === be ? false : isDead, callDepth);
        if (!isDead) {
          if (mustTerminate(s)) isDead = true;
          else if (mayJumpOut(s, 0)) curDepth += 1;
        }
      }
    };

    const mayMutateState = (n) => {
      if (!n || typeof n !== 'object') return false;
      if (Object.prototype.hasOwnProperty.call(n, '__mut')) return n.__mut;
      if (n.type === be || n.type === je || n.type === Oe) {
        n.__mut = false;
        return false;
      }
      if (
        n.type === Nt ||
        n.type === zt ||
        n.type === Qt ||
        n.type === 'NewExpression' ||
        n.type === 'YieldExpression' ||
        n.type === Ae ||
        (n.type === dt && n.operator === 'delete')
      ) {
        n.__mut = true;
        return true;
      }
      let res = false;
      for (const k of Object.keys(n)) {
        if (
          k === 'loc' ||
          k === 'range' ||
          k === 'start' ||
          k === 'end' ||
          k === '__retVal' ||
          k === '__thrownInfo' ||
          k === '__mut'
        ) {
          continue;
        }
        const ch = n[k];
        if (Array.isArray(ch)) {
          for (const item of ch) {
            if (item && typeof item.type === 'string' && mayMutateState(item)) {
              res = true;
              break;
            }
          }
          if (res) break;
        } else if (ch && typeof ch.type === 'string' && mayMutateState(ch)) {
          res = true;
          break;
        }
      }
      n.__mut = res;
      return res;
    };

    const createStateSnapshot = (lexStart, fnOwner) => {
      const vars = [];
      const objs = new Map();
      const arrs = new Map();
      const visitComposite = (cv) => {
        if (!cv) return;
        if (cv.k === 'choice') {
          for (const opt of cv.vals) visitComposite(opt);
          return;
        }
        if (cv.fn !== fnOwner) return;
        if (cv.k === 'obj' && !objs.has(cv)) {
          objs.set(cv, cv.props.slice());
          for (const pr of cv.props) visitComposite(pr.val);
        } else if (cv.k === 'arr' && !arrs.has(cv)) {
          arrs.set(cv, {
            elems: cv.elems.slice(),
            sparse: cv.sparse ? new Map(cv.sparse) : null,
            dyn: !!cv.dyn,
            explicitLen: cv.explicitLen,
          });
          for (const el of cv.elems) visitComposite(el);
          if (cv.sparse) {
            for (const sv of cv.sparse.values()) visitComposite(sv);
          }
        }
      };
      for (let sc = lexStart; sc && sc.f === fnOwner; sc = sc.p) {
        const copy = new Map(sc.m);
        vars.push([sc, copy]);
        for (const vl of copy.values()) visitComposite(vl);
      }
      return { vars, objs, arrs, promSettled: activePromSettlement ? activePromSettlement.state : null };
    };

    const restoreStateSnapshot = (snap) => {
      if (activePromSettlement && snap.promSettled !== null && snap.promSettled !== undefined) {
        activePromSettlement.state = snap.promSettled;
      }
      for (const [sc, mp] of snap.vars) {
        sc.m.clear();
        for (const [k, vl] of mp) sc.m.set(k, vl);
      }
      for (const [ov, pr] of snap.objs) {
        ov.props.length = 0;
        ov.props.push(...pr);
      }
      for (const [av, st] of snap.arrs) {
        av.elems.length = 0;
        av.elems.push(...st.elems);
        av.sparse = st.sparse ? new Map(st.sparse) : null;
        av.dyn = st.dyn;
        if (st.explicitLen !== undefined) av.explicitLen = st.explicitLen;
        else delete av.explicitLen;
      }
    };

    const mergeStateSnapshots = (baseSnap, branchSnaps) => {
      if (branchSnaps.length === 0) return;
      if (branchSnaps.length === 1) {
        restoreStateSnapshot(branchSnaps[0]);
        return;
      }
      for (let idx = 0; idx < baseSnap.vars.length; idx += 1) {
        const [sc] = baseSnap.vars[idx];
        const allKeys = new Set();
        for (const bs of branchSnaps) {
          for (const k of bs.vars[idx][1].keys()) allKeys.add(k);
        }
        sc.m.clear();
        for (const k of allKeys) {
          let acc = null;
          for (const bs of branchSnaps) {
            const bv = bs.vars[idx][1].get(k) ?? { k: 'undef' };
            acc = acc ? mergeBranchVals(acc, bv) : bv;
          }
          sc.m.set(k, acc ?? { k: 'dyn' });
        }
      }
      for (const ov of baseSnap.objs.keys()) {
        const branchProps = branchSnaps.map((bs) => bs.objs.get(ov) ?? baseSnap.objs.get(ov));
        ov.props.length = 0;
        const firstP = branchProps[0];
        if (
          firstP &&
          branchProps.every((bp) => bp && valEquals({ k: 'obj', id: ov.id, props: firstP }, { k: 'obj', id: ov.id, props: bp }))
        ) {
          ov.props.push(...firstP);
        } else {
          const mats = branchProps.map((bp) => (bp ? materializeObj({ props: bp }) : { m: new Map(), dyn: true }));
          const anyDyn = mats.some((m) => m.dyn);
          if (anyDyn) ov.props.push({ dyn: true });
          const allObjKeys = new Set();
          for (const m of mats) for (const k of m.m.keys()) allObjKeys.add(k);
          for (const key of allObjKeys) {
            let acc = null;
            for (const m of mats) {
              const kv = m.m.get(key) ?? (m.dyn ? { k: 'dyn' } : { k: 'undef' });
              acc = acc ? mergeBranchVals(acc, kv) : kv;
            }
            ov.props.push({ key, val: acc ?? { k: 'dyn' } });
          }
        }
      }
      for (const av of baseSnap.arrs.keys()) {
        const branchArrs = branchSnaps.map((bs) => bs.arrs.get(av) ?? baseSnap.arrs.get(av));
        av.elems.length = 0;
        av.sparse = null;
        delete av.explicitLen;
        const firstA = branchArrs[0];
        if (
          firstA &&
          branchArrs.every(
            (ba) =>
              ba &&
              valEquals(
                { k: 'arr', id: av.id, elems: firstA.elems, sparse: firstA.sparse, dyn: firstA.dyn, explicitLen: firstA.explicitLen },
                { k: 'arr', id: av.id, elems: ba.elems, sparse: ba.sparse, dyn: ba.dyn, explicitLen: ba.explicitLen }
              )
          )
        ) {
          av.elems.push(...firstA.elems);
          av.sparse = firstA.sparse ? new Map(firstA.sparse) : null;
          av.dyn = firstA.dyn;
          if (firstA.explicitLen !== undefined) av.explicitLen = firstA.explicitLen;
        } else if (branchArrs.every(Boolean)) {
          const maxDense = Math.min(
            MAX_DENSE_ARR,
            Math.max(...branchArrs.map((ba) => ba.elems.length))
          );
          for (let i = 0; i < maxDense; i += 1) {
            let acc = null;
            for (const ba of branchArrs) {
              const ei = getArrayElem(ba, i);
              acc = acc ? mergeBranchVals(acc, ei) : ei;
            }
            av.elems.push(acc ?? { k: 'dyn' });
          }
          const sparseKeys = new Set();
          for (const ba of branchArrs) {
            if (ba.sparse) {
              for (const sk of ba.sparse.keys()) {
                if (sk >= maxDense) sparseKeys.add(sk);
              }
            }
          }
          if (sparseKeys.size > 0) {
            av.sparse = new Map();
            for (const sk of [...sparseKeys].sort((a, b) => a - b)) {
              let acc = null;
              for (const ba of branchArrs) {
                const si = getArrayElem(ba, sk);
                acc = acc ? mergeBranchVals(acc, si) : si;
              }
              av.sparse.set(sk, acc ?? { k: 'dyn' });
            }
          }
          const firstLen = firstA.explicitLen ?? firstA.elems.length;
          const sameExactLen = branchArrs.every(
            (ba) => !ba.dyn && (ba.explicitLen ?? ba.elems.length) === firstLen
          );
          if (sameExactLen) {
            av.explicitLen = firstLen;
            av.dyn = false;
          } else {
            av.dyn = true;
          }
        } else {
          av.dyn = true;
        }
      }
      if (activePromSettlement) {
        const stList = branchSnaps
          .map((bs) => bs.promSettled)
          .filter((st) => st !== null && st !== undefined);
        if (stList.length > 0) {
          if (stList.every((st) => st === 'settled')) activePromSettlement.state = 'settled';
          else if (stList.every((st) => st === 'unsettled')) activePromSettlement.state = 'unsettled';
          else activePromSettlement.state = 'maybe';
        }
      }
    };

    const bindPattern = (pat, val, evalEnv, modCtx, onBind, patCtx = null) => {
      if (!pat || typeof pat !== 'object') return false;
      const v = val ?? { k: 'undef' };
      const pOwner = patCtx?.fnOwner ?? (evalEnv?.f ?? 0);
      const pDepth = patCtx?.condDepth ?? (evalEnv?.d ?? 0);
      const pVarEnv = patCtx?.varEnv ?? evalEnv;
      const pDead = !!patCtx?.dead;
      const pCallDepth = patCtx?.callDepth ?? 0;

      if (v.k === 'choice' && pat.type !== P) {
        const accByName = new Map();
        let allMustThrow = v.vals.length > 0;
        const canSnap = !pDead && v.vals.length > 1;
        const baseSnap = canSnap ? createStateSnapshot(evalEnv, pOwner) : null;
        const branchSnaps = [];
        for (const opt of v.vals) {
          if (baseSnap) restoreStateSnapshot(baseSnap);
          const optEnv = {
            m: new Map(),
            p: evalEnv,
            f: pOwner,
            d: evalEnv?.d ?? pDepth,
            __isBindPatEnv: true,
          };
          const branchMustThrow = bindPattern(
            pat,
            opt,
            optEnv,
            modCtx,
            (nm, vl) => {
              optEnv.m.set(nm, vl);
              const prev = accByName.get(nm);
              accByName.set(nm, prev ? mergeBranchVals(prev, vl) : vl);
            },
            patCtx
          );
          if (!branchMustThrow) {
            allMustThrow = false;
            if (baseSnap) branchSnaps.push(createStateSnapshot(evalEnv, pOwner));
          }
        }
        if (baseSnap && branchSnaps.length > 0) {
          mergeStateSnapshots(baseSnap, branchSnaps);
        }
        for (const [nm, mergedVal] of accByName) {
          onBind(nm, mergedVal);
        }
        return allMustThrow;
      }
      if (pat.type === P) {
        onBind(pat.name, v);
        return false;
      }
      if (pat.type === Be) {
        if (pat.object) walkNode(pat.object, pOwner, pDepth, evalEnv, pVarEnv, pDead, pCallDepth);
        if (pat.computed && pat.property) {
          clearAstAnnotations(pat.property);
          walkNode(pat.property, pOwner, pDepth, evalEnv, pVarEnv, pDead, pCallDepth);
          if (!pDead && pat.property.__thrownInfo?.onlyThrow) return true;
        }
        if (!pDead) {
          mutateMemberProp(pat, v, evalEnv, pOwner, pDepth, false, modCtx);
        }
        return false;
      }
      if (pat.type === pt) {
        if (pat.left?.type === Be) {
          if (pat.left.object) walkNode(pat.left.object, pOwner, pDepth, evalEnv, pVarEnv, pDead, pCallDepth);
          if (pat.left.computed && pat.left.property) {
            clearAstAnnotations(pat.left.property);
            walkNode(pat.left.property, pOwner, pDepth, evalEnv, pVarEnv, pDead, pCallDepth);
            if (!pDead && pat.left.property.__thrownInfo?.onlyThrow) return true;
          }
        }
        let eff = v;
        if (!pDead && v.k === 'undef' && pat.right) {
          clearAstAnnotations(pat.right);
          walkNode(pat.right, pOwner, pDepth, evalEnv, pVarEnv, false, pCallDepth);
          if (pat.right.__thrownInfo?.onlyThrow) return true;
          eff = evalExpr(pat.right, evalEnv, modCtx);
        } else if (!pDead && v.k === 'dyn' && pat.right) {
          clearAstAnnotations(pat.right);
          const preDefSnap = createStateSnapshot(evalEnv, pOwner);
          walkNode(pat.right, pOwner, pDepth + 1, evalEnv, pVarEnv, false, pCallDepth);
          const postDefSnap = createStateSnapshot(evalEnv, pOwner);
          if (pat.right.__thrownInfo?.onlyThrow) {
            restoreStateSnapshot(preDefSnap);
          } else {
            mergeStateSnapshots(preDefSnap, [preDefSnap, postDefSnap]);
            eff = mergeBranchVals({ k: 'dyn' }, evalExpr(pat.right, evalEnv, modCtx));
          }
        } else if (pat.right) {
          walkNode(pat.right, pOwner, pDepth + 1, evalEnv, pVarEnv, true, pCallDepth);
        }
        if (pat.left?.type === Be) {
          if (!pDead) {
            mutateMemberProp(pat.left, eff, evalEnv, pOwner, pDepth, false, modCtx);
          }
          return false;
        }
        return bindPattern(pat.left, eff, evalEnv, modCtx, onBind, patCtx);
      }
      if (pat.type === Pn) {
        const sibEnv = evalEnv?.__isBindPatEnv
          ? evalEnv
          : { m: new Map(), p: evalEnv, f: pOwner, d: evalEnv?.d ?? pDepth, __isBindPatEnv: true };
        const sibBind = evalEnv?.__isBindPatEnv
          ? onBind
          : (nm, vl) => {
              sibEnv.m.set(nm, vl);
              onBind(nm, vl);
            };
        const usedKeys = new Set();
        for (const prop of pat.properties ?? []) {
          if (prop?.type === Gn) {
            if (prop.computed && prop.key) {
              clearAstAnnotations(prop.key);
              walkNode(prop.key, pOwner, pDepth, sibEnv, pVarEnv, pDead, pCallDepth);
              if (!pDead && prop.key.__thrownInfo?.onlyThrow) return true;
            }
            const k = prop.computed
              ? (evalStr(prop.key, sibEnv, modCtx) ?? propKeyName(prop.key))
              : propKeyName(prop.key);
            if (k !== null) usedKeys.add(k);
            const sub = k !== null ? propVal(v, k, modCtx) : { k: 'dyn' };
            if (bindPattern(prop.value, sub, sibEnv, modCtx, sibBind, patCtx)) return true;
          } else if (prop?.type === Gt) {
            const ep = enumerablePropsOf(v);
            const restProps = [];
            if (ep.dyn) restProps.push({ dyn: true });
            for (const [rk, rv] of ep.entries) {
              if (!usedKeys.has(rk)) restProps.push({ key: rk, val: rv });
            }
            if (
              bindPattern(
                prop.argument,
                ep.dyn && restProps.length === 1
                  ? { k: 'dyn' }
                  : { k: 'obj', id: ++objSeq, fn: pOwner, props: restProps },
                sibEnv,
                modCtx,
                sibBind,
                patCtx
              )
            ) {
              return true;
            }
          }
        }
        return false;
      }
      if (pat.type === Un) {
        const sibEnv = evalEnv?.__isBindPatEnv
          ? evalEnv
          : { m: new Map(), p: evalEnv, f: pOwner, d: evalEnv?.d ?? pDepth, __isBindPatEnv: true };
        const sibBind = evalEnv?.__isBindPatEnv
          ? onBind
          : (nm, vl) => {
              sibEnv.m.set(nm, vl);
              onBind(nm, vl);
            };
        const elems = pat.elements ?? [];
        for (let idx = 0; idx < elems.length; idx += 1) {
          const el = elems[idx];
          if (!el) continue;
          if (el.type === Gt) {
            if (v.k === 'arr') {
              const totalLen = v.explicitLen ?? v.elems.length;
              const sliced = {
                k: 'arr',
                id: ++objSeq,
                fn: pOwner,
                elems: [],
                sparse: null,
                dyn: v.dyn,
                ...(!v.dyn ? { explicitLen: Math.max(0, totalLen - idx) } : {}),
              };
              const maxDense = Math.max(0, v.elems.length - idx);
              for (let si = 0; si < maxDense; si += 1) {
                setArrayElem(sliced, si, getArrayElem(v, idx + si));
              }
              if (v.sparse) {
                for (const [sk, sv] of v.sparse.entries()) {
                  if (sk >= idx) setArrayElem(sliced, sk - idx, sv);
                }
              }
              if (bindPattern(el.argument, sliced, sibEnv, modCtx, sibBind, patCtx)) return true;
            } else {
              if (bindPattern(el.argument, { k: 'dyn' }, sibEnv, modCtx, sibBind, patCtx)) return true;
            }
          } else {
            const sub = v.k === 'arr' ? getArrayElem(v, idx) : { k: 'dyn' };
            if (bindPattern(el, sub, sibEnv, modCtx, sibBind, patCtx)) return true;
          }
        }
      }
      return false;
    };

    const invokeInlineFn = (
      fnVal,
      argNodes,
      callerEnv,
      callerFnOwner,
      callerCondDepth,
      nextCallDepth,
      genStepOpts = null,
      callThisVal = null
    ) => {
      const fnNode = fnVal.node;
      const genInst = genStepOpts?.gen ?? null;
      const genCloseSeg = genStepOpts?.closeSeg;
      const isGenClose = genCloseSeg !== undefined;
      const genStepTarget = !isGenClose ? (genStepOpts?.targetSeg ?? null) : null;
      if (genInst?.done) return { k: 'undef' };
      if (isGenClose && !genInst?.frame) {
        if (genInst) genInst.done = true;
        return { k: 'undef' };
      }
      if (!isGenClose && (genStepTarget === null || genStepTarget === Infinity)) {
        calledFnNodes.add(fnNode);
      }
      const callerModCtx = genStepOpts?.callerModCtx ?? activeModCtx;
      const calleeModCtx = fnVal.modCtx
        ? fnVal.modCtx.errors === rootModCtx.errors
          ? fnVal.modCtx
          : { ...fnVal.modCtx, errors: rootModCtx.errors }
        : activeModCtx;
      const flatArgs = flattenCallArgNodes(argNodes, callerEnv, callerModCtx);

      const prevModCtx = activeModCtx;
      const prevBucket = activeReturnBucket;
      const prevRetSettleBucket = activeReturnSettleBucket;
      const prevThrowSettleBucket = activeThrowSettleBucket;
      const prevThrowBucket = activeThrowBucket;
      const prevTryDepth = activeTryCatchDepth;
      const prevPromSettlement = activePromSettlement;
      const prevBranchUncertain = branchUncertainDepth;
      const prevGen = activeGenState;
      const prevGenInst = activeGenInstance;
      const retVals = [];
      const retSettleStates = [];
      const throwSettleStates = [];
      const throwVals = [];
      let lastCallThrowInfo = null;

      const evaledCallerArgs = flatArgs.map((an) =>
        an?.type === Xt ? { isSpread: true } : { isSpread: false, val: evalExpr(an, callerEnv, callerModCtx) }
      );

      activeModCtx = calleeModCtx;
      const tracksCallerSettlement =
        !genInst &&
        !genStepOpts?.throwHolder?.__promSettlement &&
        !genStepOpts?.throwHolder?.__catchesSyncThrow &&
        prevPromSettlement !== null;
      if (genStepOpts?.throwHolder?.__promSettlement) {
        genStepOpts.throwHolder.__promSettlement.execThrowBucket = throwVals;
        activePromSettlement = genStepOpts.throwHolder.__promSettlement;
        branchUncertainDepth = 0;
      } else if (
        genInst ||
        (genStepOpts?.throwHolder?.__catchesSyncThrow && !genStepOpts?.throwHolder?.__promSettlement)
      ) {
        activePromSettlement = null;
      }
      try {
        activeReturnBucket = retVals;
        activeReturnSettleBucket = tracksCallerSettlement ? retSettleStates : null;
        activeThrowSettleBucket = tracksCallerSettlement ? throwSettleStates : null;
        activeThrowBucket = throwVals;
        activeTryCatchDepth = 0;

        let paramEnv;
        let bodyEnv;
        let freshBody = true;
        let paramMustThrow = false;
        if (genInst?.frame) {
          paramEnv = genInst.frame.paramEnv;
          bodyEnv = genInst.frame.bodyEnv;
          freshBody = false;
        } else {
          paramEnv = { m: new Map(), p: fnVal.env, f: callerFnOwner, d: callerCondDepth };
          if (fnNode.type !== Oe) {
            const effThis = fnVal.hasBoundThis ? fnVal.boundThis : (callThisVal ?? { k: 'undef' });
            paramEnv.m.set('this', effThis);
          }
          if (fnNode.type === je && fnNode.id?.name) paramEnv.m.set(fnNode.id.name, fnVal);
          const paramPatCtx = {
            fnOwner: callerFnOwner,
            condDepth: callerCondDepth,
            varEnv: paramEnv,
            dead: false,
            callDepth: nextCallDepth,
          };
          const params = fnNode.params ?? [];
          let sawUnknownSpread = false;
          for (let idx = 0; idx < params.length; idx += 1) {
            const param = params[idx];
            if (param?.type === Gt) {
              const restElems = [];
              let dyn = sawUnknownSpread;
              for (let aIdx = idx; aIdx < evaledCallerArgs.length; aIdx += 1) {
                const ea = evaledCallerArgs[aIdx];
                if (ea.isSpread) {
                  dyn = true;
                } else {
                  restElems.push(ea.val);
                }
              }
              if (
                bindPattern(
                  param.argument,
                  { k: 'arr', id: ++objSeq, fn: callerFnOwner, elems: restElems, dyn },
                  paramEnv,
                  activeModCtx,
                  (nm, vl) => paramEnv.m.set(nm, vl),
                  paramPatCtx
                )
              ) {
                paramMustThrow = true;
              }
              break;
            }
            let argVal;
            if (sawUnknownSpread) {
              argVal = { k: 'dyn' };
            } else if (idx < evaledCallerArgs.length) {
              if (evaledCallerArgs[idx].isSpread) {
                sawUnknownSpread = true;
                argVal = { k: 'dyn' };
              } else {
                argVal = evaledCallerArgs[idx].val;
              }
            } else {
              argVal = { k: 'undef' };
            }
            if (bindPattern(param, argVal, paramEnv, activeModCtx, (nm, vl) => paramEnv.m.set(nm, vl), paramPatCtx)) {
              paramMustThrow = true;
              break;
            }
          }
          if (!fnNode.body) return { k: 'undef' };
          bodyEnv = { m: new Map(), p: paramEnv, f: callerFnOwner, d: callerCondDepth };
          const hoisted = new Set();
          collectHoistedVars(fnNode.body, hoisted);
          if (fnNode.body.type === Ce) collectLexicalDecls(fnNode.body.body, hoisted);
          for (const nm of hoisted) bodyEnv.m.set(nm, { k: 'dyn' });
          if (fnNode.body.type === Ce) {
            hoistFunctionDecls(fnNode.body.body, bodyEnv, activeModCtx);
          }
          if (genInst) {
            genInst.frame = { paramEnv, bodyEnv };
          }
        }
        if (!fnNode.body) return { k: 'undef' };

        activeGenInstance = genInst;
        activeGenState = genStepOpts?.collectOnly
          ? {
              collectOnly: true,
              curSeg: 0,
              targetCloseSeg: genStepOpts.targetCloseSeg ?? 0,
              collectedFinalizers: [],
              delegatedClosers: [],
            }
          : genStepTarget !== null
            ? {
                curSeg: 0,
                targetSeg: genStepTarget,
                minSeg: genStepOpts?.minSeg ?? 0,
                yielded: false,
                yieldedVal: { k: 'undef' },
                exhaustYieldVals: [],
              }
            : null;

        const rootWalkNode = genStepOpts?.customRootNode ?? fnNode.body;
        const rootLexEnv = genStepOpts?.customLexEnv ?? bodyEnv;
        const rootVarEnv = genStepOpts?.customVarEnv ?? bodyEnv;
        const rootCondDepth = genStepOpts?.customCondDepth ?? callerCondDepth;

        if (!paramMustThrow) {
          if (rootWalkNode.type === Ce && rootWalkNode === fnNode.body) {
            walkStmts(fnNode.body.body, callerFnOwner, rootCondDepth, rootLexEnv, rootVarEnv, false, nextCallDepth);
            if (!genInst && !mustTerminate(fnNode.body, 0, 0, 0)) {
              retVals.push({ k: 'undef' });
              if (tracksCallerSettlement && activePromSettlement) {
                retSettleStates.push(activePromSettlement.state);
              }
            }
          } else {
            walkNode(rootWalkNode, callerFnOwner, rootCondDepth, rootLexEnv, rootVarEnv, false, nextCallDepth);
            if (!genInst && rootWalkNode === fnNode.body && !fnNode.body.__thrownInfo?.onlyThrow) {
              retVals.push(evalExpr(fnNode.body, bodyEnv, activeModCtx));
              if (tracksCallerSettlement && activePromSettlement) {
                retSettleStates.push(activePromSettlement.state);
              }
            }
          }
        }
        if (genInst && activeGenState) {
          if (activeGenState.collectOnly) {
            return {
              k: 'gen_collect',
              collectedFinalizers: activeGenState.collectedFinalizers,
              delegatedClosers: activeGenState.delegatedClosers,
            };
          }
          if (genStepTarget === Infinity && activeGenState.exhaustYieldVals.length > 0) {
            const batchMerged = activeGenState.exhaustYieldVals.reduce((a, b) => mergeBranchVals(a, b));
            genInst.exhaustYieldedVal = genInst.exhaustYieldedVal
              ? mergeBranchVals(genInst.exhaustYieldedVal, batchMerged)
              : batchMerged;
          }
          genInst.lastYielded = !!activeGenState.yielded;
          genInst.lastYieldedVal = activeGenState.yielded ? activeGenState.yieldedVal : { k: 'undef' };
          if (!genStepOpts?.customRootNode && (genStepTarget === Infinity || !activeGenState.yielded)) {
            genInst.done = true;
          }
        }
        if (!genInst && throwVals.length > 0) {
          const mergedThrow =
            throwVals.length === 1 ? throwVals[0] : throwVals.reduce((a, b) => mergeBranchVals(a, b));
          const onlyThrow =
            paramMustThrow ||
            (retVals.length === 0 &&
              (fnNode.body.type === Ce
                ? mustTerminate(fnNode.body, 0, 0, 0)
                : !!fnNode.body.__thrownInfo?.onlyThrow));
          lastCallThrowInfo = { hasThrow: true, onlyThrow, rejVal: mergedThrow };
          const settledInTarget =
            activePromSettlement &&
            activePromSettlement.execThrowBucket === prevThrowBucket &&
            activePromSettlement.state === 'settled';
          if (
            !fnNode.async &&
            prevThrowBucket &&
            prevTryDepth === 0 &&
            !genStepOpts?.throwHolder?.__catchesSyncThrow &&
            !settledInTarget
          ) {
            prevThrowBucket.push(...throwVals);
          } else if (!fnNode.async && tracksCallerSettlement && prevTryDepth > 0 && throwSettleStates.length > 0) {
            retSettleStates.push(...throwSettleStates);
          }
        }
        if (tracksCallerSettlement && prevPromSettlement && retSettleStates.length > 0) {
          if (retSettleStates.every((st) => st === 'settled')) prevPromSettlement.state = 'settled';
          else if (retSettleStates.every((st) => st === 'unsettled')) prevPromSettlement.state = 'unsettled';
          else prevPromSettlement.state = 'maybe';
        }
      } finally {
        activeModCtx = prevModCtx;
        activeReturnBucket = prevBucket;
        activeReturnSettleBucket = prevRetSettleBucket;
        activeThrowSettleBucket = prevThrowSettleBucket;
        activeThrowBucket = prevThrowBucket;
        activeTryCatchDepth = prevTryDepth;
        activePromSettlement = prevPromSettlement;
        branchUncertainDepth = prevBranchUncertain;
        activeGenState = prevGen;
        activeGenInstance = prevGenInst;
      }
      let finalRet;
      if (retVals.length === 0) finalRet = { k: 'undef' };
      else if (retVals.length === 1) finalRet = retVals[0];
      else finalRet = retVals.reduce((acc, rv) => mergeBranchVals(acc, rv));
      if (!genInst && fnNode.async && !fnNode.generator) {
        return combineCallbackPromOutcomes(finalRet, lastCallThrowInfo);
      }
      if (lastCallThrowInfo && genStepOpts?.throwHolder) {
        genStepOpts.throwHolder.__thrownInfo = lastCallThrowInfo;
      }
      return finalRet;
    };

    const combineCallbackPromOutcomes = (retVal, throwInfo) => {
      if (throwInfo?.onlyThrow) {
        return { k: 'prom', val: { k: 'undef' }, rejVal: throwInfo.rejVal, state: 'rejected' };
      }
      const fulVals = [];
      const rejVals = [];
      if (throwInfo?.hasThrow) {
        rejVals.push(throwInfo.rejVal);
      }
      const opts = retVal?.k === 'choice' ? retVal.vals : [retVal ?? { k: 'undef' }];
      for (const opt of opts) {
        if (opt?.k === 'prom') {
          if (opt.state !== 'rejected') fulVals.push(opt.val ?? { k: 'undef' });
          if (opt.state !== 'fulfilled') rejVals.push(opt.rejVal ?? { k: 'dyn' });
        } else {
          fulVals.push(opt ?? { k: 'undef' });
        }
      }
      const mFul = fulVals.length === 0 ? { k: 'undef' } : fulVals.reduce((a, b) => mergeBranchVals(a, b));
      const mRej = rejVals.length === 0 ? { k: 'undef' } : rejVals.reduce((a, b) => mergeBranchVals(a, b));
      const st =
        fulVals.length > 0 && rejVals.length === 0
          ? 'fulfilled'
          : rejVals.length > 0 && fulVals.length === 0
            ? 'rejected'
            : 'maybe';
      return { k: 'prom', val: mFul, rejVal: mRej, state: st };
    };

    const handleRequireCall = (reqVal, specStr) => {
      if (specStr === null) return;
      cjsRequireSpecs.push({ spec: specStr, base: reqVal.base ?? activeModCtx.modPath, dynBase: !!reqVal.dynBase });
    };

    const handleResolveCall = (resVal, specStr) => {
      if (specStr === null) return;
      cjsResolveSpecs.push({ spec: specStr, base: resVal.base ?? activeModCtx.modPath, dynBase: !!resVal.dynBase });
    };

    const dispatchCallee = (
      calVal,
      rawArgNodes,
      env,
      fnOwner,
      condDepth,
      callDepth,
      callAstNode,
      callThisVal = null
    ) => {
      if (callAstNode) {
        delete callAstNode.__thrownInfo;
        delete callAstNode.__retVal;
      }
      if (!calVal) return;
      const isDeferredPromCb = !!(callAstNode?.__catchesSyncThrow && !callAstNode?.__promSettlement);
      const savedSettle = activePromSettlement;
      if (isDeferredPromCb) activePromSettlement = null;
      try {
        dispatchCalleeInner(calVal, rawArgNodes, env, fnOwner, condDepth, callDepth, callAstNode, callThisVal);
      } finally {
        if (isDeferredPromCb) activePromSettlement = savedSettle;
      }
    };

    const dispatchCalleeInner = (
      calVal,
      rawArgNodes,
      env,
      fnOwner,
      condDepth,
      callDepth,
      callAstNode,
      callThisVal = null
    ) => {
      if (calVal.k === 'choice') {
        let mergedRet = null;
        let hasNonThrowingBranch = false;
        let allOnlyThrow = calVal.vals.length > 0;
        const choiceThrows = [];
        const baseChoiceSnap = calVal.vals.length > 1 ? createStateSnapshot(env, fnOwner) : null;
        const choiceBranchSnaps = [];
        for (const optCal of calVal.vals) {
          if (baseChoiceSnap) restoreStateSnapshot(baseChoiceSnap);
          const branchSettlement = callAstNode?.__promSettlement
            ? {
                id: callAstNode.__promSettlement.id,
                state: callAstNode.__promSettlement.state,
                execThrowBucket: null,
              }
            : null;
          const holder = {
            type: '__ChoiceCall',
            __catchesSyncThrow: !!callAstNode?.__catchesSyncThrow,
            ...(branchSettlement ? { __promSettlement: branchSettlement } : {}),
          };
          dispatchCallee(optCal, rawArgNodes, env, fnOwner, condDepth, callDepth, holder, callThisVal);
          const ti = holder.__thrownInfo;
          if (ti?.hasThrow) {
            choiceThrows.push(ti.rejVal);
            if (!ti.onlyThrow) {
              hasNonThrowingBranch = true;
              allOnlyThrow = false;
            }
          } else {
            hasNonThrowingBranch = true;
            allOnlyThrow = false;
          }
          if (!ti?.onlyThrow) {
            const rv = holder.__retVal ?? { k: 'undef' };
            mergedRet = mergedRet ? mergeBranchVals(mergedRet, rv) : rv;
            if (baseChoiceSnap) choiceBranchSnaps.push(createStateSnapshot(env, fnOwner));
          }
        }
        if (baseChoiceSnap && choiceBranchSnaps.length > 0) {
          mergeStateSnapshots(baseChoiceSnap, choiceBranchSnaps);
        }
        if (callAstNode) {
          if (hasNonThrowingBranch && mergedRet) callAstNode.__retVal = mergedRet;
          if (choiceThrows.length > 0) {
            callAstNode.__thrownInfo = {
              hasThrow: true,
              onlyThrow: allOnlyThrow && !hasNonThrowingBranch,
              rejVal: choiceThrows.reduce((a, b) => mergeBranchVals(a, b)),
            };
          }
        }
        return;
      }
      const flatRawArgs = flattenCallArgNodes(rawArgNodes, env, activeModCtx);
      let argNodes = flatRawArgs;
      if (Array.isArray(calVal.boundArgs) && calVal.boundArgs.length > 0) {
        const pre = calVal.boundArgs.map((bv) => ({ type: '__Val', __retVal: bv }));
        if (calVal.boundUnknownSpread) {
          pre.push({ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } });
        }
        argNodes = [...pre, ...flatRawArgs];
      } else if (calVal.boundUnknownSpread) {
        argNodes = [{ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } }, ...flatRawArgs];
      }
      const effThis = calVal.hasBoundThis ? calVal.boundThis : callThisVal;
      const firstUnknownSpreadIdx = argNodes.findIndex((a) => a?.type === Xt);
      const hasUnknownSpread = firstUnknownSpreadIdx !== -1;
      const arg0Known = argNodes.length >= 1 && firstUnknownSpreadIdx !== 0;
      if (calVal.k === 'bind_m' && calVal.target) {
        if (firstUnknownSpreadIdx === 0) {
          if (callAstNode) callAstNode.__retVal = { ...calVal.target, boundUnknownSpread: true };
          return;
        }
        const thisArgVal = argNodes.length >= 1 ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        const sliceEnd = firstUnknownSpreadIdx === -1 ? argNodes.length : firstUnknownSpreadIdx;
        const addedBound = [];
        for (let bi = 1; bi < sliceEnd; bi += 1) {
          addedBound.push(evalExpr(argNodes[bi], env, activeModCtx));
        }
        const mergedBound = [...(calVal.target.boundArgs ?? []), ...addedBound];
        const nextUnk = !!(calVal.target.boundUnknownSpread || firstUnknownSpreadIdx !== -1);
        const boundArg0 = calVal.target.boundArg0 ?? mergedBound[0];
        if (callAstNode) {
          callAstNode.__retVal = {
            ...calVal.target,
            hasBoundThis: true,
            boundThis: calVal.target.hasBoundThis ? calVal.target.boundThis : thisArgVal,
            boundArgs: mergedBound,
            boundUnknownSpread: nextUnk,
            ...(boundArg0 !== undefined ? { boundArg0 } : {}),
          };
        }
        return;
      }
      if (calVal.k === 'call_m' && calVal.target) {
        if (firstUnknownSpreadIdx === 0) return;
        const nextThis = argNodes[0] ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        dispatchCallee(calVal.target, argNodes.slice(1), env, fnOwner, condDepth, callDepth, callAstNode, nextThis);
        return;
      }
      if (calVal.k === 'apply_m' && calVal.target) {
        if (firstUnknownSpreadIdx === 0 || firstUnknownSpreadIdx === 1) return;
        const nextThis = argNodes[0] ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        const arrVal = argNodes[1] ? evalExpr(argNodes[1], env, activeModCtx) : null;
        if (arrVal?.k === 'arr') {
          const spInfo = getArraySpreadInfo(arrVal);
          const synthArgs = spInfo.items.map((ev) => ({ type: '__Val', __retVal: ev }));
          if (spInfo.hasDynTail) synthArgs.push({ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } });
          dispatchCallee(calVal.target, synthArgs, env, fnOwner, condDepth, callDepth, callAstNode, nextThis);
        } else if (!argNodes[1] || arrVal?.k === 'undef') {
          dispatchCallee(calVal.target, [], env, fnOwner, condDepth, callDepth, callAstNode, nextThis);
        }
        return;
      }
      if (calVal.k === 'refl_apply' && argNodes.length >= 2) {
        if (firstUnknownSpreadIdx >= 0 && firstUnknownSpreadIdx <= 2) return;
        const targetFn = evalExpr(argNodes[0], env, activeModCtx);
        const nextThis = argNodes[1] ? evalExpr(argNodes[1], env, activeModCtx) : { k: 'undef' };
        const arrVal = argNodes[2] ? evalExpr(argNodes[2], env, activeModCtx) : null;
        if (arrVal?.k === 'arr') {
          const spInfo = getArraySpreadInfo(arrVal);
          const synthArgs = spInfo.items.map((ev) => ({ type: '__Val', __retVal: ev }));
          if (spInfo.hasDynTail) synthArgs.push({ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } });
          dispatchCallee(targetFn, synthArgs, env, fnOwner, condDepth, callDepth, callAstNode, nextThis);
        } else if (!argNodes[2] || arrVal?.k === 'undef') {
          dispatchCallee(targetFn, [], env, fnOwner, condDepth, callDepth, callAstNode, nextThis);
        }
        return;
      }
      if (calVal.k === 'url_tostr') {
        if (callAstNode) callAstNode.__retVal = { k: 'str', v: calVal.href };
        return;
      }
      if (calVal.k === 'arr_push' && calVal.arr) {
        if (calVal.arr.fn === fnOwner) {
          const pushSrc = [
            ...(Array.isArray(calVal.boundArgs)
              ? calVal.boundArgs.map((bv) => ({ type: '__Val', __retVal: bv }))
              : []),
            ...(calVal.boundUnknownSpread
              ? [{ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } }]
              : []),
            ...(rawArgNodes ?? []),
          ];
          if (!calVal.arr.dyn) {
            const evaledPush = [];
            let hitUnknown = false;
            for (const pNode of pushSrc) {
              if (!pNode) {
                evaledPush.push({ kind: 'val', val: { k: 'undef' } });
              } else if (pNode.type === '__ArrSpread' && pNode.arr) {
                evaledPush.push({ kind: 'arr', arr: snapshotArrayVal(pNode.arr) });
              } else if (pNode.type === Xt) {
                const sv = evalExpr(pNode.argument, env, activeModCtx);
                if (sv.k === 'arr') {
                  evaledPush.push({ kind: 'arr', arr: snapshotArrayVal(sv) });
                } else if (sv.k === 'str') {
                  for (const ch of Array.from(sv.v)) {
                    evaledPush.push({ kind: 'val', val: { k: 'str', v: ch } });
                  }
                } else {
                  evaledPush.push({ kind: 'unk' });
                }
              } else {
                evaledPush.push({ kind: 'val', val: evalExpr(pNode, env, activeModCtx) });
              }
            }
            let writeIdx = calVal.arr.explicitLen ?? calVal.arr.elems.length;
            for (const item of evaledPush) {
              if (item.kind === 'val') {
                setArrayElem(calVal.arr, writeIdx, item.val);
                writeIdx += 1;
              } else if (item.kind === 'arr') {
                const cp = copyArrayInto(calVal.arr, writeIdx, item.arr);
                writeIdx = cp.nextIdx;
                if (cp.becameDyn) {
                  hitUnknown = true;
                  break;
                }
              } else {
                hitUnknown = true;
                break;
              }
            }
            if (!hitUnknown) {
              calVal.arr.explicitLen = writeIdx;
            } else {
              delete calVal.arr.explicitLen;
              calVal.arr.dyn = true;
            }
          } else {
            delete calVal.arr.explicitLen;
          }
        }
        return;
      }
      if (calVal.k === 'npath_fn') {
        if (!hasUnknownSpread && callAstNode) {
          const argChoiceLists = argNodes.map((an) => extractPossibleStrings(evalExpr(an, env, activeModCtx)));
          if (argChoiceLists.every((lst) => lst.length > 0)) {
            let tuples = [[]];
            for (const lst of argChoiceLists) {
              const next = [];
              for (const t of tuples) {
                for (const s of lst) {
                  if (next.length < 8) next.push([...t, s]);
                }
              }
              tuples = next;
            }
            let pathAcc = null;
            for (const strs of tuples) {
              try {
                let resStr = null;
                if (calVal.op === 'join' && strs.length > 0) resStr = A.join(...strs);
                else if (calVal.op === 'resolve') resStr = A.resolve(K, ...strs);
                else if (calVal.op === 'dirname' && strs.length >= 1) resStr = A.dirname(strs[0]);
                if (resStr !== null) {
                  const cur = { k: 'str', v: resStr };
                  pathAcc = pathAcc ? mergeBranchVals(pathAcc, cur) : cur;
                }
              } catch {}
            }
            if (pathAcc) callAstNode.__retVal = pathAcc;
          }
        }
        return;
      }
      if (calVal.k === 'nurl_fn' && arg0Known) {
        const a0 = evalExpr(argNodes[0], env, activeModCtx);
        if (callAstNode) {
          const opts = a0?.k === 'choice' ? a0.vals : [a0];
          let urlFnAcc = null;
          for (const opt of opts) {
            try {
              if (calVal.op === 'fileURLToPath' && (opt?.k === 'str' || opt?.k === 'url')) {
                const cur = { k: 'str', v: ut(opt.k === 'url' ? opt.href : opt.v) };
                urlFnAcc = urlFnAcc ? mergeBranchVals(urlFnAcc, cur) : cur;
              } else if (calVal.op === 'pathToFileURL' && opt?.k === 'str') {
                const cur = { k: 'url', href: ge(opt.v).href };
                urlFnAcc = urlFnAcc ? mergeBranchVals(urlFnAcc, cur) : cur;
              }
            } catch {}
          }
          if (urlFnAcc) callAstNode.__retVal = urlFnAcc;
        }
        return;
      }
      if (calVal.k === 'creq') {
        const argVal =
          calVal.boundArg0 ??
          (arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : hasUnknownSpread ? { k: 'dyn' } : null);
        const rv = resolveCreateRequireVal(argVal, activeModCtx, true);
        if (callAstNode) callAstNode.__retVal = rv;
        return;
      }
      if (calVal.k === 'get_builtin' && arg0Known) {
        const argVal = evalExpr(argNodes[0], env, activeModCtx);
        const sps = extractPossibleStrings(argVal);
        let bnAcc = null;
        for (const sp of sps) {
          builtinProbes.push(sp);
          const bn = builtinNamespaceForSpec(sp);
          if (bn) bnAcc = bnAcc ? mergeBranchVals(bnAcc, bn) : bn;
        }
        if (bnAcc && callAstNode) callAstNode.__retVal = bnAcc;
        return;
      }
      if (calVal.k === 'req') {
        const argVal = calVal.boundArg0 ?? (arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : null);
        const sps = extractPossibleStrings(argVal);
        let bnAcc = null;
        for (const sp of sps) {
          handleRequireCall(calVal, sp);
          const bn = builtinNamespaceForSpec(sp);
          if (bn) bnAcc = bnAcc ? mergeBranchVals(bnAcc, bn) : bn;
        }
        if (bnAcc && callAstNode) callAstNode.__retVal = bnAcc;
        return;
      }
      if (calVal.k === 'reqres') {
        const argVal = calVal.boundArg0 ?? (arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : null);
        for (const sp of extractPossibleStrings(argVal)) {
          handleResolveCall(calVal, sp);
        }
        return;
      }
      const driveGeneratorFinalizers = (g, exhaustMode) => {
        const maxD = inUncalledPass ? (isRendererBundle ? 2 : 4) : 6;
        const maxBytes = inUncalledPass ? (isRendererBundle ? 2048 : 4096) : 16384;
        const maxCalls = inUncalledPass ? (isRendererBundle ? 4 : 16) : 64;
        if (
          callDepth >= maxD ||
          g.fn.node.end - g.fn.node.start > maxBytes
        ) {
          if (exhaustMode) {
            g.exhaustYieldedVal = g.exhaustYieldedVal
              ? mergeBranchVals(g.exhaustYieldedVal, { k: 'dyn' })
              : { k: 'dyn' };
          }
          g.pendingFinalizers = null;
          g.done = true;
          g.lastYielded = false;
          return;
        }
        while (g.pendingFinalizers && g.pendingFinalizers.length > 0) {
          if ((g.c = (g.c ?? 0) + 1) > maxCalls) {
            if (exhaustMode) {
              g.exhaustYieldedVal = g.exhaustYieldedVal
                ? mergeBranchVals(g.exhaustYieldedVal, { k: 'dyn' })
                : { k: 'dyn' };
            }
            g.pendingFinalizers = null;
            g.done = true;
            g.lastYielded = false;
            return;
          }
          const topFin = g.pendingFinalizers[0];
          const prevFinStep = topFin.step ?? 0;
          const targetFinSeg = exhaustMode ? Infinity : prevFinStep;
          if (!exhaustMode) topFin.step = prevFinStep + 1;
          else topFin.step = Infinity;
          g.lastYielded = false;
          invokeInlineFn(
            g.fn,
            g.args,
            g.callEnv,
            fnOwner,
            condDepth,
            callDepth + 1,
            {
              gen: g,
              targetSeg: targetFinSeg,
              minSeg: prevFinStep,
              customRootNode: topFin.node,
              customLexEnv: topFin.lexEnv,
              customVarEnv: topFin.varEnv,
              customCondDepth: topFin.condDepth,
              callerModCtx: g.callerModCtx ?? activeModCtx,
            },
            g.callThisVal ?? null
          );
          if (!exhaustMode && g.lastYielded && !g.done) {
            return;
          }
          g.done = false;
          g.pendingFinalizers.shift();
        }
        g.pendingFinalizers = null;
        g.done = true;
        g.lastYielded = false;
      };
      if (calVal.k === 'gen_return' && calVal.gen?.fn) {
        const g = calVal.gen;
        g.lastYielded = false;
        if (g.done) return;
        if (!g.frame || ((g.step ?? 0) === 0 && !g.pendingFinalizers)) {
          g.done = true;
          return;
        }
        const maxD = inUncalledPass ? 2 : 6;
        const maxBytes = inUncalledPass ? 2048 : 16384;
        if (callDepth >= maxD || g.fn.node.end - g.fn.node.start > maxBytes) {
          g.pendingFinalizers = null;
          g.done = true;
          return;
        }
        if (g.pendingFinalizers && g.pendingFinalizers.length > 0) {
          const abortedFin = g.pendingFinalizers.shift();
          const finSuspendedSeg = (abortedFin.step ?? 1) - 1;
          if (finSuspendedSeg >= 0) {
            const innerScan = invokeInlineFn(
              g.fn,
              g.args,
              g.callEnv,
              fnOwner,
              condDepth,
              callDepth + 1,
              {
                gen: g,
                collectOnly: true,
                targetCloseSeg: finSuspendedSeg,
                customRootNode: abortedFin.node,
                customLexEnv: abortedFin.lexEnv,
                customVarEnv: abortedFin.varEnv,
                customCondDepth: abortedFin.condDepth,
                callerModCtx: g.callerModCtx ?? activeModCtx,
              },
              g.callThisVal ?? null
            );
            for (const dg of innerScan?.delegatedClosers ?? []) {
              if (!dg.done) dispatchCallee({ k: 'gen_return', gen: dg }, [], env, fnOwner, condDepth, callDepth + 1, null);
            }
            if (innerScan?.collectedFinalizers?.length) {
              g.pendingFinalizers.unshift(...innerScan.collectedFinalizers);
            }
          }
        } else {
          const bodySuspendedSeg = (g.step ?? 1) - 1;
          const bodyScan = invokeInlineFn(
            g.fn,
            g.args,
            g.callEnv,
            fnOwner,
            condDepth,
            callDepth + 1,
            {
              gen: g,
              collectOnly: true,
              targetCloseSeg: bodySuspendedSeg,
              callerModCtx: g.callerModCtx ?? activeModCtx,
            },
            g.callThisVal ?? null
          );
          for (const dg of bodyScan?.delegatedClosers ?? []) {
            if (!dg.done) dispatchCallee({ k: 'gen_return', gen: dg }, [], env, fnOwner, condDepth, callDepth + 1, null);
          }
          g.pendingFinalizers = bodyScan?.collectedFinalizers ?? [];
        }
        driveGeneratorFinalizers(g, false);
        return;
      }
      if (calVal.k === 'gen_next' && calVal.gen?.fn) {
        const g = calVal.gen;
        g.lastYielded = false;
        if (calVal.exhaust) g.exhaustYieldedVal = null;
        if (g.done) return;
        if (g.pendingFinalizers !== null && g.pendingFinalizers !== undefined) {
          driveGeneratorFinalizers(g, !!calVal.exhaust);
          return;
        }
        const prevStep = g.step ?? 0;
        const targetSeg = calVal.exhaust ? Infinity : prevStep;
        if (!calVal.exhaust) g.step = prevStep + 1;
        else g.step = Infinity;
        const maxD = inUncalledPass ? (isRendererBundle ? 2 : 4) : 6;
        const maxBytes = inUncalledPass ? (isRendererBundle ? 1024 : 4096) : 16384;
        const maxCalls = inUncalledPass ? (isRendererBundle ? 2 : 12) : 32;
        if (
          callDepth < maxD &&
          g.fn.node.end - g.fn.node.start <= maxBytes &&
          (g.c = (g.c ?? 0) + 1) <= maxCalls
        ) {
          invokeInlineFn(
            g.fn,
            g.args,
            g.callEnv,
            fnOwner,
            condDepth,
            callDepth + 1,
            {
              gen: g,
              targetSeg,
              minSeg: prevStep,
              callerModCtx: g.callerModCtx ?? activeModCtx,
            },
            g.callThisVal ?? null
          );
        } else {
          if (!calVal.exhaust) g.step = prevStep;
          if (calVal.exhaust) g.exhaustYieldedVal = { k: 'dyn' };
          calledFnNodes.delete(g.fn.node);
        }
        return;
      }
      if (calVal.k === 'prom_res_cb' && calVal.bucket) {
        const syncSettle =
          calVal.settlementId !== undefined && activePromSettlement?.id === calVal.settlementId
            ? activePromSettlement
            : null;
        if (syncSettle) {
          if (syncSettle.state === 'settled') return;
        } else if (calVal.rootSettlement && calVal.rootSettlement.state === 'settled') {
          return;
        }
        const dstFul = syncSettle ? calVal.bucket : (calVal.defBucket ?? calVal.bucket);
        const dstRej = syncSettle ? calVal.rejBucket : (calVal.defRejBucket ?? calVal.rejBucket);
        const v0 = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        if (calVal.isReject) {
          dstFul.push(v0);
        } else {
          const opts = v0?.k === 'choice' ? v0.vals : [v0];
          for (const opt of opts) {
            if (opt?.k === 'prom') {
              if (opt.state === 'rejected') {
                if (dstRej) dstRej.push(opt.rejVal ?? { k: 'dyn' });
              } else if (opt.state === 'fulfilled') {
                dstFul.push(opt.val ?? { k: 'undef' });
              } else {
                dstFul.push(opt.val ?? { k: 'dyn' });
                if (dstRej) dstRej.push(opt.rejVal ?? { k: 'dyn' });
              }
            } else {
              dstFul.push(opt);
            }
          }
        }
        if (syncSettle) {
          syncSettle.state = branchUncertainDepth === 0 ? 'settled' : 'maybe';
        }
        return;
      }
      if (calVal.k === 'prom_static') {
        let promRes = { k: 'prom', val: { k: 'dyn' }, rejVal: { k: 'dyn' }, state: 'maybe' };
        if (calVal.op === 'resolve') {
          const v0 = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
          promRes =
            v0?.k === 'prom' ? v0 : { k: 'prom', val: v0, rejVal: { k: 'undef' }, state: 'fulfilled' };
        } else if (calVal.op === 'reject') {
          const r0 = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
          promRes = { k: 'prom', val: { k: 'undef' }, rejVal: r0, state: 'rejected' };
        } else if (calVal.op === 'all' && arg0Known) {
          const a0 = evalExpr(argNodes[0], env, activeModCtx);
          if (a0?.k === 'arr') {
            const spInfo = getArraySpreadInfo(a0);
            promRes = {
              k: 'prom',
              val: {
                k: 'arr',
                id: ++objSeq,
                fn: fnOwner,
                elems: spInfo.items.map((el) => (el?.k === 'prom' ? el.val : el)),
                dyn: spInfo.hasDynTail,
              },
              rejVal: { k: 'dyn' },
              state: 'maybe',
            };
          }
        } else if ((calVal.op === 'race' || calVal.op === 'any') && arg0Known) {
          const a0 = evalExpr(argNodes[0], env, activeModCtx);
          if (a0?.k === 'arr') {
            const spInfo = getArraySpreadInfo(a0);
            if (spInfo.items.length > 0) {
              const merged = spInfo.items
                .map((el) => (el?.k === 'prom' ? el.val : el))
                .reduce((a, b) => mergeBranchVals(a, b));
              promRes = {
                k: 'prom',
                val: spInfo.hasDynTail ? mergeBranchVals(merged, { k: 'dyn' }) : merged,
                rejVal: { k: 'dyn' },
                state: 'maybe',
              };
            }
          }
        }
        if (callAstNode) callAstNode.__retVal = promRes;
        return;
      }
      if (calVal.k === 'prom_then') {
        const srcProm = calVal.prom ?? { k: 'prom', val: calVal.val ?? { k: 'undef' }, rejVal: { k: 'dyn' }, state: 'maybe' };
        const maxD = inUncalledPass && isRendererBundle ? 2 : 6;
        const hasRejArg = argNodes.length >= 2 && (firstUnknownSpreadIdx === -1 || firstUnknownSpreadIdx >= 2);
        const cb0 = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : null;
        const cb1 = hasRejArg ? evalExpr(argNodes[1], env, activeModCtx) : null;
        const hasCb0 = !!(cb0 && cb0.k !== 'undef' && !(cb0.k === 'prim' && !isCap(cb0)));
        const hasCb1 = !!(cb1 && cb1.k !== 'undef' && !(cb1.k === 'prim' && !isCap(cb1)));
        let outProm = srcProm;
        if (callDepth < maxD) {
          if (srcProm.state === 'rejected') {
            if (hasCb1) {
              const holder1 = { type: '__ThenRejCall', __catchesSyncThrow: true };
              dispatchCallee(
                cb1,
                [{ type: '__Val', __retVal: srcProm.rejVal ?? { k: 'dyn' } }],
                env,
                fnOwner,
                condDepth,
                callDepth,
                holder1
              );
              outProm = combineCallbackPromOutcomes(holder1.__retVal ?? { k: 'undef' }, holder1.__thrownInfo);
            } else {
              outProm = srcProm;
            }
          } else {
            const fulBranchVals = [];
            const rejBranchVals = [];
            if (hasCb0) {
              const holder0 = { type: '__ThenCall', __catchesSyncThrow: true };
              dispatchCallee(
                cb0,
                [{ type: '__Val', __retVal: srcProm.val ?? { k: 'undef' } }],
                env,
                fnOwner,
                condDepth,
                callDepth,
                holder0
              );
              const cb0Prom = combineCallbackPromOutcomes(holder0.__retVal ?? { k: 'undef' }, holder0.__thrownInfo);
              if (cb0Prom.state !== 'rejected') fulBranchVals.push(cb0Prom.val ?? { k: 'undef' });
              if (cb0Prom.state !== 'fulfilled') rejBranchVals.push(cb0Prom.rejVal ?? { k: 'dyn' });
            } else {
              fulBranchVals.push(srcProm.val ?? { k: 'undef' });
            }
            if (srcProm.state !== 'fulfilled') {
              if (hasCb1) {
                const preRejSnap = createStateSnapshot(env, fnOwner);
                const holder1 = { type: '__ThenRejCall', __catchesSyncThrow: true };
                dispatchCallee(
                  cb1,
                  [{ type: '__Val', __retVal: srcProm.rejVal ?? { k: 'dyn' } }],
                  env,
                  fnOwner,
                  condDepth + 1,
                  callDepth,
                  holder1
                );
                const postRejSnap = createStateSnapshot(env, fnOwner);
                mergeStateSnapshots(preRejSnap, [preRejSnap, postRejSnap]);
                const cb1Prom = combineCallbackPromOutcomes(holder1.__retVal ?? { k: 'undef' }, holder1.__thrownInfo);
                if (cb1Prom.state !== 'rejected') fulBranchVals.push(cb1Prom.val ?? { k: 'undef' });
                if (cb1Prom.state !== 'fulfilled') rejBranchVals.push(cb1Prom.rejVal ?? { k: 'dyn' });
              } else {
                rejBranchVals.push(srcProm.rejVal ?? { k: 'dyn' });
              }
            }
            const nextVal = fulBranchVals.length === 0 ? { k: 'undef' } : fulBranchVals.reduce((a, b) => mergeBranchVals(a, b));
            const nextRej = rejBranchVals.length === 0 ? { k: 'undef' } : rejBranchVals.reduce((a, b) => mergeBranchVals(a, b));
            const nextState =
              fulBranchVals.length > 0 && rejBranchVals.length === 0
                ? 'fulfilled'
                : rejBranchVals.length > 0 && fulBranchVals.length === 0
                  ? 'rejected'
                  : 'maybe';
            outProm = { k: 'prom', val: nextVal, rejVal: nextRej, state: nextState };
          }
        }
        if (callAstNode) {
          callAstNode.__retVal = outProm;
        }
        return;
      }
      if (calVal.k === 'prom_catch' && arg0Known) {
        const srcProm = calVal.prom ?? { k: 'prom', val: calVal.val ?? { k: 'undef' }, rejVal: { k: 'dyn' }, state: 'maybe' };
        const cb = evalExpr(argNodes[0], env, activeModCtx);
        const maxD = inUncalledPass && isRendererBundle ? 2 : 6;
        let outProm = srcProm;
        if (cb && cb.k !== 'undef' && callDepth < maxD) {
          if (srcProm.state === 'rejected') {
            const holder = { type: '__CatchCall', __catchesSyncThrow: true };
            dispatchCallee(
              cb,
              [{ type: '__Val', __retVal: srcProm.rejVal ?? { k: 'dyn' } }],
              env,
              fnOwner,
              condDepth,
              callDepth,
              holder
            );
            outProm = combineCallbackPromOutcomes(holder.__retVal ?? { k: 'undef' }, holder.__thrownInfo);
          } else {
            const preCatchSnap = createStateSnapshot(env, fnOwner);
            const holder = { type: '__CatchCall', __catchesSyncThrow: true };
            dispatchCallee(
              cb,
              [{ type: '__Val', __retVal: srcProm.rejVal ?? { k: 'dyn' } }],
              env,
              fnOwner,
              condDepth + 1,
              callDepth,
              holder
            );
            const postCatchSnap = createStateSnapshot(env, fnOwner);
            mergeStateSnapshots(preCatchSnap, [preCatchSnap, postCatchSnap]);
            if (srcProm.state !== 'fulfilled') {
              const cbProm = combineCallbackPromOutcomes(holder.__retVal ?? { k: 'undef' }, holder.__thrownInfo);
              const fulVals = [srcProm.val ?? { k: 'undef' }];
              if (cbProm.state !== 'rejected') fulVals.push(cbProm.val ?? { k: 'undef' });
              const nextVal = fulVals.reduce((a, b) => mergeBranchVals(a, b));
              if (cbProm.state === 'fulfilled') {
                outProm = { k: 'prom', val: nextVal, rejVal: { k: 'undef' }, state: 'fulfilled' };
              } else {
                outProm = { k: 'prom', val: nextVal, rejVal: cbProm.rejVal ?? { k: 'dyn' }, state: 'maybe' };
              }
            }
          }
        }
        if (callAstNode) callAstNode.__retVal = outProm;
        return;
      }
      if (calVal.k === 'prom_finally' && arg0Known) {
        const srcProm = calVal.prom ?? { k: 'prom', val: calVal.val ?? { k: 'undef' }, rejVal: { k: 'dyn' }, state: 'maybe' };
        const cb = evalExpr(argNodes[0], env, activeModCtx);
        const maxD = inUncalledPass && isRendererBundle ? 2 : 6;
        let outProm = srcProm;
        if (cb && cb.k !== 'undef' && callDepth < maxD) {
          const holder = { type: '__FinallyCall', __catchesSyncThrow: true };
          dispatchCallee(cb, [], env, fnOwner, condDepth, callDepth, holder);
          const tf = holder.__thrownInfo;
          const rf = holder.__retVal ?? { k: 'undef' };
          if (tf?.onlyThrow) {
            outProm = { k: 'prom', val: { k: 'undef' }, rejVal: tf.rejVal, state: 'rejected' };
          } else {
            let canPassThrough = false;
            const rejOverrides = [];
            if (tf?.hasThrow) {
              rejOverrides.push(tf.rejVal);
            }
            const rfOpts = rf?.k === 'choice' ? rf.vals : [rf];
            for (const opt of rfOpts) {
              if (opt?.k === 'prom') {
                if (opt.state !== 'rejected') canPassThrough = true;
                if (opt.state !== 'fulfilled') rejOverrides.push(opt.rejVal ?? { k: 'dyn' });
              } else {
                canPassThrough = true;
              }
            }
            if (!canPassThrough) {
              const onlyRej =
                rejOverrides.length === 0
                  ? { k: 'dyn' }
                  : rejOverrides.reduce((a, b) => mergeBranchVals(a, b));
              outProm = { k: 'prom', val: { k: 'undef' }, rejVal: onlyRej, state: 'rejected' };
            } else if (rejOverrides.length > 0) {
              const fulVals = srcProm.state !== 'rejected' ? [srcProm.val ?? { k: 'undef' }] : [];
              const rejVals =
                srcProm.state !== 'fulfilled'
                  ? [srcProm.rejVal ?? { k: 'dyn' }, ...rejOverrides]
                  : rejOverrides;
              const mFul = fulVals.length === 0 ? { k: 'undef' } : fulVals[0];
              const mRej = rejVals.reduce((a, b) => mergeBranchVals(a, b));
              outProm = {
                k: 'prom',
                val: mFul,
                rejVal: mRej,
                state: fulVals.length === 0 ? 'rejected' : 'maybe',
              };
            }
          }
        }
        if (callAstNode) callAstNode.__retVal = outProm;
        return;
      }
      if (calVal.k === 'obj_assign' && arg0Known) {
        const dst = evalExpr(argNodes[0], env, activeModCtx);
        if (dst?.k === 'obj' && dst.fn === fnOwner) {
          const sliceEnd = firstUnknownSpreadIdx === -1 ? argNodes.length : firstUnknownSpreadIdx;
          for (let ai = 1; ai < sliceEnd; ai += 1) {
            const sv = evalExpr(argNodes[ai], env, activeModCtx);
            const ep = enumerablePropsOf(sv);
            if (ep.dyn) dst.props.push({ dyn: true });
            for (const [qk, qv] of ep.entries) dst.props.push({ key: qk, val: qv });
          }
          if (hasUnknownSpread) dst.props.push({ dyn: true });
        }
        if (callAstNode) callAstNode.__retVal = dst;
        return;
      }
      if (calVal.k === 'fn' && calVal.node.generator) {
        if (callAstNode) {
          if ((calVal.genInstCount = (calVal.genInstCount ?? 0) + 1) <= 16) {
            callAstNode.__retVal = {
              k: 'gen',
              fn: calVal,
              args: argNodes,
              callEnv: env,
              callThisVal: effThis,
              callerModCtx: activeModCtx,
              step: 0,
              c: 0,
              done: false,
              frame: null,
              delegatedMap: new Map(),
            };
          } else {
            callAstNode.__retVal = { k: 'dyn' };
          }
        }
        return;
      }
      if (calVal.k === 'fn' && !calVal.node.generator) {
        const maxD = inUncalledPass ? (isRendererBundle ? 2 : 3) : 6;
        const maxBytes = inUncalledPass ? (isRendererBundle ? 1024 : 2048) : 16384;
        const maxCalls = inUncalledPass ? (isRendererBundle ? 2 : 3) : 32;
        if (
          callDepth < maxD &&
          calVal.node.end - calVal.node.start <= maxBytes &&
          (calVal.c = (calVal.c ?? 0) + 1) <= maxCalls
        ) {
          const ret = invokeInlineFn(
            calVal,
            argNodes,
            env,
            fnOwner,
            condDepth,
            callDepth + 1,
            callAstNode ? { throwHolder: callAstNode } : null,
            effThis
          );
          if (callAstNode) callAstNode.__retVal = ret;
        }
      }
    };

    const walkNode = (node, fnOwner, condDepth, lexEnv, varEnv, dead = false, callDepth = 0) => {
      if (!node || typeof node !== 'object') return;
      let v = fnOwner;
      let y = lexEnv;
      let T = varEnv;
      const isLive = () =>
        !dead &&
        (activeGenState === null ||
          (!activeGenState.collectOnly &&
            (activeGenState.targetSeg === Infinity
              ? activeGenState.curSeg >= (activeGenState.minSeg ?? 0)
              : activeGenState.curSeg === activeGenState.targetSeg)));

      if (node.type === 'YieldExpression') {
        const liveAtYield = isLive();
        if (node.argument) walkNode(node.argument, v, condDepth, y, T, dead, callDepth);
        if (!dead && activeGenState) {
          const isCollect = !!activeGenState.collectOnly;
          if (node.delegate && node.argument) {
            let delState = activeGenInstance?.delegatedMap?.get(node) ?? null;
            const reachedNow = isCollect || activeGenState.curSeg <= activeGenState.targetSeg;
            const delVal = delState
              ? delState.val
              : reachedNow
                ? evalExpr(node.argument, y, activeModCtx)
                : null;
            if (!isCollect && reachedNow && !delState && activeGenInstance?.delegatedMap && delVal) {
              delState = { val: delVal, yieldsDone: 0 };
              activeGenInstance.delegatedMap.set(node, delState);
            }
            if (delVal?.k === 'arr' && !delVal.dyn) {
              const count = delVal.explicitLen ?? delVal.elems.length;
              if (!isCollect) {
                if (activeGenState.targetSeg === Infinity) {
                  const minSeg = activeGenState.minSeg ?? 0;
                  if (activeGenState.curSeg + count > minSeg) {
                    const startOff = Math.max(0, minSeg - activeGenState.curSeg);
                    const denseEnd = Math.min(count, delVal.elems.length);
                    for (let di = startOff; di < denseEnd; di += 1) {
                      activeGenState.exhaustYieldVals.push(delVal.elems[di] ?? { k: 'undef' });
                    }
                    const sparseFloor = Math.max(startOff, delVal.elems.length);
                    let sparseInRange = 0;
                    if (delVal.sparse) {
                      for (const [sk, sv] of delVal.sparse.entries()) {
                        if (sk >= sparseFloor && sk < count) {
                          activeGenState.exhaustYieldVals.push(sv);
                          sparseInRange += 1;
                        }
                      }
                    }
                    const upperSpan = Math.max(0, count - sparseFloor);
                    if (upperSpan > sparseInRange) {
                      activeGenState.exhaustYieldVals.push({ k: 'undef' });
                    }
                    activeGenState.yielded = true;
                  }
                } else if (
                  activeGenState.curSeg <= activeGenState.targetSeg &&
                  activeGenState.curSeg + count > activeGenState.targetSeg
                ) {
                  activeGenState.yielded = true;
                  activeGenState.yieldedVal = getArrayElem(
                    delVal,
                    activeGenState.targetSeg - activeGenState.curSeg
                  );
                }
              }
              activeGenState.curSeg += count;
            } else if (delVal?.k === 'arr' && delVal.dyn) {
              if (!isCollect) {
                if (activeGenState.targetSeg === Infinity) {
                  for (const dv of delVal.elems) if (dv) activeGenState.exhaustYieldVals.push(dv);
                  if (delVal.sparse) {
                    for (const sv of delVal.sparse.values()) activeGenState.exhaustYieldVals.push(sv);
                  }
                  activeGenState.exhaustYieldVals.push({ k: 'dyn' });
                  activeGenState.yielded = true;
                } else if (activeGenState.curSeg === activeGenState.targetSeg) {
                  activeGenState.yielded = true;
                  activeGenState.yieldedVal = { k: 'dyn' };
                }
              }
              activeGenState.curSeg += 1;
            } else if (delVal?.k === 'str') {
              const chars = Array.from(delVal.v);
              const count = chars.length;
              if (!isCollect) {
                if (activeGenState.targetSeg === Infinity) {
                  const minSeg = activeGenState.minSeg ?? 0;
                  if (activeGenState.curSeg + count > minSeg) {
                    const startOff = Math.max(0, minSeg - activeGenState.curSeg);
                    const rem = chars.slice(startOff);
                    for (let ci = 0; ci < Math.min(rem.length, 8); ci += 1) {
                      activeGenState.exhaustYieldVals.push({ k: 'str', v: rem[ci] });
                    }
                    if (rem.length > 8) activeGenState.exhaustYieldVals.push({ k: 'dyn' });
                    activeGenState.yielded = true;
                  }
                } else if (
                  activeGenState.curSeg <= activeGenState.targetSeg &&
                  activeGenState.curSeg + count > activeGenState.targetSeg
                ) {
                  activeGenState.yielded = true;
                  activeGenState.yieldedVal = { k: 'str', v: chars[activeGenState.targetSeg - activeGenState.curSeg] };
                }
              }
              activeGenState.curSeg += count;
            } else if (delVal?.k === 'gen' && delVal.fn) {
              const st = delState ?? { val: delVal, yieldsDone: 0 };
              if (isCollect) {
                if (
                  !st.val.done &&
                  activeGenState.curSeg <= activeGenState.targetCloseSeg &&
                  activeGenState.targetCloseSeg < activeGenState.curSeg + st.yieldsDone
                ) {
                  activeGenState.delegatedClosers.push(st.val);
                }
                activeGenState.curSeg += st.yieldsDone;
              } else if (activeGenState.targetSeg === Infinity) {
                const wasAlreadyDone = !!st.val.done;
                if (!wasAlreadyDone) {
                  dispatchCallee({ k: 'gen_next', gen: st.val, exhaust: true }, [], y, v, condDepth, callDepth, null);
                  if (st.val.exhaustYieldedVal !== null && st.val.exhaustYieldedVal !== undefined) {
                    activeGenState.exhaustYieldVals.push(st.val.exhaustYieldedVal);
                    activeGenState.yielded = true;
                  }
                }
                activeGenState.curSeg += wasAlreadyDone ? st.yieldsDone : Math.max(st.yieldsDone, 1);
              } else {
                while (!st.val.done && activeGenState.curSeg + st.yieldsDone <= activeGenState.targetSeg) {
                  dispatchCallee({ k: 'gen_next', gen: st.val, exhaust: false }, [], y, v, condDepth, callDepth, null);
                  if (st.val.lastYielded) {
                    st.yieldsDone += 1;
                    activeGenState.yielded = true;
                    activeGenState.yieldedVal = st.val.lastYieldedVal ?? { k: 'undef' };
                  } else {
                    break;
                  }
                }
                activeGenState.curSeg += st.yieldsDone;
              }
            } else {
              if (!isCollect) {
                if (activeGenState.targetSeg === Infinity) {
                  if (activeGenState.curSeg >= (activeGenState.minSeg ?? 0)) {
                    activeGenState.exhaustYieldVals.push({ k: 'dyn' });
                    activeGenState.yielded = true;
                  }
                } else if (activeGenState.curSeg === activeGenState.targetSeg) {
                  activeGenState.yielded = true;
                  activeGenState.yieldedVal = { k: 'dyn' };
                }
              }
              activeGenState.curSeg += 1;
            }
          } else {
            if (!isCollect) {
              if (activeGenState.targetSeg === Infinity) {
                if (activeGenState.curSeg >= (activeGenState.minSeg ?? 0)) {
                  activeGenState.yielded = true;
                  activeGenState.exhaustYieldVals.push(
                    liveAtYield && node.argument ? evalExpr(node.argument, y, activeModCtx) : { k: 'undef' }
                  );
                }
              } else if (activeGenState.curSeg === activeGenState.targetSeg) {
                activeGenState.yielded = true;
                activeGenState.yieldedVal =
                  liveAtYield && node.argument ? evalExpr(node.argument, y, activeModCtx) : { k: 'undef' };
              }
            }
            activeGenState.curSeg += 1;
          }
        } else if (!dead && !activeGenState && node.delegate && node.argument) {
          const subGen = evalExpr(node.argument, y, activeModCtx);
          if (subGen?.k === 'gen' && subGen.fn) {
            dispatchCallee({ k: 'gen_next', gen: subGen, exhaust: true }, [], y, v, condDepth, callDepth, null);
          }
        }
        return;
      }

      if (node.type === Tn && !node.source && node.declaration) {
        walkNode(node.declaration, v, condDepth, y, T, dead, callDepth);
        return;
      }
      if (node.type === Cn && node.declaration) {
        walkNode(node.declaration, v, condDepth, y, T, dead, callDepth);
        if (defaultExportExpr !== null && node.declaration === defaultExportExpr && isLive()) {
          defaultExportVal = evalExpr(node.declaration, y, activeModCtx);
        }
        return;
      }

      if (node === ast) {
        y = { m: new Map(), p: null, f: 0, d: 0 };
        T = y;
        topModuleEnv = y;
        const hoisted = new Set();
        collectHoistedVars(ast, hoisted);
        collectLexicalDecls(ast.body, hoisted);
        for (const nm of hoisted) y.m.set(nm, { k: 'dyn' });
        for (const [nm, val] of preboundImports) y.m.set(nm, val);
        hoistFunctionDecls(ast.body, y, activeModCtx);
        walkStmts(ast.body, 0, 0, y, T, dead, callDepth);
        return;
      }
      if (node === cjsWrapperBody) {
        y = { m: new Map(), p: null, f: 0, d: 0 };
        T = y;
        if (isCjs) {
          y.m.set('require', { k: 'req', base: modPath, dynBase: !modPath });
          y.m.set('module', { k: 'cjsmod', base: modPath, dynBase: !modPath });
          if (modPath) y.m.set('__filename', { k: 'str', v: modPath });
          if (modDir) y.m.set('__dirname', { k: 'str', v: modDir });
        }
        const hoisted = new Set();
        collectHoistedVars(cjsWrapperBody, hoisted);
        for (const nm of hoisted) {
          if (nm !== 'require' && nm !== 'module' && nm !== '__filename' && nm !== '__dirname') {
            y.m.set(nm, { k: 'dyn' });
          }
        }
        const lex = new Set();
        collectLexicalDecls(cjsWrapperBody.body, lex);
        for (const nm of lex) y.m.set(nm, { k: 'dyn' });
        hoistFunctionDecls(cjsWrapperBody.body, y, activeModCtx);
        walkStmts(cjsWrapperBody.body, 0, 0, y, T, dead, callDepth);
        return;
      }

      if (node.type === be || node.type === je || node.type === Oe) {
        allFns.push({ node, declEnv: y, dead, fnModCtx: activeModCtx });
        return;
      }

      if (node.type === Bt) {
        if (node.discriminant) walkNode(node.discriminant, v, condDepth, y, T, dead, callDepth);
        const cases = node.cases ?? [];
        const lex = new Set();
        for (const cs of cases) collectLexicalDecls(cs.consequent, lex);
        if (lex.size) {
          y = { m: new Map(), p: y, f: v, d: condDepth };
          for (const nm of lex) y.m.set(nm, { k: 'dyn' });
          for (const cs of cases) hoistFunctionDecls(cs.consequent, y, activeModCtx);
        }
        if (
          isRendererBundle ||
          dead ||
          activeGenState?.collectOnly ||
          cases.length === 0 ||
          cases.length > 16 ||
          !cases.some((cs) => (cs.consequent ?? []).some((st) => mayMutateState(st)))
        ) {
          branchUncertainDepth += 1;
          try {
            for (const cs of cases) {
              if (cs.test) walkNode(cs.test, v, condDepth + 1, y, T, dead, callDepth);
              walkStmts(cs.consequent, v, condDepth + 1, y, T, dead, callDepth);
            }
          } finally {
            branchUncertainDepth -= 1;
          }
          return;
        }
        for (const cs of cases) {
          if (cs.test) walkNode(cs.test, v, condDepth, y, T, false, callDepth);
        }
        const baseSnap = createStateSnapshot(y, v);
        const branchSnaps = [];
        const hasDefault = cases.some((cs) => cs.test === null);
        if (!hasDefault) branchSnaps.push(baseSnap);
        for (let ci = 0; ci < cases.length; ci += 1) {
          restoreStateSnapshot(baseSnap);
          let exitedNonSwitch = false;
          for (let fi = ci; fi < cases.length; fi += 1) {
            const seq = cases[fi].consequent ?? [];
            walkStmts(seq, v, condDepth, y, T, false, callDepth);
            if (seq.some((st) => mustTerminate(st, 0, 1))) {
              exitedNonSwitch = true;
              break;
            }
            if (seq.some((st) => mustTerminate(st, 0, 0))) {
              break;
            }
          }
          if (!exitedNonSwitch) {
            branchSnaps.push(createStateSnapshot(y, v));
          }
        }
        if (branchSnaps.length > 0) {
          mergeStateSnapshots(baseSnap, branchSnaps);
        }
        return;
      }

      if (node.type === Ce) {
        let blockEnv = activeGenInstance ? node.__genEnvs?.get(activeGenInstance) : null;
        if (!blockEnv) {
          const lex = new Set();
          collectLexicalDecls(node.body, lex);
          if (lex.size) {
            blockEnv = { m: new Map(), p: y, f: v, d: condDepth };
            for (const nm of lex) blockEnv.m.set(nm, { k: 'dyn' });
          } else {
            blockEnv = y;
          }
          hoistFunctionDecls(node.body, blockEnv, activeModCtx);
          if (activeGenInstance) {
            if (!node.__genEnvs) node.__genEnvs = new WeakMap();
            node.__genEnvs.set(activeGenInstance, blockEnv);
          }
        }
        walkStmts(node.body, v, condDepth, blockEnv, T, dead, callDepth);
        return;
      }

      if (node.type === Ut) {
        if (node.argument) walkNode(node.argument, v, condDepth, y, T, dead, callDepth);
        const alreadySettled =
          activePromSettlement &&
          activePromSettlement.execThrowBucket === activeThrowBucket &&
          activePromSettlement.state === 'settled';
        if (isLive() && activeThrowBucket && activeTryCatchDepth === 0 && !alreadySettled) {
          activeThrowBucket.push(
            node.argument ? evalExpr(node.argument, y, activeModCtx) : { k: 'undef' }
          );
          if (activeThrowSettleBucket && activePromSettlement) {
            activeThrowSettleBucket.push(activePromSettlement.state);
          }
        }
        return;
      }

      if (node.type === Jt) {
        if (node.argument) walkNode(node.argument, v, condDepth, y, T, dead, callDepth);
        if (isLive()) {
          if (activeReturnBucket) {
            activeReturnBucket.push(node.argument ? evalExpr(node.argument, y, activeModCtx) : { k: 'undef' });
          }
          if (activeReturnSettleBucket && activePromSettlement) {
            activeReturnSettleBucket.push(activePromSettlement.state);
          }
          if (activeGenInstance) {
            activeGenInstance.done = true;
          }
        }
        return;
      }

      if (node.type === Ve || node.type === Ge || node.type === Ke) {
        const hd = node.init ?? node.left;
        if (hd?.type === Ae && hd.kind !== 'var') {
          const lex = new Set();
          for (const decl of hd.declarations ?? []) collectPatternNames(decl.id, lex);
          if (lex.size) {
            y = { m: new Map(), p: y, f: v, d: condDepth };
            for (const nm of lex) y.m.set(nm, { k: 'dyn' });
          }
        }
      } else if (node.type === Zn && node.param) {
        const lex = new Set();
        collectPatternNames(node.param, lex);
        if (lex.size) {
          y = { m: new Map(), p: y, f: v, d: condDepth };
          for (const nm of lex) y.m.set(nm, { k: 'dyn' });
        }
      }

      if (node.type === pt) {
        if (node.left) walkNode(node.left, v, condDepth, y, T, dead, callDepth);
        if (node.right) walkNode(node.right, v, condDepth + 1, y, T, dead, callDepth);
        return;
      }
      if (node.type === yt) {
        if (activeGenState?.collectOnly) {
          const segStart = activeGenState.curSeg;
          if (node.block) walkNode(node.block, v, condDepth, y, T, dead, callDepth);
          if (node.handler) walkNode(node.handler, v, condDepth + 1, y, T, dead, callDepth);
          const segEnd = activeGenState.curSeg;
          if (
            node.finalizer &&
            segStart <= activeGenState.targetCloseSeg &&
            activeGenState.targetCloseSeg < segEnd
          ) {
            activeGenState.collectedFinalizers.push({
              node: node.finalizer,
              lexEnv: y,
              varEnv: T,
              condDepth,
              step: 0,
            });
          }
          if (node.finalizer) {
            walkNode(node.finalizer, v, condDepth, y, T, dead, callDepth);
          }
          return;
        }
        const throwLenBeforeTry = activeThrowBucket ? activeThrowBucket.length : 0;
        const retLenBeforeTry = activeReturnBucket ? activeReturnBucket.length : 0;
        if (node.block) {
          if (node.handler) activeTryCatchDepth += 1;
          try {
            walkNode(node.block, v, condDepth, y, T, dead, callDepth);
          } finally {
            if (node.handler) activeTryCatchDepth -= 1;
          }
        }
        if (node.handler) {
          branchUncertainDepth += 1;
          try {
            walkNode(node.handler, v, condDepth + 1, y, T, dead, callDepth);
          } finally {
            branchUncertainDepth -= 1;
          }
        }
        if (node.finalizer) {
          const throwLenBeforeFin = activeThrowBucket ? activeThrowBucket.length : 0;
          const retLenBeforeFin = activeReturnBucket ? activeReturnBucket.length : 0;
          walkNode(node.finalizer, v, condDepth, y, T, dead, callDepth);
          if (isLive() && mustTerminate(node.finalizer, 0, 0, 0)) {
            if (activeThrowBucket && throwLenBeforeFin > throwLenBeforeTry) {
              activeThrowBucket.splice(throwLenBeforeTry, throwLenBeforeFin - throwLenBeforeTry);
            }
            if (activeReturnBucket && retLenBeforeFin > retLenBeforeTry) {
              activeReturnBucket.splice(retLenBeforeTry, retLenBeforeFin - retLenBeforeTry);
            }
          }
        }
        return;
      }
      if (node.type === Ae) {
        const targetScope = node.kind === 'var' ? T : y;
        for (const decl of node.declarations ?? []) {
          if (decl.init) walkNode(decl.init, v, condDepth, y, T, dead, callDepth);
          const liveNow = isLive();
          const initVal = liveNow && decl.init ? evalExpr(decl.init, y, activeModCtx) : { k: 'undef' };
          if (liveNow && targetScope) {
            if (decl.init === null) {
              if (decl.id) walkNode(decl.id, v, condDepth, y, T, dead, callDepth);
              if (node.kind !== 'var' && decl.id?.type === P) {
                targetScope.m.set(decl.id.name, { k: 'undef' });
              }
            } else {
              bindPattern(
                decl.id,
                initVal,
                y,
                activeModCtx,
                (nm, boundVal) => {
                  if (node.kind !== 'var' || condDepth <= (targetScope.d ?? 0) || isCap(boundVal)) {
                    targetScope.m.set(nm, boundVal);
                  } else if (!isCap(targetScope.m.get(nm))) {
                    targetScope.m.set(nm, { k: 'dyn' });
                  }
                },
                { fnOwner: v, condDepth, varEnv: T, dead: false, callDepth }
              );
            }
          } else if (decl.id) {
            walkNode(decl.id, v, condDepth, y, T, true, callDepth);
          }
        }
        return;
      }

      if (node.type === ht) {
        walkNode(node.test, v, condDepth, y, T, dead, callDepth);
        if (node.test?.type === le) {
          if (node.test.value) {
            walkNode(node.consequent, v, condDepth, y, T, dead, callDepth);
            if (node.alternate) walkNode(node.alternate, v, condDepth, y, T, true, callDepth);
          } else {
            walkNode(node.consequent, v, condDepth, y, T, true, callDepth);
            if (node.alternate) walkNode(node.alternate, v, condDepth, y, T, dead, callDepth);
          }
        } else if (
          isRendererBundle ||
          dead ||
          activeGenState?.collectOnly ||
          (!mayMutateState(node.consequent) && (!node.alternate || !mayMutateState(node.alternate)))
        ) {
          branchUncertainDepth += 1;
          try {
            walkNode(node.consequent, v, condDepth + 1, y, T, dead, callDepth);
            if (node.alternate) walkNode(node.alternate, v, condDepth + 1, y, T, dead, callDepth);
          } finally {
            branchUncertainDepth -= 1;
          }
        } else {
          const baseSnap = createStateSnapshot(y, v);
          walkNode(node.consequent, v, condDepth, y, T, false, callDepth);
          const consSnap = createStateSnapshot(y, v);
          const consTerm = mustTerminate(node.consequent);
          restoreStateSnapshot(baseSnap);
          if (node.alternate) walkNode(node.alternate, v, condDepth, y, T, false, callDepth);
          const altSnap = createStateSnapshot(y, v);
          const altTerm = node.alternate ? mustTerminate(node.alternate) : false;
          if (altTerm && !consTerm) {
            restoreStateSnapshot(consSnap);
          } else if (!consTerm && !altTerm) {
            mergeStateSnapshots(baseSnap, [consSnap, altSnap]);
          }
        }
        return;
      }

      if (node.type === Mn) {
        walkNode(node.test, v, condDepth, y, T, dead, callDepth);
        if (node.test?.type === le) {
          const takeCons = !!node.test.value;
          walkNode(node.consequent, v, condDepth, y, T, dead || !takeCons, callDepth);
          walkNode(node.alternate, v, condDepth, y, T, dead || takeCons, callDepth);
          if (isLive()) {
            node.__retVal = evalExpr(takeCons ? node.consequent : node.alternate, y, activeModCtx);
          }
        } else if (dead || activeGenState?.collectOnly) {
          walkNode(node.consequent, v, condDepth + 1, y, T, dead, callDepth);
          walkNode(node.alternate, v, condDepth + 1, y, T, dead, callDepth);
        } else if (
          isRendererBundle ||
          (!mayMutateState(node.consequent) && !mayMutateState(node.alternate))
        ) {
          branchUncertainDepth += 1;
          try {
            walkNode(node.consequent, v, condDepth + 1, y, T, false, callDepth);
            walkNode(node.alternate, v, condDepth + 1, y, T, false, callDepth);
          } finally {
            branchUncertainDepth -= 1;
          }
          if (isLive()) {
            node.__retVal = mergeBranchVals(
              evalExpr(node.consequent, y, activeModCtx),
              evalExpr(node.alternate, y, activeModCtx)
            );
          }
        } else {
          const baseSnap = createStateSnapshot(y, v);
          walkNode(node.consequent, v, condDepth, y, T, false, callDepth);
          const consVal = evalExpr(node.consequent, y, activeModCtx);
          const consSnap = createStateSnapshot(y, v);
          restoreStateSnapshot(baseSnap);
          walkNode(node.alternate, v, condDepth, y, T, false, callDepth);
          const altVal = evalExpr(node.alternate, y, activeModCtx);
          const altSnap = createStateSnapshot(y, v);
          mergeStateSnapshots(baseSnap, [consSnap, altSnap]);
          node.__retVal = mergeBranchVals(consVal, altVal);
        }
        return;
      }

      if (node.type === Fn) {
        walkNode(node.left, v, condDepth, y, T, dead, callDepth);
        const isLit = node.left?.type === le;
        if (isLit || dead || activeGenState?.collectOnly) {
          const rightDead =
            dead ||
            (isLit &&
              ((node.operator === '&&' && !node.left.value) ||
                (node.operator === '||' && !!node.left.value) ||
                (node.operator === '??' && node.left.value !== null && node.left.value !== undefined)));
          walkNode(node.right, v, isLit ? condDepth : condDepth + 1, y, T, rightDead, callDepth);
          if (!dead && !activeGenState?.collectOnly) {
            node.__retVal = rightDead
              ? evalExpr(node.left, y, activeModCtx)
              : evalExpr(node.right, y, activeModCtx);
          }
        } else if (isRendererBundle || !mayMutateState(node.right)) {
          const lv = evalExpr(node.left, y, activeModCtx);
          branchUncertainDepth += 1;
          try {
            walkNode(node.right, v, condDepth + 1, y, T, false, callDepth);
          } finally {
            branchUncertainDepth -= 1;
          }
          if (isLive()) {
            const rv = evalExpr(node.right, y, activeModCtx);
            node.__retVal = evalLogicalVal(node.operator, lv, rv);
          }
        } else {
          const lv = evalExpr(node.left, y, activeModCtx);
          const afterLeftSnap = createStateSnapshot(y, v);
          walkNode(node.right, v, condDepth, y, T, false, callDepth);
          const rv = evalExpr(node.right, y, activeModCtx);
          const afterRightSnap = createStateSnapshot(y, v);
          mergeStateSnapshots(afterLeftSnap, [afterLeftSnap, afterRightSnap]);
          node.__retVal = evalLogicalVal(node.operator, lv, rv);
        }
        return;
      }

      if (node.type === at) {
        if (node.body) {
          if (
            node.body.type === Ve ||
            node.body.type === Ke ||
            node.body.type === Ge ||
            node.body.type === Zt ||
            node.body.type === Ht
          ) {
            node.body.__lbl = node.label?.name ?? null;
          }
          walkNode(node.body, v, condDepth, y, T, dead, callDepth);
        }
        return;
      }

      if (node.type === Ve) {
        if (node.init) walkNode(node.init, v, condDepth, y, T, dead, callDepth);
        if (node.test) walkNode(node.test, v, condDepth, y, T, dead, callDepth);
        const neverRuns = node.test?.type === le && !node.test.value;
        const alwaysEnters = node.test === null || (node.test?.type === le && !!node.test.value);
        const bodyDepth = alwaysEnters ? condDepth : condDepth + 1;
        if (!alwaysEnters) branchUncertainDepth += 1;
        try {
          walkNode(node.body, v, bodyDepth, y, T, dead || neverRuns, callDepth);
          const updateDepth = bodyDepth > (y.d ?? 0) || mayJumpOut(node.body, 1, node.__lbl ?? null) ? condDepth + 1 : condDepth;
          if (node.update) walkNode(node.update, v, updateDepth, y, T, dead || neverRuns, callDepth);
        } finally {
          if (!alwaysEnters) branchUncertainDepth -= 1;
        }
        return;
      }

      if (node.type === Zt) {
        walkNode(node.test, v, condDepth, y, T, dead, callDepth);
        const neverRuns = node.test?.type === le && !node.test.value;
        const alwaysEnters = node.test?.type === le && !!node.test.value;
        if (!alwaysEnters) branchUncertainDepth += 1;
        try {
          walkNode(node.body, v, alwaysEnters ? condDepth : condDepth + 1, y, T, dead || neverRuns, callDepth);
        } finally {
          if (!alwaysEnters) branchUncertainDepth -= 1;
        }
        return;
      }

      if (node.type === Ht) {
        walkNode(node.body, v, condDepth, y, T, dead, callDepth);
        if (node.test) {
          walkNode(node.test, v, mayJumpOut(node.body, 0) ? condDepth + 1 : condDepth, y, T, dead || mustTerminate(node.body, 1), callDepth);
        }
        return;
      }

      if (node.type === Ge || node.type === Ke) {
        walkNode(node.right, v, condDepth, y, T, dead, callDepth);
        const loopLhsPat =
          node.left?.type === Ae ? node.left.declarations?.[0]?.id ?? null : node.left ?? null;
        if (isLive() && node.type === Ke) {
          const rv = evalExpr(node.right, y, activeModCtx);
          if (rv?.k === 'gen' && rv.fn) {
            const exitsFirst = mustExitLoopFirstIter(node.body, node.__lbl ?? null);
            const bound = new Set();
            if (node.left?.type === Ae) {
              for (const decl of node.left.declarations ?? []) collectPatternNames(decl.id, bound);
            } else {
              collectPatternNames(node.left, bound);
            }
            dispatchCallee({ k: 'gen_next', gen: rv, exhaust: false }, [], y, v, condDepth, callDepth, null);
            if (!rv.lastYielded) {
              walkNode(node.left, v, condDepth + 1, y, T, true, callDepth);
              walkNode(node.body, v, condDepth + 1, y, T, true, callDepth);
              return;
            }
            let iterCount = 0;
            while (rv.lastYielded && iterCount < 8) {
              iterCount += 1;
              const yVal = rv.lastYieldedVal ?? { k: 'dyn' };
              if (loopLhsPat) {
                bindPattern(
                  loopLhsPat,
                  yVal,
                  y,
                  activeModCtx,
                  (nm, vl) => assignVar(y, nm, vl, v, condDepth, false),
                  { fnOwner: v, condDepth, varEnv: T, dead: false, callDepth }
                );
              } else {
                walkNode(node.left, v, condDepth, y, T, false, callDepth);
              }
              walkNode(node.body, v, condDepth, y, T, false, callDepth);
              if (exitsFirst) {
                if (!rv.done) {
                  dispatchCallee({ k: 'gen_return', gen: rv }, [], y, v, condDepth, callDepth, null);
                }
                return;
              }
              if (rv.done || iterCount >= 8) break;
              dispatchCallee({ k: 'gen_next', gen: rv, exhaust: false }, [], y, v, condDepth, callDepth, null);
            }
            if (!rv.done) {
              dispatchCallee({ k: 'gen_next', gen: rv, exhaust: true }, [], y, v, condDepth, callDepth, null);
              if (rv.exhaustYieldedVal !== null && rv.exhaustYieldedVal !== undefined) {
                const isLexLoopVar = node.left?.type === Ae && node.left.kind !== 'var';
                branchUncertainDepth += 1;
                try {
                  if (loopLhsPat) {
                    bindPattern(
                      loopLhsPat,
                      rv.exhaustYieldedVal,
                      y,
                      activeModCtx,
                      (nm, vl) => {
                        const effVal = isLexLoopVar
                          ? vl
                          : mergeBranchVals(lookupEnv(y, nm) ?? { k: 'undef' }, vl);
                        assignVar(y, nm, effVal, v, condDepth, false);
                      },
                      { fnOwner: v, condDepth: condDepth + 1, varEnv: T, dead: false, callDepth }
                    );
                  } else {
                    for (const nm of bound) assignVar(y, nm, { k: 'dyn' }, v, condDepth + 1, false);
                  }
                  walkNode(node.body, v, condDepth + 1, y, T, false, callDepth);
                } finally {
                  branchUncertainDepth -= 1;
                }
              }
            }
            return;
          }
        }
        const rhs = node.right;
        const rhsVal = isLive() && node.type === Ke && rhs ? evalExpr(rhs, y, activeModCtx) : null;
        const emptyIter =
          (rhs?.type === mt && rhs.elements.length === 0) ||
          (rhsVal?.k === 'arr' && !rhsVal.dyn && (rhsVal.explicitLen ?? rhsVal.elems.length) === 0) ||
          (node.type === Ge && rhs?.type === Ft && rhs.properties.length === 0) ||
          (rhs?.type === le && (rhs.value === '' || rhs.value === null));
        const nonEmptyIter =
          (rhs?.type === mt && rhs.elements.length > 0) ||
          (rhsVal?.k === 'arr' && !rhsVal.dyn && (rhsVal.explicitLen ?? rhsVal.elems.length) > 0) ||
          (rhs?.type === le && typeof rhs.value === 'string' && rhs.value.length > 0);
        const bound = new Set();
        if (node.left?.type === Ae) {
          for (const decl of node.left.declarations ?? []) collectPatternNames(decl.id, bound);
        } else {
          collectPatternNames(node.left, bound);
        }
        if (!emptyIter) {
          const effDepth = nonEmptyIter ? condDepth : condDepth + 1;
          const isLexLoopVar = node.left?.type === Ae && node.left.kind !== 'var';
          let elemVal = { k: 'dyn' };
          if (isLive() && node.type === Ke && rhsVal) {
            const rhsOpts = rhsVal.k === 'choice' ? rhsVal.vals : [rhsVal];
            const elemAcc = [];
            let sawDynElem = false;
            for (const ro of rhsOpts) {
              if (ro?.k === 'arr') {
                const spInfo = getArraySpreadInfo(ro);
                elemAcc.push(...spInfo.items);
                if (spInfo.hasDynTail) sawDynElem = true;
              } else {
                sawDynElem = true;
              }
            }
            if (elemAcc.length > 0) {
              const merged = elemAcc.reduce((a, b) => mergeBranchVals(a, b));
              elemVal = sawDynElem ? mergeBranchVals(merged, { k: 'dyn' }) : merged;
            }
          }
          if (isLive() && loopLhsPat) {
            if (!nonEmptyIter) branchUncertainDepth += 1;
            try {
              bindPattern(
                loopLhsPat,
                elemVal,
                y,
                activeModCtx,
                (nm, vl) => assignVar(y, nm, vl, v, isLexLoopVar ? condDepth : effDepth, false),
                { fnOwner: v, condDepth: effDepth, varEnv: T, dead: false, callDepth }
              );
            } finally {
              if (!nonEmptyIter) branchUncertainDepth -= 1;
            }
          } else {
            walkNode(node.left, v, effDepth, y, T, dead, callDepth);
            for (const nm of bound) assignVar(y, nm, { k: 'dyn' }, v, effDepth, !isLive());
          }
        } else {
          walkNode(node.left, v, condDepth + 1, y, T, true, callDepth);
        }
        if (!nonEmptyIter) branchUncertainDepth += 1;
        try {
          walkNode(node.body, v, nonEmptyIter ? condDepth : condDepth + 1, y, T, dead || emptyIter, callDepth);
        } finally {
          if (!nonEmptyIter) branchUncertainDepth -= 1;
        }
        return;
      }

      if (node.type === Nt) {
        if (node.right) walkNode(node.right, v, condDepth, y, T, dead, callDepth);
        const liveNow = isLive();
        let rhsVal = null;
        if (liveNow) {
          if (node.operator === '=') {
            rhsVal = evalExpr(node.right, y, activeModCtx);
          } else if (node.operator === '+=' || node.operator === '-=') {
            const lv = evalExpr(node.left, y, activeModCtx);
            const rv = evalExpr(node.right, y, activeModCtx);
            if (node.operator === '+=' && lv?.k === 'str' && rv?.k === 'str') {
              rhsVal = { k: 'str', v: lv.v + rv.v };
            } else if (
              lv?.k === 'prim' &&
              typeof lv.num === 'number' &&
              rv?.k === 'prim' &&
              typeof rv.num === 'number'
            ) {
              rhsVal = { k: 'prim', num: node.operator === '+=' ? lv.num + rv.num : lv.num - rv.num };
            }
          }
        }
        const effDead = !liveNow;
        if (node.left?.type === Be) {
          walkNode(node.left, v, condDepth, y, T, dead, callDepth);
          if (node.operator === '=' || rhsVal !== null) {
            mutateMemberProp(node.left, rhsVal, y, v, condDepth, effDead, activeModCtx);
          } else {
            mutateMemberProp(node.left, { k: 'dyn' }, y, v, condDepth + 1, effDead, activeModCtx);
          }
          return;
        }
        if (!effDead && (node.operator === '=' || rhsVal !== null)) {
          bindPattern(
            node.left,
            rhsVal,
            y,
            activeModCtx,
            (nm, vl) => assignVar(y, nm, vl, v, condDepth, false),
            { fnOwner: v, condDepth, varEnv: T, dead: false, callDepth }
          );
        } else {
          if (node.left) walkNode(node.left, v, condDepth, y, T, dead, callDepth);
          const names = new Set();
          collectPatternNames(node.left, names);
          if (node.operator === '||=' || node.operator === '??=') {
            for (const nm of names) {
              if (!isCap(lookupEnv(y, nm))) assignVar(y, nm, { k: 'dyn' }, v, condDepth + 1, effDead);
            }
          } else {
            for (const nm of names) assignVar(y, nm, { k: 'dyn' }, v, condDepth, effDead);
          }
        }
        return;
      }

      if (node.type === zt) {
        const effDead = !isLive();
        if (node.argument?.type === P) assignVar(y, node.argument.name, { k: 'dyn' }, v, condDepth, effDead);
        else if (node.argument?.type === Be) mutateMemberProp(node.argument, { k: 'dyn' }, y, v, condDepth + 1, effDead, activeModCtx);
        return;
      }

      if (node.type === dt && node.operator === 'delete' && node.argument?.type === Be) {
        mutateMemberProp(node.argument, { k: 'del' }, y, v, condDepth, !isLive(), activeModCtx);
        return;
      }

      if (node.type === Xt) {
        if (node.argument) walkNode(node.argument, v, condDepth, y, T, dead, callDepth);
        if (isLive() && node.argument) {
          const sv = evalExpr(node.argument, y, activeModCtx);
          if (sv?.k === 'gen' && sv.fn) {
            dispatchCallee({ k: 'gen_next', gen: sv, exhaust: true }, [], y, v, condDepth, callDepth, null);
          }
        }
        return;
      }

      if (node.type === zn) {
        if (node.source) walkNode(node.source, v, condDepth, y, T, dead, callDepth);
        const liveSrcList = [];
        if (isLive() && node.source) {
          const srcVal = evalExpr(node.source, y, activeModCtx);
          const srcOpts = srcVal?.k === 'choice' ? srcVal.vals : [srcVal];
          for (const opt of srcOpts) {
            const s = opt?.k === 'str' ? opt.v : opt?.k === 'url' ? opt.href : null;
            if (s !== null && !liveSrcList.includes(s)) liveSrcList.push(s);
          }
        }
        if (node.options) walkNode(node.options, v, condDepth, y, T, dead, callDepth);
        if (isLive() && liveSrcList.length > 0) {
          const optList = parseDynamicImportOptionsList(node.options, y, activeModCtx);
          for (const liveSrc of liveSrcList) {
            for (const { importType, badAttr } of optList) {
              esmSpecs.push({
                spec: liveSrc,
                importType,
                badAttr,
                isStatic: false,
                baseHref: activeModCtx.modHref,
                basePath: activeModCtx.modPath,
              });
            }
          }
        }
        if (isLive()) {
          node.__retVal = evalExpr(node, y, activeModCtx);
        }
        return;
      }

      if (node.type === In) {
        if (!dead) delete node.__thrownInfo;
        if (node.argument) walkNode(node.argument, v, condDepth, y, T, dead, callDepth);
        if (isLive() && node.argument) {
          const av = evalExpr(node.argument, y, activeModCtx);
          const avOpts = av?.k === 'choice' ? av.vals : [av];
          const rejList = [];
          let allRejected = avOpts.length > 0;
          for (const opt of avOpts) {
            if (opt?.k === 'prom' && opt.state !== 'fulfilled') {
              rejList.push(opt.rejVal ?? { k: 'undef' });
              if (opt.state !== 'rejected') allRejected = false;
            } else {
              allRejected = false;
            }
          }
          if (rejList.length > 0) {
            const mergedRej = rejList.reduce((a, b) => mergeBranchVals(a, b));
            node.__thrownInfo = { hasThrow: true, onlyThrow: allRejected, rejVal: mergedRej };
            const alreadySettled =
              activePromSettlement &&
              activePromSettlement.execThrowBucket === activeThrowBucket &&
              activePromSettlement.state === 'settled';
            if (activeThrowBucket && activeTryCatchDepth === 0 && !alreadySettled) {
              activeThrowBucket.push(mergedRej);
              if (activeThrowSettleBucket && activePromSettlement) {
                activeThrowSettleBucket.push(activePromSettlement.state);
              }
            }
          }
          if (activeReturnSettleBucket && activePromSettlement && !node.__thrownInfo?.onlyThrow) {
            activeReturnSettleBucket.push(activePromSettlement.state);
          }
          activePromSettlement = null;
        }
        return;
      }

      if (node.type === 'NewExpression') {
        if (!dead) {
          delete node.__thrownInfo;
          delete node.__retVal;
        }
        if (node.callee) walkNode(node.callee, v, condDepth, y, T, dead, callDepth);
        const ctorVal = isLive() && node.callee ? evalExpr(node.callee, y, activeModCtx) : null;
        const isUrlCtor = ctorVal?.k === 'url_ctor';
        const isPromCtor = ctorVal?.k === 'nprom_ctor';
        const evalArgs = [];
        let firstUnknownSpreadIdx = -1;
        for (const arg of node.arguments ?? []) {
          if (arg) walkNode(arg, v, condDepth, y, T, dead, callDepth);
          if ((isUrlCtor || isPromCtor) && arg) {
            if (arg.type === Xt) {
              const sv = evalExpr(arg.argument, y, activeModCtx);
              if (sv.k === 'arr') {
                const spInfo = getArraySpreadInfo(sv);
                evalArgs.push(...spInfo.items);
                if (spInfo.hasDynTail && firstUnknownSpreadIdx === -1) firstUnknownSpreadIdx = evalArgs.length;
              } else if (sv.k === 'str') {
                for (const ch of Array.from(sv.v)) evalArgs.push({ k: 'str', v: ch });
              } else if (firstUnknownSpreadIdx === -1) {
                firstUnknownSpreadIdx = evalArgs.length;
              }
            } else {
              evalArgs.push(evalExpr(arg, y, activeModCtx));
            }
          }
        }
        if (isPromCtor && isLive()) {
          const bucket = [];
          const rejBucket = [];
          if (firstUnknownSpreadIdx !== 0 && evalArgs.length >= 1 && evalArgs[0]) {
            const maxD = inUncalledPass && isRendererBundle ? 2 : 6;
            if (callDepth < maxD) {
              const execOpts = evalArgs[0].k === 'choice' ? evalArgs[0].vals : [evalArgs[0]];
              const baseExecSnap = execOpts.length > 1 ? createStateSnapshot(y, v) : null;
              const execBranchSnaps = [];
              for (const execOpt of execOpts) {
                if (baseExecSnap) restoreStateSnapshot(baseExecSnap);
                const settleId = ++objSeq;
                const settlement = { id: settleId, state: 'unsettled', execThrowBucket: null };
                const execHolder = { type: '__PromExec', __catchesSyncThrow: true, __promSettlement: settlement };
                const syncFul = [];
                const syncRej = [];
                const defFul = [];
                const defRej = [];
                dispatchCallee(
                  execOpt,
                  [
                    {
                      type: '__Val',
                      __retVal: {
                        k: 'prom_res_cb',
                        bucket: syncFul,
                        rejBucket: syncRej,
                        defBucket: defFul,
                        defRejBucket: defRej,
                        settlementId: settleId,
                        rootSettlement: settlement,
                      },
                    },
                    {
                      type: '__Val',
                      __retVal: {
                        k: 'prom_res_cb',
                        bucket: syncRej,
                        defBucket: defRej,
                        isReject: true,
                        settlementId: settleId,
                        rootSettlement: settlement,
                      },
                    },
                  ],
                  y,
                  v,
                  condDepth,
                  callDepth,
                  execHolder
                );
                if (execHolder.__thrownInfo?.hasThrow) {
                  syncRej.push(execHolder.__thrownInfo.rejVal);
                  if (execHolder.__thrownInfo.onlyThrow) {
                    settlement.state = 'settled';
                  }
                }
                bucket.push(...syncFul);
                rejBucket.push(...syncRej);
                if (settlement.state !== 'settled') {
                  bucket.push(...defFul);
                  rejBucket.push(...defRej);
                }
                if (baseExecSnap) execBranchSnaps.push(createStateSnapshot(y, v));
              }
              if (baseExecSnap && execBranchSnaps.length > 0) {
                mergeStateSnapshots(baseExecSnap, execBranchSnaps);
              }
            }
          }
          const resolvedVal =
            bucket.length === 0
              ? { k: 'undef' }
              : bucket.length === 1
                ? bucket[0]
                : bucket.reduce((a, b) => mergeBranchVals(a, b));
          const rejectedVal =
            rejBucket.length === 0
              ? { k: 'dyn' }
              : rejBucket.length === 1
                ? rejBucket[0]
                : rejBucket.reduce((a, b) => mergeBranchVals(a, b));
          const promState =
            bucket.length > 0 && rejBucket.length === 0
              ? 'fulfilled'
              : rejBucket.length > 0 && bucket.length === 0
                ? 'rejected'
                : 'maybe';
          node.__retVal = {
            k: 'prom',
            val: bucket.length === 0 && rejBucket.length === 0 ? { k: 'dyn' } : resolvedVal,
            rejVal: rejectedVal,
            state: promState,
          };
          return;
        }
        if (
          isUrlCtor &&
          firstUnknownSpreadIdx !== 0 &&
          !(firstUnknownSpreadIdx === 1 && evalArgs.length > 1)
        ) {
          const a0 = evalArgs[0];
          const a1 =
            evalArgs.length > 1 && (firstUnknownSpreadIdx === -1 || firstUnknownSpreadIdx >= 2)
              ? evalArgs[1]
              : firstUnknownSpreadIdx === 1
                ? { k: 'dyn' }
                : null;
          if (a1?.k !== 'dyn') {
            const a0List = a0?.k === 'choice' ? a0.vals : [a0];
            const a1List = a1?.k === 'choice' ? a1.vals : [a1];
            let urlAcc = null;
            for (const opt0 of a0List) {
              for (const opt1 of a1List) {
                const s0 = opt0?.k === 'str' ? opt0.v : opt0?.k === 'url' ? opt0.href : null;
                const s1 =
                  opt1 === null || opt1?.k === 'undef'
                    ? undefined
                    : opt1?.k === 'str'
                      ? opt1.v
                      : opt1?.k === 'url'
                        ? opt1.href
                        : null;
                if (s0 !== null && (opt1 === null || opt1?.k === 'undef' || s1 !== null)) {
                  let cur;
                  try {
                    cur = { k: 'url', href: new URL(s0, s1).href };
                  } catch {
                    cur = { k: 'invalid_url' };
                  }
                  urlAcc = urlAcc ? mergeBranchVals(urlAcc, cur) : cur;
                }
              }
            }
            if (urlAcc) node.__retVal = urlAcc;
          }
        }
        return;
      }

      if (node.type === Qt) {
        if (!dead) {
          delete node.__thrownInfo;
          delete node.__retVal;
        }
        let memberRecvVal = null;
        if (node.callee) {
          walkNode(node.callee, v, condDepth, y, T, dead, callDepth);
          if (isLive() && node.callee.type === Be) {
            memberRecvVal = evalExpr(node.callee.object, y, activeModCtx);
          }
        }
        const calVal = isLive() && node.callee ? evalExpr(node.callee, y, activeModCtx) : null;
        const evalArgs = [];
        for (const arg of node.arguments ?? []) {
          if (arg) walkNode(arg, v, condDepth, y, T, dead, callDepth);
          if (isLive() && arg) {
            if (arg.type === Xt) {
              const sv = evalExpr(arg.argument, y, activeModCtx);
              if (sv.k === 'arr') {
                evalArgs.push({ type: '__ArrSpread', arr: snapshotArrayVal(sv) });
              } else if (sv.k === 'str') {
                for (const ch of Array.from(sv.v)) {
                  evalArgs.push({ type: '__Val', __retVal: { k: 'str', v: ch } });
                }
              } else {
                evalArgs.push({ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } });
              }
            } else {
              evalArgs.push({ type: '__Val', __retVal: evalExpr(arg, y, activeModCtx) });
            }
          }
        }
        if (isLive()) {
          dispatchCallee(calVal, evalArgs, y, v, condDepth, callDepth, node, memberRecvVal);
        }
        return;
      }

      for (const k of Object.keys(node)) {
        if (k === 'loc' || k === 'range' || k === 'start' || k === 'end' || k === '__retVal' || k === '__thrownInfo') continue;
        const child = node[k];
        if (Array.isArray(child)) {
          for (const item of child) if (item && typeof item.type === 'string') walkNode(item, v, condDepth, y, T, dead, callDepth);
        } else if (child && typeof child.type === 'string') {
          walkNode(child, v, condDepth, y, T, dead, callDepth);
        }
      }
    };

    const rootDummy = { m: new Map(), p: null, f: 0, d: 0 };
    walkNode(cjsWrapperBody ?? ast, 0, 0, rootDummy, rootDummy, false, 0);

    // Pass 2: analyze uncalled functions with isolated function owner so unexecuted closures
    // cannot mutate outer import-attribute objects, while still collecting all dependencies inside them.
    inUncalledPass = true;
    for (let idx = 0; idx < allFns.length; idx += 1) {
      const { node: fnNode, declEnv, dead: declDead, fnModCtx } = allFns[idx];
      if (calledFnNodes.has(fnNode)) continue;
      const prevModCtx = activeModCtx;
      activeModCtx = fnModCtx ?? rootModCtx;
      try {
        const fnId = ++fnSeq;
        const pEnv = { m: new Map(), p: declEnv, f: fnId, d: 0 };
        if (fnNode.type === je && fnNode.id?.name) {
          pEnv.m.set(fnNode.id.name, { k: 'fn', node: fnNode, env: declEnv, modCtx: activeModCtx });
        }
        const pNames = new Set();
        for (const param of fnNode.params ?? []) collectPatternNames(param, pNames);
        for (const nm of pNames) pEnv.m.set(nm, { k: 'dyn' });
        for (const param of fnNode.params ?? []) walkNode(param, fnId, 0, pEnv, pEnv, declDead, 0);
        if (fnNode.body) {
          const bEnv = { m: new Map(), p: pEnv, f: fnId, d: 0 };
          const hoisted = new Set();
          collectHoistedVars(fnNode.body, hoisted);
          if (fnNode.body.type === Ce) collectLexicalDecls(fnNode.body.body, hoisted);
          for (const nm of hoisted) bEnv.m.set(nm, { k: 'dyn' });
          if (fnNode.body.type === Ce) {
            hoistFunctionDecls(fnNode.body.body, bEnv, activeModCtx);
            walkStmts(fnNode.body.body, fnId, 0, bEnv, bEnv, declDead, 0);
          } else {
            walkNode(fnNode.body, fnId, 0, bEnv, bEnv, declDead, 0);
          }
        }
      } finally {
        activeModCtx = prevModCtx;
      }
    }

    const exportedValMap = new Map();
    if (isModule && topModuleEnv) {
      if (defaultExportExpr) {
        exportedValMap.set('default', defaultExportVal ?? evalExpr(defaultExportExpr, topModuleEnv, rootModCtx));
      }
      for (const [expName, locName] of localExportMap) {
        if (locName === '*default*') continue;
        if (topModuleEnv.m.has(locName)) {
          exportedValMap.set(expName, topModuleEnv.m.get(locName));
        } else if (preboundImports.has(locName)) {
          exportedValMap.set(expName, preboundImports.get(locName));
        }
      }
      for (const { exportedName, spec: nsSpec } of nsStarExports) {
        const bns = builtinNamespaceForSpec(nsSpec);
        if (bns) {
          exportedValMap.set(exportedName, bns);
        } else if (resolveLocalImportedVal) {
          const starMap = resolveLocalImportedVal(modHref, nsSpec, '*');
          if (starMap instanceof Map) {
            exportedValMap.set(exportedName, {
              k: 'obj',
              id: ++objSeq,
              fn: 0,
              props: Array.from(starMap, ([key, val]) => ({ key, val })),
            });
          }
        }
      }
      for (const [expName, { spec: reSpec, importedName: reImp }] of reExportMap) {
        const bns = builtinNamespaceForSpec(reSpec);
        if (bns) {
          const pv = reImp === 'default' ? bns : propVal(bns, reImp, rootModCtx);
          if (pv.k !== 'dyn') exportedValMap.set(expName, pv);
        } else if (resolveLocalImportedVal) {
          const rv = resolveLocalImportedVal(modHref, reSpec, reImp);
          if (rv) exportedValMap.set(expName, rv);
        }
      }
      for (const starSpec of starExports) {
        const bns = builtinNamespaceForSpec(starSpec);
        if (bns?.k === 'nmod') {
          if (!exportedValMap.has('createRequire')) exportedValMap.set('createRequire', { k: 'creq' });
          if (!exportedValMap.has('Module')) exportedValMap.set('Module', { k: 'nmod' });
        } else if (resolveLocalImportedVal) {
          const starMod = resolveLocalImportedVal(modHref, starSpec, '*');
          if (starMod instanceof Map) {
            for (const [sk, sv] of starMod) {
              if (sk !== 'default' && !exportedValMap.has(sk)) exportedValMap.set(sk, sv);
            }
          }
        }
      }
    }

    return {
      esmSpecs,
      cjsRequireSpecs,
      cjsResolveSpecs,
      builtinProbes,
      importBindings,
      localExportMap,
      reExportMap,
      starExports,
      requiredImports,
      hasTopLevelAwait,
      modErrors: rootModCtx.errors,
      exportedValMap,
    };
  }

  function xe(code, mode, moduleFilePath = null, resolveLocalImportedVal = null) {
    const cacheKey = `${mode}:${moduleFilePath ?? ''}:${code}`;
    const cached = jsCache.get(cacheKey);
    if (cached !== undefined) return cached;

    let valid = false;
    let details = {
      esmSpecs: [],
      cjsRequireSpecs: [],
      cjsResolveSpecs: [],
      builtinProbes: [],
      importBindings: new Map(),
      localExportMap: new Map(),
      reExportMap: new Map(),
      starExports: [],
      requiredImports: [],
      hasTopLevelAwait: false,
      modErrors: [],
    };
    try {
      const syntaxKey = `${mode}::${code}`;
      let parsedAst = SYNTAX_PARSE_CACHE.get(syntaxKey);
      if (parsedAst) {
        clearAstAnnotations(parsedAst);
      } else if (mode === 'cjs') {
        const stripped = code.startsWith('#!') ? code.replace(/^#![^\r\n]*/, '') : code;
        parsedAst = Vt.parse(
          `(function (exports, require, module, __filename, __dirname) {${stripped}\n})`,
          { ecmaVersion: 'latest', sourceType: 'script' }
        );
        et.compileFunction(stripped, ['exports', 'require', 'module', '__filename', '__dirname']);
        if (SYNTAX_PARSE_CACHE.size >= 64) SYNTAX_PARSE_CACHE.clear();
        SYNTAX_PARSE_CACHE.set(syntaxKey, parsedAst);
      } else {
        parsedAst = Vt.parse(code, {
          ecmaVersion: 'latest',
          sourceType: mode === 'module' ? 'module' : 'script',
          allowHashBang: true,
        });
        if (mode === 'classic') new et.Script(code);
        else if (typeof et.SourceTextModule === 'function') new et.SourceTextModule(code);
        if (SYNTAX_PARSE_CACHE.size >= 64) SYNTAX_PARSE_CACHE.clear();
        SYNTAX_PARSE_CACHE.set(syntaxKey, parsedAst);
      }
      details =
        mode === 'cjs'
          ? analyzeAst(parsedAst, 'cjs', moduleFilePath)
          : analyzeAst(parsedAst, mode, moduleFilePath, resolveLocalImportedVal);
      valid = true;
    } catch {
      valid = false;
      const rx = /(?:^|[^.\w$])(import|from|require(?:\s*\.\s*resolve)?)\s*\(?\s*(['"])([^'"]+)\2/g;
      let m;
      while ((m = rx.exec(code)) !== null) {
        if (mode === 'cjs' && m[1].startsWith('require')) {
          const entry = { spec: m[3], base: moduleFilePath, dynBase: !moduleFilePath };
          if (m[1].includes('resolve')) details.cjsResolveSpecs.push(entry);
          else details.cjsRequireSpecs.push(entry);
        } else {
          details.esmSpecs.push({ spec: m[3], importType: null, badAttr: false });
        }
      }
    }
    const res = { valid, ...details };
    if (jsCache.size > 512) jsCache.clear();
    jsCache.set(cacheKey, res);
    return res;
  }

  function Pe(moduleId, exportName, moduleGraph, resolveSpecFn, visited = new Set()) {
    const key = `${moduleId}::${exportName}`;
    if (visited.has(key)) return { status: 'circular' };
    visited.add(key);
    const mod = moduleGraph.get(moduleId);
    if (!mod || !mod.valid) return { status: 'opaque' };

    if (mod.localExportMap.has(exportName)) {
      const localName = mod.localExportMap.get(exportName);
      if (mod.importBindings.has(localName)) {
        const imp = mod.importBindings.get(localName);
        if (imp.importedName === '*ns*') {
          return { status: 'found', binding: `${moduleId}::ns::${localName}` };
        }
        const target = resolveSpecFn(moduleId, imp.spec);
        if (target.kind === 'opaque') return { status: 'opaque' };
        if (target.kind === 'json') {
          return imp.importedName === 'default'
            ? { status: 'found', binding: `${target.moduleId}::json::default` }
            : { status: 'not_found' };
        }
        if (target.kind === 'pkg') {
          return target.exports.has(imp.importedName)
            ? { status: 'found', binding: `${target.moduleId}::pkg::${imp.importedName}`, pkgSpec: imp.spec, pkgExport: imp.importedName }
            : { status: 'not_found' };
        }
        return Pe(target.moduleId, imp.importedName, moduleGraph, resolveSpecFn, visited);
      }
      return { status: 'found', binding: `${moduleId}::local::${localName}` };
    }

    if (mod.reExportMap.has(exportName)) {
      const { spec, importedName } = mod.reExportMap.get(exportName);
      const target = resolveSpecFn(moduleId, spec);
      if (target.kind === 'opaque') return { status: 'opaque' };
      if (target.kind === 'json') {
        return importedName === 'default'
          ? { status: 'found', binding: `${target.moduleId}::json::default` }
          : { status: 'not_found' };
      }
      if (target.kind === 'pkg') {
        return target.exports.has(importedName)
          ? { status: 'found', binding: `${target.moduleId}::pkg::${importedName}`, pkgSpec: spec, pkgExport: importedName }
          : { status: 'not_found' };
      }
      return Pe(target.moduleId, importedName, moduleGraph, resolveSpecFn, visited);
    }

    if (exportName === 'default') return { status: 'not_found' };

    let foundBinding = null;
    let foundMeta = null;
    let sawOpaque = false;
    for (const starSpec of mod.starExports) {
      const target = resolveSpecFn(moduleId, starSpec);
      if (target.kind === 'json') continue;
      if (target.kind === 'opaque') {
        sawOpaque = true;
        continue;
      }
      let sub;
      if (target.kind === 'pkg') {
        sub = target.exports.has(exportName)
          ? { status: 'found', binding: `${target.moduleId}::pkg::${exportName}`, pkgSpec: starSpec, pkgExport: exportName }
          : { status: 'not_found' };
      } else {
        sub = Pe(target.moduleId, exportName, moduleGraph, resolveSpecFn, new Set(visited));
      }
      if (sub.status === 'ambiguous') return sub;
      if (sub.status === 'opaque') {
        sawOpaque = true;
        continue;
      }
      if (sub.status === 'found') {
        if (foundBinding !== null && foundBinding !== sub.binding) return { status: 'ambiguous' };
        foundBinding = sub.binding;
        foundMeta = sub;
      }
    }
    if (foundBinding !== null) return foundMeta ?? { status: 'found', binding: foundBinding };
    return sawOpaque ? { status: 'opaque' } : { status: 'not_found' };
  }

  function nearestPackageType(absFile) {
    let dir = A.dirname(ce(absFile));
    let detected = null;
    while (dir === K || dir.startsWith(K + A.sep)) {
      const pkgFile = A.join(dir, 'package.json');
      if (ve(pkgFile)) {
        const rel = A.relative(K, pkgFile).split(A.sep).join('/');
        try {
          const parsed = JSON.parse(stripBom(G.readFileSync(pkgFile, 'utf8')));
          if (detected === null) {
            detected = parsed?.type === 'module' ? 'module' : parsed?.type === 'commonjs' ? 'cjs' : 'auto';
          }
        } catch {
          C.push(`${rel} (invalid package.json)`);
          return 'invalid';
        }
      }
      const parent = A.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return detected ?? 'auto';
  }

  function nodeModuleFormatForRealTarget(realFile) {
    if (/\.cjs$/i.test(realFile)) return 'cjs';
    if (/\.mjs$/i.test(realFile)) return 'module';
    if (/\.js$/i.test(realFile)) return nearestPackageType(realFile);
    return 'cjs';
  }

  const distElectronRoot = A.resolve(K, 'dist-electron');
  const distRoot = A.resolve(K, 'dist');
  const guardMjsPath = A.resolve(K, 'src/dsh-plugin/zero-tool-guard.mjs');
  const rootPkgPath = A.resolve(K, 'package.json');
  const inAppPayload = (p) =>
    p === distElectronRoot ||
    p.startsWith(distElectronRoot + A.sep) ||
    p === distRoot ||
    p.startsWith(distRoot + A.sep) ||
    p === guardMjsPath ||
    p === rootPkgPath;

  const visitedBackend = new Map();
  const esmBareSet = new Set();
  const cjsBareSet = new Set();
  const builtinEsmSet = new Set();
  const esmLinkDetails = [];
  const backendEsmGraph = new Map();
  const backendEsmCheckList = [];
  const cjsToEsmSyncImports = [];

  let rootPkg = null;
  const prodAllowedPackages = (() => {
    const allowed = new Set();
    try {
      rootPkg = JSON.parse(stripBom(G.readFileSync(rootPkgPath, 'utf8')));
      const queue = Object.keys(rootPkg?.dependencies ?? {});
      while (queue.length) {
        const pkgName = queue.pop();
        if (!pkgName || allowed.has(pkgName)) continue;
        allowed.add(pkgName);
        const depPkgPath = A.join(K, 'node_modules', pkgName, 'package.json');
        if (ve(depPkgPath)) {
          try {
            const depPkg = JSON.parse(stripBom(G.readFileSync(depPkgPath, 'utf8')));
            for (const d of Object.keys(depPkg?.dependencies ?? {})) if (!allowed.has(d)) queue.push(d);
            for (const d of Object.keys(depPkg?.optionalDependencies ?? {})) if (!allowed.has(d)) queue.push(d);
          } catch {}
        }
      }
    } catch {
      C.push('package.json (invalid or missing)');
    }
    return allowed;
  })();

  const recordBareDependency = (callerRel, callerBaseFile, spec, isEsm, importType = null, requiredImps = []) => {
    if (!spec) return;
    if (isElectron40Builtin(spec)) {
      if (isEsm && importType === 'json') {
        C.push(`${callerRel} (invalid type: "json" import attribute for builtin '${spec}')`);
      } else if (isEsm) {
        builtinEsmSet.add(spec);
        const names = requiredImps.filter((q) => q.spec === spec).map((q) => q.importedName);
        if (names.length > 0) {
          esmLinkDetails.push({ callerRel, callerFile: callerBaseFile, spec, importType, importedNames: names, isBuiltin: true });
        }
      }
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) {
      C.push(`${callerRel} (unsupported Electron 40 ${isEsm ? 'ESM' : 'CJS'} specifier: '${spec}')`);
      return;
    }
    const pkgName = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
    if (!prodAllowedPackages.has(pkgName)) {
      C.push(`${callerRel} (unshipped or non-production dependency: '${spec}')`);
      return;
    }
    if (isEsm) {
      esmBareSet.add(spec);
      const names = requiredImps.filter((q) => q.spec === spec).map((q) => q.importedName);
      esmLinkDetails.push({ callerRel, callerFile: callerBaseFile, spec, importType, importedNames: names });
    } else {
      cjsBareSet.add(spec);
      try {
        const nmPrefix = ce(A.join(K, 'node_modules')) + A.sep;
        const resolved = ce(Dn.createRequire(callerBaseFile).resolve(spec));
        if (!resolved.startsWith(nmPrefix) || !ve(resolved)) {
          C.push(`${callerRel} (escaped CJS dependency: '${spec}')`);
        }
      } catch {
        C.push(`${callerRel} (unresolved CJS dependency: '${spec}')`);
      }
    }
  };

  function resolveLocalEsmSpec(baseUrlHref, spec) {
    if (!spec) return null;
    if (spec.startsWith('/')) {
      const p = A.resolve(spec);
      if (!inAppPayload(p)) return { absTarget: null, urlHref: ge(p).href, outOfApp: true };
      const c = G.existsSync(p) ? ce(p) : p;
      return inAppPayload(c)
        ? { absTarget: c, urlHref: ge(c).href }
        : { absTarget: null, urlHref: ge(p).href, outOfApp: true };
    }
    if (!/^(?:\.\.?\/|file:)/i.test(spec)) return null;
    try {
      const u = new URL(spec, baseUrlHref);
      if (u.protocol !== 'file:') return null;
      if (u.pathname.endsWith('/')) return { absTarget: null, urlHref: u.href, dirImport: true };
      const p = A.resolve(ut(u));
      if (!inAppPayload(p)) return { absTarget: null, urlHref: u.href, outOfApp: true };
      const c = G.existsSync(p) ? ce(p) : p;
      return inAppPayload(c)
        ? { absTarget: c, urlHref: ge(c).href }
        : { absTarget: null, urlHref: u.href, outOfApp: true };
    } catch {
      return null;
    }
  }

  function resolveLocalCjsSpec(baseFile, spec, callerRel = 'dist-electron') {
    if (!spec || !/^\.\.?(?:\/|$)/.test(spec)) return null;
    const candidate = A.resolve(A.dirname(baseFile), spec);
    if (!inAppPayload(candidate)) {
      C.push(`${callerRel} (require outside packaged app payload: '${spec}')`);
      return null;
    }
    nearestPackageType(candidate);
    const tryFile = (base) => {
      if (ve(base)) return base;
      for (const ext of ['.js', '.json', '.node']) {
        if (ve(base + ext)) return base + ext;
      }
      return null;
    };
    const tryDirIndex = (dir) => {
      for (const idx of ['index.js', 'index.json', 'index.node']) {
        const full = A.join(dir, idx);
        if (ve(full)) return full;
      }
      return null;
    };
    const tryDir = (dir) => {
      const pkgFile = A.join(dir, 'package.json');
      if (ve(pkgFile)) {
        try {
          const parsed = JSON.parse(stripBom(G.readFileSync(pkgFile, 'utf8')));
          if (typeof parsed?.main === 'string' && parsed.main.trim()) {
            const sub = A.resolve(dir, parsed.main);
            if (inAppPayload(sub)) {
              const found = tryFile(sub) ?? tryDirIndex(sub);
              if (found) return found;
            }
          }
        } catch {
          C.push(`${A.relative(K, pkgFile).split(A.sep).join('/')} (invalid package.json)`);
          return null;
        }
      }
      return tryDirIndex(dir);
    };
    let resolved;
    if (spec.endsWith('/')) {
      resolved = tryDir(candidate);
      if (!resolved) {
        C.push(`${A.relative(K, candidate).split(A.sep).join('/')}/`);
        return null;
      }
    } else {
      resolved = tryFile(candidate) ?? tryDir(candidate) ?? candidate;
    }
    if (G.existsSync(resolved)) {
      const real = ce(resolved);
      if (!inAppPayload(real)) {
        C.push(`${callerRel} (require symlink escaped packaged app payload: '${spec}')`);
        return null;
      }
      return real;
    }
    return resolved;
  }

  function handleResolvedEsmLocalTarget(callerRel, specInfo, absTarget, targetHref, outOfApp = false) {
    if (outOfApp) {
      C.push(`${callerRel} (import outside packaged app payload: '${specInfo.spec}')`);
      return;
    }
    if (!absTarget) {
      C.push(`${callerRel} (ERR_UNSUPPORTED_DIR_IMPORT: '${specInfo.spec}')`);
      return;
    }
    const rel = A.relative(K, absTarget).split(A.sep).join('/');
    if (specInfo.badAttr) {
      C.push(`${callerRel} (unsupported import attribute for '${specInfo.spec}')`);
      return;
    }
    if (/\.json$/i.test(absTarget)) {
      if (specInfo.importType !== 'json' && specInfo.importType !== 'dynamic') {
        C.push(`${callerRel} (missing type: "json" import attribute for '${specInfo.spec}')`);
        return;
      }
      jt(rel);
      return;
    }
    if (specInfo.importType === 'json') {
      C.push(`${callerRel} (invalid type: "json" import attribute for '${specInfo.spec}')`);
      return;
    }
    if (/\.(?:[mc]?js)$/i.test(absTarget)) {
      ee(rel);
    } else {
      C.push(`${callerRel} (unsupported ESM file extension: '${specInfo.spec}')`);
    }
  }

  function handleResolvedCjsLocalTarget(callerRel, realTarget) {
    const rel = A.relative(K, realTarget).split(A.sep).join('/');
    if (/\.json$/i.test(realTarget)) {
      jt(rel);
    } else if (/\.node$/i.test(realTarget)) {
      We(rel);
    } else if (/\.mjs$/i.test(realTarget)) {
      ee(rel, 'module');
      cjsToEsmSyncImports.push({ callerRel, targetUrlHref: ge(ce(realTarget)).href });
    } else if (/\.cjs$/i.test(realTarget)) {
      ee(rel, 'cjs');
    } else if (/\.js$/i.test(realTarget)) {
      ee(rel);
      cjsToEsmSyncImports.push({ callerRel, targetUrlHref: ge(ce(realTarget)).href });
    } else {
      ee(rel, 'cjs');
    }
  }

  function ee(relPath, fallbackMode = null) {
    if (fallbackMode === 'invalid' || !We(relPath)) return false;
    const rawAbs = A.resolve(K, relPath);
    const realTarget = ce(rawAbs);
    if (!inAppPayload(realTarget)) {
      C.push(`${relPath} (symlink target outside packaged app payload)`);
      return false;
    }
    const realRel = A.relative(K, realTarget).split(A.sep).join('/');
    const realHref = ge(realTarget).href;
    // Always determine Node/Electron module format from the canonical realpath target
    const fmt = /\.(?:[mc]?js)$/i.test(realTarget)
      ? nodeModuleFormatForRealTarget(realTarget)
      : (fallbackMode ?? 'cjs');
    if (fmt === 'invalid') return false;

    const visitKey = `${fmt}:${realHref}`;
    if (visitedBackend.has(visitKey)) return visitedBackend.get(visitKey);
    visitedBackend.set(visitKey, true);

    let source;
    try {
      source = G.readFileSync(realTarget, 'utf8');
    } catch {
      C.push(realRel);
      visitedBackend.set(visitKey, false);
      return false;
    }

    let effectiveMode = fmt;
    let analysis;
    const resolveLocalImportedVal = (callerHref, spec, importedName) => {
      if (!callerHref) return null;
      const loc = resolveLocalEsmSpec(callerHref, spec);
      if (!loc?.absTarget || !/\.(?:m?js)$/i.test(loc.absTarget)) return null;
      const depRel = A.relative(K, loc.absTarget).split(A.sep).join('/');
      ee(depRel);
      const depMod = backendEsmGraph.get(loc.urlHref);
      if (!depMod?.exportedValMap) return null;
      if (importedName === '*') return depMod.exportedValMap;
      const v = depMod.exportedValMap.get(importedName);
      return v && v.k !== 'dyn' ? v : null;
    };
    if (fmt === 'auto') {
      const asCjs = xe(source, 'cjs', realTarget);
      if (asCjs.valid) {
        effectiveMode = 'cjs';
        analysis = asCjs;
      } else {
        const asEsm = xe(source, 'module', realTarget, resolveLocalImportedVal);
        if (asEsm.valid) {
          effectiveMode = 'module';
          analysis = asEsm;
        } else {
          effectiveMode = 'cjs';
          analysis = asCjs;
        }
      }
    } else {
      analysis = xe(source, fmt, realTarget, fmt === 'module' ? resolveLocalImportedVal : null);
    }

    const {
      valid,
      esmSpecs,
      cjsRequireSpecs,
      cjsResolveSpecs,
      builtinProbes,
      requiredImports,
      modErrors,
    } = analysis;

    if (!valid) {
      C.push(`${realRel} (JavaScript syntax error)`);
      visitedBackend.set(visitKey, false);
    }
    for (const me of modErrors ?? []) {
      C.push(`${realRel} (${me})`);
    }
    for (const bp of builtinProbes ?? []) {
      if (!isElectron40Builtin(bp)) {
        C.push(`${realRel} (unsupported Electron 40 builtin module: '${bp}')`);
      }
    }

    if (effectiveMode === 'module' && inAppPayload(realTarget)) {
      backendEsmGraph.set(realHref, analysis);
    }

    if (inAppPayload(realTarget)) {
      for (const specInfo of esmSpecs) {
        const specBaseHref = specInfo.baseHref || realHref;
        const specBasePath = specInfo.basePath || realTarget;
        const local = resolveLocalEsmSpec(specBaseHref, specInfo.spec);
        if (local) {
          handleResolvedEsmLocalTarget(realRel, specInfo, local.absTarget, local.urlHref, !!local.outOfApp);
        } else if (specInfo.spec?.startsWith('data:')) {
          if (specInfo.badAttr) C.push(`${realRel} (unsupported import attribute for '${specInfo.spec}')`);
        } else if (specInfo.spec) {
          if (specInfo.badAttr) C.push(`${realRel} (unsupported import attribute for '${specInfo.spec}')`);
          else recordBareDependency(realRel, specBasePath, specInfo.spec, true, specInfo.importType, requiredImports);
        }
      }

      for (const reqEntry of cjsRequireSpecs) {
        const spec = typeof reqEntry === 'string' ? reqEntry : reqEntry.spec;
        const baseFile = (typeof reqEntry === 'object' && reqEntry.base) || realTarget;
        const dynBase = typeof reqEntry === 'object' && !!reqEntry.dynBase;
        if (/^\.\.?(?:\/|$)/.test(spec)) {
          if (!dynBase) {
            const target = resolveLocalCjsSpec(baseFile, spec, realRel);
            if (target) handleResolvedCjsLocalTarget(realRel, target);
          }
        } else if (spec?.startsWith('/')) {
          const target = ce(A.resolve(spec));
          if (inAppPayload(target)) handleResolvedCjsLocalTarget(realRel, target);
          else C.push(`${realRel} (require outside packaged app payload: '${spec}')`);
        } else {
          recordBareDependency(realRel, baseFile, spec, false);
        }
      }

      for (const resEntry of cjsResolveSpecs) {
        const spec = typeof resEntry === 'string' ? resEntry : resEntry.spec;
        const baseFile = (typeof resEntry === 'object' && resEntry.base) || realTarget;
        const dynBase = typeof resEntry === 'object' && !!resEntry.dynBase;
        if (/^\.\.?(?:\/|$)/.test(spec)) {
          if (!dynBase) {
            const target = resolveLocalCjsSpec(baseFile, spec, realRel);
            if (target && !ve(target)) C.push(A.relative(K, target).split(A.sep).join('/'));
          }
        } else if (spec?.startsWith('/')) {
          const target = ce(A.resolve(spec));
          if (!inAppPayload(target) || !ve(target)) {
            C.push(`${realRel} (require.resolve outside packaged app payload: '${spec}')`);
          }
        } else {
          recordBareDependency(realRel, baseFile, spec, false);
        }
      }

      if (effectiveMode === 'module' && valid) {
        backendEsmCheckList.push({ relPath: realRel, moduleUrlHref: realHref, requiredImports });
      }
    }
    return valid;
  }

  We('dist/index.html');
  if (typeof rootPkg?.main === 'string' && rootPkg.main.trim()) {
    let mainAbs = A.resolve(K, rootPkg.main);
    if (!G.existsSync(mainAbs) || !ve(mainAbs)) {
      try {
        mainAbs = Dn.createRequire(rootPkgPath).resolve('./');
      } catch {
        // keep mainAbs so We(mainRel) reports the missing entry path
      }
    }
    if (!inAppPayload(mainAbs)) {
      C.push(`package.json (main outside packaged app payload: '${rootPkg.main}')`);
    } else {
      const mainRel = A.relative(K, mainAbs).split(A.sep).join('/');
      ee(mainRel);
    }
  } else {
    C.push('package.json (missing main entry)');
  }

  ee('dist-electron/electron/main.js');
  ee('dist-electron/electron/preload.cjs');
  ee('dist-electron/core/ledger-worker.js');
  ee('dist-electron/core/dsh-runner.js');
  ee('src/dsh-plugin/zero-tool-guard.mjs');

  function verifyCompiledFromSrc(srcRelDir) {
    const absDir = A.resolve(K, srcRelDir);
    if (!G.existsSync(absDir)) return;
    for (const ent of G.readdirSync(absDir, { withFileTypes: true })) {
      const rel = A.posix.join(srcRelDir, ent.name);
      if (ent.isDirectory()) {
        verifyCompiledFromSrc(rel);
      } else if (
        ent.isFile() &&
        !ent.name.endsWith('.d.ts') &&
        !ent.name.endsWith('.d.mts') &&
        !ent.name.endsWith('.d.cts')
      ) {
        if (ent.name.endsWith('.cts')) {
          ee(rel.replace(/^src\//, 'dist-electron/').replace(/\.cts$/, '.cjs'));
        } else if (ent.name.endsWith('.mts')) {
          ee(rel.replace(/^src\//, 'dist-electron/').replace(/\.mts$/, '.mjs'));
        } else if (ent.name.endsWith('.ts')) {
          ee(rel.replace(/^src\//, 'dist-electron/').replace(/\.ts$/, '.js'));
        }
      }
    }
  }
  for (const d of ['src/electron', 'src/core', 'src/bridges', 'src/shared']) {
    verifyCompiledFromSrc(d);
  }

  function walkBuiltDistElectron(relDir) {
    const absDir = A.resolve(K, relDir);
    if (!G.existsSync(absDir)) return;
    for (const ent of G.readdirSync(absDir, { withFileTypes: true })) {
      const rel = A.posix.join(relDir, ent.name);
      const full = A.join(absDir, ent.name);
      const lst = G.lstatSync(full);
      if (lst.isSymbolicLink()) {
        if (/\.(?:[mc]?js)$/i.test(ent.name)) ee(rel);
      } else if (lst.isDirectory()) {
        walkBuiltDistElectron(rel);
      } else if (lst.isFile() && /\.(?:[mc]?js)$/i.test(ent.name)) {
        ee(rel);
      }
    }
  }
  walkBuiltDistElectron('dist-electron');

  // Build bare ESM resolver (direct function if target root === current script root, else batch subprocess in K)
  let esmResolve = typeof options.esmResolve === 'function' ? options.esmResolve : null;
  if (!esmResolve && esmBareSet.size > 0) {
    const selfRoot = ce(A.resolve(A.dirname(ut(import.meta.url)), '..'));
    if (K === selfRoot) {
      esmResolve = (s) => import.meta.resolve(s);
    } else {
      const probeRes = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'const s=JSON.parse(process.argv[1]),o={};for(const x of s){try{o[x]={h:import.meta.resolve(x)}}catch(e){o[x]={e:e.message}}}process.stdout.write(JSON.stringify(o));',
          JSON.stringify([...esmBareSet]),
        ],
        { cwd: K, encoding: 'utf8', timeout: 15000 }
      );
      if (probeRes.status === 0 && probeRes.stdout) {
        const table = JSON.parse(probeRes.stdout);
        esmResolve = (s) => {
          const row = table[s];
          if (!row || row.e) throw new Error(row?.e ?? `Cannot resolve '${s}'`);
          return row.h;
        };
      }
    }
  }

  // Populate bareExportMap for all referenced bare packages & builtins (supports direct imports AND export * barrels)
  const bareExportMap = new Map();
  const loadBareExportSurface = async (spec) => {
    if (bareExportMap.has(spec)) return bareExportMap.get(spec);
    if (spec === 'electron' || spec.startsWith('electron/')) {
      const entry = {
        kind: 'pkg',
        moduleId: 'electron',
        exports: new Set(ELECTRON40_API_EXPORTS),
      };
      bareExportMap.set(spec, entry);
      return entry;
    }
    if (isElectron40Builtin(spec)) {
      try {
        const clean = spec.startsWith('node:') ? spec.slice(5) : spec;
        const mappedClean =
          !process.versions.electron && clean === 'original-fs'
            ? 'fs'
            : !process.versions.electron && clean === 'original-fs/promises'
              ? 'fs/promises'
              : clean;
        const bUrl =
          process.versions.electron
            ? (spec.startsWith('node:') ? spec : `node:${spec}`)
            : `node:${mappedClean}`;
        const ns = await import(bUrl);
        const excluded = POST_ELECTRON40_BUILTIN_EXPORTS[mappedClean];
        const entry = {
          kind: 'pkg',
          moduleId: bUrl,
          exports: new Set(
            Reflect.ownKeys(ns).filter((k) => typeof k === 'string' && (!excluded || !excluded.has(k)))
          ),
        };
        bareExportMap.set(spec, entry);
        return entry;
      } catch {
        const entry = { kind: 'opaque' };
        bareExportMap.set(spec, entry);
        return entry;
      }
    }
    if (!esmResolve) {
      const entry = { kind: 'opaque' };
      bareExportMap.set(spec, entry);
      return entry;
    }
    const nmPrefix = ce(A.join(K, 'node_modules')) + A.sep;
    let resolvedHref;
    try {
      resolvedHref = esmResolve(spec);
    } catch (err) {
      const entry = { kind: 'error', err: `unresolved ESM dependency '${spec}': ${err.message}` };
      bareExportMap.set(spec, entry);
      return entry;
    }
    let resolvedPath;
    try {
      resolvedPath = ce(ut(resolvedHref));
    } catch {
      const entry = { kind: 'error', err: `invalid resolved ESM URL for '${spec}': ${resolvedHref}` };
      bareExportMap.set(spec, entry);
      return entry;
    }
    if (!resolvedPath.startsWith(nmPrefix) || !ve(resolvedPath)) {
      const entry = { kind: 'error', err: `escaped ESM dependency '${spec}': ${resolvedPath}` };
      bareExportMap.set(spec, entry);
      return entry;
    }
    const canonicalHref = ge(resolvedPath).href;
    if (/\.json$/i.test(resolvedPath)) {
      let jsonOk = true;
      try {
        JSON.parse(stripBom(G.readFileSync(resolvedPath, 'utf8')));
      } catch {
        jsonOk = false;
      }
      const entry = jsonOk
        ? { kind: 'json', moduleId: canonicalHref, resolvedPath }
        : { kind: 'error', err: `invalid JSON in '${spec}'` };
      bareExportMap.set(spec, entry);
      return entry;
    }
    try {
      const ns = await import(canonicalHref);
      const entry = {
        kind: 'pkg',
        moduleId: canonicalHref,
        resolvedPath,
        exports: new Set(Reflect.ownKeys(ns).filter((k) => typeof k === 'string')),
      };
      bareExportMap.set(spec, entry);
      return entry;
    } catch (err) {
      const entry = { kind: 'error', err: `ESM load error for '${spec}': ${String(err?.message ?? err).split('\n')[0]}` };
      bareExportMap.set(spec, entry);
      return entry;
    }
  };

  for (const spec of esmBareSet) {
    await loadBareExportSurface(spec);
  }
  for (const bSpec of builtinEsmSet) {
    await loadBareExportSurface(bSpec);
  }
  for (const detail of esmLinkDetails) {
    if (detail.isBuiltin) await loadBareExportSurface(detail.spec);
  }

  for (const detail of esmLinkDetails) {
    const surf = await loadBareExportSurface(detail.spec);
    if (surf.kind === 'error') {
      C.push(`${detail.callerRel} (${surf.err})`);
      continue;
    }
    if (surf.kind === 'json') {
      if (detail.importType !== 'json' && detail.importType !== 'dynamic') {
        C.push(`${detail.callerRel} (missing type: "json" import attribute for '${detail.spec}')`);
        continue;
      }
      for (const imp of detail.importedNames) {
        if (imp !== 'default') {
          C.push(`${detail.callerRel} (ESM link error: JSON module '${detail.spec}' has no named export '${imp}')`);
        }
      }
    } else if (surf.kind === 'pkg') {
      if (detail.importType === 'json') {
        C.push(`${detail.callerRel} (invalid type: "json" import attribute for '${detail.spec}')`);
        continue;
      }
      for (const imp of detail.importedNames) {
        if (!surf.exports.has(imp)) {
          C.push(`${detail.callerRel} (ESM link error for '${detail.spec}': Named export '${imp}' not found)`);
        }
      }
    }
  }

  function resolveBackendGraphTarget(callerUrlHref, spec) {
    const local = resolveLocalEsmSpec(callerUrlHref, spec);
    if (local) {
      if (!local.absTarget) return { kind: 'opaque' };
      if (/\.json$/i.test(local.absTarget)) {
        return wt(local.absTarget) ? { kind: 'json', moduleId: local.urlHref } : { kind: 'opaque' };
      }
      if (!/\.(?:m?js)$/i.test(local.absTarget)) return { kind: 'opaque' };
      const parsed = backendEsmGraph.get(local.urlHref);
      return !parsed || !parsed.valid ? { kind: 'opaque' } : { kind: 'esm', moduleId: local.urlHref };
    }
    if (bareExportMap.has(spec)) {
      const surf = bareExportMap.get(spec);
      if (surf.kind === 'json' || surf.kind === 'pkg') return surf;
    }
    return { kind: 'opaque' };
  }

  for (const { relPath, moduleUrlHref, requiredImports } of backendEsmCheckList) {
    for (const imp of requiredImports) {
      const target = resolveBackendGraphTarget(moduleUrlHref, imp.spec);
      if (target.kind === 'json' && imp.importedName !== 'default') {
        C.push(`${relPath} (ESM link error: '${imp.spec}' does not provide export '${imp.importedName}')`);
      } else if (target.kind === 'esm') {
        const res = Pe(target.moduleId, imp.importedName, backendEsmGraph, resolveBackendGraphTarget);
        if (res.status === 'not_found' || res.status === 'ambiguous' || res.status === 'circular') {
          C.push(`${relPath} (ESM link error: '${imp.spec}' does not provide export '${imp.importedName}')`);
        } else if (res.status === 'found' && res.pkgSpec && res.pkgExport) {
          // Record indirect star-reexported bare & builtin bindings so isolated staging verifies them under Electron 40 too
          esmLinkDetails.push({
            callerRel: relPath,
            callerFile: ut(moduleUrlHref),
            spec: res.pkgSpec,
            importType: null,
            importedNames: [res.pkgExport],
            isBuiltin: isElectron40Builtin(res.pkgSpec),
          });
        }
      }
    }
  }

  const hasSyncTla = (urlHref, seen = new Set()) => {
    if (seen.has(urlHref)) return false;
    seen.add(urlHref);
    const mod = backendEsmGraph.get(urlHref);
    if (!mod || !mod.valid) return false;
    if (mod.hasTopLevelAwait) return true;
    for (const sp of mod.esmSpecs) {
      if (!sp.isStatic) continue;
      const loc = resolveLocalEsmSpec(urlHref, sp.spec);
      if (loc?.urlHref && hasSyncTla(loc.urlHref, seen)) return true;
    }
    return false;
  };
  for (const { callerRel, targetUrlHref } of cjsToEsmSyncImports) {
    if (hasSyncTla(targetUrlHref)) {
      C.push(`${callerRel} (ERR_REQUIRE_ASYNC_MODULE: cannot require() ES module with top-level await)`);
    }
  }

  function verifyRendererDist() {
  const bn = parseInt, ur = "http://www.w3.org/1999/xhtml", Ue = A.resolve(Mt, "dist"), $t = A.join(Ue, "index.html");
  if (G.existsSync($t)) {
    let Ze = function(t) {
      if (!t || typeof t != "object") return null;
      if (t.type === "Number") return {};
      if (t.type === Yn) return { P: 1 };
      if (t.type === P) {
        const l = W(t.name).toLowerCase();
        return l === "pi" || l === "e" || l === "infinity" || l === "-infinity" || l === "nan" ? {} : null;
      }
      if (t.type === bt) {
        const l = W(t.unit).toLowerCase();
        return v.has(l) ? { L: 1 } : y.has(l) ? { R: 1 } : T.has(l) ? { T: 1 } : Te.has(l) ? { A: 1 } : b.has(l) ? { F: 1 } : j.has(l) ? { X: 1 } : null;
      }
      if (t.type === Xn) return Q(t.children);
      if (t.type === _e) {
        const l = W(t.name).toLowerCase();
        if (l === "calc") return Q(t.children);
        const s = te(t.children ?? []);
        if (s.some((n) => n.length === 0)) return null;
        if (l === "min" || l === "max" || l === "hypot") {
          let n = null, f = null;
          for (const a of s) {
            const u = Q(a);
            if (!u) return null;
            const h = S(u);
            if (f !== null && f !== h) return null;
            n = u, f = h;
          }
          return n;
        }
        if (l === "clamp") {
          if (s.length !== 3) return null;
          let n = null, f = null;
          for (let a = 0; a < 3; a += 1) {
            const u = s[a];
            if ((a === 0 || a === 2) && u.length === 1 && u[0].type === P && W(u[0].name).toLowerCase() === "none") continue;
            const h = Q(u);
            if (!h) return null;
            const k = S(h);
            if (f !== null && f !== k) return null;
            n = h, f = k;
          }
          return n;
        }
        if (l === "abs" || l === "sign") {
          if (s.length !== 1) return null;
          const n = Q(s[0]);
          return n ? l === "sign" ? {} : n : null;
        }
        if (l === "sqrt" || l === "exp") return s.length !== 1 ? null : S(Q(s[0])) === "" ? {} : null;
        if (l === "pow") return s.length !== 2 ? null : S(Q(s[0])) === "" && S(Q(s[1])) === "" ? {} : null;
        if (l === "log") return s.length !== 1 && s.length !== 2 ? null : s.every((n) => S(Q(n)) === "") ? {} : null;
        if (l === "sin" || l === "cos" || l === "tan") {
          if (s.length !== 1) return null;
          const n = S(Q(s[0]));
          return n === "" || n === "A:1" ? {} : null;
        }
        if (l === "asin" || l === "acos" || l === "atan") return s.length !== 1 ? null : S(Q(s[0])) === "" ? {
          A: 1
        } : null;
        if (l === "atan2") {
          if (s.length !== 2) return null;
          const n = S(Q(s[0])), f = S(Q(s[1]));
          return n !== null && n === f ? { A: 1 } : null;
        }
        if (l === "mod" || l === "rem") {
          if (s.length !== 2) return null;
          const n = Q(s[0]), f = Q(s[1]);
          return n && f && S(n) === S(f) ? n : null;
        }
        if (l === "round") {
          let n = 0;
          s.length >= 2 && s[0].length === 1 && s[0][0].type === P && /^(?:nearest|up|down|to-zero)$/i.test(W(s[0][0].name)) && (n = 1);
          const f = s.slice(n);
          if (f.length !== 1 && f.length !== 2) return null;
          const a = Q(f[0]);
          if (!a) return null;
          if (f.length === 2) {
            const u = Q(f[1]);
            if (!u || S(a) !== S(u)) return null;
          } else if (S(a) !== "") return null;
          return a;
        }
      }
      return null;
    }, ft = function(t, l = ge(t).href) {
      if (Xe.has(l)) return Xe.get(l);
      Xe.set(l, true);
      const s = A.posix.join("dist", A.relative(Ue, t).split(A.sep).join("/"));
      let n;
      try {
        n = G.readFileSync(t, "utf8");
      } catch {
        return C.push(s), Xe.set(l, false), false;
      }
      const f = xe(n, "module", ce(t)), { valid: a, esmSpecs: u, requiredImports: h } = f;
      return Ct.set(l, f), a || (C.push(`${s} (JavaScript syntax error)`), Xe.set(l, false)), lt(u, new URL(l), s), a && xn(s, l, h), a;
    }, $n = function(t) {
      if (Ye.has(t)) return Ye.get(t);
      Ye.set(t, true);
      const l = A.posix.join("dist", A.relative(Ue, t).split(A.sep).join("/"));
      let s;
      try {
        s = G.readFileSync(t, "utf8");
      } catch {
        return C.push(l), Ye.set(t, false), false;
      }
      const { valid: n, esmSpecs: f } = xe(s, "classic", ce(t));
      return n || (C.push(`${l} (JavaScript syntax error)`), Ye.set(t, false)), lt(f, ge(t), l), n;
    };
    const e = G.readFileSync($t, "utf8"), o = er.parse(e, {
      scriptingEnabled: true
    }), r = (t) => String(t ?? "").replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, ""), p = (t, l) => {
      for (const s of t.attrs ?? []) if (!s.prefix && s.name === l) return s.value;
      return null;
    }, c = (t, l) => p(t, l) !== null, d = [], g = (t, l, s, n) => {
      const f = !!(t && t.tagName), a = !!(f && t.namespaceURI === ur);
      let u = l, h = s, k = n;
      a ? (t.__parentHtmlEl = l, t.__inHead = s || t.tagName === "head", t.__inMediaFallback = n, d.push(t), u = t, t.tagName === "head" && (h = true), (t.tagName === "video" || t.tagName === "audio" || t.tagName === "canvas") && (k = true)) : f && (u = null, h = false);
      for (const M of t?.childNodes ?? []) g(M, u, h, k);
    };
    g(o, null, false, false);
    const $ = ge($t), q = [], R = [];
    let E = false, N = $;
    const se = (t) => {
      for (const l of q) {
        if (l.length === 0 || l.includes("'none'")) return false;
        let s = false;
        for (const n of l) {
          if (n === "*") {
            s = true;
            break;
          }
          if (n === "'self'" && t.protocol === "file:") {
            s = true;
            break;
          }
          if (/^[a-z][a-z0-9+.-]*:$/.test(n) && t.protocol.toLowerCase() === n) {
            s = true;
            break;
          }
        }
        if (!s) return false;
      }
      return true;
    }, ke = (t, l) => {
      const s = c(t, "nonce") ? p(t, "nonce") : "";
      for (const n of R) {
        const f = n.map((h) => h.toLowerCase());
        if (f.length === 0 || f.includes("'none'")) return false;
        let a = false, u = false;
        for (const h of n) {
          if (h.toLowerCase() === "'strict-dynamic'") {
            u = true;
            continue;
          }
          const M = /^'nonce-([^']+)'$/i.exec(h);
          if (M) {
            u = true, s && s === M[1] && (a = true);
            continue;
          }
          const H = /^'(sha256|sha384|sha512)-([^']+)'$/i.exec(h);
          if (H) {
            u = true;
            const F = H[1].toLowerCase();
            Vn.createHash(F).update(l, "utf8").digest("base64") === H[2] && (a = true);
          }
        }
        if (!a && !(!u && f.includes("'unsafe-inline'"))) return false;
      }
      return true;
    }, ye = () => N, Fe = (t) => t === 0 || t > 1114111 || t >= 55296 && t <= 57343 ? "\uFFFD" : String.fromCodePoint(t), W = (t) => {
      const l = String(t ?? "");
      if (!l.includes("\\")) return l;
      let s = "", n = 0;
      const f = l.length;
      for (; n < f; ) {
        if (l[n] !== "\\") {
          s += l[n], n += 1;
          continue;
        }
        if (n + 1 >= f) {
          s += "\uFFFD";
          break;
        }
        const a = l[n + 1];
        if (a === `
` || a === "\r" || a === "\f") {
          s += l[n], n += 1;
          continue;
        }
        const u = /^[0-9a-fA-F]{1,6}/.exec(l.slice(n + 1, n + 7));
        if (u) {
          const h = bn(u[0], 16);
          s += Fe(h), n += 1 + u[0].length, l[n] === "\r" && l[n + 1] === `
` ? n += 2 : n < f && /[\t\n\f\r ]/.test(l[n]) && (n += 1);
          continue;
        }
        s += a, n += 2;
      }
      return s;
    }, z = (t, l = false) => {
      const s = String(t ?? "");
      let n = "", f = 0;
      const a = s.length;
      for (; f < a; ) {
        const u = s[f];
        if (u === '"' || u === "'") {
          const h = u;
          for (n += u, f += 1; f < a; ) {
            if (s[f] === "\\" && f + 1 < a) {
              n += s[f] + s[f + 1], f += 2;
              continue;
            }
            if (n += s[f], s[f] === h) {
              f += 1;
              break;
            }
            f += 1;
          }
          continue;
        }
        if (u === "/" && s[f + 1] === "*") {
          const h = s.indexOf("*/", f + 2);
          f = h >= 0 ? h + 2 : a, n += " ";
          continue;
        }
        if (u === "\\") {
          if (f + 1 >= a) {
            n += "\uFFFD";
            break;
          }
          const h = s[f + 1];
          if (h === `
` || h === "\r" || h === "\f") {
            n += u, f += 1;
            continue;
          }
          const k = /^[0-9a-fA-F]{1,6}/.exec(s.slice(f + 1, f + 7));
          if (k) {
            const M = bn(k[0], 16), H = Fe(M);
            l ? /^[a-zA-Z_\u0080-\u{10ffff}]$/u.test(H) || /^[0-9-]$/.test(H) && /[a-zA-Z0-9_]$/.test(n) ? n += H : M <= 31 || M === 127 || /^[0-9-]$/.test(H) ? n += "\\" + k[0] + " " : n += "\\" + H : n += H, f += 1 + k[0].length, s[f] === "\r" && s[f + 1] === `
` ? f += 2 : f < a && /[\t\n\f\r ]/.test(s[f]) && (f += 1);
            continue;
          }
          l && !/[a-zA-Z0-9_-]/.test(h) ? n += "\\" + h : n += h, f += 2;
          continue;
        }
        n += u, f += 1;
      }
      return n;
    }, x = /* @__PURE__ */ new Set(["only", "not", "and", "or", "layer"]), he = "length", i = "integer", L = Z("0 1"), m = Z("no-preference reduce"), B = Z("standard high"), J = Z("none coarse fine"), _ = Z("none hover"), w = /* @__PURE__ */ new Map([["width", he], ["height", he], ["device-width", he], ["device-height", he], ["aspect-ratio", "ratio"], ["device-aspect-ratio", "ratio"], ["resolution", "resolution"], ["device-pixel-ratio", "number"], ["-webkit-device-pixel-ratio", "number"], ["color", i], ["color-index", i], ["monochrome", i], ["horizontal-viewport-segments", i], ["vertical-viewport-segments", i], ["grid", L], ["-webkit-transform-3d", L], ["transform-3d", L], ["orientation", Z("portrait landscape")], ["scan", Z("interlace progressive")], ["update", Z("none slow fast")], ["overflow-block", Z("none scroll optional-paged paged")], ["overflow-inline", Z("none scroll")], ["color-gamut", Z("srgb p3 rec2020")], ["dynamic-range", B], ["video-dynamic-range", B], ["pointer", J], ["any-pointer", J], ["hover", _], ["any-hover", _], ["prefers-color-scheme", Z("light dark")], ["prefers-contrast", Z("no-preference more less custom")], ["prefers-reduced-motion", m], ["prefers-reduced-transparency", m], ["prefers-reduced-data", m], ["forced-colors", Z("none active")], ["inverted-colors", Z("none inverted")], ["scripting", Z("none initial-only enabled")], ["display-mode", Z("fullscreen standalone minimal-ui browser window-controls-overlay picture-in-picture")], ["nav-controls", Z("none back")]]), v = Z("px em rem ex rex cap rcap ch rch ic ric lh rlh vw vh vi vb vmin vmax svw svh svi svb svmin svmax lvw lvh lvi lvb lvmin lvmax dvw dvh dvi dvb dvmin dvmax cqw cqh cqi cqb cqmin cqmax cm mm q in pt pc"), y = /* @__PURE__ */ new Set(["dpi", "dpcm", "dppx", "x"]), T = /* @__PURE__ */ new Set(["s", "ms"]), Te = /* @__PURE__ */ new Set(["deg", "grad", "rad", "turn"]), b = /* @__PURE__ */ new Set(["hz", "khz"]), j = /* @__PURE__ */ new Set(["fr"]), S = (t) => {
      if (!t) return null;
      const l = [];
      for (const s of ["L", "R", "T", "A", "F", "X", "P"]) {
        const n = t[s] || 0;
        n !== 0 && l.push(`${s}:${n}`);
      }
      return l.join(",");
    }, U = (t, l, s) => {
      const n = {};
      for (const f of ["L", "R", "T", "A", "F", "X", "P"]) n[f] = (t[f] || 0) + s * (l[f] || 0);
      return n;
    }, te = (t) => {
      const l = [[]];
      for (const s of t) s.type === De && r(s.value) === "," ? l.push([]) : s.type !== gt && l[l.length - 1].push(s);
      return l;
    }, Q = (t) => {
      const l = (t ?? []).filter((a) => a && a.type !== gt);
      if (l.length === 0) return null;
      const s = [[]];
      for (let a = 0; a < l.length; a += 1) {
        const u = l[a];
        if (u.type === De && (r(u.value) === "+" || r(u.value) === "-")) {
          if (s[s.length - 1].length === 0) return null;
          s.push([]);
        } else s[s.length - 1].push(u);
      }
      let n = null, f = null;
      for (const a of s) {
        if (a.length === 0) return null;
        let u = Ze(a[0]);
        if (!u) return null;
        for (let k = 1; k < a.length; k += 2) {
          const M = a[k], H = a[k + 1];
          if (!M || !H || M.type !== De) return null;
          const F = r(M.value), O = Ze(H);
          if (!O) return null;
          if (F === "*") u = U(u, O, 1);
          else if (F === "/") u = U(u, O, -1);
          else return null;
        }
        const h = S(u);
        if (f === null) n = u, f = h;
        else if (f !== h) return null;
      }
      return n;
    }, X = (t) => {
      try {
        const l = re.toPlainObject(re.parse(t, { context: "value" }));
        return S(Q(l?.children));
      } catch {
        return null;
      }
    }, Y = (t, l, s) => {
      if (!l || typeof l != "object") return false;
      const n = l.loc ? r(s.slice(l.loc.start.offset, l.loc.end.offset)) : "";
      if (!n) return false;
      if (t === "length") return re.lexer.matchType("length", n).error !== null ? false : l.type === "Number" ? Number(l.value) === 0 : l.type === bt ? v.has(W(l.unit).toLowerCase()) : X(n) === "L:1";
      if (t === "resolution") return re.lexer.matchType("resolution", n).error !== null ? false : l.type === bt ? Number(l.value) >= 0 && y.has(W(l.unit).toLowerCase()) : X(n) === "R:1";
      if (t === "number") return re.lexer.matchType("number", n).error !== null ? false : l.type === "Number" ? Number(l.value) >= 0 : X(n) === "";
      if (t === "integer") return re.lexer.matchType("integer", n).error !== null ? false : l.type === "Number" ? /^[+-]?\d+$/.test(String(l.value)) && Number(l.value) >= 0 : X(n) === "";
      if (t === "ratio") return !(/%/.test(n) || re.lexer.matchType("ratio", n).error !== null);
      if (t instanceof Set) {
        if (l.type === P) return t.has(W(l.name).toLowerCase());
        if (l.type === "Number") return t.has(String(l.value));
      }
      return false;
    }, pe = (t) => t === "true" ? "false" : t === "false" ? "true" : "unknown", V = (t, l) => t === "false" || l === "false" ? "false" : t === "true" && l === "true" ? "true" : "unknown", ie = (t, l) => t === "true" || l === "true" ? "true" : t === "false" && l === "false" ? "false" : "unknown", we = (t) => {
      const l = /* @__PURE__ */ new Set();
      for (const s of t) l.add(pe(s));
      return l;
    }, qe = (t, l, s) => {
      const n = /* @__PURE__ */ new Set();
      for (const f of t) for (const a of l) n.add(s(f, a));
      return n;
    }, it = (t, l, s) => {
      if (!t || typeof t != "object" || t.type === "Raw") return null;
      if (t.type === Pt) {
        if (t.function === null && Array.isArray(t.children) && t.children.length === 1 && t.children[0]?.type === "Raw") {
          const n = r(t.children[0].value ?? "");
          if (n.includes("=") && !/[<>]/.test(n)) {
            const f = n.split("=");
            if (f.length === 2 && r(f[0]) && r(f[1])) {
              const a = `(${r(f[0])} <= ${r(f[1])})`;
              try {
                const h = re.toPlainObject(re.parse(a, { context: "mediaQuery", positions: true }))?.condition?.children?.[0];
                if (h?.type === Yt) return it(h, false, a);
              } catch {
                return null;
              }
            }
            return null;
          }
          return /^[a-zA-Z_-][a-zA-Z0-9_-]*\s*:\s*$/.test(n) ? null : /^[a-zA-Z_-][a-zA-Z0-9_-]*(?:[\t\n\f\r :]|$)/.test(n) && !/[<>]/.test(n) ? /* @__PURE__ */ new Set(["unknown"]) : null;
        }
        return typeof t.function == "string" && t.function.length > 0 ? /* @__PURE__ */ new Set(["unknown"]) : null;
      }
      if (t.type === Kt) {
        const n = t.children ?? [];
        if (n.length === 2 && n[0]?.type === P && W(n[0].name).toLowerCase() === "not") {
          const u = it(n[1], true, s);
          return u ? we(u) : null;
        }
        if (n.length < 1 || n.length % 2 !== 1) return null;
        let f = null, a = null;
        for (let u = 0; u < n.length; u += 1) if (u % 2 === 0) {
          const h = it(n[u], true, s);
          if (!h) return null;
          a = a === null ? h : qe(a, h, f === "or" ? ie : V);
        } else {
          if (n[u]?.type !== P) return null;
          const h = W(n[u].name).toLowerCase();
          if (h !== "and" && h !== "or" || h === "or" && !l || f !== null && f !== h) return null;
          f = h;
        }
        return a;
      }
      if (t.type === Kn) {
        const n = W(t.name).toLowerCase();
        if (t.value === null) return /^(?:-webkit-)?(?:min|max)-/.test(n) ? /* @__PURE__ */ new Set(["unknown"]) : w.has(n) ? /* @__PURE__ */ new Set(["true", "false"]) : /* @__PURE__ */ new Set(["unknown"]);
        if (t.value.type === "Raw" && r(t.value.value ?? "") === "") return null;
        let f = n, a = false;
        f.startsWith("-webkit-min-") || f.startsWith("-webkit-max-") ? (f = "-webkit-" + f.slice(12), a = true) : (f.startsWith("min-") || f.startsWith("max-")) && (f = f.slice(4), a = true);
        const u = w.get(f);
        return !u || a && u instanceof Set ? /* @__PURE__ */ new Set(["unknown"]) : Y(u, t.value, s) ? /* @__PURE__ */ new Set(["true", "false"]) : /* @__PURE__ */ new Set(["unknown"]);
      }
      if (t.type === Yt) {
        if (t.right === null) {
          const k = t.left?.type === P, M = t.middle?.type === P;
          if (k === M) return null;
          const H = k ? t.left : t.middle, F = k ? t.middle : t.left, O = w.get(W(H.name).toLowerCase());
          return !O || O instanceof Set ? /* @__PURE__ */ new Set(["unknown"]) : Y(O, F, s) ? /* @__PURE__ */ new Set(["true", "false"]) : /* @__PURE__ */ new Set(["unknown"]);
        }
        if (t.middle?.type !== P || t.left?.type === P || t.right?.type === P) return null;
        const n = t.leftComparison, f = t.rightComparison;
        if (!((n === "<" || n === "<=") && (f === "<" || f === "<=")) && !((n === ">" || n === ">=") && (f === ">" || f === ">="))) return null;
        const h = w.get(W(t.middle.name).toLowerCase());
        return !h || h instanceof Set ? /* @__PURE__ */ new Set(["unknown"]) : Y(h, t.left, s) && Y(h, t.right, s) ? /* @__PURE__ */ new Set(["true", "false"]) : /* @__PURE__ */ new Set(["unknown"]);
      }
      return null;
    }, pr = (t) => {
      const l = r(z(t, false));
      if (l === "" || re.lexer.matchType("media-query", l).error !== null) return "never";
      let s;
      try {
        s = re.toPlainObject(re.parse(l, { context: "mediaQuery", positions: true }));
      } catch {
        return "never";
      }
      if (!s || s.type !== "MediaQuery") return "never";
      const n = s.modifier ? W(s.modifier).toLowerCase() : "", f = s.mediaType ? W(s.mediaType).toLowerCase() : null;
      if (f !== null && x.has(f)) return "never";
      const a = s.condition !== null ? it(s.condition, f === null, l) : /* @__PURE__ */ new Set(["true"]);
      if (!a) return "never";
      let h = qe(f === null || f === "all" || f === "screen" ? /* @__PURE__ */ new Set(["true"]) : /* @__PURE__ */ new Set(["false"]), a, V);
      return n === "not" && (h = we(h)), h.has("true") ? h.size === 1 ? "always" : "conditional" : "never";
    }, ze = (t) => {
      if (t == null) return "always";
      const l = r(z(String(t), false));
      if (l === "") return "always";
      const s = [];
      let n = "", f = 0;
      for (let u = 0; u < l.length; u += 1) {
        const h = l[u];
        if (h === '"' || h === "'") {
          const k = h;
          for (n += h, u += 1; u < l.length; ) {
            if (l[u] === "\\" && u + 1 < l.length) {
              n += l[u] + l[u + 1], u += 2;
              continue;
            }
            if (n += l[u], l[u] === k) break;
            u += 1;
          }
          continue;
        }
        if (h === "(") f += 1;
        else if (h === ")") f -= 1;
        else if (h === "," && f === 0) {
          s.push(n), n = "";
          continue;
        }
        n += h;
      }
      s.push(n);
      let a = false;
      for (const u of s) {
        const h = pr(u);
        if (h === "always") return "always";
        h === "conditional" && (a = true);
      }
      return a ? "conditional" : "never";
    }, ar = Z("active after any-link autofill backdrop before checked default defined dir disabled empty enabled file-selector-button first-child first-letter first-line first-of-type focus focus-visible focus-within fullscreen future grammar-error has host host-context hover in-range indeterminate invalid is lang last-child last-of-type link marker modal not nth-child nth-last-child nth-last-of-type nth-of-type only-child only-of-type open optional out-of-range part past paused picture-in-picture placeholder placeholder-shown playing popover-open read-only read-write required root scope selection slotted spelling-error state target target-text user-invalid user-valid valid visited where"), dr = /* @__PURE__ */ new Set(["woff2", "woff", "truetype", "opentype", "collection"]), mr = /* @__PURE__ */ new Set(["color-colrv0", "color-colrv1", "color-sbix", "color-cbdt", "features-opentype", "features-aat", "variations", "palettes"]), Tt = (t) => {
      if (!t || typeof t != "object" || t.type === "Raw") return false;
      if (t.type === Wn || t.type === Nn) {
        const l = W(t.name).toLowerCase();
        if (!l.startsWith("-webkit-") && !ar.has(l)) return false;
      }
      for (const l of Object.keys(t)) {
        if (l === "loc") continue;
        const s = t[l];
        if (Array.isArray(s)) {
          for (const n of s) if (n && typeof n == "object" && !Tt(n)) return false;
        } else if (s && typeof s == "object" && !Tt(s)) return false;
      }
      return true;
    }, yr = (t) => {
      let l = false, s = false;
      const n = (f) => {
        if (!(!f || typeof f != "object" || s)) {
          if (f.type === _e) {
            const a = W(f.name).toLowerCase();
            if (a === "var") {
              l = true;
              const u = f.children ?? [];
              if (u.length === 0 || u[0]?.type !== P || !W(u[0].name).startsWith("--") || W(u[0].name).length < 3 || u.length >= 2 && (u[1]?.type !== De || u[1]?.value !== ",")) {
                s = true;
                return;
              }
            } else if (a === "env") {
              l = true;
              const u = f.children ?? [];
              if (u.length === 0 || u[0]?.type !== P) {
                s = true;
                return;
              }
            }
          }
          if (Array.isArray(f.children)) for (const a of f.children) n(a);
        }
      };
      return n(t), { sawVar: l, invalidVar: s };
    }, Qe = (t, l) => {
      if (!t || typeof t != "object") return null;
      if (t.type === Ln) return Qe(t.declaration, l);
      if (t.type === Qn) {
        const s = W(t.property);
        if (!s || !t.value) return false;
        if (s.startsWith("--") && s.length >= 3) return true;
        if (!t.value.loc) return false;
        const n = l.slice(t.value.loc.start.offset, t.value.loc.end.offset), f = r(z(n, false));
        if (!f) return false;
        const a = s.toLowerCase();
        if (!re.lexer.properties[a]) return false;
        const u = yr(t.value);
        return u.invalidVar ? false : u.sawVar ? true : re.lexer.matchProperty(a, f).error === null;
      }
      if (t.type === Bn) {
        if (W(t.feature).toLowerCase() === "selector" && t.value?.loc) {
          const n = l.slice(t.value.loc.start.offset, t.value.loc.end.offset), f = r(z(n, true));
          return !f || re.lexer.matchType("complex-real-selector-list", f).error !== null ? false : Tt(t.value);
        }
        return false;
      }
      if (t.type === Kt) {
        const s = t.children ?? [];
        if (s.length === 2 && s[0]?.type === P && W(s[0].name).toLowerCase() === "not") {
          const a = Qe(s[1], l);
          return a === null ? null : !a;
        }
        if (s.length < 1 || s.length % 2 !== 1) return null;
        let n = null;
        const f = [];
        for (let a = 0; a < s.length; a += 1) if (a % 2 === 0) {
          const u = Qe(s[a], l);
          if (u === null) return null;
          f.push(u);
        } else {
          if (s[a]?.type !== P) return null;
          const u = W(s[a].name).toLowerCase();
          if (u !== "and" && u !== "or" || n !== null && n !== u) return null;
          n = u;
        }
        return n === "or" ? f.some(Boolean) : f.every(Boolean);
      }
      if (t.type === Pt) {
        if (typeof t.function == "string") {
          const s = W(t.function).toLowerCase(), n = (t.children ?? []).filter((f) => f && f.type !== gt);
          if (n.length === 1 && n[0].type === P) {
            const f = W(n[0].name).toLowerCase();
            if (s === "font-format") return dr.has(f);
            if (s === "font-tech") return mr.has(f);
          }
        }
        return false;
      }
      return null;
    }, qt = (t, l) => {
      if (typeof t != "string") return null;
      const s = r(t);
      if (!s || s.startsWith("#") || /^(?:https?:|data:|blob:|mailto:|javascript:|about:)/i.test(s)) return null;
      if (s.startsWith("//")) return {
        invalid: s
      };
      let n;
      try {
        n = new URL(s, l);
      } catch {
        return { invalid: s };
      }
      if (n.protocol !== "file:" || n.pathname.endsWith("/")) return { invalid: s };
      let f;
      try {
        f = A.resolve(ut(n));
      } catch {
        return { invalid: s };
      }
      return f.startsWith(Ue + A.sep) ? { absTarget: f, urlHref: n.href, relPath: A.posix.join("dist", A.relative(Ue, f).split(A.sep).join("/")) } : { invalid: s };
    }, vn = (t) => {
      if (typeof t != "string") return [];
      const l = [];
      let s = 0;
      const n = t.length;
      for (; s < n; ) {
        for (; s < n && /[\t\n\f\r ,]/.test(t[s]); ) s += 1;
        if (s >= n) break;
        const f = s;
        for (; s < n && !/[\t\n\f\r ]/.test(t[s]); ) s += 1;
        let a = t.slice(f, s);
        const u = [], h = a.replace(/,+$/, "");
        if (h.length !== a.length) a = h;
        else {
          let O = "", I = false;
          for (; s < n; ) {
            const D = t[s];
            if (!I && D === ",") {
              s += 1, O && u.push(O), O = "";
              break;
            }
            if (!I && /[\t\n\f\r ]/.test(D)) {
              O && (u.push(O), O = ""), s += 1;
              continue;
            }
            D === "(" ? I = true : D === ")" && I && (I = false), O += D, s += 1;
          }
          O && u.push(O);
        }
        if (!a) continue;
        let k = null, M = null, H = null, F = false;
        for (const O of u) if (/^[+-]?\d+w$/.test(O)) {
          const I = Number(O.slice(0, -1));
          k !== null || M !== null || !Number.isInteger(I) || I <= 0 || O.startsWith("+") ? F = true : k = I;
        } else if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?x$/.test(O)) {
          const I = Number(O.slice(0, -1));
          k !== null || M !== null || H !== null || !Number.isFinite(I) || I < 0 || O.startsWith("+") ? F = true : M = I;
        } else if (/^[+-]?\d+h$/.test(O)) {
          const I = Number(O.slice(0, -1));
          H !== null || M !== null || !Number.isInteger(I) || I <= 0 || O.startsWith("+") ? F = true : H = I;
        } else F = true;
        H !== null && k === null && (F = true), !F && l.push({ url: a, hasW: k !== null, density: k === null ? M ?? 1 : null });
      }
      return l;
    }, kn = (t, l) => {
      const s = t !== null ? vn(t) : [], n = s.map((a) => a.url);
      return !s.some((a) => a.hasW || a.density === 1) && l !== null && n.push(l), n;
    }, ne = (t, l, s) => {
      const n = qt(t, s);
      return n ? "invalid" in n ? (C.push(`dist/index.html (invalid ${l}: ${n.invalid})`), null) : (We(n.relPath), n) : null;
    }, wn = /* @__PURE__ */ new Set(), At = (t, l, s = false) => {
      const n = z(t, true);
      let f;
      try {
        f = re.toPlainObject(re.parse(n, { context: s ? "declarationList" : "stylesheet", positions: true, parseCustomProperty: true }));
      } catch {
        return;
      }
      const a = (u) => {
        if (!(!u || typeof u != "object")) {
          if (u.type === "Atrule") {
            const h = W(u.name).toLowerCase();
            if (h === "import") {
              if (u.block !== null || !u.prelude?.loc) return;
              const k = u.prelude.children ?? [];
              if (k.length === 0) return;
              const M = k[0];
              let H = null;
              if ((M.type === "String" || M.type === "Url") && typeof M.value == "string") H = M.value;
              else if (M.type === _e && W(M.name).toLowerCase() === "url" && M.children?.[0]?.type === "String" && typeof M.children[0].value == "string") H = M.children[0].value;
              else return;
              let F = 1;
              if (k[F]?.type === P && W(k[F].name).toLowerCase() === "layer") F += 1;
              else if (k[F]?.type === _e && W(k[F].name).toLowerCase() === "layer") {
                if ((k[F].children ?? []).length === 0) return;
                F += 1;
              }
              if (k[F]?.type === _e && W(k[F].name).toLowerCase() === "supports") {
                const He = k[F].children ?? [];
                if (He.length !== 1 || Qe(He[0], n) !== true) return;
                F += 1;
              }
              const O = k[F - 1], I = O?.loc ? n.slice(O.loc.end.offset, u.prelude.loc.end.offset) : "";
              if (ze(I) === "never") return;
              const D = ne(H, "css @import", l);
              D && /\.css$/i.test(D.absTarget) && jn(D.absTarget);
              return;
            }
            if (h === "media") {
              if (!u.block) return;
              const k = u.prelude?.loc ? n.slice(u.prelude.loc.start.offset, u.prelude.loc.end.offset) : "";
              ze(k) !== "never" && a(u.block);
              return;
            }
            if (h === "supports") {
              if (!u.block || !u.prelude) return;
              const k = u.prelude.children ?? [];
              k.length === 1 && Qe(k[0], n) === true && a(u.block);
              return;
            }
            u.block && a(u.block);
            return;
          }
          if (u.type === "Url") {
            typeof u.value == "string" && ne(u.value, "css url()", l);
            return;
          }
          if (u.type === _e) {
            const h = W(u.name).toLowerCase();
            if (h === "url") {
              const k = u.children?.[0];
              if (k?.type === "String" && typeof k.value == "string") ne(k.value, "css url()", l);
              else if (k?.loc) {
                const M = r(W(n.slice(k.loc.start.offset, u.loc ? u.loc.end.offset - 1 : k.loc.end.offset)));
                M && ne(M, "css url()", l);
              }
              return;
            }
            if (h === "image-set" || h === "-webkit-image-set") {
              for (const k of u.children ?? []) if (!(!k || typeof k != "object")) if (k.type === "String" && typeof k.value == "string") ne(k.value, "css image-set()", l);
              else {
                if (k.type === _e && W(k.name).toLowerCase() === "type") continue;
                a(k);
              }
              return;
            }
          }
          if (Array.isArray(u.children)) for (const h of u.children) a(h);
          u.block && typeof u.block == "object" && a(u.block), u.value && typeof u.value == "object" && a(u.value);
        }
      };
      a(f);
    }, jn = (t) => {
      if (wn.has(t)) return;
      wn.add(t);
      let l;
      try {
        l = G.readFileSync(t, "utf8");
      } catch {
        return;
      }
      At(l, ge(t), false);
    }, Xe = /* @__PURE__ */ new Map(), Ct = /* @__PURE__ */ new Map(), Ye = /* @__PURE__ */ new Map(), _n = (t, l) => {
      if (!l || !/^(?:\.\.?\/|\/|file:)/i.test(l)) return {
        kind: "opaque"
      };
      const s = t instanceof URL ? t : new URL(t), n = qt(l, s);
      if (!n || "invalid" in n) return { kind: "opaque" };
      if (/\.json$/i.test(n.absTarget)) return wt(n.absTarget) ? {
        kind: "json",
        moduleId: n.urlHref
      } : { kind: "opaque" };
      if (!/\.(?:m?js)$/i.test(n.absTarget)) return { kind: "opaque" };
      const f = Ct.get(n.urlHref);
      return !f || !f.valid ? { kind: "opaque" } : {
        kind: "esm",
        moduleId: n.urlHref
      };
    }, Sn = [], xn = (t, l, s) => {
      Sn.push({ ownerLabel: t, baseUrlOrHref: l, requiredImports: s });
    }, hr = () => {
      for (const { ownerLabel: t, baseUrlOrHref: l, requiredImports: s } of Sn) for (const n of s) {
        const f = _n(l, n.spec);
        if (f.kind === "json" && n.importedName !== "default") C.push(`${t} (ESM link error: '${n.spec}' does not provide export '${n.importedName}')`);
        else if (f.kind === "esm") {
          const a = Pe(f.moduleId, n.importedName, Ct, _n);
          (a.status === "not_found" || a.status === "ambiguous" || a.status === "circular") && C.push(`${t} (ESM link error: '${n.spec}' does not provide export '${n.importedName}')`);
        }
      }
    }, lt = (t, l, s = "dist/index.html") => {
      let n = 0;
      for (const f of t) {
        const a = typeof f == "string" ? { spec: f, importType: null, badAttr: false } : f, u = a?.spec;
        if (!u) continue;
        if (!/^(?:\.\.?\/|\/|file:|data:)/i.test(u)) {
          C.push(`${s} (unresolved bare specifier in renderer module: '${u}')`);
          continue;
        }
        if (u.startsWith("data:")) continue;
        const h = ne(u, "esm import", l);
        if (h) {
          if (a.badAttr) {
            C.push(`${s} (unsupported import attribute for '${u}')`);
            continue;
          }
          if (/\.json$/i.test(h.absTarget)) a.importType !== "json" && a.importType !== "dynamic" ? C.push(`${s} (missing type: "json" import attribute for '${u}')`) : jt(h.relPath) && (n += 1);
          else {
            if (a.importType === "json") {
              C.push(`${s} (invalid type: "json" import attribute for '${u}')`);
              continue;
            }
            /\.(?:m?js)$/i.test(h.absTarget) ? ft(h.absTarget, h.urlHref) && (n += 1) : /\.cjs$/i.test(h.absTarget) ? ee(h.relPath, "cjs") && (n += 1) : C.push(`${s} (unsupported ESM file extension: '${u}')`);
          }
        }
      }
      return n;
    }, gr = Z("application/ecmascript application/javascript application/x-ecmascript application/x-javascript text/ecmascript text/javascript text/javascript1.0 text/javascript1.1 text/javascript1.2 text/javascript1.3 text/javascript1.4 text/javascript1.5 text/jscript text/livescript text/x-ecmascript text/x-javascript"), br = Z("stylesheet modulepreload preload prefetch icon apple-touch-icon apple-touch-startup-image manifest mask-icon"), vr = /* @__PURE__ */ new Set(["", ..."image/png image/jpeg image/jpg image/gif image/webp image/avif image/svg+xml image/apng image/bmp image/x-icon image/vnd.microsoft.icon".split(" ")]);
    for (const t of d) t.__parentHtmlEl && (t.__parentHtmlEl.__htmlChildren || (t.__parentHtmlEl.__htmlChildren = []), t.__parentHtmlEl.__htmlChildren.push(t));
    let ct = 0;
    for (const t of d) {
      const l = t.tagName;
      if (!t.__inMediaFallback && c(t, "style") && At(p(t, "style"), ye(), true), l === "style" && !t.__inMediaFallback) {
        const n = c(t, "type") ? r(p(t, "type")).toLowerCase() : "";
        if ((n === "" || n === "text/css") && ze(c(t, "media") ? p(t, "media") : null) !== "never") {
          const f = (t.childNodes ?? []).map((a) => a.value ?? "").join("");
          f && At(f, ye(), false);
        }
        continue;
      }
      if (l === "meta" && t.__inHead && !t.__inMediaFallback) {
        if (r(p(t, "http-equiv")).toLowerCase() === "content-security-policy") {
          const f = p(t, "content");
          if (f !== null) for (const a of f.split(",")) {
            let u = false;
            const h = /* @__PURE__ */ new Map();
            for (const M of a.split(";")) {
              const H = r(M).split(/[\t\n\f\r ]+/).filter(Boolean);
              if (H.length === 0) continue;
              const F = H[0].toLowerCase();
              h.has(F) || h.set(F, H.slice(1)), !u && F === "base-uri" && (u = true, q.push(H.slice(1).map((O) => O.toLowerCase())));
            }
            const k = h.get("script-src-elem") ?? h.get("script-src") ?? h.get("default-src");
            k !== void 0 && R.push(k);
          }
        }
        continue;
      }
      if (l === "base" && !t.__inMediaFallback) {
        if (!E && c(t, "href")) {
          E = true;
          const n = r(p(t, "href"));
          try {
            const f = new URL(n, $);
            se(f) && (N = f);
          } catch {
          }
        }
        continue;
      }
      const s = ye();
      if (l === "script") {
        const n = c(t, "type"), f = p(t, "type"), a = c(t, "language"), u = p(t, "language");
        let h;
        n && f === "" || !n && a && u === "" || !n && !a ? h = "text/javascript" : n ? h = r(f) : h = `text/${u}`;
        const k = h.toLowerCase();
        let M = null;
        if (k === "module") M = "module";
        else if (gr.has(k)) M = "classic";
        else continue;
        if (M === "classic" && c(t, "nomodule")) continue;
        if (M === "classic" && c(t, "event") && c(t, "for")) {
          const I = r(p(t, "for")).toLowerCase(), D = r(p(t, "event")).toLowerCase();
          if (I !== "window" || D !== "onload" && D !== "onload()") continue;
        }
        if (!c(t, "src")) {
          const I = (t.childNodes ?? []).map((D) => D.value ?? "").join("");
          if (r(I).length === 0 || !ke(t, I)) continue;
          if (M === "module") {
            const { valid: D, esmSpecs: He, requiredImports: Et } = xe(I, "module");
            D || C.push("dist/index.html (inline module script syntax error)");
            const kr = lt(He, s);
            D && xn("dist/index.html (inline module)", s, Et), D && kr > 0 && (ct += 1);
          } else {
            const { valid: D, esmSpecs: He } = xe(I, "classic");
            D || C.push("dist/index.html (inline classic script syntax error)");
            const Et = lt(He, s);
            D && Et > 0 && (ct += 1);
          }
          continue;
        }
        const H = p(t, "src");
        if (r(H).length === 0) {
          C.push("dist/index.html (empty executable script src)");
          continue;
        }
        const F = qt(H, s);
        if (!F) continue;
        if ("invalid" in F) {
          C.push(`dist/index.html (invalid script src: ${F.invalid})`);
          continue;
        }
        const O = We(F.relPath);
        /\.(?:m?js)$/i.test(F.absTarget) ? O && (ct += 1, M === "module" ? ft(F.absTarget, F.urlHref) : $n(F.absTarget)) : C.push(`dist/index.html (non-JavaScript executable script src: ${F.relPath})`);
        continue;
      }
      if (l === "link") {
        if (t.__inMediaFallback) continue;
        const n = r(p(t, "rel")).toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);
        if (!n.some((k) => br.has(k))) continue;
        if (n.includes("stylesheet") && n.every((k) => k === "stylesheet" || k === "alternate")) {
          if (c(t, "disabled")) continue;
          if (c(t, "type")) {
            const k = r(p(t, "type")).split(";", 1)[0].trim().toLowerCase();
            if (k !== "" && k !== "text/css") continue;
          }
        }
        if (ze(c(t, "media") ? p(t, "media") : null) === "never") continue;
        const u = r(p(t, "as")).toLowerCase();
        if (n.includes("preload") && u === "image") {
          const k = kn(c(t, "imagesrcset") ? p(t, "imagesrcset") : null, c(t, "href") ? p(t, "href") : null);
          for (const M of k) ne(M, "link preload image", s);
        } else if (c(t, "href")) {
          const k = ne(p(t, "href"), "link href", s);
          k && (n.includes("stylesheet") && /\.css$/i.test(k.absTarget) && jn(k.absTarget), n.includes("modulepreload") && /\.(?:m?js)$/i.test(k.absTarget) ? ft(k.absTarget, k.urlHref) : (n.includes("preload") || n.includes("prefetch")) && u === "script" && /\.(?:m?js|cjs)$/i.test(k.absTarget) && (r(p(t, "type")).toLowerCase() === "module" ? ft(k.absTarget, k.urlHref) : $n(k.absTarget)));
        }
      } else if (l === "source") {
        const n = t.__parentHtmlEl, f = n?.tagName ?? "";
        if (!n || n.__inMediaFallback) continue;
        if ((f === "video" || f === "audio") && !c(n, "src")) {
          if (ze(c(t, "media") ? p(t, "media") : null) === "never") continue;
          c(t, "src") && ne(p(t, "src"), `${f} source src`, s);
        }
      } else if (l === "track") {
        const n = t.__parentHtmlEl, f = n?.tagName ?? "";
        if (!n || n.__inMediaFallback) continue;
        (f === "video" || f === "audio") && c(t, "src") && ne(p(t, "src"), "track src", s);
      } else {
        if (t.__inMediaFallback) continue;
        if (l === "img") {
          const n = t.__parentHtmlEl;
          let f = false;
          if (n?.tagName === "picture") for (const u of n.__htmlChildren ?? []) {
            if (u === t) break;
            if (u.tagName !== "source") continue;
            const h = r(p(u, "type")).split(";", 1)[0].trim().toLowerCase();
            if (c(u, "type") && !vr.has(h)) continue;
            const k = ze(c(u, "media") ? p(u, "media") : null);
            if (k === "never") continue;
            const M = c(u, "srcset") ? vn(p(u, "srcset")) : [];
            if (M.length !== 0) {
              for (const H of M) ne(H.url, "picture source srcset", s);
              if (k === "always") {
                f = true;
                break;
              }
            }
          }
          if (f) continue;
          const a = kn(c(t, "srcset") ? p(t, "srcset") : null, c(t, "src") ? p(t, "src") : null);
          for (const u of a) ne(u, "img", s);
        } else l === "video" ? (c(t, "src") && ne(p(t, "src"), "video src", s), c(t, "poster") && ne(p(t, "poster"), "video poster", s)) : l === "audio" || l === "embed" ? c(t, "src") && ne(p(t, "src"), `${l} src`, s) : l === "iframe" ? !c(t, "srcdoc") && c(t, "src") && ne(p(t, "src"), "iframe src", s) : l === "object" ? c(t, "data") && ne(p(t, "data"), "object data", s) : l === "input" && r(p(t, "type")).toLowerCase() === "image" && c(t, "src") && ne(p(t, "src"), "input[type=image] src", s);
      }
    }
    hr(), ct === 0 && C.push("dist/index.html (missing executable local JavaScript <script src> entry)");
  }
}

  verifyRendererDist();

  const specs = {
    esm: [...esmBareSet],
    cjs: [...cjsBareSet],
    esmDetails: esmLinkDetails.map(({ callerRel, spec, importType, importedNames }) => ({
      callerRel,
      spec,
      importType,
      importedNames,
    })),
  };
  globalThis.__meridianBackendBareSpecs = specs;
  return { missing: Array.from(new Set(C)), specs };
}

const isCliEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    return G.realpathSync(ut(import.meta.url)) === G.realpathSync(A.resolve(process.argv[1]));
  } catch {
    return false;
  }
})();

if (isCliEntry) {
  const targetDir = process.argv[2] ? A.resolve(process.argv[2]) : process.cwd();
  const { missing } = await verifyProductionBundles(targetDir);
  if (missing.length > 0) {
    process.stderr.write(
      `[Meridian] Incomplete production build (${missing.length} missing): ${missing.slice(0, 6).join(', ')}\n`
    );
    process.exit(1);
  }
}
