import React, { useState, useEffect, useRef } from 'react';
import * as Clipboard from 'expo-clipboard';
import { exampleText, errorText, itemCount, localized, type Tr } from '../i18n';
import { Platform, ScrollView, View } from 'react-native';
import { Switch, Surface } from 'react-native-paper';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { refreshSources } from '../refresh';
import { Typography, Choice } from './Preferences';
import { Rss, RefreshCw, Laptop, Plus, symbol } from './icons';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Secure from 'expo-secure-store';
import * as Picker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { store, bridge, connect, sync, uid, keyName } from '../runtime';
import { beginPairing } from '../sync/client';
import { loadSource, feedCandidate, importRows, imports, publicUrl } from '../sync/feeds';
import { type Source, type Item, link } from '../model';
import { Btn, Field, T, Line, Row, Panel, useUI, Medallion } from './ui';
import { CompletionButton } from './interactions';

export function Pair({ initialCode = '' }: { initialCode?: string }) {
  const { c, run, close, pref, tr, busy, sheetId } = useUI();
  const [code, input] = useState(initialCode),
    [name, rename] = useState<string>(Platform.OS === 'ios' ? 'iPhone' : 'Android');
  const [permission, ask] = useCameraPermissions();
  const [scan, camera] = useState(false),
    [pending, set] = useState<Awaited<ReturnType<typeof beginPairing>>>();
  const [error, fail] = useState('');
  useEffect(() => {
    if (!pending) return;
    let active = true,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (!active || !pending) return;
      try {
        const access = await pending.poll();
        if (!active) return;
        if (access) {
          await connect(access);
          pref('started', true);
          set(undefined);
          await run(sync, tr('合并桌面资料…', 'Merging desktop data…'));
          close(sheetId);
          return;
        }
        timer = setTimeout(poll, 1800);
      } catch (e) {
        fail(errorText(e, tr));
        set(undefined);
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [pending]);
  return (
    <Panel title={tr('连接我的桌面', 'Connect my desktop')}>
      <T color={c.sub}>
        {tr(
          '保留本机收藏与进度。配对后会上传已收录条目、订阅及待同步操作，并合并桌面资料。配对与同步已加密，请核对两端六位数字。',
          'Your saved items and progress stay on this device. Pairing uploads captures, subscriptions and pending changes, and merges desktop data. Pairing and sync are encrypted. Compare the six digits on both devices.',
        )}
      </T>
      {bridge() && (
        <Line
          icon="laptop"
          label={bridge()!.access.desktopName}
          value={tr('立即同步', 'Sync now')}
          action={() => run(sync)}
        />
      )}
      {pending ? (
        <>
          <T size={32} bold mono color={c.accent}>
            {pending.code}
          </T>
          <T>
            {tr(
              '请在桌面核对设备名称和六位数字，选择「批准配对」。',
              'Check the device name and six digits on your desktop, then choose Approve.',
            )}
          </T>
          <Btn label={tr('取消', 'Cancel')} action={() => set(undefined)} />
        </>
      ) : (
        <>
          <Field value={name} onChangeText={rename} placeholder={tr('设备名称', 'Device name')} />
          <Row style={{ gap: 8 }}>
            <Field
              style={{ flex: 1 }}
              value={code}
              onChangeText={input}
              placeholder={tr('粘贴桌面配对邀请', 'Desktop invitation')}
            />
            <Btn
              tonal
              label={tr('粘贴邀请', 'Paste')}
              action={() =>
                run(async () => {
                  const value = (await Clipboard.getStringAsync()).trim();
                  if (!value) throw Error(tr('剪贴板为空', 'Clipboard is empty'));
                  input(value);
                  fail('');
                  camera(false);
                })
              }
            />
          </Row>
          <Btn
            icon={symbol('qrcode-scan')}
            tonal
            label={tr('扫描配对二维码', 'Scan pairing QR code')}
            action={async () => {
              if (permission?.granted || (await ask()).granted) camera(true);
              else fail(tr('请在系统设置中允许相机访问', 'Allow camera access in system settings'));
            }}
          />
          {scan && (
            <CameraView
              style={{ height: 245 }}
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              onBarcodeScanned={({ data }) => {
                input(data);
                camera(false);
              }}
            />
          )}
          <Btn
            icon={Laptop}
            label={tr('请求配对', 'Request pairing')}
            solid
            disabled={!!busy || !code.trim() || !name.trim()}
            action={() =>
              run(async () => {
                fail('');
                set(await beginPairing(code, name, Platform.OS));
                input('');
              })
            }
          />
        </>
      )}
      {!!error && <T color={c.danger}>{error}</T>}
      <T size={13} color={c.meta}>
        {tr(
          '连接失败时请检查本地网络权限、端口与桌面休眠状态。邀请过期时请重新生成。',
          'If pairing fails, check local network access, the port and whether the desktop is awake. Generate a new invitation if it expired.',
        )}
      </T>
    </Panel>
  );
}
function ApiSettings() {
  const { pref, toast, c, run, tr } = useUI();
  const [key, set] = useState('');
  const [endpoint, url] = useState(
    store.pref('endpoint', 'https://api.deepseek.com/chat/completions'),
  );
  const [model, name] = useState(store.pref('model', 'deepseek-chat'));
  return (
    <Panel title={tr('直连与隐私', 'API & privacy')}>
      <T color={c.meta} size={13}>
        {tr(
          '桌面不可用时，直连会把请求与阅读节选发送到所配置的 API。密钥仅存于系统安全存储。',
          'When the desktop is unavailable, direct mode sends requests and excerpts to the configured API. Your key stays in secure device storage.',
        )}
      </T>
      <Field
        placeholder={tr('HTTPS API 地址', 'HTTPS API endpoint')}
        value={endpoint}
        onChangeText={url}
      />
      <Field placeholder={tr('模型', 'Model')} value={model} onChangeText={name} />
      <Field
        secureTextEntry
        placeholder={tr('API 密钥', 'API key')}
        value={key}
        onChangeText={set}
      />
      <Row>
        <Btn
          label={tr('保存直连参数', 'Save API settings')}
          grow
          action={() =>
            run(async () => {
              publicUrl(endpoint);
              if (!key.trim()) throw Error(tr('请重新输入密钥', 'Enter your API key again'));
              await Secure.setItemAsync(keyName, key.trim());
              pref('endpoint', endpoint);
              pref('model', model);
              set('');
              toast(tr('已保存', 'Saved'));
            })
          }
        />
        <Btn
          label={tr('删除密钥', 'Delete key')}
          action={() =>
            run(async () => {
              await Secure.deleteItemAsync(keyName);
              pref('direct', false);
            })
          }
        />
      </Row>
      {[
        ['direct', tr('启用直连 AI', 'Enable direct AI')],
        [
          'cover',
          tr(
            'Google Translate · 自动发送标题与看点',
            'Google Translate · Automatically send titles and highlights',
          ),
        ],
        [
          'fallback',
          tr(
            'Google Translate · AI 翻译失败时发送正文',
            'Google Translate · Send full text if AI translation fails',
          ),
        ],
      ].map(([k, label]) => (
        <Row key={k} style={{ minHeight: 56, gap: 10 }}>
          <Medallion icon={k === 'direct' ? 'key-outline' : 'translate'} />
          <T flex>{label}</T>
          <Switch
            accessibilityLabel={label}
            value={store.pref(k, false)}
            onValueChange={(v) => pref(k, v)}
          />
        </Row>
      ))}
    </Panel>
  );
}
export function Search({ manage = false }: { manage?: boolean }) {
  const { run, open, toast, bump, tr, c, reduce } = useUI();
  const [q, set] = useState(''),
    [preview, choose] = useState<{ s: Source; items: Item[] }>();
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (openTimer.current) clearTimeout(openTimer.current);
  }, []);
  let url = '';
  try {
    url = link(q);
  } catch {}
  const candidate = feedCandidate(q);
  const sources = store.all<Source>('sources');
  const check = async (u: string, commit = false) => {
    const s = sources.find((v) => v.feedUrl === u) ?? {
      id: uid(),
      feedUrl: publicUrl(u),
      title: new URL(u).hostname,
    };
    const items = await loadSource(s);
    if (commit) importRows(store, s, items, true);
    else choose({ s, items });
  };
  return (
    <Panel
      title={
        manage
          ? tr('订阅与账号', 'Subscriptions & Feeds')
          : tr('搜索与链接智能收录', 'Search & Capture')
      }
    >
      <Field
        placeholder={tr(
          '本地搜索 · URL / BV / arXiv / owner/repo',
          'Search · URL / BV / arXiv / owner/repo',
        )}
        value={q}
        onChangeText={(v) => {
          set(v);
          choose(undefined);
        }}
      />
      {!!url && (
        <CompletionButton
          icon={<Plus size={18} color={c.onPrimaryContainer} />}
          label={tr('收录这条', 'Save item')}
          action={() =>
            run(async () => {
              const item = store.capture(url);
              bump();
              toast(item.desktopQueueState === 'queued'
                ? tr('已加入稍后再看', 'Saved to Read Later')
                : tr('已收录到资料库', 'Saved to Library'));
              if (reduce) open(item.id);
              else {
                if (openTimer.current) clearTimeout(openTimer.current);
                openTimer.current = setTimeout(() => {
                  openTimer.current = null;
                  open(item.id);
                }, 620);
              }
            })
          }
          resetAfter={false}
          style={{ alignSelf: 'stretch' }}
        />
      )}
      {/^https?:/.test(candidate) && (
        <Btn
          active
          icon={Rss}
          label={tr('预览订阅', 'Preview feed')}
          action={() => run(() => check(candidate))}
        />
      )}
      {/^\d+$/.test(q) && (
        <Btn
          label={tr('作为 B 站 UID 预览', 'Preview as Bilibili UID')}
          action={() => run(() => check(feedCandidate('uid:' + q)))}
        />
      )}
      {preview && (
        <>
          <T>{preview.items[0]?.title}</T>
          <Btn
            icon={Rss}
            label={tr('订阅此来源', 'Subscribe to feed')}
            solid
            action={() => {
              importRows(store, preview.s, preview.items, true);
              choose(undefined);
              bump();
              toast(tr('已订阅', 'Subscribed'));
            }}
          />
        </>
      )}
      {q.trim().length > 0 &&
        store
          .search(q)
          .map((i) => (
            <Line
              icon="file-document-outline"
              key={i.id}
              label={exampleText(i, i.title, tr)}
              action={() => open(i.id)}
            />
          ))}
      {manage && (
        <>
          <Line
            icon="file-import-outline"
            label={tr('导入 OPML / YouTube CSV', 'Import OPML / YouTube CSV')}
            action={() =>
              run(async () => {
                const r = await Picker.getDocumentAsync({ copyToCacheDirectory: true });
                if (r.canceled) return;
                const urls = imports(await new File(r.assets[0].uri).text());
                let n = 0;
                for (const url of new Set(urls))
                  try {
                    await check(url, true);
                    n++;
                  } catch {}
                toast(tr('已导入 ', 'Imported ') + n + ' / ' + urls.length);
              })
            }
          />
          {sources.map((s) => (
            <Line
              key={s.id}
              icon="rss"
              label={s.title}
              value={s.muteFromAll ? tr('已隐藏', 'Hidden') : tr('显示', 'Visible')}
              action={() => {
                store.save('muted:' + s.id, !s.muteFromAll);
                store.put('sources', { ...s, muteFromAll: !s.muteFromAll });
                bump();
              }}
            />
          ))}
        </>
      )}
    </Panel>
  );
}

