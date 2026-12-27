import crypto from 'crypto';
import { diffLines, type Change } from 'diff';
import type { AttributionRecord, LineEntry, Tombstone, WriterId } from './types';

export const MAX_OVER_HISTORY = 4;
export const DEFAULT_DIFF_TIMEOUT_MS = 5_000;

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function sha1Content(text: string): string {
  return crypto.createHash('sha1').update(normalizeLineEndings(text), 'utf-8').digest('hex');
}

export function splitContentLines(text: string): string[] {
  const normalized = normalizeLineEndings(text);
  if (normalized.length === 0) return [];
  const parts = normalized.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

function toDiffText(lines: readonly string[]): string {
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

function partLines(part: Change): string[] {
  return splitContentLines(part.value);
}

function partCount(part: Change): number {
  return typeof part.count === 'number' ? part.count : partLines(part).length;
}

/**
 * Re-anchors existing tombstones through a diff from `before` to `after`:
 * - Tombstones inside an unchanged part shift by the same offset.
 * - Tombstones whose anchor line was replaced or deleted move to the replacement's first line
 *   (or the next surviving line for a pure deletion).
 */
export function carryTombstones(record: AttributionRecord, parts: readonly Change[]): Tombstone[] {
  if (record.tombstones.length === 0) return [];

  // Precompute oldIndex -> newIndex mapping for every valid anchor in [0, beforeLen].
  const beforeLen = record.lines.length;
  const anchorMap = new Array<number>(beforeLen + 1);
  let oldIdx = 0;
  let newIdx = 0;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const count = partCount(part);
    if (!part.added && !part.removed) {
      for (let k = 0; k < count; k++) {
        anchorMap[oldIdx + k] = newIdx + k;
      }
      oldIdx += count;
      newIdx += count;
    } else if (part.removed && parts[i + 1]?.added) {
      const added = parts[++i];
      const addedCount = partCount(added);
      for (let k = 0; k < count; k++) {
        anchorMap[oldIdx + k] = newIdx;
      }
      oldIdx += count;
      newIdx += addedCount;
    } else if (part.removed) {
      for (let k = 0; k < count; k++) {
        anchorMap[oldIdx + k] = newIdx;
      }
      oldIdx += count;
    } else {
      newIdx += count;
    }
  }
  anchorMap[beforeLen] = newIdx;

  return record.tombstones.map(t => {
    const clampedOld = Math.max(0, Math.min(beforeLen, t.before));
    return {
      ...t,
      text: [...t.text],
      before: anchorMap[clampedOld] ?? newIdx,
    };
  });
}

/** Merges consecutive tombstones sharing the same anchor index, writer, and ambiguity flag. */
export function mergeTombstones(tombstones: readonly Tombstone[]): Tombstone[] {
  const nonEmpty = tombstones.filter(t => t.text.length > 0);
  if (nonEmpty.length <= 1) return nonEmpty.map(t => ({ ...t, text: [...t.text] }));

  // Preserve relative order within the same anchor by stable sorting on `before`.
  const sorted = nonEmpty
    .map((t, idx) => ({ t, idx }))
    .sort((a, b) => (a.t.before - b.t.before) || (a.idx - b.idx))
    .map(x => x.t);

  const merged: Tombstone[] = [];
  for (const t of sorted) {
    const last = merged[merged.length - 1];
    if (
      last
      && last.before === t.before
      && last.writer === t.writer
      && Boolean(last.ambiguous) === Boolean(t.ambiguous)
    ) {
      last.text.push(...t.text);
    } else {
      merged.push({ ...t, text: [...t.text] });
    }
  }
  return merged;
}

/**
 * Rule 5 (Back to base): aligns `headContent` against `currentContent`.
 * - Any current line aligned as unchanged with HEAD resets to `{ writer: 'base' }`.
 * - Tombstone lines that are no longer deleted relative to HEAD (e.g. re-inserted) are dropped.
 */
export function resetToBase(
  record: AttributionRecord,
  currentContent: string,
  headContent: string | null,
  headHash?: string,
): AttributionRecord {
  if (headContent === null) {
    return headHash !== undefined ? { ...record, headHash } : record;
  }

  const headLines = splitContentLines(headContent);
  const currentLines = splitContentLines(currentContent);
  const parts = diffLines(toDiffText(headLines), toDiffText(currentLines), { timeout: DEFAULT_DIFF_TIMEOUT_MS });
  if (!parts) {
    return headHash !== undefined ? { ...record, headHash } : record;
  }

  const lines: LineEntry[] = record.lines.map(entry => ({
    writer: entry.writer,
    ...(entry.over?.length ? { over: [...entry.over] } : {}),
    ...(entry.ambiguous ? { ambiguous: true } : {}),
  }));

  // Count lines actually deleted relative to HEAD so tombstones whose text reappeared are dropped.
  const deletedFromHeadCounts = new Map<string, number>();
  let currIdx = 0;

  for (const part of parts) {
    const count = partCount(part);
    if (!part.added && !part.removed) {
      for (let k = 0; k < count; k++) {
        if (currIdx + k < lines.length) {
          lines[currIdx + k] = { writer: 'base' };
        }
      }
      currIdx += count;
    } else if (part.removed) {
      for (const txt of partLines(part)) {
        deletedFromHeadCounts.set(txt, (deletedFromHeadCounts.get(txt) ?? 0) + 1);
      }
    } else {
      currIdx += count;
    }
  }

  // Keep only tombstone lines that still correspond to an actual deletion from HEAD.
  // Iterate newest-last / in order while respecting available deleted counts.
  const remainingTombstones: Tombstone[] = [];
  for (const t of record.tombstones) {
    const keptText: string[] = [];
    for (const line of t.text) {
      const avail = deletedFromHeadCounts.get(line) ?? 0;
      if (avail > 0) {
        keptText.push(line);
        deletedFromHeadCounts.set(line, avail - 1);
      }
    }
    if (keptText.length > 0) {
      remainingTombstones.push({ ...t, text: keptText });
    }
  }

  return {
    ...record,
    ...(headHash !== undefined ? { headHash } : {}),
    lines,
    tombstones: mergeTombstones(remainingTombstones),
  };
}

/**
 * Builds an initial attribution record for a file with no prior record:
 * lines matching HEAD are `base`; any pre-existing uncommitted differences are `external`.
 */
export function createInitialRecord(
  relPath: string,
  headContent: string | null,
  headHash: string,
  beforeContent: string,
): AttributionRecord {
  const beforeLines = splitContentLines(beforeContent);
  if (headContent === null) {
    return {
      version: 1,
      path: relPath,
      headHash: '',
      contentHash: sha1Content(beforeContent),
      lines: beforeLines.map(() => ({ writer: 'external' as WriterId })),
      tombstones: [],
      updatedAt: Date.now(),
    };
  }

  const headLines = splitContentLines(headContent);
  const parts = diffLines(toDiffText(headLines), toDiffText(beforeLines), { timeout: DEFAULT_DIFF_TIMEOUT_MS });
  if (!parts) {
    return {
      version: 1,
      path: relPath,
      headHash,
      contentHash: sha1Content(beforeContent),
      lines: beforeLines.map(() => ({ writer: 'external' as WriterId })),
      tombstones: [],
      updatedAt: Date.now(),
    };
  }

  const lines: LineEntry[] = [];
  const tombstones: Tombstone[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const count = partCount(part);
    if (!part.added && !part.removed) {
      for (let k = 0; k < count; k++) lines.push({ writer: 'base' });
    } else if (part.removed && parts[i + 1]?.added) {
      const removed = partLines(part);
      const addedCount = partCount(parts[++i]);
      for (let k = 0; k < addedCount; k++) lines.push({ writer: 'external' });
      if (removed.length > addedCount) {
        tombstones.push({
          text: removed.slice(addedCount),
          writer: 'external',
          before: lines.length,
        });
      }
    } else if (part.removed) {
      tombstones.push({
        text: partLines(part),
        writer: 'external',
        before: lines.length,
      });
    } else {
      for (let k = 0; k < count; k++) lines.push({ writer: 'external' });
    }
  }

  return {
    version: 1,
    path: relPath,
    headHash,
    contentHash: sha1Content(beforeContent),
    lines,
    tombstones: mergeTombstones(tombstones),
    updatedAt: Date.now(),
  };
}

export interface ApplyEditOptions {
  /** File content at HEAD (null if file does not exist in HEAD). When provided, applies Rule 5 (reset-to-base). */
  headContent?: string | null;
  headHash?: string;
  ambiguous?: boolean;
  timeoutMs?: number;
}

export interface ApplyEditResult {
  record: AttributionRecord;
  linesAdded: number;
  linesRemoved: number;
}

function buildOverHistory(prev: LineEntry | undefined, nextWriter: WriterId): WriterId[] | undefined {
  if (!prev || prev.writer === nextWriter) return undefined;
  const combined: WriterId[] = [];
  if (prev.writer !== 'base') combined.push(prev.writer);
  if (prev.over) {
    for (const w of prev.over) {
      if (w !== 'base' && w !== nextWriter && !combined.includes(w)) {
        combined.push(w);
      }
    }
  }
  const capped = combined.slice(0, MAX_OVER_HISTORY);
  return capped.length > 0 ? capped : undefined;
}

/**
 * Pure core algorithm: updates an AttributionRecord by diffing `before` against `after`.
 * Guarantees: shift, clobber (`over`), minimal whole-file rewrite, tombstones, reset-to-base,
 * CRLF normalization, and idempotency.
 */
export function applyEdit(
  record: AttributionRecord,
  before: string,
  after: string,
  writer: WriterId,
  options: ApplyEditOptions = {},
): ApplyEditResult {
  const beforeLines = splitContentLines(before);
  const afterLines = splitContentLines(after);
  const afterHash = sha1Content(after);

  // Rule 6: Idempotent when normalized content is identical.
  if (
    beforeLines.length === afterLines.length
    && beforeLines.every((l, idx) => l === afterLines[idx])
    && record.lines.length === beforeLines.length
  ) {
    const unchanged = options.headContent !== undefined
      ? resetToBase(record, after, options.headContent, options.headHash)
      : record;
    return {
      record: { ...unchanged, contentHash: afterHash },
      linesAdded: 0,
      linesRemoved: 0,
    };
  }

  // Ensure record.lines matches beforeLines length defensively.
  const alignedRecord: AttributionRecord = record.lines.length === beforeLines.length
    ? record
    : createInitialRecord(record.path, options.headContent ?? null, options.headHash ?? record.headHash, before);

  const timeoutMs = options.timeoutMs ?? DEFAULT_DIFF_TIMEOUT_MS;
  const parts = diffLines(toDiffText(beforeLines), toDiffText(afterLines), { timeout: timeoutMs });

  if (!parts) {
    // Pathological timeout fallback: attribute every line of `after` differing from HEAD to `writer`.
    const fallbackLines: LineEntry[] = afterLines.map(() => ({
      writer,
      ...(options.ambiguous ? { ambiguous: true } : {}),
    }));
    let next: AttributionRecord = {
      ...alignedRecord,
      lines: fallbackLines,
      tombstones: [],
      contentHash: afterHash,
      updatedAt: Date.now(),
    };
    if (options.headContent !== undefined) {
      next = resetToBase(next, after, options.headContent, options.headHash);
    }
    return {
      record: next,
      linesAdded: afterLines.length,
      linesRemoved: beforeLines.length,
    };
  }

  const lines: LineEntry[] = [];
  const tombstones: Tombstone[] = carryTombstones(alignedRecord, parts);
  let oldIndex = 0;
  let linesAdded = 0;
  let linesRemoved = 0;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const count = partCount(part);

    if (!part.added && !part.removed) {
      lines.push(...alignedRecord.lines.slice(oldIndex, oldIndex + count));
      oldIndex += count;
    } else if (part.removed && parts[i + 1]?.added) {
      const removed = partLines(part);
      const old = alignedRecord.lines.slice(oldIndex, oldIndex + count);
      const addedPart = parts[++i];
      const addedCount = partCount(addedPart);
      linesRemoved += count;
      linesAdded += addedCount;

      for (let k = 0; k < addedCount; k++) {
        const prev = old[k];
        const over = buildOverHistory(prev, writer);
        lines.push({
          writer,
          ...(over ? { over } : {}),
          ...(options.ambiguous ? { ambiguous: true } : {}),
        });
      }
      if (removed.length > addedCount) {
        tombstones.push({
          text: removed.slice(addedCount),
          writer,
          before: lines.length,
          ...(options.ambiguous ? { ambiguous: true } : {}),
        });
      }
      oldIndex += count;
    } else if (part.removed) {
      linesRemoved += count;
      tombstones.push({
        text: partLines(part),
        writer,
        before: lines.length,
        ...(options.ambiguous ? { ambiguous: true } : {}),
      });
      oldIndex += count;
    } else {
      linesAdded += count;
      for (let k = 0; k < count; k++) {
        lines.push({
          writer,
          ...(options.ambiguous ? { ambiguous: true } : {}),
        });
      }
    }
  }

  let nextRecord: AttributionRecord = {
    ...alignedRecord,
    ...(options.headHash !== undefined ? { headHash: options.headHash } : {}),
    lines,
    tombstones: mergeTombstones(tombstones),
    contentHash: afterHash,
    updatedAt: Date.now(),
  };

  if (options.headContent !== undefined) {
    nextRecord = resetToBase(nextRecord, after, options.headContent, options.headHash);
  }

  return { record: nextRecord, linesAdded, linesRemoved };
}

/** Returns true if a record has zero attributed changes (every line is 'base' and no tombstones). */
export function isRecordClean(record: AttributionRecord): boolean {
  return record.tombstones.length === 0 && record.lines.every(l => l.writer === 'base');
}

