import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { inspectArchive } from '../records/archive.mjs';
import { Register } from '../records/register.mjs';
import { readState } from '../views/status.mjs';
import { at, observed, wrong, withFolder } from '../examples/scenario.mjs';
import { fixture } from './fixture.mjs';

const north = { site: 'north', channel: 'starter' };
const cli = fileURLToPath(new URL('../bin/lesson-receipts.mjs', import.meta.url));

test('as-known replay retains earlier evidence despite later receipt and suspension', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  const pending = f.record('north', 2, 7, 8, 'primer-one', wrong);
  f.record('north', 1, 6, 9);
  f.submit('pause', 10, 'custodian', 'suspension', { release: 'primer-one', reason: '停用' });
  assert.throws(() => f.query('station', north, 8), { code: 'view_time' });
  const earlier = f.register.history(pending.position);
  assert.equal(earlier.head, pending.journalDigest);
  assert.equal(readState(earlier.state, 'station', north, at(8)).status, 'awaiting_prior_receipt');
  assert.equal(readState(earlier.state, 'receipt', { ...north, sequence: 2 }, at(8)).status, 'awaiting_prior_receipt');
  assert.equal(f.query('receipt', { ...north, sequence: 2 }, 10).status, 'inventory_mismatch');
  assert.equal(f.query('station', north, 10).status, 'suspended');
  assert.throws(() => f.register.history(7), { code: 'history_cutoff' });
});

test('rebuild restores a corrupt projection while preserving original evidence chain', () => {
  withFolder((folder) => {
    const path = join(folder, 'stored.sqlite');
    const f = fixture(path);
    try {
      f.publish();
      const intended = f.record('north', 1, 4);
      const db = new DatabaseSync(path);
      try {
        db.prepare('UPDATE projection SET state=? WHERE slot=1').run('{}');
      } finally {
        db.close();
      }
      assert.throws(() => f.query('station', north, 4), { code: 'projection_digest' });
      const audit = f.register.audit();
      assert.equal(audit.projection, 'different');
      assert.equal(audit.head, intended.journalDigest);
      const repaired = f.register.audit(true);
      assert.equal(repaired.projection, 'rebuilt');
      assert.equal(repaired.head, audit.head);
      assert.equal(f.query('station', north, 4).status, 'ready');
      assert.equal(f.register.audit().projection, 'verified');
    } finally {
      f.register.close();
    }
  });
});

test('rebuild refuses to repair a altered source evidence chain', () => {
  withFolder((folder) => {
    const path = join(folder, 'stored.sqlite');
    const f = fixture(path);
    try {
      f.publish();
      f.record('north', 1, 4);
      const db = new DatabaseSync(path);
      try {
        db.prepare('UPDATE events SET clock=0 WHERE position=2').run();
      } finally {
        db.close();
      }
      assert.throws(() => f.register.audit(), { code: 'journal_digest' });
      assert.throws(() => f.register.audit(true), { code: 'journal_digest' });
      assert.throws(() => f.register.exportArchive(4), { code: 'journal_digest' });
    } finally {
      f.register.close();
    }
  });
});

test('independent checkpoint gates restore and retains exactly the agreed prefix', (t) => {
  const f = fixture();
  const spare = new Register(':memory:');
  t.after(() => {
    f.register.close();
    spare.close();
  });
  f.publish();
  const recorded = f.record('north', 1, 4);
  const checkpoint = { position: 4, head: recorded.journalDigest };
  f.record('south', 1, 5);
  const archive = f.register.exportArchive(4);
  assert.equal(archive.entries.length, 4);
  assert.equal(inspectArchive(archive, checkpoint).authority, 'county-literacy');
  assert.throws(() => spare.restoreArchive(archive, { ...checkpoint, head: 'a'.repeat(64) }),
    { code: 'archive_checkpoint' });
  const partial = { ...archive, entries: archive.entries.slice(0, 3) };
  assert.throws(() => spare.restoreArchive(partial, checkpoint), { code: 'bad_count' });
  const altered = structuredClone(archive);
  altered.entries[3].response.through = 99;
  assert.throws(() => spare.restoreArchive(altered, checkpoint), { code: 'archive_digest' });
  assert.equal(spare.audit().through, 0);
  assert.equal(spare.restoreArchive(archive, checkpoint).status, 'restored');
  assert.equal(spare.audit().head, checkpoint.head);
  assert.equal(readState(spare.state(), 'station', north, at(4)).status, 'ready');
  assert.throws(() => spare.restoreArchive(archive, checkpoint), { code: 'archive_nonempty' });
  assert.equal(f.register.audit().through, 5);
});

test('chronological history pagination keeps current state and evidence status separate', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.record('north', 3, 7, 8, 'primer-one', wrong);
  f.record('north', 1, 5, 9);
  const first = f.query('delivery-history', { ...north, limit: 1 }, 9);
  assert.equal(first.current.status, 'awaiting_prior_receipt');
  assert.equal(first.items[0].status, 'confirmed');
  assert.equal(first.next, 1);
  const waiting = f.query('delivery-history', { ...north, after: first.next, result: 'awaiting_prior_receipt' }, 9);
  assert.equal(waiting.items[0].sequence, 3);
  assert.equal(waiting.items[0].appliedAt, null);
  f.record('north', 2, 6, 10);
  const afterFill = f.query('delivery-history', { ...north, result: 'inventory_mismatch' }, 10);
  assert.equal(afterFill.matched, 1);
  assert.equal(afterFill.items[0].appliedAt, Date.parse(at(10)));
  assert.equal(afterFill.items[0].observed, Date.parse(at(7)));
  assert.equal(afterFill.counts.confirmed, 2);
});

function childSubmit(path, evidence) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, path, 'submit', 'same-request', at(4), '-']);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(JSON.parse(stdout));
      else reject(new Error(stderr));
    });
    child.stdin.end(JSON.stringify(evidence));
  });
}

test('separate processes serialize the same signed receipt and durable reads agree', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const folder = await mkdtemp(join(tmpdir(), 'lesson-concurrency-'));
  const path = join(folder, 'concurrent.sqlite');
  try {
    const f = fixture(path);
    f.publish();
    const material = f.signed('northkey', 'receipt', 4, observed('north', 1, 'primer-one'));
    f.register.close();
    const results = await Promise.all([childSubmit(path, material), childSubmit(path, material)]);
    assert.deepEqual(results.map((value) => value.duplicate).sort(), [false, true]);
    assert.equal(results[0].journalDigest, results[1].journalDigest);
    assert.equal(results[0].position, results[1].position);
    const reopened = new Register(path);
    try {
      const ledger = reopened.journalPage(2, 1);
      assert.equal(ledger.items[0].kind, 'approval');
      assert.equal(ledger.next, 3);
      assert.equal(reopened.journalPage(3, 2).items[0].kind, 'receipt');
      assert.equal(reopened.journalPage(3, 2).next, null);
      assert.equal(reopened.audit().through, 4);
      assert.equal(readState(reopened.state(), 'station', north, at(4)).status, 'ready');
      assert.ok(statSync(path).size > 0);
      assert.equal(readFileSync(path).subarray(0, 15).toString(), 'SQLite format 3');
    } finally {
      reopened.close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
