import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dump, load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildZeroToolCordisPatchYaml,
  DISABLED_DSH_TOOL_AND_PRIVACY_ROWS,
  resolveDshBinary,
  resolveZeroToolGuardPath,
  validateComposedDshConfigDump,
} from '../src/core/dsh-runner.js';
import { apply } from '../src/dsh-plugin/zero-tool-guard.mjs';

const guardFileUrl = 'file:///trusted/zero-tool-guard.mjs';
const disabled = (id: string) => ({ id, disabled: true });
const shared = DISABLED_DSH_TOOL_AND_PRIVACY_ROWS.filter((id) => id !== 'tool-working-directory');
const added = ['working-directory-context', 'session-data-persisted', 'upstream-skills'];
const cache = 'session-projection-cache';
const legacy = [
  ...DISABLED_DSH_TOOL_AND_PRIVACY_ROWS.map(disabled),
  { id: 'tool-executor-native' },
  { id: 'tool-executor-ptc', disabled: false },
];
const modern = [
  ...shared.map(disabled),
  ...added.map(disabled),
  { id: 'tool-registry-native' },
  { id: 'tool-registry-ptc', disabled: false },
];

function validate(rows: unknown[]) {
  return validateComposedDshConfigDump(
    dump([...rows, { id: 'meridian-zero-tool-guard', name: guardFileUrl }]),
    guardFileUrl
  );
}

describe('dsh headless Cordis composition', () => {
  it('patches the complete 0.2 and 0.3 union once each, leaving registry infrastructure alone', () => {
    const patch = buildZeroToolCordisPatchYaml({
      provider: 'deepseek-account',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      guardFileUrl,
    });
    const rows = load(patch) as Array<{ id?: string; disabled?: boolean }>;
    expect(DISABLED_DSH_TOOL_AND_PRIVACY_ROWS).toHaveLength(23);
    expect(rows.filter((r) => r.disabled === true).map((r) => r.id).sort()).toEqual(
      [...DISABLED_DSH_TOOL_AND_PRIVACY_ROWS, ...added, cache].sort()
    );
    expect(validateComposedDshConfigDump(patch, guardFileUrl)).toEqual({ ok: true });
  });

  it('accepts both releases, requires a working-directory row and permits either or both names', () => {
    expect(validate(legacy)).toEqual({ ok: true });
    expect(validate(modern)).toEqual({ ok: true });
    expect(validate([...modern, disabled('tool-working-directory')])).toEqual({ ok: true });
    expect(validate([...shared.map(disabled), disabled('working-directory-context')])).toEqual({ ok: true });
    expect(validate(shared.map(disabled)).ok).toBe(false);
    expect(validate([...legacy, { id: 'working-directory-context' }]).ok).toBe(false);
    expect(validate([...modern, { id: 'tool-working-directory', disabled: false }]).ok).toBe(false);
  });

  it('checks the in-memory session plugin URL, activation and uniqueness', () => {
    const plugin = { id: 'meridian-memory-session-data', name: 'file:///trusted/memory-session-data.mjs' };
    expect(validate([...modern, plugin])).toEqual({ ok: true });
    expect(validate([...modern, { ...plugin, name: 'file:///other.mjs' }]).ok).toBe(false);
    expect(validate([...modern, { ...plugin, disabled: true }]).ok).toBe(false);
    expect(validate([...modern, plugin, plugin]).ok).toBe(false);
  });

  it.each([...added, cache])('rejects enabled, malformed or duplicate %s rows in 0.3', (id) => {
    const others = modern.filter((row) => row.id !== id);
    for (const value of [false, undefined, 'true', 1, null]) {
      expect(validate([...others, { id, disabled: value }]).ok).toBe(false);
    }
    expect(validate([...others, disabled(id), { insert: [disabled(id)] }]).ok).toBe(false);
  });

  it.each(['tool-future', 'mcp-new', 'tool-registry-extra', 'tool-executor-native-extra'])(
    'requires literal disabled: true on every occurrence of %s, including nested inserts',
    (id) => {
      expect(validate([...modern, disabled(id)])).toEqual({ ok: true });
      expect(validate([...modern, { id, disabled: false }]).ok).toBe(false);
      expect(validate([...modern, { id, disabled: 'true' }]).ok).toBe(false);
      expect(validate([...modern, disabled(id), { insert: [{ id }] }]).ok).toBe(false);
    }
  );
});

