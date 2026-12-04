import { roster } from '../domain/roster.mjs';
import { envelope } from '../domain/protocol.mjs';
import { approve, propose, revoke, suspend } from '../distribution/catalog.mjs';
import { acceptDeliveryFile } from '../distribution/intake.mjs';
import { acceptReceipt } from '../distribution/receipts.mjs';
import { closeCase, openCase } from '../distribution/cases.mjs';
import {
  acknowledgeNotice, closeNotice, deliverNotice,
} from '../distribution/notices.mjs';
import { instant, requireThat, shape } from '../domain/values.mjs';

const operations = {
  proposal: propose, approval: approve, suspension: suspend, revocation: revoke,
  receipt: acceptReceipt, 'case-open': openCase, 'case-close': closeCase,
  notice: deliverNotice, 'notice-ack': acknowledgeNotice, 'notice-close': closeNotice,
};

export function reduce(state, operation, receivedText) {
  const received = instant(receivedText, '收录时间');
  requireThat(!state || received >= state.lastReceipt, 'receipt_clock', '收录时间早于已有操作');
  if (operation.kind === 'initialize') {
    requireThat(!state, 'already_initialized', '资料库已初始化');
    shape(operation, '初始化', ['kind', 'roster']);
    const authority = roster(operation.roster);
    return {
      state: {
        roster: authority, releases: {}, versions: {}, revocations: {}, lanes: {},
        cases: {}, caseOrigins: {}, notices: {}, lastReceipt: received,
      },
      result: {
        state: 'initialized',
        authority: authority.authority,
        sites: Object.keys(authority.sites).length,
        channels: Object.keys(authority.channels).length,
      },
    };
  }
  requireThat(state, 'uninitialized', '请先初始化资料库');
  let result;
  if (operation.kind === 'receipt-file') {
    result = acceptDeliveryFile(state, operation, received);
  } else {
    const signed = envelope(operation);
    result = operations[signed.kind](state, signed, received);
  }
  state.lastReceipt = received;
  return { state, result };
}
