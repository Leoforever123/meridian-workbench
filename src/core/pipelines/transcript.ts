import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TranscriptKind, TranscriptSegment } from '../../shared/types.js';
import { stripHtmlToPlainText } from './markdown.js';

const execFileAsync = promisify(execFile);

export function parseTimestampToSeconds(ts: string): number | null {
  const clean = ts.trim().replace(',', '.');
  if (!clean) return null;
  const parts = clean.split(':');
  if (parts.length === 2) {
    const mm = Number(parts[0]);
    const ss = Number(parts[1]);
    if (Number.isFinite(mm) && Number.isFinite(ss) && mm >= 0 && ss >= 0 && ss < 60) {
      return Math.round((mm * 60 + ss) * 1000) / 1000;
    }
  } else if (parts.length === 3) {
    const hh = Number(parts[0]);
    const mm = Number(parts[1]);
    const ss = Number(parts[2]);
    if (
      Number.isFinite(hh) &&
      Number.isFinite(mm) &&
      Number.isFinite(ss) &&
      hh >= 0 &&
      mm >= 0 &&
      mm < 60 &&
      ss >= 0 &&
      ss < 60
    ) {
      return Math.round((hh * 3600 + mm * 60 + ss) * 1000) / 1000;
    }
  }
  return null;
}

export function parseTimedVttOrSrt(raw: string): TranscriptSegment[] {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const segments: TranscriptSegment[] = [];
  let currentStart: number | null = null;
  let currentEnd: number | null = null;
  let buffer: string[] = [];

  const flush = () => {
    const text = stripHtmlToPlainText(buffer.join(' ')).trim();
    if (
      currentStart !== null &&
      (currentEnd === null || currentEnd >= currentStart) &&
      text.length > 0
    ) {
      segments.push({
        startSec: currentStart,
        endSec: currentEnd,
        text,
      });
    }
    currentStart = null;
    currentEnd = null;
    buffer = [];
  };

  const cueArrowRx =
    /^((?:\d{1,2}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?)\s*-->\s*((?:\d{1,2}:)?\d{2}:\d{2}(?:[.,]\d{1,3})?)/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line === 'WEBVTT' || line.startsWith('WEBVTT ') || line.startsWith('NOTE ')) {
      continue;
    }
    // Only skip digits-only SRT sequence indices BEFORE a cue header (`currentStart === null`),
    // never inside cue text (so numeric dialogue like "2026" is preserved)!
    if (currentStart === null && /^\d+$/.test(line)) {
      continue;
    }
    const arrowMatch = line.match(cueArrowRx);
    if (arrowMatch) {
      flush();
      const s = parseTimestampToSeconds(arrowMatch[1]!);
      const e = parseTimestampToSeconds(arrowMatch[2]!);
      if (s !== null && e !== null && e >= s) {
        currentStart = s;
        currentEnd = e;
      }
      continue;
    }
    if (currentStart !== null) {
      buffer.push(line);
    }
  }
  flush();
  return segments;
}

function parseStrictNonNegativeNumber(val: unknown): number | null {
  if (val === null || val === undefined || typeof val === 'boolean') {
    return null;
  }
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? Math.round(val * 1000) / 1000 : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (trimmed.includes(':')) {
      return parseTimestampToSeconds(trimmed);
    }
    const num = Number(trimmed);
    return Number.isFinite(num) && num >= 0 ? Math.round(num * 1000) / 1000 : null;
  }
  return null;
}

export function parsePodcastJsonTranscript(raw: string): TranscriptSegment[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  const rows = Array.isArray(data)
    ? data
    : typeof data === 'object' &&
        data !== null &&
        Array.isArray((data as { segments?: unknown[] }).segments)
      ? (data as { segments: unknown[] }).segments
      : [];

  const out: TranscriptSegment[] = [];
  for (const entry of rows) {
    if (typeof entry !== 'object' || entry === null) continue;
    const obj = entry as Record<string, unknown>;
    const startRaw = obj.startTime ?? obj.start ?? obj.startSec;
    const endRaw = obj.endTime ?? obj.end ?? obj.endSec;
    const body = String(obj.body ?? obj.text ?? '').trim();
    const startSec = parseStrictNonNegativeNumber(startRaw);
    const endSec = parseStrictNonNegativeNumber(endRaw);
    if (startSec === null || !body) continue;
    if (endSec !== null && endSec < startSec) continue;

    out.push({
      startSec,
      endSec,
      speaker: typeof obj.speaker === 'string' ? obj.speaker : undefined,
      text: body,
    });
  }
  return out;
}

export function parseTimedTranscriptPayload(
  payload: string,
  mimeType = ''
): { kind: TranscriptKind; segments: TranscriptSegment[] } {
  const mime = mimeType.toLowerCase();
  if (mime.includes('json') || payload.trim().startsWith('{') || payload.trim().startsWith('[')) {
    const jsonSegs = parsePodcastJsonTranscript(payload);
    if (jsonSegs.length > 0) {
      return { kind: 'timed', segments: jsonSegs };
    }
  }
  const vttSegs = parseTimedVttOrSrt(payload);
  if (vttSegs.length > 0) {
    return { kind: 'timed', segments: vttSegs };
  }
  return { kind: 'none', segments: [] };
}

export function buildUntimedShowNotesGuide(showNotesText: string): {
  kind: TranscriptKind;
  segments: TranscriptSegment[];
} {
  const clean = showNotesText
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 16);

  if (clean.length === 0) {
    return { kind: 'none', segments: [] };
  }

  return {
    kind: 'untimed_guide',
    segments: clean.slice(0, 24).map((text) => ({
      startSec: null,
      endSec: null,
      text,
    })),
  };
}

export async function detectLocalWhisperBinary(): Promise<string | null> {
  for (const bin of ['faster-whisper', 'whisper']) {
    try {
      await execFileAsync('which', [bin], { timeout: 2000 });
      return bin;
    } catch {
      // continue
    }
  }
  return null;
}

export async function transcribeWithLocalWhisperIfAvailable(
  audioPath: string
): Promise<TranscriptSegment[] | null> {
  const whisperBin = await detectLocalWhisperBinary();
  if (!whisperBin || !fs.existsSync(audioPath)) {
    return null;
  }
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meridian-whisper-'));
  try {
    await execFileAsync(
      whisperBin,
      [audioPath, '--model', 'base', '--output_format', 'json', '--output_dir', outDir],
      { timeout: 120_000 }
    );
    const jsonFile = fs.readdirSync(outDir).find((f) => f.endsWith('.json'));
    if (!jsonFile) return null;
    const raw = fs.readFileSync(path.join(outDir, jsonFile), 'utf8');
    const segs = parsePodcastJsonTranscript(raw);
    return segs.length > 0 ? segs : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}
