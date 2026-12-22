import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { BridgeHealth, BridgeStatusState, MessagePlatform } from '../shared/types.js';

export interface ParsedDbusNotification {
  serial: number;
  senderBusName: string;
  appName: string;
  replacesId: number;
  appIcon: string;
  summary: string;
  body: string;
  actions: string[];
  hints: Record<string, string | number | boolean>;
  expireTimeout: number;
  receivedAt: string;
}

export interface ClassifiedImNotification {
  platform: MessagePlatform;
  bridgeType: 'dbus_passive';
  threadName: string;
  senderName: string;
  body: string;
  isRedacted: boolean;
  receivedAt: string;
  dedupeKey: string;
  meta: Record<string, unknown>;
}

const MAX_DBUS_HEADER_BYTES = 1024 * 1024;
const MAX_DBUS_BODY_BYTES = 16 * 1024 * 1024;

function alignUp(offset: number, alignment: number): number {
  const rem = offset % alignment;
  return rem === 0 ? offset : offset + (alignment - rem);
}

function stripNul(input: string): string {
  return input.includes('\u0000') ? input.replace(/\u0000/g, '') : input;
}

function readU32(buf: Buffer, pos: number, le: boolean): number {
  return le ? buf.readUInt32LE(pos) : buf.readUInt32BE(pos);
}

function readI32(buf: Buffer, pos: number, le: boolean): number {
  return le ? buf.readInt32LE(pos) : buf.readInt32BE(pos);
}

function dbusTypeAlignment(typeChar: string): number {
  switch (typeChar) {
    case 'y':
    case 'g':
    case 'v':
      return 1;
    case 'n':
    case 'q':
      return 2;
    case 'b':
    case 'i':
    case 'u':
    case 'h':
    case 's':
    case 'o':
    case 'a':
      return 4;
    case 'x':
    case 't':
    case 'd':
    case '(':
    case '{':
      return 8;
    default:
      throw new Error(`Unsupported D-Bus signature token: ${typeChar}`);
  }
}

/**
 * Extracts one complete D-Bus type signature starting at `sig[startIdx]`,
 * returning `[completeTypeSig, nextSigIdx]`.
 */
function consumeCompleteDbusSignature(sig: string, startIdx: number): [string, number] {
  if (startIdx >= sig.length) {
    throw new Error('Unexpected end of D-Bus type signature');
  }
  const ch = sig[startIdx]!;
  if (ch === 'a') {
    const [elemSig, nextIdx] = consumeCompleteDbusSignature(sig, startIdx + 1);
    return [`a${elemSig}`, nextIdx];
  }
  if (ch === '(' || ch === '{') {
    const closeCh = ch === '(' ? ')' : '}';
    let depth = 1;
    let i = startIdx + 1;
    while (i < sig.length && depth > 0) {
      if (sig[i] === ch) depth++;
      else if (sig[i] === closeCh) depth--;
      i++;
    }
    if (depth !== 0) {
      throw new Error(`Unbalanced container in D-Bus signature: ${sig}`);
    }
    return [sig.slice(startIdx, i), i];
  }
  // Verify valid primitive / variant code
  dbusTypeAlignment(ch);
  return [ch, startIdx + 1];
}

function readDbusString(
  buf: Buffer,
  offset: number,
  le: boolean,
  limit: number
): { value: string; nextPos: number } {
  const pos = alignUp(offset, 4);
  if (pos + 4 > limit) throw new Error('Truncated D-Bus string length');
  const byteLen = readU32(buf, pos, le);
  const strStart = pos + 4;
  const strEnd = strStart + byteLen;
  if (strEnd + 1 > limit) throw new Error('Truncated D-Bus string payload');
  if (buf[strEnd] !== 0) throw new Error('Missing NUL terminator on D-Bus string');
  const payload = buf.subarray(strStart, strEnd);
  if (payload.includes(0)) {
    throw new Error('Embedded NUL byte prohibited in D-Bus string');
  }
  return {
    value: payload.toString('utf8'),
    nextPos: strEnd + 1,
  };
}

function readDbusSignature(
  buf: Buffer,
  offset: number,
  limit: number
): { value: string; nextPos: number } {
  if (offset + 1 > limit) throw new Error('Truncated D-Bus signature length');
  const sigLen = buf[offset]!;
  const sigStart = offset + 1;
  const sigEnd = sigStart + sigLen;
  if (sigEnd + 1 > limit) throw new Error('Truncated D-Bus signature payload');
  if (buf[sigEnd] !== 0) throw new Error('Missing NUL terminator on D-Bus signature');
  const sigPayload = buf.subarray(sigStart, sigEnd);
  if (sigPayload.includes(0)) {
    throw new Error('Embedded NUL byte prohibited in D-Bus signature');
  }
  return {
    value: sigPayload.toString('ascii'),
    nextPos: sigEnd + 1,
  };
}

/**
 * Decodes primitive D-Bus values (`s`, `o`, `g`, `y`, `b`, `n`, `q`, `i`, `u`) or skips arbitrary
 * nested containers (`a...`, `(...)`, `{...}`, `v`) in exact D-Bus v1 wire alignment.
 */
function decodeOrSkipDbusValue(
  buf: Buffer,
  offset: number,
  completeSig: string,
  le: boolean,
  limit: number
): { primitive?: string | number | boolean; nextPos: number } {
  const head = completeSig[0]!;
  switch (head) {
    case 'y': {
      if (offset + 1 > limit) throw new Error('Truncated D-Bus byte');
      return { primitive: buf[offset]!, nextPos: offset + 1 };
    }
    case 'b': {
      const pos = alignUp(offset, 4);
      if (pos + 4 > limit) throw new Error('Truncated D-Bus boolean');
      const raw = readU32(buf, pos, le);
      if (raw !== 0 && raw !== 1) throw new Error(`Invalid D-Bus boolean value: ${raw}`);
      return { primitive: raw === 1, nextPos: pos + 4 };
    }
    case 'n': {
      const pos = alignUp(offset, 2);
      if (pos + 2 > limit) throw new Error('Truncated D-Bus int16');
      const v = le ? buf.readInt16LE(pos) : buf.readInt16BE(pos);
      return { primitive: v, nextPos: pos + 2 };
    }
    case 'q': {
      const pos = alignUp(offset, 2);
      if (pos + 2 > limit) throw new Error('Truncated D-Bus uint16');
      const v = le ? buf.readUInt16LE(pos) : buf.readUInt16BE(pos);
      return { primitive: v, nextPos: pos + 2 };
    }
    case 'i': {
      const pos = alignUp(offset, 4);
      if (pos + 4 > limit) throw new Error('Truncated D-Bus int32');
      return { primitive: readI32(buf, pos, le), nextPos: pos + 4 };
    }
    case 'u':
    case 'h': {
      const pos = alignUp(offset, 4);
      if (pos + 4 > limit) throw new Error('Truncated D-Bus uint32');
      return { primitive: readU32(buf, pos, le), nextPos: pos + 4 };
    }
    case 'x': {
      const pos = alignUp(offset, 8);
      if (pos + 8 > limit) throw new Error('Truncated D-Bus int64');
      const v = le ? buf.readBigInt64LE(pos) : buf.readBigInt64BE(pos);
      return { primitive: Number(v), nextPos: pos + 8 };
    }
    case 't': {
      const pos = alignUp(offset, 8);
      if (pos + 8 > limit) throw new Error('Truncated D-Bus uint64');
      const v = le ? buf.readBigUInt64LE(pos) : buf.readBigUInt64BE(pos);
      return { primitive: Number(v), nextPos: pos + 8 };
    }
    case 'd': {
      const pos = alignUp(offset, 8);
      if (pos + 8 > limit) throw new Error('Truncated D-Bus double');
      const v = le ? buf.readDoubleLE(pos) : buf.readDoubleBE(pos);
      return { primitive: v, nextPos: pos + 8 };
    }
    case 's':
    case 'o': {
      const res = readDbusString(buf, offset, le, limit);
      return { primitive: res.value, nextPos: res.nextPos };
    }
    case 'g': {
      const res = readDbusSignature(buf, offset, limit);
      return { primitive: res.value, nextPos: res.nextPos };
    }
    case 'v': {
      const sigRes = readDbusSignature(buf, offset, limit);
      const [innerSig, endIdx] = consumeCompleteDbusSignature(sigRes.value, 0);
      if (endIdx !== sigRes.value.length) {
        throw new Error(`Variant contains multiple complete types: ${sigRes.value}`);
      }
      return decodeOrSkipDbusValue(buf, sigRes.nextPos, innerSig, le, limit);
    }
    case 'a': {
      const lenPos = alignUp(offset, 4);
      if (lenPos + 4 > limit) throw new Error('Truncated D-Bus array length');
      const arrayByteLen = readU32(buf, lenPos, le);
      const elemSig = completeSig.slice(1);
      const elemAlign = dbusTypeAlignment(elemSig[0]!);
      // D-Bus wire spec: element alignment padding applies even when arrayByteLen === 0!
      const elemStart = alignUp(lenPos + 4, elemAlign);
      const elemEnd = elemStart + arrayByteLen;
      if (elemEnd > limit) throw new Error('Truncated D-Bus array payload');
      return { nextPos: elemEnd };
    }
    case '(':
    case '{': {
      let pos = alignUp(offset, 8);
      if (pos > limit) throw new Error('Truncated D-Bus struct alignment');
      const inner = completeSig.slice(1, -1);
      let sIdx = 0;
      while (sIdx < inner.length) {
        const [memberSig, nextIdx] = consumeCompleteDbusSignature(inner, sIdx);
        pos = decodeOrSkipDbusValue(buf, pos, memberSig, le, limit).nextPos;
        sIdx = nextIdx;
      }
      return { nextPos: pos };
    }
    default:
      throw new Error(`Unsupported D-Bus complete signature: ${completeSig}`);
  }
}

/**
 * Incremental length-prefixed D-Bus Wire Protocol v1 stream parser (`dbus-monitor --session --binary`).
 * Immune to multiline notification text, inner quotes, fake text-frame spoofing, and large icon buffers.
 */
export class DbusBinaryWireParser {
  private buffer: Buffer = Buffer.alloc(0);
  private discardRemainingBytes = 0;

