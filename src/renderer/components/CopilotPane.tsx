import type { AiEngineId } from '../../core/ai/types.js';
import { engineNames, provenanceLabel } from '../ai.js';
import { useStrings } from '../i18n/index.js';
import type { QuestionInput } from '../../shared/workbench.js';
import { X, Sparkles } from 'lucide-react';
import React from 'react';
import type { DshUiProgressPayload } from '../../shared/ipc-contract.js';
import type {
  CopilotMessage,
  FeedItem,
  WorkbenchSettings,
} from '../../shared/types.js';

import { isGitHubRelease, isPaper } from '../../shared/reading.js';
import type { Plugins } from './Research.js';
import { MarkdownArticle } from './MarkdownArticle.js';
import { useDialogFocusTrap } from './Overlays.js';

export interface CopilotPaneProps {
  contextKey: string;
  onCite: (id: string) => void;
  jump: (page: number) => void;
  contexts: QuestionInput['contextKind'][];
  children?: React.ReactNode;
  isOpen: boolean;
  isDrawerMode: boolean;
  isTopmostOverlay: boolean;
  stackZIndex?: number;
  selectedItem: FeedItem | null;
  contextMode: QuestionInput['contextKind'];
  thread: CopilotMessage[];
  engine?: AiEngineId;
  defaultModel?: string | null;
  plugins: Plugins;
  selection: FeedItem[];
  visibleCards: FeedItem[];
  dshProgress: DshUiProgressPayload | null;
  settings: WorkbenchSettings;
  isAsking: boolean;
  onChangeContextMode: (mode: QuestionInput['contextKind']) => void;
  onChangeModel: (model: WorkbenchSettings['dshModel']) => void;
  onAskQuestion: (question: string, hubItemIds?: string[]) => Promise<boolean>;
  onClose: () => void;
}

