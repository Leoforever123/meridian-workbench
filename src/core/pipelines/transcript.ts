import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { TranscriptKind, TranscriptSegment } from '../../shared/types.js';
import { stripHtmlToPlainText } from './markdown.js';

const execFileAsync = promisify(execFile);

export function formatTranscriptTimestamp(sec: number): string {
  const totalMs = Math.max(0, Math.round(sec * 1000));
  const totalSeconds = Math.floor(totalMs / 1000);
  const ms = totalMs % 1000;
  const hh = Math.floor(totalSeconds / 3600);
  const mm = Math.floor((totalSeconds % 3600) / 60);
  const ss = totalSeconds % 60;
  const base =
    hh > 0
      ? `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
      : `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  if (ms === 0) return base;
  const frac = String(ms).padStart(3, '0').replace(/0+$/, '');
  return `${base}.${frac}`;
}

export function parseTimestampToSeconds(ts: string): number | null {
  const clean = ts.trim();
  if (!clean) return null;

  const mmSs = clean.match(/^(\d{1,3}):([0-5]\d)(?:[.,](\d{1,6}))?$/);
  if (mmSs) {
    const mm = Number(mmSs[1]);
    const ss = Number(mmSs[2]);
    const frac = mmSs[3] ? Number(`0.${mmSs[3]}`) : 0;
    return Math.round((mm * 60 + ss + frac) * 1000) / 1000;
  }

  const hhMmSs = clean.match(/^(\d{1,3}):([0-5]\d):([0-5]\d)(?:[.,](\d{1,6}))?$/);
  if (hhMmSs) {
    const hh = Number(hhMmSs[1]);
    const mm = Number(hhMmSs[2]);
    const ss = Number(hhMmSs[3]);
    const frac = hhMmSs[4] ? Number(`0.${hhMmSs[4]}`) : 0;
    return Math.round((hh * 3600 + mm * 60 + ss + frac) * 1000) / 1000;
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

  // Strict cue line: timestamps must not have trailing junk (e.g. `00:01.000xyz` is rejected);
  // only optional whitespace-separated WebVTT cue settings (`align:start`, `line:90%`, etc.) are allowed.
  const cueArrowRx =
    /^((?:\d{1,3}:)?\d{2}:\d{2}(?:[.,]\d{1,6})?)\s*-->\s*((?:\d{1,3}:)?\d{2}:\d{2}(?:[.,]\d{1,6})?)(?:\s+[a-zA-Z-]+:[^\s]+)*\s*$/;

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
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
      return null;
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
    const hasExplicitEnd =
      (obj.endTime !== undefined && obj.endTime !== null) ||
      (obj.end !== undefined && obj.end !== null) ||
      (obj.endSec !== undefined && obj.endSec !== null);
    const endRaw = obj.endTime ?? obj.end ?? obj.endSec;
    const body = String(obj.body ?? obj.text ?? '').trim();
    const startSec = parseStrictNonNegativeNumber(startRaw);
    if (startSec === null || !body) continue;

    let endSec: number | null = null;
    if (hasExplicitEnd) {
      endSec = parseStrictNonNegativeNumber(endRaw);
      if (endSec === null || endSec < startSec) {
        continue;
      }
    }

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
