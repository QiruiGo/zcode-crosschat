/** 写入资源声明交叠提示；只计算，不加锁、不授权。 */
import type { Task } from './types.js';
export const WRITE_KEY_MAX_ITEMS = 32;
export const WRITE_KEY_MAX_CHARS = 160;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const ACTIVE = new Set(['pending', 'claimed', 'in_progress', 'blocked']);
export interface WriteOverlapGroup { key: string; taskIds: string[]; relation: 'ordered' | 'overlap' }
export interface WriteOverlapResult { writeConflicts: WriteOverlapGroup[]; undeclaredCount: number }
interface DeclaredTask { id: string; keys: string[]; paths: string[]; byPath: Map<string, string[]> }
/** 写入侧严格校验；空数组与损坏声明都按未声明处理。 */
export function parseWriteKeys(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > WRITE_KEY_MAX_ITEMS) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string' || CONTROL_RE.test(entry)) return undefined;
    const key = entry.trim();
    if (key.length < 1 || key.length > WRITE_KEY_MAX_CHARS) return undefined;
    if (!seen.has(key)) { seen.add(key); out.push(key) }
  }
  return out;
}
function normalized(key: string): string { return key.trim().replaceAll('\\', '/').toLowerCase() }
/** 比较时忽略末尾斜杠，其余路径段必须完整相等。 */
function resourcePath(key: string): string { return key.replace(/\/+$/, '') }
/** 规范键显式取较短者，同长时按字典序稳定取舍。 */
function canonicalKey(a: string, b: string): string { return a.length === b.length ? (a < b ? a : b) : (a.length < b.length ? a : b) }
function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0 }
/** 全板纯函数；按资源索引候选任务对，依赖闭包按需计算并缓存。 */
export function computeWriteOverlaps(tasks: readonly Task[]): WriteOverlapResult {
  const declared: DeclaredTask[] = [];
  let undeclaredCount = 0;
  for (const task of tasks) {
    if (!ACTIVE.has(task.status)) continue;
    const parsed = parseWriteKeys(task.writeKeys);
    if (parsed === undefined) { undeclaredCount += 1; continue; }
    const keys = [...new Set(parsed.map(normalized))];
    const paths = keys.map(resourcePath);
    const byPath = new Map<string, string[]>();
    for (let i = 0; i < keys.length; i += 1) {
      const rows = byPath.get(paths[i]!) ?? [];
      rows.push(keys[i]!);
      byPath.set(paths[i]!, rows);
    }
    declared.push({ id: task.id, keys, paths, byPath });
  }
  if (declared.length < 2) return { writeConflicts: [], undeclaredCount };
  const children = new Map<string, string[]>();
  for (const task of tasks) {
    for (const dependency of task.dependsOn) {
      const rows = children.get(dependency) ?? [];
      rows.push(task.id);
      children.set(dependency, rows);
    }
  }
  const closures = new Map<string, Set<string>>();
  const descendants = (id: string): Set<string> => {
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
  const index = new Map<string, Map<string, DeclaredTask>>();
  const groups = new Map<string, { key: string; relation: 'ordered' | 'overlap'; taskIds: Set<string> }>();
  const relations = new Map<string, boolean>();
  const hasDependencies = tasks.some((task) => task.dependsOn.length > 0);
  const addMatch = (previous: DeclaredTask, current: DeclaredTask, key: string): void => {
    let ordered = false;
    if (hasDependencies) {
      const pairId = `${previous.id}\u0000${current.id}`;
      const cached = relations.get(pairId);
      ordered = cached ?? (descendants(previous.id).has(current.id) || descendants(current.id).has(previous.id));
      relations.set(pairId, ordered);
    }
    const relation = ordered ? 'ordered' : 'overlap';
    const id = `${key}\u0000${relation}`;
    const group = groups.get(id) ?? { key, relation, taskIds: new Set<string>() };
    group.taskIds.add(previous.id);
    group.taskIds.add(current.id);
    groups.set(id, group);
  };
  for (const current of declared) {
    for (let i = 0; i < current.keys.length; i += 1) {
      const path = current.paths[i]!;
      if (!hasDependencies) {
        const matches = new Map<string, Set<string>>();
        const collect = (previous: DeclaredTask, key: string): void => {
          const ids = matches.get(key) ?? new Set<string>();
          ids.add(previous.id);
          matches.set(key, ids);
        };
        for (const previous of index.get(path)?.values() ?? []) {
          const same = previous.byPath.get(path);
          if (same === undefined) collect(previous, current.keys[i]!);
          else for (const key of same) collect(previous, canonicalKey(current.keys[i]!, key));
        }
        let cursor = path;
        while (true) {
          const slash = cursor.lastIndexOf('/');
          if (slash < 0) break;
          cursor = cursor.slice(0, slash);
          if (cursor === '') break;
          for (const previous of index.get(cursor)?.values() ?? []) {
            for (const key of previous.byPath.get(cursor) ?? []) collect(previous, key);
          }
        }
        for (const [key, ids] of matches) {
          const group = groups.get(`${key}\u0000overlap`) ?? { key, relation: 'overlap' as const, taskIds: new Set<string>() };
          group.taskIds.add(current.id);
          for (const id of ids) group.taskIds.add(id);
          groups.set(`${key}\u0000overlap`, group);
        }
        continue;
      }
      for (const previous of index.get(path)?.values() ?? []) {
        const same = previous.byPath.get(path);
        if (same === undefined) addMatch(previous, current, current.keys[i]!);
        else for (const key of same) addMatch(previous, current, canonicalKey(current.keys[i]!, key));
      }
      let cursor = path;
      while (true) {
        const slash = cursor.lastIndexOf('/');
        if (slash < 0) break;
        cursor = cursor.slice(0, slash);
        if (cursor === '') break;
        for (const previous of index.get(cursor)?.values() ?? []) {
          for (const key of previous.byPath.get(cursor) ?? []) addMatch(previous, current, key);
        }
      }
    }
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
  const writeConflicts = [...groups.values()].map((group) => ({ key: group.key, taskIds: [...group.taskIds].sort(), relation: group.relation }));
  writeConflicts.sort((a, b) => compareText(a.key, b.key) || compareText(a.relation, b.relation));
  return { writeConflicts, undeclaredCount };
}
export function dispatchWriteOverlaps(tasks: readonly Task[], taskId: string): Array<{ key: string; withTask: string; relation: 'ordered' | 'overlap' }> {
  return computeWriteOverlaps(tasks).writeConflicts.filter((group) => group.taskIds.includes(taskId))
    .flatMap((group) => group.taskIds.filter((id) => id !== taskId).map((withTask) => ({ key: group.key, withTask, relation: group.relation })));
}
