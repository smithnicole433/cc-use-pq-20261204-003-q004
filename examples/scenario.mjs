import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signingBytes } from '../domain/roster.mjs';
import { hashBytes } from '../domain/values.mjs';

export const at = (minute) => new Date(Date.UTC(2026, 11, 4, 1, minute)).toISOString();

const roles = [
  ['writer', 'editor', [], 'editor-person'],
  ['reviewer', 'reviewer', [], 'review-person'],
  ['sameperson', 'reviewer', [], 'editor-person'],
  ['custodian', 'custodian', [], 'trust-person'],
  ['northguard', 'custodian', ['north'], 'north-trust'],
  ['northkey', 'station', ['north'], 'north-person'],
  ['southkey', 'station', ['south'], 'south-person'],
  ['supervisor', 'supervisor', [], 'desk-person'],
  ['deputy', 'supervisor', [], 'deputy-person'],
];

export function scenario() {
  const credentials = new Map();
  const roster = {
    authority: 'county-literacy',
    channels: [
      { id: 'starter', label: '公共基础课' },
      { id: 'voice', label: '语音导学' },
    ],
    sites: [
      { id: 'north', label: '北侧服务站', channels: ['starter', 'voice'] },
      { id: 'south', label: '南侧服务站', channels: ['starter'] },
    ],
    keys: roles.map(([id, role, sites, person]) => {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      credentials.set(id, privateKey);
      return {
        id, role, sites, person, channels: id === 'southkey' ? ['starter'] : ['starter', 'voice'],
        starts: at(-60), ends: at(10_000),
        key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      };
    }),
  };
  function signed(key, kind, time, body) {
    const envelope = { kind, authority: roster.authority, key, at: at(time), body };
    return { ...envelope, signature: sign(null, signingBytes(envelope), credentials.get(key)).toString('base64') };
  }
  return { roster, signed };
}

export function asset(path, value) {
  const bytes = Buffer.from(value, 'utf8');
  return { path, bytes: bytes.length, sha256: hashBytes(bytes) };
}

export const files = [
  asset('guide.txt', '社区语音助手使用指南'),
  asset('safety/notice.txt', '核对来电与真实服务台信息'),
];
export const wrong = [asset('guide.txt', '旧版材料'), files[1], asset('stray.txt', '材料目录外的留档')];

export function draft(release = 'primer-one', version = 1, sites = ['north', 'south'], options = {}) {
  return { release, channel: 'starter', version, title: '现场培训材料', sites, files, expires: at(90), ...options };
}

export function observed(site, sequence, release, measured = files, options = {}) {
  const body = { site, sequence, channel: 'starter', release, state: 'installed', files: measured, ...options };
  if (body.state === 'removed') delete body.files;
  return body;
}

export function withFolder(run) {
  const temporary = mkdtempSync(join(tmpdir(), 'lesson-receipts-'));
  try {
    return run(temporary);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
