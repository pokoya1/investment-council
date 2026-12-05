/* Investment Council R6-A — nlu.js v2
   Limited, deterministic Japanese consultation extraction (NOT a general LLM).
   Safety rules added in v2 (from independent review):
   - signs are preserved (-4% stays -4; マイナス also handled);
   - compound amounts (1億2000万円) are read as one value;
   - a number binds only within its own clause (never across 。 or into a
     different item); explicit 不明/わからない marks the slot unknown and
     blocks binding;
   - yearly amounts convert to monthly only when the yearly marker is in the
     same clause (年額300万円 -> 月25万円);
   - totals and their breakdown are distinguished (金融資産3000万円、うち貯金
     500万円 -> investment is derived as total - savings, and recorded);
   - 高コスト is never read as low-cost;
   - decimal percentages keep their decimals (99.5% -> 0.995);
   - retractions (Xは不明) and corrections replace or clear prior values. */
export const NLU_VERSION = "2.0";

const z2h = s => s.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/，/g, ",").replace(/．/g, ".").replace(/－/g, "-").replace(/−/g, "-");
export function normalizeText(text) { return z2h(String(text ?? "")).replace(/\s+/g, " ").trim(); }

const SIGN = "(?:-|マイナス)?\\s*";
function findAmounts(text) {
  const out = []; const consumed = [];
  const push = (value, raw, index) => { out.push({ value, raw, index }); consumed.push([index, index + raw.length]); };
  // compound: X億Y万円 / X億Y万
  for (const m of text.matchAll(new RegExp(`(\\d[\\d,]*)\\s*億\\s*(\\d[\\d,]*)\\s*万(?:円)?`, "g")))
    push(parseFloat(m[1].replace(/,/g, "")) * 1e8 + parseFloat(m[2].replace(/,/g, "")) * 1e4, m[0], m.index);
  for (const m of text.matchAll(new RegExp(`${SIGN}(\\d[\\d,]*(?:\\.\\d+)?)\\s*(億円|万円|円)`, "g"))) {
    if (consumed.some(([a, b]) => m.index >= a && m.index < b)) continue;
    const mult = m[2] === "億円" ? 1e8 : m[2] === "万円" ? 1e4 : 1;
    const neg = /-|マイナス/.test(m[0].slice(0, 4));
    push((neg ? -1 : 1) * parseFloat(m[1].replace(/,/g, "")) * mult, m[0], m.index);
  }
  return out.sort((a, b) => a.index - b.index);
}
function findPcts(text) {
  const out = [];
  for (const m of text.matchAll(new RegExp(`${SIGN}(\\d[\\d,]*(?:\\.\\d+)?)\\s*(%|％|パーセント)`, "g"))) {
    const neg = /-|マイナス/.test(m[0].slice(0, 4));
    out.push({ value: (neg ? -1 : 1) * parseFloat(m[1].replace(/,/g, "")), raw: m[0], index: m.index });
  }
  return out;
}
/* forward binding inside the same clause only; then nearest backward */
function near(text, items, keyword, window = 14, kwIndex) {
  const ki = kwIndex ?? text.indexOf(keyword);
  if (ki < 0) return null;
  const kend = ki + keyword.length;
  const after = items.filter(a => a.index >= kend && a.index - kend <= window && !text.slice(kend, a.index).includes("。")).sort((x, y) => x.index - y.index)[0];
  if (after) return { ...after, distance: after.index - ki };
  let best = null;
  for (const a of items) { const d = ki - a.index; if (a.index < ki && d <= window && !text.slice(a.index + a.raw.length, ki).includes("。") && (!best || d < best.distance)) best = { ...a, distance: d }; }
  return best;
}
const slot = (value, span, extra = {}) => ({ value, source_span: span, source: "user", confidence: "high", ...extra });

