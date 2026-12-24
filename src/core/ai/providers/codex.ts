import path from 'node:path';
import { readBoundedText, readSettings } from '../local-files.js';
import { cliProvider } from './cli.js';

function priority(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : Infinity;
}

// Track quoted values even inside arrays. Only multiline strings span lines.
function* configLines(config: string) {
  let quote = '';
  for (const raw of config.split(/\r?\n/)) {
    const inString = !!quote;
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (quote) {
        if (quote[0] === '"' && c === '\\') i++;
        else if (raw.startsWith(quote, i)) {
          i += quote.length - 1;
          // TOML permits one or two extra quotes at a multiline string's end.
          if (quote.length === 3) while (raw[i + 1] === c) i++;
          quote = '';
        }
      } else if (c === '#') break;
      else if (c === '"' || c === "'") {
        quote = raw.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
        i += quote.length - 1;
      }
    }
    if (quote.length === 1) quote = '';
    if (!inString && !quote) yield raw.trimStart();
  }
}

export const codexPaths = ['/usr/bin/codex', '~/.local/bin/codex-original', '~/.local/bin/codex'];
export const codexProvider = cliProvider({
  id: 'codex',
  label: 'OpenAI Codex',
  candidates: codexPaths,
  credentials: ['.codex/auth.json'],
  keys: ['OPENAI_API_KEY'],
  models: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra'],
  discover(home) {
    const config = readBoundedText(path.join(home, '.codex/config.toml'));
    const profiles: string[] = [];
    let defaultModel: string | null = null;
    let provider: string | undefined;
    let customProvider = false;
    let topLevel = true;
    let profile = false;
    // Recognize only model assignments and provider names, never credential fields.
    for (const line of configLines(config)) {
      if (line.startsWith('[')) {
        topLevel = false;
        profile = /^\[\s*profiles\s*\.\s*(?:[\w-]+|"[^"]+"|'[^']+')\s*\]\s*(?:#.*)?$/.test(line);
        if (/^\[model_providers\.(?!openai\])[^\]]+\]/.test(line)) customProvider = true;
        continue;
      }
      if (!topLevel && !profile) continue;
      const match = line.match(/^(["']?)(model|model_provider)\1\s*=\s*(["'])([^"']+)\3\s*(?:#.*)?$/);
      if (!match) continue;
      if (match[2] === 'model_provider') {
        if (topLevel) provider = match[4];
      } else if (topLevel) {
        defaultModel = match[4];
      } else {
        profiles.push(match[4]);
      }
    }
    const cache = readSettings(path.join(home, '.codex/models_cache.json'));
    const slugs = Array.isArray(cache.models)
      ? cache.models
          .filter((m) => m && m.visibility !== 'hide' && typeof m.slug === 'string')
          .sort((a, b) => priority(a.priority) - priority(b.priority))
          .map((m) => m.slug)
      : [];
    return {
      defaultModel,
      models: [...slugs, ...profiles],
      configured: provider ? provider !== 'openai' : customProvider,
    };
  },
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