  constructor(
    private readonly onNotification: (notif: ParsedDbusNotification) => void,
    private readonly onProtocolError?: (err: Error) => void
  ) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    let incoming = chunk;
    if (this.discardRemainingBytes > 0) {
      if (incoming.length <= this.discardRemainingBytes) {
        this.discardRemainingBytes -= incoming.length;
        return;
      }
      incoming = incoming.subarray(this.discardRemainingBytes);
      this.discardRemainingBytes = 0;
    }
    this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming]);

    while (this.buffer.length >= 16) {
      const endianByte = this.buffer[0]!;
      if (endianByte !== 0x6c && endianByte !== 0x42) {
        this.buffer = Buffer.alloc(0);
        this.onProtocolError?.(
          new Error(`Invalid D-Bus wire endianness byte: 0x${endianByte.toString(16)}`)
        );
        return;
      }
      const le = endianByte === 0x6c;
      const msgType = this.buffer[1]!;
      const protoVersion = this.buffer[3]!;
      if (protoVersion !== 1) {
        this.buffer = Buffer.alloc(0);
        this.onProtocolError?.(new Error(`Unsupported D-Bus protocol version: ${protoVersion}`));
        return;
      }

      const bodyLen = readU32(this.buffer, 4, le);
      const serial = readU32(this.buffer, 8, le);
      const headerFieldsLen = readU32(this.buffer, 12, le);
      const headerTotal = alignUp(16 + headerFieldsLen, 8);
      const totalFrameBytes = headerTotal + bodyLen;

      if (headerFieldsLen > MAX_DBUS_HEADER_BYTES || bodyLen > MAX_DBUS_BODY_BYTES) {
        this.onProtocolError?.(
          new Error(
            `D-Bus frame exceeds safety limits (header=${headerFieldsLen}, body=${bodyLen})`
          )
        );
        if (!Number.isSafeInteger(totalFrameBytes) || totalFrameBytes < 16) {
          this.buffer = Buffer.alloc(0);
          return;
        }
        if (this.buffer.length >= totalFrameBytes) {
          this.buffer =
            this.buffer.length === totalFrameBytes
              ? Buffer.alloc(0)
              : Buffer.from(this.buffer.subarray(totalFrameBytes));
          continue;
        }
        this.discardRemainingBytes = totalFrameBytes - this.buffer.length;
        this.buffer = Buffer.alloc(0);
        return;
      }

      if (this.buffer.length < totalFrameBytes) {
        // Wait for remaining bytes of this length-prefixed frame
        return;
      }

      const frame = this.buffer.subarray(0, totalFrameBytes);
      this.buffer =
        this.buffer.length === totalFrameBytes
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(totalFrameBytes));

      try {
        this.decodeCompleteFrame(frame, le, msgType, serial, headerFieldsLen, headerTotal, bodyLen);
      } catch (err) {
        this.onProtocolError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
    this.discardRemainingBytes = 0;
  }

  private decodeCompleteFrame(
    frame: Buffer,
    le: boolean,
    msgType: number,
    serial: number,
    headerFieldsLen: number,
    headerTotal: number,
    bodyLen: number
  ): void {
    // Only process METHOD_CALL (1); ignore METHOD_RETURN (2), ERROR (3), and SIGNAL (4)
    if (msgType !== 1) return;

    const headerEnd = 16 + headerFieldsLen;
    let pos = 16;
    let objPath = '';
    let iface = '';
    let member = '';
    let sender = '';
    let bodySignature = '';

    while (pos < headerEnd) {
      pos = alignUp(pos, 8);
      if (pos >= headerEnd) break;
      if (pos + 2 > headerEnd) throw new Error('Truncated D-Bus header field');
      const fieldCode = frame[pos]!;
      const sigRes = readDbusSignature(frame, pos + 1, headerEnd);
      const [valSig, nextIdx] = consumeCompleteDbusSignature(sigRes.value, 0);
      if (nextIdx !== sigRes.value.length) {
        throw new Error(`Invalid header variant signature: ${sigRes.value}`);
      }
      const valRes = decodeOrSkipDbusValue(frame, sigRes.nextPos, valSig, le, headerEnd);
      pos = valRes.nextPos;

      if (fieldCode === 1 && typeof valRes.primitive === 'string') objPath = valRes.primitive;
      else if (fieldCode === 2 && typeof valRes.primitive === 'string') iface = valRes.primitive;
      else if (fieldCode === 3 && typeof valRes.primitive === 'string') member = valRes.primitive;
      else if (fieldCode === 7 && typeof valRes.primitive === 'string') sender = valRes.primitive;
      else if (fieldCode === 8 && typeof valRes.primitive === 'string') {
        bodySignature = valRes.primitive;
      }
    }

    if (
      objPath !== '/org/freedesktop/Notifications' ||
      iface !== 'org.freedesktop.Notifications' ||
      member !== 'Notify'
    ) {
      return;
    }
    if (bodySignature && bodySignature !== 'susssasa{sv}i') {
      return;
    }

    const bodyLimit = headerTotal + bodyLen;
    let bPos = headerTotal;

    const appNameRes = readDbusString(frame, bPos, le, bodyLimit);
    bPos = alignUp(appNameRes.nextPos, 4);
    if (bPos + 4 > bodyLimit) throw new Error('Truncated Notify replaces_id');
    const replacesId = readU32(frame, bPos, le);
    bPos += 4;

    const appIconRes = readDbusString(frame, bPos, le, bodyLimit);
    const summaryRes = readDbusString(frame, appIconRes.nextPos, le, bodyLimit);
    const bodyRes = readDbusString(frame, summaryRes.nextPos, le, bodyLimit);
    bPos = alignUp(bodyRes.nextPos, 4);

    // Arg 6: actions (`as`)
    if (bPos + 4 > bodyLimit) throw new Error('Truncated Notify actions length');
    const actionsByteLen = readU32(frame, bPos, le);
    const actionsStart = alignUp(bPos + 4, 4);
    const actionsEnd = actionsStart + actionsByteLen;
    if (actionsEnd > bodyLimit) throw new Error('Truncated Notify actions payload');
    const actions: string[] = [];
    let aPos = actionsStart;
    while (aPos < actionsEnd) {
      const actRes = readDbusString(frame, aPos, le, actionsEnd);
      actions.push(actRes.value);
      aPos = actRes.nextPos;
    }

    // Arg 7: hints (`a{sv}`) — 8-byte dict-entry alignment applies even when hintsByteLen === 0!
    bPos = alignUp(actionsEnd, 4);
    if (bPos + 4 > bodyLimit) throw new Error('Truncated Notify hints length');
    const hintsByteLen = readU32(frame, bPos, le);
    const hintsStart = alignUp(bPos + 4, 8);
    const hintsEnd = hintsStart + hintsByteLen;
    if (hintsEnd > bodyLimit) throw new Error('Truncated Notify hints payload');

    const hints: Record<string, string | number | boolean> = {};
    const seenSecurityHintKeys = new Set<string>();
    let hPos = hintsStart;
    while (hPos < hintsEnd) {
      hPos = alignUp(hPos, 8);
      if (hPos >= hintsEnd) break;
      const keyRes = readDbusString(frame, hPos, le, hintsEnd);
      const vSigRes = readDbusSignature(frame, keyRes.nextPos, hintsEnd);
      const [vInnerSig, endIdx] = consumeCompleteDbusSignature(vSigRes.value, 0);
      if (endIdx !== vSigRes.value.length) {
        throw new Error(`Invalid hint variant signature: ${vSigRes.value}`);
      }
      const vValRes = decodeOrSkipDbusValue(frame, vSigRes.nextPos, vInnerSig, le, hintsEnd);
      if (keyRes.value === 'x-kde-origin-name' || keyRes.value === 'desktop-entry') {
        if (seenSecurityHintKeys.has(keyRes.value)) {
          // Duplicate security-sensitive dictionary keys are prohibited; permanently poison for this frame!
          hints[keyRes.value] = '__invalid_hint_variant__';
        } else {
          seenSecurityHintKeys.add(keyRes.value);
          const isValidDirectString =
            vInnerSig === 's' &&
            typeof vValRes.primitive === 'string' &&
            (keyRes.value === 'x-kde-origin-name'
              ? isValidOriginHintString(vValRes.primitive)
              : isCleanSingleLineIdentifier(vValRes.primitive));
          hints[keyRes.value] = isValidDirectString
            ? (vValRes.primitive as string)
            : '__invalid_hint_variant__';
        }
      } else if (vValRes.primitive !== undefined) {
        hints[keyRes.value] = vValRes.primitive;
      }
      hPos = vValRes.nextPos;
    }

    // Arg 8: expire_timeout (`i`)
    bPos = alignUp(hintsEnd, 4);
    if (bPos + 4 > bodyLimit) throw new Error('Truncated Notify expire_timeout');
    const expireTimeout = readI32(frame, bPos, le);

    this.onNotification({
      serial,
      senderBusName: sender,
      appName: appNameRes.value,
      replacesId,
      appIcon: appIconRes.value,
      summary: summaryRes.value,
      body: bodyRes.value,
      actions,
      hints,
      expireTimeout,
      receivedAt: new Date().toISOString(),
    });
  }
}

/**
 * Marshals a valid D-Bus v1 binary wire frame (`Notify` method call or arbitrary header/type)
 * for deterministic adversarial & streaming tests without requiring a live session bus.
 */
