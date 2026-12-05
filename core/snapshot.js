/* Investment Council R2 — common snapshot (R2-C).
   Implements IC_R2_CONTRACT_v01.md §2: JPY, unique IDs, as_of, strict validation.
   Accounting rules enforced here:
   - Pledged cash is a designation of part of a cash account, NOT an additional asset.
   - Collateral value (post-haircut) is a valuation of pledged spot holdings, NOT an
     additional asset; it is never added to net assets.
   - Margin principal is NOT subtracted again in net assets (only margin PnL counts);
     margin principal must not be duplicated into other_liabilities.
   - Unsettled PnL / margin costs are counted once: if already reflected in cash,
     they are not counted again (reflected flags). Unknown accounting state = missing_input.
   No DOM, no network, no storage. Inputs are never mutated. */
import { STATUS, err, isFiniteNumber } from "./contracts.js";

export const SNAPSHOT_MODEL = "ic-snapshot-v1";

function isObj(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }

export function validateSnapshot(snapshot) {
  const errors = [], missing = [];
  if (!isObj(snapshot)) {
    return { status: STATUS.INVALID, errors: [err("snapshot", "not_object", "snapshot must be an object")], missing_fields: [] };
  }
  const s = snapshot;
  const MAX_VALUE = 1e15; // documented bound: beyond this, precision/overflow is not guaranteed
  if (s.as_of === undefined || s.as_of === null || s.as_of === "") missing.push("as_of");
  else if (typeof s.as_of !== "string" || Number.isNaN(Date.parse(s.as_of))) errors.push(err("as_of", "invalid_datetime", "as_of must be an ISO 8601 datetime string"));
  if (s.currency === undefined || s.currency === null) missing.push("currency");
  else if (s.currency !== "JPY") errors.push(err("currency", "unsupported_currency", "currency must be JPY in this model"));

  const arr = (v) => Array.isArray(v) ? v : [];
  const reqNum = (obj, field, path, { min, required = true, integer = false } = {}) => {
    const v = obj?.[field];
    if (v === undefined || v === null) { if (required) missing.push(path); return; }
    if (!isFiniteNumber(v)) { errors.push(err(path, "not_finite", `${path} must be a finite number`)); return; }
    if (Math.abs(v) > MAX_VALUE) errors.push(err(path, "out_of_range", `${path} exceeds the supported bound (1e15)`));
    if (integer && !Number.isInteger(v)) errors.push(err(path, "not_integer", `${path} must be an integer (the legacy engine works in integer yen/shares)`));
    if (min !== undefined && v < min) errors.push(err(path, "below_min", `${path} must be >= ${min}`));
  };
  const markByInstrument = new Map();
  const noteMark = (instrumentId, price, path) => {
    if (!instrumentId || !isFiniteNumber(price)) return;
    if (markByInstrument.has(instrumentId) && markByInstrument.get(instrumentId) !== price)
      errors.push(err(path, "inconsistent_mark_price", `instrument ${instrumentId} has contradictory mark prices in one snapshot`));
    else markByInstrument.set(instrumentId, price);
  };

  // cash accounts
  const cashIds = new Set();
  if (!Array.isArray(s.cash_accounts)) missing.push("cash_accounts");
  else s.cash_accounts.forEach((c, i) => {
    const p = `cash_accounts[${i}]`;
    if (!isObj(c) || !c.id) { errors.push(err(p, "invalid_entry", "cash account needs an id")); return; }
    if (cashIds.has(c.id)) errors.push(err(p + ".id", "duplicate_id", `duplicate cash account id: ${c.id}`));
    cashIds.add(c.id);
    reqNum(c, "balance_jpy", p + ".balance_jpy", { min: 0, integer: true });
  });

  // cash collateral designations (subset of a cash account, not extra assets)
  const pledgedByCash = new Map();
  if (s.cash_collateral !== undefined && !Array.isArray(s.cash_collateral)) errors.push(err("cash_collateral", "not_array", "cash_collateral must be an array"));
  arr(s.cash_collateral).forEach((c, i) => {
    const p = `cash_collateral[${i}]`;
    if (!isObj(c) || !c.cash_id) { errors.push(err(p, "invalid_entry", "cash collateral needs cash_id")); return; }
    if (pledgedByCash.has(c.cash_id)) errors.push(err(p + ".cash_id", "duplicate_designation", `duplicate cash collateral designation for ${c.cash_id}`));
    if (!cashIds.has(c.cash_id)) errors.push(err(p + ".cash_id", "unresolved_reference", `cash_collateral references unknown cash account: ${c.cash_id}`));
    reqNum(c, "pledged_jpy", p + ".pledged_jpy", { min: 0, integer: true });
    if (isFiniteNumber(c.pledged_jpy)) pledgedByCash.set(c.cash_id, (pledgedByCash.get(c.cash_id) ?? 0) + c.pledged_jpy);
  });
  pledgedByCash.forEach((amt, id) => {
    const acct = arr(s.cash_accounts).find(c => isObj(c) && c.id === id);
    if (acct && isFiniteNumber(acct.balance_jpy) && amt > acct.balance_jpy)
      errors.push(err("cash_collateral", "pledge_exceeds_balance", `pledged amount for ${id} exceeds its cash balance`));
  });

  // spot holdings
  const holdingIds = new Set(); const holdingById = new Map();
  if (!Array.isArray(s.spot_holdings)) missing.push("spot_holdings");
  else s.spot_holdings.forEach((h, i) => {
    const p = `spot_holdings[${i}]`;
    if (!isObj(h) || !h.id) { errors.push(err(p, "invalid_entry", "spot holding needs an id")); return; }
    if (holdingIds.has(h.id)) errors.push(err(p + ".id", "duplicate_id", `duplicate holding id: ${h.id}`));
    holdingIds.add(h.id); holdingById.set(h.id, h);
    if (!h.instrument_id) missing.push(p + ".instrument_id");
    reqNum(h, "quantity", p + ".quantity", { min: 0, integer: true });
    reqNum(h, "mark_price_jpy", p + ".mark_price_jpy", { min: 0, integer: true });
    noteMark(h.instrument_id, h.mark_price_jpy, p + ".mark_price_jpy");
  });

  // pledges of spot holdings
  const pledgedQtyByHolding = new Map();
  if (s.pledges !== undefined && !Array.isArray(s.pledges)) errors.push(err("pledges", "not_array", "pledges must be an array"));
  arr(s.pledges).forEach((pl, i) => {
    const p = `pledges[${i}]`;
    if (!isObj(pl) || !pl.holding_id) { errors.push(err(p, "invalid_entry", "pledge needs holding_id")); return; }
    if (!holdingIds.has(pl.holding_id)) errors.push(err(p + ".holding_id", "unresolved_reference", `pledge references unknown holding: ${pl.holding_id}`));
    if (pledgedQtyByHolding.has(pl.holding_id)) errors.push(err(p + ".holding_id", "duplicate_pledge", `duplicate pledge for holding: ${pl.holding_id}`));
    reqNum(pl, "pledged_quantity", p + ".pledged_quantity", { min: 0, integer: true });
    reqNum(pl, "haircut_pct", p + ".haircut_pct", { min: 0 });
    if (isFiniteNumber(pl.haircut_pct) && pl.haircut_pct > 100) errors.push(err(p + ".haircut_pct", "above_max", "haircut_pct must be <= 100"));
    if (isFiniteNumber(pl.pledged_quantity)) pledgedQtyByHolding.set(pl.holding_id, (pledgedQtyByHolding.get(pl.holding_id) ?? 0) + pl.pledged_quantity);
  });
  pledgedQtyByHolding.forEach((q, id) => {
    const h = holdingById.get(id);
    if (h && isFiniteNumber(h.quantity) && q > h.quantity)
      errors.push(err("pledges", "pledge_exceeds_quantity", `pledged quantity for ${id} exceeds holding quantity`));
  });

  // margin positions
  const posIds = new Set();
  if (s.margin_positions !== undefined && !Array.isArray(s.margin_positions)) errors.push(err("margin_positions", "not_array", "margin_positions must be an array"));
  arr(s.margin_positions).forEach((mp, i) => {
    const p = `margin_positions[${i}]`;
    if (!isObj(mp) || !mp.id) { errors.push(err(p, "invalid_entry", "margin position needs an id")); return; }
    if (posIds.has(mp.id)) errors.push(err(p + ".id", "duplicate_id", `duplicate margin position id: ${mp.id}`));
    posIds.add(mp.id);
    if (!mp.instrument_id) missing.push(p + ".instrument_id");
    if (mp.side === undefined || mp.side === null) missing.push(p + ".side");
    else if (!["long", "short"].includes(mp.side)) errors.push(err(p + ".side", "invalid_side", "side must be long or short"));
    reqNum(mp, "quantity", p + ".quantity", { min: 0, integer: true });
    reqNum(mp, "entry_price_jpy", p + ".entry_price_jpy", { min: 0, integer: true });
    reqNum(mp, "mark_price_jpy", p + ".mark_price_jpy", { min: 0, integer: true });
    noteMark(mp.instrument_id, mp.mark_price_jpy, p + ".mark_price_jpy");
  });

  // costs / unsettled: values are required; when a value is NONZERO its reflected
  // flag is also required (accounting state must be explicit). Zero is invariant.
  reqNum(s, "margin_costs_jpy", "margin_costs_jpy", { min: 0, integer: true });
  reqNum(s, "unsettled_pnl_jpy", "unsettled_pnl_jpy", { integer: true });
  if (isFiniteNumber(s.margin_costs_jpy) && s.margin_costs_jpy !== 0 && s.margin_costs_reflected === undefined) missing.push("margin_costs_reflected");
  if (isFiniteNumber(s.unsettled_pnl_jpy) && s.unsettled_pnl_jpy !== 0 && s.unsettled_reflected === undefined) missing.push("unsettled_reflected");
  for (const f of ["margin_costs_reflected", "unsettled_reflected"])
    if (s[f] !== undefined && typeof s[f] !== "boolean") errors.push(err(f, "not_boolean", `${f} must be boolean when present`));

  // other liabilities
  const liabIds = new Set();
  if (s.other_liabilities !== undefined && !Array.isArray(s.other_liabilities)) errors.push(err("other_liabilities", "not_array", "other_liabilities must be an array"));
  arr(s.other_liabilities).forEach((l, i) => {
    const p = `other_liabilities[${i}]`;
    if (!isObj(l) || !l.id) { errors.push(err(p, "invalid_entry", "liability needs an id")); return; }
    if (liabIds.has(l.id)) errors.push(err(p + ".id", "duplicate_id", `duplicate liability id: ${l.id}`));
    liabIds.add(l.id);
    reqNum(l, "balance_jpy", p + ".balance_jpy", { min: 0, integer: true });
  });

  const status = missing.length ? STATUS.MISSING : (errors.length ? STATUS.INVALID : STATUS.OK);
  return { status, errors, missing_fields: missing };
}