function ledger(items: Item[], tr: Tr) {
  const cached = items.filter((i) => i.pdfUri).length;
  return [
    tr('公开网络 · ', 'Public network · ') + localized(store.pref('publicState', '尚未刷新'), tr),
    tr('桌面桥接 · ', 'Desktop bridge · ') +
      localized(store.pref('bridgeState', bridge() ? '待同步' : '未配对'), tr),
    tr('本地缓存 · ', 'Local cache · ') + itemCount(items.length, tr) + ' / ' + cached + ' PDF',
  ];
}
function Diagnostics({ sources }: { sources: Source[] }) {
  const { c, run, tr } = useUI();
  const n = store.pending().length,
    failures = store.failures();
  const types: Record<string, string> = {
    setStarred: tr('星标', 'Star'),
    setRead: tr('阅读状态', 'Read status'),
    captureUrl: tr('收录', 'Capture'),
    setDesktopQueue: tr('稍后再看', 'Read Later'),
    subscribeSource: tr('订阅', 'Subscribe'),
    hubMembership: tr('兴趣点来源', 'Hub sources'),
    playbackCheckpoint: tr('播放进度', 'Playback position'),
  };
  return (
    <Panel title={tr('同步诊断', 'Sync Diagnostics')}>
      {ledger(store.all<Item>('items'), tr).map((s, index) => (
        <Row key={s} style={{ gap: 12, minHeight: 52 }}>
          <Medallion icon={(['web', 'laptop', 'database-outline'] as const)[index]} />
          <T flex>{s}</T>
        </Row>
      ))}
      <T>
        {tr(
          '待同步 ' + n + ' 项 · 需处理 ' + failures.length + ' 项',
          n + ' pending · ' + failures.length + ' need attention',
        )}
      </T>
      {failures.map((r) => (
        <T key={r.operationId} color={c.caution}>
          {types[JSON.parse(r.data).kind] ?? tr('同步', 'Sync')} · {localized(r.reason, tr)}
        </T>
      ))}
      {failures.length > 0 && (
        <Btn
          label={tr('重试失败项', 'Retry failed items')}
          action={() =>
            run(async () => {
              store.retry();
              await sync();
            })
          }
        />
      )}
      <Btn icon={Laptop} tonal label={tr('同步桌面', 'Sync desktop')} action={() => run(sync)} />
      <Btn
        icon={RefreshCw}
        tonal
        label={tr('刷新公开源', 'Refresh public feeds')}
        action={() => run(() => refreshSources(sources))}
      />
      {store.all<Source>('sources').map((s) =>
        s.error ? (
          <T key={s.id}>
            {s.title} · {localized(s.error, tr)}
          </T>
        ) : null,
      )}
    </Panel>
  );
}

