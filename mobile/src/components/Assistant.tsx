import React, { useState, useRef } from 'react';
import { View, ScrollView } from 'react-native';
import { cached, type Scope, contextKey, quickPrompts, type Item } from '../model';
import { ChevronDown } from './icons';
import { exampleText, selectedLabel, tagLabel } from '../i18n';
import { store, generate, evidence, type Result } from '../runtime';
import { Btn, Field, T, Row, useUI, styles, Panel, Line } from './ui';

type Turn = Result & {
  suppliedPageNumbers?: number[];
  question: string;
  scope: Scope;
  language: string;
};
export function Assistant({
  initial,
  inline = false,
  onPage,
  onComposerHeight,
  onHeaderHeight,
  onEditingChange,
}: {
  initial: Scope;
  inline?: boolean;
  onPage?: (page: number, scope: Scope, suppliedPageNumbers: number[]) => void;
  onComposerHeight?: (height: number) => void;
  onHeaderHeight?: (height: number) => void;
  onEditingChange?: (editing: boolean) => void;
}) {
  const { c, tr, cite, expand, language, bump, run, reduce } = useUI();
  const [ctx, select] = useState(initial);
  const [loading, set] = useState('');
  const key = contextKey(ctx);
  const live = useRef(new Map<string, { draft: string; turns: Turn[] }>());
  function read(k: string) {
    const memory = live.current.get(k);
    if (memory) return memory;
    const row = store.db.getFirstSync<{ data: string }>('SELECT data FROM conversations WHERE id=?', k);
    const value: { draft: string; turns: Turn[] } = row
      ? JSON.parse(row.data)
      : { draft: '', turns: [] };
    for (const turn of value.turns) turn.tag = cached(turn.tag);
    return value;
  }
  const { draft, turns } = read(key);
  const [, update] = React.useReducer((x) => x + 1, 0);
  function save(k: string, text: string, entries: Turn[]) {
    store.db.runSync(
      'INSERT OR REPLACE INTO conversations VALUES(?,?,?)',
      k,
      Date.now(),
      JSON.stringify({ draft: text, turns: entries }),
    );
    live.current.set(k, { draft: text, turns: entries });
    update();
  }
  const history = useRef<React.ElementRef<typeof ScrollView>>(null);
  function send(question: string) {
    if (loading || !question.trim()) return;
    const frozen = { ...ctx, ids: [...ctx.ids] },
      source = evidence(frozen);
    const first = store.get(ctx.ids[0]);
    const suppliedPageNumbers =
      ctx.page &&
      ctx.hash &&
      ctx.hash === first?.pdfSha256 &&
      first.pages?.some((p) => p.page === ctx.page && p.text.trim())
        ? [ctx.page]
        : [];
    const scope = ctx.page
      ? '第 ' +
        ctx.page +
        ' 页' +
        (first?.pages?.find((p) => p.page === ctx.page)?.text ? '' : ' · 无提取文本')
      : ctx.anchor
        ? '选段'
        : ctx.ids.length > 1
          ? ctx.ids.length + ' 项节选'
          : first?.contentMd
            ? '正文节选'
            : '仅摘要';
    set(key);
    save(key, question, turns);
    void run(
      async () => {
        const answer = await generate(
          'ask',
          source,
          scope,
          [ctx.label, ctx.partId, question].filter(Boolean).join(' '),
          language,
        );
        const latest = read(key);
        save(key, latest.draft === question ? '' : latest.draft, [
          ...latest.turns,
          { ...answer, scope: frozen, question, language, suppliedPageNumbers },
        ]);
        bump();
      },
      tr('思考中…', 'Thinking…'),
    ).finally(() => set(''));
  }
  const item = ctx.ids.length ? store.get(ctx.ids[0]) : undefined;
  const quick = quickPrompts(ctx, item, tr);
  const [menu, toggle] = useState(false);
  return (
    <View style={[styles.fill, styles.pad]}>
      <View onLayout={(e) => onHeaderHeight?.(e.nativeEvent.layout.height)}>
        <Row style={{ flexWrap: 'wrap' }}>
          <Btn
            trailing={ChevronDown}
            label={tr('追问 · ', 'Ask · ') + ctx.label}
            action={() => toggle(!menu)}
          />
          {ctx.timestampSec !== undefined && (
            <Btn
              label={tr('移除时间', 'Clear time')}
              action={() =>
                select({ ...ctx, timestampSec: undefined, label: tr('本视频', 'This video') })
              }
            />
          )}
        </Row>
        {menu && (
          <Row>
            {[
              initial,
              {
                ids: initial.ids,
                label:
                  initial.ids.length === 1
                    ? item?.medium === 'video'
                      ? tr('本视频', 'This video')
                      : item?.medium === 'audio'
                        ? tr('本集', 'This episode')
                        : tr('本文', 'This item')
                    : selectedLabel(initial.ids.length, tr),
              },
              {
                ids: store
                  .all<Item>('items')
                  .slice(0, 50)
                  .map((i) => i.id),
                label: tr('最近 50 项', 'Latest 50'),
              },
            ].map((s, n) => (
              <Btn
                key={n}
                grow
                label={s.label}
                action={() => {
                  select(s);
                  toggle(false);
                }}
              />
            ))}
          </Row>
        )}
      </View>
      <ScrollView
        ref={history}
        keyboardShouldPersistTaps="handled"
        style={styles.fill}
        onContentSizeChange={() => history.current?.scrollToEnd({ animated: !reduce })}
      >
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingVertical: 6 }}>
          {quick.map((prompt) => (
            <Btn
              key={prompt}
              compact
              bordered
              label={prompt}
              disabled={!!loading}
              action={() => send(prompt)}
            />
          ))}
        </View>
        {turns.map((v, n) => (
          <View key={n} style={{ gap: 8, paddingVertical: 12 }}>
            <T bold>{v.question}</T>
            <T>{v.text}</T>
            <T size={12} mono color={c.meta}>
              {tagLabel(v.tag, tr)}
            </T>
            {[...new Set(v.text.match(/\[\d+\]/g))].map((label) => {
              const id = v.scope.ids[Number(label.slice(1, -1)) - 1];
              const cited = id && store.get(id);
              return (
                id && (
                  <Btn
                    key={label}
                    label={
                      label +
                      ' ' +
                      (cited ? exampleText(cited, cited.title, tr) : tr('来源已移除', 'Source removed'))
                    }
                    action={() =>
                      cite(id, ctx, (scope) => <Assistant initial={scope} onPage={onPage} />)
                    }
                  />
                )
              );
            })}
            {onPage &&
              v.scope.page &&
              v.suppliedPageNumbers?.includes(v.scope.page) &&
              v.scope.hash === store.get(v.scope.ids[0])?.pdfSha256 && (
                <View style={{ alignSelf: 'flex-start' }}>
                  <Btn
                    compact
                    bordered
                    label={'[p. ' + v.scope.page + ']'}
                    action={() => onPage(v.scope.page!, v.scope, v.suppliedPageNumbers!)}
                  />
                </View>
              )}
          </View>
        ))}
        {loading === key && <T color={c.meta}>{tr('思考中…', 'Thinking…')}</T>}
      </ScrollView>
      <View
        onLayout={(e) => onComposerHeight?.(e.nativeEvent.layout.height)}
        style={[styles.row, { paddingVertical: 6, gap: 8 }]}
      >
        <Field
          style={{ flex: 1, maxHeight: 110 }}
          multiline
          placeholder={tr('问助手', 'Ask assistant')}
          value={draft}
          onFocus={() => {
            if (!inline) expand(true);
            onEditingChange?.(true);
          }}
          onBlur={() => onEditingChange?.(false)}
          onChangeText={(v) => save(key, v, turns)}
          maxLength={3600}
        />
        <Btn
          label={tr('发送', 'Send')}
          solid
          disabled={!!loading || !draft.trim()}
          action={() => send(draft)}
        />
      </View>
    </View>
  );
}
export function Appearance() {
  const { theme, pref, scale, tr } = useUI();
  return (
    <Panel title={tr('阅读外观', 'Reading appearance')}>
      <Row>
        {(['dark', 'paper', 'matcha'] as const).map((v, n) => (
          <Btn
            key={v}
            active={theme === v}
            grow
            label={[tr('曜黑', 'Dark'), tr('纸张', 'Paper'), tr('抹茶', 'Matcha')][n]}
            action={() => pref('theme', v)}
          />
        ))}
      </Row>
      <Row>
        {[0.9, 1, 1.15, 1.3, 1.5].map((n) => (
          <Btn
            key={n}
            grow
            active={scale === n}
            label={Math.round(100 * n) + '%'}
            action={() => pref('scale', n)}
          />
        ))}
      </Row>
      <Line
        label={tr('正文衬线', 'Serif body text')}
        value={store.pref('serif', true) ? tr('开', 'On') : tr('关', 'Off')}
        action={() => pref('serif', !store.pref('serif', true))}
      />
    </Panel>
  );
}
