import assert from 'node:assert/strict';
import { hash } from './evidence.mjs';
import { roles, request, validate } from './strategies.mjs';

// The direction and both versions matter: P(Y|X) is a different job from P(X|Y).
export const key = ({ X, Y }) => hash([Y.event_id, Y.terms_hash, X.event_id, X.terms_hash]);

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
  const estimates = Object.values(forecasts).filter((f) => !f.pass);
  const questions = [...new Set(Object.values(forecasts).map((v) => v.next))];
  const report = { key: key(data.market), forecasts, questions, status: 'insufficient evidence' };
  if (estimates.length < 2) return report;
  // Compare the stated 5 and 15 point thresholds without floating-point subtraction noise.
  const gap = (a, b) => Number((a - b).toFixed(12));
  const range = (values) => gap(Math.max(...values), Math.min(...values));
  const byBranch = (branch) => estimates.map((e) => e[branch]);
  const gaps = estimates.map((e) => gap(e.yes, e.no));
  // Triage thresholds only. Never apply this judgment to the exchange graph.
  if (Math.max(range(byBranch('yes')), range(byBranch('no'))) >= 0.15) report.status = 'disagreement';
  else if (gaps.every((g) => Math.abs(g) < 0.05)) report.status = 'reviewed, weak effect';
  else if (gaps.every((g) => g >= 0.05) || gaps.every((g) => g <= -0.05))
    report.status = 'candidate relationship';
  else report.status = 'inconclusive';
  return report;
}

export function score(report, market, x, y) {
  assert(report.key === key(market), 'different resolution terms');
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
