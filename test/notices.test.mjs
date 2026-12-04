import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, draft, observed } from '../examples/scenario.mjs';
import { fixture } from './fixture.mjs';

// 构造已发布且在两站安装、随后在 minute 10 被停用的课件。
function suspendedFixture() {
  const f = fixture();
  f.publish();
  f.record('north', 1, 4);
  f.record('south', 1, 5);
  f.submit('suspend', 10, 'custodian', 'suspension',
    { release: 'primer-one', reason: '资料停止用于现场课' });
  return f;
}

test('notice delivery requires an effective suspension and stays within its site scope', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  assert.throws(() => f.submit('early-notice', 6, 'custodian', 'notice',
    { notice: 'stop-note', release: 'primer-one', sites: ['north'] }),
  { code: 'notice_without_suspension' });
  f.record('north', 1, 4);
  f.record('south', 1, 5);
  f.submit('suspend', 10, 'custodian', 'suspension',
    { release: 'primer-one', reason: '停用' });
  // 通知只可点名停用决定覆盖的站点，不能扩大到范围外站点。
  assert.throws(() => f.submit('wide-notice', 11, 'custodian', 'notice',
    { notice: 'stop-note', release: 'primer-one', sites: ['north', 'ghost'] }),
  { code: 'notice_scope' });
  const delivered = f.submit('notice', 12, 'custodian', 'notice',
    { notice: 'stop-note', release: 'primer-one', sites: ['north', 'south'], note: '周末停用旧课件' });
  assert.deepEqual(delivered.sites.sort(), ['north', 'south']);
  assert.equal(delivered.status, 'delivered');
  // 同一通知编号不可重复办理。
  assert.throws(() => f.submit('dup-notice', 13, 'custodian', 'notice',
    { notice: 'stop-note', release: 'primer-one', sites: ['north'] }),
  { code: 'notice_exists' });
  // 同一停用决定可发起新一轮通知，但它是独立的一轮，不收成旧通知的重复件。
  const second = f.submit('second-round', 13, 'custodian', 'notice',
    { notice: 'other-note', release: 'primer-one', sites: ['north'] });
  assert.equal(second.status, 'delivered');
  const detail = f.query('notice', { notice: 'other-note' }, 13);
  assert.equal(detail.targets[0].ack, null);
  assert.equal(detail.targets[0].status, 'awaiting_both');
});

test('acknowledgment is scoped to one notice on one site and cannot be borrowed across notices', (t) => {
  const f = suspendedFixture();
  t.after(() => f.register.close());
  f.submit('notice', 12, 'custodian', 'notice',
    { notice: 'stop-note', release: 'primer-one', sites: ['north', 'south'] });
  // 未知通知不能收悉。
  assert.throws(() => f.submit('bad-ack', 13, 'northkey', 'notice-ack',
    { notice: 'missing', site: 'north' }), { code: 'unknown_notice' });
  // 站点资格只覆盖本站，不能替另一站签收。
  assert.throws(() => f.submit('cross-site', 13, 'northkey', 'notice-ack',
    { notice: 'stop-note', site: 'south' }), { code: 'key_site_scope' });
  const northAck = f.submit('north-ack', 13, 'northkey', 'notice-ack',
    { notice: 'stop-note', site: 'north' });
  assert.equal(northAck.status, 'acknowledged');
  // 同站重复收悉同一通知被拒绝，不能用重复签收冲抵。
  assert.throws(() => f.submit('north-ack-again', 14, 'northkey', 'notice-ack',
    { notice: 'stop-note', site: 'north' }), { code: 'notice_already_acknowledged' });
  // 收悉时刻早于通知交付不合规，保证收悉时间能解释下一步责任。
  assert.throws(() => f.submit('backdated', 14, 'southkey', 'notice-ack',
    { notice: 'stop-note', site: 'south' }, 11), { code: 'ack_order' });
});

