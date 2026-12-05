/* Investment Council R6-A/B — consultation.js v2 (retractions, pending-question mapping, domain-switch guard, confirmation for flagged values, conditions summary)
   Session management + Japanese answer composition on top of the R5-A
   orchestrator. submit(text, state) extracts structured slots (nlu.js),
   accumulates them in the session state (in-memory only, nothing is sent
   anywhere), asks 1-3 priority questions when judgment-critical facts are
   missing, and only then runs the internal calculation/judgment pipeline.
   Numbers in answers come only from actual engine outputs. Model defaults
   (seed / trials) are internal settings, recorded as such — the user is
   never asked for technical inputs. */
import { extractConsultation, normalizeText } from "./nlu.js";
export const CONSULTATION_VERSION = "2.0";
const MODEL_DEFAULTS = { seed: 12345, trials: 3000, note: "再現用のシードと試行数はモデル既定として内部設定した（利用者の入力ではない）" };
const isNum = v => typeof v === "number" && Number.isFinite(v);
const fmtYen = v => v === null || v === undefined ? "―" : Math.abs(v) >= 1e8 ? `${(v / 1e8).toFixed(2)}億円` : Math.abs(v) >= 10000 ? `${Math.round(v / 1e4).toLocaleString()}万円` : `${Math.round(v).toLocaleString()}円`;
const fmtPct = v => v === null || v === undefined ? "―" : `${Math.round(v * 10) / 10}%`;

const LT_REQUIRED = [
  ["current_age", "現在の年齢"], ["retirement_age", "退職年齢"], ["pension_start_age", "年金の受給開始年齢"], ["end_age", "何歳まで持つか（判定年齢）"],
  ["initial_investment_jpy", "投資資産の金額"], ["initial_savings_jpy", "貯金の金額"], ["salary_jpy_per_month", "現在の月収"],
  ["pension_jpy_per_year", "年金の見込み額"], ["working_expense_jpy_per_month", "現在の生活費（月額）"],
  ["retired_expense_jpy_per_month", "退職後の生活費（月額）"], ["transfer_to_investment_jpy_per_month", "毎月の積立・振替額"],
  ["return_pct_per_year", "想定する年率収益率"], ["volatility_pct_per_year", "想定する年率変動率"], ["inflation_pct_per_year", "想定するインフレ率"],
];
const QUESTION_TEXT = {
  current_age: "現在の年齢を教えてください", retirement_age: "退職する年齢を教えてください", pension_start_age: "年金の受給開始年齢を教えてください",
  end_age: "何歳まで資産が持つかを判定しますか", initial_investment_jpy: "投資資産はいくらですか", initial_savings_jpy: "貯金はいくらですか",
  salary_jpy_per_month: "現在の月収を教えてください", pension_jpy_per_year: "年金の見込み額を教えてください（年額または月額）",
  working_expense_jpy_per_month: "現在の生活費は月いくらですか", retired_expense_jpy_per_month: "退職後の生活費は月いくらを想定しますか",
  transfer_to_investment_jpy_per_month: "毎月の積立・振替額を教えてください", return_pct_per_year: "想定する年率収益率を教えてください（こちらでは作りません）",
  volatility_pct_per_year: "想定する年率変動率を教えてください", inflation_pct_per_year: "想定するインフレ率を教えてください",
  survival_target: "判定年齢まで持つ試行割合の目標があれば教えてください（例：80%）",
  stress_drop_pct: "ストレスとして想定する下落率を教えてください", min_maintenance_pct: "想定下落時に維持したい維持率の下限を教えてください",
  snapshot: "口座の明細（現金・担保・現物・信用建玉の銘柄・数量・価格）が必要です。構造化データで渡してください",
  settings: "維持率の設定（管理基準・追証基準・最低保証金額）が必要です",
  cost_principal_jpy: "元本を教えてください", cost_years: "運用期間（年数）を教えてください", cost_gross_return_pct: "総リターンの仮定を教えてください",
  investment_target: "比較する投資対象（同一の指数・ファンドか）を確認させてください",
  cost_fee_pct: "比較する費用率を教えてください（複数ある場合は両方）",
  intrinsic_value_estimate_jpy: "企業価値の推定値（ご自身の推定）を教えてください。こちらでは推定を作りません",
  price_jpy: "現在の株価を教えてください", margin_of_safety_pct: "要求する安全域（%）を教えてください",
  within_circle_of_competence: "その事業は、ご自身が評価できる範囲（能力の輪の内側）ですか",
};

