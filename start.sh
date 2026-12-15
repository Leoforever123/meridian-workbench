#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

usage() {
  cat <<'EOF'
Meridian Workbench (子午线个人工作台) Launcher

Usage:
  ./start.sh [options] [-- extra-electron-args...]

Options:
  --check     Run headless runtime, bundle integrity, SQLite (WAL + FTS5), and DSH 0-tool preflight checks (no GUI)
  --rebuild   Remove dist/ and dist-electron/ and run a clean production build before starting or checking
  -h, --help  Show this help message
EOF
}

resolve_electron_bin() {
  local candidates=()
  if [[ -n "${MERIDIAN_ELECTRON_BIN:-}" ]]; then
    candidates+=("$MERIDIAN_ELECTRON_BIN")
  fi
  candidates+=(
    "/usr/lib/electron40/electron"
    "/usr/lib/electron41/electron"
    "$ROOT_DIR/node_modules/.bin/electron"
  )
  for cand in "${candidates[@]}"; do
    if [[ -n "$cand" && -x "$cand" ]]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  if command -v electron >/dev/null 2>&1; then
    command -v electron
    return 0
  fi
  return 1
}

resolve_writable_tmp_dir() {
  local cand
  for cand in "${MERIDIAN_TMP_DIR:-}" "${TMPDIR:-}" "/dev/shm" "/tmp"; do
    if [[ -n "$cand" && -d "$cand" && -w "$cand" ]]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

verify_production_bundles() {
  node --input-type=module - "$ROOT_DIR" <<'NODE_EOF'
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = process.argv[2];
const missing = [];

const { stripTypeScriptTypes } = await import('node:module');
const vm = await import('node:vm');
const crypto = await import('node:crypto');

const jsAnalysisCache = (globalThis.__meridianJsAnalysisCache ??= new Map());

function checkClassicJsSyntax(jsSource) {
  const cacheKey = `classic:${jsSource}`;
  const cached = jsAnalysisCache.get(cacheKey);
  if (cached !== undefined) return cached.valid;
  let valid = false;
  try {
    new vm.Script(jsSource);
    valid = true;
  } catch {
    valid = false;
  }
  if (jsAnalysisCache.size > 512) jsAnalysisCache.clear();
  jsAnalysisCache.set(cacheKey, { valid, specs: [] });
  return valid;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof',
  'in', 'of', 'new', 'yield', 'await', 'else', 'do',
]);
const STMT_CONDITION_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const JS_IDENT_STICKY_RE = /[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*/uy;

function decodeJsStringEscape(src, idx) {
  const n = src.length;
  if (idx + 1 >= n) return { ch: '', next: n };
  const c = src[idx + 1];
  if (c === '\r' && src[idx + 2] === '\n') return { ch: '', next: idx + 3 };
  if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') return { ch: '', next: idx + 2 };
  if (c === 'n') return { ch: '\n', next: idx + 2 };
  if (c === 'r') return { ch: '\r', next: idx + 2 };
  if (c === 't') return { ch: '\t', next: idx + 2 };
  if (c === 'b') return { ch: '\b', next: idx + 2 };
  if (c === 'f') return { ch: '\f', next: idx + 2 };
  if (c === 'v') return { ch: '\v', next: idx + 2 };
  if (c === '0' && !/[0-9]/.test(src[idx + 2] ?? '')) return { ch: '\0', next: idx + 2 };
  if (c === 'x' && /^[0-9a-fA-F]{2}$/.test(src.slice(idx + 2, idx + 4))) {
    return { ch: String.fromCharCode(parseInt(src.slice(idx + 2, idx + 4), 16)), next: idx + 4 };
  }
  if (c === 'u') {
    if (src[idx + 2] === '{') {
      const end = src.indexOf('}', idx + 3);
      if (end > idx + 3 && /^[0-9a-fA-F]+$/.test(src.slice(idx + 3, end))) {
        const cp = parseInt(src.slice(idx + 3, end), 16);
        if (cp <= 0x10ffff) return { ch: String.fromCodePoint(cp), next: end + 1 };
      }
    } else if (/^[0-9a-fA-F]{4}$/.test(src.slice(idx + 2, idx + 6))) {
      return { ch: String.fromCharCode(parseInt(src.slice(idx + 2, idx + 6), 16)), next: idx + 6 };
    }
  }
  return { ch: c, next: idx + 2 };
}

function extractEsmSpecifiers(src) {
  const tokens = [];
  const parenStack = [];
  const braceStack = [];
  let canStartRegex = true;
  let i = 0;
  const n = src.length;
  if (src.startsWith('#!')) {
    while (i < n && src[i] !== '\n' && src[i] !== '\r') i += 1;
  }

  const scanTemplateChunk = (isInitialBacktick) => {
    let val = '';
    while (i < n) {
      const ch = src[i];
      if (ch === '\\') {
        const dec = decodeJsStringEscape(src, i);
        val += dec.ch;
        i = dec.next;
        continue;
      }
      if (ch === '`') {
        i += 1;
        tokens.push(
          isInitialBacktick
            ? { type: 'template_nosub', value: val }
            : { type: 'template_tail', value: val }
        );
        canStartRegex = false;
        return;
      }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2;
        braceStack.push('template');
        tokens.push({ type: 'template_head', value: val });
        canStartRegex = true;
        return;
      }
      if (ch === '\r') {
        val += '\n';
        i += src[i + 1] === '\n' ? 2 : 1;
        continue;
      }
      val += ch;
      i += 1;
    }
  };

  while (i < n) {
    const ch = src[i];
    if (/[\t\n\f\r \u00a0\ufeff\u2028\u2029]/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n' && src[i] !== '\r' && src[i] !== '\u2028' && src[i] !== '\u2029') {
        i += 1;
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end >= 0 ? end + 2 : n;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      let val = '';
      while (i < n) {
        if (src[i] === '\\') {
          const dec = decodeJsStringEscape(src, i);
          val += dec.ch;
          i = dec.next;
          continue;
        }
        if (src[i] === q) {
          i += 1;
          break;
        }
        val += src[i];
        i += 1;
      }
      tokens.push({ type: 'string', value: val });
      canStartRegex = false;
      continue;
    }
    if (ch === '`') {
      i += 1;
      scanTemplateChunk(true);
      continue;
    }
    if (ch === '}' && braceStack.length > 0 && braceStack[braceStack.length - 1] === 'template') {
      braceStack.pop();
      i += 1;
      scanTemplateChunk(false);
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i += 1;
      let inClass = false;
      while (i < n) {
        if (src[i] === '\\') {
          i += Math.min(2, n - i);
          continue;
        }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) {
          i += 1;
          while (i < n && /[a-zA-Z]/.test(src[i])) i += 1;
          break;
        } else if (src[i] === '\n' || src[i] === '\r') {
          break;
        }
        i += 1;
      }
      tokens.push({ type: 'regex', value: '' });
      canStartRegex = false;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const start = i;
      i += 1;
      while (i < n && /[0-9a-fA-FxXbBoOeE._n]/.test(src[i])) {
        if ((src[i] === 'e' || src[i] === 'E') && (src[i + 1] === '+' || src[i + 1] === '-')) {
          i += 2;
        } else {
          i += 1;
        }
      }
      tokens.push({ type: 'number', value: src.slice(start, i) });
      canStartRegex = false;
      continue;
    }
    JS_IDENT_STICKY_RE.lastIndex = i;
    const idMatch = JS_IDENT_STICKY_RE.exec(src);
    if (idMatch) {
      const word = idMatch[0];
      i += word.length;
      const prev = tokens[tokens.length - 1];
      const afterDot = prev?.type === 'dot';
      tokens.push({ type: 'ident', value: word });
      canStartRegex = !afterDot && REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }
    if (ch === '?' && src[i + 1] === '.' && !/[0-9]/.test(src[i + 2] ?? '')) {
      tokens.push({ type: 'dot', value: '?.' });
      i += 2;
      canStartRegex = false;
      continue;
    }
    if (ch === '.' && src[i + 1] === '.' && src[i + 2] === '.') {
      tokens.push({ type: 'punct', value: '...' });
      i += 3;
      canStartRegex = true;
      continue;
    }
    if (ch === '.') {
      tokens.push({ type: 'dot', value: '.' });
      i += 1;
      canStartRegex = false;
      continue;
    }
    if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) {
      tokens.push({ type: 'punct', value: ch + ch });
      i += 2;
      continue;
    }
    if (ch === '(') {
      const prev = tokens[tokens.length - 1];
      const prev2 = tokens[tokens.length - 2];
      const isStmtCond =
        prev?.type === 'ident' && STMT_CONDITION_KEYWORDS.has(prev.value) && prev2?.type !== 'dot';
      parenStack.push(isStmtCond);
      tokens.push({ type: 'punct', value: '(' });
      i += 1;
      canStartRegex = true;
      continue;
    }
    if (ch === ')') {
      const wasStmtCond = parenStack.pop() ?? false;
      tokens.push({ type: 'punct', value: ')' });
      i += 1;
      canStartRegex = Boolean(wasStmtCond);
      continue;
    }
    if (ch === '{') {
      braceStack.push('block');
      tokens.push({ type: 'punct', value: '{' });
      i += 1;
      canStartRegex = true;
      continue;
    }
    if (ch === '}') {
      braceStack.pop();
      tokens.push({ type: 'punct', value: '}' });
      i += 1;
      canStartRegex = true;
      continue;
    }
    if (ch === ']') {
      tokens.push({ type: 'punct', value: ']' });
      i += 1;
      canStartRegex = false;
      continue;
    }
    tokens.push({ type: 'punct', value: ch });
    i += 1;
    canStartRegex = true;
  }

  const specs = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const tok = tokens[k];
    if (tok.type !== 'ident' || tokens[k - 1]?.type === 'dot') continue;
    if (tok.value === 'import') {
      const next = tokens[k + 1];
      if (!next || next.type === 'dot') continue;
      if (next.type === 'punct' && next.value === '(') {
        // Find end of first argument in import(arg1, opts?)
        let pDepth = 1;
        let bDepth = 0;
        let sDepth = 0;
        let argEnd = k + 2;
        while (argEnd < tokens.length && pDepth > 0) {
          const t = tokens[argEnd];
          if (t.type === 'punct') {
            if (t.value === '(') pDepth += 1;
            else if (t.value === ')') {
              pDepth -= 1;
              if (pDepth === 0) break;
            } else if (t.value === '{') bDepth += 1;
            else if (t.value === '}' && bDepth > 0) bDepth -= 1;
            else if (t.value === '[') sDepth += 1;
            else if (t.value === ']' && sDepth > 0) sDepth -= 1;
            else if (t.value === ',' && pDepth === 1 && bDepth === 0 && sDepth === 0) break;
          }
          argEnd += 1;
        }
        let aStart = k + 2;
        let aStop = argEnd;
        while (
          aStop - aStart >= 2 &&
          tokens[aStart].type === 'punct' &&
          tokens[aStart].value === '(' &&
          tokens[aStop - 1].type === 'punct' &&
          tokens[aStop - 1].value === ')'
        ) {
          // Verify outer '(' matches outer ')'
          let d = 0;
          let wrapsAll = true;
          for (let x = aStart; x < aStop; x += 1) {
            if (tokens[x].type === 'punct' && tokens[x].value === '(') d += 1;
            else if (tokens[x].type === 'punct' && tokens[x].value === ')') {
              d -= 1;
              if (d === 0 && x < aStop - 1) {
                wrapsAll = false;
                break;
              }
            }
          }
          if (!wrapsAll) break;
          aStart += 1;
          aStop -= 1;
        }
        if (
          aStop - aStart === 1 &&
          (tokens[aStart].type === 'string' || tokens[aStart].type === 'template_nosub')
        ) {
          specs.push(tokens[aStart].value);
        }
        continue;
      }
      if (next.type === 'string') {
        specs.push(next.value);
        continue;
      }
      let m = k + 1;
      while (m < tokens.length) {
        if (tokens[m].type === 'punct' && tokens[m].value === '{') {
          let depth = 1;
          m += 1;
          while (m < tokens.length && depth > 0) {
            if (tokens[m].type === 'punct' && tokens[m].value === '{') depth += 1;
            else if (tokens[m].type === 'punct' && tokens[m].value === '}') depth -= 1;
            m += 1;
          }
          continue;
        }
        if (tokens[m].type === 'ident' && tokens[m].value === 'from' && tokens[m + 1]?.type === 'string') {
          specs.push(tokens[m + 1].value);
          break;
        }
        if (tokens[m].type === 'punct' && (tokens[m].value === ';' || tokens[m].value === '(')) {
          break;
        }
        m += 1;
      }
    } else if (tok.value === 'export') {
      const next = tokens[k + 1];
      if (!next || next.type !== 'punct') continue;
      if (next.value === '*') {
        if (tokens[k + 2]?.type === 'ident' && tokens[k + 2].value === 'from' && tokens[k + 3]?.type === 'string') {
          specs.push(tokens[k + 3].value);
        } else if (
          tokens[k + 2]?.type === 'ident' &&
          tokens[k + 2].value === 'as' &&
          (tokens[k + 3]?.type === 'ident' || tokens[k + 3]?.type === 'string') &&
          tokens[k + 4]?.type === 'ident' &&
          tokens[k + 4].value === 'from' &&
          tokens[k + 5]?.type === 'string'
        ) {
          specs.push(tokens[k + 5].value);
        }
      } else if (next.value === '{') {
        let depth = 1;
        let m = k + 2;
        while (m < tokens.length && depth > 0) {
          if (tokens[m].type === 'punct' && tokens[m].value === '{') depth += 1;
          else if (tokens[m].type === 'punct' && tokens[m].value === '}') depth -= 1;
          m += 1;
        }
        if (tokens[m]?.type === 'ident' && tokens[m].value === 'from' && tokens[m + 1]?.type === 'string') {
          specs.push(tokens[m + 1].value);
        }
      }
    }
  }
  return specs;
}

