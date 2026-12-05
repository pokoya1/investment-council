/* Investment Council R2 — portfolio_engine.js
   Long-term annual simulation extracted from the asset simulator.
   Source: simulator-deploy/index.html, SHA-256 0249a42a012c3eea8c3bf7b1819c4f7be5cd43f60381974a141ec1e4130602b4
   (public build commit ca009f8ec48b9747c37df9c6b89f818c994f8c08), functions:
   simulatePath (L702), percentile (L617), randn (L609, transform only).
   R2 modifications (marked inline):
   1. Randomness is injected: a seeded PRNG (mulberry32) + Marsaglia polar transform
      generates a trials x years standard-normal matrix Z up front. Paths consume
      Z[trial][yearIndex], so early ruin or strategy order can never shift the stream.
      Global Math.random is never touched.
   2. The aggregation that lived inside the DOM-bound run() is reimplemented here
      as pure functions returning structured data.
   3. Savings growth is a parameter (legacy default 1%/yr, recorded as an assumption;
      a non-default value changes model_version, see MODEL_VERSION_PARAM).
   4. JPY is the external unit; the single JPY->man-yen conversion lives in
      toLegacyInputs() and nowhere else.
   Legacy semantics preserved: annual steps, arithmetic normal returns, transfer of
   salary surplus to investment (NOT external new money), pension nominal-fixed,
   expenses inflation-indexed, return applied before cashflows, cross-bucket
   offsetting, ruin = total <= 0 after a year's processing (then fixed at 0),
   nominal, pre-tax, no fees. Legacy experiment features (earlyMode/extraExp) are
   NOT part of this contract and are rejected as unsupported. */
import { STATUS, makeResponse, fail, err, isFiniteNumber } from "./contracts.js";

export const PORTFOLIO_ENGINE_ID = "asset-sim-core (simulatePath + R2 aggregation)";
export const PORTFOLIO_ENGINE_VERSION = "asset-sim-v1 (SW cache name; no in-code version string)";
export const PORTFOLIO_MODEL_ID = "legacy-annual-compat";
export const MODEL_VERSION = "r2-annual-legacy-1.0";
export const MODEL_VERSION_PARAM = "r2-annual-legacy-1.0+savparam";
export const RNG_ID = "mulberry32/1+marsaglia-polar/1";
export const MAX_TRIALS = 100000;

/* --- seeded PRNG: mulberry32 --- */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* Marsaglia polar transform (same family as legacy randn, driven by the seeded PRNG). */
export function makeNormalGenerator(seed) {
  const rand = mulberry32(seed);
  let spare = null;
  return function nextNormal() {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0, v = 0, s = 0;
    do { u = rand() * 2 - 1; v = rand() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
    const m = Math.sqrt(-2 * Math.log(s) / s);
    spare = v * m;
    return u * m;
  };
}

/* Generate the shared standard-normal matrix. Deterministic in (seed, trials, years). */
export function generateZMatrix(seed, trials, years) {
  const next = makeNormalGenerator(seed);
  const Z = new Array(trials);
  for (let i = 0; i < trials; i++) {
    const row = new Array(years);
    for (let t = 0; t < years; t++) row[t] = next();
    Z[i] = row;
  }
  return Z;
}

/* Legacy percentile (verbatim from source L617). */
export function percentile(sorted, p) { if (!sorted.length) return 0; var i = (sorted.length - 1) * p; var lo = Math.floor(i), hi = Math.ceil(i); if (lo === hi) return sorted[lo]; return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); }

/* Legacy simulatePath adapted ONLY to take an injected z row (or null for the
   deterministic path) and a savings rate. All other semantics are byte-identical
   in structure to the source. o is in legacy units (man-yen, decimal rates). */
