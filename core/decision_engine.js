/* Investment Council R3R — decision_engine.js (acceptance-fix version of R3)
   Fixes vs R3:
   1. Strict input domains: null/missing facts are UNKNOWN (never affirmative),
      wrong types and out-of-range values are invalid_input. Boolean facts must
      be booleans; applicability distinguishes true / false / unknown.
   2. Comparisons require identical conditions: cost candidates are compared
      only within groups sharing principal/years/gross return; margin and
      long-term comparisons verify shared identity fields, model versions and
      (for long-term) effective inputs. Non-comparable candidates are reported
      as such, never as a successful comparison.
   3. Calculation trust boundary: EXACT engine_id / scope / model_version
      identity against the known R2R values, response-shape checks, and
      finite/range checks on every extracted metric. NOTE: this validates the
      shape and claimed identity of a supplied JSON object; it cannot
      cryptographically prove the object was produced by R2R. From R4 on, the
      application itself will call R2R internally and pass results directly.
   4. Judgment semantics: user-constraint satisfaction is reported separately
      from principle alignment. Satisfying a user-set maintenance floor does
      NOT mean the investor endorses borrowing; the margin output carries that
      caution explicitly. Verdict names are unchanged from R3 for compatibility,
      but verdict_meaning bounds what they claim. */
export const DECISION_ENGINE_ID = "ic-r3-decision-engine";
export const DECISION_ENGINE_VERSION = "1.1-r3r";

const KNOWN_CALCS = {
  margin: { engine_id: "MarginSim (margin-nanpin)", scope: "margin_stress_snapshot", model_versions: ["ic-margin-stress-v1 (legacy nanpin model)"] },
  portfolio: { engine_id: "asset-sim-core (simulatePath + R2 aggregation)", scopes: ["long_term_single_asset", "long_term_strategy_comparison"], model_versions: ["r2-annual-legacy-1.0", "r2-annual-legacy-1.0+savparam"] },
};

export function costImpact(input) {
  if (!input || typeof input !== "object") return null;
  const { principal_jpy, years, gross_return_pct_per_year, fee_pct_per_year } = input;
  const nums = [principal_jpy, years, gross_return_pct_per_year, fee_pct_per_year];
  if (nums.some(v => typeof v !== "number" || !Number.isFinite(v))) return null;
  if (principal_jpy <= 0 || years <= 0 || years > 100 || fee_pct_per_year < 0) return null;
  if (1 + gross_return_pct_per_year / 100 <= 0 || 1 + (gross_return_pct_per_year - fee_pct_per_year) / 100 <= 0) return null;
  const grossFinal = principal_jpy * Math.pow(1 + gross_return_pct_per_year / 100, years);
  const netFinal = principal_jpy * Math.pow(1 + (gross_return_pct_per_year - fee_pct_per_year) / 100, years);
  if (!Number.isFinite(grossFinal) || !Number.isFinite(netFinal)) return null;
  return { final_value_jpy: netFinal, gross_final_value_jpy: grossFinal, cost_drag_jpy: grossFinal - netFinal };
}

const OPS = { lt: (a, b) => a < b, lte: (a, b) => a <= b, gt: (a, b) => a > b, gte: (a, b) => a >= b, eq: (a, b) => a === b, neq: (a, b) => a !== b };
const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = v => typeof v === "number" && Number.isFinite(v);

/* Declared domains for known facts. value null/undefined => missing (unknown).
   Anything else outside the domain => invalid_input for the whole request. */