function analyzeEsmModule(jsSource) {
  const cacheKey = `esm:${jsSource}`;
  const cached = jsAnalysisCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let valid = false;
  const origEmitWarning = process.emitWarning;
  process.emitWarning = function (warning, ...rest) {
    if (String(warning?.message ?? warning).includes('stripTypeScriptTypes')) return;
    return origEmitWarning.call(process, warning, ...rest);
  };
  try {
    const stripped = stripTypeScriptTypes(jsSource, { mode: 'strip' });
    valid = stripped === jsSource;
  } catch {
    valid = false;
  } finally {
    process.emitWarning = origEmitWarning;
  }
  const specs = extractEsmSpecifiers(jsSource);
  const res = { valid, specs };
  if (jsAnalysisCache.size > 512) jsAnalysisCache.clear();
  jsAnalysisCache.set(cacheKey, res);
  return res;
}

function checkNonEmptyFile(relPath) {
  const full = path.resolve(rootDir, relPath);
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || st.size <= 0) {
      missing.push(relPath);
      return false;
    }
    return true;
  } catch {
    missing.push(relPath);
    return false;
  }
}

function checkVerifiedJsFile(relPath, scriptKind) {
  if (!checkNonEmptyFile(relPath)) return false;
  const full = path.resolve(rootDir, relPath);
  let src;
  try {
    src = fs.readFileSync(full, 'utf8');
  } catch {
    missing.push(relPath);
    return false;
  }
  const ok = scriptKind === 'classic' ? checkClassicJsSyntax(src) : analyzeEsmModule(src).valid;
  if (!ok) {
    missing.push(`${relPath} (JavaScript syntax error)`);
    return false;
  }
  return true;
}

