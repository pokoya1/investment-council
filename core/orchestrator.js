/* Investment Council R5-A — orchestrator.js (R4 acceptance-fix version)
   Integrates R2R calculation engines and the R3R decision engine.
   analyzeConsultation(request):
     validate -> generate candidates (max 3 incl. current state) -> verify the
     declared differences -> run R2R INTERNALLY -> bind results to candidate
     ids -> evaluate with R3R -> assemble a structured answer.
   Safety boundaries (from the R3R review):
   - External calculation JSON is never accepted: any `calculations`,
     `calc_index` or `ruleset` key anywhere in the request is rejected.
   - Candidates are derived from ONE common base; only whitelisted, declared
     differences may vary. Undeclared differences reject the candidate.
   - Position-reduction candidates are user-supplied hypothetical snapshots,
     labeled as such; settlement P&L / fees / cash changes are NOT invented.
   - User-specified numeric constraints are checked directly and reported
     separately from the AI-designed rule aggregate (which R3R returns as
     user_constraint_status and which also encodes principle-derived rules).
   - No expected returns are invented; product names never become numbers. */
export const ORCHESTRATOR_ID = "ic-r4-orchestrator";
export const ORCHESTRATOR_VERSION = "1.1-r5a";

const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
const isNum = v => typeof v === "number" && Number.isFinite(v);
const clone = o => JSON.parse(JSON.stringify(o));

const FORBIDDEN_KEYS = ["calculations", "calc_index", "ruleset", "calc", "engine_override"];
function findForbidden(node, path = "", hits = []) {
  if (Array.isArray(node)) node.forEach((v, i) => findForbidden(v, `${path}[${i}]`, hits));
  else if (isObj(node)) for (const [k, v] of Object.entries(node)) { if (FORBIDDEN_KEYS.includes(k)) hits.push(path + k); findForbidden(v, path + k + ".", hits); }
  return hits;
}
function diffPaths(a, b, path = "", out = []) {
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (Array.isArray(a) && Array.isArray(b)) { const n = Math.max(a.length, b.length); for (let i = 0; i < n; i++) diffPaths(a[i], b[i], `${path}[${i}]`, out); return out; }
  if (isObj(a) && isObj(b)) { for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diffPaths(a[k], b[k], path ? `${path}.${k}` : k, out); return out; }
  out.push(path); return out;
}
const coversDeclared = (diffs, declared) => diffs.every(d => declared.some(decl => d === decl || d.startsWith(decl + ".") || d.startsWith(decl + "[") || decl.startsWith(d + ".")));

