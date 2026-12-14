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

interface ParsedNotifyFrame {
  hasEmbeddedNul: boolean;
  appName: string;
  replacesId: number;
  appIcon: string;
  summary: string;
  body: string;
  actions: string[];
  hints: Record<string, string | number | boolean>;
  expireTimeout: number;
}

type FrameAnalysisResult =
  | { kind: 'complete'; value: ParsedNotifyFrame }
  | { kind: 'incomplete_in_string' }
  | { kind: 'incomplete_outside_string' }
  | { kind: 'invalid' };

type StrictLexStringResult =
  | { kind: 'ok'; value: string; nextIdx: number; singleLine: boolean }
  | { kind: 'incomplete_in_string' }
  | { kind: 'incomplete_outside_string' }
  | { kind: 'invalid' };

type StrictValueResult =
  | { kind: 'ok'; val: ParsedTextVariantValue; nextIdx: number }
  | { kind: 'incomplete_in_string' }
  | { kind: 'incomplete_outside_string' }
  | { kind: 'invalid' };

const MAX_TEXT_FRAME_LINES = 8192;

/**
 * Parses `dbus-monitor --session` text output frames for `org.freedesktop.Notifications.Notify`
 * (`(susssasa{sv}i)`), ignoring `signal`, `method return`, and `error` frames and supporting
 * multiline `summary` / `body` / `actions` / `hints` strings with linear `O(L)` grammar validation
 * and automatic re-synchronization after malformed frames.
 */
export class DbusTextNotifyParser {
  private decoder = new StringDecoder('utf8');
  private lineBuf = '';
  private currentHeader: {
    timeSec: number;
    sender: string;
    serial: number;
  } | null = null;
  private frameLines: string[] = [];
  private currentFramePoisoned = false;
  private tentativeBoundaryIndices: number[] = [];

  constructor(private readonly onNotification: (notif: ParsedDbusNotification) => void) {}

  push(chunk: string | Buffer): void {
    this.lineBuf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let nl = this.lineBuf.indexOf('\n');
    while (nl >= 0) {
      const rawLine = this.lineBuf.slice(0, nl).replace(/\r$/, '');
      this.lineBuf = this.lineBuf.slice(nl + 1);
      this.processLine(rawLine);
      nl = this.lineBuf.indexOf('\n');
    }
  }

  /**
   * End-of-stream flush: drains trailing UTF-8 decoder state and finalizes any buffered frame.
   * Ambiguous text-mode frames are preserved across arbitrary inter-chunk delays until either an
   * authoritative top-level D-Bus message boundary or end-of-stream arrives.
   */
  flush(): void {
    const trailing = this.decoder.end();
    if (trailing) this.lineBuf += trailing;
    this.decoder = new StringDecoder('utf8');
    if (this.lineBuf.length > 0) {
      let nl = this.lineBuf.indexOf('\n');
      while (nl >= 0) {
        const rawLine = this.lineBuf.slice(0, nl).replace(/\r$/, '');
        this.lineBuf = this.lineBuf.slice(nl + 1);
        this.processLine(rawLine);
        nl = this.lineBuf.indexOf('\n');
      }
      if (this.lineBuf.length > 0) {
        this.processLine(this.lineBuf.replace(/\r$/, ''));
        this.lineBuf = '';
      }
    }
    this.tryFinalizeFrameOnBoundary();
  }

  private isTopLevelBoundaryLine(line: string): boolean {
    if (line.startsWith(' ') || line.startsWith('\t')) return false;
    // Strip embedded NUL ONLY for structural boundary recognition so NUL-corrupted headers still demarcate frame boundaries!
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
    this.frameLines = [];
    this.currentFramePoisoned = false;
    this.tentativeBoundaryIndices = [];
  }