test('a removal observed before suspension cannot close the notice even after a later ack', (t) => {
  const f = suspendedFixture();
  t.after(() => f.register.close());
  // 教学安排原因在停用生效前（minute 8 < 10）已移除，属于早先回执。
  f.record('north', 2, 8, 11, 'primer-one', [], { state: 'removed' });
  f.submit('notice', 12, 'custodian', 'notice',
    { notice: 'stop-note', release: 'primer-one', sites: ['north', 'south'] });
  f.submit('north-ack', 13, 'northkey', 'notice-ack', { notice: 'stop-note', site: 'north' });
  const board = f.query('notices', { release: 'primer-one' }, 13);
  const north = board.items.find((row) => row.site === 'north');
  assert.equal(north.status, 'acknowledged_awaiting_removal');
  assert.equal(north.removal, null);
  assert.throws(() => f.submit('premature-close', 14, 'custodian', 'notice-close',
    { notice: 'stop-note', site: 'north', note: '尝试以旧回执办结' }),
  { code: 'removal_not_verified' });
  // 停用生效后独立核对原课件并登记本次处置，才可作为办结依据。
  f.record('north', 3, 15, 15, 'primer-one', [], { state: 'removed' });
  const after = f.query('notices', { release: 'primer-one' }, 15);
  const northAgain = after.items.find((row) => row.site === 'north');
  assert.equal(northAgain.status, 'ready_to_close');
  assert.equal(northAgain.removal.sequence, 3);
  assert.equal(northAgain.removal.release, 'primer-one');
  assert.equal(northAgain.removal.observed, Date.parse(at(15)));
});

test('acknowledgment and field removal arrive separately and each can be completed later', (t) => {
  const f = suspendedFixture();
  t.after(() => f.register.close());
  f.submit('notice', 12, 'custodian', 'notice',
    { notice: 'stop-note', release: 'primer-one', sites: ['north', 'south'] });
  // north 先收悉；south 现场先撤、值班人尚未核对通知。
  f.submit('north-ack', 13, 'northkey', 'notice-ack', { notice: 'stop-note', site: 'north' });
  f.record('south', 2, 14, 14, 'primer-one', [], { state: 'removed' });
  let board = f.query('notices', { release: 'primer-one' }, 14);
  assert.equal(board.counts.removal_unacknowledged ?? 0, 1);
  const southOnly = board.items.find((row) => row.site === 'south');
  assert.equal(southOnly.status, 'removal_unacknowledged');
  assert.equal(southOnly.ack, null);
  assert.equal(southOnly.nextAction, 'acknowledge');
  assert.equal(board.items.find((row) => row.site === 'north').status,
    'acknowledged_awaiting_removal');
  // 通知收悉人后来补签收悉证据，移除证据已在，进入可办结。
  f.submit('south-ack', 16, 'southkey', 'notice-ack', { notice: 'stop-note', site: 'south' });
  board = f.query('notices', { release: 'primer-one' }, 16);
  assert.equal(board.items.find((row) => row.site === 'south').status, 'ready_to_close');
  // 反向顺序：north 先收悉、后补现场移除，同样允许补齐。
  f.record('north', 2, 17, 17, 'primer-one', [], { state: 'removed' });
  board = f.query('notices', { release: 'primer-one' }, 17);
  assert.equal(board.items.find((row) => row.site === 'north').status, 'ready_to_close');
});
test('closing needs both proofs, keeps their evidence separately, and an ack never serves another notice', (t) => {
  const f = suspendedFixture();
  t.after(() => f.register.close());
  f.submit('notice-one', 12, 'custodian', 'notice',
    { notice: 'stop-note', release: 'primer-one', sites: ['north', 'south'] });
  f.submit('north-ack', 13, 'northkey', 'notice-ack', { notice: 'stop-note', site: 'north' });
  f.record('north', 2, 14, 14, 'primer-one', [], { state: 'removed' });
  // 两项缺一时禁止办结。
  assert.throws(() => f.submit('close-south', 15, 'custodian', 'notice-close',
    { notice: 'stop-note', site: 'south', note: 'south 两项均缺' }),
  { code: 'notice_not_acknowledged' });
  const closed = f.submit('close-north', 15, 'custodian', 'notice-close',
    { notice: 'stop-note', site: 'north', note: '收悉与停用后移除均已核对' });
  assert.equal(closed.status, 'closed');
  assert.equal(closed.basis.removal.sequence, 2);
  assert.equal(closed.basis.removal.release, 'primer-one');
  assert.ok(closed.basis.ack.digest);
  assert.ok(closed.basis.removal.digest);
  assert.notEqual(closed.basis.ack.digest, closed.basis.removal.digest);
  // 办结后不可重复办结。
  assert.throws(() => f.submit('close-again', 16, 'custodian', 'notice-close',
    { notice: 'stop-note', site: 'north', note: '重复办结' }),
  { code: 'notice_already_closed' });
  // 同稿第二份通知是独立的一轮，north 的旧收悉和已办结引用的旧移除都不能抵用。
  f.submit('notice-two', 17, 'custodian', 'notice',
    { notice: 'stop-note-2', release: 'primer-one', sites: ['north', 'south'] });
  const detail = f.query('notice', { notice: 'stop-note-2' }, 17);
  assert.equal(detail.targets.find((row) => row.site === 'north').ack, null);
  assert.equal(detail.targets.find((row) => row.site === 'north').status, 'awaiting_both');
  assert.throws(() => f.submit('borrow-ack', 18, 'custodian', 'notice-close',
    { notice: 'stop-note-2', site: 'north', note: '用上一轮签收办结' }),
  { code: 'notice_not_acknowledged' });
  // 即使补了新一轮收悉，上一轮已引用的移除回执仍不能作为本轮办结依据。
  f.submit('north-ack-2', 19, 'northkey', 'notice-ack',
    { notice: 'stop-note-2', site: 'north' });
  assert.equal(f.query('notices', { release: 'primer-one', site: 'north' }, 19).items
    .find((row) => row.notice === 'stop-note-2').status, 'acknowledged_awaiting_removal');
  assert.throws(() => f.submit('stale-removal-close', 20, 'custodian', 'notice-close',
    { notice: 'stop-note-2', site: 'north', note: '用上一轮移除办结' }),
  { code: 'removal_not_verified' });
  // 本轮通知交付后重新独立核对移除，才允许办结新一轮。
  f.record('north', 3, 21, 21, 'primer-one', [], { state: 'removed' });
  const secondClose = f.submit('close-north-2', 22, 'custodian', 'notice-close',
    { notice: 'stop-note-2', site: 'north', note: '新一轮停用处置核对' });
  assert.equal(secondClose.status, 'closed');
  assert.equal(secondClose.basis.removal.sequence, 3);
});

