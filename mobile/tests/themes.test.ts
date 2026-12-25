import assert from 'node:assert/strict';
import test from 'node:test';
import { themes } from '../src/theme/tokens';

function luminance(hex: string) {
  const [r, g, b] = hex
    .slice(1)
    .match(/../g)!
    .map((v) => {
      const n = parseInt(v, 16) / 255;
      return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrastAtLeast(fg: string, bg: string, minimum = 4.5) {
  const a = luminance(fg),
    b = luminance(bg);
  const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  assert.ok(contrast >= minimum, fg + ' on ' + bg + ' = ' + contrast);
}
for (const [name, c] of Object.entries(themes)) {
  test(name + ' uses distinct tonal elevations and AA text on each', () => {
    const levels = [
      c.surfaceContainerLowest,
      c.surfaceContainerLow,
      c.surfaceContainer,
      c.surfaceContainerHigh,
      c.surfaceContainerHighest,
    ];
    for (let i = 1; i < levels.length; i++)
      assert.ok(
        name === 'dark'
          ? luminance(levels[i]) > luminance(levels[i - 1])
          : luminance(levels[i]) < luminance(levels[i - 1]),
      );
    for (const surface of [c.background, ...levels])
      for (const text of [c.onSurface, c.onSurfaceVariant, c.meta, c.primary])
        contrastAtLeast(text, surface);
    // Highlight badges and the Discover action share the same tinted parent.
    contrastAtLeast(c.primary, c.secondaryContainer, 3);
    contrastAtLeast(c.outline, c.secondaryContainer, 3);
    contrastAtLeast(c.primary, c.surfaceContainerHighest, 3);
    contrastAtLeast(c.onPrimary, c.primary);
    contrastAtLeast(c.onPrimaryContainer, c.primaryContainer);
    contrastAtLeast(c.onSecondaryContainer, c.secondaryContainer);
    contrastAtLeast(c.onTertiaryContainer, c.tertiaryContainer);
    contrastAtLeast(c.good, c.successContainer);
    for (const { fg, bg } of c.media) contrastAtLeast(fg, bg);
  });
}
