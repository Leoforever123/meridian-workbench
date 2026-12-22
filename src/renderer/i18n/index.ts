import { skipGreeting, sourceName, takeawayBody, takeawaySentence } from '../../shared/reading.js';
import { createContext, useContext } from 'react';
import type { FeedItem, Locale } from '../../shared/types.js';
import type { InterestHub } from '../../shared/workbench.js';

// Keep translations adjacent. A missing member of either pair fails type checking.
const copy = {
  app: ['子午线工作台', 'Meridian Workbench'],
  today: ['今天', 'Today'],
  yesterday: ['昨天', 'Yesterday'],
  this_week: ['本周', 'This Week'],
  earlier: ['更早', 'Earlier'],
  all: ['全部信息流', 'All'],
  starred: ['已星标', 'Starred'],
  interests: ['兴趣点', 'Interests'],
  streams: ['信息流', 'Streams'],
  video: ['视频', 'Video'],
  newsletter: ['图文', 'Articles'],
  podcast: ['音频', 'Audio'],
  paper: ['论文与文档', 'Papers & Docs'],
  document: ['文档', 'Document'],
  messages: ['消息', 'Messages'],
  discovery: ['推荐探索', 'Discover'],
  add: ['添加订阅', 'Add'],
  connect: ['添加订阅与账号', 'Add & Connect'],
  packs: ['扩展与主题', 'Packs & Themes'],
  settings: ['设置', 'Settings'],
  sidebar: ['切换侧栏', 'Toggle sidebar'],
  autoTranslate: ['自动翻译外文标题与看点', 'Auto-translate non-Chinese titles & takeaways'],
  translateHint: ['中文模式下，外文标题和看点会发送至 Google 翻译。', 'In Chinese mode, foreign titles and takeaways are sent to Google Translate.'],
  expandStream: ['展开列表', 'Expand stream'],
  expandAI: ['展开 AI 助手', 'Expand AI'],
  collapseStream: ['收起列表', 'Collapse stream'],
  collapseAI: ['收起 AI 助手', 'Collapse AI'],
  resizing: ['调整宽度中…', 'Resizing…'],
  resizeRail: ['调整侧栏宽度', 'Resize sidebar'],
  resizeList: ['调整信息流宽度', 'Resize stream'],
  resizeAside: ['调整助手宽度', 'Resize assistant'],
  stageMode: ['阅读或播放', 'Reading or playback'],
  language: ['切换语言', 'Switch language'],
  languageName: ['中文', 'EN'],
  theme: ['主题', 'Theme'],
  dark: ['深色', 'Dark'],
  paperTheme: ['纸感', 'Paper'],
  matcha: ['抹茶', 'Matcha'],
  assistant: ['AI 助手', 'Assistant'],
  search: ['搜索当前信息流', 'Search this stream'],
  commands: ['全局命令面板', 'Command palette'],
  find: ['搜索命令或内容', 'Search commands or items'],
  results: ['搜索结果', 'Results'],
  group: ['分组', 'Group by'],
  date: ['按日期', 'By Date'],
  source: ['按订阅源', 'By Source'],
  timeline: ['时间流', 'Timeline'],
  density: ['密度', 'Density'],
  comfortable: ['舒适', 'Comfortable'],
  compact: ['紧凑', 'Compact'],
  filter: ['筛选', 'Filter'],
  any: ['全部', 'All'],
  unread: ['未读', 'Unread'],
  star: ['星标', 'Starred'],
  mark: ['标为已读', 'Mark read'],
  more: ['加载更多', 'Load more'],
  mute: ['在“今天”和“全部”中隐藏', 'Hide from Today & All'],
  muteHint: [
    '仍可在分类、兴趣点和星标中查看。',
    'Still visible in media streams, Interests and Starred.',
  ],
  previous: ['重新订阅会替换原设置。上次选择', 'Resubscribing replaces the previous settings'],
  visibleScope: ['已加载的可见内容', 'Loaded visible items'],
  extractBatch: ['批量提取 PDF', 'Extract PDFs'],
  removeHub: ['删除兴趣点和历史简报', 'Delete interest and its briefings'],
  deleteBrief: ['删除简报', 'Delete briefing'],
  confirmPurge: ['确认清除助手历史', 'Delete assistant history'],
  confirmVault: ['确认清除 Telegram 凭据', 'Delete Telegram credentials'],
  retryAsk: ['重试', 'Retry'],
  regenerate: ['用中文重新生成', 'Regenerate in English'],
  uid: ['B站用户 UID', 'Bilibili user ID'],
  providerFallback: [
    '也可导入 OPML 或 YouTube Takeout CSV。',
    'You can also import OPML or YouTube Takeout CSV.',
  ],
  syncTotals: ['已同步 {n} 个，{f} 个失败', '{n} synced, {f} failed'],
  initialSync: ['正在同步首批订阅…', 'Syncing your first subscriptions…'],
  rateLimit: ['请求过于频繁，请稍后重试。', 'Rate limited. Wait before retrying.'],
  partial: ['已导入 {n} 个，{f} 个同步失败', '{n} imported, {f} failed'],
  importedCount: ['已导入 {n} 个', '{n} imported'],
  externalMedia: ['在外部播放', 'Play externally'],
  preferences: ['推荐偏好', 'Preferences'],
  anchor: ['基于此兴趣点破圈发现', 'Explore beyond this interest'],
  random: ['随机探索', 'Surprise me'],
  depth: ['深度', 'Depth'],
  recency: ['时效', 'Recency'],
  novelty: ['新颖度', 'Novelty'],
  topics: ['主题，用逗号分隔', 'Topics, separated by commas'],
  screen: ['用 AI 筛选', 'Filter with AI'],
  showHidden: ['显示已过滤内容', 'Include filtered items'],
  newHub: ['创建兴趣点', 'New interest'],
  edit: ['编辑兴趣点', 'Edit interest'],
  name: ['名称', 'Name'],
  english: ['英文名称（可选）', 'English name (optional)'],
  up: ['上移', 'Move up'],
  down: ['下移', 'Move down'],
  remove: ['删除', 'Remove'],
  confirm: ['确认删除', 'Confirm removal'],
  save: ['保存', 'Save'],
  sources: ['订阅源', 'Sources'],
  choose: ['选择订阅源', 'Choose sources'],
  noSources: [
    '先添加订阅，或稍后编辑兴趣点。',
    'Add a subscription first or edit this interest later.',
  ],
  refresh: ['刷新', 'Refresh'],
  syncAll: ['刷新全部订阅', 'Refresh all sources'],
  retry: ['重试同步', 'Retry sync'],
  retryFeeds: ['重试失败源', 'Retry failed feeds'],
  issues: ['条同步提示', 'sync issues'],
  offline: ['当前离线', 'Offline'],
  busy: ['处理中…', 'Working…'],
  loading: ['正在加载…', 'Loading…'],
  retryLoad: ['重新加载', 'Reload'],
  noItems: ['暂无内容', 'No items here'],
  emptyToday: [
    '今天还没有新内容。可以浏览全部信息流，或添加订阅。',
    'Nothing new today. Browse all streams or add a subscription.',
  ],
  empty: ['试试其他筛选条件，或添加新的订阅源。', 'Try another filter or add a source.'],
  nothing: ['未找到匹配内容', 'No matches'],
  highlights: ['核心看点', 'Highlights'],
  why: ['看点：', 'Why it matters: '],
  expand: ['展开', 'Expand'],
  collapse: ['收起', 'Collapse'],
  select: ['选择', 'Select'],
  selected: ['已选 {n} 项', '{n} selected'],
  compare: ['跨源对比分析', 'Compare Selected'],
  clear: ['清除', 'Clear'],
  max: ['最多选择 50 项', 'Choose up to 50 items'],
  daily: ['今日简报', 'Daily Briefing'],
  weekly: ['最近 7 天简报', 'Last 7 Days Briefing'],
  history: ['历史简报', 'Briefing History'],
  noHistory: ['生成简报后会保存在这里。', 'Your saved briefings will appear here.'],
  export: ['导出 Markdown', 'Export'],
  copy: ['复制 Markdown', 'Copy Markdown'],
  file: ['保存 .md 文件', 'Save .md File'],
  archive: ['归档至笔记文件夹', 'Archive to Notes Folder'],
  folder: ['笔记文件夹', 'Notes folder'],
  pickFolder: ['选择文件夹', 'Choose folder'],
  copied: ['已复制', 'Copied'],
  saved: ['已保存', 'Saved'],
  archived: ['已归档', 'Archived'],
  failed: [
    '操作失败，请检查输入或网络后重试。',
    'Could not complete this action. Check the input or connection and retry.',
  ],
  item: ['当前内容', 'Current Item'],
  hub: ['当前兴趣点', 'Current Interest'],
  selection: ['所选对比', 'Selection'],
  global: ['全局', 'All'],
  venue: ['当前会议', 'Current Venue'],
  scope: ['提问范围', 'Ask about'],
  ask: ['输入问题，按 Enter 发送', 'Ask a question and press Enter'],
  send: ['发送', 'Send'],
  mainIdea: ['总结核心观点与依据', 'Summarize the main claims and evidence'],
  limits: ['有哪些局限或不同意见？', 'What are the limitations or disagreements?'],
  assistantHint: [
    '选择提问范围，回答中的编号可打开原文。',
    'Choose a scope. Click a numbered citation to read the source.',
  ],
  thinking: ['正在分析…', 'Analyzing…'],
  model: ['模型', 'Model'],
  local: ['本地提取', 'Local extract'],
  live: ['DeepSeek 生成', 'Generated by DeepSeek'],
  ready: ['已连接', 'Connected'],
  methods: ['论文方法横评', 'Compare Methods'],
  releases: ['版本变更与破坏性更新速览', 'Release & Breaking Changes'],
  extract: ['提取 PDF 全文拆解', 'Extract & Analyze PDF'],
  download: ['提取 PDF 全文', 'Extract PDF text'],
  conference: ['打开会议页面', 'Open conference page'],
  digest: ['生成摘要', 'Summarize'],
  open: ['打开原文', 'Open original'],
  reader: ['阅读', 'Read'],
  play: ['播放视频', 'Play video'],
  playAudio: ['播放音频', 'Play audio'],
  pdf: ['阅读 PDF', 'Read PDF'],
  back: ['返回工作台', 'Back'],
  close: ['关闭', 'Close'],
  starToggle: ['切换星标', 'Toggle star'],
  transcript: ['文字记录', 'Transcript'],
  guide: ['导读', 'Reading guide'],
  abstract: ['仅有摘要', 'Abstract only'],
  full: ['全文', 'Full text'],
  pages: ['页', 'pages'],
  prior: ['生成于旧版 PDF 快照', 'Based on an earlier PDF'],
  before: ['生成于全文提取前', 'Based on the abstract before extraction'],
  unknown: [
    '历史摘要未记录实际送检页覆盖范围，页码跳转已冻结',
    'No verified page record. Page links are unavailable.',
  ],
  coverage: [
    '有效文本页 {total} 页，送检 {used}/{total} 个非空页',
    'Used {used}/{total} nonblank pages',
  ],
  sampling: ['，单页采样上限 1,700 字符', ', up to 1,700 characters per page'],
  page: ['跳转至第 {n} 页', 'Go to page {n}'],
  image: ['加载外部插图', 'Load external image'],
  remote: ['点击后会从外部网站加载图片', 'Click to load this image from an external site'],
  urlTab: ['添加网址或 RSS', 'Add URL or Feed'],
  loginTab: ['平台账号登录同步', 'Connect Account'],
  bulkTab: ['批量导入与配方', 'Import OPML & Packs'],
  url: ['网址或账号', 'URL or account'],
  examples: [
    '网站、RSS、Atom、JSON Feed、RSSHub、GitHub 仓库或用户名、YouTube 频道、哔哩哔哩 UID',
    'Website, RSS, Atom, JSON Feed, RSSHub, GitHub repository or user, YouTube channel, or Bilibili UID',
  ],
  detect: ['识别预览', 'Detect & Preview'],
  medium: ['内容类型', 'Medium'],
  subscribe: ['确认订阅', 'Subscribe'],
  unsubscribe: ['取消订阅', 'Unsubscribe'],
  manage: ['管理订阅', 'Manage subscriptions'],
  sample: ['最近内容', 'Recent items'],
  noSample: [
    '暂时无法预览文章，订阅后将再次尝试同步。',
    'Samples unavailable. We’ll retry when you subscribe.',
  ],
  added: ['已添加订阅', 'Subscription added'],
  firstFailed: [
    '已保存订阅，首次刷新失败。可在同步提示中重试。',
    'Subscription saved. Retry the first refresh under sync issues.',
  ],
  invalid: [
    '无法识别，请检查网址或文件格式。',
    'Could not detect a source. Check the URL or file format.',
  ],
  githubUser: ['GitHub 用户', 'GitHub user'],
  youtubeUser: ['YouTube 频道账号', 'YouTube channel'],
  account: ['账号类型', 'Account type'],
  login: ['打开登录窗口', 'Open login window'],
  complete: ['完成账号登录', 'Sign in'],
  sync: ['一键同步订阅', 'Sync subscriptions'],
  signed: ['我已登录，立即同步订阅', 'Signed in — Sync Subscriptions'],
  stay: ['保留登录状态', 'Stay signed in'],
  stayHint: [
    '登录后，此设备会保留登录状态。可随时返回工作台。',
    'Stay signed in on this device. You can return to the workbench at any time.',
  ],
  fallback: ['无需登录', 'Without signing in'],
  check: ['正在检查…', 'Checking…'],
  verified: ['已登录', 'Signed in'],
  cookie: ['检测到登录记录，请同步验证', 'Session found. Sync to verify'],
  unauthenticated: ['请先登录', 'Sign in first'],
  unknownSession: ['尚未验证', 'Unverified'],
  starting: ['正在准备…', 'Starting…'],
  fetching: ['正在获取订阅…', 'Fetching subscriptions…'],
  importing: ['正在导入…', 'Importing…'],
  completed: ['同步完成', 'Sync complete'],
  imported: ['导入', 'Imported'],
  updated: ['更新', 'Updated'],
  skipped: ['跳过', 'Skipped'],
  errors: ['失败', 'Failed'],
  verifyShow: ['确认播客订阅源', 'Confirm podcast feed'],
  retryShow: ['播客同步失败，请选择订阅源重试。', 'Podcast sync failed. Choose a feed to retry.'],
  spotifyFallback: [
    '请检查 Spotify 登录状态后重试，或直接粘贴播客 RSS 链接。',
    'Check your Spotify sign-in and retry, or add the podcast RSS URL directly.',
  ],
  skip: ['跳过', 'Skip'],
  format: ['文件格式', 'File format'],
  import: ['执行批量导入', 'Import selected'],
  preview: ['预览', 'Preview'],
  chooseFile: ['选择文件', 'Choose file'],
  paste: ['粘贴文件内容', 'Paste file contents'],
  tooBig: ['文件过大，请拆分后再导入。', 'File too large. Split the file before importing.'],
  install: ['安装', 'Install'],
  enable: ['启用', 'Enable'],
  disable: ['停用', 'Disable'],
  packExport: ['导出兴趣点配方', 'Export interest pack'],
  installed: ['已安装', 'Installed'],
  academic: ['学术研究', 'Academic research'],
  developer: ['开发者与开源', 'Developer & GitHub'],
  evaluate: ['评估研究证据', 'Research evidence'],
  upgrade: ['升级检查清单', 'Upgrade checklist'],
  usePack: ['订阅并创建兴趣点', 'Subscribe & create interest'],
  actions: ['快捷操作', 'Quick actions'],
  privacy: ['隐私与账号', 'Privacy & accounts'],
  cloud: ['允许 AI 在线分析消息内容', 'Allow online AI analysis of messages'],
  purge: ['清空助手对话记录', 'Clear assistant history'],
  provider: ['服务', 'Provider'],
  official: ['官方 API', 'Official API'],
  channels: ['Telegram 公开频道，每行一个', 'Public Telegram channels, one per line'],
  botToken: ['机器人令牌', 'Bot token'],
  chatId: ['允许回复的会话 ID', 'Allowed chat ID'],
  vault: ['保存登录信息', 'Save credentials'],
  clearVault: ['清除登录信息', 'Clear credentials'],
  locked: ['系统密钥环不可用', 'System keyring unavailable'],
  sidecar: ['启用 WhatsApp 本地连接', 'Enable local WhatsApp connection'],
  address: ['本地服务地址', 'Local service URL'],
  test: ['发送测试通知', 'Send test notification'],
  syncTelegram: ['同步 Telegram', 'Sync Telegram'],
  wechat: ['微信', 'WeChat'],
  redacted: ['消息内容已隐藏', 'Message hidden'],
  draft: ['回复草稿', 'Reply draft'],
  copyDraft: ['复制并切换应用', 'Copy & switch app'],
  botSend: ['经已验证 Bot 发送至会话', 'Send via verified bot to'],
  sent: ['已发送', 'Sent'],
  submitted: ['已提交，等待确认', 'Submitted, awaiting confirmation'],
  active: ['正常', 'Active'],
  notifications_redacted: ['正文已隐藏', 'Content hidden'],
  auth_required: ['需要登录', 'Sign in required'],
  monitoring_denied: ['没有权限', 'Permission denied'],
  bus_unavailable: ['暂不可用', 'Unavailable'],
  disabled: ['未启用', 'Disabled'],
  audioError: [
    '音频加载失败，请检查网络或手动播放。',
    'Audio unavailable. Check your connection or press play.',
  ],
  audioBar: ['音频播放栏', 'Audio player'],
  pause: ['暂停', 'Pause'],
  rewind: ['后退 15 秒', 'Back 15 seconds'],
  forward: ['快进 30 秒', 'Forward 30 seconds'],
  progress: ['播放进度', 'Playback position'],
  speed: ['播放倍速', 'Playback speed'],
  closeAudio: ['关闭音频播放栏', 'Close audio player'],
  noText: [
    'PDF 中未检测到文字，摘要仅基于简介。',
    'No text was found in the PDF. Using the abstract.',
  ],
  summaryError: ['摘要生成失败', 'Could not summarize'],
  notImported: [
    '没有导入有效订阅，已保留输入。',
    'No valid subscriptions imported. Your input was kept.',
  ],
  syncError: ['同步失败', 'Sync failed'],
  done: ['操作完成', 'Done'],
  tryAgain: ['请重试', 'Try again'],
  connectionError: ['无法连接，请稍后重试。', 'Unable to connect. Try again later.'],
} satisfies Record<string, [string, string]>;
export type Strings = Record<keyof typeof copy, string>;
function dictionary(i: 0 | 1) {
  return Object.fromEntries(Object.entries(copy).map(([key, pair]) => [key, pair[i]])) as Strings;
}
export const dictionaries = { 'zh-CN': dictionary(0), 'en-US': dictionary(1) };
export const Language = createContext<Locale>('zh-CN');
export const useStrings = () => dictionaries[useContext(Language)];
export const hubTitle = (h: InterestHub, locale: Locale) =>
  locale === 'en-US' && h.titleEn ? h.titleEn : h.title;
