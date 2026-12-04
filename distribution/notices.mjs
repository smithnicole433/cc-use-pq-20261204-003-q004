import { authenticate } from '../domain/roster.mjs';
import { releaseById } from './catalog.mjs';
import { laneFor } from './receipts.mjs';
import { day, hash, id, own, requireThat } from '../domain/values.mjs';

// 站点收悉沿用现场证据的到达宽限，通知在站内流转与现场处置可分别到达。
const ackDelay = 14 * day;
const custodianDelay = 2 * day;

export function noticeRecord(state, noticeId) {
  const record = own(state.notices, noticeId);
  requireThat(record, 'unknown_notice', '未登记此停用通知');
  return record;
}

export function siteNotice(state, noticeId, site) {
  const record = noticeRecord(state, noticeId);
  const target = own(record.targets, site);
  requireThat(target, 'notice_site_scope', '该站点不在本次停用通知范围内');
  return { record, target };
}

export function deliverNotice(state, material, received) {
  const body = material.body;
  const release = releaseById(state, body.release);
  requireThat(release.suspension && release.suspension.effective <= received,
    'notice_without_suspension', '停用通知只能针对已生效的停用决定办理');
  const signer = authenticate(state, material, 'custodian', release.channel, body.sites, received, custodianDelay);
  requireThat(material.time >= release.suspension.effective,
    'notice_order', '停用通知签署不能早于停用决定生效');
  requireThat(body.sites.every((site) => release.sites.includes(site)),
    'notice_scope', '通知站点必须属于停用决定覆盖的站点');
  requireThat(!own(state.notices, body.notice), 'notice_exists', '停用通知编号已使用');
  const targets = {};
  for (const site of body.sites) {
    targets[site] = {
      site, ack: null, closed: null,
    };
  }
  state.notices[body.notice] = {
    id: body.notice, release: release.release, channel: release.channel,
    sites: body.sites, by: signer.id, issuedAt: received, signedAt: material.time,
    effective: release.suspension.effective, reason: release.suspension.reason,
    note: body.note ?? null, targets,
  };
  return {
    notice: body.notice, release: release.release, status: 'delivered',
    sites: body.sites, effective: release.suspension.effective,
  };
}

export function acknowledgeNotice(state, material, received) {
  const body = material.body;
  const { record, target } = siteNotice(state, body.notice, body.site);
  requireThat(!target.ack, 'notice_already_acknowledged', '站点已收悉本次停用通知');
  const signer = authenticate(state, material, 'station', record.channel, [body.site], received, ackDelay);
  requireThat(material.time >= record.issuedAt,
    'ack_order', '收悉签署不能早于通知交付');
  target.ack = {
    by: signer.id, observed: material.time, received, digest: hash(material.original),
  };
  return {
    notice: record.id, site: body.site, status: 'acknowledged',
    acknowledgedAt: received, observed: material.time,
  };
}

// 办结依据中的现场处置只认可本通知交付之后、针对原课件稿的移除证据。
// 因教学安排在停用前移除的旧回执，observed 早于停用生效时刻，不能替代本次处置；
// 已被另一轮通知办结引用的移除回执，也不能在新一轮通知中重复使用。
export function removalProof(state, record, site) {
  const lane = laneFor(state, site, record.channel);
  const spent = new Set();
  for (const other of Object.values(state.notices)) {
    if (other.id === record.id) continue;
    const target = own(other.targets, site);
    if (target?.closed) spent.add(target.closed.removal.sequence);
  }
  let proof = null;
  for (const frame of Object.values(lane.frames)) {
    if (frame.body.release !== record.release || frame.body.state !== 'removed') continue;
    if (!frame.outcome || spent.has(frame.body.sequence)) continue;
    if (frame.observed < record.effective || frame.observed < record.issuedAt) continue;
    if (!proof || frame.observed > proof.observed ||
      (frame.observed === proof.observed && frame.body.sequence > proof.body.sequence)) {
      proof = frame;
    }
  }
  return proof;
}

