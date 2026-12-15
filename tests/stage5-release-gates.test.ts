import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyProductionBundles } from '../scripts/verify-production-bundles.mjs';

const REPO_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix: string): string {
  const base =
    process.env.MERIDIAN_TMP_DIR ?? (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
  return fs.mkdtempSync(path.join(base, prefix));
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
        spawnSync(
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
});
