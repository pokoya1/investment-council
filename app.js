/* Investment Council R6 — consultation PWA app.
   All computation runs locally in this page. Nothing is sent or stored. */
import { createAnalyzer } from "./core/orchestrator.js";
import { createConsultationSession } from "./core/consultation.js";
import { simulateMarginStress } from "./core/margin_engine.js";
import { comparePortfolioStrategies, simulatePortfolio } from "./core/portfolio_engine.js";
import { evaluateDecision, costImpact } from "./core/decision_engine.js";

const SAMPLES = {
  long: "現在50歳、65歳で退職、年金は65歳から年200万円。今の生活費は月32万円、退職後は月26万円。投資資産800万円、貯金200万円、月収45万円、毎月6万円を積立。収益率は年5%、変動率13%、インフレ1%。95歳まで持つか見たい。目標は80%。短期資金は長期投資に入れていない。低コストのインデックスファンドです",
  cost: "同じ指数のファンドで、費用0.2%と0.9%を比較したい。元本500万円、20年間、総リターン6%。総費用まで確認済みです",
  value: "企業価値は1株1500円と推定しています。株価は1050円。安全域は25%ほしい。この事業は理解できる事業です",
  margin: "信用取引の維持率が心配です。株価が30%下落しても、維持率は100%以上を保ちたい。近い将来に必要なお金は使っていない",
};
const FIXTURE_SNAPSHOT = {"as_of": "2026-12-05T00:00:00+09:00", "cash_accounts": [{"balance_jpy": 1000000, "id": "cash1", "role": "cash"}], "cash_collateral": [{"cash_id": "cash1", "pledged_jpy": 500000}], "currency": "JPY", "margin_costs_jpy": 0, "margin_positions": [{"entry_price_jpy": 1000, "id": "margin1", "instrument_id": "TEST-B", "mark_price_jpy": 900, "quantity": 2000, "side": "long"}], "other_liabilities": [], "pledges": [{"haircut_pct": 80, "holding_id": "spot1", "pledged_quantity": 10000}], "spot_holdings": [{"id": "spot1", "instrument_id": "TEST-A", "mark_price_jpy": 1000, "quantity": 10000}], "unsettled_pnl_jpy": 0};
const FIXTURE_SETTINGS = {"call_threshold_pct": 20, "initial_margin_requirement_pct": 31, "management_threshold_pct": 25, "minimum_margin_jpy": 300000};

const $ = id => document.getElementById(id);
const log = $("log"), form = $("form"), input = $("input"), btnSend = $("btn-send"), busy = $("busy"), errorBox = $("error");
let session = null, state = null, busyFlag = false;
// During a version upgrade a stale page can briefly pair with new scripts.
// If essential elements are missing, reload once instead of failing.
if ([form, input, btnSend, log].some(e => !e)) {
  try { if (!sessionStorage.getItem("ic-mixed-reload")) { sessionStorage.setItem("ic-mixed-reload", "1"); location.reload(); } } catch { /* ignore */ }
}
const on = (id, ev, fn) => { const e = typeof id === "string" ? $(id) : id; if (e) e.addEventListener(ev, fn); };

async function init() {
  const ruleset = window.__IC_RULESET__ ?? await (await fetch("core/rules.json")).json();
  const analyzer = createAnalyzer({ simulateMarginStress, comparePortfolioStrategies, simulatePortfolio, evaluateDecision, costImpact, ruleset });
  session = createConsultationSession({ analyzeConsultation: analyzer.analyzeConsultation, ruleset });
  state = session.newState();
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    try { await navigator.serviceWorker.register("sw.js"); } catch { /* offline support is best-effort */ }
  }
}
init().catch(() => { errorBox.hidden = false; errorBox.textContent = "読み込みに失敗しました。再読み込みしてください。"; });

function el(tag, text, cls) { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; }
function addUser(text) { const d = el("div", undefined, "msg user"); d.textContent = text; log.appendChild(d); }
function fmtVal(v) { if (typeof v === "number") return Math.abs(v) >= 10000 ? `${Math.round(v).toLocaleString()}円` : String(v); return String(v); }

