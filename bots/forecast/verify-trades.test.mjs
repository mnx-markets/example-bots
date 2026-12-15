import test from 'node:test';
import assert from 'node:assert/strict';
import { key } from './report.mjs';
import { clearing, event, verifyFills } from './verify-trades.mjs';

function fixture() {
  const word = c => '0x' + c.repeat(64);
  const given = { event_id: word('1'), terms_hash: word('2') };
  const target = { event_id: word('3'), terms_hash: word('4') };
  const pair = key({ X: given, Y: target });
  const doc = { id: 'f'.repeat(64), pair, given, target, network: 'testnet' };
  const info = {
    market_id: word('5'), target_event_id: target.event_id, condition_event_id: given.event_id,
    target_outcome_mask: '2', condition_outcome_mask: '1',
  };
  const transactionHash = word('6'), blockNumber = '0x2a';
  const tx = { transactionHash, status: '0x1', blockNumber, logs: [] };
  const row = {
    network: 'testnet', order: 10, strategy: 'Clerk', round_id: doc.id, pair,
    outcome: 'no', branch: 'no', limit: .41, price: .35, shares: 2, fees: .002,
    bank_delta: -.702, transactions: [],
  };
  for (const [log, price] of [[14, 60n], [20, 70n]]) {
    const encoded = event.encodeEventLog(event.getEvent('FillExecuted'), [
      info.market_id, word('7'), word('8'), '0x' + '1'.repeat(40), '0x' + '2'.repeat(40),
      false, 10n ** 18n, price * 10n ** 16n, 10n ** 15n, 0, 0, 0, 0,
      -price * 10n ** 16n, -(100n - price) * 10n ** 16n - 10n ** 15n,
    ]);
    tx.logs.push({ ...encoded, address: clearing, transactionHash, blockNumber, logIndex: '0x' + log.toString(16) });
    row.transactions.push({ block: 42, hash: transactionHash, log });
  }
  return { row, tx, info, doc, read: { market: async () => info, receipt: async () => tx, study: async () => doc } };
}

test('two NO fills use the complement, the block-wide log index and one taker permit', async () => {
  const { row, read } = fixture();
  assert.deepEqual(await verifyFills([row], read), { orders: 1, transactions: 1, fills: 2, accounts: 1 });
});
test('reject mismatched prices, cash changes, market terms, conditional branches and receipts', async () => {
  for (const change of [
    x => x.row.fees = 0, x => x.row.price = .65, x => x.row.shares = 1,
    x => x.row.bank_delta = -.7, x => x.row.limit = .39, x => x.row.outcome = 'yes',
    x => x.row.branch = 'yes', x => x.doc.target.terms_hash = 'changed',
    x => x.info.target_event_id = 'another', x => x.info.target_outcome_mask = '1',
    x => x.tx.status = '0x0', x => x.tx.logs[0].removed = true,
    x => x.tx.logs[0].address = 'elsewhere', x => x.tx.logs[0].topics[0] = x.tx.logs[0].topics[1],
    x => x.tx.logs[0].topics[3] = x.tx.logs[0].topics[1],
    x => x.tx.logs[0].blockNumber = '0x1', x => x.row.transactions[1].log = 14,
    x => x.row.transactions[1].log = 0, x => x.row.network = 'mainnet',
  ]) {
    const x = fixture();
    change(x);
    await assert.rejects(verifyFills([x.row], x.read), String(change));
  }
});
test('no transaction log or taker permit can count twice across the published orders', async () => {
  const { row, tx, read } = fixture();
  await assert.rejects(verifyFills([row, row], read), /duplicate order/);
  await assert.rejects(verifyFills([row, { ...row, order: 11 }], read), /reused fill/);
  const transactions = row.transactions.map(t => ({ ...t, log: t.log + 1 }));
  tx.logs.push(...tx.logs.map(l => ({ ...l, logIndex: Number(l.logIndex) + 1 })));
  await assert.rejects(verifyFills([row, { ...row, order: 11, transactions }], read), /same order counted twice/);
});
