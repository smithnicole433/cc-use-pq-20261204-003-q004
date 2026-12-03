import { authenticate, keyAt, mayRevoke, siteChannel } from '../domain/roster.mjs';
import { proposalDigest } from '../domain/protocol.mjs';
import { day, own, requireThat } from '../domain/values.mjs';

const signingDelay = 2 * day;

export function releaseById(state, id) {
  const release = own(state.releases, id);
  requireThat(release, 'unknown_release', '未登记此课件稿');
  return release;
}

export function propose(state, material, received) {
  const body = material.body;
  const sender = authenticate(state, material, 'editor', body.channel, body.sites, received, signingDelay);
  for (const site of body.sites) siteChannel(state, site, body.channel);
  requireThat(!own(state.releases, body.release), 'release_exists', '课件稿号已使用');
  const highest = own(state.versions, body.channel) ?? 0;
  requireThat(body.version > highest, 'old_version', '版本须超过同渠道已登记的所有稿件');
  requireThat(body.expires > received && body.expires <= received + 180 * day,
    'release_expiry', '课件须有 180 天以内的有效期');
  const digest = proposalDigest(body);
  state.releases[body.release] = {
    ...body, digest, proposedAt: received, editor: sender.id,
    approval: null, suspension: null,
  };
  state.versions[body.channel] = body.version;
  return { release: body.release, version: body.version, digest, status: 'proposed' };
}

export function approve(state, material, received) {
  const body = material.body;
  const release = releaseById(state, body.release);
  const reviewer = authenticate(state, material, 'reviewer', release.channel, release.sites, received, signingDelay);
  requireThat(!release.approval && !release.suspension, 'not_reviewable', '原稿已批准或关闭');
  requireThat(material.time >= release.proposedAt,
    'review_order', '批准签署不能早于稿件登记');
  const editor = keyAt(state, release.editor, received);
  requireThat(editor && reviewer.person !== editor.person,
    'review_independence', '稿件须由独立的编者和复核人员签收');
  requireThat(body.digest === release.digest, 'review_digest', '审阅摘要与登记稿不同');
  requireThat(body.starts >= received && body.starts < release.expires,
    'approval_window', '生效须在收到批准之后和截止之前');
  for (const other of Object.values(state.releases)) {
    const overlap = other.channel === release.channel &&
      other.sites.some((site) => release.sites.includes(site));
    if (!overlap || !other.approval) continue;
    const comparable = (other.version < release.version) === (other.approval.starts < body.starts);
    requireThat(comparable && other.approval.starts !== body.starts,
      'activation_order', '共同站点的批准生效顺序须与版本次序相同');
  }
  release.approval = { by: reviewer.id, starts: body.starts, received };
  return { release: body.release, status: 'approved', starts: body.starts };
}

export function suspend(state, material, received) {
  const body = material.body;
  const release = releaseById(state, body.release);
  const signer = authenticate(state, material, 'custodian', release.channel, release.sites, received, signingDelay);
  requireThat(!release.suspension && material.time >= release.proposedAt,
    'not_suspendable', '课件已停用，或停用签署早于稿件登记');
  release.suspension = { by: signer.id, effective: received, reason: body.reason };
  return { release: body.release, status: 'suspended', sites: release.sites };
}

export function revoke(state, material, received) {
  const body = material.body;
  const target = own(state.roster.keys, body.key);
  requireThat(target, 'unknown_key', '无法找到待撤资格');
  const signer = authenticate(state, material, 'custodian', target.channels[0], target.sites, received, signingDelay);
  mayRevoke(state, signer, body.key);
  state.revocations[body.key] = { by: signer.id, effective: received, reason: body.reason };
  return { key: body.key, status: 'revoked', effective: received };
}

export function activeRelease(state, site, channel, at) {
  let latest = null;
  for (const release of Object.values(state.releases)) {
    if (release.channel !== channel || !release.sites.includes(site) ||
      !release.approval || release.approval.starts > at) continue;
    if (!latest || release.version > latest.version) latest = release;
  }
  return latest;
}

function revokedAt(state, by, at) {
  const revocation = own(state.revocations, by);
  return revocation && revocation.effective <= at;
}

export function releaseState(state, release, at) {
  if (!release) return 'no_release';
  if (release.suspension && release.suspension.effective <= at) return 'suspended';
  if (release.expires <= at) return 'expired';
  if (revokedAt(state, release.editor, at) || revokedAt(state, release.approval.by, at)) {
    return 'authority_withdrawn';
  }
  return 'published';
}

export function targetedRelease(state, id, site, channel) {
  const release = releaseById(state, id);
  requireThat(release.channel === channel && release.sites.includes(site),
    'receipt_target', '课件未发往此站点及渠道');
  return release;
}

export function catalogEntry(state, release, at) {
  const approval = release.approval;
  let status;
  if (release.suspension && release.suspension.effective <= at) status = 'suspended';
  else if (at >= release.expires) status = 'expired';
  else if (!approval) status = 'proposed';
  else if (approval.starts > at) status = 'scheduled';
  else status = releaseState(state, release, at);
  return {
    id: release.release, channel: release.channel, title: release.title, version: release.version,
    digest: release.digest, sites: release.sites, files: release.files, status,
    proposedAt: release.proposedAt, expires: release.expires, approval, suspension: release.suspension,
  };
}