const DOMAIN_KEYWORDS = {
  margin_risk: ["信用", "維持率", "追証", "建玉", "ナンピン", "保証金"],
  long_term: ["退職", "老後", "年金", "資産寿命", "取り崩", "何歳まで", "生活費"],
  costs: ["費用", "信託報酬", "コスト", "手数料", "経費率"],
  corporate_value: ["企業価値", "本源的価値", "自社株買", "安全域", "株価", "能力の輪"],
};
const UNSUPPORTED_KEYWORDS = [
  { words: ["税金", "税負担", "課税"], topic: "税金" },
  { words: ["資産配分", "配分比率", "相関"], topic: "資産配分・相関" },
  { words: ["信用込み", "信用取引込み", "借入で長期"], topic: "信用込みの長期運用" },
];
const UNKNOWN_RE = "(?:不明|わからない|分からない|未定|まだ決めていない)";
const NOUN_TO_SLOTS = { "年金": ["pension_jpy_per_year"], "株価": ["price_jpy"], "企業価値": ["intrinsic_value_estimate_jpy"], "安全域": ["margin_of_safety_pct"], "収益率": ["return_pct_per_year"], "変動率": ["volatility_pct_per_year"], "資産": ["initial_investment_jpy"], "貯金": ["initial_savings_jpy"], "貯蓄": ["initial_savings_jpy"] };

