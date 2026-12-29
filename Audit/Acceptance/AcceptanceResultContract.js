// @aiep cross-project-audit-contract-improvement-plan#feature/proof-contract
'use strict';

const TAP_FIELDS = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
const { validateVitestResult } = require('./VitestTestInvocation.js');

function validateAcceptanceResult(contract, output, command) {
  if (contract === undefined) return null;
  if (contract === 'vitest-json') return validateVitestResult(output, command);
  if (contract !== 'tap') return { code: 'E_ACCEPTANCE_RESULT_CONTRACT', message: 'resultContract 只支持 tap 或 vitest-json。' };
  const text = Buffer.isBuffer(output) ? output.toString('utf8') : String(output ?? '');
  const lines = text.split(/\r?\n/);
  if (lines.find((line) => line.trim()) !== 'TAP version 13') return tapFailure('结果不是以 TAP version 13 开始的 Node 标准 TAP。');
  if (/^\s*Bail out!/m.test(text)) return tapFailure('TAP 含 Bail out，不能作为通过结果。');

  const plans = [];
  const points = [];
  for (let index = 0; index < lines.length; index += 1) {
    const plan = /^(\s*)1\.\.(\d+)\s*$/.exec(lines[index]);
    if (plan) plans.push({ indent: plan[1].length, count: Number(plan[2]), index });
    const point = /^(\s*)(ok|not ok) ([1-9]\d*)(?:\s+-\s+([^\r\n]*?))?(?:\s+# (SKIP|TODO)\b.*)?\s*$/.exec(lines[index]);
    if (point) {
      let suite = false;
      for (let next = index + 1; next < lines.length && /^\s+/.test(lines[next]); next += 1) {
        if (/^\s*\.\.\.$/.test(lines[next])) break;
        if (/^\s+type:\s*'suite'\s*$/.test(lines[next])) suite = true;
      }
      points.push({ indent: point[1].length, id: Number(point[3]), status: point[2], directive: point[5] || '', suite, index });
    } else if (/^\s*(?:not )?ok\b/.test(lines[index])) return tapFailure('TAP 存在格式无效的测试 point。');
  }
  const topPlans = plans.filter((plan) => plan.indent === 0);
  const topPoints = points.filter((point) => point.indent === 0);
  if (topPlans.length !== 1 || topPlans[0].count !== topPoints.length || topPoints.length === 0 || topPoints.some((point, index) => point.id !== index + 1)) return tapFailure('TAP 必须包含唯一顶层计划且与连续编号的顶层 point 匹配。');

  // 嵌套分组会重置 point 编号；每个局部计划只校验其后、同级下一计划前的 point。
  for (const plan of plans.filter((item) => item.indent > 0)) {
    const previousPlan = plans.filter((item) => item.indent === plan.indent && item.index < plan.index).at(-1);
    const start = previousPlan?.index ?? -1;
    const grouped = points.filter((point) => point.indent === plan.indent && point.index > start && point.index < plan.index);
    if (grouped.length !== plan.count || grouped.some((point, index) => point.id !== index + 1)) return tapFailure('TAP 嵌套计划与局部 point 不匹配。');
  }

  const counts = Object.create(null);
  for (const line of lines) {
    const match = /^# (tests|pass|fail|cancelled|skipped|todo|suites) (\S+)\s*$/.exec(line);
    if (!match) continue;
    if (Object.hasOwn(counts, match[1])) return tapFailure(`TAP 摘要字段 ${match[1]} 重复。`);
    const value = Number(match[2]);
    if (!/^\d+$/.test(match[2]) || !Number.isSafeInteger(value)) return tapFailure(`TAP 摘要字段 ${match[1]} 不是非负安全整数。`);
    counts[match[1]] = value;
  }
  if (TAP_FIELDS.some((field) => !Object.hasOwn(counts, field))) return tapFailure('TAP 缺少唯一终态六计数摘要。');
  const tests = points.filter((point) => !point.suite);
  if (points.some((point) => point.status === 'not ok' || point.directive === 'TODO')) return tapFailure('TAP 存在失败或 TODO point，不能作为通过结果。');
  const outcome = { pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  for (const point of tests) {
    if (point.directive === 'TODO') outcome.todo += 1;
    else if (point.status === 'not ok') outcome.fail += 1;
    else if (point.directive === 'SKIP') outcome.skipped += 1;
    else outcome.pass += 1;
  }
  if (counts.suites !== undefined && counts.suites !== points.filter((point) => point.suite).length) return tapFailure('TAP suites 摘要与 suite point 不一致。');
  const total = counts.pass + counts.fail + counts.cancelled + counts.skipped + counts.todo;
  if (counts.tests !== total || counts.tests !== tests.length || Object.keys(outcome).some((field) => counts[field] !== outcome[field])) return tapFailure('TAP 最终计数与测试 point 结果不一致。');
  if (!counts.tests || !counts.pass || counts.fail || counts.cancelled || counts.todo) return tapFailure('TAP 必须至少通过一项，且 fail、cancelled、todo 均为零。');
  return null;
}

function tapFailure(message) {
  return { code: 'E_ACCEPTANCE_RESULT_TAP', message };
}

module.exports = { validateAcceptanceResult };
