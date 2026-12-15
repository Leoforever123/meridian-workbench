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

// 3. Parse dist/index.html with linkedom HTML5 DOM parser and Electron file:// URL resolution:
//    require >= 1 active executable local JS <script src> and verify all active local HTML5 subresources inside dist/
const { parseHTML } = await import('linkedom');
const distDir = path.resolve(rootDir, 'dist');
const indexHtmlPath = path.join(distDir, 'index.html');
if (fs.existsSync(indexHtmlPath)) {
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const { document } = parseHTML(html);

  const getAttrCI = (el, nameLower) => {
    for (const attr of el.attributes ?? []) {
      if (String(attr.name).toLowerCase() === nameLower) {
        return String(attr.value);
      }
    }
    return null;
  };
  const hasAttrCI = (el, nameLower) => getAttrCI(el, nameLower) !== null;

  let baseFileUrl = pathToFileURL(indexHtmlPath);
  for (const baseEl of document.querySelectorAll('base')) {
    if (baseEl.closest('template, noscript')) continue;
    const rawBaseHref = getAttrCI(baseEl, 'href');
    if (rawBaseHref !== null && rawBaseHref.trim().length > 0) {
      try {
        baseFileUrl = new URL(rawBaseHref.trim(), baseFileUrl);
      } catch {
        missing.push(`dist/index.html (invalid <base href>: ${rawBaseHref.trim()})`);
      }
      break;
    }
  }

  const resolveDistAsset = (rawUrl) => {
    if (typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.startsWith('#') || /^(?:https?:|data:|blob:|mailto:|javascript:)/i.test(trimmed)) {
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
      return null;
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

  // Parse HTML5 srcset candidate strings ("./a.png 1x, ./b.png 2x" or URLs containing commas before descriptors)
  const extractSrcsetUrls = (rawSrcset) => {
    if (typeof rawSrcset !== 'string') return [];
    const urls = [];
    let i = 0;
    const n = rawSrcset.length;
    while (i < n) {
      while (i < n && /[\s,]/.test(rawSrcset[i])) i += 1;
      if (i >= n) break;
      const start = i;
      while (i < n && !/\s/.test(rawSrcset[i])) {
        if (rawSrcset[i] === ',' && (i + 1 >= n || /\s/.test(rawSrcset[i + 1]))) {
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

  const executableScriptTypes = new Set([
    '',
    'module',
    'text/javascript',
    'application/javascript',
    'text/ecmascript',
    'application/ecmascript',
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
    'application/ecmascript',
    'application/x-ecmascript',
    'application/x-javascript',
  ]);

  let validExecutableEntryScripts = 0;
  for (const scriptEl of document.querySelectorAll('script')) {
    if (scriptEl.closest('template, noscript, svg')) continue;
    const rawType = (getAttrCI(scriptEl, 'type') ?? '').trim().toLowerCase();
    const isLegacyEventFor = hasAttrCI(scriptEl, 'for') && hasAttrCI(scriptEl, 'event');
    const isExecutableType =
      executableScriptTypes.has(rawType) &&
      !hasAttrCI(scriptEl, 'nomodule') &&
      !isLegacyEventFor;
    if (!isExecutableType) continue;
    if (!hasAttrCI(scriptEl, 'src')) continue;
    const rawSrc = getAttrCI(scriptEl, 'src');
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

  for (const el of document.querySelectorAll('*')) {
    if (el.closest('template, noscript')) continue;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'link') {
      if (hasAttrCI(el, 'href')) validateAttrUrl(getAttrCI(el, 'href'), 'link href');
      if (hasAttrCI(el, 'imagesrcset')) {
        for (const u of extractSrcsetUrls(getAttrCI(el, 'imagesrcset'))) {
          validateAttrUrl(u, 'link imagesrcset');
        }
      }
    } else if (tag === 'img' || tag === 'source') {
      if (hasAttrCI(el, 'src')) validateAttrUrl(getAttrCI(el, 'src'), `${tag} src`);
      if (hasAttrCI(el, 'srcset')) {
        for (const u of extractSrcsetUrls(getAttrCI(el, 'srcset'))) {
          validateAttrUrl(u, `${tag} srcset`);
        }
      }
    } else if (tag === 'video') {
      if (hasAttrCI(el, 'src')) validateAttrUrl(getAttrCI(el, 'src'), 'video src');
      if (hasAttrCI(el, 'poster')) validateAttrUrl(getAttrCI(el, 'poster'), 'video poster');
    } else if (tag === 'audio' || tag === 'track' || tag === 'embed' || tag === 'iframe') {
      if (hasAttrCI(el, 'src')) validateAttrUrl(getAttrCI(el, 'src'), `${tag} src`);
    } else if (tag === 'object') {
      if (hasAttrCI(el, 'data')) validateAttrUrl(getAttrCI(el, 'data'), 'object data');
    } else if (tag === 'input' && (getAttrCI(el, 'type') ?? '').trim().toLowerCase() === 'image') {
      if (hasAttrCI(el, 'src')) validateAttrUrl(getAttrCI(el, 'src'), 'input[type=image] src');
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