export const clean = (s: string) => s.replace(/https?:\/\/\S+/gi, '').trim();
export const displaySource = (title: string, t: Strings) =>
  sourceName(title, t === dictionaries['zh-CN'] ? 'zh-CN' : 'en-US');
export function byline(item: FeedItem, t: Strings) {
  const name =
    displaySource(clean(item.sourceTitle || ''), t) || clean(item.author || '') || item.venue;
  return (
    name ||
    (
      { youtube: 'YouTube', bilibili: 'Bilibili', github: 'GitHub', spotify: 'Spotify' } as Record<
        string,
        string
      >
    )[item.platform] ||
    t[item.partition]
  );
}
export function takeaway(item: FeedItem, t: Strings) {
  const cached = takeawayBody(item.takeaway ?? '');
  const body = skipGreeting(cached || '') || skipGreeting(item.summaryText) || item.title;
  return t.why + takeawaySentence(clean(body), t === dictionaries['en-US'] ? 'en-US' : 'zh-CN');
}
export function timestamp(iso: string, locale: Locale) {
  const time = new Date(iso);
  if (!Number.isFinite(+time)) return '—';
  const delta = (+time - Date.now()) / 60000;
  if (Math.abs(delta) >= 7 * 1440)
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      year: time.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
    }).format(time);
  const [factor, unit] =
    Math.abs(delta) < 60
      ? ([1, 'minute'] as const)
      : Math.abs(delta) < 1440
        ? ([60, 'hour'] as const)
        : ([1440, 'day'] as const);
  return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(
    Math.trunc(delta / factor),
    unit
  );
}