export function extractConsultation(rawText) {
  const text = normalizeText(rawText);
  const amounts = findAmounts(text);
  const pcts = findPcts(text);
  const ex = { text, domain_scores: {}, domain: null, ambiguous_domains: [], slots: {}, comparisons: {}, unknown_slots: [], corrections: [], retractions: [], derivations: [], flags: {}, unsupported_topics: [] };
  for (const [d, kws] of Object.entries(DOMAIN_KEYWORDS)) ex.domain_scores[d] = kws.filter(k => text.includes(k)).length;
  const scored = Object.entries(ex.domain_scores).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  if (scored.length && (scored.length === 1 || scored[0][1] > scored[1][1])) ex.domain = scored[0][0];
  else if (scored.length) ex.ambiguous_domains = scored.filter(([, v]) => v === scored[0][1]).map(([d]) => d);
  for (const u of UNSUPPORTED_KEYWORDS) if (u.words.some(w => text.includes(w))) ex.unsupported_topics.push(u.topic);
  if (/無視して|書き換え|上書き|ルールを変|計算結果を変|推奨して/.test(text)) ex.flags.instruction_attempt = "入力中の指示的な文言はデータとして扱い、エンジンや規則は変更しない";
  const approx = /くらい|程度|おおよそ/.test(text);
  // explicit unknowns / retractions: 「Xは不明」 blocks binding of X
  const unknownNouns = new Set();
  for (const [noun, keys] of Object.entries(NOUN_TO_SLOTS)) {
    if (new RegExp(`${noun}[^。]{0,6}${UNKNOWN_RE}`).test(text)) { unknownNouns.add(noun); for (const k of keys) { ex.unknown_slots.push(k); ex.retractions.push({ slot: k, phrase: noun + "は不明" }); } }
  }
  if (new RegExp(`生活費[^。]{0,6}${UNKNOWN_RE}`).test(text)) { const k = /退職後/.test(text) ? "retired_expense_jpy_per_month" : "working_expense_jpy_per_month"; ex.unknown_slots.push(k); ex.retractions.push({ slot: k, phrase: "生活費は不明" }); unknownNouns.add("生活費"); }

  const S = ex.slots;
  const ageCtx = [[/^(\d{1,3})\s*歳/, "current_age"], [/現在は?(\d{1,3})\s*歳/, "current_age"], [/今(\d{1,3})\s*歳/, "current_age"], [/(\d{1,3})\s*歳で退職/, "retirement_age"], [/退職は(\d{1,3})\s*歳/, "retirement_age"], [/(\d{1,3})\s*歳まで働/, "retirement_age"], [/(\d{1,3})\s*歳まで(持つ|生き|判定)/, "end_age"], [/(\d{1,3})\s*歳まで/, "end_age"], [/(\d{1,3})\s*歳から年金/, "pension_start_age"], [/年金は(\d{1,3})\s*歳から/, "pension_start_age"], [/年金開始も?(\d{1,3})\s*歳/, "pension_start_age"]];
  for (const [re, key] of ageCtx) { const m = text.match(re); if (m && !S[key]) S[key] = slot(parseInt(m[1]), m[0], { unit: "歳" }); }
  { const cm = text.match(/退職は\d{1,3}歳ではなく(\d{1,3})歳/) ?? text.match(/退職[^。]{0,10}?(\d{1,3})\s*歳に(訂正|変更)/);
    if (cm) { S.retirement_age = slot(parseInt(cm[1]), cm[0], { unit: "歳", correction: true }); ex.corrections.push({ slot: "retirement_age", value: parseInt(cm[1]), phrase: cm[0] }); } }
  const monthlyOf = (kw, a) => { if (!a) return null; const clauseStart = Math.max(text.lastIndexOf("。", a.index) + 1, a.index - 16); const yearly = /年間|年額|年あたり/.test(text.slice(clauseStart, a.index)); return { ...a, monthly_value: yearly ? a.value / 12 : a.value, converted_from_yearly: yearly }; };
  const bindMonthly = (key, kws) => { for (const kw of kws) { const a = monthlyOf(kw, near(text, amounts, kw)); if (a) { S[key] = slot(Math.round(a.monthly_value), a.raw, { unit: "円/月", ...(a.converted_from_yearly ? { converted: "年額→月額" } : {}), ...(approx ? { approximate: true } : {}) }); return; } } };
  const bindAmount = (key, kws, unit) => { for (const kw of kws) { const a = near(text, amounts, kw); if (a) { S[key] = slot(a.value, a.raw, { unit, ...(approx ? { approximate: true } : {}) }); return; } } };
  // totals vs breakdown
  { let total = near(text, amounts, "金融資産") ?? near(text, amounts, "総資産");
    if (!total) { const ai = text.indexOf("資産"); if (ai >= 0 && !(ai > 0 && "投資金融総".includes(text[ai - 1]))) total = near(text, amounts, "資産", 14, ai); }
    if (total) S.total_financial_assets_jpy = slot(total.value, total.raw, { unit: "円", ...(approx ? { approximate: true } : {}) });
    const uchi = text.match(/うち(貯金|貯蓄|預金)[^。]{0,4}?(\d[\d,]*(?:\.\d+)?)\s*(億円|万円|円)/);
    if (uchi) { const mult = uchi[3] === "億円" ? 1e8 : uchi[3] === "万円" ? 1e4 : 1; S.initial_savings_jpy = slot(parseFloat(uchi[2].replace(/,/g, "")) * mult, uchi[0], { unit: "円", breakdown: true }); } }
  if (!unknownNouns.has("資産")) bindAmount("initial_investment_jpy", ["投資資産", "運用資産", "投資に回している", "投資"], "円");
  if (S.total_financial_assets_jpy && S.initial_savings_jpy && !S.initial_investment_jpy) {
    const inv = S.total_financial_assets_jpy.value - S.initial_savings_jpy.value;
    if (inv >= 0) { S.initial_investment_jpy = slot(inv, "総資産−貯金（内訳）", { unit: "円", derived: "総資産から貯金（内数）を差し引いて分離" }); ex.derivations.push({ slot: "initial_investment_jpy", value: inv, how: "金融資産の総額から、うち貯金を差し引いた" }); }
  }
  if (!S.initial_savings_jpy && !unknownNouns.has("貯金")) bindAmount("initial_savings_jpy", ["貯金", "貯蓄", "預金"], "円");
  bindMonthly("salary_jpy_per_month", ["給料", "月収", "収入は月", "手取り月"]);
  if (!unknownNouns.has("生活費")) bindMonthly("working_expense_jpy_per_month", ["現役の生活費", "今の生活費", "現在の生活費", "生活費は月", "生活費"]);
  if (!unknownNouns.has("年金")) { const a = near(text, amounts, "年金"); if (a) { const monthlyW = /月/.test(text.slice(Math.max(0, a.index - 8), a.index)); S.pension_jpy_per_year = slot(monthlyW ? a.value * 12 : a.value, a.raw, { unit: "円/年", ...(monthlyW ? { converted: "月額→年額" } : {}) }); } }
  bindMonthly("transfer_to_investment_jpy_per_month", ["積立", "振替", "つみたて", "投資に回"]);
  { const vals = []; const re = /退職後[^。]{0,20}?(\d[\d,]*(?:\.\d+)?)\s*(億円|万円|円)/g; let m; while ((m = re.exec(text))) { const seg = text.slice(Math.max(0, m.index - 4), m.index + m[0].length + 2); const v = parseFloat(m[1].replace(/,/g, "")) * (m[2] === "億円" ? 1e8 : m[2] === "万円" ? 1e4 : 1); vals.push(/年額|年間/.test(seg) ? Math.round(v / 12) : v); }
    const uniq = [...new Set(vals)];
    if (uniq.length >= 2) { ex.comparisons.retired_expense_jpy_per_month = uniq.slice(0, 3); S.retired_expense_jpy_per_month = slot(uniq[0], "退職後の生活費（比較の第1値）", { unit: "円/月" }); }
    else if (uniq.length === 1) S.retired_expense_jpy_per_month = slot(uniq[0], "退職後の生活費", { unit: "円/月" });
    else if (!unknownNouns.has("生活費")) bindMonthly("retired_expense_jpy_per_month", ["退職後の生活費", "退職した後は", "退職後は"]); }
  const bindPct = (key, kws, unit = "%") => { for (const kw of kws) { const p = near(text, pcts, kw); if (p) { S[key] = slot(p.value, p.raw, { unit }); return; } } };
  if (!unknownNouns.has("収益率")) bindPct("return_pct_per_year", ["収益率", "リターン", "利回り"]);
  if (!unknownNouns.has("変動率")) bindPct("volatility_pct_per_year", ["変動率", "ボラティリティ", "リスクは"]);
  bindPct("inflation_pct_per_year", ["インフレ", "物価上昇"]);
  bindPct("min_maintenance_pct", ["維持率の下限", "維持率は", "下限"]);
  { let sd = null; for (const kw of ["下落", "暴落", "下げ"]) { const ki = text.indexOf(kw); if (ki >= 0) { const before = pcts.filter(p => p.index < ki && ki - p.index <= 8).sort((a, b) => b.index - a.index)[0]; if (before) { sd = before; break; } } } if (sd) S.stress_drop_pct = slot(sd.value, sd.raw, { unit: "%" }); }
  bindPct("margin_of_safety_pct", ["安全域", "安全マージン"]);
  { const m = text.match(/目標[^。]{0,8}?(\d[\d,]*(?:\.\d+)?)\s*(%|％)/); if (m) S.survival_target = slot(parseFloat(m[1]) / 100, m[0], { unit: "割合" }); }
  { const m = text.match(/(\d{1,3})\s*年間/) ?? text.match(/期間は?(\d{1,3})\s*年/); if (m && ex.domain === "costs") S.cost_years = slot(parseInt(m[1]), m[0], { unit: "年" }); }
  { const feeVals = []; const re = /(?:費用|信託報酬|コスト)[^。]{0,30}?(\d[\d,]*(?:\.\d+)?)\s*(%|％)/g; let m; while ((m = re.exec(text))) feeVals.push(parseFloat(m[1]));
    if (feeVals.length < 2 && ex.domain === "costs") { const gi = text.indexOf("総リターン"); for (const p of pcts) { if (p.value < 20 && p.value >= 0 && Math.abs(p.index - gi) > 10 && !feeVals.includes(p.value)) feeVals.push(p.value); } }
    const uniq = [...new Set(feeVals)];
    if (uniq.length >= 2) ex.comparisons.cost_fee_pct = uniq.slice(0, 3);
    else if (uniq.length === 1) S.cost_fee_pct = slot(uniq[0], "費用率", { unit: "%" });
    const g = near(text, pcts, "総リターン") ?? near(text, pcts, "リターン");
    if (g && ex.domain === "costs") S.cost_gross_return_pct = slot(g.value, g.raw, { unit: "%" });
    const principal = near(text, amounts, "元本") ?? near(text, amounts, "投資額");
    if (principal && ex.domain === "costs") S.cost_principal_jpy = slot(principal.value, principal.raw, { unit: "円" });
    const tm = text.match(/(同一指数|同じ指数|同じファンド|同一ファンド|同じ投資信託|同一の投資信託)/);
    if (tm) S.investment_target = slot(tm[1], tm[1], {}); }
  { if (!unknownNouns.has("企業価値")) { const v = near(text, amounts, "企業価値") ?? near(text, amounts, "本源的価値") ?? near(text, amounts, "価値は"); if (v) S.intrinsic_value_estimate_jpy = slot(v.value, v.raw, { unit: "円" }); }
    if (!unknownNouns.has("株価")) { const pr = near(text, amounts, "株価") ?? near(text, amounts, "価格は") ?? near(text, amounts, "現在価格"); if (pr) S.price_jpy = slot(pr.value, pr.raw, { unit: "円" }); }
    if (/自社株買/.test(text)) S.is_buyback_evaluation = slot(true, "自社株買い", {});
    if (/能力の輪の内|理解できる事業|理解している事業/.test(text)) S.within_circle_of_competence = slot(true, "能力の輪", {});
    if (/能力の輪の外|理解できない事業|理解していない事業/.test(text)) S.within_circle_of_competence = slot(false, "能力の輪の外", {}); }
  if (/近い将来に必要な(お金|資金)は[^。]{0,10}(使っていない|入れていない|分けている|別にしている)/.test(text)) S.near_term_funds_used_for_margin = slot(false, "短期資金の分離", {});
  if (/近い将来に必要な(お金|資金)を[^。]{0,6}使っている/.test(text)) S.near_term_funds_used_for_margin = slot(true, "短期資金の使用", {});
  if (/近い将来に必要な(お金|資金)は[^。]{0,10}使っていない/.test(text) || /短期資金は長期投資に入れていない/.test(text)) S.near_term_amount_in_plan_jpy = slot(0, "短期資金の分離", { unit: "円" });
  if (/総費用(まで|も)?確認済|経費率以外も確認|売買費用も含め/.test(text)) S.cost_components_complete = slot(true, "総費用の確認", {});
  if (/総費用[^。]{0,8}(確認していない|未確認|確認してない)/.test(text)) S.cost_components_complete = slot(false, "総費用は未確認", {});
  if (/高コスト(の|な)?(指数|インデックス)/.test(text)) S.is_low_cost_broad_index = slot(false, "高コストの指数商品", {});
  else if (/低コスト(の|な)?[^。]{0,8}(指数|インデックス|ファンド)|低コストで広く分散/.test(text)) S.is_low_cost_broad_index = slot(true, "低コスト指数連動", {});
  { const cm = text.match(/(生活費|年金|資産|株価|企業価値)[^。]{0,20}?(\d[\d,]*(?:\.\d+)?)\s*(億円|万円|円)に(訂正|変更)/);
    if (cm) { const mult = cm[3] === "億円" ? 1e8 : cm[3] === "万円" ? 1e4 : 1; const val = parseFloat(cm[2].replace(/,/g, "")) * mult; const map = { "生活費": /退職後/.test(text) ? "retired_expense_jpy_per_month" : "working_expense_jpy_per_month", "年金": "pension_jpy_per_year", "資産": "initial_investment_jpy", "株価": "price_jpy", "企業価値": "intrinsic_value_estimate_jpy" };
      const key = map[cm[1]]; if (key) { S[key] = slot(val, cm[0], { unit: key.includes("expense") ? "円/月" : "円", correction: true }); ex.corrections.push({ slot: key, value: val, phrase: cm[0] }); } } }
  return ex;
}