const FACT_DOMAINS = {
  within_circle_of_competence: { type: "boolean" },
  near_term_funds_used_for_margin: { type: "boolean" },
  cost_components_complete: { type: "boolean" },
  is_low_cost_broad_index: { type: "boolean" },
  is_buyback_evaluation: { type: "boolean" },
  buyback_price_below_value: { type: "boolean" },
  funds_sufficient_after_buyback: { type: "boolean" },
  price_jpy: { type: "number", gt: 0 },
  intrinsic_value_estimate_jpy: { type: "number", gt: 0 },
  near_term_amount_in_plan_jpy: { type: "number", gte: 0 },
  annual_turnover_pct: { type: "number", gte: 0 },
  cost_principal_jpy: { type: "number", gt: 0 },
  cost_years: { type: "number", gt: 0, lte: 100 },
  cost_gross_return_pct: { type: "number", gt: -100 },
  cost_fee_pct: { type: "number", gte: 0, lt: 100 },
  selection_basis: { type: "enum", values: ["past_performance_only", "cost_and_fit", "other"] },
};
const CONSTRAINT_DOMAINS = {
  min_maintenance_pct: { type: "number", gt: 0 },
  stress_drop_pct: { type: "number", gte: 0, lte: 100 },
  survival_target: { type: "number", gte: 0, lte: 1 },
  max_turnover_pct: { type: "number", gte: 0 },
  margin_of_safety_pct: { type: "number", gte: 0, lt: 100 },
};
function domainError(value, dom, field) {
  if (value === undefined || value === null) return null; // missing -> unknown, not an error
  if (dom.type === "boolean") return typeof value === "boolean" ? null : `${field} must be a boolean`;
  if (dom.type === "enum") return dom.values.includes(value) ? null : `${field} must be one of ${dom.values.join("/")}`;
  if (!isNum(value)) return `${field} must be a finite number`;
  if (dom.gt !== undefined && !(value > dom.gt)) return `${field} must be > ${dom.gt}`;
  if (dom.gte !== undefined && !(value >= dom.gte)) return `${field} must be >= ${dom.gte}`;
  if (dom.lt !== undefined && !(value < dom.lt)) return `${field} must be < ${dom.lt}`;
  if (dom.lte !== undefined && !(value <= dom.lte)) return `${field} must be <= ${dom.lte}`;
  return null;
}
function validateDomains(request) {
  const errors = [];
  const checkMap = (obj, domains, prefix) => {
    if (!isObj(obj)) return;
    for (const [k, dom] of Object.entries(domains)) if (k in obj) { const e = domainError(obj[k], dom, prefix + k); if (e) errors.push({ field: prefix + k, code: "out_of_domain", message: e }); }
  };
  checkMap(request.user_constraints, CONSTRAINT_DOMAINS, "user_constraints.");
  checkMap(request.facts, FACT_DOMAINS, "facts.");
  (request.candidates ?? []).forEach((c, i) => checkMap(c?.facts, FACT_DOMAINS, `candidates[${i}].facts.`));
  // cost cross-field: annual multiplier after fees must stay positive
  const merged = i => ({ ...(request.facts ?? {}), ...(request.candidates?.[i]?.facts ?? {}) });
  (request.candidates ?? []).forEach((c, i) => {
    const f = merged(i);
    if (isNum(f.cost_gross_return_pct) && isNum(f.cost_fee_pct) && 1 + (f.cost_gross_return_pct - f.cost_fee_pct) / 100 <= 0)
      errors.push({ field: `candidates[${i}].facts.cost_fee_pct`, code: "out_of_domain", message: "gross return minus fee makes the annual multiplier non-positive" });
  });
  return errors;
}

function metricOf(calc, key) {
  if (!Array.isArray(calc.metrics)) return undefined;
  const m = calc.metrics.find(x => isObj(x) && x.key === key);
  return m ? m.value : undefined;
}
const finiteOrUndef = v => (isNum(v) ? v : undefined);

