import fs from 'node:fs';
import { createHash } from 'node:crypto';
const css = fs.readFileSync('../src/renderer/styles/tokens.css', 'utf8');
const themes = {};
const names = {
  canvas: 'bg-canvas',
  surface: 'bg-surface-1',
  panel: 'bg-surface-2',
  inset: 'bg-inset',
  line: 'border-strong',
  control: 'border-control',
  ink: 'ink-primary',
  sub: 'ink-secondary',
  meta: 'ink-tertiary',
  signal: 'accent-signal',
  accent: 'accent-signal-text',
  soft: 'accent-signal-soft',
  on: 'accent-on-solid',
  good: 'semantic-verified',
  danger: 'semantic-danger',
  caution: 'semantic-caution',
  info: 'semantic-info',
};
for (const theme of ['dark', 'paper', 'matcha']) {
  const block = css.split("[data-theme='" + theme + "'] {")[1].split('}')[0];
  themes[theme] = Object.fromEntries(
    Object.entries(names).map(([k, v]) => [k, block.split('--' + v + ': ')[1].split(';')[0]]),
  );
}
fs.writeFileSync(
  'src/theme/tokens.ts',
  '// Generated from desktop tokens.css\nexport const themes = ' +
    JSON.stringify(themes, null, 2) +
    ';\n',
);
const encode = (f) => fs.readFileSync(f).toString('base64');
const math = fs
  .readFileSync('node_modules/katex/dist/katex.min.css', 'utf8')
  .replace(
    /url\((fonts\/[^)]+\.woff2)\)[^;}]+/g,
    (_, f) =>
      'url(data:font/woff2;base64,' + encode('node_modules/katex/dist/' + f) + ') format("woff2")',
  );
const font =
  '@font-face{font-family:Newsreader;src:url(data:font/woff2;base64,' +
  encode('node_modules/@fontsource-variable/newsreader/files/newsreader-latin-wght-normal.woff2') +
  ')}';
// Deterministic two-column fixture. Extracted pages and PDF are built from the same text.
const topics = [
  'Abstract',
  'Prior work',
  'Workload',
  'Isolation',
  'Scheduling',
  'Tail latency',
  'Throughput',
  'Power',
  'Memory',
  'Contention',
  'Fairness',
  'Sensitivity',
  'Limitations',
  'Conclusions',
];
const pages = topics.map((title, i) => ({
  page: i + 1,
  text:
    title +
    '. ' +
    [
      'Interactive workloads compete with background compilation for CPU time. We model this trade-off with a trace of wake-up delays.',
      'A short median delay can coexist with visible frame drops. For that reason we also inspect the slowest requests.',
      'Our example contains one foreground renderer, one audio thread and four concurrent build jobs.',
      'Keeping a core idle can improve responsiveness, but wastes capacity when the foreground task sleeps.',
      'A burst budget gives a recently awakened foreground task a short head start. The budget decays as the task consumes CPU time.',
      'In the illustrative trace, the 99th percentile falls from 24 ms to 16 ms. The median remains at 4 ms. This is a worked example, not a hardware benchmark.',
      'The background compiler finishes later as the foreground budget grows. We report completion time alongside latency.',
      'Frequent migrations may prevent deep sleep. Energy per completed frame matters more than peak power.',
      'Shared cache evictions can still stall the renderer even if a core is available immediately.',
      'We vary background load one job at a time to separate contention from clock changes.',
      'The longest wait of a background job limits how long a foreground burst may run.',
      'Changing the budget by one millisecond changes both the tail and the number of migrations.',
      'A synthetic trace cannot establish an improvement on an actual workstation. Thermal limits and I/O remain uncontrolled.',
      'Track foreground delay and background throughput together. Repeat the measurement with the same inputs before adopting a policy.',
    ][i],
}));
const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Count 14 /Kids [' + pages.map((_, i) => 4 + 2 * i + ' 0 R').join(' ') + '] >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>',
];
for (const { page, text } of pages) {
  const label = (x, y, s, t) => 'BT /F1 ' + s + ' Tf ' + x + ' ' + y + ' Td (' + t + ') Tj ET\n';
  let stream =
    label(
      40,
      745,
      11,
      'MERIDIAN     /     SYSTEMS NOTES                                   OFFLINE EDITION     /     ' +
        page,
    ) +
    label(40, 683, 24, topics[page - 1]) +
    '40 725 m 570 725 l S\n';
  const lines = text.match(/.{1,39}(?:\s|$)/g);
  lines.forEach((l, i) => {
    const n = Math.ceil(lines.length / 2);
    stream += label(i < n ? 40 : 315, 622 - (i % n) * 21, 13, l);
  });
  stream += label(40, 60, 11, 'Teaching sample   /   simulated trace');
  objects.push(
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' +
      (objects.length + 2) +
      ' 0 R >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream',
  );
}
let pdf = '%PDF-1.4\n',
  xref = 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
objects.forEach((o, i) => {
  xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
  pdf += i + 1 + ' 0 obj\n' + o + '\nendobj\n';
});
pdf +=
  xref +
  'trailer\n<< /Root 1 0 R /Size ' +
  (objects.length + 1) +
  ' >>\nstartxref\n' +
  pdf.length +
  '\n%%EOF\n';
const hash = createHash('sha256').update(pdf).digest('hex');
fs.writeFileSync(
  'src/theme/bundled.ts',
  'export const bundled=' + JSON.stringify({ math: font + math, pdf, hash, pages }) + ';\n',
);
