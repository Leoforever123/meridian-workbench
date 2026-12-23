import React from 'react';

export function Segments<T extends string>({
  label,
  options,
  current,
  change,
  disabled,
}: {
  label: string;
  options: readonly { id: T; label: string; testId?: string }[];
  current: T;
  change: (id: T) => void;
  disabled?: boolean;
}) {
  const group = React.useRef<HTMLDivElement>(null);
  // A scripted click or a restored tab can change selection without moving focus.
  React.useLayoutEffect(() => {
    const tabs = group.current;
    if (tabs?.contains(document.activeElement))
      tabs.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  }, [current]);
  return (
    <div ref={group} className="segments" role="tablist" aria-label={label}>
      {options.map(({ id, label, testId }, i) => (
        <button
          key={id}
          disabled={disabled}
          data-testid={testId ?? id}
          role="tab"
          aria-selected={current === id}
          tabIndex={current === id ? 0 : -1}
          onClick={() => change(id)}
          onKeyDown={(e) => {
            const n = options.length;
            const next = (
              {
                ArrowLeft: (i + n - 1) % n,
                ArrowRight: (i + 1) % n,
                Home: 0,
                End: n - 1,
              } as Record<string, number>
            )[e.key];
            if (next === undefined) return;
            e.preventDefault();
            change(options[next].id);
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