export function createAnalyzer(deps) {
  const { simulateMarginStress, comparePortfolioStrategies, simulatePortfolio, evaluateDecision, costImpact, ruleset } = deps ?? {};
  for (const [name, fn] of Object.entries({ simulateMarginStress, comparePortfolioStrategies, simulatePortfolio, evaluateDecision })) if (typeof fn !== "function") throw new Error(`createAnalyzer: deps.${name} must be a function`);
  if (!isObj(ruleset) || !Array.isArray(ruleset.rules)) throw new Error("createAnalyzer: deps.ruleset must be the R3R ruleset object");

  function baseOut(request) {
    return { orchestrator_id: ORCHESTRATOR_ID, orchestrator_version: ORCHESTRATOR_VERSION, consultation_type: request?.consultation_type ?? null, known_facts: [], assumptions: [], missing_fields: [], questions: [], candidates: [], comparison: null, tradeoffs: [], limitations: [], trace: [] };
  }
  const LIMITS = [
    "候補は利用者が指定した差分の範囲でのみ生成し、売買量の最適化はしない",
    "適合・不適合はAI設計の規則と利用者指定制約に対する評価であり、投資家本人の推奨・容認ではない。利益や安全を保証しない",
    "信用と長期は合算しない。長期の持続割合はモデル内の試行割合であり、現実の確率ではない",
  ];

  function validateIds(defs, errors) {
    const seen = new Set();
    for (const d of defs) {
      if (typeof d.id !== "string" || !d.id.trim()) { errors.push({ field: "candidate.id", code: "invalid_id", message: "candidate id must be a non-empty string" }); continue; }
      if (seen.has(d.id)) errors.push({ field: "candidate.id", code: "duplicate_id", message: `duplicate candidate id: ${d.id}` });
      seen.add(d.id);
    }
    return errors.length === 0;
  }
  function constraintErrors(type, uc, facts) {
    const errs = [];
    const bad = (cond, field, msg) => { if (cond) errs.push({ field, code: "out_of_domain", message: msg }); };
    if (type === "margin_risk") {
      if (uc.min_maintenance_pct !== undefined && uc.min_maintenance_pct !== null) bad(!(isNum(uc.min_maintenance_pct) && uc.min_maintenance_pct > 0), "user_constraints.min_maintenance_pct", "must be a positive number");
      if (uc.stress_drop_pct !== undefined && uc.stress_drop_pct !== null) bad(!(isNum(uc.stress_drop_pct) && uc.stress_drop_pct >= 0 && uc.stress_drop_pct <= 100), "user_constraints.stress_drop_pct", "must be within 0..100");
    }
    if (type === "long_term") {
      if (uc.survival_target !== undefined && uc.survival_target !== null) bad(!(isNum(uc.survival_target) && uc.survival_target >= 0 && uc.survival_target <= 1), "user_constraints.survival_target", "must be within 0..1");
      if (uc.max_turnover_pct !== undefined && uc.max_turnover_pct !== null) bad(!(isNum(uc.max_turnover_pct) && uc.max_turnover_pct >= 0), "user_constraints.max_turnover_pct", "must be >= 0");
    }
    if (type === "corporate_value") {
      if (uc.margin_of_safety_pct !== undefined && uc.margin_of_safety_pct !== null) bad(!(isNum(uc.margin_of_safety_pct) && uc.margin_of_safety_pct >= 0 && uc.margin_of_safety_pct < 100), "user_constraints.margin_of_safety_pct", "must be within [0,100)");
      for (const k of ["price_jpy", "intrinsic_value_estimate_jpy"]) if (facts[k] !== undefined && facts[k] !== null) bad(!(isNum(facts[k]) && facts[k] > 0), `facts.${k}`, "must be a positive number");
    }
    return errs;
  }

  function analyzeConsultation(request) {
    const out = baseOut(request);
    out.limitations = [...LIMITS];
    const fail = (status, errors, missing = [], questions = []) => ({ ...out, status, errors, missing_fields: missing, questions });
    try {
      if (!isObj(request)) return fail("invalid_input", [{ field: "request", code: "not_object", message: "request must be an object" }]);
      const forbidden = findForbidden(request);
      if (forbidden.length) return fail("invalid_input", forbidden.map(f => ({ field: f, code: "forbidden_key", message: "external calculations/rulesets are not accepted; calculations are executed internally" })));
      const TOP = ["consultation_type", "purpose", "as_of", "facts", "user_constraints", "base", "variations", "common_assumptions"];
      for (const k of Object.keys(request)) if (!TOP.includes(k)) return fail("invalid_input", [{ field: k, code: "unknown_key", message: `unknown top-level key: ${k}` }]);
      const type = request.consultation_type;
      if (!type) return fail("missing_input", [], ["consultation_type"], [{ field: "consultation_type", question_ja: "相談の領域（信用リスク／長期・退職／運用費用／企業価値）を指定してください" }]);
      if (!["margin_risk", "long_term", "costs", "corporate_value"].includes(type)) return fail("unsupported", [{ field: "consultation_type", code: "unsupported", message: `unknown consultation_type: ${type}` }]);
      const cerrs = constraintErrors(type, request.user_constraints ?? {}, request.facts ?? {});
      if (cerrs.length) return fail("invalid_input", cerrs);
      out.trace.push({ step: "validate", detail: `type=${type}` });
      const handler = { margin_risk: marginFlow, long_term: longTermFlow, costs: costsFlow, corporate_value: corporateFlow }[type];
      return handler(request, out, fail);
    } catch (e) {
      return { ...out, status: "error", errors: [{ field: "internal", code: "exception", message: `internal error: ${e?.message ?? e}` }] };
    }
  }

  /* ---------------- margin ---------------- */
  function marginFlow(request, out, fail) {
    const base = request.base ?? {};
    const missing = [], questions = [];
    if (!isObj(base.snapshot)) { missing.push("base.snapshot"); questions.push({ field: "base.snapshot", question_ja: "現在の口座スナップショット（現金・担保・現物・信用建玉）を入力してください" }); }
    if (!isObj(base.settings)) { missing.push("base.settings"); questions.push({ field: "base.settings", question_ja: "維持率の管理基準・追証基準・最低保証金額などの設定を入力してください" }); }
    if (missing.length) return fail("missing_input", [], missing, questions);
    const uc = request.user_constraints ?? {};
    if (!isNum(uc.stress_drop_pct)) { missing.push("user_constraints.stress_drop_pct"); questions.push({ field: "user_constraints.stress_drop_pct", question_ja: "ストレスとして想定する下落率（%）を指定してください" }); }
    if (!isNum(uc.min_maintenance_pct)) { missing.push("user_constraints.min_maintenance_pct"); questions.push({ field: "user_constraints.min_maintenance_pct", question_ja: "想定下落時に維持したい維持率の下限（%）を指定してください" }); }
    const drops = [...new Set([0, uc.stress_drop_pct, 50].filter(isNum))].sort((a, b) => a - b);
    if (!isNum(uc.stress_drop_pct)) out.assumptions.push({ key: "reference_scenarios", value: "下落率が未指定のため、0%と50%はエンジンの参考シナリオ（既定条件）として計算する。利用者の想定ではない", kind: "engine_default" });
    const scenarios = drops.map(d => ({ drop_pct: d }));
    const variations = request.variations?.candidate_snapshots ?? [];
    if (!Array.isArray(variations)) return fail("invalid_input", [{ field: "variations.candidate_snapshots", code: "not_array", message: "must be an array" }]);
    if (variations.length > 2) return fail("invalid_input", [{ field: "variations.candidate_snapshots", code: "too_many", message: "at most 2 variation snapshots (3 candidates incl. current)" }]);
    const defs = [{ id: "current", label: "現状維持", snapshot: base.snapshot, generation_reason: "基準となる現在の口座", differences: [] }];
    for (const [i, v] of variations.entries()) {
      if (!isObj(v) || !v.id || !isObj(v.snapshot)) return fail("invalid_input", [{ field: `variations.candidate_snapshots[${i}]`, code: "invalid_entry", message: "each variation needs id and snapshot" }]);
      if (!Array.isArray(v.declared_differences) || !v.declared_differences.length) return fail("invalid_input", [{ field: `variations.candidate_snapshots[${i}].declared_differences`, code: "missing", message: "declare every difference from the base snapshot; undeclared differences are not accepted" }]);
      defs.push({ id: v.id, label: v.label ?? v.id, snapshot: v.snapshot, generation_reason: "利用者が提示した整合済み仮想スナップショット", differences: v.declared_differences, declared: v.declared_differences });
    }
    { const idErrs = []; validateIds(defs, idErrs); if (idErrs.length) return fail("invalid_input", idErrs); }
    out.trace.push({ step: "generate", detail: `candidates=${defs.map(d => d.id).join(",")}` });
    // diff verification + as_of consistency
    const baseAsOf = base.snapshot.as_of ?? null;
    for (const d of defs.slice(1)) {
      const diffs = diffPaths(base.snapshot, d.snapshot);
      if (!coversDeclared(diffs, d.declared)) { d.rejected = `undeclared differences: ${diffs.filter(x => !coversDeclared([x], d.declared)).join(", ")}`; }
      if ((d.snapshot.as_of ?? null) !== baseAsOf) d.rejected = `as_of differs from base (${d.snapshot.as_of} vs ${baseAsOf})`;
      out.trace.push({ step: "diff_check", candidate_id: d.id, differences: diffs, declared: d.declared, rejected: d.rejected ?? null });
    }
    // internal calculation
    const calculations = []; const calcByCandidate = new Map();
    for (const d of defs) {
      if (d.rejected) { calcByCandidate.set(d.id, null); continue; }
      const resp = simulateMarginStress({ snapshot: clone(d.snapshot), settings: clone(base.settings), scenarios: clone(scenarios) });
      calcByCandidate.set(d.id, resp); calculations.push(resp);
      out.trace.push({ step: "calculate", candidate_id: d.id, engine_id: resp.engine_id, model_version: resp.model_version, status: resp.status });
    }
    const evalCandidates = defs.filter(d => !d.rejected).map(d => ({ id: d.id, calc_index: calculations.indexOf(calcByCandidate.get(d.id)) }));
    let judged = null;
    if (evalCandidates.length) {
      judged = evaluateDecision({ consultation_type: "margin_risk", user_constraints: uc, facts: request.facts ?? {}, calculations, candidates: evalCandidates }, ruleset);
      out.trace.push({ step: "evaluate", status: judged.status });
    }
    if (judged && judged.status !== "ok") { out.status = judged.status; out.errors = judged.errors ?? []; }
    out.comparison = judged?.comparison ?? { status: defs.some(d => d.rejected) ? "not_comparable" : "not_applicable" };
    for (const d of defs) {
      const resp = calcByCandidate.get(d.id);
      const jc = judged?.candidates.find(c => c.id === d.id);
      const sc = resp?.status === "ok" && isNum(uc.stress_drop_pct) ? resp.scenarios.find(s => s.drop_pct === uc.stress_drop_pct) : null;
      out.candidates.push({
        id: d.id, label: d.label, generation_reason: d.generation_reason, differences: d.differences,
        rejected_reason: d.rejected ?? null,
        snapshot_kind: d.id === "current" ? "current_account" : "user_supplied_hypothetical_snapshot",
        calc: resp ? { status: resp.status, engine_id: resp.engine_id, model_version: resp.model_version, scenarios: resp.scenarios ?? [], errors: resp.errors ?? [] } : null,
        user_constraints_direct_check: sc ? { maintenance_pct_at_stress: sc.maintenance_pct, min_maintenance_pct: uc.min_maintenance_pct, satisfied: isNum(uc.min_maintenance_pct) ? sc.maintenance_pct >= uc.min_maintenance_pct : null, below_minimum_margin_at_stress: sc.below_minimum_margin } : null,
        judgment: jc ?? null,
      });
    }
    out.known_facts = [{ key: "stress_drop_pct", value: uc.stress_drop_pct ?? null, source: "user_constraint", unit: "%" }, { key: "min_maintenance_pct", value: uc.min_maintenance_pct ?? null, source: "user_constraint", unit: "%" }];
    out.assumptions = calculations[0]?.assumptions ?? [];
    out.limitations.push("仮想スナップショットは利用者が整合を確認したものとして扱う。建玉縮小に伴う決済損益・費用・現金の変化は、スナップショットに含まれていない限り計算していない", "実際の追証・強制清算の発生は断定しない（計算は想定下落での推定）");
    out.missing_fields = missing; out.questions = questions;
    if (defs.some(d => d.rejected) || out.candidates.some(c => !c.judgment)) out.completeness = "partial";
    else out.completeness = missing.length ? "partial" : "full";
    if (out.status === undefined || out.status === "ok") out.status = "ok";
    if (judged && judged.status !== "ok") out.completeness = "partial";
    out.tradeoffs = out.candidates.filter(c => c.judgment).map(c => ({ candidate_id: c.id, verdict: c.judgment.verdict, violated_rules: c.judgment.rule_results.filter(r => r.outcome === "violated").map(r => r.rule_id), negative_signals: c.judgment.negative_signals }));
    return out;
  }

  /* ---------------- long term ---------------- */
  function longTermFlow(request, out, fail) {
    const base = request.base ?? {};
    const missing = [], questions = [];
    if (!isObj(base.common)) { missing.push("base.common"); questions.push({ field: "base.common", question_ja: "長期試算の共通条件（年齢・資産・収入・支出・収益率仮定など）を入力してください" }); }
    if (missing.length) return fail("missing_input", [], missing, questions);
    const common = base.common;
    const uc = request.user_constraints ?? {};
    if (!isNum(uc.survival_target)) { missing.push("user_constraints.survival_target"); questions.push({ field: "user_constraints.survival_target", question_ja: "判定年齢まで資産が持つ試行割合の目標（0〜1）を指定してください" }); }
    if (isNum(common.volatility_pct_per_year) && common.volatility_pct_per_year > 0 && !isNum(base.seed)) { missing.push("base.seed"); questions.push({ field: "base.seed", question_ja: "再現性のため乱数シードを指定してください" }); }
    const ALLOWED_DIFF = ["return_pct_per_year", "volatility_pct_per_year", "transfer_to_investment_jpy_per_month", "working_expense_jpy_per_month", "retired_expense_jpy_per_month", "savings_return_pct_per_year"];
    const variations = request.variations?.strategies ?? [];
    if (!Array.isArray(variations)) return fail("invalid_input", [{ field: "variations.strategies", code: "not_array", message: "must be an array" }]);
    if (variations.length > 2) return fail("invalid_input", [{ field: "variations.strategies", code: "too_many", message: "at most 2 variation strategies (3 candidates incl. current)" }]);
    const strategies = [{ id: "current" }];
    const rejectedStrategies = [];
    for (const [i, v] of variations.entries()) {
      if (!isObj(v) || !v.id || !isObj(v.differences)) return fail("invalid_input", [{ field: `variations.strategies[${i}]`, code: "invalid_entry", message: "each strategy needs id and differences" }]);
      const badKeys = Object.keys(v.differences).filter(k => !ALLOWED_DIFF.includes(k));
      if (badKeys.length) { rejectedStrategies.push({ id: v.id, reason: `differences outside the allowed list: ${badKeys.join(", ")} (allocation/correlations/tax/fees/margin are unsupported in the long-term model)` }); continue; }
      strategies.push({ id: v.id, ...v.differences });
    }
    { const idErrs = []; validateIds([...strategies, ...rejectedStrategies], idErrs); if (idErrs.length) return fail("invalid_input", idErrs); }
    out.trace.push({ step: "generate", detail: `strategies=${strategies.map(s => s.id).join(",")}` });
    if (strategies.length === 1 && rejectedStrategies.length === 0) {
      // single-candidate consultation: run simulatePortfolio alone (no comparison)
      const single = simulatePortfolio({ ...clone(common), seed: base.seed, trials: base.trials });
      out.trace.push({ step: "calculate", mode: "single", engine_id: single.engine_id, model_version: single.model_version, status: single.status });
      if (single.status !== "ok") { out.status = single.status; out.errors = single.errors ?? []; out.missing_fields = [...missing, ...(single.missing_fields ?? [])]; out.questions = questions; out.completeness = "partial"; out.comparison = { status: "not_applicable", mode: "single" }; out.candidates = [{ id: "current", calc: { status: single.status, errors: single.errors ?? [] }, judgment: null }]; return out; }
      const judged1 = evaluateDecision({ consultation_type: "long_term", user_constraints: uc, facts: request.facts ?? {}, calculations: [single], candidates: [{ id: "current", calc_index: 0 }] }, ruleset);
      out.trace.push({ step: "evaluate", status: judged1.status });
      if (judged1.status !== "ok") { out.status = judged1.status; out.errors = judged1.errors ?? []; out.completeness = "partial"; }
      const frac1 = single.metrics?.find(m => m.key === "surviving_trial_fraction")?.value;
      out.comparison = { status: "not_applicable", mode: "single", note: "比較候補がないため単独評価（比較ではない）" };
      out.assumptions = single.assumptions ?? [];
      out.candidates = [{ id: "current", label: "現状", generation_reason: "共通条件そのまま（単独評価）", differences: [], calc: { status: single.status, engine_id: single.engine_id, model_version: single.model_version, metrics: Object.fromEntries((single.metrics ?? []).map(m => [m.key, m.value])), effective_inputs: null }, user_constraints_direct_check: isNum(frac1) ? { surviving_trial_fraction: frac1, survival_target: uc.survival_target ?? null, satisfied: isNum(uc.survival_target) ? frac1 >= uc.survival_target : null } : null, judgment: judged1.candidates[0] ?? null }];
      out.known_facts = [{ key: "seed", value: base.seed ?? null, source: "user_input" }, { key: "trials", value: base.trials ?? null, source: "user_input" }];
      out.limitations.push("貯蓄の金利は既定1%（変更した場合はモデル版に反映される）。税・費用・配分・相関はモデル対象外", "収益率・変動率は利用者の仮定であり、商品名から作っていない");
      out.missing_fields = missing; out.questions = questions;
      out.completeness = missing.length ? "partial" : "full";
      if (!out.status) out.status = "ok";
      out.tradeoffs = out.candidates.filter(c => c.judgment).map(c => ({ candidate_id: c.id, verdict: c.judgment.verdict, violated_rules: c.judgment.rule_results.filter(r => r.outcome === "violated").map(r => r.rule_id), negative_signals: c.judgment.negative_signals }));
      return out;
    }
    const resp = comparePortfolioStrategies({ common: clone(common), strategies: clone(strategies), seed: base.seed, trials: base.trials });
    out.trace.push({ step: "calculate", engine_id: resp.engine_id, model_version: resp.model_version, status: resp.status });
    if (resp.status !== "ok") {
      out.candidates = strategies.map(s => ({ id: s.id, calc: { status: resp.status, errors: resp.errors ?? [] }, judgment: null }));
      for (const r of rejectedStrategies) out.candidates.push({ id: r.id, rejected_reason: r.reason, calc: null, judgment: null });
      out.status = resp.status === "missing_input" ? "missing_input" : resp.status;
      out.missing_fields = [...missing, ...(resp.missing_fields ?? [])];
      out.questions = [...questions, ...(resp.missing_fields ?? []).map(f => ({ field: f, question_ja: `計算に必要な項目が不足しています: ${f}` }))];
      out.errors = resp.errors ?? [];
      return out;
    }
    const evalCandidates = strategies.map(s => ({ id: s.id, calc_index: 0 }));
    const judged = evaluateDecision({ consultation_type: "long_term", user_constraints: uc, facts: request.facts ?? {}, calculations: [resp], candidates: evalCandidates }, ruleset);
    out.trace.push({ step: "evaluate", status: judged.status });
    if (judged.status !== "ok") { out.status = judged.status; out.errors = judged.errors ?? []; }
    out.comparison = judged.comparison;
    out.assumptions = resp.assumptions ?? [];
    for (const s of strategies) {
      const sc = resp.scenarios.find(x => x.id === s.id);
      const frac = sc?.metrics?.surviving_trial_fraction;
      out.candidates.push({
        id: s.id, label: s.id === "current" ? "現状" : s.id, generation_reason: s.id === "current" ? "共通条件そのまま" : "利用者が指定した差分のみを変更",
        differences: Object.keys(s).filter(k => k !== "id"),
        calc: { status: resp.status, engine_id: resp.engine_id, model_version: resp.model_version, metrics: sc?.metrics ?? null, effective_inputs: sc?.effective_inputs ?? null },
        user_constraints_direct_check: isNum(frac) ? { surviving_trial_fraction: frac, survival_target: uc.survival_target ?? null, satisfied: isNum(uc.survival_target) ? frac >= uc.survival_target : null } : null,
        judgment: judged.candidates.find(c => c.id === s.id) ?? null,
      });
    }
    for (const r of rejectedStrategies) out.candidates.push({ id: r.id, rejected_reason: r.reason, calc: null, judgment: null });
    if (rejectedStrategies.length) out.completeness = "partial";
    out.known_facts = [{ key: "seed", value: base.seed ?? null, source: "user_input" }, { key: "trials", value: base.trials ?? null, source: "user_input" }];
    out.limitations.push("貯蓄の金利は既定1%（変更した場合はモデル版に反映される）。税・費用・配分・相関はモデル対象外", "収益率・変動率は利用者の仮定であり、商品名から作っていない");
    out.missing_fields = missing; out.questions = questions;
    if (out.completeness !== "partial") out.completeness = missing.length ? "partial" : "full";
    if (!out.status) out.status = "ok";
    out.tradeoffs = out.candidates.filter(c => c.judgment).map(c => ({ candidate_id: c.id, verdict: c.judgment.verdict, violated_rules: c.judgment.rule_results.filter(r => r.outcome === "violated").map(r => r.rule_id), negative_signals: c.judgment.negative_signals }));
    return out;
  }

  /* ---------------- costs ---------------- */
  function costsFlow(request, out, fail) {
    const base = request.base ?? {};
    const missing = [], questions = [];
    for (const k of ["cost_principal_jpy", "cost_years", "cost_gross_return_pct"]) if (!isNum(base[k])) { missing.push(`base.${k}`); questions.push({ field: `base.${k}`, question_ja: `費用比較の共通条件 ${k} を入力してください` }); }
    if (typeof base.investment_target !== "string" || !base.investment_target) { missing.push("base.investment_target"); questions.push({ field: "base.investment_target", question_ja: "比較対象の投資対象（同一の市場・条件であることの確認のため）を入力してください" }); }
    if (missing.length) return fail("missing_input", [], missing, questions);
    const variations = request.variations?.fee_candidates ?? [];
    if (!Array.isArray(variations) || !variations.length) return fail("missing_input", [], ["variations.fee_candidates"], [{ field: "variations.fee_candidates", question_ja: "比較する費用候補（年率費用）を入力してください" }]);
    if (variations.length > 3) return fail("invalid_input", [{ field: "variations.fee_candidates", code: "too_many", message: "at most 3 fee candidates" }]);
    const defs = [];
    for (const [i, v] of variations.entries()) {
      if (!isObj(v) || !v.id || !isNum(v.cost_fee_pct)) return fail("invalid_input", [{ field: `variations.fee_candidates[${i}]`, code: "invalid_entry", message: "each fee candidate needs id and cost_fee_pct" }]);
      const extra = Object.keys(v).filter(k => !["id", "label", "cost_fee_pct", "cost_components_complete", "selection_basis"].includes(k));
      if (extra.length) return fail("invalid_input", [{ field: `variations.fee_candidates[${i}]`, code: "unknown_key", message: `fee candidates may not override common conditions: ${extra.join(", ")}` }]);
      defs.push({ id: v.id, label: v.label ?? v.id, facts: { cost_principal_jpy: base.cost_principal_jpy, cost_years: base.cost_years, cost_gross_return_pct: base.cost_gross_return_pct, cost_fee_pct: v.cost_fee_pct, cost_components_complete: v.cost_components_complete, selection_basis: v.selection_basis } });
    }
    out.trace.push({ step: "generate", detail: `fee candidates=${defs.map(d => d.id).join(",")}` });
    const judged = evaluateDecision({ consultation_type: "costs", user_constraints: request.user_constraints ?? {}, candidates: defs.map(d => ({ id: d.id, facts: d.facts })) }, ruleset);
    out.trace.push({ step: "evaluate", status: judged.status });
    if (judged.status !== "ok") return { ...out, status: judged.status, errors: judged.errors ?? [], missing_fields: judged.missing_fields ?? [] };
    out.comparison = judged.comparison;
    { const FACT_QUESTIONS = { cost_components_complete: "売買・販売費用や税負担まで含めた総費用を確認済みか教えてください", selection_basis: "その候補を選んだ根拠（費用・運用方針など）を教えてください" };
      const missSet = new Set(judged.candidates.flatMap(c => c.missing_facts ?? []));
      for (const mf of missSet) { const key = mf.replace(/^fact\./, ""); if (FACT_QUESTIONS[key]) questions.push({ field: "facts." + key, question_ja: FACT_QUESTIONS[key] }); }
      if (missSet.size) { out.missing_fields = [...missSet]; out.questions = questions; out.completeness = "partial"; } }
    for (const d of defs) {
      const ci = typeof costImpact === "function" ? costImpact({ principal_jpy: d.facts.cost_principal_jpy, years: d.facts.cost_years, gross_return_pct_per_year: d.facts.cost_gross_return_pct, fee_pct_per_year: d.facts.cost_fee_pct }) : null;
      out.candidates.push({ id: d.id, label: d.label, generation_reason: "利用者入力の費用候補（共通条件は base で固定）", differences: ["cost_fee_pct"], calc: { status: ci ? "ok" : "error", engine_id: "ic-r3-decision-engine costImpact (simple arithmetic, not R2R)", final_value_jpy: ci?.final_value_jpy ?? null, cost_drag_jpy: ci?.cost_drag_jpy ?? null }, judgment: judged.candidates.find(c => c.id === d.id) ?? null });
    }
    out.known_facts = [{ key: "investment_target", value: base.investment_target, source: "user_declared" }, { key: "cost_gross_return_pct", value: base.cost_gross_return_pct, source: "user_assumption", unit: "%/yr" }];
    out.limitations.push("費用の算術は同一総リターン仮定のもとでの差であり、費用の低い側が将来超過収益を得る保証はない。費用差を埋めるには不確実な超過収益が必要になる");
    if (!out.completeness) out.completeness = "full"; out.status = "ok";
    out.tradeoffs = out.candidates.filter(c => c.judgment).map(c => ({ candidate_id: c.id, verdict: c.judgment.verdict, violated_rules: c.judgment.rule_results.filter(r => r.outcome === "violated").map(r => r.rule_id), negative_signals: c.judgment.negative_signals }));
    return out;
  }

  /* ---------------- corporate value ---------------- */
  function corporateFlow(request, out, fail) {
    const facts = request.facts ?? {};
    const uc = request.user_constraints ?? {};
    const missing = [], questions = [];
    if (!isNum(facts.intrinsic_value_estimate_jpy)) { missing.push("facts.intrinsic_value_estimate_jpy"); questions.push({ field: "facts.intrinsic_value_estimate_jpy", question_ja: "企業価値の推定値（利用者自身の推定）を入力してください。本エンジンは推定を生成しません" }); }
    if (!isNum(facts.price_jpy)) { missing.push("facts.price_jpy"); questions.push({ field: "facts.price_jpy", question_ja: "現在の価格を入力してください" }); }
    if (!isNum(uc.margin_of_safety_pct)) { missing.push("user_constraints.margin_of_safety_pct"); questions.push({ field: "user_constraints.margin_of_safety_pct", question_ja: "要求する安全域（%）を指定してください" }); }
    if (missing.length) return fail("missing_input", [], missing, questions);
    const variations = request.variations?.sensitivity ?? [];
    if (!Array.isArray(variations)) return fail("invalid_input", [{ field: "variations.sensitivity", code: "not_array", message: "must be an array" }]);
    if (variations.length > 2) return fail("invalid_input", [{ field: "variations.sensitivity", code: "too_many", message: "at most 2 sensitivity cases (3 candidates incl. current)" }]);
    const defs = [{ id: "current", label: "利用者の推定", facts, uc, differences: [] }];
    for (const [i, v] of variations.entries()) {
      if (!isObj(v) || !v.id) return fail("invalid_input", [{ field: `variations.sensitivity[${i}]`, code: "invalid_entry", message: "each sensitivity case needs an id" }]);
      const extra = Object.keys(v).filter(k => !["id", "label", "intrinsic_value_estimate_jpy", "margin_of_safety_pct"].includes(k));
      if (extra.length) return fail("invalid_input", [{ field: `variations.sensitivity[${i}]`, code: "unknown_key", message: `sensitivity may only vary the estimate and the safety margin: ${extra.join(", ")}` }]);
      for (const k of ["intrinsic_value_estimate_jpy", "margin_of_safety_pct"]) if (k in v && !isNum(v[k])) return fail("invalid_input", [{ field: `variations.sensitivity[${i}].${k}`, code: "invalid_type", message: `${k} must be a number (invalid variation values are never silently ignored)` }]);
      if (isNum(v.intrinsic_value_estimate_jpy) && v.intrinsic_value_estimate_jpy <= 0) return fail("invalid_input", [{ field: `variations.sensitivity[${i}].intrinsic_value_estimate_jpy`, code: "out_of_domain", message: "estimate must be positive" }]);
      if (isNum(v.margin_of_safety_pct) && (v.margin_of_safety_pct < 0 || v.margin_of_safety_pct >= 100)) return fail("invalid_input", [{ field: `variations.sensitivity[${i}].margin_of_safety_pct`, code: "out_of_domain", message: "safety margin must be within [0,100)" }]);
      defs.push({ id: v.id, label: v.label ?? v.id, facts: { ...facts, ...(isNum(v.intrinsic_value_estimate_jpy) ? { intrinsic_value_estimate_jpy: v.intrinsic_value_estimate_jpy } : {}) }, uc: { ...uc, ...(isNum(v.margin_of_safety_pct) ? { margin_of_safety_pct: v.margin_of_safety_pct } : {}) }, differences: Object.keys(v).filter(k => ["intrinsic_value_estimate_jpy", "margin_of_safety_pct"].includes(k)) });
    }
    { const idErrs = []; validateIds(defs, idErrs); if (idErrs.length) return fail("invalid_input", idErrs); }
    out.trace.push({ step: "generate", detail: `candidates=${defs.map(d => d.id).join(",")}` });
    for (const d of defs) {
      const judged = evaluateDecision({ consultation_type: "corporate_value", user_constraints: d.uc, candidates: [{ id: d.id, facts: d.facts }] }, ruleset);
      if (judged.status !== "ok") return { ...out, status: judged.status, errors: judged.errors ?? [], missing_fields: judged.missing_fields ?? [] };
      out.trace.push({ step: "evaluate", candidate_id: d.id, status: judged.status });
      const jc = judged.candidates[0];
      const threshold = d.facts.intrinsic_value_estimate_jpy * (1 - d.uc.margin_of_safety_pct / 100);
      out.candidates.push({
        id: d.id, label: d.label, generation_reason: d.id === "current" ? "利用者の推定と安全域" : "利用者が提示した感応度案（推定・安全域のみ変更）", differences: d.differences,
        calc: null,
        user_constraints_direct_check: { price_jpy: d.facts.price_jpy, value_times_one_minus_safety: threshold, satisfied: d.facts.price_jpy < threshold },
        judgment: jc ?? null,
      });
    }
    out.comparison = { status: defs.length > 1 ? "comparable" : "not_applicable", basis: "同一の価格・事実のもとで、利用者提示の推定値と安全域のみを変えた感応度比較" };
    out.known_facts = [{ key: "intrinsic_value_estimate_jpy", value: facts.intrinsic_value_estimate_jpy, source: "user_estimate" }, { key: "price_jpy", value: facts.price_jpy, source: "user_input" }];
    out.limitations.push("価値推定は利用者の入力であり、本エンジンは事業価値を自動生成しない。事業の質は未評価");
    out.completeness = "full"; out.status = "ok";
    out.tradeoffs = out.candidates.filter(c => c.judgment).map(c => ({ candidate_id: c.id, verdict: c.judgment.verdict, violated_rules: c.judgment.rule_results.filter(r => r.outcome === "violated").map(r => r.rule_id), negative_signals: c.judgment.negative_signals }));
    return out;
  }

  return { analyzeConsultation };
}
