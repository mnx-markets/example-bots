// Read-only checks against the public research API, MNX testnet and MegaETH.
// Order numbers and strategy names are labels supplied by the publisher.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { Interface } from 'ethers';
import { key } from './report.mjs';

export const clearing = '0x84cdd25a660cf4cefd47f49ba715641dc4f86d2b';
export const event = new Interface([
  'event FillExecuted(bytes32 indexed marketId,bytes32 indexed makerPermitHash,bytes32 indexed takerPermitHash,address maker,address taker,bool takerIsBuy,uint128 fillQty,uint128 fillPrice,uint128 takerFee,uint64 sellerSourceMask,uint128 buyerCloseQty,uint128 sellerCloseQty,uint128 sellerSourceQty,int256 makerBankDelta,int256 takerBankDelta)',
]);
const hash = /^0x[0-9a-f]{64}$/;
const id = /^[0-9a-f]{64}$/;
const unit = 10n ** 18n;
const near = (a, b, label) => assert(Number.isFinite(a) && Math.abs(a - b) < 1e-10, label);

export async function verifyFills(rows, { receipt, market, study }) {
  const seen = new Set(), permits = new Set(), orders = new Set(), accounts = new Map();
  const transactions = new Set();
  for (const row of rows) {
    assert(row.network === 'testnet' && Number.isSafeInteger(row.order) && row.order > 0);
    assert(['Anchor', 'Mechanism', 'Clerk'].includes(row.strategy));
    assert(!orders.has(row.order), 'duplicate order');
    orders.add(row.order);
    assert(id.test(row.round_id) && id.test(row.pair));
    const doc = await study(row.round_id);
    assert(doc.id === row.round_id && doc.pair === row.pair && doc.network === 'testnet');
    assert.equal(key({ X: doc.given, Y: doc.target }), row.pair, 'wrong pair or terms');
    assert(!doc.given.outcome_mask && ['yes', 'no'].includes(row.branch));
    assert(['yes', 'no'].includes(row.outcome) && Number.isFinite(row.limit) && row.limit > 0 && row.limit < 1);
    const yes = row.outcome === 'yes';
    let permit, quantity = 0n, cost = 0n, fees = 0n, delta = 0n;
    assert(row.transactions.length > 0);
    for (const ref of row.transactions) {
      assert(hash.test(ref.hash) && Number.isSafeInteger(ref.log) && ref.log >= 0);
      assert(Number.isSafeInteger(ref.block) && ref.block > 0);
      const logId = ref.hash + '/' + ref.log;
      assert(!seen.has(logId), 'reused fill');
      seen.add(logId);
      transactions.add(ref.hash);
      const tx = await receipt(ref.hash);
      assert(tx && tx.transactionHash === ref.hash && Number(tx.status) === 1, 'missing or failed receipt');
      assert.equal(Number(tx.blockNumber), ref.block);
      // The RPC log index counts the block, not the position in this receipt.
      const logs = tx.logs.filter(l => Number(l.logIndex) === ref.log);
      assert.equal(logs.length, 1, 'missing or ambiguous log');
      const [log] = logs;
      assert(!log.removed && log.transactionHash === ref.hash && log.address.toLowerCase() === clearing);
      assert.equal(Number(log.blockNumber), ref.block);
      const f = event.decodeEventLog('FillExecuted', log.data, log.topics);
      assert.equal(f.takerIsBuy, yes, 'wrong side');
      assert(f.fillQty > 0n && f.fillPrice <= unit && hash.test(f.marketId));
      const info = await market(f.marketId);
      assert(info.market_id === f.marketId && info.target_event_id === doc.target.event_id &&
        info.condition_event_id === doc.given.event_id && String(info.target_outcome_mask) === '2' &&
        String(info.condition_outcome_mask) === (row.branch === 'yes' ? '2' : '1'), 'wrong conditional market');
      const price = yes ? f.fillPrice : unit - f.fillPrice;
      assert(Number(price) / 1e18 <= row.limit + 1e-10, 'limit exceeded');
      permit ??= f.takerPermitHash;
      assert.equal(permit, f.takerPermitHash, 'multiple orders combined');
      if (!accounts.has(row.strategy)) accounts.set(row.strategy, f.taker);
      assert(accounts.get(row.strategy) === f.taker, 'inconsistent strategy account');
      quantity += f.fillQty;
      cost += price * f.fillQty;
      fees += f.takerFee;
      delta += f.takerBankDelta;
    }
    assert(!permits.has(permit), 'same order counted twice');
    permits.add(permit);
    near(row.shares, Number(quantity) / 1e18, 'quantity mismatch');
    near(row.price, Number(cost) / Number(quantity) / 1e18, 'price mismatch');
    near(row.fees, Number(fees) / 1e18, 'fee mismatch');
    near(row.bank_delta, Number(delta) / 1e18, 'bank change mismatch');
  }
  assert.equal(accounts.size, new Set(accounts.values()).size, 'account shared by strategies');
  return { orders: orders.size, fills: seen.size, transactions: transactions.size, accounts: accounts.size };
}

async function json(url, options) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20000) });
  assert(response.ok, 'HTTP ' + response.status + ' from ' + new URL(url).hostname);
  return response.json();
}
async function rpc(method, params) {
  const r = await json('https://carrot.megaeth.com/rpc', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
  });
  assert(!r.error && r.result != null, 'missing RPC result for ' + method);
  return r.result;
}
function cache(read) {
  const results = new Map();
  return async k => {
    if (!results.has(k)) results.set(k, await read(k));
    return results.get(k);
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const order = process.argv[2];
  assert(process.argv.length <= 3 && (!order || /^[1-9][0-9]{0,15}$/.test(order)), 'expected an order number');
  const api = path => json('https://mnx-research-760846918394.asia-northeast1.run.app/api/v1/' + path);
  assert.equal(Number(await rpc('eth_chainId', [])), 6343);
  const m = await api('monitor');
  assert(m.network === 'testnet' && m.orders > 0);
  const at = encodeURIComponent(m.updated);
  const rows = [], count = order ? 1 : m.orders;
  while (rows.length < count) {
    const page = await api('trades?as_of=' + at + '&limit=100&offset=' + rows.length + (order ? '&order=' + order : ''));
    assert(page.total === count && page.items.length > 0, 'missing order or inconsistent publication');
    rows.push(...page.items);
  }
  assert(rows.length === count && (!order || String(rows[0].order) === order));
  const result = await verifyFills(rows, {
    receipt: cache(h => rpc('eth_getTransactionReceipt', [h])),
    market: cache(h => json('https://api.testnet.mnx.fi/v0/binary-clearing/markets/' + h)),
    study: cache(k => api('rounds/' + k + '?as_of=' + at)),
  });
  console.log('Verified MNX testnet fills', m.updated, result);
}
