import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { at, draft, observed, scenario, withFolder } from './scenario.mjs';

// 一次完整的两站停用通知交接：
// 通知只在明确站点与停用决定范围内有效；收悉证明与现场移除证据分开到达、各自补齐；
// 早先因教学安排的移除不能替代停用后的处置；同频道其他停用的签收不能抵用本次通知。
const entry = fileURLToPath(new URL('../bin/lesson-receipts.mjs', import.meta.url));

withFolder((folder) => {
  const { signed, roster } = scenario();
  const db = join(folder, 'handoff.sqlite');
  function invoke(args, input) {
    const child = spawnSync(process.execPath, [entry, ...args],
      { input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }
  const operation = (verb, request, minute, input) => invoke([db, verb, request, at(minute), '-'], input);
  const submission = (request, minute, key, kind, body, signedAt = minute) =>
    operation('submit', request, minute, signed(key, kind, signedAt, body));
  const board = (minute, query = { release: 'primer-one' }) =>
    invoke([db, 'query', 'notices', at(minute), '-'], query);
  const row = (result, site) => result.items.find((item) => item.site === site);

  // 1. 报审、独立复核、两站安装，随后县资料保管人一键停用旧课件。
  operation('init', 'initialize', 0, roster);
  const proposed = submission('proposal', 1, 'writer', 'proposal', draft());
  submission('approval', 2, 'reviewer', 'approval',
    { release: 'primer-one', digest: proposed.digest, starts: at(3) });
  submission('north-install', 4, 'northkey', 'receipt', observed('north', 1, 'primer-one'));
  submission('south-install', 5, 'southkey', 'receipt', observed('south', 1, 'primer-one'));
  // north 早先因教学安排在停用前撤过一次，这份回执不能替代本次停用后的处置。
  submission('north-early-removal', 8, 'northkey', 'receipt',
    observed('north', 2, 'primer-one', [], { state: 'removed' }), 8);
  const suspension = submission('suspend', 10, 'custodian', 'suspension',
    { release: 'primer-one', reason: '旧课件停用，等待替换版' });
  assert.equal(suspension.status, 'suspended');

  // 2. 保管人正式交付停用通知，明确点名两个站点。
  const notice = submission('deliver-notice', 12, 'custodian', 'notice',
    { notice: 'weekend-stop', release: 'primer-one', sites: ['north', 'south'], note: '周末停用旧课件' });
  assert.deepEqual(notice.sites.sort(), ['north', 'south']);

  // 3. 交接前的分工：north 值班人先确认收悉（仍在找纸质备份，未现场处置）；
  //    south 现场先撤下教材，但负责收通知的人还没核对这次停用通知。
  submission('north-ack', 13, 'northkey', 'notice-ack',
    { notice: 'weekend-stop', site: 'north' });
  submission('south-removal', 14, 'southkey', 'receipt',
    observed('south', 2, 'primer-one', [], { state: 'removed' }), 14);
  const handoff = board(14);
  assert.equal(row(handoff, 'north').status, 'acknowledged_awaiting_removal');
  assert.equal(row(handoff, 'north').nextAction, 'remove');
  assert.equal(row(handoff, 'south').status, 'removal_unacknowledged');
  assert.equal(row(handoff, 'south').nextAction, 'acknowledge');
  // north 停用前的旧移除回执不被认作本次处置。
  assert.equal(row(handoff, 'north').removal, null);

  // 4. 下一班接手，按看板各自的待办补齐证据，任一方的动作都不会被当成整站收口。
  submission('north-removal', 15, 'northkey', 'receipt',
    observed('north', 3, 'primer-one', [], { state: 'removed' }), 15);
  submission('south-ack', 16, 'southkey', 'notice-ack',
    { notice: 'weekend-stop', site: 'south' });
  const ready = board(16);
  assert.equal(row(ready, 'north').status, 'ready_to_close');
  assert.equal(row(ready, 'south').status, 'ready_to_close');

  // 5. 双方证据齐备后由保管人逐站办结，办结依据分开保留收悉与移除两份证据摘要。
  const closeNorth = submission('close-north', 17, 'custodian', 'notice-close',
    { notice: 'weekend-stop', site: 'north', note: '收悉与停用后现场移除均核对一致' });
  assert.equal(closeNorth.status, 'closed');
  assert.equal(closeNorth.basis.removal.sequence, 3);
  assert.equal(closeNorth.basis.removal.observed, Date.parse(at(15)));
  assert.equal(closeNorth.basis.ack.observed, Date.parse(at(13)));
  assert.notEqual(closeNorth.basis.ack.digest, closeNorth.basis.removal.digest);
  submission('close-south', 18, 'custodian', 'notice-close',
    { notice: 'weekend-stop', site: 'south', note: '补签收悉与现场移除一致' });

  // 6. 值班看板同时呈现：曾经的两类待办已清零，两站均带办结依据；审计链可重放。
  const finished = board(18);
  assert.equal(finished.counts.closed, 2);
  for (const site of ['north', 'south']) {
    const item = row(finished, site);
    assert.equal(item.status, 'closed');
    assert.equal(item.nextAction, null);
    assert.ok(item.closed.ack.digest && item.closed.removal.digest);
  }
  const audit = invoke([db, 'audit']);
  assert.equal(audit.projection, 'verified');

  // 7. 历史位置视图：交接当时（south 移除入库后，日志位置 10）north 仍等现场处理，
  //    后续事件不会改写该位置的结论。
  //    位置计数：1 init、2 proposal、3 approval、4-6 三条回执、7 suspension、
  //    8 notice、9 north-ack、10 south-removal。
  const asKnown = invoke([db, 'as-known', '10', 'notices', at(14), '-'],
    { release: 'primer-one' });
  assert.equal(row(asKnown.result, 'north').status, 'acknowledged_awaiting_removal');
  assert.equal(row(asKnown.result, 'south').status, 'removal_unacknowledged');

  console.log(JSON.stringify({
    delivered: notice.notice,
    atHandoff: handoff.counts,
    closed: finished.counts,
    auditedThrough: audit.through,
  }));
});