export function simulatePathZ(o, zRow) {
  const years = o.endAge - o.curAge;
  let inv = o.invest, sav = o.save;
  const rows = []; let ruinAge = null; let belowMinus100 = 0;
  const savMult = 1 + (o.savRate ?? 0.01);
  for (let t = 0; t <= years; t++) {
    const age = o.curAge + t;
    rows.push({ age, inv, sav, total: inv + sav, exp: 0, sal: 0, pen: 0 });
    if (t === years) break;
    const r = zRow ? (o.ret + o.risk * zRow[t]) : o.ret;
    if (zRow && r < -1) belowMinus100++;
    inv = inv * (1 + r);
    sav = sav * savMult;
    const inflF = Math.pow(1 + o.infl, t);
    const isWorking = age < o.retAge;
    const monthlyExp = isWorking ? o.expW : o.expR;
    const exp = monthlyExp * 12 * inflF;
    const sal = isWorking ? o.salary * 12 : 0;
    const pen = age >= o.penAge ? o.pension : 0;
    const net = sal + pen - exp;
    if (isWorking) { inv += o.contrib * 12; sav += net - o.contrib * 12; }
    else { sav += net; }
    if (sav < 0) { inv += sav; sav = 0; }
    if (inv < 0) { sav += inv; inv = 0; }
    rows[rows.length - 1].exp = exp; rows[rows.length - 1].sal = sal; rows[rows.length - 1].pen = pen;
    if (inv + sav <= 0 && ruinAge === null) { ruinAge = age + 1; inv = 0; sav = 0; }
    if (ruinAge !== null) { inv = 0; sav = 0; }
  }
  return { rows, final: inv + sav, ruinAge, belowMinus100 };
}

const REQUIRED = ["current_age", "retirement_age", "pension_start_age", "end_age",
  "initial_investment_jpy", "initial_savings_jpy", "salary_jpy_per_month", "pension_jpy_per_year",
  "working_expense_jpy_per_month", "retired_expense_jpy_per_month", "transfer_to_investment_jpy_per_month",
  "return_pct_per_year", "volatility_pct_per_year", "inflation_pct_per_year"];
const UNSUPPORTED_KEYS = ["tax_pct_per_year", "fee_pct_per_year", "expense_ratio_pct", "allocation", "correlations", "rebalancing", "external_contribution_jpy_per_month", "liabilities", "early_mode", "extra_expense_jpy_per_year", "margin_positions"];

/* The ONLY JPY<->man-yen and %<->decimal conversion site. */
function toLegacyInputs(req) {
  return {
    curAge: req.current_age, retAge: req.retirement_age, penAge: req.pension_start_age, endAge: req.end_age,
    salary: req.salary_jpy_per_month / 10000, pension: req.pension_jpy_per_year / 10000,
    contrib: req.transfer_to_investment_jpy_per_month / 10000,
    invest: req.initial_investment_jpy / 10000, save: req.initial_savings_jpy / 10000,
    expW: req.working_expense_jpy_per_month / 10000, expR: req.retired_expense_jpy_per_month / 10000,
    infl: req.inflation_pct_per_year / 100, ret: req.return_pct_per_year / 100, risk: req.volatility_pct_per_year / 100,
    savRate: (req.savings_return_pct_per_year ?? 1) / 100,
  };
}

