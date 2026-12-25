import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MeridianDatabase } from '../src/core/database.js';
import { initializeDatabaseSchema } from '../src/core/schema.js';
import {
  parseMarkdownBlocks,
  readableContent,
  translateItemFullText,
} from '../src/core/pipelines/full-translate.js';
import type { AiExecutionRequest, AiExecutionResult } from '../src/core/ai/types.js';
import { requestTranslation } from '../src/core/pipelines/translate.js';

const sample = [
  '# Introduction',
  'Read [the manual](https://example.org/a_(b)) on **Linux** with `code` and $x$.',
  '> Interesting result',
  '- Some prose\n- More prose',
  '~~~js\nconst a = 1;\n\n// skip\n~~~',
  '$$\na = b^2\n$$',
  '---',
  '$$x=1$$',
].join('\n\n');

function translate({ untrustedContent }: AiExecutionRequest): Promise<AiExecutionResult> {
  const rows: { index: number; text: string }[] = JSON.parse(untrustedContent);
  const text = JSON.stringify(
    rows.map((row) => ({
      index: row.index,
      text: row.text
        .replace(/Introduction/g, '简介')
        .replace('the manual', '手册')
        .replace('Read', '阅读')
        .replace('Some prose', '第一行')
        .replace('More prose', '第二行'),
    }))
  );
  return Promise.resolve({ ok: true, provenance: 'codex', modelId: 'test-model', text });
}

