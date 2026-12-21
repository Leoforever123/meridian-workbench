import { realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dump } from 'js-yaml';
import type { MarkdownInput } from '../../shared/workbench.js';
import { parseStrictPublicHttpsUrl } from '../../shared/url-policy.js';

export function noteName(title: string) {
  const base = title
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, '-')
    .trim()
    .slice(0, 75)
    .replace(/^[.\s]+|[.\s]+$/g, '');
  return !base || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base) ? 'Meridian' : base;
}
export function renderMarkdown(input: MarkdownInput) {
  const citations = input.citations ?? [];
  const meta = dump(
    { title: input.title, locale: input.locale, items: citations.map((c) => c.itemId) },
    { noRefs: true, lineWidth: -1 }
  );
  const refs = citations.map((c, i) => {
    const title = c.title.replace(/[\r\n[\]\\]/g, ' ');
    const link = parseStrictPublicHttpsUrl(c.url);
    return `${i + 1}. ${link ? `[${title}](<${link.href}>)` : title}`;
  });
  const body = input.markdown.trim().replace(/\[(\d+)\](?!\()/g, (match, index) => {
    const target = citations[Number(index) - 1];
    const url = target && parseStrictPublicHttpsUrl(target.url);
    return url ? `[${index}](<${url.href}>)` : match;
  });
  return (
    [
      `---\n${meta}---`,
      body,
      refs.length ? `## ${input.locale === 'zh-CN' ? '来源' : 'References'}\n\n${refs.join('\n')}` : '',
    ]
      .filter(Boolean)
      .join('\n\n') + '\n'
  );
}
export async function archiveMarkdown(directory: string | null, input: MarkdownInput) {
  if (!directory || !path.isAbsolute(directory)) throw new Error('Choose a notes directory first');
  const root = await realpath(directory);
  const stem = noteName(input.title);
  const text = renderMarkdown(input);
  for (let i = 0; i < 10000; i++) {
    const file = path.join(root, stem + (i ? ` (${i + 1})` : '') + '.md');
    if (path.dirname(file) !== root) throw new Error('Invalid notes path');
    try {
      await writeFile(file, text, { flag: 'wx', mode: 0o600 });
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('No free note name');
}
