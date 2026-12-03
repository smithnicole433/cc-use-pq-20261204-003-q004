import { envelope } from '../domain/protocol.mjs';
import { acceptReceipt } from './receipts.mjs';
import { canonical, list, requireThat, scopeKey, shape } from '../domain/values.mjs';

function groupKey(body) {
  return scopeKey(body.site, body.channel) + '/' + body.sequence;
}

export function acceptDeliveryFile(state, command, received) {
  shape(command, '站点材料包', ['kind', 'items']);
  const input = list(command.items, 1, 120, '站点回执', (item) => {
    const decoded = envelope(item);
    requireThat(decoded.kind === 'receipt', 'receipt_batch_kind', '站点材料包只收独立站点签名的回执');
    return decoded;
  });
  const entries = new Map();
  for (const item of input) {
    const key = groupKey(item.body);
    const duplicate = entries.get(key);
    requireThat(!duplicate || canonical(duplicate.original) === canonical(item.original),
      'batch_conflict', '材料包内同一站点序号存在不同原件');
    if (!duplicate) entries.set(key, item);
  }
  const results = [];
  const releases = {};
  // Apply the lowest ordinal per lane first. This file is one received operation.
  const ordered = [...entries.values()].sort((left, right) => left.body.sequence - right.body.sequence);
  for (const item of ordered) {
    const { site, channel, sequence } = item.body;
    const outcome = acceptReceipt(state, item, received);
    results.push({ site, channel, sequence, status: outcome.status });
    const lane = scopeKey(site, channel);
    releases[lane] ??= { site, channel, through: 0, applied: [] };
    releases[lane].through = outcome.through;
    releases[lane].applied.push(...outcome.applied);
  }
  return {
    input: input.length, unique: entries.size, repeated: input.length - entries.size,
    results, lanes: Object.values(releases),
  };
}
