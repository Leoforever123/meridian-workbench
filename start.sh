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

function checkNonEmptyFile(relPath) {
  const full = path.join(rootDir, relPath);
  try {
    const st = fs.statSync(full);
    if (!st.isFile() || st.size <= 0) {
      missing.push(relPath);
    }
  } catch {
    missing.push(relPath);
  }
}

// 1. Required explicit entrypoints (Electron main, preload, worker, DSH runner & 0-tool guard)
for (const req of [
  'dist/index.html',
  'dist-electron/electron/main.js',
  'dist-electron/electron/preload.cjs',
  'dist-electron/core/ledger-worker.js',
  'dist-electron/core/dsh-runner.js',
  'src/dsh-plugin/zero-tool-guard.mjs',
]) {
  checkNonEmptyFile(req);
}

// 2. Every TypeScript module in src/{electron,core,bridges,shared} must have its compiled output in dist-electron/
function walkTsSources(relDir) {
  const absDir = path.join(rootDir, relDir);
  if (!fs.existsSync(absDir)) return;
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    const childRel = path.posix.join(relDir, ent.name);
    if (ent.isDirectory()) {
      walkTsSources(childRel);
    } else if (ent.isFile() && !ent.name.endsWith('.d.ts')) {
      if (ent.name.endsWith('.cts')) {
        const outRel = childRel.replace(/^src\//, 'dist-electron/').replace(/\.cts$/, '.cjs');
        checkNonEmptyFile(outRel);
      } else if (ent.name.endsWith('.ts')) {
        const outRel = childRel.replace(/^src\//, 'dist-electron/').replace(/\.ts$/, '.js');
        checkNonEmptyFile(outRel);
      }
    }
  }
}
for (const sub of ['src/electron', 'src/core', 'src/bridges', 'src/shared']) {
  walkTsSources(sub);
}

// 3. Parse dist/index.html with parse5 (WHATWG HTML5 spec-compliant tokenizer/tree-builder, scriptingEnabled: true)
//    and Electron file:// URL + CSP base-uri resolution: require >= 1 active executable local JS <script src>
//    and verify all active local HTML5 subresources inside dist/
const parse5 = await import('parse5');
const { init: initEsmLexer, parse: parseEsmImports } = await import('es-module-lexer');
await initEsmLexer;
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
      // Foreign element (SVG / MathML): not a top-level <head> or HTML parent, but recurse to reach HTML integration points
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

  const getCurrentBaseUrl = () => establishedBaseUrl;

  // W3C Media Queries Level 4 screen classifier for Electron renderer: 'always' | 'never' | 'conditional'
  const classifySingleMediaQuery = (rawQ) => {
    const q = trimAscii(rawQ).toLowerCase().replace(/[\t\n\f\r ]+/g, ' ');
    if (q === '' || q === 'all' || q === 'only all' || q === 'screen' || q === 'only screen') {
      return 'always';
    }
    if (q === 'not all' || q === 'not screen') {
      return 'never';
    }
    if (q.startsWith('(') || q.startsWith('not (') || q.startsWith('only (')) {
      return 'conditional';
    }
    const m = /^(?:(not|only) )?([a-z][a-z0-9-]*)(?: and ([\s\S]+))?$/.exec(q);
    if (!m) {
      return 'never';
    }
    const modifier = m[1] ?? '';
    const mediaType = m[2];
    const hasConditions = Boolean(m[3]);
    const isScreenOrAll = mediaType === 'all' || mediaType === 'screen';
    if (!isScreenOrAll) {
      if (modifier === 'not') {
        return hasConditions ? 'conditional' : 'always';
      }
      return 'never';
    }
    return hasConditions ? 'conditional' : (modifier === 'not' ? 'never' : 'always');
  };

  const classifyMediaQueryList = (rawMediaAttr) => {
    if (rawMediaAttr === null || rawMediaAttr === undefined) return 'always';
    const trimmed = trimAscii(rawMediaAttr);
    if (trimmed === '') return 'always';
    const parts = [];
    let cur = '';
    let depth = 0;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === '(') depth += 1;
      else if (ch === ')' && depth > 0) depth -= 1;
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
      // Assumes cssText.slice(i, i + 4).toLowerCase() === 'url('
      i += 4;
      skipCommentsAndWs();
      let urlVal = '';
      if (i < n && (cssText[i] === '"' || cssText[i] === "'")) {
        urlVal = readQuotedString();
        skipCommentsAndWs();
        while (i < n && cssText[i] !== ')') i += 1;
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

    while (i < n) {
      if (cssText[i] === '/' && cssText[i + 1] === '*') {
        const endC = cssText.indexOf('*/', i + 2);
        i = endC >= 0 ? endC + 2 : n;
        continue;
      }
      if (cssText[i] === '"' || cssText[i] === "'") {
        readQuotedString();
        continue;
      }
      if (cssText[i] === '@') {
        const atMatch = /^@([a-zA-Z-]+)/.exec(cssText.slice(i));
        if (atMatch) {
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
            let rest = '';
            while (i < n && cssText[i] !== ';' && cssText[i] !== '{') {
              rest += cssText[i];
              i += 1;
            }
            if (i < n && cssText[i] === ';') i += 1;
            const importMedia = trimAscii(rest.replace(/\blayer(?:\([^)]*\))?|\bsupports\([^)]*\)/gi, ''));
            if (importUrl !== null && classifyMediaQueryList(importMedia) !== 'never') {
              const resolvedImp = validateAttrUrl(importUrl, 'css @import', cssBaseUrl);
              if (resolvedImp && /\.css$/i.test(resolvedImp.absTarget)) {
                verifyCssFileSubresources(resolvedImp.absTarget);
              }
            }
            continue;
          }
          if (atName === 'media') {
            let mediaHeader = '';
            while (i < n && cssText[i] !== '{' && cssText[i] !== ';') {
              mediaHeader += cssText[i];
              i += 1;
            }
            if (i < n && cssText[i] === '{') {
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
                if (cssText[i] === '{') braceDepth += 1;
                else if (cssText[i] === '}') braceDepth -= 1;
                i += 1;
              }
              const blockBody = cssText.slice(blockStart, Math.max(blockStart, i - 1));
              if (classifyMediaQueryList(mediaHeader) !== 'never') {
                scanCssTextSubresources(blockBody, cssBaseUrl);
              }
            }
            continue;
          }
        }
        continue;
      }
      if (
        (cssText[i] === 'u' || cssText[i] === 'U') &&
        cssText.slice(i, i + 4).toLowerCase() === 'url(' &&
        (i === 0 || !/[a-zA-Z0-9_-]/.test(cssText[i - 1]))
      ) {
        const uVal = readUrlCallArg();
        validateAttrUrl(uVal, 'css url()', cssBaseUrl);
        continue;
      }
      i += 1;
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

  // Recursively verify ES module import graph inside dist/ for executable JS entrypoints
  const visitedJsAbsPaths = new Set();
  const verifyJsModuleGraph = (jsAbsPath) => {
    if (visitedJsAbsPaths.has(jsAbsPath)) return;
    visitedJsAbsPaths.add(jsAbsPath);
    let jsSource;
    try {
      jsSource = fs.readFileSync(jsAbsPath, 'utf8');
    } catch {
      return;
    }
    let imports = [];
    try {
      [imports] = parseEsmImports(jsSource);
    } catch {
      return;
    }
    const jsBaseUrl = pathToFileURL(jsAbsPath);
    for (const imp of imports) {
      const spec = imp.n;
      if (!spec || (!spec.startsWith('./') && !spec.startsWith('../') && !spec.startsWith('/'))) {
        continue;
      }
      const resolvedChunk = validateAttrUrl(spec, 'esm import', jsBaseUrl);
      if (resolvedChunk && /\.(?:m?js)$/i.test(resolvedChunk.absTarget)) {
        verifyJsModuleGraph(resolvedChunk.absTarget);
      }
    }
  };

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
      if (classifyMediaQueryList(hasAttr(el, 'media') ? getAttr(el, 'media') : null) !== 'never') {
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
            for (const rawDir of policy.split(';')) {
              const parts = trimAscii(rawDir).split(/[\t\n\f\r ]+/).filter(Boolean);
              if (parts.length > 0 && parts[0].toLowerCase() === 'base-uri') {
                activeCspBaseUriDirectives.push(parts.slice(1).map((t) => t.toLowerCase()));
                break;
              }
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

      if (!hasAttr(el, 'src')) continue;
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
      checkNonEmptyFile(resolved.relPath);
      if (!/\.(?:m?js)$/i.test(resolved.absTarget)) {
        missing.push(`dist/index.html (non-JavaScript executable script src: ${resolved.relPath})`);
      } else {
        try {
          const st = fs.statSync(resolved.absTarget);
          if (st.isFile() && st.size > 0) {
            validExecutableEntryScripts += 1;
            if (scriptKind === 'module') {
              verifyJsModuleGraph(resolved.absTarget);
            }
          }
        } catch {
          // already recorded by checkNonEmptyFile
        }
      }
      continue;
    }

    if (tag === 'link') {
      if (el.__inMediaFallback) continue;
      const relTokens = trimAscii(getAttr(el, 'rel')).toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);
      if (!relTokens.some((t) => subresourceLinkRels.has(t))) continue;
      if (hasAttr(el, 'disabled') && relTokens.includes('stylesheet') && relTokens.every((t) => t === 'stylesheet' || t === 'alternate')) {
        continue;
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
        if (resolvedLink && relTokens.includes('stylesheet') && /\.css$/i.test(resolvedLink.absTarget)) {
          verifyCssFileSubresources(resolvedLink.absTarget);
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