/* Strict calculation acceptance. Returns {facts, usable, reason, kind, ref}. */
function calcFacts(calc, candidate, request) {
  const facts = {};
  if (calc === null || calc === undefined) return { facts, usable: false, reason: "no calculation supplied" };
  const ref = { engine_id: calc.engine_id ?? null, engine_version: calc.engine_version ?? null, model_version: calc.model_version ?? null, scope: calc.scope ?? null, status: calc.status ?? null };
  if (!isObj(calc)) return { facts, usable: false, reason: "calculation is not an object", ref };
  if (calc.status !== "ok") return { facts, usable: false, reason: `calculation not usable (status=${calc.status ?? "missing"})`, ref };
  if (typeof calc.engine_version !== "string" || !calc.engine_version) return { facts, usable: false, reason: "calculation engine_version missing", ref };
  if (calc.engine_id === KNOWN_CALCS.margin.engine_id) {
    if (calc.scope !== KNOWN_CALCS.margin.scope) return { facts, usable: false, reason: `margin calculation scope mismatch: ${calc.scope}`, ref };
    if (!KNOWN_CALCS.margin.model_versions.includes(calc.model_version)) return { facts, usable: false, reason: `unknown margin model_version: ${calc.model_version}`, ref };
    if (!Array.isArray(calc.metrics) || !Array.isArray(calc.scenarios)) return { facts, usable: false, reason: "margin calculation metrics/scenarios malformed", ref };
    facts["calc.margin.maintenance_pct_now"] = finiteOrUndef(metricOf(calc, "maintenance_pct_now"));
    facts["calc.margin.effective_margin_jpy_now"] = finiteOrUndef(metricOf(calc, "effective_margin_jpy_now"));
    const drop = request.user_constraints?.stress_drop_pct;
    if (isNum(drop)) {
      const sc = calc.scenarios.find(s => isObj(s) && s.drop_pct === drop);
      if (sc) {
        facts["calc.margin.maintenance_pct_at_user_drop"] = finiteOrUndef(sc.maintenance_pct);
        facts["calc.margin.below_minimum_margin_at_user_drop"] = typeof sc.below_minimum_margin === "boolean" ? sc.below_minimum_margin : undefined;
        facts["calc.margin.margin_pnl_at_user_drop"] = finiteOrUndef(sc.margin_pnl_jpy);
      }
    }
    if (facts["calc.margin.maintenance_pct_now"] !== undefined && facts["calc.margin.maintenance_pct_now"] < 0) return { facts: {}, usable: false, reason: "maintenance_pct out of range", ref };
    return { facts, usable: true, kind: "margin", ref };
  }
  if (calc.engine_id === KNOWN_CALCS.portfolio.engine_id) {
    if (!KNOWN_CALCS.portfolio.scopes.includes(calc.scope)) return { facts, usable: false, reason: `portfolio calculation scope mismatch: ${calc.scope}`, ref };
    if (!KNOWN_CALCS.portfolio.model_versions.includes(calc.model_version)) return { facts, usable: false, reason: `unknown portfolio model_version: ${calc.model_version}`, ref };
    if (calc.scope === "long_term_strategy_comparison") {
      if (!Array.isArray(calc.scenarios)) return { facts, usable: false, reason: "compare scenarios malformed", ref };
      const sc = calc.scenarios.find(s => isObj(s) && s.id === candidate.id);
      if (!sc || !isObj(sc.metrics)) return { facts, usable: false, reason: `no scenario matching candidate id: ${candidate.id}`, ref };
      const frac = finiteOrUndef(sc.metrics.surviving_trial_fraction);
      if (frac !== undefined && (frac < 0 || frac > 1)) return { facts: {}, usable: false, reason: "surviving_trial_fraction out of range", ref };
      facts["calc.portfolio.surviving_trial_fraction"] = frac;
      facts["calc.portfolio.final_median_jpy"] = finiteOrUndef(sc.metrics.final_median_jpy);
      facts["calc.portfolio.final_p10_jpy"] = finiteOrUndef(sc.metrics.final_p10_jpy);
      facts["calc.portfolio.effective_inputs"] = isObj(sc.effective_inputs) ? sc.effective_inputs : undefined;
      return { facts, usable: true, kind: "portfolio_compare", ref };
    }
    if (!Array.isArray(calc.metrics)) return { facts, usable: false, reason: "portfolio metrics malformed", ref };
    const frac = finiteOrUndef(metricOf(calc, "surviving_trial_fraction"));
    if (frac !== undefined && (frac < 0 || frac > 1)) return { facts: {}, usable: false, reason: "surviving_trial_fraction out of range", ref };
    facts["calc.portfolio.surviving_trial_fraction"] = frac;
    facts["calc.portfolio.final_median_jpy"] = finiteOrUndef(metricOf(calc, "final_median_jpy"));
    facts["calc.portfolio.final_p10_jpy"] = finiteOrUndef(metricOf(calc, "final_p10_jpy"));
    return { facts, usable: true, kind: "portfolio", ref };
  }
  return { facts, usable: false, reason: `unrecognized calculation engine_id: ${calc.engine_id}`, ref };
}

