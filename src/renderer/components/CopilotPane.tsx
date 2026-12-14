import { Bot, Pin, Send, Sparkles, X } from 'lucide-react';
import React from 'react';
import type { DshUiProgressPayload } from '../../shared/ipc-contract.js';
import type {
  CopilotMessage,
  DshStatusInfo,
  FeedItem,
  WorkbenchSettings,
} from '../../shared/types.js';
import { describeAiProvenance } from '../meridian-api.js';
import { MarkdownArticle } from './MarkdownArticle.js';
import { useDialogFocusTrap } from './Overlays.js';

export interface CopilotPaneProps {
  isOpen: boolean;
  isDrawerMode: boolean;
  isTopmostOverlay: boolean;
  stackZIndex?: number;
  selectedItem: FeedItem | null;
  contextMode: 'item' | 'global';
  thread: CopilotMessage[];
  dshStatus: DshStatusInfo | null;
  dshProgress: DshUiProgressPayload | null;
  settings: WorkbenchSettings;
  isAsking: boolean;
  onChangeContextMode: (mode: 'item' | 'global') => void;
  onChangeModel: (model: WorkbenchSettings['dshModel']) => void;
  onAskQuestion: (question: string) => void;
  onClose: () => void;
}

function getQuickPromptsForItem(item: FeedItem | null, contextMode: 'item' | 'global'): string[] {
  if (contextMode === 'global' || !item) {
    return [
      '梳理当前账本最值得优先精读的 3 条技术更新',
      '总结已同步系统论文的核心架构趋势',
      '对比当前订阅流中的工程与研究脉络',
    ];
  }
  if (item.partition === 'paper') {
    return [
      '拆解这篇论文解决的核心系统瓶颈与关键机制',
      '列出实验评估基线、关键吞吐/延迟收益与局限性',
      '如果复现或落地到 Linux 生产环境，有哪些前置假设？',
    ];
  }
  if (item.partition === 'podcast') {
    return [
      '提炼本期播客的三个核心论点与关键数据',
      '梳理嘉宾提到的行业争议点与后续观察指标',
    ];
  }
  if (item.partition === 'video') {
    return [
      '提炼视频核心技术观点，省去寒暄与铺垫',
      '列出视频中值得深入查阅的工具、论文或开源项目',
    ];
  }
  return [
    '提炼核心论点与可复用的工程实践',
    '指出文中隐含的权衡（Trade-offs）与反例',
  ];
}

