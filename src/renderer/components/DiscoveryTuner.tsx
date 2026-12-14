import { Compass, Plus, RefreshCw, Sliders, Sparkles } from 'lucide-react';
import React from 'react';
import type { DiscoverySettings } from '../../shared/types.js';
import { computeSimplexWeights, formatSimplexWeightStrings } from '../design-tokens.js';

export interface DiscoveryTunerProps {
  settings: DiscoverySettings;
  includeFiltered: boolean;
  isRefreshing: boolean;
  onUpdateSettings: (patch: Partial<DiscoverySettings>) => void;
  onToggleIncludeFiltered: (next: boolean) => void;
  onRefresh: () => void;
}

export const DiscoveryTuner: React.FC<DiscoveryTunerProps> = ({
  settings,
  includeFiltered,
  isRefreshing,
  onUpdateSettings,
  onToggleIncludeFiltered,
  onRefresh,
}) => {
  const [topicDraft, setTopicDraft] = React.useState('');

  const weights = React.useMemo(
    () =>
      computeSimplexWeights(
        settings.depthSlider,
        settings.recencySlider,
        settings.noveltySlider
      ),
    [settings.depthSlider, settings.recencySlider, settings.noveltySlider]
  );

  const formatted = React.useMemo(() => formatSimplexWeightStrings(weights), [weights]);

  const handleAddTopic = (ev: React.FormEvent) => {
    ev.preventDefault();
    const cleaned = topicDraft.trim().slice(0, 64);
    if (!cleaned) return;
    if (settings.topics.some((t) => t.toLowerCase() === cleaned.toLowerCase())) {
      setTopicDraft('');
      return;
    }
    if (settings.topics.length >= 16) return;
    onUpdateSettings({ topics: [...settings.topics, cleaned] });
    setTopicDraft('');
  };

  const handleRemoveTopic = (topic: string) => {
    onUpdateSettings({
      topics: settings.topics.filter((t) => t !== topic),
    });
  };

  return (
    <section className="tuner-panel" aria-label="自主推荐算法调谐台">
      <div className="tuner-row">
        <div className="segmented-control" role="tablist" aria-label="推荐探索模式">
          <button
            type="button"
            role="tab"
            aria-selected={settings.mode === 'topic_guided'}
            className={`segmented-btn ${settings.mode === 'topic_guided' ? 'active' : ''}`}
            onClick={() => onUpdateSettings({ mode: 'topic_guided' })}
          >
            <Sliders size={13} />
            话题定向
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={settings.mode === 'zero_topic_serendipity'}
            className={`segmented-btn ${settings.mode === 'zero_topic_serendipity' ? 'active' : ''}`}
            onClick={() => onUpdateSettings({ mode: 'zero_topic_serendipity' })}
          >
            <Compass size={13} />
            无预设破圈
          </button>
        </div>

        <button
          type="button"
          className="btn btn-compact btn-primary"
          disabled={isRefreshing}
          onClick={onRefresh}
          title="按当前单纯形权重重新拉取并评分"
        >
          <RefreshCw size={12} />
          {isRefreshing ? '计算中…' : '刷新推荐'}
        </button>
      </div>

      <div
        className="tabular"
        style={{
          fontSize: '11px',
          padding: '5px 8px',
          borderRadius: 'var(--radius-xs)',
          background: 'var(--bg-inset)',
          border: '1px solid var(--border-subtle)',
          color: 'var(--ink-secondary)',
        }}
      >
        DEPTH {formatted.depth} · RECENCY {formatted.recency} · NOVELTY {formatted.novelty}{' '}
        (Σ=1.00)
      </div>

      {settings.mode === 'topic_guided' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <div className="topic-chips">
            {settings.topics.map((topic) => (
              <span key={topic} className="topic-chip">
                {topic}
                <button
                  type="button"
                  className="topic-chip-remove"
                  aria-label={`移除话题 ${topic}`}
                  onClick={() => handleRemoveTopic(topic)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
          <form onSubmit={handleAddTopic} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <label className="tuner-label" htmlFor="discovery-topic-input">
              添加近期关注话题
            </label>
            <div style={{ display: 'flex', gap: '6px' }}>
              <input
                id="discovery-topic-input"
                type="text"
                className="search-input"
                style={{ padding: '0 8px', height: '28px' }}
                value={topicDraft}
                onChange={(e) => setTopicDraft(e.target.value)}
                placeholder="例如 eBPF, RDMA, Verifiable AI…"
                maxLength={64}
              />
              <button type="submit" className="btn btn-compact" aria-label="确认添加关注话题">
                <Plus size={12} />
              </button>
            </div>
          </form>
        </div>
      )}

      <div>
        <div className="tuner-row">
          <label className="tuner-label" htmlFor="slider-depth">
            学术深度 Depth
          </label>
          <span className="tuner-readout">
            {settings.depthSlider}% → w={formatted.depth}
          </span>
        </div>
        <input
          id="slider-depth"
          type="range"
          className="tuner-slider"
          min={0}
          max={100}
          value={settings.depthSlider}
          onChange={(e) => onUpdateSettings({ depthSlider: Number(e.target.value) })}
        />
      </div>

      <div>
        <div className="tuner-row">
          <label className="tuner-label" htmlFor="slider-recency">
            前沿时效 Recency
          </label>
          <span className="tuner-readout">
            {settings.recencySlider}% → w={formatted.recency}
          </span>
        </div>
        <input
          id="slider-recency"
          type="range"
          className="tuner-slider"
          min={0}
          max={100}
          value={settings.recencySlider}
          onChange={(e) => onUpdateSettings({ recencySlider: Number(e.target.value) })}
        />
      </div>

      <div>
        <div className="tuner-row">
          <label className="tuner-label" htmlFor="slider-novelty">
            跨界破圈 Novelty
          </label>
          <span className="tuner-readout">
            {settings.noveltySlider}% → w={formatted.novelty}
          </span>
        </div>
        <input
          id="slider-novelty"
          type="range"
          className="tuner-slider"
          min={0}
          max={100}
          value={settings.noveltySlider}
          onChange={(e) => onUpdateSettings({ noveltySlider: Number(e.target.value) })}
        />
      </div>

      <div className="tuner-row" style={{ fontSize: '11.5px', color: 'var(--ink-secondary)' }}>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={settings.runDshFilter}
            onChange={(e) => onUpdateSettings({ runDshFilter: e.target.checked })}
          />
          <Sparkles size={12} />
          DSH 降噪过滤
        </label>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={includeFiltered}
            onChange={(e) => onToggleIncludeFiltered(e.target.checked)}
          />
          审阅已过滤项
        </label>
      </div>
    </section>
  );
};
