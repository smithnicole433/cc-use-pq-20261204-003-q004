import { authenticate } from '../domain/roster.mjs';
import { findReceipt, readiness } from './receipts.mjs';
import { day, own, requireThat, scopeKey } from '../domain/values.mjs';

const deviations = ['inventory_mismatch', 'release_unavailable', 'removal_unmatched'];
const signingDelay = 2 * day;

export function openCase(state, material, received) {
  const body = material.body;
  const owner = authenticate(state, material, 'supervisor', body.channel, [body.site], received, signingDelay);
  const frame = findReceipt(state, body.site, body.channel, body.sequence);
  requireThat(frame && deviations.includes(frame.outcome?.status),
    'no_deviation', '只有已复核的异常回执可以立案');
  requireThat(material.time >= frame.appliedAt, 'case_time', '立案签署早于异常核对');
  requireThat(!own(state.cases, body.case), 'case_exists', '案号已登记');
  const lane = scopeKey(body.site, body.channel);
  const original = lane + '/' + body.sequence;
  requireThat(!own(state.caseOrigins, original), 'deviation_already_filed', '该异常已有处理记录');
  state.caseOrigins[original] = body.case;
  state.cases[body.case] = {
    id: body.case, lane, site: body.site, channel: body.channel,
    sequence: body.sequence, owner: owner.person, openedAt: received, note: body.note,
    original: { digest: frame.digest, release: frame.body.release, outcome: frame.outcome },
    closed: null,
  };
  return { case: body.case, state: 'open', sequence: body.sequence, source: frame.digest };
}

export function closeCase(state, material, received) {
  const body = material.body;
  const record = own(state.cases, body.case);
  requireThat(record && !record.closed, 'no_open_case', '没有待处理的异常记录');
  const closer = authenticate(state, material, 'supervisor', record.channel, [record.site], received, signingDelay);
  requireThat(closer.person === record.owner, 'case_owner', '此人员不是异常责任人');
  requireThat(material.time >= record.openedAt, 'case_time', '结案签署早于立案');
  const proof = findReceipt(state, record.site, record.channel, body.sequence);
  requireThat(proof?.outcome?.status === 'confirmed' && body.sequence > record.sequence &&
    proof.observed > record.openedAt, 'no_recovery', '恢复须来自立案后的同站点确认');
  const current = readiness(state, record.site, record.channel, received);
  requireThat(current.status === 'ready' && current.last.sequence === body.sequence,
    'proof_not_current', '恢复依据须为现行适用的最近回执');
  record.closed = {
    at: received, sequence: body.sequence, proof: proof.digest,
    release: proof.body.release, note: body.note,
  };
  return { case: body.case, state: 'closed', recovery: record.closed };
}
