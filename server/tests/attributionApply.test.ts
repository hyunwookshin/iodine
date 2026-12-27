import { describe, expect, it } from 'vitest';
import {
  applyEdit,
  createInitialRecord,
  isRecordClean,
  type AttributionRecord,
  type WriterId,
} from '../src/services/attribution';

function makeFile(lines: string[]): string {
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

describe('attribution applyEdit — unit edge cases', () => {
  it('preserves attribution when later edits shift lines down (R3)', () => {
    const headLines = Array.from({ length: 20 }, (_, i) => `base-${i + 1}`);
    const head = makeFile(headLines);
    let rec = createInitialRecord('app.ts', head, 'h0', head);

    // Agent A edits lines 10-12 (0-based 9..11)
    const afterALines = [...headLines];
    afterALines[9] = 'agentA-10';
    afterALines[10] = 'agentA-11';
    afterALines[11] = 'agentA-12';
    const afterA = makeFile(afterALines);
    rec = applyEdit(rec, head, afterA, 'edit:a1', { headContent: head }).record;

    // Agent B inserts 20 lines at the top
    const prepended = Array.from({ length: 20 }, (_, i) => `header-${i + 1}`);
    const afterBLines = [...prepended, ...afterALines];
    const afterB = makeFile(afterBLines);
    rec = applyEdit(rec, afterA, afterB, 'edit:b1', { headContent: head }).record;

    // Lines 1-20 are B; lines 30-32 (0-based 29..31) are still A!
    for (let i = 0; i < 20; i++) {
      expect(rec.lines[i].writer).toBe('edit:b1');
    }
    expect(rec.lines[29].writer).toBe('edit:a1');
    expect(rec.lines[30].writer).toBe('edit:a1');
    expect(rec.lines[31].writer).toBe('edit:a1');
    expect(rec.lines[28].writer).toBe('base');
  });

  it('tracks clobber history in `over` newest-first and caps at 4 writers (R4)', () => {
    const head = makeFile(['line-1', 'line-2', 'line-3']);
    let rec = createInitialRecord('app.ts', head, 'h0', head);
    let cur = head;

    const sequence: Array<{ writer: WriterId; text: string }> = [
      { writer: 'edit:w1', text: 'v1' },
      { writer: 'edit:w2', text: 'v2' },
      { writer: 'edit:w3', text: 'v3' },
      { writer: 'edit:w4', text: 'v4' },
      { writer: 'edit:w5', text: 'v5' },
      { writer: 'user', text: 'v6-user' },
    ];

    for (const step of sequence) {
      const next = makeFile(['line-1', step.text, 'line-3']);
      rec = applyEdit(rec, cur, next, step.writer, { headContent: head }).record;
      cur = next;
    }

    expect(rec.lines[1].writer).toBe('user');
    expect(rec.lines[1].over).toEqual(['edit:w5', 'edit:w4', 'edit:w3', 'edit:w2']);
  });

  it('attributes only the 3 changed lines on a whole-file write_file rewrite (R5)', () => {
    const headLines = Array.from({ length: 60 }, (_, i) => `const line_${i} = ${i};`);
    const head = makeFile(headLines);
    let rec = createInitialRecord('big.ts', head, 'h0', head);

    const nextLines = [...headLines];
    nextLines[5] = 'const line_5 = 500;';
    nextLines[25] = 'const line_25 = 2500;';
    nextLines[55] = 'const line_55 = 5500;';
    const next = makeFile(nextLines);

    rec = applyEdit(rec, head, next, 'edit:rewrite', { headContent: head }).record;

    const attributedIndices = rec.lines
      .map((l, idx) => (l.writer === 'edit:rewrite' ? idx : -1))
      .filter(idx => idx !== -1);
    expect(attributedIndices).toEqual([5, 25, 55]);
    expect(rec.lines.filter(l => l.writer === 'base')).toHaveLength(57);
  });

  it('anchors tombstones on deletion and re-anchors them through later shifts (R2, R3)', () => {
    const headLines = Array.from({ length: 10 }, (_, i) => `row-${i + 1}`);
    const head = makeFile(headLines);
    let rec = createInitialRecord('del.ts', head, 'h0', head);

    // Delete rows 5-7 (0-based 4..6)
    const afterDelLines = [...headLines.slice(0, 4), ...headLines.slice(7)];
    const afterDel = makeFile(afterDelLines);
    rec = applyEdit(rec, head, afterDel, 'edit:deleter', { headContent: head }).record;

    expect(rec.tombstones).toHaveLength(1);
    expect(rec.tombstones[0]).toMatchObject({
      text: ['row-5', 'row-6', 'row-7'],
      writer: 'edit:deleter',
      before: 4,
    });

    // Insert 3 lines at top -> tombstone shifts to before: 7
    const afterShiftLines = ['top-1', 'top-2', 'top-3', ...afterDelLines];
    const afterShift = makeFile(afterShiftLines);
    rec = applyEdit(rec, afterDel, afterShift, 'edit:inserter', { headContent: head }).record;

    expect(rec.tombstones).toHaveLength(1);
    expect(rec.tombstones[0].before).toBe(7);
    expect(rec.tombstones[0].writer).toBe('edit:deleter');
  });

  it('resets lines to base and drops tombstones when an edit reverts back to HEAD (Rule 5)', () => {
    const head = makeFile(['a', 'b', 'c', 'd']);
    let rec = createInitialRecord('rev.ts', head, 'h0', head);

    const edited = makeFile(['a', 'b-changed', 'd']);
    rec = applyEdit(rec, head, edited, 'edit:a1', { headContent: head }).record;
    expect(rec.lines[1].writer).toBe('edit:a1');
    expect(rec.tombstones).toHaveLength(1);

    // Revert back to exact HEAD content
    rec = applyEdit(rec, edited, head, 'edit:a2', { headContent: head }).record;
    expect(isRecordClean(rec)).toBe(true);
    expect(rec.tombstones).toHaveLength(0);
    expect(rec.lines.every(l => l.writer === 'base')).toBe(true);
  });

  it('treats pure CRLF <-> LF line-ending changes as zero attribution and is idempotent', () => {
    const lf = 'alpha\nbeta\ngamma\n';
    const crlf = 'alpha\r\nbeta\r\ngamma\r\n';
    const initial = createInitialRecord('eol.ts', lf, 'h0', lf);
    const res = applyEdit(initial, lf, crlf, 'edit:crlf', { headContent: lf });
    expect(res.linesAdded).toBe(0);
    expect(res.linesRemoved).toBe(0);
    expect(isRecordClean(res.record)).toBe(true);
  });

  it('meets performance target: applyEdit on a 2,000-line file with 50 changes under 20 ms (R12)', () => {
    const headLines = Array.from({ length: 2000 }, (_, i) => `export const item_${i} = ${i};`);
    const head = makeFile(headLines);
    const rec = createInitialRecord('large.ts', head, 'h0', head);

    const nextLines = [...headLines];
    for (let k = 0; k < 50; k++) {
      nextLines[k * 39] = `export const item_${k * 39} = ${k * 39 + 1}; // updated`;
    }
    const next = makeFile(nextLines);

    // Warm up JIT once, then time 5 runs and assert average is well under 20 ms.
    applyEdit(rec, head, next, 'edit:perf', { headContent: head });
    const start = performance.now();
    const runs = 5;
    for (let r = 0; r < runs; r++) {
      applyEdit(rec, head, next, 'edit:perf', { headContent: head });
    }
    const avgMs = (performance.now() - start) / runs;
    expect(avgMs).toBeLessThan(20);
  });
});

describe('attribution applyEdit — property-based test (5,000 random edit sequences)', () => {
  it('matches a naive splice-tracking reference model across 5,000 random sequences by 3 writers', () => {
    // Deterministic xorshift32 PRNG so failures are 100% reproducible.
    let seed = 0xdecafbad;
    const rand = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    const randInt = (max: number) => Math.floor(rand() * max);

    const writers: WriterId[] = ['edit:w1', 'edit:w2', 'edit:w3'];
    let uniqueCounter = 0;
    const freshLine = (tag: string) => `u${++uniqueCounter}_${tag}`;

    for (let seq = 0; seq < 5_000; seq++) {
      const initLen = 4 + randInt(8);
      const refLines: Array<{ text: string; writer: WriterId }> = [];
      for (let i = 0; i < initLen; i++) {
        refLines.push({ text: freshLine('base'), writer: 'base' });
      }
      const headText = makeFile(refLines.map(l => l.text));
      let curText = headText;
      let rec: AttributionRecord = createInitialRecord('prop.ts', headText, 'h0', headText);

      const steps = 3 + randInt(5);
      for (let step = 0; step < steps; step++) {
        const writer = writers[randInt(writers.length)];
        const op = randInt(4); // 0=insert, 1=delete, 2=replace, 3=whole-file tweak

        if (op === 0) {
          // Insert 1..3 unique lines at random index
          const pos = randInt(refLines.length + 1);
          const count = 1 + randInt(3);
          const inserted = Array.from({ length: count }, () => ({ text: freshLine(writer), writer }));
          refLines.splice(pos, 0, ...inserted);
        } else if (op === 1 && refLines.length > 0) {
          // Delete 1..2 lines at random index
          const pos = randInt(refLines.length);
          const count = Math.min(refLines.length - pos, 1 + randInt(2));
          refLines.splice(pos, count);
        } else if (op === 2 && refLines.length > 0) {
          // Replace 1..2 lines with 1..2 new unique lines
          const pos = randInt(refLines.length);
          const delCount = Math.min(refLines.length - pos, 1 + randInt(2));
          const addCount = 1 + randInt(2);
          const added = Array.from({ length: addCount }, () => ({ text: freshLine(writer), writer }));
          refLines.splice(pos, delCount, ...added);
        } else if (refLines.length > 0) {
          // Whole-file rewrite changing 2 scattered lines
          for (let t = 0; t < 2; t++) {
            const idx = randInt(refLines.length);
            refLines[idx] = { text: freshLine(writer), writer };
          }
        }

        const nextText = makeFile(refLines.map(l => l.text));
        rec = applyEdit(rec, curText, nextText, writer, { headContent: headText }).record;
        curText = nextText;

        // Every line count and every unique line's writer must match the naive reference exactly!
        expect(rec.lines.length).toBe(refLines.length);
        for (let i = 0; i < refLines.length; i++) {
          expect(rec.lines[i].writer).toBe(refLines[i].writer);
        }
      }
    }
  });
});

