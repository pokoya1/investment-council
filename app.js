/* Investment Council v0.1 Beta UI. All user text is rendered with textContent only. */
(function () {
  "use strict";
  var DATA = null, engine = null, lastPacket = null, commonPrompt = "";
  var SAMPLES = [
    "信託報酬が高い投資信託と、低コストのインデックスファンドを比較したい",
    "NASDAQ100や全世界株式など、指数の集中と分散はどう考えればよいですか",
    "信用取引で買った株が暴落したらどうなりますか。追証や強制売却が心配です",
    "自社株買いは株主にとって良いことですか"
  ];
  function el(id) { return document.getElementById(id); }
  function t(tag, text, cls) { var n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; }
  function safeLink(url) {
    if (!/^https:\/\//.test(url || "")) return null;
    var a = document.createElement("a"); a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = "原典を開く"; return a;
  }
  function loadJSON(name) { return fetch("./data/" + name).then(function (r) { if (!r.ok) throw new Error(name); return r.json(); }); }

  Promise.all([loadJSON("principles.json"), loadJSON("investor_registry.json"), loadJSON("topic_map.json"),
    loadJSON("comparison_rules.json"), loadJSON("principle_intents.json"),
    fetch("./data/common_prompt.txt").then(function (r) { return r.text(); })])
    .then(function (res) {
      DATA = { principles: res[0], registry: res[1], topicMap: res[2], comparisonRules: res[3], intentIndex: res[4] };
      commonPrompt = res[5];
      engine = window.ICEngine.createEngine(DATA);
      var counts = res[0].counts || {};
      el("counts").textContent = "収録: 原則 " + (counts.total || res[0].principles.length) + "件（独立検索対象 " + (counts.eligible || "") + "件＋補助 " + (counts.supplemental || "") + "件）｜知識データ " + res[0].version + "｜対象投資家: バフェット／ボーグル";
      var box = el("samples");
      SAMPLES.forEach(function (s) { var b = t("button", s); b.type = "button"; b.addEventListener("click", function () { el("q").value = s; runSearch(); }); box.appendChild(b); });
    })
    .catch(function () { el("counts").textContent = "データの読み込みに失敗しました。通信環境を確認して再読み込みしてください。"; });

  function runSearch() {
    var out = el("out"); out.textContent = "";
    if (!engine) { out.appendChild(t("div", "データを読み込み中です。少し待ってから再度お試しください。", "gap")); return; }
    var packet = engine.search(el("q").value);
    lastPacket = packet.ok ? packet : null;
    if (!packet.ok) { out.appendChild(t("div", packet.message, "gap")); return; }
    out.appendChild(t("p", "認識テーマ: " + (packet.detected_topics.map(function (x) { return x.topic_id + " " + x.name_ja; }).join(" / ") || "なし"), "hint"));
    Object.keys(packet.results_by_investor).forEach(function (k) {
      var r = packet.results_by_investor[k];
      out.appendChild(t("h2", r.investor.display_name + "（" + k + "）の関連原則"));
      if (!r.cards.length) out.appendChild(t("div", "根拠不足：関連する原則カードが見つかりませんでした。", "gap"));
      r.cards.forEach(function (c) {
        var card = t("div", null, "card");
        var h = t("h3", "[" + c.card.principle_id + "] " + c.card.title_ja + " ");
        h.appendChild(t("span", "関連度 " + c.score, "score")); card.appendChild(h);
        card.appendChild(t("div", c.card.principle_ja));
        card.appendChild(t("div", "選定理由: " + c.reason, "small"));
        var det = document.createElement("details"); det.appendChild(t("summary", "適用条件・例外・反証・出典"));
        var body = t("div", null, "small");
        body.appendChild(t("div", "解釈区分: " + c.card.interpretation_type + "（explicit=本人の明言に基づく／synthesis=AIの統合・応用）／確信度: " + c.card.confidence + "（根拠の強さであり予測確率ではありません）"));
        body.appendChild(t("div", "適用対象: " + (c.card.applicability.audience || "")));
        body.appendChild(t("div", "条件: " + (c.card.applicability.conditions || []).join(" ")));
        body.appendChild(t("div", "例外: " + (c.card.applicability.exceptions || []).join(" ")));
        body.appendChild(t("div", "反証・注意: " + (c.card.counterpoints || []).join(" ")));
        c.card.evidence.forEach(function (e) {
          var line = t("div", null, "src");
          line.appendChild(document.createTextNode("出典: " + e.source_id + "（" + (e.subject_year || "") + "年／著者: " + (e.attribution || "") + "）／位置: " + (e.locator_display || "") + "／根拠要約: " + e.evidence_summary_ja + " "));
          var a = safeLink(e.source_url); if (a) line.appendChild(a);
          body.appendChild(line);
        });
        det.appendChild(body); card.appendChild(det); out.appendChild(card);
      });
      r.supplemental.forEach(function (s) {
        var card = t("div", null, "card");
        card.appendChild(t("div", "補助原則 [" + s.card.principle_id + "] " + s.card.title_ja + "（" + s.for_principle_id + " の補強のみ。独立の根拠として数えません）", "small"));
        s.card.evidence.forEach(function (e) {
          var line = t("div", null, "src");
          line.appendChild(document.createTextNode("出典: " + e.source_id + "／位置: " + (e.locator_display || "") + " "));
          var a = safeLink(e.source_url); if (a) line.appendChild(a);
          card.appendChild(line);
        });
        out.appendChild(card);
      });
    });
    if (packet.comparison) {
      out.appendChild(t("h2", "共通点・相違点（AIによる整理）"));
      packet.comparison.common.forEach(function (c) {
        out.appendChild(t("div", "共通: " + c.theme + "（根拠: " + Object.keys(c.matched_by_investor).map(function (k) { return k + "=" + c.matched_by_investor[k].join("/"); }).join(", ") + "）", "card"));
      });
      packet.comparison.differences.forEach(function (d) {
        var card = t("div", null, "card"); card.appendChild(t("div", "相違: " + d.theme));
        d.sides.forEach(function (sd) { card.appendChild(t("div", sd.investor_id + ": " + sd.statement + "（" + sd.matched_principle_ids.join(", ") + "）", "small")); });
        out.appendChild(card);
      });
      if (packet.comparison.unavailable_reason) out.appendChild(t("div", packet.comparison.unavailable_reason, "gap"));
    }
    if (packet.coverage_gaps.length) {
      out.appendChild(t("h2", "未確認・不足"));
      var g = t("div", null, "gap");
      packet.coverage_gaps.forEach(function (x) { g.appendChild(t("div", "・" + x)); });
      out.appendChild(g);
    }
  }

  el("run").addEventListener("click", runSearch);
  el("clear").addEventListener("click", function () {
    el("q").value = ""; el("out").textContent = ""; el("prompt").value = ""; el("answer").value = ""; el("answerView").textContent = ""; lastPacket = null;
  });
  el("mk").addEventListener("click", function () {
    if (!lastPacket) { el("prompt").value = "（先に検索を実行してください）"; return; }
    el("prompt").value = engine.buildPrompt(lastPacket, commonPrompt);
  });
  function download(name, text, type) {
    var blob = new Blob([text], { type: type || "text/plain;charset=utf-8" });
    var a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }
  el("cp").addEventListener("click", function () {
    var txt = el("prompt").value;
    if (!txt) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () { el("cp").textContent = "コピーしました"; setTimeout(function () { el("cp").textContent = "プロンプトをコピー"; }, 2000); },
        function () { el("prompt").select(); });
    } else { el("prompt").select(); }
  });
  el("dl").addEventListener("click", function () { if (el("prompt").value) download("investment-council-prompt.txt", el("prompt").value); });
  function usedIds() {
    var ids = []; if (!lastPacket) return ids;
    Object.values(lastPacket.results_by_investor).forEach(function (r) { r.cards.forEach(function (c) { ids.push(c.card.principle_id); }); });
    return ids;
  }
  el("saveRec").addEventListener("click", function () {
    var rec = ["【相談】", el("q").value, "", "【使用した原則ID】", usedIds().join(", ") || "（なし）", "", "【AI回答（貼り付け）】", el("answer").value, "", "【感想】", ""].join("\n");
    download("investment-council-record.txt", rec);
  });
  el("saveJson").addEventListener("click", function () {
    var rec = { query: el("q").value, answer: el("answer").value, used_principle_ids: usedIds(), note: "" };
    download("investment-council-record.json", JSON.stringify(rec, null, 2), "application/json");
  });
  el("answer").addEventListener("input", function () {
    var v = el("answerView"); v.textContent = "";
    if (el("answer").value.trim()) { var c = t("div", el("answer").value, "card"); v.appendChild(t("h2", "貼り付けた回答（この画面内のみ表示）")); v.appendChild(c); }
  });
  var deferred = null;
  window.addEventListener("beforeinstallprompt", function (e) { e.preventDefault(); deferred = e; el("install").hidden = false; });
  el("install").addEventListener("click", function () { if (deferred) { deferred.prompt(); deferred.userChoice.then(function () { deferred = null; el("install").hidden = true; }); } });
  if ("serviceWorker" in navigator && navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener("controllerchange", function () { el("upd").textContent = "新しい版が有効になりました。必要に応じて再読み込みしてください。"; });
  }
})();
