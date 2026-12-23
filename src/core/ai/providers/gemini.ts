import { cliProvider } from './cli.js';

export const geminiProvider = cliProvider({
  id: 'gemini',
  label: 'Gemini CLI',
  candidates: ['~/.local/bin/gemini', '/usr/bin/gemini'],
  credentials: ['.gemini/oauth_creds.json'],
  keys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  models: ['gemini-3-pro-preview', 'gemini-3-flash-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'],
  args: (model) => [
    '-p',
    '',
    '--approval-mode',
    'plan',
    '--sandbox',
    ...(model ? ['-m', model] : []),
  ],
});
