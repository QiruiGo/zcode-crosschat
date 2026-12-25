/** 写入资源声明交叠提示；只计算，不加锁、不授权。 */
import type { Task } from './types.js';
export const WRITE_KEY_MAX_ITEMS = 32;
export const WRITE_KEY_MAX_CHARS = 160;
export const WRITE_OVERLAP_PAIR_LIMIT = 64;
export const WRITE_OVERLAP_TASK_ID_LIMIT = 8;
export const DISPATCH_WRITE_OVERLAP_LIMIT = 32;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const ACTIVE = new Set(['pending', 'claimed', 'in_progress', 'blocked']);
export function hasWriteDeclarations(tasks: readonly Pick<Task, 'status' | 'writeKeys'>[]): boolean {
  return tasks.some((task) => ACTIVE.has(task.status) && (task.writeKeys?.length ?? 0) > 0);
}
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
type OverlapTask = Pick<Task, 'id' | 'status' | 'writeKeys' | 'dependsOn'>;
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
interface PathIndex { byPath: Map<string, Map<string, string[]>>; sortedPaths: string[] }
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
function buildPathIndex(tasks: readonly DeclaredTask[]): PathIndex {
  const byPath = new Map<string, Map<string, string[]>>();
  for (const task of tasks) {
    for (const [path, keys] of task.byPath) {
      const rows = byPath.get(path) ?? new Map<string, string[]>();
      rows.set(task.id, keys);
      byPath.set(path, rows);
    }
  }
  return { byPath, sortedPaths: [...byPath.keys()].sort(compareText) };
}
function lowerBound(paths: readonly string[], target: string): number {
  let low = 0;
  let high = paths.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareText(paths[middle]!, target) < 0) low = middle + 1;
    else high = middle;
  }
  return low;
}
/** 精确表、祖先上溯与后代前缀区间共用一套键选择规则，不扫描对方全部路径。 */
function matchingKeys(index: PathIndex, current: DeclaredTask, onlyPrevious: boolean): Map<string, Set<string>> {
  const matched = new Map<string, Set<string>>();
  const add = (id: string, key: string): void => {
    if (onlyPrevious && compareText(id, current.id) >= 0) return;
    const keys = matched.get(id) ?? new Set<string>();
    keys.add(key);
    matched.set(id, keys);
  };
  for (let i = 0; i < current.keys.length; i += 1) {
    const path = current.paths[i]!;
    const key = current.keys[i]!;
    for (const [id, sameKeys] of index.byPath.get(path) ?? []) {
      for (const otherKey of sameKeys) add(id, canonicalKey(key, otherKey));
    }
    let cursor = path;
    while (true) {
      const slash = cursor.lastIndexOf('/');
      if (slash < 0) break;
      cursor = cursor.slice(0, slash);
      if (cursor === '') break;
      for (const [id, ancestorKeys] of index.byPath.get(cursor) ?? []) {
        for (const ancestorKey of ancestorKeys) add(id, ancestorKey);
      }
    }
    const prefix = `${path}/`;
    for (let position = lowerBound(index.sortedPaths, prefix); position < index.sortedPaths.length; position += 1) {
      const descendantPath = index.sortedPaths[position]!;
      if (!descendantPath.startsWith(prefix)) break;
      for (const [id, descendantKeys] of index.byPath.get(descendantPath) ?? []) {
        for (let k = 0; k < descendantKeys.length; k += 1) add(id, key);
      }
    }
  }
  return matched;
}
/** 依赖图只在确有声明需要比较时构建；闭包按起点缓存，不缓存任务对关系。 */
function descendantsOf(tasks: readonly OverlapTask[]): (id: string) => Set<string> {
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
export interface WriteOverlapProgress { pairIdsTracked: number }
/** 全板纯函数；分组保留真实任务对，组内 taskIds 不代表两两交叠。 */
export function computeWriteOverlaps(tasks: readonly OverlapTask[], onProgress?: (progress: WriteOverlapProgress) => void): WriteOverlapResult {
  const declared: DeclaredTask[] = [];
  let undeclaredCount = 0;
  for (const task of tasks) {
    if (!ACTIVE.has(task.status)) continue;
    const current = declaredTask(task);
    if (current === undefined) { undeclaredCount += 1; continue; }
    declared.push(current);
  }
  declared.sort((a, b) => compareText(a.id, b.id));
  if (declared.length < 2) return { writeConflicts: [], undeclaredCount };
  const descendants = descendantsOf(tasks);
  const index = buildPathIndex(declared);
  const groups = new Map<string, {
    key: string; relation: 'ordered' | 'overlap'; taskIds: Set<string>;
    pairs: Array<[string, string]>; pairCount: number;
  }>();
  for (const current of declared) {
    // 去重只覆盖当前任务：同一资源键与任务对一旦命中即累计，不保存全量对标识。
    const matched = matchingKeys(index, current, true);
    for (const [previousId, keys] of matched) {
      const relation = descendants(previousId).has(current.id) || descendants(current.id).has(previousId) ? 'ordered' : 'overlap';
      for (const key of keys) {
        const id = `${key}\u0000${relation}`;
        const group = groups.get(id) ?? { key, relation, taskIds: new Set<string>(), pairs: [], pairCount: 0 };
        group.taskIds.add(previousId);
        group.taskIds.add(current.id);
        group.pairCount += 1;
        if (group.pairs.length < WRITE_OVERLAP_PAIR_LIMIT) group.pairs.push([previousId, current.id]);
        groups.set(id, group);
      }
    }
    onProgress?.({ pairIdsTracked: [...matched.values()].reduce((sum, keys) => sum + keys.size, 0) });
  }
  const writeConflicts = [...groups.values()].map((group) => {
    const taskIds = [...group.taskIds].sort();
    group.pairs.sort((a, b) => compareText(a[0], b[0]) || compareText(a[1], b[1]));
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
export function dispatchWriteOverlaps(tasks: readonly OverlapTask[], taskId: string): DispatchWriteOverlapResult {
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
  const index = buildPathIndex(others);
  const writeOverlap: DispatchWriteOverlap[] = [];
  const matched = matchingKeys(index, current, false);
  let total = 0;
  for (const [withTask, keys] of matched) {
    const relation = descendants(withTask).has(current.id) || descendants(current.id).has(withTask) ? 'ordered' : 'overlap';
    for (const key of keys) {
      total += 1;
      writeOverlap.push({ key, withTask, relation });
    }
  }
  writeOverlap.sort((a, b) => compareText(a.key, b.key) || compareText(a.withTask, b.withTask) || compareText(a.relation, b.relation));
  writeOverlap.splice(DISPATCH_WRITE_OVERLAP_LIMIT);
  return { writeOverlap, writeOverlapOmitted: total - writeOverlap.length };
}
