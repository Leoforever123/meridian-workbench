import type { AiEngineId, AiEngineStatus } from '../core/ai/types.js';
import { AI_ENGINES, type AiProvenance, type WorkbenchSettings } from '../shared/types.js';
import type { Strings } from './i18n/index.js';

export const engineNames: Record<AiEngineId, string> = {
  dsh: 'DSH',
  codex: 'Codex',
  claude: 'Claude',
  agy: 'AGY',
  gemini: 'Gemini',
};

export function activeEngine(settings: WorkbenchSettings, engines: AiEngineStatus[]) {
  const choice = settings.aiEngine ?? 'auto';
  for (const id of choice === 'auto' ? AI_ENGINES : [choice]) {
    const ready = engines.find((e) => e.id === id && e.available && e.accountReady);
    if (ready) return ready;
  }
}

export function provenanceLabel(id: AiProvenance | undefined, t: Strings, model?: string | null) {
  if (id === 'fast-translate') return t.fastTranslate;
  if (!id || id === 'none' || id === 'local_extractive' || id === 'local-extractive')
    return t.local;
  const name =
    id === 'dsh' || id === 'dsh_live' || id === 'dsh-v4-flash' || id === 'dsh-v4-pro'
      ? t.live
      : engineNames[id];
  const preset =
    model === 'deepseek-flash' || id === 'dsh-v4-flash'
      ? 'V4.1-Flash'
      : model === 'deepseek-v4-pro' || id === 'dsh-v4-pro'
        ? 'V4-Pro'
        : model;
  return [name, preset].filter(Boolean).join(' · ');
}
