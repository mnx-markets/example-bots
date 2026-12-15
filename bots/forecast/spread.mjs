// Keep a difference in the overall forecast from turning into a much larger
// relationship than the forecaster described. Inputs are from the same snapshot.
export function limitSpread(raw, proposal, market) {
  if (proposal.pass) return { pass: proposal.pass };
  const { x, y, yes, no } = market;
  const valid = (p) => Number.isFinite(p) && p >= 0 && p <= 1;
  if (
    ![x, y, yes, no, raw.yes, raw.no, proposal.yes, proposal.no].every(valid) ||
    x === 0 || x === 1 ||
    Math.abs(x * yes + (1 - x) * no - y) >= 1e-7 ||
    Math.abs(x * proposal.yes + (1 - x) * proposal.no - y) >= 1e-7
  ) throw new Error('Inconsistent conditional probabilities');

  const current = yes - no;
  const stated = raw.yes - raw.no;
  const fixed = proposal.yes - proposal.no;
  const a = stated - current;
  const b = fixed - current;
  if (Math.abs(a) <= 1e-12 || Math.abs(b) <= 1e-12 || a * b <= 0) {
    return { pass: 'The original and fixed-headline forecasts do not support the same change.' };
  }
  if (Math.abs(b) <= Math.abs(a)) return { yes: proposal.yes, no: proposal.no };

  // This is on the segment between the current quote and the proposal.
  const target = { yes: y + (1 - x) * stated, no: y - x * stated };
  if (!valid(target.yes) || !valid(target.no)) return { pass: 'No feasible supported move.' };
  return target;
}
