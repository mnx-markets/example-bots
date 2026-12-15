import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshot } from './market.mjs';
import { sources } from './evidence.mjs';
import { run, scout, verify } from './run.mjs';
import { key, review, score, coverage } from './report.mjs';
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
test('batch, tree version, frozen, missing or closed markets fail closed', async () => {
  for (const change of [
    { as_of_batch_seq: 1 },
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
