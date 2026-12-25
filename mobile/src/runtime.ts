import { upgradeStarterHubs } from './library';
import { openDatabaseSync } from 'expo-sqlite';
import * as Secure from 'expo-secure-store';
import * as Crypto from 'expo-crypto';
import { File, Paths } from 'expo-file-system';
import { Store } from './db/store';
import { localized, translator } from './i18n';
import { type Access, Bridge } from './sync/client';
import { request } from './sync/request';
import { publicUrl, publicGet } from './sync/feeds';
import {
  batchProvenance,
  content,
  extract,
  mediaPartIdentity,
  type Item,
  type Provenance,
  type Scope,
  type Paragraph,
} from './model';
import { equalBytes } from '@noble/ciphers/utils.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import { marked } from 'marked';
export const store = new Store(openDatabaseSync('meridian.sqlite'), () => Crypto.randomUUID());
upgradeStarterHubs(store);
export const tokenKey = 'meridian-access';
export const keyName = 'meridian-api';
export const uid = () => Crypto.randomUUID();
const language = () => store.pref('language', 'zh-CN');
const runtimeText = (key: string) => localized(key, translator(language()));
const runtimeError = (key: string) => Error(runtimeText(key));
let client: Bridge | undefined;
let running: Promise<unknown> | undefined;
export function bridge() {
  return client;
}
export async function connect(access?: Access) {
  if (access) {
    await running?.catch(() => {});
    await Secure.setItemAsync(tokenKey, JSON.stringify(access));
  }
  const key = await Secure.getItemAsync(tokenKey);
  const saved: Access | undefined = key ? JSON.parse(key) : undefined;
  if (saved?.sessionKey) {
    store.bindDevice(saved.deviceId);
    client = new Bridge(store, saved);
  }
  return client;
}
export async function sync() {
  if (!client) throw runtimeError('请先连接桌面');
  if (!running)
    running = client
      .synchronize()
      .then((s) =>
        store.save(
          'bridgeState',
          s.desktopName + ' · ' + s.aiEngine + ' · ' + new Date().toLocaleTimeString(language()),
        ),
      )
      .finally(() => (running = undefined));
  return running;
}
export function session(item: Item) {
  const partId = mediaPartIdentity(item.url),
    sessionId = uid();
  const baseUpdatedAt = store.progress(item.id, partId)?.updatedAt;
  let sequence = 0;
  return (positionSec: number, durationSec: number, resolveConflict = false) => {
    if (
      !durationSec ||
      positionSec < 0 ||
      positionSec > durationSec ||
      (durationSec <= 90 && (item.durationSec ?? 0) > 2 * durationSec)
    )
      return;
    store.checkpoint({
      itemId: item.id,
      partId,
      sessionId,
      sequence: ++sequence,
      deviceId: client?.access.deviceId ?? 'phone',
      positionSec,
      durationSec,
      baseUpdatedAt,
      recordedAt: new Date().toISOString(),
      resolveConflict,
    });
  };
}
export async function cachePdf(item: Item) {
  if (item.pdfUri && new File(item.pdfUri).exists) return item;
  let bytes: Uint8Array<ArrayBuffer>,
    expected = item.pdfSha256;
  if (item.remoteId && client) {
    const pdf = await client.api<{ bytes: Uint8Array<ArrayBuffer>; sha: string }>(
      'pdf/' + encodeURIComponent(item.remoteId) + (expected ? '?sha256=' + expected : ''),
    );
    bytes = pdf.bytes;
    expected ??= pdf.sha;
  } else {
    if (!item.pdfUrl) throw runtimeError('没有 PDF 地址，请打开原网页');
    const response = await publicGet(item.pdfUrl);
    if (!response.ok || Number(response.headers.get('content-length')) > 41943040)
      throw runtimeError('PDF 无法下载');
    bytes = new Uint8Array(await response.arrayBuffer());
  }
  if (bytes.length > 41943040 || String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-')
    throw runtimeError('PDF 无效');
  const hash = Array.from(
    new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes)),
  )
    .map((n) => n.toString(16).padStart(2, '0'))
    .join('');
  if (expected && !equalBytes(hexToBytes(expected), hexToBytes(hash)))
    throw runtimeError('PDF 版本已变更');
  if (client && item.remoteId) await client.detail(item).catch(() => {});
  const live = store.get(item.id);
  if (!live) throw runtimeError('来源已移除');
  const f = new File(Paths.document, hash + '.pdf');
  f.write(bytes);
  const updated = { ...live, pdfUri: f.uri, pdfSha256: hash };
  store.putItem(updated);
  return updated;
}
export function blocks(text: string): Paragraph[] {
  return marked
    .lexer(text, { gfm: true })
    .filter((t) => t.raw.trim())
    .map((t) => ({ source: t.raw.trim() }));
}
export type Result = { text: string; tag: Provenance };
export async function generate(
  kind: 'ask' | 'translate' | 'summarize',
  text: string,
  scope: string,
  question?: string,
  locale = language(),
): Promise<Result> {
  const send = { text: text.slice(0, 24000), question, targetLocale: locale };
  if (client) {
    try {
      const r = await client.api<{ text: string; provenance: string; modelId?: string }>(
        'ai/' + kind,
        send,
      );
      return {
        text: r.text,
        tag: { who: '桌面 ' + (r.modelId || r.provenance), scope, origin: '桌面实时' },
      };
    } catch {
      store.save('bridgeState', '桌面待重连');
    }
  }
  const key = store.pref('direct', false) && (await Secure.getItemAsync(keyName));
  if (key) {
    const model = store.pref('model', 'deepseek-chat');
    const r = await request(
      publicUrl(store.pref('endpoint', 'https://api.deepseek.com/chat/completions')),
      {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: 'system',
              content:
                (kind === 'translate'
                  ? 'Translate the JSON array of strings, preserving Markdown. Return a JSON array only.'
                  : kind === 'ask'
                    ? 'Answer the question using only this evidence.'
                    : 'Summarize only the supplied material.') +
                ' Language: ' +
                locale,
            },
            { role: 'user', content: JSON.stringify(send) },
          ],
        }),
        signal: AbortSignal.timeout(90000),
      },
    );
    if (!r.ok) throw runtimeError('直连请求失败 ' + r.status);
    return {
      text: (await r.json()).choices[0].message.content,
      tag: { who: '直连 ' + model, scope, origin: '直连生成' },
    };
  }
  if (kind !== 'summarize') throw runtimeError('请连接桌面或在资料库配置直连 API');
  return { text: extract(text), tag: { who: '本地提取', scope, origin: '本机生成' } };
}
export async function google(text: string, locale: string) {
  if (text.length > 4500) throw runtimeError('段落过长');
  if (!text.trim()) return text;
  const r = await publicGet(
    'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' +
      locale +
      '&dt=t&q=' +
      encodeURIComponent(text),
    AbortSignal.timeout(15000),
  );
  if (!r.ok) throw runtimeError('Google 翻译失败');
  return (await r.json())[0].map((s: string[]) => s[0]).join('') as string;
}
export async function translate(item: Item, locale: string) {
  const parts = blocks(content(item)),
    texts = parts.filter((p) => !/^(```|~~~|\$\$|\||---)/.test(p.source));
  const tags: Provenance[] = [];
  for (let i = 0; i < texts.length;) {
    let end = i + 1;
    while (end < texts.length && JSON.stringify(texts.slice(i, end + 1)).length < 5000) end++;
    const batch = texts.slice(i, end),
      payload = JSON.stringify(batch.map((p) => p.source));
    try {
      if (store.pref('fast', false) || payload.length > 12000) throw runtimeError('请选择翻译引擎');
      const result = await generate('translate', payload, '正文', undefined, locale);
      const values = JSON.parse(result.text.replace(/^```(?:json)?|```$/g, '').trim());
      if (
        !Array.isArray(values) ||
        values.length !== batch.length ||
        values.some((v) => typeof v !== 'string' || !v.trim())
      )
        throw runtimeError('译本不完整');
      batch.forEach((p, j) => (p.translated = values[j]));
      tags.push(result.tag);
    } catch (e) {
      if (!store.pref('fallback', false) && !store.pref('fast', false)) throw e;
      for (const p of batch) p.translated = await google(p.source, locale);
      tags.push({ who: 'Google Translate', scope: '正文', origin: '直连生成' });
    }
    i = end;
  }
  const tag = batchProvenance(tags);
  if (!tags.length || !store.translation(item, locale, { blocks: parts, provenance: tag }))
    throw runtimeError('内容已变更或没有可翻译的正文');
  return tag;
}
export function evidence(ctx: Scope) {
  const rows = ctx.ids.map((id) => store.get(id)).filter((i): i is Item => !!i);
  const limit = Math.floor(20000 / Math.max(1, rows.length));
  return rows
    .map((i, n) => {
      const page = i.pages?.find((p) => p.page === ctx.page);
      const seg = i.transcript
        ?.filter((s) => s.startSec !== null && s.startSec <= (ctx.timestampSec ?? -1))
        .at(-1);
      const text = ctx.page
        ? page?.text || runtimeText('仅有页图，无提取文本')
        : ctx.timestampSec !== undefined
          ? seg?.text || i.summaryText
          : ctx.anchor || content(i);
      return '[' + (n + 1) + '] ' + i.title + ' · r' + i.revision + '\n' + text.slice(0, limit);
    })
    .join('\n\n');
}
