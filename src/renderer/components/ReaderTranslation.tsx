import React from 'react';
import { Languages, LoaderCircle, RefreshCw } from 'lucide-react';
import type { FeedItemDetail, ItemFullTranslation, Locale } from '../../shared/types.js';
import { useStrings } from '../i18n/index.js';
import { getMeridianApi } from '../meridian-api.js';
import { provenanceLabel } from '../ai.js';
import { Segments } from './Segments.js';
import { MarkdownArticle, type MarkdownArticleProps } from './MarkdownArticle.js';

type Mode = 'original' | 'bilingual' | 'translated';

export function useReaderTranslation(
  item: FeedItemDetail | null,
  locale: Locale,
  save: (value: ItemFullTranslation) => void,
  onError: () => void,
  openReader: () => void,
  canActOnItem: (id: string) => boolean
) {
  const key = JSON.stringify([item?.id, item?.revision ?? 1, locale]);
  const activeLocale = React.useRef(locale);
  activeLocale.current = locale;
  const activeKey = React.useRef(key);
  activeKey.current = key;
  const [busy, setBusy] = React.useState<Set<string>>(new Set());
  const [view, setView] = React.useState<{ key: string; mode: Mode }>();
  const value = item?.fullTranslation;
  const translation =
    value?.targetLocale === locale &&
    value.revision === (item?.revision ?? 1) &&
    value.itemId === item?.id
      ? value
      : undefined;
  const mode = translation && view?.key === key ? view.mode : 'original';
  const change = (next: Mode) => {
    if (!item || !canActOnItem(item.id)) return;
    openReader();
    setView({ key, mode: next });
  };
  async function translate() {
    if (!item || busy.has(key) || !canActOnItem(item.id)) return;
    openReader();
    setBusy((prev) => new Set(prev).add(key));
    try {
      const result = await getMeridianApi().translateFull({
        itemId: item.id,
        targetLocale: locale,
        force: !!translation,
      });
      if (
        result.itemId !== item.id ||
        result.targetLocale !== locale ||
        result.revision !== (item.revision ?? 1)
      )
        return;
      if (activeLocale.current === locale) save(result);
      if (activeKey.current === key)
        setView({ key, mode: mode === 'original' ? 'bilingual' : mode });
    } catch {
      if (activeKey.current === key) onError();
    } finally {
      setBusy((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }
  return { translation, mode, change, busy: busy.has(key), translate };
}

export function TranslationControls({
  translation,
  mode,
  change,
  busy,
  translate,
  disabled,
}: ReturnType<typeof useReaderTranslation> & { disabled: boolean }) {
  const t = useStrings();
  if (busy)
    return (
      <button disabled aria-busy="true" data-testid="translating">
        <LoaderCircle className="translation-spinner" />
        {t.translatingFull}
      </button>
    );
  if (!translation)
    return (
      <button disabled={disabled} data-testid="translate-full" onClick={() => void translate()}>
        <Languages />
        {t.translateFull}
      </button>
    );
  const source = provenanceLabel(translation.provenance, t, translation.modelId);
  return (
    <div className="translation-controls">
      <Segments
        disabled={disabled}
        label={t.translateFull}
        current={mode}
        change={change}
        options={[
          { id: 'original', label: t.originalText },
          { id: 'bilingual', label: t.bilingualText },
          { id: 'translated', label: t.translatedText },
        ]}
      />
      <button
        disabled={disabled}
        data-testid="retranslate"
        aria-label={t.translateAgain}
        title={source + ' · ' + t.translateAgain}
        onClick={() => void translate()}
      >
        <RefreshCw />
      </button>
    </div>
  );
}

export function TranslatedArticle({
  translation,
  mode,
  ...media
}: Pick<MarkdownArticleProps, 'onPlayInlineVideo' | 'allowRemoteImages'> & {
  translation: ItemFullTranslation;
  mode: Mode;
}) {
  if (mode === 'translated')
    return (
      <div
        lang={translation.targetLocale}
        className="translated-body"
        data-testid="translated-body"
      >
        <MarkdownArticle {...media} markdown={translation.translatedMd} />
      </div>
    );
  // Resolve reference-style links even when their definitions are in a separate block.
  const definitions = translation.blocks
    .filter((b) => !b.translatable && /^\s*\[[^\]]+\]:/.test(b.source))
    .map((b) => b.source)
    .join('\n');
  const withLinks = (source: string) => (definitions ? source + '\n\n' + definitions : source);
  return (
    <div className="bilingual-body" data-testid="bilingual-body">
      {translation.blocks.map((block) => (
        <section className="translation-pair" key={block.index}>
          <MarkdownArticle {...media} markdown={withLinks(block.source)} />
          {block.translatable && block.translated && (
            <div className="translation-line" lang={translation.targetLocale}>
              <MarkdownArticle {...media} markdown={withLinks(block.translated)} />
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
