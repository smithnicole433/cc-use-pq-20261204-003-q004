import { reduce } from './reducer.mjs';
import { canonical, digest, hash, id, instant, integer, list, requireThat, shape } from '../domain/values.mjs';

export const genesis = '0'.repeat(64);
export const archiveLimit = 1000;
export const jsonLimit = 8 * 1024 * 1024;

function assertCheckpoint(raw) {
  shape(raw, '可信检查点', ['position', 'head']);
  return {
    position: integer(raw.position, 1, archiveLimit, '检查点位置'),
    head: digest(raw.head, '检查点摘要'),
  };
}

function readEntry(raw, label) {
  shape(raw, label, ['position', 'request', 'received', 'material', 'response', 'previous', 'digest']);
  const { digest: checksum, ...contents } = raw;
  digest(checksum, label + '.digest');
  digest(contents.previous, label + '.previous');
  integer(contents.position, 1, archiveLimit, label + '.position');
  instant(contents.received, label + '.received');
  id(contents.request, label + '.request');
  requireThat(hash(contents) === checksum, 'archive_digest', '归档项摘要不符：' + contents.position);
  return raw;
}

export function checkArchive(bundle, pinned) {
  shape(bundle, '日志归档', ['schema', 'entries']);
  requireThat(bundle.schema === 1, 'archive_schema', '日志归档版本不受支持');
  const checkpoint = assertCheckpoint(pinned);
  const entries = list(bundle.entries, checkpoint.position, checkpoint.position, '归档记录',
    readEntry, (entry) => entry.request);
  let head = genesis;
  let state = null;
  for (const [index, entry] of entries.entries()) {
    requireThat(entry.position === index + 1 && entry.previous === head,
      'archive_chain', '归档记录序号或父摘要不连续');
    const replay = reduce(state, entry.material, entry.received);
    requireThat(canonical(replay.result) === canonical(entry.response),
      'archive_decision', '归档内办理结论与签署材料不符');
    state = replay.state;
    head = entry.digest;
  }
  requireThat(head === checkpoint.head, 'archive_checkpoint', '归档未匹配独立取得的检查点');
  return { entries, head, state, position: checkpoint.position };
}

export function packageArchive(entries) {
  requireThat(entries.length > 0 && entries.length <= archiveLimit,
    'archive_size', '单次全量归档限 1 至 1000 项');
  const bundle = { schema: 1, entries };
  requireThat(Buffer.byteLength(canonical(bundle)) + 1 <= jsonLimit,
    'archive_size', '归档超过 8 MiB，请选择更早的检查点');
  return bundle;
}

export function inspectArchive(bundle, pinned) {
  const verified = checkArchive(bundle, pinned);
  return { status: 'verified', head: verified.head, through: verified.position,
    authority: verified.state.roster.authority };
}
