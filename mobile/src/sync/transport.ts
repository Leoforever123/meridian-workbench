import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { equalBytes } from '@noble/ciphers/utils.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { fromByteArray, toByteArray } from 'base64-js';
import { isBridgeAddress } from '../../../src/shared/mobile';
import {
  bridgePath,
  aad,
  transcript,
  pairContext,
  sas,
  type Channel,
  type Envelope,
} from '../../../src/shared/bridge-wire';
import { random } from './random';

export type Access = {
  host: string;
  desktopId: string;
  sessionKey: string;
  deviceId: string;
  desktopName: string;
};
export class InvalidMutation extends Error {}
export function parseInvitation(text: string) {
  let code = text.trim();
  if (code.startsWith('meridian://pair?')) {
    const { searchParams: params, hash } = new URL(code);
    if (hash || ['host', 'port', 'invite'].some((key) => params.getAll(key).length !== 1))
      throw Error('请输入局域网、USB 或 Tailscale 邀请');
    code = params.get('host') + ':' + params.get('port') + '#' + params.get('invite');
  }
  const m = code.match(
    /^([\d.]+):(\d{1,5})#([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.([a-f0-9]{64})\.([a-f0-9]{64})$/,
  );
  if (!m || !isBridgeAddress(m[1]) || +m[2] < 1 || +m[2] > 65535)
    throw Error('请输入局域网、USB 或 Tailscale 邀请');
  return { host: 'http://' + m[1] + ':' + m[2], inviteId: m[3], inviteSecret: m[4], desktopId: m[5] };
}
function failure(status: number) {
  return Error(
    (
      {
        401: '设备已撤销，请重新配对',
        403: '无法验证请求，请检查邀请和设备时间',
        410: '二维码过期，请重新生成',
        429: '请求过多，稍后重试',
        409: 'PDF 版本已更新',
      } as Record<number, string>
    )[status] || '桌面请求失败 ' + status,
  );
}
async function exchange(
  host: string,
  channel: Channel,
  id: string,
  key: Uint8Array,
  payload: unknown,
  timeout = 15000,
) {
  const nonce = random(12);
  const header = { id, nonce: bytesToHex(nonce), timestamp: Date.now() };
  const box = chacha20poly1305(key, nonce, utf8ToBytes(aad(channel, header))).encrypt(
    utf8ToBytes(JSON.stringify(payload)),
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(host + bridgePath + channel, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      body: JSON.stringify({ ...header, box: fromByteArray(box) }),
      signal: controller.signal,
      redirect: 'error',
    });
    if (!response.ok) throw failure(response.status);
    const reply: Envelope = await response.json();
    if (
      reply.id !== id ||
      !Number.isSafeInteger(reply.timestamp) ||
      Math.abs(Date.now() - reply.timestamp) > 120000 ||
      !/^[0-9a-f]{24}$/.test(reply.nonce)
    )
      throw Error('响应无效');
    const bytes = chacha20poly1305(
      key,
      hexToBytes(reply.nonce),
      utf8ToBytes(aad(channel, reply, header.nonce)),
    ).decrypt(toByteArray(reply.box));
    if (channel === 'rpc' && bytes[0] === 0)
      return { result: { sha: bytesToHex(bytes.subarray(1, 33)), bytes: bytes.subarray(33) } };
    return JSON.parse(new TextDecoder().decode(bytes));
  } finally {
    clearTimeout(timer);
  }
}
export async function beginPairing(text: string, deviceName: string, platform: string) {
  const { host, inviteId, inviteSecret, desktopId } = parseInvitation(text);
  const key = hkdf(
    sha256,
    hexToBytes(inviteSecret),
    utf8ToBytes(inviteId),
    utf8ToBytes(pairContext(desktopId, inviteId)),
    32,
  );
  const clientNonce = bytesToHex(random(32));
  const { requestId, serverNonce, publicKey, signature } = await exchange(
    host,
    'pair/request',
    inviteId,
    key,
    { deviceName, platform, clientNonce },
  );
  const proof = utf8ToBytes(transcript(desktopId, inviteId, clientNonce, serverNonce));
  const pub = hexToBytes(publicKey);
  if (
    !equalBytes(sha256(pub), hexToBytes(desktopId)) ||
    !ed25519.verify(hexToBytes(signature), proof, pub, { zip215: false })
  )
    throw Error('无法验证桌面身份');
  const pollKey = hkdf(sha256, key, proof, utf8ToBytes('meridian/approval/v2'), 32);
  return {
    code: sas(hmac(sha256, key, proof)),
    async poll(): Promise<Access | undefined> {
      const r = await exchange(host, 'pair/poll', requestId, pollKey, {});
      if (r.status === 'rejected') throw Error('桌面拒绝配对');
      if (r.status === 'approved')
        return {
          host,
          desktopId,
          deviceId: r.deviceId,
          sessionKey: r.sessionKey,
          desktopName: r.desktopName,
        };
    },
  };
}
export async function rpc<T>(access: Access, path: string, data?: unknown): Promise<T> {
  const { result, error } = await exchange(
    access.host,
    'rpc',
    access.deviceId,
    hexToBytes(access.sessionKey),
    { path, data },
    /^(ai|pdf)\//.test(path) ? 90000 : 15000,
  );
  // Never drop a mutation based on an unauthenticated HTTP status.
  if (path === 'mutations' && [400, 413].includes(error))
    throw new InvalidMutation('操作需要处理 · ' + error);
  if (error) throw failure(error);
  return result;
}
