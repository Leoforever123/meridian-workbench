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

  // Traverse active HTML-namespace document tree (parse5 keeps <template> content in node.content, not childNodes,
  // and parses iframe/noembed/noframes/noscript/style/xmp/textarea/title/plaintext as rawtext/RCDATA text nodes)
  const htmlElements = [];
  const walkDom = (node, parentEl, inHead, inMediaFallback) => {
    const isHtmlEl = Boolean(node && node.tagName && node.namespaceURI === HTML_NS);
    let nextInHead = inHead;
    let nextInFallback = inMediaFallback;
    if (isHtmlEl) {
      node.__parentHtmlEl = parentEl;
      node.__inHead = inHead || node.tagName === 'head';
      node.__inMediaFallback = inMediaFallback;
      htmlElements.push(node);
      if (node.tagName === 'head') nextInHead = true;
      if (node.tagName === 'video' || node.tagName === 'audio' || node.tagName === 'canvas') {
        nextInFallback = true;
      }
      // Do not descend into foreign namespaces; only descend into HTML elements
      for (const child of node.childNodes ?? []) {
        walkDom(child, node, nextInHead, nextInFallback);
      }
      return;
    }
    if (node && !node.tagName) {
      for (const child of node.childNodes ?? []) {
        walkDom(child, parentEl, nextInHead, nextInFallback);
      }
    }
  };
  walkDom(doc, null, false, false);

  // Extract active <meta http-equiv="Content-Security-Policy" content="..."> policies inside <head>
  const cspBaseUriDirectives = [];
  for (const el of htmlElements) {
    if (el.tagName !== 'meta' || !el.__inHead) continue;
    const httpEquiv = trimAscii(getAttr(el, 'http-equiv')).toLowerCase();
    if (httpEquiv !== 'content-security-policy') continue;
    const content = getAttr(el, 'content');
    if (content === null) continue;
    for (const policy of content.split(',')) {
      for (const rawDir of policy.split(';')) {
        const parts = trimAscii(rawDir).split(/[\t\n\f\r ]+/).filter(Boolean);
        if (parts.length > 0 && parts[0].toLowerCase() === 'base-uri') {
          cspBaseUriDirectives.push(parts.slice(1).map((t) => t.toLowerCase()));
          break; // CSP3: first base-uri directive per policy wins
        }
      }
    }
  }

  const isBaseUrlAllowedByCsp = (candidateUrl) => {
    for (const tokens of cspBaseUriDirectives) {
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

  // WHATWG HTML5 §2.5.2 Document base URL: first <base href> in tree order, subject to CSP base-uri
  const fallbackBaseUrl = pathToFileURL(indexHtmlPath);
  let baseFileUrl = fallbackBaseUrl;
  for (const el of htmlElements) {
    if (el.tagName !== 'base') continue;
    if (!hasAttr(el, 'href')) continue;
    const rawBaseHref = trimAscii(getAttr(el, 'href'));
    try {
      const parsedBase = new URL(rawBaseHref, fallbackBaseUrl);
      if (isBaseUrlAllowedByCsp(parsedBase)) {
        baseFileUrl = parsedBase;
      }
    } catch {
      // Invalid <base href> falls back to document fallbackBaseUrl per WHATWG HTML5 §2.5.2
    }
    break;
  }

  const resolveDistAsset = (rawUrl) => {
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
      parsedUrl = new URL(trimmed, baseFileUrl);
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

  const extractSrcsetUrls = (rawSrcset) => {
    if (typeof rawSrcset !== 'string') return [];
    const urls = [];
    let i = 0;
    const n = rawSrcset.length;
    while (i < n) {
      while (i < n && /[\t\n\f\r ,]/.test(rawSrcset[i])) i += 1;
      if (i >= n) break;
      const start = i;
      while (i < n && !/[\t\n\f\r ]/.test(rawSrcset[i])) {
        if (rawSrcset[i] === ',' && (i + 1 >= n || /[\t\n\f\r ]/.test(rawSrcset[i + 1]))) {
          break;
        }
        i += 1;
      }
      const urlToken = rawSrcset.slice(start, i).replace(/,+$/, '');
      if (urlToken) urls.push(urlToken);
      let parenDepth = 0;
      while (i < n) {
        const ch = rawSrcset[i];
        if (ch === '(') parenDepth += 1;
        else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
        else if (ch === ',' && parenDepth === 0) {
          i += 1;
          break;
        }
        i += 1;
      }
    }
    return urls;
  };

  const validateAttrUrl = (rawVal, label) => {
    const resolved = resolveDistAsset(rawVal);
    if (!resolved) return;
    if ('invalid' in resolved) {
      missing.push(`dist/index.html (invalid ${label}: ${resolved.invalid})`);
      return;
    }
    checkNonEmptyFile(resolved.relPath);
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

  // WHATWG HTML5 §4.12.1.1 Prepare a script
  let validExecutableEntryScripts = 0;
  for (const scriptEl of htmlElements) {
    if (scriptEl.tagName !== 'script') continue;
    const hasType = hasAttr(scriptEl, 'type');
    const typeVal = getAttr(scriptEl, 'type');
    const hasLang = hasAttr(scriptEl, 'language');
    const langVal = getAttr(scriptEl, 'language');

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

    if (scriptKind === 'classic' && hasAttr(scriptEl, 'nomodule')) {
      continue;
    }
    if (scriptKind === 'classic' && hasAttr(scriptEl, 'event') && hasAttr(scriptEl, 'for')) {
      const forVal = trimAscii(getAttr(scriptEl, 'for')).toLowerCase();
      const evVal = trimAscii(getAttr(scriptEl, 'event')).toLowerCase();
      if (forVal !== 'window' || (evVal !== 'onload' && evVal !== 'onload()')) {
        continue;
      }
    }

    if (!hasAttr(scriptEl, 'src')) continue;
    const rawSrc = getAttr(scriptEl, 'src');
    if (trimAscii(rawSrc).length === 0) {
      missing.push('dist/index.html (empty executable script src)');
      continue;
    }
    const resolved = resolveDistAsset(rawSrc);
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
        }
      } catch {
        // already recorded by checkNonEmptyFile
      }
    }
  }

  if (validExecutableEntryScripts === 0) {
    missing.push('dist/index.html (missing executable local JavaScript <script src> entry)');
  }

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

  for (const el of htmlElements) {
    const tag = el.tagName;
    if (tag === 'link') {
      const relTokens = trimAscii(getAttr(el, 'rel')).toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);
      if (!relTokens.some((t) => subresourceLinkRels.has(t))) continue;
      if (hasAttr(el, 'disabled') && relTokens.includes('stylesheet') && relTokens.every((t) => t === 'stylesheet' || t === 'alternate')) {
        continue;
      }
      const isImagePreloadWithSrcset =
        relTokens.includes('preload') &&
        trimAscii(getAttr(el, 'as')).toLowerCase() === 'image' &&
        hasAttr(el, 'imagesrcset') &&
        extractSrcsetUrls(getAttr(el, 'imagesrcset')).length > 0;
      if (isImagePreloadWithSrcset) {
        for (const u of extractSrcsetUrls(getAttr(el, 'imagesrcset'))) {
          validateAttrUrl(u, 'link imagesrcset');
        }
      } else if (hasAttr(el, 'href')) {
        validateAttrUrl(getAttr(el, 'href'), 'link href');
      }
    } else if (tag === 'source') {
      const parentTag = el.__parentHtmlEl?.tagName ?? '';
      if (parentTag === 'picture') {
        if (hasAttr(el, 'srcset')) {
          for (const u of extractSrcsetUrls(getAttr(el, 'srcset'))) {
            validateAttrUrl(u, 'picture source srcset');
          }
        }
      } else if ((parentTag === 'video' || parentTag === 'audio') && !hasAttr(el.__parentHtmlEl, 'src')) {
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), `${parentTag} source src`);
      }
    } else if (tag === 'track') {
      const parentTag = el.__parentHtmlEl?.tagName ?? '';
      if (parentTag === 'video' || parentTag === 'audio') {
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), 'track src');
      }
    } else {
      if (el.__inMediaFallback) continue;
      if (tag === 'img') {
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), 'img src');
        if (hasAttr(el, 'srcset')) {
          for (const u of extractSrcsetUrls(getAttr(el, 'srcset'))) {
            validateAttrUrl(u, 'img srcset');
          }
        }
      } else if (tag === 'video') {
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), 'video src');
        if (hasAttr(el, 'poster')) validateAttrUrl(getAttr(el, 'poster'), 'video poster');
      } else if (tag === 'audio' || tag === 'embed') {
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), `${tag} src`);
      } else if (tag === 'iframe') {
        if (!hasAttr(el, 'srcdoc') && hasAttr(el, 'src')) {
          validateAttrUrl(getAttr(el, 'src'), 'iframe src');
        }
      } else if (tag === 'object') {
        if (hasAttr(el, 'data')) validateAttrUrl(getAttr(el, 'data'), 'object data');
      } else if (tag === 'input' && trimAscii(getAttr(el, 'type')).toLowerCase() === 'image') {
        if (hasAttr(el, 'src')) validateAttrUrl(getAttr(el, 'src'), 'input[type=image] src');
      }
    }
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