test('the two-site handoff board shows pending work and closure basis for the next shift', (t) => {
  const f = suspendedFixture();
  t.after(() => f.register.close());
  f.submit('notice', 12, 'custodian', 'notice',
    { notice: 'stop-note', release: 'primer-one', sites: ['north', 'south'] });
  // north：已收悉，仍等现场处理。
  f.submit('north-ack', 13, 'northkey', 'notice-ack', { notice: 'stop-note', site: 'north' });
  // south：现场先撤，收悉证明未到。
  f.record('south', 2, 14, 14, 'primer-one', [], { state: 'removed' });
  const handoff = f.query('notices', { release: 'primer-one' }, 14);
  assert.equal(handoff.total, 2);
  const bySite = Object.fromEntries(handoff.items.map((row) => [row.site, row]));
  assert.equal(bySite.north.status, 'acknowledged_awaiting_removal');
  assert.equal(bySite.north.nextAction, 'remove');
  assert.equal(bySite.south.status, 'removal_unacknowledged');
  assert.equal(bySite.south.nextAction, 'acknowledge');
  // 下一班按各自待办补齐并办结 north，看板同时保留两类待办与一项办结依据。
  f.record('north', 2, 15, 15, 'primer-one', [], { state: 'removed' });
  f.submit('south-ack', 16, 'southkey', 'notice-ack', { notice: 'stop-note', site: 'south' });
  f.submit('close-north', 17, 'custodian', 'notice-close',
    { notice: 'stop-note', site: 'north', note: '值班交接后核对完成' });
  const next = f.query('notices', { release: 'primer-one' }, 17);
  const rows = Object.fromEntries(next.items.map((row) => [row.site, row]));
  assert.equal(rows.north.status, 'closed');
  assert.equal(rows.north.closed.note, '值班交接后核对完成');
  assert.equal(rows.north.closed.removal.observed, Date.parse(at(15)));
  assert.equal(rows.north.closed.ack.observed, Date.parse(at(13)));
  assert.equal(rows.south.status, 'ready_to_close');
  assert.equal(next.counts.closed, 1);
  assert.equal(next.counts.ready_to_close, 1);
  // 单站筛选只返回本站，不把别站动作当成本站收口。
  const southOnly = f.query('notices', { release: 'primer-one', site: 'south' }, 17);
  assert.equal(southOnly.total, 1);
  assert.equal(southOnly.items[0].site, 'south');
  assert.equal(southOnly.items[0].status, 'ready_to_close');
});
