import { activeRelease, releaseById, releaseState } from '../distribution/catalog.mjs';
import { laneFor, readiness } from '../distribution/receipts.mjs';
import { keyAt, siteChannel } from '../domain/roster.mjs';
import { compare, id, integer, own, requireThat, shape } from '../domain/values.mjs';

function paginate(items, query, cursor) {
  const after = query.after === undefined ? '' : id(query.after, '分页游标');
  const limit = integer(query.limit ?? 40, 1, 100, '分页上限');
  const matching = items.filter((item) => cursor(item) > after);
  const page = matching.slice(0, limit);
  return { items: page, next: matching.length > limit ? cursor(page.at(-1)) : null };
}

function usableStationKeys(state, site, channel, at, excluded) {
  return Object.values(state.roster.keys)
    .filter((key) => key.id !== excluded && key.role === 'station' &&
      key.sites.includes(site) && key.channels.includes(channel) && keyAt(state, key.id, at))
    .map(({ id: keyId }) => keyId).sort(compare);
}

function currentScope(state, subject, at) {
  const scope = [];
  for (const station of Object.values(state.roster.sites)) {
    if (subject.sites.length && !subject.sites.includes(station.id)) continue;
    for (const channel of station.channels) {
      if (!subject.channels.includes(channel)) continue;
      const release = activeRelease(state, station.id, channel, at);
      const lane = laneFor(state, station.id, channel);
      const pending = Object.values(lane.frames).filter((frame) =>
        frame.key === subject.id && !frame.outcome).length;
      scope.push({
        site: station.id, channel, expected: release?.release ?? null,
        releaseUsesKey: Boolean(release &&
          (release.editor === subject.id || release.approval.by === subject.id)),
        latestReceiptUsesKey: lane.latest?.key === subject.id,
        pending, backup: subject.role === 'station' ? usableStationKeys(state, station.id, channel, at, subject.id) : [],
      });
    }
  }
  return scope.sort((left, right) => compare(left.site, right.site) || compare(left.channel, right.channel));
}

function recentEvidence(state, subject, filter) {
  const entries = [];
  for (const item of Object.values(state.lanes)) {
    if ((filter.site && item.site !== filter.site) || (filter.channel && item.channel !== filter.channel)) continue;
    for (const frame of Object.values(item.frames)) {
      if (frame.key !== subject.id || frame.observed < filter.since) continue;
      entries.push({
        site: item.site, channel: item.channel, sequence: frame.body.sequence,
        release: frame.body.release, observed: frame.observed, received: frame.received,
        status: frame.outcome?.status ?? 'awaiting_prior_receipt', digest: frame.digest,
      });
    }
  }
  const sorter = (left, right) => right.observed - left.observed ||
    compare(left.site, right.site) || compare(left.channel, right.channel) || right.sequence - left.sequence;
  return { total: entries.length, examples: entries.sort(sorter).slice(0, filter.limit) };
}

export function trust(state, query, at) {
  shape(query, '资格影响查询', ['key'], ['site', 'channel', 'since', 'limit']);
  const idValue = id(query.key, '资格');
  const key = own(state.roster.keys, idValue);
  requireThat(key, 'unknown_key', '资格未登记');
  const site = query.site === undefined ? null : id(query.site, '站点');
  const channel = query.channel === undefined ? null : id(query.channel, '渠道');
  if (site && channel) siteChannel(state, site, channel);
  else {
    if (site) requireThat(own(state.roster.sites, site), 'unknown_site', '站点未登记');
    if (channel) requireThat(own(state.roster.channels, channel), 'unknown_channel', '渠道未登记');
  }
  const scope = currentScope(state, key, at).filter((item) =>
    (!site || site === item.site) && (!channel || channel === item.channel));
  const since = integer(query.since ?? key.starts, 0, at, '过滤起始时刻');
  const limit = integer(query.limit ?? 20, 0, 100, '证据条目上限');
  const revocation = own(state.revocations, idValue) ?? null;
  const status = keyAt(state, idValue, at) ? 'valid' :
    revocation?.effective <= at ? 'revoked' : at < key.starts ? 'scheduled' : 'expired';
  return {
    key: key.id, role: key.role, person: key.person, status, revocation,
    starts: key.starts, ends: key.ends, scope,
    evidence: recentEvidence(state, key, { site, channel, since, limit }),
  };
}

function mostRecentOfRelease(lane, release) {
  for (let sequence = lane.through; sequence > 0; sequence--) {
    const frame = own(lane.frames, sequence);
    if (frame?.body.release === release) return frame;
  }
  return null;
}

function withdrawalProgress(state, release, site, effective, at) {
  const lane = laneFor(state, site, release.channel);
  const last = mostRecentOfRelease(lane, release.release);
  const current = readiness(state, site, release.channel, at);
  const published = activeRelease(state, site, release.channel, at);
  const replacement = published && published.release !== release.release &&
    releaseState(state, published, at) === 'published' ? published.release : null;
  let status;
  if (lane.through < lane.highest) status = 'awaiting_prior_receipt';
  else if (last?.outcome.status === 'removed' && last.observed >= effective) status = 'confirmed_removed';
  else if (current.status === 'ready' && replacement === current.last.release &&
    current.last.observed >= effective) status = 'confirmed_replacement';
  else if (last?.body.state === 'installed' && last.observed >= effective) status = 'post_withdrawal_install';
  else if (last?.outcome.status === 'confirmed') status = 'removal_not_confirmed';
  else status = 'no_confirmed_install';
  return {
    site, status, replacement,
    lastForRelease: last ? {
      key: last.key, sequence: last.body.sequence, observed: last.observed,
      outcome: last.outcome.status, digest: last.digest,
    } : null,
    through: lane.through, pending: lane.highest - lane.through,
  };
}

export function withdrawal(state, query, at) {
  shape(query, '停用核对', ['release'], ['limit', 'after']);
  const release = releaseById(state, id(query.release, '稿号'));
  requireThat(release.suspension && release.suspension.effective <= at,
    'not_withdrawn', '稿件没有已生效的停用记录');
  const effective = release.suspension.effective;
  const target = release.sites.map((site) => withdrawalProgress(state, release, site, effective, at));
  const counts = {};
  for (const item of target) counts[item.status] = (counts[item.status] ?? 0) + 1;
  const confirmed = (counts.confirmed_removed ?? 0) + (counts.confirmed_replacement ?? 0);
  return {
    release: release.release, effective, reason: release.suspension.reason,
    confirmed, total: target.length, counts,
    ...paginate(target, query, (item) => item.site),
  };
}