/* Summarize a VALID snapshot. Long positions only for net assets (contract scope);
   short positions yield net_assets_jpy = null plus a limitation note. */
export function summarizeSnapshot(snapshot) {
  const s = snapshot;
  const cash_total = (s.cash_accounts ?? []).reduce((a, c) => a + c.balance_jpy, 0);
  const cash_collateral_total = (s.cash_collateral ?? []).reduce((a, c) => a + c.pledged_jpy, 0);
  const spot_market_value = (s.spot_holdings ?? []).reduce((a, h) => a + h.quantity * h.mark_price_jpy, 0);
  const holdingById = new Map((s.spot_holdings ?? []).map(h => [h.id, h]));
  let pledged_market_value = 0, collateral_value = 0;
  for (const pl of (s.pledges ?? [])) {
    const h = holdingById.get(pl.holding_id);
    const mv = pl.pledged_quantity * h.mark_price_jpy;
    pledged_market_value += mv;
    collateral_value += Math.floor(mv * pl.haircut_pct / 100);
  }
  const positions = s.margin_positions ?? [];
  const margin_principal = positions.reduce((a, p) => a + p.quantity * p.entry_price_jpy, 0);
  const margin_pnl = positions.reduce((a, p) => a + (p.side === "long" ? (p.mark_price_jpy - p.entry_price_jpy) : (p.entry_price_jpy - p.mark_price_jpy)) * p.quantity, 0);
  const hasShort = positions.some(p => p.side === "short");
  const costsCounted = s.margin_costs_reflected ? 0 : s.margin_costs_jpy;
  const unsettledCounted = s.unsettled_reflected ? 0 : s.unsettled_pnl_jpy;
  const effective_margin = collateral_value + cash_collateral_total + Math.min(margin_pnl, 0) - costsCounted + unsettledCounted;
  const maintenance_pct = margin_principal > 0 ? (effective_margin / margin_principal) * 100 : null;
  const other_liabilities_total = (s.other_liabilities ?? []).reduce((a, l) => a + l.balance_jpy, 0);
  const net_assets = hasShort ? null
    : cash_total + spot_market_value + margin_pnl - costsCounted + unsettledCounted - other_liabilities_total;
  return {
    as_of: s.as_of, currency: "JPY",
    cash_total_jpy: cash_total,
    cash_collateral_jpy: cash_collateral_total,
    free_cash_jpy: cash_total - cash_collateral_total,
    spot_market_value_jpy: spot_market_value,
    pledged_market_value_jpy: pledged_market_value,
    collateral_value_jpy: collateral_value,
    margin_principal_jpy: margin_principal,
    margin_pnl_jpy: margin_pnl,
    effective_margin_jpy: effective_margin,
    maintenance_pct,
    other_liabilities_jpy: other_liabilities_total,
    net_assets_jpy: net_assets,
    has_short_positions: hasShort,
  };
}