  /**
   * Discards the current invalid/unterminated frame and replays from the earliest buffered top-level
   * boundary header (if any) so subsequent valid notifications are never lost.
   */
  private recoverFromInvalidFrame(pendingNextLine?: string): void {
    const savedLines =
      pendingNextLine !== undefined ? [...this.frameLines, pendingNextLine] : [...this.frameLines];
    const firstBoundaryIdx = this.tentativeBoundaryIndices[0];
    this.resetCurrentFrame();
    if (firstBoundaryIdx !== undefined) {
      for (let i = firstBoundaryIdx; i < savedLines.length; i++) {
        this.processLine(savedLines[i]!);
      }
    } else if (pendingNextLine !== undefined) {
      this.processLine(pendingNextLine);
    }
  }

  private processLine(line: string): void {
    if (!this.currentHeader) {
      const m = this.matchStrictNotifyAdmission(line);
      if (m) {
        this.currentHeader = {
          timeSec: Number(m[1] ?? 0),
          sender: m[2]!,
          serial: Number(m[4]),
        };
        this.frameLines = [];
        this.currentFramePoisoned = line.includes('\u0000');
        this.tentativeBoundaryIndices = [];
      }
      return;
    }

    // Genuine top-level D-Bus message header begins -> finalize, buffer inside open string, or discard invalid frame!
    if (this.isTopLevelBoundaryLine(line)) {
      if (this.currentFramePoisoned) {
        this.resetCurrentFrame();
        this.processLine(line);
        return;
      }
      const analysis = this.analyzeNotifyFrameLines(
        this.frameLines,
        this.tentativeBoundaryIndices[0]
      );
      if (analysis.kind === 'complete') {
        this.emitParsedAndReset(analysis.value);
        this.processLine(line);
        return;
      }
      if (analysis.kind === 'invalid' || analysis.kind === 'incomplete_outside_string') {
        // Outside an open string literal, a column-0 top-level header CANNOT belong to the current frame!
        this.recoverFromInvalidFrame(line);
        return;
      }
      // `analysis.kind === 'incomplete_in_string'`: tentatively inside an open multiline string literal.
      this.tentativeBoundaryIndices.push(this.frameLines.length);
    }

    if (line.includes('\u0000')) {
      this.currentFramePoisoned = true;
    }
    this.frameLines.push(line);

    if (this.frameLines.length > MAX_TEXT_FRAME_LINES) {
      this.recoverFromInvalidFrame();
      return;
    }

    if (!this.currentFramePoisoned && this.tentativeBoundaryIndices.length > 0) {
      const postAnalysis = this.analyzeNotifyFrameLines(
        this.frameLines,
        this.tentativeBoundaryIndices[0]
      );
      if (postAnalysis.kind === 'invalid') {
        this.recoverFromInvalidFrame();
      }
    }
  }

  private tryFinalizeFrameOnBoundary(): void {
    if (!this.currentHeader) return;
    if (this.currentFramePoisoned) {
      this.resetCurrentFrame();
      return;
    }
    const analysis = this.analyzeNotifyFrameLines(
      this.frameLines,
      this.tentativeBoundaryIndices[0]
    );
    if (analysis.kind === 'complete') {
      this.emitParsedAndReset(analysis.value);
      return;
    }
    if (this.tentativeBoundaryIndices.length > 0) {
      this.recoverFromInvalidFrame();
      this.tryFinalizeFrameOnBoundary();
      return;
    }
    this.resetCurrentFrame();
  }

  private emitParsedAndReset(parsed: ParsedNotifyFrame): void {
    if (!this.currentHeader) return;
    const hdr = this.currentHeader;
    const wasPoisoned = this.currentFramePoisoned;
    this.resetCurrentFrame();

    // Per D-Bus Specification, embedded NUL (`\u0000`) is prohibited in D-Bus frames: drop the malformed frame
    // while keeping stream synchronization intact for all subsequent frames!
    if (wasPoisoned || parsed.hasEmbeddedNul) return;

    this.onNotification({
      serial: hdr.serial,
      senderBusName: hdr.sender,
      appName: parsed.appName,
      replacesId: parsed.replacesId,
      appIcon: parsed.appIcon,
      summary: parsed.summary,
      body: parsed.body,
      actions: parsed.actions,
      hints: parsed.hints,
      expireTimeout: parsed.expireTimeout,
      receivedAt: new Date().toISOString(),
    });
  }

