import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lightbox = fs.readFileSync(path.join(root, 'src/renderer/components/MarkdownArticle.tsx'), 'utf8');
const app = fs.readFileSync(path.join(root, 'src/renderer/App.tsx'), 'utf8');

describe('round 3 hardening contracts', () => {
  it('keeps the lightbox in the body portal with focus ownership and isolated escape', () => {
    expect(lightbox).toContain('createPortal');
    expect(lightbox).toContain('document.body');
    expect(lightbox).toContain("window.addEventListener('keydown', handleKeyDown, true)");
    expect(lightbox).toContain('stopImmediatePropagation');
    expect(lightbox).toContain('lightboxClose.current?.focus()');
    expect(lightbox).toContain('tabIndex={0}');
  });

  it('derives triage counts from the unfiltered stream query and exposes status', () => {
    expect(app).toContain("groupBy: 'timeline', limit: 1");
    expect(app).toContain('role="status"');
    expect(app).toContain('result.completed');
  });

  it('refreshes desktop triage progress after read and queue mutations', () => {
    expect(app).toContain('triageMutationSignature');
    expect(app).toMatch(/\[activePartition, view, locale, api, unreadCounts, queueCount, triageMutationSignature\]/);
    expect(app).toContain('setUnreadCounts(res.unreadCounts)');
    expect(app).toContain('setQueueCount((await api.mobileState()).queueCount)');
    expect(app).toContain('updateItem(res.item)');
  });
});
