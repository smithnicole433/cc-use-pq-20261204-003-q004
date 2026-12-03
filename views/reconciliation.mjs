import { activeRelease, releaseById, releaseState } from '../distribution/catalog.mjs';
import { laneFor, readiness } from '../distribution/receipts.mjs';
import { siteChannel } from '../domain/roster.mjs';
import {
  compare, id, instant, integer, own, requireThat, shape,
} from '../domain/values.mjs';

const exceptions = new Set(['inventory_mismatch', 'removal_unmatched', 'release_unavailable']);

function rollup(record, group, answer) {
  const holder = record.get(group) ?? {
    pending: 0, installed: 0, removed: 0, discrepant: 0,
  };
  holder[answer] += 1;
  record.set(group, holder);
}

function receiptClass(frame) {
  if (!frame.outcome) return 'pending';
  if (exceptions.has(frame.outcome.status)) return 'discrepant';
  return frame.outcome.status === 'confirmed' ? 'installed' : 'removed';
}

function extend(ranges, sequence) {
  const tail = ranges.at(-1);
  if (tail && tail.end + 1 === sequence) tail.end = sequence;
  else ranges.push({ start: sequence, end: sequence });
}

function summary(bucket) {
  return [...bucket.entries()].sort(([left], [right]) => compare(left, right))
    .map(([key, values]) => ({ key, ...values }));
}

export function coverage(state, query, at) {
  shape(query, '站点连续性核对', ['site', 'channel', 'start', 'end'], ['exampleLimit']);
  const site = id(query.site, '站点');
  const channel = id(query.channel, '渠道');
  const first = integer(query.start, 1, Number.MAX_SAFE_INTEGER - 1, '起始序号');
  const last = integer(query.end, first, Math.min(first + 1999, Number.MAX_SAFE_INTEGER - 1), '结束序号');
  const exampleLimit = integer(query.exampleLimit ?? 20, 0, 100, '示例上限');
  siteChannel(state, site, channel);
  const lane = laneFor(state, site, channel);
  const current = readiness(state, site, channel, at);
  const missing = [];
  const examples = [];
  const byRelease = new Map();
  const byKey = new Map();
  const totals = { missing: 0, pending: 0, installed: 0, removed: 0, discrepant: 0 };
  let examplesOmitted = 0;
  for (let sequence = first; sequence <= last; sequence++) {
    const frame = own(lane.frames, sequence);
    if (!frame) {
      totals.missing += 1;
      extend(missing, sequence);
      continue;
    }
    const result = receiptClass(frame);
    totals[result] += 1;
    rollup(byRelease, frame.body.release, result);
    rollup(byKey, frame.key, result);
    if (result === 'pending' || result === 'discrepant') {
      if (examples.length >= exampleLimit) examplesOmitted += 1;
      else examples.push({
        sequence, result, release: frame.body.release,
        key: frame.key, observed: frame.observed, outcome: frame.outcome,
      });
    }
  }
  const status = totals.discrepant ? 'discrepancy' : totals.pending || totals.missing ? 'incomplete' : 'covered';
  return {
    site, channel, range: { first, last }, status, current,
    totals, missing, examples, examplesOmitted, byRelease: summary(byRelease), byKey: summary(byKey),
  };
}

function hasStationKey(state, site, channel, at) {
  return Object.values(state.roster.keys).some((key) => {
    const withdrawal = own(state.revocations, key.id);
    return key.role === 'station' && key.sites.includes(site) && key.channels.includes(channel) &&
      key.starts <= at && at < key.ends && (!withdrawal || at < withdrawal.effective);
  });
}

