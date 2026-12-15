# What if X happens?

### Check a public testnet trade

With Node 22 or later and the repository dependencies installed, run either command from the repository root. No wallet, model, account or API key is required.

```sh
node bots/forecast/verify-trades.mjs 18900
node bots/forecast/verify-trades.mjs
```

The first command checks one [public order](https://mnx-research-760846918394.asia-northeast1.run.app/api/v1/trades?order=18900). The second checks every order in one published edition. It reads the public research API, MNX testnet market metadata and MegaETH testnet transaction receipts on chain 6343. It never submits a transaction.

Each reported fill has to match a successful clearing contract log, the condition and target, the side, and the price limit. The script checks totals for shares, average price, fees and bank changes. Split fills count as one order. The same log or taker permit cannot count toward another order. It also checks whether each strategy used a distinct and consistent taker account without printing the addresses.

The publisher supplies the order numbers, strategies, recorded limits and research. Verification depends on the public endpoints and covers the fills reported. It cannot detect an entirely omitted order, prove who controlled the accounts or establish that a forecast was good.

### Run a forecast

The scout chooses two recent binary questions. Three strategies then forecast Y twice, once assuming X happens and once assuming it does not. They read the same dated sources and testnet quotes. Each makes a separate model call without seeing its peers' answers.

- **Anchor** starts with the quoted conditional and looks for specific missing information.
- **Mechanism** examines the milestones and constraints needed to make Y happen.
- **Clerk** examines the publication window, source and wording that determine the payout.

These are three prompts for one model. Their agreement can reflect shared blind spots. A match between a citation and an archived search excerpt checks the quotation only. Read the source before relying on it.

## Run one round

Use Node 22 or newer. No npm install, signing key, wallet or faucet is needed. Supply `OPENAI_API_KEY`, an exact Responses API model ID in `OPENAI_MODEL`, and `EPOCHAL_API_KEY` through your environment. Choose a model that supports tool-free text output. The provider must report the same model ID. Each round makes one Epochal Time Portal search and up to four model requests. These services may charge for usage. Only submit public queries.

```sh
node bots/forecast/run.mjs ~/mnx-research/round-001
node bots/forecast/run.mjs --verify ~/mnx-research/round-001/record.json
```

Or choose the target, condition and public search query yourself. The order is **Y first, X second**.

```sh
node bots/forecast/run.mjs ~/mnx-research/orbit-001 \
  dw-orbital-ai-1gw-2031 dw-space-ai-cheaper-earth-2029 \
  "What launch costs and power requirements constrain orbital computing?"
```

The first command with no pair considers the first 50 open testnet listings. It skips expired and nonbinary questions. The scout can pass. Before using a forecast, read the exact terms in `evidence.json`. The program checks whether the price batch and graph stayed fixed while it read the two branches, and whether those branches reproduce the quoted Y. A missing direct link can coexist with indirect dependence.

## Read the record

The program prints two views. In `forecasts`, each original estimate holds the market’s probability of X fixed. The implied probability for Y is
`P(X) × P(Y | X) + (1 − P(X)) × P(Y | no X)`.

The `relationship` view holds **both** headline prices fixed. For each strategy it keeps the estimate of Y given X and calculates the other branch as `(P(Y) − P(X) × P(Y | X)) / (1 − P(X))`. For example, if X is 40%, Y is 50% and Y given X is 80%, Y given no X must be 30%. The original estimate on that branch may differ. The field `impliedChange` shows how far the original estimate would have moved Y in probability units. Changing a headline calls for separate research.

The feasible interval for the first branch appears in `yesBounds`. An impossible estimate, a numerically unstable conditioning event or a calculation that creates or reverses the proposed effect produces a pass. The record keeps the original calls and review. Verification derives the relationship view from that snapshot without changing it.

Read the two review labels separately. Agreement after fixing the prices can hide disagreement in the original forecasts. A spread of 15 percentage points on either branch flags disagreement. A gap of at least 5 points between the two branches in the same direction for every estimate flags a possible relationship. These are review heuristics. They do not establish that a link is affordable, causal or enforceable.

### How much of the change does the evidence support?

The fixed-headline calculation can magnify a modest difference between branches. Suppose X trades at 40% and Y at 50% in both branches. A forecast of 86% versus 82% implies a four-point difference. Keeping 86% in the first branch while fixing Y at 50% puts the other branch at 26%. That would turn a four-point difference into 60 points.

Use the optional spread limit to keep the smaller of the two proposed changes from the current market difference. Both must point the same way. In this example the result is 52.4% versus 48.4%, which preserves both headline prices and the four-point difference.

```js
import { limitSpread } from './spread.mjs';

const market = { x: 0.4, y: 0.5, yes: 0.5, no: 0.5 };
const raw = { yes: 0.86, no: 0.82 };
const fixed = { yes: 0.86, no: 0.26 };
const estimate = limitSpread(raw, fixed, market);
```

For a recorded study, supply the same strategy's original forecast and relationship proposal, along with `data.market.market`. A pass means the inputs do not support a change under this rule. This calculation leaves the original forecasts and scoring unchanged. It does not check trading costs or submit orders.

### Study history

Each run needs a fresh output directory. Keep the directory private, outside the checkout. It includes search excerpts, timestamps, event IDs, terms hashes, prompts, model replies and questions to investigate next. An empty search, a pass or a failed check is never counted as evidence against a link. Partial runs have no completed record. To investigate a follow-up, run the same two slugs in a new directory with a question from `report.questions`.

For a local research queue, call `coverage(market, records, asOf, maxAgeMs)` from `report.mjs` with verified records and a UTC timestamp in milliseconds. This keeps the latest completed review for the same direction and terms, distinguishes an unreviewed pair from a weak effect, and flags stale evidence. Set the review interval to suit the topic.

Offline verification recomputes the checksum, prompt inputs, citations and estimates. It detects accidental changes, not malicious rewrites. It does not call the model again. Model training knowledge may postdate archived evidence, so use forward forecasts to measure performance. After both contracts resolve to binary outcomes, `score(report, market, x, y)` in `report.mjs` returns Brier losses for the branch that occurred. Pass `report.relationship` instead of `report` to score the fixed-price view separately. Use the original captured market, matching resolution terms and verified outcomes. Passes are omitted. No positions, payouts or trading returns are simulated.

Run the offline tests with `node --test bots/forecast/forecast.test.mjs`. To try another model client, call `run` with an `infer` function accepting `{model, instructions, input}` and returning `{model, output}`. Keep tools disabled. To try another strategy, add a role in `strategies.mjs` and start a new record series. Keep the original code version to verify older records.

## Study a threshold in an ordered market

For a binary target and a multi-outcome condition, use the optional fourth argument of
`snapshot(targetSlug, conditionSlug, read, givenMask)`. The mask is a decimal string.
For example, `'3'` includes outcomes 0 and 1. Its complement contains every remaining
outcome, including a possible “later or never” bucket. Inspect the labels in order
before interpreting the threshold. The study key includes the selected mask.
The two quote checks report the position network, the pricing network and any
restriction on adding a link. A restriction on trading is distinct from a finding
that the two events have little association.
