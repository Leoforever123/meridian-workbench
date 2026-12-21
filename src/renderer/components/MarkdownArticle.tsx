import { useStrings } from '../i18n/index.js';
import type { Citation } from '../../shared/workbench.js';
import React from 'react';
import Markdown, { type Components } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { safeMarkdownUrlTransform, splitVerifiedPageCitationText } from '../design-tokens.js';
import { getMeridianApi } from '../meridian-api.js';

export { safeMarkdownUrlTransform };

interface MdastNodeLike {
  type: string;
  value?: string;
  children?: MdastNodeLike[];
  data?: Record<string, unknown>;
}

const SKIP_CITATION_NODE_TYPES = new Set([
  'link',
  'linkReference',
  'definition',
  'code',
  'inlineCode',
  'html',
  'math',
  'inlineMath',
]);

/**
 * AST-level Remark plugin that synthesizes `<meridian-page-ref>` controls ONLY from plain `text` nodes
 * whose `[p. N]` / `[p. N–M]` range satisfies `1 <= N <= M <= maxVerifiedPage` (`P1-22`).
 * Supplied Markdown links (even with character references like `[p. 999](&#35;meridian-page-1)`) are
 * skipped by `SKIP_CITATION_NODE_TYPES` and defanged by `safeMarkdownUrlTransform`, while raw HTML
 * `<meridian-page-ref>` tags are stripped by `skipHtml={true}`.
 */
function createRemarkVerifiedCitationsPlugin(
  maxVerifiedPage: number,
  allowedPages?: readonly number[]
) {
  return () => (tree: MdastNodeLike) => {
    if (!Number.isInteger(maxVerifiedPage) || maxVerifiedPage <= 0) {
      return;
    }
    const allowedSet = allowedPages !== undefined ? new Set(allowedPages) : undefined;
    if (allowedSet !== undefined && allowedSet.size === 0) {
      return;
    }
    const visitContainer = (node: MdastNodeLike) => {
      if (!Array.isArray(node.children) || SKIP_CITATION_NODE_TYPES.has(node.type)) {
        return;
      }
      const nextChildren: MdastNodeLike[] = [];
      for (const child of node.children) {
        if (child.type === 'text' && typeof child.value === 'string') {
          const split = splitVerifiedPageCitationText(child.value, maxVerifiedPage, allowedSet);
          if (split.length === 1 && split[0]?.kind === 'text') {
            nextChildren.push(child);
          } else {
            for (const part of split) {
              if (part.kind === 'text') {
                nextChildren.push({ type: 'text', value: part.value });
              } else {
                nextChildren.push({
                  type: 'meridianPageRef',
                  data: {
                    hName: 'meridian-page-ref',
                    hProperties: {
                      'data-page': String(part.page),
                      'data-label': part.label,
                    },
                  },
                });
              }
            }
          }
        } else {
          visitContainer(child);
          nextChildren.push(child);
        }
      }
      node.children = nextChildren;
    };
    visitContainer(tree);
  };
}

// Only indices in plain text with a matching returned reference become controls.
function itemReferences(count: number) {
  return () => (tree: MdastNodeLike) => {
    function visit(parent: MdastNodeLike) {
      if (!parent.children || SKIP_CITATION_NODE_TYPES.has(parent.type)) return;
      parent.children = parent.children.flatMap((node): MdastNodeLike[] => {
        if (node.type !== 'text' || !node.value) {
          visit(node);
          return [node];
        }
        return node.value
          .split(/(\[\d+\])/)
          .filter(Boolean)
          .map((value) => {
            const index = /^\[(\d+)\]$/.exec(value)?.[1];
            return index && Number(index) > 0 && Number(index) <= count
              ? {
                  type: 'itemRef',
                  data: { hName: 'meridian-item-ref', hProperties: { 'data-index': index } },
                }
              : { type: 'text', value };
          });
      });
    }
    visit(tree);
  };
}
export interface MarkdownArticleProps {
  citations?: Citation[];
  onCite?: (id: string) => void;
  markdown: string;
  className?: string;
  /** Non-zero ONLY when PDF extraction & digest grounding are verified (`P1-22`) */
  verifiedPdfPageCount?: number;
  /** Optional exact set of 1-based page numbers supplied to the generation model (`P0-03`) */
  allowedPdfPages?: readonly number[];
  onJumpToPdfPage?: (page: number) => void;
  /** Privacy-first default: third-party remote images require explicit click-to-load unless opted in (`P2-04`) */
  allowRemoteImages?: boolean;
}

