import { starterHubs } from '../library';
import { File, Paths } from 'expo-file-system';
import type { Store } from './store';
import type { Source, Item } from '../model';
import { bundled } from '../theme/bundled';
const sources = [
  ['arXiv Systems', 'https://rss.arxiv.org/rss/cs.OS'],
  ['arXiv AI', 'https://rss.arxiv.org/rss/cs.AI'],
  ['Simon Willison', 'https://simonwillison.net/atom/everything/'],
  ['ByteByteGo', 'https://blog.bytebytego.com/feed'],
  ['Electron · GitHub Release', 'https://github.com/electron/electron/releases.atom'],
  ['WSJ Podcast · The Journal', 'https://video-api.wsj.com/podcast/rss/wsj/the-journal'],
  ['极客湾 Geekerwan', 'https://www.youtube.com/feeds/videos.xml?channel_id=UCeUJO1H3TEXu2syfAAPjYKQ'],
  ['Two Minute Papers', 'https://www.youtube.com/feeds/videos.xml?channel_id=UCbfYPyITQ-7l4upoX8nvctg'],
].map(([title, feedUrl], i): Source => ({
  id: 'starter' + i,
  title,
  feedUrl,
  platform: ['arxiv', 'arxiv', 'rss', 'rss', 'github', 'podcast', 'youtube', 'youtube'][i],
}));
export function seed(store: Store) {
  if (store.pref('seeded', false)) return;
  const file = new File(Paths.document, 'systems-demo.pdf');
  file.write(bundled.pdf);
  const zh = [
    '摘要。前台渲染和后台编译争用处理器。我们用唤醒延迟来描述它们的取舍。',
    '相关工作。中位延迟很低时也会丢帧，因此还要看最慢的一组请求。',
    '负载。示例使用一个渲染线程、一个音频线程与四个并发编译任务。',
    '隔离。保留空闲核心有利于响应，但前台休眠时会浪费算力。',
    '调度。刚唤醒的前台任务有一小段优先时间，随处理时间逐渐减少。',
    '尾延迟。在这份模拟记录中，第 99 百分位从 24 毫秒降到 16 毫秒，中位数不变。这不是硬件实测。',
    '吞吐。前台预算增加会拖慢后台编译，需同时记录总耗时。',
    '能耗。频繁迁移会阻碍深度休眠，应比较每帧能耗。',
    '内存。即使立刻获得核心，共享缓存被逐出也会使渲染停顿。',
    '争用。逐个增加后台任务以区分竞争与频率变化。',
    '公平性。后台任务等待的上限约束了前台连续执行的时间。',
    '敏感性。预算每变动一毫秒，尾延迟与迁移次数都会改变。',
    '局限。模拟不能证明工作站会改善，散热与输入输出尚未控制。',
    '结论。应同时观察前台延迟与后台吞吐，并用相同输入复测。',
  ];
  const articles: [number, Item['medium'], string, string, string, Partial<Item>?][] = [
    [
      0,
      'paper',
      '前台渲染与后台编译的调度隔离 · Tail Latency Under Load',
      'https://example.org/meridian/trace',
      '中位数不变时，最慢的帧仍可能决定交互体验。',
      {
        venue: 'OSDI · 教学样本',
        author: 'Meridian Systems Notes',
        pdfSha256: bundled.hash,
        pdfUri: file.uri,
        pages: bundled.pages,
        contentMd: bundled.pages.map((p) => p.text).join('\n\n'),
        aiDigestMd: '模拟负载下，P99 从 24 ms 降至 16 ms [p. 6]。实际设备仍需复测 [p. 13]。',
        aiProvenance: '内置教学示例',
        aiGrounding: { suppliedPageNumbers: [6, 13] },
      },
    ],
    [
      3,
      'article',
      'Exactly once? 断网时如何只投递一次',
      'https://example.org/meridian/outbox',
      '把业务记录和待发操作写进同一事务。',
      {
        contentMd:
          '## What survives a crash?\n\nA local transaction commits the saved article and its outgoing operation together. If either insert fails, neither record survives.\n\n| Phase | Action |\n| --- | --- |\n| Local | Commit |\n| Remote | Acknowledge |\n\n$$P(\\text{retry}) = 1 - p$$\n\n```sql\nBEGIN;\nINSERT INTO outbox VALUES (42);\nCOMMIT;\n```\n\nThe receiver stores the result by operation ID. A repeated request returns that receipt.',
      },
    ],
    [
      5,
      'audio',
      '隧道里的收录请求 · Meridian 音频演示',
      'https://example.org/meridian/commute',
      '原创英文演示音频，非 WSJ 节目录音。点时间码试试断点续播。',
      {
        durationSec: 22,
        transcriptKind: 'timed',
        transcript: [
          {
            text: 'You’re listening to a Meridian demo. Imagine your train goes into a tunnel just as you save an article.',
            startSec: 0,
          },
          {
            text: 'Your phone writes two things at once. A copy of the article, and a note to send it to your desktop.',
            startSec: 7,
          },
          {
            text: 'When the signal comes back, that note gets delivered. Even if it travels twice, you only get one copy.',
            startSec: 14,
          },
        ],
      },
    ],
    [
      6,
      'video',
      '极客湾 · 32 人共用一台电脑',
      'https://www.youtube.com/watch?v=hQYOBXE90-w',
      '视频示例。记录当前播放位置，再回到笔记。',
    ],
    [
      2,
      'article',
      'A notebook for small experiments',
      'https://example.org/meridian/notebook',
      'A useful notebook records failed queries as well as successes.',
      {
        contentMd:
          '## Small experiments\n\nStart with a reproducible input and keep the smallest failing query.\n\nA change in the index may affect the query plan. Record the plan before and after a migration.',
      },
    ],
    [
      4,
      'article',
      'Electron · 升级前的兼容性检查',
      'https://github.com/electron/electron/releases',
      '对照 Chromium、Node 与原生模块的版本，保留升级前的构建产物。',
    ],
    [
      1,
      'paper',
      'Attention Is All You Need',
      'https://arxiv.org/abs/1706.03762',
      '以注意力机制建模序列中的依赖关系。',
      { venue: 'arXiv AI', pdfUrl: 'https://arxiv.org/pdf/1706.03762' },
    ],
    [
      7,
      'video',
      'Two Minute Papers · 数学与 AI',
      'https://www.youtube.com/watch?v=DUvM458rSL4',
      '视频播放器演示。刷新频道可查看最近发布的内容。',
    ],
    [
      0,
      'video',
      '帧预算与尾延迟 · 离线演示',
      'https://example.org/meridian/frames',
      '示意图对比 24 ms 与 16 ms 的帧预算。',
      {
        durationSec: 32,
        transcriptKind: 'timed',
        transcript: [
          { startSec: 0, text: 'P99 · 24 ms' },
          { startSec: 16, text: 'P99 · 16 ms' },
        ],
      },
    ],
  ];
  store.db.withTransactionSync(() => {
    for (const s of sources) store.put('sources', s);
    articles.forEach(([n, medium, title, url, summaryText, extra], i) => {
      const s = sources[n];
      const item: Item = {
        id: 'demo' + i,
        medium,
        title,
        url,
        summaryText,
        sourceTitle: s.title,
        sourceId: s.id,
        platform: s.platform,
        publishedAt: new Date(Date.now() - i * 7 * 60_000).toISOString(),
        revision: 1,
        sample: true,
        ...extra,
      };
      if (!store.get(item.id) && !store.by('url', url)) store.putItem(item);
      if (i === 0)
        store.translation(item, 'zh-CN', {
          blocks: bundled.pages.map((p, k) => ({ source: p.text, translated: zh[k] })),
          provenance: { who: '内置教学译本', scope: '14 页', origin: '本机缓存' },
        });
    });
    for (const hub of [...starterHubs].reverse()) store.put('hubs', hub);
    store.save('starterHubsV2', true);
    store.put('briefings', {
      id: 'demo-brief',
      hubId: 'systems',
      createdAt: new Date().toISOString(),
      title: '系统研究 · 示范简报',
      text: '第 99 百分位更能反映渲染停顿。对照示例论文第 3 段的负载设计。',
      citations: [{ itemId: 'demo0' }],
    });
    store.save('seeded', true);
  });
}
