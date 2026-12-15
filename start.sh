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

const vm = await import('node:vm');
const crypto = await import('node:crypto');
const acorn = await import('acorn');
const csstree = await import('css-tree');
const parse5 = await import('parse5');

const jsAnalysisCache = (globalThis.__meridianJsAnalysisCache ??= new Map());

function collectPatternBoundNames(pat, outSet) {
  if (!pat || typeof pat !== 'object') return;
  if (pat.type === 'Identifier' && typeof pat.name === 'string') {
    outSet.add(pat.name);
  } else if (pat.type === 'ObjectPattern') {
    for (const prop of pat.properties ?? []) {
      if (prop.type === 'RestElement') collectPatternBoundNames(prop.argument, outSet);
      else collectPatternBoundNames(prop.value, outSet);
    }
  } else if (pat.type === 'ArrayPattern') {
    for (const elem of pat.elements ?? []) {
      if (elem) collectPatternBoundNames(elem, outSet);
    }
  } else if (pat.type === 'RestElement') {
    collectPatternBoundNames(pat.argument, outSet);
  } else if (pat.type === 'AssignmentPattern') {
    collectPatternBoundNames(pat.left, outSet);
  }
}

function getModuleExportIdentOrValue(idOrLit) {
  if (!idOrLit || typeof idOrLit !== 'object') return null;
  if (idOrLit.type === 'Identifier' && typeof idOrLit.name === 'string') return idOrLit.name;
  if (idOrLit.type === 'Literal' && typeof idOrLit.value === 'string') return idOrLit.value;
  return null;
}

function extractStaticStringArg(argNode) {
  if (!argNode || typeof argNode !== 'object') return null;
  if (argNode.type === 'Literal' && typeof argNode.value === 'string') {
    return argNode.value;
  }
  if (
    argNode.type === 'TemplateLiteral' &&
    argNode.expressions.length === 0 &&
    argNode.quasis.length === 1 &&
    typeof argNode.quasis[0].value?.cooked === 'string'
  ) {
    return argNode.quasis[0].value.cooked;
  }
  return null;
}

function extractModuleMetadataFromAcornAst(ast, mode /* 'module' | 'classic' | 'cjs' */) {
  const isModule = mode === 'module';
  const isCjs = mode === 'cjs';
  const specs = [];
  const directExports = new Set();
  const reExportMap = new Map();
  const starExports = [];
  const requiredImports = [];

  if (isModule) {
    for (const stmt of ast.body ?? []) {
      if (!stmt || typeof stmt !== 'object') continue;
      if (stmt.type === 'ImportDeclaration' && stmt.source && typeof stmt.source.value === 'string') {
        const spec = stmt.source.value;
        specs.push(spec);
        for (const sp of stmt.specifiers ?? []) {
          if (sp.type === 'ImportDefaultSpecifier') {
            requiredImports.push({ spec, importedName: 'default' });
          } else if (sp.type === 'ImportSpecifier') {
            const impName = getModuleExportIdentOrValue(sp.imported);
            if (impName !== null) requiredImports.push({ spec, importedName: impName });
          }
        }
      } else if (stmt.type === 'ExportDefaultDeclaration') {
        directExports.add('default');
      } else if (stmt.type === 'ExportNamedDeclaration') {
        if (stmt.source && typeof stmt.source.value === 'string') {
          const spec = stmt.source.value;
          specs.push(spec);
          for (const sp of stmt.specifiers ?? []) {
            if (sp.type === 'ExportSpecifier') {
              const impName = getModuleExportIdentOrValue(sp.local);
              const expName = getModuleExportIdentOrValue(sp.exported);
              if (impName !== null && expName !== null) {
                reExportMap.set(expName, { spec, importedName: impName });
                requiredImports.push({ spec, importedName: impName });
              }
            }
          }
        } else {
          for (const sp of stmt.specifiers ?? []) {
            if (sp.type === 'ExportSpecifier') {
              const expName = getModuleExportIdentOrValue(sp.exported);
              if (expName !== null) directExports.add(expName);
            }
          }
          const decl = stmt.declaration;
          if (decl) {
            if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id?.name) {
              directExports.add(decl.id.name);
            } else if (decl.type === 'VariableDeclaration') {
              for (const d of decl.declarations ?? []) {
                collectPatternBoundNames(d.id, directExports);
              }
            }
          }
        }
      } else if (stmt.type === 'ExportAllDeclaration' && stmt.source && typeof stmt.source.value === 'string') {
        const spec = stmt.source.value;
        specs.push(spec);
        if (stmt.exported) {
          const expName = getModuleExportIdentOrValue(stmt.exported);
          if (expName !== null) directExports.add(expName);
        } else {
          starExports.push(spec);
        }
      }
    }
  }

  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.type === 'ImportExpression' && node.source) {
      const lit = extractStaticStringArg(node.source);
      if (lit !== null) specs.push(lit);
    } else if (isCjs && node.type === 'CallExpression' && Array.isArray(node.arguments) && node.arguments.length >= 1) {
      const callee = node.callee;
      const isRequireCall =
        (callee?.type === 'Identifier' && callee.name === 'require') ||
        (callee?.type === 'MemberExpression' &&
          !callee.computed &&
          callee.object?.type === 'Identifier' &&
          callee.object.name === 'require' &&
          callee.property?.type === 'Identifier' &&
          callee.property.name === 'resolve');
      if (isRequireCall) {
        const lit = extractStaticStringArg(node.arguments[0]);
        if (lit !== null) specs.push(lit);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (let i = val.length - 1; i >= 0; i -= 1) {
          if (val[i] && typeof val[i].type === 'string') stack.push(val[i]);
        }
      } else if (val && typeof val.type === 'string') {
        stack.push(val);
      }
    }
  }

  return { specs, directExports, reExportMap, starExports, requiredImports };
}

