/** 写入资源声明交叠提示；只计算，不加锁、不授权。 */
import type { Task } from './types.js';
export const WRITE_KEY_MAX_ITEMS = 32;
export const WRITE_KEY_MAX_CHARS = 160;
export const WRITE_OVERLAP_PAIR_LIMIT = 64;
export const WRITE_OVERLAP_TASK_ID_LIMIT = 8;
export const DISPATCH_WRITE_OVERLAP_LIMIT = 32;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const ACTIVE = new Set(['pending', 'claimed', 'in_progress', 'blocked']);
export interface WriteOverlapGroup {
  key: string;
  relation: 'ordered' | 'overlap';
  taskIds: string[];
  taskIdsOmitted: number;
  pairs: Array<[string, string]>;
  pairsOmitted: number;
}
export interface WriteOverlapResult { writeConflicts: WriteOverlapGroup[]; undeclaredCount: number }
export interface DispatchWriteOverlap { key: string; withTask: string; relation: 'ordered' | 'overlap' }
export interface DispatchWriteOverlapResult { writeOverlap: DispatchWriteOverlap[]; writeOverlapOmitted: number }
interface DeclaredTask { id: string; keys: string[]; paths: string[]; byPath: Map<string, string[]> }
/** 写入侧严格校验；空数组、根键与损坏声明都按未声明处理。 */
export function parseWriteKeys(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > WRITE_KEY_MAX_ITEMS) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string' || CONTROL_RE.test(entry)) return undefined;
    const key = entry.trim();
    if (key.length < 1 || key.length > WRITE_KEY_MAX_CHARS || resourcePath(normalized(key)) === '') return undefined;
    if (!seen.has(key)) { seen.add(key); out.push(key) }
  }
  return out;
}
function normalized(key: string): string { return key.trim().replaceAll('\\', '/').toLowerCase() }
/** 比较时忽略末尾斜杠，其余路径段必须完整相等；空串表示非法根键。 */
function resourcePath(key: string): string { return key.replace(/\/+$/, '') }
/** 规范键显式取较短者，同长时按字典序稳定取舍。 */
function canonicalKey(a: string, b: string): string { return a.length === b.length ? (a < b ? a : b) : (a.length < b.length ? a : b) }
function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0 }
function declaredTask(task: Pick<Task, 'id' | 'status' | 'writeKeys'>): DeclaredTask | undefined {
  if (!ACTIVE.has(task.status)) return undefined;
  const parsed = parseWriteKeys(task.writeKeys);
  if (parsed === undefined) return undefined;
  const keys = [...new Set(parsed.map(normalized))];
  const paths = keys.map(resourcePath);
  const byPath = new Map<string, string[]>();
  for (let i = 0; i < keys.length; i += 1) {
    const rows = byPath.get(paths[i]!) ?? [];
    rows.push(keys[i]!);
    byPath.set(paths[i]!, rows);
  }
  return { id: task.id, keys, paths, byPath };
}
/** 依赖图只在确有声明需要比较时构建；闭包按起点缓存，不缓存任务对关系。 */
function descendantsOf(tasks: readonly Task[]): (id: string) => Set<string> {
  const children = new Map<string, string[]>();
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      const rows = children.get(dependency) ?? [];
      rows.push(task.id);
      children.set(dependency, rows);
    }
  }
  const closures = new Map<string, Set<string>>();
  return (id: string): Set<string> => {
    const cached = closures.get(id);
    if (cached !== undefined) return cached;
    const found = new Set<string>();
    const queue = [...(children.get(id) ?? [])];
    while (queue.length > 0) {
      const next = queue.pop()!;
      if (found.has(next)) continue;
      found.add(next);
      queue.push(...(children.get(next) ?? []));
    }
    closures.set(id, found);
    return found;
  };
}
function indexTask(index: Map<string, Map<string, DeclaredTask>>, current: DeclaredTask): void {
  for (const path of new Set(current.paths)) {
    let cursor = path;
    while (cursor !== '') {
      const rows = index.get(cursor) ?? new Map<string, DeclaredTask>();
      rows.set(current.id, current);
      index.set(cursor, rows);
      const slash = cursor.lastIndexOf('/');
      if (slash < 0) break;
      cursor = cursor.slice(0, slash);
    }
  }
}
/** 全板纯函数；分组保留真实任务对，组内 taskIds 不代表两两交叠。 */
export function computeWriteOverlaps(tasks: readonly Task[]): WriteOverlapResult {
  const declared: DeclaredTask[] = [];
  let undeclaredCount = 0;
  for (const task of tasks) {
    if (!ACTIVE.has(task.status)) continue;
    const current = declaredTask(task);
    if (current === undefined) { undeclaredCount += 1; continue; }
    declared.push(current);
  }
  if (declared.length < 2) return { writeConflicts: [], undeclaredCount };
  const descendants = descendantsOf(tasks);
  const index = new Map<string, Map<string, DeclaredTask>>();
  const groups = new Map<string, {
    key: string; relation: 'ordered' | 'overlap'; taskIds: Set<string>;
    pairs: Array<[string, string]>; pairSeen: Set<string>; pairCount: number;
  }>();
  for (const current of declared) {
    for (let i = 0; i < current.keys.length; i += 1) {
      const path = current.paths[i]!;
      const matched = new Map<string, string>();
      const addMatch = (previous: DeclaredTask, key: string): void => {
        if (matched.has(previous.id)) return;
        matched.set(previous.id, key);
        const relation = descendants(previous.id).has(current.id) || descendants(current.id).has(previous.id) ? 'ordered' : 'overlap';
        const id = `${key}\u0000${relation}`;
        const group = groups.get(id) ?? { key, relation, taskIds: new Set<string>(), pairs: [], pairSeen: new Set<string>(), pairCount: 0 };
        group.taskIds.add(previous.id);
        group.taskIds.add(current.id);
        const pairId = `${previous.id}\u0000${current.id}`;
        if (!group.pairSeen.has(pairId)) {
          group.pairSeen.add(pairId);
          group.pairCount += 1;
          if (group.pairs.length < WRITE_OVERLAP_PAIR_LIMIT) group.pairs.push([previous.id, current.id]);
        }
        groups.set(id, group);
      };
      for (const previous of index.get(path)?.values() ?? []) {
        const same = previous.byPath.get(path);
        if (same === undefined) addMatch(previous, current.keys[i]!);
        else for (const key of same) addMatch(previous, canonicalKey(current.keys[i]!, key));
      }
      let cursor = path;
      while (true) {
        const slash = cursor.lastIndexOf('/');
        if (slash < 0) break;
        cursor = cursor.slice(0, slash);
        if (cursor === '') break;
        for (const previous of index.get(cursor)?.values() ?? []) {
          for (const key of previous.byPath.get(cursor) ?? []) addMatch(previous, key);
        }
      }
    }
    indexTask(index, current);
  }
  const writeConflicts = [...groups.values()].map((group) => {
    const taskIds = [...group.taskIds].sort();
    return {
      key: group.key, relation: group.relation,
      taskIds: taskIds.slice(0, WRITE_OVERLAP_TASK_ID_LIMIT),
      taskIdsOmitted: Math.max(0, taskIds.length - WRITE_OVERLAP_TASK_ID_LIMIT),
      pairs: group.pairs, pairsOmitted: group.pairCount - group.pairs.length,
    };
  });
  writeConflicts.sort((a, b) => compareText(a.key, b.key) || compareText(a.relation, b.relation));
  return { writeConflicts, undeclaredCount };
}
/** 派单只比较本任务与其余开放且已声明的任务；未声明时零扫描、零计算。 */
export function dispatchWriteOverlaps(tasks: readonly Task[], taskId: string): DispatchWriteOverlapResult {
  const empty = (): DispatchWriteOverlapResult => ({ writeOverlap: [], writeOverlapOmitted: 0 });
  const task = tasks.find((row) => row.id === taskId);
  const current = task === undefined ? undefined : declaredTask(task);
  if (current === undefined) return empty();
  const others: DeclaredTask[] = [];
  for (const task of tasks) {
    if (task.id === taskId) continue;
    const other = declaredTask(task);
    if (other !== undefined) others.push(other);
  }
  if (others.length === 0) return empty();
  const descendants = descendantsOf(tasks);
  const index = new Map<string, Map<string, DeclaredTask>>();
  for (const other of others) indexTask(index, other);
  const writeOverlap: DispatchWriteOverlap[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (let i = 0; i < current.keys.length; i += 1) {
    const path = current.paths[i]!;
    const matched = new Map<string, string>();
    const addMatch = (other: DeclaredTask, key: string): void => {
      if (matched.has(other.id)) return;
      matched.set(other.id, key);
      const id = `${key}\u0000${other.id}`;
      if (seen.has(id)) return;
      seen.add(id);
      total += 1;
      if (writeOverlap.length >= DISPATCH_WRITE_OVERLAP_LIMIT) return;
      writeOverlap.push({ key, withTask: other.id, relation: descendants(other.id).has(current.id) || descendants(current.id).has(other.id) ? 'ordered' : 'overlap' });
    };
    for (const other of index.get(path)?.values() ?? []) {
      const same = other.byPath.get(path);
      if (same === undefined) addMatch(other, current.keys[i]!);
      else for (const key of same) addMatch(other, canonicalKey(current.keys[i]!, key));
    }
    let cursor = path;
    while (true) {
      const slash = cursor.lastIndexOf('/');
      if (slash < 0) break;
      cursor = cursor.slice(0, slash);
      if (cursor === '') break;
      for (const other of index.get(cursor)?.values() ?? []) {
        for (const key of other.byPath.get(cursor) ?? []) addMatch(other, key);
      }
    }
  }
  return { writeOverlap, writeOverlapOmitted: total - writeOverlap.length };
}
