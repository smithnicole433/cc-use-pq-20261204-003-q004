import { createPublicKey, verify } from 'node:crypto';
import {
  canonical, choice, compare, decodeBase64, id, instant, list, own, requireThat,
  shape, text,
} from './values.mjs';

const roles = ['editor', 'reviewer', 'station', 'custodian', 'supervisor'];
const context = 'lesson-receipts:v1\n';

function channel(raw, label) {
  shape(raw, label, ['id', 'label']);
  return { id: id(raw.id, label), label: text(raw.label, label) };
}

function site(raw, label) {
  shape(raw, label, ['id', 'label', 'channels']);
  return {
    id: id(raw.id, label),
    label: text(raw.label, label),
    channels: list(raw.channels, 1, 30, label + '.channels', id, (name) => name).sort(compare),
  };
}

function key(raw, label) {
  shape(raw, label, ['id', 'person', 'role', 'key', 'channels', 'sites', 'starts', 'ends']);
  const decoded = {
    id: id(raw.id, label), person: id(raw.person, label), role: choice(raw.role, roles, label),
    key: raw.key,
    channels: list(raw.channels, 1, 30, label + '.channels', id, (name) => name).sort(compare),
    sites: list(raw.sites, 0, 100, label + '.sites', id, (name) => name).sort(compare),
    starts: instant(raw.starts, label + '.starts'), ends: instant(raw.ends, label + '.ends'),
  };
  publicKey(decoded.key);
  requireThat(decoded.starts < decoded.ends, 'key_interval', '签名资格时间窗无效');
  requireThat(decoded.role !== 'station' || decoded.sites.length === 1,
    'station_scope', '站点签名资格仅可绑定一个站点');
  return decoded;
}

export function publicKey(encoded) {
  const der = decodeBase64(encoded, '公钥');
  let converted;
  try {
    converted = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    requireThat(false, 'bad_key', '公钥须为 SPKI');
  }
  requireThat(converted.asymmetricKeyType === 'ed25519' &&
    converted.export({ type: 'spki', format: 'der' }).equals(der),
  'bad_key', '公钥须为规范的 Ed25519 SPKI');
  return converted;
}

const map = (items) => Object.fromEntries(items.map((item) => [item.id, item]));

export function roster(raw) {
  shape(raw, '名册', ['authority', 'channels', 'sites', 'keys']);
  const channels = map(list(raw.channels, 1, 30, '渠道', channel, (entry) => entry.id));
  const sites = map(list(raw.sites, 1, 100, '站点', site, (entry) => entry.id));
  const entries = list(raw.keys, 1, 300, '签名资格', key, (entry) => entry.id);
  requireThat(new Set(entries.map((entry) => entry.key)).size === entries.length,
    'key_alias', '同一公钥不可挂多个资格');
  for (const entry of Object.values(sites)) {
    for (const name of entry.channels) {
      requireThat(own(channels, name), 'unknown_channel', '站点引用了未知渠道');
    }
  }
  for (const entry of entries) {
    for (const name of entry.channels) {
      requireThat(own(channels, name), 'unknown_channel', '签名资格引用了未知渠道');
    }
    for (const name of entry.sites) {
      const station = own(sites, name);
      requireThat(station, 'unknown_site', '签名资格引用了未知站点');
      requireThat(station.channels.some((channelId) => entry.channels.includes(channelId)),
        'empty_key_scope', '签名资格与站点没有共同渠道');
    }
  }
  requireThat(entries.some((entry) => entry.role === 'custodian'), 'missing_custodian', '缺少保管员资格');
  return { authority: id(raw.authority, '签发机构'), channels, sites, keys: map(entries) };
}

export function siteChannel(state, siteId, channelId) {
  const station = own(state.roster.sites, siteId);
  requireThat(station && station.channels.includes(channelId), 'site_scope', '站点未登记此渠道');
  return station;
}

export function keyAt(state, keyId, time) {
  const key = own(state.roster.keys, keyId);
  if (!key) return null;
  const revoked = own(state.revocations, keyId);
  if (time < key.starts || time >= key.ends || (revoked && time >= revoked.effective)) return null;
  return key;
}

export function signingBytes(raw) {
  const { signature, ...signed } = raw;
  return Buffer.from(context + canonical(signed), 'utf8');
}

export function authenticate(state, raw, role, channelId, sites, received, maxDelay) {
  requireThat(raw.authority === state.roster.authority, 'wrong_authority', '证据属于另一机构');
  const elapsed = received - raw.time;
  requireThat(elapsed >= 0 && elapsed <= maxDelay, 'evidence_time', '证据到达时间不合规');
  const key = keyAt(state, raw.key, raw.time);
  requireThat(key, 'inactive_key', '签名时资格无效');
  requireThat(key.role === role && key.channels.includes(channelId), 'role_scope', '签名角色或渠道不合规');
  requireThat(key.sites.length === 0 || sites.every((siteId) => key.sites.includes(siteId)),
    'key_site_scope', '签名资格不覆盖目标站点');
  const signature = decodeBase64(raw.signature, '签名', 64);
  const valid = verify(null, signingBytes(raw.original), publicKey(key.key), signature);
  requireThat(valid, 'invalid_signature', '签名或原始内容无法核验');
  return key;
}

export function mayRevoke(state, signer, targetId) {
  const target = own(state.roster.keys, targetId);
  requireThat(target && target.role !== 'custodian' && target.id !== signer.id,
    'revocation_target', '不能使用本流程撤回此资格');
  requireThat(target.channels.every((channelId) => signer.channels.includes(channelId)) &&
    (signer.sites.length === 0 || (target.sites.length > 0 &&
      target.sites.every((siteId) => signer.sites.includes(siteId)))),
  'revocation_scope', '保管员的管辖范围不足');
  requireThat(!own(state.revocations, targetId), 'already_revoked', '已登记撤回资格');
  return target;
}