export function createConsultationSession(deps) {
  const { analyzeConsultation, ruleset } = deps ?? {};
  if (typeof analyzeConsultation !== "function") throw new Error("createConsultationSession: deps.analyzeConsultation required");
  const ruleById = new Map((ruleset?.rules ?? []).map(r => [r.rule_id, r]));
  const newState = () => ({ domain: null, slots: {}, comparisons: {}, structured: {}, turns: 0, history: [], pending_fields: [], pending_confirmation: null, pending_domain_switch: null });

  const AFFIRM = /^(はい|その条件で|その通り|OK|ok|お願いします|計算して|すすめて)/;
  function submit(text, state) {
    const st = state && typeof state === "object" && state.slots ? state : newState();
    st.turns += 1;
    const raw = String(text ?? "").trim();
    // pending confirmation of flagged values (compound / approximate / derived)
    if (st.pending_confirmation && AFFIRM.test(raw)) {
      const req = st.pending_confirmation; st.pending_confirmation = null;
      const result = analyzeConsultation(req);
      const resp = answer(st, { kind: "result", result, built: { request: req } }, { extraction: extractConsultation(""), next_state: st });
      st.pending_fields = resp.questions.map(q => q.field);
      return resp;
    }
    if (st.pending_confirmation && /^(いいえ|違う|やめて|キャンセル)/.test(raw)) {
      st.pending_confirmation = null;
      const resp = answer(st, { kind: "confirm_cancelled" }, { extraction: extractConsultation(""), next_state: st });
      return resp;
    }
    // domain switch pending
    if (st.pending_domain_switch && AFFIRM.test(raw)) {
      const nd = st.pending_domain_switch; const fresh = newState(); fresh.domain = nd;
      const resp = answer(fresh, { kind: "needs_input", questions: [{ field: "consultation", question_ja: "新しい相談を始めました。相談内容を入力してください" }], built: null }, { extraction: extractConsultation(""), next_state: fresh });
      return resp;
    }
    // short numeric answers to pending questions, mapped in order
    if (st.pending_fields?.length && /^[\d,、\s歳%．.万円億円-]+$/.test(raw) && raw.length <= 40) {
      const nums = [...raw.matchAll(/-?\d[\d,]*(?:\.\d+)?/g)].map(m => parseFloat(m[0].replace(/,/g, "")));
      const fields = st.pending_fields;
      const filledNow = [];
      fields.forEach((f, i) => { if (nums[i] === undefined) return;
        let val = nums[i];
        if (f === "survival_target") val = val / 100;
        st.slots[f] = { value: val, source_span: raw, source: "user_short_answer", confidence: "high" };
        filledNow.push(f);
      });
      st.pending_fields = fields.slice(filledNow.length);
      const ex2 = extractConsultation("");
      const built2 = buildRequest(st);
      if (!built2.blocking) { const result = analyzeConsultation(built2.request); const resp = answer(st, { kind: "result", result, built: built2 }, { extraction: ex2, next_state: st }); st.pending_fields = resp.questions.map(q => q.field); return resp; }
      const resp = answer(st, { kind: "needs_input", questions: built2.questions, built: built2 }, { extraction: ex2, next_state: st });
      st.pending_fields = resp.questions.map(q => q.field);
      return resp;
    }
    const ex = extractConsultation(text);
    // retractions clear prior values (and stale comparisons tied to them)
    for (const r of ex.retractions ?? []) { if (st.slots[r.slot]) { delete st.slots[r.slot]; } if (r.slot === "retired_expense_jpy_per_month") delete st.comparisons.retired_expense_jpy_per_month; }
    // domain switch guard: a clearly different domain starts a separate consultation
    if (st.domain && ex.domain && ex.domain !== st.domain && (ex.domain_scores[ex.domain] ?? 0) >= 2) {
      st.pending_domain_switch = ex.domain;
      const resp = answer(st, { kind: "domain_switch", domains: [st.domain, ex.domain] }, { extraction: ex, next_state: st });
      return resp;
    }
    const replaced = [];
    for (const [k, v] of Object.entries(ex.slots)) { if (st.slots[k] && st.slots[k].value !== v.value) replaced.push(k); st.slots[k] = v; }
    for (const [k, v] of Object.entries(ex.comparisons)) st.comparisons[k] = v;
    if (!st.domain && ex.domain) st.domain = ex.domain;
    st.history.push({ turn: st.turns, domain_detected: ex.domain, slots_found: Object.keys(ex.slots), replaced, corrections: ex.corrections });
    const base = { extraction: ex, next_state: st };

    if (ex.unsupported_topics.length && !ex.domain) return answer(st, { kind: "unsupported", topics: ex.unsupported_topics }, base);
    if (ex.ambiguous_domains.length && !st.domain) return answer(st, { kind: "ambiguous", domains: ex.ambiguous_domains }, base);
    if (!st.domain) return answer(st, { kind: "out_of_scope" }, base);
    if (ex.unsupported_topics.length) return answer(st, { kind: "unsupported", topics: ex.unsupported_topics }, base);

    const built = buildRequest(st);
    if (built.questions.length && built.blocking) { const resp = answer(st, { kind: "needs_input", questions: built.questions, built }, base); st.pending_fields = resp.questions.map(q => q.field); return resp; }
    const flagged = Object.entries(st.slots).filter(([, v]) => v && (v.approximate || v.derived || /億.*万/.test(v.source_span ?? ""))).map(([k, v]) => ({ field: k, value: v.value, note: v.derived ?? (v.approximate ? "概数として入力された" : "複合金額として読み取った") }));
    if (flagged.length && !st.pending_confirmation) {
      st.pending_confirmation = built.request;
      const resp = answer(st, { kind: "confirm", flagged, built }, base);
      return resp;
    }
    const result = analyzeConsultation(built.request);
    const resp = answer(st, { kind: "result", result, built }, base);
    st.pending_fields = resp.questions.map(q => q.field);
    return resp;
  }

  function buildRequest(st) {
    const v = k => st.slots[k]?.value;
    const questions = [];
    const ask = (field) => { if (!questions.some(q => q.field === field)) questions.push({ field, question_ja: QUESTION_TEXT[field] ?? field }); };
    if (st.domain === "long_term") {
      const common = {};
      for (const [k] of LT_REQUIRED) if (isNum(v(k))) common[k] = v(k);
      const missingCalc = LT_REQUIRED.filter(([k]) => !isNum(v(k)));
      for (const [k] of missingCalc.slice(0, 3)) ask(k);
      if (!isNum(v("survival_target"))) ask("survival_target");
      const strategies = [];
      const comp = st.comparisons.retired_expense_jpy_per_month;
      if (Array.isArray(comp) && comp.length >= 2) for (const val of comp.slice(1)) strategies.push({ id: `expense_${val}`, differences: { retired_expense_jpy_per_month: val } });
      const facts = {};
      if (isNum(v("near_term_amount_in_plan_jpy"))) facts.near_term_amount_in_plan_jpy = v("near_term_amount_in_plan_jpy");
      if (st.slots.is_low_cost_broad_index?.value !== undefined) facts.is_low_cost_broad_index = st.slots.is_low_cost_broad_index.value;
      if (isNum(v("annual_turnover_pct"))) facts.annual_turnover_pct = v("annual_turnover_pct");
      const allText = st.history.length ? "" : "";
      const request = { consultation_type: "long_term", facts, user_constraints: { ...(isNum(v("survival_target")) ? { survival_target: v("survival_target") } : {}), ...(isNum(v("max_turnover_pct")) ? { max_turnover_pct: v("max_turnover_pct") } : {}) }, base: { common, seed: MODEL_DEFAULTS.seed, trials: MODEL_DEFAULTS.trials }, variations: { strategies } };
      return { request, questions, blocking: missingCalc.length > 0 };
    }
    if (st.domain === "costs") {
      const base = {};
      for (const k of ["cost_principal_jpy", "cost_years", "cost_gross_return_pct", "investment_target"]) if (st.slots[k]?.value !== undefined) base[k] = st.slots[k].value;
      for (const k of ["cost_principal_jpy", "cost_years", "cost_gross_return_pct", "investment_target"]) if (base[k] === undefined) ask(k);
      const fees = st.comparisons.cost_fee_pct ?? (isNum(v("cost_fee_pct")) ? [v("cost_fee_pct")] : []);
      if (!fees.length) ask("cost_fee_pct");
      const fee_candidates = fees.map((f, i) => ({ id: `fee_${i}`, cost_fee_pct: f, ...(st.slots.cost_components_complete ? { cost_components_complete: st.slots.cost_components_complete.value } : {}), ...(st.slots.selection_basis ? { selection_basis: st.slots.selection_basis.value } : {}) }));
      const request = { consultation_type: "costs", base, variations: { fee_candidates } };
      return { request, questions, blocking: ["cost_principal_jpy", "cost_years", "cost_gross_return_pct", "investment_target"].some(k => base[k] === undefined) || !fees.length };
    }
    if (st.domain === "corporate_value") {
      const facts = {};
      for (const k of ["within_circle_of_competence", "intrinsic_value_estimate_jpy", "price_jpy", "is_buyback_evaluation", "buyback_price_below_value", "funds_sufficient_after_buyback"]) if (st.slots[k]?.value !== undefined) facts[k] = st.slots[k].value;
      for (const k of ["intrinsic_value_estimate_jpy", "price_jpy"]) if (!isNum(facts[k])) ask(k);
      if (!isNum(v("margin_of_safety_pct"))) ask("margin_of_safety_pct");
      if (facts.within_circle_of_competence === undefined) ask("within_circle_of_competence");
      const sensitivity = [];
      const comp = st.comparisons.intrinsic_value_estimate_jpy;
      if (Array.isArray(comp) && comp.length >= 2) sensitivity.push({ id: "alt_estimate", intrinsic_value_estimate_jpy: comp[1] });
      const request = { consultation_type: "corporate_value", facts, user_constraints: { ...(isNum(v("margin_of_safety_pct")) ? { margin_of_safety_pct: v("margin_of_safety_pct") } : {}) }, variations: { sensitivity } };
      return { request, questions, blocking: !isNum(facts.intrinsic_value_estimate_jpy) || !isNum(facts.price_jpy) || !isNum(v("margin_of_safety_pct")) };
    }
    // margin_risk
    const uc = {};
    if (isNum(v("stress_drop_pct"))) uc.stress_drop_pct = v("stress_drop_pct"); else ask("stress_drop_pct");
    if (isNum(v("min_maintenance_pct"))) uc.min_maintenance_pct = v("min_maintenance_pct"); else ask("min_maintenance_pct");
    const snap = st.structured.snapshot, settings = st.structured.settings;
    if (!snap) ask("snapshot");
    if (!settings) ask("settings");
    const facts = {};
    if (st.slots.near_term_funds_used_for_margin?.value !== undefined) facts.near_term_funds_used_for_margin = st.slots.near_term_funds_used_for_margin.value;
    const variations = { candidate_snapshots: Array.isArray(st.structured.candidate_snapshots) ? st.structured.candidate_snapshots : [] };
    const request = { consultation_type: "margin_risk", facts, user_constraints: uc, base: { snapshot: snap, settings }, variations };
    return { request, questions, blocking: !snap || !settings };
  }

  function generalPrinciples(domain) {
    return (ruleset?.rules ?? []).filter(r => r.scope === domain).slice(0, 3).map(r => ({ rule_id: r.rule_id, principles: r.investor_principles.map(p => ({ principle_id: p.principle_id, title_ja: p.title_ja, principle_ja: p.principle_ja })) }));
  }

  function candidateDisplayLabel(c, built, domain) {
    const cid = c.id ?? c.candidate_id;
    if (cid === "current") return "現状";
    const variations = built?.request?.variations ?? {};
    if (domain === "costs") {
      const cand = (variations.fee_candidates || []).find(x => (x.id ?? x.candidate_id) === cid);
      if (cand && typeof cand.cost_fee_pct === "number") return "費用 年" + cand.cost_fee_pct + "%";
    }
    if (domain === "long_term") {
      if (cid === "base") return "基本の条件";
      const st = (variations.strategies || []).find(x => (x.id ?? x.candidate_id) === cid);
      if (st && st.differences) {
        const parts = []; const d = st.differences;
        if (typeof d.retired_expense_jpy_per_month === "number") parts.push("退職後の生活費 月" + (d.retired_expense_jpy_per_month / 10000) + "万円");
        if (parts.length) return parts.join("・");
      }
      if (typeof cid === "string" && cid.startsWith("expense_")) { const val = Number(cid.slice(8)); if (Number.isFinite(val)) return "退職後の生活費 月" + (val / 10000) + "万円"; }
    }
    if (domain === "margin") {
      const snap = (variations.candidate_snapshots || []).find(x => (x.candidate_id ?? x.id) === cid);
      if (snap && snap.label) return snap.label;
    }
    if (domain === "corporate_value") {
      const cand = (variations.sensitivity || []).find(x => (x.id ?? x.candidate_id) === cid);
      if (cand && typeof cand.intrinsic_value_estimate_jpy === "number") return "企業価値の推定 " + cand.intrinsic_value_estimate_jpy.toLocaleString("ja-JP") + "円";
    }
    return cid;
  }

  function answer(st, payload, base) {
    const details = { facts: [], assumptions: [MODEL_DEFAULTS.note], candidates: [], comparison: null, judgment: [], evidence: [], trace: [], limitations: [], general_principles: generalPrinciples(st.domain), conditions: [] };
    let short = "", questions = [];
    if (payload.kind === "out_of_scope") { short = "この相談は、対応している投資判断の範囲（信用リスク／長期・退職／運用費用／企業価値）では扱えませんでした。"; }
    else if (payload.kind === "ambiguous") { short = "複数の領域にまたがる相談のようです。どの観点で見たいか教えてください。"; questions = [{ field: "consultation_type", question_ja: `対象は次のどれですか: ${payload.domains.join(" / ")}` }]; }
    else if (payload.kind === "unsupported") { short = `${payload.topics.join("・")}については、現在の計算・判断モデルでは対応していません。数値の結論は保留します。`; }
    else if (payload.kind === "confirm") {
      short = `計算の前に条件を確認します。${payload.flagged.map(f => `${f.field}: ${f.value}（${f.note}）`).join("、")}。この条件で計算してよいですか（「はい」と答えてください。違う場合は正しい値を教えてください）`;
      questions = [{ field: "confirmation", question_ja: "上記の条件で計算してよいですか" }];
      details.conditions = payload.flagged;
    }
    else if (payload.kind === "confirm_cancelled") { short = "確認中の計算を取り消しました。正しい条件を教えてください。"; }
    else if (payload.kind === "domain_switch") { short = "別の領域の相談のようです。今の相談とは分けて、新しい相談として始めますか（「はい」で新規開始）"; questions = [{ field: "domain_switch", question_ja: "新しい相談として始めますか" }]; }
    else if (payload.kind === "needs_input") {
      questions = payload.questions.slice(0, 3);
      short = `判断に必要な情報が不足しています。${questions.map((q, i) => `(${i + 1}) ${q.question_ja}`).join(" ")}`;
      details.limitations.push("情報が揃う範囲でのみ計算します。不足を推測で補うことはしません");
    } else if (payload.kind === "result") {
      const r = payload.result;
      for (const c of r.candidates || []) c.display_label = candidateDisplayLabel(c, payload.built, st.domain);
      for (const j of (r.judgment && r.judgment.candidates) || []) { const src = (r.candidates || []).find(x => x.candidate_id === j.candidate_id); if (src && src.display_label) j.display_label = src.display_label; }
      details.trace = r.trace ?? []; details.comparison = r.comparison ?? null; details.candidates = r.candidates ?? [];
      details.facts = r.known_facts ?? []; details.assumptions.push(...(r.assumptions ?? []).map(a => typeof a === "string" ? a : `${a.key}: ${JSON.stringify(a.value)}`));
      details.limitations = r.limitations ?? [];
      questions = (r.questions ?? []).slice(0, 3);
      details.conditions = summarizeConditions(payload.built?.request);
      if (r.status === "invalid_input") { short = "入力された条件に問題があり、計算できませんでした。数値の形式や範囲を見直してください。"; }
      else if (r.status === "unsupported") { short = "その条件は現在の計算モデルでは対応していません。数値の結論は保留します。"; }
      else if (r.status === "error") { short = "内部で問題が発生しました。条件を変えて、もう一度お試しください。"; }
      else if (r.status !== "ok") { short = `条件の確認が必要です。${questions.map(q => q.question_ja).join(" ")}`.trim(); }
      else short = composeConclusion(st.domain, r);
      const evMap = new Map();
      for (const c of r.candidates ?? []) {
        if (c.judgment) {
          details.judgment.push({ candidate_id: c.id, display_label: c.display_label ?? null, verdict: c.judgment.verdict, verdict_meaning: c.judgment.verdict_meaning, user_constraints_direct_check: c.user_constraints_direct_check ?? null, rules: c.judgment.rule_results.filter(x => ["violated", "fired", "not_fired"].includes(x.outcome)).map(x => ({ rule_id: x.rule_id, outcome: x.outcome, title_ja: ruleById.get(x.rule_id)?.ai_designed?.title_ja ?? null, effect: x.effect })) });
          for (const e of c.judgment.evidence_refs ?? []) evMap.set(e.principle_id + "|" + e.source_id, e);
        }
      }
      details.evidence = [...evMap.values()].slice(0, 6).map(e => ({ principle_id: e.principle_id, source_id: e.source_id, source_url: e.source_url, locator_anchor: e.locator_anchor, attribution: e.attribution }));
      if (questions.length && r.completeness === "partial") short += ` 追加で確認したい点: ${questions.map(q => q.question_ja).join(" ")}`;
    }
    return { status: payload.kind === "result" ? payload.result.status : payload.kind, short_answer_ja: short, questions, details, extraction: base.extraction, next_state: st };
  }

  function summarizeConditions(req) {
    if (!req) return [];
    const out = [];
    const push = (obj, prefix) => { for (const [k, v] of Object.entries(obj ?? {})) if (typeof v === "number" || typeof v === "boolean") out.push({ field: prefix + k, value: v }); };
    if (req.base?.common) push(req.base.common, "");
    if (req.base && req.consultation_type === "costs") push({ 元本: req.base.cost_principal_jpy, 年数: req.base.cost_years, 総リターン: req.base.cost_gross_return_pct }, "");
    push(req.user_constraints, "制約:");
    push(req.facts, "事実:");
    return out.slice(0, 14);
  }

  function composeConclusion(domain, r) {
    const cs = (r.candidates ?? []).filter(c => c.judgment);
    if (domain === "margin_risk") {
      const parts = cs.map(c => { const chk = c.user_constraints_direct_check; if (!chk) return null; return `${c.label ?? c.id}: 想定下落での維持率は${fmtPct(chk.maintenance_pct_at_stress)}で、下限${fmtPct(chk.min_maintenance_pct)}を${chk.satisfied ? "満たします" : "下回ります"}`; }).filter(Boolean);
      return parts.length ? `信用リスクの評価です。${parts.join("。")}。これは想定下落での推定で、実際の追証の断定ではありません。` : "信用リスクの評価です。計算結果は詳細を確認してください。";
    }
    if (domain === "long_term") {
      const parts = cs.map(c => { const chk = c.user_constraints_direct_check; const frac = chk?.surviving_trial_fraction; if (frac === null || frac === undefined) return null; return `${c.label ?? c.id}: 判定年齢まで持つ試行割合は${fmtPct(frac * 100)}${chk.satisfied === null ? "" : chk.satisfied ? "で、目標を満たします" : "で、目標に届きません"}`; }).filter(Boolean);
      return parts.length ? `長期の試算です。${parts.join("。")}。割合はモデル内の試行割合で、現実の確率ではありません。` : "長期の試算です。詳細を確認してください。";
    }
    if (domain === "costs") {
      const withFinal = (r.candidates ?? []).filter(c => c.calc?.final_value_jpy);
      if (withFinal.length >= 2) { const sorted = [...withFinal].sort((a, b) => b.calc.final_value_jpy - a.calc.final_value_jpy); const diff = sorted[0].calc.final_value_jpy - sorted[sorted.length - 1].calc.final_value_jpy; return `同一条件での費用比較です。最終資産の差は約${fmtYen(diff)}で、費用の低い側が算術的に有利です。ただし将来の超過収益を保証するものではありません。`; }
      return "費用の試算です。詳細を確認してください。";
    }
    if (domain === "corporate_value") {
      const parts = cs.map(c => { const chk = c.user_constraints_direct_check; if (!chk) return null; return `${c.label ?? c.id}: 価格${fmtYen(chk.price_jpy)}は、安全域を差し引いた水準${fmtYen(chk.value_times_one_minus_safety)}を${chk.satisfied ? "下回ります" : "下回りません"}`; }).filter(Boolean);
      return parts.length ? `企業価値の評価です。${parts.join("。")}。価値推定はあなたの入力に基づきます。` : "企業価値の評価です。詳細を確認してください。";
    }
    return "評価が完了しました。詳細を確認してください。";
  }

  return { submit, reset: () => newState(), newState };
}
