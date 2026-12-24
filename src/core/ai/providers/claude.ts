import path from 'node:path';
import { readSettings } from '../local-files.js';
import { cliProvider, modelName } from './cli.js';

export const claudeProvider = cliProvider({
  id: 'claude',
  label: 'Claude Code',
  candidates: ['~/.local/bin/claude', '/usr/bin/claude'],
  credentials: ['.claude/.credentials.json', '.claude.json'],
  keys: ['ANTHROPIC_API_KEY'],
  models: ['opus', 'sonnet', 'haiku'],
  discover(home) {
    const settings = readSettings(path.join(home, '.claude/settings.json'));
    const local = readSettings(path.join(home, '.claude/settings.local.json'));
    const available = [local, settings].flatMap((s) =>
      Array.isArray(s.availableModels) ? s.availableModels : []
    );
    return {
      defaultModel: modelName(local.model) ?? modelName(settings.model),
      models: [...available, ...this.models],
    };
  },
  args: (model) => [
    '-p',
    '--output-format',
    'text',
    '--no-session-persistence',
    '--tools',
    '',
    '--permission-mode',
    'plan',
    ...(model ? ['--model', model] : []),
  ],
});
