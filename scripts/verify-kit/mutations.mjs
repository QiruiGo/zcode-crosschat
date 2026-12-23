import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG, cleanupMutationCopy, copyForMutation, linkDependencies, parseVitest, realpathSync, result, run, testCommand } from './lib.mjs';

function failedTests(parsed, files) {
  return files.flatMap((file) => (parsed.byFile.get(file)?.failed ?? []).map((name) => ({ file, test: name })));
}

function runTests(root, files, tempDir, label) {
  const output = join(tempDir, `${label}.json`);
  const [command, args, cwd] = testCommand(root, files, output);
  const spawned = run(command, args, { cwd });
  return { spawned, parsed: parseVitest(output), evidence: { label, ...spawned.evidence, report: output } };
}

export async function checkMutations(root, options) {
  if (options.skipMutations) return [];
  const wanted = new Set(options.selected);
  const recipes = CONFIG.mutations.filter((recipe) => wanted.size === 0 || wanted.has(recipe.id) || wanted.has('M'));
  if (!recipes.length) return [];
  const realModules = realpathSync(join(root, 'plugin/node_modules'));
  const out = [];
  for (const recipe of recipes) {
    const copy = copyForMutation(root, options.tempDir);
    const dependencyTarget = join(copy, 'plugin/node_modules');
    const checks = [];
    try {
      linkDependencies(copy, realModules);
      const baseline = runTests(copy, recipe.tests, options.tempDir, `${recipe.id}-baseline`);
      checks.push(baseline.evidence);
      if (baseline.spawned.status !== 0) {
        out.push(result(recipe.id, 'unverified', '原版目标测试未通过，无法判定变异有效性', { recipe: recipe.id, target: recipe.target, knownGap: recipe.knownGap === true, failedTests: failedTests(baseline.parsed, recipe.tests), checks }));
        continue;
      }
      const target = join(copy, recipe.target);
      const source = readFileSync(target, 'utf8');
      const first = source.indexOf(recipe.anchor);
      if (first < 0 || source.indexOf(recipe.anchor, first + 1) >= 0) {
        out.push(result(recipe.id, 'unverified', '精确锚点未找到或不是唯一锚点', { recipe: recipe.id, target: recipe.target, knownGap: recipe.knownGap === true, checks }));
        continue;
      }
      writeFileSync(target, source.slice(0, first) + recipe.replacement + source.slice(first + recipe.anchor.length), 'utf8');
      const mutated = runTests(copy, recipe.tests, options.tempDir, `${recipe.id}-mutated`);
      checks.push(mutated.evidence);
      const failed = failedTests(mutated.parsed, recipe.tests);
      let status;
      let summary;
      if (mutated.spawned.status === 0) {
        status = 'fail';
        summary = recipe.knownGap ? '已知缺口：去掉装饰器注册后目标测试仍绿' : '测试缺口：应用变异后目标测试仍绿';
      } else if (failed.length) {
        status = 'pass';
        summary = `变异被测试捕获（${failed.length} 个失败用例）`;
      } else {
        status = 'unverified';
        summary = '变异后未得到可归属的失败用例，可能编译或加载失败';
      }
      out.push(result(recipe.id, status, summary, { recipe: recipe.id, target: recipe.target, tests: recipe.tests, knownGap: recipe.knownGap === true, failedTests: failed, checks }));
    } catch (error) {
      out.push(result(recipe.id, 'unverified', `变异流程异常：${String(error)}`, { recipe: recipe.id, target: recipe.target, knownGap: recipe.knownGap === true, checks }));
    } finally {
      cleanupMutationCopy(copy, dependencyTarget);
    }
  }
  return out;
}
