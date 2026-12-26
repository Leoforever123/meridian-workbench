import { View } from 'react-native';
import { Switch, TouchableRipple } from 'react-native-paper';
import { store } from '../runtime';
import { themes } from '../theme/tokens';
import { GlyphIcon, type Glyph } from './icons';
import { T, Row, Medallion, useUI, ScalePressable, styles } from './ui';
import React from 'react';

export function Choice({
  title,
  icon,
  options,
  current,
  select,
  compact = false,
}: {
  title: string;
  icon: Glyph;
  compact?: boolean;
  options: string[];
  current: number;
  select: (index: number) => void;
}) {
  const { c } = useUI();
  return (
    <View style={{ gap: 6, paddingVertical: 8, paddingHorizontal: 6 }}>
      <Row style={{ gap: 12 }}>
        <Medallion icon={icon} />
        <T flex bold>
          {title}
        </T>
      </Row>
      <Row style={{ gap: 4, flexWrap: 'wrap' }}>
        {options.map((label, i) => (
          <TouchableRipple
            key={label}
            borderless
            accessibilityRole="radio"
            accessibilityLabel={label}
            accessibilityState={{ checked: current === i }}
            onPress={() => select(i)}
            style={{ flexGrow: 1, minWidth: 48, maxWidth: '100%', borderRadius: 999 }}
          >
            <View style={{ minHeight: 48, justifyContent: 'center' }}>
              <View
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: compact ? 2 : 5,
                  paddingHorizontal: compact ? 4 : 8,
                  paddingVertical: 8,
                  borderRadius: 999,
                  backgroundColor: current === i ? c.primary : c.surfaceContainerHighest,
                }}
              >
                {current === i && (
                  <GlyphIcon name="check" color={c.onPrimary} size={compact ? 14 : 17} />
                )}
                <T
                  shrink
                  center
                  bold={current === i}
                  size={compact ? 12 : 13}
                  color={current === i ? c.onPrimary : c.sub}
                >
                  {label}
                </T>
              </View>
            </View>
          </TouchableRipple>
        ))}
      </Row>
    </View>
  );
}
export function Typography({ hideTextScaleChoice = false }: { hideTextScaleChoice?: boolean } = {}) {
  const { c, theme, scale, tr, pref, triggerReveal } = useUI();
  const scales = [0.9, 1, 1.15, 1.3, 1.5];
  const pressOriginRef = React.useRef<{ x: number; y: number } | undefined>(undefined);
  const serif = store.pref('serif', true);
  const labels = [tr('曜黑', 'Dark'), tr('暖纸', 'Paper'), tr('抹茶', 'Matcha')];
  return (
    <>
      <Row style={{ gap: 8, paddingVertical: 12 }}>
        {(['dark', 'paper', 'matcha'] as const).map((key, i) => {
          const palette = themes[key],
            active = theme === key;
          return (
            <ScalePressable
              key={key}
              accessibilityRole="radio"
              accessibilityState={{ checked: active }}
              accessibilityLabel={labels[i]}
              style={{ flex: 1, gap: 6 }}
              onPressIn={(event) => {
                pressOriginRef.current = { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY };
              }}
              onPress={() => {
                const origin = pressOriginRef.current;
                pressOriginRef.current = undefined;
                if (theme !== key && origin)
                  triggerReveal(origin.x, origin.y, c.canvas);
                pref('theme', key);
              }}
            >
              <View
                style={{
                  padding: 3,
                  borderRadius: 18,
                  backgroundColor: active ? c.primary : c.surfaceContainerHighest,
                }}
              >
                <View
                  style={{
                    borderRadius: 15,
                    padding: 7,
                    gap: 6,
                    backgroundColor: palette.background,
                  }}
                >
                  <Row style={{ justifyContent: 'space-between', height: 20 }}>
                    <View
                      style={{
                        width: 18,
                        height: 18,
                        borderRadius: 7,
                        backgroundColor: palette.primary,
                      }}
                    />
                    {active && <GlyphIcon name="check-circle" color={palette.primary} size={20} />}
                  </Row>
                  <View
                    style={{
                      padding: 7,
                      borderRadius: 10,
                      gap: 5,
                      backgroundColor: palette.surfaceContainerHigh,
                    }}
                  >
                    <View
                      style={{
                        height: 4,
                        width: '86%',
                        borderRadius: 4,
                        backgroundColor: palette.onSurface,
                      }}
                    />
                    <View
                      style={{
                        height: 3,
                        width: '55%',
                        borderRadius: 4,
                        backgroundColor: palette.onSurfaceVariant,
                      }}
                    />
                  </View>
                </View>
              </View>
              <T bold={active} center size={13} color={active ? c.primary : c.sub}>
                {labels[i]}
              </T>
            </ScalePressable>
          );
        })}
      </Row>
      {!hideTextScaleChoice && <Choice
        title={tr('字体大小', 'Text scale')}
        compact
        icon="format-size"
        options={scales.map((n) => Math.round(n * 100) + '%')}
        current={scales.indexOf(scale)}
        select={(i) => pref('scale', scales[i])}
      />}
      <Row style={{ gap: 12, minHeight: 64, paddingHorizontal: 6 }}>
        <Medallion icon="format-font" />
        <View style={styles.fill}>
          <T bold>{tr('衬线阅读字体', 'Serif reading font')}</T>
          <T serif={serif} color={c.meta} size={13}>
            Meridian · {tr('阅读示例', 'Sample text')}
          </T>
        </View>
        <Switch
          accessibilityLabel={tr('衬线阅读字体', 'Serif reading font')}
          value={serif}
          onValueChange={(v) => pref('serif', v)}
        />
      </Row>
      <Row style={{ gap: 12, minHeight: 64, paddingHorizontal: 6 }}>
        <Medallion icon="image-outline" />
        <View style={styles.fill}>
          <T bold>{tr('自动加载外部图片', 'Auto-load external images')}</T>
          <T color={c.meta} size={13}>
            {tr('关闭后，正文插图显示为链接', 'When off, article images appear as links.')}
          </T>
        </View>
        <Switch
          accessibilityLabel={tr('自动加载外部图片', 'Auto-load external images')}
          value={store.pref('allowRemoteImages', true)}
          onValueChange={(v) => pref('allowRemoteImages', v)}
        />
      </Row>
    </>
  );
}