function deliveryRisk(state, target, site, at, scheduledFor) {
  const current = readiness(state, site, target.channel, at);
  const before = activeRelease(state, site, target.channel, scheduledFor);
  const flags = [];
  if (!hasStationKey(state, site, target.channel, scheduledFor)) flags.push('station_signer_unavailable');
  if (current.missing.length) flags.push('receipt_gap');
  if (Object.values(state.cases).some((record) =>
    record.site === site && record.channel === target.channel && !record.closed)) flags.push('open_deviation');
  if (before && before.version >= target.version) flags.push('schedule_conflict');
  return {
    site, activeNow: current.expected, currentReadiness: current.status,
    alternativeAtStart: before?.release ?? null,
    alternativeStatus: releaseState(state, before, scheduledFor), flags,
  };
}

export function rollout(state, query, at) {
  shape(query, '发布影响预查', ['release', 'starts']);
  const release = releaseById(state, id(query.release, '稿号'));
  const scheduledFor = instant(query.starts, '计划生效时刻');
  requireThat(!release.approval && !release.suspension && scheduledFor >= at && scheduledFor < release.expires,
    'preview_window', '请选择尚可审阅的课件和有效计划时间');
  const affected = release.sites.map((site) => deliveryRisk(state, release, site, at, scheduledFor));
  const target = new Set(release.sites);
  const untouched = Object.values(state.roster.sites)
    .filter((site) => site.channels.includes(release.channel) && !target.has(site.id))
    .sort((left, right) => compare(left.id, right.id))
    .map((site) => {
      const prior = activeRelease(state, site.id, release.channel, scheduledFor);
      return { site: site.id, release: prior?.release ?? null, status: releaseState(state, prior, scheduledFor) };
    });
  const blockers = affected.filter((site) => site.flags.includes('schedule_conflict')).map((site) => site.site);
  return {
    release: release.release, digest: release.digest, scheduledFor, affected, untouched, blockers,
    cautions: affected.filter((site) => site.flags.length && !blockers.includes(site.site)).map((site) => site.site),
  };
}

function timelineRow(frame) {
  return {
    sequence: frame.body.sequence, observed: frame.observed, received: frame.received,
    appliedAt: frame.appliedAt, key: frame.key, digest: frame.digest,
    status: frame.outcome?.status ?? 'awaiting_prior_receipt',
    release: frame.body.release, action: frame.body.state, conclusion: frame.outcome,
  };
}

export function deliveryHistory(state, query, at) {
  shape(query, '站点签收历史', ['site', 'channel'], ['after', 'limit', 'release', 'result']);
  const site = id(query.site, '站点');
  const channel = id(query.channel, '渠道');
  siteChannel(state, site, channel);
  const sought = query.release === undefined ? null : releaseById(state, id(query.release, '课件'));
  requireThat(!sought || (sought.channel === channel && sought.sites.includes(site)),
    'receipt_target', '此课件没有发往这个站点及渠道');
  const result = query.result;
  const options = ['confirmed', 'removed', 'inventory_mismatch', 'removal_unmatched',
    'release_unavailable', 'awaiting_prior_receipt'];
  requireThat(result === undefined || options.includes(result), 'bad_choice', '未知回执结果');
  const after = integer(query.after ?? 0, 0, Number.MAX_SAFE_INTEGER - 1, '历史起始序号');
  const limit = integer(query.limit ?? 30, 1, 100, '历史条目上限');
  const lane = laneFor(state, site, channel);
  const page = [];
  const counts = {};
  let matched = 0;
  let hasMore = false;
  for (const frame of Object.values(lane.frames).sort((a, b) => a.body.sequence - b.body.sequence)) {
    if (sought && frame.body.release !== sought.release) continue;
    const status = frame.outcome?.status ?? 'awaiting_prior_receipt';
    counts[status] = (counts[status] ?? 0) + 1;
    if (result !== undefined && result !== status) continue;
    matched += 1;
    if (frame.body.sequence <= after) continue;
    if (page.length >= limit) {
      hasMore = true;
      continue;
    }
    page.push(timelineRow(frame));
  }
  return {
    site, channel, matched, counts, current: readiness(state, site, channel, at),
    items: page, next: hasMore ? page.at(-1).sequence : null,
  };
}
