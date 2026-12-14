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
  onJumpToPdfPage?: (page: number) => void;
}

export const MarkdownArticle: React.FC<MarkdownArticleProps> = ({
  markdown,
  className,
  onJumpToPdfPage,
}) => {
  const preparedMarkdown = React.useMemo(
    () => linkifyVerifiedPageCitations(markdown, Boolean(onJumpToPdfPage)),
    [markdown, onJumpToPdfPage]
  );

  const components = React.useMemo<Components>(
    () => ({
      a({ href, children }) {
        const targetHref = href ?? '';
        const pageMatch = targetHref.match(/^#meridian-page-(\d+)$/);
        if (pageMatch && onJumpToPdfPage) {
          const pageNumber = Number(pageMatch[1]);
          return (
            <button
              type="button"
              className="transcript-seek-btn"
              style={{ margin: '0 2px', padding: '1px 6px' }}
              title={`在无痕内嵌 PDF 视图中跳转至第 ${pageNumber} 页`}
              onClick={(ev) => {
                ev.preventDefault();
                onJumpToPdfPage(pageNumber);
              }}
            >
              {children}
            </button>
          );
        }

        return (
          <a
            href={targetHref || '#'}
            rel="noopener noreferrer"
            onClick={(ev) => {
              ev.preventDefault();
              if (targetHref.startsWith('https://')) {
                void getMeridianApi().openExternalSafe(targetHref);
              }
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
        return <img src={src} alt={alt ?? ''} loading="lazy" referrerPolicy="no-referrer" />;
      },
    }),
    [onJumpToPdfPage]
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