export function marshalDbusNotifyWireFrame(input: {
  endian?: 'l' | 'B';
  msgType?: number;
  serial?: number;
  sender?: string;
  path?: string;
  iface?: string;
  member?: string;
  appName: string;
  replacesId?: number;
  appIcon?: string;
  summary: string;
  body: string;
  actions?: string[];
  stringHints?: Record<string, string>;
  rawByteHint?: { key: string; bytes: Buffer };
  nestedStringVariantHint?: { key: string; value: string };
  extraHintEntries?: Array<
    | { key: string; kind: 's'; value: string }
    | { key: string; kind: 'ay'; bytes: Buffer }
    | { key: string; kind: 'vs'; value: string }
  >;
  expireTimeout?: number;
}): Buffer {
  const le = (input.endian ?? 'l') === 'l';
  const chunks: Buffer[] = [];
  let len = 0;

  const pushBuf = (b: Buffer) => {
    chunks.push(b);
    len += b.length;
  };
  const padTo = (align: number) => {
    const target = alignUp(len, align);
    if (target > len) pushBuf(Buffer.alloc(target - len, 0));
  };
  const writeU32 = (v: number) => {
    padTo(4);
    const b = Buffer.alloc(4);
    if (le) b.writeUInt32LE(v >>> 0, 0);
    else b.writeUInt32BE(v >>> 0, 0);
    pushBuf(b);
  };
  const writeI32 = (v: number) => {
    padTo(4);
    const b = Buffer.alloc(4);
    if (le) b.writeInt32LE(v, 0);
    else b.writeInt32BE(v, 0);
    pushBuf(b);
  };
  const writeStr = (s: string) => {
    const sb = Buffer.from(s, 'utf8');
    writeU32(sb.length);
    pushBuf(sb);
    pushBuf(Buffer.from([0]));
  };
  const writeSig = (sig: string) => {
    const sb = Buffer.from(sig, 'ascii');
    pushBuf(Buffer.from([sb.length]));
    pushBuf(sb);
    pushBuf(Buffer.from([0]));
  };

  // Build body independently (starts at 8-byte aligned offset 0)
  writeStr(input.appName);
  writeU32(input.replacesId ?? 0);
  writeStr(input.appIcon ?? '');
  writeStr(input.summary);
  writeStr(input.body);

  // actions `as`
  padTo(4);
  const actionsLenIdx = chunks.length;
  pushBuf(Buffer.alloc(4));
  const actionsStart = len;
  for (const act of input.actions ?? []) {
    writeStr(act);
  }
  const actionsByteLen = len - actionsStart;
  if (le) chunks[actionsLenIdx]!.writeUInt32LE(actionsByteLen, 0);
  else chunks[actionsLenIdx]!.writeUInt32BE(actionsByteLen, 0);

  // hints `a{sv}`
  padTo(4);
  const hintsLenIdx = chunks.length;
  pushBuf(Buffer.alloc(4));
  padTo(8);
  const hintsStart = len;
  for (const [k, v] of Object.entries(input.stringHints ?? {})) {
    padTo(8);
    writeStr(k);
    writeSig('s');
    writeStr(v);
  }
  if (input.rawByteHint) {
    padTo(8);
    writeStr(input.rawByteHint.key);
    writeSig('ay');
    writeU32(input.rawByteHint.bytes.length);
    pushBuf(input.rawByteHint.bytes);
  }
  if (input.nestedStringVariantHint) {
    padTo(8);
    writeStr(input.nestedStringVariantHint.key);
    writeSig('v');
    writeSig('s');
    writeStr(input.nestedStringVariantHint.value);
  }
  for (const entry of input.extraHintEntries ?? []) {
    padTo(8);
    writeStr(entry.key);
    if (entry.kind === 's') {
      writeSig('s');
      writeStr(entry.value);
    } else if (entry.kind === 'ay') {
      writeSig('ay');
      writeU32(entry.bytes.length);
      pushBuf(entry.bytes);
    } else {
      writeSig('v');
      writeSig('s');
      writeStr(entry.value);
    }
  }
  const hintsByteLen = len - hintsStart;
  if (le) chunks[hintsLenIdx]!.writeUInt32LE(hintsByteLen, 0);
  else chunks[hintsLenIdx]!.writeUInt32BE(hintsByteLen, 0);

  writeI32(input.expireTimeout ?? -1);
  const bodyBuf = Buffer.concat(chunks);

  // Build header
  chunks.length = 0;
  len = 0;
  pushBuf(
    Buffer.from([
      le ? 0x6c : 0x42,
      input.msgType ?? 1,
      0x00,
      0x01,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    ])
  );
  if (le) {
    chunks[0]!.writeUInt32LE(bodyBuf.length, 4);
    chunks[0]!.writeUInt32LE((input.serial ?? 1) >>> 0, 8);
  } else {
    chunks[0]!.writeUInt32BE(bodyBuf.length, 4);
    chunks[0]!.writeUInt32BE((input.serial ?? 1) >>> 0, 8);
  }

  const headerFields: Array<[number, string, string]> = [
    [1, 'o', input.path ?? '/org/freedesktop/Notifications'],
    [2, 's', input.iface ?? 'org.freedesktop.Notifications'],
    [3, 's', input.member ?? 'Notify'],
    [7, 's', input.sender ?? ':1.42'],
    [8, 'g', 'susssasa{sv}i'],
  ];
  for (const [code, sig, val] of headerFields) {
    padTo(8);
    pushBuf(Buffer.from([code]));
    writeSig(sig);
    if (sig === 'g') writeSig(val);
    else writeStr(val);
  }
  const headerFieldsByteLen = len - 16;
  if (le) chunks[0]!.writeUInt32LE(headerFieldsByteLen, 12);
  else chunks[0]!.writeUInt32BE(headerFieldsByteLen, 12);
  padTo(8);

  return Buffer.concat([...chunks, bodyBuf]);
}

// ── Text-Mode `dbus-monitor` Fallback Parser (for text fixtures & log audits) ─

// Matches all top-level header forms emitted by `/usr/bin/dbus-monitor` (`dbus-tool-common.c:print_message`):
// - `method call` / `signal` (including broadcast `destination=(null destination)` and `(null sender)`):
//     `<type> [time=<sec.usec>] sender=<s|(null sender)> -> destination=<d|(null destination)> serial=<u32> path=<p>; interface=<i>; member=<m>`
// - `method return`:
//     `method return [time=<sec.usec>] sender=<...> -> destination=<...> serial=<u32> reply_serial=<u32>`
// - `error`:
//     `error [time=<sec.usec>] sender=<...> -> destination=<...> [serial=<u32>] error_name=<name> reply_serial=<u32>`
function endsWithUnescapedQuote(str: string, openPrefixLen: number): boolean {
  if (str.length <= openPrefixLen || !str.endsWith('"')) return false;
  let backslashes = 0;
  for (let i = str.length - 2; i >= openPrefixLen && str[i] === '\\'; i--) {
    backslashes++;
  }
  return backslashes % 2 === 0;
}

// 1. `TEXT_BOUNDARY_HEADER_RE`: Broad structural boundary detector for ALL top-level `dbus-monitor` message headers
//    (`method call`, `method return`, `signal` including broadcast `destination=(null destination)`, and `error` with `error_name=...`),
//    tolerating noncanonical separator whitespace (`;  interface=`, `;\tinterface=`, `;member=`) so intervening frames ALWAYS isolate notifications.
const TEXT_BOUNDARY_HEADER_RE =
  /^(method call|method return|signal|error|\(unknown message type\))\s+(?:time=\d+(?:\.\d+)?\s+)?sender=(?:\(null sender\)|\S+)\s+->\s+destination=(?:\(null destination\)|\S+)\s+(?:serial=\d+(?:\s+reply_serial=\d+)?(?:\s+path=[^;]+;\s*interface=[^;]+;\s*member=.+)?|(?:serial=\d+\s+)?error_name=(?:\(null\)|\S+)\s+reply_serial=\d+)$/;

// 2. `STRICT_NOTIFY_ADMISSION_RE`: Exact literal admission gate for `org.freedesktop.Notifications.Notify` `method call` headers
//    (zero leading/trailing/padded whitespace allowed on `path`, `interface`, or `member`).
const STRICT_NOTIFY_ADMISSION_RE =
  /^method call\s+(?:time=(\d+(?:\.\d+)?)\s+)?sender=(\(null sender\)|\S+)\s+->\s+destination=(\(null destination\)|\S+)\s+serial=(\d+)\s+path=\/org\/freedesktop\/Notifications; interface=org\.freedesktop\.Notifications; member=Notify$/;

type ParsedTextVariantValue =
  | { kind: 'direct_string'; value: string; singleLine: boolean }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'number'; value: number }
  | { kind: 'other' };

// Rejects ambiguous structural D-Bus string-field openings encountered on continuation lines of an unclosed string literal
// (including arbitrarily nested `variant` prefixes, e.g. `variant variant string "`).
const AMBIGUOUS_CONTINUATION_FIELD_OPEN_RE =
  /^ {3,}(?:variant\s+)*(?:string|object path|signature|array of bytes) "/;

const MAX_TEXT_FRAME_LINES = 8192;

type IncrementalPhase =
  | 'expect_app_name'
  | 'expect_replaces_id'
  | 'expect_app_icon'
  | 'expect_summary'
  | 'expect_body'
  | 'expect_actions_open'
  | 'in_actions'
  | 'expect_hints_open'
  | 'in_hints'
  | 'expect_hint_key'
  | 'expect_hint_variant'
  | 'expect_hint_close_paren'
  | 'in_variant_container'
  | 'expect_expire_timeout'
  | 'complete'
  | 'invalid';

interface OpenStringState {
  accumParts: string[];
  hasNul: boolean;
  isBody: boolean;
  allowNulSuffix: boolean;
  lineCount: number;
  hadBoundaryInside: boolean;
  onComplete: (parts: string[], singleLine: boolean, hadBoundary: boolean) => void;
}

interface ContainerFrame {
  kind:
    | 'array'
    | 'struct'
    | 'bytes_hex'
    | 'dict_key'
    | 'dict_key_active'
    | 'dict_val'
    | 'dict_val_active'
    | 'dict_close';
  indent: string;
}

/**
 * True end-to-end `O(N)` linear incremental streaming push parser for `dbus-monitor --session` text output frames
 * (`org.freedesktop.Notifications.Notify` `(susssasa{sv}i)`):
 * - Searches only newly appended bytes for `\n` (`partialLineChunks`) so 1-byte streaming is strictly `O(N)`.
 * - Preserves decoded `bodyDecodedParts` across tentative body reopens (`O(1)` reopen without re-unescaping prior lines).
 * - Preserves incremental lexer & container-stack grammar state across incoming lines (zero prefix re-scans).
 * - Scopes tentative top-level header replay strictly to the currently open string literal and retires it immediately upon close.
 */
export class DbusTextNotifyParser {
  public stringLexSteps = 0;
  public structuralLineSteps = 0;
  public unescapedCharCount = 0;
  public newlineSearchSpan = 0;

  private decoder = new StringDecoder('utf8');
  private partialLineChunks: string[] = [];
  // Reversed replay stack: top of stack (`pop()`) is always the next replayed line (`O(1)` prepend & pop!).
  private replayRevStack: string[] = [];
  private incomingFifo: string[] = [];
  private incomingHead = 0;
  private processingQueue = false;

  private currentHeader: {
    timeSec: number;
    sender: string;
    serial: number;
  } | null = null;
  private phase: IncrementalPhase = 'expect_app_name';
  private frameLineCount = 0;
  private currentFramePoisoned = false;

  private openString: OpenStringState | null = null;
  private stringReplayQueue: string[] | null = null;

