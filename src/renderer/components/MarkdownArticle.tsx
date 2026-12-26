import { useStrings } from '../i18n/index.js';
import type { Citation } from '../../shared/workbench.js';
import React from 'react';
import { createPortal } from 'react-dom';
import type { Element as HtmlNode, ElementContent } from 'hast';
import { Play } from 'lucide-react';
import { normalizeLinkedImages } from '../../shared/linked-images.js';
import { articleVideo, type ArticleVideo, type InlineVideo } from '../../shared/article-media.js';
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
  onPlayInlineVideo?: (video: InlineVideo) => void;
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
  allowRemoteImages = true,
  onPlayInlineVideo,
}) => {
  const t = useStrings();
  const [lightbox, setLightbox] = React.useState<{ src: string; alt: string; href?: string } | null>(null);
  const lightboxTrigger = React.useRef<HTMLElement | null>(null);
  const lightboxClose = React.useRef<HTMLButtonElement | null>(null);
  const closeLightbox = React.useCallback(() => {
    setLightbox(null);
    window.setTimeout(() => lightboxTrigger.current?.focus(), 0);
  }, []);
  React.useEffect(() => {
    if (!lightbox) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        (event as KeyboardEvent & { stopImmediatePropagation?: () => void }).stopImmediatePropagation?.();
        closeLightbox();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = document.querySelector<HTMLElement>('.image-lightbox');
      if (!dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>('button, [href], [tabindex]:not([tabindex="-1"])')).filter((el) => !el.hasAttribute('disabled'));
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    const timer = window.setTimeout(() => lightboxClose.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [lightbox, closeLightbox]);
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
        a: ArticleLink,
        p: ArticleParagraph,
        img: ArticleImage,
        table({ children }: { children?: React.ReactNode }) {
          return (
            <div className="markdown-table-wrap">
              <table>{children}</table>
            </div>
          );
        },
      }) as unknown as Components,
    [t, citations, onCite, allowedPagesSet, effectiveMaxPage, onJumpToPdfPage]
  );

  return (
    <>
      <div className={className ? `markdown-prose ${className}` : 'markdown-prose'}>
      <MediaContext.Provider value={{ allowRemoteImages, onPlayInlineVideo, onOpenLightbox: (image, trigger) => {
        lightboxTrigger.current = trigger;
        setLightbox(image);
      } }}>
        <Markdown
          skipHtml={true}
          remarkPlugins={remarkPlugins}
          rehypePlugins={[rehypeKatex]}
          urlTransform={safeMarkdownUrlTransform}
          components={components}
        >
          {normalizeLinkedImages(markdown)}
        </Markdown>
      </MediaContext.Provider>
      </div>
      {lightbox && createPortal(
        <div className="image-lightbox-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) closeLightbox();
        }}>
          <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={lightbox.alt || t.image}>
            <div className="image-lightbox-toolbar">
              <span title={lightbox.alt}>{lightbox.alt || t.image}</span>
              <div className="row">
                {lightbox.href && (
                  <button type="button" onClick={() => open(lightbox.href!)}>↗ {t.open}</button>
                )}
                <button ref={lightboxClose} type="button" aria-label={t.close} onClick={closeLightbox}>×</button>
              </div>
            </div>
            <img src={`meridian-img://remote/?url=${encodeURIComponent(lightbox.src)}`} alt={lightbox.alt} />
          </div>
        </div>,
        document.body,
      )}
    </>
  );
};

const MediaContext = React.createContext<
  Pick<MarkdownArticleProps, 'allowRemoteImages' | 'onPlayInlineVideo'> & {
    onOpenLightbox?: (image: { src: string; alt: string; href?: string }, trigger: HTMLElement) => void;
  }
>({});
const open = (url: string) => void getMeridianApi().openExternalSafe(url);

function ArticleImage({ src, alt, href }: { src?: string; alt?: string; href?: string }) {
  const { allowRemoteImages, onOpenLightbox } = React.useContext(MediaContext);
  const url = src && safeMarkdownUrlTransform(src);
  if (!url) return null;
  return <RemoteImage key={url + allowRemoteImages} src={url} alt={alt ?? ''} href={href} onOpenLightbox={onOpenLightbox} />;
}

