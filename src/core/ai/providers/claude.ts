import { cliProvider } from './cli.js';

export const claudeProvider = cliProvider({
  id: 'claude',
  label: 'Claude Code',
  candidates: ['~/.local/bin/claude', '/usr/bin/claude'],
  credentials: ['.claude/.credentials.json', '.claude.json'],
  keys: ['ANTHROPIC_API_KEY'],
  models: ['sonnet', 'opus', 'haiku'],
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
