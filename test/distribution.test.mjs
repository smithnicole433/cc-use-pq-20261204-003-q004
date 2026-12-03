import assert from 'node:assert/strict';
import { test } from 'node:test';
import { at, draft, observed, wrong } from '../examples/scenario.mjs';
import { readState } from '../views/status.mjs';
import { fixture } from './fixture.mjs';

const north = { site: 'north', channel: 'starter' };
const south = { site: 'south', channel: 'starter' };

test('a released version applies only to its targeted stations and never falls back on expiry', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.record('north', 1, 4);
  f.record('south', 1, 5);
  f.publish(draft('primer-two', 2, ['north'], { expires: at(16) }), 6, 9);
  assert.equal(f.query('release', { release: 'primer-two' }, 8).status, 'scheduled');
  assert.equal(f.query('station', north, 8).expected, 'primer-one');
  assert.equal(f.query('station', north, 9).status, 'awaiting_current_receipt');
  assert.equal(f.query('station', south, 9).status, 'ready');
  f.record('north', 2, 11, 11, 'primer-two');
  assert.equal(f.query('station', north, 12).status, 'ready');
  assert.equal(f.query('station', north, 16).expected, 'primer-two');
  assert.equal(f.query('station', north, 16).status, 'expired');
  assert.equal(f.query('station', south, 16).expected, 'primer-one');
});

test('approved overlap cannot activate ahead of a lower version for the same site', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish(draft(), 1, 10);
  const second = f.submit('second', 3, 'writer', 'proposal', draft('later', 2, ['north']));
  assert.throws(() => f.submit('approval-early', 4, 'reviewer', 'approval',
    { release: 'later', digest: second.digest, starts: at(5) }), { code: 'activation_order' });
  const accepted = f.submit('approval-in-order', 4, 'reviewer', 'approval',
    { release: 'later', digest: second.digest, starts: at(11) });
  assert.equal(accepted.status, 'approved');
  assert.equal(f.query('station', north, 10).expected, 'primer-one');
  assert.equal(f.query('station', north, 11).expected, 'later');
});

test('out-of-order capture blocks its own lane and drains in bounded order', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  const pending = f.record('north', 3, 7, 8, 'primer-one', wrong);
  assert.equal(pending.status, 'awaiting_prior_receipt');
  assert.deepEqual(pending.applied, []);
  f.record('south', 1, 8);
  const waiting = f.query('station', north, 8);
  assert.equal(waiting.through, 0);
  assert.deepEqual(waiting.missing, [{ start: 1, end: 2 }]);
  assert.equal(f.query('station', south, 8).status, 'ready');
  assert.throws(() => f.record('north', 1, 9, 9), { code: 'receipt_order' });
  assert.throws(() => f.record('north', 129, 9), { code: 'sequence_window' });
  const first = f.record('north', 1, 5, 9);
  assert.deepEqual(first.applied.map((entry) => entry.sequence), [1]);
  const second = f.record('north', 2, 6, 10);
  assert.deepEqual(second.applied.map((entry) => entry.sequence), [2, 3]);
  assert.equal(second.applied[1].status, 'inventory_mismatch');
  assert.equal(f.query('station', north, 10).status, 'inventory_mismatch');
});

test('identical signed evidence repeats safely and collision preserves original source', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  const evidence = f.signed('northkey', 'receipt', 4, observed('north', 1, 'primer-one'));
  const original = f.register.operation('first', at(4), evidence);
  const retry = f.register.operation('first', at(10), evidence);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.position, original.position);
  const repeated = f.register.operation('copied', at(10), evidence);
  assert.equal(repeated.status, 'duplicate');
  assert.deepEqual(repeated.applied, []);
  const changed = f.signed('northkey', 'receipt', 4, observed('north', 1, 'primer-one', wrong));
  assert.throws(() => f.register.operation('first', at(10), changed), { code: 'request_conflict' });
  assert.throws(() => f.register.operation('collision', at(10), changed), { code: 'sequence_conflict' });
  const frame = f.query('receipt', { ...north, sequence: 1 }, 10);
  assert.equal(frame.received, Date.parse(at(4)));
  assert.equal(frame.outcome.status, 'confirmed');
});

test('one courier file preserves station signatures and rolls back on conflict', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  const first = f.signed('northkey', 'receipt', 4, observed('north', 1, 'primer-one'));
  const second = f.signed('northkey', 'receipt', 5, observed('north', 2, 'primer-one', wrong));
  const borrowed = f.signed('northkey', 'receipt', 4, observed('south', 1, 'primer-one'));
  assert.throws(() => f.register.operation('problem', at(7), { kind: 'receipt-file', items: [first, second, borrowed] }),
    { code: 'key_site_scope' });
  assert.equal(f.query('station', north, 7).through, 0);
  assert.equal(f.register.audit().through, 3);
  const southReceipt = f.signed('southkey', 'receipt', 6, observed('south', 1, 'primer-one'));
  const file = { kind: 'receipt-file', items: [second, southReceipt, first, first] };
  const result = f.register.operation('correct', at(7), file);
  assert.equal(result.unique, 3);
  assert.equal(result.repeated, 1);
  assert.deepEqual(result.lanes.find((lane) => lane.site === 'north').applied.map((row) => row.status),
    ['confirmed', 'inventory_mismatch']);
  assert.equal(f.query('station', south, 7).status, 'ready');
  assert.equal(f.register.audit().through, 4);
});

