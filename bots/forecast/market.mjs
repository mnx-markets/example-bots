import assert from 'node:assert/strict';

const api = 'https://api.testnet.mnx.fi/v0/';
export async function get(path) {
  const res = await fetch(api + path, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!res.ok) throw Error(`MNX ${res.status} for ${path.split('?')[0]}`);
  return res.json();
}

export const probability = (p) => Number.isFinite(p) && p >= 0 && p <= 1;
// A computed conditional can miss an endpoint by a few units of roundoff.
// Apply this only to exchange replies. Forecasts and checkPair remain strict.
function quotePrice(p) {
  const tolerance = 4 * Number.EPSILON;
  assert(Number.isFinite(p) && p >= -tolerance && p <= 1 + tolerance, 'invalid quote price');
  return Math.min(1, Math.max(0, p));
}
export const mix = (x, yes, no) => x * yes + (1 - x) * no;
export function checkPair({ x, y, yes, no }) {
  assert(
    [x, y, yes, no].every(probability) && x > 0 && x < 1,
    'undefined conditional or invalid probability',
  );
  assert(Math.abs(mix(x, yes, no) - y) < 1e-7, 'inconsistent conditional and marginal quotes');
}

// An ordered condition is a set of mutually exclusive outcomes of a single
// contract. The complementary set, including the last bucket, defines NO.
export async function snapshot(target, condition, read = get, givenMask = null) {
  assert(target && condition && target !== condition);
  const graph = await read('megabatch/structure?net=pricing');
  const [yNode, xNode] = [target, condition].map((slug, i) => {
    const matches = graph.events.filter((e) => e.slug === slug);
    assert(
      matches.length === 1 && !matches[0].frozen &&
        (i === 1 && givenMask !== null
          ? Number.isInteger(matches[0].outcomes) && matches[0].outcomes > 2 && matches[0].outcomes <= 64
          : matches[0].outcomes === 2),
      'expected one active market with the requested shape',
    );
    return matches[0];
  });
  const ids = [yNode.id, xNode.id];
  assert(ids[0] !== ids[1]);
  const all = (1n << BigInt(xNode.outcomes)) - 1n;
  if (givenMask !== null) {
    assert(typeof givenMask === 'string' && /^[1-9][0-9]{0,19}$/.test(givenMask));
    assert(BigInt(givenMask) < all, 'condition needs two nonempty branches');
  }
  const masks = [givenMask ?? '2', String(all ^ BigInt(givenMask ?? '2'))];
  const prices = () => read('megabatch/prices?event_ids=' + ids.join(','));
  const before = await prices();
  const [Y, X] = await Promise.all(
    ids.map(async (id, i) => {
      const e = await read('binary-clearing/events/' + id);
      assert(
        e.event_id === id &&
          e.slug === [target, condition][i] &&
          e.outcome_count === [yNode, xNode][i].outcomes &&
          e.status === 'OPEN' &&
          e.terms_hash &&
          e.resolution_criteria &&
          e.close_time_s * 1000 > Date.now(),
        'inactive or missing terms',
      );
      const { event_id, slug, title, terms_hash, resolution_criteria, close_time_s } = e;
      const ref = { event_id, slug, title, terms_hash, resolution_criteria, close_time_s };
      if (i === 1 && givenMask !== null) {
        assert(e.outcomes.length === e.outcome_count);
        const labels = e.outcomes.map((o, j) => {
          assert(o.index === j && typeof o.label === 'string' && o.label.trim());
          return o.label;
        });
        assert(new Set(labels).size === labels.length);
        const selected = labels.filter((_, j) => (BigInt(givenMask) >> BigInt(j)) & 1n);
        ref.outcome_mask = givenMask;
        ref.labels = labels;
        ref.title = title + ' — ' + selected.join(' or ');
        ref.resolution_criteria += '\nFor this forecast X is YES exactly when the winning outcome is one of ' +
          JSON.stringify(selected) + '. X is NO for every other outcome. All labels in order: ' + JSON.stringify(labels);
      }
      return ref;
    }),
  );
  const [yes, no] = await Promise.all(
    masks.map((mask) => read(`megabatch/quote?literals=${ids[0]}:2&given=${ids[1]}:${mask}`)),
  );
  const after = await prices();
  for (const [quote, mask] of [
    [yes, masks[0]],
    [no, masks[1]],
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
  const [y, x] = ids.map((id, i) => {
    const a = before.events.find((e) => e.event_id === id);
    const b = after.events.find((e) => e.event_id === id);
    assert(a && b && !a.frozen && !b.frozen && a.prices.length === [yNode, xNode][i].outcomes);
    assert.deepEqual(a.prices, b.prices);
    assert(a.prices.every(probability) && Math.abs(a.prices.reduce((s, p) => s + p, 0) - 1) < 1e-7);
    if (i === 0 || givenMask === null) return a.prices[1];
    return a.prices.reduce((s, p, j) => s + (((BigInt(givenMask) >> BigInt(j)) & 1n) ? p : 0), 0);
  });
  const market = { x, y, yes: quotePrice(yes.price), no: quotePrice(no.price) };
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
    ...(market.yes !== yes.price || market.no !== no.price
      ? { rawConditionalPrices: { yes: yes.price, no: no.price } }
      : {}),
    direct,
    // A graph constraint says nothing about the strength of the relationship.
    linkChecks: [yes, no].map((quote) => ({
      linked: quote.linked ?? null,
      pricing: quote.pricing_net?.linked ?? null,
      wouldLink: quote.would_link ?? null,
      constraint: quote.not_linkable ?? null,
    })),
  };
}
