import { cliProvider } from './cli.js';

export const agyProvider = cliProvider({
  id: 'agy',
  label: 'Antigravity',
  candidates: ['~/.local/bin/agy', '~/.config/Antigravity/bin/agy'],
  credentials: ['.gemini/jetski-standalone-oauth-token', '.gemini/antigravity'],
  models: ['gemini-4-neon-high', 'gemini-4-carbon-medium', 'gemini-4-hydrogen-high'],
  async discover(_home, probe) {
    const output = await probe?.(['models']);
    const models = new Set<string>();
    for (const line of output?.split(/\r?\n/) ?? []) {
      const column = line.indexOf('\t');
      if (column < 0) continue;
      const id = line.slice(0, column);
      if (!/^[a-z0-9][a-z0-9._-]{1,127}$/.test(id) || !/[0-9-]/.test(id)) continue;
      models.add(id);
      if (models.size === 40) break;
    }
    return { models: [...models] };
  },
  args: (model) => [
    '--print',
    '--output-format',
    'text',
    '--disable-slash-commands',
    '--mode',
    'plan',
    '--sandbox',
    ...(model ? ['--model', model] : []),
  ],
});
