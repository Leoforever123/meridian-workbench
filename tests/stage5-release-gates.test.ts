import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyProductionBundles } from '../scripts/verify-production-bundles.mjs';

const REPO_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const linuxTarget = { platform: 'linux', arch: 'x64', esmResolve: null };

function makeTempDir(prefix: string): string {
  const base =
    process.env.MERIDIAN_TMP_DIR ?? (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
  return fs.mkdtempSync(path.join(base, prefix));
}

// File-backed stdio avoids socketpair() in the read-only review sandbox.
// Keep diagnostics even for deliberately rejected builds.
function capture(
  tmp: string,
  cmd: string,
  args: string[],
  options: SpawnSyncOptions
) {
  const out = path.join(tmp, 'stdout.log');
  const err = path.join(tmp, 'stderr.log');
  const outFd = fs.openSync(out, 'w');
  try {
    const errFd = fs.openSync(err, 'w');
    try {
      const proc = spawnSync(cmd, args, { ...options, stdio: ['ignore', outFd, errFd] });
      if (proc.error) throw proc.error;
      return { ...proc, stdout: fs.readFileSync(out, 'utf8'), stderr: fs.readFileSync(err, 'utf8') };
    } finally {
      fs.closeSync(errFd);
    }
  } finally {
    fs.closeSync(outFd);
  }
}

function cloneBuiltWorkspace(tmpParent: string, label: string): string {
  const dir = path.join(tmpParent, label);
  fs.mkdirSync(dir, { recursive: true });
  for (const rel of ['package.json', 'package-lock.json', 'index.html', 'start.sh']) {
    fs.copyFileSync(path.join(REPO_ROOT, rel), path.join(dir, rel));
  }
  fs.chmodSync(path.join(dir, 'start.sh'), 0o755);
  for (const sub of ['dist', 'dist-electron', 'src', 'scripts', 'packaging']) {
    fs.cpSync(path.join(REPO_ROOT, sub), path.join(dir, sub), {
      recursive: true,
      verbatimSymlinks: true,
    });
  }
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
}

describe('Stage 5 — Production Bundle Verifier, Mach-O Entrypoint & Node/Electron Parity Gates', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    'preserves cross-module import.meta, URL dynamic imports, bound callbacks/receivers, and URL trailing spreads',
    async () => {
      const tmp = makeTempDir('meridian-s5-meta-');
      cleanupDirs.push(tmp);

      // 1. Exported import.meta (valid vs consumer-only) & passing caller import.meta into helper
      {
        const dGood = cloneBuiltWorkspace(tmp, 'good-meta');
        fs.writeFileSync(
          path.join(dGood, 'dist-electron/core/helper.mjs'),
          'export const base = import.meta;\n'
        );
        fs.writeFileSync(path.join(dGood, 'dist-electron/core/feature.mjs'), 'export default 1;\n');
        fs.writeFileSync(
          path.join(dGood, 'dist-electron/electron/case.mjs'),
          "import { base } from '../core/helper.mjs';\nawait import(new URL('./feature.mjs', base.url).href);\n"
        );
        expect((await verifyProductionBundles(dGood)).missing).toEqual([]);

        const dBad = cloneBuiltWorkspace(tmp, 'bad-meta');
        fs.writeFileSync(
          path.join(dBad, 'dist-electron/core/helper.mjs'),
          'export const base = import.meta;\n'
        );
        fs.writeFileSync(
          path.join(dBad, 'dist-electron/electron/feature.mjs'),
          'export default 1;\n'
        );
        fs.writeFileSync(
          path.join(dBad, 'dist-electron/electron/lazy.mjs'),
          "import { base } from '../core/helper.mjs';\nawait import(new URL('./feature.mjs', base.url).href);\n"
        );
        expect(
          (await verifyProductionBundles(dBad)).missing.some((m: string) =>
            m.includes('dist-electron/core/feature.mjs')
          )
        ).toBe(true);

        const dPass = cloneBuiltWorkspace(tmp, 'good-pass');
        fs.writeFileSync(
          path.join(dPass, 'dist-electron/core/helper.mjs'),
          "export function read(meta) { return import(new URL('./feature.mjs', meta.url).href); }\n"
        );
        fs.writeFileSync(
          path.join(dPass, 'dist-electron/electron/feature.mjs'),
          'export default 1;\n'
        );
        fs.writeFileSync(
          path.join(dPass, 'dist-electron/electron/case.mjs'),
          "import { read } from '../core/helper.mjs';\nawait read(import.meta);\n"
        );
        expect((await verifyProductionBundles(dPass)).missing).toEqual([]);
      }

      // 2. Promise .then(load.bind(...)), bound `this.url`, node:url URL constructor, and new URL(..., ...args)
      {
        const dThen = cloneBuiltWorkspace(tmp, 'then-bound');
        fs.writeFileSync(
          path.join(dThen, 'dist-electron/electron/then-bound.mjs'),
          "function load(spec) { return import(spec); }\nawait import('node:module').then(load.bind(null, './absent.mjs'));\n"
        );
        expect(
          (await verifyProductionBundles(dThen)).missing.some((m: string) =>
            m.includes('dist-electron/electron/absent.mjs')
          )
        ).toBe(true);

        const dThis = cloneBuiltWorkspace(tmp, 'bound-this');
        fs.writeFileSync(
          path.join(dThis, 'dist-electron/core/helper.mjs'),
          "export function load() { return import(new URL('./absent.mjs', this.url)); }\n"
        );
        fs.writeFileSync(
          path.join(dThis, 'dist-electron/electron/use-this.mjs'),
          "import { load } from '../core/helper.mjs';\nawait load.bind(import.meta)();\n"
        );
        expect(
          (await verifyProductionBundles(dThis)).missing.some((m: string) =>
            m.includes('dist-electron/electron/absent.mjs')
          )
        ).toBe(true);

        const dNodeUrl = cloneBuiltWorkspace(tmp, 'node-url-spread');
        fs.writeFileSync(
          path.join(dNodeUrl, 'dist-electron/electron/url-spread.mjs'),
          "import { URL as Url } from 'node:url';\nexport function load(...args) { return import(new Url('./absent.mjs', import.meta.url, ...args)); }\n"
        );
        expect(
          (await verifyProductionBundles(dNodeUrl)).missing.some((m: string) =>
            m.includes('dist-electron/electron/absent.mjs')
          )
        ).toBe(true);
      }
    },
    35000
  );

  it(
    'preserves array branch merging, sparse array lengths, length -= 1, and isolated uncalled array resets',
    async () => {
      const tmp = makeTempDir('meridian-s5-arr-');
      cleanupDirs.push(tmp);

      const d = cloneBuiltWorkspace(tmp, 'arr-cases');
      const checkSingle = async (filename: string, code: string) => {
        const fp = path.join(d, 'dist-electron/electron', filename);
        fs.writeFileSync(fp, code);
        try {
          return (await verifyProductionBundles(d)).missing;
        } finally {
          fs.rmSync(fp, { force: true });
        }
      };

      expect(
        (
          await checkSingle(
            'trail.cjs',
            "function load(...args) { return require.resolve('typescript', ...args); }\nmodule.exports = load;\n"
          )
        ).some((m: string) => m.includes('typescript'))
      ).toBe(true);

      expect(
        (
          await checkSingle(
            'unused-reset.mjs',
            "import { createRequire } from 'node:module';\nconst loaders = [createRequire(import.meta.url)];\nexport function reset() { loaders[0] = () => {}; }\nexport function start() { return loaders[0]('typescript'); }\n"
          )
        ).some((m: string) => m.includes('typescript'))
      ).toBe(true);

      expect(
        (
          await checkSingle(
            'branch-tail.mjs',
            "import { createRequire } from 'node:module';\nconst loaders = [createRequire(import.meta.url)];\nif (process.env.EXTRA) loaders.push(() => {});\nexport function load() { return loaders[0]('typescript'); }\n"
          )
        ).some((m: string) => m.includes('typescript'))
      ).toBe(true);

      expect(
        (
          await checkSingle(
            'branch-equal.mjs',
            "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nlet loaders;\nif (process.env.EXTRA) loaders = [req]; else loaders = [req];\nloaders[0]('typescript');\n"
          )
        ).some((m: string) => m.includes('typescript'))
      ).toBe(true);

      expect(
        (
          await checkSingle(
            'len-shorten.mjs',
            "import { createRequire } from 'node:module';\nconst loaders = [createRequire(import.meta.url), () => {}];\nloaders.length -= 1;\nloaders[0]('typescript');\n"
          )
        ).some((m: string) => m.includes('typescript'))
      ).toBe(true);

      expect(
        await checkSingle(
          'sparse-large.mjs',
          'const a = [];\na.length = 150000;\nif (process.env.EXTRA) a[1] = 2;\nexport default a;\n'
        )
      ).toEqual([]);
    },
    35000
  );

  it(
    'models generator partial spread exhaustion, body-before-finally break order, and yield-in-finally suspension',
    async () => {
      const tmp = makeTempDir('meridian-s5-gen-');
      cleanupDirs.push(tmp);

      const d = cloneBuiltWorkspace(tmp, 'gen-cases');
      fs.writeFileSync(path.join(d, 'dist-electron/electron/data.json'), '{"ok":true}\n');
      const runGenCase = async (body: string) => {
        const fp = path.join(d, 'dist-electron/electron/gen-case.mjs');
        fs.writeFileSync(fp, `${body}\n`);
        try {
          return (await verifyProductionBundles(d)).missing;
        } finally {
          fs.rmSync(fp, { force: true });
        }
      };

      expect(
        (
          await runGenCase(
            "let opts = { with: { type: 'json' } };\nfunction* g() { yield 1; delete opts.with; }\nconst it = g();\nit.next();\n[...it];\nawait import('./data.json', opts);"
          )
        ).length
      ).toBeGreaterThan(0);

      expect(
        (
          await runGenCase(
            "let opts = { with: { type: 'json' } };\nfunction* g() { try { yield 1; } finally { delete opts.with; } }\nfor (const i of g()) break;\nawait import('./data.json', opts);"
          )
        ).length
      ).toBeGreaterThan(0);

      // Loop body executes BEFORE IteratorClose `finally` runs
      expect(
        (
          await runGenCase(
            "let opts = {};\nfunction* gen() { try { yield 1; } finally { opts = { with: { type: 'json' } }; } }\nfor (const value of gen()) { await import('./data.json', opts); break; }"
          )
        ).length
      ).toBeGreaterThan(0);

      expect(
        await runGenCase(
          "let opts = { with: { type: 'json' } };\nfunction* gen() { try { yield 1; } finally { delete opts.with; } }\nfor (const value of gen()) { await import('./data.json', opts); break; }"
        )
      ).toEqual([]);

      // `.return()` suspends at `yield` inside `finally`
      expect(
        (
          await runGenCase(
            "let opts = {};\nfunction* gen() { try { yield 1; } finally { yield 2; opts = { with: { type: 'json' } }; } }\nconst it = gen();\nit.next();\nit.return();\nawait import('./data.json', opts);"
          )
        ).length
      ).toBeGreaterThan(0);

      expect(
        await runGenCase(
          "let opts = { with: { type: 'json' } };\nfunction* gen() { try { yield 1; } finally { yield 2; delete opts.with; } }\nconst it = gen();\nit.next();\nit.return();\nawait import('./data.json', opts);"
        )
      ).toEqual([]);
    },
    35000
  );

  it(
    'fails closed on hung/delayed unawaited imports and matches Electron 40 original-fs & syncBuiltinESMExports semantics in Node fallback',
    () => {
      const tmp = makeTempDir('meridian-s5-stage-');
      cleanupDirs.push(tmp);

      const runStage = (dir: string, extraEnv: Record<string, string> = {}) =>
        capture(
          tmp,
          process.execPath,
          [
            path.join(dir, 'scripts/package-release.mjs'),
            '--stage-arch-pkgdir',
            path.join(dir, 'out-pkg'),
          ],
          {
            cwd: dir,
            encoding: 'utf8',
            env: { ...process.env, ...extraEnv },
          }
        );

      // 1. Both 120ms delayed throw and >4000ms incomplete pending async work must fail staging
      const dDelayed = cloneBuiltWorkspace(tmp, 'delayed-throw');
      fs.writeFileSync(
        path.join(dDelayed, 'dist-electron/electron/sub.mjs'),
        "await new Promise((r) => setTimeout(r, 120));\nthrow new Error('delayed sub failed');\n"
      );
      fs.appendFileSync(
        path.join(dDelayed, 'dist-electron/electron/main.js'),
        "\nvoid import('./sub.mjs');\n"
      );
      expect(runStage(dDelayed).status).not.toBe(0);

      const dHung = cloneBuiltWorkspace(tmp, 'hung-probe');
      fs.writeFileSync(
        path.join(dHung, 'dist-electron/electron/sub.mjs'),
        "await new Promise((r) => setTimeout(r, 4500));\nthrow new Error('late sub failed');\n"
      );
      fs.appendFileSync(
        path.join(dHung, 'dist-electron/electron/main.js'),
        "\nvoid import('./sub.mjs');\n"
      );
      expect(runStage(dHung).status).not.toBe(0);

      // 2. Node fallback: original-fs !== fs, original-fs/promises !== fs/promises, ESM/CJS identity, and live syncBuiltinESMExports()
      const dParityOk = cloneBuiltWorkspace(tmp, 'fallback-parity-ok');
      fs.appendFileSync(
        path.join(dParityOk, 'dist-electron/electron/main.js'),
        [
          '',
          "import __fsEsm, { readFile as __liveReadFile } from 'node:fs';",
          "import __fspEsm from 'node:fs/promises';",
          "import __origDefault, { readFile as __origRead } from 'original-fs';",
          "import __origPromDefault from 'original-fs/promises';",
          "import __Mod, { createRequire as __cr, syncBuiltinESMExports as __syncEsm } from 'node:module';",
          'const __req = __cr(import.meta.url);',
          "if (__req('node:fs') !== __fsEsm) throw new Error('ESM/CJS fs mismatch');",
          "if (__req('original-fs') !== __origDefault) throw new Error('ESM/CJS original-fs mismatch');",
          "if (__origDefault === __fsEsm) throw new Error('original-fs must be distinct from fs');",
          "if (__origPromDefault === __fspEsm) throw new Error('original-fs/promises must be distinct from fs/promises');",
          "if (typeof __origRead !== 'function') throw new Error('original-fs named export missing');",
          'const __savedRead = __fsEsm.readFile;',
          'const __patchedRead = function patched() {};',
          '__fsEsm.readFile = __patchedRead;',
          '__syncEsm();',
          "if (__liveReadFile !== __patchedRead) throw new Error('syncBuiltinESMExports did not update named fs binding');",
          '__fsEsm.readFile = __savedRead;',
          '__Mod.syncBuiltinESMExports();',
          '',
        ].join('\n')
      );
      const resOk = runStage(dParityOk, { MERIDIAN_ELECTRON_BIN: process.execPath });
      expect(resOk.status, resOk.stderr).toBe(0);

      const dParityBad = cloneBuiltWorkspace(tmp, 'fallback-mkstemp-bad');
      fs.appendFileSync(
        path.join(dParityBad, 'dist-electron/electron/main.js'),
        "\nconst { mkstempSync } = process.getBuiltinModule('node:fs');\nif (typeof mkstempSync !== 'function') throw new Error('Missing mkstempSync as in Electron 40');\n"
      );
      expect(runStage(dParityBad, { MERIDIAN_ELECTRON_BIN: process.execPath }).status).not.toBe(0);
    },
    60000
  );

  it(
    'covers Round 24 AST gates: sparse >64 arrays, expression/switch/Promise/choice flows, and ordinary for-of & double-return generators',
    async () => {
      const tmp = makeTempDir('meridian-s5-r24-ast-');
      cleanupDirs.push(tmp);

      // 1. Verifier AST gates: sparse >64 arrays, conditional/logical/switch expressions, Promise.resolve/local-import .then, choice require(), and generator for-of / double-return
      {
        const d = cloneBuiltWorkspace(tmp, 'r24-ast');
        fs.writeFileSync(path.join(d, 'dist-electron/electron/data.json'), '{"ok":true}\n');
        fs.writeFileSync(
          path.join(d, 'dist-electron/core/dyn-helper.mjs'),
          "export function runMissing(s) { return import(s); }\n"
        );
        const checkCode = async (filename: string, code: string) => {
          const fp = path.join(d, 'dist-electron/electron', filename);
          fs.writeFileSync(fp, `${code}\n`);
          try {
            return (await verifyProductionBundles(d)).missing;
          } finally {
            fs.rmSync(fp, { force: true });
            await new Promise((r) => setTimeout(r, 0));
          }
        };

        // P1-2: Sparse array index 65 and length=64 + push(req)
        expect(
          (
            await checkCode(
              'sparse-65.mjs',
              "import { createRequire } from 'node:module';\nconst loaders = [];\nloaders[65] = createRequire(import.meta.url);\nexport function load() { return loaders[65]('./absent-65.cjs'); }"
            )
          ).some((m: string) => m.includes('absent-65.cjs'))
        ).toBe(true);

        expect(
          (
            await checkCode(
              'sparse-push-64.mjs',
              "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst loaders = [];\nloaders.length = 64;\nloaders.push(req);\nexport function load() { return loaders[64]('./absent-64.cjs'); }"
            )
          ).some((m: string) => m.includes('absent-64.cjs'))
        ).toBe(true);

        // P1-3: Conditional, logical, switch branch merging + Promise.resolve().then(bound) + local dynamic import().then() + choice require()
        expect(
          (
            await checkCode(
              'cond-expr.mjs',
              "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst loaders = process.env.EXTRA ? [req] : [req];\nexport function load() { return loaders[0]('./absent-cond.cjs'); }"
            )
          ).some((m: string) => m.includes('absent-cond.cjs'))
        ).toBe(true);

        expect(
          (
            await checkCode(
              'logical-switch.mjs',
              "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nlet loader;\nswitch (process.env.MODE) { case 'a': loader = req; break; default: loader = process.env.FALLBACK && req || req; break; }\nexport function load() { return loader(process.env.ALT ? './absent-sw-a.cjs' : './absent-sw-b.cjs'); }"
            )
          ).filter((m: string) => m.includes('absent-sw-a.cjs') || m.includes('absent-sw-b.cjs')).length
        ).toBe(2);

        expect(
          (
            await checkCode(
              'prom-resolve-bound.mjs',
              "function read(spec) { return import(spec); }\nexport function load() { return Promise.resolve().then(read.bind(null, './absent-prom.mjs')); }"
            )
          ).some((m: string) => m.includes('absent-prom.mjs'))
        ).toBe(true);

        expect(
          (
            await checkCode(
              'prom-local-mod.mjs',
              "export function load() { return import('../core/dyn-helper.mjs').then((m) => m.runMissing('./absent-from-local.mjs')); }"
            )
          ).some((m: string) => m.includes('absent-from-local.mjs'))
        ).toBe(true);

        // P2-4: Ordinary for-of body runs BEFORE generator finally cleanup; double .return() while suspended in finally aborts remaining cleanup statements
        expect(
          (
            await checkCode(
              'forof-before-finally.mjs',
              "let opts = {};\nfunction* gen() { try { yield 1; } finally { opts = { with: { type: 'json' } }; } }\nfor (const value of gen()) { await import('./data.json', opts); }"
            )
          ).length
        ).toBeGreaterThan(0);

        expect(
          await checkCode(
            'double-return-aborts-finally-tail.mjs',
            "let opts = { with: { type: 'json' } };\nfunction* gen() { try { yield 1; } finally { yield 2; opts = {}; } }\nconst it = gen();\nit.next();\nit.return();\nit.return();\nawait import('./data.json', opts);"
          )
        ).toEqual([]);

        expect(
          (
            await checkCode(
              'double-return-false-accept.mjs',
              "let opts = {};\nfunction* gen() { try { yield 1; } finally { yield 2; opts = { with: { type: 'json' } }; } }\nconst it = gen();\nit.next();\nit.return();\nit.return();\nawait import('./data.json', opts);"
            )
          ).length
        ).toBeGreaterThan(0);

        expect(
          await checkCode(
            'return-then-next-finishes-finally.mjs',
            "let opts = {};\nfunction* gen() { try { yield 1; } finally { yield 2; opts = { with: { type: 'json' } }; } }\nconst it = gen();\nit.next();\nit.return();\nit.next();\nawait import('./data.json', opts);"
          )
        ).toEqual([]);

        // Round 25 regressions: sparse spread >128, Promise choice & rejection propagation, yield* [1,2]/'ab' cleanup, and for-of generator destructuring
        expect(
          (
            await checkCode(
              'sparse-spread-128.mjs',
              "import { createRequire } from 'node:module';\nconst loaders = [];\nloaders[128] = createRequire(import.meta.url);\nconst copy = [...loaders];\nconst copy2 = [];\ncopy2.push(...copy);\nexport function load() { return [copy[128]('./absent-sparse-128a.cjs'), copy2[128]('./absent-sparse-128b.cjs')]; }"
            )
          ).filter((m: string) => m.includes('absent-sparse-128a.cjs') || m.includes('absent-sparse-128b.cjs')).length
        ).toBe(2);

        expect(
          (
            await checkCode(
              'promise-choice-and-reject.mjs',
              "const chosen = process.env.USE_PATH ? Promise.resolve('node:path') : Promise.resolve('./absent-prom-choice.mjs');\nexport function loadA() { return chosen.then((spec) => import(spec)); }\nexport function loadB() { return Promise.reject('./absent-prom-reject.mjs').catch((spec) => import(spec)); }"
            )
          ).filter((m: string) => m.includes('absent-prom-choice.mjs') || m.includes('absent-prom-reject.mjs')).length
        ).toBe(2);

        expect(
          (
            await checkCode(
              'delegated-arr-cleanup.mjs',
              "let opts = { with: { type: 'json' } };\nfunction* gen() { try { yield* [1, 2]; } finally { opts = {}; } }\nconst it = gen();\nit.next();\nit.next();\nit.return();\nawait import('./data.json', opts);"
            )
          ).length
        ).toBeGreaterThan(0);

        expect(
          (
            await checkCode(
              'delegated-str-cleanup.mjs',
              "let opts = { with: { type: 'json' } };\nfunction* gen() { try { yield* 'ab'; } finally { opts = {}; } }\nconst it = gen();\nit.next();\nit.next();\nit.return();\nawait import('./data.json', opts);"
            )
          ).length
        ).toBeGreaterThan(0);

        expect(
          (
            await checkCode(
              'gen-forof-destructure.mjs',
              "function* gen() { yield { spec: './absent-destructured.mjs' }; }\nfor (const { spec } of gen()) { await import(spec); }"
            )
          ).some((m: string) => m.includes('absent-destructured.mjs'))
        ).toBe(true);

        // Round 26 regressions: identical-source __filename cache isolation, array self-spread & post-sparse push, Promise throw/new-Promise-reject/finally-reject, late yield* & sparse yield* count, and multi-row tuple for-of destructuring
        {
          const fa = path.join(d, 'dist-electron/electron/same-a.cjs');
          const fb = path.join(d, 'dist-electron/electron/same-b.cjs');
          const sameCode =
            "const specs = { [__dirname + '/same-b.cjs']: './absent-same-cache.cjs' };\nconst spec = specs[__filename];\nif (spec) require(spec);\n";
          fs.writeFileSync(fa, sameCode);
          fs.writeFileSync(fb, sameCode);
          try {
            expect(
              (await verifyProductionBundles(d)).missing.some((m: string) =>
                m.includes('absent-same-cache.cjs')
              )
            ).toBe(true);
          } finally {
            fs.rmSync(fa, { force: true });
            fs.rmSync(fb, { force: true });
          }
        }

        expect(
          (
            await checkCode(
              'arr-self-spread-and-post-sparse.mjs',
              "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst loaders = ['foo'];\nloaders.push(...loaders, req);\nconst src = [];\nsrc[128] = 'x';\nconst dest = [];\ndest.push(...src);\ndest.push(req);\nexport function load() { return [loaders[2]('./absent-self-spread.cjs'), dest[129]('./absent-after-sparse.cjs')]; }"
            )
          ).filter(
            (m: string) => m.includes('absent-self-spread.cjs') || m.includes('absent-after-sparse.cjs')
          ).length
        ).toBe(2);

        expect(
          (
            await checkCode(
              'promise-throw-exec-finally.mjs',
              "const s1 = await Promise.resolve().then(() => { throw new Error('offline'); }).catch(() => './absent-prom-throw.mjs');\nawait import(s1);\nexport function f2() { return new Promise((resolve) => resolve(Promise.reject('./absent-prom-assimilate.mjs'))).catch((s) => import(s)); }\nexport function f3() { return Promise.resolve('ok').finally(() => Promise.reject('./absent-prom-finally.mjs')).catch((s) => import(s)); }"
            )
          ).filter(
            (m: string) =>
              m.includes('absent-prom-throw.mjs') ||
              m.includes('absent-prom-assimilate.mjs') ||
              m.includes('absent-prom-finally.mjs')
          ).length
        ).toBe(3);

        expect(
          (
            await checkCode(
              'late-yield-star.mjs',
              "function* gen() { yield 'node:path'; const more = ['./absent-late-yield-star.mjs']; yield* more; }\nfor (const spec of gen()) await import(spec);"
            )
          ).some((m: string) => m.includes('absent-late-yield-star.mjs'))
        ).toBe(true);

        expect(
          (
            await checkCode(
              'sparse-yield-star-cleanup.mjs',
              "let opts = {};\nfunction* gen() { const s = []; s[128] = 1; try { yield* s; } finally { opts = { with: { type: 'json' } }; } }\nconst it = gen();\nit.next();\nit.next();\nawait import('./data.json', opts);"
            )
          ).length
        ).toBeGreaterThan(0);

        expect(
          (
            await checkCode(
              'tuple-forof-destructure.mjs',
              "const rows = [['ok', 'node:path'], ['bad', './absent-tuple-row2.mjs']];\nfor (const [, spec] of rows) await import(spec);"
            )
          ).some((m: string) => m.includes('absent-tuple-row2.mjs'))
        ).toBe(true);

        // Round 27 regressions: sparse yield* beyond 8 iterations + post-sparse yield, conditional .finally() rejection,
        // multi-arg self-spread push('y', ...a, req), nested throwing helper & branching new Promise throw, and sibling tuple defaults
        expect(
          (
            await checkCode(
              'r27-sparse-yield-star-forof.mjs',
              "const s = [];\ns[128] = './absent-r27-sparse-gen.mjs';\nfunction* gen() { yield* s; yield './absent-r27-after-sparse.mjs'; }\nfor (const spec of gen()) { if (spec) await import(spec); }"
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r27-sparse-gen.mjs') ||
              m.includes('absent-r27-after-sparse.mjs')
          ).length
        ).toBe(2);

        expect(
          (
            await checkCode(
              'r27-cond-finally-both.mjs',
              [
                "const spec1 = await Promise.resolve('./absent-r27-fin-ful.mjs').finally(() => { if (process.platform === 'win32') return Promise.reject('node:fs'); });",
                'await import(spec1);',
                "await Promise.reject('./absent-r27-fin-rej.mjs').finally(() => { if (process.platform === 'win32') return Promise.reject('node:fs'); }).catch((s) => import(s));",
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r27-fin-ful.mjs') ||
              m.includes('absent-r27-fin-rej.mjs')
          ).length
        ).toBe(2);

        expect(
          (
            await checkCode(
              'r27-multi-arg-self-spread.mjs',
              "import { createRequire } from 'node:module';\nconst req = createRequire(import.meta.url);\nconst a = ['x'];\na.push('y', ...a, req);\na[3]('./absent-r27-push3.cjs');"
            )
          ).some((m: string) => m.includes('absent-r27-push3.cjs'))
        ).toBe(true);

        expect(
          (
            await checkCode(
              'r27-nested-throw-and-branch-exec.mjs',
              [
                "const failHelper = () => { throw './absent-r27-nested-throw.mjs'; };",
                "await Promise.resolve('node:path').then(() => { failHelper(); }).catch((s) => import(s));",
                "await new Promise((resolve) => { if (process.platform === 'win32') resolve('node:path'); else throw './absent-r27-exec-branch-throw.mjs'; }).catch((s) => import(s));",
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r27-nested-throw.mjs') ||
              m.includes('absent-r27-exec-branch-throw.mjs')
          ).length
        ).toBe(2);

        expect(
          (
            await checkCode(
              'r27-tuple-sibling-default.mjs',
              "const rows = [['node:path'], ['./absent-r27-tuple-def.mjs']];\nfor (const [name, spec = name] of rows) await import(spec);"
            )
          ).some((m: string) => m.includes('absent-r27-tuple-def.mjs'))
        ).toBe(true);

        // Round 28 regressions:
        // 1) Stale __thrownInfo cleared across repeated calls to same AST site
        // 2) await Promise.reject() (undefined rejection payload) triggers .catch() fallback
        // 3) 9th yielded generator element (index 8) + regular yield immediately after 8 delegated elements
        // 4) Choice callback throw metadata in .finally(cleanup)
        // 5) Executable sibling defaults [name, spec = id(name)] and [name, mod = import(name)]
        // 6) Handled .then() throw + .catch() inside async function must NOT leak into outer async rejection
        // 7) new Promise(resolve => { resolve('node:path'); throw './dead.mjs'; }) first-settlement semantics
        expect(
          (
            await checkCode(
              'r28-stale-throw-retry.mjs',
              [
                'function load(check, spec) { check(); return import(spec); }',
                "try { await load(() => { throw new Error('offline'); }, 'node:path'); } catch {}",
                "await load(() => {}, './absent-r28-retry.mjs');",
              ].join('\n')
            )
          ).some((m: string) => m.includes('absent-r28-retry.mjs'))
        ).toBe(true);

        expect(
          (
            await checkCode(
              'r28-await-empty-reject.mjs',
              [
                'async function init() { await Promise.reject(); }',
                "const spec = await init().catch(() => './absent-r28-empty-rej-fallback.mjs');",
                'await import(spec);',
              ].join('\n')
            )
          ).some((m: string) => m.includes('absent-r28-empty-rej-fallback.mjs'))
        ).toBe(true);

        expect(
          (
            await checkCode(
              'r28-ninth-yield-boundary.mjs',
              [
                'const names = [];',
                "names[8] = './absent-r28-ninth-sparse.mjs';",
                'function* plugins() { yield* names; }',
                'for (const spec of plugins()) { if (spec) await import(spec); }',
                "const eight = ['a','b','c','d','e','f','g','h'];",
                "function* afterEight() { yield* eight; yield './absent-r28-ninth-after8.mjs'; }",
                "for (const s of afterEight()) { if (s.startsWith('./')) await import(s); }",
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r28-ninth-sparse.mjs') ||
              m.includes('absent-r28-ninth-after8.mjs')
          ).length
        ).toBe(2);

        expect(
          (
            await checkCode(
              'r28-choice-finally-and-exec-defaults.mjs',
              [
                "const cleanup = process.platform === 'win32' ? () => {} : () => { throw './absent-r28-choice-fin.mjs'; };",
                "await Promise.resolve('node:path').finally(cleanup).catch((s) => import(s));",
                'const id = (x) => x;',
                "const rows1 = [['node:path'], ['./absent-r28-id-def.mjs']];",
                'for (const [name, spec = id(name)] of rows1) await import(spec);',
                "const rows2 = [['node:path'], ['./absent-r28-imp-def.mjs']];",
                'for (const [name, mod = import(name)] of rows2) await mod;',
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r28-choice-fin.mjs') ||
              m.includes('absent-r28-id-def.mjs') ||
              m.includes('absent-r28-imp-def.mjs')
          ).length
        ).toBe(3);

        expect(
          await checkCode(
            'r28-handled-throw-and-first-settlement-valid.mjs',
            [
              "async function run() { return await Promise.resolve(1).then(() => { throw './not-leaked-r28.mjs'; }).catch(() => 'node:path'); }",
              'const okSpec = await run().catch((leaked) => import(leaked));',
              "if (typeof okSpec === 'string') await import(okSpec);",
              "const settledFirst = await new Promise((resolve) => { resolve('node:path'); throw './ignored-after-resolve-r28.mjs'; }).catch((s) => import(s));",
              "if (typeof settledFirst === 'string') await import(settledFirst);",
            ].join('\n')
          )
        ).toEqual([]);

        // Round 29 regressions:
        // 1) Conditional executor choice isolation (`const exec = cond ? r => r('node:path') : r => r('./absent.mjs')`)
        // 2) Deferred `.then()` / async-after-await callbacks do NOT synchronously settle outer `new Promise`
        // 3) Single execution of destructuring default side-effects (`const [x = names.push('node:path')] = []` & assignment)
        // 4) Lazy uncalled handler generator exhaustion (both 4th and 9th elements inside registered IPC handlers)
        // 5) Callback parameter default throw (`Promise.resolve([]).then(([s = fail()]) => s).catch(s => import(s))`)
        // 6) `try { await Promise.reject(); } finally { return 'node:path'; }` overrides rejection
        // 7) Early return before unconditional settlement (`if (cond) return resolve('node:path'); resolve('node:fs'); throw './dead.mjs'`)
        expect(
          (
            await checkCode(
              'r29-cond-exec-and-deferred-settle.mjs',
              [
                "const exec = process.platform === 'win32' ? (resolve) => resolve('node:path') : (resolve) => resolve('./absent-r29-cond-exec.mjs');",
                'await import(await new Promise(exec));',
                "const specDef1 = await new Promise((resolve) => { Promise.resolve().then(() => resolve('node:path')); resolve('./absent-r29-sync-wins.mjs'); });",
                'await import(specDef1);',
                "await new Promise((resolve) => { Promise.resolve().then(() => resolve('node:path')); throw './absent-r29-sync-throw-wins.mjs'; }).catch((s) => import(s));",
                "const specDef2 = await new Promise((resolve) => { (async () => { await Promise.resolve(); resolve('node:path'); })(); resolve('./absent-r29-after-async-helper.mjs'); });",
                'await import(specDef2);',
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r29-cond-exec.mjs') ||
              m.includes('absent-r29-sync-wins.mjs') ||
              m.includes('absent-r29-sync-throw-wins.mjs') ||
              m.includes('absent-r29-after-async-helper.mjs')
          ).length
        ).toBe(4);

        expect(
          (
            await checkCode(
              'r29-single-default-exec-and-param-throw.mjs',
              [
                'const names1 = [];',
                "const [x1 = names1.push('node:path')] = [];",
                "names1.push('./absent-r29-decl-def-once.mjs');",
                'await import(names1[1]);',
                'const names2 = [];',
                'let x2;',
                "[x2 = names2.push('node:path')] = [];",
                "names2.push('./absent-r29-assign-def-once.mjs');",
                'await import(names2[1]);',
                "const failParam = () => { throw './absent-r29-param-def-throw.mjs'; };",
                'await Promise.resolve([]).then(([s = failParam()]) => s).catch((s) => import(s));',
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r29-decl-def-once.mjs') ||
              m.includes('absent-r29-assign-def-once.mjs') ||
              m.includes('absent-r29-param-def-throw.mjs')
          ).length
        ).toBe(3);

        expect(
          (
            await checkCode(
              'r29-lazy-handler-generator-fourth-and-ninth.mjs',
              [
                'export async function lazyLoadPlugins() {',
                '  const names4 = [];',
                "  names4[3] = './absent-r29-lazy-gen4.mjs';",
                '  function* gen4() { yield* names4; }',
                '  for (const s4 of gen4()) { if (s4) await import(s4); }',
                '  const names9 = [];',
                "  names9[8] = './absent-r29-lazy-gen9.mjs';",
                '  function* gen9() { yield* names9; }',
                '  for (const s9 of gen9()) { if (s9) await import(s9); }',
                '}',
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r29-lazy-gen4.mjs') ||
              m.includes('absent-r29-lazy-gen9.mjs')
          ).length
        ).toBe(2);

        expect(
          await checkCode(
            'r29-finally-override-and-early-return-settle-valid.mjs',
            [
              "async function initOverride() { try { await Promise.reject(); } finally { return 'node:path'; } }",
              "const s1 = await initOverride().catch(() => './unreachable-r29-finally-override.mjs');",
              'await import(s1);',
              "const s2 = await new Promise((resolve) => { if (process.platform === 'win32') return resolve('node:path'); resolve('node:fs'); throw './unreachable-r29-after-early-ret.mjs'; }).catch((e) => import(e));",
              "if (typeof s2 === 'string') await import(s2);",
            ].join('\n')
          )
        ).toEqual([]);

        // Round 30 regressions:
        // 1) Early return inside sync & async helpers must NOT unconditionally settle outer executor
        // 2) Conditional & dynamic destructuring defaults isolate settlement state across alternatives
        // 3) Computed destructuring keys & member targets execute in left-to-right JS order after preceding defaults
        // 4) Direct deferred resolver callbacks (`.then(resolve)` / `.catch(resolve)`) do not settle synchronously
        // 5) Conditional synchronous helper dispatch (`const f = cond ? () => resolve('a') : () => resolve('b'); f()`)
        // 6) Default side effects across choice alternatives (`cond ? [] : [undefined]`) snapshot/merge without double push
        // 7) Per-generator-instance step budgets (`plugins([...]); plugins(names)`)
        // 8) Deferred outcomes discarded when synchronous settlement wins (`Promise.resolve().then(() => resolve('./dead.mjs')); resolve('node:path')`)
        expect(
          (
            await checkCode(
              'r30-helper-early-ret-and-cond-helper-and-direct-deferred.mjs',
              [
                "const s1 = await new Promise((resolve) => { function fast() { if (process.platform !== 'win32') return; resolve('node:path'); } fast(); resolve('./absent-r30-sync-helper-ret.mjs'); });",
                'await import(s1);',
                "const s2 = await new Promise((resolve) => { async function fastA() { if (process.platform !== 'win32') return; resolve('node:path'); } void fastA(); resolve('./absent-r30-async-helper-ret.mjs'); });",
                'await import(s2);',
                "const s3 = await new Promise((resolve) => { Promise.resolve('node:path').then(resolve); resolve('./absent-r30-direct-then-res.mjs'); });",
                'await import(s3);',
                "const s4 = await new Promise((resolve) => { Promise.reject('node:path').catch(resolve); resolve('./absent-r30-direct-catch-res.mjs'); });",
                'await import(s4);',
                "const s5 = await new Promise((resolve) => { const f = process.platform === 'win32' ? () => resolve('node:path') : () => resolve('./absent-r30-cond-helper.mjs'); f(); });",
                'await import(s5);',
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r30-sync-helper-ret.mjs') ||
              m.includes('absent-r30-async-helper-ret.mjs') ||
              m.includes('absent-r30-direct-then-res.mjs') ||
              m.includes('absent-r30-direct-catch-res.mjs') ||
              m.includes('absent-r30-cond-helper.mjs')
          ).length
        ).toBe(5);

        expect(
          (
            await checkCode(
              'r30-destructuring-settle-order-and-reused-gen.mjs',
              [
                "const s1 = await new Promise((resolve) => { const [x = resolve('node:path')] = process.platform === 'win32' ? [] : [1]; resolve('./absent-r30-cond-def-settle.mjs'); });",
                'await import(s1);',
                'const ord1 = [];',
                "const { x = ord1.push('./absent-r30-comp-order-decl.mjs'), [ord1.push('node:path')]: y } = {};",
                'await import(ord1[0]);',
                'const ord2 = [];',
                'const box = {};',
                "[box[ord2.push('./absent-r30-comp-order-assign.mjs')] = ord2.push('node:path')] = [];",
                'await import(ord2[0]);',
                'const altNames = [];',
                "const [z = altNames.push('node:path')] = process.platform === 'win32' ? [] : [undefined];",
                "altNames.push('./absent-r30-alt-def-merge.mjs');",
                'await import(altNames[1]);',
                'function* plugins(xs) { yield* xs; }',
                "for (const p of plugins(['node:path', 'node:fs', 'node:url'])) await import(p);",
                'const names9 = [];',
                "names9[8] = './absent-r30-reused-gen9.mjs';",
                'for (const p of plugins(names9)) { if (p) await import(p); }',
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r30-cond-def-settle.mjs') ||
              m.includes('absent-r30-comp-order-decl.mjs') ||
              m.includes('absent-r30-comp-order-assign.mjs') ||
              m.includes('absent-r30-alt-def-merge.mjs') ||
              m.includes('absent-r30-reused-gen9.mjs')
          ).length
        ).toBe(5);

        expect(
          await checkCode(
            'r30-sync-settle-discards-deferred-valid.mjs',
            [
              "const s1 = await new Promise((resolve) => { Promise.resolve().then(() => resolve('./ignored-r30-deferred-then.mjs')); resolve('node:path'); });",
              'await import(s1);',
              "const s2 = await new Promise((resolve) => { (async () => { await Promise.resolve(); resolve('./ignored-r30-deferred-async.mjs'); })(); resolve('node:fs'); });",
              'await import(s2);',
            ].join('\n')
          )
        ).toEqual([]);

        // Round 32 regressions (P1-01..P1-06 + async helper rejection, nested/conditional helper throw, destructuring source-read order):
        expect(
          (
            await checkCode(
              'r32-settlement-nested-sync-and-early-return.mjs',
              [
                "const s1 = await new Promise((resolve) => { Promise.resolve().then(() => resolve('./absent-r32-p1-01-then.mjs')); if (process.platform === 'linux') return; resolve('node:path'); });",
                'await import(s1);',
                "try { await new Promise((resolve, reject) => { Promise.resolve().then(() => reject('./absent-r32-p1-01-rej.mjs')); if (process.platform === 'linux') return; resolve('node:path'); }); } catch (e) { await import(e); }",
                "const s3 = await new Promise(async (resolve) => { if (process.platform === 'linux') { await Promise.resolve(); resolve('./absent-r32-p1-01-await.mjs'); return; } resolve('node:path'); });",
                'await import(s3);',
                "const s4 = await new Promise((resolve) => { new Promise((done) => { resolve('./absent-r32-p1-02-nested-prom.mjs'); done(); }); resolve('node:path'); });",
                'await import(s4);',
                "function* genStep(resolve) { resolve('./absent-r32-p1-02-gen-next.mjs'); yield 1; }",
                "const s5 = await new Promise((resolve) => { genStep(resolve).next(); resolve('node:path'); });",
                'await import(s5);',
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r32-p1-01-then.mjs') ||
              m.includes('absent-r32-p1-01-rej.mjs') ||
              m.includes('absent-r32-p1-01-await.mjs') ||
              m.includes('absent-r32-p1-02-nested-prom.mjs') ||
              m.includes('absent-r32-p1-02-gen-next.mjs')
          ).length
        ).toBe(5);

        expect(
          (
            await checkCode(
              'r32-array-push-catch-mutations-captured-refs-and-gen17.mjs',
              [
                'const names1 = [];',
                "const [_v1 = names1.push('node:path')] = process.platform === 'linux' ? [] : [1];",
                "names1.push('./absent-r32-p1-03-branch.mjs');",
                'await import(names1[1]);',
                'const names2 = [];',
                "const [_v2 = names2.push('node:path')] = globalThis.__r32UnkArr ?? [];",
                "names2.push('./absent-r32-p1-03-dyn.mjs');",
                'await import(names2[1]);',
                "const cfg1 = { module: 'node:path' };",
                "const select1 = process.platform === 'linux' ? () => { cfg1.module = './absent-r32-p1-04-throw.mjs'; throw Error(); } : () => {};",
                'try { select1(); } catch { await import(cfg1.module); }',
                "let key = 'other';",
                "const plugins = { main: './absent-r32-p1-05-key.mjs' };",
                "function fallbackKey() { key = 'main'; return 'node:path'; }",
                '[plugins[key] = fallbackKey()] = [];',
                'await import(plugins.main);',
                "let targetObj = { main: 'init' };",
                "const realObj = { main: './absent-r32-p1-05-obj.mjs' };",
                '[targetObj.main = ((targetObj = realObj), \'node:path\')] = [];',
                'await import(realObj.main);',
                'function* iterGen(x) { yield x; }',
                "for (let i = 0; i < 18; i += 1) iterGen('node:path');",
                "iterGen('node:path'); iterGen('node:path'); iterGen('node:path'); iterGen('node:path');",
                "iterGen('node:path'); iterGen('node:path'); iterGen('node:path'); iterGen('node:path');",
                "iterGen('node:path'); iterGen('node:path'); iterGen('node:path'); iterGen('node:path');",
                "iterGen('node:path'); iterGen('node:path'); iterGen('node:path'); iterGen('node:path');",
                "iterGen('node:path');",
                "for (const s of iterGen('./absent-r32-p1-06-gen17.mjs')) await import(s);",
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r32-p1-03-branch.mjs') ||
              m.includes('absent-r32-p1-03-dyn.mjs') ||
              m.includes('absent-r32-p1-04-throw.mjs') ||
              m.includes('absent-r32-p1-05-key.mjs') ||
              m.includes('absent-r32-p1-05-obj.mjs') ||
              m.includes('absent-r32-p1-06-gen17.mjs')
          ).length
        ).toBe(6);

        expect(
          (
            await checkCode(
              'r32-async-rej-nested-throw-and-source-read-order.mjs',
              [
                "async function failAsync() { throw './absent-r32-pre-async-rej.mjs'; }",
                'async function wrapAsync() { return await failAsync(); }',
                'try { await wrapAsync(); } catch (e) { await import(e); }',
                "const condLeaf = process.platform === 'linux' ? () => { throw './absent-r32-pre-nested-throw.mjs'; } : () => 'node:path';",
                'function midThrow() { return condLeaf(); }',
                'try { midThrow(); } catch (e) { await import(e); }',
                "const srcArr = ['node:path'];",
                'const dst1 = {};',
                "[dst1[(srcArr[0] = './absent-r32-pre-arr-order.mjs', 'k')]] = srcArr;",
                'await import(dst1.k);',
                "const srcObj = { k: 'node:path' };",
                'const dst2 = {};',
                "({ k: dst2[(srcObj.k = './absent-r32-pre-obj-order.mjs', 'm')] } = srcObj);",
                'await import(dst2.m);',
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r32-pre-async-rej.mjs') ||
              m.includes('absent-r32-pre-nested-throw.mjs') ||
              m.includes('absent-r32-pre-arr-order.mjs') ||
              m.includes('absent-r32-pre-obj-order.mjs')
          ).length
        ).toBe(4);

        // Round 33 regressions:
        // 1) Exceptional snapshots run intervening `finally` mutations (both detection and valid replacement control)
        // 2) Unawaited `.then/.catch/.finally` & post-`await` callbacks do not overwrite synchronous import paths, while `await p.then(...)` updates cleanly
        // 3) Large fixed-length array spreads (>128 dense & sparse) preserve exact indexed dependencies
        // 4) Generator `.next(arg)` resume values, early `return` vs `yield`, branch generator state, rest target order, and variable-length spread offsets
        const dense128Prefix = Array.from({ length: 128 }, () => "'node:path'").join(',');
        expect(
          (
            await checkCode(
              'r33-finally-deferred-large-spread-and-gen-resume.mjs',
              [
                "let sFin = 'node:path';",
                "try { try { throw 1; } finally { sFin = './absent-r33-p1-01-finally.mjs'; } } catch { await import(sFin); }",
                "let sDef = './absent-r33-p1-02-unawaited-then.mjs';",
                "export async function runUnawaitedThen() { Promise.resolve().then(() => { sDef = 'node:path'; }); await import(sDef); }",
                `const bigDense = [${dense128Prefix}, './absent-r33-p1-03-dense128.mjs'];`,
                'const outDense = []; outDense.push(...bigDense); await import(outDense[128]);',
                "const bigSparse = ['node:path', 'node:url']; bigSparse[128] = './absent-r33-p1-03-sparse128.mjs';",
                'const outSparse = []; outSparse.push(...bigSparse); await import(outSparse[128]);',
                "function* echoGen() { const r = yield 'init'; yield r; }",
                "const itEcho = echoGen(); itEcho.next(); await import(itEcho.next('./absent-r33-gen-arg.mjs').value);",
                "const restSrc = ['node:path']; const restDst = {}; [...restDst[(restSrc[0] = './absent-r33-arr-rest.mjs', 'list')]] = restSrc; await import(restDst.list[0]);",
                "const varArr = []; if (process.platform !== 'linux') varArr.push('node:path'); const nLen = varArr.push('./absent-r33-arr-len.mjs'); await import(varArr[nLen - 1]);",
              ].join('\n')
            )
          ).filter(
            (m: string) =>
              m.includes('absent-r33-p1-01-finally.mjs') ||
              m.includes('absent-r33-p1-02-unawaited-then.mjs') ||
              m.includes('absent-r33-p1-03-dense128.mjs') ||
              m.includes('absent-r33-p1-03-sparse128.mjs') ||
              m.includes('absent-r33-gen-arg.mjs') ||
              m.includes('absent-r33-arr-rest.mjs') ||
              m.includes('absent-r33-arr-len.mjs')
          ).length
        ).toBe(7);

        expect(
          await checkCode(
            'r33-finally-and-awaited-then-and-dense128-valid-controls.mjs',
            [
              "let s1 = './unreachable-r33-finally-overwritten.mjs';",
              "try { try { throw 1; } finally { s1 = 'node:path'; } } catch { await import(s1); }",
              "let s2 = './unreachable-r33-awaited-then-overwritten.mjs';",
              "export async function runAwaitedThen() { await Promise.resolve().then(() => { s2 = 'node:url'; }); await import(s2); }",
              `const bigValid = [${dense128Prefix}, 'node:fs'];`,
              'const outValid = []; outValid.push(...bigValid); await import(outValid[128]);',
            ].join('\n')
          )
        ).toEqual([]);
      }
    },
    180000
  );

  it(
    'checks Round 33–35 lazy IPC imports against Electron, the verifier and Arch staging',
    async () => {
      const tmp = makeTempDir('meridian-s5-lazy-');
      cleanupDirs.push(tmp);
      const dense = Array(128).fill('@V').join(',');
      const params = Array.from({ length: 131 }, (_, i) => `p${i}`).join(',');
      // Each @M becomes a distinct absent file. @V is always a valid builtin.
      // Round 35 pairs use identical control flow, reversing only the two specifiers.
      const round35 = {
        addend: "let s=@M;const x=async()=>s+await '';const p=x();s=@V;await import(await p)",
        prop: "let o={m:@M};const f=async()=>o[await 'm'];const p=f();o={m:@V};await import(await p)",
        template: "let s=@M;async function f(){return `${s}${(await 0,'')}`}const p=f();s=@V;await import(await p)",
        raceChoiceItem: "const p=Promise.resolve().then(()=>@V);const x=process.platform==='linux'?@M:p;await import(await Promise.race([x,@V]))",
        anyChoiceItem: "const p=Promise.resolve().then(()=>@V);const x=process.platform==='linux'?@M:p;await import(await Promise.any([x,@V]))",
        allChoiceErr: "const p=Promise.resolve().then(()=>@V);const x=process.platform==='linux'?Promise.reject(@M):p;try{await Promise.all([x,Promise.reject(@V)])}catch(e){await import(e)}",
        choiceDelay: "let s=@M;const p=Promise.resolve().then(()=>0).then(()=>s=@V);await Promise.resolve(process.platform==='linux'?0:p);await import(s)",
        ctorChoiceWait: "let s=@M;const p=Promise.resolve().then(()=>0).then(()=>s=@V);await new Promise(r=>r(process.platform==='linux'?0:p));await import(s)",
        raceChoiceWait: "let s=@M;const p=Promise.resolve().then(()=>0).then(()=>0).then(()=>s=@V);await Promise.race(process.platform==='linux'?[0]:[p]);await import(s)",
        choiceNever: "const p=new Promise(()=>{});const x=process.platform==='linux'?@M:p;await import(await Promise.resolve(x))",
        choiceNeverAll: "const p=new Promise(()=>{});const x=process.platform==='linux'?[@M]:[p];const [s]=await Promise.all(x);await import(s)",
        guardNever: "const slow = new Promise(()=>{}); await (process.platform==='linux'?0:slow); await import(@M)",
        guardReject: "const slow = new Promise(()=>{}); try{await Promise.resolve(process.platform==='linux'?Promise.reject(@M):slow)}catch(e){await import(e)}",
        guardAll: "const p=new Promise(()=>{}); const x=process.platform==='linux'?@M:p;const [s]=await Promise.all([x]);await import(s)",
        genAwaitOrder: "let s=@V;async function* a(){yield 1;yield s}const it=a(); const next=it.next.bind(it);const x=next();const y=next();s=@M;await import((await y).value)",
        genConcurrentProm: "let s=@V;async function* g(){yield 1;yield s}const it=g();const p=Promise.all([it.next(),it.next()]);s=@M;await import((await p)[1].value)",
        genReject: "async function* g(){try{yield Promise.reject(@M)}catch(e){yield e}}const it=g();await import((await it.next()).value)",
        loopTiming2: "let s=@V;async function f(){for(const x of [1,2]){await 0}return s}const p=f();await 0;s=@M;await import(await p)",
        loopTiming: "let s=@V;async function f(){for(let i=0;i<2;i++){await 0}return s}const p=f();await 0;s=@M;await import(await p)",
        thenableGet: "const x={get then(){return resolve=>resolve(@M)}}; await import(await new Promise(r=>r(x)))",
        allGenerator: "function* g(){yield Promise.resolve(@M)}const [s]=await Promise.all(g());await import(s)",
        timeout: "await new Promise(r=>setTimeout(r,0));await import(@M)",
        immediate: "await new Promise(r=>setImmediate(r));await import(@M)",
        nextTick: "await new Promise(r=>process.nextTick(r));await import(@M)",
        delayCatch: "try{await new Promise((r,j)=>setTimeout(j,0))}catch{await import(@M)}",
        delayFinally: "try{await new Promise(r=>setTimeout(r,1))}finally{await import(@M)}",
        delayValue: "const x=@M;await new Promise(r=>setTimeout(r,0));await import(x)",
        delayNested: "async function wait(){await new Promise(r=>setTimeout(r,0))}await wait(); await import(@M)",
        delayGen: "async function* g(){await new Promise(r=>setTimeout(r,0));yield @M}for await(const s of g())await import(s)",
        delayCtor: "const p=new Promise(r=>setImmediate(r));await new Promise(r=>r(p));await import(@M)",
        delayAll: "await Promise.all([new Promise(r=>setTimeout(r,0))]);await import(@M)",
        delayRace: "await Promise.race([new Promise(r=>setTimeout(r,0))]);await import(@M)",
        delayAny: "await Promise.any([new Promise(r=>setTimeout(r,0))]);await import(@M)",
        delayThenable: "await {then(resolve){setImmediate(resolve)}};await import(@M)",
        immediatePromise: "let s=@V;await new Promise(r=>setImmediate(()=>{s=@M;r()}));await import(s)",
        choiceConditional2: "let r;const p=new Promise(r1=>r=r1);if(process.platform!=='linux')r(@V);else r(@M);await import(await p)",
        asyncChoose: "const x=process.platform==='linux'?0:1;async function f(){if(x)return new Promise(()=>{});return @M}await import(await f())",
        promiseRaceBranch: "const x=process.platform==='linux'?0:1;async function f(){if(x)await 0;return @M}await import(await Promise.race([f(),@V]))",
        promiseCombinatorAlt: "const arr=process.platform==='linux'?[@M]:[];await import(await Promise.race(arr))",
        choiceArrayEmpty: "const a=process.platform==='linux'?[Promise.resolve(@M)]:[];const s=await Promise.race(a);await import(s)",
        holeSuffix: "const a=process.platform==='linux'?[]:[@V];const b=[@V,undefined];const r=[...a,...a,...b];await import(r[1]??@M)",
        holeSuffix2: "const a=process.platform==='linux'?[]:[@V];const b=[@V,,];const r=[...a,...a,...b];await import(r[1]??@M)",
        holeSuffix3: "const a=process.platform==='linux'?[]:[@V];const b=[@V,undefined];function f(x,s=@M){return import(s)}await f(...a,...a,...b)",
        holeSuffix4: "const a=process.platform==='linux'?[]:[@V];const b=[@V,undefined];const r=[];r.push(...a,...a,...b);await import(r[1]??@M)",
        mixed1: "const a=process.platform==='linux'?[]:[@V];const b=process.platform==='linux'?[]:[@V];const c=[@V,undefined];await import([...a,...b,...c][1]??@M)",
        mixed2: "const a=process.platform==='linux'?[]:[@V];const b=process.platform==='linux'?[]:[@V];const c=[@V,,];function f(...args){return import(args[1]??@M)}await f.apply(null,[...a,...b,...c])",
        genOpt: "function* g(){yield @M}const a=process.platform==='linux'?g():[@V];await import([...a][0])",
        genOpt2: "function* g(){yield @M}function* h(){yield @V}const a=process.platform==='linux'?g():h();await import([...a][0])",
      };
      const adversarial = {
        reentrant: "const p=new Promise((r,j)=>r({get then(){j(@V);return f=>f(@M)}}));try{await import(await p)}catch(e){if(typeof e==='string')await import(e);else throw e}",
        reentrantExternal: "const {promise,resolve,reject}=Promise.withResolvers();resolve({get then(){reject(@V);return f=>f(@M)}});await import(await promise.catch(x=>x))",
        loopCaptured: "let f;for(let i=0;i<2;i++){await 0;if(i===1)f=()=>i===1?@M:@V}await import(f())",
        callableThen: "class A{get then(){return r=>r(@M)}}await import(await new A())",
        nestedAsync: "async function* a(){yield await Promise.resolve(@M)} async function* b(){yield* a()} for await(const s of b()) await import(s)",
        breakAsync: "let s=@V;async function* a(){try{yield 1; s=@V}finally{await 0;s=@M}}for await(const x of a()){break}await import(s)",
        returnAsync: "let s=@V; async function* g(){try{yield 1}finally{await 0;s=@M}}async function f(){for await(const x of g()){return x} s=@V}await f();await import(s)",
        retFinally: "async function* g(){try{yield 1}finally{yield @M}}const it=g();await it.next();await import((await it.return(@V)).value)",
        withResolvers: "const {promise,resolve,reject}=Promise.withResolvers();setImmediate(resolve,@M);setTimeout(reject,20,@V);await import(await promise)",
        privateStatic: "class Loader{static #m;static{this.#m=@M}static async get(){await 0;return this.#m}}await import(await Loader.get())",
        getterDestructure: "let s=@V;const {a,b}= {get a(){s=@M;return 1},get b(){return s}};await import(b)",
        getterThrows: "const x={get then(){throw @M}};try{await x}catch(e){await import(e)}",
        getterTime: "let s=@M;const x={get then(){const v=s;return r=>r(v)}};const p=Promise.resolve(x);s=@V;await import(await p)",
        compound: "let x={v:@V},y=x;const f=async()=>x[await 'v']=await @M;const p=f();x={v:@V};await p;await import(y.v)",
        genApply: "function* g(){yield @V} function f(s=@M){return import(s)} await f.apply(null,g())",
        genReflect: "function* g(){yield @V} function f(s=@M){return import(s)} await Reflect.apply(f,null,g())",
        recursion: "function f(n){if(n===0)return @M;return f(n-1)}await import(f(9))",
        loopBreak: "let s=@V;for(let i=0;i<4;i++){if(i===2)break;await 0;s=i===1?@M:@V}await import(s)",
        doProbe: "let s=@V;async function f(){let i=0;do{await 0}while(++i<2);return s}const p=f();await 0;s=@M;await import(await p)",
        whileProbe: "let s=@V;async function f(){let i=0;while(i++<2){await 0};return s}const p=f();await 0;s=@M;await import(await p)",
        inProbe: "let s=@V;async function f(){for(const i in {x:1,y:2}){await 0};return s}const p=f();await 0;s=@M;await import(await p)",
        cjs: "const {createRequire}=await import('node:module');const require=createRequire(import.meta.url);const tool=require('./tool.cjs');await import(tool.pick(@M,@V))",
        unknownIf: "const {promise,resolve}=Promise.withResolvers();const c=process.env.MERIDIAN_EMPTY_FLAG;if(c)resolve(@V);else resolve(@M);await import(c?@M:await promise)",
        unknownSwitch: "let r;const p=new Promise(f=>r=f);switch(process.env.MERIDIAN_EMPTY_FLAG){case 'yes':setImmediate(r,@M);break;default:r(@M)}await import(await p)",
        unknownRace: "const x=process.env.MERIDIAN_EMPTY_FLAG?new Promise(()=>{}):@M;await import(await Promise.race([x,@M]))",
        externalCallback: "const t=new EventTarget();const p=new Promise(r=>t.addEventListener('ok',()=>r(@M)));t.dispatchEvent(new Event('ok'));await import(await p)",
        externalReject: "const t=new EventTarget();const p=new Promise((_,j)=>t.addEventListener('bad',j));t.dispatchEvent(new Event('bad'));try{await p}catch{await import(@M)}",
        microtaskTimer: "let s=@V;setTimeout(()=>queueMicrotask(()=>s=@M),0);await new Promise(r=>setTimeout(r,0));await import(s)",
      };
      const missing = {
        ...adversarial,
        ...round35,
        // Logical assignments and choice values
        nullLoad: `let plugin=null; plugin??=await import(@M)`,
        nullField: `const state={plugin:null}; state.plugin??=await import(@M)`,
        nullIndex: `const state=[null]; state[0]??=await import(@M)`,
        nullSpec: `let s=null; s??=@M; await import(s)`,
        nullAssign: `let s=@V; let mod=null; mod??=(s=@M); await import(s)`,
        fnFallback: `let plugin=process.platform==='linux'?undefined:()=>{}; plugin||=await import(@M)`,
        fnFallback2: `let plugin=process.platform==='linux'?undefined:()=>{}; plugin??=await import(@M)`,
        logical: `let s=process.platform==='linux'?null:false; await import((s??@M)||@V)`,
        conditional: `let s=@V; let x=process.platform==='linux'?false:true; x||=(s=@M); await import(s)`,
        // Abrupt completions inside finally
        throwFin: `try { try {} finally {throw @M} } catch (e) {await import(e)}`,
        throwCatchFin: `try { try {throw 0} catch {} finally {throw @M} } catch (e) {await import(e)}`,
        throwAwait: `try {try {await Promise.resolve()} finally {throw @M}} catch(e){await import(e)}`,
        finBoth: `let s=@V; async function f(){try{if(process.platform==='linux'){s=@M; throw 1}}finally{throw s}} try{await f()}catch(e){await import(e)}`,
        finReturn: `let s=@V; function f(){try{if(process.platform==='linux'){s=@M; throw 1}}finally{return s}} await import(f())`,
        // Deferred reads and writes
        obj: `const o={s:@V,x:0}; const p=Promise.resolve().then(()=>{o.x=1}); o.s=@M; await p; await import(o.s)`,
        arr: `const a=[@V,0]; const p=Promise.resolve().then(()=>{a[1]=1}); a[0]=@M; await p; await import(a[0])`,
        asyncobj: `const o={s:@V,x:0}; async function f(){await 0; o.x=1} const p=f(); o.s=@M; await p; await import(o.s)`,
        catchobj: `const o={s:@V,x:0}; const p=Promise.reject(1).catch(()=>{o.x=1}); o.s=@M; await p; await import(o.s)`,
        finobj: `const o={s:@V,x:0}; const p=Promise.resolve().finally(()=>{o.x=1}); o.s=@M; await p; await import(o.s)`,
        snoop: `let s=@M; const p=Promise.resolve().then(()=>{s=@M}); s=@V; await p; await import(s)`,
        sread: `let s=@V; const p=Promise.resolve().then(()=>s); s=@M; await import(await p)`,
        asyncSnoop: `let s=@M; async function f(){await 0; s=@M} const p=f(); s=@V; await p; await import(s)`,
        readAfter: `let s=@V; async function f(){const x=await 0; return s} const p=f(); s=@M; await import(await p)`,
        lateRej: `let s=@V; const p=Promise.reject(1).catch(()=>s); s=@M; await import(await p)`,
        asyncRead: `let s=@V; async function f(){await 0; return s} const p=f(); s=@M; await import(await p)`,
        asyncArr: `const a=[@V,0]; async function f(){await 0; a[1]=3} const p=f(); a[130]=@M; await p; await import(a[130])`,
        asyncDel: `const o={s:@V}; async function f(){await 0; delete o.s} const p=f(); o.s=@V; await p; await import(o.s??@M)`,
        asyncLen: `const a=[@V]; async function f(){await 0; a.length=1} const p=f(); a[1]=@V; await p; await import(a[1]??@M)`,
        asyncPush: `const a=[]; async function f(){await 0; a.push(@M)} const p=f(); a.push(@V); await p; await import(a[1])`,
        finallyReject: `let s=@V; try{await Promise.resolve().finally(async()=>{await 0; s=@M; throw 1})}catch{await import(s)}`,
        nested: `let s=@V; const p=Promise.resolve().then(()=>Promise.resolve().then(()=>s)); s=@M; await import(await p)`,
        all: `const a=await Promise.all([Promise.resolve().then(()=>@M)]); await import(a[0])`,
        assignmentAwait: `let s=@V; let k; async function f(){k=await 1; return s} const p=f(); s=@M; await import(await p)`,
        spreadAll: `const a=[]; a[130]=Promise.resolve(@M); const b=await Promise.all(a); await import(b[130])`,
        // Synchronous exits and conditional suspension
        asyncLocal: `let s=@V; async function later(){if(process.platform!=='linux')await 0; s=@M}later(); await import(s)`,
        asyncBranches: `let s=@V; async function later(){if(process.platform!=='linux'){await 0; return; }s=@M}later(); await import(s)`,
        asyncChoice: `let s=@V; async function later(){if(process.platform==='linux'){s=@M; return; } await 0}later(); await import(s)`,
        asyncCaller: `let s=@V;  async function later(){s=@M; await 0; s=@V}later(); await import(s)`,
        asyncFul: `let s=@V; async function f(){await 0; if(process.platform==='linux'){s=@M; return}s=@V} await f(); await import(s)`,
        asyncThrow: `let s=@V; async function f(){if(process.platform==='linux'){s=@M; throw 1} await 0}f().catch(()=>{}); await import(s)`,
        forAwait: `let s=@V; async function f(){if(process.platform!=='linux')for await(const x of []){}s=@M}f(); await import(s)`,
        syncChoice: `let s=@V; function f(){if(process.platform==='linux'){s=@M; return; }s=@V}f(); await import(s)`,
        // Reaction order and alternative settlements
        catchPre: `let s=@V; Promise.resolve().then(()=>s=@M); await Promise.reject(1).catch(()=>import(s))`,
        thenPending: `let s=@V; Promise.resolve().then(()=>s=@M); await Promise.resolve().then(()=>import(s))`,
        catchPending: `let s=@V; Promise.resolve().then(()=>s=@M); await Promise.reject(0).then(null,()=>import(s))`,
        catchPending2: `let s=@V; Promise.resolve().then(()=>s=@M); await Promise.reject(0).finally(()=>import(s))`,
        maybeCatch: `let s=@V; Promise.resolve().then(()=>s=@M); await new Promise((r,j)=>process.platform==='linux'?j(1):r()).catch(()=>import(s))`,
        maybeThen: `let s=@V; Promise.resolve().then(()=>s=@M); await new Promise((r,j)=>process.platform==='linux'?j(1):r()).then(null,()=>import(s))`,
        maybeSuccess: `let s=@V; Promise.resolve().then(()=>s=@M); await new Promise((r,j)=>process.platform==='linux'?r():j(1)).then(()=>import(s))`,
        delayed: `let s=@M; Promise.resolve().then(()=>0).then(()=>s=@V); await 0; await import(s)`,
        conditionalJob: `let s=@M; if(process.platform!=='linux')Promise.resolve().then(()=>s=@V); await 0; await import(s)`,
        // Generator state across suspensions and branches
        thenGen: `function* g(){yield @V; yield @M} const it=g(); Promise.resolve().then(()=>it.next()); await 0; await import(it.next().value)`,
        thenGen2: `function* g(){yield @V; yield @M} const it=g(); await Promise.resolve().then(()=>it.next()); await import(it.next().value)`,
        andGen: `function* g(){yield @M; yield @V} const it=g(); if(process.platform!=='linux')it.next(); await import(it.next().value)`,
        divergeGen: `function* g(){yield @V; const s=yield @V; yield s} const it=g(); it.next(); if(process.platform==='linux')it.next(@V); else it.next(@V); await import(it.next(@M).value)`,
        cg: `function* g(){let s=yield @V; yield s} const it=g(); it.next(); await import(it.next(@M).value)`,
        genFrame: `function* g(){let s=@M; yield @V; yield s} const it=g(); Promise.resolve().then(()=>it.next()); await 0; await import(it.next().value)`,
        genReturn: `let s=@V; function* g(){try{yield 0}finally{s=@M}} const it=g(); it.next(); Promise.resolve().then(()=>it.return()); await 0; await import(s)`,
        genSame: `let s=@V; function* g(){const x=s; yield 1; yield x} const it=g(); if(process.platform!=='linux')it.next(); else{s=@M; it.next()} await import(it.next().value)`,
        genReturnValue: `function* g(){yield @V} const it=g(); it.next(); await import(it.return(@M).value)`,
        // Dense, sparse and optional spreads
        spreadArg: `function load(...args){return import(args[128])} const a=[@V]; a[128]=@M; await load(...a)`,
        spreadDense: `function load(...args){return import(args[128])} const a=[${dense},@M]; await load(...a)`,
        restArgs: `const a=[]; if(process.platform!=='linux')a.push(@V);  function f(...args){return import(args[0])} await f(...a,@M)`,
        call: `const x=[]; x[130]=@M; function f(...a){return import(a[130])} await f.call(null,...x)`,
        apply: `const x=[]; x[130]=@M; function f(...a){return import(a[130])} await f.apply(null,x)`,
        reflect: `const x=[]; x[130]=@M; function f(...a){return import(a[130])} await Reflect.apply(f,null,x)`,
        bind: `const x=[]; x[130]=@M; function f(...a){return import(a[130])} await f.bind(null,...x)()`,
        position: `const x=[]; x[130]=@M; function f(${params}){return import(p130)} await f(...x)`,
        mixedBound: `function f(a,...b){return import(b[129])} const x=[]; x[129]=@M; await f.bind(null,1,...x)()`,
        spreadGen: `function* f(...a){yield a[130]} const x=[]; x[130]=@M; const it=f(...x); x[130]=@V; await import(it.next().value)`,
        varCall: `function f(x){return import(x)} const a=[]; if(process.platform!=='linux')a.push(@V); await f(...a,@M)`,
        argChoice: `const a=process.platform==='linux'?[@M]:[@V]; function f(...a){return import(a[0])} await f(...a)`,
        spreadApply: `const a=process.platform==='linux'?[@M]:[@V]; function f(...xs){return import(xs[0])} await f.apply(null,a)`,
        varBind: `function f(...a){return import(a[0])} const a=[]; if(process.platform!=='linux')a.push(@V); await f.bind(null,...a)(@M)`,
        // Round 34 — FIFO reactions, adoption, nested suspension and spreads
        queue1: `let s=@V; Promise.resolve().then(()=>0).then(()=>s=@M); await Promise.resolve().then(()=>0); await import(s)`,
        queue2: `let s=@V; Promise.resolve().then(()=>0).then(()=>s=@M); await Promise.all([1]); await import(s)`,
        queue3: `let s=@V; const p=Promise.resolve().then(()=>1); p.then(()=>s=@M); await p; await import(s)`,
        queue4: `let s=@V; Promise.resolve().then(()=>{Promise.resolve().then(()=>s=@M)}); await Promise.resolve().then(()=>0); await import(s)`,
        queue7: `let s=@V; const p=Promise.resolve().then(()=>1); p.then(()=>s=@M); await p.then(); await import(s)`,
        genAdvance: `function* g(){yield @V;yield @M}const it=g();const p=Promise.resolve().then(()=>1);p.then(()=>it.next());await p;await import(it.next().value)`,
        rejectEarly: `let s=@M; const a=Promise.resolve().then(()=>0).then(()=>0).then(()=>s=@V);try{await Promise.all([a,Promise.reject(1)])}catch{await import(s)}`,
        raceEarly: `let s=@M; const a=Promise.resolve().then(()=>0).then(()=>0).then(()=>s=@V); await Promise.race([a,1]);await import(s)`,
        anyEarly: `let s=@M; const a=Promise.resolve().then(()=>0).then(()=>0).then(()=>s=@V); await Promise.any([a,1]);await import(s)`,
        promiseCtor: `const p=Promise.resolve().then(()=>@M);const q=new Promise(r=>r(p));await import(await q)`,
        promiseCtor2: `const q=new Promise(r=>r(Promise.resolve().then(()=>@M)));await import(await q)`,
        adoptRej: `const p=Promise.resolve().then(()=>{throw @M}); const q=new Promise(r=>r(p)); try{await q}catch(e){await import(e)}`,
        allChoice: `const a=process.platform==='linux'?[Promise.resolve().then(()=>@M)]:[@V];const b=await Promise.all(a);await import(b[0])`,
        choiceAll: `const p=Promise.resolve().then(()=>@M);const a=process.platform==='linux'?[p]:[@V];const b=await Promise.all(a);await import(b[0])`,
        choiceAny: `const p=Promise.resolve().then(()=>@M);const a=process.platform==='linux'?[p]:[@V];await import(await Promise.any(a))`,
        choiceRace: `const p=Promise.resolve().then(()=>@M);const a=process.platform==='linux'?[p]:[@V];await import(await Promise.race(a))`,
        choiceResolve: `const p=Promise.resolve().then(()=>@M); const q=Promise.resolve(process.platform==='linux'?p:@V); await import(await q)`,
        tryawait: `let s=@V; async function f(){try{await 0;return s}finally{}}const p=f();s=@M;await import(await p)`,
        arrow: `let s=@V; const f=async()=> (await 0,s);const p=f();s=@M;await import(await p)`,
        nestedAwait: `let s=@V; async function f(){{await 0;return s}}const p=f();s=@M;await import(await p)`,
        tryfinally: `let s=@V; async function f(){try{await 0}finally{await import(s)}}const p=f();s=@M;await p`,
        returnAwait: `let s=@V; async function f(){return (await 0,s)}const p=f();s=@M;await import(await p)`,
        objAw: `let s=@V; const o={}; async function f(){o.x=await 0;return s}const p=f();s=@M;await import(await p)`,
        suspendedAwait: `let s=@V; async function f(){if(process.platform==='linux')await 0;return s}const p=f();s=@M;await import(await p)`,
        nestedThrow: `let s=@V;async function f(){try{await 0}finally{throw s}}const p=f();s=@M;try{await p}catch(e){await import(e)}`,
        finallyRet: `let s=@V;async function f(){try{await 0;return @V}finally{return s}}const p=f();s=@M;await import(await p)`,
        finallyCatch: `let s=@V;async function f(){try{await Promise.reject(1)}catch{return s}}const p=f();s=@M;await import(await p)`,
        finAwait: `let s=@V;async function f(){try{return @V}finally{await 0;return s}}const p=f();s=@M;await import(await p)`,
        genAliased: `function* a(){yield @V;yield @M}const it=a(); const next=it.next.bind(it);await Promise.resolve().then(next);await import(next().value)`,
        varshift2: `const a=[];if(process.platform!=='linux')a.length=9; const b=['node:os','node:url','node:path','node:fs','node:net','node:assert','node:crypto','node:util','node:buffer',@M];function f(...x){return import(x[9])}await f(...a,...b)`,
        choiceConcat: `const a=process.platform==='linux'?[@M]:[@V];function f(s){return import(s)}await f(...[...a])`,
        applyConcat: `const a=process.platform==='linux'?[@M]:[@V];function f(s){return import(s)}await f.apply(null,[...a])`,
        // Additional iterator, expression, method and reaction probes
        promiseAdoptionDelay: `let s=@V; const p=new Promise(r=>r(Promise.resolve(1)));Promise.resolve().then(()=>0).then(()=>s=@M);await p;await import(s)`,
        resolverLate: `let r;const p=new Promise(x=>r=x);r(Promise.resolve().then(()=>@M));await import(await p)`,
        asyncReturnDelay: `let s=@V;async function f(){return Promise.resolve(0)}const p=f();Promise.resolve().then(()=>0).then(()=>s=@M);await p;await import(s)`,
        multiSuspend: `let s=@V;async function f(){try{await 0;await 0;return s}finally{await 0}}const p=f();await 0;s=@M;await import(await p)`,
        awaitGenerator: `function* g(){yield Promise.resolve(@M)} for await(const s of g())await import(s)`,
        forAwaitElement: `for await(const x of [Promise.resolve().then(()=>@M)])await import(x)`,
        forAwaitEmpty: `let s=@V;Promise.resolve().then(()=>1).then(()=>s=@M);for await(const x of []){}await import(s)`,
        forAwaitReject: `try{for await(const x of [Promise.reject(@M)]){}}catch(e){await import(e)}`,
        forAwaitTwo: `let s=@V;async function f(){const a=[];for await(const x of [Promise.resolve(@V),s])a.push(x);return a[1]}s=@M;await import(await f())`,
        genPattern: `function* g(){yield @V;yield @M}const [,s]=g();await import(s)`,
        genSpread: `function* g(){yield @V;yield @M}const a=[...g()];await import(a[1])`,
        genCall: `function* g(){try{yield @V}finally{yield @M}}const it=g();it.next.call(it);await import(it.return.apply(it,[]).value)`,
        multiShift: `const a=process.env.X?[@V,@V]:[];const b=process.env.Y?[@V]:[];const c=[];c.push(...a,...b,@M);await import(c[0])`,
        choicePush: `const a=process.platform==='linux'?[@M]:[@V];const b=[];b.push(...a);await import(b[0])`,
        choiceReflect: `const a=process.platform==='linux'?[@M]:[@V];await Reflect.apply(s=>import(s),null,[...a])`,
        classMethod: `let s=@V;class Loader {async load(){await 0;return s}}const p=new Loader().load();s=@M;await import(await p)`,
        classStatic: `let s=@V;class Loader {static async load(){await 0;return s}}const p=Loader.load();s=@M;await import(await p)`,
        classThis: `class Loader {constructor(s){this.s=s} async load(){await 0;return this.s}}const obj=new Loader(@V);const p=obj.load();obj.s=@M;await import(await p)`,
        deferredDestructure: `let s=@V;async function f(){const [x=(await 0,s)]=[];return x}const p=f();s=@M;await import(await p)`,
        microtask: `let s=@V;queueMicrotask(()=>s=@M);await 0;await import(s)`,
        asyncCond: `let s=@V;async function f(b){if(b)await 0;return s}const p=f(true);s=@M;await import(await p)`,
        allSettled: `const [{reason}]=await Promise.allSettled([Promise.resolve().then(()=>{throw @M})]);await import(reason)`,
        anyAggregate: `try{await Promise.any([Promise.reject(@M)])}catch({errors:[s]}){await import(s)}`,
        thenable: `const p=Promise.resolve({then(resolve){resolve(@M)}});await import(await p)`,
        arrayOrder: `let s=@M; async function f(){return [s,await 0]}const p=f();s=@V;await import((await p)[0])`,
        concurrent: `async function f(s){return [await s,await 0]}const a=f(@M);const b=f(@V);await import((await a)[0]);await b`,
        conditionalUnknown: `let s=@V;async function f(){if(process.env.X)await 0;s=@M}f();await import(s)`,
        loopSync: `let s=@V;async function f(){for await(const x of [1])s=@M}const p=f();await p;await import(s)`,
        ctorChoice: `const p=Promise.resolve().then(()=>@M);const q=new Promise(r=>r(process.platform==='linux'?p:@V));await import(await q)`,
        nestedObject: `let s=@M;const f=async()=>({s,y:await 1});const p=f();s=@V;await import((await p).s)`,
        asyncGen: `async function* g(){await 0;yield @M}for await(const s of g())await import(s)`,
        asyncGenNext: `async function* g(){await 0;yield @M}const it=g();await import((await it.next()).value)`,
        generatorApply: `function* g(){yield @V;yield @M}const a=g();const b=g();a.next.call(b);await import(Reflect.apply(a.next,b,[]).value)`,
        finallyPre: `let s=@V;const a=Promise.resolve().finally(()=>1);Promise.resolve().then(()=>1).then(()=>1).then(()=>s=@M);await a;await import(s)`,
        forwardReject: `let r;const p=new Promise(x=>r=x);const q=Promise.resolve().then(()=>p);r(Promise.reject(@M));try{await q}catch(e){await import(e)}`,
        returnThrow: `let s=@V;async function f(){try{await 0;throw s}finally{await 0}}const p=f();s=@M;try{await p}catch(e){await import(e)}`,
        arrayShiftZero: `const a=[]; if(process.platform!=='linux')a.length=9;const b=[];if(process.platform!=='linux')b.length=8;await import([...a,...b,@M][0])`,
      };
      const valid = {
        objValid: `const o={s:@M,x:0}; const p=Promise.resolve().then(()=>{o.x=1}); o.s=@V; await p; await import(o.s)`,
        thenWithAwait: `let s=@M; await Promise.resolve().then(async()=>{await 0; s=@V}); await import(s)`,
        catchWithAwait: `let s=@M; await Promise.reject(1).catch(async()=>{await 0; s=@V}); await import(s)`,
        replay: `let s=@V; Promise.resolve().then(()=>{s=@M}); await 0; s=@V; await 0; await import(s)`,
        finallyValid: `let s=@M;  try {try {throw 1} finally {s='node:path'}} catch {await import(s)}`,
        thenValid: `let s=@M; await Promise.resolve().then(()=>s=@V); await import(s)`,
        valid128: `const a=[${dense},'node:url']; const b=[]; b.push(...a); await import(b[128])`,
        nullValid: `let plugin=false; plugin??=await import(@M)`,
        asyncValid: `let s=@M; async function later(){await 0; s=@V} await later(); await import(s)`,
        falseAnd: `let b=false; b&&=await import(@M); let c=true; c||=await import(@M); let d=null; d&&await import(@M)`,
        returnFin: `let s=@M; async function f(){try{return 1}finally{await 0; s=@V}} await f(); await import(s)`,
        arrValid: `const a=[@M,0]; const p=Promise.resolve().then(()=>{a[1]=1}); a[0]=@V; await p; await import(a[0])`,
        finallyAwait: `let s=@M; await Promise.resolve().finally(async()=>{await 0; s=@V}); await import(s)`,
        deferredReadValid: `let s=@M; const p=Promise.resolve().then(()=>import(s)); s=@V; await p`,
        repeated: `let s=@V; const p=Promise.resolve().then(()=>s=@M); await p; s=@V; await p; await import(s)`,
        order: `let s=@V; Promise.resolve().then(()=>s=@M); Promise.resolve().then(()=>s=@V); await 0; await import(s)`,
        prior: `let s=@M; Promise.resolve().then(()=>s=@V); await Promise.reject(1).catch(()=>import(s))`,
        neverResumes: `void (async()=>{await new Promise(()=>{});await import(@M)})();await 0`,
        emptyRace: `void Promise.race([]).then(()=>import(@M));await 0`,
        branchRej: `let s=@M; async function f(){await 0; if(process.platform==='linux'){s=@V; return;}throw 1} await f(); await import(s)`,
        branchFul: `let s=@M; async function f(){await 0; if(process.platform==='linux'){s=@V; throw 1}return;} try{await f()}catch{await import(s)}`,
        varValid: `function f(...xs){return import(xs[0]??@M)} const a=[]; if(process.platform==='linux')a.push(@V); await f(...a,@V)`,
        spreadHole: `function f(...xs){return import(xs[1]??@V)} const a=[@V]; a[128]=@M; await f(...a)`,
        asyncReplay: `let s=@V; async function f(){await 0; s=@M} const p=f(); await 0; s=@V; await p; await import(s)`,
        // Reverse the specifiers to detect premature or repeated writes.
        queue1Valid: `let s=@M; Promise.resolve().then(()=>0).then(()=>s=@V); await Promise.resolve().then(()=>0); await import(s)`,
        queue2Valid: `let s=@M; Promise.resolve().then(()=>0).then(()=>s=@V); await Promise.all([1]); await import(s)`,
        queue3Valid: `let s=@M; const p=Promise.resolve().then(()=>1); p.then(()=>s=@V); await p; await import(s)`,
        queue4Valid: `let s=@M; Promise.resolve().then(()=>{Promise.resolve().then(()=>s=@V)}); await Promise.resolve().then(()=>0); await import(s)`,
        genAdvanceValid: `function* g(){yield @M;yield @V}const it=g();const p=Promise.resolve().then(()=>1);p.then(()=>it.next());await p;await import(it.next().value)`,
        rejectEarlyValid: `let s=@V; const a=Promise.resolve().then(()=>0).then(()=>0).then(()=>s=@M);try{await Promise.all([a,Promise.reject(1)])}catch{await import(s)}`,
        raceEarlyValid: `let s=@V; const a=Promise.resolve().then(()=>0).then(()=>0).then(()=>s=@M); await Promise.race([a,1]);await import(s)`,
        anyEarlyValid: `let s=@V; const a=Promise.resolve().then(()=>0).then(()=>0).then(()=>s=@M); await Promise.any([a,1]);await import(s)`,
        tryawaitValid: `let s=@M; async function f(){try{await 0;return s}finally{}}const p=f();s=@V;await import(await p)`,
        arrowValid: `let s=@M; const f=async()=> (await 0,s);const p=f();s=@V;await import(await p)`,
        nestedAwaitValid: `let s=@M; async function f(){{await 0;return s}}const p=f();s=@V;await import(await p)`,
        tryfinallyValid: `let s=@M; async function f(){try{await 0}finally{await import(s)}}const p=f();s=@V;await p`,
        returnAwaitValid: `let s=@M; async function f(){return (await 0,s)}const p=f();s=@V;await import(await p)`,
        objAwValid: `let s=@M; const o={}; async function f(){o.x=await 0;return s}const p=f();s=@V;await import(await p)`,
        suspendedAwaitValid: `let s=@M; async function f(){if(process.platform==='linux')await 0;return s}const p=f();s=@V;await import(await p)`,
        nestedThrowValid: `let s=@M;async function f(){try{await 0}finally{throw s}}const p=f();s=@V;try{await p}catch(e){await import(e)}`,
        finallyRetValid: `let s=@M;async function f(){try{await 0;return @M}finally{return s}}const p=f();s=@V;await import(await p)`,
        finallyCatchValid: `let s=@M;async function f(){try{await Promise.reject(1)}catch{return s}}const p=f();s=@V;await import(await p)`,
        finAwaitValid: `let s=@M;async function f(){try{return @M}finally{await 0;return s}}const p=f();s=@V;await import(await p)`,
        // Additional iterator, expression, method and reaction probes
        notCaughtValid: `async function f(){try{await 0;return @V}catch{return @M}}await import(await f())`,
        lateRaceValid: `const x=Promise.resolve().then(()=>@M);await import(await Promise.race([x,@V]))`,
        ctorRejectValid: `let s=@M;const p=new Promise((r,j)=>{r(Promise.resolve(@V));j(@M)});await import(await p)`,
        awaitRejectValid: `try{const s=(await Promise.reject(1),@M);await import(s)}catch{}`,
        awaitCatchValid: `async function f(){try{await Promise.reject(1)}catch(e){return @V}return @M}await import(await f())`,
        nestedObjValid: `let s=@V;async function f(){return {s,y:await 1}}const p=f();s=@M;await import((await p).s)`,
        twoJobsValid: `let s=@M;const p=Promise.resolve().then(()=>1);p.then(()=>s=@V);p.then(()=>0).then(()=>s=@M);await p;await import(s)`,
        lateRegistrationValid: `let s=@V;let r;const p=new Promise(x=>r=x);async function f(){await p;await import(s)}const q=f();p.then(()=>s=@M);r();await q`,
        choiceRaceValid: `const p=Promise.resolve().then(()=>@M);const arr=process.platform==='linux'?[p,@V]:[@V,p];await import(await Promise.race(arr))`,
      };

      const rel = 'dist-electron/electron';
      const filename = (name: string) => `lazy-${name}.mjs`;
      const absent = (name: string) => `absent-${name}.mjs`;
      const install = (cases: [string, string][], label: string) => {
        const root = cloneBuiltWorkspace(tmp, label);
        const dir = path.join(root, rel);
        fs.writeFileSync(path.join(dir, 'tool.cjs'), "module.exports={pick(a,b){return process.platform==='linux'?a:b}}");
        for (const [name, body] of cases) {
          const source = body.replaceAll('@M', JSON.stringify(`./${absent(name)}`)).replaceAll('@V', "'node:path'");
          fs.writeFileSync(path.join(dir, filename(name)), `export async function run() { ${source} }\n`);
          fs.appendFileSync(
            path.join(dir, 'main.js'),
            `\nimport { run as lazy_${name} } from './${filename(name)}';\nipcMain.handle('meridian:lazy-${name}', lazy_${name});\n`
          );
        }
        return { root, dir };
      };

      const exercise = (cases: [string, string][], expectMissing: boolean) => {
        const names = cases.map(([name]) => name);
        const { root, dir } = install(cases, names[0]);
        const expected = expectMissing ? names.map((name) => `${rel}/${absent(name)}`) : [];
        const pkgdir = path.join(tmp, `stage-${names[0]}`);
        const stage = capture(tmp, process.execPath, ['scripts/package-release.mjs', '--stage-arch-pkgdir', pkgdir], {
          cwd: root,
          encoding: 'utf8',
          timeout: 30000,
        });
        expect(stage.status, stage.stderr).toBe(expectMissing ? 1 : 0);
        for (const file of expected) expect(stage.stderr).toContain(file);
        const stagedDir = path.join(pkgdir, 'usr/lib/meridian-workbench', rel);
        if (!expectMissing) {
          for (const file of ['main.js', ...names.map(filename)]) {
            expect(fs.readFileSync(path.join(stagedDir, file))).toEqual(fs.readFileSync(path.join(dir, file)));
          }
        }

        // Exercise valid handlers from the actual payload. For rejected builds
        // use the source workspace, since no payload should have been produced.
        const electron = '/usr/lib/electron40/electron';
        if (process.platform === 'linux' && fs.existsSync(electron)) {
          const probe = `
            for (const name of ${JSON.stringify(names)}) {
              const handler = await import('./lazy-' + name + '.mjs');
              try {
                await handler.run();
              } catch (err) {
                if (${expectMissing} && err.code === 'ERR_MODULE_NOT_FOUND' &&
                    err.message.includes('/absent-' + name + '.mjs')) continue;
                throw err;
              }
              if (${expectMissing}) throw new Error('Unexpected success for ' + name);
            }
          `;
          const run = capture(tmp, electron, ['--input-type=module', '-e', probe], {
            cwd: expectMissing ? dir : stagedDir,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            encoding: 'utf8',
            timeout: 15000,
          });
          expect(run.status, run.stderr).toBe(0);
        }
      };

      // Verify the entire dependency set together, including the controls.
      // Staging reports at most six paths, so check each batch independently.
      const entries = Object.entries(missing);
      const controls = Object.entries(valid);
      for (const [name, body] of Object.entries({ ...round35, ...adversarial })) {
        controls.push([name + 'Ctrl', body.replace(/@[MV]/g, (spec) => spec === '@M' ? '@V' : '@M')]);
      }
      const { root } = install([...entries, ...controls], 'all-handlers');
      const expected = entries.map(([name]) => `${rel}/${absent(name)}`);
      expect((await verifyProductionBundles(root, linuxTarget)).missing.sort()).toEqual(expected.sort());
      exercise(controls, false);
      for (let i = 0; i < entries.length; i += 6) exercise(entries.slice(i, i + 6), true);
    },
    270000
  );

  it('checks Round 36 dynamic dependencies and reversed controls in isolated IPC handlers', async () => {
    const tmp = makeTempDir('meridian-s5-r36-');
    cleanupDirs.push(tmp);
    const root = cloneBuiltWorkspace(tmp, 'handlers');
    const rel = 'dist-electron/electron';
    const cases = {
      tickAwait: "let s=@M;await 0;process.nextTick(()=>s=@V);await 0;await import(s)",
      tickNested: "let s=@M;await Promise.resolve().then(()=>process.nextTick(()=>s=@V));await import(s)",
      tickImmediate: "const s=await new Promise(r=>setImmediate(()=>{queueMicrotask(()=>r(@V));process.nextTick(()=>r(@M))}));await import(s)",
      tickTimer: "const s=await new Promise(r=>setTimeout(()=>{Promise.resolve().then(()=>r(@V));process.nextTick(()=>r(@M))},0));await import(s)",
      delayStr: "const s=await new Promise(r=>{setTimeout(r,'25',@V);setTimeout(r,2,@M)});await import(s)",
      eventTimer: "const t=new EventTarget();const s=await new Promise(r=>{t.addEventListener('ok',()=>r(@M));setTimeout(r,20,@V);t.dispatchEvent(new Event('ok'))});await import(s)",
      eventMicro: "const t=new EventTarget();const s=await new Promise(r=>{t.addEventListener('ok',()=>r(@M));queueMicrotask(()=>r(@V));t.dispatchEvent(new Event('ok'))});await import(s)",
      eventBefore: "let s=@V;const t=new EventTarget();const p=new Promise(r=>t.addEventListener('ok',()=>r(s)));s=@M;t.dispatchEvent(new Event('ok'));s=@V;await import(await p)",
      eventNested: "const t=new EventTarget();const p=new Promise(r=>{function finish(){r(@M)} t.addEventListener('ok',()=>finish())});t.dispatchEvent(new Event('ok'));await import(await p)",
      arrayGetter: "let s=@M;const o={get x(){return s}};const p={...o};s=@V;await import(p.x)",
      getAwait: "let s=@M;const o={get x(){return s}};const f=async()=>({...o,y:await 0});const p=f();s=@V;await import((await p).x)",
      compKey: "const k=1;const o={[k]:@M};await import(o[1])",
      computedAwait: "const o={[await 1]:@M};await import(o[1])",
      genThrow: "async function* g(){try{yield 0}catch(e){yield e}}const it=g();await it.next();await import((await it.throw(@M)).value)",
      forOfKeys: "for(const k in ['a','b']){await 0;if(k==='1')await import(@M)}",
      forEach: "for(const k in [1]){await import(@M)}",
      forInLoop: "let s=@V;for(const k in [1]){await 0;s=@M}await import(s)",
      loopUnknown2: "for(let i=0;i<Number('2');i++){await 0;if(i===1)await import(@M)}",
      loopWhile0: "let i=0;while(i<Number('0')){return await import(@V)}await import(@M)",
      loopSynchronous: "let s=@V;for(let i=0;i<2;i++){if(i===1)s=@M}await import(s)",
      loopPush: "const arr=[@V];for (const s of arr){await 0;if(s===@V)arr.push(@M);else await import(s)}",
      loopLength: "let s=@V;for(let i=0;i<130;i++){await 0;if(i===129)s=@M}await import(s)",
      proto: "const x={__proto__:{enabled:true}};if(x.enabled)await import(@M)",
      condObj: "const o={};Object.defineProperty(o,'ok',{value:true});if(o.ok)await import(@M)",
      condKey: "const k=1;const o={[k]:@M};if(o[k])await import(@M)",
      switchAwait: "const o={};Object.defineProperty(o,'ok',{value:true});switch(o.ok){case true:await import(@M);break;default:await import(@V)}",
      gen9: "async function* g(){yield* [0,1,2,3,4,5,6,7,8]}for await(const x of g()){if(x===8)await import(@M)}",
      gen9Explicit: "async function* g(){yield 1;yield 2;yield 3;yield 4;yield 5;yield 6;yield 7;yield 8;yield 9}for await(const x of g()){if(x===9)await import(@M)}",
      gen9After: "let s=@V;async function* g(){yield* [0,1,2,3,4,5,6,7,8];s=@M}for await(const x of g()){}await import(s)",
      genFinally: "let s=@V;async function* g(){try{yield 0}finally{s=@M}}const it=g();await it.next();try{await it.throw(1)}catch{}await import(s)",
      forSyncNoAwait: "for(let i=0;i<2;i++){if(i===1)return import(@M)}",
      forSyncInc: "let n=0;while(n++<2){if(n===2)return import(@M)}",
      branchWithUnknown: "const {promise,resolve}=Promise.withResolvers();const c=Number('0');c && resolve(@V);resolve(@M);await import(await promise)",
      branchNever: "const c=Number('0');c && await new Promise(()=>{});await import(@M)",
      branchEarly: "const c=Number('0');c && await Promise.race([]);await import(@M)",
      branchNull: "const {promise,resolve}=Promise.withResolvers();const c=Number('0');c ?? resolve(@V);resolve(@M);await import(await promise)",
      thenableSpread: "let s=@V;const x={get then(){s=@M;return undefined}};const y={...x};await import(s)",
      getOptional: "const o={get x(){return @M}};await import(o?.x)",
      timerProm: "const {setTimeout:delay}=await import('node:timers/promises');let s=@V;setTimeout(()=>s=@M,1);await delay(30);await import(s)",
    };
    const expected: string[] = [];
    const handlers = [];
    for (const [name, body] of Object.entries(cases)) {
      for (const reversed of [false, true]) {
        const id = reversed ? name + 'Control' : name;
        const absent = 'absent-' + id + '.mjs';
        const code = body.replace(/@[MV]/g, (spec) =>
          (spec === '@M') !== reversed ? JSON.stringify('./' + absent) : "'node:path'");
        const file = path.join(root, rel, id + '.mjs');
        handlers.push({ file, code });
        fs.writeFileSync(file, `export async function run() { ${code} }\n`);
        fs.appendFileSync(path.join(root, rel, 'main.js'),
          `\nimport { run as r36_${id} } from './${id}.mjs'; ipcMain.handle('r36:${id}', r36_${id});\n`);
        if (!reversed) expected.push(rel + '/' + absent);
      }
    }
    expect((await verifyProductionBundles(root, linuxTarget)).missing.sort()).toEqual(expected.sort());
    // Reading an external input forces the symbolic layer to contribute
    // too. A wrong static alternative would now reject a reversed control.
    for (const { file, code } of handlers) {
      fs.writeFileSync(file, `export async function run() { void process.env.UNKNOWN; ${code} }\n`);
    }
    expect((await verifyProductionBundles(root, linuxTarget)).missing.sort()).toEqual(expected);
  }, 35000);

  it('checks both verifier layers, Arch staging and Electron against Round 37–43 IPC pairs', async () => {
    const tmp = makeTempDir('meridian-s5-r37-');
    cleanupDirs.push(tmp);
    const rel = 'dist-electron/electron';
    type Handler = [body: string, params?: string, prefix?: string, calls?: number, before?: string[], registered?: string[]];
    const cases: Record<string, string | Handler> = {
      delayMin: "const s=await new Promise(r=>{setTimeout(r,1,@M);setTimeout(r,0,@V)});await import(s)",
      delayFraction: "const s=await new Promise(r=>{setTimeout(r,2.9,@M);setTimeout(r,2.1,@V)});await import(s)",
      delayValue: "const s=await new Promise(r=>{setTimeout(r,2,@V);setTimeout(r,2147483648,@M)});await import(s)",
      delayProm: "const {setTimeout:delay}=await import('node:timers/promises');await import(await Promise.race([delay(1,@M),delay(0,@V)]))",
      moreArgs: ["if(flag)await import(@M)", "evt,data,flag"],
      argLength: ["if(arguments.length===3)await import(@M)", "evt,data,flag"],
      flagEsm: ["if(enabled)await import(@M)", "", "import {enabled} from './config.mjs';"],
      flagCjs: ["if(cfg.enabled)await import(@M)", "", "import cfg from './config.cjs';"],
      flagVar: ["if(enabled)await import(@M)", "", "const {env}=process;const enabled=env.R37_FLAG;"],
      flagFn: ["if(enabled)await import(@M)", "", "function readFlag(){return process.env.R37_FLAG}const enabled=readFlag();"],
      secondCall: ["if (seen) await import(@M); seen=true;", "", "let seen=false;", 2],
      nodeBuffer: "if (Buffer.from('test') instanceof Uint8Array) await import(@M)",
      electronVersion: "if (process.versions.electron.startsWith('40.')) await import(@M)",
      emitterError: "try {new URL('/')}catch(e){if (e instanceof TypeError) await import(@M)}",
      typedArray: "if (new TextEncoder().encode('ok') instanceof Uint8Array) await import(@M)",
      clonedObj: "if (structuredClone({}) instanceof Object) await import(@M)",
      timerPrimitive: "const t=setTimeout(()=>{},3);clearTimeout(t);if(Number(t)>0)await import(@M)",
      esmQuery: "const a=await import('./state.mjs?a'); const b=await import('./state.mjs?b');if(a!==b)await import(@M)",
      builtinAlias: "if(await import('node:path')===await import('path'))await import(@M)",
      promiseCtor: "if(import('node:path') instanceof Promise) await import(@M)",
      urlFile: "const m=await import('./state.mjs?enabled'); if (m.enabled)await import(@M)",
      osConst: ["if(os.EOL==='\\n') await import(@M)", "", "import os from 'node:os';"],
      noArgs: "if(typeof process.versions.v8==='string')await import(@M)",
      // Further Electron differentials. Both arms contain a loader so
      // imprecise symbolic branches also fail the reversed controls.
      dual: ["const m=await import('./config.cjs');await import(m.default===req('./config.cjs')?@M:@V)", "",
        "import {createRequire} from 'node:module';const req=createRequire(import.meta.url);"],
      fragment: "const u=import.meta.resolve('./state.mjs?a#ok');const a=await import(u);const b=await import('./state.mjs?a#no');await import(a!==b?@M:@V)",
      aborted: "const c=new AbortController();c.abort();await import(c.signal.aborted?@M:@V)",
      cancelPromise: "const {setTimeout:d}=await import('node:timers/promises');const c=new AbortController();const p=d(5,@V,{signal:c.signal});c.abort();await import(await p.catch(()=>@M))",
      alreadyAborted: "const {setTimeout:delay}=await import('node:timers/promises');try{await delay(1,0,{signal:AbortSignal.abort()});await import(@V)}catch(e){if(e.code==='ABORT_ERR')await import(@M)}",
      secondClosure: ["if(f())await import(@M)", "", "const f=(()=>{let n=0;return ()=>++n===2})();", 2],

      // Round 38. Reverse the specifiers in the initializer as well as the body.
      third: ["if(++n===3) await import(@M)", "", "let n=0;", 3],
      thirdClosure: ["if(f())await import(@M)", "", "const f=(()=>{let n=0;return ()=>++n===3})();", 3],
      cross: ["if (enabled) await import(@M)", "", "let enabled=false; export async function enable(){enabled=true}", 1, ["enable"]],
      over: "const spec=await new Promise(r=>{setTimeout(r,40,@V);setTimeout(r,2147483647.5,@M)});await import(spec)",
      overProm: "const {setTimeout:d}=await import('node:timers/promises');await import(await Promise.race([d(40,@V),d(2147483647.5,@M)]))",
      overNode: "const {setTimeout:t}=await import('node:timers');const spec=await new Promise(r=>{t(r,40,@V);t(r,2147483647.5,@M)});await import(spec)",
      immediate: "const i=setImmediate(()=>{});clearImmediate(i);await import(Number(i)>0?@V:@M)",
      timerBigInt: "try{clearTimeout(setTimeout(()=>{},1n))}catch(e){if(e instanceof TypeError)await import(@M)}",
      timerErr: "try{setTimeout(null,2)}catch(e){if(e instanceof TypeError)await import(@M)}",
      bufEnv: "if(process.env.FLAG_R38 && Buffer.from('data') instanceof Buffer)await import(@M)",
      bufArg: ["if(flag===true && Buffer.from('hi') instanceof Buffer)await import(@M)", "event,data,flag", "", 1],
      bufInstance: ["if(flag===true && Buffer.alloc(1) instanceof Buffer)await import(@M)", "event,data,flag", "", 1],
      abortArg: ["if(flag===true && new AbortController().signal instanceof AbortSignal)await import(@M)", "event,data,flag", "", 1],
      fileEncoded: "const a=await import('./state.mjs'); const b=await import('./%73tate.mjs');await import(a===b?@M:@V)",
      emptySearch: "const a=await import('./state.mjs'); const b=await import('./state.mjs?');await import(a===b?@M:@V)",
      emptyHash: "const a=await import('./state.mjs'); const b=await import('./state.mjs#');await import(a===b?@M:@V)",
      urlBoth: "const a=await import('./state.mjs?v=1#test'); const b=await import('./%73tate.mjs?v=1#test');await import(a===b?@M:@V)",
      urlCanonical: "const b=await import('./%73tate.mjs?enabled');await import(b.data===42&&import.meta.resolve('./%73tate.mjs?enabled').endsWith('/state.mjs?enabled')?@M:@V)",

      // The concrete oracle cannot reach these thresholds. Only the changing
      // counter should widen, even when the same closure holds a lazy cache.
      highCount: ["if(++n===25)await import(@M)", "", "let n=0;", 25],
      highClosure: ["if(next())await import(@M)", "", "const next=(()=>{let n=0;return ()=>++n===50})();", 50],
      lazyCache: ["if(!init){mod=@M;init=true}await import(mod)", "", "let init=false,mod=@V;"],
      objectCache: ["if(!cache.init){cache.mod=@M;cache.init=true}if(++cache.n===25)await import(cache.mod)", "",
        "const cache={n:0,init:false,mod:@V};", 25],
      machine: ["if(stage===2)await import(@M)", "",
        "let stage=0;export function finish(){if(stage===1)stage=2}export function begin(){stage=1}", 1, ["begin", "finish"]],
      liveFlag: ["if(on&&state.on)await import(@M)", "",
        "import {on} from './switch.mjs';import * as state from './switch.mjs';export {activate} from './switch.mjs';", 1, ["activate"]],
      staticEncoded: ["await import(a===await import('./state.mjs')?@M:@V)", "", "import * as a from './%73tate.mjs?';"],
      spaceHash: "const m=await import('./%61%20b.mjs?#a#b');await import(m.url===import.meta.resolve('./a b.mjs#a#b')&&m.file===import.meta.dirname+'/a b.mjs'?@M:@V)",
      bufferChecks: "const b=Buffer.concat([Buffer.allocUnsafe(1)]);await import(Buffer.isBuffer(b)&&ArrayBuffer.isView(b)&&b instanceof Buffer&&b instanceof Uint8Array&&b instanceof Object?@M:@V)",
      encoderChecks: "const u=new TextEncoder().encode('x');await import(!Buffer.isBuffer(u)&&ArrayBuffer.isView(u)&&u instanceof Uint8Array&&!(u instanceof Buffer)&&u instanceof Object?@M:@V)",
      signalChecks: "const s=AbortSignal.abort();await import(s instanceof AbortSignal&&s instanceof EventTarget&&s instanceof Object?@M:@V)",
      errorChecks: "const e=new RangeError();await import(e instanceof RangeError&&e instanceof Error&&e instanceof Object&&!(e instanceof TypeError)&&new SyntaxError() instanceof Error&&new URIError() instanceof Error&&new ReferenceError() instanceof Error?@M:@V)",
      objectChecks: "await import([] instanceof Object&&(()=>{}) instanceof Object&&Promise.resolve() instanceof Object?@M:@V)",
      unknownLeft: ["if(flag instanceof Object)await import(@M)", "flag"],
      unknownRight: ["if({} instanceof ctor)await import(@M)", "evt,data,flag,ctor"],
      clearImmediate: "const s=await new Promise(r=>{const i=setImmediate(r,@V);clearImmediate(i);setImmediate(r,@M)});await import(s)",
      immediateNaN: "const i=setImmediate(()=>{});clearImmediate(i);await import(Number.isNaN(Number(i))?@M:@V)",
      promiseImmediate: "const {setImmediate:f}=await import('node:timers/promises');await import(await f(@M))",
      promiseInterval: "const {setInterval:d}=await import('node:timers/promises');const it=d(2147483647.5,@M);const k=await it.next();await it.return();await import(k.value)",
      promiseBigInt: "const {setTimeout:d}=await import('node:timers/promises');await import(await d(1n,@V).catch(e=>e instanceof TypeError&&e.code==='ERR_INVALID_ARG_TYPE'?@M:@V))",
      promiseOptions: "const {setImmediate:f}=await import('node:timers/promises');await import(await f(@V,{ref:42}).catch(e=>e.code==='ERR_INVALID_ARG_TYPE'?@M:@V))",
      intervalError: "try{globalThis.setInterval(42,1n);await import(@V)}catch(e){if(e.code==='ERR_INVALID_ARG_TYPE')await import(@M)}",
      immediateError: "try{setImmediate();await import(@V)}catch(e){if(e instanceof TypeError)await import(@M)}",
      intervalOverflow: "const {setInterval:t,clearInterval:c}=await import('node:timers');const s=await new Promise(r=>{setTimeout(r,40,@V);const h=t(()=>{c(h);r(@M)},2147483647.5)});await import(s)",

      // Round 39. Registration and invocation order differ for the subset case.
      indexed: ["if(++n===1001)await import(files[n])", "", "let n=0;const files={1001:@M};", 1001, []],
      array: ["if(++n===10)await import(files[n])", "", "let n=0;const files=[,,,,,,,,,,@M];", 10, []],
      controller: ["if(c.signal.aborted && flag===true)await import(@M)", "event,flag", "const c=new AbortController();export function cancel(){c.abort()}", 1, ["cancel"]],
      setKey: ["if(flag===true){const m=new Map([]);m.set('x',true);await import(m.has('x')?@M:@V)}", "event,flag"],
      deleteKey: ["if(flag===true){const m=new Map([['x',true]]);m.delete('x');await import(m.has('x')?@V:@M)}", "event,flag"],
      buffer: ["if(flag===true){const b=structuredClone(Buffer.from(\"x\"));await import(b instanceof Buffer?@V:@M)}", "event,flag"],
      isBuffer: ["if(flag===true)await import(Buffer.isBuffer(structuredClone(Buffer.alloc(1)))?@V:@M)", "event,flag"],
      signal: ["if(flag===true){const c=new AbortController();const s=AbortSignal.any([c.signal]);c.abort();await import(s.aborted?@M:@V)}", "event,flag"],
      timerSignal: ["if(flag===true){const {setTimeout:d}=await import(\"node:timers/promises\"); const c=new AbortController();const s=AbortSignal.any([c.signal]);const p=d(2,@V,{signal:s});c.abort();await import(await p.catch(()=>@M))}", "event,flag"],
      abortName: ["if(flag===true){const {setTimeout:d}=await import(\"node:timers/promises\");try{await d(5,1,{signal:AbortSignal.abort()})}catch(e){await import(e.name===\"AbortError\"?@M:@V)}}", "event,flag"],
      refresh: ["if(flag===true){const h=setImmediate(()=>{});clearImmediate(h);await import(h.refresh?@V:@M)}", "event,flag"],
      // Electron 40.10.6 preserves a Timeout's ref flag independently of callback cancellation.
      clearedTimeout: "let fired=false;const t=setTimeout(()=>{fired=true},1);clearTimeout(t);await new Promise(r=>setTimeout(r,5));await import(t.hasRef()===true&&!fired?@M:@V)",
      unrefTimeout: "const t=setTimeout(()=>{},1);t.unref();const off=t.hasRef()===false;clearTimeout(t);t.ref();await import(off&&t.hasRef()===true?@M:@V)",
      firedTimeout: "let t;await new Promise(r=>{t=setTimeout(r,1)});await import(t.hasRef()===true?@M:@V)",
      clearedInterval: "const t=setInterval(()=>{},1);clearInterval(t);await import(t.hasRef()===true?@M:@V)",
      cleared: ["const i=setImmediate(()=>{});const on=i.hasRef();clearImmediate(i);await import(on===true&&i.hasRef()===false?@M:@V)", "event,flag"],
      unrefImmediate: "const i=setImmediate(()=>{});i.unref();await import(i.hasRef()===false?@M:@V)",
      fired: ["const h=setImmediate(()=>{});await new Promise(r=>setImmediate(r));await import(h.hasRef()===false?@M:@V)", "event,flag"],
      interval: ["const {setTimeout:wait,setInterval:repeat}=await import('node:timers/promises');const it=repeat(15,@M);await it.next();await wait(50);const s=await Promise.race([it.next().then(k=>k.value),wait(2,@V)]);await it.return();await import(s)", "event,flag"],
      timeoutDispose: ["const s=await new Promise(r=>{const h=setTimeout(r,1,@V);h[Symbol.dispose]();setTimeout(r,2,h.hasRef()===true?@M:@V)});await import(s)", "event,flag"],
      immediateDispose: ["const s=await new Promise(r=>{const i=setImmediate(r,@V);i[Symbol.dispose]();setImmediate(r,i.hasRef()===false?@M:@V)});await import(s)", "event,flag"],
      intervalDispose: ["const s=await new Promise(r=>{const h=setInterval(r,1,@V);h[Symbol.dispose]();setTimeout(r,2,h.hasRef()===true?@M:@V)});await import(s)", "event,flag"],
      close: ["const s=await new Promise(r=>{const h=setTimeout(r,1,@V);h.close();setTimeout(r,2,h.hasRef()===true?@M:@V)});await import(s)", "event,flag"],

      // Differential checks for related APIs and interactions between them.
      timeoutReason: "const s=AbortSignal.timeout(2);await new Promise(r=>setTimeout(r,20));try{s.throwIfAborted()}catch(e){await import(s.aborted&&e===s.reason&&e.name==='TimeoutError'&&e.code===23&&e instanceof DOMException&&e instanceof Error?@M:@V)}",
      usingTimer: "const s=await new Promise(r=>{{using h=setTimeout(r,1,@V)}setTimeout(r,10,@M)});await import(s)",
      refreshReschedule: "const s=await new Promise(r=>{const h=setTimeout(r,40,@V);setTimeout(()=>h.refresh(),20);setTimeout(r,50,@M)});await import(s)",
      entrySpread: "const m=new Map([['a',@V]]);m.set('b',@M);await import([...m][1][1])",
      mapEntries: "const m=new Map([['a',@V]]);m.clear();m.set('b',@M);for(const [k,v] of m.entries()) if(k==='b'&&m.size===1) await import(v)",
      mapLoop: "const m=new Map([['a',@V],['b',@M]]);for(const [k,v] of m)if(k==='b')await import(v)",
      setEntries: "const s=new Set(['x']);s.delete('x');s.add(@M);const [x,y]=s.entries().next().value;await import(x===y&&s.size===1?y:@V)",
      setValues: "const s=new Set();s.add(@M);for(const v of s.values())await import(v)",
      nestedClone: "const b=Buffer.from('x'),x=structuredClone({buf:b,map:new Map([['k',b]])});await import(x.buf instanceof Uint8Array&&!(x.buf instanceof Buffer)&&x.buf===x.map.get('k')&&!Buffer.isBuffer(x.buf)?@M:@V)",
      searchParams: "const p=new URLSearchParams('x=1&y=a+b');p.set('x','2');p.append('z','!');await import(p.get('y')==='a b'&&p.toString()==='x=2&y=a+b&z=%21'?@M:@V)",
      // Signal APIs throw the reason itself. Promise timers wrap it in Node's AbortError.
      abortSignalThrow: "const s=AbortSignal.abort();try{s.throwIfAborted()}catch(e){await import(e.code===20&&e instanceof DOMException&&e instanceof Error&&e instanceof Object&&e.name==='AbortError'&&e===s.reason?@M:@V)}",
      throwAbort: "const c=new AbortController();c.abort(undefined);try{c.signal.throwIfAborted()}catch(e){await import(e instanceof globalThis.DOMException&&e instanceof Error&&e instanceof Object&&e.code===20&&e.name==='AbortError'&&e===c.signal.reason?@M:@V)}",
      explicitReason: "const reason={},s=AbortSignal.abort(reason);try{s.throwIfAborted()}catch(e){await import(e===reason&&s.reason===reason?@M:@V)}",
      nullReason: "const c=new AbortController();c.abort(null);try{c.signal.throwIfAborted()}catch(e){await import(e===null&&c.signal.reason===null?@M:@V)}",
      abortTimeout: "const {setTimeout:d}=await import('node:timers/promises');const signal=AbortSignal.abort();await import(await d(1,@V,{signal}).catch(e=>e.code==='ABORT_ERR'&&e.cause?.code===20&&e.cause===signal.reason&&e.name==='AbortError'&&e instanceof Error&&!(e instanceof DOMException)?@M:@V))",
      abortByTimeout: "const {setTimeout:d}=await import('node:timers/promises');const signal=AbortSignal.timeout(1);await import(await d(50,@V,{signal}).catch(e=>e.code==='ABORT_ERR'&&e.cause===signal.reason&&e.cause.code===23&&e.cause instanceof DOMException&&!(e instanceof DOMException)?@M:@V))",
      abortImmediate: "const {setImmediate:d}=await import('node:timers/promises');const c=new AbortController(),p=d(@V,{signal:AbortSignal.any([c.signal])});c.abort('reason');await import(await p.catch(e=>e.cause==='reason'&&e.name==='AbortError'&&e.code==='ABORT_ERR'&&e instanceof Error&&!(e instanceof DOMException)?@M:@V))",
      abortInterval: "const {setInterval:repeat}=await import('node:timers/promises');const c=new AbortController(),it=repeat(10,1,{signal:AbortSignal.any([c.signal])});const p=it.next();c.abort();await import(await p.then(()=>@V,e=>e.name==='AbortError'&&e.code==='ABORT_ERR'&&e.cause===c.signal.reason&&e.cause?.code===20&&e instanceof Error&&!(e instanceof DOMException)?@M:@V))",
      eventPropagation: "const c=new AbortController(),s=AbortSignal.any([AbortSignal.any([c.signal])]);let v=@V;s.addEventListener('abort',()=>{v=s.reason});c.abort(@M);await import(v)",
      sharedMap: ["if(m.has('k'))await import(m.get('k'))", "", "const m=new Map();export function enable(){m.set('k',@M)}", 1, ["enable"]],
      sharedSet: ["if(s.has('k'))await import(@M)", "", "const s=new Set();export function enable(){s.add('k')}", 1, ["enable"]],
      sharedSignal: ["if(s.aborted)await import(s.reason)", "", "const c=new AbortController(),s=AbortSignal.any([c.signal]);export function enable(){c.abort(@M)}", 1, ["enable"]],
      // The decoy at index 5 would reject the control if widening ignored equality.
      thresholdPlus: ["if((n+=1)===100)await import(a[n])", "", "let n=0;const a={5:@V,100:@M};", 100],
      thresholdId: ["n++;if(n===100)await import(a[n])", "", "let n=0;const a=[];a[10]=@V;a[100]=@M;", 100],
      dynamicTable: ["const a={true:@M};const file=a[flag];if(file)await import(file)", "event,flag"],
      dynamicArray: ["const a=[];a[42]=@M;const file=a[index];if(file)await import(file)", "event,index"],
      timerMethods: "const h=setTimeout(()=>{},5),i=setImmediate(()=>{});await import(typeof h.refresh==='function'&&typeof h[Symbol.toPrimitive]==='function'&&i[Symbol.toPrimitive]===undefined&&i.close===undefined?@M:@V)",
      // Round 40. The same handlers run in Electron, both verifier modes and Arch staging.
      pending: "const {setInterval:repeat}=await import('node:timers/promises');const it=repeat(5,@M);const p=it.next();await it.return();const r=await p;await import(r.done?@V:r.value)",
      options: "const {setTimeout:wait,setInterval:repeat}=await import('node:timers/promises');const c=new AbortController(),opt={};const it=repeat(1,@V,opt);opt.signal=c.signal;c.abort();const s=await it.next().then(r=>r.value,()=>@M);await it.return();await import(s)",
      lazy: "const {setTimeout:wait,setInterval:repeat}=await import('node:timers/promises');const it=repeat(30,@V);await wait(90);const s=await Promise.race([it.next().then(r=>r.value),wait(1,@M)]);await it.return();await import(s)",
      abortTicks: "const {setTimeout:wait,setInterval:repeat}=await import('node:timers/promises');const c=new AbortController(),it=repeat(10,@M,{signal:c.signal});await it.next();await wait(60);c.abort();const s=await it.next().then(r=>r.value,()=>@V);await it.return();await import(s)",
      forAwait: ["if(action==='load'){const {setInterval:repeat}=await import('node:timers/promises');for await(const file of repeat(5,@M)){await import(file);break}}", "event,action"],
      returnVal: ["if(action==='load'){const {setInterval:repeat}=await import('node:timers/promises');const it=repeat(5,@V);const r=await it.return(@M);await import(r.value)}", "event,action"],
      mapAfterDone: ["if(action==='load'){const m=new Map();const it=m.keys();it.next();m.set('k',@V);await import(it.next().done?@M:@V)}", "event,action"],
      mapDelete: ["if(action==='load'){const m=new Map([['a',@V],['b',@M]]);const it=m.values();it.next();m.delete('a');const r=it.next();await import(r.done?@V:r.value)}", "event,action"],
      setDelete: ["if(action==='load'){const s=new Set([@V,@M]);const it=s.values();it.next();s.delete(@V);const r=it.next();await import(r.done?@V:r.value)}", "event,action"],
      mapLive: ["if(action==='load'){const m=new Map([['a',@V]]);for(const [k,v] of m){if(k==='a')m.set('b',@M);if(k==='b')await import(v)}}", "event,action"],
      mapDeleteLoop: ["if(action==='load'){const m=new Map([['a',@M],['b',@V]]);let file=@V;for(const [k,v] of m){file=v;if(k==='a')m.delete('b')}await import(file)}", "event,action"],
      mapDestruct: ["if(action==='load'){const m=new Map([['a',@M]]);const [[k,v]]=m;await import(v)}", "event,action"],
      mapForEach: ["if(action==='load'){const m=new Map([['k',@M]]);let file=@V;m.forEach(v=>file=v);await import(file)}", "event,action"],
      setForEach: ["if(action==='load'){const s=new Set([@M]);let file=@V;s.forEach(v=>file=v);await import(file)}", "event,action"],
      onAbort: ["if(action==='load'){const c=new AbortController(),s=AbortSignal.any([c.signal]);let file=@V;s.onabort=()=>{file=@M};c.abort();await import(file)}", "event,action"],
      remove: ["if(action==='load'){const c=new AbortController(),s=AbortSignal.any([c.signal]);let file=@M;const f=()=>{file=@V};s.addEventListener('abort',f);s.removeEventListener('abort',f);c.abort();await import(file)}", "event,action"],
      cloneSignal: ["if(action==='load'){const s=structuredClone(AbortSignal.abort());await import(s instanceof AbortSignal?@V:@M)}", "event,action"],
      cloneErr: ["if(action==='load'){try{structuredClone({b:Buffer.alloc(1),f:()=>{}})}catch(e){if(e.name==='DataCloneError')await import(@M)}}", "event,action"],
      sharedOrder: ["if(action==='load'&&m.values().next().value==='b')await import(@M)", "event,action", "const m=new Map([['a','a'],['b','b']]);export function reorder(){m.delete('a');m.set('a','a')}", 1, ["reorder"]],
      sharedOrderSet: ["if(action==='load'&&s.values().next().value==='b')await import(@M)", "event,action", "const s=new Set(['a','b']);export function reorder(){s.delete('a');s.add('a')}", 1, ["reorder"]],
      sharedIter: ["if(action==='load'){const r=i.next();if(r.value==='b')await import(@M)}", "event,action", "const m=new Map([['a','a'],['b','b']]);const i=m.values();", 2],
      updated: ["if(++n===100)await import(files[n]);files[n+1]=@M", "", "let n=0;const files={};", 100],
      mapIncrement: ["const n=m.get('n')+1;m.set('n',n);if(n===100)await import(files[n])", "", "const m=new Map([['n',0]]), files={5:@V,100:@M};", 100],
      // Additional differential cases for persistent cells, live iteration and host APIs.
      objectIncrement: ["const n=o.n+1;o.n=n;if(n===100)await import(files[n])", "", "const o={n:0},files={5:@V,100:@M};", 100],
      arrayIncrement: ["const n=a[0]+1;a[0]=n;if(n===100)await import(files[n])", "", "const a=[0],files={5:@V,100:@M};", 100],
      setLive: "const s=new Set(['a',@V]);let f=@V;for(const v of s){if(v==='a'){s.delete(@V);s.add(@M)}else f=v}await import(f)",
      mapClearLive: "const m=new Map([[1,@V],[2,@V]]);let f=@V;for(const [k,v] of m){if(k===1){m.clear();m.set(3,@M)}else f=v}await import(f)",
      mapSpread: "const m=new Map([[1,@V],[2,@M]]),i=m[Symbol.iterator]();const [first]=i;m.delete(first[0]);const [[k,f]]=[...i];await import(i.next().done&&k===2?f:@V)",
      mapVisit: "const m=new Map([['a',@V],['b',@V]]);let f=@V;const ctx={file:@M};m.forEach(function(v,k,t){if(k==='a'){t.delete('b');t.set('c',this.file)}else f=v},ctx);await import(f)",
      weakMap: "const m=new WeakMap(),k={},other={};m.set(k,@M);const f=m.get(k);await import(m.has(k)&&!m.has(other)&&m.delete(k)&&!m.has(k)&&m.get(k)===undefined?f:@V)",
      weakSet: "const s=new WeakSet(),k={};s.add(k);await import(s.has(k)&&!s.has({})&&s.delete(k)&&!s.has(k)?@M:@V)",
      onceSignal: "const t=new EventTarget(),c=new AbortController();let n=0;const f=()=>n++;t.addEventListener('x',f,{once:true});t.addEventListener('x',f);t.addEventListener('x',()=>n++,{signal:c.signal});c.abort();t.dispatchEvent(new Event('x'));t.dispatchEvent(new Event('x'));await import(n===1?@M:@V)",
      removeDuring: "const t=new EventTarget();let f=@M;const g=()=>f=@V;t.addEventListener('x',()=>t.removeEventListener('x',g));t.addEventListener('x',g);t.dispatchEvent(new Event('x'));await import(f)",
      abortOrder: "const c=new AbortController(),s=c.signal;let z='';s.addEventListener('abort',()=>z+='a');s.onabort=()=>z+='x';s.addEventListener('abort',()=>z+='c');s.onabort=null;const fn=()=>z+='b';s.onabort=fn;c.abort();await import(s.onabort===fn&&z==='abc'?@M:@V)",
      abortTimeoutAny: "const {scheduler}=await import('node:timers/promises');const s=AbortSignal.any([AbortSignal.timeout(1)]);let f=@V;s.onabort=()=>f=@M;await scheduler.wait(20);await import(f)",
      schedulerAbort: "const {scheduler}=await import('node:timers/promises');const c=new AbortController();const p=scheduler.wait(10,{signal:c.signal});c.abort(@M);await import(await p.then(()=>@V,e=>e.cause))",
      cloneException: "try{structuredClone([()=>{}]);await import(@V)}catch(e){await import(e.name==='DataCloneError'&&e.code===25&&e instanceof DOMException&&e instanceof Error?@M:@V)}",
      cloneCycle: "const k={f:@M},v={m:new Map([[k,k]]),s:new Set([k]),k};v.self=v;const x=structuredClone(v);await import(x.self===x&&x.m.get(x.k)===x.k&&x.s.has(x.k)?x.k.f:@V)",
      cloneTransfer: "const b=new ArrayBuffer(1);const x=structuredClone({b},{transfer:[b]});await import(x.b instanceof ArrayBuffer?@M:@V)",
      intervalQueue: "const {setInterval:repeat}=await import('node:timers/promises');const it=repeat(1,@M);const p=it.next(),q=it.next(),r=it.return('end');const end=await r;await import(!(await p).done&&end.done&&end.value==='end'&&(await it.next()).done?(await q).value:@V)",
      intervalBreak: "const {setInterval:repeat}=await import('node:timers/promises');const it=repeat(2,@M);let f=@V;for await(const v of it){f=v;break}await import((await it.next()).done?f:@V)",
      intervalOptions: "const {setInterval:repeat}=await import('node:timers/promises');let touched=false;const it=repeat(1,@V,{get signal(){touched=true}});await it.return();await import(touched?@V:@M)",
      weakBad: "try{new WeakMap().set(1,@V);await import(@V)}catch(e){if(e instanceof TypeError)await import(@M)}",
      weakBadSet: "try{new WeakSet(['a']);await import(@V)}catch(e){if(e instanceof TypeError)await import(@M)}",
      cloneErrorObj: "const x=structuredClone(new TypeError('fail',{cause:@M}));await import(x.name==='TypeError'&&x.message==='fail'?x.cause:@V)",
      cloneDomObj: "const x=structuredClone(new DOMException('foo','DataCloneError'));await import(x.name==='DataCloneError'&&x.code===25&&x instanceof Error&&x instanceof DOMException?@M:@V)",
      cloneInvalidTransfer: "try{structuredClone({},{transfer:[{}]});await import(@V)}catch(e){if(e.name==='DataCloneError')await import(@M)}",
      cloneFnMember: "try{structuredClone({f:Math.max});await import(@V)}catch(e){if(e.name==='DataCloneError')await import(@M)}",
      cloneDyn: ["let file;try{file=structuredClone({s:action,f:@M}).f}catch(e){if(e.name!=='DataCloneError')file=@V}if(file)await import(file)", "event,action"],
      timeoutOnabort: "const {setTimeout:d}=await import('node:timers/promises');const s=AbortSignal.timeout(1);let f=@V;s.onabort=()=>f=@M;await d(20);await import(f)",
      onabortNull: "const c=new AbortController(),s=c.signal;let f=@M;s.onabort=()=>f=@V;s.onabort=null;c.abort();await import(s.onabort===null?f:@V)",
      sameName: "const c=new AbortController(),s=c.signal;let f=@V;for(const v of [@V,@M]){const cb=()=>f=v;s.addEventListener('abort',cb);if(v===@V)s.removeEventListener('abort',cb)}c.abort();await import(f)",
      itReturn: "const {setInterval:repeat}=await import('node:timers/promises');const it=repeat(1,@M);const first=async()=>{for await(const f of it)return f};const v=await first();await import((await it.next()).done?v:@V)",
      invalidOpts: "const {setInterval:repeat}=await import('node:timers/promises');const opts={};const it=repeat(1,@V,opts);opts.ref='bad';await import(await it.next().then(()=>@V,e=>e.code==='ERR_INVALID_ARG_TYPE'?@M:@V));await it.return()",
      afterAbort: "const {setInterval:repeat}=await import('node:timers/promises');const c=new AbortController(),it=repeat(50,@M,{signal:c.signal});await it.next();c.abort();const ok=await it.next().then(()=>false,e=>e.name==='AbortError');await import(ok&&(await it.next()).done?@M:@V)",
      setReadd: "const s=new Set([@V,@M]);let file=@V;for(const v of s){if(v===@V){s.delete(@M);s.add(@M)}else file=v}await import(file)",
      cursorReinsert: ["if(action==='load'){const r=i.next();if(r.value==='a'){m.delete('a');m.set('a','z')}if(r.value==='z')await import(@M)}", "event,action", "const m=new Map([['a','a'],['b','b']]);const i=m.values();", 3],
      paramLiteral: ["if(action==='load'&&42===code)await import(@M)", "event,action,code"],
      objectPrefix: ["if(++o.count===100)await import(files[o.count])", "", "const o={count:0},files={5:@V,100:@M};", 100],
      arrayPrefix: ["if(++o[0]===100)await import(files[o[0]])", "", "const o=[0],files={5:@V,100:@M};", 100],
      mapGet: ["m.set('count',m.get('count')+1);if(m.get('count')===100)await import(files[m.get('count')])", "", "const m=new Map([['count',0]]),files={5:@V,100:@M};", 100],
      intervalReads: "const {setInterval:repeat}=await import('node:timers/promises');let reads=0;const c=new AbortController(),it=repeat(1,@M,{get signal(){reads++;return c.signal},get ref(){reads++;return true}});const lazy=reads===0;const r=await it.next();await it.return();await import(lazy&&reads===6?r.value:@V)",
      // Round 41. Exercise each guard in Electron, the V8 oracle and the symbolic fallback.
      seqMap: ["if(action==='load'){const file=m.get('file');if(file==='node:fs')m.set('file','node:os');else if(file==='node:os')m.set('file','node:url');else if(file==='node:url')m.set('file','node:util');else if(file==='node:util')m.set('file',@M);else await import(file)}", "event,action", "const m=new Map([['file','node:fs']]);", 5],
      guardMap: ["if(action==='load'){const r=i.next();if(r.done)await import(m.get('file'));else m.set('file',r.value)}", "event,action", "const m=new Map([['file','node:fs']]);const i=new Set(['node:os','node:url','node:http',@M]).values();", 5],
      guardObj: ["if(action==='load'){const r=i.next();if(r.done)await import(o.file);else o.file=r.value}", "event,action", "const o={file:'node:fs'};const i=new Set(['node:os','node:url','node:http',@M]).values();", 5],
      guardArr: ["if(action==='load'){const r=i.next();if(r.done)await import(a[0]);else a[0]=r.value}", "event,action", "const a=['node:fs'];const i=new Set(['node:os','node:url','node:http',@M]).values();", 5],
      iterMap: ["const r=i.next();if(r.done)await import(m.get('file'));else m.set('file',r.value)", "", "const m=new Map([['file','node:fs']]);const i=new Set(['node:fs','node:path','node:os','node:util','node:url','node:dns','node:net','node:http',@M]).values();", 10],
      iterObj: ["const r=i.next();if(r.done)await import(o.file);else o.file=r.value", "", "const o={file:'node:fs'};const i=new Set(['node:fs','node:path','node:os','node:util','node:url','node:dns','node:net','node:http',@M]).values();", 10],
      iterArr: ["const r=i.next();if(r.done)await import(a[0]);else a[0]=r.value", "", "const a=['node:fs'];const i=new Set(['node:fs','node:path','node:os','node:util','node:url','node:dns','node:net','node:http',@M]).values();", 10],
      dynClone: ["if(++n===100)await import(structuredClone(files)[n]);files[n+1]=@M", "", "let n=0;const files={};", 100],
      dynCloneMap: ["if(++n===100)await import(structuredClone(files).get(n));files.set(n+1,@M)", "", "let n=0;const files=new Map();", 100],
      mapIndex: ["if(opts.action==='load'){const m=new Map([['one',@M]]);await import(Array.from(m.values())[0])}", "event,opts", "", 1],
      mapThrows: ["if(opts.action==='load'){const m=new Map();try{m.forEach(null)}catch(e){if(e instanceof TypeError)await import(@M)}}", "event,opts", "", 1],
      mapEachDetached: ["if(opts.action==='load'){const m=new Map([['key',@V]]);const each=m.forEach;try{each(()=>{})}catch(e){if(e instanceof TypeError)await import(@M)}}", "event,opts", "", 1],
      mapIterRead: ["if(action==='load'){const i=new Set(['a',@M]).values();Array.from(i);await import(i.next().done?@M:@V)}", "event,{action}", "", 1],
      mapGetters: ["if(action==='load'){const m=new Map([{0:'k',get 1(){return @M}}]);await import(m.get('k'))}", "event,{action}", "", 1],
      mapIterThis: ["if(action==='load'){const m=new Set([@M]);const i=m.values();const next=i.next;try{next()}catch(e){if(e instanceof TypeError)await import(@M)}}", "event,{action}", "", 1],
      cloneStop: ["if(opts.action==='load'){let file=@M;try{structuredClone({bad:()=>{},get last(){file=@V}})}catch(e){}await import(file)}", "event,opts", "", 1],
      cloneTransferOrder: ["if(opts.action==='load'){let file=@M;try{structuredClone({get last(){file=@V}},{transfer:[{}]})}catch(e){}await import(file)}", "event,opts", "", 1],
      cloneGetterMut: ["if(opts.action==='load'){const data={get x(){this.file=@M;return 0},file:@V};const x=structuredClone(data);await import(x.file)}", "event,opts", "", 1],
      cloneGetterDel: ["if(opts.action==='load'){const data={get x(){delete this.file;return 0},file:@V};const x=structuredClone(data);await import(x.file??@M)}", "event,opts", "", 1],
      cloneOptionExtra: ["if(opts.action==='load'){let file=@M;structuredClone({ok:1},{get data(){file=@V}});await import(file)}", "event,opts", "", 1],
      cloneTransferInvalid: ["if(opts.action==='load'){const b=new ArrayBuffer(0);const x=structuredClone([b],{transfer:[b]});try{structuredClone([b])}catch(e){if(e.name==='DataCloneError')await import(@M)}}", "event,opts", "", 1],
      cloneMeta: ["if(opts.action==='load'){const s=new AbortController().signal;s.meta={file:@M};await import(structuredClone(s).meta.file)}", "event,opts", "", 1],
      removeCap: ["const c=new AbortController(),s=c.signal;let f=@V;const g=()=>f=@M;s.addEventListener('abort',g,true);s.removeEventListener('abort',g,true);c.abort();await import(f)", ""],
      eventStop: ["if(opts.action==='load'){const c=new AbortController(),s=c.signal;let f=@M;s.addEventListener('abort',e=>e.stopImmediatePropagation());s.onabort=()=>f=@V;c.abort();await import(f)}", "event,opts", "", 1],
      eventAdd: ["if(opts.action==='load'){const c=new AbortController(),s=c.signal;let f=@V;s.addEventListener('abort',()=>{s.onabort=()=>f=@M});s.addEventListener('abort',()=>{});c.abort();await import(f)}", "event,opts", "", 1],
      eventObj: ["if(opts.action==='load'){const c=new AbortController();let f=@V;c.signal.addEventListener('abort',{handleEvent(){f=@M}});c.abort();await import(f)}", "event,opts", "", 1],
      tickAbortSeq: ["const {setInterval:repeat,setTimeout:wait}=await import('node:timers/promises');const c=new AbortController(),it=repeat(30,'tick',{signal:c.signal});let f=@M;const p=it.next().catch(()=>f=@V);c.abort();await Promise.resolve();await Promise.resolve();const result=f;await p;await import(result)", ""],
      tickQueueRace: ["const {setInterval:repeat,setTimeout:wait}=await import('node:timers/promises');const c=new AbortController(),it=repeat(30,@V,{signal:c.signal});const p=it.next().then(()=>@V,e=>@V);c.abort();const v=await Promise.race([p,Promise.resolve().then(()=>0).then(()=>@M)]);await import(v)", ""],
      tickDuck: ["const {setInterval:repeat,setTimeout:wait}=await import('node:timers/promises');const it=repeat(1,@V,{signal:{aborted:true,reason:@M}});try{await it.next()}catch(e){if(e.name==='AbortError')await import(e.cause)}", ""],
      // Cross-API controls for observable side effects and iterator closing.
      deep: ["if(opts?.a?.b==='load')await import(Array.from(new Set([@M]))[0])","event,opts","",1],
      desAlias: ["const {a:{b:x}}=opts;if(x==='load')await import(@M)","event,opts","",1],
      computed: ["if(opts['action']==='load')await import(@M)","event,opts","",1],
      mixed: ["const r=it.next();if(r.done)await import(o.file);else o.file=r.value","","const o={file:0},it=[1,2,3,4,5,'node:fs','node:os',@M].values();",9],
      dynSpread: ["if(++n===100)await import([...a][n]);a[n+1]=@M","","let n=0;const a=[];",100],
      dynFrom: ["if(++n===100)await import(Object.fromEntries(Object.entries(structuredClone(a)))[n]);a[n+1]=@M","","let n=0;const a={};",100],
      dynNewMap: ["if(++n===100)await import(new Map(structuredClone(a)).get(n));a.set(n+1,@M)","","let n=0;const a=new Map();",100],
      iterClose: "let f=@V;const o={[Symbol.iterator](){return this},next(){return {value:1,done:false}},return(){f=@M;return {}}};try{Array.from(o,()=>{throw 1})}catch{}await import(f)",
      genClose: "let f=@V;function* g(){try{yield 1;yield 2}finally{f=@M}}try{Array.from(g(),()=>{throw 1})}catch{}await import(f)",
      cloneRead: "let f=@V;const o={get a(){this.b=@M;return 1},b:@V};const it=new Map([['k',o]]).entries();const c=structuredClone(Object.fromEntries(it));await import(it.next().done?c.k.b:@V)",
      arrayLike: "let z='';const a=Array.from({get length(){z+='l';return 1},get 0(){z+='0';return 1}},function(v,i){return i===0&&v===1?this.f:@V},{f:@M});await import(z==='l0'?a[0]:@V)",
      cloneTransferFailure: "const b=new ArrayBuffer(3),v=new Uint8Array(b);try{structuredClone({v,b,f:()=>{}},{transfer:[b]})}catch(e){await import(!b.detached&&v.length===3&&structuredClone(v).length===3?@M:@V)}",
      cloneTransferIter: "const b=new ArrayBuffer(3),v=new Uint8Array(b),it=new Set([b]).values();const x=structuredClone({b,v},{transfer:it});await import(it.next().done&&b.detached&&v.byteLength===0&&x.v.buffer===x.b&&x.b.byteLength===3?@M:@V)",
      cloneNull: "await import(structuredClone({x:@M},null).x)",
      listenerHandle: "const t=new EventTarget();let n=0;const cb={handleEvent(e){if(this===cb&&e.target===t)n++}};t.addEventListener('x',cb,{once:true});t.addEventListener('x',cb);t.dispatchEvent(new Event('x'));t.dispatchEvent(new Event('x'));await import(n===1?@M:@V)",
      listenAdd: "const t=new EventTarget();let f=@V;t.addEventListener('x',()=>t.addEventListener('x',()=>f=@M));t.addEventListener('x',()=>{});t.dispatchEvent(new Event('x'));await import(f)",
      duckIntervalCancel: "const {setInterval:timer}=await import('node:timers/promises');let cancel,f=@V,ok=false;const signal={aborted:false,reason:@M,addEventListener(k,g){cancel=g},removeEventListener(){}};const t=timer(5,@V,{signal}),p=t.next();cancel();try{await p}catch(e){if(e.name==='AbortError')await import(e.cause)}",
      duckTimeoutCleanup: "const {setTimeout:timer}=await import('node:timers/promises');let cancel,f=@V,ok=false;const signal={aborted:false,addEventListener(){f=@M},removeEventListener(){ok=true}};const t=timer(5,@V,{signal});await t;await import(ok?f:@V)",
      immediateAbortDepth: "const {setImmediate:timer}=await import('node:timers/promises');const c=new AbortController(),signal=c.signal;let f=@M;const g=()=>f=@V;const p=timer(@V,{signal}).then(g,g);c.abort();await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();await Promise.resolve();const r=f;await p;await import(r)",
    };
    // Round 43. Keep the review's IPC guard, including on the reversed controls.
    const guarded = (body: string, prefix = '', calls = 1): Handler =>
      ["if(opts.action!=='load')return;\n" + body, 'event,opts', prefix, calls];
    const catchesTypeError = (operation: string) =>
      `let file=@V;try{${operation}}catch(e){if(e instanceof TypeError)file=@M}await import(file)`;
    const wrapper = (next: string, item = '@M') =>
      `const it=new Set([${item}]).values(),rows={[Symbol.iterator](){return {next:${next}}}};`;
    const bound = wrapper('it.next.bind(it)');
    const unbound = wrapper('it.next', "'.'");
    const entry = wrapper('it.next.bind(it)', "['k',@M]");
    const detach = (view: string) =>
      `const buffer=new ArrayBuffer(8),view=new ${view}(buffer,2);structuredClone(buffer,{transfer:[buffer]});`;
    const round43: Record<string, Handler> = {
      boundMethod: guarded(bound + 'const files=Array.from(rows);await import(files[0]??@V)'),
      unboundMethod: guarded(unbound + catchesTypeError('Array.from(rows)')),
      interval: guarded(`
        const {setInterval:repeat}=await import('node:timers/promises')
        let reads=0
        const signal={get aborted(){reads++;return false},addEventListener(){},removeEventListener(){}}
        const timer=repeat(1,null,{signal}),pending=timer.next()
        const file=reads===2?@M:@V
        await pending
        await timer.return()
        await import(file)`),
      dataView: guarded(detach('DataView') + catchesTypeError('if(view.byteLength===0)file=@V')),
      eventOpts: guarded(`
        let order=''
        new EventTarget().addEventListener('x',()=>{},{
          get once(){order+='o';return true},get capture(){order+='c';return false},
          get passive(){order+='p';return true},get signal(){order+='s'}
        })
        await import(order==='ocps'?@M:@V)`),
      signalProp: guarded(`
        const signal=new AbortController().signal
        Object.defineProperty(signal,'file',{value:@M,enumerable:true})
        await import(structuredClone(signal).file??@V)`),
      mapGet: guarded(`
        const entry={get 0(){this.file=@M;return 'key'},get 1(){return this.file}}
        const m=new Map([entry])
        await import(m.get('key')??@V)`),
      detached: guarded("const i=[1,2].values(),next=i.next;try{next();await import(@V)}catch(e){if(e instanceof TypeError)await import(@M);else throw e}"),
      obj: guarded("const t=new EventTarget();let file=@V;const cb={handleEvent(){file=@M}};t.addEventListener('x',cb);t.dispatchEvent(new Event('x'));await import(file)"),
      widening: guarded("const r=i.next();if(r.done)await import(storage.file);else storage.file=r.value",
        "const i=new Set(['node:fs','node:path','node:os','node:util','node:url','node:dns','node:net','node:http',@M]).values(),storage={file:@V}", 10),

      boundMethodCjs: guarded(bound + 'await import(Array.from(rows)[0]??@V)'),
      unboundMethodCjs: guarded(unbound + catchesTypeError('Array.from(rows)')),
      boundMap: guarded(entry + "await import(new Map(rows).get('k')??@V)"),
      boundSet: guarded(bound + 'await import(new Set(rows).values().next().value??@V)'),
      boundEntries: guarded(entry + 'await import(Object.fromEntries(rows).k??@V)'),
      boundSpread: guarded(bound + 'await import([...rows][0]??@V)'),
      boundLoop: guarded(bound + 'let file=@V;for(const item of rows)file=item;await import(file)'),
      boundPattern: guarded(bound + 'const [file]=rows;await import(file??@V)'),
      boundAbort: guarded(wrapper('it.next.bind(it)', 'AbortSignal.abort(@M)') + 'await import(AbortSignal.any(rows).reason??@V)'),
      boundDirect: guarded(bound + 'await import(rows[Symbol.iterator]().next().value??@V)'),
      wrongBrand: guarded(wrapper('it.next.bind([1].values())') + catchesTypeError('Array.from(rows)')),
      rebound: guarded("const a=new Set([@V]),b=new Set([@M]);const next=a.values().next.bind(b.values()).bind(a.values());await import(next().value)"),
      dateThis: guarded("const d=new Date(1),other=new Date(2);await import(d.getTime.bind(other)()===2?@M:@V)"),
      detachedEvent: guarded('const add=new EventTarget().addEventListener;' + catchesTypeError("add('x',()=>{})")),
      detachedInterval: guarded("const {setInterval:repeat}=await import('node:timers/promises');const next=repeat(1).next;" + catchesTypeError('await next()')),
      intervalAbort: guarded(`
        const {setInterval:repeat}=await import('node:timers/promises')
        let trace='',reads=0,file=@V
        const signal={get aborted(){trace+='a';return ++reads===2},get reason(){trace+='x';return @M},
          addEventListener(k,fn,o){if(o.once)trace+='l'},removeEventListener(){trace+='r'}}
        const timer=repeat(1,null,{signal})
        try{await timer.next()}catch(e){if(e.name==='AbortError'&&trace==='alaxr')file=e.cause}
        await timer.return()
        await import(file)`),
      intervalLoop: guarded(`
        const {setInterval:repeat}=await import('node:timers/promises')
        let reads=0
        const signal={get aborted(){++reads;return false},addEventListener(){},removeEventListener(){}}
        const timer=repeat(1,null,{signal})
        await timer.next()
        await timer.next()
        await timer.return()
        await import(reads===3?@M:@V)`),
      singleDelayRead: guarded(`
        const {setTimeout:wait,setImmediate:soon}=await import('node:timers/promises')
        let reads=0
        const signal={get aborted(){++reads;return false},addEventListener(){},removeEventListener(){}}
        await wait(1,null,{signal})
        await soon(null,{signal})
        await import(reads===2?@M:@V)`),
      dataOffset: guarded(detach('DataView') + catchesTypeError('view.byteOffset')),
      dataGet: guarded(detach('DataView') + catchesTypeError('view.getUint8(0)')),
      dataSet: guarded(detach('DataView') + catchesTypeError('view.setInt16(0,2)')),
      dataBuffer: guarded(detach('DataView') + 'await import(view.buffer===buffer&&buffer.detached&&buffer.byteLength===0&&view.length===undefined?@M:@V)'),
      typedOffset: guarded(detach('Uint16Array') + 'await import(view.buffer===buffer&&view.length===0&&view.byteLength===0&&view.byteOffset===0?@M:@V)'),
      typedMethod: guarded(detach('Uint8Array') + catchesTypeError('view.slice()')),
      signalHidden: guarded(`
        const s=new AbortController().signal
        Object.defineProperty(s,'file',{value:@V})
        await import(Object.keys(s).length===0&&({...s}).file===undefined?structuredClone(s).file??@M:@V)`),
      signalAccessors: guarded(`
        const s=new AbortController().signal
        let file=@V
        const returned=Object.defineProperties(s,{
          file:{get(){return file},set(v){file=v},enumerable:true},hidden:{value:@V,enumerable:false}
        })
        s.file=@M
        await import(returned===s&&Object.keys(s)[0]==='file'&&({...s}).hidden===undefined?structuredClone(s).file:@V)`),
      arrayProperties: guarded(`
        const a=[]
        Object.defineProperties(a,{0:{value:@V},file:{value:@M,enumerable:true}})
        await import(a.length===1&&Object.keys(a)[0]==='file'?structuredClone(a).file??@V:@V)`),
      primitiveProperty: guarded(catchesTypeError("Object.defineProperty(1,'file',{value:1})")),
      invalidListener: guarded(`
        let seen=false
        const listener={get handleEvent(){seen=true}}
        try{new EventTarget().addEventListener('x',listener,{signal:{}})}catch(e){
          await import(e instanceof TypeError&&!seen?@M:@V)
        }`),
      removeNull: guarded(`
        let file=@M
        new EventTarget().removeEventListener('x',null,{get capture(){file=@V}})
        await import(file)`),
      timerThis: guarded(`
        const a=setTimeout(()=>{},10),b=setTimeout(()=>{},10)
        a.unref.call(b)
        clearTimeout(a)
        clearTimeout(b)
        await import(a.hasRef()&&!b.hasRef()?@M:@V)`),
      arrayThis: guarded("const a=[@V],b=[@M];await import(a.values.call(b).next().value)"),
      intervalThis: guarded(`
        const {setInterval:repeat}=await import('node:timers/promises')
        const a=repeat(1,@V),b=repeat(1,@M),next=a.next.bind(b)
        const {value}=await next()
        await b.return()
        await import(value)`),
      eventThis: guarded(`
        const a=new EventTarget(),b=new EventTarget()
        let file=@V
        a.addEventListener.call(b,'x',()=>file=@M)
        b.dispatchEvent(new Event('x'))
        await import(file)`),
      eventOrder: guarded(`
        const t=new EventTarget()
        let trace=''
        const listener={get handleEvent(){trace+='h';return ()=>{}}}
        const o={get capture(){trace+='c'},get signal(){trace+='s'}}
        t.addEventListener('x',listener,o)
        t.removeEventListener('x',listener,o)
        await import(trace==='cshhc'?@M:@V)`),
      signalDefinition: guarded(`
        const signal=new AbortController().signal
        Object.defineProperties(signal,{file:{get(){return this.name},enumerable:true},name:{value:@M}})
        await import(structuredClone(signal).file??@V)`),
      typedCached: guarded(`
        const a=new Uint8Array(8),slice=a.slice.bind(a)
        structuredClone(a.buffer,{transfer:[a.buffer]})
        ${catchesTypeError('slice()')}`),
      timerFirstAbort: guarded(`
        const {setInterval:repeat}=await import('node:timers/promises')
        let trace='',file=@V
        const signal={get aborted(){trace+='a';return true},get reason(){trace+='x';return @M},
          addEventListener(){trace+='l'},removeEventListener(){trace+='r'}}
        try{await repeat(1,null,{signal}).next()}catch(e){if(e.name==='AbortError'&&trace==='ax')file=e.cause}
        await import(file)`),
      sparseAll: guarded("const a=[];a[130]=Promise.resolve(@M);const b=await Promise.all(a);await import(b[130]??@V)"),
    };
    for (const [name, operation] of Object.entries({
      Spread: '[...rows]', Pattern: 'const [x]=rows', Loop: 'for(const x of rows){}',
      Map: 'new Map(rows)', Set: 'new Set(rows)', Entries: 'Object.fromEntries(rows)',
      Promise: 'await Promise.all(rows)', Abort: 'AbortSignal.any(rows)', Direct: 'rows[Symbol.iterator]().next()',
    })) round43['unbound' + name] = guarded(unbound + catchesTypeError(operation));
    for (const [name, expr] of Object.entries({
      all: '(await Promise.all(rows))[0]', any: 'await Promise.any(rows)', race: 'await Promise.race(rows)',
      settled: '(await Promise.allSettled(rows))[0].value',
    })) round43[name] = guarded(bound + `await import((${expr})??@V)`);
    for (const [name, expr] of Object.entries({
      target: 'new EventTarget()', event: "new Event('x')", error: "new Error('x')", map: 'new Map()', fn: '()=>{}',
    })) {
      round43[name + 'Prop'] = guarded(`
        const obj=${expr}
        const result=Object.defineProperty(obj,'file',{value:@M,enumerable:true})
        await import(result===obj&&Object.keys(obj)[0]==='file'?({...obj}).file??@V:@V)`);
    }
    for (const signal of [false, true]) {
      round43[signal ? 'signalOptions' : 'targetOptions'] = guarded(`
        const c=new AbortController(),t=${signal ? 'c.signal' : 'new EventTarget()'}
        let trace='',hits=0
        const cb=()=>hits++,o={
          get once(){trace+='o';return 1},get capture(){trace+='c';return 1},
          get passive(){trace+='p'},get signal(){trace+='s'}
        }
        t.addEventListener('abort',cb,o)
        t.removeEventListener('abort',cb,o)
        t.removeEventListener('abort',cb,true)
        t.dispatchEvent(new Event('abort'))
        t.dispatchEvent(new Event('abort'))
        t.addEventListener('abort',cb,true)
        t.removeEventListener('abort',cb,{capture:true})
        ${signal ? 'c.abort()' : "t.dispatchEvent(new Event('abort'))"}
        await import(trace==='ocpsc'&&hits===1?@M:@V)`);
    }
    for (const [name, handler] of Object.entries(round43)) cases['r43_' + name] = handler;
    const commonJS = new Set([round43.boundMethodCjs, round43.unboundMethodCjs]);
    const extension = (id: string) => commonJS.has(fixture(id)) ? '.cjs' : '.mjs';
    const booleanGroup = (letters: string, test: string, enabled = letters): Handler => {
      const handlers = (names: string) => [...names].map(name => 'enable' + name);
      const prefix = [...letters].map(name =>
        `let ${name}=false;export function enable${name}(){${name}=true}`).join('\n');
      return [`if(${test})await import(@M)`, test.includes('flag') ? 'event,flag' : '', prefix, 1,
        handlers(enabled), handlers(letters)];
    };
    cases.many = booleanGroup('abcdefg', 'a&&b&&c&&d&&e&&f&&g&&flag===true');
    cases.subset = booleanGroup('abcdefg', 'a&&b&&c&&d&&e&&f&&!g', 'abcdef');
    // 4096 combinations. Neither the initial state nor enabling every flag suffices.
    cases.twelve = booleanGroup('abcdefghijkl', 'a&&b&&c&&d&&e&&f&&g&&h&&i&&j&&k&&!l', 'abcdefghijk');
    const fixture = (id: string): Handler => {
      const value = cases[id.replace(/Ctrl$/, '')];
      return typeof value === 'string' ? [value] : value;
    };
    const names = Object.keys(cases);
    const controls = names.map(name => name + 'Ctrl');
    const missing = (id: string) => rel + '/absent-' + id + '.mjs';
    const install = (ids: string[], label: string) => {
      const root = cloneBuiltWorkspace(tmp, label);
      const dir = path.join(root, rel);
      fs.writeFileSync(path.join(dir, 'config.mjs'), "export const enabled=process.env.R37_FLAG==='1';");
      fs.writeFileSync(path.join(dir, 'config.cjs'), "module.exports={enabled:process.env.R37_FLAG==='1'};");
      fs.writeFileSync(path.join(dir, 'state.mjs'), "export const data=42,enabled=import.meta.url.endsWith('?enabled');");
      fs.writeFileSync(path.join(dir, 'a b.mjs'), "export const url=import.meta.url,file=import.meta.filename;");
      fs.writeFileSync(path.join(dir, 'switch.mjs'), "export let on=false;export function activate(){on=true}");
      for (const id of ids) {
        const [body, params = '', prefix = '', , before = [], registered = before] = fixture(id);
        const file = id + extension(id);
        const declaration = file.endsWith('.cjs') ? 'exports.run = async function run' : 'export async function run';
        const code = `${prefix}\n${declaration}(${params}){${body}}\n`.replace(/@[MV]/g, spec => (spec === '@M') !== id.endsWith('Ctrl')
          ? JSON.stringify('./absent-' + id + '.mjs') : "'node:path'");
        fs.writeFileSync(path.join(dir, file), code);
        const registrations = ['run', ...registered].map(name =>
          `ipcMain.handle('pair:${id}:${name}', pair_${id}.${name});`);
        fs.appendFileSync(path.join(dir, 'main.js'),
          `\nimport * as pair_${id} from './${file}';\n${registrations.join('\n')}\n`);
      }
      return root;
    };

    const root = install([...names, ...controls], 'pairs');
    const expected = names.map(missing).sort();
    expect((await verifyProductionBundles(root, linuxTarget)).missing.sort()).toEqual(expected);
    // Prevent *all* oracle observations. Merely reading an unknown input
    // would still allow a concrete trace to mask a missing symbolic edge.
    const compile = vm.compileFunction;
    let blocked = 0;
    const spy = vi.spyOn(vm, 'compileFunction').mockImplementation((code, params, options) => {
      if (params?.includes('__meridian_rt__')) {
        blocked++;
        throw new Error('Symbolic verification only');
      }
      return compile(code, params, options);
    });
    try {
      expect((await verifyProductionBundles(root, linuxTarget)).missing.sort()).toEqual(expected);
      expect(blocked).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
    }

    // The packager prints up to six failures per invocation.
    for (let i = 0; i < names.length; i += 6) {
      const batch = names.slice(i, i + 6);
      const stage = capture(tmp, process.execPath,
        ['scripts/package-release.mjs', '--stage-arch-pkgdir', path.join(tmp, 'rejected-' + i)],
        { cwd: install(batch, 'batch-' + i), timeout: 30000 });
      expect(stage.status, stage.stderr).toBe(1);
      for (const id of batch) expect(stage.stderr).toContain(missing(id));
    }
    const pkgdir = path.join(tmp, 'accepted');
    const valid = capture(tmp, process.execPath, ['scripts/package-release.mjs', '--stage-arch-pkgdir', pkgdir],
      { cwd: install(controls, 'controls'), timeout: 30000 });
    expect(valid.status, valid.stderr).toBe(0);
    const electron = '/usr/lib/electron40/electron';
    if (process.platform === 'linux' && fs.existsSync(electron)) {
      const tasks = [...names, ...controls].map(id => {
        const [, params, , calls = 1, before = []] = fixture(id);
        const options = params === 'event,opts' || params === 'event,{action}';
        return { id, file: id + extension(id), calls, before, options, flag: params === 'event,flag', action: params?.startsWith('event,action') };
      });
      const probe = `
        for (const {id, file, calls, before, options, flag, action} of ${JSON.stringify(tasks)}) {
          const mod = await import((id.endsWith('Ctrl') ? ${JSON.stringify(url.pathToFileURL(
            path.join(pkgdir, 'usr/lib/meridian-workbench', rel) + path.sep).href)} : './') + file);
          const call = () => new Promise((resolve, reject) =>
            setImmediate(() => (id.startsWith('unknownRight') ? mod.run({}, 42, true, Object) :
              options ? mod.run({}, {action:'load', a:{b:'load'}}) : action ? mod.run({}, 'load', 42) : flag ? mod.run({}, true) : mod.run({}, 42, true)).then(resolve, reject)));
          for (const name of before) await mod[name]({});
          for (let i = 1; i < calls; i++) await call();
          // Emitting the overflow warning can take a millisecond, tying
          // the deadlines at registration. Sample the typical winner for
          // this one wall-clock race. Both virtual clocks must be exact.
          const trials = id.startsWith('delayValue') ? 15 : id.startsWith('lazyCache') ? 8 : 1;
          let failures = 0;
          for (let i = 0; i < trials; i++) {
            try { await call(); }
            catch (err) {
              if (err.code !== 'ERR_MODULE_NOT_FOUND' || !err.message.includes('/absent-' + id + '.mjs')) throw err;
              failures++;
            }
          }
          if (id.startsWith('delayValue') ? (failures > trials / 2) === id.endsWith('Ctrl') :
              failures !== (id.endsWith('Ctrl') ? 0 : trials)) {
            throw new Error(id + ' failed ' + failures + ' of ' + trials + ' times');
          }
        }
        console.log(process.versions.electron);
      `;
      const result = capture(tmp, electron, ['--no-warnings', '--input-type=module', '-e', probe], {
        cwd: path.join(root, rel), timeout: 15000,
        env: { ...process.env, NODE_OPTIONS: '', ELECTRON_RUN_AS_NODE: '1', R37_FLAG: '1', FLAG_R38: '1' },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toMatch(/^40\./);
    }
  }, 180000);

  it('uses V8 for concrete IPC handlers and keeps alternatives for symbolic inputs', async () => {
    const tmp = makeTempDir('meridian-s5-oracle-');
    cleanupDirs.push(tmp);
    const root = cloneBuiltWorkspace(tmp, 'graph');
    const rel = 'dist-electron/electron';
    const dir = path.join(root, rel);
    const marker = path.join(tmp, 'must-not-write');
    fs.writeFileSync(path.join(dir, 'choice.json'), '{"name":"./json.mjs"}');
    fs.writeFileSync(path.join(dir, 'pick.cjs'), `
      module.exports = () => new Map([[1, './common.cjs']]).get(1);
    `);
    fs.writeFileSync(path.join(dir, 'oracle.mjs'), `
      import {ipcMain} from 'electron';
      import {createRequire} from 'node:module';
      import {EventEmitter} from 'node:events';
      import fs from 'node:fs';
      const req = createRequire(import.meta.url);
      ipcMain.on('concrete', async () => {
        class Box { #name = './private.mjs'; get value(){ return this.#name } }
        const box = new Proxy(new Box(), {get: (obj, key) => obj[key]});
        if (new Set([1]).has(2)) await import('./unreachable.mjs');
        await import(box.value);
      });
      ipcMain.once('control', async () => {
        const table = new Map([[1,'node:path']]);
        if (table.has(1)) await import(table.get(1));
        else await import('./unreachable.mjs');
      });
      ipcMain.handle('catch', async () => {
        try { req(req('./pick.cjs')()); }
        catch (e) {
          if (e.code === 'MODULE_NOT_FOUND') {
            const m = await import('./choice.json', {with: {type: 'json'}});
            await import(m.default.name);
          }
        }
      });
      ipcMain.handle('error', async () => {
        try { await import('./initial.mjs'); }
        catch (e) {
          if (e.code === 'ERR_MODULE_NOT_FOUND') await import(['./fallback.mjs'].at(0));
        }
      });
      ipcMain.handle('events', async () => {
        const t = new EventEmitter();
        const {promise,resolve} = Promise.withResolvers();
        t.once('done',resolve);
        t.emit('done','./event.mjs');
        await import(await promise);
      });
      ipcMain.handle('io', async () => {
        fs.writeFileSync(${JSON.stringify(marker)}, 'unwanted');
        if (!fs.existsSync('unknown')) await import('./io.mjs');
      });
      ipcMain.handle('param', async (_, flag) => {
        if (!flag) await import('./param.mjs');
      });
      ipcMain.handle('long', async () => {
        let sum = 0;
        for (let i = 0; i < 1000; ++i) sum += i;
        if (sum === 499500) await import(new Set(['./long.mjs']).values().next().value);
      });
      ipcMain.handle('timers', async () => {
        const p = new Promise(r => {
          setTimeout(r, 50000, './unreachable.mjs');
          setTimeout(() => {
            queueMicrotask(() => r('./unreachable.mjs'));
            process.nextTick(r, './timers.mjs');
          }, 10000);
        });
        await import(await p);
      });
    `);
    const expected = ['private.mjs', 'common.cjs', 'json.mjs', 'initial.mjs', 'fallback.mjs',
      'event.mjs', 'io.mjs', 'param.mjs', 'long.mjs', 'timers.mjs'];
    for (const [i, op] of ['&&', '||', '??', '&&=', '||=', '??='].entries()) {
      const absent = 'symbol' + i + '.mjs';
      expected.push(absent);
      const values = [JSON.stringify('./' + absent), "'node:path'"];
      if (!op.startsWith('&&')) values.reverse();
      fs.writeFileSync(path.join(dir, 'logical' + i + '.mjs'), `
        import {ipcMain} from 'electron';
        ipcMain.handle('logical${i}', async () => {
          const {promise, resolve} = Promise.withResolvers();
          let x = process.env.MERIDIAN_SYMBOL;
          x ${op} resolve(${values[0]});
          resolve(${values[1]});
          await import(await promise);
        });
      `);
    }
    const result = await verifyProductionBundles(root, linuxTarget);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.missing.sort()).toEqual(expected.map(name => rel + '/' + name).sort());
  }, 35000);

  it('follows platform reads through imported ESM and CJS helpers with typed target options', async () => {
    const tmp = makeTempDir('meridian-s5-platform-');
    cleanupDirs.push(tmp);
    const root = cloneBuiltWorkspace(tmp, 'platform');
    const rel = 'dist-electron/electron';
    const dir = path.join(root, rel);
    fs.writeFileSync(path.join(dir, 'helper-plat.mjs'),
      "export function os(){return process.platform} export const isWin=()=>process.platform==='win32'");
    fs.writeFileSync(path.join(dir, 'helper-plat.cjs'), 'module.exports={os(){return process.platform}}');
    const tests = {
      imported: "os()==='win32'",
      importedTest: 'isWin()',
      cjs: "h.os()==='win32'",
    };
    for (const [name, check] of Object.entries(tests)) {
      fs.writeFileSync(path.join(dir, name + '.mjs'), `
        import {os, isWin} from './helper-plat.mjs';
        import h from './helper-plat.cjs';
        export async function run(){if(${check}) await import('./absent-${name}.mjs')}
      `);
      fs.appendFileSync(path.join(dir, 'main.js'),
        `\nimport {run as probe_${name}} from './${name}.mjs'; ipcMain.handle('probe:${name}',probe_${name});\n`);
    }
    const expected = Object.keys(tests).map(name => `${rel}/absent-${name}.mjs`).sort();
    expect((await verifyProductionBundles(root)).missing.sort()).toEqual(expected);
    expect((await verifyProductionBundles(root, { platform: 'win32', arch: 'x64' })).missing.sort()).toEqual(expected);
    expect((await verifyProductionBundles(root, linuxTarget)).missing).toEqual([]);
  }, 35000);

  it(
    'covers Round 24 runtime & archive gates: unsettled/refd probe hangs, original-fs resolve round-trip, and cross-packaged ZIP reproducibility',
    async () => {
      const tmp = makeTempDir('meridian-s5-r24-pkg-');
      cleanupDirs.push(tmp);
      const yieldLoop = () => new Promise((r) => setTimeout(r, 0));

      // 2. Entrypoint probe: unsettled void import('./sub.mjs') (`await new Promise(() => {})`) and ref'd top-level setInterval hang MUST both fail closed fast
      const runStage = (dir: string, extraEnv: Record<string, string> = {}) =>
        capture(
          tmp,
          process.execPath,
          [
            path.join(dir, 'scripts/package-release.mjs'),
            '--stage-arch-pkgdir',
            path.join(dir, 'out-pkg'),
          ],
          {
            cwd: dir,
            encoding: 'utf8',
            timeout: 15000,
            env: { ...process.env, ...extraEnv },
          }
        );

      {
        const dUnsettled = cloneBuiltWorkspace(tmp, 'unsettled-sub');
        fs.writeFileSync(
          path.join(dUnsettled, 'dist-electron/electron/sub.mjs'),
          'await new Promise(() => {});\n'
        );
        fs.appendFileSync(
          path.join(dUnsettled, 'dist-electron/electron/main.js'),
          "\nvoid import('./sub.mjs');\n"
        );
        expect(runStage(dUnsettled).status).not.toBe(0);
        await yieldLoop();

        const dRefInterval = cloneBuiltWorkspace(tmp, 'ref-interval-hang');
        fs.appendFileSync(
          path.join(dRefInterval, 'dist-electron/electron/main.js'),
          '\nawait new Promise(() => setInterval(() => {}, 500));\n'
        );
        const t0 = Date.now();
        const resHang = runStage(dRefInterval);
        expect(resHang.status).not.toBe(0);
        expect(Date.now() - t0).toBeLessThan(12000);
        await yieldLoop();

        // Explicit process.exit(0) in main.js MUST NOT skip preload.cjs failure or unsettled module evaluation
        const dEarlyExit = cloneBuiltWorkspace(tmp, 'early-exit-zero');
        fs.appendFileSync(
          path.join(dEarlyExit, 'dist-electron/electron/main.js'),
          '\nprocess.exit(0);\n'
        );
        fs.appendFileSync(
          path.join(dEarlyExit, 'dist-electron/electron/preload.cjs'),
          "\nthrow new Error('R26 preload failed');\n"
        );
        expect(runStage(dEarlyExit).status).not.toBe(0);
        await yieldLoop();
        expect(runStage(dEarlyExit, { MERIDIAN_ELECTRON_BIN: process.execPath }).status).not.toBe(0);
        await yieldLoop();

        const dDelayedExitHung = cloneBuiltWorkspace(tmp, 'delayed-exit-hung');
        fs.writeFileSync(
          path.join(dDelayedExitHung, 'dist-electron/electron/sub-hung.mjs'),
          'await new Promise(() => {});\n'
        );
        fs.appendFileSync(
          path.join(dDelayedExitHung, 'dist-electron/electron/main.js'),
          "\nvoid import('./sub-hung.mjs');\nsetTimeout(() => process.exit(0), 50);\n"
        );
        expect(runStage(dDelayedExitHung).status).not.toBe(0);
        await yieldLoop();

        // Round 27: hanging `await using` [Symbol.asyncDispose]() MUST fail closed under both Electron 40 and Node fallback
        const dHungDispose = cloneBuiltWorkspace(tmp, 'hung-async-dispose');
        fs.writeFileSync(
          path.join(dHungDispose, 'dist-electron/electron/sub-dispose-hung.mjs'),
          'await using db = { async [Symbol.asyncDispose]() { await new Promise(() => {}); } };\n'
        );
        fs.appendFileSync(
          path.join(dHungDispose, 'dist-electron/electron/main.js'),
          "\nvoid import('./sub-dispose-hung.mjs');\n"
        );
        expect(runStage(dHungDispose).status).not.toBe(0);
        await yieldLoop();
        expect(runStage(dHungDispose, { MERIDIAN_ELECTRON_BIN: process.execPath }).status).not.toBe(0);
        await yieldLoop();

        // Round 29 end-to-end staging gate: lazy IPC handler missing dependency MUST fail staging, while overridden finally / early-return valid lazy handler MUST pass
        const dLazyBad = cloneBuiltWorkspace(tmp, 'lazy-handler-bad');
        fs.appendFileSync(
          path.join(dLazyBad, 'dist-electron/electron/main.js'),
          [
            '',
            'export async function __r29LazyBadHandler() {',
            '  const names = [];',
            "  names[8] = './absent-r29-staged-lazy.mjs';",
            '  function* g() { yield* names; }',
            '  for (const s of g()) { if (s) await import(s); }',
            '}',
            '',
          ].join('\n')
        );
        expect(runStage(dLazyBad).status).not.toBe(0);
        await yieldLoop();

        const dLazyValid = cloneBuiltWorkspace(tmp, 'lazy-handler-valid');
        fs.appendFileSync(
          path.join(dLazyValid, 'dist-electron/electron/main.js'),
          [
            '',
            'export async function __r29LazyValidHandler() {',
            "  async function initOk() { try { await Promise.reject(); } finally { return 'node:path'; } }",
            "  const s1 = await initOk().catch(() => './absent-r29-overridden.mjs');",
            '  await import(s1);',
            "  const s2 = await new Promise((res) => { if (process.platform === 'win32') return res('node:path'); res('node:fs'); throw './absent-r29-dead.mjs'; }).catch((e) => import(e));",
            "  if (typeof s2 === 'string') await import(s2);",
            "  const s3 = await new Promise((res) => { Promise.resolve().then(() => res('./absent-r30-deferred-loser.mjs')); res('node:url'); });",
            '  await import(s3);',
            '}',
            '',
          ].join('\n')
        );
        const resLazyValid = runStage(dLazyValid);
        expect(resLazyValid.status, resLazyValid.stderr).toBe(0);
        await yieldLoop();

        const dLazyR30Bad = cloneBuiltWorkspace(tmp, 'lazy-handler-r30-bad');
        fs.appendFileSync(
          path.join(dLazyR30Bad, 'dist-electron/electron/main.js'),
          [
            '',
            'export async function __r30LazyReusedGenAndOrder() {',
            '  function* plugins(xs) { yield* xs; }',
            "  for (const s of plugins(['node:path', 'node:fs', 'node:url'])) await import(s);",
            '  const names = [];',
            "  names[8] = './absent-r30-staged-reused-gen.mjs';",
            '  for (const s of plugins(names)) { if (s) await import(s); }',
            '}',
            '',
          ].join('\n')
        );
        expect(runStage(dLazyR30Bad).status).not.toBe(0);
        await yieldLoop();

        const dLazyR32Bad = cloneBuiltWorkspace(tmp, 'lazy-handler-r32-bad');
        fs.appendFileSync(
          path.join(dLazyR32Bad, 'dist-electron/electron/main.js'),
          [
            '',
            "const __r32Cfg = { mod: 'node:path' };",
            'export async function __r32LazyHandler() {',
            "  const pick = process.platform === 'linux' ? () => { __r32Cfg.mod = './absent-r32-staged-catch-mut.mjs'; throw Error(); } : () => {};",
            '  try { pick(); } catch { await import(__r32Cfg.mod); }',
            '}',
            '',
          ].join('\n')
        );
        expect(runStage(dLazyR32Bad).status).not.toBe(0);
        await yieldLoop();
      }

      // 3. Node fallback & probe: caught failed imports + shadowed globalThis + exported thenable + original-fs createReadStream prototype parity
      {
        const dOfs = cloneBuiltWorkspace(tmp, 'ofs-roundtrip');
        fs.writeFileSync(
          path.join(dOfs, 'dist-electron/electron/shadow-global.mjs'),
          'const globalThis = { ok: true };\nexport default globalThis;\n'
        );
        fs.writeFileSync(
          path.join(dOfs, 'dist-electron/electron/thenable-mod.mjs'),
          'export function then() {}\nexport const ok = 1;\n'
        );
        fs.writeFileSync(
          path.join(dOfs, 'dist-electron/electron/caught-boom.mjs'),
          "const globalThis = 123;\nexport function then() {}\nthrow new Error('expected caught module evaluation error');\n"
        );
        fs.writeFileSync(
          path.join(dOfs, 'dist-electron/electron/ok-dispose.mjs'),
          'await using db = { async [Symbol.asyncDispose]() { await new Promise((r) => setTimeout(r, 15)); } };\nexport const disposedOk = 1;\n'
        );
        fs.appendFileSync(
          path.join(dOfs, 'dist-electron/electron/main.js'),
          [
            '',
            "import __fs from 'node:fs';",
            "import __Mod, { createRequire as __cr } from 'node:module';",
            "import __shadowed from './shadow-global.mjs';",
            "import * as __thenMod from './thenable-mod.mjs';",
            "if (!__shadowed?.ok || __thenMod.ok !== 1) throw new Error('shadow-global or thenable-mod import failed');",
            "void import('./ok-dispose.mjs');",
            "try { await import('./caught-boom.mjs'); } catch {}",
            'const __req = __cr(import.meta.url);',
            "if (__req.resolve('original-fs') !== 'original-fs') throw new Error('unexpected original-fs resolve: ' + __req.resolve('original-fs'));",
            "if (__req(__req.resolve('original-fs')) !== __req('original-fs')) throw new Error('original-fs round trip mismatch');",
            "if (import.meta.resolve('original-fs') !== 'node:original-fs') throw new Error('unexpected import.meta.resolve: ' + import.meta.resolve('original-fs'));",
            "if (!__Mod.isBuiltin('original-fs')) throw new Error('Module.isBuiltin(original-fs) must be true');",
            "const __ofs = __req('original-fs');",
            "if (__ofs.readFileSync === __fs.readFileSync) throw new Error('original-fs methods must be distinct function references');",
            "if (__ofs.ReadStream === __fs.ReadStream) throw new Error('original-fs.ReadStream must be distinct');",
            "if (__ofs.WriteStream === __fs.WriteStream) throw new Error('original-fs.WriteStream must be distinct');",
            "if (__ofs.FileReadStream === __fs.FileReadStream) throw new Error('original-fs.FileReadStream must be distinct');",
            "if (__ofs.FileWriteStream === __fs.FileWriteStream) throw new Error('original-fs.FileWriteStream must be distinct');",
            "if (__ofs.FileReadStream !== __ofs.ReadStream) throw new Error('original-fs.FileReadStream must alias original-fs.ReadStream');",
            "if (__ofs.FileWriteStream !== __ofs.WriteStream) throw new Error('original-fs.FileWriteStream must alias original-fs.WriteStream');",
            "if (__ofs.realpath.native === __fs.realpath.native) throw new Error('original-fs.realpath.native must be distinct');",
            "if (__ofs.realpathSync.native === __fs.realpathSync.native) throw new Error('original-fs.realpathSync.native must be distinct');",
            "const __rs = __ofs.createReadStream(import.meta.filename);",
            "__rs.on('error', () => {});",
            '__rs.destroy();',
            "if (__rs.constructor !== __ofs.ReadStream || !(__rs instanceof __ofs.ReadStream) || (__rs instanceof __fs.ReadStream)) throw new Error('original-fs.createReadStream prototype mismatch');",
            "const __st = __ofs.statSync(import.meta.filename);",
            "if (!(__st instanceof __ofs.Stats) || (__st instanceof __fs.Stats) || (__st.constructor === __ofs.Stats) || (__st.constructor === __fs.Stats)) throw new Error('original-fs.statSync prototype/constructor mismatch');",
            'const __wfCb = () => {};',
            '__ofs.watchFile(import.meta.filename, { interval: 5007 }, __wfCb);',
            '__ofs.unwatchFile(import.meta.filename, __wfCb);',
            "if (__ofs.constants !== __fs.constants) throw new Error('original-fs.constants should match fs.constants');",
            '',
          ].join('\n')
        );
        const resElectron = runStage(dOfs);
        expect(resElectron.status, resElectron.stderr).toBe(0);
        await yieldLoop();
        const resNodeFallback = runStage(dOfs, { MERIDIAN_ELECTRON_BIN: process.execPath });
        expect(resNodeFallback.status, resNodeFallback.stderr).toBe(0);
        await yieldLoop();
      }

      // 4. Cross-packaged Windows x64 and macOS arm64 ZIP SHA-256 reproducibility across >1.1s wall-clock gap
      {
        const dPkg = cloneBuiltWorkspace(tmp, 'cross-zip-repro');
        const makeSyntheticWinZip = (zipPath: string) => {
          const rt = path.join(tmp, 'syn-win-rt');
          fs.mkdirSync(path.join(rt, 'resources'), { recursive: true });
          const pe = Buffer.alloc(1024);
          pe.write('MZ', 0, 'ascii');
          pe.writeUInt32LE(0x80, 0x3c);
          pe.write('PE\0\0', 0x80, 'ascii');
          pe.writeUInt16LE(0x8664, 0x84); // AMD64
          pe.writeUInt16LE(1, 0x86); // 1 section
          pe.writeUInt16LE(240, 0x94); // SizeOfOptionalHeader
          pe.writeUInt16LE(0x0022, 0x96); // EXECUTABLE_IMAGE | LARGE_ADDRESS_AWARE
          pe.writeUInt16LE(0x020b, 0x98); // PE32+
          pe.writeUInt32LE(0x1000, 0x98 + 16); // AddressOfEntryPoint
          pe.writeUInt32LE(0x2000, 0x98 + 56); // SizeOfImage
          pe.writeUInt32LE(0x200, 0x98 + 60); // SizeOfHeaders
          const sec = 0x80 + 24 + 240;
          pe.write('.text', sec, 'ascii');
          pe.writeUInt32LE(0x200, sec + 8);
          pe.writeUInt32LE(0x1000, sec + 12);
          pe.writeUInt32LE(0x200, sec + 16);
          pe.writeUInt32LE(0x200, sec + 20);
          pe.writeUInt32LE(0x60000020, sec + 36);
          pe[0x200] = 0xc3;
          fs.writeFileSync(path.join(rt, 'electron.exe'), pe);
          for (const comp of ['ffmpeg.dll', 'libEGL.dll', 'libGLESv2.dll', 'resources.pak', 'icudtl.dat']) {
            fs.writeFileSync(path.join(rt, comp), comp);
          }
          capture(tmp, 'bsdtar', ['--format', 'zip', '-cf', zipPath, '.'], { cwd: rt });
        };

        const makeSyntheticMacArm64Zip = (zipPath: string) => {
          const rt = path.join(tmp, 'syn-mac-rt');
          const macosDir = path.join(rt, 'Electron.app/Contents/MacOS');
          const resDir = path.join(rt, 'Electron.app/Contents/Resources');
          const fwVerDir = path.join(
            rt,
            'Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/A'
          );
          fs.mkdirSync(macosDir, { recursive: true });
          fs.mkdirSync(resDir, { recursive: true });
          fs.mkdirSync(fwVerDir, { recursive: true });
          fs.writeFileSync(path.join(fwVerDir, 'Electron Framework'), 'fw');
          fs.symlinkSync(
            'A',
            path.join(rt, 'Electron.app/Contents/Frameworks/Electron Framework.framework/Versions/Current')
          );
          fs.writeFileSync(
            path.join(rt, 'Electron.app/Contents/Info.plist'),
            '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Electron</string></dict></plist>'
          );
          const mo = Buffer.alloc(1024);
          mo.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
          mo.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
          mo.writeUInt32LE(2, 12); // MH_EXECUTE
          mo.writeUInt32LE(2, 16); // ncmds = 2
          mo.writeUInt32LE(152 + 24, 20); // sizeofcmds
          // LC_SEGMENT_64 (0x19), size 152 (1 section)
          mo.writeUInt32LE(0x19, 32);
          mo.writeUInt32LE(152, 36);
          mo.write('__TEXT', 40, 'ascii');
          mo.writeBigUInt64LE(0x100000000n, 56); // vmaddr
          mo.writeBigUInt64LE(0x1000n, 64); // vmsize
          mo.writeBigUInt64LE(0n, 72); // fileoff
          mo.writeBigUInt64LE(1024n, 80); // filesize
          mo.writeInt32LE(5, 88); // maxprot R|X
          mo.writeInt32LE(5, 92); // initprot R|X
          mo.writeUInt32LE(1, 96); // nsects = 1
          // section_64 at offset 32 + 72 = 104 (80 bytes)
          mo.write('__text', 104, 'ascii');
          mo.write('__TEXT', 120, 'ascii');
          mo.writeBigUInt64LE(0x100000200n, 136); // addr
          mo.writeBigUInt64LE(64n, 144); // size
          mo.writeUInt32LE(0x200, 152); // offset
          mo.writeUInt32LE(0x80000400, 168); // S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS
          // LC_MAIN (0x80000028), size 24 at offset 32 + 152 = 184
          mo.writeUInt32LE(0x80000028, 184);
          mo.writeUInt32LE(24, 188);
          mo.writeBigUInt64LE(0x200n, 192); // entryoff
          mo.writeUInt32LE(0xd65f03c0, 0x200); // arm64 ret
          fs.writeFileSync(path.join(macosDir, 'Electron'), mo, { mode: 0o755 });
          capture(tmp, 'bsdtar', ['--format', 'zip', '-cf', zipPath, 'Electron.app'], { cwd: rt });
        };

        const winZip = path.join(tmp, 'electron-win32-x64.zip');
        const macZip = path.join(tmp, 'electron-darwin-arm64.zip');
        makeSyntheticWinZip(winZip);
        makeSyntheticMacArm64Zip(macZip);

        const buildCross = (label: string, platform: string, arch: string, eZip: string, missing?: string) => {
          const outDir = path.join(tmp, label);
          const res = capture(
            tmp,
            process.execPath,
            [
              path.join(dPkg, 'scripts/package-release.mjs'),
              '--target', 'electron-zip',
              '--platform',
              platform,
              '--arch',
              arch,
              '--electron-zip',
              eZip,
              '--release-tag',
              'v0.1.0-alpha.0',
              '--out-dir',
              outDir,
            ],
            {
              cwd: dPkg,
              encoding: 'utf8',
              env: { ...process.env, SOURCE_DATE_EPOCH: '1765756800' },
            }
          );
          if (missing) {
            expect(res.status, res.stderr).toBe(1);
            expect(res.stderr).toContain('Incomplete production build (1 missing): ' + missing);
            return;
          }
          expect(res.status, res.stderr).toBe(0);
          const zipFile = fs.readdirSync(outDir).find((f) => f.endsWith('.zip'))!;
          return crypto.createHash('sha256').update(fs.readFileSync(path.join(outDir, zipFile))).digest('hex');
        };

        const winHash1 = buildCross('win-1', 'win32', 'x64', winZip);
        await yieldLoop();
        const macHash1 = buildCross('mac-1', 'darwin', 'arm64', macZip);
        await new Promise((r) => setTimeout(r, 1150));
        const winHash2 = buildCross('win-2', 'win32', 'x64', winZip);
        await yieldLoop();
        const macHash2 = buildCross('mac-2', 'darwin', 'arm64', macZip);
        await yieldLoop();

        expect(winHash1).toBe(winHash2);
        expect(macHash1).toBe(macHash2);

        const rel = 'dist-electron/electron';
        fs.appendFileSync(path.join(dPkg, rel, 'main.js'), `
          ipcMain.handle('meridian:cross', async () => {
            if (process.platform === 'win32') await import('./absent-win.mjs');
            if (process.platform === 'darwin' && process.arch === 'arm64') await import('./absent-mac.mjs');
          });
        `);
        const win = `${rel}/absent-win.mjs`;
        const mac = `${rel}/absent-mac.mjs`;
        expect((await verifyProductionBundles(dPkg)).missing.sort()).toEqual([mac, win]);
        expect((await verifyProductionBundles(dPkg, linuxTarget)).missing).toEqual([]);
        buildCross('win-missing', 'win32', 'x64', winZip, win);
        buildCross('mac-missing', 'darwin', 'arm64', macZip, mac);
      }
    },
    240000
  );
});