// 1. Required explicit entrypoints (Electron main, preload, worker, DSH runner & 0-tool guard)
checkNonEmptyFile('dist/index.html');
checkVerifiedJsFile('dist-electron/electron/main.js', 'module');
checkVerifiedJsFile('dist-electron/electron/preload.cjs', 'classic');
checkVerifiedJsFile('dist-electron/core/ledger-worker.js', 'module');
checkVerifiedJsFile('dist-electron/core/dsh-runner.js', 'module');
checkVerifiedJsFile('src/dsh-plugin/zero-tool-guard.mjs', 'module');

// 2. Every TypeScript module in src/{electron,core,bridges,shared} must have its valid compiled JS/CJS output in dist-electron/
function walkTsSources(relDir) {
  const absDir = path.resolve(rootDir, relDir);
  if (!fs.existsSync(absDir)) return;
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    const childRel = path.posix.join(relDir, ent.name);
    if (ent.isDirectory()) {
      walkTsSources(childRel);
    } else if (ent.isFile() && !ent.name.endsWith('.d.ts')) {
      if (ent.name.endsWith('.cts')) {
        const outRel = childRel.replace(/^src\//, 'dist-electron/').replace(/\.cts$/, '.cjs');
        checkVerifiedJsFile(outRel, 'classic');
      } else if (ent.name.endsWith('.ts')) {
        const outRel = childRel.replace(/^src\//, 'dist-electron/').replace(/\.ts$/, '.js');
        checkVerifiedJsFile(outRel, 'module');
      }
    }
  }
}
for (const sub of ['src/electron', 'src/core', 'src/bridges', 'src/shared']) {
  walkTsSources(sub);
}

// 3. Parse dist/index.html with parse5 (WHATWG HTML5 spec-compliant tokenizer/tree-builder, scriptingEnabled: true)
//    and Electron file:// URL + CSP resolution: require >= 1 active executable local JS entry
//    and verify all active local HTML5, CSS, and ES module subresources inside dist/
const parse5 = await import('parse5');
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const distDir = path.resolve(rootDir, 'dist');
const indexHtmlPath = path.join(distDir, 'index.html');
if (fs.existsSync(indexHtmlPath)) {
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const doc = parse5.parse(html, { scriptingEnabled: true });

  const trimAscii = (s) => String(s ?? '').replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  const getAttr = (el, nameLower) => {
    for (const attr of el.attrs ?? []) {
      if (!attr.prefix && attr.name === nameLower) return attr.value;
    }
    return null;
  };
  const hasAttr = (el, nameLower) => getAttr(el, nameLower) !== null;

  // Traverse document tree in exact tree order (parse5 keeps <template> content in node.content, not childNodes,
  // parses iframe/noembed/noframes/noscript/style/xmp/textarea/title/plaintext as rawtext/RCDATA text nodes,
  // and assigns HTML_NS to HTML descendants inside SVG <foreignObject> and MathML <annotation-xml> integration points).
  const htmlElements = [];
  const walkDom = (node, parentHtmlEl, inHead, inMediaFallback) => {
    const isElement = Boolean(node && node.tagName);
    const isHtmlEl = Boolean(isElement && node.namespaceURI === HTML_NS);
    let nextParentHtmlEl = parentHtmlEl;
    let nextInHead = inHead;
    let nextInFallback = inMediaFallback;
    if (isHtmlEl) {
      node.__parentHtmlEl = parentHtmlEl;
      node.__inHead = inHead || node.tagName === 'head';
      node.__inMediaFallback = inMediaFallback;
      htmlElements.push(node);
      nextParentHtmlEl = node;
      if (node.tagName === 'head') nextInHead = true;
      if (node.tagName === 'video' || node.tagName === 'audio' || node.tagName === 'canvas') {
        nextInFallback = true;
      }
    } else if (isElement) {
      nextParentHtmlEl = null;
      nextInHead = false;
    }
    for (const child of node?.childNodes ?? []) {
      walkDom(child, nextParentHtmlEl, nextInHead, nextInFallback);
    }
  };
  walkDom(doc, null, false, false);

  const fallbackBaseUrl = pathToFileURL(indexHtmlPath);
  const activeCspBaseUriDirectives = [];
  const activeCspScriptDirectives = [];
  let firstBaseHrefSeen = false;
  let establishedBaseUrl = fallbackBaseUrl;

  const isBaseUrlAllowedByActiveCsp = (candidateUrl) => {
    for (const tokens of activeCspBaseUriDirectives) {
      if (tokens.length === 0 || tokens.includes("'none'")) return false;
      let matched = false;
      for (const tok of tokens) {
        if (tok === '*') {
          matched = true;
          break;
        }
        if (tok === "'self'" && candidateUrl.protocol === 'file:') {
          matched = true;
          break;
        }
        if (/^[a-z][a-z0-9+.-]*:$/.test(tok) && candidateUrl.protocol.toLowerCase() === tok) {
          matched = true;
          break;
        }
      }
      if (!matched) return false;
    }
    return true;
  };

  const isInlineScriptAllowedByActiveCsp = (scriptEl, inlineCode) => {
    const rawNonce = hasAttr(scriptEl, 'nonce') ? getAttr(scriptEl, 'nonce') : '';
    for (const rawTokens of activeCspScriptDirectives) {
      const lowerTokens = rawTokens.map((t) => t.toLowerCase());
      if (lowerTokens.length === 0 || lowerTokens.includes("'none'")) return false;
      let matchedNonceOrHash = false;
      let hasNonceOrHashOrStrictDynamic = false;
      for (const tok of rawTokens) {
        const lowerTok = tok.toLowerCase();
        if (lowerTok === "'strict-dynamic'") {
          hasNonceOrHashOrStrictDynamic = true;
          continue;
        }
        const nonceMatch = /^'nonce-([^']+)'$/i.exec(tok);
        if (nonceMatch) {
          hasNonceOrHashOrStrictDynamic = true;
          if (rawNonce && rawNonce === nonceMatch[1]) {
            matchedNonceOrHash = true;
          }
          continue;
        }
        const hashMatch = /^'(sha256|sha384|sha512)-([^']+)'$/i.exec(tok);
        if (hashMatch) {
          hasNonceOrHashOrStrictDynamic = true;
          const alg = hashMatch[1].toLowerCase();
          const digest = crypto.createHash(alg).update(inlineCode, 'utf8').digest('base64');
          if (digest === hashMatch[2]) {
            matchedNonceOrHash = true;
          }
        }
      }
      if (matchedNonceOrHash) continue;
      if (!hasNonceOrHashOrStrictDynamic && lowerTokens.includes("'unsafe-inline'")) continue;
      return false;
    }
    return true;
  };

  const getCurrentBaseUrl = () => establishedBaseUrl;

  const stripCssCommentsToSpace = (s) => {
    let out = '';
    let idx = 0;
    const len = s.length;
    while (idx < len) {
      const c = s[idx];
      if (c === '"' || c === "'") {
        const q = c;
        out += c;
        idx += 1;
        while (idx < len) {
          if (s[idx] === '\\' && idx + 1 < len) {
            out += s[idx] + s[idx + 1];
            idx += 2;
            continue;
          }
          out += s[idx];
          if (s[idx] === q) {
            idx += 1;
            break;
          }
          idx += 1;
        }
        continue;
      }
      if (c === '/' && s[idx + 1] === '*') {
        const end = s.indexOf('*/', idx + 2);
        idx = end >= 0 ? end + 2 : len;
        out += ' ';
        continue;
      }
      out += c;
      idx += 1;
    }
    return out;
  };

  const consumeBalancedParens = (s, openIdx) => {
    if (s[openIdx] !== '(') return -1;
    let depth = 0;
    let k = openIdx;
    while (k < s.length) {
      const c = s[k];
      if (c === '"' || c === "'") {
        const q = c;
        k += 1;
        while (k < s.length) {
          if (s[k] === '\\') {
            k += Math.min(2, s.length - k);
            continue;
          }
          if (s[k] === q) {
            k += 1;
            break;
          }
          k += 1;
        }
        continue;
      }
      if (c === '\\') {
        k += Math.min(2, s.length - k);
        continue;
      }
      if (c === '(') depth += 1;
      else if (c === ')') {
        depth -= 1;
        if (depth === 0) return k + 1;
      }
      k += 1;
    }
    return -1;
  };

  const isValidMediaCondition = (rawCond, allowOr) => {
    const s = trimAscii(rawCond);
    if (!s) return false;
    if (/^not(?=[\t\n\f\r (])/i.test(s)) {
      const sub = trimAscii(s.slice(3));
      if (!sub.startsWith('(')) return false;
      const end = consumeBalancedParens(sub, 0);
      return end === sub.length && trimAscii(sub.slice(1, end - 1)).length > 0;
    }
    let pos = 0;
    let joinOp = null;
    while (pos < s.length) {
      while (pos < s.length && /[\t\n\f\r ]/.test(s[pos])) pos += 1;
      if (s[pos] !== '(') return false;
      const end = consumeBalancedParens(s, pos);
      if (end < 0 || trimAscii(s.slice(pos + 1, end - 1)).length === 0) return false;
      pos = end;
      while (pos < s.length && /[\t\n\f\r ]/.test(s[pos])) pos += 1;
      if (pos >= s.length) return true;
      const opMatch = /^(and|or)(?=[\t\n\f\r (])/i.exec(s.slice(pos));
      if (!opMatch) return false;
      const op = opMatch[1].toLowerCase();
      if (op === 'or' && !allowOr) return false;
      if (joinOp !== null && joinOp !== op) return false;
      joinOp = op;
      pos += op.length;
      while (pos < s.length && /[\t\n\f\r ]/.test(s[pos])) pos += 1;
      if (pos >= s.length) return false;
    }
    return false;
  };

  // W3C Media Queries Level 4 screen classifier for Electron renderer: 'always' | 'never' | 'conditional'
  const RESERVED_MEDIA_TYPES = new Set(['only', 'not', 'and', 'or', 'layer']);
  const classifySingleMediaQuery = (rawQ) => {
    const q = trimAscii(rawQ).toLowerCase().replace(/[\t\n\f\r ]+/g, ' ');
    if (q === '') {
      // Empty query item inside a non-empty comma-separated media-query-list is a syntax error -> 'not all'
      return 'never';
    }
    if (q.startsWith('(') || /^not(?=[\t\n\f\r (])/.test(q) && trimAscii(q.slice(3)).startsWith('(')) {
      return isValidMediaCondition(q, true) ? 'conditional' : 'never';
    }
    const m = /^(?:(not|only) )?([a-z_][a-z0-9_-]*)(?: and ([\s\S]+))?$/.exec(q);
    if (!m) {
      return 'never';
    }
    const modifier = m[1] ?? '';
    const mediaType = m[2];
    const condPart = m[3] ?? null;
    if (RESERVED_MEDIA_TYPES.has(mediaType)) {
      return 'never';
    }
    if (condPart !== null && !isValidMediaCondition(condPart, false)) {
      return 'never';
    }
    const isScreenOrAll = mediaType === 'all' || mediaType === 'screen';
    if (!isScreenOrAll) {
      // On a screen device, any valid non-screen media type (e.g. print, speech) is false,
      // so (<non-screen> and <valid-condition>) is also false, and 'not (...)' is always true.
      return modifier === 'not' ? 'always' : 'never';
    }
    if (condPart !== null) {
      return 'conditional';
    }
    return modifier === 'not' ? 'never' : 'always';
  };

  const classifyMediaQueryList = (rawMediaAttr) => {
    if (rawMediaAttr === null || rawMediaAttr === undefined) return 'always';
    const cleaned = trimAscii(stripCssCommentsToSpace(String(rawMediaAttr)));
    if (cleaned === '') return 'always';
    const parts = [];
    let cur = '';
    let depth = 0;
    for (let i = 0; i < cleaned.length; i += 1) {
      const ch = cleaned[i];
      if (ch === '"' || ch === "'") {
        const q = ch;
        cur += ch;
        i += 1;
        while (i < cleaned.length) {
          if (cleaned[i] === '\\' && i + 1 < cleaned.length) {
            cur += cleaned[i] + cleaned[i + 1];
            i += 2;
            continue;
          }
          cur += cleaned[i];
          if (cleaned[i] === q) break;
          i += 1;
        }
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      else if (ch === ',' && depth === 0) {
        parts.push(cur);
        cur = '';
        continue;
      }
      cur += ch;
    }
    parts.push(cur);
    let sawConditional = false;
    for (const p of parts) {
      const cls = classifySingleMediaQuery(p);
      if (cls === 'always') return 'always';
      if (cls === 'conditional') sawConditional = true;
    }
    return sawConditional ? 'conditional' : 'never';
  };

  const extractCssImportMediaQuery = (rawTail) => {
    let rest = trimAscii(stripCssCommentsToSpace(rawTail));
    if (/^layer\(/i.test(rest)) {
      const endIdx = consumeBalancedParens(rest, 5);
      if (endIdx < 0) return null;
      rest = trimAscii(rest.slice(endIdx));
    } else if (/^layer(?=$|[\t\n\f\r ])/i.test(rest)) {
      rest = trimAscii(rest.slice(5));
    }
    if (/^supports\(/i.test(rest)) {
      const endIdx = consumeBalancedParens(rest, 8);
      if (endIdx < 0 || trimAscii(rest.slice(9, endIdx - 1)).length === 0) return null;
      rest = trimAscii(rest.slice(endIdx));
    }
    return rest;
  };

  const resolveDistAsset = (rawUrl, currentBaseUrl) => {
    if (typeof rawUrl !== 'string') return null;
    const trimmed = trimAscii(rawUrl);
    if (!trimmed || trimmed.startsWith('#') || /^(?:https?:|data:|blob:|mailto:|javascript:|about:)/i.test(trimmed)) {
      return null;
    }
    if (trimmed.startsWith('//')) {
      return { invalid: trimmed };
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(trimmed, currentBaseUrl);
    } catch {
      return { invalid: trimmed };
    }
    if (parsedUrl.protocol !== 'file:') {
      return { invalid: trimmed };
    }
    let absTarget;
    try {
      absTarget = path.resolve(fileURLToPath(parsedUrl));
    } catch {
      return { invalid: trimmed };
    }
    if (!absTarget.startsWith(distDir + path.sep)) {
      return { invalid: trimmed };
    }
    return {
      absTarget,
      relPath: path.posix.join('dist', path.relative(distDir, absTarget).split(path.sep).join('/')),
    };
  };

  // WHATWG HTML5 §4.8.4.3.7 "Parse a srcset attribute" -> Array<{ url, hasW, density }>
  const parseSrcsetCandidates = (rawSrcset) => {
    if (typeof rawSrcset !== 'string') return [];
    const candidates = [];
    let i = 0;
    const n = rawSrcset.length;
    while (i < n) {
      while (i < n && /[\t\n\f\r ,]/.test(rawSrcset[i])) i += 1;
      if (i >= n) break;
      const start = i;
      while (i < n && !/[\t\n\f\r ]/.test(rawSrcset[i])) i += 1;
      let urlToken = rawSrcset.slice(start, i);
      const rawDescriptors = [];
      const strippedUrl = urlToken.replace(/,+$/, '');
      if (strippedUrl.length !== urlToken.length) {
        urlToken = strippedUrl;
      } else {
        let curDesc = '';
        let inParens = false;
        while (i < n) {
          const ch = rawSrcset[i];
          if (!inParens && ch === ',') {
            i += 1;
            if (curDesc) rawDescriptors.push(curDesc);
            curDesc = '';
            break;
          }
          if (!inParens && /[\t\n\f\r ]/.test(ch)) {
            if (curDesc) {
              rawDescriptors.push(curDesc);
              curDesc = '';
            }
            i += 1;
            continue;
          }
          if (ch === '(') inParens = true;
          else if (ch === ')' && inParens) inParens = false;
          curDesc += ch;
          i += 1;
        }
        if (curDesc) rawDescriptors.push(curDesc);
      }
      if (!urlToken) continue;

      let width = null;
      let density = null;
      let height = null;
      let descError = false;
      for (const d of rawDescriptors) {
        if (/^[+-]?\d+w$/.test(d)) {
          const val = Number(d.slice(0, -1));
          if (width !== null || density !== null || !Number.isInteger(val) || val <= 0 || d.startsWith('+')) {
            descError = true;
          } else {
            width = val;
          }
        } else if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?x$/.test(d)) {
          const val = Number(d.slice(0, -1));
          if (width !== null || density !== null || height !== null || !Number.isFinite(val) || val < 0 || d.startsWith('+')) {
            descError = true;
          } else {
            density = val;
          }
        } else if (/^[+-]?\d+h$/.test(d)) {
          const val = Number(d.slice(0, -1));
          if (height !== null || density !== null || !Number.isInteger(val) || val <= 0 || d.startsWith('+')) {
            descError = true;
          } else {
            height = val;
          }
        } else {
          descError = true;
        }
      }
      if (height !== null && width === null) descError = true;
      if (descError) continue;
      candidates.push({
        url: urlToken,
        hasW: width !== null,
        density: width === null ? (density ?? 1.0) : null,
      });
    }
    return candidates;
  };

  // WHATWG HTML5 §4.8.4.3.6 "Create a source set": fallback src/href is included iff srcset has NO w descriptor and NO 1x candidate
  const selectResponsiveImageUrls = (rawSrcset, fallbackUrl) => {
    const cands = rawSrcset !== null ? parseSrcsetCandidates(rawSrcset) : [];
    const urls = cands.map((c) => c.url);
    const supersedesFallback = cands.some((c) => c.hasW || c.density === 1);
    if (!supersedesFallback && fallbackUrl !== null) {
      urls.push(fallbackUrl);
    }
    return urls;
  };

  const validateAttrUrl = (rawVal, label, currentBaseUrl) => {
    const resolved = resolveDistAsset(rawVal, currentBaseUrl);
    if (!resolved) return null;
    if ('invalid' in resolved) {
      missing.push(`dist/index.html (invalid ${label}: ${resolved.invalid})`);
      return null;
    }
    checkNonEmptyFile(resolved.relPath);
    return resolved;
  };

  // Recursively verify CSS @import and url(...) subresources (including bundled @font-face .woff2/.woff/.ttf fonts)
  const CSS_AT_RULE_STICKY_RE = /@([a-zA-Z-]+)/y;
  const visitedCssAbsPaths = new Set();
  const scanCssTextSubresources = (cssText, cssBaseUrl) => {
    let i = 0;
    const n = cssText.length;
    const skipCommentsAndWs = () => {
      while (i < n) {
        if (/[\t\n\f\r ]/.test(cssText[i])) {
          i += 1;
        } else if (cssText[i] === '/' && cssText[i + 1] === '*') {
          const endComment = cssText.indexOf('*/', i + 2);
          i = endComment >= 0 ? endComment + 2 : n;
        } else {
          break;
        }
      }
    };
    const readQuotedString = () => {
      const quote = cssText[i];
      i += 1;
      let out = '';
      while (i < n) {
        const ch = cssText[i];
        if (ch === '\\' && i + 1 < n) {
          out += cssText[i + 1];
          i += 2;
          continue;
        }
        if (ch === quote) {
          i += 1;
          break;
        }
        out += ch;
        i += 1;
      }
      return out;
    };
    const readUrlCallArg = () => {
      i += 4;
      skipCommentsAndWs();
      let urlVal = '';
      if (i < n && (cssText[i] === '"' || cssText[i] === "'")) {
        urlVal = readQuotedString();
        skipCommentsAndWs();
        while (i < n && cssText[i] !== ')') {
          if (cssText[i] === '\\' && i + 1 < n) {
            i += 2;
            continue;
          }
          i += 1;
        }
        if (i < n && cssText[i] === ')') i += 1;
      } else {
        while (i < n && cssText[i] !== ')') {
          if (cssText[i] === '/' && cssText[i + 1] === '*') {
            const endC = cssText.indexOf('*/', i + 2);
            i = endC >= 0 ? endC + 2 : n;
            continue;
          }
          if (cssText[i] === '\\' && i + 1 < n) {
            urlVal += cssText[i + 1];
            i += 2;
            continue;
          }
          urlVal += cssText[i];
          i += 1;
        }
        if (i < n && cssText[i] === ')') i += 1;
        urlVal = trimAscii(urlVal);
      }
      return urlVal;
    };
    const readBalancedBraceBody = () => {
      // Assumes cssText[i] === '{'
      i += 1;
      let braceDepth = 1;
      const blockStart = i;
      while (i < n && braceDepth > 0) {
        if (cssText[i] === '/' && cssText[i + 1] === '*') {
          const endC = cssText.indexOf('*/', i + 2);
          i = endC >= 0 ? endC + 2 : n;
          continue;
        }
        if (cssText[i] === '"' || cssText[i] === "'") {
          readQuotedString();
          continue;
        }
        if (cssText[i] === '\\') {
          i += i + 1 < n ? 2 : 1;
          continue;
        }
        if (cssText[i] === '{') braceDepth += 1;
        else if (cssText[i] === '}') braceDepth -= 1;
        i += 1;
      }
      return cssText.slice(blockStart, Math.max(blockStart, i - 1));
    };

    while (i < n) {
      const loopStartI = i;
      if (cssText[i] === '/' && cssText[i + 1] === '*') {
        const endC = cssText.indexOf('*/', i + 2);
        i = endC >= 0 ? endC + 2 : n;
        continue;
      }
      if (cssText[i] === '"' || cssText[i] === "'") {
        readQuotedString();
        continue;
      }
      if (cssText[i] === '\\') {
        i += i + 1 < n ? 2 : 1;
        continue;
      }
      if (cssText[i] === '@') {
        CSS_AT_RULE_STICKY_RE.lastIndex = i;
        const atMatch = CSS_AT_RULE_STICKY_RE.exec(cssText);
        if (!atMatch) {
          i += 1;
          continue;
        }
        const atName = atMatch[1].toLowerCase();
        i += atMatch[0].length;
        if (atName === 'import') {
          skipCommentsAndWs();
          let importUrl = null;
          if (i < n && (cssText[i] === '"' || cssText[i] === "'")) {
            importUrl = readQuotedString();
          } else if (cssText.slice(i, i + 4).toLowerCase() === 'url(') {
            importUrl = readUrlCallArg();
          }
          let tail = '';
          let pDepth = 0;
          let malformedBlock = false;
          while (i < n) {
            if (cssText[i] === '/' && cssText[i + 1] === '*') {
              const endC = cssText.indexOf('*/', i + 2);
              i = endC >= 0 ? endC + 2 : n;
              tail += ' ';
              continue;
            }
            if (cssText[i] === '"' || cssText[i] === "'") {
              const qStart = i;
              readQuotedString();
              tail += cssText.slice(qStart, i);
              continue;
            }
            if (cssText[i] === '\\') {
              const step = i + 1 < n ? 2 : 1;
              tail += cssText.slice(i, i + step);
              i += step;
              continue;
            }
            if (cssText[i] === '(') {
              pDepth += 1;
              tail += '(';
              i += 1;
              continue;
            }
            if (cssText[i] === ')') {
              pDepth -= 1;
              tail += ')';
              i += 1;
              continue;
            }
            if (pDepth <= 0 && cssText[i] === ';') {
              i += 1;
              break;
            }
            if (pDepth <= 0 && cssText[i] === '{') {
              malformedBlock = true;
              readBalancedBraceBody();
              break;
            }
            tail += cssText[i];
            i += 1;
          }
          if (!malformedBlock && pDepth === 0 && importUrl !== null) {
            const importMedia = extractCssImportMediaQuery(tail);
            if (importMedia !== null && classifyMediaQueryList(importMedia) !== 'never') {
              const resolvedImp = validateAttrUrl(importUrl, 'css @import', cssBaseUrl);
              if (resolvedImp && /\.css$/i.test(resolvedImp.absTarget)) {
                verifyCssFileSubresources(resolvedImp.absTarget);
              }
            }
          }
          continue;
        }
        if (atName === 'media') {
          let mediaHeader = '';
          let pDepth = 0;
          while (i < n) {
            if (cssText[i] === '/' && cssText[i + 1] === '*') {
              const endC = cssText.indexOf('*/', i + 2);
              i = endC >= 0 ? endC + 2 : n;
              mediaHeader += ' ';
              continue;
            }
            if (cssText[i] === '"' || cssText[i] === "'") {
              const qStart = i;
              readQuotedString();
              mediaHeader += cssText.slice(qStart, i);
              continue;
            }
            if (cssText[i] === '\\') {
              const step = i + 1 < n ? 2 : 1;
              mediaHeader += cssText.slice(i, i + step);
              i += step;
              continue;
            }
            if (cssText[i] === '(') pDepth += 1;
            else if (cssText[i] === ')') pDepth -= 1;
            else if (pDepth <= 0 && (cssText[i] === '{' || cssText[i] === ';')) {
              break;
            }
            mediaHeader += cssText[i];
            i += 1;
          }
          if (i < n && cssText[i] === '{') {
            const blockBody = readBalancedBraceBody();
            if (pDepth === 0 && classifyMediaQueryList(mediaHeader) !== 'never') {
              scanCssTextSubresources(blockBody, cssBaseUrl);
            }
          } else if (i < n && cssText[i] === ';') {
            i += 1;
          }
          continue;
        }
        continue;
      }
      if (
        (cssText[i] === 'i' || cssText[i] === 'I' || cssText[i] === '-') &&
        (i === 0 || !/[a-zA-Z0-9_\\-]/.test(cssText[i - 1]))
      ) {
        const imgSetMatch = /^(?:-webkit-)?image-set\(/i.exec(cssText.slice(i, i + 19));
        if (imgSetMatch) {
          i += imgSetMatch[0].length;
          let pDepth = 1;
          let inTypeFn = false;
          while (i < n && pDepth > 0) {
            if (cssText[i] === '/' && cssText[i + 1] === '*') {
              const endC = cssText.indexOf('*/', i + 2);
              i = endC >= 0 ? endC + 2 : n;
              continue;
            }
            if (cssText[i] === '\\') {
              i += i + 1 < n ? 2 : 1;
              continue;
            }
            if (
              (cssText[i] === 'u' || cssText[i] === 'U') &&
              cssText.slice(i, i + 4).toLowerCase() === 'url(' &&
              !/[a-zA-Z0-9_\\-]/.test(cssText[i - 1])
            ) {
              const uVal = readUrlCallArg();
              validateAttrUrl(uVal, 'css image-set()', cssBaseUrl);
              continue;
            }
            if (
              (cssText[i] === 't' || cssText[i] === 'T') &&
              cssText.slice(i, i + 5).toLowerCase() === 'type(' &&
              !/[a-zA-Z0-9_\\-]/.test(cssText[i - 1])
            ) {
              i += 5;
              pDepth += 1;
              inTypeFn = true;
              continue;
            }
            if (cssText[i] === '"' || cssText[i] === "'") {
              const sVal = readQuotedString();
              if (pDepth === 1 && !inTypeFn) {
                validateAttrUrl(sVal, 'css image-set()', cssBaseUrl);
              }
              continue;
            }
            if (cssText[i] === '(') {
              pDepth += 1;
            } else if (cssText[i] === ')') {
              if (inTypeFn && pDepth === 2) inTypeFn = false;
              pDepth -= 1;
            }
            i += 1;
          }
          continue;
        }
      }
      if (
        (cssText[i] === 'u' || cssText[i] === 'U') &&
        cssText.slice(i, i + 4).toLowerCase() === 'url(' &&
        (i === 0 || !/[a-zA-Z0-9_\\-]/.test(cssText[i - 1]))
      ) {
        const uVal = readUrlCallArg();
        validateAttrUrl(uVal, 'css url()', cssBaseUrl);
        continue;
      }
      i += 1;
      if (i <= loopStartI) {
        i = loopStartI + 1;
      }
    }
  };

  const verifyCssFileSubresources = (cssAbsPath) => {
    if (visitedCssAbsPaths.has(cssAbsPath)) return;
    visitedCssAbsPaths.add(cssAbsPath);
    let cssContent;
    try {
      cssContent = fs.readFileSync(cssAbsPath, 'utf8');
    } catch {
      return;
    }
    scanCssTextSubresources(cssContent, pathToFileURL(cssAbsPath));
  };

  // Recursively verify ES module syntax and import graph inside dist/ for external & inline module scripts
  const visitedJsModuleValidity = new Map();
  const verifyEsmSpecifiersAgainstBase = (specs, moduleBaseUrl) => {
    let resolvedLocalJsCount = 0;
    for (const spec of specs) {
      if (!spec || !/^(?:\.\.?\/|\/|file:)/i.test(spec)) {
        continue;
      }
      const resolvedChunk = validateAttrUrl(spec, 'esm import', moduleBaseUrl);
      if (resolvedChunk) {
        if (/\.(?:m?js)$/i.test(resolvedChunk.absTarget)) {
          if (verifyJsModuleGraph(resolvedChunk.absTarget)) {
            resolvedLocalJsCount += 1;
          }
        } else if (/\.css$/i.test(resolvedChunk.absTarget)) {
          verifyCssFileSubresources(resolvedChunk.absTarget);
        }
      }
    }
    return resolvedLocalJsCount;
  };

  function verifyJsModuleGraph(jsAbsPath) {
    if (visitedJsModuleValidity.has(jsAbsPath)) {
      return visitedJsModuleValidity.get(jsAbsPath);
    }
    visitedJsModuleValidity.set(jsAbsPath, true);
    const relPath = path.posix.join('dist', path.relative(distDir, jsAbsPath).split(path.sep).join('/'));
    let jsSource;
    try {
      jsSource = fs.readFileSync(jsAbsPath, 'utf8');
    } catch {
      missing.push(relPath);
      visitedJsModuleValidity.set(jsAbsPath, false);
      return false;
    }
    const { valid, specs } = analyzeEsmModule(jsSource);
    if (!valid) {
      missing.push(`${relPath} (JavaScript syntax error)`);
      visitedJsModuleValidity.set(jsAbsPath, false);
    }
    verifyEsmSpecifiersAgainstBase(specs, pathToFileURL(jsAbsPath));
    return valid;
  }

  // Exact WHATWG MIME Sniffing §4.2 JavaScript MIME type essence set
  const jsMimeEssences = new Set([
    'application/ecmascript',
    'application/javascript',
    'application/x-ecmascript',
    'application/x-javascript',
    'text/ecmascript',
    'text/javascript',
    'text/javascript1.0',
    'text/javascript1.1',
    'text/javascript1.2',
    'text/javascript1.3',
    'text/javascript1.4',
    'text/javascript1.5',
    'text/jscript',
    'text/livescript',
    'text/x-ecmascript',
    'text/x-javascript',
  ]);

  const subresourceLinkRels = new Set([
    'stylesheet',
    'modulepreload',
    'preload',
    'prefetch',
    'icon',
    'apple-touch-icon',
    'apple-touch-startup-image',
    'manifest',
    'mask-icon',
  ]);

  const supportedPictureImageMimes = new Set([
    '',
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/gif',
    'image/webp',
    'image/avif',
    'image/svg+xml',
    'image/apng',
    'image/bmp',
    'image/x-icon',
    'image/vnd.microsoft.icon',
  ]);

  // Build direct HTML child lists for <picture> elements so <img> evaluates only preceding <source> siblings
  for (const el of htmlElements) {
    if (el.__parentHtmlEl) {
      if (!el.__parentHtmlEl.__htmlChildren) el.__parentHtmlEl.__htmlChildren = [];
      el.__parentHtmlEl.__htmlChildren.push(el);
    }
  }

  let validExecutableEntryScripts = 0;

  // Single-pass tree-order evaluation so <meta CSP> and <base href> only affect subsequent elements,
  // and once the first <base href> is established it is retained across later <meta> tags
  for (const el of htmlElements) {
    const tag = el.tagName;

    if (!el.__inMediaFallback && hasAttr(el, 'style')) {
      scanCssTextSubresources(getAttr(el, 'style'), getCurrentBaseUrl());
    }

    if (tag === 'style' && !el.__inMediaFallback) {
      const styleType = hasAttr(el, 'type') ? trimAscii(getAttr(el, 'type')).toLowerCase() : '';
      if (
        (styleType === '' || styleType === 'text/css') &&
        classifyMediaQueryList(hasAttr(el, 'media') ? getAttr(el, 'media') : null) !== 'never'
      ) {
        const styleText = (el.childNodes ?? []).map((c) => c.value ?? '').join('');
        if (styleText) scanCssTextSubresources(styleText, getCurrentBaseUrl());
      }
      continue;
    }

    if (tag === 'meta' && el.__inHead && !el.__inMediaFallback) {
      const httpEquiv = trimAscii(getAttr(el, 'http-equiv')).toLowerCase();
      if (httpEquiv === 'content-security-policy') {
        const content = getAttr(el, 'content');
        if (content !== null) {
          for (const policy of content.split(',')) {
            let sawBaseUri = false;
            const directiveMap = new Map();
            for (const rawDir of policy.split(';')) {
              const parts = trimAscii(rawDir).split(/[\t\n\f\r ]+/).filter(Boolean);
              if (parts.length === 0) continue;
              const dirName = parts[0].toLowerCase();
              if (!directiveMap.has(dirName)) {
                directiveMap.set(dirName, parts.slice(1));
              }
              if (!sawBaseUri && dirName === 'base-uri') {
                sawBaseUri = true;
                activeCspBaseUriDirectives.push(parts.slice(1).map((t) => t.toLowerCase()));
              }
            }
            const effScript =
              directiveMap.get('script-src-elem') ??
              directiveMap.get('script-src') ??
              directiveMap.get('default-src');
            if (effScript !== undefined) {
              activeCspScriptDirectives.push(effScript);
            }
          }
        }
      }
      continue;
    }

    if (tag === 'base' && !el.__inMediaFallback) {
      if (!firstBaseHrefSeen && hasAttr(el, 'href')) {
        firstBaseHrefSeen = true;
        const rawBaseHref = trimAscii(getAttr(el, 'href'));
        try {
          const parsedBase = new URL(rawBaseHref, fallbackBaseUrl);
          if (isBaseUrlAllowedByActiveCsp(parsedBase)) {
            establishedBaseUrl = parsedBase;
          }
        } catch {
          // keep fallbackBaseUrl
        }
      }
      continue;
    }

    const curBaseUrl = getCurrentBaseUrl();

    if (tag === 'script') {
      const hasType = hasAttr(el, 'type');
      const typeVal = getAttr(el, 'type');
      const hasLang = hasAttr(el, 'language');
      const langVal = getAttr(el, 'language');

      let scriptBlockTypeString;
      if ((hasType && typeVal === '') || (!hasType && hasLang && langVal === '') || (!hasType && !hasLang)) {
        scriptBlockTypeString = 'text/javascript';
      } else if (hasType) {
        scriptBlockTypeString = trimAscii(typeVal);
      } else {
        scriptBlockTypeString = `text/${langVal}`;
      }

      const lowerType = scriptBlockTypeString.toLowerCase();
      let scriptKind = null;
      if (lowerType === 'module') {
        scriptKind = 'module';
      } else if (jsMimeEssences.has(lowerType)) {
        scriptKind = 'classic';
      } else {
        continue;
      }

      if (scriptKind === 'classic' && hasAttr(el, 'nomodule')) {
        continue;
      }
      if (scriptKind === 'classic' && hasAttr(el, 'event') && hasAttr(el, 'for')) {
        const forVal = trimAscii(getAttr(el, 'for')).toLowerCase();
        const evVal = trimAscii(getAttr(el, 'event')).toLowerCase();
        if (forVal !== 'window' || (evVal !== 'onload' && evVal !== 'onload()')) {
          continue;
        }
      }

      if (!hasAttr(el, 'src')) {
        const inlineCode = (el.childNodes ?? []).map((c) => c.value ?? '').join('');
        if (trimAscii(inlineCode).length === 0) continue;
        if (!isInlineScriptAllowedByActiveCsp(el, inlineCode)) continue;
        if (scriptKind === 'module') {
          const { valid, specs } = analyzeEsmModule(inlineCode);
          if (!valid) {
            missing.push('dist/index.html (inline module script syntax error)');
          }
          const resolvedCount = verifyEsmSpecifiersAgainstBase(specs, curBaseUrl);
          if (valid && resolvedCount > 0) {
            validExecutableEntryScripts += 1;
          }
        } else if (!checkClassicJsSyntax(inlineCode)) {
          missing.push('dist/index.html (inline classic script syntax error)');
        }
        continue;
      }
      const rawSrc = getAttr(el, 'src');
      if (trimAscii(rawSrc).length === 0) {
        missing.push('dist/index.html (empty executable script src)');
        continue;
      }
      const resolved = resolveDistAsset(rawSrc, curBaseUrl);
      if (!resolved) continue;
      if ('invalid' in resolved) {
        missing.push(`dist/index.html (invalid script src: ${resolved.invalid})`);
        continue;
      }
      const existsOk = checkNonEmptyFile(resolved.relPath);
      if (!/\.(?:m?js)$/i.test(resolved.absTarget)) {
        missing.push(`dist/index.html (non-JavaScript executable script src: ${resolved.relPath})`);
      } else if (existsOk) {
        validExecutableEntryScripts += 1;
        if (scriptKind === 'module') {
          verifyJsModuleGraph(resolved.absTarget);
        } else {
          let classicSrc = '';
          let syntaxOk = false;
          try {
            classicSrc = fs.readFileSync(resolved.absTarget, 'utf8');
            syntaxOk = checkClassicJsSyntax(classicSrc);
          } catch {
            syntaxOk = false;
          }
          if (!syntaxOk) {
            missing.push(`${resolved.relPath} (JavaScript syntax error)`);
          }
        }
      }
      continue;
    }

    if (tag === 'link') {
      if (el.__inMediaFallback) continue;
      const relTokens = trimAscii(getAttr(el, 'rel')).toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);
      if (!relTokens.some((t) => subresourceLinkRels.has(t))) continue;
      const isOnlyStylesheetRel =
        relTokens.includes('stylesheet') &&
        relTokens.every((t) => t === 'stylesheet' || t === 'alternate');
      if (isOnlyStylesheetRel) {
        if (hasAttr(el, 'disabled')) continue;
        if (hasAttr(el, 'type')) {
          const linkMime = trimAscii(getAttr(el, 'type')).split(';', 1)[0].trim().toLowerCase();
          if (linkMime !== '' && linkMime !== 'text/css') continue;
        }
      }
      const linkMediaClass = classifyMediaQueryList(hasAttr(el, 'media') ? getAttr(el, 'media') : null);
      if (linkMediaClass === 'never') continue;
      const isImagePreload =
        relTokens.includes('preload') &&
        trimAscii(getAttr(el, 'as')).toLowerCase() === 'image';
      if (isImagePreload) {
        const urls = selectResponsiveImageUrls(
          hasAttr(el, 'imagesrcset') ? getAttr(el, 'imagesrcset') : null,
          hasAttr(el, 'href') ? getAttr(el, 'href') : null
        );
        for (const u of urls) {
          validateAttrUrl(u, 'link preload image', curBaseUrl);
        }
      } else if (hasAttr(el, 'href')) {
        const resolvedLink = validateAttrUrl(getAttr(el, 'href'), 'link href', curBaseUrl);
        if (resolvedLink) {
          if (relTokens.includes('stylesheet') && /\.css$/i.test(resolvedLink.absTarget)) {
            verifyCssFileSubresources(resolvedLink.absTarget);
          }
          if (relTokens.includes('modulepreload') && /\.(?:m?js)$/i.test(resolvedLink.absTarget)) {
            verifyJsModuleGraph(resolvedLink.absTarget);
          }
        }
      }
    } else if (tag === 'source') {
      const parentEl = el.__parentHtmlEl;
      const parentTag = parentEl?.tagName ?? '';
      if (!parentEl || parentEl.__inMediaFallback) continue;
      // <source> inside <picture> is evaluated exclusively by its following sibling <img> element per WHATWG HTML5 §4.8.4.3.7
      if ((parentTag === 'video' || parentTag === 'audio') && !hasAttr(parentEl, 'src')) {
        const srcMedia = classifyMediaQueryList(hasAttr(el, 'media') ? getAttr(el, 'media') : null);
        if (srcMedia === 'never') continue;
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), `${parentTag} source src`, curBaseUrl);
      }
    } else if (tag === 'track') {
      const parentEl = el.__parentHtmlEl;
      const parentTag = parentEl?.tagName ?? '';
      if (!parentEl || parentEl.__inMediaFallback) continue;
      if (parentTag === 'video' || parentTag === 'audio') {
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), 'track src', curBaseUrl);
      }
    } else {
      if (el.__inMediaFallback) continue;
      if (tag === 'img') {
        const parentEl = el.__parentHtmlEl;
        let unconditionallyMatchedPictureSource = false;
        if (parentEl?.tagName === 'picture') {
          for (const sib of parentEl.__htmlChildren ?? []) {
            if (sib === el) break;
            if (sib.tagName !== 'source') continue;
            const mimeEssence = trimAscii(getAttr(sib, 'type')).split(';', 1)[0].trim().toLowerCase();
            if (hasAttr(sib, 'type') && !supportedPictureImageMimes.has(mimeEssence)) continue;
            const mediaCls = classifyMediaQueryList(hasAttr(sib, 'media') ? getAttr(sib, 'media') : null);
            if (mediaCls === 'never') continue;
            const cands = hasAttr(sib, 'srcset') ? parseSrcsetCandidates(getAttr(sib, 'srcset')) : [];
            if (cands.length === 0) continue;
            for (const c of cands) {
              validateAttrUrl(c.url, 'picture source srcset', curBaseUrl);
            }
            if (mediaCls === 'always') {
              unconditionallyMatchedPictureSource = true;
              break;
            }
          }
        }
        if (unconditionallyMatchedPictureSource) {
          continue;
        }
        const urls = selectResponsiveImageUrls(
          hasAttr(el, 'srcset') ? getAttr(el, 'srcset') : null,
          hasAttr(el, 'src') ? getAttr(el, 'src') : null
        );
        for (const u of urls) {
          validateAttrUrl(u, 'img', curBaseUrl);
        }
      } else if (tag === 'video') {
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), 'video src', curBaseUrl);
        if (hasAttr(el, 'poster')) validateAttrUrl(getAttr(el, 'poster'), 'video poster', curBaseUrl);
      } else if (tag === 'audio' || tag === 'embed') {
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), `${tag} src`, curBaseUrl);
      } else if (tag === 'iframe') {
        if (!hasAttr(el, 'srcdoc') && hasAttr(el, 'src')) {
          validateAttrUrl(getAttr(el, 'src'), 'iframe src', curBaseUrl);
        }
      } else if (tag === 'object') {
        if (hasAttr(el, 'data')) validateAttrUrl(getAttr(el, 'data'), 'object data', curBaseUrl);
      } else if (tag === 'input' && trimAscii(getAttr(el, 'type')).toLowerCase() === 'image') {
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), 'input[type=image] src', curBaseUrl);
      }
    }
  }

  if (validExecutableEntryScripts === 0) {
    missing.push('dist/index.html (missing executable local JavaScript <script src> entry)');
  }
}

