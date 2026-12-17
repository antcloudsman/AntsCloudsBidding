/**
 * S1-02 / S2-01 回归断言。
 *  S1-02：旧 runner 被新 runner 取代后不得再写 checkpoint/updateTask，也不得执行 afterSettled。
 *  S2-01：AI 叶子目标与可分配数下限 ≥ 1 / ≥ 分支数，分配阶段 Schema 可满足。
 */
const fs = require('node:fs');
const CLIENT = 'E:/Project/AntsCloudsBidding/client';
const read = (rel) => fs.readFileSync(`${CLIENT}/${rel}`, 'utf-8');

const results = [];
function check(id, title, fn) {
  try { const d = fn(); results.push({ id, status: 'PASS' }); console.log(`PASS ${id} ${title} ${JSON.stringify(d).slice(0, 220)}`); }
  catch (e) { results.push({ id, status: 'FAIL' }); console.log(`FAIL ${id} ${title} ${e?.message || e}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

check('S1-02', '旧 runner 被取代后 checkpoint/updateTask/afterSettled 均被阻断', () => {
  const src = read('electron/services/taskService.cjs');
  const start = src.indexOf('function startManagedTask(');
  const body = src.slice(start, start + 16000);
  assert(/const previousControl = activeTaskControls\.get\(type\);\s*if \(previousControl\) previousControl\.superseded = true;/.test(body), '未把旧 control 标记为 superseded');
  assert(/const applyTaskPatch = \(partial\) => \{\s*if \(taskControl\.superseded\) return currentTask;/.test(body), 'applyTaskPatch 未守卫 superseded');
  assert(/const updateTask = \(partial, workspaceState = \{\}, eventPatch\) => \{\s*if \(taskControl\.superseded\) return currentTask;/.test(body), 'updateTask 未守卫 superseded');
  assert(/if \(taskControl\.superseded\) \{\s*return \{ task: currentTask, ignored: true \};\s*\}/.test(body), 'checkpointTask 未守卫 superseded');
  assert(/const superseded = Boolean\(taskControl\.superseded\);/.test(body), 'finally 未识别 superseded');
  assert(/if \(!aborted && !superseded\) startOptions\.afterSettled\?\.\(\);/.test(body), 'afterSettled 未被阻断');
  return { markedSuperseded: true, checkpointGuard: true, updateGuard: true, afterSettledGuard: true };
});

check('S2-01a', 'deriveTargetLeafCount 下限为 1', () => {
  const { deriveTargetLeafCount } = require(`${CLIENT}/electron/services/outlineGenerationTaskV2.cjs`);
  assert(deriveTargetLeafCount({ maximumWords: 100, sectionWords: 1000 }) >= 1, 'max-only 仍可能为 0/负');
  assert(deriveTargetLeafCount({ minimumWords: 10, maximumWords: 20, sectionWords: 5000 }) >= 1, '平均算法仍可能为 0');
  const normal = deriveTargetLeafCount({ minimumWords: 50000, maximumWords: 70000, sectionWords: 2000 });
  assert(normal === Math.ceil(60000 / 2000), `常规目标被改变: ${normal}`);
  return { tiny: deriveTargetLeafCount({ maximumWords: 100, sectionWords: 1000 }), normal };
});

check('S2-01b', '非独立成册也执行叶子下限（分支数/固定叶子）', () => {
  const { enforceMinimumLeafTarget } = require(`${CLIENT}/electron/services/outlineGenerationTaskV2.cjs`);
  assert(enforceMinimumLeafTarget(2, 1, 3) === 4, '目标 2、固定 1、3 分支应调整为 4');
  assert(enforceMinimumLeafTarget(1, 5, 2) === 7, '固定叶子 5 + 2 分支应至少 7');
  assert(enforceMinimumLeafTarget(null, 5, 2) === null, 'null 目标应保持 agent-decides');
  const src = read('electron/services/outlineGenerationTaskV2.cjs');
  assert(!/if \(standaloneTechnical\) \{\s*const requestedLeafTarget = targetLeafCount;/.test(src), '仍只在 standalone 下执行下限');
  assert(/Math\.max\(1, technicalBranches\.length\)/.test(src), '分支数下限未保护');
  // 分配阶段：allocated = target - fixed ≥ 分支数 ≥ 1
  const fixed = 2; const branches = 3; const target = enforceMinimumLeafTarget(1, fixed, branches);
  assert(target - fixed === branches && target - fixed >= 1, '分配数仍不可满足');
  return { nonStandaloneEnforced: true, allocated: target - fixed };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
process.exit(fail > 0 ? 2 : 0);

