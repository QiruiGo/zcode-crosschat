import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JSONL_SCAN_CHUNK_BYTES, scanJsonl, type ParsedJsonlEntry } from './jsonl.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'xc-jsonl-budget-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('v0.10.6 F6：JSONL 有界扫描预算', () => {
  it('jsonl-scan-chunk-budget：大邮箱按 64 KiB 分块读取且结果与全量一致', async () => {
    const file = join(dir, 'large.jsonl');
    const rows = Array.from({ length: 5_000 }, (_, index) => ({ id: index, text: 'x'.repeat(48) }));
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
    const seen: number[] = [];
    const malformed: ParsedJsonlEntry[] = [];
    const chunks = await scanJsonl<{ id: number; text: string }>(
      file,
      (value): value is { id: number; text: string } => typeof value === 'object' && value !== null
        && typeof (value as { id?: unknown }).id === 'number'
        && typeof (value as { text?: unknown }).text === 'string',
      (entry) => {
        if (entry.error !== undefined) malformed.push(entry);
        else seen.push((entry.value as { id: number }).id);
      },
    );
    expect(JSONL_SCAN_CHUNK_BYTES).toBe(64 * 1024);
    expect(chunks).toBe(Math.ceil(statSync(file).size / JSONL_SCAN_CHUNK_BYTES));
    expect(chunks).toBeGreaterThan(2);
    expect(malformed).toEqual([]);
    expect(seen).toHaveLength(rows.length);
    expect(seen[0]).toBe(0);
    expect(seen.at(-1)).toBe(rows.length - 1);
  });
});