function resolveFact(path, ctx) {
  let v;
  if (path.startsWith("user_constraint.")) v = ctx.constraints[path.slice("user_constraint.".length)];
  else if (path.startsWith("fact.")) v = ctx.facts[path.slice("fact.".length)];
  else if (path.startsWith("calc.")) v = ctx.calcFacts[path];
  return v === null ? undefined : v; // null means missing -> unknown
}
function resolveCompare(cond, ctx) {
  const c = cond.compare ?? {};
  if ("literal" in c) return { value: c.literal };
  if (c.from === "user_constraint") return { value: resolveFact("user_constraint." + c.key, ctx) };
  if (c.fact) return { value: resolveFact(c.fact, ctx) };
  if (c.computed === "value_times_one_minus_safety") {
    const v = resolveFact("fact.intrinsic_value_estimate_jpy", ctx);
    const mos = ctx.constraints.margin_of_safety_pct;
    if (!isNum(v) || !isNum(mos)) return { value: undefined };
    return { value: v * (1 - mos / 100) };
  }
  return { value: undefined };
}
function evalRule(rule, ctx) {
  if (rule.applicability_fact) {
    const key = rule.applicability_fact.replace(/^fact\./, "");
    const present = rule.applicability_fact.startsWith("fact.") ? (key in ctx.facts) : true;
    const a = resolveFact(rule.applicability_fact, ctx);
    if (present && a === undefined) return { rule_id: rule.rule_id, outcome: "unknown", facts_used: {}, missing_facts: [rule.applicability_fact], reason: "applicability explicitly null (unknown; not treated as applicable or inapplicable)", counterarguments: [], evidence_refs: rule.evidence_refs, principle_ids: rule.principle_ids, investor_principles: rule.investor_principles };
    if (a !== true) return { rule_id: rule.rule_id, outcome: "not_applicable", facts_used: {}, missing_facts: [], counterarguments: [], evidence_refs: rule.evidence_refs, principle_ids: rule.principle_ids, investor_principles: rule.investor_principles };
  }
  if (rule.kind === "note") return { rule_id: rule.rule_id, outcome: "note", facts_used: {}, missing_facts: [], note: rule.ai_designed.effects.note ?? null, counterarguments: rule.counterarguments, evidence_refs: rule.evidence_refs, principle_ids: rule.principle_ids, investor_principles: rule.investor_principles };
  const used = {}; const missing = [];
  let sawFalse = false, sawUnknown = false;
  for (const cond of rule.ai_designed.conditions) {
    const left = resolveFact(cond.fact, ctx);
    const { value: right } = resolveCompare(cond, ctx);
    used[cond.fact] = left === undefined ? null : left;
    if (left === undefined || right === undefined) { sawUnknown = true; missing.push(cond.fact); continue; }
    const numeric = ["lt", "lte", "gt", "gte"].includes(cond.op);
    if (numeric && (!isNum(left) || !isNum(right))) { sawUnknown = true; missing.push(cond.fact + " (type mismatch)"); continue; }
    if (!OPS[cond.op](left, right)) sawFalse = true;
  }
  let outcome;
  if (sawUnknown) outcome = "unknown";
  else if (sawFalse) outcome = rule.kind === "constraint" ? "violated" : "not_fired";
  else outcome = rule.kind === "constraint" ? "satisfied" : "fired";
  return {
    rule_id: rule.rule_id, outcome, facts_used: used, missing_facts: missing,
    effect: outcome === "satisfied" || outcome === "fired" ? rule.ai_designed.effects.satisfied ?? null
      : outcome === "violated" || outcome === "not_fired" ? rule.ai_designed.effects.violated ?? null : null,
    counterarguments: ["fired", "violated", "satisfied"].includes(outcome) ? rule.counterarguments : [],
    exceptions: rule.exceptions ?? [], evidence_refs: rule.evidence_refs, principle_ids: rule.principle_ids, investor_principles: rule.investor_principles,
  };
}

