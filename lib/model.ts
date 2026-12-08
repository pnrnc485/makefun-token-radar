/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const bySlugOrder = (a: { slug: string }, b: { slug: string }): number => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);

/** The median of a non-empty list, else null. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** A whole day count from `listedAt` to `asOf`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Whether a protocol's record carries no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol's record carries a token (the live list's members). */
export function isTokenized(p: SnapshotProtocol): boolean {
  return !isPreToken(p);
}

export const MODEL_VERSION = 'radar-v2';
export const IMPLIED_CAP_USD = 100_000_000_000_000;

const laneLabels = {
  watchlist: 'Ranked · watchlist',
  early: 'Ranked · early',
  offlist: 'Ranked · off-list',
  priced: 'Token trades · priced comp',
  recorded: 'Token recorded · no usable cap',
  bridge: 'Set aside · bridge',
  staking: 'Set aside · liquid staking',
  wrapper: 'Set aside · wrapper',
  exchange: 'Set aside · exchange',
  other: 'Set aside · other',
};
type AccountingLane = keyof typeof laneLabels;
type Lane = 'watchlist' | 'early' | 'offlist';

const reasons = {
  bridge: 'Bridge TVL represents assets held or moved across chains.',
  staking: 'Liquid staking or restaking TVL largely represents the underlying staked assets.',
  wrapper: 'The category or name identifies a wrapped or staked product.',
  exchange: 'The category or name identifies an exchange or exchange-branded product.',
  other: 'The name ends in a version marker, indicating a possible duplicate product.',
};

function exclusion(p: SnapshotProtocol): keyof typeof reasons | null {
  const category = p.category ?? '';
  if (category.includes('Bridge')) return 'bridge';
  if (['Liquid Staking', 'Liquid Restaking', 'Restaked BTC'].includes(category)) return 'staking';
  if (category === 'CEX' || /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)/.test(p.name)) return 'exchange';
  if (/wrapper/i.test(category) || /\b(wrapped|staked|staking)\b/i.test(p.name)) return 'wrapper';
  if (/\s(v\d+(\.\d+)?|\d+\.\d+)$/i.test(p.name)) return 'other';
  return null;
}

function quantile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lower = Math.floor(index);
  return sorted[lower]! + (index - lower) * (sorted[Math.ceil(index)]! - sorted[lower]!);
}

const categoryOf = (p: SnapshotProtocol) => p.category ?? 'Uncategorised';
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const growthOf = (p: SnapshotProtocol) => clamp(p.change_7d ?? 0, -50, 100) / 100;
const categoryShrink = 4;
const dayYear = 365.25;

function seeded(seed: number) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

function shuffle<T>(items: T[], seed: number): T[] {
  const shuffled = [...items];
  const random = seeded(seed);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  return shuffled;
}

function folds<T>(items: T[], seed: number): T[][] {
  const groups: T[][] = Array.from({ length: 5 }, () => []);
  shuffle(items, seed).forEach((item, i) => groups[i % groups.length]!.push(item));
  return groups;
}

interface Observation {
  p: SnapshotProtocol;
  size: number;
  growth: number;
  age: number | null;
  y: number;
  token: number;
  placebo: number;
}
interface Terms { category: boolean; growth: boolean; age: boolean; placebo: boolean }
const sizeOnly: Terms = { category: false, growth: false, age: false, placebo: false };

function medianAge(rows: Observation[]): number {
  return median(rows.flatMap(r => r.age === null ? [] : [r.age])) ?? 0;
}

function dot(a: number[], b: number[]): number {
  return a.reduce((sum, value, i) => sum + value * b[i]!, 0);
}

const modelFeatures = (row: Observation, terms: Terms, age: number) => [
  1, row.size - 8,
  ...(terms.growth ? [row.growth] : []),
  ...(terms.age ? [(row.age ?? age) / dayYear] : []),
  ...(terms.placebo ? [row.placebo] : []),
];