  private appName = '';
  private replacesId = 0;
  private appIcon = '';
  private summary = '';
  private bodyDecodedParts: string[] = [];
  private bodyClosedWithBoundary = false;
  private actions: string[] = [];
  private hints: Record<string, string | number | boolean> = {};
  private seenSecurityHintKeys = new Set<string>();
  private hintEntryCount = 0;
  private pendingHintKey = '';
  private containerStack: ContainerFrame[] = [];
  private expireTimeout = -1;

  constructor(private readonly onNotification: (notif: ParsedDbusNotification) => void) {}

  push(chunk: string | Buffer): void {
    const piece = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (piece.length > 0) {
      this.consumeDecodedPiece(piece);
    }
  }

  /**
   * End-of-stream flush: drains trailing UTF-8 decoder state and finalizes any completed frame
   * (or replays buffered boundaries if an outer frame remained unclosed at EOF).
   */
  flush(): void {
    const trailing = this.decoder.end();
    this.decoder = new StringDecoder('utf8');
    if (trailing.length > 0) {
      this.consumeDecodedPiece(trailing);
    }
    if (this.partialLineChunks.length > 0) {
      let lastLine =
        this.partialLineChunks.length === 1
          ? this.partialLineChunks[0]!
          : this.partialLineChunks.join('');
      this.partialLineChunks.length = 0;
      if (lastLine.endsWith('\r')) {
        lastLine = lastLine.slice(0, -1);
      }
      this.enqueueLine(lastLine);
    }
    this.finalizeAtEof();
  }

  private consumeDecodedPiece(piece: string): void {
    this.newlineSearchSpan += piece.length;
    let start = 0;
    let nl = piece.indexOf('\n', start);
    while (nl >= 0) {
      const seg = piece.slice(start, nl);
      let fullLine: string;
      if (this.partialLineChunks.length === 0) {
        fullLine = seg;
      } else {
        if (seg.length > 0) this.partialLineChunks.push(seg);
        fullLine = this.partialLineChunks.join('');
        this.partialLineChunks.length = 0;
      }
      if (fullLine.endsWith('\r')) {
        fullLine = fullLine.slice(0, -1);
      }
      this.enqueueLine(fullLine);
      start = nl + 1;
      nl = piece.indexOf('\n', start);
    }
    if (start < piece.length) {
      this.partialLineChunks.push(start === 0 ? piece : piece.slice(start));
    }
  }

  private prependReplayLines(linesToReplay: string[]): void {
    for (let i = linesToReplay.length - 1; i >= 0; i--) {
      this.replayRevStack.push(linesToReplay[i]!);
    }
  }

  private enqueueLine(line: string): void {
    this.incomingFifo.push(line);
    this.drainQueue();
  }

  private drainQueue(): void {
    if (this.processingQueue) return;
    this.processingQueue = true;
    try {
      while (
        this.replayRevStack.length > 0 ||
        this.incomingHead < this.incomingFifo.length
      ) {
        let next: string;
        if (this.replayRevStack.length > 0) {
          next = this.replayRevStack.pop()!;
        } else {
          next = this.incomingFifo[this.incomingHead]!;
          this.incomingHead += 1;
          if (this.incomingHead === this.incomingFifo.length) {
            this.incomingFifo.length = 0;
            this.incomingHead = 0;
          }
        }
        this.stepSingleLine(next);
      }
    } finally {
      this.processingQueue = false;
    }
  }

  private finalizeAtEof(): void {
    while (this.currentHeader) {
      if (!this.currentFramePoisoned && this.openString === null && this.phase === 'complete') {
        this.emitCompletedAndReset();
        return;
      }
      if (this.stringReplayQueue && this.stringReplayQueue.length > 0) {
        const toReplay = this.stringReplayQueue;
        this.resetCurrentFrame();
        this.prependReplayLines(toReplay);
        this.drainQueue();
        continue;
      }
      this.resetCurrentFrame();
      return;
    }
  }

  private isTopLevelBoundaryLine(line: string): boolean {
    if (line.startsWith(' ') || line.startsWith('\t')) return false;
    const boundaryProbe = line.includes('\u0000') ? line.replace(/\u0000/g, '') : line;
    return TEXT_BOUNDARY_HEADER_RE.test(boundaryProbe);
  }

  private matchStrictNotifyAdmission(line: string): RegExpMatchArray | null {
    if (line.startsWith(' ') || line.startsWith('\t')) return null;
    const probe = line.includes('\u0000') ? line.replace(/\u0000/g, '') : line;
    return probe.match(STRICT_NOTIFY_ADMISSION_RE);
  }

  private resetCurrentFrame(): void {
    this.currentHeader = null;
    this.phase = 'expect_app_name';
    this.frameLineCount = 0;
    this.currentFramePoisoned = false;
    this.openString = null;
    this.stringReplayQueue = null;
    this.appName = '';
    this.replacesId = 0;
    this.appIcon = '';
    this.summary = '';
    this.bodyDecodedParts = [];
    this.bodyClosedWithBoundary = false;
    this.actions = [];
    this.hints = {};
    this.seenSecurityHintKeys = new Set<string>();
    this.hintEntryCount = 0;
    this.pendingHintKey = '';
    this.containerStack = [];
    this.expireTimeout = -1;
  }

  private abortCurrentFrameAndReplay(): void {
    const toReplay = this.stringReplayQueue;
    this.resetCurrentFrame();
    if (toReplay && toReplay.length > 0) {
      this.prependReplayLines(toReplay);
    }
  }

  private markInvalid(): void {
    if (this.stringReplayQueue && this.stringReplayQueue.length > 0) {
      this.abortCurrentFrameAndReplay();
      return;
    }
    this.openString = null;
    this.stringReplayQueue = null;
    this.phase = 'invalid';
  }

  private emitCompletedAndReset(): void {
    if (!this.currentHeader) return;
    const hdr = this.currentHeader;
    const wasPoisoned = this.currentFramePoisoned;
    const finalBody =
      this.bodyDecodedParts.length === 1
        ? this.bodyDecodedParts[0]!
        : this.bodyDecodedParts.join('\n');
    const notif: ParsedDbusNotification = {
      serial: hdr.serial,
      senderBusName: hdr.sender,
      appName: this.appName,
      replacesId: this.replacesId,
      appIcon: this.appIcon,
      summary: this.summary,
      body: finalBody,
      actions: [...this.actions],
      hints: { ...this.hints },
      expireTimeout: this.expireTimeout,
      receivedAt: new Date().toISOString(),
    };
    this.resetCurrentFrame();
    if (wasPoisoned) return;
    this.onNotification(notif);
  }

  private stepSingleLine(line: string): void {
    this.structuralLineSteps += 1;

    if (!this.currentHeader) {
      const m = this.matchStrictNotifyAdmission(line);
      if (m) {
        this.resetCurrentFrame();
        this.currentHeader = {
          timeSec: Number(m[1] ?? 0),
          sender: m[2]!,
          serial: Number(m[4]),
        };
        this.phase = 'expect_app_name';
        this.currentFramePoisoned = line.includes('\u0000');
      }
      return;
    }

    const isBoundary = this.isTopLevelBoundaryLine(line);

    if (this.openString !== null) {
      if (isBoundary) {
        if (this.currentFramePoisoned && this.stringReplayQueue === null) {
          this.resetCurrentFrame();
          this.stepSingleLine(line);
          return;
        }
        if (this.stringReplayQueue === null) {
          this.stringReplayQueue = [];
        }
        this.openString.hadBoundaryInside = true;
      }
      if (this.stringReplayQueue !== null) {
        this.stringReplayQueue.push(line);
        if (this.stringReplayQueue.length > MAX_TEXT_FRAME_LINES) {
          this.abortCurrentFrameAndReplay();
          return;
        }
      }
      this.frameLineCount += 1;
      if (this.frameLineCount > MAX_TEXT_FRAME_LINES) {
        this.abortCurrentFrameAndReplay();
        return;
      }
      if (line.includes('\u0000') && this.stringReplayQueue === null) {
        this.currentFramePoisoned = true;
      }
      this.feedOpenStringContinuationLine(line);
      return;
    }

    // Outside an open string literal: any column-0 top-level D-Bus header immediately finalizes `'complete'`
    // or discards an incomplete/poisoned/invalid frame!
    if (isBoundary) {
      if (!this.currentFramePoisoned && this.phase === 'complete') {
        this.emitCompletedAndReset();
      } else {
        this.resetCurrentFrame();
      }
      this.stepSingleLine(line);
      return;
    }

    if (line.includes('\u0000')) {
      this.currentFramePoisoned = true;
    }
    this.frameLineCount += 1;
    if (this.frameLineCount > MAX_TEXT_FRAME_LINES) {
      this.resetCurrentFrame();
      return;
    }

    if (this.phase === 'invalid') {
      return;
    }

    switch (this.phase) {
      case 'expect_app_name': {
        this.startQuotedStringOnLine(line, '   string "', false, false, (parts) => {
          this.appName = parts.length === 1 ? parts[0]! : parts.join('\n');
          this.phase = 'expect_replaces_id';
        });
        return;
      }

      case 'expect_replaces_id': {
        const um = line.match(/^   uint32 (\d+)$/);
        if (!um) {
          this.markInvalid();
          return;
        }
        this.replacesId = Number(um[1]);
        this.phase = 'expect_app_icon';
        return;
      }

      case 'expect_app_icon': {
        this.startQuotedStringOnLine(line, '   string "', false, false, (parts) => {
          this.appIcon = parts.length === 1 ? parts[0]! : parts.join('\n');
          this.phase = 'expect_summary';
        });
        return;
      }

      case 'expect_summary': {
        this.startQuotedStringOnLine(line, '   string "', false, false, (parts) => {
          this.summary = parts.length === 1 ? parts[0]! : parts.join('\n');
          this.phase = 'expect_body';
        });
        return;
      }

      case 'expect_body': {
        this.startQuotedStringOnLine(
          line,
          '   string "',
          true,
          false,
          (parts, _single, hadBoundary) => {
            this.bodyDecodedParts = parts;
            this.bodyClosedWithBoundary = hadBoundary;
            this.phase = 'expect_actions_open';
          }
        );
        return;
      }

      case 'expect_actions_open': {
        if (line === '   array [') {
          this.phase = 'in_actions';
          return;
        }
        // Unescaped EOL quote mid-body followed by ordinary non-header body text: resume open body in O(1)
        // without re-unescaping or re-joining previously decoded body lines!
        if (!this.bodyClosedWithBoundary && !AMBIGUOUS_CONTINUATION_FIELD_OPEN_RE.test(line)) {
          this.reopenUnescapedBodyWith('"', line);
          return;
        }
        this.markInvalid();
        return;
      }

      case 'in_actions': {
        if (line === '   ]') {
          this.phase = 'expect_hints_open';
          return;
        }
        this.startQuotedStringOnLine(line, '      string "', false, false, (parts) => {
          this.actions.push(parts.length === 1 ? parts[0]! : parts.join('\n'));
          this.phase = 'in_actions';
        });
        return;
      }

      case 'expect_hints_open': {
        if (line === '   array [') {
          this.phase = 'in_hints';
          return;
        }
        this.markInvalid();
        return;
      }

      case 'in_hints': {
        if (line === '   ]') {
          this.phase = 'expect_expire_timeout';
          return;
        }
        if (line === '      dict entry(') {
          this.phase = 'expect_hint_key';
          return;
        }
        this.markInvalid();
        return;
      }

      case 'expect_hint_key': {
        this.startQuotedStringOnLine(line, '         string "', false, false, (parts) => {
          this.pendingHintKey = parts.length === 1 ? parts[0]! : parts.join('\n');
          this.phase = 'expect_hint_variant';
        });
        return;
      }

      case 'expect_hint_variant': {
        const vm = line.match(/^(         variant\s+)/);
        if (!vm) {
          this.markInvalid();
          return;
        }
        let isDirectTop = true;
        let curPrefix = vm[1]!;
        let rest = line.slice(curPrefix.length);
        while (true) {
          const nestedVm = rest.match(/^variant\s+/);
          if (!nestedVm) break;
          isDirectTop = false;
          curPrefix += nestedVm[0];
          rest = line.slice(curPrefix.length);
        }
        this.startValuePayloadOnLine(line, curPrefix, '         ', isDirectTop);
        return;
      }

      case 'expect_hint_close_paren': {
        if (line !== '      )') {
          this.markInvalid();
          return;
        }
        this.phase = 'in_hints';
        return;
      }

      case 'in_variant_container': {
        this.stepVariantContainerLine(line);
        return;
      }

      case 'expect_expire_timeout': {
        const em = line.match(/^   int32 (-?\d+)$/);
        if (!em) {
          this.markInvalid();
          return;
        }
        this.expireTimeout = Number(em[1]);
        this.phase = 'complete';
        return;
      }

      case 'complete': {
        // M2 fake-tail recovery: an unescaped quote + `   array [\n   ]\n   array [\n   ]\n   int32 <n>` inside
        // an unescaped multiline `body` followed by non-header body continuation lines!
        if (
          !this.bodyClosedWithBoundary &&
          this.actions.length === 0 &&
          this.hintEntryCount === 0 &&
          !AMBIGUOUS_CONTINUATION_FIELD_OPEN_RE.test(line)
        ) {
          const fakeTailDecodedSuffix = `"\n   array [\n   ]\n   array [\n   ]\n   int32 ${this.expireTimeout}`;
          this.reopenUnescapedBodyWith(fakeTailDecodedSuffix, line);
          return;
        }
        this.markInvalid();
        return;
      }
    }
  }

