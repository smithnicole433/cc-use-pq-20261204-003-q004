import { trust, withdrawal } from './security.mjs';
import { coverage, deliveryHistory, rollout } from './reconciliation.mjs';
import { noticeBoard, noticeDetails } from '../distribution/notices.mjs';
import { catalogEntry, releaseById } from '../distribution/catalog.mjs';
import { findReceipt, laneFor, readiness } from '../distribution/receipts.mjs';
import {
  compare, id, instant, integer, own, requireThat, shape,
} from '../domain/values.mjs';

function window(query, limit = 80) {
  return {
    after: query.after === undefined ? '' : id(query.after, '分页游标'),
    limit: integer(query.limit ?? limit, 1, 200, '分页上限'),
  };
}

function paginate(items, { limit }, key) {
  return {
    items: items.slice(0, limit),
    next: items.length > limit ? key(items[limit - 1]) : null,
  };
}

export function station(state, query, at) {
  shape(query, '站点核验', ['site', 'channel']);
  return readiness(state, id(query.site), id(query.channel), at);
}

export function release(state, query, at) {
  shape(query, '课件查询', ['release']);
  return catalogEntry(state, releaseById(state, id(query.release)), at);
}

export function fleet(state, query, at) {
  shape(query, '渠道交付', ['channel'], ['limit', 'after']);
  const channel = id(query.channel, '渠道');
  requireThat(own(state.roster.channels, channel), 'unknown_channel', '未登记此渠道');
  const page = window(query);
  const sites = Object.values(state.roster.sites).filter((site) => site.channels.includes(channel))
    .sort((left, right) => compare(left.id, right.id));
  const states = sites.map(({ id: site }) => readiness(state, site, channel, at));
  const counts = {};
  for (const record of states) counts[record.status] = (counts[record.status] ?? 0) + 1;
  return {
    channel, total: sites.length, counts,
    ...paginate(states.filter((row) => row.site > page.after), page, (row) => row.site),
  };
}

export function receipt(state, query) {
  shape(query, '回执查询', ['site', 'channel', 'sequence']);
  const place = id(query.site, '站点');
  const channel = id(query.channel, '渠道');
  const sequence = integer(query.sequence, 1, Number.MAX_SAFE_INTEGER - 1, '回执序号');
  const frame = findReceipt(state, place, channel, sequence);
  return frame ? {
    ...frame, status: frame.outcome?.status ?? 'awaiting_prior_receipt',
  } : {
    status: 'not_received', site: place, channel, sequence, through: laneFor(state, place, channel).through,
  };
}

export function caseDetails(state, query) {
  shape(query, '异常查询', ['case']);
  const record = own(state.cases, id(query.case));
  requireThat(record, 'unknown_case', '未登记此案号');
  return { ...record, status: record.closed ? 'closed' : 'open' };
}

export function cases(state, query) {
  shape(query, '异常列表', [], ['site', 'channel', 'limit', 'after']);
  const site = query.site === undefined ? null : id(query.site, '站点');
  const channel = query.channel === undefined ? null : id(query.channel, '渠道');
  if (site) requireThat(own(state.roster.sites, site), 'unknown_site', '未登记此站点');
  if (channel) requireThat(own(state.roster.channels, channel), 'unknown_channel', '未登记此渠道');
  const page = window(query);
  const pending = Object.values(state.cases)
    .filter((record) => !record.closed && (!site || record.site === site) && (!channel || record.channel === channel))
    .sort((left, right) => compare(left.id, right.id));
  return {
    open: pending.length,
    ...paginate(pending.filter((row) => row.id > page.after), page, (row) => row.id),
  };
}

const views = { station, release, fleet, receipt, case: caseDetails, cases, coverage, rollout, trust, withdrawal,
  'delivery-history': deliveryHistory, notices: noticeBoard, notice: noticeDetails,
};

export function readState(state, kind, query, at) {
  requireThat(state, 'uninitialized', '请先初始化资料库');
  const time = instant(at, '核验时刻');
  requireThat(time >= state.lastReceipt, 'view_time', '早期视图须明确指定当时已知的日志位置');
  const view = own(views, kind);
  requireThat(view, 'unknown_view', '未知查询类型');
  return view(state, query, time);
}
