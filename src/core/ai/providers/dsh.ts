import {
  executeCordisPrompt,
  getDshRuntimeStatus,
  resolveDshBinary,
  resolveExecutableOnDisk,
} from '../../dsh-runner.js';
import { modelOverride } from '../../../shared/types.js';
import type { AiHarnessProvider } from '../types.js';

export const dshProvider: AiHarnessProvider = {
  id: 'dsh',
  label: 'DeepSeek Harness',
  description: 'Cordis plugin host',
  capabilities: {
    zeroToolSandbox: true,
    supportsToolPlugins: true,
    supportsStreaming: true,
    supportsModelOverride: true,
    harnessKind: 'cordis',
  },
  defaultModels: ['deepseek-flash', 'deepseek-v4-pro'],
  resolveBinary: () => resolveExecutableOnDisk(resolveDshBinary()),
  async getStatus(settings, signal) {
    const binaryPath = this.resolveBinary();
    const status = binaryPath
      ? await getDshRuntimeStatus({
          dshProvider: settings.dshProvider,
          dshModel: modelOverride(settings, 'dsh', this.defaultModels) ?? settings.dshModel,
        }, signal)
      : null;
    return {
      id: this.id,
      label: this.label,
      binaryPath,
      installed: !!binaryPath,
      version: status?.version ?? null,
      accountReady: status?.accountReady ?? false,
      available: !!status?.zeroToolVerified && status.available,
      capabilities: this.capabilities,
      models: this.defaultModels,
      defaultModel: settings.dshModel,
      detail: status?.detail ?? 'Not installed',
    };
  },
  async execute(request) {
    const modelId = request.modelId ?? request.settings.dshModel;
    const result = await executeCordisPrompt(
      {
        ...request,
        settings: { dshModel: modelId, dshProvider: request.settings.dshProvider },
      },
      request.policy
    );
    return result.ok ? { ...result, provenance: 'dsh', modelId } : result;
  },
};
