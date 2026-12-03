import { Register } from '../records/register.mjs';
import { readState } from '../views/status.mjs';
import { at, draft, observed, scenario } from '../examples/scenario.mjs';

export function fixture(path = ':memory:', prepare = null) {
  const scenarioData = scenario();
  prepare?.(scenarioData.roster);
  const { roster, signed } = scenarioData;
  const register = new Register(path);
  const initialize = register.operation('initialize', at(0), { kind: 'initialize', roster });
  function submit(request, minute, key, kind, body, signedAt = minute) {
    return register.operation(request, at(minute), signed(key, kind, signedAt, body));
  }
  function publish(contents = draft(), minute = 1, starts = minute + 2) {
    const proposed = submit('proposal-' + contents.version, minute, 'writer', 'proposal', contents);
    return submit('approval-' + contents.version, minute + 1, 'reviewer', 'approval',
      { release: contents.release, digest: proposed.digest, starts: at(starts) });
  }
  function record(site, sequence, minute, received = minute, release = 'primer-one', measured, options) {
    return submit(site + '-' + sequence, received, site + 'key', 'receipt',
      observed(site, sequence, release, measured, options), minute);
  }
  function query(view, input, minute) {
    return register.transaction('read', () => readState(register.state(), view, input, at(minute)));
  }
  return { ...scenarioData, register, submit, publish, record, query, initialize };
}