function removalView(frame) {
  return {
    sequence: frame.body.sequence, observed: frame.observed, received: frame.received,
    release: frame.body.release, key: frame.key, outcome: frame.outcome.status, digest: frame.digest,
  };
}

export function closeNotice(state, material, received) {
  const body = material.body;
  const { record, target } = siteNotice(state, body.notice, body.site);
  const signer = authenticate(state, material, 'custodian', record.channel, [body.site], received, custodianDelay);
  requireThat(!target.closed, 'notice_already_closed', '该站点的停用通知已办结');
  requireThat(target.ack, 'notice_not_acknowledged', '站点尚未收悉本次停用通知，不能办结');
  const proof = removalProof(state, record, body.site);
  requireThat(proof, 'removal_not_verified', '缺少停用生效后的现场移除证据，不能办结');
  target.closed = {
    by: signer.id, at: received, note: body.note,
    ack: { observed: target.ack.observed, received: target.ack.received, digest: target.ack.digest },
    removal: removalView(proof),
  };
  return {
    notice: record.id, site: body.site, status: 'closed',
    closedAt: received, basis: target.closed,
  };
}

export function targetStatus(state, record, target) {
  if (target.closed) return 'closed';
  const proof = removalProof(state, record, target.site);
  if (target.ack && proof) return 'ready_to_close';
  if (target.ack) return 'acknowledged_awaiting_removal';
  if (proof) return 'removal_unacknowledged';
  return 'awaiting_both';
}

const nextActions = {
  closed: null,
  ready_to_close: 'close',
  acknowledged_awaiting_removal: 'remove',
  removal_unacknowledged: 'acknowledge',
  awaiting_both: 'acknowledge_and_remove',
};

export function targetView(state, record, target) {
  const status = targetStatus(state, record, target);
  const proof = removalProof(state, record, target.site);
  return {
    notice: record.id, site: target.site, release: record.release, channel: record.channel,
    status, nextAction: nextActions[status],
    effective: record.effective, issuedAt: record.issuedAt,
    ack: target.ack ? {
      by: target.ack.by, observed: target.ack.observed, received: target.ack.received, digest: target.ack.digest,
    } : null,
    removal: proof ? removalView(proof) : null,
    closed: target.closed,
  };
}

export function noticeBoard(state, query, at) {
  const release = releaseById(state, id(query.release, '稿号'));
  const site = query.site === undefined ? null : id(query.site, '站点');
  if (site) requireThat(release.sites.includes(site), 'notice_site_scope', '该站点不在停用决定范围内');
  const rows = Object.values(state.notices)
    .filter((record) => record.release === release.release && (!site || record.targets[site]))
    .flatMap((record) => Object.values(record.targets)
      .filter((target) => !site || target.site === site)
      .map((target) => targetView(state, record, target)))
    .sort((left, right) =>
      left.notice.localeCompare(right.notice) || left.site.localeCompare(right.site));
  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return {
    release: release.release, effective: release.suspension?.effective ?? null,
    reason: release.suspension?.reason ?? null, at, total: rows.length, counts, items: rows,
  };
}

export function noticeDetails(state, query) {
  const record = noticeRecord(state, id(query.notice, '通知编号'));
  const site = query.site === undefined ? null : id(query.site, '站点');
  const targets = Object.values(record.targets)
    .filter((target) => !site || target.site === site)
    .map((target) => targetView(state, record, target))
    .sort((left, right) => left.site.localeCompare(right.site));
  const counts = {};
  for (const row of targets) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return {
    notice: record.id, release: record.release, channel: record.channel,
    issuedAt: record.issuedAt, signedAt: record.signedAt, effective: record.effective,
    reason: record.reason, note: record.note, by: record.by, total: targets.length, counts, targets,
  };
}