  private reopenUnescapedBodyWith(restoredDecodedSuffix: string, nextLine: string): void {
    const parts = this.bodyDecodedParts;
    if (parts.length > 0) {
      parts[parts.length - 1] = `${parts[parts.length - 1]!}${restoredDecodedSuffix}`;
    } else {
      parts.push(restoredDecodedSuffix);
    }
    this.openString = {
      accumParts: parts,
      hasNul: this.currentFramePoisoned,
      isBody: true,
      allowNulSuffix: false,
      lineCount: parts.length,
      hadBoundaryInside: false,
      onComplete: (doneParts, _single, hadBoundary) => {
        this.bodyDecodedParts = doneParts;
        this.bodyClosedWithBoundary = hadBoundary;
        this.phase = 'expect_actions_open';
      },
    };
    this.feedOpenStringContinuationLine(nextLine);
  }

  private recordTopHintValue(val: ParsedTextVariantValue): void {
    const key = this.pendingHintKey;
    this.hintEntryCount += 1;
    const isSecuritySensitiveKey = key === 'x-kde-origin-name' || key === 'desktop-entry';
    if (isSecuritySensitiveKey) {
      if (this.seenSecurityHintKeys.has(key)) {
        this.hints[key] = '__invalid_hint_variant__';
      } else {
        this.seenSecurityHintKeys.add(key);
        if (val.kind === 'direct_string' && val.singleLine) {
          const isValid =
            key === 'x-kde-origin-name'
              ? isValidOriginHintString(val.value)
              : isCleanSingleLineIdentifier(val.value);
          this.hints[key] = isValid ? val.value : '__invalid_hint_variant__';
        } else {
          this.hints[key] = '__invalid_hint_variant__';
        }
      }
    } else if (val.kind === 'direct_string') {
      this.hints[key] = val.value;
    } else if (val.kind === 'boolean') {
      this.hints[key] = val.value;
    } else if (val.kind === 'number') {
      this.hints[key] = val.value;
    }
    this.phase = 'expect_hint_close_paren';
  }

  private onContainerChildValueCompleted(): void {
    if (this.containerStack.length === 0) {
      this.recordTopHintValue({ kind: 'other' });
      return;
    }
    const top = this.containerStack[this.containerStack.length - 1]!;
    if (top.kind === 'dict_key_active') {
      top.kind = 'dict_val';
    } else if (top.kind === 'dict_val_active') {
      top.kind = 'dict_close';
    }
    this.phase = 'in_variant_container';
  }

  private stepVariantContainerLine(line: string): void {
    if (this.containerStack.length === 0) {
      this.markInvalid();
      return;
    }
    const top = this.containerStack[this.containerStack.length - 1]!;
    if (top.kind === 'array' || top.kind === 'struct') {
      const closeLine = `${top.indent}${top.kind === 'array' ? ']' : '}'}`;
      if (line === closeLine) {
        this.containerStack.pop();
        this.onContainerChildValueCompleted();
        return;
      }
      const childIndent = `${top.indent}   `;
      this.startNestedContainerValueOnLine(line, childIndent);
      return;
    }

    if (top.kind === 'bytes_hex') {
      const closeLine = `${top.indent}]`;
      if (line === closeLine) {
        this.containerStack.pop();
        this.onContainerChildValueCompleted();
        return;
      }
      if (/^ +[0-9a-fA-F]{2}(?: [0-9a-fA-F]{2})*\s*$/.test(line)) {
        return;
      }
      this.markInvalid();
      return;
    }

    if (top.kind === 'dict_key') {
      top.kind = 'dict_key_active';
      this.startNestedContainerValueOnLine(line, `${top.indent}   `);
      return;
    }

    if (top.kind === 'dict_val') {
      top.kind = 'dict_val_active';
      this.startNestedContainerValueOnLine(line, `${top.indent}   `);
      return;
    }

    if (top.kind === 'dict_close') {
      if (line !== `${top.indent})`) {
        this.markInvalid();
        return;
      }
      this.containerStack.pop();
      this.onContainerChildValueCompleted();
      return;
    }

    this.markInvalid();
  }

  private startNestedContainerValueOnLine(line: string, indent: string): void {
    if (!line.startsWith(indent)) {
      this.markInvalid();
      return;
    }
    let curPrefix = indent;
    let rest = line.slice(curPrefix.length);
    while (true) {
      const vm = rest.match(/^variant\s+/);
      if (!vm) break;
      curPrefix += vm[0];
      rest = line.slice(curPrefix.length);
    }
    this.startValuePayloadOnLine(line, curPrefix, indent, false);
  }