function analyzeJsSource(jsSource, mode /* 'module' | 'classic' | 'cjs' */) {
  const cacheKey = `${mode}:${jsSource}`;
  const cached = jsAnalysisCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let valid = false;
  let meta = {
    specs: [],
    directExports: new Set(),
    reExportMap: new Map(),
    starExports: [],
    requiredImports: [],
  };
  try {
    if (mode === 'cjs') {
      const cjsBody = jsSource.startsWith('#!') ? jsSource.replace(/^#![^\r\n]*/, '') : jsSource;
      const wrappedCjs = `(function (exports, require, module, __filename, __dirname) {${cjsBody}\n})`;
      const ast = acorn.parse(wrappedCjs, {
        ecmaVersion: 'latest',
        sourceType: 'script',
      });
      vm.compileFunction(cjsBody, ['exports', 'require', 'module', '__filename', '__dirname']);
      meta = extractModuleMetadataFromAcornAst(ast, 'cjs');
    } else {
      const ast = acorn.parse(jsSource, {
        ecmaVersion: 'latest',
        sourceType: mode === 'module' ? 'module' : 'script',
        allowHashBang: true,
      });
      if (mode === 'classic') {
        new vm.Script(jsSource);
      } else if (typeof vm.SourceTextModule === 'function') {
        new vm.SourceTextModule(jsSource);
      }
      meta = extractModuleMetadataFromAcornAst(ast, mode);
    }
    valid = true;
  } catch {
    valid = false;
    const fallbackRe = /(?:^|[^.\w$])(?:import|from|require(?:\s*\.\s*resolve)?)\s*\(?\s*(['"])([^'"]+)\1/g;
    let m;
    while ((m = fallbackRe.exec(jsSource)) !== null) {
      meta.specs.push(m[2]);
    }
  }

  const res = { valid, ...meta };
  if (jsAnalysisCache.size > 512) jsAnalysisCache.clear();
  jsAnalysisCache.set(cacheKey, res);
  return res;
}

// ECMA-262 §16.2.1.6.3 ResolveExport static module graph export resolver
function resolveEsmExportInGraph(absModulePath, exportName, parsedModulesMap, resolveLocalSpecFn, resolveSet = new Set()) {
  const visitKey = `${absModulePath}::${exportName}`;
  if (resolveSet.has(visitKey)) return { status: 'circular' };
  resolveSet.add(visitKey);

  const modInfo = parsedModulesMap.get(absModulePath);
  if (!modInfo || !modInfo.valid) return { status: 'opaque' };
  if (modInfo.directExports.has(exportName)) {
    return { status: 'found', binding: `${absModulePath}::${exportName}` };
  }
  if (modInfo.reExportMap.has(exportName)) {
    const { spec, importedName } = modInfo.reExportMap.get(exportName);
    const target = resolveLocalSpecFn(absModulePath, spec);
    if (target.kind === 'opaque') return { status: 'opaque' };
    return resolveEsmExportInGraph(target.absPath, importedName, parsedModulesMap, resolveLocalSpecFn, resolveSet);
  }
  if (exportName === 'default') {
    return { status: 'not_found' };
  }
  let starBinding = null;
  let sawOpaqueStar = false;
  for (const starSpec of modInfo.starExports) {
    const target = resolveLocalSpecFn(absModulePath, starSpec);
    if (target.kind === 'opaque') {
      sawOpaqueStar = true;
      continue;
    }
    const r = resolveEsmExportInGraph(
      target.absPath,
      exportName,
      parsedModulesMap,
      resolveLocalSpecFn,
      new Set(resolveSet)
    );
    if (r.status === 'ambiguous') return r;
    if (r.status === 'opaque') {
      sawOpaqueStar = true;
      continue;
    }
    if (r.status === 'found') {
      if (starBinding !== null && starBinding !== r.binding) {
        return { status: 'ambiguous' };
      }
      starBinding = r.binding;
    }
  }
  if (starBinding !== null) return { status: 'found', binding: starBinding };
  if (sawOpaqueStar) return { status: 'opaque' };
  return { status: 'not_found' };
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

const distElectronDir = path.resolve(rootDir, 'dist-electron');
const visitedBackendJsPaths = new Map();
const parsedBackendEsmModules = new Map();
const pendingBackendEsmLinkChecks = [];

function resolveBackendTargetPath(baseAbsFile, spec, isCjsCaller) {
  if (!spec || !/^(?:\.\.?\/|file:)/i.test(spec)) return null;
  let targetAbs;
  try {
    const u = new URL(spec, pathToFileURL(baseAbsFile));
    if (u.protocol !== 'file:') return null;
    targetAbs = path.resolve(fileURLToPath(u));
  } catch {
    return null;
  }
  if (!targetAbs.startsWith(distElectronDir + path.sep)) return null;
  if (isCjsCaller && !fs.existsSync(targetAbs) && !/\.[a-z0-9]+$/i.test(path.basename(targetAbs))) {
    for (const cand of [
      `${targetAbs}.js`,
      `${targetAbs}.cjs`,
      `${targetAbs}.json`,
      path.join(targetAbs, 'index.js'),
      path.join(targetAbs, 'index.cjs'),
      path.join(targetAbs, 'index.json'),
    ]) {
      if (fs.existsSync(cand)) return cand;
    }
  }
  return targetAbs;
}

function resolveBackendEsmSpecForLink(fromAbsFile, spec) {
  const targetAbs = resolveBackendTargetPath(fromAbsFile, spec, false);
  if (!targetAbs || !/\.(?:m?js)$/i.test(targetAbs)) return { kind: 'opaque' };
  const info = parsedBackendEsmModules.get(targetAbs);
  if (!info || !info.valid) return { kind: 'opaque' };
  return { kind: 'esm', absPath: targetAbs };
}

function checkVerifiedJsFile(relPath, mode /* 'module' | 'classic' | 'cjs' */) {
  if (!checkNonEmptyFile(relPath)) return false;
  const full = path.resolve(rootDir, relPath);
  const visitKey = `${mode}:${full}`;
  if (visitedBackendJsPaths.has(visitKey)) return visitedBackendJsPaths.get(visitKey);
  visitedBackendJsPaths.set(visitKey, true);

  let src;
  try {
    src = fs.readFileSync(full, 'utf8');
  } catch {
    missing.push(relPath);
    visitedBackendJsPaths.set(visitKey, false);
    return false;
  }
  const analysis = analyzeJsSource(src, mode);
  const { valid, specs, requiredImports } = analysis;
  if (!valid) {
    missing.push(`${relPath} (JavaScript syntax error)`);
    visitedBackendJsPaths.set(visitKey, false);
  }
  if (mode === 'module' && full.startsWith(distElectronDir + path.sep)) {
    parsedBackendEsmModules.set(full, analysis);
  }
  if (full.startsWith(distElectronDir + path.sep)) {
    for (const spec of specs) {
      const targetAbs = resolveBackendTargetPath(full, spec, mode === 'cjs');
      if (!targetAbs) continue;
      const targetRel = path.relative(rootDir, targetAbs).split(path.sep).join('/');
      if (/\.cjs$/i.test(targetAbs)) {
        checkVerifiedJsFile(targetRel, 'cjs');
      } else if (/\.(?:m?js)$/i.test(targetAbs)) {
        checkVerifiedJsFile(targetRel, 'module');
      } else {
        checkNonEmptyFile(targetRel);
      }
    }
    if (mode === 'module' && valid) {
      pendingBackendEsmLinkChecks.push({ relPath, full, requiredImports });
    }
  }
  return valid;
}

// 1. Required explicit entrypoints (Electron main, preload, worker, DSH runner & 0-tool guard)
checkNonEmptyFile('dist/index.html');
checkVerifiedJsFile('dist-electron/electron/main.js', 'module');
checkVerifiedJsFile('dist-electron/electron/preload.cjs', 'cjs');
checkVerifiedJsFile('dist-electron/core/ledger-worker.js', 'module');
checkVerifiedJsFile('dist-electron/core/dsh-runner.js', 'module');
checkVerifiedJsFile('src/dsh-plugin/zero-tool-guard.mjs', 'module');

// 2. Every TypeScript module in src/{electron,core,bridges,shared} must have its valid compiled JS/MJS/CJS output in dist-electron/
function walkTsSources(relDir) {
  const absDir = path.resolve(rootDir, relDir);
  if (!fs.existsSync(absDir)) return;
  for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
    const childRel = path.posix.join(relDir, ent.name);
    if (ent.isDirectory()) {
      walkTsSources(childRel);
    } else if (
      ent.isFile() &&
      !ent.name.endsWith('.d.ts') &&
      !ent.name.endsWith('.d.mts') &&
      !ent.name.endsWith('.d.cts')
    ) {
      if (ent.name.endsWith('.cts')) {
        const outRel = childRel.replace(/^src\//, 'dist-electron/').replace(/\.cts$/, '.cjs');
        checkVerifiedJsFile(outRel, 'cjs');
      } else if (ent.name.endsWith('.mts')) {
        const outRel = childRel.replace(/^src\//, 'dist-electron/').replace(/\.mts$/, '.mjs');
        checkVerifiedJsFile(outRel, 'module');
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
for (const { relPath, full, requiredImports } of pendingBackendEsmLinkChecks) {
  for (const req of requiredImports) {
    const target = resolveBackendEsmSpecForLink(full, req.spec);
    if (target.kind === 'esm') {
      const linkRes = resolveEsmExportInGraph(
        target.absPath,
        req.importedName,
        parsedBackendEsmModules,
        resolveBackendEsmSpecForLink
      );
      if (linkRes.status === 'not_found' || linkRes.status === 'ambiguous' || linkRes.status === 'circular') {
        missing.push(`${relPath} (ESM link error: '${req.spec}' does not provide export '${req.importedName}')`);
      }
    }
  }
}

// 3. Parse dist/index.html with parse5 (WHATWG HTML5 spec-compliant tokenizer/tree-builder, scriptingEnabled: true)
//    and Electron file:// URL + CSP resolution: require >= 1 active executable local JS entry
//    and verify all active local HTML5, CSS, classic script, and ES module subresources inside dist/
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

  // W3C CSS Syntax Level 3 §4.3.7 escape decoding helpers
  const decodeCssHexCodePoint = (cp) =>
    cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)
      ? '\ufffd'
      : String.fromCodePoint(cp);

  const unescapeCssIdent = (raw) => {
    const s = String(raw ?? '');
    if (!s.includes('\\')) return s;
    let out = '';
    let i = 0;
    const n = s.length;
    while (i < n) {
      if (s[i] !== '\\') {
        out += s[i];
        i += 1;
        continue;
      }
      if (i + 1 >= n) {
        out += '\ufffd';
        break;
      }
      const next = s[i + 1];
      if (next === '\n' || next === '\r' || next === '\f') {
        out += s[i];
        i += 1;
        continue;
      }
      const hexMatch = /^[0-9a-fA-F]{1,6}/.exec(s.slice(i + 1, i + 7));
      if (hexMatch) {
        const cp = parseInt(hexMatch[0], 16);
        out += decodeCssHexCodePoint(cp);
        i += 1 + hexMatch[0].length;
        if (s[i] === '\r' && s[i + 1] === '\n') i += 2;
        else if (i < n && /[\t\n\f\r ]/.test(s[i])) i += 1;
        continue;
      }
      out += next;
      i += 2;
    }
    return out;
  };

  const unescapeCssOutsideStrings = (raw, preservePunctEscapes = false) => {
    const s = String(raw ?? '');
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
      if (c === '\\') {
        if (idx + 1 >= len) {
          out += '\ufffd';
          break;
        }
        const next = s[idx + 1];
        if (next === '\n' || next === '\r' || next === '\f') {
          out += c;
          idx += 1;
          continue;
        }
        const hexMatch = /^[0-9a-fA-F]{1,6}/.exec(s.slice(idx + 1, idx + 7));
        if (hexMatch) {
          const decoded = decodeCssHexCodePoint(parseInt(hexMatch[0], 16));
          if (preservePunctEscapes && !/[a-zA-Z0-9_\u0080-\u{10ffff}-]/u.test(decoded)) {
            out += '\\' + decoded;
          } else {
            out += decoded;
          }
          idx += 1 + hexMatch[0].length;
          if (s[idx] === '\r' && s[idx + 1] === '\n') idx += 2;
          else if (idx < len && /[\t\n\f\r ]/.test(s[idx])) idx += 1;
          continue;
        }
        if (preservePunctEscapes && !/[a-zA-Z0-9_-]/.test(next)) {
          out += '\\' + next;
        } else {
          out += next;
        }
        idx += 2;
        continue;
      }
      out += c;
      idx += 1;
    }
    return out;
  };

  // W3C Media Queries Level 4 + Chromium 144 media feature & condition validator
  const RESERVED_MEDIA_TYPES = new Set(['only', 'not', 'and', 'or', 'layer']);
  const MEDIA_FEATURE_KINDS = new Map([
    ['width', 'length'],
    ['height', 'length'],
    ['device-width', 'length'],
    ['device-height', 'length'],
    ['aspect-ratio', 'ratio'],
    ['device-aspect-ratio', 'ratio'],
    ['resolution', 'resolution'],
    ['device-pixel-ratio', 'number'],
    ['-webkit-device-pixel-ratio', 'number'],
    ['color', 'integer'],
    ['color-index', 'integer'],
    ['monochrome', 'integer'],
    ['horizontal-viewport-segments', 'integer'],
    ['vertical-viewport-segments', 'integer'],
    ['grid', new Set(['0', '1'])],
    ['-webkit-transform-3d', new Set(['0', '1'])],
    ['transform-3d', new Set(['0', '1'])],
    ['orientation', new Set(['portrait', 'landscape'])],
    ['scan', new Set(['interlace', 'progressive'])],
    ['update', new Set(['none', 'slow', 'fast'])],
    ['overflow-block', new Set(['none', 'scroll', 'optional-paged', 'paged'])],
    ['overflow-inline', new Set(['none', 'scroll'])],
    ['color-gamut', new Set(['srgb', 'p3', 'rec2020'])],
    ['dynamic-range', new Set(['standard', 'high'])],
    ['video-dynamic-range', new Set(['standard', 'high'])],
    ['pointer', new Set(['none', 'coarse', 'fine'])],
    ['any-pointer', new Set(['none', 'coarse', 'fine'])],
    ['hover', new Set(['none', 'hover'])],
    ['any-hover', new Set(['none', 'hover'])],
    ['prefers-color-scheme', new Set(['light', 'dark'])],
    ['prefers-contrast', new Set(['no-preference', 'more', 'less', 'custom'])],
    ['prefers-reduced-motion', new Set(['no-preference', 'reduce'])],
    ['prefers-reduced-transparency', new Set(['no-preference', 'reduce'])],
    ['prefers-reduced-data', new Set(['no-preference', 'reduce'])],
    ['forced-colors', new Set(['none', 'active'])],
    ['inverted-colors', new Set(['none', 'inverted'])],
    ['scripting', new Set(['none', 'initial-only', 'enabled'])],
    ['display-mode', new Set(['fullscreen', 'standalone', 'minimal-ui', 'browser', 'window-controls-overlay', 'picture-in-picture'])],
    ['nav-controls', new Set(['none', 'back'])],
  ]);

  const isValidFeatureOperand = (kind, valNode, querySource) => {
    if (!valNode || typeof valNode !== 'object') return false;
    const opText = valNode.loc
      ? trimAscii(querySource.slice(valNode.loc.start.offset, valNode.loc.end.offset))
      : '';
    if (kind === 'length') {
      return opText.length > 0 && csstree.lexer.matchType('length', opText).error === null;
    }
    if (kind === 'resolution') {
      if (valNode.type === 'Dimension' && Number(valNode.value) < 0) return false;
      return opText.length > 0 && csstree.lexer.matchType('resolution', opText).error === null;
    }
    if (kind === 'number') {
      if (valNode.type === 'Number' && Number(valNode.value) < 0) return false;
      return opText.length > 0 && csstree.lexer.matchType('number', opText).error === null;
    }
    if (kind === 'integer') {
      if (valNode.type === 'Number' && Number(valNode.value) < 0) return false;
      return opText.length > 0 && csstree.lexer.matchType('integer', opText).error === null;
    }
    if (kind === 'ratio') {
      return opText.length > 0 && csstree.lexer.matchType('ratio', opText).error === null;
    }
    if (kind instanceof Set) {
      if (valNode.type === 'Identifier') return kind.has(unescapeCssIdent(valNode.name).toLowerCase());
      if (valNode.type === 'Number') return kind.has(String(valNode.value));
    }
    return false;
  };

  const validateMediaConditionAst = (node, allowOr, querySource) => {
    if (!node || typeof node !== 'object') return false;
    if (node.type === 'Raw') return false;
    if (node.type === 'GeneralEnclosed') {
      // css-tree parses single-'=' range syntax like (width = 1280px) as GeneralEnclosed
      if (
        node.function === null &&
        Array.isArray(node.children) &&
        node.children.length === 1 &&
        node.children[0]?.type === 'Raw' &&
        typeof node.children[0].value === 'string' &&
        node.children[0].value.includes('=') &&
        !/[<>]/.test(node.children[0].value)
      ) {
        const eqParts = node.children[0].value.split('=');
        if (eqParts.length === 2 && trimAscii(eqParts[0]) && trimAscii(eqParts[1])) {
          const synth = `(${trimAscii(eqParts[0])} <= ${trimAscii(eqParts[1])})`;
          try {
            const synthAst = csstree.toPlainObject(csstree.parse(synth, { context: 'mediaQuery', positions: true }));
            const synthChild = synthAst?.condition?.children?.[0];
            if (synthChild?.type === 'FeatureRange') {
              return validateMediaConditionAst(synthChild, false, synth);
            }
          } catch {
            return false;
          }
        }
      }
      return false;
    }
    if (node.type === 'Condition') {
      const ch = node.children ?? [];
      if (ch.length === 2 && ch[0]?.type === 'Identifier' && unescapeCssIdent(ch[0].name).toLowerCase() === 'not') {
        return validateMediaConditionAst(ch[1], true, querySource);
      }
      if (ch.length < 1 || ch.length % 2 !== 1) return false;
      let joinOp = null;
      for (let idx = 0; idx < ch.length; idx += 1) {
        if (idx % 2 === 0) {
          if (!validateMediaConditionAst(ch[idx], true, querySource)) return false;
        } else {
          if (ch[idx]?.type !== 'Identifier') return false;
          const op = unescapeCssIdent(ch[idx].name).toLowerCase();
          if (op !== 'and' && op !== 'or') return false;
          if (op === 'or' && !allowOr) return false;
          if (joinOp !== null && joinOp !== op) return false;
          joinOp = op;
        }
      }
      return true;
    }
    if (node.type === 'Feature') {
      const rawName = unescapeCssIdent(node.name).toLowerCase();
      if (node.value === null) {
        if (/^(?:-webkit-)?(?:min|max)-/.test(rawName)) return false;
        return MEDIA_FEATURE_KINDS.has(rawName);
      }
      let baseName = rawName;
      let hadMinMax = false;
      if (baseName.startsWith('-webkit-min-') || baseName.startsWith('-webkit-max-')) {
        baseName = '-webkit-' + baseName.slice(12);
        hadMinMax = true;
      } else if (baseName.startsWith('min-') || baseName.startsWith('max-')) {
        baseName = baseName.slice(4);
        hadMinMax = true;
      }
      const kind = MEDIA_FEATURE_KINDS.get(baseName);
      if (!kind) return false;
      if (hadMinMax && kind instanceof Set) return false;
      return isValidFeatureOperand(kind, node.value, querySource);
    }
    if (node.type === 'FeatureRange') {
      if (node.right === null) {
        // 2-term range: <mf-name> op <mf-value> OR <mf-value> op <mf-name>
        const leftIsId = node.left?.type === 'Identifier';
        const midIsId = node.middle?.type === 'Identifier';
        if (leftIsId === midIsId) return false;
        const idNode = leftIsId ? node.left : node.middle;
        const valNode = leftIsId ? node.middle : node.left;
        const featName = unescapeCssIdent(idNode.name).toLowerCase();
        const kind = MEDIA_FEATURE_KINDS.get(featName);
        if (!kind || kind instanceof Set) return false;
        return isValidFeatureOperand(kind, valNode, querySource);
      }
      // 3-term chained range: <mf-value> (<|<=) <mf-name> (<|<=) <mf-value> OR (>|>=) ... (>|>=)
      if (
        node.middle?.type !== 'Identifier' ||
        node.left?.type === 'Identifier' ||
        node.right?.type === 'Identifier'
      ) {
        return false;
      }
      const c1 = node.leftComparison;
      const c2 = node.rightComparison;
      const bothLess = (c1 === '<' || c1 === '<=') && (c2 === '<' || c2 === '<=');
      const bothGreater = (c1 === '>' || c1 === '>=') && (c2 === '>' || c2 === '>=');
      if (!bothLess && !bothGreater) return false;
      const featName = unescapeCssIdent(node.middle.name).toLowerCase();
      const kind = MEDIA_FEATURE_KINDS.get(featName);
      if (!kind || kind instanceof Set) return false;
      return (
        isValidFeatureOperand(kind, node.left, querySource) &&
        isValidFeatureOperand(kind, node.right, querySource)
      );
    }
    return false;
  };

  const classifySingleMediaQuery = (rawQ) => {
    const q = trimAscii(unescapeCssOutsideStrings(rawQ, false));
    if (q === '') {
      return 'never';
    }
    if (csstree.lexer.matchType('media-query', q).error !== null) {
      return 'never';
    }
    let mqAst;
    try {
      mqAst = csstree.toPlainObject(csstree.parse(q, { context: 'mediaQuery', positions: true }));
    } catch {
      return 'never';
    }
    if (!mqAst || mqAst.type !== 'MediaQuery') return 'never';
    const modifier = mqAst.modifier ? unescapeCssIdent(mqAst.modifier).toLowerCase() : '';
    const mediaType = mqAst.mediaType ? unescapeCssIdent(mqAst.mediaType).toLowerCase() : null;
    if (mediaType !== null && RESERVED_MEDIA_TYPES.has(mediaType)) {
      return 'never';
    }
    if (mqAst.condition !== null && !validateMediaConditionAst(mqAst.condition, mediaType === null, q)) {
      return 'never';
    }
    if (mediaType === null) {
      return 'conditional';
    }
    if (mediaType === 'all' || mediaType === 'screen') {
      if (mqAst.condition !== null) return 'conditional';
      return modifier === 'not' ? 'never' : 'always';
    }
    return modifier === 'not' ? 'always' : 'never';
  };

  const classifyMediaQueryList = (rawMediaAttr) => {
    if (rawMediaAttr === null || rawMediaAttr === undefined) return 'always';
    const cleaned = trimAscii(unescapeCssOutsideStrings(String(rawMediaAttr), false));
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

  const SUPPORTED_CHROMIUM_PSEUDOS = new Set([
    'active', 'after', 'any-link', 'autofill', 'backdrop', 'before', 'checked', 'default',
    'defined', 'dir', 'disabled', 'empty', 'enabled', 'file-selector-button', 'first-child',
    'first-letter', 'first-line', 'first-of-type', 'focus', 'focus-visible', 'focus-within',
    'fullscreen', 'future', 'grammar-error', 'has', 'host', 'host-context', 'hover', 'in-range',
    'indeterminate', 'invalid', 'is', 'lang', 'last-child', 'last-of-type', 'link', 'marker',
    'modal', 'not', 'nth-child', 'nth-last-child', 'nth-last-of-type', 'nth-of-type',
    'only-child', 'only-of-type', 'open', 'optional', 'out-of-range', 'part', 'past', 'paused',
    'picture-in-picture', 'placeholder', 'placeholder-shown', 'playing', 'popover-open',
    'read-only', 'read-write', 'required', 'root', 'scope', 'selection', 'slotted',
    'spelling-error', 'state', 'target', 'target-text', 'user-invalid', 'user-valid',
    'valid', 'visited', 'where',
  ]);
  const SUPPORTED_FONT_FORMATS = new Set(['woff2', 'woff', 'truetype', 'opentype', 'collection']);
  const SUPPORTED_FONT_TECHS = new Set([
    'color-colrv0', 'color-colrv1', 'color-sbix', 'color-cbdt',
    'features-opentype', 'features-aat', 'features-graphite',
    'variations', 'palettes', 'incremental',
  ]);

  const validateSupportsSelectorAst = (selNode) => {
    if (!selNode || typeof selNode !== 'object') return false;
    if (selNode.type === 'Raw') return false;
    if (selNode.type === 'PseudoClassSelector' || selNode.type === 'PseudoElementSelector') {
      const pName = unescapeCssIdent(selNode.name).toLowerCase();
      if (!pName.startsWith('-webkit-') && !SUPPORTED_CHROMIUM_PSEUDOS.has(pName)) {
        return false;
      }
    }
    for (const k of Object.keys(selNode)) {
      if (k === 'loc') continue;
      const v = selNode[k];
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item && typeof item === 'object' && !validateSupportsSelectorAst(item)) return false;
        }
      } else if (v && typeof v === 'object' && !validateSupportsSelectorAst(v)) {
        return false;
      }
    }
    return true;
  };

  const inspectVarSubstitutionInValue = (valNode) => {
    let sawVar = false;
    let invalidVar = false;
    const walkVal = (n) => {
      if (!n || typeof n !== 'object' || invalidVar) return;
      if (n.type === 'Function') {
        const fn = unescapeCssIdent(n.name).toLowerCase();
        if (fn === 'var') {
          sawVar = true;
          const ch = n.children ?? [];
          if (
            ch.length === 0 ||
            ch[0]?.type !== 'Identifier' ||
            !unescapeCssIdent(ch[0].name).startsWith('--') ||
            unescapeCssIdent(ch[0].name).length < 3 ||
            (ch.length >= 2 && (ch[1]?.type !== 'Operator' || ch[1]?.value !== ','))
          ) {
            invalidVar = true;
            return;
          }
        } else if (fn === 'env') {
          sawVar = true;
          const ch = n.children ?? [];
          if (ch.length === 0 || ch[0]?.type !== 'Identifier') {
            invalidVar = true;
            return;
          }
        }
      }
      if (Array.isArray(n.children)) {
        for (const c of n.children) walkVal(c);
      }
    };
    walkVal(valNode);
    return { sawVar, invalidVar };
  };

  const evalCssSupportsAst = (node, rawCssSource) => {
    if (!node || typeof node !== 'object') return null;
    if (node.type === 'SupportsDeclaration') {
      return evalCssSupportsAst(node.declaration, rawCssSource);
    }
    if (node.type === 'Declaration') {
      const prop = unescapeCssIdent(node.property);
      if (!prop || !node.value?.loc) return false;
      const rawValSlice = rawCssSource.slice(node.value.loc.start.offset, node.value.loc.end.offset);
      const valText = trimAscii(unescapeCssOutsideStrings(rawValSlice, false));
      if (!valText) return false;
      if (prop.startsWith('--')) return true;
      const propLower = prop.toLowerCase();
      if (!csstree.lexer.properties[propLower]) return false;
      const varCheck = inspectVarSubstitutionInValue(node.value);
      if (varCheck.invalidVar) return false;
      if (varCheck.sawVar) return true;
      return csstree.lexer.matchProperty(propLower, valText).error === null;
    }
    if (node.type === 'FeatureFunction') {
      const featName = unescapeCssIdent(node.feature).toLowerCase();
      if (featName === 'selector' && node.value?.loc) {
        const rawSelSlice = rawCssSource.slice(node.value.loc.start.offset, node.value.loc.end.offset);
        const selText = trimAscii(unescapeCssOutsideStrings(rawSelSlice, true));
        if (!selText || csstree.lexer.matchType('complex-real-selector-list', selText).error !== null) {
          return false;
        }
        return validateSupportsSelectorAst(node.value);
      }
      return false;
    }
    if (node.type === 'Condition') {
      const ch = node.children ?? [];
      if (ch.length === 2 && ch[0]?.type === 'Identifier' && unescapeCssIdent(ch[0].name).toLowerCase() === 'not') {
        const inner = evalCssSupportsAst(ch[1], rawCssSource);
        return inner === null ? null : !inner;
      }
      if (ch.length < 1 || ch.length % 2 !== 1) return null;
      let joinOp = null;
      const vals = [];
      for (let idx = 0; idx < ch.length; idx += 1) {
        if (idx % 2 === 0) {
          const v = evalCssSupportsAst(ch[idx], rawCssSource);
          if (v === null) return null;
          vals.push(v);
        } else {
          if (ch[idx]?.type !== 'Identifier') return null;
          const op = unescapeCssIdent(ch[idx].name).toLowerCase();
          if (op !== 'and' && op !== 'or') return null;
          if (joinOp !== null && joinOp !== op) return null;
          joinOp = op;
        }
      }
      return joinOp === 'or' ? vals.some(Boolean) : vals.every(Boolean);
    }
    if (node.type === 'GeneralEnclosed') {
      if (typeof node.function === 'string') {
        const fn = unescapeCssIdent(node.function).toLowerCase();
        const rawArg = trimAscii(
          unescapeCssIdent((node.children ?? []).map((c) => c.value ?? c.name ?? '').join(''))
        )
          .replace(/^['"]|['"]$/g, '')
          .toLowerCase();
        if (fn === 'font-format') return SUPPORTED_FONT_FORMATS.has(rawArg);
        if (fn === 'font-tech') return SUPPORTED_FONT_TECHS.has(rawArg);
      }
      return false;
    }
    return null;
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

  // Recursively verify CSS @import, @media, @supports, custom properties, url(...), and image-set(...) subresources via css-tree
  const visitedCssAbsPaths = new Set();
  const scanCssTextSubresources = (cssText, cssBaseUrl, isInlineStyle = false) => {
    let plainAst;
    try {
      plainAst = csstree.toPlainObject(
        csstree.parse(cssText, {
          context: isInlineStyle ? 'declarationList' : 'stylesheet',
          positions: true,
          parseCustomProperty: true,
        })
      );
    } catch {
      return;
    }

    const walkCssNode = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'Atrule') {
        const atName = unescapeCssIdent(node.name).toLowerCase();
        if (atName === 'import') {
          if (node.block !== null || !node.prelude?.loc) return;
          const pChildren = node.prelude.children ?? [];
          if (pChildren.length === 0) return;
          const first = pChildren[0];
          let importUrl = null;
          if ((first.type === 'String' || first.type === 'Url') && typeof first.value === 'string') {
            importUrl = first.value;
          } else if (
            first.type === 'Function' &&
            unescapeCssIdent(first.name).toLowerCase() === 'url' &&
            first.children?.[0]?.type === 'String' &&
            typeof first.children[0].value === 'string'
          ) {
            importUrl = first.children[0].value;
          } else {
            return;
          }
          let idx = 1;
          if (pChildren[idx]?.type === 'Identifier' && unescapeCssIdent(pChildren[idx].name).toLowerCase() === 'layer') {
            idx += 1;
          } else if (pChildren[idx]?.type === 'Function' && unescapeCssIdent(pChildren[idx].name).toLowerCase() === 'layer') {
            if ((pChildren[idx].children ?? []).length === 0) return;
            idx += 1;
          }
          if (pChildren[idx]?.type === 'Function' && unescapeCssIdent(pChildren[idx].name).toLowerCase() === 'supports') {
            const supChildren = pChildren[idx].children ?? [];
            if (supChildren.length !== 1 || evalCssSupportsAst(supChildren[0], cssText) !== true) {
              return;
            }
            idx += 1;
          }
          const lastConsumed = pChildren[idx - 1];
          const rawImportMedia = lastConsumed?.loc
            ? cssText.slice(lastConsumed.loc.end.offset, node.prelude.loc.end.offset)
            : '';
          if (classifyMediaQueryList(rawImportMedia) === 'never') return;
          const resolvedImp = validateAttrUrl(importUrl, 'css @import', cssBaseUrl);
          if (resolvedImp && /\.css$/i.test(resolvedImp.absTarget)) {
            verifyCssFileSubresources(resolvedImp.absTarget);
          }
          return;
        }
        if (atName === 'media') {
          if (!node.block) return;
          const rawMedia = node.prelude?.loc
            ? cssText.slice(node.prelude.loc.start.offset, node.prelude.loc.end.offset)
            : '';
          if (classifyMediaQueryList(rawMedia) !== 'never') {
            walkCssNode(node.block);
          }
          return;
        }
        if (atName === 'supports') {
          if (!node.block || !node.prelude) return;
          const supChildren = node.prelude.children ?? [];
          if (supChildren.length === 1 && evalCssSupportsAst(supChildren[0], cssText) === true) {
            walkCssNode(node.block);
          }
          return;
        }
        if (node.block) walkCssNode(node.block);
        return;
      }

      if (node.type === 'Url') {
        if (typeof node.value === 'string') {
          validateAttrUrl(node.value, 'css url()', cssBaseUrl);
        }
        return;
      }

      if (node.type === 'Function') {
        const fnName = unescapeCssIdent(node.name).toLowerCase();
        if (fnName === 'url') {
          const arg0 = node.children?.[0];
          if (arg0?.type === 'String' && typeof arg0.value === 'string') {
            validateAttrUrl(arg0.value, 'css url()', cssBaseUrl);
          } else if (arg0?.loc) {
            const rawArg = trimAscii(
              unescapeCssIdent(cssText.slice(arg0.loc.start.offset, node.loc ? node.loc.end.offset - 1 : arg0.loc.end.offset))
            );
            if (rawArg) validateAttrUrl(rawArg, 'css url()', cssBaseUrl);
          }
          return;
        }
        if (fnName === 'image-set' || fnName === '-webkit-image-set') {
          for (const child of node.children ?? []) {
            if (!child || typeof child !== 'object') continue;
            if (child.type === 'String' && typeof child.value === 'string') {
              validateAttrUrl(child.value, 'css image-set()', cssBaseUrl);
            } else if (child.type === 'Function' && unescapeCssIdent(child.name).toLowerCase() === 'type') {
              continue;
            } else {
              walkCssNode(child);
            }
          }
          return;
        }
      }

      if (Array.isArray(node.children)) {
        for (const child of node.children) walkCssNode(child);
      }
      if (node.block && typeof node.block === 'object') {
        walkCssNode(node.block);
      }
      if (node.value && typeof node.value === 'object') {
        walkCssNode(node.value);
      }
    };

    walkCssNode(plainAst);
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
    scanCssTextSubresources(cssContent, pathToFileURL(cssAbsPath), false);
  };

  // Recursively verify ES module and classic script syntax, import graphs, and named/default ESM export linking inside dist/
  const visitedJsModuleValidity = new Map();
  const parsedDistEsmModules = new Map();
  const visitedClassicScriptValidity = new Map();

  const resolveDistEsmSpecForLink = (fromBaseOrAbsPath, spec) => {
    if (!spec || !/^(?:\.\.?\/|\/|file:)/i.test(spec)) {
      return { kind: 'opaque' };
    }
    const baseUrl =
      fromBaseOrAbsPath instanceof URL ? fromBaseOrAbsPath : pathToFileURL(fromBaseOrAbsPath);
    const resolved = resolveDistAsset(spec, baseUrl);
    if (!resolved || 'invalid' in resolved || !/\.(?:m?js)$/i.test(resolved.absTarget)) {
      return { kind: 'opaque' };
    }
    const info = parsedDistEsmModules.get(resolved.absTarget);
    if (!info || !info.valid) {
      return { kind: 'opaque' };
    }
    return { kind: 'esm', absPath: resolved.absTarget };
  };

  const pendingDistEsmLinkChecks = [];
  const verifyRequiredDistEsmExports = (ownerLabel, baseOrAbsPath, requiredImports) => {
    pendingDistEsmLinkChecks.push({ ownerLabel, baseOrAbsPath, requiredImports });
  };
  const flushPendingDistEsmLinkChecks = () => {
    for (const { ownerLabel, baseOrAbsPath, requiredImports } of pendingDistEsmLinkChecks) {
      for (const req of requiredImports) {
        const target = resolveDistEsmSpecForLink(baseOrAbsPath, req.spec);
        if (target.kind === 'esm') {
          const linkRes = resolveEsmExportInGraph(
            target.absPath,
            req.importedName,
            parsedDistEsmModules,
            resolveDistEsmSpecForLink
          );
          if (linkRes.status === 'not_found' || linkRes.status === 'ambiguous' || linkRes.status === 'circular') {
            missing.push(`${ownerLabel} (ESM link error: '${req.spec}' does not provide export '${req.importedName}')`);
          }
        }
      }
    }
  };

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
    const analysis = analyzeJsSource(jsSource, 'module');
    const { valid, specs, requiredImports } = analysis;
    parsedDistEsmModules.set(jsAbsPath, analysis);
    if (!valid) {
      missing.push(`${relPath} (JavaScript syntax error)`);
      visitedJsModuleValidity.set(jsAbsPath, false);
    }
    verifyEsmSpecifiersAgainstBase(specs, pathToFileURL(jsAbsPath));
    if (valid) {
      verifyRequiredDistEsmExports(relPath, jsAbsPath, requiredImports);
    }
    return valid;
  }

  function verifyClassicScriptGraph(jsAbsPath) {
    if (visitedClassicScriptValidity.has(jsAbsPath)) {
      return visitedClassicScriptValidity.get(jsAbsPath);
    }
    visitedClassicScriptValidity.set(jsAbsPath, true);
    const relPath = path.posix.join('dist', path.relative(distDir, jsAbsPath).split(path.sep).join('/'));
    let jsSource;
    try {
      jsSource = fs.readFileSync(jsAbsPath, 'utf8');
    } catch {
      missing.push(relPath);
      visitedClassicScriptValidity.set(jsAbsPath, false);
      return false;
    }
    const { valid, specs } = analyzeJsSource(jsSource, 'classic');
    if (!valid) {
      missing.push(`${relPath} (JavaScript syntax error)`);
      visitedClassicScriptValidity.set(jsAbsPath, false);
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

  for (const el of htmlElements) {
    if (el.__parentHtmlEl) {
      if (!el.__parentHtmlEl.__htmlChildren) el.__parentHtmlEl.__htmlChildren = [];
      el.__parentHtmlEl.__htmlChildren.push(el);
    }
  }

  let validExecutableEntryScripts = 0;

  for (const el of htmlElements) {
    const tag = el.tagName;

    if (!el.__inMediaFallback && hasAttr(el, 'style')) {
      scanCssTextSubresources(getAttr(el, 'style'), getCurrentBaseUrl(), true);
    }

    if (tag === 'style' && !el.__inMediaFallback) {
      const styleType = hasAttr(el, 'type') ? trimAscii(getAttr(el, 'type')).toLowerCase() : '';
      if (
        (styleType === '' || styleType === 'text/css') &&
        classifyMediaQueryList(hasAttr(el, 'media') ? getAttr(el, 'media') : null) !== 'never'
      ) {
        const styleText = (el.childNodes ?? []).map((c) => c.value ?? '').join('');
        if (styleText) scanCssTextSubresources(styleText, getCurrentBaseUrl(), false);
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
          const { valid, specs, requiredImports } = analyzeJsSource(inlineCode, 'module');
          if (!valid) {
            missing.push('dist/index.html (inline module script syntax error)');
          }
          const resolvedCount = verifyEsmSpecifiersAgainstBase(specs, curBaseUrl);
          if (valid) {
            verifyRequiredDistEsmExports('dist/index.html (inline module)', curBaseUrl, requiredImports);
          }
          if (valid && resolvedCount > 0) {
            validExecutableEntryScripts += 1;
          }
        } else {
          const { valid, specs } = analyzeJsSource(inlineCode, 'classic');
          if (!valid) {
            missing.push('dist/index.html (inline classic script syntax error)');
          }
          const resolvedCount = verifyEsmSpecifiersAgainstBase(specs, curBaseUrl);
          if (valid && resolvedCount > 0) {
            validExecutableEntryScripts += 1;
          }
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
          verifyClassicScriptGraph(resolved.absTarget);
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
      const asAttr = trimAscii(getAttr(el, 'as')).toLowerCase();
      const isImagePreload = relTokens.includes('preload') && asAttr === 'image';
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
          } else if (
            (relTokens.includes('preload') || relTokens.includes('prefetch')) &&
            asAttr === 'script' &&
            /\.(?:m?js|cjs)$/i.test(resolvedLink.absTarget)
          ) {
            const linkType = trimAscii(getAttr(el, 'type')).toLowerCase();
            if (linkType === 'module') {
              verifyJsModuleGraph(resolvedLink.absTarget);
            } else {
              verifyClassicScriptGraph(resolvedLink.absTarget);
            }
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

  flushPendingDistEsmLinkChecks();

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
