import { argbFromHex, hexFromArgb, Hct, TonalPalette } from '@material/material-color-utilities';

// Pin the brand primaries. Generate their companion roles from perceptual HCT tones.
function scheme(primary: string, dark = false) {
  const seed = Hct.fromInt(argbFromHex(primary));
  const palette = (hue: number, chroma: number) => {
    const tones = TonalPalette.fromHueAndChroma(hue, chroma);
    return (light: number, night: number) => hexFromArgb(tones.tone(dark ? night : light));
  };
  const brand = palette(seed.hue, seed.chroma);
  const secondary = palette(seed.hue, 22);
  const tertiary = palette(seed.hue + 60, 30);
  const neutral = palette(dark ? 260 : seed.hue + (seed.hue < 90 ? 24 : 0), dark ? 5 : 9);
  const variant = palette(seed.hue, 10);
  const background = neutral(99, 5);
  const surfaceContainerLowest = neutral(100, 3);
  const surfaceContainerLow = neutral(96, 11);
  const surfaceContainer = neutral(93, 14);
  const surfaceContainerHigh = neutral(90, 17);
  const surfaceContainerHighest = neutral(87, 20);
  const onSurface = neutral(11, 95);
  const onSurfaceVariant = variant(30, 82);
  const onPrimary = brand(100, 8);
  const primaryContainer = brand(90, 30);
  const secondaryContainer = secondary(89, 27);
  const outlineVariant = variant(79, 38);
  return {
    background,
    surface: background,
    surfaceContainerLowest,
    surfaceContainerLow,
    surfaceContainer,
    surfaceContainerHigh,
    surfaceContainerHighest,
    primary,
    onPrimary,
    primaryContainer,
    onPrimaryContainer: brand(18, 93),
    secondary: secondary(35, 80),
    secondaryContainer,
    onSecondaryContainer: secondary(17, 93),
    tertiaryContainer: tertiary(90, 30),
    onTertiaryContainer: tertiary(18, 93),
    onSurface,
    onSurfaceVariant,
    inverseSurface: dark ? '#EAE0DC' : '#322F2E',
    inverseOnSurface: dark ? '#322F2E' : '#F5EEEB',
    inversePrimary: dark ? '#943A14' : '#FFB59A',
    outlineVariant,
    outline: variant(45, 62),
    error: palette(25, 65)(34, 80),
    // Existing renderer and offline reader use these semantic aliases.
    canvas: background,
    panel: surfaceContainerHigh,
    inset: surfaceContainer,
    line: outlineVariant,
    control: variant(43, 68),
    ink: onSurface,
    sub: onSurfaceVariant,
    meta: variant(33, 78),
    signal: primary,
    accent: primary,
    soft: primaryContainer,
    on: onPrimary,
    good: palette(170, 42)(31, 82),
    successContainer: palette(170, 33)(91, 23),
    danger: palette(25, 65)(32, 80),
    caution: palette(77, 50)(32, 82),
    info: palette(262, 48)(32, 82),
    media: [26, 310, 272, 173].map((hue) => {
      const color = palette(hue, 46);
      return { bg: color(91, 26), fg: color(28, 87) };
    }),
  };
}
export const themes = {
  dark: scheme('#e58656', true),
  paper: scheme('#943a14'),
  matcha: scheme('#315c2a'),
};
