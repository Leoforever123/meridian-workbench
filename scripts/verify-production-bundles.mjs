#!/usr/bin/env node
import Vn from 'node:crypto';
import G from 'node:fs';
import { addAbortListener } from 'node:events';
import Dn from 'node:module';
import A from 'node:path';
import { fileURLToPath as ut, pathToFileURL as ge } from 'node:url';
import et from 'node:vm';
import { inspect } from 'node:util';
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

const canonicalBuiltin = spec => Dt.has(spec) ? 'node:' + spec : spec;

function normalizeNodeTimeout(after) {
  // ToNumber rejects BigInt. The host validates the original delay before
  // choosing the integer bucket used to order timers.
  const ms = +after;
  return ms >= 1 && ms <= 2147483647 ? Math.trunc(ms) : 1;
}

// Electron 40.10.6 keeps the Timeout ref flag after cancellation or firing.
// Only an Immediate must still be active to report a reference.
function timerHasRef(handle, refed) {
  return handle.immediate ? handle.active && refed : refed;
}

const signalTimeoutMessage = 'The operation was aborted due to timeout';
const timerAbortMessage = 'The operation was aborted';

function invalidTimerArgument(name, type, value) {
  const received = value == null ? String(value)
    : typeof value === 'object' ? 'an instance of ' + (value.constructor?.name ?? 'Object')
    : 'type ' + typeof value + ' (' + inspect(value) + ')';
  return Object.assign(new TypeError(`The "${name}" argument must be of type ${type}. Received ${received}`),
    { code: 'ERR_INVALID_ARG_TYPE' });
}

// ESM identifies files by their canonical path plus nonempty URL components.
// Keep URL parsing itself (e.g. new URL(...).href) independent of resolution.
function canonicalFileHref(parsed, file) {
  const canonical = ge(file);
  canonical.search = parsed.search;
  canonical.hash = parsed.hash;
  return canonical.href;
}

// CommonJS accepts native filesystem paths. ESM specifiers follow URL rules.
function isRelativeCjsSpec(spec) {
  return /^\.\.?(?:\/|$)/.test(spec) || (A.sep === '\\' && /^\.\.?\\/.test(spec));
}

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
  if (node.type === 'PrivateIdentifier') return '#' + node.name;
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
  let dynVal;
  for (const p of objVal?.props ?? []) {
    if (p.dyn) {
      // Any one key may alias this write. Keep the other known properties.
      dynVal = mergeBranchVals(dynVal, p.val?.k === 'del' ? { k: 'undef' } : p.val ?? { k: 'dyn' });
    } else if (p.val?.k === 'del') {
      m.delete(p.key);
    } else {
      m.set(p.key, p.val);
    }
  }
  return { m, dyn: !!dynVal, dynVal };
}

function valEquals(a, b, seen = new Set()) {
  if (a === b) return true;
  if (!a || !b || a.k !== b.k) return false;
  if (a.identity || b.identity) return a.identity === b.identity;
  if (a.k === 'instance' || a.k === 'intrinsic') {
    return !a.collection && !a.signal && a.name === b.name && a.code === b.code && a.errorName === b.errorName;
  }
  if (['timer', 'events', 'collection_iter', 'interval'].includes(a.k)) return false;
  if (a.k === 'symbol') return a.value === b.value;
  if (a.k === 'str') return a.v === b.v;
  if (a.k === 'undef') return a.absent === b.absent;
  if (a.k === 'url') return a.href === b.href;
  if (a.k === 'prim') return Object.is(a.num, b.num) && a.bigint === b.bigint && a.bool === b.bool && a.isNull === b.isNull;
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
    if (!valEquals(a.boundArray, b.boundArray, seen)) return false;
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
    if (a.state === 'pending' || b.state === 'pending') return false;
    return (
      (a.state ?? 'maybe') === (b.state ?? 'maybe') &&
      valEquals(a.val ?? { k: 'undef' }, b.val ?? { k: 'undef' }, seen) &&
      valEquals(a.rejVal ?? { k: 'undef' }, b.rejVal ?? { k: 'undef' }, seen)
    );
  }
  if (a.k === 'prom_then' || a.k === 'prom_catch' || a.k === 'prom_finally') {
    return valEquals(a.prom, b.prom, seen);
  }
  if (a.k === 'gen' || a.k === 'gen_next' || a.k === 'gen_return' || a.k === 'prom_res_cb') return false;
  if (a.k === 'arr') {
    const pair = 'a:' + (a.id ?? 0) + ':' + (b.id ?? 0);
    if (seen.has(pair)) return true;
    seen.add(pair);
    const lenA = getArrMaxLen(a);
    const lenB = getArrMaxLen(b);
    const minA = getArrMinLen(a);
    const minB = getArrMinLen(b);
    if (minA !== lenA && a.lengths?.join() !== b.lengths?.join()) return false;
    if (!!a.dyn !== !!b.dyn || lenA !== lenB || minA !== minB || a.dynPushedFrom !== b.dynPushedFrom) return false;
    if (!!a.dynPushedVal !== !!b.dynPushedVal) return false;
    if (a.dynPushedVal && !valEquals(a.dynPushedVal, b.dynPushedVal, seen)) return false;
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
    if (!valEquals(sa.dynVal, sb.dynVal, seen) || sa.m.size !== sb.m.size) return false;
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
const MAX_LOOP_STEPS = 256;
const SYNTAX_PARSE_CACHE = new Map();
// Renderer dependency summaries use only the source and its URL. Keep a small
// content-keyed cache, never the mutable environments or filesystem results.
const rendererSummaries = new Map();

function clearAstAnnotations(n) {
  if (!n || typeof n !== 'object') return;
  delete n.__retVal;
  delete n.__receiver;
  delete n.__thrownInfo;
  delete n.__caughtVal;
  delete n.__mut;
  delete n.__lbl;
  delete n.__branch;
  delete n.__terminates;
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

function getArrMaxLen(arr) {
  return arr.explicitLen ?? arr.elems.length;
}

function getArrMinLen(arr) {
  return arr.minLen ?? (arr.explicitLen ?? arr.elems.length);
}

function getArrayElem(arr, idx) {
  let base;
  if (idx < arr.elems.length) base = arr.elems[idx];
  else if (arr.sparse && arr.sparse.has(idx)) base = arr.sparse.get(idx);
  else base = arr.dyn ? { k: 'dyn' } : { k: 'undef' };
  if (arr.dyn && arr.dynPushedVal && idx >= (arr.dynPushedFrom ?? 0)) {
    return mergeBranchVals(base, mergeBranchVals(arr.dynPushedVal, { k: 'dyn' }));
  }
  return base;
}

function setArrayElem(arr, idx, val) {
  const curLen = getArrMaxLen(arr);
  if (val?.k === 'del') {
    if (idx < MAX_DENSE_ARR) {
      if (idx < arr.elems.length) arr.elems[idx] = { k: 'undef', hole: true };
    } else if (arr.sparse) {
      arr.sparse.delete(idx);
    }
    return;
  }
  if (idx < MAX_DENSE_ARR) {
    while (arr.elems.length < idx) arr.elems.push({ k: 'undef', hole: true });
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
    d: sv.d ?? 0,
    elems: sv.elems.slice(),
    lengths: sv.lengths,
    sparse: sv.sparse ? new Map(sv.sparse) : null,
    dyn: !!sv.dyn,
    ...(sv.explicitLen !== undefined ? { explicitLen: sv.explicitLen } : {}),
    ...(sv.minLen !== undefined ? { minLen: sv.minLen } : {}),
    ...(sv.dynPushedVal !== undefined ? { dynPushedVal: sv.dynPushedVal } : {}),
    ...(sv.dynPushedFrom !== undefined ? { dynPushedFrom: sv.dynPushedFrom } : {}),
  };
}

// Keep non-contiguous lengths (e.g. 0 or 9) through successive spreads.
// A range is the fallback for arrays whose exact alternatives are unknown.
function arrayLengths(arr) {
  const lo = getArrMinLen(arr);
  const hi = getArrMaxLen(arr);
  if (arr.dyn) return null;
  if (lo === hi) return [hi];
  if (arr.lengths?.[0] === lo && arr.lengths.at(-1) === hi) return arr.lengths;
  return hi - lo <= MAX_ARRAY_SPREAD ? Array.from({ length: hi - lo + 1 }, (_, i) => lo + i) : null;
}

function copyArrayInto(dstArr, startOffset, srcArr) {
  const srcElems = srcArr.elems.slice();
  const srcSparse = srcArr.sparse ? Array.from(srcArr.sparse.entries()) : null;
  const srcDyn = !!srcArr.dyn;
  const srcLen = getArrMaxLen(srcArr);
  const srcMin = getArrMinLen(srcArr);
  let nextIdx = startOffset;
  if (!srcDyn && srcMin === srcLen && getArrMinLen(dstArr) === getArrMaxLen(dstArr)) {
    for (let i = 0; i < srcElems.length; i += 1) {
      setArrayElem(dstArr, startOffset + i, srcElems[i]);
    }
    if (srcSparse) {
      for (const [sk, sv] of srcSparse) {
        setArrayElem(dstArr, startOffset + sk, sv);
      }
    }
    nextIdx = startOffset + srcLen;
    dstArr.explicitLen = Math.max(dstArr.explicitLen ?? dstArr.elems.length, nextIdx);
    return { nextIdx, becameDyn: false };
  }
  const offsets = arrayLengths(dstArr);
  const lengths = arrayLengths(srcArr);
  if (offsets && lengths) {
    const lo = getArrMinLen(dstArr);
    const hi = Math.max(getArrMaxLen(dstArr), startOffset);
    const populated = [];
    for (let i = 0; i < Math.min(srcLen, srcElems.length); i += 1) {
      populated.push([i, srcElems[i] ?? { k: 'undef' }]);
    }
    if (srcSparse) {
      for (const [sk, sv] of srcSparse) {
        if (sk >= srcElems.length && sk < srcLen) populated.push([sk, sv]);
      }
    }
    const shiftMin = lo;
    const shiftMax = hi;
    const nextLo = shiftMin + srcMin;
    const nextHi = shiftMax + srcLen;
    // Collect candidate writes per destination index
    const writesByIdx = new Map();
    for (const [k, ev] of populated) {
      // An explicit undefined (including a hole read by iteration) is a
      // real write. Only the absence of a slot is filled by a later suffix.
      for (const baseOff of offsets) {
        const dstIdx = baseOff + k;
        const list = writesByIdx.get(dstIdx) ?? [];
        list.push(ev);
        writesByIdx.set(dstIdx, list);
      }
    }
    const totalOffsets = offsets.length;
    for (const [dstIdx, vals] of writesByIdx) {
      // Sparse storage omits long runs of holes. Account for them only at
      // overlapping indices, without materializing a potentially huge array.
      for (const off of offsets) {
        const i = dstIdx - off;
        if (i >= srcElems.length && i < srcLen && !srcArr.sparse?.has(i)) {
          vals.push({ k: 'undef' });
        }
      }
      let merged = vals.reduce((a, b) => mergeBranchVals(a, b));
      if (dstIdx < shiftMax) {
        const prior = getArrayElem(dstArr, dstIdx);
        // A guaranteed suffix fills an absent optional slot. Keep explicit
        // undefined values, which really do trigger defaults.
        const options = prior.k === 'choice' ? prior.vals : [prior];
        for (const option of options) {
          if (!option.absent || dstIdx >= nextLo) merged = mergeBranchVals(option, merged);
        }
      } else if (vals.length < totalOffsets || dstIdx >= nextLo) {
        merged = mergeBranchVals(merged, { k: 'undef', absent: true });
      }
      setArrayElem(dstArr, dstIdx, merged);
    }
    const sums = new Set(offsets.flatMap((off) => lengths.map((len) => off + len)));
    dstArr.lengths = sums.size <= MAX_ARRAY_SPREAD ? [...sums].sort((a, b) => a - b) : undefined;
    dstArr.explicitLen = nextHi;
    if (nextLo < nextHi) dstArr.minLen = nextLo;
    else delete dstArr.minLen;
    return { nextIdx: nextHi, becameDyn: false };
  }
  for (let i = 0; i < srcElems.length; i += 1) {
    setArrayElem(dstArr, startOffset + i, srcElems[i]);
  }
  if (srcSparse) {
    for (const [sk, sv] of srcSparse) {
      setArrayElem(dstArr, startOffset + sk, sv);
    }
  }
  if (srcArr.dynPushedVal) {
    dstArr.dynPushedFrom = dstArr.dynPushedFrom !== undefined ? Math.min(dstArr.dynPushedFrom, startOffset) : startOffset;
    dstArr.dynPushedVal = dstArr.dynPushedVal
      ? mergeBranchVals(dstArr.dynPushedVal, srcArr.dynPushedVal)
      : srcArr.dynPushedVal;
  }
  dstArr.minLen = startOffset + (srcArr.minLen ?? 0);
  dstArr.dyn = true;
  delete dstArr.explicitLen;
  return { nextIdx, becameDyn: true };
}

function getArraySpreadInfo(arr) {
  const totalLen = getArrMaxLen(arr);
  const minLen = getArrMinLen(arr);
  if (!arr.dyn && totalLen <= MAX_ARRAY_SPREAD) {
    const items = [];
    for (let i = 0; i < totalLen; i += 1) items.push(getArrayElem(arr, i));
    return { items, hasDynTail: false, minLen, maxLen: totalLen };
  }
  const items = arr.elems.slice(0, MAX_ARRAY_SPREAD);
  if (arr.sparse) {
    const sortedKeys = [...arr.sparse.keys()].sort((a, b) => a - b);
    const overflowVals = [];
    for (const sk of sortedKeys) {
      if (!arr.dyn && sk >= totalLen) continue;
      if (items.length < MAX_ARRAY_SPREAD) {
        items.push(arr.sparse.get(sk));
      } else {
        overflowVals.push(arr.sparse.get(sk));
      }
    }
    if (overflowVals.length > 0 && items.length > 0) {
      items[items.length - 1] = [items[items.length - 1], ...overflowVals].reduce((a, b) => mergeBranchVals(a, b));
    }
  }
  if (arr.dynPushedVal) {
    if (items.length < MAX_ARRAY_SPREAD) items.push(arr.dynPushedVal);
    else if (items.length > 0) items[items.length - 1] = mergeBranchVals(items[items.length - 1], arr.dynPushedVal);
  }
  return { items, hasDynTail: true, minLen, maxLen: totalLen };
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

// true skips the right operand, false requires it, null means either path is possible.
function isShortCircuitSkip(op, lv) {
  if (lv?.k === 'choice') {
    const decisions = lv.vals.map((v) => isShortCircuitSkip(op, v));
    return decisions.every((d) => d === decisions[0]) ? decisions[0] : null;
  }
  if (!lv || lv.k === 'dyn' || lv.k === 'del') return null;
  const nullish = lv.k === 'undef' || lv.isNull === true;
  if (op === '??') return !nullish;
  let truthy;
  if (nullish) truthy = false;
  else if (lv.k === 'str') truthy = !!lv.v;
  else if (lv.k === 'prim') {
    if (lv.bool !== undefined) truthy = lv.bool;
    else if (lv.num !== undefined) truthy = !!lv.num;
    else if (lv.bigint !== undefined) truthy = !!lv.bigint;
    else return null;
  } else truthy = true;
  return op === '||' ? truthy : !truthy;
}

function evalLogicalVal(op, lv, rv) {
  if (lv?.k === 'choice') {
    return lv.vals.map((v) => evalLogicalVal(op, v, rv)).reduce((a, b) => mergeBranchVals(a, b));
  }
  const skip = isShortCircuitSkip(op, lv);
  return skip === null ? mergeBranchVals(lv, rv) : skip ? lv : rv;
}

function isTrackableBranchVal(v) {
  if (!v || v.k === 'dyn' || v.k === 'del') return false;
  return (
    isCap(v) ||
    v.k === 'fn' ||
    v.k === 'instance' ||
    v.k === 'events' ||
    v.k === 'collection_iter' ||
    v.k === 'interval' ||
    v.k === 'timer' ||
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
    (m) => m.k !== 'undef' && (m.k !== 'prim' || m.num !== undefined || m.bool !== undefined || m.isNull) && isTrackableBranchVal(m)
  );
  if (!hasUseful) return { k: 'dyn' };
  if (sawDyn) merged.push({ k: 'dyn' });
  if (merged.length === 1) return merged[0];
  return { k: 'choice', vals: merged };
}

function unwrapExportDecl(stmt) {
  if (stmt?.type === Tn && !stmt.source && stmt.declaration) return stmt.declaration;
  if (stmt?.type === Cn && stmt.declaration) return stmt.declaration;
  return stmt;
}

// Lower only module syntax. The wrapper installs live export getters before
// evaluation, and compileFunction's lexical extension supplies live imports.
// Keep original AST offsets for matching an IPC trace to its symbolic entry.
function oracleSource(ast, source, mode) {
  const offset = mode === 'cjs' ? ast.body[0].expression.body.start + 1 : 0;
  if (mode === 'cjs') source = source.replace(/^#![^\r\n]*/, '');
  else source = source.replace(/^#![^\r\n]*/, line => ' '.repeat(line.length));
  const functions = [];
  const edits = [];
  const imports = [];
  const exports = [];
  const edit = (start, end, text) => edits.push({ start, end, text });
  const insert = (at, text) => edit(at, at, text);
  const bind = (key, local) => exports.push([key, local]);
  let dynamic = false;
  for (const node of mode === 'module' ? ast.body : []) {
    if (node.type === Rn || node.type === En || node.type === Tn && node.source) {
      const bindings = [];
      for (const item of node.specifiers ?? []) {
        if (node.type === Rn) {
          const name = item.type === An ? null : item.type === qn ? 'default' : propKeyName(item.imported);
          bindings.push({ local: item.local.name, name });
        } else bindings.push({ exported: propKeyName(item.exported), name: propKeyName(item.local) });
      }
      if (node.type === En) bindings.push({ exported: propKeyName(node.exported), name: null });
      imports.push({ spec: node.source.value, bindings });
      edit(node.start, node.end, '');
    } else if (node.type === Tn) {
      const decl = node.declaration;
      if (decl) {
        const names = new Set();
        if (decl.type === Ae) for (const d of decl.declarations) collectPatternNames(d.id, names);
        else collectPatternNames(decl.id, names);
        for (const name of names) bind(name, name);
        edit(node.start, decl.start, '');
      } else {
        for (const item of node.specifiers) bind(propKeyName(item.exported), item.local.name);
        edit(node.start, node.end, '');
      }
    } else if (node.type === Cn) {
      const decl = node.declaration;
      const local = [be, 'ClassDeclaration'].includes(decl.type) && decl.id?.name;
      bind('default', local || '__meridian_default__');
      // Keep any parentheses around a default expression.
      const prefix = source.slice(node.start, decl.start);
      edit(node.start, decl.start, local ? '' : 'const __meridian_default__ = ' + prefix.slice(prefix.lastIndexOf('default') + 7));
    }
  }

  // Associate bindings with paths into IPC arguments, including aliases
  // introduced by nested destructuring. Only static property names qualify.
  const bindPath = (paths, pattern, path) => {
    if (!pattern || !path) return;
    if (pattern.type === P) paths.set(pattern.name, path);
    if (pattern.type === pt) bindPath(paths, pattern.left, path);
    if (pattern.type === Pn) for (const item of pattern.properties) {
      const key = item.computed && item.key.type !== le ? null : propKeyName(item.key);
      if (key != null) bindPath(paths, item.value, [...path, key]);
    }
    if (pattern.type === Un) pattern.elements.forEach((item, i) => bindPath(paths, item, [...path, String(i)]));
  };
  const inputPath = (paths, node) => {
    if (node?.type === P) return paths.get(node.name);
    if (node?.type === 'ChainExpression') return inputPath(paths, node.expression);
    if (node?.type !== Be || node.computed && node.property.type !== le) return;
    const path = inputPath(paths, node.object);
    if (path) return [...path, propKeyName(node.property)];
  };
  const walk = (node, scope) => {
    if (!node?.type) return;
    let suffix;
    if ([be, je, Oe].includes(node.type)) {
      const fn = { start: node.start, end: node.end, inputs: node.params.length > 0, literals: new Map() };
      functions.push(fn);
      scope = { fn, parent: scope, locals: new Set(), params: new Map() };
      node.params.forEach((param, i) => bindPath(scope.params, param, [i]));
      const body = node.body;
      const guard = '__meridian_rt__.step(' + fn.start + ')';
      if (body.type === Ce) {
        let at = body.start + 1;
        for (const stmt of body.body) {
          if (!stmt.directive) break;
          at = stmt.end;
        }
        insert(at, ';' + guard + ';');
      } else {
        insert(body.start, '(' + guard + ',');
        suffix = ')';
      }
    }
    if ([Ve, Ge, Ke, Ht, Zt].includes(node.type)) {
      if (node.body.type === Ce) insert(node.body.start + 1, '__meridian_rt__.step();');
      else {
        insert(node.body.start, '{__meridian_rt__.step();');
        suffix = '}';
      }
    }
    if (scope && node.type === Hn && ['===', '!==', '==', '!='].includes(node.operator)) {
      const [param, literal] = node.left.type === le ? [node.right, node.left] : [node.left, node.right];
      const path = inputPath(scope.params, param);
      if (path && literal.type === le && !literal.regex) {
        const { literals } = scope.fn;
        const key = JSON.stringify(path);
        if (!literals.has(key)) literals.set(key, { path, values: new Set() });
        literals.get(key).values.add(literal.value);
      }
    }
    if (scope && node.type === 'VariableDeclarator') {
      collectPatternNames(node.id, scope.locals);
      bindPath(scope.params, node.id, inputPath(scope.params, node.init));
    }
    if (scope && (node.type === Nt || node.type === zt || node.type === dt && node.operator === 'delete')) {
      const target = node.left ?? node.argument;
      if (target.type !== P || !scope.locals.has(target.name)) scope.fn.writes = true;
    }
    if (node.type === P) {
      if (node.name === 'createRequire') dynamic = true;
      if (node.name === 'arguments') for (let s = scope; s; s = s.parent) s.fn.inputs = true;
    }
    if (node.type === zn) {
      edit(node.start, node.start + 6, '__meridian_rt__.load');
      dynamic = true;
    }
    if (node.type === 'MetaProperty' && node.meta.name === 'import') {
      edit(node.start, node.end, '__meridian_rt__.meta');
    }
    if (node.type === Qt) {
      const base = node.callee.type === Be ? node.callee.object : node.callee;
      // Native mutators may change captured objects without an assignment
      // expression (including through aliases that aren't simple locals).
      if (scope && node.callee.type === Be && (node.callee.computed ||
          ['set', 'add', 'delete', 'clear', 'push', 'pop', 'splice', 'shift', 'unshift', 'assign',
            'defineProperty', 'defineProperties', 'reverse', 'sort', 'fill', 'copyWithin'].includes(node.callee.property.name))) {
        scope.fn.writes = true;
      }
      if ((base.name === 'require' || base.type === 'MetaProperty') && node.arguments[0]?.type !== le) dynamic = true;
    }
    for (const key of Object.keys(node)) {
      if (key.startsWith('__')) continue;
      const child = node[key];
      if (Array.isArray(child)) child.forEach(n => walk(n, scope));
      else if (child?.type) walk(child, scope);
    }
    if (suffix) insert(node.body.end, suffix);
  };
  walk(mode === 'cjs' ? ast.body[0].expression.body : ast);
  const parts = [];
  let cursor = offset;
  let delta = -offset;
  const positions = functions.flatMap(fn => [[fn.start, fn, 'from'], [fn.end, fn, 'to']])
    .sort(([a], [b]) => b - a);
  const markThrough = end => {
    while (positions.length && positions.at(-1)[0] <= end) {
      const [pos, fn, key] = positions.pop();
      fn[key] = pos + delta;
    }
  };
  for (const { start, end, text } of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
    markThrough(start);
    parts.push(source.slice(cursor - offset, start - offset), text);
    delta += text.length - (end - start);
    cursor = end;
  }
  markThrough(Infinity);
  parts.push(source.slice(cursor - offset));
  // Only a lone function declaration has no sibling, initializer or imported
  // binding to capture. A finite trace cannot prove shared state is stable.
  const isolated = mode === 'module' && ast.body.length === 1 && unwrapExportDecl(ast.body[0])?.type === be;
  return { source: parts.join(''), mode, dynamic, functions, imports, exports, isolated, registers: source.includes('ipcMain') };
}

const views = Z('Buffer DataView Uint8Array Uint8ClampedArray Int8Array Uint16Array Int16Array Uint32Array Int32Array Float16Array Float32Array Float64Array BigInt64Array BigUint64Array');
const viewMethods = proto => new Set(Reflect.ownKeys(proto).filter(key =>
  key !== 'constructor' && typeof Object.getOwnPropertyDescriptor(proto, key).value === 'function'));
const dataViewMethods = viewMethods(DataView.prototype);
const typedArrayMethods = viewMethods(Object.getPrototypeOf(Uint8Array.prototype));

const oracleParams = ['globalThis', 'global', 'process', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', '__meridian_rt__'];
const electronVersion = (() => {
  try { return G.readFileSync('/usr/lib/electron40/version', 'utf8').trim() || '40.10.6'; }
  catch { return '40.10.6'; }
})();

// Trusted build outputs only. These lexical substitutes model host capabilities,
// but share V8 intrinsics with the verifier and provide no security boundary.
async function runOracle({ files, platforms, arch, entry, packages, aliases }) {
  const edges = [];
  const clean = new Map();
  if (![...files.values()].some(mod => mod.dynamic)) return { edges, clean };
  const statuses = new Map();
  const hostRequire = Dn.createRequire(import.meta.url);
  const error = (code, spec) => Object.assign(new Error(code + ': ' + spec), { code });
  const observe = (kind, file, spec, details) => edges.push({ kind, file, spec, ...details });
  const filename = id => id.startsWith('file:') ? ut(id) : id;
  const define = (obj, name, get) => Object.defineProperty(obj, name, { enumerable: true, get });
  for (const platform of platforms) {
    const handlers = [];
    const modules = new Map();
    const definitions = new Map();
    const mocks = new Map();
    let active;
    let touchedUnknown = false;
    const unknown = () => {
      touchedUnknown = true;
      if (active) active.unknown = true;
    };
    const tainted = (mod, seen = new Set()) => {
      if (!mod || seen.has(mod)) return false;
      seen.add(mod);
      return mod.unknown || [...mod.deps].some(child => tainted(child, seen));
    };
    let budget;
    const step = () => {
      if (--budget < 0) {
        unknown();
        throw new RangeError('Bundle execution step limit');
      }
    };

    const timers = [];
    let now = 0;
    let seq = 0;
    const earlier = (a, b) => a.due < b.due || (a.due === b.due && a.seq < b.seq);
    const push = job => {
      let i = timers.length;
      while (i && earlier(job, timers[(i - 1) >> 1])) {
        timers[i] = timers[(i - 1) >> 1];
        i = (i - 1) >> 1;
      }
      timers[i] = job;
    };
    const pop = () => {
      const first = timers[0];
      const last = timers.pop();
      if (timers.length) {
        let i = 0;
        while (2 * i + 1 < timers.length) {
          let child = 2 * i + 1;
          if (child + 1 < timers.length && earlier(timers[child + 1], timers[child])) child++;
          if (!earlier(timers[child], last)) break;
          timers[i] = timers[child];
          i = child;
        }
        timers[i] = last;
      }
      return first;
    };
    const handles = new Map();
    const timerState = new WeakMap();
    let nextId = 1;
    const schedule = (repeat, immediate = false) => (callback, ms, ...args) => {
      if (typeof callback !== 'function') throw invalidTimerArgument('callback', 'function', callback);
      const delay = immediate ? 0 : normalizeNodeTimeout(ms);
      const id = nextId++;
      const handle = {
        ref() { timerState.get(this).refed = true; return this; },
        unref() { timerState.get(this).refed = false; return this; },
        hasRef() { return timerHasRef(this, timerState.get(this).refed); },
        [Symbol.dispose]() { cancel(immediate)(this); },
        refresh() {
          const { delay, callback, args } = timerState.get(this);
          if (this.cancelled) return this;
          if (this.job) this.job.cancelled = true;
          this.active = true;
          handles.set(this.id, this);
          this.job = { handle: this, due: now + delay, seq: seq++, callback, args };
          push(this.job);
          return this;
        },
        repeat, immediate, id,
      };
      timerState.set(handle, { refed: true, delay, callback, args });
      if (!immediate) {
        handle[Symbol.toPrimitive] = function () { return this.id; };
        handle.close = function () { cancel(false)(this); return this; };
      }
      handle.refresh();
      if (immediate) delete handle.refresh;
      return handle;
    };
    const cancel = immediate => value => {
      const handle = typeof value === 'object' ? value : handles.get(Number(value));
      if (handle?.immediate !== immediate || !handle.job) return;
      handle.active = false;
      handle.cancelled = handle.job.cancelled = true;
      handles.delete(handle.id);
    };
    const clock = {
      setTimeout: schedule(false), setInterval: schedule(true),
      setImmediate: (cb, ...args) => schedule(false, true)(cb, 0, ...args),
      clearTimeout: cancel(false), clearInterval: cancel(false), clearImmediate: cancel(true),
    };
    // Promise APIs validate inside the promise. Unlike callback timers they
    // require numeric delays and reject (rather than throw) invalid arguments.
    const abortError = cause => Object.assign(new Error(timerAbortMessage, { cause }),
      { code: 'ABORT_ERR', name: 'AbortError' });
    const validateDelay = (immediate, ms, opts = {}) => {
      if (!immediate && typeof ms !== 'number') throw invalidTimerArgument('delay', 'number', ms);
      if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw invalidTimerArgument('options', 'object', opts);
      // Node validates present fields before destructuring the options.
      if (opts.signal !== undefined) {
        const signal = opts.signal;
        if (!signal || typeof signal !== 'object' || !('aborted' in signal)) throw invalidTimerArgument('options.signal', 'AbortSignal', signal);
      }
      if (opts.ref !== undefined) {
        const ref = opts.ref;
        if (typeof ref !== 'boolean') throw invalidTimerArgument('options.ref', 'boolean', ref);
      }
      const { signal, ref = true } = opts;
      return { signal, ref };
    };
    // Electron uses an abort listener that resists stopImmediatePropagation.
    const listenForAbort = (signal, fn, once) => {
      if (signal instanceof AbortSignal) addAbortListener(signal, fn);
      else signal.addEventListener('abort', fn, once ? { once } : {});
    };
    const delay = (immediate, ms, value, opts) => {
      let config;
      try { config = validateDelay(immediate, ms, opts); }
      catch (error) { return Promise.reject(error); }
      const { signal, ref } = config;
      if (signal?.aborted) return Promise.reject(abortError(signal.reason));
      const { promise, resolve, reject } = Promise.withResolvers();
      const handle = immediate ? clock.setImmediate(resolve, value) : clock.setTimeout(resolve, ms, value);
      if (!ref) handle.unref();
      if (!signal) return promise;
      const abort = () => {
        if (immediate) clock.clearImmediate(handle);
        else clock.clearTimeout(handle);
        reject(abortError(signal.reason));
      };
      listenForAbort(signal, abort, false);
      // Node 24's SafePromisePrototypeFinally wraps the input and output
      // promises. Preserve both forwarding jobs around the finally reaction.
      const forwarded = new Promise((ok, fail) => promise.then(ok, fail));
      return new Promise((ok, fail) => forwarded.finally(() =>
        signal.removeEventListener('abort', abort)).then(ok, fail));
    };
    const timerPromises = {
      setTimeout: (ms = 1, value, opts) => delay(false, ms, value, opts),
      setImmediate: (value, opts) => delay(true, undefined, value, opts),
      scheduler: {
        wait: (ms = 1, opts) => delay(false, ms, undefined, opts),
        yield: () => delay(true),
      },
      // Let V8 handle lazy execution, request ordering and AsyncIteratorClose.
      // A suspended yield drains the entire batch even if abort stops the clock.
      async *setInterval(ms = 1, value, opts) {
        const { signal, ref } = validateDelay(false, ms, opts);
        if (signal?.aborted) throw abortError(signal.reason);
        let ticks = 0, wake;
        const handle = clock.setInterval(() => {
          ticks++;
          wake?.();
          wake = undefined;
        }, ms);
        if (!ref) handle.unref();
        const abort = () => {
          clock.clearInterval(handle);
          wake?.(Promise.reject(abortError(signal.reason)));
          wake = undefined;
        };
        try {
          if (signal) listenForAbort(signal, abort, true);
          // This second read runs synchronously on the first next(), after
          // registration. Subsequent reads occur only between tick batches.
          while (!signal?.aborted) {
            if (!ticks) await new Promise(resolve => { wake = resolve; });
            while (ticks) {
              ticks--;
              yield value;
            }
          }
          throw abortError(signal.reason);
        } finally {
          clock.clearInterval(handle);
          signal?.removeEventListener('abort', abort);
        }
      },
    };
    clock.promises = timerPromises;

    // Each host callback gets a real nextTick/microtask checkpoint. The
    // virtual clock never waits on a possibly unresolved bundle promise.
    const invoke = run => {
      try { Promise.resolve(run()).catch(unknown); } catch { unknown(); }
    };
    const drive = start => new Promise(resolve => {
      let turns = 0;
      let settled = false;
      budget = 16384;
      now = 0;
      const advance = () => {
        while (timers.length && timers[0].cancelled) pop();
        if (!timers.length || turns++ >= 1024 || budget < 0) {
          if (timers.length || !settled) unknown();
          timers.length = 0;
          handles.clear();
          resolve();
          return;
        }
        const job = pop();
        now = job.due;
        const handle = job.handle;
        if (handle.repeat) handle.refresh();
        else { handle.active = false; handles.delete(handle.id); }
        invoke(() => job.callback.apply(handle, job.args));
        setImmediate(advance);
      };
      setImmediate(() => {
        invoke(async () => { await start(); settled = true; });
        setImmediate(advance);
      });
    });

    const mock = new Proxy(function () {}, {
      get(_, key) {
        if (key === 'then') return undefined;
        unknown();
        if (key === Symbol.toPrimitive) return () => '';
        if (key === Symbol.iterator) return function* () {};
        return mock;
      },
      apply() { unknown(); return mock; },
      construct() { unknown(); return mock; },
    });
    const varying = obj => new Proxy(obj, {
      get(target, key) { unknown(); return target[key]; },
      has(target, key) { unknown(); return Reflect.has(target, key); },
      ownKeys(target) { unknown(); return Reflect.ownKeys(target); },
    });
    const readUnknown = {
      get(obj, key) {
        if (!Reflect.has(obj, key)) unknown();
        return obj[key];
      },
      has(obj, key) { if (!Reflect.has(obj, key)) unknown(); return Reflect.has(obj, key); },
    };
    const proc = new Proxy({
      env: varying(Object.create(null)), platform,
      get arch() { if (!arch) unknown(); return arch ?? process.arch; },
      nextTick: (fn, ...args) => process.nextTick(() => invoke(() => fn(...args))),
      versions: varying({ ...process.versions, electron: electronVersion }),
      getBuiltinModule: spec => builtin(canonicalBuiltin(spec)), cwd: () => A.dirname(entry),
    }, readUnknown);
    const register = (_, callback) => {
      if (typeof callback === 'function') handlers.push({ callback, owner: active });
      return electron.ipcMain;
    };
    const noOp = { get(obj, key) {
      if (key in obj) return obj[key];
      unknown();
      return mock;
    } };
    const electron = new Proxy({
      app: new Proxy({ whenReady: () => Promise.resolve() }, noOp),
      ipcMain: new Proxy({ handle: register, on: register, once: register, handleOnce: register }, noOp),
    }, noOp);
    // Preserve native listener validation and linked-list dispatch. Node 26
    // passes a boolean to removeEventListener on abort, whereas Electron 40
    // passes the normalized options, including the original capture flag.
    class VirtualEventTarget extends EventTarget {
      static [Symbol.hasInstance](value) { return value instanceof EventTarget; }
      addEventListener(type, listener, options) {
        if (options == null || (typeof options !== 'object' && typeof options !== 'function')) {
          return super.addEventListener(...arguments);
        }
        const once = Boolean(options.once);
        const capture = Boolean(options.capture);
        const passive = Boolean(options.passive);
        const signal = options.signal;
        if (signal !== undefined) {
          if (!signal || typeof signal !== 'object' || !('aborted' in signal)) {
            throw invalidTimerArgument('options.signal', 'AbortSignal', signal);
          }
          if (signal.aborted) return;
          listenForAbort(signal, () => this.removeEventListener(type, listener, { capture }), true);
        }
        // Keep Node's private listener flags available on the prototype.
        super.addEventListener(type, listener, { __proto__: options, once, capture, passive, signal: undefined });
      }
      removeEventListener(type, listener, options) {
        if (arguments.length < 2) return super.removeEventListener(...arguments);
        // Defer the read until after native validation of the listener.
        super.removeEventListener(type, listener, { get capture() { return options?.capture === true; } });
      }
    }
    const signalPrototype = Object.create(AbortSignal.prototype);
    for (const key of ['addEventListener', 'removeEventListener']) {
      Object.defineProperty(signalPrototype, key, Object.getOwnPropertyDescriptor(VirtualEventTarget.prototype, key));
    }
    const adaptSignal = value => Object.setPrototypeOf(value, signalPrototype);
    class VirtualController extends AbortController {
      constructor() { super(); adaptSignal(this.signal); }
    }
    const signal = new Proxy(AbortSignal, {
      get(target, key) {
        if (key === 'any') return sources => adaptSignal(target.any(sources));
        if (key === 'abort') return reason => adaptSignal(target.abort(reason));
        if (key !== 'timeout') return target[key];
        return ms => {
          const controller = new VirtualController();
          clock.setTimeout(() => controller.abort(new DOMException(signalTimeoutMessage, 'TimeoutError')), ms);
          return controller.signal;
        };
      },
    });
    const substitutes = {
      AbortSignal: signal, AbortController: VirtualController, EventTarget: VirtualEventTarget, DOMException,
      ...clock, process: proc, queueMicrotask: fn => queueMicrotask(() => invoke(fn)),
      Math: Object.assign(Object.create(Math), { random() { unknown(); return 0.5; } }),
      console: new Proxy({}, { get: () => () => {} }), fetch: mock,
      Function: mock, eval: mock, WebAssembly: mock,
    };
    const global = new Proxy(Object.assign(Object.create(null), substitutes, {
      Event, CustomEvent, URL, URLSearchParams, TextDecoder, TextEncoder,
      structuredClone, Object, Array, String, Number,
      Boolean, ArrayBuffer, ...Object.fromEntries([...views].map(name => [name, globalThis[name]])),
      Promise, Map, Set, WeakMap, WeakSet, Error, TypeError, RangeError,
      SyntaxError, URIError, ReferenceError, JSON, Symbol, Reflect,
    }), readUnknown);
    global.globalThis = global.global = global;

    function builtin(spec) {
      if (mocks.has(spec)) return mocks.get(spec);
      const name = spec.replace(/^node:/, '');
      let value = mock;
      if (name.startsWith('electron')) value = electron;
      else if (name === 'process') value = proc;
      else if (name === 'timers') value = clock;
      else if (name === 'timers/promises') value = timerPromises;
      else if (name === 'os') value = varying({ EOL: platform === 'win32' ? '\r\n' : '\n', platform: () => platform });
      else if (name === 'path') value = platform === 'win32' ? A.win32 : A.posix;
      else if (['path/posix', 'path/win32', 'url', 'events', 'buffer', 'string_decoder', 'util/types'].includes(name)) {
        value = hostRequire('node:' + name);
      } else if (name === 'util') {
        const { promisify, callbackify, types, format, inspect, isDeepStrictEqual } = hostRequire('node:util');
        value = { promisify, callbackify, types, format, inspect, isDeepStrictEqual, TextEncoder, TextDecoder };
      } else if (name === 'module') {
        value = { createRequire: base => makeRequire(String(base).startsWith('file:') ? String(base) : ge(String(base)).href) };
        value.Module = value;
      }
      mocks.set(spec, value);
      return value;
    }

    function resolve(parent, spec, common = false, meta = false) {
      const missing = () => { throw error(common ? 'MODULE_NOT_FOUND' : 'ERR_MODULE_NOT_FOUND', spec); };
      if (isElectron40Builtin(spec)) return canonicalBuiltin(spec);
      const local = common
        ? isRelativeCjsSpec(spec) || A.isAbsolute(spec)
        : /^(?:\.{1,2}\/|\/|file:)/.test(spec);
      if (!local) {
        const pkg = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
        return packages.has(pkg) ? spec : missing();
      }
      if (!common) {
        const url = new URL(spec, parent);
        const file = ut(url);
        const real = aliases.get(file) ?? file;
        return meta || files.has(real) ? canonicalFileHref(url, real) : missing();
      }
      const base = A.resolve(A.dirname(ut(parent)), spec);
      const candidates = [base, base + '.js', base + '.json', base + '.node'];
      const pkg = files.get(A.join(base, 'package.json'));
      const main = pkg && JSON.parse(pkg.source).main;
      for (const root of main ? [A.resolve(base, main), A.join(base, main, 'index'), A.join(base, 'index')]
        : [A.join(base, 'index')]) {
        candidates.push(root, root + '.js', root + '.json', root + '.node');
      }
      for (const candidate of candidates) {
        const id = aliases.get(candidate) ?? candidate;
        if (files.has(id)) return ge(id).href;
      }
      return missing();
    }

    function makeRequire(parent) {
      const req = spec => {
        observe('require', parent, String(spec));
        const child = load(resolve(parent, spec, true));
        if (child.pending) throw error('ERR_REQUIRE_ASYNC_MODULE', spec);
        return child.common ? child.common.exports : child.namespace;
      };
      req.resolve = spec => {
        observe('resolve', parent, String(spec));
        return isElectron40Builtin(spec) ? spec : filename(resolve(parent, spec, true));
      };
      req.resolve.paths = () => { unknown(); return []; };
      return req;
    }

    function compile(mod, data, bindings) {
      const { id, file, namespace } = mod;
      for (const fn of data.functions) {
        const text = data.source.slice(fn.from, fn.to);
        definitions.set(text, definitions.has(text) ? null : { ...fn, mod });
      }
      const rt = {
        bindings,
        step(start) {
          step();
          if (data.mutates.has(start)) unknown();
        },
        export: (key, get) => define(namespace, key, get),
        load(spec, opts) {
          const promise = loadDynamic(id, spec, opts);
          // Observe unawaited imports without installing process listeners.
          promise.catch(() => {});
          return promise;
        },
        meta: {
          url: id, filename: file, dirname: A.dirname(file), main: id === ge(entry).href,
          resolve(spec) {
            observe('meta', id, String(spec));
            return resolve(id, String(spec), false, true);
          },
        },
      };
      const prefix = data.exports.map(([name, local]) =>
        '__meridian_rt__.export(' + JSON.stringify(name) + ',()=>' + local + ');').join('');
      // Function parameters outrank context extensions. Shadow them when
      // an explicit import uses the same name, e.g. a promise setTimeout.
      const shadows = data.imports.flatMap(dep => dep.bindings)
        .filter(({ local }) => oracleParams.includes(local))
        .map(({ local }) => 'const ' + local + '=__meridian_rt__.bindings.' + local + ';').join('');
      const source = data.mode === 'cjs'
        ? 'return function(exports,require,module,__filename,__dirname){\n' + data.source + '\n}'
        : 'return (' + (data.async ? 'async ' : '') + 'function*(){"use strict";' + prefix +
          'yield;\n' + shadows + data.source + '\n})()';
      const factory = et.compileFunction(source, oracleParams, {
        filename: file, contextExtensions: [substitutes, bindings],
      });
      return factory(global, global, proc, clock.setTimeout, clock.clearTimeout,
        clock.setInterval, clock.clearInterval, clock.setImmediate, clock.clearImmediate, rt);
    }

    function initialize(mod) {
      const { id, file, namespace } = mod;
      const data = files.get(file);
      if (data?.mode !== 'module') {
        // CJS uses one exports object per file, with separate ESM namespace
        // wrappers for different search strings and fragments.
        if (data && id !== ge(file).href) mod.common = load(ge(file).href).common;
        else if (!data) mod.common = { exports: builtin(id) };
        else if (data.mode === 'json') mod.common = { exports: JSON.parse(data.source) };
        else {
          const common = mod.common = { exports: {}, filename: file, require: makeRequire(id) };
          const fn = compile(mod, data, Object.create(null));
          fn.call(common.exports, common.exports, common.require, common, file, A.dirname(file));
        }
        const value = mod.common.exports;
        mod.namespace = new Proxy(namespace, {
          get(_, key) {
            if (key === 'default') return value;
            if (key === 'then') return undefined;
            return value?.[key];
          },
          ownKeys() { return [...new Set(['default', ...Object.keys(value ?? {})])]; },
          getOwnPropertyDescriptor() { return { enumerable: true, configurable: true }; },
        });
        return;
      }

      const bindings = Object.create(null);
      const iterator = compile(mod, data, bindings);
      const pending = [];
      const start = iterator.next();
      if (data.async) pending.push(start);
      for (const dependency of data.imports) {
        const child = load(resolve(id, dependency.spec));
        if (child.pending) pending.push(child.pending);
        for (const { name, local, exported } of dependency.bindings) {
          const read = () => name === null ? child.namespace : child.namespace[name];
          if (local) define(bindings, local, read);
          else if (exported != null) define(namespace, exported, read);
          else for (const key of Object.keys(child.namespace)) {
            if (key !== 'default' && !Object.hasOwn(namespace, key)) define(namespace, key, () => child.namespace[key]);
          }
        }
      }
      if (pending.length) {
        // A suspended initializer can resume outside the synchronous loader
        // stack. Keep its static alternatives even after successful completion.
        mod.unknown = true;
        mod.pending = Promise.all(pending).then(() => iterator.next()).then(() => { mod.ready = true; });
      } else {
        iterator.next();
        mod.ready = true;
      }
    }

    function load(id) {
      let mod = modules.get(id);
      if (!mod) {
        mod = { id, file: filename(id), deps: new Set(), namespace: Object.create(null), unknown: false };
        modules.set(id, mod);
        const parent = active;
        active = mod;
        try { initialize(mod); }
        catch (err) {
          mod.unknown = true;
          mod.error = err;
          if (mod.common) modules.delete(id);
          throw err;
        } finally {
          active = parent;
          parent?.deps.add(mod);
        }
      } else active?.deps.add(mod);
      if (mod.error) throw mod.error;
      if (mod.unknown) touchedUnknown = true;
      return mod;
    }

    async function loadDynamic(parent, input, opts) {
      const spec = String(input);
      const attrs = opts?.with;
      const invalid = val => val !== undefined && (val === null || !['object', 'function'].includes(typeof val));
      const type = attrs != null && Object.prototype.propertyIsEnumerable.call(attrs, 'type') ? attrs.type : undefined;
      const badAttr = invalid(opts) || invalid(attrs) || Object.keys(attrs ?? {}).some(k => k !== 'type' || type !== 'json');
      observe('import', parent, spec, { importType: type === 'json' ? type : null, badAttr });
      if (badAttr) throw error('ERR_IMPORT_ATTRIBUTE_UNSUPPORTED', spec);
      const id = resolve(parent, spec);
      const json = files.get(filename(id))?.mode === 'json';
      if (json !== (type === 'json')) throw error(json ? 'ERR_IMPORT_ATTRIBUTE_MISSING' : 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE', spec);
      const mod = load(id);
      if (files.has(mod.file) || tainted(mod)) unknown();
      await mod.pending;
      return mod.namespace;
    }

    const roots = new Set([entry]);
    for (const [id, data] of files) if (data.dynamic || data.registers || data.mayLoad) roots.add(id);
    for (const file of roots) {
      const id = ge(file).href;
      if (!files.has(file) || modules.has(id)) continue;
      touchedUnknown = false;
      await drive(() => load(id).pending);
      if (touchedUnknown && modules.has(id)) modules.get(id).unknown = true;
    }
    const entries = new Map(handlers.map(({ callback, owner }) => [callback, owner]));
    for (const mod of modules.values()) {
      const data = files.get(mod.file);
      // Hoisted functions of a failed or suspended ESM initializer still
      // exist, but their captured bindings may be uninitialized.
      if (!data?.dynamic || mod.error || (data.mode === 'module' && !mod.ready)) continue;
      for (const key of Object.keys(mod.namespace)) {
        try {
          const fn = mod.namespace[key];
          if (typeof fn === 'function' && !entries.has(fn)) entries.set(fn, mod);
        } catch { mod.unknown = true; }
      }
    }
    // Share the module cache across IPC turns. Alternate registration order
    // so an enabling transition can precede a previously disabled handler.
    const ordered = Array.from(entries, ([callback, owner]) => {
      const fn = definitions.get(Function.prototype.toString.call(callback));
      const vectors = fn?.inputs
        ? [true, false, 1, 0, '', null, undefined, mock].map(x => [mock, x, x, x])
        : Array.from({ length: 8 }, () => []);
      // Also exercise conjunctions of literal guards on different parameters.
      // Keep the trace bounded. Symbolic exploration still covers other inputs.
      if (fn?.literals.size) {
        let probes = [[mock]];
        const withPath = (base, [key, ...rest], value) => key === undefined ? value
          : { ...(base === mock ? {} : base), [key]: withPath(base === mock ? undefined : base?.[key], rest, value) };
        for (const { path: [i, ...path], values } of fn.literals.values()) {
          const next = [];
          for (const vector of probes) {
            for (const value of values) {
              const args = vector.slice();
              args[i] = withPath(args[i], path, value);
              next.push(args);
              if (next.length === 16) break;
            }
            if (next.length === 16) break;
          }
          probes = next;
        }
        vectors.push(...probes, ...probes);
      }
      return { callback, owner, fn, vectors };
    });
    const rounds = ordered.reduce((max, entry) => Math.max(max, entry.vectors.length), 0);
    for (let round = 0; round < rounds; round++, ordered.reverse()) {
      for (const { callback, owner, fn, vectors } of ordered) {
        if (round >= vectors.length) continue;
        touchedUnknown = !fn || !files.get(fn.mod.file)?.isolated || fn.inputs || fn.writes || tainted(fn.mod) || tainted(owner);
        await drive(() => callback(...vectors[round]));
        if (!fn) continue;
        const key = fn.mod.id + ':' + fn.start;
        if (!statuses.has(key)) statuses.set(key, { file: fn.mod.id, start: fn.start, end: fn.end, seen: new Set() });
        const status = statuses.get(key);
        status.seen.add(platform);
        status.unknown ||= touchedUnknown;
      }
    }
  }
  for (const fn of statuses.values()) {
    if (fn.unknown || fn.seen.size !== platforms.length) continue;
    if (!clean.has(fn.file)) clean.set(fn.file, []);
    clean.get(fn.file).push(fn);
  }
  return { edges, clean };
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
  const files = new Map();
  const aliases = new Map();
  const dependencies = new Map();

  // ESM imports follow the exporting frame, including after an IPC turn
  // restores a different reachable snapshot of that frame.
  const readBinding = value => value?.k === 'live' ? value.env.m.get(value.name) : value;

  function lookupEnv(env, name) {
    for (let cur = env; cur; cur = cur.p) {
      if (cur.m.has(name)) return readBinding(cur.m.get(name));
    }
    return undefined;
  }

  // Versions distinguish an explicit write of the original value from no write.
  // A symbol keeps a dynamic property distinct from a literal property named '*'.
  const anyKey = Symbol('unknown key');
  let stateWriteSeq = 0;
  let activeDirty = null;
  function markWrite(target, key) {
    // undefined is itself a valid Map key.
    if (arguments.length === 1) key = anyKey;
    stateWriteSeq += 1;
    if (!activeDirty) return;
    if (!activeDirty.has(target)) activeDirty.set(target, new Map());
    activeDirty.get(target).set(key, stateWriteSeq);
  }
  const mergeDirty = (...sources) => {
    if (!sources.some(Boolean)) return null;
    const result = new Map();
    for (const source of sources) {
      for (const [target, writes] of source ?? []) {
        if (!result.has(target)) result.set(target, new Map());
        const keys = result.get(target);
        for (const [key, seq] of writes) keys.set(key, Math.max(seq, keys.get(key) ?? 0));
      }
    }
    return result;
  };

  function assignVar(env, name, val, fnOwner, condDepth, dead) {
    if (dead) return;
    for (let cur = env; cur; cur = cur.p) {
      if (cur.m.has(name)) {
        if (cur.f !== fnOwner) return;
        markWrite(cur, name);
        const prev = cur.m.get(name);
        if (condDepth <= (cur.d ?? 0) || isCap(val)) {
          cur.m.set(name, val);
        } else if (!isCap(prev)) {
          cur.m.set(name, mergeBranchVals(prev, val));
        }
        return;
      }
    }
    if (env && condDepth <= (env.d ?? 0)) {
      markWrite(env, name);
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

  // The ESM namespace and its default (CommonJS) export have distinct
  // identities. Both spellings of an ordinary builtin share each identity.
  const builtinValues = new Map();
  function builtinNamespaceForSpec(spec, common = false) {
    if (!isElectron40Builtin(spec)) return null;
    const name = canonicalBuiltin(spec);
    const identity = (common ? 'require:' : 'import:') + name;
    if (!builtinValues.has(identity)) {
      const value = { ...builtinShape(name), identity };
      if (!common) value.defaultExport = builtinNamespaceForSpec(name, true);
      builtinValues.set(identity, value);
    }
    return builtinValues.get(identity);
  }

  function builtinShape(spec) {
    switch (spec) {
      case 'electron':
      case 'electron/main': return { k: 'electron' };
      case 'node:events': return { k: 'event_ctor', name: 'EventEmitter' };
      case 'node:timers/promises': return { k: 'timer_promises' };
      case 'node:process': return { k: 'npos' };
      case 'node:timers': return { k: 'timers' };
      case 'node:module': return { k: 'nmod' };
      case 'node:path':
      case 'node:path/posix': return { k: 'npath' };
      case 'node:url': return { k: 'nurl' };
      case 'node:buffer': return { k: 'buffer_module' };
      case 'node:util': return { k: 'util_module' };
      default: return { k: 'builtin' };
    }
  }

  const namespaces = new Map();
  function namespaceFor(values, href) {
    if (!namespaces.has(href)) {
      namespaces.set(href, { k: 'obj', identity: href, id: ++objSeq, fn: 0,
        props: Array.from(values, ([key, val]) => ({ key, val })) });
    }
    return namespaces.get(href);
  }

  const arrayIndex = key => typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key) && Number(key) < 0xffffffff;
  // Array indices live in the dense/sparse element store. Named properties
  // on arrays, functions and native objects use the ordinary object model.
  const ownProperties = (obj, fn, d) => obj.k === 'obj' ? obj :
    obj.own ??= { k: 'obj', id: ++objSeq, fn, d, props: [] };

  function enumerablePropsOf(v) {
    if (!v || typeof v !== 'object') return { entries: [], dyn: true };
    if (v.own && v.k !== 'arr') return enumerablePropsOf(v.own);
    if (v.k === 'obj') {
      const snap = materializeObj(v);
      return { entries: [...snap.m].filter(([key]) => !v.hidden?.has(key)), dyn: snap.dyn, dynVal: snap.dynVal };
    }
    if (v.k === 'arr') {
      const entries = [];
      const add = (value, i) => {
        if (value && !value.hole && i < getArrMaxLen(v) && !v.hidden?.has(String(i))) entries.push([String(i), value]);
      };
      v.elems.forEach(add);
      v.sparse?.forEach(add);
      entries.sort(([a], [b]) => Number(a) - Number(b));
      if (v.own) entries.push(...enumerablePropsOf(v.own).entries);
      return { entries, dyn: !!v.dyn || getArrMinLen(v) !== getArrMaxLen(v), dynVal: v.dynPushedVal };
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

  const schedulers = Z('queueMicrotask setTimeout setInterval setImmediate clearTimeout clearInterval clearImmediate');
  const errorTypes = Z('Error TypeError RangeError SyntaxError URIError ReferenceError EvalError AggregateError DOMException');
  const intrinsics = new Set([...views, ...Z('Array Date RegExp URLSearchParams Symbol Set Map WeakSet WeakMap Buffer Uint8Array ArrayBuffer TextEncoder AbortController AbortSignal'), ...errorTypes]);
  const arrayCallbacks = Z('map filter flatMap some every forEach find findIndex findLast findLastIndex reduce reduceRight sort toSorted');
  const callableKinds = Z('fn native_fn intrinsic coerce arr_push collection_next iterator_self array_from clone schedule delay ' +
    'prom_res_cb prom_static prom_then prom_catch prom_finally bytes nobj_ctor nprom_ctor event_ctor url_ctor req abort ' +
    'event_stop throw_if_aborted timer_cancel reqres creq get_builtin url_tostr object_entries obj_assign object_op signal_factory');
  const callable = value => callableKinds.has(value.k) || value.k.endsWith('_method') ||
    value.k.startsWith('gen_') || value.k.endsWith('_fn');
  const classOf = value => value.k === 'arr' ? 'Array' : value.k === 'instance' ? value.name
    : value.k === 'events' || value.k === 'event' ? value.name
    : value.k === 'prom' ? 'Promise' : value.k === 'url' ? 'URL' : null;
  function instanceOf(value, ctor) {
    const name = ['intrinsic', 'event_ctor'].includes(ctor.k) ? ctor.name : ctor.k === 'nprom_ctor' ? 'Promise'
      : ctor.k === 'nobj_ctor' ? 'Object' : ctor.k === 'url_ctor' ? 'URL' : null;
    if (!name || value.k === 'dyn' || value.k === 'choice') return { k: 'dyn' };
    const kind = classOf(value);
    // Module namespace objects and explicit null prototypes lack Object.prototype.
    const object = !['prim', 'str', 'undef'].includes(value.k) && !value.identity?.startsWith('file:') &&
      !value.identity?.startsWith('import:') && value.proto?.isNull !== true;
    return { k: 'prim', bool: name === 'Object' ? object : kind === name ||
      name === 'Error' && errorTypes.has(kind) || name === 'Uint8Array' && kind === 'Buffer' ||
      name === 'EventTarget' && kind === 'AbortSignal' };
  }
  // A widened key can still name a known dependency. Iterate populated
  // slots (including sparse writes), never the possibly enormous length.
  function indexedValues(target) {
    const values = new Set();
    const visit = item => {
      if (item.k === 'choice') item.vals.forEach(visit);
      else if (item.k !== 'dyn' && item.k !== 'undef') values.add(item);
    };
    for (const obj of target.k === 'choice' ? target.vals : [target]) {
      if (obj.k !== 'obj' && obj.k !== 'arr') continue;
      const { entries, dynVal } = enumerablePropsOf(obj);
      for (const [, value] of entries) visit(value);
      if (dynVal) visit(dynVal);
      if (obj.dynPushedVal) visit(obj.dynPushedVal);
    }
    // The sparse and dense stores already cap populated array slots. Build
    // the union once to avoid repeated quadratic joins on a large table.
    return values.size ? { k: 'choice', vals: [...values, { k: 'dyn' }] } : { k: 'dyn' };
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
    if (target.own && materializeObj(target.own).m.has(key)) return propVal(target.own, key, modCtx);
    if (target.k === 'event' && key === 'stopImmediatePropagation') return { k: 'event_stop', target };
    if (key === 'default' && target.defaultExport) return target.defaultExport;
    if (target.k === 'coerce' && target.op === 'Number' && key === 'isNaN') return { k: 'number_is_nan' };
    if (target.k === 'electron' && key === 'ipcMain') return { k: 'ipc_main' };
    if (target.k === 'ipc_main' && ['handle', 'on', 'once', 'handleOnce'].includes(key)) return { k: 'ipc_register' };
    if (target.k === 'str' && ['startsWith', 'endsWith', 'includes'].includes(key)) {
      return { k: 'string_test', op: key, text: target.v };
    }
    if (target.k === 'buffer_module' && key === 'Buffer' || target.k === 'util_module' && key === 'TextEncoder') {
      return { k: 'intrinsic', name: key };
    }
    if (target.k === 'math' && Object.hasOwn(Math, key)) {
      return typeof Math[key] === 'function' ? { k: 'native_fn', name: key } : wrapKey(Math[key]);
    }
    if (target.k === 'intrinsic' && target.name === 'Buffer') {
      if (['from', 'alloc', 'allocUnsafe', 'allocUnsafeSlow', 'concat'].includes(key)) return { k: 'bytes', name: 'Buffer' };
      if (key === 'isBuffer') return { k: 'byte_test', op: key };
    }
    if (target.k === 'intrinsic' && target.name === 'ArrayBuffer' && key === 'isView') return { k: 'byte_test', op: key };
    if (target.k === 'instance' && target.name === 'ArrayBuffer') {
      if (key === 'detached') return wrapKey(!!target.detached);
      if (key === 'byteLength') return target.detached ? wrapKey(0) : target.byteLength ?? { k: 'dyn' };
    }
    if (target.k === 'instance' && views.has(target.name)) {
      if (key === 'buffer') return target.buffer ??= { k: 'instance', name: 'ArrayBuffer', detached: false };
      const data = target.name === 'DataView';
      if (key === 'length' && data) return wrapKey(undefined);
      if (key === 'byteLength' || key === 'byteOffset' || key === 'length') {
        if (target.buffer?.detached) return data ? { k: 'detached_accessor' } : wrapKey(0);
        return target[key] ?? { k: 'dyn' };
      }
      if ((data ? dataViewMethods : typedArrayMethods).has(key)) return { k: 'view_method', data };
      if (!data && target.buffer?.detached && typeof key === 'string' && /^\d+$/.test(key)) return wrapKey(undefined);
    }
    if (target.k === 'instance' && target.name === 'RegExp' && ['source', 'flags'].includes(key)) return target[key] ?? { k: 'dyn' };
    if (target.k === 'instance' && target.name === 'Date' && key === 'getTime') return { k: 'date_method', target };
    if (target.k === 'instance' && target.name === 'TextEncoder' && key === 'encode') return { k: 'bytes', name: 'Uint8Array' };
    if (target.k === 'intrinsic' && target.name === 'AbortSignal' && ['abort', 'timeout', 'any'].includes(key)) {
      return { k: 'signal_factory', op: key };
    }
    if (target.k === 'instance' && target.name === 'AbortController') {
      if (key === 'signal') return target.signal;
      if (key === 'abort') return { k: 'abort', signal: target.signal };
    }
    if (target.k === 'events' && target.signal) {
      if (key === 'aborted') return target.aborted;
      if (key === 'reason') return target.reason;
      if (key === 'throwIfAborted') return { k: 'throw_if_aborted', signal: target };
    }
    if (target.k === 'instance' && errorTypes.has(target.name)) {
      if (key === 'name') return { k: 'str', v: target.errorName ?? target.name };
      if (key === 'code') return typeof target.code === 'number' ? { k: 'prim', num: target.code }
        : target.code ? { k: 'str', v: target.code } : { k: 'undef' };
      if (key === 'cause') return target.cause ?? { k: 'undef' };
      if (key === 'message' && target.message) return { k: 'str', v: target.message };
    }
    if (target.k === 'intrinsic' && key === 'prototype' && ['Map','Set','WeakMap','WeakSet','Array'].includes(target.name)) {
      return { k: 'prototype', name: target.name };
    }
    if (target.k === 'intrinsic' && target.name === 'Array' && key === 'from') return { k: 'array_from' };
    if (target.k === 'arr' || target.k === 'prototype' && target.name === 'Array') {
      if (arrayCallbacks.has(key) || ['values', 'keys', 'entries', Symbol.iterator].includes(key)) {
        return { k: 'array_method', target, op: key };
      }
    }
    if (target.collection || target.k === 'prototype' && target.name !== 'Array') {
      const weak = target.name.startsWith('Weak');
      if (!weak && key === 'size' && target.collection) {
        const entries = activeEntries(target.collection);
        return target.uncertain || entries.some(e => maybeAbsent(e.val))
          ? { k: 'dyn' } : { k: 'prim', num: entries.length };
      }
      if (['has', 'delete'].includes(key) ||
          !weak && ['clear', 'keys', 'values', 'entries', 'forEach', Symbol.iterator].includes(key) ||
          (target.name.endsWith('Map') ? ['set', 'get'].includes(key) : key === 'add')) {
        return { k: 'collection_method', target, op: key };
      }
      return { k: 'undef' };
    }
    if (target.k === 'collection_iter') {
      if (key === 'next') return { k: 'collection_next', target };
      if (key === Symbol.iterator) return { k: 'iterator_self', target };
    }
    if (target.k === 'intrinsic' && target.name === 'Symbol' && ['dispose', 'toPrimitive', 'iterator', 'asyncIterator'].includes(key)) {
      return { k: 'symbol', value: Symbol[key] };
    }
    if (target.k === 'timer') {
      if (target.immediate && ['refresh', 'close', Symbol.toPrimitive].includes(key)) return { k: 'undef' };
      if (['ref', 'unref', 'hasRef', 'refresh', 'close', Symbol.dispose, Symbol.toPrimitive].includes(key)) {
        return { k: 'timer_method', target, op: key };
      }
    }
    if (target.k === 'interval') {
      if (key === Symbol.asyncIterator) return { k: 'iterator_self', target };
      if (['next', 'return', 'throw'].includes(key)) return { k: 'interval_method', target, op: key };
    }
    if (target.k === 'req') {
      if (key === 'resolve') return { k: 'reqres', base: target.base, dynBase: target.dynBase };
      if (key === 'bind' || key === 'call' || key === 'apply') return { k: key + '_m', target };
    }
    if (callable(target) && (key === 'bind' || key === 'call' || key === 'apply')) return { k: key + '_m', target };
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
      if (key === 'URLSearchParams') return { k: 'intrinsic', name: key };
      if (key === 'URL') return { k: 'url_ctor' };
      if (key === 'fileURLToPath' || key === 'pathToFileURL') return { k: 'nurl_fn', op: key };
      if (key === 'default') return target;
    }
    if (target.k === 'event' && key === 'target') return target.target ?? { k: 'dyn' };
    if (target.k === 'event' && key === 'type') return { k: 'str', v: target.type };
    if (target.k === 'event_ctor' && ['default', 'EventEmitter'].includes(key)) return target;
    if (target.k === 'events' && typeof key === 'string' && key.startsWith('on') && key.length > 2 &&
        target.name !== 'EventEmitter') {
      return target.listeners.find(l => l.property && l.name === key.slice(2))?.cb ??
        (target.signal && key === 'onabort' ? { k: 'prim', isNull: true } : { k: 'undef' });
    }
    if (target.k === 'events' && ['addEventListener', 'removeEventListener', 'dispatchEvent', 'on', 'once', 'emit'].includes(key)) {
      return { k: 'event_method', op: key, target };
    }
    if (target.k === 'scheduler' && ['wait', 'yield'].includes(key)) return { k: 'delay', op: key };
    if (target.k === 'timer_promises') {
      if (key === 'default') return target;
      if (key === 'scheduler') return { k: 'scheduler' };
      if (['setTimeout', 'setImmediate', 'setInterval'].includes(key)) return { k: 'delay', op: key };
    }
    if (target.k === 'npos') {
      if (key === 'default') return target;
      if (key === 'platform') return { k: 'str', v: modCtx.platform };
      if (key === 'arch' && (options.platform || options.arch)) return { k: 'str', v: options.arch ?? process.arch };
      if (key === 'nextTick') return { k: 'schedule', op: key };
      if (key === 'getBuiltinModule') return { k: 'get_builtin' };
    }
    if (target.k === 'nobj_ctor') {
      if (['defineProperty', 'defineProperties', 'create'].includes(key)) return { k: 'object_op', op: key };
      if (key === 'assign') return { k: 'obj_assign' };
      if (['keys', 'values', 'entries', 'fromEntries'].includes(key)) return { k: 'object_entries', op: key };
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
        key === 'withResolvers' ||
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
    if (target.k === 'timers') {
      if (key === 'default') return target;
      if (key === 'promises') return { k: 'timer_promises' };
      if (schedulers.has(key)) return { k: 'schedule', op: key };
    }
    if (target.k === 'nglob') {
      if (intrinsics.has(key)) return { k: 'intrinsic', name: key };
      if (['EventTarget', 'Event'].includes(key)) return { k: 'event_ctor', name: key };
      if (key === 'Math') return { k: 'math' };
      if (key === 'structuredClone') return { k: 'clone' };
      if (key === 'process') return builtinNamespaceForSpec('process', true);
      if (key === 'Object') return { k: 'nobj_ctor' };
      if (key === 'Reflect') return { k: 'nrefl' };
      if (key === 'URL') return { k: 'url_ctor' };
      if (schedulers.has(key)) return { k: 'schedule', op: key };
      if (key === 'Promise') return { k: 'nprom_ctor' };
    }
    if (target.k === 'imeta') {
      const imCtx = target.modCtx ?? modCtx;
      if (key === 'resolve') return { k: 'meta_resolve', modCtx: imCtx };
      if (key === 'url') return imCtx?.modHref ? { k: 'str', v: imCtx.modHref } : { k: 'dyn' };
      if (key === 'filename') return imCtx?.modPath ? { k: 'str', v: imCtx.modPath } : { k: 'dyn' };
      if (key === 'dirname') return imCtx?.modDir ? { k: 'str', v: imCtx.modDir } : { k: 'dyn' };
    }
    if (target.k === 'instance' && target.name === 'URLSearchParams') {
      if (key === 'size') return target.query == null ? { k: 'dyn' } : wrapKey(new URLSearchParams(target.query).size);
      if (['get', 'getAll', 'has', 'set', 'append', 'delete', 'sort', 'toString', 'keys', 'values', 'entries'].includes(key)) {
        return { k: 'params_method', target, op: key };
      }
    }
    if (target.k === 'url') {
      if (key === 'searchParams') return target.params ??= {
        k: 'instance', name: 'URLSearchParams', query: new URL(target.href).searchParams.toString(),
      };
      if (key === 'href') return { k: 'str', v: target.href };
      if (key === 'toString') return { k: 'url_tostr', href: target.href };
    }
    if (target.k === 'gen') {
      if (key === (target.fn.node.async ? Symbol.asyncIterator : Symbol.iterator)) return { k: 'iterator_self', target };
      if (key === 'throw') return { k: 'gen_throw', gen: target };
      if (key === 'next') return { k: 'gen_next', gen: target };
      if (key === 'return') return { k: 'gen_return', gen: target };
    }
    if (target.k === 'arr') {
      if (key === 'push') return { k: 'arr_push', arr: target };
      if (key === 'length') {
        if (!target.dyn) {
          const minL = getArrMinLen(target);
          const maxL = getArrMaxLen(target);
          if (minL === maxL) return { k: 'prim', num: maxL };
          if (maxL - minL <= 7) {
            let lenAcc = null;
            for (let l = minL; l <= maxL; l += 1) {
              const cur = { k: 'prim', num: l };
              lenAcc = lenAcc ? mergeBranchVals(lenAcc, cur) : cur;
            }
            return lenAcc ?? { k: 'prim' };
          }
          return { k: 'prim' };
        }
        return { k: 'dyn' };
      }
      if (arrayIndex(key)) {
        return getArrayElem(target, Number(key));
      }
    }
    if (target.k === 'obj') {
      const snap = materializeObj(target);
      const known = readBinding(snap.m.get(key)) ?? (target.proto ? propVal(target.proto, key, modCtx) : { k: 'undef' });
      return snap.dyn ? mergeBranchVals(mergeBranchVals(known, snap.dynVal), { k: 'undef' }) : known;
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

  const mergeArrayStates = (av, branchArrs) => {
    av.elems.length = 0;
    av.sparse = null;
    delete av.lengths;
    delete av.explicitLen;
    delete av.minLen;
    delete av.dynPushedVal;
    delete av.dynPushedFrom;
    const firstA = branchArrs[0];
    if (branchArrs.every((ba) => valEquals({ ...firstA, k: 'arr' }, { ...ba, k: 'arr' }))) {
      av.elems.push(...firstA.elems);
      av.sparse = firstA.sparse ? new Map(firstA.sparse) : null;
      av.dyn = firstA.dyn;
      av.lengths = firstA.lengths;
      if (firstA.explicitLen !== undefined) av.explicitLen = firstA.explicitLen;
      if (firstA.minLen !== undefined) av.minLen = firstA.minLen;
      if (firstA.dynPushedVal !== undefined) av.dynPushedVal = firstA.dynPushedVal;
      if (firstA.dynPushedFrom !== undefined) av.dynPushedFrom = firstA.dynPushedFrom;
    } else if (branchArrs.every(Boolean)) {
      const allNonDyn = branchArrs.every((ba) => !ba.dyn);
      const minL = Math.min(...branchArrs.map((ba) => ba.minLen ?? (ba.explicitLen ?? ba.elems.length)));
      const maxL = Math.max(...branchArrs.map((ba) => ba.explicitLen ?? ba.elems.length));
      const maxDense = Math.min(
        MAX_DENSE_ARR,
        Math.max(allNonDyn ? maxL : 0, ...branchArrs.map((ba) => ba.elems.length))
      );
      for (let i = 0; i < maxDense; i += 1) {
        let acc = null;
        for (const ba of branchArrs) {
          const ei = !ba.dyn && i >= getArrMaxLen(ba) ? { k: 'undef', absent: true } : getArrayElem(ba, i);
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
            const si = !ba.dyn && sk >= getArrMaxLen(ba) ? { k: 'undef', absent: true } : getArrayElem(ba, sk);
            acc = acc ? mergeBranchVals(acc, si) : si;
          }
          av.sparse.set(sk, acc ?? { k: 'dyn' });
        }
      }
      const lengths = branchArrs.map(arrayLengths);
      if (allNonDyn && lengths.every(Boolean)) {
        av.lengths = [...new Set(lengths.flat())].sort((a, b) => a - b);
        av.explicitLen = maxL;
        if (minL < maxL) av.minLen = minL;
        av.dyn = false;
      } else {
        av.dyn = true;
        av.minLen = minL;
        let pushedAcc = null;
        let pushedFrom = Infinity;
        for (const ba of branchArrs) {
          if (ba.dynPushedVal) {
            pushedAcc = pushedAcc ? mergeBranchVals(pushedAcc, ba.dynPushedVal) : ba.dynPushedVal;
            pushedFrom = Math.min(pushedFrom, ba.dynPushedFrom ?? 0);
          }
        }
        if (pushedAcc) {
          av.dynPushedVal = pushedAcc;
          av.dynPushedFrom = Number.isFinite(pushedFrom) ? pushedFrom : 0;
        }
      }
    } else {
      av.dyn = true;
    }
  };

  const arrayArgument = (value) => {
    if (value?.k !== 'choice') return value;
    const arrays = value.vals.filter((v) => v?.k === 'arr');
    if (!arrays.length) return value;
    const dst = snapshotArrayVal(arrays[0]);
    dst.id = ++objSeq;
    // Use the same element and length join as a branch that mutates a
    // single array, without altering any of the original alternatives.
    mergeArrayStates(dst, arrays);
    if (arrays.length < value.vals.length) {
      dst.dyn = true;
      dst.minLen = 0;
    }
    return dst;
  };

  const unknownPrimitive = Symbol('unknown');
  function primitive(v) {
    if (v?.k === 'str') return v.v;
    if (v?.k === 'undef') return undefined;
    if (v?.k === 'prim') return v.isNull ? null : v.num ?? v.bigint ?? v.bool ?? unknownPrimitive;
    return unknownPrimitive;
  }

  // Canonicalize primitive keys for SameValueZero. Interpreter objects
  // remain keys by identity, even when structurally identical.
  function collectionKey(value) {
    if (value.k === 'symbol') return value.value;
    if (['prim', 'str', 'undef', 'dyn', 'choice'].includes(value.k)) return primitive(value);
    return value;
  }
  function wrapKey(key) {
    if (key === unknownPrimitive) return { k: 'dyn' };
    if (key === undefined) return { k: 'undef' };
    if (key === null) return { k: 'prim', isNull: true };
    if (typeof key === 'string') return { k: 'str', v: key };
    if (typeof key === 'number') return { k: 'prim', num: key };
    if (typeof key === 'bigint') return { k: 'prim', bigint: key };
    if (typeof key === 'boolean') return { k: 'prim', bool: key };
    if (typeof key === 'symbol') return { k: 'symbol', value: key };
    return key;
  }
  function maybeAbsent(value) {
    return value.absent || value.k === 'choice' && value.vals.some(maybeAbsent);
  }
  // A cursor indexes the append-only list, including tombstones. Never
  // compact a live list: delete + reinsert creates a new visit at the tail.
  const activeEntries = list => list.filter(entry => !entry.deleted);
  const copyEntries = list => list.map(entry => ({ ...entry }));
  const entryKey = entry => 'key' in entry ? entry.key : collectionKey(entry.val);
  const sameKey = (a, b) => a === b || Object.is(a, b); // SameValueZero, including NaN
  const findEntry = (list, key) => list.find(e => !e.deleted && sameKey(entryKey(e), key));
  const entryMap = list => new Map(activeEntries(list).map(e => [entryKey(e), e.val]));
  function collectionIterator(source, kind = Symbol.iterator) {
    if (source?.k === 'collection_iter') return source;
    if (source?.k !== 'arr' && (!source?.collection || source.name.startsWith('Weak'))) return null;
    if (kind === Symbol.iterator) kind = source.name === 'Map' ? 'entries' : 'values';
    return { k: 'collection_iter', target: source, kind, cursor: 0, done: false };
  }
  function collectionStep(it) {
    const { target, kind } = it;
    if (!it.done) {
      markWrite(it);
      if (target.k === 'arr') {
        const length = getArrMaxLen(target);
        if (it.cursor < length || it.cursor === length && target.dynPushedVal) {
          const index = it.cursor++;
          const key = wrapKey(index);
          const item = getArrayElem(target, index);
          const value = kind === 'entries' ? { k: 'arr', id: ++objSeq, fn: target.fn, elems: [key, item] }
            : kind === 'keys' ? key : item;
          return { value, key, done: false, uncertain: !!target.dyn };
        }
        it.done = true;
        return { value: wrapKey(undefined), done: true };
      }
      while (it.cursor < target.collection.length) {
        const entry = target.collection[it.cursor++];
        if (entry.deleted) continue;
        const key = wrapKey(entryKey(entry));
        const value = kind === 'entries'
          ? { k: 'arr', id: ++objSeq, fn: target.fn, d: target.d, elems: [key, entry.val], dyn: false }
          : kind === 'keys' ? key : entry.val;
        return { value, key, done: false, uncertain: target.uncertain || maybeAbsent(entry.val) };
      }
      it.done = true;
    }
    return { value: { k: 'undef' }, done: true, uncertain: target.uncertain };
  }
  function collectionOperation(target, op, arg, value) {
    const items = target.collection;
    if (['keys', 'values', 'entries', Symbol.iterator].includes(op)) return collectionIterator(target, op);
    if (op === 'clear') {
      markWrite(target);
      for (const entry of items) entry.deleted = true;
      target.uncertain = false;
      return { k: 'undef' };
    }
    const key = collectionKey(arg);
    const dynamic = key === unknownPrimitive;
    const entry = findEntry(items, key);
    if (op === 'add' || op === 'set') {
      markWrite(target);
      target.uncertain ||= dynamic;
      const next = op === 'set' ? value : arg.num === 0 ? wrapKey(0) : arg;
      if (op === 'set') markWrite(target, key);
      if (entry) {
        if (dynamic) entry.val = mergeBranchVals(entry.val, next);
        else if (op === 'set') entry.val = next;
      } else if (op === 'set') items.push({ key: key === 0 ? 0 : key, val: next, deleted: false });
      else items.push({ val: next, deleted: false });
      return target;
    }
    if (op === 'get') {
      if (dynamic) return activeEntries(items).map(e => e.val).reduce(mergeBranchVals, { k: 'dyn' });
      if (target.uncertain) return mergeBranchVals(mergeBranchVals(entry?.val,
        findEntry(items, unknownPrimitive)?.val), { k: 'dyn' });
      return entry?.val ?? { k: 'undef' };
    }
    const present = dynamic || target.uncertain || entry && maybeAbsent(entry.val)
      ? { k: 'dyn' } : { k: 'prim', bool: !!entry };
    if (op === 'delete') {
      markWrite(target);
      if (dynamic) target.uncertain = true;
      else if (entry) entry.deleted = true;
    }
    return present;
  }

  // Serialize directly into a fresh symbolic graph. Materializing the whole
  // input in host JS would run later getters before earlier clone errors and
  // erase unknown keys, aliases and detached backing stores.
  function cloneValue(input, fn, d, read, select) {
    const memory = new Map();
    const invalid = new DOMException('Value could not be cloned', 'DataCloneError');
    let uncertain = false;
    const copy = raw => {
      const value = select(raw);
      if (primitive(value) !== unknownPrimitive) return value;
      if (memory.has(value)) return memory.get(value);
      if (callable(value) || value.k === 'symbol' || ['prom', 'collection_iter', 'gen', 'interval'].includes(value.k) ||
          value.collection && value.name.startsWith('Weak') || value.detached || value.buffer?.detached) throw invalid;
      if (['dyn', 'choice', 'prim'].includes(value.k)) {
        uncertain = true;
        return value;
      }
      const out = { k: 'instance', name: value.name, fn, d };
      memory.set(value, out);
      if (value.collection) {
        out.collection = [];
        out.uncertain = value.uncertain;
        // V8 snapshots the pairs before serializing their keys or values.
        for (const entry of copyEntries(activeEntries(value.collection))) {
          const key = 'key' in entry ? collectionKey(copy(wrapKey(entry.key))) : undefined;
          const val = copy(entry.val);
          out.collection.push('key' in entry ? { key, val } : { val });
        }
      } else if (views.has(value.name)) {
        if (value.name === 'Buffer') out.name = 'Uint8Array';
        out.length = value.length;
        out.byteOffset = value.byteOffset;
        out.byteLength = value.byteLength;
        if (value.buffer) out.buffer = copy(value.buffer);
      } else if (value.name === 'ArrayBuffer') out.byteLength = value.byteLength;
      else if (value.name === 'Date') out.time = value.time;
      else if (value.name === 'RegExp') Object.assign(out, { source: value.source, flags: value.flags });
      else if (errorTypes.has(value.name)) {
        Object.assign(out, { errorName: value.errorName, message: value.message, code: value.code });
        if (value.cause) out.cause = copy(value.cause);
      } else {
        const array = value.k === 'arr';
        if (array) Object.assign(out, { k: 'arr', id: ++objSeq, elems: [], explicitLen: getArrMaxLen(value), dyn: !!value.dyn });
        else Object.assign(out, { k: 'obj', id: ++objSeq, props: [] });
        const source = array ? value : value.own ?? value;
        if (!['obj', 'arr'].includes(source.k)) return out;
        // Snapshot names, then re-check ownership/enumerability on the live
        // object. An earlier getter can delete or change any later property.
        const { entries, dyn, dynVal } = enumerablePropsOf(source);
        const keys = Object.create(null);
        for (const [key] of entries) if (typeof key !== 'symbol') keys[key] = true;
        for (const key of Object.keys(keys)) {
          const index = array && arrayIndex(key);
          const store = index || !array ? source : source.own;
          if (store?.hidden?.has(key) || (index ? getArrayElem(source, Number(key))?.hole
            : !materializeObj(store).m.has(key))) continue;
          const val = copy(read(value, key));
          if (index) setArrayElem(out, Number(key), val);
          else ownProperties(out, fn, d).props.push({ key, val });
        }
        if (dyn && dynVal) {
          const val = copy(dynVal);
          if (array) Object.assign(out, { dynPushedVal: val, dynPushedFrom: source.dynPushedFrom });
          else out.props.push({ dyn: true, val });
        }
      }
      return out;
    };
    try { return { value: copy(input), uncertain }; }
    catch (error) {
      if (error !== invalid) throw error;
      return { invalid: true };
    }
  }

  function propertyKey(value) {
    if (value?.k === 'symbol') return value.value;
    const key = primitive(value);
    return key === unknownPrimitive ? null : String(key);
  }

  function evalExpr(e, env, modCtx, depth = 0) {
    if (!e || typeof e !== 'object' || depth > 10) return { k: 'dyn' };
    if (Object.prototype.hasOwnProperty.call(e, '__retVal') && e.__retVal) {
      return e.__retVal;
    }
    if (e.type === 'ChainExpression') return evalExpr(e.expression, env, modCtx, depth + 1);
    if (e.type === P) {
      const v = lookupEnv(env, e.name);
      if (v !== undefined) return v;
      if (['Number', 'String', 'Boolean'].includes(e.name)) return { k: 'coerce', op: e.name };
      if (['EventTarget', 'Event'].includes(e.name)) return { k: 'event_ctor', name: e.name };
      if (e.name === 'undefined') return { k: 'undef' };
      if (intrinsics.has(e.name)) return { k: 'intrinsic', name: e.name };
      if (e.name === 'Math') return { k: 'math' };
      if (e.name === 'structuredClone') return { k: 'clone' };
      if (e.name === 'process') return builtinNamespaceForSpec('process', true);
      if (e.name === 'Object') return { k: 'nobj_ctor' };
      if (e.name === 'Reflect') return { k: 'nrefl' };
      if (e.name === 'URL') return { k: 'url_ctor' };
      if (schedulers.has(e.name)) return { k: 'schedule', op: e.name };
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
          nsVal = modCtx.resolveLocalImportedVal(modCtx.modHref, sp, '*ns*');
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
      if (!e.computed) {
        return propVal(obj, propKeyName(e.property), modCtx);
      }
      const kv = evalExpr(e.property, env, modCtx, depth + 1);
      const kInfo = extractPropKeysFromVal(kv, e.property, true);
      let acc = kInfo.hasDynKey ? indexedValues(obj) : null;
      for (const ck of kInfo.keys) {
        const pv = propVal(obj, ck, modCtx);
        acc = acc ? mergeBranchVals(acc, pv) : pv;
      }
      return acc ?? { k: 'dyn' };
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
          return unwrapPromStaticResolve(v0);
        }
        if (cal.op === 'reject') {
          const r0 = arg0Known ? argVals[0] : { k: 'undef' };
          return { k: 'prom', val: { k: 'undef' }, rejVal: r0, state: 'rejected' };
        }
        if (cal.op === 'all' && arg0Known && argVals[0]) {
          return evalPromAllFromInput(argVals[0], env?.f ?? 0, env?.d ?? 0);
        }
        if ((cal.op === 'race' || cal.op === 'any') && arg0Known && argVals[0]) {
          return evalPromRaceOrAnyFromInput(cal.op, argVals[0]);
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
        const bn = sp ? builtinNamespaceForSpec(sp, true) : null;
        if (bn) return bn;
      }
      if (cal?.k === 'get_builtin' && arg0Known) {
        const sp = argVals[0]?.k === 'str' ? argVals[0].v : null;
        const bn = sp ? builtinNamespaceForSpec(sp, true) : null;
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
    if (e.type === dt && e.operator === 'typeof') {
      const value = evalExpr(e.argument, env, modCtx, depth + 1);
      if (callable(value)) return { k: 'str', v: 'function' };
      if (value.k === 'undef') return { k: 'str', v: 'undefined' };
    }
    if (e.type === dt && e.operator === '!') {
      const test = isShortCircuitSkip('||', evalExpr(e.argument, env, modCtx, depth + 1));
      if (test !== null) return { k: 'prim', bool: !test };
    }
    if (e.type === Hn && e.operator === 'instanceof') {
      const value = evalExpr(e.left, env, modCtx, depth + 1);
      const ctor = evalExpr(e.right, env, modCtx, depth + 1);
      return instanceOf(value, ctor);
    }
    if (e.type === Hn && ['===', '!==', '==', '!=', '<', '>', '<=', '>='].includes(e.operator)) {
      const left = evalExpr(e.left, env, modCtx, depth + 1);
      const right = evalExpr(e.right, env, modCtx, depth + 1);
      if (left === right && ['obj', 'arr', 'prom', 'timer', 'instance', 'event', 'events', 'fn', 'collection_iter', 'interval'].includes(left.k) && ['===', '!==', '==', '!='].includes(e.operator)) {
        return { k: 'prim', bool: !e.operator.startsWith('!') };
      }
      if (left.identity && right.identity && ['===', '!==', '==', '!='].includes(e.operator)) {
        return { k: 'prim', bool: (left.identity === right.identity) !== e.operator.startsWith('!') };
      }
      const l = primitive(left);
      const r = primitive(right);
      if (l !== unknownPrimitive && r !== unknownPrimitive) {
        const bool = { '===': l === r, '!==': l !== r, '==': l == r, '!=': l != r,
          '<': l < r, '>': l > r, '<=': l <= r, '>=': l >= r }[e.operator];
        return { k: 'prim', bool };
      }
    }
    if (e.type === Hn && (e.operator === '+' || e.operator === '-')) {
      const lv = evalExpr(e.left, env, modCtx, depth + 1);
      const rv = evalExpr(e.right, env, modCtx, depth + 1);
      const lList = lv?.k === 'choice' ? lv.vals : [lv];
      const rList = rv?.k === 'choice' ? rv.vals : [rv];
      if (e.operator === '+' && lList.some((x) => x?.k === 'str') && rList.some((x) => x?.k === 'str')) {
        let strAcc = null;
        for (const lo of lList) {
          for (const ro of rList) {
            const cur = lo?.k === 'str' && ro?.k === 'str' ? { k: 'str', v: lo.v + ro.v } : { k: 'dyn' };
            strAcc = strAcc ? mergeBranchVals(strAcc, cur) : cur;
          }
        }
        if (strAcc) return strAcc;
      }
      if (
        lList.every((x) => x?.k === 'prim' && typeof x.num === 'number') &&
        rList.every((x) => x?.k === 'prim' && typeof x.num === 'number')
      ) {
        let numAcc = null;
        for (const lo of lList) {
          for (const ro of rList) {
            const cur = { k: 'prim', num: e.operator === '+' ? lo.num + ro.num : lo.num - ro.num };
            numAcc = numAcc ? mergeBranchVals(numAcc, cur) : cur;
          }
        }
        if (numAcc) return numAcc;
      }
    }
    if (e.type === le && e.regex) return { k: 'instance', name: 'RegExp', source: wrapKey(e.regex.pattern), flags: wrapKey(e.regex.flags) };
    if (e.type === le && typeof e.value === 'number') return { k: 'prim', num: e.value };
    if (e.type === le && typeof e.value === 'bigint') return { k: 'prim', bigint: e.value };
    if (e.type === le && e.value === null) return { k: 'prim', isNull: true };
    if (e.type === le && typeof e.value === 'boolean') return { k: 'prim', bool: e.value };
    if (isPrimExpr(e)) return { k: 'prim' };
    if (e.type === mt) {
      const arrObj = {
        k: 'arr',
        id: ++objSeq,
        fn: env?.f ?? 0,
        d: env?.d ?? 0,
        elems: [],
        sparse: null,
        dyn: false,
        explicitLen: 0,
      };
      for (const el of e.elements ?? []) {
        const spread = el?.type === Xt ? arrayArgument(evalExpr(el.argument, env, modCtx, depth + 1)) : null;
        const src = !spread ? { elems: [el ? evalExpr(el, env, modCtx, depth + 1) : { k: 'undef', hole: true }] }
          : spread.k === 'str' ? { elems: Array.from(spread.v, (v) => ({ k: 'str', v })) }
          : spread.k === 'arr' ? spread : { elems: [], dyn: true };
        if (!arrObj.dyn) copyArrayInto(arrObj, getArrMaxLen(arrObj), src);
        else {
          arrObj.dynPushedFrom ??= getArrMinLen(arrObj);
          for (const val of getArraySpreadInfo(src).items) {
            arrObj.dynPushedVal = mergeBranchVals(arrObj.dynPushedVal, val);
          }
          arrObj.minLen += getArrMinLen(src);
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
          if (ep.dyn) props.push({ dyn: true, val: ep.dynVal });
          for (const [qk, qv] of ep.entries) props.push({ key: qk, val: qv });
        } else if (d?.type === Gn) {
          let key = null;
          if (d.computed) {
            const kv = evalExpr(d.key, env, modCtx, depth + 1);
            key = kv.k === 'str' ? kv.v : propKeyName(d.key);
          } else {
            key = propKeyName(d.key);
          }
          const val = evalExpr(d.value, env, modCtx, depth + 1);
          props.push(key === null ? { dyn: true, val } : { key, val });
        }
      }
      return { k: 'obj', id: ++objSeq, fn: env?.f ?? 0, d: env?.d ?? 0, props };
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

  function unwrapPromStaticResolve(v0) {
    const opts = v0?.k === 'choice' ? v0.vals : [v0 ?? { k: 'undef' }];
    if (opts.length === 1 && opts[0]?.k === 'prom') return opts[0];
    const fulVals = [];
    const rejVals = [];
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
  }

  function evalPromAllFromArr(srcArr, fnOwner, condDepth = 0) {
    const unwrapped = {
      ...snapshotArrayVal(srcArr), id: ++objSeq, fn: fnOwner, d: condDepth,
    };
    const rejList = [];
    let anyDefRejected = false;
    for (const [idx, el] of [...srcArr.elems.entries(), ...(srcArr.sparse ?? [])]) {
      const opts = el?.k === 'choice' ? el.vals : [el];
      const elemFul = [];
      let allOptRejected = opts.length > 0;
      for (const opt of opts) {
        if (opt?.k === 'prom') {
          if (opt.state !== 'rejected') {
            elemFul.push(opt.val ?? { k: 'undef' });
            allOptRejected = false;
          }
          if (opt.state !== 'fulfilled') {
            rejList.push(opt.rejVal ?? { k: 'dyn' });
          }
        } else {
          elemFul.push(opt ?? { k: 'undef' });
          allOptRejected = false;
        }
      }
      if (allOptRejected) anyDefRejected = true;
      setArrayElem(unwrapped, idx, elemFul.length ? elemFul.reduce((a, b) => mergeBranchVals(a, b)) : { k: 'undef' });
    }
    if (srcArr.dyn) rejList.push({ k: 'dyn' });
    const state = anyDefRejected ? 'rejected' : rejList.length === 0 ? 'fulfilled' : 'maybe';
    const rejVal = rejList.length === 0 ? { k: 'undef' } : rejList.reduce((a, b) => mergeBranchVals(a, b));
    return {
      k: 'prom',
      val: unwrapped,
      rejVal,
      state,
    };
  }

  function evalPromRaceOrAnyFromArr(op, srcArr) {
    const spInfo = getArraySpreadInfo(srcArr);
    if (spInfo.items.length === 0 && !spInfo.hasDynTail) {
      return op === 'any'
        ? { k: 'prom', val: { k: 'undef' }, rejVal: { k: 'dyn' }, state: 'rejected' }
        : { k: 'prom', val: { k: 'dyn' }, rejVal: { k: 'dyn' }, state: 'maybe' };
    }
    const fulList = [];
    const rejList = [];
    let allDefRejected = spInfo.items.length > 0 && !spInfo.hasDynTail;
    for (const el of spInfo.items) {
      const opts = el?.k === 'choice' ? el.vals : [el];
      for (const opt of opts) {
        if (opt?.k === 'prom') {
          if (opt.state !== 'rejected') {
            fulList.push(opt.val ?? { k: 'undef' });
            allDefRejected = false;
          }
          if (opt.state !== 'fulfilled') {
            rejList.push(opt.rejVal ?? { k: 'dyn' });
          }
        } else {
          fulList.push(opt ?? { k: 'undef' });
          allDefRejected = false;
        }
      }
    }
    if (spInfo.hasDynTail) {
      fulList.push({ k: 'dyn' });
      rejList.push({ k: 'dyn' });
    }
    if (op === 'any') {
      if (allDefRejected) return { k: 'prom', val: { k: 'undef' }, rejVal: { k: 'dyn' }, state: 'rejected' };
      const val = fulList.length === 0 ? { k: 'dyn' } : fulList.reduce((a, b) => mergeBranchVals(a, b));
      return {
        k: 'prom',
        val,
        rejVal: rejList.length === 0 ? { k: 'undef' } : { k: 'dyn' },
        state: rejList.length === 0 ? 'fulfilled' : 'maybe',
      };
    }
    const val = fulList.length === 0 ? { k: 'undef' } : fulList.reduce((a, b) => mergeBranchVals(a, b));
    const rejVal = rejList.length === 0 ? { k: 'undef' } : rejList.reduce((a, b) => mergeBranchVals(a, b));
    const state =
      fulList.length > 0 && rejList.length === 0
        ? 'fulfilled'
        : rejList.length > 0 && fulList.length === 0
          ? 'rejected'
          : 'maybe';
    return { k: 'prom', val, rejVal, state };
  }

  function extractPropKeysFromVal(kv, propNode, computed) {
    if (!computed) {
      const k = propKeyName(propNode);
      return { keys: k !== null ? [k] : [], hasDynKey: k === null };
    }
    const keys = [];
    let hasDynKey = false;
    const visit = (v) => {
      if (!v) {
        hasDynKey = true;
        return;
      }
      if (v.k === 'choice') {
        for (const opt of v.vals) visit(opt);
        return;
      }
      const key = propertyKey(v);
      if (key === null) hasDynKey = true;
      else if (!keys.includes(key)) keys.push(key);
    };
    visit(kv);
    return { keys, hasDynKey };
  }

  function evalPromAllFromInput(a0, fnOwner, condDepth = 0) {
    const opts = a0?.k === 'choice' ? a0.vals : [a0];
    const proms = [];
    for (const opt of opts) {
      if (opt?.k === 'arr') proms.push(evalPromAllFromArr(opt, fnOwner, condDepth));
      else proms.push({ k: 'prom', val: { k: 'dyn' }, rejVal: { k: 'dyn' }, state: 'maybe' });
    }
    if (proms.length === 1) return proms[0];
    return unwrapPromStaticResolve({ k: 'choice', vals: proms });
  }

  function evalPromRaceOrAnyFromInput(op, a0) {
    const opts = a0?.k === 'choice' ? a0.vals : [a0];
    const proms = [];
    for (const opt of opts) {
      if (opt?.k === 'arr') proms.push(evalPromRaceOrAnyFromArr(op, opt));
      else proms.push({ k: 'prom', val: { k: 'dyn' }, rejVal: { k: 'dyn' }, state: 'maybe' });
    }
    if (proms.length === 1) return proms[0];
    return unwrapPromStaticResolve({ k: 'choice', vals: proms });
  }

  function writeCapturedTargetRef(targetVal, keyInfo, val, fnOwner, condDepth, dead) {
    if (dead || !targetVal) return;
    const rawTargets = targetVal.k === 'choice' ? targetVal.vals : [targetVal];
    for (const target of rawTargets) {
      if (target?.k !== 'events' || !target.signal) continue;
      for (const key of keyInfo.keys) {
        if (key !== 'onabort') continue;
        const name = key.slice(2);
        // Node keeps the slot when a property is cleared or replaced. A new
        // record preserves snapshots while the slot identity survives dispatch.
        const index = target.listeners.findIndex(l => l.property && l.name === name);
        const slot = target.listeners[index]?.slot ?? {};
        const listener = { name, slot, property: true, cb: val };
        markWrite(target);
        if (index < 0) target.listeners.push(listener);
        else target.listeners[index] = listener;
      }
    }
    for (const target of rawTargets) {
      if (target?.k === 'arr' && keyInfo.keys.length && keyInfo.keys.every(key => key !== 'length' && !arrayIndex(key))) {
        writeCapturedTargetRef(ownProperties(target, fnOwner, condDepth), keyInfo, val, fnOwner, condDepth, false);
        return;
      }
      if (target?.k === 'arr' || target?.k === 'obj') continue;
      if (!target?.own && !['events', 'event', 'instance', 'fn'].includes(target?.k)) continue;
      const keys = keyInfo.keys.filter(key => !(target.signal === true && key === 'onabort'));
      if (!keys.length && !keyInfo.hasDynKey) continue;
      const own = ownProperties(target, fnOwner, condDepth);
      writeCapturedTargetRef(own, { ...keyInfo, keys }, val, fnOwner, condDepth, false);
    }
    const validTargets = rawTargets.filter((t) => (t?.k === 'obj' || t?.k === 'arr') && t.fn === fnOwner);
    if (validTargets.length === 0) return;
    const { keys, hasDynKey } = keyInfo;
    const multiTargetOrKey = rawTargets.length > 1 || keys.length > 1 || hasDynKey;
    for (const target of validTargets) {
      if (hasDynKey) markWrite(target);
      for (const key of keys) {
        markWrite(target, target.k === 'obj' ? key : key === 'length' ? 'len' : /^\d+$/.test(key) ? Number(key) : anyKey);
      }
      const isWeak = multiTargetOrKey || condDepth > (target.d ?? 0);
      if (target.k === 'arr') {
        if (keys.length === 1 && !hasDynKey && keys[0] === 'length') {
          if (!isWeak && Number.isInteger(val?.num) && val.num >= 0) {
            if (val.num < target.elems.length) {
              target.elems.length = val.num;
            }
            if (target.sparse) {
              for (const sk of [...target.sparse.keys()]) {
                if (sk >= val.num) target.sparse.delete(sk);
              }
            }
            target.explicitLen = val.num;
            delete target.minLen;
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
            target.minLen = 0;
            target.dyn = true;
          }
          continue;
        }
        const intKeys = keys.filter((k) => /^\d+$/.test(k)).map((k) => Number(k));
        if (!isWeak && !hasDynKey && intKeys.length === 1) {
          setArrayElem(target, intKeys[0], val);
          if (val?.k !== 'del' && target.minLen !== undefined && intKeys[0] >= target.minLen) {
            target.minLen = Math.min(getArrMaxLen(target), Math.max(target.minLen, intKeys[0] + 1));
            if (target.minLen === getArrMaxLen(target)) delete target.minLen;
          }
        } else {
          for (const ik of intKeys) {
            const prev = getArrayElem(target, ik);
            const effVal = val?.k === 'del' ? { k: 'undef' } : val;
            setArrayElem(target, ik, mergeBranchVals(prev, effVal));
          }
          if (hasDynKey || intKeys.length !== keys.length) {
            target.dyn = true;
            delete target.explicitLen;
            if (val && val.k !== 'del') {
              target.dynPushedFrom = 0;
              target.dynPushedVal = target.dynPushedVal ? mergeBranchVals(target.dynPushedVal, val) : val;
            }
          }
        }
        continue;
      }
      // target.k === 'obj'
      if (!isWeak && !hasDynKey && keys.length === 1) {
        target.props.push({ key: keys[0], val });
      } else {
        const snap = keys.length > 0 ? materializeObj(target) : null;
        if (hasDynKey) {
          target.props.push({ dyn: true, val });
        }
        for (const k of keys) {
          const prev = snap ? (snap.m.get(k) ?? (snap.dyn ? { k: 'dyn' } : { k: 'undef' })) : { k: 'dyn' };
          const effVal = val?.k === 'del' ? { k: 'undef' } : val;
          target.props.push({ key: k, val: mergeBranchVals(prev, effVal) });
        }
      }
    }
  }

  function mutateMemberProp(memberNode, val, env, fnOwner, condDepth, dead, modCtx) {
    if (dead || memberNode?.type !== Be) return;
    const targetVal = evalExpr(memberNode.object, env, modCtx);
    const kv = memberNode.computed ? evalExpr(memberNode.property, env, modCtx) : null;
    const keyInfo = extractPropKeysFromVal(kv, memberNode.property, !!memberNode.computed);
    writeCapturedTargetRef(targetVal, keyInfo, val, fnOwner, condDepth, dead);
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
    if (stmt.__terminates || stmt.expression?.__terminates) return true;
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
      if (stmt.test?.type === le || stmt.__branch !== undefined) {
        return mustTerminate((stmt.__branch ?? stmt.test.value) ? stmt.consequent : stmt.alternate, loopDepth, switchDepth, tryCatchDepth, labels);
      }
      return (
        !!stmt.alternate &&
        mustTerminate(stmt.consequent, loopDepth, switchDepth, tryCatchDepth, labels) &&
        mustTerminate(stmt.alternate, loopDepth, switchDepth, tryCatchDepth, labels)
      );
    }
    if (stmt.type === yt) {
      if (stmt.__terminates) return true;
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
      if (stmt.test?.type === le || stmt.__branch !== undefined) {
        return mustExitLoopFirstIter(
          (stmt.__branch ?? stmt.test.value) ? stmt.consequent : stmt.alternate,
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
    if (stmt.type === ht && (stmt.test?.type === le || stmt.__branch !== undefined)) {
      return mayJumpOut((stmt.__branch ?? stmt.test.value) ? stmt.consequent : stmt.alternate, forUpdateMode, ownLabel, loopDepth, switchDepth, tryDepth, labels);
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

  function hasLoadSite(node) {
    if (!node?.type) return false;
    if (node.type === Rn) return node.specifiers.some(s =>
      s.imported?.name === 'createRequire' && s.local.name !== 'createRequire');
    // require.resolve.paths() only computes search directories.
    if (node.type === Be && node.property.name === 'paths' && node.object?.property?.name === 'resolve' &&
        node.object.object?.callee?.name === 'createRequire') return node.object.object.arguments.some(hasLoadSite);
    if (node.type === Be && node.object?.type === 'MetaProperty' && node.property.name === 'resolve') return true;
    if (node.type === zn || (node.type === P && ['require', 'createRequire', 'getBuiltinModule'].includes(node.name))) return true;
    return Object.keys(node).some((k) => !k.startsWith('__') &&
      (Array.isArray(node[k]) ? node[k].some(hasLoadSite) : hasLoadSite(node[k])));
  }

  // A suspended interpreter iterator cannot be cloned. Replay its decision
  // prefix from the module entry instead. Every path owns its frames, resolver
  // locks, reactions and queues. Only dependency observations cross paths.
  function analyzeAst(ast, mode, moduleFilePath, resolveLocalImportedVal = null) {
    let result;
    const targets = [options.platform ?? 'linux'];
    for (const platform of targets) {
      const paths = [[]];
      // Spend replay budget where there are dynamic dependencies. Large
      // libraries without load sites still get normal abstract branch joins.
      const limit = hasLoadSite(ast) ? (ast.end <= 16384 ? 16 : 2) : 1;
      for (const prefix of paths) {
        if (result) clearAstAnnotations(ast);
        const taken = [];
        const choose = (count) => {
          if (taken.length < prefix.length) {
            const index = prefix[taken.length];
            taken.push(index);
            return index;
          }
          if (paths.length + count - 1 > limit) return undefined;
          for (let i = 1; i < count; i++) paths.push([...taken, i]);
          taken.push(0);
          return 0;
        };
        const target = () => {
          if (!options.platform && targets.length === 1) targets.push('darwin', 'win32');
          return platform;
        };
        const path = analyzePath(ast, mode, moduleFilePath, resolveLocalImportedVal, target, choose);
        if (!result) result = path;
        else {
          result.mayLoad ||= path.mayLoad;
          for (const key of ['esmSpecs', 'cjsRequireSpecs', 'cjsResolveSpecs', 'builtinProbes', 'modErrors']) {
            result[key].push(...path[key]);
          }
          for (const [key, value] of path.exportedValMap) {
            result.exportedValMap.set(key, mergeBranchVals(result.exportedValMap.get(key), value));
          }
        }
      }
    }
    return result;
  }

  function analyzePath(ast, mode, moduleFilePath, resolveLocalImportedVal, target, replayChoice) {
    // A summary represents all paths at once. Use branch joins during its
    // transfer so replay decisions cannot exclude a feasible combination.
    let summarizing = false;
    const choose = count => summarizing ? undefined : replayChoice(count);
    const isModule = mode === 'module';
    const isCjs = mode === 'cjs';
    const modPath = moduleFilePath ? A.resolve(moduleFilePath) : null;
    const modDir = modPath ? A.dirname(modPath) : null;
    const modHref = resolveLocalImportedVal?.href ?? (modPath ? ge(modPath).href : null);
    const rootModCtx = {
      modPath, modDir, modHref, errors: [], resolveLocalImportedVal,
      get platform() { return target(); },
    };
    let activeModCtx = rootModCtx;

    let entryStart = -1;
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
    const containsAwait = (node) => {
      if (!node?.type || [be, je, Oe].includes(node.type)) return false;
      if (node.type === In || (node.type === Ke && node.await)) return true;
      return Object.keys(node).some((k) => {
        if (k.startsWith('__')) return false;
        const child = node[k];
        return Array.isArray(child) ? child.some(containsAwait) : containsAwait(child);
      });
    };
    const hasTopLevelAwait = isModule && containsAwait(ast);
    const traceLoops = hasLoadSite(ast);

    if (isModule) {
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
                if (bns) preboundImports.set(sp.local.name, bns.defaultExport);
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
                  const ns = resolveLocalImportedVal(modHref, spec, '*ns*');
                  if (ns) preboundImports.set(sp.local.name, ns);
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
    let activeCompletion = null;
    let activeReturnSettleBucket = null;
    let activeThrowSettleBucket = null;
    let activeThrowBucket = null;
    let activeTryCatchDepth = 0;
    let activeTryCatchFrame = null;
    let activeSyncSettlements = new Map();
    let activeMaybeDeferredSettleIds = new Set();
    let activeOwnExecSettlement = null;
    let activeAsyncSuspended = false;
    let activeAsyncMaybeSuspended = false;
    let microtaskQueue = [];
    let ticks = [];
    let inCheckpoint = isModule;
    let reactionLists = new Map();
    let timers = [];
    let external = [];
    let virtualTime = 0;
    let jobsLeft = 4096;
    let turn = 0;
    let branchUncertainDepth = 0;
    let activeGenState = null;
    let activeGenInstance = null;
    const activeGenStack = new Map();
    let topModuleEnv = null;
    let cjsModule;
    const allFns = [];
    const registeredHandlers = new Set();
    const calledFnNodes = new Set();

    const captureSettleStatesMap = (syncMap) => {
      const m = new Map();
      for (const [id, stObj] of syncMap) {
        m.set(id, stObj.state);
      }
      return m;
    };

    const restoreSettleStatesMap = (syncMap, savedStates) => {
      if (!savedStates) return;
      for (const [id, stObj] of syncMap) {
        if (savedStates.has(id)) stObj.state = savedStates.get(id);
      }
    };

    const mergeSettleStatesMaps = (syncMap, stateMaps) => {
      if (!stateMaps || stateMaps.length === 0) return;
      for (const [id, stObj] of syncMap) {
        const list = [];
        for (const sm of stateMaps) {
          if (sm && sm.has(id)) list.push(sm.get(id));
        }
        if (list.length > 0) {
          if (list.every((s) => s === 'settled')) stObj.state = 'settled';
          else if (list.every((s) => s === 'unsettled')) stObj.state = 'unsettled';
          else stObj.state = 'maybe';
        }
      }
    };

    const recordThrowSite = (thrownVal, customSnaps = null) => {
      if (activeTryCatchFrame !== null) {
        activeTryCatchFrame.caughtVals.push(thrownVal ?? { k: 'dyn' });
        if (customSnaps && customSnaps.length > 0) {
          activeTryCatchFrame.caughtSnaps.push(...customSnaps);
        } else {
          activeTryCatchFrame.caughtSnaps.push(
            createStateSnapshot(activeTryCatchFrame.tryEnv, activeTryCatchFrame.tryFnOwner)
          );
        }
        if (!activeTryCatchFrame.isAsyncFnRootFrame) {
          return;
        }
      }
      const alreadySettledOwn = activeOwnExecSettlement && activeOwnExecSettlement.state === 'settled';
      if (activeThrowBucket && activeTryCatchDepth === 0 && !alreadySettledOwn) {
        activeThrowBucket.push(thrownVal ?? { k: 'undef' });
      }
      if (activeThrowSettleBucket && activeTryCatchDepth === 0 && !activeAsyncSuspended) {
        const m = captureSettleStatesMap(activeSyncSettlements);
        if (activeOwnExecSettlement && m.has(activeOwnExecSettlement.id)) {
          m.set(activeOwnExecSettlement.id, 'settled');
        }
        activeThrowSettleBucket.push(m);
      }
    };

    // Keep holes and length ranges until positional parameters have been bound.
    // In particular, getArraySpreadInfo is an iteration summary, not an argument list.
    const sliceArray = (src, offset, fn, d) => {
      const len = Math.max(0, getArrMaxLen(src) - offset);
      const minLen = Math.max(0, getArrMinLen(src) - offset);
      const dst = { k: 'arr', id: ++objSeq, fn, d, elems: [], dyn: src.dyn };
      if (!src.dyn) dst.explicitLen = len;
      if (src.lengths) dst.lengths = [...new Set(src.lengths.map((n) => Math.max(0, n - offset)))];
      if (src.dyn || minLen < len) dst.minLen = minLen;
      for (let i = offset; i < src.elems.length; i++) setArrayElem(dst, i - offset, src.elems[i]);
      for (const [i, val] of src.sparse ?? []) {
        if (i >= offset) setArrayElem(dst, i - offset, val);
      }
      if (src.dynPushedVal) {
        dst.dynPushedVal = src.dynPushedVal;
        dst.dynPushedFrom = Math.max(0, (src.dynPushedFrom ?? 0) - offset);
      }
      return dst;
    };

    const callArguments = (nodes, env, ctx, fn, d) => {
      const args = { k: 'arr', id: ++objSeq, fn, d, elems: [], dyn: false, explicitLen: 0 };
      for (const node of nodes) {
        const spread = node?.type === '__ArrSpread' ? node.arr :
          node?.type === Xt ? arrayArgument(evalExpr(node.argument, env, ctx)) : null;
        if (spread && spread.k !== 'arr' && spread.k !== 'str') {
          args.minLen = getArrMinLen(args);
          args.dyn = true;
          delete args.explicitLen;
          continue;
        }
        const src = spread?.k === 'arr' ? spread : {
          elems: spread ? Array.from(spread.v, (v) => ({ k: 'str', v })) :
            [node ? evalExpr(node, env, ctx) : { k: 'undef' }],
        };
        if (!args.dyn) {
          copyArrayInto(args, getArrMaxLen(args), src);
        } else {
          args.dynPushedFrom ??= getArrMinLen(args);
          for (const val of getArraySpreadInfo(src).items) {
            args.dynPushedVal = mergeBranchVals(args.dynPushedVal, val);
          }
          args.minLen += getArrMinLen(src);
        }
      }
      return args;
    };

    const spreadArgument = (arr) => ({ type: '__ArrSpread', arr: snapshotArrayVal(arr) });
    const flattenCallArgNodes = (nodes, env, ctx) => {
      if (!nodes.some((n) => n?.type === '__ArrSpread' || n?.type === Xt)) return nodes;
      const arr = callArguments(nodes, env, ctx, env.f, env.d);
      const out = [];
      for (let i = 0; i < Math.min(getArrMaxLen(arr), MAX_ARRAY_SPREAD); i++) {
        out.push({ type: '__Val', __retVal: getArrayElem(arr, i) });
      }
      if (arr.dyn || getArrMaxLen(arr) > MAX_ARRAY_SPREAD) {
        out.push({ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } });
      }
      return out;
    };

    const walkStmts = function* (stmts, fnOwner, condDepth, lexEnv, varEnv, dead, callDepth) {
      let curDepth = condDepth;
      let isDead = dead;
      const resources = [];
      for (const s of stmts ?? []) {
        const rawDecl = unwrapExportDecl(s);
        yield* walkNode(s, fnOwner, curDepth, lexEnv, varEnv, rawDecl?.type === be ? false : isDead, callDepth);
        if (!isDead) {
          if (s.kind === 'using' || s.kind === 'await using') {
            for (const decl of s.declarations) {
              const value = lookupEnv(lexEnv, decl.id.name);
              if (value?.k === 'timer') resources.push(value);
            }
          }
          if (mustTerminate(s)) isDead = true;
          else if (mayJumpOut(s, 0) && !(activeCompletion && s.type === ht)) curDepth += 1;
        }
      }
      for (const timer of resources.reverse()) cancelTimer(timer);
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
        n.type === In ||
        (n.type === Ke && n.await) ||
        n.type === Jt ||
        n.type === Ut ||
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

    const generatorState = (g) => ({
      frame: g.frame,
      blocks: new Map(g.blocks),
      step: g.step,
      possibleSteps: g.possibleSteps?.slice(),
      done: g.done,
      lastYielded: g.lastYielded,
      lastYieldedVal: g.lastYieldedVal,
      lastStepHasReturn: g.lastStepHasReturn,
      pendingReturn: g.pendingReturn,
      exhaustYieldedVal: g.exhaustYieldedVal,
      resumeVals: new Map(g.resumeVals),
      pendingFinalizers: g.pendingFinalizers?.map((fin) => ({ ...fin })),
      delegatedMap: new Map(Array.from(g.delegatedMap, ([node, st]) => [node, { ...st }])),
    });

    const createStateSnapshot = (lexStart, fnOwner, includeClosures = false, otherRoots = []) => {
      const vars = [];
      const objs = new Map();
      const arrs = new Map();
      const gens = new Map();
      const mutable = new Map();
      const visitComposite = (cv) => {
        if (!cv) return;
        if (cv.k === 'choice') {
          for (const opt of cv.vals) visitComposite(opt);
          return;
        }
        if (includeClosures && (cv.k === 'fn' || cv.k === 'live')) {
          for (let sc = cv.env; sc && sc.f === fnOwner && !varMap.has(sc); sc = sc.p) visitScope(sc);
        }
        if (cv.k === 'gen' && !gens.has(cv)) {
          gens.set(cv, generatorState(cv));
          if (cv.frame) {
            visitScope(cv.frame.paramEnv);
            visitScope(cv.frame.bodyEnv);
          }
          for (const sc of cv.blocks?.values() ?? []) visitScope(sc);
          for (const st of cv.delegatedMap.values()) visitComposite(st.val);
          for (const vl of cv.resumeVals?.values() ?? []) visitComposite(vl);
          return;
        }
        if (cv.buffer) visitComposite(cv.buffer);
        if (cv.k === 'instance' && cv.signal) visitComposite(cv.signal);
        if (mutable.has(cv)) return;
        if (cv.own && !objs.has(cv.own)) visitComposite(cv.own);
        if (cv.name === 'ArrayBuffer') {
          mutable.set(cv, { detached: !!cv.detached });
        } else if (cv.k === 'events') {
          mutable.set(cv, { aborted: cv.aborted, reason: cv.reason,
            listeners: cv.listeners.slice(), subscribers: cv.subscribers.slice() });
          visitComposite(cv.reason);
          cv.subscribers.forEach(visitComposite);
          for (const listener of cv.listeners) {
            visitComposite(listener.cb);
            visitComposite(listener.signal);
          }
        } else if (cv.k === 'timer') {
          mutable.set(cv, { active: cv.active, refed: cv.refed, cancelled: cv.cancelled });
        } else if (cv.name === 'URLSearchParams' && cv.k === 'instance') {
          mutable.set(cv, { query: cv.query });
        } else if (cv.k === 'collection_iter') {
          mutable.set(cv, { cursor: cv.cursor, done: cv.done });
          visitComposite(cv.target);
        } else if (cv.collection) {
          mutable.set(cv, { collection: copyEntries(cv.collection), uncertain: cv.uncertain });
          for (const [key, value] of entryMap(cv.collection)) {
            visitComposite(key);
            visitComposite(value);
          }
        }
        if (cv.fn !== fnOwner) return;
        if (cv.k === 'obj' && !objs.has(cv)) {
          objs.set(cv, cv.props.slice());
          for (const pr of cv.props) visitComposite(pr.val);
        } else if (cv.k === 'arr' && !arrs.has(cv)) {
          arrs.set(cv, {
            elems: cv.elems.slice(),
            lengths: cv.lengths,
            sparse: cv.sparse ? new Map(cv.sparse) : null,
            dyn: !!cv.dyn,
            explicitLen: cv.explicitLen,
            minLen: cv.minLen,
            dynPushedVal: cv.dynPushedVal,
            dynPushedFrom: cv.dynPushedFrom,
          });
          for (const el of cv.elems) visitComposite(el);
          if (cv.sparse) {
            for (const sv of cv.sparse.values()) visitComposite(sv);
          }
          if (cv.dynPushedVal) visitComposite(cv.dynPushedVal);
        }
      };
      const varMap = new Map();
      const visitScope = (sc) => {
        if (varMap.has(sc)) return;
        const copy = new Map(sc.m);
        vars.push([sc, copy]);
        varMap.set(sc, copy);
        for (const vl of copy.values()) visitComposite(vl);
      };
      for (let sc = lexStart; sc && sc.f === fnOwner; sc = sc.p) visitScope(sc);
      for (const root of otherRoots) visitComposite(root);
      return {
        vars,
        varMap,
        dirty: mergeDirty(activeDirty),
        turn,
        pending: microtaskQueue.slice(), ticks: ticks.slice(), inCheckpoint,
        timers: timers.slice(),
        external: external.slice(),
        reactions: new Map(reactionLists),
        objs,
        arrs,
        mutable,
        gens,
        syncSettlements: new Map(activeSyncSettlements),
        promSettleStates: captureSettleStatesMap(activeSyncSettlements),
        asyncSuspended: activeAsyncSuspended,
        asyncMaybeSuspended: activeAsyncMaybeSuspended,
      };
    };

    const restoreStateSnapshot = (snap) => {
      activeDirty = mergeDirty(snap.dirty);
      if (snap.turn === turn) {
        microtaskQueue = snap.pending.slice();
        ticks = snap.ticks.slice();
        inCheckpoint = snap.inCheckpoint;
        timers = snap.timers.slice();
        external = snap.external.slice();
        reactionLists = new Map(snap.reactions);
      }
      if (snap.syncSettlements) {
        activeSyncSettlements = new Map(snap.syncSettlements);
        restoreSettleStatesMap(activeSyncSettlements, snap.promSettleStates);
      }
      if (snap.asyncSuspended !== undefined) activeAsyncSuspended = snap.asyncSuspended;
      if (snap.asyncMaybeSuspended !== undefined) activeAsyncMaybeSuspended = snap.asyncMaybeSuspended;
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
        av.lengths = st.lengths;
        if (st.explicitLen !== undefined) av.explicitLen = st.explicitLen;
        else delete av.explicitLen;
        if (st.minLen !== undefined) av.minLen = st.minLen;
        else delete av.minLen;
        if (st.dynPushedVal !== undefined) av.dynPushedVal = st.dynPushedVal;
        else delete av.dynPushedVal;
        if (st.dynPushedFrom !== undefined) av.dynPushedFrom = st.dynPushedFrom;
        else delete av.dynPushedFrom;
      }
      for (const [target, state] of snap.mutable) {
        Object.assign(target, state);
        if (state.collection) target.collection = copyEntries(state.collection);
        if (state.listeners) {
          target.listeners = state.listeners.slice();
          target.subscribers = state.subscribers.slice();
        }
      }
      for (const [gv, gst] of snap.gens) Object.assign(gv, generatorState(gst));
    };

    // Snapshots are immutable. Copy only the containers touched by this job,
    // applying deletions and length truncation without erasing caller writes.
    const projectDeltaOnto = (target, base, after) => {
      if (!after) return target;
      const changed = (obj, key) =>
        (after.dirty?.get(obj)?.get(key) ?? 0) > (base?.dirty?.get(obj)?.get(key) ?? 0);
      const varMap = new Map(target.varMap);
      for (const [scope, values] of after.vars) {
        const original = base?.varMap.get(scope);
        const next = new Map(varMap.get(scope) ?? original);
        for (const [name, val] of values) {
          if (changed(scope, name) || !valEquals(original?.get(name), val)) next.set(name, val);
        }
        varMap.set(scope, next);
      }
      const objs = new Map(target.objs);
      for (const [obj, props] of after.objs) {
        const old = base?.objs.get(obj);
        if (!old || !objs.has(obj)) {
          objs.set(obj, props);
          continue;
        }
        const prev = materializeObj({ props: old });
        const next = materializeObj({ props });
        const out = objs.get(obj).slice();
        if (next.dyn && !valEquals(next.dynVal, prev.dynVal)) out.push({ dyn: true, val: next.dynVal });
        for (const key of new Set([...prev.m.keys(), ...next.m.keys(), ...(after.dirty?.get(obj)?.keys() ?? [])])) {
          if (key === anyKey) continue;
          if (changed(obj, key) || !valEquals(prev.m.get(key), next.m.get(key))) {
            out.push({ key, val: next.m.get(key) ?? { k: 'del' } });
          }
        }
        objs.set(obj, out);
      }
      const arrs = new Map(target.arrs);
      for (const [arr, st] of after.arrs) {
        const old = base?.arrs.get(arr);
        if (!old || !arrs.has(arr)) {
          arrs.set(arr, st);
          continue;
        }
        const out = snapshotArrayVal(arrs.get(arr));
        const indices = new Set([
          ...(old.sparse?.keys() ?? []),
          ...(st.sparse?.keys() ?? []),
          ...(after.dirty?.get(arr)?.keys() ?? []),
        ]);
        for (let i = 0; i < Math.max(old.elems.length, st.elems.length); i++) indices.add(i);
        for (const i of indices) {
          if (typeof i !== 'number') continue;
          const val = getArrayElem(st, i);
          if (changed(arr, i) || !valEquals(getArrayElem(old, i), val)) {
            setArrayElem(out, i, i >= getArrMaxLen(st) && !st.dyn ? { k: 'del' } : val);
          }
        }
        if (changed(arr, 'len') || getArrMaxLen(st) < getArrMaxLen(old)) {
          const len = getArrMaxLen(st);
          out.elems.length = Math.min(len, out.elems.length);
          for (const i of out.sparse?.keys() ?? []) if (i >= len) out.sparse.delete(i);
          out.explicitLen = st.explicitLen;
          out.minLen = st.minLen;
        } else if (!st.dyn && getArrMaxLen(st) > getArrMaxLen(old)) {
          out.explicitLen = Math.max(getArrMaxLen(out), getArrMaxLen(st));
          out.minLen = Math.max(getArrMinLen(arrs.get(arr)), getArrMinLen(st));
        }
        if (changed(arr, anyKey) || st.dyn !== old.dyn || st.dynPushedVal !== old.dynPushedVal) {
          out.dyn = st.dyn;
          out.dynPushedFrom = st.dynPushedFrom;
          out.dynPushedVal = st.dynPushedVal;
        }
        arrs.set(arr, out);
      }
      const gens = new Map(target.gens);
      for (const [gen, state] of after.gens) {
        const old = base?.gens.get(gen);
        if (changed(gen, anyKey) || !old || state.step !== old.step || state.done !== old.done) gens.set(gen, state);
      }
      const mutable = new Map(target.mutable);
      for (const [obj, state] of after.mutable) {
        if (!mutable.has(obj) || changed(obj, anyKey)) mutable.set(obj, state);
      }
      return { ...target, vars: [...varMap], varMap, objs, arrs, gens, mutable, dirty: mergeDirty(target.dirty, after.dirty) };
    };

    const mergeStateSnapshots = (baseSnap, branchSnaps) => {
      if (branchSnaps.length === 0) return;
      if (branchSnaps.length === 1) {
        restoreStateSnapshot(branchSnaps[0]);
        return;
      }
      activeDirty = mergeDirty(...branchSnaps.map((snap) => snap.dirty));
      // Never replay jobs from a snapshot taken before a suspension.
      const current = branchSnaps.filter((snap) => snap.turn === turn);
      if (current.length) {
        const joinJobs = (lists) => [...new Set(lists.flat())].map((job) =>
          lists.every((list) => list.includes(job)) ? job : { ...job, optional: true }
        );
        microtaskQueue = joinJobs(current.map((snap) => snap.pending));
        ticks = joinJobs(current.map((snap) => snap.ticks));
        timers = joinJobs(current.map((snap) => snap.timers));
        external = joinJobs(current.map((snap) => snap.external));
        reactionLists = new Map();
        for (const p of new Set(current.flatMap((snap) => [...snap.reactions.keys()]))) {
          reactionLists.set(p, joinJobs(current.map((snap) => snap.reactions.get(p) ?? [])));
        }
      }
      for (let idx = 0; idx < baseSnap.vars.length; idx += 1) {
        const [sc, baseMap] = baseSnap.vars[idx];
        const allKeys = new Set(baseMap.keys());
        for (const bs of branchSnaps) {
          const bMap = bs.varMap ? bs.varMap.get(sc) : bs.vars[idx]?.[1];
          if (bMap) {
            for (const k of bMap.keys()) allKeys.add(k);
          }
        }
        sc.m.clear();
        for (const k of allKeys) {
          let acc = null;
          for (const bs of branchSnaps) {
            const bMap = (bs.varMap ? bs.varMap.get(sc) : bs.vars[idx]?.[1]) ?? baseMap;
            const bv = bMap.get(k) ?? { k: 'undef' };
            acc = acc ? mergeBranchVals(acc, bv) : bv;
          }
          sc.m.set(k, acc ?? { k: 'dyn' });
        }
      }
      for (const target of new Set(branchSnaps.flatMap(snap => [...snap.mutable.keys()]))) {
        const states = branchSnaps.map(snap => snap.mutable.get(target) ?? baseSnap.mutable.get(target)).filter(Boolean);
        if (target.name === 'URLSearchParams') {
          target.query = states.every(s => s.query === states[0].query) ? states[0].query : null;
        } else if (target.collection) {
          const lists = states.map(s => s.collection);
          const maps = lists.map(entryMap);
          // Keep physical positions (including deleted slots) on compatible
          // paths. Only conflicting layouts require an uncertain order.
          target.collection = copyEntries(lists[0]);
          target.uncertain = states.some(s => s.uncertain) || lists.some(list =>
            list.length !== lists[0].length || list.some((e, i) =>
              e.deleted !== lists[0][i].deleted || !sameKey(entryKey(e), entryKey(lists[0][i]))));
          for (const key of new Set(maps.flatMap(m => [...m.keys()]))) {
            const val = maps.map(m => m.get(key) ?? { k: 'undef', absent: true }).reduce(mergeBranchVals);
            const entry = findEntry(target.collection, key);
            if (entry) entry.val = val;
            else target.collection.push({ key, val, deleted: false });
          }
        } else if (target.name === 'ArrayBuffer') {
          target.detached = states.every(s => s.detached);
        } else if (target.k === 'collection_iter') {
          target.cursor = Math.min(...states.map(s => s.cursor));
          target.done = states.every(s => s.done);
        } else if (target.k === 'timer') {
          for (const key of ['active', 'refed', 'cancelled']) {
            target[key] = states.every(s => s[key] === states[0][key]) ? states[0][key] : undefined;
          }
        } else {
          if (target.signal) {
            target.aborted = states.map(s => s.aborted).reduce(mergeBranchVals);
            target.reason = states.map(s => s.reason).reduce(mergeBranchVals);
          }
          target.subscribers = [...new Set(states.flatMap(s => s.subscribers))];
          target.listeners = [...new Set(states.flatMap(s => s.listeners))];
        }
      }
      const allObjs = new Set(baseSnap.objs.keys());
      for (const bs of branchSnaps) {
        for (const ov of bs.objs.keys()) allObjs.add(ov);
      }
      for (const ov of allObjs) {
        const hasInBase = baseSnap.objs.has(ov);
        const branchProps = hasInBase
          ? branchSnaps.map((bs) => bs.objs.get(ov) ?? baseSnap.objs.get(ov))
          : branchSnaps.filter((bs) => bs.objs.has(ov)).map((bs) => bs.objs.get(ov));
        if (branchProps.length === 0) continue;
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
          if (anyDyn) ov.props.push({ dyn: true, val: mats.filter(m => m.dyn).map(m => m.dynVal).reduce(mergeBranchVals) });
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
      const allArrs = new Set(baseSnap.arrs.keys());
      for (const bs of branchSnaps) {
        for (const av of bs.arrs.keys()) allArrs.add(av);
      }
      for (const av of allArrs) {
        const hasInBase = baseSnap.arrs.has(av);
        const branchArrs = hasInBase
          ? branchSnaps.map((bs) => bs.arrs.get(av) ?? baseSnap.arrs.get(av))
          : branchSnaps.filter((bs) => bs.arrs.has(av)).map((bs) => bs.arrs.get(av));
        if (branchArrs.length === 0) continue;
        mergeArrayStates(av, branchArrs);
      }
      const allGens = new Set(baseSnap.gens ? baseSnap.gens.keys() : []);
      for (const bs of branchSnaps) {
        if (bs.gens) for (const gv of bs.gens.keys()) allGens.add(gv);
      }
      for (const gv of allGens) {
        const hasInBase = baseSnap.gens?.has(gv);
        const branchGens = hasInBase
          ? branchSnaps.map((bs) => bs.gens?.get(gv) ?? baseSnap.gens.get(gv))
          : branchSnaps.filter((bs) => bs.gens?.has(gv)).map((bs) => bs.gens.get(gv));
        if (branchGens.length === 0) continue;
        const representative = branchGens.find((bg) => bg.frame && !bg.done) ?? branchGens[0];
        Object.assign(gv, generatorState(representative));
        // Two first next() calls on different branches allocate distinct
        // frames for the same iterator. Join corresponding lexical bindings.
        const joinScopes = (select) => {
          const scope = select(representative);
          if (!scope) return;
          const values = branchSnaps.map((snap) => {
            const gen = snap.gens.get(gv);
            return gen && snap.varMap.get(select(gen));
          }).filter(Boolean);
          if (values.length < 2) return;
          for (const name of scope.m.keys()) {
            scope.m.set(name, values.reduce((val, map) => mergeBranchVals(val, map.get(name)), null));
          }
        };
        joinScopes((g) => g.frame?.paramEnv);
        joinScopes((g) => g.frame?.bodyEnv);
        for (const block of gv.blocks.keys()) joinScopes((g) => g.blocks.get(block));
        const stepSet = new Set();
        let allDone = true;
        for (const bg of branchGens) {
          if (!bg.done) allDone = false;
          if (bg.possibleSteps) {
            for (const ps of bg.possibleSteps) stepSet.add(ps);
          } else {
            stepSet.add(bg.step ?? 0);
          }
        }
        const steps = [...stepSet].sort((a, b) => a - b);
        gv.done = allDone;
        if (steps.length === 1) {
          gv.step = steps[0];
          delete gv.possibleSteps;
        } else {
          gv.step = steps[steps.length - 1];
          gv.possibleSteps = steps.slice(0, 6);
        }
        const resKeys = new Set();
        for (const bg of branchGens) {
          if (bg.resumeVals) for (const rk of bg.resumeVals.keys()) resKeys.add(rk);
        }
        if (resKeys.size > 0) {
          gv.resumeVals = new Map();
          for (const rk of resKeys) {
            let rAcc = null;
            for (const bg of branchGens) {
              const rv = bg.resumeVals?.get(rk) ?? { k: 'undef' };
              rAcc = rAcc ? mergeBranchVals(rAcc, rv) : rv;
            }
            gv.resumeVals.set(rk, rAcc ?? { k: 'dyn' });
          }
        }
      }
      const unionSync = new Map();
      for (const bs of branchSnaps) {
        if (bs.syncSettlements) {
          for (const [id, stObj] of bs.syncSettlements) unionSync.set(id, stObj);
        }
      }
      activeSyncSettlements = unionSync;
      mergeSettleStatesMaps(
        activeSyncSettlements,
        branchSnaps.map((bs) => bs.promSettleStates)
      );
      activeAsyncSuspended = branchSnaps.every((bs) => !!bs.asyncSuspended);
      activeAsyncMaybeSuspended =
        !activeAsyncSuspended && branchSnaps.some((bs) => !!bs.asyncSuspended || !!bs.asyncMaybeSuspended);
    };

    // Retain the exact receiver/key evaluated by a test. Narrowing must
    // never re-run a computed key, getter, increment or method call.
    const testedCells = new WeakMap();
    const captureMemberRef = function* (memberNode, evalEnv, pOwner, pDepth, pVarEnv, pDead, pCallDepth, modCtx) {
      if (memberNode.object) {
        clearAstAnnotations(memberNode.object);
        yield* walkNode(memberNode.object, pOwner, pDepth, evalEnv, pVarEnv, pDead, pCallDepth);
        if (!pDead && memberNode.object.__thrownInfo?.onlyThrow) {
          return { mustThrow: true, thrownInfo: memberNode.object.__thrownInfo };
        }
      }
      const targetVal = pDead ? null : evalExpr(memberNode.object, evalEnv, modCtx);
      let kv = null;
      if (memberNode.computed && memberNode.property) {
        clearAstAnnotations(memberNode.property);
        yield* walkNode(memberNode.property, pOwner, pDepth, evalEnv, pVarEnv, pDead, pCallDepth);
        if (!pDead && memberNode.property.__thrownInfo?.onlyThrow) {
          return { mustThrow: true, thrownInfo: memberNode.property.__thrownInfo };
        }
        if (!pDead) kv = evalExpr(memberNode.property, evalEnv, modCtx);
      }
      const keyInfo = extractPropKeysFromVal(kv, memberNode.property, !!memberNode.computed);
      if (!pDead && !isRendererBundle) {
        testedCells.delete(memberNode);
        if (!keyInfo.hasDynKey && keyInfo.keys.length === 1 && ['obj', 'arr'].includes(targetVal.k)) {
          testedCells.set(memberNode, { target: targetVal, key: keyInfo.keys[0] });
        }
      }
      return { mustThrow: false, targetVal, keyInfo };
    };

    const evalAssignDefaultVal = function* (rawVal, rightNode, evalEnv, pOwner, pDepth, pVarEnv, pDead, pCallDepth, modCtx) {
      const v = rawVal ?? { k: 'undef' };
      if (!rightNode) return { mustThrow: false, val: v };
      if (pDead) {
        yield* walkNode(rightNode, pOwner, pDepth + 1, evalEnv, pVarEnv, true, pCallDepth);
        return { mustThrow: false, val: v };
      }
      if (v.k === 'choice') {
        let allMustThrow = v.vals.length > 0;
        let mergedEff = null;
        const canSnap = v.vals.length > 1;
        const baseSnap = canSnap ? createStateSnapshot(evalEnv, pOwner) : null;
        const branchSnaps = [];
        for (const opt of v.vals) {
          if (baseSnap) restoreStateSnapshot(baseSnap);
          const subRes = yield* evalAssignDefaultVal(opt, rightNode, evalEnv, pOwner, pDepth, pVarEnv, false, pCallDepth, modCtx);
          if (!subRes.mustThrow) {
            allMustThrow = false;
            mergedEff = mergedEff ? mergeBranchVals(mergedEff, subRes.val) : subRes.val;
            if (baseSnap) branchSnaps.push(createStateSnapshot(evalEnv, pOwner));
          }
        }
        if (baseSnap && branchSnaps.length > 0) {
          mergeStateSnapshots(baseSnap, branchSnaps);
        }
        return { mustThrow: allMustThrow, val: mergedEff ?? { k: 'undef' } };
      }
      if (v.k === 'undef') {
        clearAstAnnotations(rightNode);
        yield* walkNode(rightNode, pOwner, pDepth, evalEnv, pVarEnv, false, pCallDepth);
        if (rightNode.__thrownInfo?.onlyThrow) return { mustThrow: true, val: { k: 'undef' } };
        return { mustThrow: false, val: evalExpr(rightNode, evalEnv, modCtx) };
      }
      if (v.k === 'dyn') {
        clearAstAnnotations(rightNode);
        const preDefSnap = createStateSnapshot(evalEnv, pOwner);
        yield* walkNode(rightNode, pOwner, pDepth + 1, evalEnv, pVarEnv, false, pCallDepth);
        const postDefSnap = createStateSnapshot(evalEnv, pOwner);
        if (rightNode.__thrownInfo?.onlyThrow) {
          restoreStateSnapshot(preDefSnap);
          return { mustThrow: false, val: { k: 'dyn' } };
        }
        mergeStateSnapshots(preDefSnap, [preDefSnap, postDefSnap]);
        return { mustThrow: false, val: mergeBranchVals({ k: 'dyn' }, evalExpr(rightNode, evalEnv, modCtx)) };
      }
      yield* walkNode(rightNode, pOwner, pDepth + 1, evalEnv, pVarEnv, true, pCallDepth);
      return { mustThrow: false, val: v };
    };

    const bindElemWithLazySource = function* (elemPat, readSourceVal, evalEnv, modCtx, onBind, patCtx = null) {
      if (!elemPat || typeof elemPat !== 'object') return false;
      const pOwner = patCtx?.fnOwner ?? (evalEnv?.f ?? 0);
      const pDepth = patCtx?.condDepth ?? (evalEnv?.d ?? 0);
      const pVarEnv = patCtx?.varEnv ?? evalEnv;
      const pDead = !!patCtx?.dead;
      const pCallDepth = patCtx?.callDepth ?? 0;

      if (elemPat.type === Be) {
        const ref = yield* captureMemberRef(elemPat, evalEnv, pOwner, pDepth, pVarEnv, pDead, pCallDepth, modCtx);
        if (ref.mustThrow) return true;
        const sub = readSourceVal();
        if (!pDead) {
          writeCapturedTargetRef(ref.targetVal, ref.keyInfo, sub, pOwner, pDepth, false);
        }
        return false;
      }
      if (elemPat.type === pt && elemPat.left?.type === Be) {
        const ref = yield* captureMemberRef(elemPat.left, evalEnv, pOwner, pDepth, pVarEnv, pDead, pCallDepth, modCtx);
        if (ref.mustThrow) return true;
        const sub = readSourceVal();
        const defRes = yield* evalAssignDefaultVal(sub, elemPat.right, evalEnv, pOwner, pDepth, pVarEnv, pDead, pCallDepth, modCtx);
        if (defRes.mustThrow) return true;
        if (!pDead) {
          writeCapturedTargetRef(ref.targetVal, ref.keyInfo, defRes.val, pOwner, pDepth, false);
        }
        return false;
      }
      const sub = readSourceVal();
      return yield* bindPattern(elemPat, sub, evalEnv, modCtx, onBind, patCtx);
    };

    const bindPattern = function* (pat, val, evalEnv, modCtx, onBind, patCtx = null) {
      if (!pat || typeof pat !== 'object') return false;
      const v = val ?? { k: 'undef' };
      const pOwner = patCtx?.fnOwner ?? (evalEnv?.f ?? 0);
      const pDepth = patCtx?.condDepth ?? (evalEnv?.d ?? 0);
      const pVarEnv = patCtx?.varEnv ?? evalEnv;
      const pDead = !!patCtx?.dead;
      const pCallDepth = patCtx?.callDepth ?? 0;

      if (v.k === 'choice' && pat.type !== P && pat.type !== Be && !(pat.type === pt && pat.left?.type === Be)) {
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
          const branchMustThrow = yield* bindPattern(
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
        const ref = yield* captureMemberRef(pat, evalEnv, pOwner, pDepth, pVarEnv, pDead, pCallDepth, modCtx);
        if (ref.mustThrow) return true;
        if (!pDead) {
          writeCapturedTargetRef(ref.targetVal, ref.keyInfo, v, pOwner, pDepth, false);
        }
        return false;
      }
      if (pat.type === pt) {
        if (pat.left?.type === Be) {
          const ref = yield* captureMemberRef(pat.left, evalEnv, pOwner, pDepth, pVarEnv, pDead, pCallDepth, modCtx);
          if (ref.mustThrow) return true;
          const defRes = yield* evalAssignDefaultVal(v, pat.right, evalEnv, pOwner, pDepth, pVarEnv, pDead, pCallDepth, modCtx);
          if (defRes.mustThrow) return true;
          if (!pDead) {
            writeCapturedTargetRef(ref.targetVal, ref.keyInfo, defRes.val, pOwner, pDepth, false);
          }
          return false;
        }
        const defRes = yield* evalAssignDefaultVal(v, pat.right, evalEnv, pOwner, pDepth, pVarEnv, pDead, pCallDepth, modCtx);
        if (defRes.mustThrow) return true;
        return yield* bindPattern(pat.left, defRes.val, evalEnv, modCtx, onBind, patCtx);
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
              yield* walkNode(prop.key, pOwner, pDepth, sibEnv, pVarEnv, pDead, pCallDepth);
              if (!pDead && prop.key.__thrownInfo?.onlyThrow) return true;
            }
            const kv = prop.computed && prop.key ? evalExpr(prop.key, sibEnv, modCtx) : null;
            const kInfo = extractPropKeysFromVal(kv, prop.key, !!prop.computed);
            if (!kInfo.hasDynKey && kInfo.keys.length === 1) usedKeys.add(kInfo.keys[0]);
            const readObjProp = () => {
              if (kInfo.keys.length === 0) return { k: 'dyn' };
              let acc = null;
              for (const candK of kInfo.keys) {
                const pv = readProperty(v, candK, {}, pCallDepth);
                acc = acc ? mergeBranchVals(acc, pv) : pv;
              }
              return kInfo.hasDynKey ? mergeBranchVals(acc ?? { k: 'dyn' }, { k: 'dyn' }) : (acc ?? { k: 'dyn' });
            };
            if (yield* bindElemWithLazySource(prop.value, readObjProp, sibEnv, modCtx, sibBind, patCtx)) return true;
          } else if (prop?.type === Gt) {
            const readRestObj = () => {
              const ep = enumerablePropsOf(v);
              const restProps = [];
              if (ep.dyn) restProps.push({ dyn: true, val: ep.dynVal });
              for (const [rk, rv] of ep.entries) {
                if (!usedKeys.has(rk)) restProps.push({ key: rk, val: rv });
              }
              return ep.dyn && restProps.length === 1
                ? { k: 'dyn' }
                : { k: 'obj', id: ++objSeq, fn: pOwner, d: pDepth, props: restProps };
            };
            if (yield* bindElemWithLazySource(prop.argument, readRestObj, sibEnv, modCtx, sibBind, patCtx)) {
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
        const holder = {};
        const iterator = !pDead && knownType(v) && openIterator(v, evalEnv, pOwner, pDepth, pCallDepth, holder);
        if (holder.__thrownInfo?.onlyThrow) return true;
        const stepArrIter = () => iterator && !iterator.uncertain ? iterator.next().value : { k: 'dyn' };
        for (let idx = 0; idx < elems.length; idx += 1) {
          const el = elems[idx];
          if (!el) {
            stepArrIter();
            continue;
          }
          if (el.type === Gt) {
            const readRestArr = () => iterator && !iterator.uncertain
              ? drainIterator(iterator, pOwner, pDepth, holder) : { k: 'dyn' };
            if (yield* bindElemWithLazySource(el.argument, readRestArr, sibEnv, modCtx, sibBind, patCtx)) return true;
          } else {
            if (yield* bindElemWithLazySource(el, stepArrIter, sibEnv, modCtx, sibBind, patCtx)) return true;
          }
        }
        if (iterator) iterator.close?.();
        if (holder.__thrownInfo?.onlyThrow) return true;
      }
      return false;
    };

    // Only interpreter control state is local to a suspended walk. Lexical
    // environments, objects, generators and the job queue stay live and shared.
    const saveExecution = () => {
      const frame = [
        activeModCtx, activeReturnBucket, activeCompletion, activeReturnSettleBucket,
        activeThrowSettleBucket, activeThrowBucket, activeTryCatchDepth, activeTryCatchFrame,
        activeSyncSettlements, activeMaybeDeferredSettleIds, activeOwnExecSettlement,
        activeAsyncSuspended, activeAsyncMaybeSuspended, branchUncertainDepth,
        activeGenState, activeGenInstance,
      ];
      return () => {
        [
          activeModCtx, activeReturnBucket, activeCompletion, activeReturnSettleBucket,
          activeThrowSettleBucket, activeThrowBucket, activeTryCatchDepth, activeTryCatchFrame,
          activeSyncSettlements, activeMaybeDeferredSettleIds, activeOwnExecSettlement,
          activeAsyncSuspended, activeAsyncMaybeSuspended, branchUncertainDepth,
          activeGenState, activeGenInstance,
        ] = frame;
      };
    };

    // AST annotations (operand values, throw flags, selected branches) belong
    // to an invocation. Overlapping async calls must not overwrite each other.
    const copySyntax = (node) => {
      if (!node?.type) return node;
      const copy = {};
      for (const [key, value] of Object.entries(node)) {
        if (!key.startsWith('__')) copy[key] = Array.isArray(value) ? value.map(copySyntax) : copySyntax(value);
      }
      return copy;
    };

    const invokeInlineFn = (fnVal, argNodes, env, owner, ...args) => {
      if (!fnVal.node.async || fnVal.node.generator || isRendererBundle) {
        return runInvocation(fnVal, argNodes, env, owner, args);
      }
      calledFnNodes.add(fnVal.node);
      return runInvocation({ ...fnVal, node: copySyntax(fnVal.node) }, argNodes, env, owner, args);
    };

    const runInvocation = (fnVal, argNodes, env, owner, args) => {
      const [, , genStepOpts] = args;
      const result = fnVal.node.async && !fnVal.node.generator ? pendingPromise() : null;
      const iterator = walkFunction(result, fnVal, argNodes, env, owner, ...args);
      let restoreFrame;
      const advance = (inputs) => {
        const restoreCaller = saveExecution();
        try {
          restoreFrame?.();
          const step = iterator.next(inputs);
          if (step.done) {
            const g = genStepOpts?.asyncGenerator;
            if (g) {
              const complete = () => finishRequest(g, result.val, true, result.rejVal);
              if (result.state === 'pending') (result.observers ??= []).push(complete);
              else complete();
            }
            return step.value;
          }
          if (!restoreFrame && activeCompletion?.asyncRoot) {
            const { returns, asyncRoot, capture } = activeCompletion;
            const exits = [...returns, ...asyncRoot.caughtSnaps];
            if (exits.length) {
              const current = capture();
              mergeStateSnapshots(current, [...exits, current]);
            }
          }
          restoreFrame = saveExecution();
          if (step.value?.k === 'asyncYield') {
            const g = genStepOpts.asyncGenerator;
            g.resume = advance;
            finishRequest(g, step.value.value, false);
          } else reactToEach(step.value, advance, env, owner);
          return result;
        } finally {
          restoreCaller();
        }
      };
      return advance();
    };

    function* walkFunction(
      outProm,
      fnVal,
      argNodes,
      callerEnv,
      callerFnOwner,
      callerCondDepth,
      nextCallDepth,
      genStepOpts = null,
      callThisVal = null
    ) {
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
          : { ...fnVal.modCtx, errors: rootModCtx.errors, get platform() { return target(); } }
        : activeModCtx;

      const prevThrowSettleBucket = activeThrowSettleBucket;
      const prevThrowBucket = activeThrowBucket;
      const prevTryDepth = activeTryCatchDepth;
      const prevTryFrame = activeTryCatchFrame;
      const prevSyncSettlements = activeSyncSettlements;
      const prevMaybeDeferredIds = activeMaybeDeferredSettleIds;
      const prevOwnExecSettle = activeOwnExecSettlement;
      const prevAsyncSuspended = activeAsyncSuspended;
      const prevAsyncMaybeSuspended = activeAsyncMaybeSuspended;
      const retVals = [];
      const retSettleStates = [];
      const throwSettleStates = [];
      const throwVals = [];
      let lastCallThrowInfo = null;
      const allFulSnaps = [];
      const captureCaller = () => createStateSnapshot(callerEnv, callerFnOwner);
      const completion = !genInst && !isRendererBundle ? { returns: allFulSnaps, capture: captureCaller } : null;
      activeModCtx = calleeModCtx;
      const ownExecSettle = genStepOpts?.throwHolder?.__promSettlement ?? null;
      const catchesSyncThrow = !!genStepOpts?.throwHolder?.__catchesSyncThrow;
      const isPlainAsyncFn = !!(!genInst && fnNode.async && !fnNode.generator);
      const isolatesCallerCatch = !!(fnNode.async || catchesSyncThrow || genStepOpts?.collectOnly);
      const asyncRootFrame = isPlainAsyncFn
        ? {
            tryEnv: callerEnv,
            tryFnOwner: callerFnOwner,
            caughtVals: [],
            caughtSnaps: [],
            isAsyncFnRootFrame: true,
          }
        : null;
      if (ownExecSettle) {
        ownExecSettle.execThrowBucket = throwVals;
        const nextSync = new Map(prevAsyncSuspended ? [] : prevSyncSettlements);
        const nextMaybeIds = new Set(prevMaybeDeferredIds);
        if (prevAsyncMaybeSuspended && !prevAsyncSuspended) {
          for (const id of prevSyncSettlements.keys()) nextMaybeIds.add(id);
        }
        nextSync.set(ownExecSettle.id, ownExecSettle);
        activeSyncSettlements = nextSync;
        activeMaybeDeferredSettleIds = nextMaybeIds;
        activeOwnExecSettlement = ownExecSettle;
        activeAsyncSuspended = false;
        activeAsyncMaybeSuspended = false;
      } else if (catchesSyncThrow) {
        activeSyncSettlements = new Map();
        activeMaybeDeferredSettleIds = new Set();
        activeOwnExecSettlement = null;
        activeAsyncSuspended = false;
        activeAsyncMaybeSuspended = false;
      } else {
        activeSyncSettlements = prevAsyncSuspended ? new Map() : prevSyncSettlements;
        const nextMaybeIds = new Set(prevMaybeDeferredIds);
        if (prevAsyncMaybeSuspended && !prevAsyncSuspended) {
          for (const id of prevSyncSettlements.keys()) nextMaybeIds.add(id);
        }
        activeMaybeDeferredSettleIds = prevAsyncSuspended ? new Set() : nextMaybeIds;
        activeOwnExecSettlement = prevAsyncSuspended || fnNode.async ? null : prevOwnExecSettle;
        activeAsyncSuspended = false;
        activeAsyncMaybeSuspended = false;
      }
      if (completion && asyncRootFrame) {
        completion.asyncRoot = asyncRootFrame;
        completion.asyncGenerator = genStepOpts?.asyncGenerator;
      }
      activeCompletion = completion;
      const entrySyncSettlements = activeSyncSettlements;
      const tracksSyncSettlement = !genStepOpts?.collectOnly && !isGenClose && entrySyncSettlements.size > 0;
      {
        activeReturnBucket = retVals;
        activeReturnSettleBucket = tracksSyncSettlement ? retSettleStates : null;
        activeThrowSettleBucket = tracksSyncSettlement ? throwSettleStates : null;
        activeThrowBucket = throwVals;
        activeTryCatchDepth = 0;
        if (asyncRootFrame) {
          activeTryCatchFrame = asyncRootFrame;
        } else if (isolatesCallerCatch) {
          activeTryCatchFrame = null;
        }

        let paramEnv;
        let bodyEnv;
        let paramMustThrow = false;
        const frame = genInst?.frame;
        if (frame) {
          paramEnv = frame.paramEnv;
          bodyEnv = frame.bodyEnv;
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
          const args = callArguments(argNodes, callerEnv, callerModCtx, callerFnOwner, callerCondDepth);
          if (fnNode.type !== Oe) paramEnv.m.set('arguments', args);
          for (let idx = 0; idx < params.length; idx += 1) {
            const param = params[idx];
            if (param?.type === Gt) {
              const rest = sliceArray(args, idx, callerFnOwner, callerCondDepth);
              paramMustThrow = yield* bindPattern(
                param.argument, rest, paramEnv, activeModCtx, (nm, vl) => paramEnv.m.set(nm, vl), paramPatCtx
              );
              break;
            }
            const argVal = getArrayElem(args, idx);
            if (yield* bindPattern(param, argVal, paramEnv, activeModCtx, (nm, vl) => paramEnv.m.set(nm, vl), paramPatCtx)) {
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
            const body = fnNode.body.body;
            yield* walkStmts(body, callerFnOwner, rootCondDepth, rootLexEnv, rootVarEnv, false, nextCallDepth);
            if (!genInst && !body.some((s) => mustTerminate(s))) {
              retVals.push({ k: 'undef' });
              if (completion) allFulSnaps.push(captureCaller());
              if (tracksSyncSettlement && !activeAsyncSuspended) {
                retSettleStates.push(captureSettleStatesMap(entrySyncSettlements));
              }
            }
          } else {
            yield* walkNode(rootWalkNode, callerFnOwner, rootCondDepth, rootLexEnv, rootVarEnv, false, nextCallDepth);
            if (!genInst && rootWalkNode === fnNode.body && !fnNode.body.__thrownInfo?.onlyThrow) {
              retVals.push(evalExpr(fnNode.body, bodyEnv, activeModCtx));
              if (completion) allFulSnaps.push(captureCaller());
              if (tracksSyncSettlement && !activeAsyncSuspended) {
                retSettleStates.push(captureSettleStatesMap(entrySyncSettlements));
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
          if (
            tracksSyncSettlement &&
            !activeAsyncSuspended &&
            (activeGenState.yielded || !mustTerminate(rootWalkNode, 0, 0, 0))
          ) {
            retSettleStates.push(captureSettleStatesMap(entrySyncSettlements));
          }
        }
        if (!genStepOpts?.collectOnly && throwVals.length > 0) {
          const mergedThrow =
            throwVals.length === 1 ? throwVals[0] : throwVals.reduce((a, b) => mergeBranchVals(a, b));
          const onlyThrow =
            paramMustThrow ||
            (retVals.length === 0 &&
              (!genInst || !genInst.lastYielded) &&
              (fnNode.body.type === Ce
                ? mustTerminate(fnNode.body, 0, 0, 0)
                : !!fnNode.body.__thrownInfo?.onlyThrow));
          if (genInst && onlyThrow) genInst.done = true;
          lastCallThrowInfo = { hasThrow: true, onlyThrow, rejVal: mergedThrow };
          if (
            !fnNode.async &&
            prevThrowBucket &&
            prevTryDepth === 0 &&
            prevTryFrame === null &&
            !catchesSyncThrow
          ) {
            prevThrowBucket.push(...throwVals);
          }
          if (!fnNode.async && !catchesSyncThrow && prevTryDepth === 0 && prevTryFrame === null && prevThrowSettleBucket) {
            for (const tm of throwSettleStates) {
              const forwarded = new Map(tm);
              if (prevOwnExecSettle && forwarded.has(prevOwnExecSettle.id)) {
                forwarded.set(prevOwnExecSettle.id, 'settled');
              }
              prevThrowSettleBucket.push(forwarded);
            }
          }
        }
        if (tracksSyncSettlement) {
          const exitMaps =
            fnNode.async || catchesSyncThrow
              ? [...retSettleStates, ...throwSettleStates]
              : retSettleStates;
          if (exitMaps.length > 0) {
            mergeSettleStatesMaps(entrySyncSettlements, exitMaps);
          }
        }
      }
      let finalRet;
      if (retVals.length === 0) finalRet = { k: 'undef' };
      else if (retVals.length === 1) finalRet = retVals[0];
      else finalRet = retVals.reduce((acc, rv) => mergeBranchVals(acc, rv));
      if (genInst) {
        genInst.lastStepHasReturn = retVals.length > 0;
      }
      // Preserve the state associated with each completion. Await/catch can
      // refine this join until a subsequent write invalidates it.
      const mergeExits = (snaps) => {
        if (snaps.length < 1) return;
        const saved = captureSettleStatesMap(prevSyncSettlements);
        mergeStateSnapshots(snaps[0], snaps);
        restoreSettleStatesMap(prevSyncSettlements, saved);
      };
      if (isPlainAsyncFn) {
        const rejSnaps = asyncRootFrame.caughtSnaps;
        if (rejSnaps.length && allFulSnaps.length) {
          mergeExits(allFulSnaps);
          outProm.fulSnap = captureCaller();
          outProm.rejSnaps = rejSnaps;
          mergeExits([...allFulSnaps, ...rejSnaps]);
          outProm.joinedSnap = captureCaller();
          outProm.joinedSeq = stateWriteSeq;
        } else if (allFulSnaps.length > 1) mergeExits(allFulSnaps);
        resolveInto(outProm, finalRet, lastCallThrowInfo);
        return outProm;
      }
      if (allFulSnaps.length > 1) mergeExits(allFulSnaps);
      if (lastCallThrowInfo && genStepOpts?.throwHolder) {
        genStepOpts.throwHolder.__thrownInfo = lastCallThrowInfo;
      }
      return finalRet;
    }

    // A pending promise has no result yet. 'maybe' denotes a *settled* join
    // with both fulfillment and rejection paths. Never read a pending value.
    const makeSignal = () => ({ k: 'events', name: 'AbortSignal', signal: true,
      aborted: { k: 'prim', bool: false }, reason: { k: 'undef' }, subscribers: [], listeners: [] });
    const signalException = (errorName, code, message) => ({ k: 'instance', name: 'DOMException', errorName, code, message });
    const abortError = cause => ({ k: 'instance', name: 'Error', errorName: 'AbortError',
      code: 'ABORT_ERR', message: timerAbortMessage, cause });
    const pendingPromise = () => ({ k: 'prom', state: 'pending' });
    const alternatives = (val) => val?.k === 'choice' ? val.vals : [val];
    const fulfilled = (val) => ({ k: 'prom', state: 'fulfilled', val: val ?? { k: 'undef' } });
    const rejected = (rejVal) => ({ k: 'prom', state: 'rejected', rejVal });
    const choices = new WeakMap();
    const select = (value) => {
      if (value?.k !== 'choice') return value;
      if (!choices.has(value)) choices.set(value, value.vals[choose(value.vals.length)] ?? value);
      return choices.get(value);
    };
    const promiseResolve = (val) => {
      if (val?.k === 'prom') return val;
      const p = pendingPromise();
      resolveInto(p, val);
      return p;
    };
    const readProperty = (obj, key, holder, depth = 0) => {
      const prop = propVal(obj, key, activeModCtx);
      if (prop.k === 'detached_accessor') {
        fail(holder);
        return { k: 'dyn' };
      }
      if (prop.k !== 'getter') return prop;
      const fn = prop.fn;
      if (!fn || fn.k === 'undef') return wrapKey(undefined);
      const getter = { __catchesSyncThrow: holder.__catchesSyncThrow };
      dispatchCallee(fn, [], fn.env, fn.env?.f, fn.env?.d, depth, getter, obj);
      if (getter.__thrownInfo) holder.__thrownInfo = getter.__thrownInfo;
      return getter.__retVal ?? { k: 'dyn' };
    };
    const resolvingFunctions = (prom) => {
      const lock = { state: 'unsettled' };
      return [false, true].map((isReject) => ({
        k: 'prom_res_cb', bucket: [], rootSettlement: lock, isReject,
        complete: (outcome) => joinOutcomes(prom, [outcome]),
      }));
    };
    const onReaction = (src, run, env, fnOwner) => {
      const job = { run, env, fnOwner };
      if (src.state === 'pending') {
        // Copy on append so branch snapshots retain their registration order.
        reactionLists.set(src, [...(reactionLists.get(src) ?? []), job]);
      } else microtaskQueue.push(job);
    };
    const settle = (prom, outcome) => {
      if (prom.state !== 'pending') return;
      prom.state = outcome.state;
      prom.val = outcome.val;
      prom.rejVal = outcome.rejVal;
      for (const job of reactionLists.get(prom) ?? []) microtaskQueue.push(job);
      reactionLists.delete(prom);
      // A join of abstract alternatives isn't a JS reaction. It must not cost
      // an extra microtask when the last alternative becomes available.
      for (const notify of prom.observers ?? []) notify();
      delete prom.observers;
    };
    const joinOutcomes = (prom, outcomes) => {
      if (outcomes.length > 1 && outcomes.some((o) => o.state === 'pending')) {
        const index = choose(outcomes.length);
        if (index !== undefined) outcomes = [outcomes[index]];
      }
      const ready = outcomes.filter((o) => o.state !== 'pending');
      if (!ready.length) {
        // Observation of an alternative costs no extra turn. Even at the
        // exploration limit a never-settling path cannot block a live one.
        for (const p of outcomes) (p.observers ??= []).push(() => settle(prom, p));
        return;
      }
      outcomes = ready;
      const ful = outcomes.filter((o) => o.state !== 'rejected');
      const rej = outcomes.filter((o) => o.state !== 'fulfilled');
      settle(prom, {
        state: !rej.length ? 'fulfilled' : !ful.length ? 'rejected' : 'maybe',
        val: ful.reduce((a, o) => mergeBranchVals(a, o.val), null),
        rejVal: rej.reduce((a, o) => mergeBranchVals(a, o.rejVal), null),
      });
    };

    // Promise resolving functions and return values from async functions or
    // callbacks adopt another promise via a thenable job, then a forwarding
    // reaction. Promise.resolve itself preserves a native promise's identity.
    const resolveInto = (prom, value, thrown = null) => {
      const outcomes = [];
      if (thrown?.hasThrow) outcomes.push(rejected(thrown.rejVal));
      if (!thrown?.onlyThrow) {
        for (const val of alternatives(select(value))) {
          // Get(then) is synchronous and occurs once. Calling it is a job.
          const getter = { __catchesSyncThrow: true };
          const then = val?.k === 'obj' ? readProperty(val, 'then', getter) : null;
          if (val === prom || getter.__thrownInfo) {
            outcomes.push(rejected(getter.__thrownInfo?.rejVal ?? { k: 'dyn' }));
          } else if (then?.k === 'fn') {
            const adopted = pendingPromise();
            microtaskQueue.push({ run: () => {
              const args = resolvingFunctions(adopted).map((v) => ({ type: '__Val', __retVal: v }));
              const holder = { __catchesSyncThrow: true };
              dispatchCallee(then, args, then.env, then.env.f, then.env.d, 0, holder, val);
              if (args[0].__retVal.rootSettlement.state !== 'settled' && holder.__thrownInfo) {
                settle(adopted, rejected(holder.__thrownInfo.rejVal));
              }
            } });
            outcomes.push(adopted);
          } else if (val?.k !== 'prom') outcomes.push(fulfilled(val));
          else {
            const forwarded = pendingPromise();
            microtaskQueue.push({ run: () => onReaction(val, () => settle(forwarded, val)) });
            outcomes.push(forwarded);
          }
        }
      }
      joinOutcomes(prom, outcomes);
    };

    const reactToEach = (value, resume, env, fnOwner) => {
      const inputs = alternatives(select(value)).map(promiseResolve);
      let resumed = false;
      for (const p of inputs) {
        onReaction(p, () => {
          if (resumed) return;
          resumed = true;
          resume(inputs.filter((item) => item.state !== 'pending'));
        }, env, fnOwner);
      }
    };

    const combinePromises = (op, input, fnOwner, condDepth) => {
      if (input?.k !== 'arr') return { k: 'prom', state: 'maybe', val: { k: 'dyn' }, rejVal: { k: 'dyn' } };
      const result = pendingPromise();
      const values = { ...snapshotArrayVal(input), id: ++objSeq, fn: fnOwner, d: condDepth };
      // Iteration consumes a snapshot now. A run of holes contributes one
      // indistinguishable fulfilled undefined, even for enormous sparse arrays.
      const entries = [...values.elems.entries(), ...(values.sparse ?? [])].sort(([a], [b]) => a - b);
      let idx = 0;
      for (const [i] of entries) {
        if (i !== idx) break;
        idx++;
      }
      if (idx < getArrMaxLen(values)) entries.splice(idx, 0, [idx, { k: 'undef' }]);
      if (values.dyn) entries.push([idx, values.dynPushedVal ?? { k: 'dyn' }]);
      let remaining = entries.length;
      const outcomes = [];
      const complete = () => {
        if (op === 'all' || op === 'allSettled') outcomes.push(fulfilled(values));
        if (op === 'any') {
          const error = { k: 'obj', id: ++objSeq, fn: fnOwner, props: [{ key: 'errors', val: values }] };
          outcomes.push(rejected(error));
        }
        if (outcomes.length) joinOutcomes(result, outcomes);
      };
      if (!remaining) complete();
      for (const [i, item] of entries) {
        reactToEach(item, (inputs) => {
          if (result.state !== 'pending') return;
          const src = pendingPromise();
          joinOutcomes(src, inputs);
          if (op === 'race') {
            settle(result, src);
            return;
          }
          if (op === 'allSettled') {
            const record = (ok) => ({ k: 'obj', id: ++objSeq, fn: fnOwner, props: [
              { key: 'status', val: { k: 'str', v: ok ? 'fulfilled' : 'rejected' } },
              { key: ok ? 'value' : 'reason', val: ok ? src.val : src.rejVal },
            ] });
            setArrayElem(values, i, src.state === 'maybe' ? mergeBranchVals(record(true), record(false))
              : record(src.state === 'fulfilled'));
          } else {
            const early = op === 'any' ? 'fulfilled' : 'rejected';
            if (src.state === early || src.state === 'maybe') {
              outcomes.push(op === 'any' ? fulfilled(src.val) : rejected(src.rejVal));
              if (src.state === early) {
                joinOutcomes(result, outcomes);
                return;
              }
            }
            setArrayElem(values, i, op === 'any' ? src.rejVal : src.val);
          }
          if (--remaining === 0) complete();
        });
      }
      return result;
    };

    // A conditional throw and a successful return can leave different state.
    // Refine the joined state only while it is current, never on a later write.
    const settlementSnaps = (prom, isRejection, current) => {
      if (prom?.state === 'maybe' && prom.joinedSnap && prom.joinedSeq === stateWriteSeq) {
        const snaps = isRejection ? prom.rejSnaps : [prom.fulSnap];
        return snaps.map((snap) => projectDeltaOnto(current, prom.joinedSnap, snap));
      }
      return [current];
    };

    const runReaction = ({ src, prom, onFul, onRej, finalizer, env, fnOwner, condDepth, callDepth }) => {
      const entry = createStateSnapshot(env, fnOwner);
      const outcomes = [];
      const exits = [];
      const fulfilledSnaps = settlementSnaps(src, false, entry);
      const rejectedSnaps = settlementSnaps(src, true, entry);
      for (const failed of [false, true]) {
        if (src.state === (failed ? 'fulfilled' : 'rejected')) continue;
        const cb = failed ? onRej : onFul;
        const input = failed ? src.rejVal : src.val;
        for (const opt of alternatives(cb)) {
          mergeStateSnapshots(entry, failed ? rejectedSnaps : fulfilledSnaps);
          const pass = failed ? rejected(input) : fulfilled(input);
          if (!opt || ['undef', 'prim', 'str', 'obj', 'arr', 'prom'].includes(opt.k)) {
            outcomes.push(pass);
          } else {
            const holder = { type: '__PromiseReaction', __catchesSyncThrow: true };
            const args = finalizer ? [] : [{ type: '__Val', __retVal: input ?? { k: 'undef' } }];
            dispatchCallee(opt, args, env, fnOwner, condDepth, callDepth, holder);
            const result = pendingPromise();
            let value = holder.__retVal;
            if (finalizer && !holder.__thrownInfo?.onlyThrow) {
              // finally returns PromiseResolve(cleanup).then(restoreCompletion).
              const cleanup = pendingPromise();
              reactToEach(value, (inputs) => {
                const completed = [];
                for (const p of inputs) {
                  if (p.state !== 'rejected') completed.push(pass);
                  if (p.state !== 'fulfilled') completed.push(rejected(p.rejVal));
                }
                joinOutcomes(cleanup, completed);
              });
              value = cleanup;
            }
            resolveInto(result, value, holder.__thrownInfo);
            outcomes.push(result);
          }
          exits.push(createStateSnapshot(env, fnOwner));
        }
      }
      mergeStateSnapshots(entry, exits);
      joinOutcomes(prom, outcomes);
    };

    // Timers advance a virtual clock only after the current microtask
    // checkpoint. Bound the entire entry, including recursively queued jobs.
    let nextTimerId = 1;
    const timerDelay = (value) => {
      const ms = primitive(value);
      return normalizeNodeTimeout(ms === unknownPrimitive || typeof ms === 'bigint' ? undefined : ms);
    };
    const invalidArgumentType = { k: 'instance', name: 'TypeError', code: 'ERR_INVALID_ARG_TYPE' };
    const knownType = value => !['dyn', 'choice'].includes(value.k);
    // validateAbortSignal checks for the property without running its getter.
    const invalidSignal = signal => knownType(signal) && signal.k !== 'undef' && signal.signal !== true &&
      (callable(signal) || !(materializeObj(signal.own ?? signal).m.has('aborted') ||
        signal.proto && propVal(signal.proto, 'aborted', activeModCtx).k !== 'undef'));
    const invalidDelayOptions = (ms, opts, signal, ref) =>
      (knownType(ms) && ms.k !== 'undef' && ms.num === undefined && (ms.k !== 'prim' || primitive(ms) !== unknownPrimitive)) ||
      (knownType(opts) && ['prim', 'str', 'arr', 'fn'].includes(opts.k)) ||
      invalidSignal(signal) ||
      (knownType(ref) && ref.k !== 'undef' && ref.bool === undefined);
    const cancelTimer = handle => {
      markWrite(handle);
      handle.active = false;
      handle.cancelled = true;
      timers = timers.filter(job => job.handle !== handle);
    };
    const drainJobs = (stop = () => false) => {
      while (!stop() && jobsLeft > 0) {
        // A tick scheduled from a promise reaction waits for the entire
        // checkpoint, including reactions queued by subsequent reactions.
        if (!microtaskQueue.length) inCheckpoint = false;
        let job = !inCheckpoint && ticks.shift();
        if (!job && microtaskQueue.length) {
          inCheckpoint = true;
          job = microtaskQueue.shift();
        }
        if (!job && timers.length) {
          timers.sort((a, b) => a.due - b.due);
          job = timers.shift();
          virtualTime = job.due;
        }
        if (!job && external.length) {
          // Only a resolver actually passed to an unknown host can fire.
          // Explore each possible first callback before consuming another.
          const index = external.length > 1 ? choose(external.length) : 0;
          [job] = external.splice(index ?? 0, 1);
        }
        if (!job) break;
        jobsLeft--;
        turn++;
        const before = job.optional && job.env ? createStateSnapshot(job.env, job.fnOwner) : null;
        const savedDirty = activeDirty;
        activeDirty = new Map();
        if (job.handle?.repeat) timers.push({ ...job, due: virtualTime + job.handle.delay });
        else if (job.handle) { markWrite(job.handle); job.handle.active = false; }
        job.run();
        if (before) mergeStateSnapshots(before, [before, createStateSnapshot(job.env, job.fnOwner)]);
        activeDirty = savedDirty ? mergeDirty(savedDirty, activeDirty) : null;
      }
    };

    // Keep one interpreter frame per async generator. Each request receives
    // its own promise. Yield awaits inside the frame, so a rejected value
    // follows the generator's own catch/finally edges before leaving it.
    const finishRequest = (g, value, done, reason) => {
      const { promise, record } = g.requests.shift();
      g.done = done;
      g.lastYielded = !done;
      g.lastYieldedVal = value;
      settle(promise, reason ? rejected(reason) : fulfilled(record(value ?? { k: 'undef' }, done)));
      if (g.requests.length) advanceGenerator(g);
    };

    // Promise intervals are async generators with the same FIFO and awaited
    // return/yield values. No clock or options access until the first next().
    const timerAbort = (signal, holder = { __catchesSyncThrow: true }) => {
      if (holder.__thrownInfo || signal.k === 'undef' || signal.isNull) return holder.__thrownInfo?.rejVal;
      const aborted = readProperty(signal, 'aborted', holder);
      const error = !holder.__thrownInfo && isShortCircuitSkip('||', aborted) === true
        ? abortError(readProperty(signal, 'reason', holder)) : null;
      return holder.__thrownInfo?.rejVal ?? error;
    };
    const timerOptions = (ms, opts) => {
      const holder = { __catchesSyncThrow: true };
      const unset = { k: 'undef' };
      const read = key => holder.__thrownInfo || opts.k === 'undef' ? unset : readProperty(opts, key, holder);
      const field = key => read(key).k === 'undef' ? unset : read(key);
      if (invalidDelayOptions(ms, opts, unset, unset) ||
          invalidDelayOptions(ms, opts, field('signal'), unset) ||
          invalidDelayOptions(ms, opts, unset, field('ref'))) {
        return { error: holder.__thrownInfo?.rejVal ?? invalidArgumentType };
      }
      const signal = read('signal'), ref = read('ref');
      return { signal, ref, error: timerAbort(signal, holder) };
    };
    const queueAfter = (count, run) => {
      if (count) microtaskQueue.push({ run: () => queueAfter(count - 1, run) });
      else run();
    };
    // Node validates the presence of aborted, not the AbortSignal brand.
    // A user-defined signal can capture or call the cancellation callback.
    const timerListener = (job, add, interval = false) => {
      const { signal, env, owner, depth, callDepth } = job;
      const key = add ? 'addEventListener' : 'removeEventListener';
      if (signal.k === 'undef' || signal.isNull) return;
      if (signal.signal === true && !materializeObj(signal.own).m.has(key)) return;
      const holder = { __catchesSyncThrow: true };
      const method = readProperty(signal, key, holder, callDepth);
      if (holder.__thrownInfo) return holder.__thrownInfo.rejVal;
      if (invalidCallback(method)) return { k: 'instance', name: 'TypeError' };
      const args = [wrapKey('abort'), job.listener ??= { k: 'timer_cancel', job }];
      if (add) args.push({ k: 'obj', id: ++objSeq, fn: owner, props: interval ? [{ key: 'once', val: wrapKey(true) }] : [] });
      dispatchCallee(method, args.map(valueNode), env, owner, depth, callDepth, holder, signal);
      return holder.__thrownInfo?.rejVal;
    };
    const closeInterval = g => {
      if (!g.handle) return;
      cancelTimer(g.handle);
      return timerListener(g.job, false);
    };
    const advanceInterval = g => {
      if (!g.handle) {
        const { signal, ref, error } = timerOptions(g.ms, g.opts);
        if (error) return finishRequest(g, null, true, error);
        g.handle = { repeat: true, delay: timerDelay(g.ms), refed: ref.bool !== false };
        const wake = () => {
          if (!g.waiting) return;
          g.waiting = false;
          // On cancellation the wake promise adopts a rejected promise.
          // Enqueue the thenable job and rejection reaction before resuming.
          queueAfter(g.failure ? 3 : 1, () => advanceInterval(g));
        };
        g.job = { ...g.context, signal, due: virtualTime + g.handle.delay, handle: g.handle,
          run() { g.ticks++; wake(); },
          abort() {
            if (!g.waiting) return;
            g.failure = abortError(readProperty(signal, 'reason', {}));
            wake();
          },
        };
        timers.push(g.job);
        const failure = timerListener(g.job, true, true);
        if (failure) return finishRequest(g, null, true, closeInterval(g) ?? failure);
      }
      if (g.ticks) {
        g.ticks--;
        reactToEach(g.value, ([p]) => {
          const reason = p.rejVal && (closeInterval(g) ?? p.rejVal);
          finishRequest(g, p.val, !!reason, reason);
        });
      } else {
        // Enter the while header after registration and after draining a
        // batch. Resuming a pending await (tick or rejection) skips it.
        const failure = g.failure ?? timerAbort(g.job.signal);
        if (failure) return finishRequest(g, null, true, closeInterval(g) ?? failure);
        g.waiting = true;
      }
    };

    const advanceGenerator = (g) => {
      const request = g.requests[0];
      if (g.k === 'interval' && !g.done) {
        if (!request.close && !request.throwing) return advanceInterval(g);
        if (request.close) return reactToEach(request.value, ([p]) =>
          finishRequest(g, p.val, true, closeInterval(g) ?? p.rejVal));
        return finishRequest(g, null, true, closeInterval(g) ?? request.value);
      }
      if (g.done || (!g.resume && (request.close || request.throwing))) {
        if (request.throwing) finishRequest(g, null, true, request.value);
        else if (!request.close) finishRequest(g, { k: 'undef' }, true);
        else reactToEach(request.value, ([p]) => finishRequest(g, p.val, true, p.rejVal));
      } else if (g.resume) {
        const resume = g.resume;
        g.resume = null;
        resume(request);
      } else {
        calledFnNodes.add(g.fn.node);
        // Reuse async invocation/exception handling without the synchronous
        // generator's segment replay. The iterator itself retains the cursor.
        const fn = { ...g.fn, node: { ...copySyntax(g.fn.node), generator: false } };
        runInvocation(fn, g.args, g.callEnv, request.owner, [
          request.depth, request.callDepth + 1, { asyncGenerator: g }, g.callThisVal,
        ]);
      }
    };

    const capturesResolver = (fn) => {
      const references = (node) => {
        if (!node?.type) return false;
        if (node.type === P) return lookupEnv(fn.env, node.name)?.k === 'prom_res_cb';
        return Object.keys(node).some((key) => !key.startsWith('__') &&
          (Array.isArray(node[key]) ? node[key].some(references) : references(node[key])));
      };
      return references(fn.node.body);
    };

    const handleRequireCall = (reqVal, specStr) => {
      if (specStr === null) return;
      cjsRequireSpecs.push({ entryStart, spec: specStr, base: reqVal.base ?? activeModCtx.modPath, dynBase: !!reqVal.dynBase });
    };

    const handleResolveCall = (resVal, specStr) => {
      if (specStr === null) return;
      cjsResolveSpecs.push({ entryStart, spec: specStr, base: resVal.base ?? activeModCtx.modPath, dynBase: !!resVal.dynBase });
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
      const savedSyncSettle = activeSyncSettlements;
      const savedOwnExec = activeOwnExecSettlement;
      const savedAsyncSusp = activeAsyncSuspended;
      const savedAsyncMaybe = activeAsyncMaybeSuspended;
      if (isDeferredPromCb) {
        activeSyncSettlements = new Map();
        activeOwnExecSettlement = null;
        activeAsyncSuspended = false;
        activeAsyncMaybeSuspended = false;
      }
      try {
        dispatchCalleeInner(calVal, rawArgNodes, env, fnOwner, condDepth, callDepth, callAstNode, callThisVal);
      } finally {
        if (isDeferredPromCb) {
          activeSyncSettlements = savedSyncSettle;
          activeOwnExecSettlement = savedOwnExec;
          activeAsyncSuspended = savedAsyncSusp;
          activeAsyncMaybeSuspended = savedAsyncMaybe;
        }
      }
    };

    const fail = (holder, error = { k: 'instance', name: 'TypeError' }) => {
      if (!holder?.__catchesSyncThrow) recordThrowSite(error);
      if (holder) holder.__thrownInfo = { hasThrow: true, onlyThrow: true, rejVal: error };
    };
    const isScalar = value => ['prim', 'str', 'undef', 'symbol'].includes(value.k);
    const invalidCallback = value => knownType(value) && !callable(value);
    const valueNode = __retVal => ({ type: '__Val', __retVal });
    const newArray = (fn, d, elems = []) => ({ k: 'arr', id: ++objSeq, fn, d, elems, dyn: false });

    // ToPropertyDescriptor reads fields in order. defineProperties converts
    // the entire list before installing anything on the destination.
    const readDescriptor = (desc, holder, depth) => {
      if (isScalar(desc)) return fail(holder);
      const fields = {};
      for (const key of ['enumerable', 'configurable', 'value', 'writable', 'get', 'set']) {
        const value = readProperty(desc, key, holder, depth);
        if (holder.__thrownInfo) return;
        if (value.k === 'undef' && !materializeObj(desc.own ?? desc).m.has(key)) continue;
        if ((key === 'get' || key === 'set') && value.k !== 'undef' && invalidCallback(value)) return fail(holder);
        fields[key] = value;
      }
      if ((fields.get || fields.set) && (fields.value || fields.writable)) return fail(holder);
      return fields;
    };
    const defineOwn = (obj, key, fields, owner, depth) => {
      const array = obj.k === 'arr' && (arrayIndex(key) || key === 'length');
      const store = array ? obj : ownProperties(obj, owner, depth);
      const index = array ? Number(key) : null;
      const previous = array ? obj.elems[index] ?? obj.sparse?.get(index) : materializeObj(store).m.get(key);
      const accessor = fields.get || fields.set;
      const oldAccessor = previous?.k === 'getter' ? previous : null;
      const val = accessor ? { k: 'getter', fn: fields.get ?? oldAccessor?.fn, set: fields.set ?? oldAccessor?.set }
        : fields.value ?? previous ?? wrapKey(undefined);
      if (array && key === 'length') {
        writeCapturedTargetRef(obj, { keys: [key] }, val, obj.fn, obj.d, false);
        return;
      }
      markWrite(store, index ?? key);
      if (array) setArrayElem(store, index, val);
      else store.props.push(key === null ? { dyn: true, val } : { key, val });
      if (fields.enumerable || !previous || previous.hole) {
        if (isShortCircuitSkip('||', fields.enumerable)) store.hidden?.delete(key);
        else (store.hidden ??= new Set()).add(key);
      }
    };

    const assignMember = (ref, value, env, owner, depth, callDepth, holder) => {
      const { targetVal, keyInfo } = ref;
      if (!keyInfo.hasDynKey && keyInfo.keys.length === 1) {
        const prop = propVal(targetVal, keyInfo.keys[0], activeModCtx);
        if (prop.k === 'getter') {
          if (!prop.set || prop.set.k === 'undef') return fail(holder);
          return dispatchCallee(prop.set, [valueNode(value)], env, owner, depth, callDepth, holder, targetVal);
        }
      }
      writeCapturedTargetRef(targetVal, keyInfo, value, owner, depth, false);
    };

    // GetIterator caches next, but looks up return only on abrupt completion.
    // Drive consumers one item at a time so entry getters, mapping callbacks
    // and loop bodies can mutate the live source between successive steps.
    const openIterator = (source, env, owner, depth, callDepth, holder, arrayLike = false) => {
      const end = { done: true, value: wrapKey(undefined) };
      const unknown = { next: () => end, uncertain: true };
      const read = (obj, key) => readProperty(obj, key, holder, callDepth);
      const invoke = (fn, receiver, output = holder) => {
        const result = { __catchesSyncThrow: output.__catchesSyncThrow };
        dispatchCallee(fn, [], env, owner, depth, callDepth, result, receiver);
        if (result.__thrownInfo) output.__thrownInfo = result.__thrownInfo;
        return result.__retVal ?? { k: 'dyn' };
      };
      if (!knownType(source)) return unknown;
      if (source.k === 'str') source = newArray(owner, depth, Array.from(source.v, wrapKey));
      const method = isScalar(source) ? wrapKey(undefined) : read(source, Symbol.iterator);
      if (holder.__thrownInfo) return unknown;
      if (method.k === 'undef' || method.isNull) {
        if (!arrayLike || source.k === 'undef' || source.isNull) {
          fail(holder);
          return unknown;
        }
        const length = primitive(read(source, 'length'));
        if (length === unknownPrimitive) return unknown;
        if (typeof length === 'bigint') { fail(holder); return unknown; }
        const count = Math.max(0, Math.trunc(Number(length)) || 0);
        let i = 0;
        return { next: () => i < count ? { value: read(source, String(i++)) } : end };
      }
      if (invalidCallback(method)) { fail(holder); return unknown; }
      if (!knownType(method)) return unknown;
      const it = invoke(method, source);
      if (holder.__thrownInfo) return unknown;
      if (isScalar(it)) { fail(holder); return unknown; }
      const next = read(it, 'next');
      if (holder.__thrownInfo) return unknown;
      if (invalidCallback(next)) { fail(holder); return unknown; }
      if (!knownType(next)) return unknown;
      let done = false;
      return {
        next() {
          if (done || holder.__thrownInfo?.onlyThrow) return end;
          // Replay of a synchronous generator is bounded. Summarize the
          // remaining segments before the invocation budget runs out so
          // sparse yield* tails and the code after them both stay reachable.
          if (next.k === 'gen_next' && it.step >= 8 && !it.done) {
            done = true;
            invoke({ ...next, exhaust: true }, it);
            return it.exhaustYieldedVal ? { value: it.exhaustYieldedVal, uncertain: true } : end;
          }
          // Dispatch borrowed and bound methods exactly like direct calls.
          const result = invoke(next, it);
          if (holder.__thrownInfo?.onlyThrow) return end;
          // An uncertain entry doesn't end a built-in cursor. Preserve later
          // entries and the dynamic tail even if this item may be absent.
          if (result.collectionStep) return result.collectionStep;
          if (isScalar(result)) { fail(holder); return end; }
          const complete = isShortCircuitSkip('||', read(result, 'done'));
          if (complete || holder.__thrownInfo?.onlyThrow) { done = true; return end; }
          const value = read(result, 'value');
          if (complete === null) done = true;
          return { done: false, value, uncertain: complete === null };
        },
        close() {
          if (done || it.k === 'collection_iter') return;
          done = true;
          const output = holder.__thrownInfo ? {} : holder;
          const close = readProperty(it, 'return', output, callDepth);
          if (close.k === 'undef' || close.isNull || output.__thrownInfo) return;
          if (invalidCallback(close) || isScalar(invoke(close, it, output)) && !output.__thrownInfo) fail(output);
        },
      };
    };
    const drainIterator = (iterator, owner, depth, holder, consume) => {
      const out = newArray(owner, depth);
      out.dyn = !!iterator.uncertain;
      for (let i = 0; i < MAX_LOOP_STEPS; i++) {
        const step = iterator.next();
        if (step.done || holder.__thrownInfo?.onlyThrow) return out;
        const value = consume ? consume(step.value, i) : step.value;
        if (holder.__thrownInfo?.onlyThrow) { iterator.close?.(); return out; }
        // Use the same dense/sparse representation as later writes (e.g.
        // Promise.all replacing input promises with their resolved values).
        if (value) setArrayElem(out, getArrMaxLen(out), value);
        if (step.uncertain && value) {
          out.dyn = true;
          out.dynPushedFrom ??= i;
          out.dynPushedVal = mergeBranchVals(out.dynPushedVal, value);
        }
      }
      out.dyn = true;
      return out;
    };
    const consumeIterable = (input, env, owner, depth, callDepth, holder, consume, arrayLike) => {
      const source = select(input);
      // Preserve sparse indices and unknown tails without enumerating holes.
      if (!consume && source.k === 'arr' && !source.own && (source.dyn || getArrMaxLen(source) >= MAX_LOOP_STEPS)) {
        return { ...snapshotArrayVal(source), id: ++objSeq, fn: owner, d: depth };
      }
      const iterator = openIterator(source, env, owner, depth, callDepth, holder, arrayLike);
      return drainIterator(iterator, owner, depth, holder, consume);
    };
    const readEntry = (item, holder, depth, add) => {
      if (isScalar(item)) return fail(holder);
      const key = readProperty(item, '0', holder, depth);
      if (holder.__thrownInfo?.onlyThrow) return;
      const value = readProperty(item, '1', holder, depth);
      if (!holder.__thrownInfo?.onlyThrow) add(key, value);
    };

    const invalidWeakKey = (target, value, holder) => {
      if (!target.name.startsWith('Weak') || !knownType(value)) return false;
      const key = collectionKey(value);
      if (key !== null && (typeof key === 'object' || typeof key === 'symbol' && Symbol.keyFor(key) === undefined)) {
        return false;
      }
      const error = { k: 'instance', name: 'TypeError' };
      recordThrowSite(error);
      if (holder) holder.__thrownInfo = { hasThrow: true, onlyThrow: true, rejVal: error };
      return true;
    };

    const listenerOptions = (op, opts, target, type, cb, holder, env, owner, depth, callDepth) => {
      holder.__retVal = wrapKey(undefined);
      const read = key => holder.__thrownInfo ? wrapKey(undefined) : readProperty(opts, key, holder, callDepth);
      const adding = op === 'addEventListener';
      const supplied = opts.k !== 'undef' && !opts.isNull;
      let once = false, capture = false, signal;
      // Addition flattens options and registers abort cleanup before even
      // looking at handleEvent. Removal validates the listener first.
      if (adding && supplied && opts.bool !== undefined) capture = opts.bool;
      else if (adding && supplied) {
        if (isScalar(opts)) return fail(holder, invalidArgumentType);
        once = isShortCircuitSkip('||', read('once')) === true;
        capture = isShortCircuitSkip('||', read('capture')) === true;
        read('passive');
        const source = read('signal');
        if (holder.__thrownInfo) return;
        if (invalidSignal(source)) return fail(holder, invalidArgumentType);
        if (source.k !== 'undef') {
          const aborted = readProperty(source, 'aborted', holder, callDepth);
          if (holder.__thrownInfo || isShortCircuitSkip('||', aborted)) return;
          if (source.signal === true) signal = source;
          else if (knownType(source)) {
            const method = readProperty(source, 'addEventListener', holder, callDepth);
            if (holder.__thrownInfo) return;
            if (invalidCallback(method)) return fail(holder);
            const flag = (key, value) => ({ k: 'obj', props: [{ key, val: wrapKey(value) }] });
            const remove = { k: 'event_method', op: 'removeEventListener', target,
              hasBoundThis: true, boundThis: target, boundArgs: [type, cb, flag('capture', capture)] };
            const args = [wrapKey('abort'), remove, flag('once', true)];
            dispatchCallee(method, args.map(valueNode), env, owner, depth, callDepth + 1, holder, source);
            if (holder.__thrownInfo) return;
          }
        }
      }
      if (cb.k === 'undef' || cb.isNull) return;
      if (isScalar(cb)) return fail(holder, invalidArgumentType);
      if (!callable(cb)) readProperty(cb, 'handleEvent', holder, callDepth);
      if (!adding && supplied) capture = read('capture').bool === true;
      return { capture, once, signal };
    };

    const dispatchListeners = (target, name, args, env, owner, depth, callDepth) => {
      // Node saves the next link immediately before invoking a listener.
      // An append is visible if an intervening live link can reach it.
      const slots = () => target.listeners.filter(l => l.name == null || name == null || l.name === name);
      const event = target.name !== 'EventEmitter' && evalExpr(args[0], env, activeModCtx);
      let fired = false;
      let list = slots();
      let slot = list[0]?.slot;
      for (let i = 0; slot && i < MAX_LOOP_STEPS && callDepth < 16; i++) {
        if (event?.stopped) break;
        const live = slots();
        const listener = live.find(l => l.slot === slot);
        if (listener && event) list = live;
        slot = list[list.findIndex(l => l.slot === slot) + 1]?.slot;
        if (!listener || listener.signal?.aborted.bool) continue;
        if (listener.property && !(target.signal && name === 'abort')) continue;
        if (listener.once) {
          markWrite(target);
          target.listeners = target.listeners.filter(l => l !== listener);
        }
        const object = listener.cb.k === 'obj' && !listener.property;
        const callback = object ? readProperty(listener.cb, 'handleEvent', {}, callDepth) : listener.cb;
        if (callback.k === 'undef' || callback.isNull) continue;
        fired = true;
        dispatchCallee(callback, args, env, owner, depth, callDepth + 1, {}, object ? listener.cb : target);
      }
      return fired;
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
      calVal = select(calVal);
      if (calVal.k === 'choice') {
        let mergedRet = null;
        let hasNonThrowingBranch = false;
        let allOnlyThrow = calVal.vals.length > 0;
        const choiceThrows = [];
        const baseChoiceSnap = calVal.vals.length > 1 ? createStateSnapshot(env, fnOwner) : null;
        const choiceBranchSnaps = [];
        const branchOwnSettleStates = [];
        for (const optCal of calVal.vals) {
          if (baseChoiceSnap) restoreStateSnapshot(baseChoiceSnap);
          const branchSettlement = callAstNode?.__promSettlement
            ? {
                id: callAstNode.__promSettlement.id,
                state: callAstNode.__promSettlement.state,
                execThrowBucket: null,
                baseUncertainDepth: callAstNode.__promSettlement.baseUncertainDepth ?? 0,
              }
            : null;
          const holder = {
            type: '__ChoiceCall',
            __catchesSyncThrow: !!callAstNode?.__catchesSyncThrow,
            ...(branchSettlement ? { __promSettlement: branchSettlement } : {}),
          };
          dispatchCallee(optCal, rawArgNodes, env, fnOwner, condDepth, callDepth, holder, callThisVal);
          if (branchSettlement) branchOwnSettleStates.push(branchSettlement.state);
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
        if (callAstNode?.__promSettlement && branchOwnSettleStates.length > 0) {
          if (branchOwnSettleStates.every((s) => s === 'settled')) callAstNode.__promSettlement.state = 'settled';
          else if (branchOwnSettleStates.every((s) => s === 'unsettled')) callAstNode.__promSettlement.state = 'unsettled';
          else callAstNode.__promSettlement.state = 'maybe';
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
      const effThis = calVal.hasBoundThis ? calVal.boundThis : callThisVal;
      // The object a method came from determines its brand. Only the
      // receiver supplied by the call (or the first bind) can be mutated.
      switch (calVal.k) {
        case 'collection_method':
          if (!effThis?.collection || effThis.name !== calVal.target.name) return fail(callAstNode);
          break;
        case 'collection_next':
          if (effThis?.k !== 'collection_iter' || classOf(effThis.target) !== classOf(calVal.target.target)) return fail(callAstNode);
          break;
        case 'interval_method':
          if (effThis?.k !== 'interval') {
            if (callAstNode) callAstNode.__retVal = rejected({ k: 'instance', name: 'TypeError' });
            return;
          }
          break;
        case 'timer_method':
          if (effThis?.k !== 'timer') return fail(callAstNode);
          break;
        case 'event_method':
          if (effThis?.k !== 'events' || (effThis.name === 'EventEmitter') !== (calVal.target.name === 'EventEmitter')) return fail(callAstNode);
          break;
        case 'event_stop':
          if (effThis?.k !== 'event') return fail(callAstNode);
          break;
        case 'date_method':
          if (effThis?.name !== 'Date') return fail(callAstNode);
          break;
        case 'view_method':
          if (!views.has(effThis?.name) || (effThis.name === 'DataView') !== calVal.data ||
              effThis.buffer?.detached) return fail(callAstNode);
          return;
        case 'abort':
          if (effThis?.name !== 'AbortController') return fail(callAstNode);
          break;
        case 'throw_if_aborted':
          if (effThis?.signal !== true) return fail(callAstNode);
          break;
        case 'arr_push':
          if (!effThis || effThis.isNull || effThis.k === 'undef') return fail(callAstNode);
          if (effThis.k !== 'arr') return;
          calVal = { ...calVal, arr: effThis };
          break;
      }
      if (calVal.k === 'gen_next' && callAstNode?.type === Qt &&
          (effThis?.k !== 'gen' || effThis.fn.node.async !== calVal.gen.fn.node.async)) {
        if (calVal.gen.fn.node.async) callAstNode.__retVal = rejected({ k: 'instance', name: 'TypeError' });
        else fail(callAstNode);
        return;
      }
      if (effThis?.k === 'gen' && (calVal.k === 'gen_next' || calVal.k === 'gen_return')) {
        calVal = { ...calVal, gen: effThis };
      }
      const actualArgs = calVal.boundArray
        ? [spreadArgument(calVal.boundArray), ...rawArgNodes]
        : [
            ...(calVal.boundArgs ?? []).map((bv) => ({ type: '__Val', __retVal: bv })),
            ...(calVal.boundUnknownSpread ? [{ type: Xt, argument: { type: '__Val', __retVal: { k: 'dyn' } } }] : []),
            ...rawArgNodes,
          ];
      if (calVal.k === 'call_m' || (calVal.k === 'bind_m' && ['fn', 'arr_push'].includes(calVal.target?.k))) {
        const args = callArguments(actualArgs, env, activeModCtx, fnOwner, condDepth);
        const receiver = getArrayElem(args, 0);
        const tail = sliceArray(args, 1, fnOwner, condDepth);
        if (calVal.k === 'call_m') {
          dispatchCallee(calVal.target, [spreadArgument(tail)], env, fnOwner, condDepth, callDepth, callAstNode, receiver);
        } else if (callAstNode) {
          const target = calVal.target;
          const boundArray = target.boundArray
            ? callArguments([spreadArgument(target.boundArray), spreadArgument(tail)], env, activeModCtx, fnOwner, condDepth)
            : tail;
          callAstNode.__retVal = {
            ...target, hasBoundThis: true, boundThis: target.hasBoundThis ? target.boundThis : receiver, boundArray,
          };
        }
        return;
      }
      const argNodes = calVal.k === 'fn' || calVal.k === 'arr_push'
        ? actualArgs : flattenCallArgNodes(actualArgs, env, activeModCtx);
      const firstUnknownSpreadIdx = argNodes.findIndex((a) => a?.type === Xt);
      const hasUnknownSpread = firstUnknownSpreadIdx !== -1;
      const arg0Known = argNodes.length >= 1 && firstUnknownSpreadIdx !== 0;
      if (calVal.k === 'ipc_register' && !inUncalledPass) {
        for (const fn of alternatives(evalExpr(argNodes[1], env, activeModCtx))) {
          if (fn.k === 'fn') registeredHandlers.add(fn);
        }
        if (callAstNode) callAstNode.__retVal = { k: 'ipc_main' };
        return;
      }
      if (calVal.k === 'meta_resolve' && arg0Known) {
        const base = calVal.modCtx;
        const value = evalExpr(argNodes[0], env, activeModCtx);
        for (const opt of alternatives(value)) {
          const spec = opt.k === 'url' ? opt.href : opt.v;
          if (typeof spec !== 'string') continue;
          esmSpecs.push({ entryStart, spec, kind: 'meta', baseHref: base.modHref, basePath: base.modPath });
          const local = resolveLocalEsmSpec(base.modHref, spec);
          const href = isElectron40Builtin(spec) ? canonicalBuiltin(spec) : local?.urlHref;
          if (href && callAstNode) callAstNode.__retVal = { k: 'str', v: href };
        }
        return;
      }
      if (calVal.k === 'params_method') {
        const { target, op } = calVal;
        const args = argNodes.map(arg => primitive(evalExpr(arg, env, activeModCtx)));
        const writes = ['set', 'append', 'delete', 'sort'].includes(op);
        if (writes) markWrite(target);
        if (target.query === null || args.includes(unknownPrimitive) || hasUnknownSpread) {
          if (writes) target.query = null;
          if (callAstNode) callAstNode.__retVal = { k: 'dyn' };
          return;
        }
        const params = new URLSearchParams(target.query);
        const array = elems => ({ k: 'arr', id: ++objSeq, fn: fnOwner, d: condDepth, elems, dyn: false });
        try {
          const result = params[op](...args);
          if (writes) target.query = params.toString();
          if (callAstNode) callAstNode.__retVal = ['getAll', 'keys', 'values', 'entries'].includes(op)
            ? array(Array.from(result, item => Array.isArray(item) ? array(item.map(wrapKey)) : wrapKey(item)))
            : wrapKey(result);
        } catch {
          if (callAstNode) callAstNode.__retVal = { k: 'dyn' };
        }
        return;
      }
      if (calVal.k === 'array_from' || calVal.k === 'array_method') {
        const arg = i => argNodes[i] ? evalExpr(argNodes[i], env, activeModCtx) : wrapKey(undefined);
        const from = calVal.k === 'array_from';
        const source = from ? arg(0) : effThis;
        const { op } = calVal;
        if (!source || source.isNull || source.k === 'undef') return fail(callAstNode);
        if (!from && !arrayCallbacks.has(op)) {
          if (callAstNode) callAstNode.__retVal = collectionIterator(source, op) ?? { k: 'dyn' };
          return;
        }
        const callback = arg(from ? 1 : 0), receiver = arg(from ? 2 : 1);
        const optional = from || op === 'sort' || op === 'toSorted';
        if ((!optional || callback.k !== 'undef') && invalidCallback(callback)) return fail(callAstNode);
        const holder = callAstNode ?? {};
        const invoke = (values, self) => {
          // Array.from closes its iterator before the caller observes a
          // mapping exception. Capture the catch snapshot after return().
          const result = { __catchesSyncThrow: from };
          dispatchCallee(callback, values.map(valueNode), env, fnOwner, condDepth, callDepth + 1, result, self);
          if (result.__thrownInfo) holder.__thrownInfo = result.__thrownInfo;
          return result.__retVal ?? wrapKey(undefined);
        };
        if (from) {
          const map = callback.k === 'undef' ? null : (value, index) => invoke([value, wrapKey(index)], receiver);
          holder.__retVal = consumeIterable(source, env, fnOwner, condDepth, callDepth, holder, map, true);
          if (map && holder.__thrownInfo && !holder.__catchesSyncThrow) recordThrowSite(holder.__thrownInfo.rejVal);
          return;
        }
        if (source.k !== 'arr' || op === 'sort' || op === 'toSorted') return;
        const result = newArray(fnOwner, condDepth);
        const reduce = op.startsWith('reduce');
        const reverse = op === 'reduceRight' || op.startsWith('findLast');
        let acc = argNodes.length > 1 ? receiver : null;
        const count = getArrMaxLen(source);
        for (let i = 0; i < Math.min(count, MAX_LOOP_STEPS); i++) {
          const index = reverse ? count - i - 1 : i;
          const value = getArrayElem(source, index);
          if (!op.startsWith('find') && value.hole) continue;
          if (reduce && !acc) { acc = value; continue; }
          const args = [value, wrapKey(index), source];
          if (reduce) args.unshift(acc);
          const item = invoke(args, reduce ? wrapKey(undefined) : receiver);
          if (holder.__thrownInfo?.onlyThrow) return;
          const hit = isShortCircuitSkip('||', item);
          if (reduce) acc = item;
          else if (op === 'map') setArrayElem(result, index, item);
          else if (op === 'flatMap') result.elems.push(...(item.k === 'arr' ? getArraySpreadInfo(item).items : [item]));
          else if (op === 'filter' && hit !== false) result.elems.push(value);
          else if (op.startsWith('find') && hit || op === 'some' && hit || op === 'every' && hit === false) {
            holder.__retVal = op.startsWith('find') ? op.endsWith('Index') ? wrapKey(index) : value : wrapKey(hit);
            return;
          }
        }
        if (reduce && !acc) return fail(holder);
        holder.__retVal = reduce ? acc : ['map', 'filter', 'flatMap'].includes(op) ? result
          : wrapKey(op.endsWith('Index') ? -1 : op === 'every' ? true : op === 'some' ? false : undefined);
        return;
      }
      if (calVal.k === 'object_entries') {
        const source = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : wrapKey(undefined);
        const holder = callAstNode ?? {};
        if (source.k === 'undef' || source.isNull) return fail(holder);
        const { op } = calVal;
        if (op === 'fromEntries') {
          const props = [];
          consumeIterable(source, env, fnOwner, condDepth, callDepth, holder, item =>
            readEntry(item, holder, callDepth, (key, val) => {
              const name = propertyKey(key);
              props.push(name === null ? { dyn: true, val } : { key: name, val });
            }));
          holder.__retVal = { k: 'obj', id: ++objSeq, fn: fnOwner, d: condDepth, props };
          return;
        }
        const out = newArray(fnOwner, condDepth);
        const { entries, dyn, dynVal } = enumerablePropsOf(source);
        const pair = (key, val) => op === 'keys' ? key : op === 'values' ? val : newArray(fnOwner, condDepth, [key, val]);
        for (const [key] of entries) {
          if (typeof key === 'symbol') continue;
          const value = op === 'keys' ? null : readProperty(source, key, holder, callDepth);
          if (holder.__thrownInfo?.onlyThrow) return;
          out.elems.push(pair(wrapKey(key), value));
        }
        if (dyn) {
          out.dyn = true;
          out.dynPushedFrom = out.elems.length;
          out.dynPushedVal = pair({ k: 'dyn' }, dynVal ?? { k: 'dyn' });
        }
        holder.__retVal = out;
        return;
      }
      if (calVal.k === 'collection_method') {
        const arg = i => argNodes[i] ? evalExpr(argNodes[i], env, activeModCtx) : { k: 'undef' };
        if (calVal.op === 'forEach') {
          const cb = arg(0), receiver = arg(1);
          if (invalidCallback(cb)) return fail(callAstNode);
          const it = collectionIterator(effThis, 'values');
          for (let i = 0; i < MAX_LOOP_STEPS && callDepth < 16; i++) {
            const { done, value, key } = collectionStep(it);
            if (done) break;
            const args = [value, key, effThis].map(__retVal => ({ type: '__Val', __retVal }));
            const result = {};
            dispatchCallee(cb, args, env, fnOwner, condDepth, callDepth + 1, result, receiver);
            if (result.__thrownInfo && callAstNode) callAstNode.__thrownInfo = result.__thrownInfo;
            if (result.__thrownInfo?.onlyThrow) break;
          }
          if (callAstNode) callAstNode.__retVal = { k: 'undef' };
          return;
        }
        const key = arg(0);
        if (['set', 'add'].includes(calVal.op) && invalidWeakKey(effThis, key, callAstNode)) return;
        const result = collectionOperation(effThis, calVal.op, key, arg(1));
        if (callAstNode && calVal.op === 'get' && !effThis.uncertain && collectionKey(key) !== unknownPrimitive) {
          testedCells.set(callAstNode, { target: effThis, key: collectionKey(key) });
        }
        if (callAstNode) callAstNode.__retVal = result;
        return;
      }
      if (calVal.k === 'string_test' && callAstNode && arg0Known) {
        const arg = primitive(evalExpr(argNodes[0], env, activeModCtx));
        if (typeof arg === 'string' && argNodes.length === 1) {
          callAstNode.__retVal = { k: 'prim', bool: calVal.text[calVal.op](arg) };
        }
        return;
      }
      if ((calVal.k === 'bytes' || calVal.k === 'intrinsic' && errorTypes.has(calVal.name)) && callAstNode) {
        callAstNode.__retVal = { k: 'instance', name: calVal.name };
        return;
      }
      if (calVal.k === 'byte_test' && callAstNode) {
        const value = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: hasUnknownSpread ? 'dyn' : 'undef' };
        callAstNode.__retVal = alternatives(value).map(item => {
          if (!knownType(item)) return { k: 'dyn' };
          const kind = classOf(item);
          return { k: 'prim', bool: kind === 'Buffer' || calVal.op === 'isView' && views.has(kind) };
        }).reduce(mergeBranchVals);
        return;
      }
      if (calVal.k === 'intrinsic' && calVal.name === 'Symbol' && callAstNode) {
        callAstNode.__retVal = wrapKey(Symbol());
        return;
      }
      if (calVal.k === 'date_method' && callAstNode) {
        callAstNode.__retVal = effThis.time;
        return;
      }
      if (calVal.k === 'clone' && callAstNode) {
        if (!argNodes.length) return fail(callAstNode, { ...invalidArgumentType, code: 'ERR_MISSING_ARGS' });
        if (!arg0Known) return;
        const input = evalExpr(argNodes[0], env, activeModCtx);
        const options = argNodes[1] ? select(evalExpr(argNodes[1], env, activeModCtx)) : wrapKey(undefined);
        const invalid = signalException('DataCloneError', 25, 'Value could not be cloned');
        const transfers = new Set();
        // The Electron 40 Web IDL dictionary converter accepts null as empty.
        if (options.k !== 'undef' && !options.isNull) {
          if (isScalar(options)) return fail(callAstNode, invalidArgumentType);
          const list = readProperty(options, 'transfer', callAstNode, callDepth);
          if (callAstNode.__thrownInfo) return;
          if (list.k !== 'undef') {
            if (isScalar(list)) return fail(callAstNode, invalidArgumentType);
            const items = consumeIterable(list, env, fnOwner, condDepth, callDepth, callAstNode,
              item => isScalar(item) ? fail(callAstNode, invalidArgumentType) : item);
            if (callAstNode.__thrownInfo) return;
            for (const buffer of items.elems) {
              if (!knownType(buffer)) continue;
              if (buffer.name !== 'ArrayBuffer' || buffer.detached || transfers.has(buffer)) return fail(callAstNode, invalid);
              transfers.add(buffer);
            }
          }
        }
        const read = (obj, key) => {
          const val = readProperty(obj, key, callAstNode, callDepth);
          if (callAstNode.__thrownInfo?.onlyThrow) throw callAstNode;
          return val;
        };
        let result;
        try { result = cloneValue(input, fnOwner, condDepth, read, select); }
        catch (error) { if (error === callAstNode) return; throw error; }
        if (result.invalid) return fail(callAstNode, invalid);
        if (result.uncertain) {
          recordThrowSite(invalid);
          callAstNode.__thrownInfo = { hasThrow: true, onlyThrow: false, rejVal: invalid };
        }
        // Commit transfers only after successful serialization, including
        // buffers absent from the value graph. Views share the backing state.
        for (const buffer of transfers) {
          markWrite(buffer);
          buffer.detached = true;
        }
        callAstNode.__retVal = result.value;
        return;
      }
      if (calVal.k === 'coerce' && callAstNode && !hasUnknownSpread) {
        const arg = evalExpr(argNodes[0], env, activeModCtx);
        const value = arg.k === 'timer' ? (arg.immediate ? '[object Object]' : arg.id) : primitive(arg);
        if (value !== unknownPrimitive || !argNodes.length) {
          callAstNode.__retVal = calVal.op === 'Number' ? { k: 'prim', num: argNodes.length ? Number(value) : 0 }
            : calVal.op === 'String' ? { k: 'str', v: argNodes.length ? String(value) : '' }
            : { k: 'prim', bool: !!argNodes.length && Boolean(value) };
        }
        return;
      }
      if (calVal.k === 'number_is_nan' && callAstNode && arg0Known) {
        const value = primitive(evalExpr(argNodes[0], env, activeModCtx));
        if (value !== unknownPrimitive) callAstNode.__retVal = { k: 'prim', bool: Number.isNaN(value) };
        return;
      }
      if (calVal.k === 'object_op') {
        const holder = callAstNode ?? {};
        const arg = index => argNodes[index] ? select(evalExpr(argNodes[index], env, activeModCtx)) : wrapKey(undefined);
        const obj = arg(0);
        const create = calVal.op === 'create';
        if (isScalar(obj) && !(create && obj.isNull)) return fail(holder);
        const target = create ? { k: 'obj', id: ++objSeq, fn: fnOwner, d: condDepth, props: [], proto: obj } : obj;
        const input = arg(1);
        const pending = [];
        if (calVal.op === 'defineProperty') {
          pending.push([propertyKey(input), readDescriptor(arg(2), holder, callDepth)]);
        } else if (!(create && input.k === 'undef')) {
          if (input.k === 'undef' || input.isNull || input.k === 'str' && input.v) return fail(holder);
          for (const [key] of enumerablePropsOf(input).entries) {
            const desc = readProperty(input, key, holder, callDepth);
            if (holder.__thrownInfo) return;
            pending.push([key, readDescriptor(desc, holder, callDepth)]);
            if (holder.__thrownInfo) return;
          }
        }
        if (holder.__thrownInfo) return;
        for (const [key, fields] of pending) defineOwn(target, key, fields, fnOwner, condDepth);
        holder.__retVal = target;
        return;
      }
      if (calVal.k === 'event_stop') {
        effThis.stopped = true;
        if (callAstNode) callAstNode.__retVal = { k: 'undef' };
        return;
      }
      if (calVal.k === 'event_method') {
        const target = effThis;
        const { op } = calVal;
        const dom = op === 'addEventListener' || op === 'removeEventListener';
        if (!hasUnknownSpread && (!arg0Known || dom && argNodes.length < 2)) {
          return fail(callAstNode, { k: 'instance', name: 'TypeError', code: 'ERR_MISSING_ARGS' });
        }
        const arg = evalExpr(argNodes[0], env, activeModCtx);
        const name = op === 'dispatchEvent' ? arg.type : propertyKey(arg);
        if (op === 'emit' || op === 'dispatchEvent') {
          const args = op === 'emit' ? argNodes.slice(1) : argNodes;
          if (op === 'dispatchEvent' && arg.k === 'event') arg.target = target;
          const fired = dispatchListeners(target, name, args, env, fnOwner, condDepth, callDepth);
          if (callAstNode) callAstNode.__retVal = { k: 'prim', bool: op === 'dispatchEvent' || fired };
        } else {
          const cb = evalExpr(argNodes[1], env, activeModCtx);
          if (cb.k === 'fn') calledFnNodes.add(cb.node);
          const holder = callAstNode ?? {};
          const options = dom && argNodes[2] ? evalExpr(argNodes[2], env, activeModCtx) : wrapKey(undefined);
          const flags = dom ? listenerOptions(op, options, target, arg, cb, holder, env, fnOwner, condDepth, callDepth)
            : { once: op === 'once', capture: false };
          if (!flags || holder.__thrownInfo) return;
          const { once, capture, signal } = flags;
          const match = l => !l.property && l.name === name && l.cb === cb && l.capture === capture;
          markWrite(target);
          target.listeners = target.listeners.filter(l => !l.signal?.aborted.bool);
          if (op === 'removeEventListener') {
            target.listeners = target.listeners.filter(l => !match(l));
          } else if (!dom || !target.listeners.some(match)) {
            target.listeners.push({ name, cb, once, capture, slot: {}, signal });
          }
          holder.__retVal = dom ? wrapKey(undefined) : target;
        }
        return;
      }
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
      // Apply uses CreateListFromArrayLike, not the iterator protocol.
      // A plain generator has no length, so defaults see zero arguments.
      const applyList = (arg) => {
        if (!arg) return null;
        const value = select(evalExpr(arg, env, activeModCtx));
        if (value.k === 'gen') return { k: 'arr', elems: [] };
        if (value.k === 'obj') {
          const length = propVal(value, 'length', activeModCtx);
          if (length.k === 'undef') return { k: 'arr', elems: [] };
          if (length.num >= 0 && length.num <= MAX_ARRAY_SPREAD) {
            const elems = Array.from({ length: length.num }, (_, i) => readProperty(value, String(i), {}, callDepth));
            return { k: 'arr', elems };
          }
        }
        return arrayArgument(value);
      };
      if (calVal.k === 'apply_m' && calVal.target) {
        if (firstUnknownSpreadIdx === 0 || firstUnknownSpreadIdx === 1) return;
        const nextThis = argNodes[0] ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        const arrVal = applyList(argNodes[1]);
        if (arrVal?.k === 'arr') {
          const synthArgs = [spreadArgument(arrVal)];
          dispatchCallee(calVal.target, synthArgs, env, fnOwner, condDepth, callDepth, callAstNode, nextThis);
        } else if (!argNodes[1] || arrVal?.k === 'undef' || arrVal?.isNull) {
          dispatchCallee(calVal.target, [], env, fnOwner, condDepth, callDepth, callAstNode, nextThis);
        }
        return;
      }
      if (calVal.k === 'refl_apply' && argNodes.length >= 2) {
        if (firstUnknownSpreadIdx >= 0 && firstUnknownSpreadIdx <= 2) return;
        const targetFn = evalExpr(argNodes[0], env, activeModCtx);
        const nextThis = argNodes[1] ? evalExpr(argNodes[1], env, activeModCtx) : { k: 'undef' };
        const arrVal = applyList(argNodes[2]);
        if (arrVal?.k === 'arr') {
          const synthArgs = [spreadArgument(arrVal)];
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
          const evaledPush = [];
          for (const pNode of actualArgs) {
            if (!pNode) {
              evaledPush.push({ kind: 'val', val: { k: 'undef' } });
            } else if (pNode.type === '__ArrSpread' && pNode.arr) {
              evaledPush.push({ kind: 'arr', arr: snapshotArrayVal(pNode.arr) });
            } else if (pNode.type === Xt) {
              const sv = arrayArgument(evalExpr(pNode.argument, env, activeModCtx));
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
          const targetArr = calVal.arr;
          const pushStart = getArrMinLen(targetArr);
          const isWeakPush = condDepth > (targetArr.d ?? 0);
          const pushSingle = (itemVal, optional = false) => {
            if (!targetArr.dyn) {
              const lo = getArrMinLen(targetArr);
              const hi = getArrMaxLen(targetArr);
              if (!isWeakPush && !optional && lo === hi) {
                setArrayElem(targetArr, hi, itemVal);
                targetArr.explicitLen = hi + 1;
                delete targetArr.minLen;
              } else if (hi - lo <= 32) {
                for (let idx = lo; idx <= hi; idx += 1) {
                  const merged =
                    idx < hi ? mergeBranchVals(getArrayElem(targetArr, idx), itemVal) : mergeBranchVals(itemVal, { k: 'undef' });
                  setArrayElem(targetArr, idx, merged);
                }
                const nextLo = isWeakPush || optional ? lo : lo + 1;
                const nextHi = hi + 1;
                targetArr.explicitLen = nextHi;
                if (nextLo < nextHi) targetArr.minLen = nextLo;
                else delete targetArr.minLen;
              } else {
                targetArr.minLen = lo;
                targetArr.dyn = true;
                delete targetArr.explicitLen;
                targetArr.dynPushedFrom = targetArr.dynPushedFrom !== undefined ? Math.min(targetArr.dynPushedFrom, lo) : lo;
                targetArr.dynPushedVal = targetArr.dynPushedVal
                  ? mergeBranchVals(targetArr.dynPushedVal, itemVal)
                  : itemVal;
              }
            } else {
              const lo = targetArr.minLen ?? 0;
              targetArr.dynPushedFrom = targetArr.dynPushedFrom !== undefined ? Math.min(targetArr.dynPushedFrom, lo) : lo;
              targetArr.dynPushedVal = targetArr.dynPushedVal
                ? mergeBranchVals(targetArr.dynPushedVal, itemVal)
                : itemVal;
              if (!isWeakPush && !optional) targetArr.minLen = lo + 1;
            }
          };
          for (const item of evaledPush) {
            if (item.kind === 'val') {
              if (!isWeakPush && arrayLengths(targetArr)) copyArrayInto(targetArr, getArrMaxLen(targetArr), { elems: [item.val] });
              else pushSingle(item.val, false);
            } else if (item.kind === 'arr') {
              const iLo = getArrMinLen(item.arr);
              const iHi = getArrMaxLen(item.arr);
              if (!isWeakPush && arrayLengths(item.arr) && arrayLengths(targetArr)) {
                copyArrayInto(targetArr, getArrMaxLen(targetArr), item.arr);
              } else if (!item.arr.dyn && iHi <= MAX_ARRAY_SPREAD) {
                for (let k = 0; k < iHi; k += 1) {
                  pushSingle(getArrayElem(item.arr, k), k >= iLo);
                }
              } else {
                const loBefore = getArrMinLen(targetArr);
                targetArr.minLen = loBefore;
                targetArr.dyn = true;
                delete targetArr.explicitLen;
                const spInfo = getArraySpreadInfo(item.arr);
                for (const ev of spInfo.items) {
                  targetArr.dynPushedFrom =
                    targetArr.dynPushedFrom !== undefined ? Math.min(targetArr.dynPushedFrom, loBefore) : loBefore;
                  targetArr.dynPushedVal = targetArr.dynPushedVal ? mergeBranchVals(targetArr.dynPushedVal, ev) : ev;
                }
              }
            } else {
              const loBefore = getArrMinLen(targetArr);
              targetArr.minLen = loBefore;
              targetArr.dyn = true;
              delete targetArr.explicitLen;
            }
          }
          if (targetArr.dyn) markWrite(targetArr);
          else {
            // Only visit stored elements, even if the spread contains a very large hole.
            for (let i = pushStart; i < targetArr.elems.length; i++) markWrite(targetArr, i);
            for (const i of targetArr.sparse?.keys() ?? []) if (i >= pushStart) markWrite(targetArr, i);
          }
          if (callAstNode) {
            if (!targetArr.dyn) {
              const minL = getArrMinLen(targetArr);
              const maxL = getArrMaxLen(targetArr);
              if (minL === maxL) {
                callAstNode.__retVal = { k: 'prim', num: maxL };
              } else if (maxL - minL <= 7) {
                let lenAcc = null;
                for (let l = minL; l <= maxL; l += 1) {
                  const cur = { k: 'prim', num: l };
                  lenAcc = lenAcc ? mergeBranchVals(lenAcc, cur) : cur;
                }
                callAstNode.__retVal = lenAcc ?? { k: 'prim' };
              } else {
                callAstNode.__retVal = { k: 'prim' };
              }
            } else {
              callAstNode.__retVal = { k: 'prim' };
            }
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
          const bn = builtinNamespaceForSpec(sp, true);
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
          let bn = builtinNamespaceForSpec(sp, true);
          if (!bn && calVal.base && !calVal.dynBase && activeModCtx.resolveLocalImportedVal) {
            bn = activeModCtx.resolveLocalImportedVal(ge(calVal.base).href, sp, '*require*');
          }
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
        const curFinRec = activeGenStack.get(g.fn.node) ?? 0;
        if (
          callDepth >= maxD ||
          curFinRec >= 8 ||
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
          activeGenStack.set(g.fn.node, curFinRec + 1);
          try {
            const finalValue = invokeInlineFn(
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
            if (g.lastStepHasReturn) g.pendingReturn = finalValue;
          } finally {
            if (curFinRec === 0) activeGenStack.delete(g.fn.node);
            else activeGenStack.set(g.fn.node, curFinRec);
          }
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
      const makeIterRes = (stepVal, done) => ({
        k: 'obj',
        id: ++objSeq,
        fn: fnOwner,
        d: condDepth,
        props: [
          { key: 'value', val: stepVal },
          { key: 'done', val: { k: 'prim', bool: done } },
        ],
      });
      if (calVal.k === 'iterator_self') {
        if (callAstNode) callAstNode.__retVal = effThis ?? wrapKey(undefined);
        return;
      }
      if (calVal.k === 'collection_next') {
        const step = collectionStep(effThis);
        if (step.value?.k === 'getter' && effThis.target.k === 'arr') {
          step.value = readProperty(effThis.target, String(effThis.cursor - 1), callAstNode ?? {}, callDepth);
        }
        if (callAstNode) {
          callAstNode.__retVal = makeIterRes(step.value, step.uncertain ? undefined : step.done);
          callAstNode.__retVal.collectionStep = step;
        }
        return;
      }
      if (calVal.k === 'interval_method' ||
          ['gen_next', 'gen_return', 'gen_throw'].includes(calVal.k) && calVal.gen?.fn.node.async) {
        const g = calVal.gen ?? effThis;
        const promise = pendingPromise();
        if (callAstNode) callAstNode.__retVal = promise;
        if (callDepth >= 16) return;
        g.requests ??= [];
        g.requests.push({
          promise, record: makeIterRes,
          close: calVal.k === 'gen_return' || calVal.op === 'return',
          throwing: calVal.k === 'gen_throw' || calVal.op === 'throw',
          value: arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' },
          owner: fnOwner, depth: condDepth, callDepth,
        });
        if (g.requests.length === 1) advanceGenerator(g);
        return;
      }
      if (calVal.k === 'gen_return' && calVal.gen?.fn) {
        const g = calVal.gen;
        markWrite(g);
        g.pendingReturn = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        if (callAstNode) callAstNode.__retVal = makeIterRes(g.pendingReturn, true);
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
        if (callAstNode) {
          callAstNode.__retVal = makeIterRes(g.lastYielded ? g.lastYieldedVal : g.pendingReturn, g.done);
        }
        return;
      }
      if (calVal.k === 'gen_next' && calVal.gen?.fn) {
        const g = calVal.gen;
        markWrite(g);
        const sentVal = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        g.lastYielded = false;
        if (calVal.exhaust) g.exhaustYieldedVal = null;
        if (g.done) {
          if (callAstNode && !calVal.exhaust) callAstNode.__retVal = makeIterRes({ k: 'undef' }, true);
          return;
        }
        if (g.pendingFinalizers !== null && g.pendingFinalizers !== undefined) {
          driveGeneratorFinalizers(g, !!calVal.exhaust);
          if (callAstNode && !calVal.exhaust) {
            callAstNode.__retVal = makeIterRes(g.lastYielded ? g.lastYieldedVal : (g.pendingReturn ?? { k: 'undef' }), g.done);
          }
          return;
        }
        if (!calVal.exhaust && Array.isArray(g.possibleSteps) && g.possibleSteps.length > 1) {
          const candSteps = g.possibleSteps.slice();
          delete g.possibleSteps;
          const baseGenSnap = createStateSnapshot(env, fnOwner);
          const branchSnaps = [];
          let mergedStepVal = null;
          let anyYielded = false;
          for (const cs of candSteps) {
            restoreStateSnapshot(baseGenSnap);
            delete g.possibleSteps;
            g.step = cs;
            g.done = false;
            const subHolder = { type: '__GenStepBranch' };
            dispatchCallee(
              { k: 'gen_next', gen: g, exhaust: false },
              arg0Known ? [{ type: '__Val', __retVal: sentVal }] : [],
              env,
              fnOwner,
              condDepth,
              callDepth,
              subHolder
            );
            if (g.lastYielded) anyYielded = true;
            const sv = subHolder.__retVal ? propVal(subHolder.__retVal, 'value', activeModCtx) : { k: 'undef' };
            mergedStepVal = mergedStepVal ? mergeBranchVals(mergedStepVal, sv) : sv;
            branchSnaps.push(createStateSnapshot(env, fnOwner));
          }
          if (branchSnaps.length > 0) mergeStateSnapshots(baseGenSnap, branchSnaps);
          g.lastYielded = anyYielded;
          g.lastYieldedVal = mergedStepVal ?? { k: 'undef' };
          if (callAstNode) callAstNode.__retVal = makeIterRes(mergedStepVal ?? { k: 'undef' });
          return;
        }
        const prevStep = g.step ?? 0;
        const targetSeg = calVal.exhaust ? Infinity : prevStep;
        if (!calVal.exhaust) {
          g.step = prevStep + 1;
          if (prevStep >= 1) {
            if (!g.resumeVals) g.resumeVals = new Map();
            g.resumeVals.set(prevStep - 1, sentVal);
          }
        } else {
          g.step = Infinity;
        }
        const maxD = inUncalledPass ? (isRendererBundle ? 2 : 6) : 6;
        const maxBytes = inUncalledPass ? (isRendererBundle ? 1024 : 4096) : 16384;
        const maxCalls = inUncalledPass ? (isRendererBundle ? 2 : 12) : 32;
        const curGenRec = activeGenStack.get(g.fn.node) ?? 0;
        if (
          callDepth < maxD &&
          curGenRec < 8 &&
          g.fn.node.end - g.fn.node.start <= maxBytes &&
          (g.c = (g.c ?? 0) + 1) <= maxCalls
        ) {
          activeGenStack.set(g.fn.node, curGenRec + 1);
          let genStepRet = { k: 'undef' };
          g.lastStepHasReturn = false;
          try {
            genStepRet = invokeInlineFn(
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
                throwHolder: callAstNode,
              },
              g.callThisVal ?? null
            );
          } finally {
            if (curGenRec === 0) activeGenStack.delete(g.fn.node);
            else activeGenStack.set(g.fn.node, curGenRec);
          }
          if (callAstNode && !calVal.exhaust) {
            const stepOutVal = g.lastYielded
              ? g.lastStepHasReturn
                ? mergeBranchVals(g.lastYieldedVal ?? { k: 'undef' }, genStepRet ?? { k: 'undef' })
                : (g.lastYieldedVal ?? { k: 'undef' })
              : (genStepRet ?? { k: 'undef' });
            callAstNode.__retVal = makeIterRes(stepOutVal, g.lastStepHasReturn && g.lastYielded ? undefined : g.done);
          }
        } else {
          if (!calVal.exhaust) g.step = prevStep;
          if (calVal.exhaust) g.exhaustYieldedVal = { k: 'dyn' };
          if (callAstNode && !calVal.exhaust) callAstNode.__retVal = makeIterRes({ k: 'dyn' });
          calledFnNodes.delete(g.fn.node);
        }
        return;
      }
      if (calVal.k === 'throw_if_aborted') {
        const { aborted, reason } = effThis;
        if (aborted.bool !== false) {
          recordThrowSite(reason);
          if (callAstNode) callAstNode.__thrownInfo = { hasThrow: true, onlyThrow: aborted.bool === true, rejVal: reason };
        }
        if (callAstNode) callAstNode.__retVal = { k: 'undef' };
        return;
      }
      if (calVal.k === 'abort' || calVal.k === 'signal_factory') {
        const signal = calVal.k === 'abort' ? effThis.signal : makeSignal();
        const input = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        const abort = reason => {
          // Mark the whole dependent graph before dispatching the first event.
          // The first source wins, including for nested or repeated any() inputs.
          const changed = [];
          const propagate = source => {
            if (source.aborted.bool === true) return;
            markWrite(source);
            source.aborted = { k: 'prim', bool: true };
            source.reason = reason;
            changed.push(source);
            for (const child of source.subscribers) propagate(child);
            source.subscribers = [];
          };
          propagate(signal);
          for (const source of changed) {
            const cancelled = timers.filter(job => job.signal === source);
            timers = timers.filter(job => job.signal !== source);
            for (const job of cancelled) job.abort();
            const event = { k: 'event', name: 'Event', type: 'abort', target: source };
            dispatchListeners(source, 'abort', [{ type: '__Val', __retVal: event }],
              env, fnOwner, condDepth, callDepth);
          }
        };
        if (calVal.op === 'timeout') {
          timers.push({ due: virtualTime + timerDelay(input),
            run: () => abort(signalException('TimeoutError', 23, signalTimeoutMessage)) });
        } else if (calVal.op === 'any') {
          const sources = consumeIterable(input, env, fnOwner, condDepth, callDepth, callAstNode, item => {
            if (knownType(item) && item.signal !== true) return fail(callAstNode);
            return item;
          });
          if (callAstNode.__thrownInfo?.onlyThrow) return;
          const { items, hasDynTail } = sources.k === 'arr' ? getArraySpreadInfo(sources) : { items: [], hasDynTail: true };
          const first = items.find(item => item.aborted?.bool);
          if (first) abort(first.reason);
          else {
            if (hasDynTail || items.some(item => item.aborted?.bool !== false)) {
              signal.aborted = signal.reason = { k: 'dyn' };
            }
            for (const source of new Set(items)) {
              if (!source.subscribers) continue;
              markWrite(source);
              source.subscribers.push(signal);
            }
          }
        } else abort(input.k === 'undef' ? signalException('AbortError', 20, 'This operation was aborted') : input);
        if (callAstNode) callAstNode.__retVal = calVal.signal ? { k: 'undef' } : signal;
        return;
      }
      if (calVal.k === 'timer_method') {
        const handle = effThis;
        const { op } = calVal;
        if (op !== 'hasRef' && op !== Symbol.toPrimitive) markWrite(handle);
        if (op === 'ref' || op === 'unref') handle.refed = op === 'ref';
        if (op === 'close' || op === Symbol.dispose) cancelTimer(handle);
        if (op === 'refresh' && !handle.cancelled) {
          handle.active = true;
          timers = timers.filter(t => t.handle !== handle);
          timers.push({ ...handle.job, due: virtualTime + handle.delay, handle });
        }
        if (callAstNode) callAstNode.__retVal = op === 'hasRef' ? { k: 'prim', bool: timerHasRef(handle, handle.refed) }
          : op === Symbol.toPrimitive ? { k: 'prim', num: handle.id } : op === Symbol.dispose ? { k: 'undef' } : handle;
        return;
      }
      if (calVal.k === 'timer_cancel') {
        const { job } = calVal;
        timers = timers.filter(item => item !== job && (!job.handle || job.handle !== item.handle));
        job.abort();
        if (callAstNode) callAstNode.__retVal = wrapKey(undefined);
        return;
      }
      if (calVal.k === 'delay') {
        const { op } = calVal;
        const arg = index => argNodes[index] ? evalExpr(argNodes[index], env, activeModCtx) : { k: 'undef' };
        const immediate = op === 'setImmediate' || op === 'yield';
        const ms = immediate ? { k: 'undef' } : arg(0);
        const value = op === 'wait' || op === 'yield' ? { k: 'undef' } : arg(immediate ? 0 : 1);
        const opts = op === 'yield' ? { k: 'undef' } : arg(immediate || op === 'wait' ? 1 : 2);
        if (op === 'setInterval') {
          if (callAstNode) callAstNode.__retVal = { k: 'interval', ms, value, opts, ticks: 0,
            context: { env, owner: fnOwner, depth: condDepth, callDepth } };
          return;
        }
        const { signal, error } = timerOptions(ms, opts);
        const due = virtualTime + (immediate ? 0 : timerDelay(ms));
        const promise = pendingPromise();
        if (error) settle(promise, rejected(error));
        else {
          const clockResult = signal.k === 'undef' ? promise : pendingPromise();
          const job = { signal, due, env, owner: fnOwner, depth: condDepth, callDepth,
            run: () => resolveInto(clockResult, value),
            abort: () => settle(clockResult, rejected(abortError(readProperty(signal, 'reason', {})))) };
          timers.push(job);
          if (promise !== clockResult) {
            const failure = timerListener(job, true);
            if (failure) return fail(callAstNode, failure);
            // SafePromisePrototypeFinally forwards, runs cleanup, adopts
            // the resulting promise and forwards once more.
            onReaction(clockResult, () => queueAfter(1, () => {
              const error = timerListener(job, false);
              if (error) queueAfter(1, () => settle(promise, rejected(error)));
              else queueAfter(3, () => settle(promise, clockResult));
            }));
          }
        }
        if (callAstNode) callAstNode.__retVal = promise;
        return;
      }
      if (calVal.k === 'schedule' && (arg0Known || !argNodes.length)) {
        const cb = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        const op = calVal.op;
        if (op.startsWith('clear')) {
          const id = primitive(cb);
          const handle = cb.k === 'timer' ? cb : id !== unknownPrimitive &&
            timers.find(t => t.handle?.id === Number(id))?.handle;
          if (handle && handle.immediate === (op === 'clearImmediate')) {
            cancelTimer(handle);
          }
          return;
        }
        if (cb.k === 'fn') calledFnNodes.add(cb.node);
        const timeout = op === 'setTimeout' || op === 'setInterval';
        const ms = timeout ? evalExpr(argNodes[1], env, activeModCtx) : null;
        if (timeout || op === 'setImmediate') {
          // Validate before enqueuing. A synchronous throw belongs to the
          // current try frame, including when the timer call is nested.
          const invalid = ['prim', 'str', 'undef', 'obj', 'arr', 'prom', 'instance', 'timer', 'events', 'url'].includes(cb.k);
          const bigint = ms?.bigint !== undefined;
          if (invalid || bigint || !knownType(cb)) {
            const error = invalid || !knownType(cb) ? invalidArgumentType
              : { k: 'instance', name: 'TypeError', message: 'Cannot convert a BigInt value to a number' };
            recordThrowSite(error);
            if (callAstNode) callAstNode.__thrownInfo = { hasThrow: true, onlyThrow: invalid || bigint, rejVal: error };
            if (invalid || bigint) return;
          }
        }
        const args = op === 'queueMicrotask' ? [] : argNodes.slice(timeout ? 2 : 1);
        const job = { env, fnOwner, run: () =>
          dispatchCallee(cb, args, env, fnOwner, condDepth, 0, { __catchesSyncThrow: true })
        };
        if (op === 'queueMicrotask' || op === 'nextTick') {
          (op === 'nextTick' ? ticks : microtaskQueue).push(job);
          if (callAstNode) callAstNode.__retVal = { k: 'undef' };
        } else {
          const delay = timeout ? timerDelay(ms) : 0;
          const handle = { k: 'timer', id: nextTimerId++, active: true, refed: true, immediate: !timeout,
            repeat: op === 'setInterval', job, delay };
          timers.push({ ...job, due: virtualTime + delay, handle });
          if (callAstNode) callAstNode.__retVal = handle;
        }
        return;
      }
      if (calVal.k === 'dyn') {
        for (const arg of argNodes) {
          const cb = evalExpr(arg, env, activeModCtx);
          // Hosts can retain a resolver directly or in a callback closure.
          if (cb.k !== 'prom_res_cb' && !(cb.k === 'fn' && capturesResolver(cb))) continue;
          external.push({ env, fnOwner, run: () =>
            dispatchCallee(cb, [{ type: '__Val', __retVal: { k: 'dyn' } }], env, fnOwner, condDepth, 0,
              { __catchesSyncThrow: true })
          });
        }
        return;
      }
      if (calVal.k === 'prom_res_cb' && calVal.bucket) {
        const syncSettle =
          !activeAsyncSuspended && calVal.settlementId !== undefined
            ? (activeSyncSettlements.get(calVal.settlementId) ?? null)
            : null;
        if (syncSettle) {
          if (syncSettle.state === 'settled') return;
        } else if (calVal.rootSettlement && calVal.rootSettlement.state === 'settled') {
          return;
        }
        const value = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        // AlreadyResolved is set before Get(then). Its getter may re-enter
        // either resolving function, even from a nested execution frame.
        const lock = syncSettle ?? calVal.rootSettlement;
        lock.state = syncSettle && (activeAsyncMaybeSuspended ||
          activeMaybeDeferredSettleIds.has(lock.id) || branchUncertainDepth > (lock.baseUncertainDepth ?? 0))
          ? 'maybe' : 'settled';
        const outcome = pendingPromise();
        if (calVal.isReject) settle(outcome, rejected(value));
        else resolveInto(outcome, value);
        if (syncSettle) calVal.bucket.push(outcome);
        else calVal.complete(outcome);
        return;
      }
      if (calVal.k === 'prom_static') {
        const value = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : { k: 'undef' };
        if (calVal.op === 'withResolvers') {
          const promise = pendingPromise();
          const [resolve, reject] = resolvingFunctions(promise);
          if (callAstNode) callAstNode.__retVal = { k: 'obj', id: ++objSeq, fn: fnOwner, props: [
            { key: 'promise', val: promise }, { key: 'resolve', val: resolve }, { key: 'reject', val: reject },
          ] };
          return;
        }
        const results = alternatives(select(value)).map((input) => {
          if (calVal.op === 'resolve') return promiseResolve(input);
          if (calVal.op === 'reject') return rejected(input);
          const holder = { __catchesSyncThrow: true };
          const iterable = consumeIterable(input, env, fnOwner, condDepth, callDepth, holder);
          if (holder.__thrownInfo) return rejected(holder.__thrownInfo.rejVal);
          return combinePromises(calVal.op, iterable, fnOwner, condDepth);
        });
        if (callAstNode) callAstNode.__retVal = results.reduce((a, b) => mergeBranchVals(a, b));
        return;
      }
      if (['prom_then', 'prom_catch', 'prom_finally'].includes(calVal.k)) {
        const src = calVal.prom;
        const first = arg0Known ? evalExpr(argNodes[0], env, activeModCtx) : null;
        const second = argNodes[1] && firstUnknownSpreadIdx !== 1 ? evalExpr(argNodes[1], env, activeModCtx) : null;
        // These callbacks have a modeled entry point. An unreachable reaction
        // must not also be treated as an independently callable lazy handler.
        for (const cb of [first, second]) {
          for (const opt of alternatives(cb)) if (opt?.k === 'fn') calledFnNodes.add(opt.node);
        }
        const prom = pendingPromise();
        onReaction(src, () => runReaction({
          src, prom, env, fnOwner, condDepth, callDepth,
          finalizer: calVal.k === 'prom_finally',
          onFul: calVal.k === 'prom_catch' ? null : first,
          onRej: calVal.k === 'prom_then' ? second : first,
        }), env, fnOwner);
        if (callAstNode) callAstNode.__retVal = prom;
        return;
      }
      if (calVal.k === 'obj_assign' && arg0Known) {
        const dst = evalExpr(argNodes[0], env, activeModCtx);
        if (dst?.k === 'obj' && dst.fn === fnOwner) {
          const sliceEnd = firstUnknownSpreadIdx === -1 ? argNodes.length : firstUnknownSpreadIdx;
          for (let ai = 1; ai < sliceEnd; ai += 1) {
            const sv = evalExpr(argNodes[ai], env, activeModCtx);
            const ep = enumerablePropsOf(sv);
            if (ep.dyn) markWrite(dst);
            if (ep.dyn) dst.props.push({ dyn: true, val: ep.dynVal });
            for (const [qk, qv] of ep.entries) {
              markWrite(dst, qk);
              const val = qv.k === 'getter' ? readProperty(sv, qk, callAstNode, callDepth) : qv;
              if (callAstNode?.__thrownInfo?.onlyThrow) return;
              dst.props.push({ key: qk, val });
            }
          }
          if (hasUnknownSpread) {
            markWrite(dst);
            dst.props.push({ dyn: true });
          }
        }
        if (callAstNode) callAstNode.__retVal = dst;
        return;
      }
      if (calVal.k === 'fn' && calVal.node.generator) {
        if (callAstNode) {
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
            blocks: new Map(),
            delegatedMap: new Map(),
          };
        }
        return;
      }
      if (calVal.k === 'fn' && !calVal.node.generator) {
        const fnLen = calVal.node.end - calVal.node.start;
        const maxD = inUncalledPass && isRendererBundle ? 2 : fnLen <= 1024 ? 16 : 6;
        const maxBytes = inUncalledPass ? (isRendererBundle ? 1024 : 4096) : 16384;
        const maxCalls = inUncalledPass ? (isRendererBundle ? 2 : fnLen <= 1024 ? 32 : 4) : 32;
        if (
          callDepth < maxD &&
          fnLen <= maxBytes &&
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

    function* awaitValue(value, node, env, owner) {
      if (activeReturnSettleBucket && !activeAsyncSuspended) {
        activeReturnSettleBucket.push(captureSettleStatesMap(activeSyncSettlements));
      }
      activeAsyncSuspended = true;
      activeAsyncMaybeSuspended = false;
      const inputs = yield value;
      const joined = inputs.some((p) => p.state === 'maybe') ? createStateSnapshot(env, owner) : null;
      const fulSnaps = [];
      const rejSnaps = [];
      let result = null;
      let error = null;
      for (const p of inputs) {
        if (p.state !== 'rejected') {
          if (joined) fulSnaps.push(...settlementSnaps(p, false, joined));
          result = mergeBranchVals(result, p.val ?? { k: 'undef' });
        }
        if (p.state !== 'fulfilled') {
          if (joined) rejSnaps.push(...settlementSnaps(p, true, joined));
          error = mergeBranchVals(error, p.rejVal ?? { k: 'undef' });
        }
      }
      if (error) {
        node.__thrownInfo = { hasThrow: true, onlyThrow: !result, rejVal: error };
        recordThrowSite(error, rejSnaps);
      }
      if (fulSnaps.length) mergeStateSnapshots(joined, fulSnaps);
      return result ?? { k: 'undef' };
    }

    // Async-from-sync iterators first unwrap the iterator value. The loop
    // then awaits the iterator result, including the final done=true step.
    function* awaitIteration(value, node, env, owner) {
      const next = pendingPromise();
      reactToEach(value, (inputs) => joinOutcomes(next, inputs));
      return yield* awaitValue(next, node, env, owner);
    }

    const guardValues = new WeakMap();
    const nullishValues = new WeakMap();
    const logicalDecision = (op, value) => {
      const decisions = op === '??' ? nullishValues : guardValues;
      if (!decisions.has(value)) {
        const index = choose(2);
        if (index === undefined) return null;
        decisions.set(value, index === 0);
      }
      return op === '&&' ? !decisions.get(value) : decisions.get(value);
    };
    // The test has already executed. Narrow its resulting binding without
    // executing an update twice or mistaking a postfix result for the new value.
    const equalityBinding = (test, env) => {
      if (test?.type !== Hn || test.operator !== '===') return null;
      const [expr, literal] = test.left.type === le ? [test.right, test.left] : [test.left, test.right];
      if (literal.type !== le) return null;
      const id = expr.type === zt && expr.prefix ? expr.argument : expr.type === Nt ? expr.left : expr;
      const value = evalExpr(literal, env, activeModCtx);
      if (primitive(value) === unknownPrimitive) return null;
      const canNarrow = current => current?.k === 'dyn' || current?.k === 'choice' ||
        current?.k === 'prim' && primitive(current) === unknownPrimitive;
      const cell = testedCells.get(id);
      if (cell) {
        const { target, key } = cell;
        if (target.collection) {
          const entry = findEntry(target.collection, key);
          return canNarrow(entry?.val) ? () => { entry.val = value; } : null;
        }
        if (!canNarrow(propVal(target, key, activeModCtx))) return null;
        if (target.k === 'obj') return () => target.props.push({ key, val: value });
        if (/^\d+$/.test(key)) return () => setArrayElem(target, Number(key), value);
      }
      if (id.type !== P) return null;
      for (let scope = env; scope; scope = scope.p) {
        if (scope.m.has(id.name)) return canNarrow(scope.m.get(id.name)) ? () => scope.m.set(id.name, value) : null;
      }
      return null;
    };
    const branchDecision = (node, env) => {
      const value = evalExpr(node.test, env, activeModCtx);
      const known = isShortCircuitSkip('||', value);
      if (known !== null) return known;
      // Repeated reads of the same unknown binding have the same truth value.
      if (guardValues.has(value)) return guardValues.get(value);
      const index = choose(2);
      if (index === undefined) return undefined;
      guardValues.set(value, index === 0);
      return index === 0;
    };

    const walkNode = function* (node, fnOwner, condDepth, lexEnv, varEnv, dead = false, callDepth = 0) {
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
        if (node.argument) yield* walkNode(node.argument, v, condDepth, y, T, dead, callDepth);
        if (liveAtYield && activeCompletion?.asyncGenerator) {
          const value = node.argument ? evalExpr(node.argument, y, activeModCtx) : { k: 'undef' };
          const delegate = node.delegate && value.k === 'gen' ? value : null;
          let sent = { k: 'undef' };
          for (let i = 0; i < MAX_LOOP_STEPS; i++) {
            let item = value;
            if (delegate) {
              const holder = {};
              dispatchCallee({ k: 'gen_next', gen: delegate }, [{ type: '__Val', __retVal: sent }],
                y, v, condDepth, callDepth, holder);
              const step = yield* awaitValue(holder.__retVal, node, y, v);
              if (node.__thrownInfo?.onlyThrow) return;
              item = propVal(step, 'value', activeModCtx);
              if (propVal(step, 'done', activeModCtx).bool) {
                node.__retVal = item;
                return;
              }
            } else if (node.delegate && value.k === 'arr') {
              if (i >= getArrMaxLen(value)) break;
              item = getArrayElem(value, i);
            }
            const unwrapped = yield* awaitValue(item, node, y, v);
            if (node.__thrownInfo?.onlyThrow) return;
            const request = yield { k: 'asyncYield', value: unwrapped };
            sent = request.value;
            if (request.throwing) {
              node.__thrownInfo = { hasThrow: true, onlyThrow: true, rejVal: sent };
              recordThrowSite(sent);
              return;
            }
            if (request.close) {
              if (delegate) {
                const close = {};
                dispatchCallee({ k: 'gen_return', gen: delegate }, [], y, v, condDepth, callDepth, close);
                yield* awaitValue(close.__retVal, node, y, v);
              }
              const ret = yield* awaitValue(sent, node, y, v);
              if (!node.__thrownInfo?.onlyThrow) {
                activeReturnBucket.push(ret);
                activeCompletion.returns.push(activeCompletion.capture());
                node.__terminates = true;
              }
              return;
            }
            if (!node.delegate) break;
          }
          node.__retVal = sent;
          return;
        }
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
                  if (delVal.dynPushedVal) {
                    activeGenState.exhaustYieldVals.push(delVal.dynPushedVal);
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
              node.__retVal =
                activeGenInstance?.resumeVals?.get(activeGenState.curSeg) ??
                (activeGenState.targetSeg === Infinity ? { k: 'dyn' } : { k: 'undef' });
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
        yield* walkNode(node.declaration, v, condDepth, y, T, dead, callDepth);
        return;
      }
      if (node.type === Cn && node.declaration) {
        yield* walkNode(node.declaration, v, condDepth, y, T, dead, callDepth);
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
        yield* walkStmts(ast.body, 0, 0, y, T, dead, callDepth);
        return;
      }
      if (node === cjsWrapperBody) {
        y = { m: new Map(), p: null, f: 0, d: 0 };
        T = y;
        if (isCjs) {
          y.m.set('require', { k: 'req', base: modPath, dynBase: !modPath });
          const exports = { k: 'obj', id: ++objSeq, fn: 0, props: [] };
          const fields = enumerablePropsOf({ k: 'cjsmod', base: modPath, dynBase: !modPath });
          cjsModule = { k: 'obj', id: ++objSeq, fn: 0, props: [
            ...fields.entries.map(([key, val]) => ({ key, val })), { key: 'exports', val: exports },
          ] };
          y.m.set('module', cjsModule);
          y.m.set('exports', exports);
          y.m.set('this', exports);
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
        yield* walkStmts(cjsWrapperBody.body, 0, 0, y, T, dead, callDepth);
        return;
      }

      if (isLive() && !isRendererBundle && (node.type === 'ClassDeclaration' || node.type === 'ClassExpression')) {
        const cls = { k: 'obj', id: ++objSeq, fn: v, d: condDepth, props: [], methods: [], fields: [], env: y };
        if (node.type === 'ClassDeclaration' && node.id) y.m.set(node.id.name, cls);
        node.__retVal = cls;
        if (node.superClass) yield* walkNode(node.superClass, v, condDepth, y, T, false, callDepth);
        for (const member of node.body.body) {
          if (member.computed) yield* walkNode(member.key, v, condDepth, y, T, false, callDepth);
          const key = member.computed ? propertyKey(evalExpr(member.key, y, activeModCtx)) : propKeyName(member.key);
          if (member.type === 'PropertyDefinition' && !member.static) {
            cls.fields.push({ key, init: member.value });
            continue;
          }
          const scope = member.static || member.type === 'StaticBlock' ? { m: new Map([['this', cls]]), p: y, f: v, d: condDepth } : y;
          if (member.type === 'StaticBlock') {
            yield* walkStmts(member.body, v, condDepth, scope, scope, false, callDepth);
            continue;
          }
          if (!member.value) continue;
          yield* walkNode(member.value, v, condDepth, scope, T, false, callDepth);
          const val = evalExpr(member.value, scope, activeModCtx);
          if (member.kind === 'constructor') cls.ctor = val;
          else (member.static ? cls.props : cls.methods).push({
            key, val: member.kind === 'get' ? { k: 'getter', fn: val } : val,
          });
        }
        return;
      }

      if (node.type === be || node.type === je || node.type === Oe) {
        allFns.push({ node, declEnv: y, dead, fnModCtx: activeModCtx });
        return;
      }

      if (node.type === Bt) {
        if (node.discriminant) yield* walkNode(node.discriminant, v, condDepth, y, T, dead, callDepth);
        const cases = node.cases ?? [];
        const discriminant = isLive() ? primitive(evalExpr(node.discriminant, y, activeModCtx)) : unknownPrimitive;
        const lex = new Set();
        for (const cs of cases) collectLexicalDecls(cs.consequent, lex);
        if (lex.size) {
          y = { m: new Map(), p: y, f: v, d: condDepth };
          for (const nm of lex) y.m.set(nm, { k: 'dyn' });
          for (const cs of cases) hoistFunctionDecls(cs.consequent, y, activeModCtx);
        }
        if (isLive() && !isRendererBundle) {
          const fallback = cases.findIndex((cs) => !cs.test);
          let start = fallback;
          let decided = true;
          for (let i = 0; i < cases.length; i++) {
            const test = cases[i].test;
            if (!test) continue;
            yield* walkNode(test, v, condDepth, y, T, false, callDepth);
            const value = primitive(evalExpr(test, y, activeModCtx));
            const match = value === unknownPrimitive || discriminant === unknownPrimitive
              ? choose(2) : value === discriminant ? 0 : 1;
            if (match === undefined) { decided = false; break; }
            if (match === 0) { start = i; break; }
          }
          if (decided) {
            node.__terminates = false;
            for (let i = start; i >= 0 && i < cases.length; i++) {
              const seq = cases[i].consequent;
              yield* walkStmts(seq, v, condDepth, y, T, false, callDepth);
              node.__terminates = seq.some((st) => mustTerminate(st, 0, 1));
              if (seq.some((st) => mustTerminate(st))) break;
            }
            return;
          }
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
              if (cs.test) yield* walkNode(cs.test, v, condDepth + 1, y, T, dead, callDepth);
              yield* walkStmts(cs.consequent, v, condDepth + 1, y, T, dead, callDepth);
            }
          } finally {
            branchUncertainDepth -= 1;
          }
          return;
        }
        for (const cs of cases) {
          if (cs.test) yield* walkNode(cs.test, v, condDepth, y, T, false, callDepth);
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
            yield* walkStmts(seq, v, condDepth, y, T, false, callDepth);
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
        let blockEnv = activeGenInstance?.blocks.get(node);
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
            activeGenInstance.blocks.set(node, blockEnv);
          }
        }
        yield* walkStmts(node.body, v, condDepth, blockEnv, T, dead, callDepth);
        return;
      }

      if (node.type === Ut) {
        if (!dead) delete node.__thrownInfo;
        if (node.argument) yield* walkNode(node.argument, v, condDepth, y, T, dead, callDepth);
        if (isLive()) {
          if (node.argument?.__thrownInfo?.onlyThrow) {
            node.__thrownInfo = node.argument.__thrownInfo;
            return;
          }
          const thrownVal = node.argument ? evalExpr(node.argument, y, activeModCtx) : { k: 'undef' };
          node.__thrownInfo = { hasThrow: true, onlyThrow: true, rejVal: thrownVal };
          recordThrowSite(thrownVal);
        }
        return;
      }

      if (node.type === Jt) {
        if (!dead) delete node.__thrownInfo;
        if (node.argument) yield* walkNode(node.argument, v, condDepth, y, T, dead, callDepth);
        if (isLive() && activeCompletion?.asyncGenerator && node.argument && !node.argument.__thrownInfo?.onlyThrow) {
          node.argument.__retVal = yield* awaitValue(evalExpr(node.argument, y, activeModCtx), node.argument, y, v);
        }
        if (isLive()) {
          if (node.argument?.__thrownInfo?.onlyThrow) {
            node.__thrownInfo = node.argument.__thrownInfo;
            return;
          }
          if (activeReturnBucket) {
            activeReturnBucket.push(node.argument ? evalExpr(node.argument, y, activeModCtx) : { k: 'undef' });
            if (activeCompletion) activeCompletion.returns.push(activeCompletion.capture());
          }
          if (activeReturnSettleBucket && !activeAsyncSuspended) {
            activeReturnSettleBucket.push(captureSettleStatesMap(activeSyncSettlements));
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
      } else if (node.type === Zn) {
        if (node.param) {
          const lex = new Set();
          collectPatternNames(node.param, lex);
          if (lex.size) {
            y = { m: new Map(), p: y, f: v, d: condDepth };
            for (const nm of lex) y.m.set(nm, { k: 'dyn' });
          }
          if (isLive()) {
            const caughtVal = Object.prototype.hasOwnProperty.call(node, '__caughtVal')
              ? node.__caughtVal
              : { k: 'dyn' };
            const paramMustThrow = yield* bindPattern(
              node.param,
              caughtVal,
              y,
              activeModCtx,
              (nm, boundVal) => y.m.set(nm, boundVal),
              { fnOwner: v, condDepth, varEnv: T, dead: false, callDepth }
            );
            if (paramMustThrow) {
              if (node.body) yield* walkNode(node.body, v, condDepth, y, T, true, callDepth);
              return;
            }
          } else {
            yield* walkNode(node.param, v, condDepth, y, T, true, callDepth);
          }
        }
        if (node.body) yield* walkNode(node.body, v, condDepth, y, T, dead, callDepth);
        return;
      }

      if (node.type === pt) {
        if (node.left) yield* walkNode(node.left, v, condDepth, y, T, dead, callDepth);
        if (node.right) yield* walkNode(node.right, v, condDepth + 1, y, T, dead, callDepth);
        return;
      }
      if (node.type === yt) {
        if (!dead) delete node.__terminates;
        if (activeGenState?.collectOnly) {
          const segStart = activeGenState.curSeg;
          if (node.block) yield* walkNode(node.block, v, condDepth, y, T, dead, callDepth);
          if (node.handler) yield* walkNode(node.handler, v, condDepth + 1, y, T, dead, callDepth);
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
            yield* walkNode(node.finalizer, v, condDepth, y, T, dead, callDepth);
          }
          return;
        }
        const throwLenBeforeTry = activeThrowBucket ? activeThrowBucket.length : 0;
        const retLenBeforeTry = activeReturnBucket ? activeReturnBucket.length : 0;
        const throwSettleLenBeforeTry = activeThrowSettleBucket ? activeThrowSettleBucket.length : 0;
        const retSettleLenBeforeTry = activeReturnSettleBucket ? activeReturnSettleBucket.length : 0;
        const outerTryFrame = activeTryCatchFrame;
        const outerCatchValLen = outerTryFrame ? outerTryFrame.caughtVals.length : 0;
        const outerCatchSnapLen = outerTryFrame ? outerTryFrame.caughtSnaps.length : 0;

        if (isLive() && !isRendererBundle && (node.handler || node.finalizer)) {
          const preTrySnap = createStateSnapshot(y, v);
          const finInterceptFrame = node.finalizer
            ? { tryEnv: y, tryFnOwner: v, caughtVals: [], caughtSnaps: [] }
            : null;
          let canFallThroughToFin = true;

          if (node.handler) {
            const localTryFrame = { tryEnv: y, tryFnOwner: v, caughtVals: [], caughtSnaps: [] };
            if (node.block) {
              activeTryCatchDepth += 1;
              activeTryCatchFrame = localTryFrame;
              try {
                yield* walkNode(node.block, v, condDepth, y, T, false, callDepth);
              } finally {
                activeTryCatchFrame = outerTryFrame;
                activeTryCatchDepth -= 1;
              }
            }
            const postTrySnap = createStateSnapshot(y, v);
            const tryMustTerm = node.block ? mustTerminate(node.block, 0, 0, 0) : false;

            if (!localTryFrame.caughtSnaps.length) {
              canFallThroughToFin = !tryMustTerm;
              yield* walkNode(node.handler, v, condDepth, y, T, true, callDepth);
            } else {
              mergeStateSnapshots(preTrySnap, localTryFrame.caughtSnaps);
              const caughtErrVal =
                localTryFrame.caughtVals.length > 0
                  ? localTryFrame.caughtVals.reduce((a, b) => mergeBranchVals(a, b))
                  : { k: 'dyn' };
              node.handler.__caughtVal = caughtErrVal;
              if (finInterceptFrame) {
                activeTryCatchDepth += 1;
                activeTryCatchFrame = finInterceptFrame;
              }
              try {
                yield* walkNode(node.handler, v, condDepth, y, T, false, callDepth);
              } finally {
                if (finInterceptFrame) {
                  activeTryCatchFrame = outerTryFrame;
                  activeTryCatchDepth -= 1;
                }
                delete node.handler.__caughtVal;
              }
              const postHandlerSnap = createStateSnapshot(y, v);
              const handlerMustTerm = mustTerminate(node.handler.body, 0, 0, 0);
              const survivingSnaps = [];
              if (!tryMustTerm) survivingSnaps.push(postTrySnap);
              if (!handlerMustTerm) survivingSnaps.push(postHandlerSnap);
              canFallThroughToFin = survivingSnaps.length > 0;
              if (survivingSnaps.length > 0) {
                mergeStateSnapshots(preTrySnap, survivingSnaps);
              }
            }
          } else if (node.block) {
            if (finInterceptFrame) {
              activeTryCatchDepth += 1;
              activeTryCatchFrame = finInterceptFrame;
            }
            try {
              yield* walkNode(node.block, v, condDepth, y, T, false, callDepth);
            } finally {
              if (finInterceptFrame) {
                activeTryCatchFrame = outerTryFrame;
                activeTryCatchDepth -= 1;
              }
            }
            canFallThroughToFin = !mustTerminate(node.block, 0, 0, 0);
          }

          node.__terminates = !canFallThroughToFin;
          if (node.finalizer) {
            // A return also runs finally. Its value is fixed, but the caller sees
            // the state after the finalizer, including any suspension in it.
            const pendingReturns = activeCompletion?.returns.slice(retLenBeforeTry) ?? [];
            if (pendingReturns.length) {
              const entries = pendingReturns.slice();
              if (canFallThroughToFin) entries.push(createStateSnapshot(y, v));
              mergeStateSnapshots(preTrySnap, entries);
            }
            const normalPreFinSnap = canFallThroughToFin || pendingReturns.length ? createStateSnapshot(y, v) : null;
            const spliceOverriddenBeforeFin = (tBeforeFin, rBeforeFin, tsBeforeFin, rsBeforeFin) => {
              if (activeThrowBucket && tBeforeFin > throwLenBeforeTry) {
                activeThrowBucket.splice(throwLenBeforeTry, tBeforeFin - throwLenBeforeTry);
              }
              if (activeReturnBucket && rBeforeFin > retLenBeforeTry) {
                activeReturnBucket.splice(retLenBeforeTry, rBeforeFin - retLenBeforeTry);
                activeCompletion?.returns.splice(retLenBeforeTry, rBeforeFin - retLenBeforeTry);
              }
              if (activeThrowSettleBucket && tsBeforeFin > throwSettleLenBeforeTry) {
                activeThrowSettleBucket.splice(throwSettleLenBeforeTry, tsBeforeFin - throwSettleLenBeforeTry);
              }
              if (activeReturnSettleBucket && rsBeforeFin > retSettleLenBeforeTry) {
                activeReturnSettleBucket.splice(retSettleLenBeforeTry, rsBeforeFin - retSettleLenBeforeTry);
              }
            };
            if (finInterceptFrame && finInterceptFrame.caughtSnaps.length > 0) {
              const tBeforeExcFin = activeThrowBucket ? activeThrowBucket.length : 0;
              const rBeforeExcFin = activeReturnBucket ? activeReturnBucket.length : 0;
              const tsBeforeExcFin = activeThrowSettleBucket ? activeThrowSettleBucket.length : 0;
              const rsBeforeExcFin = activeReturnSettleBucket ? activeReturnSettleBucket.length : 0;
              mergeStateSnapshots(preTrySnap, finInterceptFrame.caughtSnaps);
              yield* walkNode(node.finalizer, v, condDepth, y, T, false, callDepth);
              const excFinMustTerm = mustTerminate(node.finalizer, 0, 0, 0);
              if (!excFinMustTerm) {
                const mergedPendingThrow = finInterceptFrame.caughtVals.reduce((a, b) => mergeBranchVals(a, b));
                recordThrowSite(mergedPendingThrow);
              } else if (!normalPreFinSnap) {
                spliceOverriddenBeforeFin(tBeforeExcFin, rBeforeExcFin, tsBeforeExcFin, rsBeforeExcFin);
              }
              if (normalPreFinSnap) {
                restoreStateSnapshot(normalPreFinSnap);
                yield* walkNode(node.finalizer, v, condDepth, y, T, false, callDepth);
                if (mustTerminate(node.finalizer)) {
                  // Both executions of finally can contribute completions.
                  spliceOverriddenBeforeFin(tBeforeExcFin, rBeforeExcFin, tsBeforeExcFin, rsBeforeExcFin);
                }
              }
            } else {
              const throwLenBeforeFin = activeThrowBucket ? activeThrowBucket.length : 0;
              const retLenBeforeFin = activeReturnBucket ? activeReturnBucket.length : 0;
              const throwSettleLenBeforeFin = activeThrowSettleBucket ? activeThrowSettleBucket.length : 0;
              const retSettleLenBeforeFin = activeReturnSettleBucket ? activeReturnSettleBucket.length : 0;
              const outerCatchValLenBeforeFin = outerTryFrame?.caughtVals.length ?? 0;
              const outerCatchSnapLenBeforeFin = outerTryFrame?.caughtSnaps.length ?? 0;
              yield* walkNode(node.finalizer, v, condDepth, y, T, false, callDepth);
              if (mustTerminate(node.finalizer, 0, 0, 0)) {
                spliceOverriddenBeforeFin(
                  throwLenBeforeFin,
                  retLenBeforeFin,
                  throwSettleLenBeforeFin,
                  retSettleLenBeforeFin
                );
                if (outerTryFrame) {
                  outerTryFrame.caughtVals.splice(outerCatchValLen, outerCatchValLenBeforeFin - outerCatchValLen);
                  outerTryFrame.caughtSnaps.splice(outerCatchSnapLen, outerCatchSnapLenBeforeFin - outerCatchSnapLen);
                }
              }
            }
            if (pendingReturns.length && !mustTerminate(node.finalizer)) {
              const afterFin = activeCompletion.capture();
              activeCompletion.returns.fill(afterFin, retLenBeforeTry, retLenBeforeTry + pendingReturns.length);
            }
          }
          return;
        }

        if (node.block) {
          if (node.handler) activeTryCatchDepth += 1;
          try {
            yield* walkNode(node.block, v, condDepth, y, T, dead, callDepth);
          } finally {
            if (node.handler) activeTryCatchDepth -= 1;
          }
        }
        if (node.handler) {
          branchUncertainDepth += 1;
          try {
            yield* walkNode(node.handler, v, condDepth + 1, y, T, dead, callDepth);
          } finally {
            branchUncertainDepth -= 1;
          }
        }
        if (node.finalizer) {
          yield* walkNode(node.finalizer, v, condDepth, y, T, dead, callDepth);
        }
        return;
      }
      if (node.type === Ae) {
        if (!dead) delete node.__thrownInfo;
        const targetScope = node.kind === 'var' ? T : y;
        let declAborted = false;
        for (const decl of node.declarations ?? []) {
          const effDead = dead || declAborted;
          if (decl.init) yield* walkNode(decl.init, v, condDepth, y, T, effDead, callDepth);
          const liveNow = !effDead && isLive();
          if (liveNow && decl.init?.__thrownInfo?.onlyThrow) {
            node.__thrownInfo = decl.init.__thrownInfo;
            declAborted = true;
            if (decl.id) yield* walkNode(decl.id, v, condDepth, y, T, true, callDepth);
            continue;
          }
          const initVal = liveNow && decl.init ? evalExpr(decl.init, y, activeModCtx) : { k: 'undef' };
          if (liveNow && targetScope) {
            if (decl.init === null) {
              if (decl.id) yield* walkNode(decl.id, v, condDepth, y, T, effDead, callDepth);
              if (node.kind !== 'var' && decl.id?.type === P) {
                targetScope.m.set(decl.id.name, { k: 'undef' });
              }
            } else {
              const patMustThrow = yield* bindPattern(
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
              if (patMustThrow) {
                node.__thrownInfo = { hasThrow: true, onlyThrow: true, rejVal: { k: 'dyn' } };
                declAborted = true;
              }
            }
          } else if (decl.id) {
            yield* walkNode(decl.id, v, condDepth, y, T, true, callDepth);
          }
        }
        return;
      }

      if (node.type === ht) {
        yield* walkNode(node.test, v, condDepth, y, T, dead, callDepth);
        if (isLive() && node.test?.__thrownInfo?.onlyThrow) {
          node.__thrownInfo = node.test.__thrownInfo;
          return;
        }
        node.__branch = isLive() && !isRendererBundle ? branchDecision(node, y)
          : node.test?.type === le ? !!node.test.value : undefined;
        const narrow = isLive() && !isRendererBundle && equalityBinding(node.test, y);
        if (node.__branch !== undefined) {
          if (node.__branch) {
            if (narrow) narrow();
            yield* walkNode(node.consequent, v, condDepth, y, T, dead, callDepth);
            if (node.alternate) yield* walkNode(node.alternate, v, condDepth, y, T, true, callDepth);
          } else {
            yield* walkNode(node.consequent, v, condDepth, y, T, true, callDepth);
            if (node.alternate) yield* walkNode(node.alternate, v, condDepth, y, T, dead, callDepth);
          }
        } else if (
          isRendererBundle ||
          dead ||
          activeGenState?.collectOnly ||
          (!narrow && !mayMutateState(node.consequent) && (!node.alternate || !mayMutateState(node.alternate)))
        ) {
          branchUncertainDepth += 1;
          try {
            yield* walkNode(node.consequent, v, condDepth + 1, y, T, dead, callDepth);
            if (node.alternate) yield* walkNode(node.alternate, v, condDepth + 1, y, T, dead, callDepth);
          } finally {
            branchUncertainDepth -= 1;
          }
        } else {
          const baseSnap = createStateSnapshot(y, v);
          if (narrow) narrow();
          yield* walkNode(node.consequent, v, condDepth, y, T, false, callDepth);
          const consSnap = createStateSnapshot(y, v);
          const consTerm = mustTerminate(node.consequent);
          restoreStateSnapshot(baseSnap);
          if (node.alternate) yield* walkNode(node.alternate, v, condDepth, y, T, false, callDepth);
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
        if (!dead) {
          delete node.__thrownInfo;
          delete node.__retVal;
        }
        yield* walkNode(node.test, v, condDepth, y, T, dead, callDepth);
        if (isLive() && node.test?.__thrownInfo?.onlyThrow) {
          node.__thrownInfo = node.test.__thrownInfo;
          yield* walkNode(node.consequent, v, condDepth + 1, y, T, true, callDepth);
          yield* walkNode(node.alternate, v, condDepth + 1, y, T, true, callDepth);
          return;
        }
        const takeCons = isLive() && !isRendererBundle ? branchDecision(node, y)
          : node.test?.type === le ? !!node.test.value : undefined;
        const narrow = isLive() && !isRendererBundle && equalityBinding(node.test, y);
        if (takeCons !== undefined) {
          if (takeCons && narrow) narrow();
          const chosen = takeCons ? node.consequent : node.alternate;
          yield* walkNode(node.consequent, v, condDepth, y, T, dead || !takeCons, callDepth);
          yield* walkNode(node.alternate, v, condDepth, y, T, dead || takeCons, callDepth);
          if (isLive()) {
            if (chosen?.__thrownInfo?.onlyThrow) node.__thrownInfo = chosen.__thrownInfo;
            else node.__retVal = evalExpr(chosen, y, activeModCtx);
          }
        } else if (dead || activeGenState?.collectOnly) {
          yield* walkNode(node.consequent, v, condDepth + 1, y, T, dead, callDepth);
          yield* walkNode(node.alternate, v, condDepth + 1, y, T, dead, callDepth);
        } else if (
          isRendererBundle ||
          (!narrow && !mayMutateState(node.consequent) && !mayMutateState(node.alternate))
        ) {
          branchUncertainDepth += 1;
          try {
            yield* walkNode(node.consequent, v, condDepth + 1, y, T, false, callDepth);
            yield* walkNode(node.alternate, v, condDepth + 1, y, T, false, callDepth);
          } finally {
            branchUncertainDepth -= 1;
          }
          if (isLive()) {
            const cThrow = !!node.consequent?.__thrownInfo?.onlyThrow;
            const aThrow = !!node.alternate?.__thrownInfo?.onlyThrow;
            if (cThrow && aThrow) {
              node.__thrownInfo = {
                hasThrow: true,
                onlyThrow: true,
                rejVal: mergeBranchVals(node.consequent.__thrownInfo.rejVal, node.alternate.__thrownInfo.rejVal),
              };
            } else if (cThrow) {
              node.__retVal = evalExpr(node.alternate, y, activeModCtx);
            } else if (aThrow) {
              node.__retVal = evalExpr(node.consequent, y, activeModCtx);
            } else {
              node.__retVal = mergeBranchVals(
                evalExpr(node.consequent, y, activeModCtx),
                evalExpr(node.alternate, y, activeModCtx)
              );
            }
          }
        } else {
          const baseSnap = createStateSnapshot(y, v);
          if (narrow) narrow();
          yield* walkNode(node.consequent, v, condDepth, y, T, false, callDepth);
          const cThrow = !!node.consequent?.__thrownInfo?.onlyThrow;
          const consVal = cThrow ? null : evalExpr(node.consequent, y, activeModCtx);
          const consSnap = cThrow ? null : createStateSnapshot(y, v);
          restoreStateSnapshot(baseSnap);
          yield* walkNode(node.alternate, v, condDepth, y, T, false, callDepth);
          const aThrow = !!node.alternate?.__thrownInfo?.onlyThrow;
          const altVal = aThrow ? null : evalExpr(node.alternate, y, activeModCtx);
          const altSnap = aThrow ? null : createStateSnapshot(y, v);
          const liveSnaps = [consSnap, altSnap].filter(Boolean);
          if (liveSnaps.length > 0) {
            mergeStateSnapshots(baseSnap, liveSnaps);
          }
          if (cThrow && aThrow) {
            node.__thrownInfo = {
              hasThrow: true,
              onlyThrow: true,
              rejVal: mergeBranchVals(node.consequent.__thrownInfo.rejVal, node.alternate.__thrownInfo.rejVal),
            };
          } else if (cThrow) {
            node.__retVal = altVal;
          } else if (aThrow) {
            node.__retVal = consVal;
          } else {
            node.__retVal = mergeBranchVals(consVal, altVal);
          }
        }
        return;
      }

      if (node.type === Fn) {
        if (!dead) {
          delete node.__thrownInfo;
          delete node.__retVal;
        }
        yield* walkNode(node.left, v, condDepth, y, T, dead, callDepth);
        if (isLive() && node.left?.__thrownInfo?.onlyThrow) {
          node.__thrownInfo = node.left.__thrownInfo;
          yield* walkNode(node.right, v, condDepth + 1, y, T, true, callDepth);
          return;
        }
        const lv = isLive() ? evalExpr(node.left, y, activeModCtx) : null;
        let skip = isShortCircuitSkip(node.operator, lv);
        if (skip === null && isLive() && !isRendererBundle) skip = logicalDecision(node.operator, lv);
        if (skip !== null || dead || activeGenState?.collectOnly) {
          yield* walkNode(node.right, v, condDepth, y, T, dead || !!skip, callDepth);
          if (isLive()) {
            if (!skip && node.right?.__thrownInfo?.onlyThrow) node.__thrownInfo = node.right.__thrownInfo;
            else node.__retVal = skip ? lv : evalExpr(node.right, y, activeModCtx);
          }
        } else if (isRendererBundle || !mayMutateState(node.right)) {
          branchUncertainDepth += 1;
          try {
            yield* walkNode(node.right, v, condDepth + 1, y, T, false, callDepth);
          } finally {
            branchUncertainDepth -= 1;
          }
          if (isLive()) {
            if (node.right?.__thrownInfo?.onlyThrow) {
              node.__retVal = lv;
            } else {
              const rv = evalExpr(node.right, y, activeModCtx);
              node.__retVal = evalLogicalVal(node.operator, lv, rv);
            }
          }
        } else {
          const afterLeftSnap = createStateSnapshot(y, v);
          yield* walkNode(node.right, v, condDepth, y, T, false, callDepth);
          if (node.right?.__thrownInfo?.onlyThrow) {
            restoreStateSnapshot(afterLeftSnap);
            node.__retVal = lv;
          } else {
            const rv = evalExpr(node.right, y, activeModCtx);
            const afterRightSnap = createStateSnapshot(y, v);
            mergeStateSnapshots(afterLeftSnap, [afterLeftSnap, afterRightSnap]);
            node.__retVal = evalLogicalVal(node.operator, lv, rv);
          }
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
          yield* walkNode(node.body, v, condDepth, y, T, dead, callDepth);
        }
        return;
      }

      if (isLive() && !isRendererBundle && [Ve, Zt, Ht].includes(node.type) &&
          (traceLoops || containsAwait(node) || activeCompletion?.asyncGenerator)) {
        const lexical = node.init?.type === Ae && node.init.kind !== 'var';
        if (lexical) y = { m: new Map(), p: y, f: v, d: condDepth };
        if (node.init) yield* walkNode(node.init, v, condDepth, y, T, false, callDepth);
        for (let i = 0; i <= MAX_LOOP_STEPS; i++) {
          let known = true;
          if (node.test && (node.type !== Ht || i > 0)) {
            clearAstAnnotations(node.test);
            yield* walkNode(node.test, v, condDepth, y, T, false, callDepth);
            known = isShortCircuitSkip('||', evalExpr(node.test, y, activeModCtx));
            if (known === false) break;
          }
          // One widened iteration covers values beyond the unroll budget.
          // Keep a zero-iteration path for an unknown bound.
          if (known === null || i === MAX_LOOP_STEPS) {
            if (known === null && choose(2) === 1) break;
            const before = createStateSnapshot(y, v);
            for (let frame = y; frame && frame.f === v; frame = frame.p) {
              for (const [name, value] of frame.m) {
                if (value?.k === 'prim' && value.num !== undefined) frame.m.set(name, { k: 'dyn' });
              }
            }
            yield* walkNode(copySyntax(node.body), v, condDepth + 1, y, T, false, callDepth);
            if (node.update) yield* walkNode(copySyntax(node.update), v, condDepth + 1, y, T, false, callDepth);
            mergeStateSnapshots(before, [before, createStateSnapshot(y, v)]);
            break;
          }
          const body = i === 0 ? node.body : copySyntax(node.body);
          const d = condDepth;
          yield* walkNode(body, v, d, y, T, false, callDepth);
          if (mustTerminate(body, 1)) { node.__terminates = true; break; }
          if (mustExitLoopFirstIter(body, node.__lbl ?? null)) break;
          // CreatePerIterationEnvironment runs before the update expression.
          // Earlier closures retain the preceding iteration's lexical cells.
          if (lexical) y = { ...y, m: new Map(y.m) };
          if (node.update) yield* walkNode(node.update, v, d, y, T, false, callDepth);
        }
        return;
      }

      if (node.type === Ve) {
        if (node.init) yield* walkNode(node.init, v, condDepth, y, T, dead, callDepth);
        if (node.test) yield* walkNode(node.test, v, condDepth, y, T, dead, callDepth);
        const neverRuns = node.test?.type === le && !node.test.value;
        const alwaysEnters = node.test === null || (node.test?.type === le && !!node.test.value);
        const bodyDepth = alwaysEnters ? condDepth : condDepth + 1;
        if (!alwaysEnters) branchUncertainDepth += 1;
        try {
          yield* walkNode(node.body, v, bodyDepth, y, T, dead || neverRuns, callDepth);
          const updateDepth = bodyDepth > (y.d ?? 0) || mayJumpOut(node.body, 1, node.__lbl ?? null) ? condDepth + 1 : condDepth;
          if (node.update) yield* walkNode(node.update, v, updateDepth, y, T, dead || neverRuns, callDepth);
        } finally {
          if (!alwaysEnters) branchUncertainDepth -= 1;
        }
        return;
      }

      if (node.type === Zt) {
        yield* walkNode(node.test, v, condDepth, y, T, dead, callDepth);
        const neverRuns = node.test?.type === le && !node.test.value;
        const alwaysEnters = node.test?.type === le && !!node.test.value;
        if (!alwaysEnters) branchUncertainDepth += 1;
        try {
          yield* walkNode(node.body, v, alwaysEnters ? condDepth : condDepth + 1, y, T, dead || neverRuns, callDepth);
        } finally {
          if (!alwaysEnters) branchUncertainDepth -= 1;
        }
        return;
      }

      if (node.type === Ht) {
        yield* walkNode(node.body, v, condDepth, y, T, dead, callDepth);
        if (node.test) {
          yield* walkNode(node.test, v, mayJumpOut(node.body, 0) ? condDepth + 1 : condDepth, y, T, dead || mustTerminate(node.body, 1), callDepth);
        }
        return;
      }

      if (node.type === Ge || node.type === Ke) {
        yield* walkNode(node.right, v, condDepth, y, T, dead, callDepth);
        const loopLhsPat =
          node.left?.type === Ae ? node.left.declarations?.[0]?.id ?? null : node.left ?? null;
        const rhs = node.right;
        const input = isLive() && rhs ? evalExpr(rhs, y, activeModCtx) : null;
        const rhsVal = input;
        const iterator = node.type === Ke && input && !isRendererBundle &&
          (input.collection || ['collection_iter', 'obj', 'arr', 'str'].includes(input.k) || input.k === 'gen' && !input.fn.node.async)
          ? openIterator(input, y, v, condDepth, callDepth, node) : null;
        const interval = node.type === Ke && node.await && input?.k === 'interval';
        if (iterator || interval) {
          const request = function* (op) {
            const holder = {};
            dispatchCallee({ k: 'interval_method', op }, [], y, v, condDepth, callDepth, holder, input);
            return yield* awaitValue(holder.__retVal, node, y, v);
          };
          for (let i = 0; i <= MAX_LOOP_STEPS; i++) {
            let item;
            if (interval) {
              const step = yield* request('next');
              if (node.__thrownInfo?.onlyThrow || propVal(step, 'done', activeModCtx).bool) break;
              item = propVal(step, 'value', activeModCtx);
            } else {
              const step = iterator.next();
              item = node.await ? yield* awaitIteration(step.value, node, y, v) : step.value;
              if (step.done || node.__thrownInfo?.onlyThrow) break;
            }
            const scope = node.left.type === Ae && node.left.kind !== 'var'
              ? { m: new Map(), p: y, f: v, d: condDepth } : y;
            if (yield* bindPattern(loopLhsPat, item, scope, activeModCtx,
              (nm, val) => scope === y ? assignVar(y, nm, val, v, condDepth, false) : scope.m.set(nm, val),
              { fnOwner: v, condDepth, varEnv: T, dead: false, callDepth })) {
              if (interval) yield* request('return');
              else iterator.close?.();
              return;
            }
            const body = i === 0 ? node.body : copySyntax(node.body);
            yield* walkNode(body, v, condDepth, scope, T, false, callDepth);
            if (mustTerminate(body, 1)) node.__terminates = true;
            if (node.__terminates || mustExitLoopFirstIter(body, node.__lbl ?? null) || i === MAX_LOOP_STEPS) {
              if (interval) yield* request('return');
              else iterator.close?.();
              break;
            }
          }
          return;
        }
        if (isLive() && !isRendererBundle && !node.await && (traceLoops || containsAwait(node.body) || activeCompletion?.asyncGenerator)) {
          const props = node.type === Ge && ['obj', 'arr'].includes(rhsVal?.k) ? enumerablePropsOf(rhsVal) : null;
          const keys = props && !props.dyn ? props.entries.map(([key]) => key) : null;
          const count = keys ? keys.length : node.type === Ke && rhsVal?.k === 'arr' && !rhsVal.dyn &&
            getArrMinLen(rhsVal) === getArrMaxLen(rhsVal) ? getArrMaxLen(rhsVal) : null;
          if (count !== null) {
            // Array iterators observe pushes made by the preceding iteration.
            for (let i = 0; i < (keys ? count : getArrMaxLen(rhsVal)); i++) {
              const item = i === MAX_LOOP_STEPS ? { k: 'dyn' }
                : keys ? { k: 'str', v: keys[i] } : getArrayElem(rhsVal, i);
              const scope = node.left.type === Ae && node.left.kind !== 'var'
                ? { m: new Map(), p: y, f: v, d: condDepth } : y;
              if (yield* bindPattern(loopLhsPat, item, scope, activeModCtx,
                (nm, val) => scope === y ? assignVar(y, nm, val, v, condDepth, false) : scope.m.set(nm, val),
                { fnOwner: v, condDepth, varEnv: T, dead: false, callDepth })) return;
              const body = i === 0 ? node.body : copySyntax(node.body);
              yield* walkNode(body, v, condDepth, scope, T, false, callDepth);
              if (mustTerminate(body, 1)) { node.__terminates = true; break; }
              if (i === MAX_LOOP_STEPS || mustExitLoopFirstIter(body, node.__lbl ?? null)) break;
            }
            return;
          }
        }
        if (isLive() && node.type === Ke) {
          delete node.__thrownInfo;
          const rv = rhsVal;
          if (node.await && rv?.k === 'arr' && !rv.dyn && getArrMinLen(rv) === getArrMaxLen(rv) &&
              getArrMaxLen(rv) <= MAX_ARRAY_SPREAD) {
            const exitsFirst = mustExitLoopFirstIter(node.body, node.__lbl ?? null);
            for (let i = 0; i < MAX_ARRAY_SPREAD; i++) {
              const done = i >= getArrMaxLen(rv);
              const item = yield* awaitIteration(done ? { k: 'undef' } : getArrayElem(rv, i), node, y, v);
              if (done || node.__thrownInfo?.onlyThrow) return;
              const scope = node.left.type === Ae && node.left.kind !== 'var' ? { ...y, m: new Map(y.m) } : y;
              if (yield* bindPattern(loopLhsPat, item, scope, activeModCtx,
                (nm, val) => assignVar(scope, nm, val, v, condDepth, false),
                { fnOwner: v, condDepth, varEnv: T, dead: false, callDepth })) return;
              yield* walkNode(node.body, v, condDepth, scope, T, false, callDepth);
              if (exitsFirst || mustExitLoopFirstIter(node.body, node.__lbl ?? null)) {
                if (mustTerminate(node.body, 1)) node.__terminates = true;
                yield* awaitValue({ k: 'undef' }, node, y, v);
                return;
              }
            }
            yield* awaitIteration({ k: 'undef' }, node, y, v);
            return;
          }
          if (rv?.k === 'gen' && rv.fn) {
            const asyncIterator = node.await && rv.fn.node.async;
            const nextStep = function* () {
              const holder = asyncIterator ? {} : null;
              dispatchCallee({ k: 'gen_next', gen: rv }, [], y, v, condDepth, callDepth, holder);
              if (asyncIterator) {
                const step = yield* awaitValue(holder.__retVal, node, y, v);
                if (rv.lastYielded) rv.lastYieldedVal = propVal(step, 'value', activeModCtx);
              }
            };
            const exitsFirst = mustExitLoopFirstIter(node.body, node.__lbl ?? null);
            const bound = new Set();
            if (node.left?.type === Ae) {
              for (const decl of node.left.declarations ?? []) collectPatternNames(decl.id, bound);
            } else {
              collectPatternNames(node.left, bound);
            }
            yield* nextStep();
            if (node.__thrownInfo?.onlyThrow) return;
            if (!rv.lastYielded) {
              if (node.await && !asyncIterator) yield* awaitIteration({ k: 'undef' }, node, y, v);
              yield* walkNode(node.left, v, condDepth + 1, y, T, true, callDepth);
              yield* walkNode(node.body, v, condDepth + 1, y, T, true, callDepth);
              return;
            }
            let iterCount = 0;
            const stepLimit = asyncIterator ? MAX_LOOP_STEPS : 8;
            while (rv.lastYielded && iterCount < stepLimit) {
              iterCount += 1;
              let yVal = rv.lastYieldedVal ?? { k: 'dyn' };
              if (node.await && !asyncIterator) {
                yVal = yield* awaitIteration(yVal, node, y, v);
                if (node.__thrownInfo?.onlyThrow) return;
              }
              if (loopLhsPat) {
                yield* bindPattern(
                  loopLhsPat,
                  yVal,
                  y,
                  activeModCtx,
                  (nm, vl) => assignVar(y, nm, vl, v, condDepth, false),
                  { fnOwner: v, condDepth, varEnv: T, dead: false, callDepth }
                );
              } else {
                yield* walkNode(node.left, v, condDepth, y, T, false, callDepth);
              }
              const body = iterCount === 1 ? node.body : copySyntax(node.body);
              yield* walkNode(body, v, condDepth, y, T, false, callDepth);
              if (exitsFirst || mustExitLoopFirstIter(body, node.__lbl ?? null)) {
                if (mustTerminate(body, 1)) node.__terminates = true;
                if (!rv.done) {
                  const close = {};
                  dispatchCallee({ k: 'gen_return', gen: rv }, [], y, v, condDepth, callDepth, close);
                  if (asyncIterator) yield* awaitValue(close.__retVal, node, y, v);
                }
                if (node.await && !asyncIterator) yield* awaitIteration({ k: 'undef' }, node, y, v);
                return;
              }
              if (rv.done || (!asyncIterator && iterCount >= stepLimit)) break;
              yield* nextStep();
              if (node.__thrownInfo?.onlyThrow) return;
            }
            if (!rv.done) {
              if (asyncIterator) {
                // Async requests settle via the live cursor. Collect the remaining
                // yields as alternatives and await completion (including finally).
                rv.exhaustYieldedVal = rv.lastYieldedVal;
                for (let i = 0; !rv.done && i < MAX_LOOP_STEPS; i++) {
                  yield* nextStep();
                  if (node.__thrownInfo?.onlyThrow) break;
                  if (rv.lastYielded) rv.exhaustYieldedVal = mergeBranchVals(rv.exhaustYieldedVal, rv.lastYieldedVal);
                }
                if (!rv.done) {
                  rv.exhaustYieldedVal = mergeBranchVals(rv.exhaustYieldedVal, { k: 'dyn' });
                  const close = {};
                  dispatchCallee({ k: 'gen_return', gen: rv }, [], y, v, condDepth, callDepth, close);
                  yield* awaitValue(close.__retVal, node, y, v);
                }
              } else dispatchCallee({ k: 'gen_next', gen: rv, exhaust: true }, [], y, v, condDepth, callDepth, null);
              if (rv.exhaustYieldedVal !== null && rv.exhaustYieldedVal !== undefined) {
                const isLexLoopVar = node.left?.type === Ae && node.left.kind !== 'var';
                branchUncertainDepth += 1;
                try {
                  if (loopLhsPat) {
                    yield* bindPattern(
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
                  yield* walkNode(node.body, v, condDepth + 1, y, T, false, callDepth);
                } finally {
                  branchUncertainDepth -= 1;
                }
              }
            }
            if (node.await && !asyncIterator) yield* awaitIteration({ k: 'undef' }, node, y, v);
            return;
          }
        }
        const emptyIter =
          (rhs?.type === mt && rhs.elements.length === 0) ||
          (rhsVal?.k === 'arr' && !rhsVal.dyn && getArrMaxLen(rhsVal) === 0) ||
          (node.type === Ge && rhs?.type === Ft && rhs.properties.length === 0) ||
          (rhs?.type === le && (rhs.value === '' || rhs.value === null));
        const nonEmptyIter =
          (rhs?.type === mt && rhs.elements.length > 0 && rhs.elements.every((el) => el?.type !== Xt)) ||
          (rhsVal?.k === 'arr' && !rhsVal.dyn && getArrMinLen(rhsVal) > 0) ||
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
          if (isLive() && node.await) {
            elemVal = yield* awaitIteration(elemVal, node, y, v);
            if (node.__thrownInfo?.onlyThrow) return;
          }
          if (isLive() && loopLhsPat) {
            if (!nonEmptyIter) branchUncertainDepth += 1;
            try {
              yield* bindPattern(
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
            yield* walkNode(node.left, v, effDepth, y, T, dead, callDepth);
            for (const nm of bound) assignVar(y, nm, { k: 'dyn' }, v, effDepth, !isLive());
          }
        } else {
          yield* walkNode(node.left, v, condDepth + 1, y, T, true, callDepth);
        }
        if (!nonEmptyIter) branchUncertainDepth += 1;
        try {
          yield* walkNode(node.body, v, nonEmptyIter ? condDepth : condDepth + 1, y, T, dead || emptyIter, callDepth);
        } finally {
          if (!nonEmptyIter) branchUncertainDepth -= 1;
        }
        if (isLive() && node.await) yield* awaitIteration({ k: 'undef' }, node, y, v);
        return;
      }

      if (node.type === Nt) {
        if (!dead) {
          delete node.__thrownInfo;
          delete node.__retVal;
        }
        const isShortCircuitOp = ['||=', '&&=', '??='].includes(node.operator);
        // Capture the RHS value before joining effects with the skipped path.
        let decidedWrite = false;
        const walkAssignmentRhs = function* (left, inactive) {
          const op = node.operator.slice(0, -1);
          let skip = isShortCircuitOp && isShortCircuitSkip(op, left);
          if (skip === null && !inactive && !isRendererBundle) skip = logicalDecision(op, left);
          decidedWrite = skip === false;
          const before = !inactive && skip === null && mayMutateState(node.right)
            ? createStateSnapshot(y, v) : null;
          yield* walkNode(node.right, v, condDepth, y, T, inactive || !!skip, callDepth);
          if (inactive) return null;
          if (skip) {
            node.__retVal = left;
            return null;
          }
          if (node.right?.__thrownInfo?.onlyThrow) {
            if (before) restoreStateSnapshot(before);
            if (skip === null) node.__retVal = left;
            else node.__thrownInfo = node.right.__thrownInfo;
            return null;
          }
          const value = evalExpr(node.right, y, activeModCtx);
          if (before) mergeStateSnapshots(before, [before, createStateSnapshot(y, v)]);
          return value;
        };
        const liveAtStart = isLive();
        if (node.left?.type === Be) {
          const ref = yield* captureMemberRef(node.left, y, v, condDepth, T, !liveAtStart, callDepth, activeModCtx);
          if (liveAtStart && ref.mustThrow) {
            node.__thrownInfo = ref.thrownInfo ?? { hasThrow: true, onlyThrow: true, rejVal: { k: 'dyn' } };
            if (node.right) yield* walkNode(node.right, v, condDepth + 1, y, T, true, callDepth);
            return;
          }
          let prevMemberVal = { k: 'dyn' };
          if (liveAtStart && node.operator !== '=' && ref.targetVal) {
            if (!ref.keyInfo.hasDynKey && ref.keyInfo.keys.length === 1) {
              prevMemberVal = readProperty(ref.targetVal, ref.keyInfo.keys[0], node, callDepth);
              if (node.__thrownInfo?.onlyThrow) return;
            }
          }
          const rawRight = yield* walkAssignmentRhs(prevMemberVal, !liveAtStart);
          if (rawRight) {
            let rhsVal = { k: 'dyn' };
            if (node.operator === '=') {
              rhsVal = rawRight;
            } else if (node.operator === '+=' || node.operator === '-=') {
              if (node.operator === '+=' && prevMemberVal?.k === 'str' && rawRight?.k === 'str') {
                rhsVal = { k: 'str', v: prevMemberVal.v + rawRight.v };
              } else if (
                prevMemberVal?.k === 'prim' &&
                typeof prevMemberVal.num === 'number' &&
                rawRight?.k === 'prim' &&
                typeof rawRight.num === 'number'
              ) {
                rhsVal = {
                  k: 'prim',
                  num: node.operator === '+=' ? prevMemberVal.num + rawRight.num : prevMemberVal.num - rawRight.num,
                };
              }
            } else if (isShortCircuitOp) {
              rhsVal = decidedWrite ? rawRight : evalLogicalVal(node.operator.slice(0, -1), prevMemberVal, rawRight);
            }
            assignMember(ref, rhsVal, y, v, condDepth, callDepth, node);
            node.__retVal = rhsVal;
          }
          return;
        }
        const prevLeftVal =
          liveAtStart && node.operator !== '=' && node.left?.type === P
            ? (lookupEnv(y, node.left.name) ?? { k: 'dyn' })
            : null;
        const rightVal = yield* walkAssignmentRhs(prevLeftVal, dead);
        if (liveAtStart && !rightVal) return;
        const liveNow = isLive();
        let rhsVal = null;
        if (liveNow) {
          const rv = rightVal ?? evalExpr(node.right, y, activeModCtx);
          if (node.operator === '=') {
            rhsVal = rv;
          } else if ((node.operator === '+=' || node.operator === '-=') && prevLeftVal) {
            if (node.operator === '+=' && prevLeftVal?.k === 'str' && rv?.k === 'str') {
              rhsVal = { k: 'str', v: prevLeftVal.v + rv.v };
            } else if (
              prevLeftVal?.k === 'prim' &&
              typeof prevLeftVal.num === 'number' &&
              rv?.k === 'prim' &&
              typeof rv.num === 'number'
            ) {
              rhsVal = { k: 'prim', num: node.operator === '+=' ? prevLeftVal.num + rv.num : prevLeftVal.num - rv.num };
            }
          } else if ((node.operator === '||=' || node.operator === '&&=' || node.operator === '??=') && prevLeftVal) {
            rhsVal = decidedWrite ? rv : evalLogicalVal(node.operator.slice(0, -1), prevLeftVal, rv);
          }
        }
        const effDead = !liveNow;
        if (!effDead && (node.operator === '=' || rhsVal !== null)) {
          const patMustThrow = yield* bindPattern(
            node.left,
            rhsVal,
            y,
            activeModCtx,
            (nm, vl) => assignVar(y, nm, vl, v, condDepth, false),
            { fnOwner: v, condDepth, varEnv: T, dead: false, callDepth }
          );
          if (patMustThrow) {
            node.__thrownInfo = { hasThrow: true, onlyThrow: true, rejVal: { k: 'dyn' } };
          } else {
            node.__retVal = rhsVal;
          }
        } else {
          if (node.left) yield* walkNode(node.left, v, condDepth, y, T, dead, callDepth);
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
        if (!isLive()) return;
        const ref = node.argument.type === Be
          ? yield* captureMemberRef(node.argument, y, v, condDepth, T, false, callDepth, activeModCtx) : null;
        if (ref?.mustThrow) {
          node.__thrownInfo = ref.thrownInfo;
          return;
        }
        const old = !ref ? evalExpr(node.argument, y, activeModCtx)
          : ref.keyInfo.hasDynKey || ref.keyInfo.keys.length !== 1 ? { k: 'dyn' }
          : readProperty(ref.targetVal, ref.keyInfo.keys[0], node, callDepth);
        if (node.__thrownInfo?.onlyThrow) return;
        const updated = old.k === 'prim' && old.num !== undefined
          ? { k: 'prim', num: old.num + (node.operator === '++' ? 1 : -1) } : { k: 'dyn' };
        if (ref) assignMember(ref, updated, y, v, condDepth, callDepth, node);
        else assignVar(y, node.argument.name, updated, v, condDepth, false);
        node.__retVal = node.prefix ? updated : old;
        return;
      }

      if (node.type === dt && node.operator === 'delete' && node.argument?.type === Be) {
        mutateMemberProp(node.argument, { k: 'del' }, y, v, condDepth, !isLive(), activeModCtx);
        return;
      }

      if (node.type === Xt) {
        delete node.__retVal;
        if (node.argument) yield* walkNode(node.argument, v, condDepth, y, T, dead, callDepth);
        if (isLive() && node.argument) {
          const sv = select(evalExpr(node.argument, y, activeModCtx));
          node.__retVal = consumeIterable(sv, y, v, condDepth, callDepth, node);
        }
        return;
      }

      if (isLive() && !isRendererBundle && node.type === Ft) {
        delete node.__retVal;
        delete node.__thrownInfo;
        const props = [];
        let proto;
        for (const prop of node.properties) {
          let key = propKeyName(prop.key);
          if (prop.computed) {
            yield* walkNode(prop.key, v, condDepth, y, T, false, callDepth);
            key = propertyKey(evalExpr(prop.key, y, activeModCtx));
          }
          const operand = prop.type === Xt ? prop.argument : prop.value;
          yield* walkNode(operand, v, condDepth, y, T, false, callDepth);
          if (operand.__thrownInfo?.onlyThrow) {
            node.__thrownInfo = operand.__thrownInfo;
            return;
          }
          const val = evalExpr(operand, y, activeModCtx);
          if (prop.type === Xt) {
            const spread = enumerablePropsOf(val);
            if (spread.dyn) props.push({ dyn: true, val: spread.dynVal });
            for (const [key] of spread.entries) {
              const getter = {};
              props.push({ key, val: readProperty(val, key, getter, callDepth) });
              if (getter.__thrownInfo) {
                node.__thrownInfo = getter.__thrownInfo;
                if (node.__thrownInfo.onlyThrow) return;
              }
            }
          } else if (key === '__proto__' && !prop.computed && !prop.shorthand && prop.kind === 'init') {
            proto = val;
          } else props.push(key === null ? { dyn: true, val } : {
            key, val: prop.kind === 'get' ? { k: 'getter', fn: val } : val,
          });
        }
        node.__retVal = { k: 'obj', id: ++objSeq, fn: v, d: condDepth, props, proto };
        return;
      }

      // Keep GetValue results in this invocation, including the receiver of
      // a computed method. A reference captures object identity, not a copy.
      if (isLive() && !isRendererBundle && node.type === Be) {
        delete node.__retVal;
        delete node.__thrownInfo;
        const ref = yield* captureMemberRef(node, y, v, condDepth, T, false, callDepth, activeModCtx);
        if (ref.mustThrow) {
          node.__thrownInfo = ref.thrownInfo;
          return;
        }
        node.__receiver = ref.targetVal;
        let result = ref.keyInfo.hasDynKey ? indexedValues(ref.targetVal) : null;
        for (const key of ref.keyInfo.keys) {
          result = mergeBranchVals(result, readProperty(ref.targetVal, key, node, callDepth));
        }
        node.__retVal = result ?? { k: 'dyn' };
        return;
      }

      if (isLive() && !isRendererBundle && (node.type === Hn || node.type === Rt)) {
        delete node.__thrownInfo;
        const operands = node.type === Hn ? [node.left, node.right] : node.expressions;
        const values = [];
        for (const operand of operands) {
          yield* walkNode(operand, v, condDepth, y, T, false, callDepth);
          if (operand.__thrownInfo?.onlyThrow) {
            node.__thrownInfo = operand.__thrownInfo;
            return;
          }
          values.push({ type: '__Val', __retVal: evalExpr(operand, y, activeModCtx) });
        }
        const captured = node.type === Hn ? { left: values[0], right: values[1] } : { expressions: values };
        node.__retVal = evalExpr({ ...node, ...captured, __retVal: null }, y, activeModCtx);
        return;
      }

      if (isLive() && !isRendererBundle && (node.type === mt || node.type === Jn)) {
        delete node.__retVal;
        delete node.__thrownInfo;
        // Keep each operand as evaluated. Later awaits can mutate earlier
        // bindings and another invocation can use the same syntax tree.
        const items = [];
        for (const child of node.elements ?? node.expressions) {
          if (!child) { items.push(null); continue; }
          yield* walkNode(child, v, condDepth, y, T, false, callDepth);
          const operand = child.type === Xt ? child.argument : child;
          if (child.__thrownInfo?.onlyThrow || operand.__thrownInfo?.onlyThrow) {
            node.__thrownInfo = child.__thrownInfo ?? operand.__thrownInfo;
            return;
          }
          const value = child.__retVal ?? evalExpr(operand, y, activeModCtx);
          if (child.type === Xt) {
            const arr = arrayArgument(value);
            items.push({ type: Xt, argument: { type: '__Val', __retVal: arr.k === 'arr' ? snapshotArrayVal(arr) : arr } });
          } else items.push({ type: '__Val', __retVal: value });
        }
        node.__retVal = node.type === mt ? evalExpr({ type: mt, elements: items }, y, activeModCtx) : items.at(-1).__retVal;
        return;
      }

      if (node.type === zn) {
        delete node.__retVal;
        if (node.source) yield* walkNode(node.source, v, condDepth, y, T, dead, callDepth);
        const liveSrcList = [];
        if (isLive() && node.source) {
          const srcVal = evalExpr(node.source, y, activeModCtx);
          const srcOpts = srcVal?.k === 'choice' ? srcVal.vals : [srcVal];
          for (const opt of srcOpts) {
            const s = opt?.k === 'str' ? opt.v : opt?.k === 'url' ? opt.href : null;
            if (s !== null && !liveSrcList.includes(s)) liveSrcList.push(s);
          }
        }
        if (node.options) yield* walkNode(node.options, v, condDepth, y, T, dead, callDepth);
        if (isLive() && liveSrcList.length > 0) {
          const optList = parseDynamicImportOptionsList(node.options, y, activeModCtx);
          for (const liveSrc of liveSrcList) {
            for (const { importType, badAttr } of optList) {
              esmSpecs.push({
                spec: liveSrc,
                importType,
                badAttr,
                isStatic: false, entryStart,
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
        if (!dead) {
          delete node.__thrownInfo;
          delete node.__retVal;
        }
        if (node.argument) yield* walkNode(node.argument, v, condDepth, y, T, dead, callDepth);
        if (isLive() && node.argument) {
          if (node.argument.__thrownInfo?.onlyThrow) {
            node.__thrownInfo = node.argument.__thrownInfo;
            return;
          }
          node.__retVal = yield* awaitValue(evalExpr(node.argument, y, activeModCtx), node, y, v);
        }
        return;
      }

      if (node.type === 'NewExpression') {
        if (!dead) {
          delete node.__thrownInfo;
          delete node.__retVal;
        }
        if (node.callee) yield* walkNode(node.callee, v, condDepth, y, T, dead, callDepth);
        const ctorVal = isLive() && node.callee ? evalExpr(node.callee, y, activeModCtx) : null;
        if (ctorVal?.k === 'event_ctor') {
          for (const arg of node.arguments) yield* walkNode(arg, v, condDepth, y, T, false, callDepth);
          node.__retVal = ctorVal.name === 'Event'
            ? { k: 'event', name: 'Event', type: propertyKey(evalExpr(node.arguments[0], y, activeModCtx)) }
            : { k: 'events', name: ctorVal.name, listeners: [], subscribers: [] };
          return;
        }
        if (ctorVal?.methods && ctorVal?.fields) {
          const args = [];
          for (const arg of node.arguments) {
            yield* walkNode(arg, v, condDepth, y, T, false, callDepth);
            if (arg.type === Xt) {
              const arr = arrayArgument(arg.__retVal ?? evalExpr(arg.argument, y, activeModCtx));
              args.push(arr.k === 'arr' ? spreadArgument(arr) : arg);
            } else args.push({ type: '__Val', __retVal: evalExpr(arg, y, activeModCtx) });
          }
          const proto = { k: 'obj', id: ++objSeq, fn: v, d: condDepth, props: ctorVal.methods.slice() };
          const instance = { k: 'obj', id: ++objSeq, fn: v, d: condDepth, props: [], proto };
          const scope = { m: new Map([['this', instance]]), p: ctorVal.env, f: v, d: condDepth };
          for (const { key, init } of ctorVal.fields) {
            if (init) yield* walkNode(init, v, condDepth, scope, scope, false, callDepth);
            instance.props.push({ key, val: init ? evalExpr(init, scope, activeModCtx) : { k: 'undef' } });
          }
          if (ctorVal.ctor) dispatchCallee(ctorVal.ctor, args, y, v, condDepth, callDepth, node, instance);
          if (node.__retVal?.k !== 'obj') node.__retVal = instance;
          return;
        }
        if (ctorVal?.k === 'intrinsic') {
          node.__retVal = { k: 'instance', name: ctorVal.name };
          if (ctorVal.name === 'AbortController') node.__retVal.signal = makeSignal();
        }
        const isUrlCtor = ctorVal?.k === 'url_ctor';
        const isPromCtor = ctorVal?.k === 'nprom_ctor';
        const evalArgs = [];
        let firstUnknownSpreadIdx = -1;
        for (const arg of node.arguments ?? []) {
          if (arg) yield* walkNode(arg, v, condDepth, y, T, dead, callDepth);
          if ((isUrlCtor || isPromCtor || ctorVal?.k === 'intrinsic') && arg) {
            if (arg.type === Xt) {
              const sv = arrayArgument(arg.__retVal ?? evalExpr(arg.argument, y, activeModCtx));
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
        if (ctorVal?.k === 'intrinsic') {
          const instance = node.__retVal;
          const first = evalArgs[0] ?? wrapKey(0);
          if (ctorVal.name === 'ArrayBuffer') instance.byteLength = first;
          if (views.has(ctorVal.name)) {
            const size = globalThis[ctorVal.name]?.BYTES_PER_ELEMENT ?? 1;
            const buffer = first.name === 'ArrayBuffer' ? first : null;
            if (buffer?.detached) return fail(node);
            const count = buffer ? evalArgs[2]?.num ?? (buffer.byteLength?.num - (evalArgs[1]?.num ?? 0)) / size
              : first.k === 'arr' ? getArrMaxLen(first) : first.num;
            if (Number.isFinite(count)) {
              if (ctorVal.name !== 'DataView') instance.length = wrapKey(count);
              instance.byteLength = wrapKey(count * size);
            }
            instance.byteOffset = buffer ? evalArgs[1] ?? wrapKey(0) : wrapKey(0);
            instance.buffer = buffer ?? { k: 'instance', name: 'ArrayBuffer', byteLength: instance.byteLength };
          }
          if (ctorVal.name === 'Date') instance.time = evalArgs[0] ?? { k: 'dyn' };
          if (ctorVal.name === 'RegExp') {
            instance.source = evalArgs[0];
            instance.flags = evalArgs[1] ?? wrapKey('');
          }
        }
        if (ctorVal?.k === 'intrinsic' && errorTypes.has(ctorVal.name)) {
          node.__retVal.message = evalArgs[0]?.v;
          if (ctorVal.name === 'DOMException') {
            const error = new DOMException(evalArgs[0]?.v, evalArgs[1]?.v);
            node.__retVal.errorName = error.name;
            node.__retVal.code = error.code;
          } else if (evalArgs[1]) node.__retVal.cause = propVal(evalArgs[1], 'cause', activeModCtx);
        }
        if (isPromCtor && isLive()) {
          const promise = pendingPromise();
          const outcomes = [];
          let maySettleLater = false;
          const complete = (outcome) => {
            if (promise.state === 'pending') joinOutcomes(promise, [...outcomes, outcome]);
          };
          if (firstUnknownSpreadIdx !== 0 && evalArgs.length >= 1 && evalArgs[0]) {
            const maxD = inUncalledPass && isRendererBundle ? 2 : 6;
            if (callDepth < maxD) {
              const execOpts = evalArgs[0].k === 'choice' ? evalArgs[0].vals : [evalArgs[0]];
              const baseExecSnap = execOpts.length > 1 ? createStateSnapshot(y, v) : null;
              const execBranchSnaps = [];
              for (const execOpt of execOpts) {
                if (baseExecSnap) restoreStateSnapshot(baseExecSnap);
                const settleId = ++objSeq;
                const settlement = {
                  id: settleId,
                  state: 'unsettled',
                  execThrowBucket: null,
                  baseUncertainDepth: branchUncertainDepth,
                };
                const execHolder = { type: '__PromExec', __catchesSyncThrow: true, __promSettlement: settlement };
                const resolver = (isReject) => ({
                  type: '__Val',
                  __retVal: {
                    k: 'prom_res_cb', bucket: outcomes, complete, isReject,
                    settlementId: settleId, rootSettlement: settlement,
                  },
                });
                dispatchCallee(
                  execOpt,
                  [resolver(false), resolver(true)],
                  y,
                  v,
                  condDepth,
                  callDepth,
                  execHolder
                );
                if (execHolder.__thrownInfo?.hasThrow) {
                  outcomes.push(rejected(execHolder.__thrownInfo.rejVal));
                  if (execHolder.__thrownInfo.onlyThrow) {
                    settlement.state = 'settled';
                  }
                }
                if (settlement.state !== 'settled') maySettleLater = true;
                if (baseExecSnap) execBranchSnaps.push(createStateSnapshot(y, v));
              }
              if (baseExecSnap && execBranchSnaps.length > 0) {
                mergeStateSnapshots(baseExecSnap, execBranchSnaps);
              }
            }
          }
          if (outcomes.length) {
            if (maySettleLater) {
              // A conditional synchronous settlement can leave a path for a
              // deferred resolver. Let it contribute before joining the paths.
              microtaskQueue.push({ run: () => joinOutcomes(promise, outcomes) });
            } else joinOutcomes(promise, outcomes);
          }
          node.__retVal = promise;
          return;
        }
        if (ctorVal?.k === 'intrinsic' && ctorVal.name === 'URLSearchParams') {
          const source = evalArgs[0];
          let input = source ? primitive(source) : undefined;
          if (source?.k === 'obj') {
            const { entries, dyn } = enumerablePropsOf(source);
            const pairs = entries.map(([key, value]) => [key, primitive(value)]);
            if (!dyn && !pairs.some(([, val]) => val === unknownPrimitive)) input = pairs;
          }
          node.__retVal.query = input === unknownPrimitive ? null : new URLSearchParams(input).toString();
          return;
        }
        if (ctorVal?.k === 'intrinsic' && ['Map', 'Set', 'WeakMap', 'WeakSet'].includes(ctorVal.name)) {
          const target = node.__retVal;
          Object.assign(target, { fn: v, d: condDepth, collection: [], uncertain: firstUnknownSpreadIdx === 0 });
          const source = evalArgs[0];
          if (!source || source.k === 'undef' || source.isNull) return;
          const map = target.name.endsWith('Map');
          const add = (key, value) => {
            if (!invalidWeakKey(target, key, node)) collectionOperation(target, map ? 'set' : 'add', key, value);
          };
          const items = consumeIterable(source, y, v, condDepth, callDepth, node, item =>
            map ? readEntry(item, node, callDepth, add) : add(item, item));
          target.uncertain ||= items.dyn;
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
            if (urlAcc?.k === 'invalid_url' || urlAcc?.vals?.some(v => v.k === 'invalid_url')) {
              const error = { k: 'instance', name: 'TypeError', code: 'ERR_INVALID_URL' };
              node.__thrownInfo = { hasThrow: true, onlyThrow: urlAcc.k === 'invalid_url', rejVal: error };
              recordThrowSite(error);
            }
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
        let subAborted = false;
        if (node.callee) {
          yield* walkNode(node.callee, v, condDepth, y, T, dead, callDepth);
          if (isLive() && node.callee.__thrownInfo?.onlyThrow) {
            node.__thrownInfo = node.callee.__thrownInfo;
            subAborted = true;
          } else if (isLive() && node.callee.type === Be) {
            memberRecvVal = node.callee.__receiver ?? evalExpr(node.callee.object, y, activeModCtx);
          }
        }
        const calVal = !subAborted && isLive() && node.callee ? evalExpr(node.callee, y, activeModCtx) : null;
        const evalArgs = [];
        for (const arg of node.arguments ?? []) {
          if (arg) yield* walkNode(arg, v, condDepth, y, T, dead || subAborted, callDepth);
          if (!subAborted && isLive() && arg) {
            const innerArg = arg.type === Xt ? arg.argument : arg;
            if (arg?.__thrownInfo?.onlyThrow || innerArg?.__thrownInfo?.onlyThrow) {
              node.__thrownInfo = arg.__thrownInfo ?? innerArg.__thrownInfo;
              subAborted = true;
              continue;
            }
            if (arg.type === Xt) {
              const sv = arrayArgument(arg.__retVal ?? evalExpr(arg.argument, y, activeModCtx));
              if (sv.k === 'arr') {
                evalArgs.push(spreadArgument(sv));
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
        if (!subAborted && isLive()) {
          if (activeTryCatchFrame !== null && (!calVal || calVal.k === 'dyn')) {
            activeTryCatchFrame.caughtVals.push({ k: 'dyn' });
            activeTryCatchFrame.caughtSnaps.push(
              createStateSnapshot(activeTryCatchFrame.tryEnv, activeTryCatchFrame.tryFnOwner)
            );
          }
          dispatchCallee(calVal, evalArgs, y, v, condDepth, callDepth, node, memberRecvVal);
        }
        return;
      }

      for (const k of Object.keys(node)) {
        if (
          k === 'loc' ||
          k === 'range' ||
          k === 'start' ||
          k === 'end' ||
          k === '__retVal' ||
          k === '__thrownInfo' ||
          k === '__caughtVal'
        ) {
          continue;
        }
        const child = node[k];
        if (Array.isArray(child)) {
          for (const item of child) if (item && typeof item.type === 'string') yield* walkNode(item, v, condDepth, y, T, dead, callDepth);
        } else if (child && typeof child.type === 'string') {
          yield* walkNode(child, v, condDepth, y, T, dead, callDepth);
        }
      }
    };

    // Module and lazy-entry walks are the outermost synchronous callers.
    // Stop exactly at the await reaction, leaving later jobs for the next turn.
    const runEntry = (iterator) => {
      let step = iterator.next();
      while (!step.done) {
        let ready;
        reactToEach(step.value, (inputs) => { ready = inputs; });
        drainJobs(() => !!ready);
        if (!ready) return;
        step = iterator.next(ready);
      }
    };

    const rootDummy = { m: new Map(), p: null, f: 0, d: 0 };
    runEntry(walkNode(cjsWrapperBody ?? ast, 0, 0, rootDummy, rootDummy, false, 0));
    drainJobs();

    const exportedValMap = new Map();
    if (cjsModule) {
      const value = propVal(cjsModule, 'exports', rootModCtx);
      if (value.k === 'obj') {
        for (const [key, val] of materializeObj(value).m) exportedValMap.set(key, val);
      }
      exportedValMap.set('default', value);
    }
    if (isModule && topModuleEnv) {
      const mutable = new Set();
      for (const stmt of ast.body) {
        const decl = unwrapExportDecl(stmt);
        if (decl?.type === Ae && decl.kind !== 'const') {
          for (const item of decl.declarations) collectPatternNames(item.id, mutable);
        }
      }
      if (defaultExportExpr) {
        exportedValMap.set('default', defaultExportVal ?? evalExpr(defaultExportExpr, topModuleEnv, rootModCtx));
      }
      for (const [expName, locName] of localExportMap) {
        if (locName === '*default*') continue;
        if (topModuleEnv.m.has(locName)) {
          exportedValMap.set(expName, mutable.has(locName)
            ? { k: 'live', env: topModuleEnv, name: locName } : topModuleEnv.m.get(locName));
        } else if (preboundImports.has(locName)) {
          exportedValMap.set(expName, preboundImports.get(locName));
        }
      }
      for (const { exportedName, spec: nsSpec } of nsStarExports) {
        const bns = builtinNamespaceForSpec(nsSpec);
        if (bns) {
          exportedValMap.set(exportedName, bns);
        } else if (resolveLocalImportedVal) {
          const ns = resolveLocalImportedVal(modHref, nsSpec, '*ns*');
          if (ns) exportedValMap.set(exportedName, ns);
        }
      }
      for (const [expName, { spec: reSpec, importedName: reImp }] of reExportMap) {
        const bns = builtinNamespaceForSpec(reSpec);
        if (bns) {
          const pv = propVal(bns, reImp, rootModCtx);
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

    // Each IPC turn has a fresh stack and job queues. Only the module and
    // captured environments of the entry points survive between turns.
    inUncalledPass = true;
    const mayLoad = traceLoops || resolveLocalImportedVal?.mayLoad;
    const runHandler = ({ node: fnNode, declEnv, dead: declDead, fnModCtx }) => {
      entryStart = fnModCtx && fnModCtx !== rootModCtx ? -1 : fnNode.start;
      const prevModCtx = activeModCtx;
      activeModCtx = fnModCtx ?? rootModCtx;
      const pass2Owner = !isRendererBundle && !declDead && declEnv?.f === 0 ? 0 : ++fnSeq;
      clearAstAnnotations(fnNode);
      const prevQueue = microtaskQueue;
      const prevDirty = activeDirty;
      activeDirty = new Map();
      const prevHost = [timers, external, virtualTime, jobsLeft, ticks, inCheckpoint];
      ticks = [];
      inCheckpoint = false;
      timers = [];
      external = [];
      virtualTime = 0;
      jobsLeft = 4096;
      const prevReactions = reactionLists;
      microtaskQueue = [];
      reactionLists = new Map();
      try {
        const pEnv = { m: new Map(), p: declEnv, f: pass2Owner, d: 0 };
        if (fnNode.type === je && fnNode.id?.name) {
          pEnv.m.set(fnNode.id.name, { k: 'fn', node: fnNode, env: declEnv, modCtx: activeModCtx });
        }
        const pNames = new Set();
        for (const param of fnNode.params ?? []) collectPatternNames(param, pNames);
        for (const nm of pNames) pEnv.m.set(nm, { k: 'dyn' });
        for (const param of fnNode.params ?? []) runEntry(walkNode(param, pass2Owner, 0, pEnv, pEnv, declDead, 0));
        if (fnNode.body) {
          const bEnv = { m: new Map(), p: pEnv, f: pass2Owner, d: 0 };
          const hoisted = new Set();
          collectHoistedVars(fnNode.body, hoisted);
          if (fnNode.body.type === Ce) collectLexicalDecls(fnNode.body.body, hoisted);
          for (const nm of hoisted) bEnv.m.set(nm, { k: 'dyn' });
          if (fnNode.body.type === Ce) {
            hoistFunctionDecls(fnNode.body.body, bEnv, activeModCtx);
            runEntry(walkStmts(fnNode.body.body, pass2Owner, 0, bEnv, bEnv, declDead, 0));
          } else {
            runEntry(walkNode(fnNode.body, pass2Owner, 0, bEnv, bEnv, declDead, 0));
          }
        }
        drainJobs();
        return activeDirty;
      } finally {
        activeDirty = prevDirty;
        microtaskQueue = prevQueue;
        [timers, external, virtualTime, jobsLeft, ticks, inCheckpoint] = prevHost;
        reactionLists = prevReactions;
        activeModCtx = prevModCtx;
      }
    };

    // Compare the materialized cells, not the append-only property histories
    // or the identity of the map holding a lexical frame.
    const persistentCells = snap => {
      const cells = new Map(snap.varMap);
      for (const [obj, props] of snap.objs) {
        const { m, dynVal } = materializeObj({ props });
        if (dynVal) m.set(anyKey, dynVal);
        cells.set(obj, m);
      }
      for (const [arr, state] of snap.arrs) {
        const elements = new Map(state.sparse);
        state.elems.forEach((value, index) => elements.set(index, value));
        elements.set('len', state.dyn ? { k: 'dyn' } : { k: 'prim', num: getArrMaxLen(state) });
        if (state.dynPushedVal) elements.set(anyKey, state.dynPushedVal);
        cells.set(arr, elements);
      }
      for (const [target, state] of snap.mutable) {
        if ('query' in state) {
          cells.set(target, new Map([['query', wrapKey(state.query)]]));
        } else if (state.collection) {
          const entries = entryMap(state.collection);
          entries.set(anyKey, { k: 'prim', bool: !!state.uncertain });
          cells.set(target, entries);
        } else if ('cursor' in state) {
          // Count live slots before the cursor. Extra tombstones alone cannot
          // change future steps and must not create endlessly distinct states.
          const list = snap.mutable.get(target.target)?.collection;
          const position = list ? activeEntries(list.slice(0, state.cursor)).length : state.cursor;
          cells.set(target, new Map([['cursor', wrapKey(position)], ['done', wrapKey(state.done)]]));
        } else if (state.listeners) {
          const entries = new Map(state.aborted ? [['aborted', state.aborted], ['reason', state.reason]] : []);
          state.subscribers.forEach((signal, i) => entries.set(i, signal));
          state.listeners.forEach((listener, i) => {
            const { name, once, capture, property, cb, signal } = listener;
            entries.set(JSON.stringify([i, name, once, capture, property]), cb);
            if (signal) entries.set('signal' + i, signal);
          });
          cells.set(target, entries);
        } else {
          cells.set(target, new Map(Object.entries(state).map(([key, bool]) => [key, { k: 'prim', bool }])));
        }
      }
      return cells;
    };
    const sameCell = (a, b) => {
      if (a?.k === 'dyn' && b?.k === 'dyn') return true;
      if (a?.k === 'choice' && b?.k === 'choice') {
        return a.vals.length === b.vals.length && a.vals.every((v, i) => sameCell(v, b.vals[i]));
      }
      return valEquals(a, b);
    };
    const sameState = (a, b) => {
      if (a.size !== b.size) return false;
      for (const [target, values] of a) {
        const other = b.get(target);
        if (values.size !== other?.size) return false;
        const order = target.collection && other.keys();
        for (const [key, value] of values) {
          if (order && !sameKey(key, order.next().value)) return false;
          if (!sameCell(value, other.get(key))) return false;
        }
      }
      return true;
    };
    const maxConcreteStates = 256;
    const exploreHandlers = handlers => {
      const capture = () => createStateSnapshot(null, 0, true, handlers);
      const initial = capture();
      const states = [{ snap: initial, cells: persistentCells(initial), counts: new Map() }];
      const savedDirty = activeDirty;
      try {
        // A worklist keeps correlated flag/cache values together. Every new
        // reachable state can be followed by any sibling, in either order.
        let summary;
        concrete: for (const state of states) {
          for (const fn of handlers) {
            restoreStateSnapshot(state.snap);
            const writes = runHandler({ node: fn.node, declEnv: fn.env, fnModCtx: fn.modCtx });
            if (![...writes.keys()].some(target => state.cells.has(target))) continue;
            fn.modCtx?.resolveLocalImportedVal?.mutates.add(fn.node.start);
            let snap = capture();
            let cells = persistentCells(snap);
            if (states.some(prev => sameState(prev.cells, cells))) continue;

            // Widen only cells that keep changing across concrete turns.
            // A one-time initialization stays precise even if a counter in
            // the same object or closure never stabilizes.
            const counts = new Map(state.counts);
            let widened = false;
            for (const [target, keys] of writes) {
              const old = state.cells.get(target);
              const next = cells.get(target);
              if (!old || !next) continue;
              const changes = new Map(counts.get(target));
              counts.set(target, changes);
              for (const key of keys.keys()) {
                if (key === anyKey || sameCell(old.get(key), next.get(key))) continue;
                const count = (changes.get(key) ?? 0) + 1;
                changes.set(key, count);
                if (count < 4) continue;
                // Concrete transitions remain correlated with the cursor and
                // other cells. Only collapse the unbounded non-string part.
                const current = next.get(key);
                const values = alternatives(current);
                if (values.every(item => item?.k === 'str') && values.length <= 64) continue;
                const strings = new Map();
                for (const item of [...values, ...alternatives(old.get(key))]) {
                  if (item?.k === 'str' && strings.size < 64) strings.set(item.v, item);
                }
                const dyn = strings.size ? { k: 'choice', vals: [...strings.values(), { k: 'dyn' }] } : { k: 'dyn' };
                if (snap.varMap.has(target)) target.m.set(key, dyn);
                else if (snap.objs.has(target)) target.props.push({ key, val: dyn });
                else if (target.collection) {
                  const entry = findEntry(target.collection, key);
                  if (!entry) continue;
                  entry.val = dyn;
                } else if (key === 'len') target.dyn = true;
                else setArrayElem(target, key, dyn);
                widened = true;
              }
            }
            if (widened) {
              snap = capture();
              cells = persistentCells(snap);
              if (states.some(prev => sameState(prev.cells, cells))) continue;
            }
            if (states.length >= maxConcreteStates) {
              // Include the overflowing successor AND all queued states. A
              // breadth-first cutoff alone loses large conjunctions of flags.
              mergeStateSnapshots(initial, [...states.map(s => s.snap), snap]);
              summary = capture();
              break concrete;
            }
            states.push({ snap, cells, counts });
          }
        }
        // Successors of a summary must themselves be joined with the input:
        // each handler is optional, and later handlers can enable earlier ones.
        summarizing = !!summary;
        // A stream of fresh objects or keys has no finite concrete fixed
        // point. Report exhaustion explicitly instead of accepting a partial scan.
        let passes = 0;
        while (summary) {
          if (++passes > Math.max(MAX_LOOP_STEPS, handlers.length + 1)) {
            rootModCtx.errors.push('IPC state analysis did not converge');
            break;
          }
          const before = persistentCells(summary);
          for (const fn of handlers) {
            restoreStateSnapshot(summary);
            const writes = runHandler({ node: fn.node, declEnv: fn.env, fnModCtx: fn.modCtx });
            if (![...writes.keys()].some(target => before.has(target))) continue;
            fn.modCtx?.resolveLocalImportedVal?.mutates.add(fn.node.start);
            mergeStateSnapshots(summary, [summary, capture()]);
            summary = capture();
          }
          if (sameState(before, persistentCells(summary))) break;
        }
      } finally {
        summarizing = false;
        restoreStateSnapshot(initial);
        activeDirty = savedDirty;
      }
    };

    if (mayLoad && !isRendererBundle) {
      for (const value of exportedValMap.values()) {
        for (const fn of alternatives(readBinding(value))) if (fn?.k === 'fn') registeredHandlers.add(fn);
      }
      // Group only entries with shared storage. Unrelated imports registered
      // by the main process must not multiply each other's reachable states.
      // Follow referenced bindings into helpers, not every binding visible
      // from the registration site (which includes all imported handlers).
      const bindings = new Map();
      const bindingId = (scope, name) => {
        if (!bindings.has(scope)) bindings.set(scope, new Map());
        const names = bindings.get(scope);
        if (!names.has(name)) names.set(name, {});
        return names.get(name);
      };
      const capturedStorage = entry => {
        const targets = new Set();
        const seen = new Set();
        let loads = false;
        const visit = value => {
          if (!value || seen.has(value)) return;
          seen.add(value);
          if (['req', 'reqres', 'creq', 'meta_resolve', 'get_builtin'].includes(value.k)) loads = true;
          if (value.k === 'live') {
            targets.add(bindingId(value.env, value.name));
            visit(readBinding(value));
          }
          if (value.k === 'choice') value.vals.forEach(visit);
          if (value.k === 'obj' || value.k === 'arr') {
            targets.add(value);
            const { entries, dynVal } = enumerablePropsOf(value);
            for (const [, item] of entries) visit(item);
            visit(dynVal ?? value.dynPushedVal);
          }
          if (value.k === 'collection_iter') {
            targets.add(value);
            visit(value.target);
          }
          if (value.collection) {
            targets.add(value);
            for (const [key, val] of entryMap(value.collection)) { visit(key); visit(val); }
          }
          if (value.k === 'instance' && value.signal) visit(value.signal);
          if (value.k === 'events') {
            targets.add(value);
            value.subscribers.forEach(visit);
            value.listeners.forEach(listener => { visit(listener.cb); visit(listener.signal); });
          }
          if (value.k !== 'fn') return;
          loads ||= hasLoadSite(value.node);
          const scan = node => {
            if (!node?.type) return;
            if (node.type === P) {
              for (let scope = value.env; scope; scope = scope.p) {
                if (!scope.m.has(node.name)) continue;
                targets.add(bindingId(scope, node.name));
                visit(scope.m.get(node.name));
                break;
              }
            }
            for (const key of Object.keys(node)) {
              if (key.startsWith('__')) continue;
              const child = node[key];
              if (Array.isArray(child)) child.forEach(scan);
              else if (child?.type) scan(child);
            }
          };
          value.node.params.forEach(scan);
          scan(value.node.body);
        };
        visit(entry);
        return { targets, loads, handlers: [entry] };
      };
      const groups = new Set();
      const owners = new Map();
      for (const fn of registeredHandlers) {
        const group = capturedStorage(fn);
        for (const other of new Set(Array.from(group.targets, t => owners.get(t)))) {
          if (!other) continue;
          groups.delete(other);
          group.loads ||= other.loads;
          for (const t of other.targets) group.targets.add(t);
          group.handlers.push(...other.handlers);
        }
        groups.add(group);
        for (const t of group.targets) owners.set(t, group);
      }
      for (const { handlers, loads } of groups) {
        // A single imported module already explored its own exports.
        if (handlers.every(fn => fn.modCtx !== rootModCtx && fn.modCtx === handlers[0].modCtx)) continue;
        for (const fn of handlers) calledFnNodes.add(fn.node);
        if (loads) exploreHandlers(handlers);
      }
    }

    // Retain the conservative isolated pass for other uncalled closures.
    // They are not evidence of an IPC transition between unrelated entries.
    for (let idx = 0; mayLoad && idx < allFns.length; idx++) {
      const fn = allFns[idx];
      if (calledFnNodes.has(fn.node)) continue;
      if (!isRendererBundle && !fn.dead && fn.declEnv?.f === 0) {
        exploreHandlers([{ k: 'fn', node: fn.node, env: fn.declEnv, modCtx: fn.fnModCtx }]);
      } else runHandler(fn);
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
      mayLoad,
      modErrors: rootModCtx.errors,
      exportedValMap,
    };
  }

  function xe(code, mode, moduleFilePath = null, resolveLocalImportedVal = null) {
    const cacheKey = `${mode}:${resolveLocalImportedVal?.href ?? moduleFilePath ?? ''}:${code}`;
    const rendererKey = moduleFilePath?.startsWith(A.join(K, 'dist') + A.sep) && !resolveLocalImportedVal
      ? JSON.stringify([options.platform, options.arch, mode, moduleFilePath, Vn.createHash('sha256').update(code).digest('hex')])
      : null;
    if (rendererKey && rendererSummaries.has(rendererKey)) return rendererSummaries.get(rendererKey);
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
      if (resolveLocalImportedVal && !files.has(moduleFilePath)) {
        files.set(moduleFilePath, oracleSource(parsedAst, code, mode));
      }
      details = analyzeAst(parsedAst, mode, moduleFilePath, resolveLocalImportedVal);
      if (resolveLocalImportedVal) {
        const data = files.get(moduleFilePath);
        data.mayLoad ||= details.mayLoad;
        data.async = details.hasTopLevelAwait;
        data.mutates ??= new Set(data.functions.filter(fn => fn.writes).map(fn => fn.start));
        for (const start of resolveLocalImportedVal.mutates) data.mutates.add(start);
      }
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
    if (rendererKey) {
      if (rendererSummaries.size >= 12) rendererSummaries.delete(rendererSummaries.keys().next().value);
      rendererSummaries.set(rendererKey, { ...res, exportedValMap: new Map() });
    }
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
  const backendCjsExports = new Map();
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
    if (!/^(?:\.\.?\/|\/|file:)/i.test(spec)) return null;
    try {
      const u = new URL(spec, baseUrlHref);
      if (u.protocol !== 'file:') return null;
      if (u.pathname.endsWith('/')) return { absTarget: null, urlHref: u.href, dirImport: true };
      const p = A.resolve(ut(u));
      if (!inAppPayload(p)) return { absTarget: null, urlHref: u.href, outOfApp: true };
      const c = G.existsSync(p) ? ce(p) : p;
      const urlHref = canonicalFileHref(u, c);
      return inAppPayload(c)
        ? { absTarget: c, urlHref }
        : { absTarget: null, urlHref, outOfApp: true };
    } catch {
      return null;
    }
  }

  function resolveLocalCjsSpec(baseFile, spec, callerRel = 'dist-electron') {
    if (!spec || !isRelativeCjsSpec(spec)) return null;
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
    if (spec.endsWith('/') || spec.endsWith(A.sep)) {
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
      ee(rel, null, targetHref);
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

  function ee(relPath, fallbackMode = null, href = null) {
    if (fallbackMode === 'invalid' || !We(relPath)) return false;
    const rawAbs = A.resolve(K, relPath);
    const realTarget = ce(rawAbs);
    if (!inAppPayload(realTarget)) {
      C.push(`${relPath} (symlink target outside packaged app payload)`);
      return false;
    }
    if (rawAbs !== realTarget) aliases.set(rawAbs, realTarget);
    const realRel = A.relative(K, realTarget).split(A.sep).join('/');
    // CommonJS shares exports by real path, even across ESM URL variants.
    // Always determine Node/Electron module format from the canonical realpath target
    const fmt = /\.(?:[mc]?js)$/i.test(realTarget)
      ? nodeModuleFormatForRealTarget(realTarget)
      : (fallbackMode ?? 'cjs');
    if (fmt === 'invalid') return false;
    const realHref = fmt === 'cjs' || !href ? ge(realTarget).href : href;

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
      if (importedName === '*require*') {
        const file = resolveLocalCjsSpec(ut(callerHref), spec, realRel);
        if (!file || !/\.[mc]?js$/i.test(file) || !ve(file)) return null;
        ee(A.relative(K, file).split(A.sep).join('/'));
        const href = ge(file).href;
        const exports = backendCjsExports.get(href);
        if (exports) return exports.get('default');
        const esm = backendEsmGraph.get(href)?.exportedValMap;
        return esm ? namespaceFor(esm, href) : null;
      }
      const loc = resolveLocalEsmSpec(callerHref, spec);
      if (!loc?.absTarget || !/\.[mc]?js$/i.test(loc.absTarget)) return null;
      if (!ve(loc.absTarget)) return null;
      const depRel = A.relative(K, loc.absTarget).split(A.sep).join('/');
      ee(depRel, null, loc.urlHref);
      const common = backendCjsExports.get(ge(loc.absTarget).href);
      if (backendEsmGraph.get(loc.urlHref)?.mayLoad || common) {
        resolveLocalImportedVal.mayLoad = true;
      }
      const values = backendEsmGraph.get(loc.urlHref)?.exportedValMap ?? common;
      if (!values) return null;
      if (importedName === '*ns*') return namespaceFor(values, loc.urlHref);
      if (importedName === '*') return values;
      const v = values.get(importedName);
      return v && v.k !== 'dyn' ? v : null;
    };
    resolveLocalImportedVal.href = realHref;
    resolveLocalImportedVal.mutates = new Set();
    if (fmt === 'auto') {
      const asCjs = xe(source, 'cjs', realTarget, resolveLocalImportedVal);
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
      analysis = xe(source, fmt, realTarget, resolveLocalImportedVal);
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

    if (effectiveMode === 'cjs' && inAppPayload(realTarget)) {
      backendCjsExports.set(realHref, analysis.exportedValMap);
    }
    if (effectiveMode === 'module' && inAppPayload(realTarget)) {
      backendEsmGraph.set(realHref, analysis);
    }

    dependencies.set(realHref, { esmSpecs, cjsRequireSpecs, cjsResolveSpecs, requiredImports });
    if (effectiveMode === 'module' && valid) {
      backendEsmCheckList.push({ relPath: realRel, moduleUrlHref: realHref, requiredImports });
    }
    return valid;
  }

  function validateEdges(realHref, { esmSpecs, cjsRequireSpecs, cjsResolveSpecs, requiredImports }, clean) {
    const realTarget = ut(realHref);
    const realRel = A.relative(K, realTarget).split(A.sep).join('/');
    const keep = edge => edge.entryStart === undefined || !clean?.some(fn =>
      fn.start <= edge.entryStart && edge.entryStart <= fn.end);
    for (const specInfo of esmSpecs.filter(keep)) {
      const specBaseHref = specInfo.baseHref || realHref;
      const specBasePath = specInfo.basePath || realTarget;
      const local = resolveLocalEsmSpec(specBaseHref, specInfo.spec);
      if (local && specInfo.kind === 'meta' && local.absTarget) {
        We(A.relative(K, local.absTarget).split(A.sep).join('/'));
      } else if (local) {
        handleResolvedEsmLocalTarget(realRel, specInfo, local.absTarget, local.urlHref, !!local.outOfApp);
      } else if (specInfo.spec?.startsWith('data:')) {
        if (specInfo.badAttr) C.push(`${realRel} (unsupported import attribute for '${specInfo.spec}')`);
      } else if (specInfo.spec) {
        if (specInfo.badAttr) C.push(`${realRel} (unsupported import attribute for '${specInfo.spec}')`);
        else recordBareDependency(realRel, specBasePath, specInfo.spec, true, specInfo.importType, requiredImports);
      }
    }

    for (const reqEntry of cjsRequireSpecs.filter(keep)) {
      const spec = typeof reqEntry === 'string' ? reqEntry : reqEntry.spec;
      const baseFile = (typeof reqEntry === 'object' && reqEntry.base) || realTarget;
      const dynBase = typeof reqEntry === 'object' && !!reqEntry.dynBase;
      if (isRelativeCjsSpec(spec)) {
        if (!dynBase) {
          const target = resolveLocalCjsSpec(baseFile, spec, realRel);
          if (target) handleResolvedCjsLocalTarget(realRel, target);
        }
      } else if (spec && A.isAbsolute(spec)) {
        const target = ce(A.resolve(spec));
        if (inAppPayload(target)) handleResolvedCjsLocalTarget(realRel, target);
        else C.push(`${realRel} (require outside packaged app payload: '${spec}')`);
      } else {
        recordBareDependency(realRel, baseFile, spec, false);
      }
    }

    for (const resEntry of cjsResolveSpecs.filter(keep)) {
      const spec = typeof resEntry === 'string' ? resEntry : resEntry.spec;
      const baseFile = (typeof resEntry === 'object' && resEntry.base) || realTarget;
      const dynBase = typeof resEntry === 'object' && !!resEntry.dynBase;
      if (isRelativeCjsSpec(spec)) {
        if (!dynBase) {
          const target = resolveLocalCjsSpec(baseFile, spec, realRel);
          if (target && !ve(target)) C.push(A.relative(K, target).split(A.sep).join('/'));
        }
      } else if (spec && A.isAbsolute(spec)) {
        const target = ce(A.resolve(spec));
        if (!inAppPayload(target) || !ve(target)) {
          C.push(`${realRel} (require.resolve outside packaged app payload: '${spec}')`);
        }
      } else {
        recordBareDependency(realRel, baseFile, spec, false);
      }
    }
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
      } else if (lst.isFile() && /\.json$/i.test(ent.name)) {
        files.set(full, { mode: 'json', source: stripBom(G.readFileSync(full, 'utf8')) });
      }
    }
  }
  walkBuiltDistElectron('dist-electron');

  const { edges, clean } = await runOracle({
    files, aliases, packages: prodAllowedPackages,
    entry: ce(A.resolve(K, rootPkg?.main ?? 'dist-electron/electron/main.js')),
    platforms: options.platform ? [options.platform] : ['linux', 'darwin', 'win32'],
    arch: options.arch ?? (options.platform ? process.arch : undefined),
  });
  for (const edge of edges) {
    const { file, kind } = edge;
    if (!dependencies.has(file)) dependencies.set(file, {
      esmSpecs: [], cjsRequireSpecs: [], cjsResolveSpecs: [], requiredImports: [],
    });
    const deps = dependencies.get(file);
    if (kind === 'import' || kind === 'meta') deps.esmSpecs.push(edge);
    else if (kind === 'require') deps.cjsRequireSpecs.push(edge);
    else deps.cjsResolveSpecs.push(edge);
  }
  for (const [href, deps] of dependencies) validateEdges(href, deps, clean.get(href));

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