function renderAnswer(r) {
  const box = el("div", undefined, "msg bot");
  const statusJa = { ok: "回答", needs_input: "確認したいこと", confirm: "条件の確認", unsupported: "未対応", out_of_scope: "対象外", domain_switch: "相談の切り分け", invalid_input: "入力の確認", error: "エラー" }[r.status] ?? r.status;
  box.appendChild(el("div", statusJa, "status"));
  box.appendChild(el("div", r.short_answer_ja));
  const cands = (r.details?.candidates ?? []).filter(c => c.calc && !c.rejected_reason);
  if (cands.length >= 2) {
    const table = document.createElement("table");
    const head = document.createElement("tr");
    ["候補", "主な指標", "利用者条件"].forEach(h => head.appendChild(el("th", h)));
    table.appendChild(head);
    for (const c of cands) {
      const tr = document.createElement("tr");
      tr.appendChild(el("td", c.display_label ?? c.label ?? c.id));
      const chk = c.user_constraints_direct_check ?? {};
      const metric = chk.maintenance_pct_at_stress !== undefined ? `維持率 ${chk.maintenance_pct_at_stress}%（下落${chk.stress_drop_pct}%時）`
        : chk.surviving_trial_fraction !== undefined && chk.surviving_trial_fraction !== null ? `持つ割合 ${(chk.surviving_trial_fraction * 100).toFixed(1)}%`
        : c.calc.final_value_jpy ? `最終資産 ${fmtVal(c.calc.final_value_jpy)}` : "―";
      tr.appendChild(el("td", metric));
      const td = el("td", chk.satisfied === null || chk.satisfied === undefined ? "―" : chk.satisfied ? "満たす" : "満たさない");
      td.className = chk.satisfied ? "verdict-ok" : chk.satisfied === false ? "verdict-bad" : "";
      tr.appendChild(td);
      table.appendChild(tr);
    }
    box.appendChild(table);
  }
  if (r.questions?.length && r.status !== "ok") {
    const q = el("div", undefined, "note");
    q.textContent = "続けて入力欄に答えてください。";
    box.appendChild(q);
  }
  const det = document.createElement("details");
  det.appendChild(el("summary", "根拠・計算条件"));
  const body = el("div");
  if (r.details?.conditions?.length) body.appendChild(el("p", "今回の条件: " + r.details.conditions.map(c => `${c.field}=${fmtVal(c.value)}`).join("、"), "note"));
  for (const j of r.details?.judgment ?? []) body.appendChild(el("p", `${j.display_label ?? j.candidate_id}: 判定 ${j.verdict}（${j.verdict_meaning ?? ""}）`, "note"));
  for (const e of r.details?.evidence ?? []) {
    const p = el("p", undefined, "note");
    p.appendChild(document.createTextNode(`出典 ${e.principle_id} / ${e.source_id} `));
    if (e.source_url) { const a = document.createElement("a"); a.href = e.source_url; a.textContent = "原典"; a.target = "_blank"; a.rel = "noopener"; p.appendChild(a); }
    body.appendChild(p);
  }
  for (const l of r.details?.limitations ?? []) body.appendChild(el("p", l, "note"));
  for (const a of r.details?.assumptions ?? []) body.appendChild(el("p", typeof a === "string" ? a : JSON.stringify(a), "note"));
  det.appendChild(body);
  box.appendChild(det);
  log.appendChild(box);
  box.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function submit(text) {
  if (busyFlag || !session) return;
  busyFlag = true; btnSend.disabled = true; busy.hidden = false; errorBox.hidden = true;
  try {
    await new Promise(r => setTimeout(r, 30));
    const r = session.submit(text, state);
    state = r.next_state;
    renderAnswer(r);
  } catch (e) {
    errorBox.hidden = false; errorBox.textContent = "問題が発生しました。もう一度お試しください。";
  } finally {
    busyFlag = false; btnSend.disabled = false; busy.hidden = true;
  }
}
on(form, "submit", ev => {
  ev.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  addUser(text);
  input.value = "";
  submit(text);
});
document.querySelectorAll(".sample").forEach(b => b.addEventListener("click", () => { if (input) { input.value = SAMPLES[b.dataset.sample]; input.focus(); } }));
on("btn-new", "click", () => {
  if (!session) return;
  state = session.reset();
  log.replaceChildren(); input.value = ""; errorBox.hidden = true;
  for (const i of document.querySelectorAll("#margin-box input")) { if (i.type === "checkbox") i.checked = false; else i.value = ""; }
  $("margin-status").textContent = "";
});
on("btn-margin-toggle", "click", () => { const mb = $("margin-box"); if (mb) mb.hidden = !mb.hidden; });
on("btn-sample-margin", "click", () => {
  const set = (id, v) => { $(id).value = v; };
  set("m-asof", "2026-01-01"); set("m-cash", 1000000); set("m-collateral", 500000);
  set("m-costs", 0); $("m-costs-reflected").checked = false;
  set("m-unsettled", 0); $("m-unsettled-reflected").checked = false;
  set("m-spot-code", "TEST-A"); set("m-spot-qty", 10000); set("m-spot-pledged", 10000); set("m-spot-haircut", 80); set("m-spot-price", 1000);
  set("m-pos-code", "TEST-B"); set("m-pos-qty", 2000); set("m-pos-avg", 1000); set("m-pos-mark", 900);
  set("m-set-min", 300000); set("m-set-mgmt", 25); set("m-set-call", 20); set("m-set-init", 31);
  $("margin-status").textContent = "架空サンプルを入れました（架空の銘柄・数値です。実口座の条件ではありません）。内容を確認して「この明細を使う」を押してください。";
});
on("btn-apply-margin", "click", () => {
  if (!state) return;
  const num = id => { const v = $(id).value; return v === "" ? null : Number(v); };
  const missing = [];
  const cash = num("m-cash"), col = num("m-collateral");
  if (!$("m-asof").value) missing.push("価格基準日");
  if (cash === null) missing.push("現金総額");
  if (col === null) missing.push("保証金現金");
  const setMin = num("m-set-min"), setMgmt = num("m-set-mgmt"), setCall = num("m-set-call"), setInit = num("m-set-init");
  if (setMin === null) missing.push("最低保証金");
  if (setMgmt === null) missing.push("管理水準");
  if (setCall === null) missing.push("追証水準");
  if (setInit === null) missing.push("新規建て必要比率");
  const spotTouched = ["m-spot-code","m-spot-qty","m-spot-pledged","m-spot-haircut","m-spot-price"].some(id => $(id).value !== "");
  let spot = null, pledge = null;
  if (spotTouched) {
    const code = $("m-spot-code").value.trim(), qty = num("m-spot-qty"), pledged = num("m-spot-pledged"), haircut = num("m-spot-haircut"), price = num("m-spot-price");
    if (!code) missing.push("現物の銘柄コード");
    if (qty === null) missing.push("現物の保有数量");
    if (pledged === null) missing.push("代用指定数量");
    if (haircut === null) missing.push("掛目");
    if (price === null) missing.push("現物の時価");
    if (!missing.length) {
      if (pledged > qty) { $("margin-status").textContent = "代用指定数量が保有数量を超えています。"; return; }
      spot = { id: "spot1", instrument_id: code, quantity: qty, mark_price_jpy: price };
      pledge = { holding_id: "spot1", pledged_quantity: pledged, haircut_pct: haircut };
    }
  }
  const posTouched = ["m-pos-code","m-pos-qty","m-pos-avg","m-pos-mark"].some(id => $(id).value !== "");
  let pos = null;
  if (posTouched) {
    const code = $("m-pos-code").value.trim(), qty = num("m-pos-qty"), avg = num("m-pos-avg"), mark = num("m-pos-mark");
    if (!code) missing.push("建玉の銘柄コード");
    if (qty === null) missing.push("建玉の数量");
    if (avg === null) missing.push("建玉の平均単価");
    if (mark === null) missing.push("建玉の時価");
    if (!missing.length) pos = { id: "margin1", instrument_id: code, side: "long", quantity: qty, entry_price_jpy: avg, mark_price_jpy: mark };
  }
  if (missing.length) { $("margin-status").textContent = "未入力のため計算できません: " + missing.join("、") + "（空欄は0とは扱いません）"; return; }
  if (col > cash) { $("margin-status").textContent = "保証金現金が現金総額を超えています。"; return; }
  if (spot && pos && spot.instrument_id === pos.instrument_id && spot.mark_price_jpy !== pos.mark_price_jpy) {
    $("margin-status").textContent = "同じ銘柄で現物と建玉の時価が一致しません。同じ時点の価格にそろえてください。"; return;
  }
  const costs = num("m-costs"), unsettled = num("m-unsettled");
  const snap = {
    as_of: $("m-asof").value + "T00:00:00+09:00", currency: "JPY",
    cash_accounts: [{ id: "cash1", role: "cash", balance_jpy: cash }],
    cash_collateral: col > 0 ? [{ cash_id: "cash1", pledged_jpy: col }] : [],
    spot_holdings: spot ? [spot] : [], pledges: pledge ? [pledge] : [], margin_positions: pos ? [pos] : [], other_liabilities: [],
    margin_costs_jpy: costs ?? 0, margin_costs_reflected: $("m-costs-reflected").checked,
    unsettled_pnl_jpy: unsettled ?? 0, unsettled_reflected: $("m-unsettled-reflected").checked
  };
  state.structured.snapshot = snap;
  state.structured.settings = { minimum_margin_jpy: setMin, management_threshold_pct: setMgmt, call_threshold_pct: setCall, initial_margin_requirement_pct: setInit };
  $("margin-status").textContent = "明細を受け付けました。入力した条件そのままで計算します。このまま相談文を送信してください。";
});
