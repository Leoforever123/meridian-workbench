import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { load } from 'js-yaml';
import { verifyProductionBundles } from '../scripts/verify-production-bundles.mjs';

const REPO_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
const linuxTarget = { platform: 'linux', arch: 'x64', esmResolve: null };

function makeTempDir(prefix: string): string {
  const base = process.env.MERIDIAN_TMP_DIR ?? (fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir());
  return fs.mkdtempSync(path.join(base, prefix));
}

// File-backed stdio avoids socketpair() in the read-only review sandbox.
// Keep diagnostics even for deliberately rejected builds.
function capture(tmp: string, cmd: string, args: string[], options: SpawnSyncOptions) {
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

const cleanupDirs: string[] = [];
function temp() {
  const dir = makeTempDir('meridian-static-');
  cleanupDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const root = temp();
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const main = 'dist-electron/electron/main.js';
  const pkg = { main, type: 'module', dependencies: { example: '1.0.0' } };
  put('package.json', JSON.stringify(pkg));
  put('node_modules/example/package.json', JSON.stringify({ name: 'example', main: 'index.js' }));
  put('node_modules/example/index.js', 'module.exports=42;');
  put(
    main,
    `import sample from "example"; export { x } from './component.mjs'; import('./late.mjs');
    import config from './settings.json' with {type:'json'};
    import('./settings.json', {with:{type:'json'}});`
  );
  put('dist-electron/electron/late.mjs', 'export default 1');
  put('dist-electron/electron/component.mjs', 'export const x = 1');
  put('dist-electron/electron/settings.json', '{}');
  put(
    'dist-electron/electron/preload.cjs',
    `require('electron'); require.resolve('./settings.json'); require('example');`
  );
  put('dist-electron/core/ledger-worker.js', "import {DatabaseSync} from 'node:sqlite'");
  put('dist-electron/core/dsh-runner.js', "import {spawn} from 'node:child_process'");
  put('src/dsh-plugin/zero-tool-guard.mjs', 'export function apply() {}');
  put('src/dsh-plugin/memory-session-data.mjs', 'export function apply() {}');
  put('src/dsh-plugin/allowed-tools.mjs', 'export function apply() {}');
  put(
    'dist/index.html',
    '<script type="module" src="./app.js"></script><link rel="stylesheet" href="./app.css">'
  );
  put('dist/app.js', "import './chunk.js'; import('./lazy.js');");
  put('dist/chunk.js', 'void 0');
  put('dist/lazy.js', 'void 0');
  put('dist/app.css', '@import "./font.css"; body {background:url(./paper.png?q=1)}');
  put('dist/font.css', '@font-face{font-family:Test;src:url("./text.woff2")}');
  put('dist/text.woff2', 'font');
  put('dist/paper.png', 'image');
  return { root, put, main, pkg };
}

describe('Production graph', () => {
  it('checks out the requested manual release tag for packaging', () => {
    const workflow = load(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8')) as {
      jobs: Record<string, { steps: { uses?: string; with?: { ref?: string } }[] }>;
    };
    const checkout = workflow.jobs['build-packages'].steps.find((step) => step.uses === 'actions/checkout@v4');
    expect(checkout?.with?.ref).toBe('${{ inputs.release_tag }}');
  });

  it('verifies the real production build in less than two seconds', async () => {
    const start = performance.now();
    const { missing, specs } = await verifyProductionBundles(REPO_ROOT);
    expect(missing).toEqual([]);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(specs.esm).toContain('zod');
    expect(
      specs.esmDetails.some((d) => d.spec === 'node:sqlite' && d.importedNames.includes('DatabaseSync'))
    ).toBe(true);
  });

  it('resolves literal ESM, CJS and JSON without executing application code', async () => {
    const { root, put } = fixture();
    put('dist-electron/core/other.mjs', "throw Error('must never run')");
    const { missing, specs } = await verifyProductionBundles(root);
    expect(missing).toEqual([]);
    expect(specs.esm).toEqual(['example']);
    expect(specs.cjs).toEqual(['example']);
    expect(
      (
        await verifyProductionBundles(root, {
          esmResolve: () => {
            throw new Error('not installed');
          },
        })
      ).missing.join()
    ).toContain('example');
  });

  it('detects missing chunks, CSS imports, fonts, CJS targets, the guard, and malformed JS', async () => {
    const { root, put } = fixture();
    for (const file of [
      'dist/lazy.js',
      'dist/text.woff2',
      'dist/paper.png',
      'dist-electron/electron/late.mjs',
      'src/dsh-plugin/zero-tool-guard.mjs',
      'src/dsh-plugin/memory-session-data.mjs',
      'src/dsh-plugin/allowed-tools.mjs',
    ])
      fs.unlinkSync(path.join(root, file));
    put('dist/chunk.js', 'const =');
    put(
      'dist-electron/electron/preload.cjs',
      "require('./missing.cjs'); require.resolve('./not-found.cjs');"
    );
    put('dist-electron/core/dsh-runner.js', '');
    const errors = (await verifyProductionBundles(root)).missing.join();
    for (const name of [
      'lazy.js',
      'text.woff2',
      'paper.png',
      'late.mjs',
      'zero-tool-guard',
      'memory-session-data',
      'allowed-tools',
      'syntax error',
      'missing.cjs',
      'not-found.cjs',
      'dsh-runner',
    ])
      expect(errors).toContain(name);
    fs.unlinkSync(path.join(root, 'dist/font.css'));
    const cli = spawnSync(process.execPath, ['scripts/verify-production-bundles.mjs', root], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(cli.status).toBe(1);
    expect(cli.stderr).toContain('Incomplete production build');
    expect((await verifyProductionBundles(root)).missing).toContain('dist/font.css');
  });

  it('rejects invalid linkage, import attributes, unshipped packages and escapes', async () => {
    const { root, put, main, pkg } = fixture();
    put('package.json', JSON.stringify({ ...pkg, main: '../main.mjs' }));
    put(
      main,
      `import './settings.json'; import './late.mjs' with {type:'json'};
      import {absent} from './component.mjs'; import 'undeclared'; import('./settings.json',{with:{type:'text'}});`
    );
    put('outside.js', 'throw 1');
    fs.unlinkSync(path.join(root, 'dist/lazy.js'));
    fs.symlinkSync('../outside.js', path.join(root, 'dist/lazy.js'));
    put('dist/app.css', '@import "./font.css";body{background:url(../outside.js)}');
    const errors = (await verifyProductionBundles(root)).missing.join();
    for (const name of [
      'main',
      'settings.json',
      'late.mjs',
      'absent',
      'undeclared',
      'symlink',
      'outside.js',
    ])
      expect(errors).toContain(name);
  });

  it('checks Electron 40 exports against its embedded Node runtime', async () => {
    const { root, put, main } = fixture();
    put(
      main,
      `import {randomUUIDv7} from 'node:crypto'; import {Database} from 'node:sqlite';
      import {nonexistent} from 'electron'; import {readFile} from 'original-fs';`
    );
    const errors = (await verifyProductionBundles(root)).missing.join();
    for (const name of ['randomUUIDv7', 'Database', 'nonexistent']) expect(errors).toContain(name);
    expect(errors).not.toContain('original-fs');
    const electron = process.env.MERIDIAN_ELECTRON_BIN ?? '/usr/lib/electron40/electron';
    if (fs.existsSync(electron)) {
      const result = spawnSync(
        electron,
        [
          '-e',
          `const sqlite=require('node:sqlite');console.log(JSON.stringify([!!sqlite.DatabaseSync,!!sqlite.Database,!!require('node:crypto').randomUUIDv7]))`,
        ],
        { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' } }
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([true, false, false]);
    }
  });

  it('checks direct platform and arch conditions and conservatively retains unknown paths', async () => {
    const { root, put, main } = fixture();
    put(
      main,
      `if(process.platform==='win32') import('./win.mjs');
      if(process.platform==='darwin' && process.arch==='arm64') import('./mac.mjs');
      if(other) import('./unknown.mjs');`
    );
    const check = async (platform?: string, arch?: string) =>
      (await verifyProductionBundles(root, { ...linuxTarget, platform, arch })).missing.map((f) =>
        path.basename(f)
      );
    expect(await check()).toEqual(['mac.mjs', 'unknown.mjs', 'win.mjs']);
    expect(await check('darwin', 'arm64')).toEqual(['mac.mjs', 'unknown.mjs']);
    expect(await check('darwin', 'x64')).toEqual(['unknown.mjs']);
    expect(await check('win32', 'x64')).toEqual(['unknown.mjs', 'win.mjs']);
  });

  it('ships the portable Linux alias and Bash-safe launchers for portable, Arch and Debian', () => {
    const tmp = temp();
    const runtime = path.join(tmp, 'runtime');
    const out = path.join(tmp, 'out');
    const arch = process.arch === 'arm64' ? 'x64' : 'arm64';
    const run = (command: string, args: string[]) => {
      const result = capture(tmp, command, args, { cwd: tmp });
      expect(result.status, result.stderr).toBe(0);
    };
    // Cross-package a minimal ELF64 fixture with a single executable segment.
    fs.mkdirSync(path.join(runtime, 'resources'), { recursive: true });
    const elf = Buffer.alloc(256);
    elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
    elf.writeUInt16LE(2, 16);
    elf.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18);
    elf.writeUInt32LE(1, 20);
    elf.writeBigUInt64LE(128n, 24);
    elf.writeBigUInt64LE(64n, 32);
    elf.writeUInt16LE(64, 52);
    elf.writeUInt16LE(56, 54);
    elf.writeUInt16LE(1, 56);
    elf.writeUInt32LE(1, 64);
    elf.writeUInt32LE(5, 68);
    elf.writeBigUInt64LE(256n, 96);
    elf.writeBigUInt64LE(256n, 104);
    fs.writeFileSync(path.join(runtime, 'electron'), elf);
    for (const name of [
      'libffmpeg.so',
      'libEGL.so',
      'libGLESv2.so',
      'resources.pak',
      'chrome_100_percent.pak',
      'v8_context_snapshot.bin',
    ]) {
      fs.writeFileSync(path.join(runtime, name), name);
    }
    run(process.execPath, [
      path.join(REPO_ROOT, 'scripts/package-release.mjs'),
      '--target',
      'linux-local',
      '--arch',
      arch,
      '--electron-dir',
      runtime,
      '--out-dir',
      out,
      '--release-tag',
      'v0.3.1',
    ]);
    const artifact = (suffix: string) =>
      path.join(
        out,
        fs.readdirSync(out).find((name) => name.endsWith(suffix))!
      );
    const bundle = 'meridian-workbench-v0.3.1-linux-' + arch;
    run('bsdtar', [
      '-xf',
      artifact('.tar.gz'),
      bundle + '/meridian',
      bundle + '/meridian-workbench',
    ]);
    expect(fs.readlinkSync(path.join(tmp, bundle, 'meridian'))).toBe('meridian-workbench');
    run('bsdtar', ['-xf', artifact('.pkg.tar.zst'), 'usr/bin/meridian-workbench']);
    const archLauncher = path.join(tmp, 'usr/bin/meridian-workbench');
    const portableLauncher = path.join(tmp, bundle, 'meridian-workbench');
    const start = path.join(REPO_ROOT, 'start.sh');
    for (const launcher of [start, archLauncher, portableLauncher]) {
      run('bash', ['-n', launcher]);
      expect(fs.readFileSync(launcher, 'utf8')).toContain(
        '${display_flags[@]+"${display_flags[@]}"}'
      );
      const script = fs.readFileSync(launcher, 'utf8');
      const flags = script.slice(script.indexOf('if [[ -n "${WAYLAND_DISPLAY:-}"'), script.lastIndexOf('exec "'));
      const launch = (display: string, ...args: string[]) => {
        const proc = capture(tmp, 'bash', [
          '-uc', 'EXTRA_ARGS=("$@")\n' + flags + '\necho "${display_flags[*]}"', 'launcher', ...args,
        ], { env: { ...process.env, WAYLAND_DISPLAY: display } });
        expect(proc.status, proc.stderr).toBe(0);
        return proc.stdout.trim();
      };
      const wayland = '--ozone-platform=wayland --enable-wayland-ime --wayland-text-input-version=3';
      expect(launch('wayland-1')).toBe(wayland + ' --disable-features=Vulkan');
      expect(launch('wayland-1', '--disable-features=Foo')).toBe(wayland);
      expect(launch('wayland-1', '--ozone-platform=x11')).toBe('');
      expect(launch('')).toBe('--ozone-platform-hint=auto');
    }
    expect(fs.readFileSync(start, 'utf8').match(/\$\{EXTRA_ARGS\[@\]\+/g)).toHaveLength(2);
    run('ar', ['x', artifact('.deb'), 'data.tar.gz']);
    const deb = path.join(tmp, 'deb');
    fs.mkdirSync(deb);
    run('bsdtar', ['-xf', 'data.tar.gz', '-C', deb, '*/bin/meridian-workbench']);
    const debLauncher = path.join(deb, 'usr/bin/meridian-workbench');
    run('bash', ['-n', debLauncher]);
    expect(fs.readFileSync(debLauncher, 'utf8')).toContain('exec /opt/meridian-workbench/meridian-workbench');
  }, 30000);

  it('packages Windows x64 PE and macOS arm64 Mach-O fixtures through the release script', () => {
    const tmp = temp();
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

    const buildCross = (label: string, platform: string, arch: string, eZip: string) => {
      const outDir = path.join(tmp, label);
      const res = capture(
        tmp,
        process.execPath,
        [
          path.join(REPO_ROOT, 'scripts/package-release.mjs'),
          '--target',
          'electron-zip',
          '--platform',
          platform,
          '--arch',
          arch,
          '--electron-zip',
          eZip,
          '--release-tag',
          'v0.3.1',
          '--out-dir',
          outDir,
        ],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          env: { ...process.env, SOURCE_DATE_EPOCH: '1765756800' },
        }
      );

      expect(res.status, res.stderr).toBe(0);
      const zipFile = fs.readdirSync(outDir).find((f) => f.endsWith('.zip'))!;
      return crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(outDir, zipFile)))
        .digest('hex');
    };

    expect(buildCross('win', 'win32', 'x64', winZip)).toMatch(/^[a-f0-9]{64}$/);
    expect(buildCross('mac', 'darwin', 'arm64', macZip)).toMatch(/^[a-f0-9]{64}$/);
  }, 30000);
});
