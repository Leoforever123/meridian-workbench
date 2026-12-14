import React from 'react';
import Markdown, { type Components } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { linkifyVerifiedPageCitations, safeMarkdownUrlTransform } from '../design-tokens.js';
import { getMeridianApi } from '../meridian-api.js';

export { safeMarkdownUrlTransform };

export interface MarkdownArticleProps {
  markdown: string;
  className?: string;
  /** Non-zero ONLY when PDF extraction & digest grounding are verified (`P1-22`) */
  verifiedPdfPageCount?: number;
  onJumpToPdfPage?: (page: number) => void;
  /** Privacy-first default: third-party remote images require explicit click-to-load unless opted in (`P2-04`) */
  allowRemoteImages?: boolean;
}

export const MarkdownArticle: React.FC<MarkdownArticleProps> = ({
  markdown,
  className,
  verifiedPdfPageCount = 0,
  onJumpToPdfPage,
  allowRemoteImages = false,
}) => {
  const [revealedImages, setRevealedImages] = React.useState<Record<string, boolean>>({});

  React.useEffect(() => {
    setRevealedImages({});
  }, [markdown]);

  const effectiveMaxPage =
    onJumpToPdfPage && Number.isInteger(verifiedPdfPageCount) && verifiedPdfPageCount > 0
      ? verifiedPdfPageCount
      : 0;

  const preparedMarkdown = React.useMemo(
    () => linkifyVerifiedPageCitations(markdown, effectiveMaxPage),
    [markdown, effectiveMaxPage]
  );

  const components = React.useMemo<Components>(
    () => ({
      a({ href, children }) {
        const targetHref = href ?? '';
        const pageMatch = targetHref.match(/^#meridian-page-([1-9]\d*)$/);
        if (pageMatch && onJumpToPdfPage && effectiveMaxPage > 0) {
          const pageNumber = Number(pageMatch[1]);
          if (Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= effectiveMaxPage) {
            return (
              <button
                type="button"
                className="transcript-seek-btn"
                style={{ margin: '0 2px', padding: '1px 6px' }}
                title={`在无痕内嵌 PDF 视图中跳转至第 ${pageNumber} 页（共 ${effectiveMaxPage} 页）`}
                onClick={(ev) => {
                  ev.preventDefault();
                  onJumpToPdfPage(pageNumber);
                }}
              >
                {children}
              </button>
            );
          }
        }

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
      img({ src, alt }) {
        if (!src || !src.startsWith('https://')) {
          return null;
        }
        if (!allowRemoteImages && !revealedImages[src]) {
          let host = '远程图片';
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
              title={`隐私保护：默认拦截第三方图片自动请求 (${host})，点击按需加载`}
            >
              加载外部插图 ({alt ? `${alt.slice(0, 28)} · ` : ''}
              {host})
            </button>
          );
        }
        return <img src={src} alt={alt ?? ''} loading="lazy" referrerPolicy="no-referrer" />;
      },
      table({ children }) {
        return (
          <div className="markdown-table-wrap">
            <table>{children}</table>
          </div>
        );
      },
    }),
    [allowRemoteImages, effectiveMaxPage, onJumpToPdfPage, revealedImages]
  );

  return (
    <div className={className ? `markdown-prose ${className}` : 'markdown-prose'}>
      <Markdown
        skipHtml={true}
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        urlTransform={safeMarkdownUrlTransform}
        components={components}
      >
        {preparedMarkdown}
      </Markdown>
    </div>
  );
};
