import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { framePrompt, resolveExecutableOnDisk, runProcessCapture } from '../process.js';
import type { AiEngineId, AiHarnessProvider } from '../types.js';

interface Catalog {
  defaultModel?: string | null;
  models: unknown[];
  configured?: boolean;
}

type Probe = (args: string[]) => Promise<string>;

export function modelName(value: unknown): string | null {
  return typeof value === 'string' && /^[\w][\w./:@+-]{0,159}$/.test(value) ? value : null;
}

interface CliSpec {
  id: Exclude<AiEngineId, 'dsh'>;
  label: string;
  candidates: string[];
  credentials: string[];
  keys?: string[];
  discover: (home: string, probe?: Probe) => Catalog | Promise<Catalog>;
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
      const probe: Probe = async (args) => {
        if (!binaryPath || signal?.aborted) return '';
        return isolated(async (cwd, captureDir) => {
          const result = await runProcessCapture(binaryPath, args, {
            cwd,
            captureDir,
            env: process.env,
            signal,
            timeoutMs: 5000,
            maxCaptureBytes: 256 * 1024,
          });
          return result.code === 0 && result.stdoutCleanlyEnded ? result.stdout : '';
        }).catch(() => '');
      };
      const version = (await probe(['--version'])).trim().split('\n', 1)[0].slice(0, 100) || null;
      const catalog = await spec.discover(home, version ? probe : undefined);
      const defaultModel = modelName(catalog.defaultModel);
      const models = new Set<string>();
      if (defaultModel) models.add(defaultModel);
      for (const candidate of catalog.models) {
        const name = modelName(candidate);
        if (name) models.add(name);
        if (models.size >= 256) break;
      }
      const accountReady =
        spec.credentials.some((file) => fs.existsSync(path.join(home, file))) ||
        !!spec.keys?.some((key) => process.env[key]?.trim()) ||
        !!catalog.configured;
      return {
        id,
        label,
        binaryPath,
        installed: !!binaryPath,
        accountReady,
        version,
        available: !!version && accountReady,
        capabilities: this.capabilities,
        defaultModel,
        models: models.size ? [...models] : spec.models,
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