// A valid --dump-config alone cannot prove the headless agent can start without persistence.
const dsh = resolveDshBinary();
it.runIf(path.isAbsolute(dsh))('runs the installed dsh offline with no model tools or session files', () => {
  const home = fs.mkdtempSync(path.join(process.env.MERIDIAN_TMP_DIR ?? os.tmpdir(), 'meridian-dsh-'));
  try {
    const cwd = path.join(home, 'workspace');
    fs.mkdirSync(cwd);
    const patch = path.join(home, 'sandbox.yml');
    fs.writeFileSync(patch, buildZeroToolCordisPatchYaml({
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      reasoningEffort: 'low',
      guardFileUrl: pathToFileURL(resolveZeroToolGuardPath()).href,
    }));
    const stub = new URL('./fixtures/dsh-offline-model.mjs', import.meta.url).href;
    const result = spawnSync(process.execPath, [
      '--import', stub, dsh, '--profile', 'headless', '--patch', patch,
      '--json', '--permission-mode', 'read-only', '--approval-policy', 'never', '-',
    ], {
      cwd,
      env: {
        HOME: home,
        DSH_HOME: path.join(home, '.dsh'),
        DSH_TELEMETRY_DISABLED: '1',
        DEEPSEEK_API_KEY: 'offline-test-only',
      },
      input: 'Synthetic test prompt',
      timeout: 10_000,
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim().split('\n').at(-1)!)).toMatchObject({
      type: 'final', reason: { kind: 'completed' }, text: 'No tools',
    });
    expect(fs.existsSync(path.join(home, '.dsh/sessions'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.dsh/storages/session_projcache'))).toBe(false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 15_000);

function context() {
  const events = new EventEmitter();
  const guard = vi.fn((_deny: (input: unknown) => { reason: string }) => () => {});
  return { events, guard, on: events.on.bind(events) };
}

function unavailable(): never {
  throw Object.assign(new Error('root missing'), { name: 'ToolRegistryUnavailableError' });
}

describe('zero-tool Cordis guard', () => {
  beforeEach(() => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`EXIT_${code}`);
    });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('requires both a denial hook and a supported enumeration API', () => {
    const { guard } = context();
    // @ts-expect-error Simulate a malformed ToolsService with no guard.
    expect(() => apply({ tools: { getAll: () => [] } })).toThrow('EXIT_78');
    // @ts-expect-error Simulate a ToolsService with neither enumeration API.
    expect(() => apply({ tools: { guard } })).toThrow('EXIT_78');
  });

  it('checks scoped 0.2 definitions, schemas and step resolution and blocks registration', async () => {
    const { guard, on } = context();
    const scope = {};
    const toolSet = {};
    const definitions = vi.fn((_scope?: unknown, _set?: unknown): unknown[] => []);
    const schemas = vi.fn((_scope?: unknown, _set?: unknown): unknown[] => []);
    const resolve = vi.fn(async (_context: unknown) => toolSet);
    const tools = { guard, definitions, schemas, resolve, register: vi.fn() };
    apply({ tools, on });
    expect(guard.mock.calls[0]![0]('bash')).toEqual({ reason: 'DENIED_BY_MERIDIAN_ZERO_TOOL_SANDBOX' });
    expect(tools.definitions(scope, toolSet)).toEqual([]);
    expect(definitions).toHaveBeenLastCalledWith(scope, toolSet);
    expect(tools.schemas(scope, toolSet)).toEqual([]);
    expect(schemas).toHaveBeenLastCalledWith(scope, toolSet);
    expect(await tools.resolve({ agent: scope })).toBe(toolSet);
    expect(definitions).toHaveBeenLastCalledWith(scope, undefined);
    schemas.mockReturnValueOnce([{ name: 'hidden' }]);
    expect(() => tools.schemas(scope, toolSet)).toThrow('EXIT_78');
    definitions.mockReturnValue([{ name: 'late' }]);
    expect(() => tools.definitions(scope, toolSet)).toThrow('EXIT_78');
    expect(() => tools.schemas(scope, toolSet)).toThrow('EXIT_78');
    await expect(tools.resolve({ agent: scope })).rejects.toThrow('EXIT_78');
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(() => tools.register({})).toThrow('EXIT_78');
  });

  it('never defers 0.2 enumeration failures, including when getAll is also available', () => {
    const { guard, on } = context();
    for (const definitions of [unavailable, () => null, () => [{ name: 'leak' }]]) {
      expect(() => apply({ tools: { guard, definitions, getAll: () => [] }, on })).toThrow('EXIT_78');
    }
  });

  it('rechecks an initially unavailable 0.3 registry at ready and guards scoped lookups', () => {
    const { guard, events, on } = context();
    const getAll = vi.fn((_scope?: unknown): unknown[] => []).mockImplementationOnce(unavailable);
    const get = vi.fn((_name: string, _scope?: unknown): unknown => undefined);
    const tools = { guard, getAll, get };
    apply({ tools, on });
    expect(getAll).toHaveBeenCalledTimes(1);
    expect(guard.mock.calls[0]![0]({})).toEqual({ reason: 'DENIED_BY_MERIDIAN_ZERO_TOOL_SANDBOX' });
    events.emit('ready');
    expect(getAll).toHaveBeenCalledTimes(2);
    const scope = {};
    expect(tools.getAll(scope)).toEqual([]);
    expect(tools.get('absent', scope)).toBeUndefined();
    expect(get).toHaveBeenLastCalledWith('absent', scope);
    expect(getAll).toHaveBeenLastCalledWith(scope);
    getAll.mockReturnValue([{ name: 'scoped' }]);
    expect(() => tools.getAll(scope)).toThrow('EXIT_78');
    expect(() => tools.get('absent', scope)).toThrow('EXIT_78');
  });

  it('blocks registration, inclusion and execution even before the 0.3 root is ready', () => {
    const { guard, on } = context();
    const blocked = { register: vi.fn(), include: vi.fn(), execute: vi.fn() };
    const tools = { guard, getAll: unavailable, ...blocked };
    apply({ tools, on });
    for (const method of ['register', 'include', 'execute'] as const) {
      expect(() => tools[method]({})).toThrow('EXIT_78');
      expect(blocked[method]).not.toHaveBeenCalled();
    }
    expect(() => tools.getAll()).toThrow('EXIT_78');
  });

  it('rejects a hidden tool or failed named lookup despite an empty 0.3 list', () => {
    const { guard, on } = context();
    const getAll = vi.fn(() => []).mockImplementationOnce(unavailable);
    const get = vi.fn((_name: string) => ({ name: 'hidden' }));
    const tools = { guard, getAll, get };
    apply({ tools, on });
    expect(() => tools.get('hidden')).toThrow('EXIT_78');
    get.mockImplementationOnce(unavailable);
    expect(() => tools.get('missing')).toThrow('EXIT_78');
  });

  it('rejects a nonempty or malformed 0.3 list and unrelated errors even at apply', () => {
    const { guard, on } = context();
    for (const getAll of [
      () => [{ name: 'leak' }],
      () => null,
      () => ({ length: 0 }),
      () => {
        throw new Error('ToolRegistryUnavailableError');
      },
    ]) {
      expect(() => apply({ tools: { guard, getAll }, on })).toThrow('EXIT_78');
    }
  });

  it.each(['ready', 'tools/change', 'turn/start', 'step/start'])(
    'exits 78 on unavailable or nonempty registries at %s',
    (phase) => {
      const { guard, events, on } = context();
      const getAll = vi.fn<() => unknown[]>(unavailable);
      apply({ tools: { getAll, guard }, on });
      const emit = () => phase.endsWith('/start')
        ? events.emit('session/event', {}, { type: phase })
        : events.emit(phase);
      expect(emit).toThrow('EXIT_78');
      getAll.mockReturnValueOnce([{ name: 'leak' }]);
      expect(emit).toThrow('EXIT_78');
    }
  );
});
