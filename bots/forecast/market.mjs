import assert from 'node:assert/strict';

const api = 'https://api.testnet.mnx.fi/v0/';
export async function get(path) {
  const res = await fetch(api + path, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!res.ok) throw Error(`MNX ${res.status} for ${path.split('?')[0]}`);
  return res.json();
}

export const probability = (p) => Number.isFinite(p) && p >= 0 && p <= 1;
export const mix = (x, yes, no) => x * yes + (1 - x) * no;
export function checkPair({ x, y, yes, no }) {
  assert(
    [x, y, yes, no].every(probability) && x > 0 && x < 1,
    'undefined conditional or invalid probability',
  );
  assert(Math.abs(mix(x, yes, no) - y) < 1e-7, 'inconsistent conditional and marginal quotes');
}

export async function snapshot(target, condition, read = get) {
  assert(target && condition && target !== condition);
  const graph = await read('megabatch/structure?net=pricing');
  const [yNode, xNode] = [target, condition].map((slug) => {
    const matches = graph.events.filter((e) => e.slug === slug);
    assert(
      matches.length === 1 && !matches[0].frozen && matches[0].outcomes === 2,
      'expected one active binary market',
    );
    return matches[0];
  });
  const ids = [yNode.id, xNode.id];
  const prices = () => read('megabatch/prices?event_ids=' + ids.join(','));
  const before = await prices();
  const [Y, X] = await Promise.all(
    ids.map(async (id, i) => {
      const e = await read('binary-clearing/events/' + id);
      assert(
        e.event_id === id &&
          e.slug === [target, condition][i] &&
          e.outcome_count === 2 &&
          e.status === 'OPEN' &&
          e.terms_hash &&
          e.resolution_criteria &&
          e.close_time_s * 1000 > Date.now(),
        'inactive or missing terms',
      );
      const { event_id, slug, title, terms_hash, resolution_criteria, close_time_s } = e;
      return { event_id, slug, title, terms_hash, resolution_criteria, close_time_s };
    }),
  );
  const [yes, no] = await Promise.all(
    [2, 1].map((mask) => read(`megabatch/quote?literals=${ids[0]}:2&given=${ids[1]}:${mask}`)),
  );
  const after = await prices();
  for (const [quote, mask] of [
    [yes, '2'],
    [no, '1'],
  ]) {
    for (const [items, id, outcome] of [
      [quote.literals, Y.event_id, '2'],
      [quote.given, X.event_id, mask],
    ]) {
      assert(
        items?.length === 1 && items[0].event_id === id && String(items[0].outcome_mask) === outcome,
        'quote for another question',
      );
    }
  }
  assert(
    graph.net === 'pricing' &&
      Number.isSafeInteger(graph.as_of_batch_seq) &&
      // The topology view caches unchanged graphs for a minute. Only its IDs and
      // edges are used. All odds come from a single live batch bracketed by prices.
      Number.isSafeInteger(before.last_batch_seq) &&
      graph.as_of_batch_seq >= 0 &&
      graph.as_of_batch_seq <= before.last_batch_seq &&
      before.last_batch_seq === after.last_batch_seq &&
      graph.structure_version &&
      [before, yes, no, after].every((q) => q.structure_version === graph.structure_version),
    'batch or structure changed',
  );
  const [y, x] = ids.map((id) => {
    const a = before.events.find((e) => e.event_id === id);
    const b = after.events.find((e) => e.event_id === id);
    assert(a && b && !a.frozen && !b.frozen && a.prices.length === 2 && b.prices.length === 2);
    assert.deepEqual(a.prices, b.prices);
    return a.prices[1];
  });
  const market = { x, y, yes: yes.price, no: no.price };
  checkPair(market);
  const direct = graph.links
    .filter((e) => e.origin !== 'fill_in' && [e.a, e.b].every((i) => ids.includes(graph.events[i].id)))
    .map(({ layer, origin }) => ({ layer, origin }));
  return {
    captured: new Date().toISOString(),
    batch: before.last_batch_seq,
    topologyBatch: graph.as_of_batch_seq,
    structure: graph.structure_version,
    X,
    Y,
    market,
    direct,
    // A graph constraint says nothing about the strength of the relationship.
    linkChecks: [yes, no].map((quote) => ({
      linked: quote.linked ?? null,
      wouldLink: quote.would_link ?? null,
      constraint: quote.not_linkable ?? null,
    })),
  };
}