/* Convert a valid snapshot to the legacy nanpin state v3 for MarginSim.
   - account.collateral = post-haircut collateral value (never added to net assets)
   - account.cash = designated margin cash (subset of cash accounts)
   - margin positions become instrument holdings whose scenario base price is the
     current mark price, so engine scenario PnL follows mark*(1-drop) with floor. */
export function snapshotToStateV3(snapshot, settings, plans = []) {
  const sum = summarizeSnapshot(snapshot);
  const instruments = (snapshot.margin_positions ?? []).map(p => ({
    id: "snap_" + p.id, code: p.instrument_id, name: p.instrument_id, type: "stock",
    planBasePrice: p.mark_price_jpy, closePrice: p.mark_price_jpy, unit: 1,
    holding: { qty: p.quantity, avgPrice: p.entry_price_jpy, side: p.side === "long" ? "buy" : "sell" },
    stages: [],
  }));
  for (const plan of plans ?? []) {
    const ins = instruments.find(i => i.code === plan.instrument_id);
    if (!ins) continue;
    ins.stages = (plan.stages ?? []).map((st, i) => ({
      id: `plan_${plan.instrument_id}_${i}`, dropPct: st.drop_pct, budget: st.budget_jpy,
      enabled: true, executed: false, execPrice: null, execQty: null, execAmount: null, reflected: false,
    }));
  }
  return {
    version: 3,
    account: {
      collateral: sum.collateral_value_jpy,
      cash: sum.cash_collateral_jpy,
      unsettledPnl: snapshot.unsettled_reflected ? null : snapshot.unsettled_pnl_jpy,
      broker: "", brokerRate: null,
    },
    positions: [],
    instruments,
    settings: {
      marginCall: settings.call_threshold_pct, management: settings.management_threshold_pct,
      minMargin: settings.minimum_margin_jpy, newMargin: settings.initial_margin_requirement_pct,
      fees: snapshot.margin_costs_reflected ? 0 : snapshot.margin_costs_jpy,
      maxDrop: settings.max_drop_pct ?? 80, step: settings.step_pct ?? 5,
      collateralMode: "same", collateralCustom: 100, scenarioType: "uniform", scenarioEndpoints: {},
      costLayer: { enabled: false, ratePct: 2.80, days: 180, includeAdmin: false },
    },
  };
}