const ALLOWED_KEYS = [...REQUIRED, "savings_return_pct_per_year", "seed", "trials", "model_id", "scope"];
function validatePortfolioRequest(req, errors, missing) {
  if (!req || typeof req !== "object" || Array.isArray(req)) { errors.push(err("request", "not_object", "request must be an object")); return; }
  for (const k of UNSUPPORTED_KEYS) if (req[k] !== undefined) return "unsupported:" + k;
  if (req.model_id !== undefined && req.model_id !== PORTFOLIO_MODEL_ID) return "unsupported:model_id";
  // R2R: snapshot projection into the long-term model is NOT implemented. Any
  // snapshot input is rejected explicitly (never ignored, never double-counted).
  if (req.snapshot !== undefined && req.snapshot !== null) return "unsupported:snapshot";
  if (req.snapshot === null) errors.push(err("snapshot", "invalid", "snapshot must be an object when present"));
  for (const k of Object.keys(req)) if (!ALLOWED_KEYS.includes(k) && !UNSUPPORTED_KEYS.includes(k)) errors.push(err(k, "unknown_key", `unknown request key: ${k}`));
  for (const f of REQUIRED) if (req[f] === undefined || req[f] === null) missing.push(f);
  const numFields = [...REQUIRED, "savings_return_pct_per_year", "seed", "trials"];
  for (const f of numFields) {
    const v = req[f];
    if (v === undefined || v === null) continue;
    if (!isFiniteNumber(v)) errors.push(err(f, "not_finite", `${f} must be a finite number`));
  }
  if (errors.length) return;
  for (const f of ["initial_investment_jpy", "initial_savings_jpy", "salary_jpy_per_month", "pension_jpy_per_year", "working_expense_jpy_per_month", "retired_expense_jpy_per_month", "transfer_to_investment_jpy_per_month"])
    if (req[f] < 0) errors.push(err(f, "below_min", `${f} must be >= 0`));
  for (const f of ["current_age", "retirement_age", "pension_start_age", "end_age"])
    if (!Number.isInteger(req[f]) || req[f] < 0 || req[f] > 120) errors.push(err(f, "invalid_age", `${f} must be an integer in [0,120]`));
  if (!errors.length) {
    if (req.retirement_age < req.current_age) errors.push(err("retirement_age", "invalid_relation", "retirement_age must be >= current_age (no silent adjustment)"));
    if (req.pension_start_age < req.current_age) errors.push(err("pension_start_age", "invalid_relation", "pension_start_age must be >= current_age"));
    if (req.end_age < req.current_age) errors.push(err("end_age", "invalid_relation", "end_age must be >= current_age"));
    if (req.retirement_age > req.end_age) errors.push(err("retirement_age", "invalid_relation", "retirement_age must be <= end_age"));
    if (req.pension_start_age > req.end_age) errors.push(err("pension_start_age", "invalid_relation", "pension_start_age must be <= end_age"));
  }
  if (req.return_pct_per_year <= -100 || req.return_pct_per_year > 1000) errors.push(err("return_pct_per_year", "out_of_range", "return_pct_per_year must be in (-100, 1000]"));
  if (req.volatility_pct_per_year < 0 || req.volatility_pct_per_year > 1000) errors.push(err("volatility_pct_per_year", "out_of_range", "volatility_pct_per_year must be in [0, 1000]"));
  if (req.inflation_pct_per_year < -50 || req.inflation_pct_per_year > 1000) errors.push(err("inflation_pct_per_year", "out_of_range", "inflation_pct_per_year must be in [-50, 1000]"));
  if (req.trials !== undefined && (!Number.isInteger(req.trials) || req.trials < 1 || req.trials > MAX_TRIALS)) errors.push(err("trials", "out_of_range", `trials must be an integer in [1, ${MAX_TRIALS}]`));
  if (req.seed !== undefined && (!Number.isInteger(req.seed) || req.seed < 0)) errors.push(err("seed", "invalid", "seed must be a non-negative integer"));
  if (req.volatility_pct_per_year > 0 && (req.seed === undefined || req.seed === null)) missing.push("seed (required for reproducible Monte Carlo)");
  return null;
}

function baseResponse(req, scope) {
  const param = req?.savings_return_pct_per_year !== undefined && req.savings_return_pct_per_year !== 1;
  const res = makeResponse({ engine_id: PORTFOLIO_ENGINE_ID, engine_version: PORTFOLIO_ENGINE_VERSION, model_version: param ? MODEL_VERSION_PARAM : MODEL_VERSION, scope });
  res.trace.push("simulatePathZ (adapted from simulatePath, source L702)", "percentile (source L617)", "generateZMatrix (R2, seeded)");
  res.limitations.push(
    "単一資産・年次・算術正規リターンの互換モデル。資産配分・相関・リバランス・税金・手数料は未対応",
    "積立は給与剰余からの振替であり、外部からの新規入金ではない",
    "年金は名目固定（インフレ連動なし）。支出のみインフレ指数化。名目・税引前",
    "試行比率は仮定内での比率であり、現実の成功確率ではない",
    "互換モデルの正規分布は年率-100%未満のリターンを生じ得る。発生回数は metrics に記録し、黙って補正しない",
  );
  return res;
}

function assumptionsFor(req) {
  return [
    { key: "savings_return_pct_per_year", value: req.savings_return_pct_per_year ?? 1, unit: "%/yr", kind: req.savings_return_pct_per_year === undefined ? "default" : "user", source: "legacy model fixed value (parameterized in R2)", as_of: null },
    { key: "contribution_semantics", value: "transfer of salary surplus (not external new money)", unit: null, kind: "assumed", source: "legacy simulatePath", as_of: null },
    { key: "pension_inflation_link", value: false, unit: null, kind: "assumed", source: "legacy simulatePath", as_of: null },
    { key: "return_distribution", value: "arithmetic normal, annual", unit: null, kind: "assumed", source: "legacy simulatePath", as_of: null },
  ];
}

