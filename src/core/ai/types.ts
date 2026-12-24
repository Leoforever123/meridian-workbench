import type { AI_ENGINES, WorkbenchSettings } from '../../shared/types.js';

export type AiEngineId = (typeof AI_ENGINES)[number];
export type AiEngineSelection = 'auto' | AiEngineId;
export type AiTaskKind =
  'summary' | 'copilot' | 'synthesis' | 'discovery' | 'translation' | 'plugin';

export interface AiHarnessCapabilities {
  zeroToolSandbox: boolean;
  supportsToolPlugins: boolean;
  supportsStreaming: boolean;
  supportsModelOverride: boolean;
  harnessKind: 'cordis' | 'cli-agent';
}

export interface AiExecutionPolicy {
  mode: 'zero-tool' | 'read-only-cli' | 'read-only-plugins' | 'trusted-plugins';
  extraCordisPatches?: readonly string[];
  pluginModules?: readonly string[];
  allowedTools?: readonly string[];
}

// Only trusted worker code registers executable plugins. Renderer manifests never supply paths.
export interface AiHarnessPluginRegistration {
  id: string;
  provider: AiEngineId;
  readOnly?: boolean;
  extraCordisPatches?: readonly string[];
  pluginModules?: readonly string[];
  allowedTools?: readonly string[];
  /** Provider-specific tool definitions are passed through to the registered adapter. */
  tools?: readonly unknown[];
}

export interface AiEngineStatus {
  id: AiEngineId;
  label: string;
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  accountReady: boolean;
  available: boolean;
  capabilities: AiHarnessCapabilities;
  models: readonly string[];
  defaultModel?: string | null;
  detail: string;
}

export interface AiProgressEvent {
  phase: 'starting' | 'thinking' | 'text' | 'completed' | 'fallback';
  detail?: string;
  scope?: 'digest' | 'copilot' | 'discovery';
  targetId?: string;
}

export interface AiExecutionRequest {
  settings: WorkbenchSettings;
  taskKind?: AiTaskKind;
  instruction: string;
  untrustedContent: string;
  maxContextChars?: number;
  reasoningEffort?: 'low' | 'high';
  signal?: AbortSignal;
  timeoutMs?: number;
  onProgress?: (event: AiProgressEvent) => void;
  policy?: AiExecutionPolicy;
  pluginIds?: readonly string[];
}

export interface AiProviderRequest extends AiExecutionRequest {
  policy: AiExecutionPolicy;
  plugins: readonly AiHarnessPluginRegistration[];
  modelId: string | null;
}

export type AiExecutionResult =
  | { ok: true; text: string; provenance: AiEngineId; modelId: string | null }
  | { ok: false; reason: string };

export interface AiHarnessProvider {
  id: AiEngineId;
  label: string;
  description: string;
  capabilities: AiHarnessCapabilities;
  defaultModels: readonly string[];
  resolveBinary(): string | null;
  getStatus(settings: WorkbenchSettings, signal?: AbortSignal): Promise<AiEngineStatus>;
  execute(request: AiProviderRequest): Promise<AiExecutionResult>;
}