export function Group({ children, title }: { children: React.ReactNode; title?: string }) {
  const { c } = useUI();
  return (
    <View style={{ gap: 8 }}>
      {!!title && (
        <T bold size={16} color={c.primary}>
          {title}
        </T>
      )}
      <Surface
        elevation={0}
        style={{ borderRadius: 22, backgroundColor: c.surfaceContainerLow, padding: 10 }}
      >
        {children}
      </Surface>
    </View>
  );
}
export function Management({ library = false }: { library?: boolean }) {
  const { tr, show } = useUI();
  const desktop = bridge()?.access.desktopName;
  const sources = store.all<Source>('sources');
  const pending = store.pending().length;
  return (
    <>
      <Line
        icon="qrcode-scan"
        label={tr('桌面工作台配对', 'Desktop pairing')}
        subtitle={
          desktop
            ? tr('已配对 ', 'Paired with ') + desktop
            : tr('未连接 · 扫码同步桌面数据', 'Scan a code to sync with your desktop')
        }
        action={() => show(<Pair />, true)}
      />
      <Line
        icon="playlist-edit"
        label={tr('订阅源与 OPML 导入', 'Subscriptions & OPML')}
        subtitle={tr(
          sources.length + ' 个来源 · 管理 RSS 与公开频道',
          sources.length + ' feeds · RSS and public channels',
        )}
        action={() => show(<Search manage />, true)}
      />
      <Line
        icon="cloud-sync-outline"
        label={tr('同步状态与诊断', 'Sync diagnostics')}
        subtitle={tr('待同步 ' + pending + ' 项', pending + ' pending')}
        action={() => show(<Diagnostics sources={sources} />, true)}
      />
      {library && (
        <Line
          icon="cog-outline"
          label={tr('设置、主题与手势', 'Settings, themes & gestures')}
          subtitle={tr('外观、语言与 AI 引擎', 'Appearance, language and AI')}
          action={() => router.push('/settings')}
        />
      )}
    </>
  );
}
export function Settings() {
  const { tr, language, pref, show, c } = useUI();
  const insets = useSafeAreaInsets();
  return (
    <ScrollView
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{
        width: '100%',
        maxWidth: 680,
        alignSelf: 'center',
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: insets.bottom + 24,
        gap: 22,
      }}
    >
      <Group title={tr('外观与排版', 'Appearance & typography')}>
        <Typography />
      </Group>
      <Group title={tr('手势与浏览偏好', 'Gestures & browsing')}>
        <Choice
          title={tr('默认首页视图', 'Default Stream view')}
          icon="home-variant-outline"
          options={[tr('今天', 'Today'), tr('全部', 'All')]}
          current={Number(store.pref<string>('landing', '今天') === '全部')}
          select={(i) => pref('landing', i ? '全部' : '今天')}
        />
        <Choice
          title={tr('左滑长拉快捷动作', 'Full left swipe')}
          icon="gesture-swipe-left"
          options={[tr('星标收藏', 'Star'), tr('稍后再看', 'Read Later')]}
          current={Number(store.pref<string>('leftSwipeAction', 'star') === 'desktop')}
          select={(i) => pref('leftSwipeAction', i ? 'desktop' : 'star')}
        />
      </Group>
      <Group title={tr('语言与 AI 引擎', 'Language & AI')}>
        <Choice
          title={tr('界面语言', 'App language')}
          icon="translate"
          options={['简体中文', 'English']}
          current={Number(language === 'en-US')}
          select={(i) => pref('language', i ? 'en-US' : 'zh-CN')}
        />
        <Choice
          title={tr('默认翻译通道', 'Translation engine')}
          icon="flash"
          options={[tr('AI 精翻', 'AI'), tr('快速翻译', 'Fast translation')]}
          current={Number(store.pref('fast', false))}
          select={(i) => pref('fast', !!i)}
        />
        {store.pref('fast', false) && (
          <T size={13} color={c.meta}>
            {tr(
              '快速翻译会将待译文本发送至 Google Translate。',
              'Fast translation sends text to Google Translate.',
            )}
          </T>
        )}
        <Line
          icon="shield-lock-outline"
          label={tr('直连与隐私', 'API & privacy')}
          subtitle={tr(
            '模型、密钥与 Google 翻译授权',
            'Model, key and Google Translate permissions',
          )}
          action={() => show(<ApiSettings />, true)}
        />
      </Group>
      <Group title={tr('桌面协同与数据', 'Desktop sync & data')}>
        <Management />
      </Group>
    </ScrollView>
  );
}