describe('full-text translation', () => {
  let db: MeridianDatabase;
  beforeEach(() => {
    db = new MeridianDatabase(':memory:', ':memory:');
  });
  afterEach(() => {
    db.close();
  });

  function item(contentMd = sample) {
    return db.upsertItem({
      sourceId: null,
      partition: 'newsletter',
      platform: 'rss',
      canonicalExternalId: 'test',
      title: 'Example',
      url: 'https://example.org',
      publishedAt: '2026-01-01',
      contentMd,
      summaryText: 'A short abstract',
    });
  }

  it.each([['ai', 3000], ['fast', 1100]] as const)(
    'makes forward progress through oversized malformed placeholders with %s',
    async (translationEngine, limit) => {
      db.saveWorkbenchSettings({ translationEngine });
      const input = '⟦' + '9'.repeat(limit * 3 - 2) + '🌏Hello';
      const chunks: string[] = [];
      const result = await translateItemFullText(db, { itemId: item(input).id }, {
        async execute(request) {
          chunks.push(JSON.parse(request.untrustedContent)[0].text);
          return translate(request);
        },
        async fast(text) {
          chunks.push(text);
          return text;
        },
      });
      expect(result.translatedMd).toBe(input);
      expect(chunks.join('')).toBe(input);
      expect(chunks).toHaveLength(4);
      for (const chunk of chunks) {
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(limit);
        expect(Buffer.from(chunk).toString()).toBe(chunk);
      }
    }
  );

  it('keeps a complete placeholder intact at the model chunk boundary', async () => {
    const input = 'w'.repeat(2999) + ' ' + '`code`' + ' ' + 'text';
    const chunks: string[] = [];
    const result = await translateItemFullText(db, { itemId: item(input).id }, {
      async execute(request) {
        chunks.push(JSON.parse(request.untrustedContent)[0].text);
        return translate(request);
      },
    });
    expect(chunks).toEqual(['w'.repeat(2999), '⟦0⟧text']);
    expect(result.translatedMd).toBe(input);
  });

  it('parses GFM, fenced code, rules and both display math styles without translating literals', () => {
    const blocks = parseMarkdownBlocks(sample);
    expect(blocks.map((b) => b.kind)).toEqual([
      'heading',
      'paragraph',
      'blockquote',
      'list',
      'code',
      'math',
      'hr',
      'math',
    ]);
    expect(blocks.map((b) => b.translatable)).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(blocks.map((b) => b.source).join('\n\n')).toBe(sample);
    expect(blocks.every((b, i) => b.index === i && b.translated === null)).toBe(true);
  });

  it('translates aligned text without sending Markdown destinations, code or terms to the agent', async () => {
    const execute = vi.fn(translate);
    const result = await translateItemFullText(db, { itemId: item().id }, { execute });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0].untrustedContent).not.toMatch(/https|Linux|code|a = b/);
    expect(result).toMatchObject({
      provenance: 'codex',
      modelId: 'test-model',
      targetLocale: 'zh-CN',
    });
    expect(result.translatedMd).toContain('# 简介');
    expect(result.translatedMd).toContain(
      '阅读 [手册](https://example.org/a_(b)) on **Linux** with `code` and $x$.'
    );
    expect(result.translatedMd).toContain('- 第一行\n- 第二行');
    expect(result.blocks.slice(4).every((b) => b.translated === null)).toBe(true);
    expect(result.translatedMd).toContain('~~~js\nconst a = 1;\n\n// skip\n~~~');
  });

  it.each(['bad JSON', '[]', '[{"index":9,"text":"错位"}]', '[{"index":0,"text":"丢失占位符"}]'])(
    'falls back for malformed alignment or protected terms (%s)',
    async (text) => {
      const result = await translateItemFullText(
        db,
        { itemId: item('## Use SQLite on Linux').id },
        {
          execute: async () => ({ ok: true, modelId: null, provenance: 'claude', text }),
          fast: async () => '在 Linux 上使用 SQLite',
        }
      );
      expect(result.provenance).toBe('fast-translate');
      expect(result.translatedMd).toBe('## 在 Linux 上使用 SQLite');
    }
  );

  it('honors fast mode, English locale and the fallback transport term mask', async () => {
    db.saveWorkbenchSettings({ translationEngine: 'fast', autoTranslateCover: false });
    const execute = vi.fn(translate);
    const transport = vi.fn(async (url: string) => {
      const params = new URL(url).searchParams;
      expect(params.get('tl')).toBe('en');
      expect(params.get('q')).toBe('部署 Q9001');
      return Response.json([[['Deploy Q9001']]]);
    });
    const result = await translateItemFullText(
      db,
      { itemId: item('部署 Kubernetes').id, targetLocale: 'en-US' },
      {
        execute,
        fast: (text, locale, signal) => requestTranslation(text, transport, signal, locale),
      }
    );
    expect(execute).not.toHaveBeenCalled();
    expect(result.translatedMd).toBe('Deploy Kubernetes');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('splits long prose for both paths and keeps every block and final character', async () => {
    const long = 'ordinary sentence. '.repeat(900) + 'last';
    const id = item([long, ...Array.from({ length: 251 }, (_, i) => 'Entry ' + i)].join('\n\n')).id;
    const execute = vi.fn(translate);
    const ai = await translateItemFullText(db, { itemId: id }, { execute });
    expect(ai.blocks).toHaveLength(252);
    expect(ai.blocks[0].translated).toBe(long);
    expect(execute.mock.calls.length).toBeGreaterThan(2);
    expect(execute.mock.calls.every(([req]) => req.untrustedContent.length < 7000)).toBe(true);
    const fast = vi.fn(async (text: string) => text);
    const result = await translateItemFullText(
      db,
      { itemId: id, force: true },
      {
        execute: async () => ({ ok: false, reason: 'offline' }),
        fast,
      }
    );
    expect(result.translatedMd).toBe(ai.translatedMd);
    expect(fast.mock.calls.every(([text]) => text.length <= 1100)).toBe(true);
  });

  it('keeps auto-links, reference links, inline math, timestamps and citations on fast translation', async () => {
    const input =
      '[01:32] Read [the manual][ref] at https://example.org or see [1] and $x$.\n\n[ref]: https://example.org/guide';
    const fast = vi.fn(async (s: string) =>
      s.replace('Read', '阅读').replace('the manual', '手册')
    );
    db.saveWorkbenchSettings({ translationEngine: 'fast' });
    const result = await translateItemFullText(db, { itemId: item(input).id }, { fast });
    expect(result.translatedMd).toBe(input.replace('Read', '阅读').replace('the manual', '手册'));
    expect(fast.mock.calls.flat().join(' ')).not.toMatch(/https|\[1\]|\[01:32\]|\$x\$/);
  });

  it('uses abstracts, transcript cues, video notes and the entire extracted PDF', () => {
    const article = item('');
    expect(readableContent(article, db)).toBe('A short abstract');
    const transcript = [{ startSec: 64, speaker: 'Host', text: 'Spoken text' }];
    for (const partition of ['video', 'podcast'] as const) {
      const content = readableContent(
        { ...article, partition, transcript, contentMd: 'Episode notes' },
        db
      );
      expect(content).toContain('Episode notes');
      expect(content).toContain('Host Spoken text');
    }
    const paper = db.savePaperExtraction(
      article.id,
      '/tmp/example.pdf',
      Array.from({ length: 20 }, (_, i) => ({ page: i + 1, text: 'Section ' + (i + 1) }))
    )!;
    expect(readableContent(paper, db)).toContain('Section 20');
  });

  it('upgrades v26 with historical provenance and indexes the cache by revision and locale', async () => {
    const { id } = item();
    db.saveItemDigest(id, 'Legacy digest', 'dsh-v4-pro');
    db.db.exec('DROP TABLE item_translations; DELETE FROM schema_migrations WHERE version=27');
    initializeDatabaseSchema(db.db, true);
    expect(db.db.prepare('SELECT max(version) AS v FROM schema_migrations').get()?.v).toBe(29);
    expect(db.getItemById(id)?.aiProvenance).toBe('dsh-v4-pro');
    expect(db.saveItemDigest(id, 'New digest', 'gemini', null)?.aiProvenance).toBe('gemini');
    const execute = vi.fn(translate);
    const first = await translateItemFullText(db, { itemId: id }, { execute });
    expect(db.getItemById(id)?.fullTranslation).toEqual(first);
    expect(db.getItemById(id, 'card')?.fullTranslation).toBeUndefined();
    expect(await translateItemFullText(db, { itemId: id }, { execute })).toEqual(first);
    expect(execute).toHaveBeenCalledTimes(1);
    await translateItemFullText(db, { itemId: id, targetLocale: 'en-US' }, { execute });
    await translateItemFullText(db, { itemId: id, force: true }, { execute });
    expect(execute).toHaveBeenCalledTimes(3);
    db.db.prepare('UPDATE items SET content_md=? WHERE id=?').run('New body', id);
    expect(db.getItemById(id)?.fullTranslation).toBeUndefined();
    const updated = await translateItemFullText(db, { itemId: id }, { execute });
    expect(updated.revision).toBe(first.revision + 1);
    expect(db.db.prepare('SELECT * FROM item_translations').all()).toHaveLength(3);
    db.db.prepare('DELETE FROM items WHERE id=?').run(id);
    expect(db.db.prepare('SELECT * FROM item_translations').all()).toEqual([]);
  });

  it('does not cache partial work, erase a prior translation on failure or save stale responses', async () => {
    const itemId = item().id;
    const first = await translateItemFullText(db, { itemId }, { execute: translate });
    await expect(
      translateItemFullText(
        db,
        { itemId, force: true },
        {
          execute: async () => {
            throw Error('offline');
          },
          fast: async () => undefined,
        }
      )
    ).rejects.toThrow('incomplete');
    expect(db.getItemById(itemId)?.fullTranslation).toEqual(first);
    await expect(
      translateItemFullText(
        db,
        { itemId, force: true },
        {
          execute: async (request) => {
            db.saveItemTranscript(itemId, 'timed', [{ startSec: 0, text: 'Changed' }]);
            return translate(request);
          },
        }
      )
    ).rejects.toThrow('changed');
    expect(db.getItemById(itemId)?.fullTranslation).toBeUndefined();
  });
});
