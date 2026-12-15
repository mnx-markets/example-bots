import assert from 'node:assert/strict';
import { checkPair, mix, probability } from './market.mjs';
import { hash } from './evidence.mjs';
import { roles, request, validate } from './strategies.mjs';

// The direction and both versions matter: P(Y|X) is a different job from P(X|Y).
export const key = ({ X, Y }) => hash([
  Y.event_id, Y.terms_hash, X.event_id, X.terms_hash,
  ...(X.outcome_mask ? [X.outcome_mask] : []),
]);

export function review(data, calls) {
  const forecasts = {};
  assert(
    new Set(Object.values(calls).map((c) => c.result.model)).size === 1,
    'inconsistent model identity',
  );
  for (const name of Object.keys(roles)) {
    const { prompt, result } = calls[name];
    assert.deepEqual(prompt, request(data, name, result.model), 'input snapshot changed');
    forecasts[name] = validate(data, result.output);
  }
  const questions = [...new Set(Object.values(forecasts).map((v) => v.next))];
  return { key: key(data.market), forecasts, questions, status: classify(forecasts) };
}

function classify(forecasts) {
  const estimates = Object.values(forecasts).filter((f) => !f.pass);
  if (estimates.length < 2) return 'insufficient evidence';
  // Compare the stated 5 and 15 point thresholds without floating-point subtraction noise.
  const gap = (a, b) => Number((a - b).toFixed(12));
  const range = (values) => gap(Math.max(...values), Math.min(...values));
  const byBranch = (branch) => estimates.map((e) => e[branch]);
  const gaps = estimates.map((e) => gap(e.yes, e.no));
  // Triage thresholds only. Never apply this judgment to the exchange graph.
  if (Math.max(range(byBranch('yes')), range(byBranch('no'))) >= 0.15) return 'disagreement';
  if (gaps.every((g) => Math.abs(g) < 0.05)) return 'reviewed, weak effect';
  if (gaps.every((g) => g >= 0.05) || gaps.every((g) => g <= -0.05)) return 'candidate relationship';
  return 'inconclusive';
}

// Interpret the YES branch as the proposed relationship. The NO branch is
// then determined by the two headline prices. Never overwrite the model's view.
export function relationship(report, market) {
  assert(report.key === key(market), 'different resolution terms');
  checkPair(market.market);
  const { x, y } = market.market;
  const unstable = Math.min(x, 1 - x) < Math.sqrt(Number.EPSILON);
  const yesBounds = [Math.max(0, 1 - (1 - y) / x), Math.min(1, y / x)];
  const forecasts = {};
  for (const [name, f] of Object.entries(report.forecasts)) {
    if (f.pass) {
      forecasts[name] = { pass: f.pass };
      continue;
    }
    const { yes, no } = f;
    assert([yes, no].every(probability), 'invalid forecast');
    const impliedChange = mix(x, yes, no) - y;
    if (unstable) {
      forecasts[name] = { pass: 'conditioning branch too rare', impliedChange };
      continue;
    }
    const joint = x * yes;
    const remaining = y - joint;
    // Allow only arithmetic roundoff at a boundary (e.g. 0.8 * 0.75 vs 0.6).
    const tolerance = 4 * Number.EPSILON;
    if (yes < yesBounds[0] - tolerance || yes > yesBounds[1] + tolerance) {
      forecasts[name] = { pass: 'incompatible with headline prices', impliedChange };
      continue;
    }
    const complement = Math.max(0, Math.min(1, remaining / (1 - x)));
    assert(Math.abs(mix(x, yes, complement) - y) <= 2 * tolerance);
    // A purely directional opinion is not evidence of dependence.
    if (Math.abs(yes - complement) > tolerance && (yes - no) * (yes - complement) <= 0) {
      forecasts[name] = { pass: 'would invent or reverse an effect', impliedChange };
      continue;
    }
    forecasts[name] = { yes, no: complement, impliedChange };
  }
  return { key: report.key, x, y, yesBounds, forecasts, status: classify(forecasts) };
}

export function score(report, market, x, y) {
  assert(report.key === key(market), 'different resolution terms');
  if ('x' in report) {
    assert(report.x === market.market.x && report.y === market.market.y, 'different headline prices');
  }
  assert(
    [x, y].every((v) => v === 0 || v === 1),
    'only final binary outcomes',
  );
  const branch = x ? 'yes' : 'no';
  const rows = { market: market.market, ...report.forecasts };
  return Object.fromEntries(
    Object.entries(rows)
      .filter(([, f]) => !f.pass)
      .map(([name, f]) => [name, (f[branch] - y) ** 2]),
  );
}

// A review is specific to the ordered pair and exact terms. No review says nothing about independence.
export function coverage(market, records, asOf, maxAgeMs) {
  assert(Number.isFinite(asOf) && Number.isFinite(maxAgeMs) && maxAgeMs > 0);
  const matches = records.filter(
    (r) =>
      r.report.key === key(market) &&
      Object.values(r.calls).every((c) => Date.parse(c.finished) <= asOf),
  );
  matches.sort((a, b) => Date.parse(b.data.cutoff) - Date.parse(a.data.cutoff));
  const latest = matches[0];
  if (!latest) return { status: 'unreviewed' };
  const stale = asOf - Date.parse(latest.data.cutoff) >= maxAgeMs;
  return {
    status: stale ? 'stale' : latest.report.status,
    cutoff: latest.data.cutoff,
    questions: latest.report.questions,
  };
}
