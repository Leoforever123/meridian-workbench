import { AI_ENGINES, READ_ONLY_CLI_ENGINES, modelOverride, type WorkbenchSettings } from '../../shared/types.js';
import type {
  AiEngineId,
  AiEngineStatus,
  AiExecutionPolicy,
  AiExecutionRequest,
  AiExecutionResult,
  AiHarnessPluginRegistration,
  AiHarnessProvider,
  AiTaskKind,
} from './types.js';
import { dshProvider } from './providers/dsh.js';
import { codexProvider } from './providers/codex.js';
import { claudeProvider } from './providers/claude.js';
import { agyProvider } from './providers/agy.js';
import { geminiProvider } from './providers/gemini.js';

function supportsPolicy(provider: AiHarnessProvider, mode: AiExecutionPolicy['mode']) {
  switch (mode) {
    case 'zero-tool':
      return provider.capabilities.zeroToolSandbox === true;
    case 'read-only-cli':
      return provider.capabilities.harnessKind === 'cli-agent' &&
        READ_ONLY_CLI_ENGINES.some((id) => id === provider.id);
    case 'read-only-plugins':
    case 'trusted-plugins':
      return provider.capabilities.supportsToolPlugins === true;
    default:
      return false;
  }
}

export class AiHarnessRegistry {
  private providers = new Map<AiEngineId, AiHarnessProvider>();
  private plugins = new Map<string, AiHarnessPluginRegistration>();
  // Probes are shared by concurrent tasks. Only registry shutdown cancels them.
  private readonly probeAborter = new AbortController();
  private checks = new Map<
    AiEngineId,
    { key: string; expires: number; status: Promise<AiEngineStatus> }
  >();

  constructor(providers: readonly AiHarnessProvider[] = []) {
    for (const provider of providers) this.registerProvider(provider);
  }

  registerProvider(provider: AiHarnessProvider) {
    this.providers.set(provider.id, provider);
    this.checks.delete(provider.id);
  }

  getProvider(id: AiEngineId) {
    return this.providers.get(id);
  }

  listProviders() {
    return AI_ENGINES.flatMap((id) => this.providers.get(id) ?? []);
  }

  registerHarnessPlugin(plugin: AiHarnessPluginRegistration) {
    if (this.plugins.has(plugin.id)) throw new Error('Duplicate harness plugin: ' + plugin.id);
    this.plugins.set(plugin.id, plugin);
    return () => this.plugins.delete(plugin.id);
  }

  getRegisteredPlugins(provider?: AiEngineId) {
    return [...this.plugins.values()].filter((p) => !provider || p.provider === provider);
  }

  abortStatusChecks() {
    this.probeAborter.abort();
  }

  // Only cache display/readiness probes. dsh repeats sandbox validation on every launch.
  getStatus(provider: AiHarnessProvider, settings: WorkbenchSettings, force = false) {
    const key = JSON.stringify([
      settings.dshProvider,
      settings.dshModel,
      settings.aiModel,
      settings.aiEngine,
    ]);
    const cached = this.checks.get(provider.id);
    if (!force && cached?.key === key && cached.expires > Date.now()) return cached.status;
    const status = Promise.resolve()
      .then(() => provider.getStatus(settings, this.probeAborter.signal))
      .catch(() => ({
        id: provider.id,
        label: provider.label,
        installed: false,
        binaryPath: null,
        version: null,
        accountReady: false,
        available: false,
        capabilities: provider.capabilities,
        models: provider.defaultModels,
        detail: 'Detection failed',
      }));
    this.checks.set(provider.id, { key, expires: Date.now() + 30_000, status });
    return status;
  }

  listEngineStatuses(settings: WorkbenchSettings, opts: { forceRefresh?: boolean } = {}) {
    return Promise.all(
      this.listProviders().map((p) => this.getStatus(p, settings, opts.forceRefresh))
    );
  }

  async resolveEffectiveProvider(
    settings: WorkbenchSettings,
    taskKind?: AiTaskKind,
    policy: AiExecutionPolicy = { mode: 'zero-tool' },
    signal?: AbortSignal
  ) {
    const selection = settings.aiEngine ?? 'auto';
    for (const provider of this.listProviders()) {
      signal?.throwIfAborted();
      if (!supportsPolicy(provider, policy.mode)) continue;
      if (selection !== 'auto' && selection !== provider.id) continue;
      if (taskKind === 'plugin' && !provider.capabilities.supportsToolPlugins) continue;
      const status = await this.getStatus(provider, settings);
      if (status.available && status.accountReady && supportsPolicy(provider, policy.mode))
        return provider;
    }
    return null;
  }

  async execute(request: AiExecutionRequest): Promise<AiExecutionResult> {
    try {
      request.signal?.throwIfAborted();
      const { settings, pluginIds = [] } = request;
      const policy = request.policy ?? { mode: 'zero-tool' };
      const withPlugins = policy.mode === 'read-only-plugins' || policy.mode === 'trusted-plugins';
      if (
        !withPlugins &&
        (pluginIds.length ||
          policy.extraCordisPatches?.length ||
          policy.pluginModules?.length ||
          policy.allowedTools?.length)
      ) {
        throw new Error('Plugins are disabled for ' + policy.mode + ' tasks');
      }
      const plugins = [...new Set(pluginIds)].map((id) => {
        const plugin = this.plugins.get(id);
        if (!plugin || (policy.mode === 'read-only-plugins' && !plugin.readOnly)) {
          throw new Error('Plugin unavailable for this provider or policy: ' + id);
        }
        return plugin;
      });
      const selection =
        plugins.length && (settings.aiEngine ?? 'auto') === 'auto'
          ? { ...settings, aiEngine: plugins[0].provider }
          : settings;
      const provider = await this.resolveEffectiveProvider(
        selection,
        withPlugins ? 'plugin' : request.taskKind,
        policy,
        request.signal
      );
      request.signal?.throwIfAborted();
      if (!provider || !supportsPolicy(provider, policy.mode))
        return { ok: false, reason: 'No ready AI engine for ' + policy.mode };
      if (plugins.some((p) => p.provider !== provider.id))
        throw new Error('Mismatched plugin provider');
      const effective: AiExecutionPolicy = withPlugins
        ? {
            mode: policy.mode,
            extraCordisPatches: [
              ...(policy.extraCordisPatches ?? []),
              ...plugins.flatMap((p) => p.extraCordisPatches ?? []),
            ],
            pluginModules: [
              ...(policy.pluginModules ?? []),
              ...plugins.flatMap((p) => p.pluginModules ?? []),
            ],
            allowedTools: policy.allowedTools ?? plugins.flatMap((p) => p.allowedTools ?? []),
          }
        : { mode: policy.mode };
      const models = settings.aiModel && (settings.aiEngine ?? 'auto') === 'auto'
        ? (await this.getStatus(provider, selection)).models
        : undefined;
      request.signal?.throwIfAborted();
      const aiModel = modelOverride(settings, provider.id, models);
      const modelId = aiModel ?? (provider.id === 'dsh' ? settings.dshModel : null);
      return await provider.execute({
        ...request, settings: { ...settings, aiModel }, policy: effective, plugins, modelId,
      });
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : 'AI request failed' };
    }
  }
}

export const aiHarness = new AiHarnessRegistry([
  dshProvider,
  claudeProvider,
  codexProvider,
  agyProvider,
  geminiProvider,
]);