// Solve the least-squares normal equations with pivoting. A constant or redundant feature gets zero weight.
function leastSquares(xs: number[][], ys: number[]): number[] {
  const width = xs[0]!.length;
  const matrix = Array.from({ length: width }, () => Array<number>(width + 1).fill(0));
  for (let k = 0; k < xs.length; k++) {
    const x = xs[k]!;
    for (let i = 0; i < width; i++) {
      for (let j = 0; j < width; j++) matrix[i]![j]! += x[i]! * x[j]!;
      matrix[i]![width]! += x[i]! * ys[k]!;
    }
  }
  const pivots: number[] = [];
  for (let col = 0; col < width; col++) {
    const row = pivots.length;
    let best = row;
    for (let i = row + 1; i < width; i++) {
      if (Math.abs(matrix[i]![col]!) > Math.abs(matrix[best]![col]!)) best = i;
    }
    if (Math.abs(matrix[best]![col]!) < 1e-9) continue;
    [matrix[row], matrix[best]] = [matrix[best]!, matrix[row]!];
    const pivot = matrix[row]![col]!;
    matrix[row] = matrix[row]!.map(v => v / pivot);
    for (let i = 0; i < width; i++) {
      if (i === row) continue;
      const factor = matrix[i]![col]!;
      matrix[i] = matrix[i]!.map((v, j) => v - factor * matrix[row]![j]!);
    }
    pivots.push(col);
  }
  const result = Array<number>(width).fill(0);
  pivots.forEach((col, i) => { result[col] = matrix[i]![width]!; });
  return result;
}

function fitValue(rows: Observation[], terms: Terms) {
  const age = medianAge(rows);
  const xs = rows.map(row => modelFeatures(row, terms, age));
  const coefficients = leastSquares(xs, rows.map(r => r.y));
  const groups = new Map<string, { count: number; sum: number }>();
  rows.forEach((r, i) => {
    const category = categoryOf(r.p);
    const group = groups.get(category) ?? { count: 0, sum: 0 };
    group.count++;
    group.sum += r.y - dot(xs[i]!, coefficients);
    groups.set(category, group);
  });
  const factors = (r: Observation) => {
    const group = groups.get(categoryOf(r.p));
    const category = terms.category && group ? group.sum / (group.count + categoryShrink) : 0;
    const growth = terms.growth ? coefficients[2]! * r.growth : 0;
    const years = (r.age ?? age) / dayYear;
    const ageEffect = terms.age ? coefficients[terms.growth ? 3 : 2]! * years : 0;
    return {
      intercept: coefficients[0]! - 8 * coefficients[1]!,
      size: coefficients[1]! * r.size,
      category, growth, age: ageEffect,
      age_days_used: r.age ?? age, growth_used_pct: r.growth * 100, peer_count: group?.count ?? 0,
    };
  };
  return {
    factors, coefficients,
    predict(r: Observation) {
      const f = factors(r);
      return f.intercept + f.size + f.category + f.growth + f.age +
        (terms.placebo ? coefficients.at(-1)! * r.placebo : 0);
    },
  };
}

const baselineMultiple = (rows: Observation[]) => median(rows.map(r => r.p.mcap_usd! / r.p.tvl_usd))!;
const miss = (residuals: number[]) => 10 ** median(residuals.map(Math.abs))!;

function looValue(rows: Observation[], terms?: Terms): number[] {
  return rows.map((r, i) => {
    const train = rows.filter((_, j) => i !== j);
    const predicted = terms ? fitValue(train, terms).predict(r) : r.size + Math.log10(baselineMultiple(train));
    return r.y - predicted;
  });
}

function selectValue(rows: Observation[]) {
  let terms = sizeOnly;
  let residuals = looValue(rows, terms);
  let incumbent = miss(residuals);
  const ladder = [
    { label: 'Flat median multiple', miss: miss(looValue(rows)), status: 'Baseline' },
    { label: 'Size curve', miss: incumbent, status: 'Core' },
  ];
  const checks = [
    ['category', '+ Shrunk category'], ['growth', '+ 7-day growth'], ['age', '+ Listing age'], ['placebo', '+ Shuffled growth'],
  ] as const;
  for (const [key, label] of checks) {
    const candidate = { ...terms, [key]: true };
    const errors = looValue(rows, candidate);
    const score = miss(errors);
    const keep = key !== 'placebo' && score < incumbent;
    ladder.push({ label, miss: score, status: key === 'placebo' ? 'Placebo · rejected' : keep ? 'Kept' : 'Dropped' });
    if (keep) {
      terms = candidate;
      residuals = errors;
      incumbent = score;
    }
  }
  return { terms, residuals, ladder, miss: incumbent };
}

const rangeLevels = [{ stated: 0.5, low: 0.25, high: 0.75 }, { stated: 0.8, low: 0.1, high: 0.9 }];
const offsets = (errors: number[], low: number, high: number) => [quantile(errors, low), quantile(errors, high)];