function runTrials(o, trials, Z) {
  const years = o.endAge - o.curAge;
  const finals = [], ruinAges = [];
  let ruinCount = 0, belowMinus100 = 0;
  const yearlyTotals = Array.from({ length: years + 1 }, () => []);
  for (let i = 0; i < trials; i++) {
    const r = simulatePathZ(o, Z ? Z[i] : null);
    finals.push(r.final); belowMinus100 += r.belowMinus100;
    if (r.ruinAge !== null) { ruinCount++; ruinAges.push(r.ruinAge); }
    for (let t = 0; t <= years; t++) yearlyTotals[t].push(r.rows[t].total);
  }
  finals.sort((a, b) => a - b);
  const yearly = yearlyTotals.map((arr, t) => {
    const s = [...arr].sort((a, b) => a - b);
    return { age: o.curAge + t, p10_jpy: percentile(s, 0.10) * 10000, median_jpy: percentile(s, 0.5) * 10000, p90_jpy: percentile(s, 0.90) * 10000 };
  });
  ruinAges.sort((a, b) => a - b);
  return {
    finals, ruinCount, belowMinus100, yearly,
    medianRuinAge: ruinAges.length ? percentile(ruinAges, 0.5) : null,
  };
}

function simulatePortfolioInner(request) {
  const res = baseResponse(request, request?.scope ?? "long_term_single_asset");
  const errors = [], missing = [];
  const bad = validatePortfolioRequest(request, errors, missing);
  if (bad) return fail(res, STATUS.UNSUPPORTED, [err(bad.split(":")[1] ?? "feature", "unsupported", `unsupported in legacy model: ${bad.split(":")[1] ?? bad}`)]);
  if (missing.length) return fail(res, STATUS.MISSING, errors, missing);
  if (errors.length) return fail(res, STATUS.INVALID, errors);
  const req = request;
  const o = toLegacyInputs(req);
  const years = o.endAge - o.curAge;
  const trials = req.trials ?? (req.volatility_pct_per_year > 0 ? 3000 : 1);
  if (trials * Math.max(years, 1) > 10000000) return fail(res, STATUS.INVALID, [err("trials", "out_of_range", "trials x years exceeds the supported bound (10,000,000)")]);
  const det = simulatePathZ(o, null);
  let stats;
  if (req.volatility_pct_per_year === 0) {
    stats = { finals: [det.final], ruinCount: det.ruinAge !== null ? trials : 0, belowMinus100: 0, yearly: det.rows.map(rw => ({ age: rw.age, p10_jpy: rw.total * 10000, median_jpy: rw.total * 10000, p90_jpy: rw.total * 10000 })), medianRuinAge: det.ruinAge };
    stats.ruinCount = det.ruinAge !== null ? trials : 0;
  } else {
    const Z = generateZMatrix(req.seed, trials, years);
    stats = runTrials(o, trials, Z);
  }
  const survived = trials - stats.ruinCount;
  res.inputs = req;
  res.assumptions = assumptionsFor(req);
  res.metrics.push(
    { key: "final_p10_jpy", value: percentile(stats.finals, 0.10) * 10000, unit: "JPY", definition: "判定年齢時点の総資産 P10（線形補間パーセンタイル）" },
    { key: "final_median_jpy", value: percentile(stats.finals, 0.5) * 10000, unit: "JPY", definition: "判定年齢時点の総資産の中央値" },
    { key: "final_p90_jpy", value: percentile(stats.finals, 0.90) * 10000, unit: "JPY", definition: "判定年齢時点の総資産 P90" },
    { key: "ruin_count", value: stats.ruinCount, unit: "trials", definition: "判定年齢までに総資産が0以下になった試行数" },
    { key: "surviving_trial_fraction", value: survived / trials, unit: "ratio", definition: "(試行数−枯渇数)/試行数。仮定内での試行比率であり現実の確率ではない" },
    { key: "median_ruin_age", value: stats.medianRuinAge, unit: "age", definition: "枯渇した試行の枯渇年齢の中央値（枯渇なしは null）" },
    { key: "deterministic_final_jpy", value: det.final * 10000, unit: "JPY", definition: "期待リターン固定（決定論）の最終総資産" },
    { key: "deterministic_first_ruin_year", value: det.ruinAge !== null ? det.ruinAge - o.curAge : null, unit: "years_from_start", definition: "決定論で最初に枯渇する年（開始から数えた年数、枯渇なしは null）" },
    { key: "below_minus100_return_years", value: stats.belowMinus100, unit: "trial-years", definition: "年率リターンが-100%未満になった試行×年の総数（互換モデルの性質として記録し、補正はしていない）" },
  );
  res.scenarios = [{ id: "base", yearly: stats.yearly }];
  if (years === 0) res.warnings.push("期間0年: 初期資産のまま返している（計算対象期間なし）");
  if (stats.belowMinus100 > 0) res.warnings.push(`年率-100%未満のリターンが ${stats.belowMinus100} 件発生した（互換モデルの正規分布の性質。原仕様どおり処理し、補正していない）`);
  if (res.metrics.some(m => typeof m.value === "number" && !Number.isFinite(m.value))) return fail(res, STATUS.ERROR, [err("computation", "non_finite_result", "a computed value was not finite (overflow)")]);
  res.reproducibility = { seed: req.seed ?? null, trials, rng_id: req.volatility_pct_per_year > 0 ? RNG_ID : null, model_version: res.model_version, environment: "node-or-browser-esm" };
  return res;
}