  private startValuePayloadOnLine(
    line: string,
    linePrefix: string,
    containerIndent: string,
    isTopVariant: boolean
  ): void {
    if (!line.startsWith(linePrefix)) {
      this.markInvalid();
      return;
    }
    const rest = line.slice(linePrefix.length);
    const finishValue = (val: ParsedTextVariantValue) => {
      if (this.containerStack.length === 0) {
        this.recordTopHintValue(val);
      } else {
        this.onContainerChildValueCompleted();
      }
    };

    if (rest.startsWith('string "')) {
      this.startQuotedStringOnLine(
        line,
        `${linePrefix}string "`,
        false,
        false,
        (parts, singleLine) => {
          const val = parts.length === 1 ? parts[0]! : parts.join('\n');
          finishValue(
            isTopVariant ? { kind: 'direct_string', value: val, singleLine } : { kind: 'other' }
          );
        }
      );
      return;
    }

    if (rest.startsWith('object path "') || rest.startsWith('signature "')) {
      const kw = rest.startsWith('object path "') ? 'object path "' : 'signature "';
      this.startQuotedStringOnLine(line, `${linePrefix}${kw}`, false, false, () => {
        finishValue({ kind: 'other' });
      });
      return;
    }

    if (rest.startsWith('array of bytes "')) {
      this.startQuotedStringOnLine(
        line,
        `${linePrefix}array of bytes "`,
        false,
        true,
        () => {
          finishValue({ kind: 'other' });
        }
      );
      return;
    }

    if (rest.startsWith('boolean ')) {
      const bm = rest.match(/^boolean\s+(true|false)$/);
      if (!bm) {
        this.markInvalid();
        return;
      }
      finishValue(
        isTopVariant ? { kind: 'boolean', value: bm[1] === 'true' } : { kind: 'other' }
      );
      return;
    }

    const nm = rest.match(
      /^(?:byte|int16|uint16|int32|uint32|int64|uint64|double)\s+([-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?)$/
    );
    if (nm) {
      const num = Number(nm[1]);
      if (!Number.isFinite(num)) {
        this.markInvalid();
        return;
      }
      finishValue(isTopVariant ? { kind: 'number', value: num } : { kind: 'other' });
      return;
    }

    if (rest === 'array [' || rest === 'struct {') {
      this.containerStack.push({
        kind: rest === 'array [' ? 'array' : 'struct',
        indent: containerIndent,
      });
      this.phase = 'in_variant_container';
      return;
    }

    if (rest === 'array of bytes [') {
      this.containerStack.push({
        kind: 'bytes_hex',
        indent: containerIndent,
      });
      this.phase = 'in_variant_container';
      return;
    }

    if (rest === 'dict entry(') {
      this.containerStack.push({
        kind: 'dict_key',
        indent: containerIndent,
      });
      this.phase = 'in_variant_container';
      return;
    }

    this.markInvalid();
  }

  private startQuotedStringOnLine(
    line: string,
    openPrefix: string,
    isBody: boolean,
    allowNulSuffix: boolean,
    onComplete: (parts: string[], singleLine: boolean, hadBoundary: boolean) => void
  ): void {
    this.stringLexSteps += 1;
    if (!line.startsWith(openPrefix)) {
      this.markInvalid();
      return;
    }

    if (isBody) {
      if (endsWithUnescapedQuote(line, openPrefix.length)) {
        const rawSlice = line.slice(openPrefix.length, -1);
        onComplete([this.unescapeTextMonitorString(rawSlice)], true, false);
        return;
      }
      const rawOpen = line.slice(openPrefix.length);
      const firstDecoded = this.unescapeTextMonitorString(rawOpen);
      this.openString = {
        accumParts: [firstDecoded],
        hasNul: firstDecoded.includes('\u0000'),
        isBody: true,
        allowNulSuffix: false,
        lineCount: 1,
        hadBoundaryInside: false,
        onComplete,
      };
      this.stringReplayQueue = null;
      return;
    }

    const outSegs: string[] = [];
    let col = openPrefix.length;
    this.unescapedCharCount += line.length - col;
    while (col < line.length) {
      const runStart = col;
      while (col < line.length && line[col] !== '\\' && line[col] !== '"') {
        col += 1;
      }
      if (col > runStart) {
        outSegs.push(line.slice(runStart, col));
      }
      if (col >= line.length) break;
      const ch = line[col]!;
      if (ch === '\\') {
        if (col + 1 < line.length && (line[col + 1] === '"' || line[col + 1] === '\\')) {
          outSegs.push(line[col + 1]!);
          col += 2;
        } else {
          outSegs.push('\\');
          col += 1;
        }
      } else {
        if (col === line.length - 1 || (allowNulSuffix && line.slice(col + 1) === ' + \\0')) {
          const out = outSegs.length === 1 ? outSegs[0]! : outSegs.join('');
          onComplete([out], true, false);
          return;
        }
        this.markInvalid();
        return;
      }
    }

    const out = outSegs.length === 1 ? outSegs[0]! : outSegs.join('');
    this.openString = {
      accumParts: [out],
      hasNul: out.includes('\u0000'),
      isBody: false,
      allowNulSuffix,
      lineCount: 1,
      hadBoundaryInside: false,
      onComplete,
    };
    this.stringReplayQueue = null;
  }

  private feedOpenStringContinuationLine(line: string): void {
    this.stringLexSteps += 1;
    const state = this.openString;
    if (!state) return;

    // Reject ambiguous unescaped structural D-Bus string-field openings encountered inside an unclosed string!
    if (AMBIGUOUS_CONTINUATION_FIELD_OPEN_RE.test(line)) {
      this.markInvalid();
      return;
    }

    state.lineCount += 1;

    if (state.isBody) {
      if (endsWithUnescapedQuote(line, 0)) {
        const lineWithoutClose = line.slice(0, -1);
        const decodedTail = this.unescapeTextMonitorString(lineWithoutClose);
        if (decodedTail.includes('\u0000')) state.hasNul = true;
        state.accumParts.push(decodedTail);
        const hadBoundary = state.hadBoundaryInside;
        const cb = state.onComplete;
        if (state.hasNul) {
          this.currentFramePoisoned = true;
        }
        // Retire tentative boundary replay queue IMMEDIATELY upon valid string termination!
        this.openString = null;
        this.stringReplayQueue = null;
        cb(state.accumParts, false, hadBoundary);
        return;
      }
      const decodedLine = this.unescapeTextMonitorString(line);
      if (decodedLine.includes('\u0000')) state.hasNul = true;
      state.accumParts.push(decodedLine);
      return;
    }

    const outSegs: string[] = [];
    let col = 0;
    this.unescapedCharCount += line.length;
    while (col < line.length) {
      const runStart = col;
      while (col < line.length && line[col] !== '\\' && line[col] !== '"') {
        col += 1;
      }
      if (col > runStart) {
        outSegs.push(line.slice(runStart, col));
      }
      if (col >= line.length) break;
      const ch = line[col]!;
      if (ch === '\\') {
        if (col + 1 < line.length && (line[col + 1] === '"' || line[col + 1] === '\\')) {
          outSegs.push(line[col + 1]!);
          col += 2;
        } else {
          outSegs.push('\\');
          col += 1;
        }
      } else {
        if (
          col === line.length - 1 ||
          (state.allowNulSuffix && line.slice(col + 1) === ' + \\0')
        ) {
          const out = outSegs.length === 1 ? outSegs[0]! : outSegs.join('');
          if (out.includes('\u0000')) state.hasNul = true;
          state.accumParts.push(out);
          const hadBoundary = state.hadBoundaryInside;
          const cb = state.onComplete;
          if (state.hasNul) {
            this.currentFramePoisoned = true;
          }
          // Retire tentative boundary replay queue IMMEDIATELY upon valid string termination!
          this.openString = null;
          this.stringReplayQueue = null;
          cb(state.accumParts, false, hadBoundary);
          return;
        }
        this.markInvalid();
        return;
      }
    }

    const out = outSegs.length === 1 ? outSegs[0]! : outSegs.join('');
    if (out.includes('\u0000')) state.hasNul = true;
    state.accumParts.push(out);
  }

  private unescapeTextMonitorString(raw: string): string {
    this.unescapedCharCount += raw.length;
    return raw.replace(/\\(["\\])/g, '$1');
  }
}

// ── IM Classification, Redaction Detection & Thread/Sender Parsing ───────────

const REDACTED_BODY_PATTERNS: RegExp[] = [
  /^$/,
  /^\[?\d+\s*条(?:新?消息)?\]?$/,
  /^你收到了一条(?:新)?消息[。.!！]?$/,
  /^收到一条(?:新)?消息[。.!！]?$/,
  /^发来一条(?:新)?消息[。.!！]?$/,
  /^新消息$/,
  /^\[?消息\]?$/,
  /^new messages?$/i,
  /^\d+\s+new\s+messages?$/i,
  /^you have a new message[.!]?$/i,
  /^message$/i,
];

export function detectRedactedNotificationBody(body: string): boolean {
  const normalized = body.trim();
  return REDACTED_BODY_PATTERNS.some((re) => re.test(normalized));
}

const BROWSER_EXACT_APP_IDS = new Set([
  'chromium',
  'chromium-browser',
  'org.chromium.chromium',
  'google-chrome',
  'google-chrome-stable',
  'com.google.chrome',
  'firefox',
  'org.mozilla.firefox',
  'brave',
  'brave-browser',
  'com.brave.browser',
  'microsoft-edge',
  'com.microsoft.edge',
  'vivaldi',
  'vivaldi-stable',
  'zen',
  'zen-browser',
  'epiphany',
  'org.gnome.epiphany',
]);

const WECHAT_EXACT_APP_IDS = new Set([
  'wechat',
  'weixin',
  '微信',
  'com.tencent.wechat',
  'com.tencent.weixin',
  'electronic-wechat',
  'deepin.com.wechat',
  'wine-wechat',
  'ukylin-wechat',
  'cn.auri.wechat',
]);

const TELEGRAM_EXACT_APP_IDS = new Set([
  'telegram',
  'telegram desktop',
  'telegram-desktop',
  'telegramdesktop',
  'org.telegram.desktop',
  'ayugram',
  'ayugram desktop',
  'com.ayugram.desktop',
  'kotatogram',
  'io.github.kotatogram',
  '64gram',
]);

const WHATSAPP_EXACT_APP_IDS = new Set([
  'whatsapp',
  'whatsapp desktop',
  'whatsapp-for-linux',
  'com.github.eneshecan.whatsappforlinux',
  'whatsapp-desktop',
  'whatsapp-nativefier',
  'zapzap',
  'com.rtosta.zapzap',
]);

function matchBoundedNativeImId(normalizedId: string): MessagePlatform | null {
  if (!normalizedId) return null;
  if (WECHAT_EXACT_APP_IDS.has(normalizedId)) return 'wechat';
  if (TELEGRAM_EXACT_APP_IDS.has(normalizedId)) return 'telegram';
  if (WHATSAPP_EXACT_APP_IDS.has(normalizedId)) return 'whatsapp';
  return null;
}

/**
 * Validates a raw single-line FreeDesktop identifier (`app_name` or `desktop-entry`) BEFORE case normalization:
 * - Must be non-empty
 * - Must NOT contain any Unicode control (`Cc`), format (`Cf`), line separator (`Zl`, `\u2028`), or paragraph separator (`Zp`, `\u2029`)
 * - Must NOT have leading or trailing whitespace (`val !== val.trim()`)
 * - Must NOT contain any whitespace character other than standard internal ASCII space `0x20`
 *   (preserving legitimate names like `"Telegram Desktop"` while rejecting `\t`, `\u00a0` NBSP, `\u3000`, etc.)
 */
function isCleanSingleLineIdentifier(val: string): boolean {
  if (val.length === 0) return false;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(val)) return false;
  if (val !== val.trim()) return false;
  if (/[^\S ]/.test(val)) return false;
  return true;
}

function isValidOriginHintString(val: string): boolean {
  return val.length > 0 && /^[\x21-\x7e]+$/.test(val);
}

function normalizeDesktopIdentifier(raw: string): string {
  if (!isCleanSingleLineIdentifier(raw)) return '__invalid_identifier__';
  const lower = raw.toLowerCase();
  // Preserve canonical reverse-DNS IDs ending in `.desktop` (such as `org.telegram.desktop` and `com.ayugram.desktop`)!
  if (
    BROWSER_EXACT_APP_IDS.has(lower) ||
    WECHAT_EXACT_APP_IDS.has(lower) ||
    TELEGRAM_EXACT_APP_IDS.has(lower) ||
    WHATSAPP_EXACT_APP_IDS.has(lower)
  ) {
    return lower;
  }
  const withoutFileExt = lower.replace(/\.desktop$/, '');
  if (
    BROWSER_EXACT_APP_IDS.has(withoutFileExt) ||
    WECHAT_EXACT_APP_IDS.has(withoutFileExt) ||
    TELEGRAM_EXACT_APP_IDS.has(withoutFileExt) ||
    WHATSAPP_EXACT_APP_IDS.has(withoutFileExt)
  ) {
    return withoutFileExt;
  }
  return lower;
}

function classifyVerifiedBrowserOrigin(rawOrigin: string): MessagePlatform | null {
  // Reject any control/newline/whitespace characters BEFORE URL normalization (WHATWG URL strips `\r\n\t` inside hostnames!)
  if (!isValidOriginHintString(rawOrigin)) return null;
  if (!/^https:\/\//i.test(rawOrigin)) return null;
  try {
    const parsed = new URL(rawOrigin);
    if (
      parsed.protocol !== 'https:' ||
      parsed.port !== '' ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (host === 'web.whatsapp.com') return 'whatsapp';
    if (host === 'web.telegram.org') return 'telegram';
    return null;
  } catch {
    return null;
  }
}

export function classifyNotificationPlatform(
  notif: Pick<ParsedDbusNotification, 'appName' | 'appIcon' | 'hints' | 'summary' | 'body'>
): MessagePlatform | null {
  if (notif.appName !== '' && !isCleanSingleLineIdentifier(notif.appName)) {
    return null;
  }
  const hasDesktopHintKey = Object.prototype.hasOwnProperty.call(notif.hints, 'desktop-entry');
  const rawDesktopVal = hasDesktopHintKey ? notif.hints['desktop-entry'] : '';
  if (
    hasDesktopHintKey &&
    (typeof rawDesktopVal !== 'string' ||
      rawDesktopVal === '__invalid_hint_variant__' ||
      !isCleanSingleLineIdentifier(rawDesktopVal))
  ) {
    return null;
  }

  const hasOriginHintKey = Object.prototype.hasOwnProperty.call(
    notif.hints,
    'x-kde-origin-name'
  );
  const rawOriginVal = hasOriginHintKey ? notif.hints['x-kde-origin-name'] : '';

  const appId = notif.appName === '' ? '' : normalizeDesktopIdentifier(notif.appName);
  const desktopId = hasDesktopHintKey
    ? normalizeDesktopIdentifier(rawDesktopVal as string)
    : '';

  const appIsBrowser = Boolean(appId && BROWSER_EXACT_APP_IDS.has(appId));
  const desktopIsBrowser = Boolean(desktopId && BROWSER_EXACT_APP_IDS.has(desktopId));

  // Browser path: if either identifier is a browser, the other identifier (if present) MUST ALSO be
  // a browser (never a conflicting native IM or third-party app), and an explicit single-line canonical `https://` origin is required!
  if (appIsBrowser || desktopIsBrowser) {
    if (appId && !appIsBrowser) return null;
    if (desktopId && !desktopIsBrowser) return null;
    if (
      !hasOriginHintKey ||
      typeof rawOriginVal !== 'string' ||
      rawOriginVal === '__invalid_hint_variant__'
    ) {
      return null;
    }
    return classifyVerifiedBrowserOrigin(rawOriginVal);
  }

  // Native desktop IM apps must NEVER carry ANY `x-kde-origin-name` hint (not even empty or whitespace)!
  if (hasOriginHintKey) {
    return null;
  }

  const appMatch = matchBoundedNativeImId(appId);
  const desktopMatch = matchBoundedNativeImId(desktopId);

  if (appId && !appMatch) return null;
  if (desktopId && !desktopMatch) return null;
  if (appMatch && desktopMatch && appMatch !== desktopMatch) return null;

  return appMatch ?? desktopMatch ?? null;
}

export function normalizeImNotificationToMessage(
  notif: ParsedDbusNotification,
  busSessionNonce = 'standalone'
): ClassifiedImNotification | null {
  const platform = classifyNotificationPlatform(notif);
  if (!platform) return null;

  const rawSummary = stripNul(notif.summary).trim() || platform.toUpperCase();
  const originalBody = stripNul(notif.body).trim();
  const counted = /^\[\d+条\]/.test(originalBody);
  const rawBody = originalBody.replace(/^\[\d+条\]\s*/, '');
  let isRedacted = detectRedactedNotificationBody(rawBody);

  // Extract group thread vs sender (`"[3条] Alice: 论文发你了"` or `"Alice: 论文发你了"` inside group summary)
  const threadName = rawSummary;
  let senderName = rawSummary;
  let cleanedBody = rawBody;

  const senderMatch = rawBody.match(/^([^:：\n]{1,40})[:：](?!\/\/)\s*([\s\S]+)$/);
  const prefix = senderMatch?.[1].trim() ?? '';
  const looksLikeName =
    !!prefix &&
    !/[\d\r\n]$/.test(prefix) &&
    !/[\r\n/]/.test(prefix) &&
    !/^(?:https?|ftp|mailto|link|note|re|fwd?|url|time|subject|备注|链接|时间)$/i.test(prefix) &&
    (counted || !/\s/.test(prefix));
  if (!isRedacted && senderMatch && looksLikeName) {
    senderName = prefix;
    cleanedBody = senderMatch[2]!.trim();
    isRedacted = detectRedactedNotificationBody(cleanedBody);
  }

  const displayBody = cleanedBody || (isRedacted ? '[通知详情已隐藏]' : rawSummary);
  const dayBucket = notif.receivedAt.slice(0, 10);
  const identitySeed =
    notif.serial > 0 && notif.senderBusName
      ? `dbus:${busSessionNonce}:${dayBucket}:${platform}:${notif.senderBusName}:${notif.serial}:${notif.replacesId}:${threadName}:${senderName}:${displayBody}`
      : `dbus:${busSessionNonce}:${platform}:${threadName}:${senderName}:${displayBody}:${notif.receivedAt.slice(0, 16)}`;
  const dedupeKey = crypto.createHash('sha256').update(identitySeed).digest('hex');

  return {
    platform,
    bridgeType: 'dbus_passive',
    threadName,
    senderName,
    body: displayBody,
    isRedacted,
    receivedAt: notif.receivedAt,
    dedupeKey,
    meta: {
      isGroup: senderName !== threadName,
      appName: notif.appName,
      desktopEntry: notif.hints['desktop-entry'] ?? null,
      replacesId: notif.replacesId,
      serial: notif.serial,
      selfTest: notif.hints['x-meridian-selftest'] === '1',
    },
  };
}

// ── Passive OS-Only Session D-Bus Monitor Process Lifecycle ─────────────────

export type SpawnDbusFn = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; stdio: ['ignore', 'pipe', 'pipe'] }
) => ChildProcess;

export interface PassiveDbusNotifyBridgeOptions {
  wireMode?: 'binary' | 'text';
  env?: NodeJS.ProcessEnv;
  dbusMonitorBin?: string;
  spawnImpl?: SpawnDbusFn;
}

export function resolveSessionBusAddress(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.DBUS_SESSION_BUS_ADDRESS?.trim();
  if (explicit) return explicit;
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (runtimeDir) {
    const candidateBus = path.join(runtimeDir, 'bus');
    try {
      if (fs.statSync(candidateBus).isSocket()) {
        return `unix:path=${candidateBus}`;
      }
    } catch {
      // ignore missing socket
    }
  }
  return null;
}

export class PassiveDbusNotifyBridge extends EventEmitter {
  private child: ChildProcess | null = null;
  private textFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private activeTextParser: DbusTextNotifyParser | null = null;
  private busSessionNonce = crypto.randomBytes(12).toString('hex');
  private stopped = true;
  private busState: BridgeStatusState = 'disabled';
  private busDetail = '尚未启动 D-Bus 会话通知监听';
  private readonly platformState = new Map<
    MessagePlatform,
    { redactedSeen: boolean; capturedCount: number; lastEventAt: string | null }
  >([
    ['wechat', { redactedSeen: false, capturedCount: 0, lastEventAt: null }],
    ['telegram', { redactedSeen: false, capturedCount: 0, lastEventAt: null }],
    ['whatsapp', { redactedSeen: false, capturedCount: 0, lastEventAt: null }],
  ]);

  constructor(private readonly options: PassiveDbusNotifyBridgeOptions = {}) {
    super();
  }

  start(): void {
    if (!this.stopped && this.child) return;
    this.stopped = false;
    this.busSessionNonce = crypto.randomBytes(12).toString('hex');

    const env = this.options.env ?? process.env;
    const busAddress = resolveSessionBusAddress(env);
    if (!busAddress) {
      this.busState = 'bus_unavailable';
      this.busDetail = '未检测到 D-Bus 会话总线 (DBUS_SESSION_BUS_ADDRESS)';
      this.emit('health');
      return;
    }

    const wireMode = this.options.wireMode ?? 'binary';
    const args = [
      '--session',
      wireMode === 'binary' ? '--binary' : '--monitor',
      "type='method_call',interface='org.freedesktop.Notifications',member='Notify'",
    ];
    const spawnFn: SpawnDbusFn =
      this.options.spawnImpl ??
      ((cmd, a, opts) => spawn(cmd, a, opts));

    let child: ChildProcess;
    try {
      child = spawnFn(this.options.dbusMonitorBin ?? 'dbus-monitor', args, {
        env: { ...env, DBUS_SESSION_BUS_ADDRESS: busAddress },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.busState = /EACCES|EPERM/i.test(msg) ? 'monitoring_denied' : 'bus_unavailable';
      this.busDetail = `无法启动 dbus-monitor: ${msg}`;
      this.emit('health');
      return;
    }

    this.child = child;
    this.busState = 'active';
    this.busDetail = 'OS 会话 D-Bus 被动通知监听运行中（零进程/数据库侵入）';
    this.emit('health');

    const handleParsed = (notif: ParsedDbusNotification) => {
      if (this.stopped) return;
      const classified = normalizeImNotificationToMessage(notif, this.busSessionNonce);
      if (!classified) return;
      const stats = this.platformState.get(classified.platform)!;
      stats.capturedCount += 1;
      stats.lastEventAt = classified.receivedAt;
      stats.redactedSeen = classified.isRedacted;
      this.emit('notification', classified);
      this.emit('health');
    };

    const binaryParser =
      wireMode === 'binary'
        ? new DbusBinaryWireParser(handleParsed, (err) => {
            this.emit('protocol_warning', err);
          })
        : null;
    const textParser = wireMode === 'text' ? new DbusTextNotifyParser(handleParsed) : null;
    this.activeTextParser = textParser;

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (this.stopped) return;
      if (binaryParser) {
        binaryParser.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      } else if (textParser) {
        textParser.push(chunk);
      }
    });

    const finalizeTextStreamOnce = () => {
      if (!this.stopped && this.activeTextParser === textParser) {
        this.activeTextParser = null;
        textParser?.flush();
      }
    };
    child.stdout?.on('end', finalizeTextStreamOnce);
    child.stdout?.on('close', finalizeTextStreamOnce);

    let stderrText = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (this.stopped) return;
      stderrText = (stderrText + chunk.toString()).slice(-2048);
      if (/AccessDenied|Rejected send message|BecomeMonitor|eavesdrop|Operation not permitted/i.test(stderrText)) {
        this.busState = 'monitoring_denied';
        this.busDetail = 'D-Bus 会话总线拒绝 BecomeMonitor 监听权限';
        this.emit('health');
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (this.stopped) return;
      if (err.code === 'EACCES' || err.code === 'EPERM') {
        this.busState = 'monitoring_denied';
        this.busDetail = `dbus-monitor 权限被拒绝 (${err.code})`;
      } else {
        this.busState = 'bus_unavailable';
        this.busDetail = `dbus-monitor 启动失败 (${err.code ?? err.message})`;
      }
      this.emit('health');
    });

    child.on('close', (code) => {
      if (!this.stopped && this.activeTextParser === textParser) {
        this.activeTextParser = null;
        textParser?.flush();
      }
      if (this.child === child) {
        this.child = null;
      }
      if (this.stopped) return;
      if (this.busState !== 'monitoring_denied') {
        this.busState = /AccessDenied|BecomeMonitor/i.test(stderrText)
          ? 'monitoring_denied'
          : 'bus_unavailable';
        this.busDetail =
          this.busState === 'monitoring_denied'
            ? 'D-Bus 会话总线拒绝 BecomeMonitor 监听权限'
            : `dbus-monitor 已退出 (code=${code ?? 'signal'})`;
      }
      this.emit('health');
    });
  }

  stop(): void {
    if (!this.stopped && this.activeTextParser) {
      const pendingParser = this.activeTextParser;
      this.activeTextParser = null;
      pendingParser.flush();
    }
    this.stopped = true;
    if (this.textFlushTimer) {
      clearTimeout(this.textFlushTimer);
      this.textFlushTimer = null;
    }
    const proc = this.child;
    this.child = null;
    if (proc) {
      proc.stdout?.removeAllListeners();
      proc.stderr?.removeAllListeners();
      proc.removeAllListeners();
      // Keep inert error absorbers attached so late next-tick ENOENT/EPIPE events never crash Node!
      proc.on('error', () => undefined);
      proc.stdout?.on('error', () => undefined);
      proc.stderr?.on('error', () => undefined);
      try {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
        // Guard against missing/non-positive PID when process creation fails (preventing `kill(0, SIGTERM)` in Electron!)
        if (typeof proc.pid === 'number' && Number.isInteger(proc.pid) && proc.pid > 0) {
          proc.kill('SIGTERM');
        }
      } catch {
        // ignore teardown errors
      }
    }
    this.busState = 'disabled';
    this.busDetail = 'D-Bus 通知桥接已停止';
  }

  isRunning(): boolean {
    return !this.stopped && this.child !== null && this.busState === 'active';
  }

  getPlatformHealth(platform: MessagePlatform): BridgeHealth {
    const stats = this.platformState.get(platform)!;
    let state: BridgeStatusState = this.busState;
    let detail = this.busDetail;

    if (this.busState === 'active' && stats.redactedSeen) {
      state = 'notifications_redacted';
      detail = '检测到客户端隐藏了系统通知正文，请在客户端「设置 → 通知」开启显示消息预览详情';
    } else if (this.busState === 'active') {
      detail =
        stats.capturedCount > 0
          ? `OS 会话 D-Bus 被动捕获正常（已捕获 ${stats.capturedCount} 条通知）`
          : 'OS 会话 D-Bus 被动监听就绪，等待桌面通知到达';
    }

    return {
      platform,
      bridgeType: 'dbus_passive',
      state,
      detail,
      capturedCount: stats.capturedCount,
      lastEventAt: stats.lastEventAt,
    };
  }
}

// ── Live Desktop Notification Self-Test & Wayland/Hyprland Focus Handoff ─────

export type ExecFileAsyncFn = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number }
) => Promise<{ code: number; stdout: string; stderr: string }>;

