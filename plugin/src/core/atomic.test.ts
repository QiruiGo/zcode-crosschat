import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomic, writeFileExclusive } from './atomic.js';

const io = vi.hoisted(() => ({ enabled: false, target: '', renames: 0, directWrites: 0, codes: [] as string[] }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (io.enabled && String(args[1]) === io.target) {
        io.renames += 1;
        const code = io.codes.shift() ?? 'EBUSY';
        if (code === 'OK') return actual.rename(...args);
        throw Object.assign(new Error(`injected ${code}`), { code });
      }
      return actual.rename(...args);
    },
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (io.enabled && String(args[0]) === io.target) {
        io.directWrites += 1;
        await actual.writeFile(...args);
        return;
      }
      return actual.writeFile(...args);
    },
  };
});

let dir: string;

beforeEach(() => {
  io.enabled = false;
  io.target = '';
  io.renames = 0;
  io.directWrites = 0;
  io.codes = [];
  dir = mkdtempSync(join(tmpdir(), 'xc-atomic-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('writeFileAtomic', () => {
  it('creates a new file with exact content', async () => {
    const file = join(dir, 'x.json');
    await writeFileAtomic(file, '{"a":1}');
    expect(readFileSync(file, 'utf8')).toBe('{"a":1}');
  });

  it('replaces an existing file completely (no residue of the old content)', async () => {
    const file = join(dir, 'x.json');
    writeFileSync(file, 'x'.repeat(5000), 'utf8');
    await writeFileAtomic(file, '{"a":1}');
    expect(readFileSync(file, 'utf8')).toBe('{"a":1}');
  });

  it('leaves no .tmp files behind after success', async () => {
    const file = join(dir, 'x.json');
    for (let i = 0; i < 3; i++) await writeFileAtomic(file, `{"i":${i}}`);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('{"i":2}');
  });

  it('keeps the source file and surfaces the final rename error when retries are exhausted', async () => {
    const file = join(dir, 'source.jsonl');
    writeFileSync(file, 'old-source\n', 'utf8');
    io.enabled = true;
    io.target = file;
    io.codes = ['EACCES', 'EBUSY'];
    await expect(writeFileAtomic(file, 'new-source\n', { retries: 1, retryDelayMs: 0 })).rejects.toMatchObject({ code: 'EBUSY' });
    expect(io.renames).toBe(2);
    expect(io.directWrites).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('old-source\n');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('retries a transient rename failure and succeeds without direct overwrite', async () => {
    const file = join(dir, 'source.jsonl');
    writeFileSync(file, 'old-source\n', 'utf8');
    io.enabled = true;
    io.target = file;
    io.codes = ['EBUSY', 'OK'];
    await writeFileAtomic(file, 'new-source\n', { retries: 1, retryDelayMs: 0 });
    expect(io.renames).toBe(2);
    expect(io.directWrites).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('new-source\n');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('allows an explicitly derived file to keep the direct-overwrite fallback', async () => {
    const file = join(dir, 'snapshot.json');
    writeFileSync(file, 'old-derived', 'utf8');
    io.enabled = true;
    io.target = file;
    await writeFileAtomic(file, 'new-derived', { derived: true, retries: 0 });
    expect(io.renames).toBe(1);
    expect(io.directWrites).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('new-derived');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('is usable as the whole-file writer for registry/team files (roundtrip)', async () => {
    const file = join(dir, 'names.json');
    for (const round of [1, 2, 3]) {
      await writeFileAtomic(file, JSON.stringify({ round, map: { a: 'sess_a' } }, null, 2));
      expect(JSON.parse(readFileSync(file, 'utf8'))['round']).toBe(round);
    }
    expect(existsSync(file)).toBe(true);
  });
});

// v0.8.1（29 红队 C1-B01 修复）：排他创建原语——checkpoint 同毫秒并发不再静默覆写。
describe('writeFileExclusive', () => {
  it('目标不存在 → 创建成功（返回 true，内容逐字节落地）', async () => {
    const file = join(dir, 'ck.md');
    expect(await writeFileExclusive(file, 'snapshot-a')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('snapshot-a');
  });

  it('目标已存在 → 返回 false 且**不改写**既有内容（竞态输家让位，不覆写）', async () => {
    const file = join(dir, 'ck.md');
    writeFileSync(file, 'first-writer', 'utf8');
    expect(await writeFileExclusive(file, 'second-writer')).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('first-writer');
  });

  it('成功/失败两条路径都不留 .tmp 残留', async () => {
    const file = join(dir, 'ck.md');
    await writeFileExclusive(file, 'a');
    await writeFileExclusive(file, 'b'); // 输家路径
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(readdirSync(dir)).toEqual(['ck.md']);
  });

  it('并发同目标：恰一个 true、其余全 false，内容不串（原子占位的竞态防线）', async () => {
    const file = join(dir, 'race.md');
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => writeFileExclusive(file, `writer-${i}`)),
    );
    expect(results.filter((r) => r === true)).toHaveLength(1);
    expect(results.filter((r) => r === false)).toHaveLength(7);
    expect(readFileSync(file, 'utf8')).toMatch(/^writer-\d$/);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});