  /**
   * Deterministic `O(1)`-per-character escaped string lexer:
   * - Stops immediately at the FIRST unescaped `"` (which MUST be at EOL, or before ` + \0` when `allowNulByteArraySuffix`).
   * - Rejects any interior unescaped `"` followed by trailing characters on the same line as `{ kind: 'invalid' }`
   *   so an unclosed string can NEVER swallow the opening quote of a subsequent structural field!
   */
  private lexStrictQuotedString(
    lines: string[],
    startIdx: number,
    openPrefix: string,
    allowNulByteArraySuffix = false
  ): StrictLexStringResult {
    if (startIdx >= lines.length) return { kind: 'incomplete_outside_string' };
    const firstLine = lines[startIdx]!;
    if (!firstLine.startsWith(openPrefix)) return { kind: 'invalid' };

    let out = '';
    for (let lineIdx = startIdx; lineIdx < lines.length; lineIdx++) {
      const line = lines[lineIdx]!;
      let col = lineIdx === startIdx ? openPrefix.length : 0;
      if (lineIdx > startIdx) out += '\n';

      while (col < line.length) {
        const ch = line[col]!;
        if (ch === '\\') {
          if (col + 1 < line.length && (line[col + 1] === '"' || line[col + 1] === '\\')) {
            out += line[col + 1]!;
            col += 2;
          } else {
            out += '\\';
            col += 1;
          }
        } else if (ch === '"') {
          if (col === line.length - 1) {
            return {
              kind: 'ok',
              value: out,
              nextIdx: lineIdx + 1,
              singleLine: lineIdx === startIdx,
            };
          }
          if (allowNulByteArraySuffix && line.slice(col + 1) === ' + \\0') {
            return {
              kind: 'ok',
              value: out,
              nextIdx: lineIdx + 1,
              singleLine: lineIdx === startIdx,
            };
          }
          return { kind: 'invalid' };
        } else {
          out += ch;
          col += 1;
        }
      }
    }

    return { kind: 'incomplete_in_string' };
  }

