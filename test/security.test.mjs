import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { asset, at, draft, files, observed, scenario, withFolder } from '../examples/scenario.mjs';
import { authenticate, roster } from '../domain/roster.mjs';
import { digest, instant } from '../domain/values.mjs';
import { compareInventory, envelope, inventory } from '../domain/protocol.mjs';
import { measure } from '../distribution/measure.mjs';
import { fixture } from './fixture.mjs';

test('reject non-canonical date and digest input', () => {
  for (const value of ['2026-12-04', '2026-12-04T01:00:00Z', '2026-02-30T01:00:00.000Z']) {
    assert.throws(() => instant(value), { code: 'bad_time' }, value);
  }
  assert.equal(instant(at(5)), Date.UTC(2026, 11, 4, 1, 5));
  assert.throws(() => digest(files[0].sha256.toUpperCase()), { code: 'bad_digest' });
  assert.equal(digest(files[0].sha256), files[0].sha256);
});

test('reject ambiguous inventories and compare normalized entries', () => {
  assert.deepEqual(inventory([...files].reverse()), files);
  assert.throws(() => inventory([files[0], files[0]]), { code: 'duplicate_item' });
  assert.throws(() => inventory([
    files[0], asset('guide.txt/more.txt', 'child'),
  ]), { code: 'file_parent' });
  assert.throws(() => inventory([asset('archive/../lesson', 'invalid')]), { code: 'bad_file' });
  assert.throws(() => inventory([{ ...files[0], bytes: 0 }]), { code: 'bad_integer' });
  const difference = compareInventory(files, [asset('guide.txt', 'new lesson'), asset('addition.txt', 'extra')]);
  assert.deepEqual(difference, {
    missing: ['safety/notice.txt'], changed: ['guide.txt'], unexpected: ['addition.txt'],
  });
});

test('local measurement hashes the bytes in a sorted set and keeps Unicode content', () => {
  withFolder((folder) => {
    mkdirSync(join(folder, 'docs'));
    writeFileSync(join(folder, 'hello.txt'), '你好');
    writeFileSync(join(folder, 'docs', 'overview.txt'), 'lecture');
    assert.deepEqual(measure(folder), [
      asset('docs/overview.txt', 'lecture'),
      asset('hello.txt', '你好'),
    ]);
    writeFileSync(join(folder, 'docs', 'overview.txt'), 'updated');
    const checked = measure(folder);
    assert.notEqual(checked[0].sha256, asset('docs/overview.txt', 'lecture').sha256);
    assert.equal(checked[0].bytes, 7);
    assert.deepEqual(checked[1], asset('hello.txt', '你好'));
  });
});

test('local measurement rejects links and non-canonical names', () => {
  withFolder((folder) => {
    const actual = join(folder, 'material');
    mkdirSync(actual);
    const external = join(folder, 'independent.txt');
    writeFileSync(external, 'independent');
    symlinkSync(external, join(actual, 'copy.txt'));
    assert.throws(() => measure(actual), { code: 'non_regular_file' });
    symlinkSync(actual, join(folder, 'alias'));
    assert.throws(() => measure(join(folder, 'alias')), { code: 'bad_root' });
    const empty = join(folder, 'empty');
    mkdirSync(empty);
    assert.deepEqual(measure(empty), []);
    writeFileSync(join(empty, 'Unsorted.TXT'), 'text');
    assert.throws(() => measure(empty), { code: 'bad_file' });
  });
});

test('roster refuses a key alias, empty time window and out-of-scope station', () => {
  const material = scenario().roster;
  const [early, second] = material.keys;
  const proposed = structuredClone(material);
  proposed.keys[1].key = early.key;
  assert.throws(() => roster(proposed), { code: 'key_alias' });
  proposed.keys[1].key = second.key;
  proposed.keys[1].ends = second.starts;
  assert.throws(() => roster(proposed), { code: 'key_interval' });
  proposed.keys[1].ends = second.ends;
  proposed.keys.find((key) => key.id === 'northkey').sites.push('south');
  assert.throws(() => roster(proposed), { code: 'station_scope' });
});

