import type { Provenance, Mode } from './model';

export type Tr = (zh: string, en: string) => string;
export const translator =
  (locale: string): Tr =>
  (zh, en) =>
    locale === 'zh-CN' ? zh : en;

// The original view and mode keys are also stored in preferences and anchors.
// Translate them at the display boundary so changing language preserves state.
export const views = ['今天', '全部', '视频', '论文', '图文', '音频'];
const viewNames: Record<string, string> = {
  今天: 'Today',
  全部: 'All',
  视频: 'Videos',
  论文: 'Papers',
  图文: 'Articles',
  音频: 'Audio',
  未读: 'Unread',
  仅看星标: 'Starred only',
  已星标: 'Starred',
};
export const viewLabel = (key: string, tr: Tr) => tr(key, viewNames[key] ?? key);
export const modeLabel = (mode: Mode, tr: Tr) =>
  tr(mode, { 原文: 'Original', 双语对照: 'Bilingual', 译文: 'Translated' }[mode]);
export const nextArticleLabels = (tr: Tr) => ({
  title: tr('下一篇', 'Next up'),
  hint: tr('上拉或点按继续阅读', 'Pull up or tap to read next'),
  release: tr('松手阅读下一篇', 'Release to read next'),
});
export const itemCount = (n: number, tr: Tr) => tr(n + ' 项', n === 1 ? '1 item' : n + ' items');
export const selectedLabel = (n: number, tr: Tr) => tr('所选 ' + n + ' 项', n + ' selected');
export function shortDate(value: string, locale: string) {
  const d = new Date(value);
  if (!Number.isFinite(+d)) return '—';
  return locale === 'zh-CN'
    ? [d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
    : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// These strings originate in the sync client, SQLite records and legacy tag
// fields. Never run user content, source titles or AI answers through this map.
const messages: Record<string, string> = {
  尚未刷新: 'Not refreshed yet',
  待同步: 'Pending sync',
  未配对: 'Not paired',
  '离线或源不可用 · 浏览缓存': 'Offline or unavailable · Viewing cache',
  '桌面休眠或网络不可用 · 待重连': 'Desktop asleep or offline · Reconnecting',
  桌面待重连: 'Reconnecting to desktop',
  来源已移除: 'Source removed',
  源暂不可用: 'Feed temporarily unavailable',
  '请输入局域网、USB 或 Tailscale 邀请': 'Enter a LAN, USB or Tailscale invitation',
  '设备已撤销，请重新配对': 'Device revoked. Pair again.',
  '无法验证请求，请检查邀请和设备时间':
    'Could not verify request. Check the invitation and device clock.',
  '二维码过期，请重新生成': 'Invitation expired. Generate a new code.',
  '请求过多，稍后重试': 'Too many requests. Try again later.',
  'PDF 版本已更新': 'PDF version updated',
  响应无效: 'Invalid response',
  无法验证桌面身份: 'Could not verify the desktop identity',
  桌面拒绝配对: 'Pairing declined on desktop',
  操作需要处理: 'Action required',
  桌面请求失败: 'Desktop request failed',
  '版本不兼容，请更新桌面': 'Incompatible version. Update the desktop app.',
  回执缺失: 'Missing sync receipt',
  '公开源仅支持 HTTPS 域名': 'Public feeds require an HTTPS domain',
  '不支持此 XML': 'Unsupported XML',
  未发现可读取的公开条目: 'No readable public items found',
  源不可用: 'Feed unavailable',
  媒体不可用: 'Media unavailable',
  媒体重定向次数过多: 'Too many media redirects',
  源过大: 'Feed too large',
  '没有发现 RSS': 'No RSS feed found',
  请先连接桌面: 'Connect your desktop first',
  '没有 PDF 地址，请打开原网页': 'No PDF link. Open the original page.',
  'PDF 无法下载': 'Could not download PDF',
  'PDF 无效': 'Invalid PDF',
  'PDF 版本已变更': 'PDF version changed',
  'PDF 版本已更改或缺少指纹': 'PDF version changed or fingerprint missing',
  本次回答没有提供该页: 'This page was not supplied for this answer',
  直连请求失败: 'Direct request failed',
  '请连接桌面或在资料库配置直连 API': 'Connect your desktop or configure a direct API in Library',
  段落过长: 'Paragraph too long',
  'Google 翻译失败': 'Google Translate failed',
  请选择翻译引擎: 'Choose a translation engine',
  译本不完整: 'Incomplete translation',
  内容已变更或没有可翻译的正文: 'Content changed or no translatable text found',
  '多个条目使用此链接，请在资料库选择要加入稍后再看的条目':
    'Several items use this link. Choose one in Library to save to Read Later.',
  本地提取: 'Local extraction',
  本机生成: 'Generated locally',
  本机缓存: 'Local cache',
  桌面实时: 'Live from desktop',
  直连生成: 'Direct API',
  内置教学示例: 'Bundled example',
  内置教学译本: 'Bundled translation',
  教学样本: 'Teaching sample',
  未记录供页: 'No pages recorded',
  来源未知: 'Unknown source',
  仅摘要: 'Abstract only',
  正文节选: 'Body excerpt',
  正文: 'Full text',
  节目说明: 'Show notes',
  字幕与简介: 'Captions and description',
  视频简介: 'Video description',
  选段: 'Selected passage',
  无提取文本: 'No extracted text',
  标题: 'Titles',
  桌面: 'Desktop',
  直连: 'Direct',
  已读: 'Read',
  不匹配当前话题: 'Outside the selected topic',
  'AI 筛选未入选': 'Filtered by AI',
  '仅有页图，无提取文本': 'Page image only, no extracted text',
};
export function localized(value: string, tr: Tr): string {
  const text = value.replace(/^Error: /, '');
  if (text === 'Network request failed') return tr('网络请求失败', text);
  if (text === 'Invalid URL') return tr('链接无效', text);
  if (text === 'Local extractive') return tr('本地提取', text);
  if (Object.hasOwn(messages, text)) return tr(text, messages[text]);
  if (text.includes(' · '))
    return text
      .split(' · ')
      .map((s) => localized(s, tr))
      .join(' · ');
  if (text.includes(' + '))
    return text
      .split(' + ')
      .map((s) => localized(s, tr))
      .join(' + ');
  const dynamic = text
    .replace(/^已更新 (\d+) 个源$/, (_, n) => (n === '1' ? '1 feed updated' : n + ' feeds updated'))
    .replace(/^第 (\d+) 页$/, 'Page $1')
    .replace(/^(\d+) 页$/, '$1 pages')
    .replace(/^PDF 第 (.+) 页$/, 'PDF pages $1')
    .replace(/^(\d+) 项节选$/, (_, n) => 'Excerpts from ' + itemCount(Number(n), tr))
    .replace(
      /^(桌面请求失败|直连请求失败|源不可用|媒体不可用|桌面|直连) /,
      (_, key) => messages[key] + ' ',
    );
  return tr(text, dynamic);
}
export const errorText = (e: unknown, tr: Tr) =>
  localized(e instanceof Error ? e.message : String(e), tr);
export const tagLabel = (v: Provenance, tr: Tr) =>
  [v.who, v.scope, v.origin].map((s) => localized(s, tr)).join(' · ');

// Only the bundled teaching examples have localized editorial copy. Preserve
// the source text and original PDF, including the bilingual demo translation.
const teachingCopy: Record<string, string> = {
  '前台渲染与后台编译的调度隔离 · Tail Latency Under Load': 'Tail Latency Under Load',
  '中位数不变时，最慢的帧仍可能决定交互体验。':
    'The slowest frames can shape the experience even when the median stays the same.',
  'OSDI · 教学样本': 'OSDI · Teaching sample',
  '模拟负载下，P99 从 24 ms 降至 16 ms [p. 6]。实际设备仍需复测 [p. 13]。':
    'Under simulated load, P99 fell from 24 ms to 16 ms [p. 6]. This still needs testing on hardware [p. 13].',
  'Exactly once? 断网时如何只投递一次': 'Exactly once? Delivery while offline',
  '把业务记录和待发操作写进同一事务。':
    'Write the record and its outgoing operation in a single transaction.',
  '隧道里的收录请求 · Meridian 音频演示': 'Saving in a tunnel · Meridian audio demo',
  '原创英文演示音频，非 WSJ 节目录音。点时间码试试断点续播。':
    'An original Meridian demo in English, independent of WSJ. Tap a timestamp to resume.',
  '极客湾 · 32 人共用一台电脑': 'Geekerwan · 32 people share one computer',
  '视频示例。记录当前播放位置，再回到笔记。':
    'Video demo. Mark the current position and return to your notes.',
  'Electron · 升级前的兼容性检查': 'Electron · Pre-upgrade compatibility checks',
  '对照 Chromium、Node 与原生模块的版本，保留升级前的构建产物。':
    'Compare Chromium, Node and native module versions. Keep the previous build.',
  '以注意力机制建模序列中的依赖关系。': 'Model dependencies in sequences using attention.',
  'Two Minute Papers · 数学与 AI': 'Two Minute Papers · Math and AI',
  '视频播放器演示。刷新频道可查看最近发布的内容。':
    'Video player demo. Refresh the channel for recent releases.',
  '帧预算与尾延迟 · 离线演示': 'Frame budgets and tail latency · Offline demo',
  '示意图对比 24 ms 与 16 ms 的帧预算。': 'Compare frame budgets of 24 ms and 16 ms.',
};
export const exampleText = (item: { sample?: boolean }, text: string, tr: Tr) =>
  item.sample && Object.hasOwn(teachingCopy, text) ? tr(text, teachingCopy[text]) : text;
