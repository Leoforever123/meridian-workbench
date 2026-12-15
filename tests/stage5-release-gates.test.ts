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

  it('preserves cross-module import.meta, URL dynamic imports, bound helpers, trailing spreads, and isolated array state', async () => {
    const tmp = makeTempDir('meridian-s5-verifier-');
    cleanupDirs.push(tmp);

    // 1. Exported import.meta (valid when target is in defining module dir; rejected when only in consumer dir)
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
      const resGood = await verifyProductionBundles(dGood);
      expect(resGood.missing).toEqual([]);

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
      const resBad = await verifyProductionBundles(dBad);
      expect(resBad.missing.some((m: string) => m.includes('dist-electron/core/feature.mjs'))).toBe(
        true
      );
    }

    // 2. Passing caller import.meta into helper + import(new URL(...)) + .bind(...)
    {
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

      const dUrlObj = cloneBuiltWorkspace(tmp, 'dynamic-url-obj');
      fs.writeFileSync(
        path.join(dUrlObj, 'dist-electron/core/helper.mjs'),
        'export const load = (s) => import(new URL(s, import.meta.url));\n'
      );
      fs.writeFileSync(
        path.join(dUrlObj, 'dist-electron/electron/lazy.mjs'),
        "import { load } from '../core/helper.mjs';\nawait load('./feature.mjs');\n"
      );
      expect(
        (await verifyProductionBundles(dUrlObj)).missing.some((m: string) =>
          m.includes('dist-electron/core/feature.mjs')
        )
      ).toBe(true);

      const dBound = cloneBuiltWorkspace(tmp, 'bound-helper');
      fs.writeFileSync(
        path.join(dBound, 'dist-electron/core/helper.mjs'),
        "function read(s) { return import(s); }\nexport const load = read.bind(null, './feature.mjs');\n"
      );
      fs.writeFileSync(
        path.join(dBound, 'dist-electron/electron/lazy.mjs'),
        "import { load } from '../core/helper.mjs';\nawait load();\n"
      );
      expect(
        (await verifyProductionBundles(dBound)).missing.some((m: string) =>
          m.includes('dist-electron/core/feature.mjs')
        )
      ).toBe(true);
    }

    // 3. Unknown trailing spreads & isolated uncalled array mutations / array.length truncation
    {
      const dTrail = cloneBuiltWorkspace(tmp, 'trailing-spread');
      fs.writeFileSync(
        path.join(dTrail, 'dist-electron/electron/trail.cjs'),
        "function load(...args) { return require.resolve('typescript', ...args); }\nmodule.exports = load;\n"
      );
      expect(
        (await verifyProductionBundles(dTrail)).missing.some((m: string) =>
          m.includes('typescript')
        )
      ).toBe(true);

      const dUnusedArr = cloneBuiltWorkspace(tmp, 'unused-arr-reset');
      fs.writeFileSync(
        path.join(dUnusedArr, 'dist-electron/electron/arr-reset.mjs'),
        "import { createRequire } from 'node:module';\nconst loaders = [createRequire(import.meta.url)];\nexport function reset() { loaders[0] = () => {}; }\nexport function start() { return loaders[0]('typescript'); }\n"
      );
      expect(
        (await verifyProductionBundles(dUnusedArr)).missing.some((m: string) =>
          m.includes('typescript')
        )
      ).toBe(true);

      const dArrLen = cloneBuiltWorkspace(tmp, 'arr-length-zero');
      fs.writeFileSync(
        path.join(dArrLen, 'dist-electron/electron/arr-len.mjs'),
        "import { createRequire } from 'node:module';\nconst a = [() => {}];\na.length = 0;\na.push(createRequire(import.meta.url));\na[0]('typescript');\n"
      );
      expect(
        (await verifyProductionBundles(dArrLen)).missing.some((m: string) =>
          m.includes('typescript')
        )
      ).toBe(true);
    }
  });

  it('models generator partial spread exhaustion and for...of break IteratorClose finally & closure semantics', async () => {
    const tmp = makeTempDir('meridian-s5-gen-');
    cleanupDirs.push(tmp);

    const runGenCase = async (name: string, body: string) => {
      const d = cloneBuiltWorkspace(tmp, name);
      fs.writeFileSync(path.join(d, 'dist-electron/electron/data.json'), '{"ok":true}\n');
      fs.writeFileSync(
        path.join(d, 'dist-electron/electron/gen-case.mjs'),
        `${body}\nawait import('./data.json', opts);\n`
      );
      return (await verifyProductionBundles(d)).missing;
    };

    expect(
      (
        await runGenCase(
          'partial-spread',
          "let opts = { with: { type: 'json' } };\nfunction* g() { yield 1; delete opts.with; }\nconst it = g();\nit.next();\n[...it];"
        )
      ).length
    ).toBeGreaterThan(0);

    expect(
      (
        await runGenCase(
          'first-finally',
          "let opts = { with: { type: 'json' } };\nfunction* g() { try { yield 1; } finally { delete opts.with; } }\nfor (const i of g()) break;"
        )
      ).length
    ).toBeGreaterThan(0);

    expect(
      (
        await runGenCase(
          'first-next-invalid',
          "let opts = {};\nfunction* g() { yield 1; opts = { with: { type: 'json' } }; }\nconst it = g();\nfor (const i of it) break;\nit.next();"
        )
      ).length
    ).toBeGreaterThan(0);

    expect(
      await runGenCase(
        'first-next-valid',
        "let opts = { with: { type: 'json' } };\nfunction* g() { yield 1; delete opts.with; }\nconst it = g();\nfor (const i of it) break;\nit.next();"
      )
    ).toEqual([]);
  });

  it('enforces delayed unawaited import failures and Electron 40 builtin parity in Node fallback staging', () => {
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

    // 1. Delayed 120ms unawaited dynamic import throw must fail staging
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

    // 2. Node fallback: process.getBuiltinModule('node:fs').mkstempSync is absent AND ESM fs === CJS require('node:fs') + original-fs works
    const dParityOk = cloneBuiltWorkspace(tmp, 'fallback-parity-ok');
    fs.appendFileSync(
      path.join(dParityOk, 'dist-electron/electron/main.js'),
      [
        '',
        "import __fsEsm from 'node:fs';",
        "import { readFile as __origRead } from 'node:original-fs';",
        "import __origDefault from 'original-fs';",
        "import { createRequire as __cr } from 'node:module';",
        'const __req = __cr(import.meta.url);',
        "if (__req('node:fs') !== __fsEsm) throw new Error('ESM/CJS fs mismatch');",
        "if (typeof __origRead !== 'function' || typeof __origDefault.readFile !== 'function') throw new Error('original-fs missing');",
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
  }, 45000);
});