if (missing.length > 0) {
  const uniq = Array.from(new Set(missing));
  process.stderr.write(`[Meridian] Incomplete production build (${uniq.length} missing): ${uniq.slice(0, 6).join(', ')}\n`);
  process.exit(1);
}
NODE_EOF
}

run_clean_production_build() {
  echo "[Meridian] Cleaning dist/ and dist-electron/ and building production bundles..."
  rm -rf "$ROOT_DIR/dist" "$ROOT_DIR/dist-electron"
  npm run build
}

MODE="run"
FORCE_REBUILD=0
EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)
      MODE="check"
      shift
      ;;
    --rebuild)
      FORCE_REBUILD=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      EXTRA_ARGS+=("$@")
      break
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "[Meridian] Error: Node.js is required but was not found on PATH." >&2
  exit 1
fi

ELECTRON_BIN="$(resolve_electron_bin || true)"
if [[ -z "$ELECTRON_BIN" ]]; then
  echo "[Meridian] Error: Electron 40+ binary not found (checked MERIDIAN_ELECTRON_BIN, /usr/lib/electron40/electron, and node_modules/.bin/electron)." >&2
  exit 1
fi

if [[ "$FORCE_REBUILD" -eq 1 ]]; then
  run_clean_production_build
  verify_production_bundles
