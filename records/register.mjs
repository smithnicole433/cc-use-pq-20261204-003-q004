import { DatabaseSync } from 'node:sqlite';
import { reduce } from './reducer.mjs';
import { canonical, hash, id, instant, integer, requireThat } from '../domain/values.mjs';

import { archiveLimit, checkArchive, genesis, packageArchive } from './archive.mjs';
const schema = `
  CREATE TABLE IF NOT EXISTS events (
    position INTEGER PRIMARY KEY,
    request TEXT NOT NULL UNIQUE,
    received TEXT NOT NULL,
    clock INTEGER NOT NULL,
    material TEXT NOT NULL CHECK(json_valid(material)),
    response TEXT NOT NULL CHECK(json_valid(response)),
    previous TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS events_clock ON events(clock, position);
  CREATE TABLE IF NOT EXISTS projection (
    slot INTEGER PRIMARY KEY CHECK(slot = 1),
    position INTEGER NOT NULL,
    head TEXT NOT NULL,
    state TEXT NOT NULL CHECK(json_valid(state)),
    digest TEXT NOT NULL,
    FOREIGN KEY(position) REFERENCES events(position)
  ) STRICT;
`;

function entryValue(row) {
  return {
    position: row.position, request: row.request, received: row.received,
    material: JSON.parse(row.material), response: JSON.parse(row.response), previous: row.previous,
  };
}

export class Register {
  constructor(path) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
      this.db.exec(schema);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  transaction(mode, work) {
    this.db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  tail() {
    return this.db.prepare('SELECT * FROM events ORDER BY position DESC LIMIT 1').get();
  }

  projection() {
    return this.db.prepare('SELECT * FROM projection WHERE slot=1').get();
  }

  state() {
    const row = this.projection();
    const tail = this.tail();
    if (!tail && !row) return null;
    requireThat(row && tail && row.position === tail.position && row.head === tail.digest,
      'projection_head', '物化状态未对齐日志，请先校验');
    const state = JSON.parse(row.state);
    requireThat(row.digest === hash(state), 'projection_digest', '物化状态摘要不符，请先校验');
    return state;
  }

  operation(request, received, operation) {
    id(request, '请求编号');
    instant(received, '收录时间');
    requireThat(operation !== null && typeof operation === 'object' && !Array.isArray(operation),
      'bad_operation', '操作材料须为 JSON 对象');
    return this.transaction('write', () => {
      const current = this.state();
      const original = this.db.prepare('SELECT * FROM events WHERE request=?').get(request);
      if (original) {
        const entry = entryValue(original);
        requireThat(hash(entry) === original.digest && original.clock === instant(original.received),
          'journal_digest', '原请求日志摘要不符');
        requireThat(canonical(operation) === original.material,
          'request_conflict', '同一请求编号已登记不同内容');
        return { position: original.position, journalDigest: original.digest, duplicate: true, ...entry.response };
      }
      const tail = this.tail();
      const changed = reduce(current, operation, received);
      const row = {
        position: (tail?.position ?? 0) + 1, request, received,
        material: operation, response: changed.result, previous: tail?.digest ?? genesis,
      };
      const head = hash(row);
      this.appendRow({ ...row, digest: head });
      this.writeProjection(row.position, head, changed.state);
      return { position: row.position, journalDigest: head, duplicate: false, ...row.response };
    });
  }

  appendRow(row) {
    this.db.prepare(`
      INSERT INTO events(position,request,received,clock,material,response,previous,digest)
      VALUES(?,?,?,?,?,?,?,?)
    `).run(row.position, row.request, row.received, instant(row.received), canonical(row.material),
      canonical(row.response), row.previous, row.digest);
  }

  exportArchive(through) {
    integer(through, 1, archiveLimit, '归档位置');
    return this.transaction('read', () => {
      const replay = this.replay(through);
      requireThat(replay.position === through, 'archive_cutoff', '计划归档的位置还未收录');
      const rows = this.db.prepare('SELECT * FROM events WHERE position<=? ORDER BY position').all(through);
      return packageArchive(rows.map((row) => ({ ...entryValue(row), digest: row.digest })));
    });
  }

  restoreArchive(bundle, checkpoint) {
    return this.transaction('write', () => {
      requireThat(!this.tail() && !this.projection(), 'archive_nonempty', '只能恢复到空资料库');
      const verified = checkArchive(bundle, checkpoint);
      for (const entry of verified.entries) this.appendRow(entry);
      this.writeProjection(verified.position, verified.head, verified.state);
      return { status: 'restored', through: verified.position, head: verified.head };
    });
  }

  writeProjection(position, head, state) {
    this.db.prepare(`
      INSERT INTO projection(slot,position,head,state,digest)
      VALUES(1,?,?,?,?)
      ON CONFLICT(slot) DO UPDATE SET position=excluded.position, head=excluded.head,
        state=excluded.state, digest=excluded.digest
    `).run(position, head, canonical(state), hash(state));
  }

  replay(through = Number.MAX_SAFE_INTEGER) {
    let head = genesis;
    let position = 0;
    let state = null;
    const events = this.db.prepare('SELECT * FROM events WHERE position<=? ORDER BY position');
    for (const row of events.iterate(through)) {
      const entry = entryValue(row);
      requireThat(row.position === position + 1 && row.previous === head && row.digest === hash(entry) &&
        row.clock === instant(row.received), 'journal_digest', '日志链、收录时间或摘要异常：' + row.position);
      const applied = reduce(state, entry.material, entry.received);
      requireThat(canonical(applied.result) === row.response,
        'journal_decision', '所存结论与证据重放不一致：' + row.position);
      state = applied.state;
      position = row.position;
      head = row.digest;
    }
    return { position, head, state };
  }

  audit(repair = false) {
    return this.transaction(repair ? 'write' : 'read', () => {
      const replay = this.replay();
      const row = this.projection();
      const expected = replay.state;
      const matches = expected ? Boolean(row && row.position === replay.position && row.head === replay.head &&
        row.state === canonical(expected) && row.digest === hash(expected)) : !row;
      if (repair && !matches && expected) {
        this.writeProjection(replay.position, replay.head, expected);
      } else if (repair && !matches) {
        requireThat(false, 'orphan_projection', '没有原始可重放业务记录');
      }
      return {
        journal: 'verified', projection: matches ? 'verified' : repair ? 'rebuilt' : 'different',
        through: replay.position, head: replay.head,
      };
    });
  }

  history(knownThrough) {
    integer(knownThrough, 1, Number.MAX_SAFE_INTEGER, '已知操作位置');
    return this.transaction('read', () => {
      const tail = this.tail();
      requireThat(tail && knownThrough <= tail.position,
        'history_cutoff', '请求的历史位置还未收录');
      return this.replay(knownThrough);
    });
  }

  journalPage(after, limit) {
    integer(after, 0, Number.MAX_SAFE_INTEGER, '日志游标');
    integer(limit, 1, 200, '查询上限');
    return this.transaction('read', () => {
      const rows = this.db.prepare('SELECT * FROM events WHERE position>? ORDER BY position LIMIT ?')
        .all(after, limit + 1);
      const items = rows.slice(0, limit).map((row) => {
        const material = JSON.parse(row.material);
        return {
          position: row.position, request: row.request, received: row.received,
          kind: material.kind, key: material.key ?? null, digest: row.digest,
          previous: row.previous, result: JSON.parse(row.response),
        };
      });
      return { items, next: rows.length > limit ? items.at(-1).position : null };
    });
  }
}
