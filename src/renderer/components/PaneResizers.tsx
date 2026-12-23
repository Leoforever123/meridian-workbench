import React from 'react';
import type { WorkbenchSettings } from '../../shared/types.js';
import type { Strings } from '../i18n/index.js';

const panes = {
  rail: { key: 'sidebarWidth', min: 176, max: 340, label: 'resizeRail' },
  list: { key: 'streamWidth', min: 260, max: 620, label: 'resizeList' },
  aside: { key: 'assistantWidth', min: 280, max: 540, label: 'resizeAside' },
} as const;
type Pane = keyof typeof panes;
type Save = (patch: Partial<WorkbenchSettings>) => Promise<boolean>;
const clamp = (n: number, min: number, max: number) => Math.round(Math.max(min, Math.min(max, n)));

export function paneWidths(width: number, settings: WorkbenchSettings, docked: boolean) {
  const sizes = {
    rail: settings.sidebarCollapsed
      ? 0
      : (settings.sidebarWidth ??
        (docked ? clamp(width * 0.15, 200, 256) : clamp(width * 0.16, 204, 264))),
    list:
      settings.streamWidth ??
      (docked ? clamp(width * 0.25, 328, 460) : clamp(width * 0.28, 338, 500)),
    aside: docked ? (settings.assistantWidth ?? clamp(width * 0.22, 304, 390)) : 0,
  };
  let excess = sizes.rail + sizes.list + sizes.aside + 320 - width;
  for (const pane of ['list', 'aside', 'rail'] as const) {
    if (excess <= 0 || !sizes[pane]) continue;
    const shrink = Math.min(excess, sizes[pane] - panes[pane].min);
    sizes[pane] -= shrink;
    excess -= shrink;
  }
  return sizes;
}

export function usePaneResizers(
  settings: WorkbenchSettings,
  docked: boolean,
  enabled: boolean,
  t: Strings
) {
  const [width, setWidth] = React.useState(window.innerWidth);
  const [preview, setPreview] = React.useState<Partial<WorkbenchSettings>>({});
  const [dragging, setDragging] = React.useState<Pane | null>(null);
  const drag = React.useRef<{
    id: number;
    target: HTMLDivElement;
    start: number;
    sizes: ReturnType<typeof paneWidths>;
    ceiling: number;
    frame?: number;
  } | null>(null);
  const cancelDrag = React.useCallback(() => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    if (d.frame !== undefined) window.cancelAnimationFrame(d.frame);
    if (d.target.hasPointerCapture?.(d.id)) d.target.releasePointerCapture(d.id);
    setPreview({});
    setDragging(null);
  }, []);
  React.useEffect(() => {
    const resize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  React.useLayoutEffect(() => {
    if (
      !enabled ||
      (dragging === 'aside' && !docked) ||
      (dragging === 'rail' && settings.sidebarCollapsed)
    ) {
      cancelDrag();
    }
  }, [enabled, docked, settings.sidebarCollapsed, dragging, cancelDrag]);
  React.useLayoutEffect(() => {
    if (!dragging) return;
    const onVisibilityChange = () => {
      if (document.hidden || document.visibilityState === 'hidden') cancelDrag();
    };
    document.body.classList.add('is-resizing');
    window.addEventListener('blur', cancelDrag);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('blur', cancelDrag);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.body.classList.remove('is-resizing');
      cancelDrag();
    };
  }, [dragging, cancelDrag]);

  const sizes = paneWidths(width, { ...settings, ...preview }, docked);
  const space = width - 320 - sizes.rail - sizes.list - sizes.aside;
  const style = enabled
    ? ({
        '--rail': sizes.rail + 'px',
        '--list': sizes.list + 'px',
        '--aside': sizes.aside + 'px',
      } as React.CSSProperties)
    : undefined;

  function splitter(pane: Pane, save: Save) {
    if (!enabled || !sizes[pane]) return null;
    const { min, max, key, label } = panes[pane];
    const current = sizes[pane];
    const ceiling =
      dragging === pane && drag.current ? drag.current.ceiling : Math.min(max, current + space);
    const bounded = (n: number) => clamp(n, min, ceiling);
    const direction = pane === 'aside' ? -1 : 1;
    const offset =
      pane === 'aside' ? width - current : sizes.rail + (pane === 'list' ? current : 0);
    const commit = (value: number | null) => {
      const patch = { [key]: value };
      setPreview(patch);
      void save(patch).finally(() => setPreview((p) => (p === patch ? {} : p)));
    };
    const dragValue = (d: NonNullable<typeof drag.current>, x: number) =>
      clamp(d.sizes[pane] + direction * (x - d.start), min, d.ceiling);
    const finish = (e: React.PointerEvent<HTMLDivElement>, cancel = false) => {
      const d = drag.current;
      if (!d || d.id !== e.pointerId || d.target !== e.currentTarget) return;
      cancelDrag();
      if (cancel) return;
      const value = dragValue(d, e.clientX);
      if (value !== d.sizes[pane]) commit(value);
    };
    return (
      <div
        key={pane}
        role="separator"
        aria-orientation="vertical"
        aria-label={t[label]}
        aria-valuemin={min}
        aria-valuemax={ceiling}
        aria-valuenow={current}
        tabIndex={0}
        className="pane-resizer"
        data-testid={'resizer-' + pane}
        data-resizing={dragging === pane}
        style={{ left: offset - 3 }}
        onPointerDown={(e) => {
          if (e.button !== 0 || drag.current) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = {
            id: e.pointerId,
            target: e.currentTarget,
            start: e.clientX,
            sizes,
            ceiling,
          };
          setDragging(pane);
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (!d || d.id !== e.pointerId || d.target !== e.currentTarget) return;
          if (d.frame !== undefined) window.cancelAnimationFrame(d.frame);
          const value = dragValue(d, e.clientX);
          d.frame = window.requestAnimationFrame(() => {
            if (drag.current !== d) return;
            setPreview({
              sidebarWidth: d.sizes.rail,
              streamWidth: d.sizes.list,
              assistantWidth: d.sizes.aside,
              [key]: value,
            });
          });
        }}
        onPointerUp={(e) => finish(e)}
        onPointerCancel={(e) => finish(e, true)}
        onLostPointerCapture={(e) => finish(e, true)}
        onDoubleClick={() => commit(null)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || drag.current) return;
          if (e.key === 'Enter' || e.key === 'Home') commit(null);
          else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            commit(
              bounded(
                current + direction * (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 48 : 16)
              )
            );
          } else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      />
    );
  }
  return { style, dragging, splitter, preview, width };
}
