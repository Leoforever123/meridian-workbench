import fs from 'node:fs';
import path from 'node:path';
import { cliProvider } from './cli.js';

export const codexPaths = ['/usr/bin/codex', '~/.local/bin/codex-original', '~/.local/bin/codex'];
export const codexProvider = cliProvider({
  id: 'codex',
  label: 'OpenAI Codex',
  candidates: codexPaths,
  credentials: ['.codex/auth.json'],
  keys: ['OPENAI_API_KEY'],
  configured(home) {
    try {
      const config = fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8');
      const provider = config.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m)?.[1];
      return provider
        ? provider !== 'openai'
        : /^\s*\[model_providers\.(?!openai\])[^\]]+\]/m.test(config);
    } catch {
      return false;
    }
  },
  models: ['gpt-5.4', 'gpt-5.3-codex', 'gpt-5-codex'],
  args: (model, output) => [
    'exec',
    '-s',
    'read-only',
    '--ephemeral',
    '--skip-git-repo-check',
    '--color',
    'never',
    '-c',
    'approval_policy="never"',
    '-o',
    output,
    ...(model ? ['-m', model] : []),
    '-',
  ],
});