function valueEvidence(comps: Observation[], selected: ReturnType<typeof selectValue>) {
  const groups = folds(comps, 949);
  const held = groups.flatMap(test => {
    const train = comps.filter(r => !test.includes(r));
    const inner = selectValue(train);
    const fit = fitValue(train, inner.terms);
    const bands = rangeLevels.map(level => offsets(inner.residuals, level.low, level.high));
    return test.map(r => {
      const error = r.y - fit.predict(r);
      return { error, covered: bands.map(([lo, hi]) => error >= lo! && error <= hi!) };
    });
  });
  const ranges = rangeLevels.map((level, i) => ({
    ...level,
    offsets: offsets(selected.residuals, level.low, level.high),
    hits: held.filter(result => result.covered[i]).length,
    measured: held.filter(result => result.covered[i]).length / held.length,
    n: held.length,
  }));

  const dated = comps.filter(r => r.age !== null).sort((a, b) => a.p.listed_at!.localeCompare(b.p.listed_at!));
  const splitDate = dated[Math.floor(dated.length / 2)]?.p.listed_at;
  const older = dated.filter(r => r.p.listed_at! < splitDate!);
  const newer = dated.filter(r => r.p.listed_at! >= splitDate!);
  let walk = null;
  if (older.length >= 10 && newer.length >= 10) {
    const trainingSelection = selectValue(older);
    const fit = fitValue(older, trainingSelection.terms);
    const flat = Math.log10(baselineMultiple(older));
    const finalFit = fitValue(older, selected.terms);
    walk = {
      split_date: splitDate, train: older.length, test: newer.length, terms: trainingSelection.terms,
      model: miss(newer.map(r => r.y - fit.predict(r))),
      final_terms: miss(newer.map(r => r.y - finalFit.predict(r))),
      baseline: miss(newer.map(r => r.y - (r.size + flat))),
    };
  }
  return { ranges, walk, nested_miss: miss(held.map(r => r.error)) };
}

const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));

function fitOdds(rows: Observation[]) {
  const age = medianAge(rows);
  const categories = [...new Set(rows.map(r => categoryOf(r.p)))].sort();
  const categoryIndex = new Map(categories.map((c, i) => [c, i + 4]));
  const features = (r: Observation) => [1, r.size - 8, r.growth, (r.age ?? age) / dayYear - 2];
  const design = rows.map(r => ({ x: features(r), category: categoryIndex.get(categoryOf(r.p))!, y: r.token }));
  const beta = Array<number>(4 + categories.length).fill(0);
  for (let step = 0; step < 750; step++) {
    const gradient = beta.map((v, i) => i === 0 ? 0 : 0.015 * rows.length * v);
    for (const { x, category, y } of design) {
      const error = sigmoid(dot(x, beta.slice(0, 4)) + beta[category]!) - y;
      x.forEach((value, i) => { gradient[i]! += value * error; });
      gradient[category]! += error;
    }
    gradient.forEach((value, i) => { beta[i]! -= 0.25 * value / rows.length; });
  }
  return (r: Observation) => {
    const x = features(r);
    const category = categoryIndex.get(categoryOf(r.p));
    const factors = {
      intercept: beta[0]!, size: x[1]! * beta[1]!, growth: x[2]! * beta[2]!, age: x[3]! * beta[3]!,
      category: category === undefined ? 0 : beta[category]!,
      age_days_used: r.age ?? age, growth_used_pct: r.growth * 100,
    };
    const logit = factors.intercept + factors.size + factors.growth + factors.age + factors.category;
    return { probability: sigmoid(logit), logit, ...factors };
  };
}