test('tagged signed evidence validates key role, site, issuer and content', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  const material = f.signed('northkey', 'receipt', 4, observed('north', 1, 'primer-one'));
  const state = f.register.state();
  const signer = authenticate(state, envelope(material), 'station', 'starter', ['north'], instant(at(4)), 0);
  assert.equal(signer.id, 'northkey');
  assert.throws(() => authenticate(state, envelope(material), 'editor', 'starter', ['north'], instant(at(4)), 0),
    { code: 'role_scope' });
  assert.throws(() => authenticate(state, envelope(material), 'station', 'starter', ['south'], instant(at(4)), 0),
    { code: 'key_site_scope' });
  const forged = { ...material, body: { ...material.body, sequence: 2 } };
  assert.throws(() => f.register.operation('modified', at(5), forged), { code: 'invalid_signature' });
  const foreign = { ...material, authority: 'elsewhere' };
  assert.throws(() => f.register.operation('foreign', at(5), foreign), { code: 'wrong_authority' });
  assert.throws(() => f.register.operation('early', at(3), material), { code: 'evidence_time' });
  assert.equal(f.register.audit().through, 3);
});

test('editor and reviewer are distinct people even with two independent keys', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  const first = f.submit('draft', 1, 'writer', 'proposal', draft());
  const body = { release: 'primer-one', digest: first.digest, starts: at(3) };
  assert.throws(() => f.submit('self', 2, 'sameperson', 'approval', body), { code: 'review_independence' });
  assert.throws(() => f.submit('different', 2, 'reviewer', 'approval',
    { ...body, digest: '0'.repeat(64) }), { code: 'review_digest' });
  assert.throws(() => f.submit('backdate', 2, 'reviewer', 'approval', { ...body, starts: at(1) }),
    { code: 'approval_window' });
  assert.equal(f.query('release', { release: 'primer-one' }, 2).status, 'proposed');
  f.submit('accepted', 2, 'reviewer', 'approval', body);
  assert.equal(f.query('release', { release: 'primer-one' }, 2).status, 'scheduled');
  assert.equal(f.query('release', { release: 'primer-one' }, 3).status, 'published');
});

test('scope-limited custodian cannot revoke a wider key', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.record('north', 1, 4);
  f.record('south', 1, 5);
  assert.throws(() => f.submit('too-wide', 6, 'northguard', 'revocation',
    { key: 'writer', reason: '暂停资格' }), { code: 'revocation_scope' });
  f.submit('revoke', 6, 'northguard', 'revocation', { key: 'northkey', reason: '本站换钥' });
  assert.equal(f.query('station', { site: 'north', channel: 'starter' }, 6).status, 'station_proof_inactive');
  assert.equal(f.query('station', { site: 'south', channel: 'starter' }, 6).status, 'ready');
  const trust = f.query('trust', { key: 'northkey', channel: 'starter' }, 6);
  assert.equal(trust.status, 'revoked');
  assert.equal(trust.scope[0].latestReceiptUsesKey, true);
  assert.equal(trust.evidence.total, 1);
  assert.throws(() => f.record('north', 2, 7), { code: 'inactive_key' });
  assert.equal(f.query('receipt', { site: 'north', channel: 'starter', sequence: 1 }, 7).status, 'confirmed');
});

test('key expiry prevents new station proof but leaves original signed evidence available', (t) => {
  const f = fixture(':memory:', (roster) => {
    roster.keys.find((key) => key.id === 'northkey').ends = at(6);
  });
  t.after(() => f.register.close());
  f.publish();
  f.record('north', 1, 4);
  assert.equal(f.query('station', { site: 'north', channel: 'starter' }, 5).status, 'ready');
  assert.equal(f.query('station', { site: 'north', channel: 'starter' }, 6).status, 'station_proof_inactive');
  const late = f.record('north', 2, 5, 7);
  assert.equal(late.status, 'confirmed');
  assert.equal(f.query('trust', { key: 'northkey' }, 7).evidence.total, 2);
});

test('publisher revocation withholds current release without rewriting older observations', (t) => {
  const f = fixture();
  t.after(() => f.register.close());
  f.publish();
  f.record('north', 1, 4);
  f.submit('revoke', 7, 'custodian', 'revocation', { key: 'writer', reason: '拟定人资格暂停' });
  const current = f.query('station', { site: 'north', channel: 'starter' }, 7);
  assert.equal(current.status, 'authority_withdrawn');
  assert.equal(current.last.status, 'confirmed');
  assert.equal(f.record('north', 2, 5, 8).status, 'confirmed');
  const present = f.record('south', 1, 8);
  assert.equal(present.status, 'release_unavailable');
  assert.equal(present.applied[0].publication, 'authority_withdrawn');
});