function evaluateInner(request, ruleset) {
  const base = { engine_id: DECISION_ENGINE_ID, engine_version: DECISION_ENGINE_VERSION, ruleset_version: ruleset?.version ?? null };
  const fail = (status, errors, missing = []) => ({ status, ...base, candidates: [], errors, missing_fields: missing, limitations: [], trace: [] });
  if (!isObj(request)) return fail("invalid_input", [{ field: "request", code: "not_object", message: "request must be an object" }]);
  if (!isObj(ruleset) || !Array.isArray(ruleset.rules)) return fail("error", [{ field: "ruleset", code: "invalid_ruleset", message: "ruleset is missing or malformed" }]);
  const type = request.consultation_type;
  if (type === undefined || type === null) return fail("missing_input", [], ["consultation_type"]);
  const scopes = new Set(ruleset.rules.map(r => r.scope));
  if (!scopes.has(type)) return fail("unsupported", [{ field: "consultation_type", code: "unsupported", message: `unknown consultation_type: ${type}` }]);
  if (!Array.isArray(request.candidates)) return fail("missing_input", [], ["candidates"]);
  if (request.candidates.length === 0) return fail("invalid_input", [{ field: "candidates", code: "empty", message: "at least one candidate is required" }]);
  const errors = [];
  request.candidates.forEach((c, i) => { if (!isObj(c) || !c.id) errors.push({ field: `candidates[${i}]`, code: "invalid_entry", message: "candidate needs an id" }); });
  if (errors.length) return fail("invalid_input", errors);
  const ids = new Set(); for (const c of request.candidates) { if (ids.has(c.id)) return fail("invalid_input", [{ field: "candidates", code: "duplicate_id", message: `duplicate candidate id: ${c.id}` }]); ids.add(c.id); }
  const domainErrors = validateDomains(request);
  if (domainErrors.length) return fail("invalid_input", domainErrors);

  const calculations = Array.isArray(request.calculations) ? request.calculations : [];
  const rules = ruleset.rules.filter(r => r.scope === type);
  const evaluation_mode = request.candidates.length > 1 ? "comparison" : "single";

  // Pre-compute per-candidate calc extraction
  const extracted = request.candidates.map(candidate => {
    const calc = candidate.calc_index !== undefined && candidate.calc_index !== null ? calculations[candidate.calc_index] : null;
    return { candidate, ...calcFacts(calc, candidate, request) };
  });

  // Comparability
  const comparison = { status: "not_applicable", basis: null };
  if (type === "costs") {
    // group by identical conditions (principal, years, gross)
    const keyOf = c => { const f = { ...(request.facts ?? {}), ...(c.facts ?? {}) }; return [f.cost_principal_jpy, f.cost_years, f.cost_gross_return_pct].join("|"); };
    const groups = new Map();
    for (const c of request.candidates) { const k = keyOf(c); groups.set(k, [...(groups.get(k) ?? []), c.id]); }
    comparison.status = [...groups.values()].some(g => g.length > 1) ? "comparable" : "not_comparable";
    comparison.basis = { grouping: "identical cost_principal_jpy / cost_years / cost_gross_return_pct", groups: Object.fromEntries(groups) };
    comparison.note = "費用の優劣は同一条件グループ内でのみ判定する。条件が異なる候補同士は比較不能として区別する。";
  } else if (type === "margin_risk" && evaluation_mode === "comparison") {
    const okAll = extracted.every(e => e.usable && e.kind === "margin");
    const sameId = new Set(extracted.map(e => e.ref && `${e.ref.engine_id}|${e.ref.model_version}|${e.ref.scope}`)).size === 1;
    comparison.status = okAll && sameId ? "comparable" : "not_comparable";
    comparison.basis = { shared: ["engine_id", "model_version", "scope", "stress_drop_pct (user constraint)"], intended_difference: "各候補の口座スナップショット（建玉・担保）の差分のみ。売却代金や費用の発生は計算に含まれないため推測しない" };
  } else if (type === "long_term" && evaluation_mode === "comparison") {
    const kinds = new Set(extracted.map(e => e.kind));
    const sameCalc = new Set(request.candidates.map(c => c.calc_index)).size === 1;
    comparison.status = extracted.every(e => e.usable) && kinds.size === 1 && (kinds.has("portfolio_compare") ? sameCalc : sameCalc) ? "comparable" : "not_comparable";
    comparison.basis = { shared: ["single compare response (seed/trials/common conditions)", "per-scenario effective_inputs recorded in trace"], intended_difference: "戦略ごとの差分フィールドのみ" };
    if (!sameCalc) { comparison.status = "not_comparable"; comparison.note = "複数の異なる計算応答にまたがる長期比較は、実効前提の同一性を確認できないため比較不成立とする"; }
  }

  // Domain C finals per comparable group
  const costFinals = new Map();
  if (type === "costs") {
    for (const c of request.candidates) {
      const f = { ...(request.facts ?? {}), ...(c.facts ?? {}) };
      const r = costImpact({ principal_jpy: f.cost_principal_jpy, years: f.cost_years, gross_return_pct_per_year: f.cost_gross_return_pct, fee_pct_per_year: f.cost_fee_pct });
      if (r) costFinals.set(c.id, { ...r, group: [f.cost_principal_jpy, f.cost_years, f.cost_gross_return_pct].join("|") });
    }
  }

  const outCandidates = []; const trace = [];
  for (const { candidate, facts: cFacts0, usable, reason, kind, ref } of extracted) {
    const cFacts = { ...cFacts0 };
    if (type === "costs" && costFinals.has(candidate.id)) {
      const own = costFinals.get(candidate.id);
      const peers = [...costFinals.entries()].filter(([id, v]) => id !== candidate.id && v.group === own.group).map(([, v]) => v.final_value_jpy);
      cFacts["calc.cost.final_value_jpy"] = own.final_value_jpy;
      if (peers.length) cFacts["calc.cost.peer_final_value_jpy"] = Math.max(...peers);
      cFacts["calc.cost.comparison_group"] = own.group;
    }
    const ctx = { facts: { ...(request.facts ?? {}), ...(candidate.facts ?? {}) }, constraints: request.user_constraints ?? {}, calcFacts: cFacts };
    const ruleResults = [];
    let verdict = "consistent";
    const negativeSignals = [];
    for (const rule of rules) {
      const rr = evalRule(rule, ctx);
      if (!usable && rule.ai_designed.requirements.some(rq => rq.source.startsWith("r2r_calculation")) && rr.outcome === "unknown") rr.calc_reason = reason ?? "calculation not usable";
      if (type === "costs" && rule.rule_id === "R3-C-001" && rr.outcome === "unknown" && evaluation_mode === "comparison" && comparison.status === "not_comparable") rr.calc_reason = "no comparable peer under identical conditions";
      ruleResults.push(rr);
      trace.push({ candidate_id: candidate.id, rule_id: rule.rule_id, outcome: rr.outcome, calc_ref: ref ?? null, effective_inputs: cFacts["calc.portfolio.effective_inputs"] ?? null });
      if (rr.outcome === "violated") verdict = "not_consistent";
      if (rr.outcome === "not_fired") negativeSignals.push(rule.rule_id);
    }
    if (verdict !== "not_consistent" && ruleResults.some(rr => rr.outcome === "unknown")) verdict = "hold";
    const constraintOutcomes = ruleResults.filter(rr => rules.find(r => r.rule_id === rr.rule_id)?.kind === "constraint").map(rr => rr.outcome);
    outCandidates.push({
      id: candidate.id, verdict,
      verdict_meaning: "verdict は「利用者が指定した制約の充足」と「評価できた原則条件への適合」のみを表す。投資家本人がその候補を容認・推奨した意味ではなく、投資の安全性や利益を保証しない",
      user_constraint_status: constraintOutcomes.includes("violated") ? "violated" : constraintOutcomes.includes("unknown") ? "unknown" : "satisfied",
      negative_signals: negativeSignals,
      calc_usable: type === "costs" ? costFinals.has(candidate.id) : usable,
      calc_reason: usable ? null : (reason ?? null), calc_ref: ref ?? null,
      principle_caution: type === "margin_risk"
        ? "維持率などの利用者指定条件を満たしても、それは指定条件の充足にすぎない。バフェットの原則（BUF-P-009/011）は借入による株式投資そのものへの警戒であり、本エンジンの「適合」は借入の容認・推奨を意味しない"
        : type === "corporate_value"
          ? "価値推定は利用者の入力であり、その不確実性は推定方法に依存する。事業の質（追加資本の収益性・長期収益力）は本評価では未評価"
          : null,
      rule_results: ruleResults,
      missing_facts: [...new Set(ruleResults.flatMap(rr => rr.missing_facts))],
      counterarguments: ruleResults.flatMap(rr => rr.counterarguments ?? []),
      evidence_refs: [...new Map(ruleResults.flatMap(rr => rr.evidence_refs ?? []).map(e => [e.principle_id + "|" + e.source_id + "|" + (e.locator_anchor ?? ""), e])).values()],
    });
  }
  return {
    status: "ok", ...base, consultation_type: type, evaluation_mode, comparison,
    candidates: outCandidates,
    limitations: [
      "本エンジンの判断はAIが設計した規則による条件付き評価であり、本人の推奨・発言ではない",
      "利用者指定条件の充足と、投資家本人の思想への適合は別のものである。前者を後者と読み替えない",
      "数値の閾値は本人の思想には存在せず、利用者が指定した制約と比較している",
      "計算応答の検証は形状と識別情報の照合であり、そのJSONが本物の計算で生成されたことの暗号学的な保証ではない（R4以降はアプリ内部で計算を呼び出す）",
      "適合は投資の安全や利益を保証しない。売買の執行は行わない。信用と長期は独立に評価し、合算しない",
    ],
    trace, errors: [],
  };
}

export function evaluateDecision(request, ruleset) {
  try { return evaluateInner(request, ruleset); }
  catch (e) {
    return { status: "error", engine_id: DECISION_ENGINE_ID, engine_version: DECISION_ENGINE_VERSION, ruleset_version: ruleset?.version ?? null, candidates: [], errors: [{ field: "internal", code: "exception", message: `internal error: ${e?.message ?? e}` }], missing_fields: [], limitations: [], trace: [] };
  }
}
