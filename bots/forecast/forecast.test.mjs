import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshot, checkPair } from './market.mjs';
import { sources } from './evidence.mjs';
import { run, scout, verify } from './run.mjs';
import { key, review, score, coverage, relationship } from './report.mjs';
import { request, roles, validate } from './strategies.mjs';

const events = ['a', 'b'].map((id) => ({
  id,
  event_id: id,
  slug: id,
  outcome_count: 2,
  outcomes: 2,
  close_time_s: 4102444800,
  status: 'OPEN',
  terms_hash: 'version-' + id,
  resolution_criteria: 'Terms ' + id,
}));
const graph = {
  net: 'pricing',
  events,
  links: [{ a: 0, b: 1, origin: 'fill_in', layer: 'position' }],
  as_of_batch_seq: 42,
  structure_version: 's',
};
function mock(path) {
  if (path.startsWith('binary-clearing/events?')) return { events };
  if (path.startsWith('binary-clearing/')) return events.find((e) => path.endsWith('/' + e.id));
  if (path.startsWith('megabatch/structure')) return graph;
  if (path.startsWith('megabatch/prices'))
    return {
      last_batch_seq: 42,
      structure_version: 's',
      events: events.map((e) => ({ ...e, prices: e.id === 'a' ? [0.65, 0.35] : [0.75, 0.25] })),
    };
  if (path.startsWith('megabatch/quote'))
    return {
      structure_version: 's',
      price: path.endsWith(':2') ? 0.8 : 0.2,
      literals: [{ event_id: path.split('literals=')[1][0], outcome_mask: '2' }],
      given: [{ event_id: path.split('given=')[1][0], outcome_mask: path.at(-1) }],
    };
  throw Error(path);
}
const source = {
  published_at: '2025-01-01T00:00:00Z',
  title: 'Release',
  url: 'https://example.org/page',
  snippet: 'This is exact evidence.',
};
const research = async (query, cutoff) => ({ as_of: cutoff, results: [source] });
const cutoff = '2025-01-02T00:00:00Z';
const data = {
  market: await snapshot('a', 'b', mock),
  cutoff,
  items: sources([await research('', cutoff)], cutoff),
};
const valid = {
  yes: 0.7,
  no: 0.3,
  whyYes: 'if X',
  whyNo: 'otherwise',
  next: 'check timing',
  caveat: 'unknown',
  citations: [{ id: 'S1', quote: 'exact evidence.' }],
};
const forecast = (v = valid) => ({ model: 'fixed', output: JSON.stringify(v) });
function calls(v) {
  return Object.fromEntries(
    Object.keys(roles).map((name) => [
      name,
      { prompt: request(data, name, 'fixed'), result: forecast(v) },
    ]),
  );
}
function output(t) {
  const path = mkdtempSync(join(tmpdir(), 'mnx-forecast-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('snapshot preserves the direction, excludes fill edges and checks both branches', async () => {
  assert.deepEqual(data.market.market, { x: 0.25, y: 0.35, yes: 0.8, no: 0.2 });
  assert.deepEqual(data.market.direct, []);
  await assert.rejects(snapshot('b', 'a', mock), /inconsistent/);
  await assert.rejects(snapshot('a', 'a', mock));
  await assert.rejects(
    snapshot('a', 'b', (p) => (p.includes('quote') ? { ...mock(p), given: [] } : mock(p))),
    /another question/,
  );
  assert.notEqual(key(data.market), key({ ...data.market, Y: data.market.X, X: data.market.Y }));
});
test('only exchange conditional roundoff is normalized and raw numbers survive replay', async () => {
  const read = (yes, no) => (path) =>
    path.includes('quote') ? { ...mock(path), price: path.endsWith(':2') ? yes : no } : mock(path);
  const high = await snapshot('a', 'b', read(1.0000000000000002, 2 / 15));
  assert.equal(high.market.yes, 1);
  assert.equal(high.rawConditionalPrices.yes, 1.0000000000000002);
  const low = await snapshot('a', 'b', read(-Number.EPSILON, 7 / 15));
  assert.equal(low.market.yes, 0);
  assert.equal(low.rawConditionalPrices.yes, -Number.EPSILON);
  assert.equal(data.market.rawConditionalPrices, undefined);
  for (const bad of [1 + 1e-12, -1e-12, null, '1', NaN, Infinity]) {
    await assert.rejects(snapshot('a', 'b', read(bad, 2 / 15)), /invalid quote price/);
  }
  await assert.rejects(snapshot('a', 'b', read(1 + Number.EPSILON, 0.2)), /inconsistent/);
  assert.throws(() => checkPair({ ...high.market, yes: 1 + Number.EPSILON }));
  assert.throws(() => validate(data, forecast({ ...valid, yes: 1 + Number.EPSILON }).output));
});
test('batch, tree version, frozen, missing or closed markets fail closed', async () => {
  for (const change of [
    { as_of_batch_seq: 43 },
    { as_of_batch_seq: -1 },
    { structure_version: 'other' },
    { events: [] },
    { events: [{ ...events[0], frozen: true }, events[1]] },
  ]) {
    await assert.rejects(
      snapshot('a', 'b', (p) => (p.includes('structure') ? { ...graph, ...change } : mock(p))),
    );
  }
  for (const bad of [
    { terms_hash: null },
    { close_time_s: 1 },
    { status: 'SETTLED' },
    { outcome_count: 3 },
  ])
    await assert.rejects(
      snapshot('a', 'b', (p) => (p.startsWith('binary') ? { ...mock(p), ...bad } : mock(p))),
    );
});
test('archive excludes undated, future, duplicate and unsafe sources', () => {
  const results = [
    source,
    source,
    { ...source, url: 'javascript:bad' },
    { ...source, url: 'https://example.org/2', published_at: null },
    { ...source, url: 'https://example.org/3', published_at: '2030-01-01' },
  ];
  assert.deepEqual(sources([{ as_of: cutoff, results }], cutoff), data.items);
  assert.throws(() => sources([{ as_of: '2024-12-12', results }], cutoff));
});
test('invalid numbers, invented quotes, ambiguous passes and changed evidence rejected', () => {
  for (const bad of [
    { yes: 1.2 },
    { no: null },
    { yes: '0.6' },
    { citations: [] },
    { citations: [{ id: 'S1', quote: 'invented words' }] },
    { citations: [{ id: 'S0', quote: 'exact evidence.' }] },
    { pass: 'no view' },
  ])
    assert.throws(() => validate(data, JSON.stringify({ ...valid, ...bad })));
  assert.throws(() => review({ ...data, items: [] }, calls(valid)));
  assert.throws(() => request({ ...data, cutoff: '2020-01-01' }, 'Clerk', 'fixed'));
});
test('distinguish weak effects, missing evidence and disagreement; no other forecasts in prompts', () => {
  assert.equal(review(data, calls({ ...valid, yes: 0.32 })).status, 'reviewed, weak effect');
  const passes = calls({ pass: 'unclear', next: 'obtain release' });
  assert.equal(review(data, passes).status, 'insufficient evidence');
  const mixed = calls(valid);
  mixed.Clerk.result = forecast({ ...valid, no: 0.8 });
  assert.equal(review(data, mixed).status, 'disagreement');
  assert.equal(new Set(Object.values(mixed).map((c) => c.prompt.input)).size, 1);
});
test('score only the realized branch, only under the same binary terms', () => {
  const r = review(data, calls(valid));
  assert.ok(Math.abs(r.forecasts.Anchor.y - 0.4) < 1e-12);
  assert.equal(score(r, data.market, 0, 1).Anchor, (0.3 - 1) ** 2);
  assert.equal(score(r, data.market, 1, 0).market, 0.8 ** 2);
  assert.throws(() => score(r, data.market, 1, 0.5));
  assert.throws(() =>
    score(r, { ...data.market, X: { ...data.market.X, terms_hash: 'changed' } }, 1, 1),
  );
});
test('no implicit model changes, no new slugs outside the scout list', async () => {
  await assert.rejects(scout('different', async () => forecast(), events));
  await assert.rejects(
    scout('fixed', async () => forecast({ target: 'z', condition: 'b', query: 'public' }), events),
  );
});
test('a complete discovery round replays offline and refuses overwrite or tampering', async (t) => {
  const out = output(t);
  let count = 0;
  const infer = async () =>
    ++count === 1 ? forecast({ target: 'a', condition: 'b', query: 'release' }) : forecast();
  const options = { out, model: 'fixed', read: mock, infer, research };
  const r = await run(options);
  assert.equal(count, 4);
  assert.equal(r.status, 'candidate relationship');
  const file = join(out, 'record.json');
  assert.deepEqual(verify(file), r);
  assert.equal(r.relationship.forecasts.Anchor.yes, valid.yes);
  assert.equal(JSON.parse(readFileSync(file)).report.relationship, undefined);
  await assert.rejects(run(options), /EEXIST/);
  const saved = JSON.parse(readFileSync(file));
  saved.data.market.market.x = 0.2;
  writeFileSync(file, JSON.stringify(saved));
  assert.throws(() => verify(file), /modified record/);
});
test('empty dated evidence leaves a research gap and never calls a forecaster', async (t) => {
  const r = await run({
    out: output(t),
    model: 'fixed',
    pair: ['a', 'b', 'query'],
    read: mock,
    research: async (q, as_of) => ({ as_of, results: [] }),
    infer: async () => assert.fail('unexpected inference'),
  });
  assert.equal(r.status, 'no eligible evidence');
});

test('five and fifteen points are inclusive at the decimal boundary', () => {
  const set = calls({ ...valid, yes: 0.51, no: 0.46 });
  assert.equal(review(data, set).status, 'candidate relationship');
  set.Anchor.result = forecast({ ...valid, yes: 0.66, no: 0.46 });
  assert.equal(review(data, set).status, 'disagreement');
});
test('a missing, future, weak or stale review and a new version are distinct', () => {
  const votes = calls({ ...valid, yes: 0.32 });
  const now = Date.parse(cutoff),
    maxAge = 3600000;
  for (const c of Object.values(votes)) c.finished = new Date(now + 1).toISOString();
  const history = [{ data, calls: votes, report: review(data, votes) }];
  const state = (delta, market = data.market) => coverage(market, history, now + delta, maxAge).status;
  assert.equal(state(0), 'unreviewed');
  assert.equal(state(2), 'reviewed, weak effect');
  assert.equal(state(maxAge), 'stale');
  assert.equal(state(2, { ...data.market, X: { ...data.market.X, terms_hash: 'new' } }), 'unreviewed');
});

function example(x, y, yes, no) {
  const market = { ...data.market, market: { x, y, yes: y, no: y } };
  const report = { key: key(market), forecasts: { Anchor: { yes, no } } };
  return relationship(report, market);
}

test('hold both headlines, retain raw dissent and score each series separately', () => {
  const votes = calls(valid);
  votes.Mechanism.result = forecast({ ...valid, no: 0.5 });
  const r = review(data, votes);
  const original = structuredClone(r);
  const proposal = relationship(r, data.market);
  assert.deepEqual(r, original);
  assert.equal(r.status, 'disagreement');
  assert.equal(proposal.status, 'candidate relationship');
  const f = proposal.forecasts.Mechanism;
  assert.equal(f.yes, 0.7);
  assert.ok(Math.abs(f.no - 0.175 / 0.75) < 1e-12);
  assert.ok(Math.abs(f.impliedChange - 0.2) < 1e-12);
  assert.equal(score(r, data.market, 0, 0).Mechanism, 0.5 ** 2);
  assert.equal(score(proposal, data.market, 0, 0).Mechanism, f.no ** 2);
  assert.throws(() =>
    score(proposal, { ...data.market, market: { ...data.market.market, y: 0.6 } }, 1, 1),
  );
  assert.throws(() => relationship(r, { ...data.market, Y: data.market.X }));
});

test('impossible joint, unstable branch, pure price opinion and reversed effect abstain', () => {
  for (const [x, y, yes, no, reason] of [
    [0.8, 0.2, 0.8, 0.1, /incompatible/],
    [0.8, 0.8, 0.2, 0.8, /incompatible/],
    [1 - 1e-12, 0.5, 0.5, 0.5, /too rare/],
    [1e-12, 0.5, 0.5, 0.5, /too rare/],
    [0.2, 0.5, 0.8, 0.8, /invent/],
    [0.2, 0.5, 0.6, 0.7, /reverse/],
  ]) {
    const p = example(x, y, yes, no);
    assert.match(p.forecasts.Anchor.pass, reason);
    assert.ok(!('yes' in p.forecasts.Anchor) && !('no' in p.forecasts.Anchor));
    assert.equal(p.status, 'insufficient evidence');
  }
  for (const x of [0, 1, NaN, null]) assert.throws(() => example(x, 0.5, 0.9, 0.1));
  const passed = relationship(
    review(data, calls({ pass: 'unknown', next: 'read report' })),
    data.market,
  );
  assert.deepEqual(score(passed, data.market, 1, 1), { market: (0.8 - 1) ** 2 });
});

test('both endpoints and a grid of feasible associations conserve every joint cell', () => {
  for (const x of [0.01, 0.1, 0.33, 0.5, 0.8, 0.99]) {
    for (const y of [0, 0.05, 0.2, 0.5, 0.6, 0.9, 1]) {
      const low = Math.max(0, 1 - (1 - y) / x);
      const high = Math.min(1, y / x);
      for (const yes of [low, (low + high) / 2, high]) {
        const p = example(x, y, yes, y);
        const a = p.forecasts.Anchor;
        assert.deepEqual(p.yesBounds, [low, high]);
        assert.equal(a.yes, yes);
        assert.ok(a.no >= 0 && a.no <= 1);
        const cells = [x * yes, x * (1 - yes), (1 - x) * a.no, (1 - x) * (1 - a.no)];
        assert.ok(cells.every((c) => c >= 0));
        assert.ok(Math.abs(cells[0] + cells[1] - x) < 1e-14);
        assert.ok(Math.abs(cells[0] + cells[2] - y) < 1e-14);
        assert.ok(Math.abs(cells.reduce((a, b) => a + b) - 1) < 1e-14);
      }
    }
  }
});

test('cached topology may lag while live quotes must still share one batch and tree', async () => {
  const read = (p) => p.includes('structure') ? { ...graph, as_of_batch_seq: 39 } : mock(p);
  const view = await snapshot('a', 'b', read);
  assert.equal(view.topologyBatch, 39);
  assert.equal(view.batch, 42);
  let calls = 0;
  await assert.rejects(snapshot('a', 'b', p => p.includes('prices') && ++calls === 2
    ? { ...mock(p), last_batch_seq: 43 } : read(p)), /batch/);
  await assert.rejects(snapshot('a', 'b', p => p.includes('quote')
    ? { ...mock(p), structure_version: 'changed' } : read(p)), /structure/);
  await assert.rejects(snapshot('a', 'b', p => p.includes('prices')
    ? { ...mock(p), events: mock(p).events.map(e => ({...e, frozen: true})) } : read(p)));
});

test('record link restrictions separately from statistical evidence', async () => {
  const market = await snapshot('a', 'b', (p) =>
    p.includes('quote')
      ? { ...mock(p), linked: 'independent', would_link: false, not_linkable: 'treewidth' }
      : mock(p),
  );
  assert.deepEqual(market.linkChecks, Array(2).fill({
    linked: 'independent', pricing: null, wouldLink: false, constraint: 'treewidth',
  }));
  assert.deepEqual(market.market, data.market.market);
  assert.deepEqual(market.direct, []);
});

test('brief citation guidance is versioned and still requires exact evidence', () => {
  const v2 = { ...data, shortCitations: true };
  assert.match(request(v2, 'Clerk', 'fixed').instructions, /5 to 10 words/);
  assert.doesNotMatch(request(data, 'Clerk', 'fixed').instructions, /5 to 10 words/);
  assert.throws(() => review(v2, calls(valid)), /input snapshot changed/);
  assert.throws(() => validate(v2, JSON.stringify({
    ...valid, citations: [{ id: 'S1', quote: 'This is inexact evidence.' }],
  })), /unverified citation/);
});

test('an ordered threshold uses its complement, exact label order and a separate study key', async () => {
  function ordered(path) {
    const result = mock(path);
    if (path.startsWith('megabatch/structure')) {
      return { ...result, events: [events[0], { ...events[1], outcomes: 4 }] };
    }
    if (path.startsWith('binary-clearing/events/b')) {
      const outcomes = ['2029', '2030', '2031', 'Later'].map((label, index) => ({ index, label }));
      return { ...result, outcome_count: 4, outcomes };
    }
    if (path.startsWith('megabatch/prices')) result.events[1].prices = [0.1, 0.15, 0.25, 0.5];
    if (path.startsWith('megabatch/quote')) {
      const mask = path.split('given=b:')[1];
      assert(['3', '12'].includes(mask));
      result.given[0].outcome_mask = mask;
      result.price = mask === '3' ? 0.8 : 0.2;
    }
    return result;
  }
  const r = await snapshot('a', 'b', ordered, '3');
  assert.equal(r.market.x, 0.25);
  assert.deepEqual(r.X.labels, ['2029', '2030', '2031', 'Later']);
  assert.match(r.X.title, /2029 or 2030/);
  assert.notEqual(key(r), key({ ...r, X: { ...r.X, outcome_mask: '7' } }));
  assert.notEqual(key(r), key(data.market));
  for (const mask of ['0', '15', '16', '03', '-3', 3]) {
    await assert.rejects(snapshot('a', 'b', ordered, mask));
  }
  await assert.rejects(snapshot('a', 'b', (path) => {
    const r = ordered(path);
    if (path.endsWith('given=b:12')) r.given[0].outcome_mask = '1';
    return r;
  }, '3'), /another question/);
});

import { limitSpread } from './spread.mjs';

test('a high unconditional opinion cannot inflate the proposed dependence', () => {
  const market = { x: 0.4, y: 0.5, yes: 0.5, no: 0.5 };
  const raw = Object.freeze({ yes: 0.86, no: 0.82 });
  const fixed = Object.freeze({ yes: 0.86, no: 0.26 });
  const result = limitSpread(raw, fixed, market);
  assert(Math.abs(result.yes - 0.524) < 1e-12);
  assert(Math.abs(result.no - 0.484) < 1e-12);
  assert.throws(() => limitSpread(raw, { yes: 0.86, no: 0.3 }, market));
  assert.throws(() => limitSpread(raw, fixed, { ...market, x: 0 }));
  assert.throws(() => limitSpread({ ...raw, no: NaN }, fixed, market));
  assert.deepEqual(limitSpread(raw, { pass: 'withheld' }, market), { pass: 'withheld' });
});

test('cap the change relative to live conditional prices in either direction', () => {
  const market = { x: 0.5, y: 0.5, yes: 0.65, no: 0.35 };
  const branches = (gap) => ({ yes: 0.5 + gap / 2, no: 0.5 - gap / 2 });
  const limit = (raw, fixed) => limitSpread(branches(raw), branches(fixed), market);
  assert(limit(0.15, 0.35).pass);
  assert(limit(0.3, 0.7).pass);
  assert(limit(0.7, 0.3).pass);
  for (const [raw, fixed, expected] of [[0.4, 0.6, 0.4], [0.8, 0.5, 0.5], [0.2, 0.1, 0.2], [-0.25, -0.1, -0.1]]) {
    const { yes, no } = limit(raw, fixed);
    assert(Math.abs(yes - no - expected) < 1e-12);
    assert(Math.abs((yes + no) / 2 - market.y) < 1e-12);
  }
});