export const CopilotPane: React.FC<CopilotPaneProps> = ({
  isOpen,
  isDrawerMode,
  isTopmostOverlay,
  stackZIndex = 45,
  selectedItem,
  contextMode,
  thread,
  dshStatus,
  dshProgress,
  settings,
  isAsking,
  onChangeContextMode,
  onChangeModel,
  onAskQuestion,
  onClose,
}) => {
  const [draft, setDraft] = React.useState('');
  const messagesEndRef = React.useRef<HTMLDivElement | null>(null);
  const paneRef = React.useRef<HTMLElement | null>(null);

  useDialogFocusTrap(isOpen && isDrawerMode, isTopmostOverlay, paneRef);

  React.useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({ block: 'end' });
  }, [thread.length, isAsking]);

  if (!isOpen) {
    return null;
  }

  const quickPrompts = getQuickPromptsForItem(selectedItem, contextMode);

  const handleSubmit = (ev: React.FormEvent) => {
    ev.preventDefault();
    const cleaned = draft.trim();
    if (!cleaned || isAsking) return;
    onAskQuestion(cleaned);
    setDraft('');
  };

  const paneContent = (
    <aside
      ref={paneRef}
      className={`copilot-pane ${isDrawerMode ? 'is-drawer' : ''}`}
      role={isDrawerMode ? 'dialog' : 'complementary'}
      aria-modal={isDrawerMode ? true : undefined}
      aria-hidden={isDrawerMode && !isTopmostOverlay ? true : undefined}
      aria-label="DeepSeek Harness 研究副驾"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (isDrawerMode && isTopmostOverlay && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="copilot-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
          <Bot size={15} style={{ color: 'var(--accent-signal)', flexShrink: 0 }} />
          <strong style={{ fontSize: '13px', whiteSpace: 'nowrap' }}>DSH 研究副驾</strong>
          <span
            className={`prov-pill ${dshStatus?.zeroToolVerified ? 'verified' : 'info'}`}
            title={dshStatus?.detail ?? '0-Tool Sandbox Verified'}
          >
            {dshStatus?.zeroToolVerified ? '0-Tool' : 'Local'}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          <select
            aria-label="选择 DSH 模型"
            className="form-select"
            style={{ height: '26px', padding: '0 6px', fontSize: '11.5px', width: 'auto' }}
            value={settings.dshModel}
            onChange={(e) =>
              onChangeModel(e.target.value as WorkbenchSettings['dshModel'])
            }
          >
            <option value="deepseek-flash">V4.1-Flash</option>
            <option value="deepseek-v4-pro">V4-Pro</option>
          </select>
          <button
            type="button"
            className="btn btn-compact btn-ghost"
            onClick={onClose}
            aria-label="收起 DSH 副驾面板"
            title="收起副驾 (Ctrl+J)"
          >
            <X size={14} />
          </button>
        </div>
      </header>

      <div className="copilot-context-bar">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontWeight: 600 }}>
            <Pin size={12} style={{ color: 'var(--accent-signal)' }} />
            上下文锚点
          </span>
          <div className="segmented-control" role="tablist" aria-label="副驾上下文锚点范围">
            <button
              type="button"
              role="tab"
              aria-selected={contextMode === 'item'}
              className={`segmented-btn ${contextMode === 'item' ? 'active' : ''}`}
              disabled={!selectedItem}
              onClick={() => onChangeContextMode('item')}
            >
              当前条目
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={contextMode === 'global'}
              className={`segmented-btn ${contextMode === 'global' ? 'active' : ''}`}
              onClick={() => onChangeContextMode('global')}
            >
              全局工作台
            </button>
          </div>
        </div>
        <div
          style={{
            fontSize: '11.5px',
            color: 'var(--ink-tertiary)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
          title={selectedItem?.title ?? '全局订阅研究库'}
        >
          {contextMode === 'item' && selectedItem
            ? `${selectedItem.venue ? `[${selectedItem.venue}] ` : ''}${selectedItem.title}`
            : '跨分区全局订阅账本分析（零工具只读隔离）'}
        </div>
      </div>

      <div className="quick-prompt-grid">
        {quickPrompts.map((prompt) => (
          <button
            key={prompt}
            type="button"
            className="filter-pill"
            style={{ height: 'auto', padding: '4px 8px', textAlign: 'left', whiteSpace: 'normal' }}
            disabled={isAsking}
            onClick={() => onAskQuestion(prompt)}
          >
            <Sparkles size={10} style={{ marginRight: '4px', verticalAlign: '-1px' }} />
            {prompt}
          </button>
        ))}
      </div>

      <div className="copilot-messages">
        {thread.length === 0 && !isAsking && (
          <div
            style={{
              padding: '16px 12px',
              borderRadius: 'var(--radius-md)',
              border: '1px dashed var(--border-strong)',
              color: 'var(--ink-tertiary)',
              fontSize: '12.5px',
              lineHeight: 1.55,
            }}
          >
            选择上方快捷提问或输入问题。所有外部内容均在 <code>0-Tool</code> 空沙箱内作为纯数据块分析；若本机未登录 DSH，将自动降级至确定性本地抽取。
          </div>
        )}

        {thread.map((msg) => (
          <div key={msg.id} className={`chat-bubble ${msg.role}`}>
            {msg.role === 'assistant' && msg.provenance && (
              <div style={{ marginBottom: '6px' }}>
                <span
                  className={`prov-pill ${
                    describeAiProvenance(msg.provenance, msg.modelId).tone
                  }`}
                >
                  {describeAiProvenance(msg.provenance, msg.modelId).label}
                </span>
              </div>
            )}
            {msg.role === 'assistant' ? (
              <MarkdownArticle markdown={msg.content} />
            ) : (
              <div style={{ whiteSpace: 'pre-wrap' }}>{msg.content}</div>
            )}
          </div>
        ))}

        {isAsking && (
          <div className="chat-bubble assistant">
            <div
              className="tabular"
              style={{ fontSize: '11.5px', color: 'var(--accent-signal-text)' }}
            >
              ⚡ DSH {dshProgress?.phase ?? 'thinking'}…{' '}
              {dshProgress?.snippet ? `· ${dshProgress.snippet}` : ''}
            </div>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      <form className="copilot-composer" onSubmit={handleSubmit}>
        <label className="form-label" htmlFor="copilot-prompt-textarea">
          向 DSH 研究副驾提问
        </label>
        <textarea
          id="copilot-prompt-textarea"
          className="copilot-textarea"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="围绕当前论文、视频或播客提问 (Enter 发送，Shift+Enter 换行)…"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handleSubmit(e);
            }
          }}
        />
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span style={{ fontSize: '11px', color: 'var(--ink-tertiary)' }}>
            AI 生成内容仅供参考 · 保留 30 天
          </span>
          <button
            type="submit"
            className="btn btn-compact btn-primary"
            disabled={!draft.trim() || isAsking}
          >
            <Send size={12} />
            发送
          </button>
        </div>
      </form>
    </aside>
  );

  if (isDrawerMode) {
    return (
      <div
        className="copilot-drawer-backdrop"
        style={{
          zIndex: stackZIndex,
          pointerEvents: isTopmostOverlay ? 'auto' : 'none',
        }}
        onMouseDown={(e) => {
          if (isTopmostOverlay && e.target === e.currentTarget) {
            onClose();
          }
        }}
      >
        {paneContent}
      </div>
    );
  }

  return paneContent;
};
