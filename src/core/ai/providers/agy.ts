import { cliProvider } from './cli.js';

export const agyProvider = cliProvider({
  id: 'agy',
  label: 'Antigravity',
  candidates: ['~/.local/bin/agy', '~/.config/Antigravity/bin/agy'],
  credentials: ['.gemini/jetski-standalone-oauth-token', '.gemini/antigravity'],
  models: ['gemini-3-pro', 'gemini-3-flash'],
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