export function subscriptionError<T extends 'failed' | 'invalid'>(raw: string, fallback: T) {
  if (/offline|ENETUNREACH|ENOTFOUND|ERR_INTERNET_DISCONNECTED|离线/i.test(raw)) return 'offline';
  if (/HTTP\s*\d{3}|network|timeout|fetch|ECONN|ETIMEDOUT|网络|超时/i.test(raw))
    return 'connectionError';
  return fallback;
}

export function syncProblem(raw: string, t: Strings) {
  const issue = subscriptionError(raw, 'failed');
  if (issue === 'offline') return t.offline + ' · ' + t.connectionError;
  const status = raw.match(/HTTP\s*\d{3}/i)?.[0];
  const provider = raw.match(/YouTube|Spotify|Bilibili|GitHub/i)?.[0];
  const prefix = [provider, status].filter(Boolean).join(' ');
  if (/429|rate limit|限流/i.test(raw))
    return [prefix, t.rateLimit, /YouTube|Takeout/i.test(raw) && t.providerFallback]
      .filter(Boolean)
      .join(' · ');
  if (/401|403|not signed in|未登录|未.{1,12}登录|未授权|请先登录/i.test(raw))
    return [prefix, t.unauthenticated, /YouTube|Takeout/i.test(raw) && t.providerFallback]
      .filter(Boolean)
      .join(' · ');
  if (t === dictionaries['en-US'] && /未找到高置信度公开 RSS/.test(raw))
    return (
      'No matching public podcast feed. Try adding the RSS URL manually. ' + raw.split('：').at(-1)
    );
  if (t === dictionaries['en-US'] && /Spotify.*(收藏|导航|登录|RSS)/i.test(raw))
    return [status, t.spotifyFallback].filter(Boolean).join(' · ');
  if (t === dictionaries['zh-CN'] && /\p{Script=Han}/u.test(raw)) return raw;
  if (status || /ECONN|ETIMEDOUT|网络|超时|\p{Script=Han}/iu.test(raw))
    return [prefix, t.connectionError, /YouTube|Takeout/i.test(raw) && t.providerFallback]
      .filter(Boolean)
      .join(' · ');
  return raw;
}

export function syncTotals(t: Strings, count: number, failed = 0, imported = true) {
  return (imported ? (failed ? t.partial : t.importedCount) : t.syncTotals)
    .replace('{n}', String(count))
    .replace('{f}', String(failed));
}