elif ! verify_production_bundles 2>/dev/null; then
  if [[ "$MODE" == "check" || ! -w "$ROOT_DIR" ]]; then
    verify_production_bundles
    exit 1
  fi
  run_clean_production_build
  verify_production_bundles
fi

if [[ "$MODE" == "check" ]]; then
  echo "[Meridian] Electron binary: $ELECTRON_BIN"
  echo "[Meridian] Node.js version: $(node --version)"
  echo "[Meridian] Production bundles: verified (renderer dist/ + Electron main/preload/worker dist-electron/)"

  if command -v pdftotext >/dev/null 2>&1; then
    echo "[Meridian] Optional poppler pdftotext: available ($(command -v pdftotext))"
  else
    echo "[Meridian] Optional poppler pdftotext: not found (paper digests will fall back to abstract-only until poppler is installed)"
  fi

  if command -v dbus-monitor >/dev/null 2>&1; then
    echo "[Meridian] Optional dbus-monitor: available ($(command -v dbus-monitor))"
  else
    echo "[Meridian] Optional dbus-monitor: not found (passive Desktop IM D-Bus bridge will stay disabled)"
  fi

  CHECK_TMP="$(resolve_writable_tmp_dir || true)"
  ALLOW_MEM="0"
  if [[ -z "$CHECK_TMP" ]]; then
    CHECK_TMP="/dev/shm"
    ALLOW_MEM="1"
  fi

  echo "[Meridian] Verifying Electron 40 built-in node:sqlite (WAL + FTS5, main & worker_threads)..."
  MERIDIAN_TMP_DIR="$CHECK_TMP" TMPDIR="$CHECK_TMP" MERIDIAN_ALLOW_MEMORY_FALLBACK="$ALLOW_MEM" \
    env -u NODE_OPTIONS ELECTRON_RUN_AS_NODE=1 "$ELECTRON_BIN" "$ROOT_DIR/scripts/verify-electron-sqlite.mjs"

  echo "[Meridian] Checking DeepSeek Harness (dsh) 0-tool runtime preflight..."
  MERIDIAN_TMP_DIR="$CHECK_TMP" TMPDIR="$CHECK_TMP" node --input-type=module -e '
    import { getDshRuntimeStatus } from "./dist-electron/core/dsh-runner.js";
    const status = await getDshRuntimeStatus({
      theme: "dark",
      dshProvider: "deepseek-account",
      dshModel: "deepseek-flash",
      imCloudAiConsent: false,
      whatsappSidecarEnabled: false,
      whatsappSidecarUrl: "http://127.0.0.1:18443",
      telegramPublicChannels: [],
    });
    console.log("DSH_PREFLIGHT_STATUS", JSON.stringify(status));
  '

  echo "MERIDIAN_PREFLIGHT_OK"
  exit 0
fi

unset ELECTRON_RUN_AS_NODE
unset NODE_OPTIONS
export MERIDIAN_ELECTRON_BIN="$ELECTRON_BIN"

exec node "$ROOT_DIR/scripts/run-electron.mjs" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