test('withdrawal separates installation, removal, replacement and old evidence', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  const installed = f.record('north', 1, 4);
  f.record('south', 1, 5);
  f.submit('stop', 6, 'custodian', 'suspension', { release: 'primer-one', reason: '停课复核' });
  const opened = f.query('withdrawal', { release: 'primer-one' }, 6);
  assert.equal(opened.confirmed, 0);
  assert.equal(opened.counts.removal_not_confirmed, 2);
  f.record('north', 2, 8, 8, 'primer-one', [], { state: 'removed' });
  const held = f.query('withdrawal', { release: 'primer-one', limit: 1 }, 8);
  assert.equal(held.next, 'north');
  assert.equal(held.items[0].status, 'confirmed_removed');
  f.publish(draft('primer-two', 2, ['south']), 9, 12);
  f.record('south', 2, 13, 13, 'primer-two');
  const finished = f.query('withdrawal', { release: 'primer-one', after: 'north' }, 13);
  assert.equal(finished.items[0].status, 'confirmed_replacement');
  assert.equal(finished.confirmed, 2);
  const snapshot = f.register.history(installed.position);
  assert.equal(readState(snapshot.state, 'station', north, at(4)).status, 'ready');
});

test('review preview reads scope and digest without enabling a release', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.record('north', 2, 7);
  f.record('south', 1, 7);
  const submitted = f.submit('next-draft', 8, 'writer', 'proposal', draft('primer-two', 2, ['north']));
  const preview = f.query('rollout', { release: 'primer-two', starts: at(12) }, 8);
  assert.equal(preview.digest, submitted.digest);
  assert.deepEqual(preview.affected[0].flags, ['receipt_gap']);
  assert.equal(preview.untouched[0].release, 'primer-one');
  assert.equal(f.query('station', north, 12).expected, 'primer-one');
  assert.equal(f.query('release', { release: 'primer-two' }, 12).status, 'proposed');
  assert.equal(f.register.audit().through, 6);
});

test('coverage separates absent ordinals from evidence and known discrepancies', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.record('north', 1, 5);
  f.record('north', 3, 7, 7, 'primer-one', wrong);
  const gap = f.query('coverage', { ...north, start: 1, end: 4, exampleLimit: 0 }, 7);
  assert.deepEqual(gap.missing, [{ start: 2, end: 2 }, { start: 4, end: 4 }]);
  assert.equal(gap.totals.pending, 1);
  assert.equal(gap.totals.discrepant, 0);
  assert.equal(gap.examplesOmitted, 1);
  f.record('north', 2, 6, 8);
  const observed = f.query('coverage', { ...north, start: 1, end: 4 }, 8);
  assert.equal(observed.status, 'discrepancy');
  assert.equal(observed.byKey[0].key, 'northkey');
  assert.equal(observed.totals.installed, 2);
  assert.equal(observed.examples[0].sequence, 3);
  assert.equal(observed.current.status, 'inventory_mismatch');
});

test('recovery must be newer, match the site and describe the present', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.record('north', 1, 4, 4, 'primer-one', wrong);
  const matter = { case: 'wrong-pack', ...north, sequence: 1, note: '合成验收发现选择了旧版' };
  f.submit('case', 5, 'supervisor', 'case-open', matter);
  f.record('south', 2, 7);
  assert.throws(() => f.submit('other-site', 7, 'supervisor', 'case-close',
    { case: 'wrong-pack', sequence: 2, note: '跨站不能作为同一现场证据' }), { code: 'no_recovery' });
  f.record('north', 2, 8);
  f.record('north', 3, 9);
  assert.throws(() => f.submit('outdated', 10, 'supervisor', 'case-close',
    { case: 'wrong-pack', sequence: 2, note: '须使用最新回执' }), { code: 'proof_not_current' });
  const closure = { case: 'wrong-pack', sequence: 3, note: '新包通过验证' };
  assert.throws(() => f.submit('deputy', 10, 'deputy', 'case-close', closure), { code: 'case_owner' });
  const outcome = f.submit('verified', 10, 'supervisor', 'case-close', closure);
  assert.equal(outcome.state, 'closed');
  assert.equal(f.query('case', { case: 'wrong-pack' }, 10).original.outcome.status, 'inventory_mismatch');
  assert.equal(f.query('cases', { site: 'north' }, 10).open, 0);
  assert.equal(f.query('station', north, 10).last.sequence, 3);
});