const defaultExecFileAsync: ExecFileAsyncFn = (file, args, options) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { env: options.env, timeout: options.timeout, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const code = typeof (err as { code?: unknown }).code === 'number'
          ? ((err as { code: number }).code)
          : 1;
        resolve({ code, stdout: stdout ?? '', stderr: stderr ?? err.message });
      }
    );
  });

export async function sendSelfTestDesktopNotification(options: {
  env?: NodeJS.ProcessEnv;
  execFileImpl?: ExecFileAsyncFn;
  summary?: string;
  body?: string;
} = {}): Promise<{ dispatched: boolean; method: 'gdbus' | 'notify-send' | 'none'; detail: string }> {
  const env = options.env ?? process.env;
  const busAddress = resolveSessionBusAddress(env);
  if (!busAddress) {
    return {
      dispatched: false,
      method: 'none',
      detail: '未检测到 D-Bus 会话总线，无法发送桌面通知自检帧',
    };
  }
  const runExec = options.execFileImpl ?? defaultExecFileAsync;
  const execEnv = { ...env, DBUS_SESSION_BUS_ADDRESS: busAddress };
  const summary = options.summary ?? 'Meridian 自检 · 系统架构群';
  const body =
    options.body ??
    'Alice: OSDI 2025 论文精读笔记已同步，D-Bus 会话通知被动桥接链路正常。';

  // Prefer `gdbus call` because the `Notify` method_call traverses the session bus (and is captured
  // by `dbus-monitor`) even when no desktop notification daemon currently owns the bus name!
  const gdbusRes = await runExec(
    'gdbus',
    [
      'call',
      '--session',
      '--dest',
      'org.freedesktop.Notifications',
      '--object-path',
      '/org/freedesktop/Notifications',
      '--method',
      'org.freedesktop.Notifications.Notify',
      'WeChat',
      '0',
      'wechat',
      summary,
      body,
      '[]',
      "{'desktop-entry': <'com.tencent.WeChat'>, 'x-meridian-selftest': <'1'>}",
      '3500',
    ],
    { env: execEnv, timeout: 3000 }
  );

  if (
    gdbusRes.code === 0 ||
    /ServiceUnknown|NameHasNoOwner/i.test(gdbusRes.stderr)
  ) {
    return {
      dispatched: true,
      method: 'gdbus',
      detail:
        gdbusRes.code === 0
          ? '已通过 gdbus 向会话总线发送真实 Notify 调用并获通知守护进程确认'
          : '已向会话总线广播真实 Notify 调用（当前无外部通知弹窗守护进程，dbus-monitor 仍可直接捕获）',
    };
  }

  const notifyRes = await runExec(
    'notify-send',
    ['-a', 'WeChat', '-i', 'wechat', summary, body],
    { env: execEnv, timeout: 3000 }
  );
  if (notifyRes.code === 0) {
    return {
      dispatched: true,
      method: 'notify-send',
      detail: '已通过 notify-send 发送真实桌面通知自检帧',
    };
  }

  return {
    dispatched: false,
    method: 'none',
    detail: `发送自检通知失败: ${gdbusRes.stderr || notifyRes.stderr}`,
  };
}