function RemoteImage({ src, alt, href, onOpenLightbox }: { src: string; alt: string; href?: string; onOpenLightbox?: (image: { src: string; alt: string; href?: string }, trigger: HTMLElement) => void }) {
  const { allowRemoteImages } = React.useContext(MediaContext);
  const t = useStrings();
  const [revealed, reveal] = React.useState(false);
  const [failed, fail] = React.useState(false);
  if (failed || (allowRemoteImages === false && !revealed)) {
    return (
      <button
        className="image-pill"
        type="button"
        title={failed ? src : t.remote}
        onClick={(event) => {
          event.stopPropagation();
          event.preventDefault();
          if (failed) open(src);
          else reveal(true);
        }}
      >
        {failed ? '↗ ' + t.openImage : t.image} ({alt ? alt.slice(0, 28) + ' · ' : ''}
        {new URL(src).hostname})
      </button>
    );
  }
  const image = (
    <img
      src={`meridian-img://remote/?url=${encodeURIComponent(src)}`}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => fail(true)}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpenLightbox?.({ src, alt, href }, event.currentTarget);
      }}
      tabIndex={0}
      role="button"
      aria-label={alt || t.image}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          event.stopPropagation();
          onOpenLightbox?.({ src, alt, href }, event.currentTarget);
        }
      }}
    />
  );
  return href ? <ArticleLink href={href}>{image}</ArticleLink> : image;
}

function ArticleLink({
  node,
  href,
  children,
}: {
  node?: HtmlNode;
  href?: string;
  children?: React.ReactNode;
}) {
  if (!href?.startsWith('https://')) return <span>{children}</span>;
  const image = node?.children.length === 1 ? node.children[0] : undefined;
  if (image?.type === 'element' && image.tagName === 'img') {
    return (
      <ArticleImage
        href={href}
        src={String(image.properties.src || '')}
        alt={String(image.properties.alt || '')}
      />
    );
  }
  return (
    <a
      href={href}
      rel="noopener noreferrer"
      onClick={(event) => {
        event.preventDefault();
        open(href);
      }}
    >
      {children}
    </a>
  );
}

function linkLabel(node: ElementContent): string {
  if (node.type === 'text') return node.value;
  if (node.type !== 'element') return '';
  return node.tagName === 'img'
    ? String(node.properties.alt ?? '')
    : node.children.map(linkLabel).join('');
}

// Inspect the sanitized HAST paragraph so ordinary links (including transcript
// timestamps) remain part of the prose, and a card never nests inside a link.
function ArticleParagraph({ node, children }: { node?: HtmlNode; children: React.ReactNode }) {
  let child = node?.children.length === 1 ? node.children[0] : undefined;
  while (
    child?.type === 'element' &&
    ['strong', 'em'].includes(child.tagName) &&
    child.children.length === 1
  )
    child = child.children[0];
  if (child?.type === 'element' && child.tagName === 'a') {
    const video = articleVideo(String(child.properties.href ?? ''));
    if (video) {
      const image = child.children.find((el) => el.type === 'element' && el.tagName === 'img');
      const poster =
        image?.type === 'element' && safeMarkdownUrlTransform(String(image.properties.src ?? ''));
      const label = linkLabel(child).replace(/^▶\s*/, '').trim();
      return <VideoCard video={video} poster={poster || video.poster} label={label} />;
    }
  }
  return <p>{children}</p>;
}

function VideoCard({
  video,
  poster,
  label,
}: {
  video: ArticleVideo;
  poster?: string;
  label: string;
}) {
  const t = useStrings();
  const { onPlayInlineVideo } = React.useContext(MediaContext);
  const { url, platform } = video;
  const brand = {
    youtube: 'YouTube',
    bilibili: 'Bilibili',
    vimeo: 'Vimeo',
    loom: 'Loom',
    video: t.video,
  }[platform];
  const title = label && label !== url ? label : brand + ' · ' + t.video;
  const play =
    onPlayInlineVideo && (platform === 'youtube' || platform === 'bilibili')
      ? () => onPlayInlineVideo({ url, platform, title })
      : null;
  return (
    <figure className="inline-video-card">
      <div className="inline-video-preview">
        {poster && <ArticleImage src={poster} alt={title} />}
        <button
          type="button"
          aria-label={(play ? t.playInline : t.openOutside) + ' · ' + title}
          onClick={play ?? (() => open(url))}
        >
          <Play fill="currentColor" aria-hidden="true" />
        </button>
      </div>
      <figcaption>
        <small>{brand}</small>
        <strong>{title}</strong>
        <div className="inline-video-actions">
          {play && (
            <button type="button" className="primary" onClick={play}>
              {t.playInline}
            </button>
          )}
          <button type="button" onClick={() => open(url)}>
            {t.openOutside}
          </button>
        </div>
      </figcaption>
    </figure>
  );
}