  private lexStrictValue(
    lines: string[],
    idx: number,
    linePrefix: string,
    containerIndent: string,
    isDirectTopVariant: boolean
  ): StrictValueResult {
    if (idx >= lines.length) return { kind: 'incomplete_outside_string' };
    const line = lines[idx]!;
    if (!line.startsWith(linePrefix)) return { kind: 'invalid' };
    const rest = line.slice(linePrefix.length);

    if (rest.startsWith('string "')) {
      const sRes = this.lexStrictQuotedString(lines, idx, `${linePrefix}string "`);
      if (sRes.kind !== 'ok') return sRes;
      return {
        kind: 'ok',
        val: isDirectTopVariant
          ? { kind: 'direct_string', value: sRes.value, singleLine: sRes.singleLine }
          : { kind: 'other' },
        nextIdx: sRes.nextIdx,
      };
    }

    if (rest.startsWith('object path "') || rest.startsWith('signature "')) {
      const kw = rest.startsWith('object path "') ? 'object path "' : 'signature "';
      const sRes = this.lexStrictQuotedString(lines, idx, `${linePrefix}${kw}`);
      if (sRes.kind !== 'ok') return sRes;
      return { kind: 'ok', val: { kind: 'other' }, nextIdx: sRes.nextIdx };
    }

    if (rest.startsWith('array of bytes "')) {
      const sRes = this.lexStrictQuotedString(
        lines,
        idx,
        `${linePrefix}array of bytes "`,
        true
      );
      if (sRes.kind !== 'ok') return sRes;
      return { kind: 'ok', val: { kind: 'other' }, nextIdx: sRes.nextIdx };
    }

    if (rest.startsWith('boolean ')) {
      const bm = rest.match(/^boolean\s+(true|false)$/);
      if (!bm) return { kind: 'invalid' };
      return {
        kind: 'ok',
        val: isDirectTopVariant ? { kind: 'boolean', value: bm[1] === 'true' } : { kind: 'other' },
        nextIdx: idx + 1,
      };
    }

    const nm = rest.match(
      /^(?:byte|int16|uint16|int32|uint32|int64|uint64|double)\s+([-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?)$/
    );
    if (nm) {
      const num = Number(nm[1]);
      if (!Number.isFinite(num)) return { kind: 'invalid' };
      return {
        kind: 'ok',
        val: isDirectTopVariant ? { kind: 'number', value: num } : { kind: 'other' },
        nextIdx: idx + 1,
      };
    }

    const vm = rest.match(/^variant\s+/);
    if (vm) {
      return this.lexStrictValue(idx < lines.length ? lines : lines, idx, `${linePrefix}${vm[0]}`, containerIndent, false);
    }

    if (rest === 'array [' || rest === 'struct {') {
      const closeLine = `${containerIndent}${rest === 'array [' ? ']' : '}'}`;
      const childIndent = `${containerIndent}   `;
      let curIdx = idx + 1;
      while (curIdx < lines.length) {
        if (lines[curIdx] === closeLine) {
          return { kind: 'ok', val: { kind: 'other' }, nextIdx: curIdx + 1 };
        }
        const elemRes = this.lexStrictValue(lines, curIdx, childIndent, childIndent, false);
        if (elemRes.kind !== 'ok') return elemRes;
        curIdx = elemRes.nextIdx;
      }
      return { kind: 'incomplete_outside_string' };
    }

    if (rest === 'array of bytes [') {
      const closeLine = `${containerIndent}]`;
      let curIdx = idx + 1;
      while (curIdx < lines.length) {
        if (lines[curIdx] === closeLine) {
          return { kind: 'ok', val: { kind: 'other' }, nextIdx: curIdx + 1 };
        }
        if (!/^ +[0-9a-fA-F]{2}(?: [0-9a-fA-F]{2})*\s*$/.test(lines[curIdx]!)) {
          return { kind: 'invalid' };
        }
        curIdx += 1;
      }
      return { kind: 'incomplete_outside_string' };
    }

    if (rest === 'dict entry(') {
      const closeLine = `${containerIndent})`;
      const childIndent = `${containerIndent}   `;
      const kRes = this.lexStrictValue(lines, idx + 1, childIndent, childIndent, false);
      if (kRes.kind !== 'ok') return kRes;
      const vRes = this.lexStrictValue(lines, kRes.nextIdx, childIndent, childIndent, false);
      if (vRes.kind !== 'ok') return vRes;
      if (vRes.nextIdx >= lines.length) return { kind: 'incomplete_outside_string' };
      if (lines[vRes.nextIdx] !== closeLine) return { kind: 'invalid' };
      return { kind: 'ok', val: { kind: 'other' }, nextIdx: vRes.nextIdx + 1 };
    }

    return { kind: 'invalid' };
  }

  /**
   * Linear `O(L)` deterministic parser for `(susssasa{sv}i)` that distinguishes:
   * - `'complete'`: full valid Notify frame ending at `lines.length - 1`
   * - `'incomplete_in_string'`: valid prefix currently open inside an unclosed string literal
   * - `'incomplete_outside_string'`: valid prefix awaiting structural lines between strings/containers
   * - `'invalid'`: definitive lexical or structural syntax violation
   */
  private analyzeNotifyFrameLines(
    lines: string[],
    earliestBoundaryIdx?: number
  ): FrameAnalysisResult {
    if (lines.length === 0) return { kind: 'incomplete_outside_string' };

    const appRes = this.lexStrictQuotedString(lines, 0, '   string "');
    if (appRes.kind !== 'ok') return appRes;

    if (appRes.nextIdx >= lines.length) return { kind: 'incomplete_outside_string' };
    const uintMatch = lines[appRes.nextIdx]!.match(/^   uint32 (\d+)$/);
    if (!uintMatch) return { kind: 'invalid' };
    const replacesId = Number(uintMatch[1]);

    const iconRes = this.lexStrictQuotedString(lines, appRes.nextIdx + 1, '   string "');
    if (iconRes.kind !== 'ok') return iconRes;

    const sumRes = this.lexStrictQuotedString(lines, iconRes.nextIdx, '   string "');
    if (sumRes.kind !== 'ok') return sumRes;

    const bodyStartIdx = sumRes.nextIdx;
    if (bodyStartIdx >= lines.length) return { kind: 'incomplete_outside_string' };
    const bodyPrefix = '   string "';
    if (!lines[bodyStartIdx]!.startsWith(bodyPrefix)) return { kind: 'invalid' };

    const parseActionsAndHintsDeterministic = (
      actionsElemStartIdx: number
    ):
      | {
          kind: 'tail_complete';
          actions: string[];
          hints: Record<string, string | number | boolean>;
          expireTimeout: number;
          expIdx: number;
        }
      | { kind: 'incomplete_in_string' }
      | { kind: 'incomplete_outside_string' }
      | { kind: 'invalid' } => {
      const actions: string[] = [];
      let aIdx = actionsElemStartIdx;
      while (aIdx < lines.length && lines[aIdx] !== '   ]') {
        const actRes = this.lexStrictQuotedString(lines, aIdx, '      string "');
        if (actRes.kind !== 'ok') return actRes;
        actions.push(actRes.value);
        aIdx = actRes.nextIdx;
      }
      if (aIdx >= lines.length) return { kind: 'incomplete_outside_string' };

      const hintsOpenIdx = aIdx + 1;
      if (hintsOpenIdx >= lines.length) return { kind: 'incomplete_outside_string' };
      if (lines[hintsOpenIdx] !== '   array [') return { kind: 'invalid' };

      const hints: Record<string, string | number | boolean> = {};
      const seenSecurityHintKeys = new Set<string>();
      let hIdx = hintsOpenIdx + 1;
      while (hIdx < lines.length && lines[hIdx] !== '   ]') {
        if (lines[hIdx] !== '      dict entry(') return { kind: 'invalid' };
        const keyRes = this.lexStrictQuotedString(lines, hIdx + 1, '         string "');
        if (keyRes.kind !== 'ok') return keyRes;

        if (keyRes.nextIdx >= lines.length) return { kind: 'incomplete_outside_string' };
        const vMatch = lines[keyRes.nextIdx]!.match(/^(         variant\s+)/);
        if (!vMatch) return { kind: 'invalid' };

        const valRes = this.lexStrictValue(
          lines,
          keyRes.nextIdx,
          vMatch[1]!,
          '         ',
          true
        );
        if (valRes.kind !== 'ok') return valRes;

        if (valRes.nextIdx >= lines.length) return { kind: 'incomplete_outside_string' };
        if (lines[valRes.nextIdx] !== '      )') return { kind: 'invalid' };

        const key = keyRes.value;
        const val = valRes.val;
        const isSecuritySensitiveKey =
          key === 'x-kde-origin-name' || key === 'desktop-entry';
        if (isSecuritySensitiveKey) {
          if (seenSecurityHintKeys.has(key)) {
            hints[key] = '__invalid_hint_variant__';
          } else {
            seenSecurityHintKeys.add(key);
            if (val.kind === 'direct_string' && val.singleLine) {
              const isValid =
                key === 'x-kde-origin-name'
                  ? isValidOriginHintString(val.value)
                  : isCleanSingleLineIdentifier(val.value);
              hints[key] = isValid ? val.value : '__invalid_hint_variant__';
            } else {
              hints[key] = '__invalid_hint_variant__';
            }
          }
        } else if (val.kind === 'direct_string') {
          hints[key] = val.value;
        } else if (val.kind === 'boolean') {
          hints[key] = val.value;
        } else if (val.kind === 'number') {
          hints[key] = val.value;
        }

        hIdx = valRes.nextIdx + 1;
      }
      if (hIdx >= lines.length) return { kind: 'incomplete_outside_string' };

      const expIdx = hIdx + 1;
      if (expIdx >= lines.length) return { kind: 'incomplete_outside_string' };
      const expMatch = lines[expIdx]!.match(/^   int32 (-?\d+)$/);
      if (!expMatch) return { kind: 'invalid' };

      return {
        kind: 'tail_complete',
        actions,
        hints,
        expireTimeout: Number(expMatch[1]),
        expIdx,
      };
    };

    let joinedBody = '';
    for (let bEnd = bodyStartIdx; bEnd < lines.length; bEnd++) {
      if (
        earliestBoundaryIdx !== undefined &&
        bEnd > earliestBoundaryIdx &&
        /^ {3,9}(?:string "|variant\s+string ")/.test(lines[bEnd]!)
      ) {
        // An unescaped structural D-Bus string argument appeared after a top-level header boundary,
        // proving the outer `body` was genuinely unclosed rather than an escaped multiline payload!
        return { kind: 'invalid' };
      }
      joinedBody = bEnd === bodyStartIdx ? lines[bEnd]! : `${joinedBody}\n${lines[bEnd]!}`;
      if (!endsWithUnescapedQuote(joinedBody, bodyPrefix.length)) {
        continue;
      }

      if (bEnd + 1 >= lines.length) {
        return { kind: 'incomplete_outside_string' };
      }
      if (lines[bEnd + 1] !== '   array [') {
        continue;
      }

      const tailRes = parseActionsAndHintsDeterministic(bEnd + 2);
      if (tailRes.kind === 'tail_complete') {
        if (tailRes.expIdx === lines.length - 1) {
          const hasEmbeddedNul = lines.some((l) => l.includes('\u0000'));
          return {
            kind: 'complete',
            value: {
              hasEmbeddedNul,
              appName: appRes.value,
              replacesId,
              appIcon: iconRes.value,
              summary: sumRes.value,
              body: this.unescapeTextMonitorString(joinedBody.slice(bodyPrefix.length, -1)),
              actions: tailRes.actions,
              hints: tailRes.hints,
              expireTimeout: tailRes.expireTimeout,
            },
          };
        }
        // Complete fake tail (`   array [\n   ]\n   array [\n   ]\n   int32 -1`) inside an unescaped multiline body:
        // append lines through `tailRes.expIdx` into `joinedBody` and continue scanning for the real closing quote!
        for (let k = bEnd + 1; k <= tailRes.expIdx; k++) {
          joinedBody = `${joinedBody}\n${lines[k]!}`;
        }
        bEnd = tailRes.expIdx;
        continue;
      }

      return tailRes;
    }

    return { kind: 'incomplete_in_string' };
  }

  private unescapeTextMonitorString(raw: string): string {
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
  const rawBody = stripNul(notif.body).trim();
  const isRedacted = detectRedactedNotificationBody(rawBody);

  // Extract group thread vs sender (`"[3条] Alice: 论文发你了"` or `"Alice: 论文发你了"` inside group summary)
  let threadName = rawSummary;
  let senderName = rawSummary;
  let cleanedBody = rawBody;

  const countPrefixedMatch = rawBody.match(/^(?:\[\d+条\]\s*)([^:\n]{1,40}):\s*([\s\S]+)$/);
  if (!isRedacted && countPrefixedMatch) {
    senderName = countPrefixedMatch[1]!.trim() || rawSummary;
    cleanedBody = countPrefixedMatch[2]!.trim();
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