function oddsEvidence(rows: Observation[]) {
  const positive = folds(rows.filter(r => r.token), 219);
  const negative = folds(rows.filter(r => !r.token), 504);
  let brier = 0;
  let baseBrier = 0;
  let wins = 0;
  let pairs = 0;
  const sumSquared = (samples: { y: number; p: number }[]) => samples.reduce((sum, r) => sum + (r.y - r.p) ** 2, 0);
  for (let i = 0; i < positive.length; i++) {
    const test = [...positive[i]!, ...negative[i]!];
    const train = rows.filter(r => !test.includes(r));
    const model = fitOdds(train);
    const base = train.filter(r => r.token).length / train.length;
    const predictions = test.map(r => ({ y: r.token, p: model(r).probability }));
    brier += sumSquared(predictions);
    baseBrier += sumSquared(test.map(r => ({ y: r.token, p: base })));
    for (const p of predictions.filter(r => r.y)) {
      for (const n of predictions.filter(r => !r.y)) {
        wins += p.p === n.p ? 0.5 : Number(p.p > n.p);
        pairs++;
      }
    }
  }
  return {
    n: rows.length, base_rate: rows.filter(r => r.token).length / rows.length,
    models: [
      { label: 'Training-fold base rate', brier: baseBrier / rows.length, auc: 0.5 },
      { label: 'Regularized logistic', brier: brier / rows.length, auc: wins / pairs },
    ],
  };
}
/** Whole dollars with thousands separators. */
function usd(n: number): string {
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

/** Typical gas for one transaction on a chain, in dollars: mainnet Ethereum and Bitcoin cost real money. */
function gasPerTx(chain: string): number {
  if (chain === 'Ethereum') return 3;
  if (chain === 'Bitcoin') return 2;
  return 0.2;
}

/** How many days to hold, from how long the protocol has gone without a token. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 120) return 90;
  if (age < 365) return 60;
  if (age < 730) return 45;
  return 30;
}

type Family = 'dex' | 'lending' | 'cdp' | 'perp' | 'basis' | 'vault' | 'curator' | 'rwa' | 'bridge' | 'staking' | 'prediction' | 'chain' | 'insurance' | 'other';

/** The playbook a category reads from. */
export function familyOf(category: string | null): Family {
  const c = (category ?? '').toLowerCase();
  if (c === 'dexs' || c.includes('dex') || c === 'liquidity manager') return 'dex';
  if (c.includes('prediction')) return 'prediction';
  if (c.includes('derivative') || c.includes('perp') || c.includes('options')) return 'perp';
  if (c.includes('basis') || c === 'cedefi') return 'basis';
  if (c.includes('cdp') || c.includes('stablecoin') || c.includes('dual-token')) return 'cdp';
  if (c.includes('lending') || c.includes('collateral market')) return 'lending';
  if (c.includes('curator') || c.includes('capital allocator')) return 'curator';
  if (c.includes('yield') || c.includes('farm') || c.includes('index') || c.includes('governance incentives')) return 'vault';
  if (c.includes('rwa') || c.includes('otc')) return 'rwa';
  if (c.includes('bridge')) return 'bridge';
  if (c.includes('staking') || c.includes('restak') || c.includes('btc')) return 'staking';
  if (c === 'chain' || c === 'payments' || c === 'privacy' || c.includes('card')) return 'chain';
  if (c.includes('insurance')) return 'insurance';
  return 'other';
}


interface FarmRecipe {
  asset: string;
  entry: string;
  weekly: string;
  risk: string;
  exit: string;
}

const recipes: Record<Family, FarmRecipe> = {
  dex: { asset: 'the two assets in a liquid pool', entry: 'Add liquidity to a deep pool. Use a wide range for concentrated liquidity.', weekly: 'Check the range and fees, then make one small swap through the pool.', risk: 'Review slippage, price divergence and whether fees cover impermanent loss.', exit: 'Remove liquidity and reconcile both assets.' },
  lending: { asset: 'an accepted stablecoin', entry: 'Supply to a liquid stablecoin market and save the receipt.', weekly: 'Check utilisation and execute a small withdraw-and-resupply if liquidity permits.', risk: 'Review bad debt, utilisation and the available withdrawal liquidity.', exit: 'Redeem the supply and reconcile interest separately.' },
  cdp: { asset: 'supported collateral', entry: 'Mint only if the collateral ratio can stay above 250%. Save the debt and liquidation price.', weekly: 'Check the peg and collateral ratio. Repay a small portion if borrowing is supported.', risk: 'Set a collateral alert and unwind if the stablecoin breaks its peg or the ratio falls below 200%.', exit: 'Repay the minted balance, then withdraw collateral.' },
  perp: { asset: 'accepted margin or vault assets', entry: 'Use the liquidity vault if it exists. Otherwise place a small trade at no more than 1× and close it the same session.', weekly: 'Check vault exposure or repeat a small same-session trade and log actual fees.', risk: 'Review funding, spreads and liquidation rules before any further activity.', exit: 'Close open exposure and withdraw the full margin or redeem vault shares.' },
  basis: { asset: 'the basis vault deposit asset', entry: 'Deposit into the documented basis product after checking its hedge and redemption queue.', weekly: 'Check funding and verify the hedge and receipt balance on the strategy page.', risk: 'Queue redemption if yield stays negative or the product reports a hedge shortfall.', exit: 'Submit redemption with enough lead time for settlement.' },
  vault: { asset: 'the vault deposit asset', entry: 'Deposit in the core vault after checking its strategy and withdrawal terms.', weekly: 'Check share price and log accrued yield and any posted points.', risk: 'Review strategy changes, underlying exposures and withdrawal liquidity.', exit: 'Redeem shares and record any exit fee or pending withdrawal.' },
  curator: { asset: 'the curated vault deposit asset', entry: 'Supply to a curated vault after inspecting allocations and market caps.', weekly: 'Review allocations, utilisation and any reported bad debt. Record the share balance.', risk: 'Check whether any allocations are illiquid and verify the withdrawal queue.', exit: 'Redeem vault shares while underlying markets can meet withdrawals.' },
  rwa: { asset: 'the stated subscription asset', entry: 'Subscribe after verifying eligibility, the minimum and settlement terms. Stop if the ticket is too small.', weekly: 'Check issuer notices, NAV and the official redemption calendar.', risk: 'Confirm transfer restrictions, eligibility and settlement delays before requesting redemption.', exit: 'Submit redemption by the issuer cutoff and record the settlement date.' },
  bridge: { asset: 'a supported route asset', entry: 'Test the official route with a small amount before transferring the balance.', weekly: 'Check route liquidity and confirm the transfer and receipt hashes.', risk: 'Confirm the destination withdrawal route, its fees and its settlement delay.', exit: 'Return the balance through the verified route and check receipt.' },
  staking: { asset: 'the eligible staking asset', entry: 'Stake through the documented contract and save the receipt and unbonding terms.', weekly: 'Check the receipt price against redeemable value and record rewards.', risk: 'Review slashing and peg exposure, then request unbonding early enough for exit.', exit: 'Redeem the receipt or record the remaining unbonding window.' },
  prediction: { asset: 'the supported quote asset', entry: 'Where eligible, use a small limit order in a liquid market that settles before exit.', weekly: 'Check settlement dates and record order fills or activity on one small market.', risk: 'Review market resolution rules and limit open exposure to 10% of the balance.', exit: 'Close open exposure or redeem settled shares before withdrawing.' },
  chain: { asset: 'the native gas asset and a supported stablecoin', entry: 'Use the documented wallet or bridge, then make one small native swap or transfer.', weekly: 'Make one low-value native transaction and record the fee and hash.', risk: 'Check the return route and reserve enough native gas to exit.', exit: 'Return unused capital through the verified withdrawal route.' },
  insurance: { asset: 'the documented pool asset', entry: 'Review policy exclusions, then supply to the underwriting pool if redemptions fit the horizon.', weekly: 'Check claims and capital utilisation, and record the pool share balance.', risk: 'Review outstanding claims and any capital lock before submitting withdrawal.', exit: 'Redeem underwriting shares when permitted and reconcile any claims exposure.' },
  other: { asset: 'the asset accepted by the documented core product', entry: 'Run one small supported core interaction and retain its receipt.', weekly: 'Check the position and repeat one documented low-cost interaction if useful.', risk: 'Review fees, new contract approvals and the withdrawal path before continuing.', exit: 'Reverse the core interaction or redeem the receipt using the verified interface.' },
};

const farmAssumptions = {
  drop_share: 0.075, eligible_tvl_share: 0.05, bill_annual: 0.04, farm_min_net_hour: 15,
  position_tiers: [
    { min_tvl_usd: 1_000_000_000, position_usd: 10_000 },
    { min_tvl_usd: 200_000_000, position_usd: 1_500 },
    { min_tvl_usd: 50_000_000, position_usd: 400 },
    { min_tvl_usd: 15_000_000, position_usd: 100 },
  ],
  min_position_usd: 50,
};

const cents = (value: number) => Math.round(value * 100) / 100;
function farmPlan(p: SnapshotProtocol, age: number | null, implied: number) {
  const chain = p.chains[0] ?? 'the documented supported chain';
  const family = familyOf(p.category);
  const recipe = recipes[family];
  const capital = farmAssumptions.position_tiers.find(tier => p.tvl_usd >= tier.min_tvl_usd)?.position_usd
    ?? farmAssumptions.min_position_usd;
  const horizon = holdDaysFor(age);
  const weeks = Math.floor((horizon - 1) / 7);
  const gas = gasPerTx(chain);
  const weeklyTx = ['dex', 'lending', 'cdp', 'perp', 'prediction', 'chain', 'other'].includes(family);
  const tradeFee = ['dex', 'perp', 'prediction'].includes(family) ? 0.5 : 0;
  const days = [0, 0, 0, 0, 7, 7, Math.floor(horizon / 2), horizon, horizon];
  const schedule = days.map((day, i) => ({
    when: i === 4 || i === 5 ? `Every 7 days × ${weeks}` : `Day ${day}`,
    action: [
      `Create a dedicated wallet, save its recovery details offline and add ${chain}.`,
      `Verify ${p.name}'s interface and contracts from its documentation. Check eligibility, any parent token, minimums, local restrictions and exit delays before funding.`,
      `Fund ${usd(capital)} in ${recipe.asset} on ${chain}, plus the fee budget. Keep unneeded funds in the wallet.`,
      `Use ${p.name} on ${chain}. ${recipe.entry}`,
      recipe.weekly,
      'Record balances, transaction hashes, actual fees and any points on the official rewards page. Keep the same wallet.',
      recipe.risk,
      recipe.exit,
      'Log the cash returned and any unsettled balances. Track official claim announcements and validate the contract before signing.',
    ][i]!,
    fee_usd: cents([0, 0, gas + 1, 2 * gas + tradeFee, weeks * (weeklyTx ? 2 * gas + tradeFee : 0), 0, 0, 2 * gas + tradeFee, 0][i]!),
    minutes: [10, 20, 15, 20, weeks * (weeklyTx ? 10 : 5), weeks * 5, 10, 15, 10][i]!,
  }));
  const fees = cents(schedule.reduce((sum, step) => sum + step.fee_usd, 0));
  const hours = schedule.reduce((sum, step) => sum + step.minutes, 0) / 60;
  const { drop_share, eligible_tvl_share, bill_annual, farm_min_net_hour } = farmAssumptions;
  const walletShare = Math.min(1, capital / (eligible_tvl_share * p.tvl_usd));
  const drop = cents(implied * drop_share * walletShare);
  const bill = cents(capital * bill_annual * horizon / 365);
  const netFees = cents(drop - fees);
  const net = cents(netFees - bill);
  const netHour = cents(net / hours);
  const verdict = net <= 0 ? 'Skip' : netHour >= farm_min_net_hour ? 'Farm' : 'Marginal';
  return {
    schedule, horizon_days: horizon, position_usd: capital, wallet_share: walletShare, fees_usd: fees, hours,
    expected_drop_usd: drop, bill_usd: bill, net_fees_usd: netFees, net_vs_bill_usd: net, net_per_hour_usd: netHour, verdict,
  };
}

function dollar(value: number): number {
  return Math.round(clamp(value, 1, IMPLIED_CAP_USD - 1));
}

export type BoardRow = SnapshotProtocol & {
  rank: number;
  token_status: 'pre-token';
  lane: Lane;
  on_watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  value_if_launches_usd: number;
  launch_odds: number;
  ranges: { stated: number; launch_usd: number[]; implied_usd: number[] }[];
  model: ReturnType<ReturnType<typeof fitValue>['factors']>;
  odds: ReturnType<ReturnType<typeof fitOdds>>;
  farm: ReturnType<typeof farmPlan>;
  farm_steps: string[];
};

export function boardCheck(rows: BoardRow[], watchlist: string[]) {
  const slugs = new Set(rows.filter(r => r.on_watchlist).map(r => r.slug));
  let hash = 2166136261;
  const payload = JSON.stringify(rows);
  for (let i = 0; i < payload.length; i++) hash = Math.imul(hash ^ payload.charCodeAt(i), 16777619);
  return {
    rows: rows.length,
    tvl_usd: rows.reduce((sum, r) => sum + r.tvl_usd, 0),
    implied_usd: rows.reduce((sum, r) => sum + r.implied_value_usd, 0),
    watchlist_covered: watchlist.filter(slug => slugs.has(slug)).length,
    checksum: (hash >>> 0).toString(16).padStart(8, '0'),
  };
}

export function buildRadar(snapshot: Snapshot) {
  const watch = new Set(snapshot.watchlist);
  const classified = snapshot.protocols.map(p => {
    const excluded = exclusion(p);
    let lane: AccountingLane;
    if (watch.has(p.slug) && isPreToken(p)) lane = 'watchlist';
    else if (excluded) lane = excluded;
    else if (isTokenized(p)) lane = (p.mcap_usd ?? 0) > 0 ? 'priced' : 'recorded';
    else lane = p.tvl_usd < snapshot.floor_usd ? 'early' : 'offlist';
    return { p, lane, excluded };
  });
  const observations = classified.map(({ p }) => ({
    p, size: Math.log10(p.tvl_usd), growth: growthOf(p), age: ageDays(snapshot.as_of, p.listed_at),
    token: Number(isTokenized(p)), y: p.mcap_usd && p.mcap_usd > 0 ? Math.log10(p.mcap_usd) : 0,
    placebo: 0,
  }));
  const peers = observations.filter((_, i) => classified[i]!.lane === 'priced');
  if (peers.length < 10) throw new SnapshotError('Need at least ten priced comparables.');
  const shuffledGrowth = shuffle(peers.map(r => r.growth), 91);
  peers.forEach((r, i) => { r.placebo = shuffledGrowth[i]!; });
  const eligible = observations.filter((_, i) => !classified[i]!.excluded || classified[i]!.lane === 'watchlist');
  const selected = selectValue(peers);
  const value = fitValue(peers, selected.terms);
  const evidence = valueEvidence(peers, selected);
  const oddsModel = fitOdds(eligible);
  const oddsValidation = oddsEvidence(eligible);
  const board: BoardRow[] = observations.flatMap((r, i) => {
    const { lane } = classified[i]!;
    if (lane !== 'watchlist' && lane !== 'early' && lane !== 'offlist') return [];
    const odds = oddsModel(r);
    const logValue = value.predict(r);
    const conditional = dollar(10 ** logValue);
    const implied = dollar(odds.probability * conditional);
    const farm = farmPlan(r.p, r.age, implied);
    return [{
      ...r.p, rank: 0, token_status: 'pre-token', lane, on_watchlist: lane === 'watchlist',
      age_days: r.age, implied_value_usd: implied, value_if_launches_usd: conditional, launch_odds: odds.probability,
      ranges: evidence.ranges.map(band => {
        const launch = band.offsets.map(offset => dollar(10 ** (logValue + offset)));
        return { stated: band.stated, launch_usd: launch, implied_usd: launch.map(v => dollar(v * odds.probability)) };
      }),
      model: value.factors(r), odds, farm,
      farm_steps: farm.schedule.map(step => `${step.when} · ${step.action} Fees: $${step.fee_usd.toFixed(2)}. Active time: ${step.minutes} min total.`),
    }];
  }).sort((a, b) => b.implied_value_usd - a.implied_value_usd || bySlugOrder(a, b));
  board.forEach((r, i) => { r.rank = i + 1; });

  const accounting = Object.entries(laneLabels).map(([key, label]) => ({
    key, label, count: classified.filter(r => r.lane === key).length,
  }));
  const setAside = classified.filter(r => r.excluded !== null && r.lane !== 'watchlist')
    .sort((a, b) => b.p.tvl_usd - a.p.tvl_usd || bySlugOrder(a.p, b.p))
    .slice(0, 6).map(({ p, lane, excluded }) => ({
      name: p.name, tvl_usd: p.tvl_usd, lane, reason: reasons[excluded!],
    }));
  const live = classified.filter(r => r.lane === 'priced' || r.lane === 'recorded')
    .sort((a, b) => (b.p.mcap_usd ?? 0) - (a.p.mcap_usd ?? 0) || bySlugOrder(a.p, b.p))
    .map(({ p, lane }) => ({ ...p, lane }));

  const walk = evidence.walk;
  const methodology_parts = [
    `Model ${MODEL_VERSION}. Implied value is modeled token-record odds times the estimated market cap if a token trades. Rank descends by that whole-dollar value, with slug order breaking ties and a $1 floor and an upper bound of $${IMPLIED_CAP_USD - 1}. Conditional value is rounded and bounded before weighting. All inputs are from the frozen DefiLlama snapshot as of ${snapshot.as_of}.`,
    `The ${peers.length} comparable protocols have positive caps and pass the same structural exclusions used by the radar. The least-squares size slope is ${value.coefficients[1]!.toFixed(4)} on log10(TVL). Candidate growth is the 7-day percent clipped to −50%…+100%, divided by 100, with missing growth set to zero. Age is years since listing with the training median used for missing dates. Candidate category effects are mean log residuals weighted by n/(n+${categoryShrink}), with zero for unseen categories. The same age proxy on traded peers measures time tracked because the snapshot has no token launch dates.`,
    `Leave-one-out median multiplicative miss is 10 raised to the median absolute log10 error. Each candidate augments the last retained model and must strictly improve the miss. Shuffled growth is a deterministic negative control and cannot enter production. ${selected.ladder.map(r => `${r.label} ${r.miss.toFixed(3)}× (${r.status})`).join(', ')}. Selected miss ${selected.miss.toFixed(3)}×. The ladder selects terms on these same held-out predictions. Repeating selection inside five outer folds gives a separate median miss of ${evidence.nested_miss.toFixed(3)}×.`,
    walk ? `Listing-date split at ${walk.split_date}: ${walk.train} older peers and ${walk.test} newer peers. Older-only term selection and fitting yield ${walk.model.toFixed(3)}× vs ${walk.baseline.toFixed(3)}× for the older-only flat baseline. Refitting the globally selected terms on older peers yields ${walk.final_terms.toFixed(3)}×, with term choice informed by all peers. Prices and features in both cohorts come from the same snapshot date.` : 'Too few dated peers for a listing-date split.',
    `Conditional P25–P75 and P10–P90 bands apply signed leave-one-out log error quantiles to each fit. Five held-out folds each repeat selection and estimate band offsets on their own training peers. Measured coverage: ${evidence.ranges.map(b => `${(b.stated * 100).toFixed(0)}% stated, ${(b.measured * 100).toFixed(1)}% measured (${b.hits}/${b.n})`).join('; ')}. Implied bands hold odds fixed and therefore capture conditional valuation error only.`,
    `Launch odds model the peer rate of a token record (any cap, ticker or CoinGecko ID) among ${eligible.length} eligible records. Logistic regression (750 full-batch updates, learning rate 0.25 and L2 penalty 0.015 on all non-intercept weights) uses log10(TVL) centered at 8, clipped growth as a fraction, listing age in years centered at 2, and category indicators. Training folds impute missing age with their own median and unseen categories have no effect. Five stratified held-out folds compare against their own training base rates, with AUC based on within-fold positive/negative pairs. Base rate ${(oddsValidation.base_rate * 100).toFixed(1)}%. ${oddsValidation.models.map(r => `${r.label}: Brier ${r.brier.toFixed(4)}, AUC ${r.auc.toFixed(4)}`).join('; ')}. These are cross-sectional peer record rates, with no forecast horizon or promise of issuance.`,
    'Every protocol is assigned one lane. Watchlist protection precedes structural exclusions. Bridges, liquid staking and restaking, wrapper and exchange categories or name patterns, and versioned names are then set aside, even when priced. Other token records appear separately from the pre-token ranks. Eligible off-watchlist rows below the watchlist floor are early and those at or above it are off-list.',
    `Farm position size uses the highest TVL threshold the protocol meets (${farmAssumptions.position_tiers.map(tier => `${usd(tier.min_tvl_usd)} TVL for a ${usd(tier.position_usd)} position`).join(', ')}). Below all thresholds the position is ${usd(farmAssumptions.min_position_usd)}. The cap is ${usd(farmAssumptions.position_tiers[0]!.position_usd)} per plan.`,
    `Farm economics are a scenario: ${farmAssumptions.drop_share * 100}% of implied token value is allocated pro rata, assuming eligible capital equals ${farmAssumptions.eligible_tvl_share * 100}% of TVL and wallet weight equals position divided by that pool, capped at 100%. The displayed horizon covers activity and bill carry, while eligibility and payout timing remain unknown. Fees budget $3 per transaction on Ethereum, $2 on Bitcoin and $0.20 elsewhere, plus $1 for funding and $0.50 per active phase for DEX, derivatives or prediction-market execution. Weekly phase fees and minutes are totals across all sessions. Net vs bills subtracts fees and simple interest at a hypothetical ${farmAssumptions.bill_annual * 100}% annual T-bill rate over the plan. Net/hour divides that result by active hours. Farm requires at least $${farmAssumptions.farm_min_net_hour}/hour, Marginal is positive below that, and Skip is non-positive. The scenario excludes position P&L, protocol yield, taxes and unplanned costs.`,
  ];
  const radar = {
    as_of: snapshot.as_of, source: 'DefiLlama frozen protocol snapshot', floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION, methodology: methodology_parts.join(' '), methodology_parts,
    snapshot_size: snapshot.protocols.length, watchlist: snapshot.watchlist, worth_farming: board.filter(r => r.farm.verdict === 'Farm').length,
    accounting, lane_manifest: classified.map(({ p, lane }) => ({ slug: p.slug, lane })),
    set_aside: setAside, lane_labels: laneLabels, live, rows: board,
    value: { peers: peers.length, miss: selected.miss, ladder: selected.ladder, terms: selected.terms, coefficients: value.coefficients, ...evidence },
    odds: oddsValidation, farm_assumptions: farmAssumptions,
  };
  return { board, radar };
}

type RadarData = ReturnType<typeof buildRadar>['radar'] & { board_check: ReturnType<typeof boardCheck> };
/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i): SnapshotProtocol => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board is not one the gate will take, or null: size, coverage, ranks, order, values and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 180 || board.length > 220) return `the board holds ${board.length} rows, outside 180..220`;
  const slugs = new Set(board.map((r) => r.slug));
  if (slugs.size !== board.length) return 'a slug appears twice';
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 8 || steps.length > 10) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.trim().length < 20 || s.trim().length > 600) return `${r.slug} has a farm step of ${s.trim().length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > IMPLIED_CAP_USD) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
