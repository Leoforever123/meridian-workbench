import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { framePrompt, resolveExecutableOnDisk, runProcessCapture } from '../process.js';
import type { AiEngineId, AiHarnessProvider } from '../types.js';

interface CliSpec {
  id: Exclude<AiEngineId, 'dsh'>;
  label: string;
  candidates: string[];
  credentials: string[];
  keys?: string[];
  configured?: (home: string) => boolean;
  models: string[];
  args: (model: string | null, output: string) => string[];
}

export function resolveCliBinary(
  spec: Pick<CliSpec, 'candidates' | 'id'>,
  resolve = resolveExecutableOnDisk
) {
  const override = process.env['MERIDIAN_' + spec.id.toUpperCase() + '_BIN'];
  if (override !== undefined) return resolve(override);
  for (const candidate of [...spec.candidates, spec.id]) {
    const file = resolve(candidate.replace(/^~/, process.env.HOME || os.homedir()));
    if (file) return file;
  }
  return null;
}

async function isolated<T>(work: (cwd: string, dir: string) => Promise<T>) {
  const dir = fs.mkdtempSync(
    path.join(process.env.MERIDIAN_TMP_DIR || os.tmpdir(), 'meridian-agent-')
  );
  try {
    const cwd = path.join(dir, 'empty');
    fs.mkdirSync(cwd, { mode: 0o700 });
    return await work(cwd, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function cliProvider(spec: CliSpec): AiHarnessProvider {
  const { id, label } = spec;
  return {
    id,
    label,
    description: label + ' · CLI Agent',
    capabilities: {
      harnessKind: 'cli-agent',
      // Plan/read-only modes can still expose read tools.
      zeroToolSandbox: id === 'claude',
      supportsToolPlugins: false,
      supportsStreaming: false,
      supportsModelOverride: true,
    },
    defaultModels: spec.models,
    resolveBinary: () => resolveCliBinary(spec),
    async getStatus(_settings, signal) {
      const binaryPath = this.resolveBinary();
      const home = process.env.HOME || os.homedir();
      const accountReady =
        spec.credentials.some((file) => fs.existsSync(path.join(home, file))) ||
        !!spec.keys?.some((key) => process.env[key]?.trim()) ||
        !!spec.configured?.(home);
      const version =
        binaryPath &&
        (await isolated(async (cwd, captureDir) => {
          const result = await runProcessCapture(binaryPath, ['--version'], {
            cwd,
            captureDir,
            env: process.env,
            timeoutMs: 5000,
            signal,
          });
          if (result.code !== 0) return null;
          return result.stdout.trim().split('\n')[0]?.slice(0, 100) || null;
        }).catch(() => null));
      return {
        id,
        label,
        binaryPath,
        installed: !!binaryPath,
        accountReady,
        version,
        available: !!version && accountReady,
        capabilities: this.capabilities,
        models: spec.models,
        detail: !binaryPath
          ? 'Not installed'
          : !version
            ? 'Version check failed'
            : accountReady
              ? 'Local CLI account detected'
              : 'Sign in using ' + id,
      };
    },
    async execute(request) {
      if (request.policy.mode !== (id === 'claude' ? 'zero-tool' : 'read-only-cli'))
        return { ok: false, reason: 'Unsupported execution policy for ' + label };
      const binary = this.resolveBinary();
      if (!binary) return { ok: false, reason: label + ' not installed' };
      if (request.signal?.aborted) return { ok: false, reason: 'Cancelled' };
      request.onProgress?.({ phase: 'starting', detail: label });
      return isolated(async (cwd, captureDir) => {
        const output = path.join(captureDir, 'final.txt');
        const result = await runProcessCapture(binary, spec.args(request.modelId, output), {
          cwd,
          captureDir,
          env: process.env,
          stdinText: framePrompt(request),
          timeoutMs: request.timeoutMs ?? 60_000,
          signal: request.signal,
        });
        if (result.aborted || request.signal?.aborted) return { ok: false, reason: 'Cancelled' };
        if (result.timedOut) return { ok: false, reason: label + ' timed out' };
        if (result.code !== 0 || !result.stdoutCleanlyEnded)
          return { ok: false, reason: label + ' failed (' + result.code + ')' };
        const final =
          id === 'codex' && fs.existsSync(output) ? fs.readFileSync(output, 'utf8').trim() : '';
        const text = final || result.stdout.trim();
        if (!text) return { ok: false, reason: label + ' returned empty text' };
        request.onProgress?.({ phase: 'completed' });
        return { ok: true, text, provenance: id, modelId: request.modelId };
      });
    },
  };
}