export const AssistantPane: React.FC<CopilotPaneProps> = ({
  contextKey,
  contexts,
  children,
  onCite,
  jump,
  isOpen,
  isDrawerMode,
  isTopmostOverlay,
  stackZIndex = 45,
  selectedItem,
  contextMode,
  thread,
  engine,
  defaultModel,
  plugins,
  selection,
  visibleCards,
  dshProgress,
  settings,
  isAsking,
  onChangeContextMode,
  onChangeModel,
  onAskQuestion,
  onClose,
}) => {
  const t = useStrings();
  const [drafts, setDrafts] = React.useState<Record<string, string>>({});
  const [failed, setFailed] = React.useState<Record<string, string>>({});
  const draft = drafts[contextKey] ?? '';
  const setDraft = (value: string) => setDrafts((d) => ({ ...d, [contextKey]: value }));

  const messagesEndRef = React.useRef<HTMLDivElement | null>(null);
  const paneRef = React.useRef<HTMLElement | null>(null);

  useDialogFocusTrap(isOpen && isDrawerMode, isTopmostOverlay, paneRef);

  React.useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({ block: 'end' });
  }, [thread.length, isAsking]);

  if (!isOpen) {
    return null;
  }

  const scopeItems =
    contextMode === 'selection' ? selection :
    contextMode === 'hub' ? visibleCards :
    contextMode === 'item' && selectedItem ? [selectedItem] : [];
  const academic = contextMode === 'venue' || scopeItems.some(isPaper);
  const isDeveloperItem = (item: FeedItem) => isGitHubRelease(item) || item.platform === 'github';
  const developer = scopeItems.some(isDeveloperItem);
  const actions = plugins.flatMap(({ enabled, manifest }) => {
    if (!enabled || (contextMode === 'item' && !selectedItem)) return [];
    if (manifest.id === 'academic' && !academic) return [];
    if (manifest.id === 'developer' && !developer) return [];
    return manifest.actions.map((action) => {
      const id = manifest.id + ':' + action.id;
      if (id === 'academic:evaluate') return { id, title: t.evaluate, prompt: t.evaluatePrompt };
      if (id === 'developer:upgrade') return { id, title: t.upgrade, prompt: t.upgradePrompt };
      return { ...action, id };
    });
  });

  const submit = () => {
    if (draft.trim() && !isAsking) {
      void onAskQuestion(draft.trim()).then((ok) => {
        setFailed((prev) => ({ ...prev, [contextKey]: ok ? '' : draft }));
        if (ok)
          setDrafts((prev) => (prev[contextKey] === draft ? { ...prev, [contextKey]: '' } : prev));
      });
    }
  };
  const pane = (
    <aside
      ref={paneRef}
      className={'copilot-pane ' + (isDrawerMode ? 'is-drawer' : '')}
      data-testid="assistant"
      role={isDrawerMode ? 'dialog' : 'complementary'}
      aria-modal={isDrawerMode || undefined}
      aria-hidden={(isDrawerMode && !isTopmostOverlay) || undefined}
      aria-label={t.assistant}
    >
      <header className="row">
        <Sparkles size={16} />
        <strong>{t.assistant}</strong>
        <span className="muted" data-testid="engine-badge">{engine ? engineNames[engine] : t.engineLocal}</span>
        <button className="push" aria-label={t.close} onClick={onClose}>
          <X />
        </button>
      </header>
      <div className="assistant-body">
        <div className="row" role="tablist" aria-label={t.scope}>
          {contexts.map((c) => (
            <button
              className="filter-pill"
              role="tab"
              key={c}
              data-testid={'context-' + c}
              aria-selected={contextMode === c}
              onClick={() => onChangeContextMode(c)}
            >
              {t[c]}
            </button>
          ))}
        </div>
        {children}
        <div className="quick-prompt-grid row">
          {[t.mainIdea, t.limits].map((prompt) => (
            <button
              key={prompt}
              className="filter-pill"
              disabled={isAsking}
              onClick={() => onAskQuestion(prompt)}
            >
              {prompt}
            </button>
          ))}
          {actions.map((a) => (
            <button
              key={a.id}
              className="filter-pill"
              data-testid={'action-' + a.id}
              disabled={isAsking}
              onClick={() => {
                const match = a.id === 'academic:evaluate' ? isPaper :
                  a.id === 'developer:upgrade' ? isDeveloperItem : undefined;
                const ids = contextMode === 'hub' && match
                  ? visibleCards.filter(match).slice(0, 50).map((item) => item.id)
                  : undefined;
                void onAskQuestion(a.prompt, ids);
              }}
            >
              {a.title}
            </button>
          ))}
        </div>
        {!thread.length && !isAsking && <p className="muted">{t.assistantHint}</p>}
        {thread.map((m, index) => {
          const prompt = thread[index - 1];
          const pdf =
            contextMode === 'item' &&
            selectedItem?.localPdfPath &&
            m.pdfPath === selectedItem.localPdfPath;
          return (
            <div key={m.id} className={'chat-bubble ' + m.role}>
              {m.role === 'user' ? (
                m.content
              ) : (
                <>
                  <small>{provenanceLabel(m.provenance, t, m.modelId)}</small>
                  {prompt?.role === 'user' && m.locale !== settings.locale && (
                    <button
                      disabled={isAsking}
                      data-testid={'regenerate-' + m.id}
                      onClick={() => void onAskQuestion(prompt.content)}
                    >
                      {t.regenerate}
                    </button>
                  )}
                  <MarkdownArticle
                    allowRemoteImages={settings.allowRemoteImages !== false}
                    markdown={m.content}
                    citations={m.citations}
                    onCite={onCite}
                    verifiedPdfPageCount={pdf ? selectedItem.pagesCount : 0}
                    allowedPdfPages={m.suppliedPages ?? []}
                    onJumpToPdfPage={jump}
                  />
                  {!/\[\d+\]/.test(m.content) &&
                    m.citations?.map((c, i) => (
                      <button className="cite" key={c.itemId} onClick={() => onCite(c.itemId)}>
                        [{i + 1}] {c.title}
                      </button>
                    ))}
                </>
              )}
            </div>
          );
        })}
        {isAsking && <p role="status">{t.thinking}</p>}
        <div ref={messagesEndRef} />
      </div>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <textarea
          maxLength={8000}
          id="copilot-prompt-textarea"
          aria-label={t.ask}
          placeholder={t.ask}
          className="copilot-textarea"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229
            ) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <div className="row">
          {engine === 'dsh' && !settings.aiModel ? <select
            aria-label={t.model}
            value={settings.dshModel}
            onChange={(e) => onChangeModel(e.target.value as WorkbenchSettings['dshModel'])}
          >
            <option value="deepseek-flash">V4.1-Flash</option>
            <option value="deepseek-v4-pro">V4-Pro</option>
          </select> : engine && <small>{settings.aiModel ?? defaultModel ?? t.defaultModel}</small>}
          <button disabled={isAsking || !draft.trim()} className="push primary">
            {draft && failed[contextKey] === draft ? t.retryAsk : t.send}
          </button>
        </div>
      </form>
    </aside>
  );
  return isDrawerMode ? (
    <div
      style={{ zIndex: stackZIndex }}
      className="copilot-drawer-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && isTopmostOverlay) onClose();
      }}
    >
      {pane}
    </div>
  ) : (
    pane
  );
};