export const HYPRLAND_PLATFORM_CLASS_SELECTORS: Record<MessagePlatform, string> = {
  wechat: 'class:^(wechat|WeChat|com\\.tencent\\.WeChat|weixin|electronic-wechat)$',
  telegram: 'class:^(org\\.telegram\\.desktop|telegram-desktop|TelegramDesktop|ayugram.*)$',
  whatsapp: 'class:^(whatsapp.*|WhatsApp.*|com\\.rtosta\\.zapzap|zapzap)$',
};

export interface CopyAndFocusResult {
  copied: boolean;
  focused: boolean;
  platform: MessagePlatform;
  windowSelector: string;
  toastMessage: string;
}

export async function copyDraftAndFocusClient(
  platform: MessagePlatform,
  draftText: string,
  deps: {
    writeClipboard?: (text: string) => Promise<void> | void;
    env?: NodeJS.ProcessEnv;
    hyprctlBin?: string;
    execFileImpl?: ExecFileAsyncFn;
  } = {}
): Promise<CopyAndFocusResult> {
  const env = deps.env ?? process.env;
  const runExec = deps.execFileImpl ?? defaultExecFileAsync;
  const windowSelector = HYPRLAND_PLATFORM_CLASS_SELECTORS[platform];

  if (deps.writeClipboard) {
    await deps.writeClipboard(draftText);
  } else {
    // Fallback to Wayland `wl-copy` when Electron clipboard is not injected
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const child = spawn('wl-copy', [], { env, stdio: ['pipe', 'ignore', 'pipe'] });
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          reject(new Error('wl-copy timed out after 2000ms'));
        }
      }, 2000);
      child.stdin.on('error', () => {
        // Ignore EPIPE if wl-copy exits before reading stdin; `close`/`error` reports failure
      });
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
      child.on('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`wl-copy exited with ${code}`));
        }
      });
      child.stdin.end(draftText, 'utf8');
    });
  }

  if (!env.HYPRLAND_INSTANCE_SIGNATURE?.trim()) {
    return {
      copied: true,
      focused: false,
      platform,
      windowSelector,
      toastMessage: '草稿已复制到剪贴板 — 请按 Super+Tab 切回对应窗口粘贴',
    };
  }

  const hyprctlBin = deps.hyprctlBin ?? '/usr/bin/hyprctl';
  let res = await runExec(hyprctlBin, ['dispatch', 'focuswindow', windowSelector], {
    env,
    timeout: 1500,
  });

  // Compatibility with Hyprland 0.57+ Lua-backed `hl.dispatch(hl.dsp.focus({ window = ... }))`
  if (
    res.code !== 0 &&
    /hl\.dispatch|shorthand for hl\.dispatch/i.test(`${res.stdout}\n${res.stderr}`)
  ) {
    res = await runExec(
      hyprctlBin,
      ['dispatch', `hl.dsp.focus({ window = ${JSON.stringify(windowSelector)} })`],
      { env, timeout: 1500 }
    );
  }

  const outTrimmed = res.stdout.trim();
  const focused = res.code === 0 && outTrimmed === 'ok';

  return {
    copied: true,
    focused,
    platform,
    windowSelector,
    toastMessage: focused
      ? '草稿已复制到剪贴板 — 已唤起窗口'
      : '草稿已复制到剪贴板 — 请按 Super+Tab 切回对应窗口粘贴',
  };
}