function comparePortfolioStrategiesInner(request) {
  const res = baseResponse(request?.common ?? {}, request?.scope ?? "long_term_strategy_comparison");
  const errors = [], missing = [];
  const common = request?.common;
  const strategies = request?.strategies;
  if (!common || typeof common !== "object") missing.push("common");
  if (!Array.isArray(strategies) || strategies.length < 2 || strategies.length > 3) { errors.push(err("strategies", "invalid", "strategies must contain 2 to 3 entries")); }
  if (missing.length) return fail(res, STATUS.MISSING, errors, missing);
  if (errors.length) return fail(res, STATUS.INVALID, errors);
  const ids = new Set();
  const STRATEGY_KEYS = ["id", "return_pct_per_year", "volatility_pct_per_year", "transfer_to_investment_jpy_per_month", "working_expense_jpy_per_month", "retired_expense_jpy_per_month", "savings_return_pct_per_year"];
  for (const s of strategies) {
    if (!s || typeof s !== "object" || Array.isArray(s)) { errors.push(err("strategies", "invalid_entry", "each strategy must be an object")); continue; }
    if (!s.id || ids.has(s.id)) errors.push(err("strategies", "invalid", "strategy ids must be present and unique"));
    ids.add(s.id);
    for (const k of UNSUPPORTED_KEYS) if (s[k] !== undefined) return fail(res, STATUS.UNSUPPORTED, [err(k, "unsupported", `unsupported strategy field: ${k}`)]);
    for (const k of Object.keys(s)) if (!STRATEGY_KEYS.includes(k) && !UNSUPPORTED_KEYS.includes(k)) errors.push(err("strategy:" + (s.id ?? "?"), "unknown_key", `unknown strategy key: ${k}`));
  }
  for (const k of Object.keys(request)) if (!["common", "strategies", "seed", "trials", "scope"].includes(k)) errors.push(err(k, "unknown_key", `unknown compare request key: ${k}`));
  if (common && typeof common === "object") for (const k of Object.keys(common)) if (!ALLOWED_KEYS.includes(k) && !UNSUPPORTED_KEYS.includes(k)) errors.push(err("common." + k, "unknown_key", `unknown common key: ${k}`));
  if (common.volatility_pct_per_year === undefined && strategies.some(s => !s || s.volatility_pct_per_year === undefined)) missing.push("volatility (common or per-strategy)");
  const seed = request.seed ?? common.seed;
  const trials = request.trials ?? common.trials ?? 3000;
  if (strategies.some(s => ((s && s.volatility_pct_per_year) ?? common.volatility_pct_per_year) > 0) && (seed === undefined || seed === null)) missing.push("seed (required for reproducible Monte Carlo)");
  if (missing.length) return fail(res, STATUS.MISSING, errors, missing);
  if (errors.length) return fail(res, STATUS.INVALID, errors);

  // Build each strategy's effective request and validate with the single-model rules.
  const effRequests = strategies.map(s => {
    const eff = { ...common };
    for (const k of ["return_pct_per_year", "volatility_pct_per_year", "transfer_to_investment_jpy_per_month", "working_expense_jpy_per_month", "retired_expense_jpy_per_month", "savings_return_pct_per_year"]) if (s[k] !== undefined) eff[k] = s[k];
    eff.seed = seed; eff.trials = trials;
    return { id: s.id, eff };
  });
  for (const { id, eff } of effRequests) {
    const e2 = [], m2 = [];
    const bad = validatePortfolioRequest(eff, e2, m2);
    if (bad) return fail(res, STATUS.UNSUPPORTED, [err("strategy:" + id, "unsupported", bad)]);
    if (m2.length) return fail(res, STATUS.MISSING, e2, m2.map(f => `strategy ${id}: ${f}`));
    if (e2.length) return fail(res, STATUS.INVALID, e2);
  }
  const years = effRequests[0].eff.end_age - effRequests[0].eff.current_age;
  const anyVol = effRequests.some(({ eff }) => eff.volatility_pct_per_year > 0);
  const Z = anyVol ? generateZMatrix(seed, trials, years) : null;
  const diffFields = ["return_pct_per_year", "volatility_pct_per_year", "transfer_to_investment_jpy_per_month", "working_expense_jpy_per_month", "retired_expense_jpy_per_month", "savings_return_pct_per_year"]
    .filter(k => new Set(effRequests.map(({ eff }) => eff[k] ?? null)).size > 1);
  res.inputs = { common, strategies, differing_fields: diffFields };
  res.assumptions = assumptionsFor(effRequests[0].eff);
  res.warnings.push("戦略間の差分フィールド: " + (diffFields.join(", ") || "なし（同一条件）") + "。共通乱数（同一シード・同一Z行列）を全戦略に使用した");
  for (const { id, eff } of effRequests) {
    const o = toLegacyInputs(eff);
    let stats;
    if (eff.volatility_pct_per_year === 0) {
      const det = simulatePathZ(o, null);
      stats = { finals: [det.final], ruinCount: det.ruinAge !== null ? trials : 0, belowMinus100: 0, medianRuinAge: det.ruinAge };
    } else stats = runTrials(o, trials, Z);
    res.scenarios.push({
      id,
      model_version: res.model_version,
      effective_inputs: Object.fromEntries(["return_pct_per_year", "volatility_pct_per_year", "transfer_to_investment_jpy_per_month", "working_expense_jpy_per_month", "retired_expense_jpy_per_month", "savings_return_pct_per_year"].map(k => [k, eff[k] ?? null])),
      metrics: {
        final_p10_jpy: percentile(stats.finals, 0.10) * 10000,
        final_median_jpy: percentile(stats.finals, 0.5) * 10000,
        final_p90_jpy: percentile(stats.finals, 0.90) * 10000,
        ruin_count: stats.ruinCount,
        surviving_trial_fraction: (trials - stats.ruinCount) / trials,
        median_ruin_age: stats.medianRuinAge,
        below_minus100_return_years: stats.belowMinus100,
      },
    });
  }
  res.reproducibility = { seed: seed ?? null, trials, rng_id: anyVol ? RNG_ID : null, model_version: res.model_version, environment: "node-or-browser-esm" };
  return res;
}

export function simulatePortfolio(request) {
  try { return simulatePortfolioInner(request); }
  catch (e) {
    const res = baseResponse(request && typeof request === "object" ? request : {}, "long_term_single_asset");
    return fail(res, STATUS.ERROR, [err("internal", "exception", `internal error: ${e?.message ?? e}`)]);
  }
}
export function comparePortfolioStrategies(request) {
  try { return comparePortfolioStrategiesInner(request); }
  catch (e) {
    const res = baseResponse({}, "long_term_strategy_comparison");
    return fail(res, STATUS.ERROR, [err("internal", "exception", `internal error: ${e?.message ?? e}`)]);
  }
}
