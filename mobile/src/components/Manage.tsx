import React, { useState, useEffect } from 'react';
import * as Clipboard from 'expo-clipboard';
import { exampleText, errorText, viewLabel, views } from '../i18n';
import { Platform, Switch } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Secure from 'expo-secure-store';
import * as Picker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { store, bridge, connect, sync, uid, keyName } from '../runtime';
import { beginPairing } from '../sync/client';
import { loadSource, feedCandidate, importRows, imports, publicUrl } from '../sync/feeds';
import { type Source, type Item, link } from '../model';
import { Btn, Field, T, Line, Row, Panel, useUI } from './ui';
import { Appearance } from './Assistant';
export function Pair({ initialCode = '' }: { initialCode?: string }) {
  const { c, run, close, pref, tr, busy } = useUI();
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
          close();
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
              bordered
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
export function Settings() {
  const { language, pref, show, toast, c, run, tr } = useUI();
  const [key, set] = useState('');
  const [endpoint, url] = useState(store.pref('endpoint', 'https://api.deepseek.com/chat/completions'));
  const [model, name] = useState(store.pref('model', 'deepseek-chat'));
  return (
    <Panel title={tr('主题 / 语言 / 字号 / 隐私与 AI 设置', 'Appearance, Language & AI')}>
      <Line
        label={tr('主题与字号 · Aa', 'Theme & font size · Aa')}
        action={() => show(<Appearance />)}
      />
      <Line
        label={tr('语言 · Language', 'Language')}
        value={language}
        action={() => pref('language', language === 'zh-CN' ? 'en-US' : 'zh-CN')}
      />
      <Line
        label={tr('启动视图', 'Startup view')}
        value={viewLabel(store.pref('landing', '今天'), tr)}
        action={() =>
          pref('landing', store.pref<string>('landing', '今天') === '今天' ? '全部' : '今天')
        }
      />
      <T bold>{tr('常用媒介 · 选两项', 'Pin two media types')}</T>
      <Row>
        {views.slice(2).map((label) => {
          const pinned = store.pref<string[]>('fixed', ['视频', '论文']);
          return (
            <Btn
              grow
              key={label}
              label={viewLabel(label, tr)}
              active={pinned.includes(label)}
              action={() => {
                if (!pinned.includes(label)) pref('fixed', [pinned[1], label]);
              }}
            />
          );
        })}
      </Row>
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
      <Field secureTextEntry placeholder={tr('API 密钥', 'API key')} value={key} onChangeText={set} />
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
        [
          'fast',
          tr(
            'Google Translate · 首选快速全文翻译',
            'Google Translate · Prefer fast full-text translation',
          ),
        ],
      ].map(([k, label]) => (
        <Row key={k} style={{ minHeight: 48 }}>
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
  const { c, run, open, toast, bump, tr } = useUI();
  const [q, set] = useState(''),
    [preview, choose] = useState<{ s: Source; items: Item[] }>();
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
        manage ? tr('订阅与账号', 'Subscriptions & Feeds') : tr('搜索与链接智能收录', 'Search & Capture')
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
        <Btn
          solid
          label={tr('收录这条', 'Save item')}
          action={() =>
            run(async () => {
              const item = store.capture(url);
              bump();
              toast(tr('已收录到资料库', 'Saved to Library'));
              open(item.id);
            })
          }
        />
      )}
      {/^https?:/.test(candidate) && (
        <Btn active label={tr('预览订阅', 'Preview feed')} action={() => run(() => check(candidate))} />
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
          .map((i) => <Line key={i.id} label={exampleText(i, i.title, tr)} action={() => open(i.id)} />)}
      {manage && (
        <>
          <Line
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