export const MarkdownArticle: React.FC<MarkdownArticleProps> = ({
  markdown,
  citations = [],
  onCite,
  className,
  verifiedPdfPageCount = 0,
  allowedPdfPages,
  onJumpToPdfPage,
  allowRemoteImages = false,
}) => {
  const t = useStrings();
  const [revealedImages, setRevealedImages] = React.useState<Record<string, boolean>>({});

  React.useEffect(() => {
    setRevealedImages({});
  }, [markdown]);

  const effectiveMaxPage =
    onJumpToPdfPage && Number.isInteger(verifiedPdfPageCount) && verifiedPdfPageCount > 0
      ? verifiedPdfPageCount
      : 0;

  const allowedPagesKey = allowedPdfPages ? allowedPdfPages.join(',') : '__all__';
  const allowedPagesSet = React.useMemo(
    () => (allowedPdfPages !== undefined ? new Set(allowedPdfPages) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allowedPagesKey]
  );

  const remarkPlugins = React.useMemo(
    () =>
      effectiveMaxPage > 0
        ? [
            remarkGfm,
            remarkMath,
            itemReferences(citations.length),
            createRemarkVerifiedCitationsPlugin(effectiveMaxPage, allowedPdfPages),
          ]
        : [remarkGfm, remarkMath, itemReferences(citations.length)],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [effectiveMaxPage, allowedPagesKey, citations.length]
  );

  const components = React.useMemo<Components>(
    () =>
      ({
        'meridian-item-ref': (props: Record<string, unknown>) => {
          const i = Number(props['data-index']);
          const ref = citations[i - 1];
          return ref && onCite ? (
            <button
              className="cite"
              title={ref.title}
              data-testid={'cite-' + i}
              onClick={() => onCite(ref.itemId)}
            >
              [{i}]
            </button>
          ) : (
            <span>[{i}]</span>
          );
        },
        'meridian-page-ref': (props: Record<string, unknown>) => {
          const pageNumber = Number(props['data-page']);
          const label = typeof props['data-label'] === 'string' ? props['data-label'] : '';
          if (
            !onJumpToPdfPage ||
            effectiveMaxPage <= 0 ||
            !Number.isInteger(pageNumber) ||
            pageNumber < 1 ||
            pageNumber > effectiveMaxPage ||
            (allowedPagesSet !== null && !allowedPagesSet.has(pageNumber)) ||
            !label
          ) {
            return <span>{label}</span>;
          }
          return (
            <button
              type="button"
              className="transcript-seek-btn"
              style={{ margin: '0 2px', padding: '1px 6px' }}
              title={t.page.replace('{n}', String(pageNumber))}
              onClick={(ev) => {
                ev.preventDefault();
                onJumpToPdfPage(pageNumber);
              }}
            >
              {label}
            </button>
          );
        },
        a({ href, children }: { href?: string; children?: React.ReactNode }) {
          const targetHref = href ?? '';
          if (!targetHref.startsWith('https://')) {
            return <span>{children}</span>;
          }

          return (
            <a
              href={targetHref}
              rel="noopener noreferrer"
              onClick={(ev) => {
                ev.preventDefault();
                void getMeridianApi().openExternalSafe(targetHref);
              }}
            >
              {children}
            </a>
          );
        },
        img({ src, alt }: { src?: string; alt?: string }) {
          if (!src || !src.startsWith('https://')) {
            return null;
          }
          if (!allowRemoteImages && !revealedImages[src]) {
            let host = t.image;
            try {
              host = new URL(src).hostname;
            } catch {
              // ignore
            }
            return (
              <button
                type="button"
                className="btn btn-compact"
                style={{
                  margin: '6px 0',
                  maxWidth: '100%',
                  height: 'auto',
                  minHeight: '28px',
                  padding: '5px 10px',
                  whiteSpace: 'normal',
                  textAlign: 'left',
                  wordBreak: 'break-word',
                }}
                onClick={() => setRevealedImages((prev) => ({ ...prev, [src]: true }))}
                title={t.remote}
              >
                {t.image} ({alt ? `${alt.slice(0, 28)} · ` : ''}
                {host})
              </button>
            );
          }
          return <img src={src} alt={alt ?? ''} loading="lazy" referrerPolicy="no-referrer" />;
        },
        table({ children }: { children?: React.ReactNode }) {
          return (
            <div className="markdown-table-wrap">
              <table>{children}</table>
            </div>
          );
        },
      }) as unknown as Components,
    [
      t,
      citations,
      onCite,
      allowedPagesSet,
      allowRemoteImages,
      effectiveMaxPage,
      onJumpToPdfPage,
      revealedImages,
    ]
  );

  return (
    <div className={className ? `markdown-prose ${className}` : 'markdown-prose'}>
      <Markdown
        skipHtml={true}
        remarkPlugins={remarkPlugins}
        rehypePlugins={[rehypeKatex]}
        urlTransform={safeMarkdownUrlTransform}
        components={components}
      >
        {markdown}
      </Markdown>
    </div>
  );
};
