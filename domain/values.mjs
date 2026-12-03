import { createHash } from 'node:crypto';

export class Rejected extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function requireThat(condition, code, message) {
  if (!condition) throw new Rejected(code, message);
}

const plain = (value) => value !== null && Object.getPrototypeOf(Object(value)) === Object.prototype;
export const day = 86_400_000;

export function shape(value, label, fields, optional = []) {
  requireThat(plain(value), 'bad_object', label + ' 须为 JSON 对象');
  for (const name of fields) {
    requireThat(Object.hasOwn(value, name), 'missing_field', label + '.' + name);
  }
  const allowed = new Set([...fields, ...optional]);
  for (const name of Object.keys(value)) {
    requireThat(allowed.has(name), 'unknown_field', label + '.' + name);
  }
  return value;
}

export function choice(value, values, label) {
  requireThat(values.includes(value), 'bad_choice', label + ' 不在支持范围');
  return value;
}

export function text(value, label, max = 240) {
  requireThat(typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= max && !/[\p{Cc}\p{Cs}]/u.test(value), 'bad_text', label + ' 内容无效');
  return value;
}

export function id(value, label = 'id') {
  requireThat(typeof value === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(value),
    'bad_id', label + ' 须为小写代号');
  return value;
}

export function integer(value, min, max, label) {
  requireThat(Number.isSafeInteger(value) && value >= min && value <= max,
    'bad_integer', label + ' 超出整数范围');
  return value;
}

export function instant(value, label = '时间') {
  requireThat(typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value),
  'bad_time', label + ' 须为 UTC 毫秒时间');
  const parsed = Date.parse(value);
  requireThat(Number.isFinite(parsed) && new Date(parsed).toISOString() === value,
    'bad_time', label + ' 不是有效日期');
  return parsed;
}

export const stamp = (value) => new Date(value).toISOString();

export function digest(value, label = 'sha256') {
  requireThat(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value),
    'bad_digest', label + ' 须为小写 SHA-256');
  return value;
}

export const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);

export function list(value, min, max, label, decode, key = null) {
  requireThat(Array.isArray(value) && value.length >= min && value.length <= max,
    'bad_count', label + ' 数量超限');
  const decoded = value.map((item, index) => decode(item, label + '[' + index + ']'));
  if (key) {
    const seen = new Set();
    for (const item of decoded) {
      const name = key(item);
      requireThat(!seen.has(name), 'duplicate_item', label + ' 含重复项 ' + name);
      seen.add(name);
    }
  }
  return decoded;
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (plain(value)) {
    return Object.fromEntries(Object.keys(value).sort(compare).map((key) => [key, ordered(value[key])]));
  }
  requireThat(value === null || typeof value === 'string' || typeof value === 'boolean' ||
    Number.isSafeInteger(value), 'bad_json_value', '数据须为可规范化的 JSON');
  return value;
}

export const canonical = (value) => JSON.stringify(ordered(value));
export const hash = (value) => createHash('sha256').update(canonical(value)).digest('hex');
export const hashBytes = (value) => createHash('sha256').update(value).digest('hex');
export const scopeKey = (site, channel) => site + '/' + channel;
export const emptyTable = () => ({});
export const own = (table, key) => Object.hasOwn(table, key) ? table[key] : undefined;

export function decodeBase64(value, label, expected = null) {
  requireThat(typeof value === 'string' && value.length > 0 && value.length <= 1024,
    'bad_base64', label + ' 编码无效');
  const decoded = Buffer.from(value, 'base64');
  requireThat(decoded.toString('base64') === value && (expected === null || decoded.length === expected),
    'bad_base64', label + ' 编码无效');
  return decoded;
}

export function parseJson(buffer, label, limit = 8 * 1024 * 1024) {
  requireThat(buffer.length <= limit, 'input_too_large', label + ' 超限');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer));
  } catch {
    throw new Rejected('invalid_json', label + ' 不是有效 UTF-8 JSON');
  }
}
