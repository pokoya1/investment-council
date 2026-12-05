/* Investment Council R2 — common contract helpers.
   Source: IC_R2_CONTRACT_v01.md (ChatGPT, 2026-12-05). No DOM, no network, no storage.
   Rules: never substitute 0 for an uncomputed value; non-finite numbers are never
   hidden by JSON serialization; errors are explicit via status + errors[]. */

export const STATUS = Object.freeze({
  OK: "ok", INVALID: "invalid_input", MISSING: "missing_input",
  UNSUPPORTED: "unsupported", ERROR: "error",
});

export function isFiniteNumber(v) { return typeof v === "number" && Number.isFinite(v); }

export function makeResponse(base) {
  return {
    status: STATUS.OK,
    engine_id: base.engine_id, engine_version: base.engine_version,
    model_version: base.model_version, scope: base.scope ?? null,
    inputs: base.inputs ?? null,
    assumptions: [], metrics: [], scenarios: [],
    warnings: [], missing_fields: [], limitations: [],
    reproducibility: base.reproducibility ?? { seed: null, trials: null, rng_id: null, model_version: base.model_version, environment: "node-or-browser-esm" },
    trace: [], errors: [],
  };
}

export function fail(res, status, errors, missingFields) {
  res.status = status;
  if (errors) res.errors.push(...errors);
  if (missingFields) res.missing_fields.push(...missingFields);
  res.metrics = []; res.scenarios = [];
  return res;
}

export function err(field, code, message) { return { field, code, message }; }

/* Field validators. Each returns an error object or null.
   kind: "missing" -> missing_input, "invalid" -> invalid_input. */
export function checkNumber(errors, missing, obj, field, opts = {}) {
  const v = obj?.[field];
  if (v === undefined || v === null) {
    if (opts.required) missing.push(field);
    return null;
  }
  if (!isFiniteNumber(v)) { errors.push(err(field, "not_finite", `${field} must be a finite number`)); return null; }
  if (opts.min !== undefined && v < opts.min) errors.push(err(field, "below_min", `${field} must be >= ${opts.min}`));
  if (opts.max !== undefined && v > opts.max) errors.push(err(field, "above_max", `${field} must be <= ${opts.max}`));
  if (opts.integer && !Number.isInteger(v)) errors.push(err(field, "not_integer", `${field} must be an integer`));
  return null;
}

export function decideStatus(errors, missing) {
  if (missing.length) return STATUS.MISSING;
  if (errors.length) return STATUS.INVALID;
  return STATUS.OK;
}

/* Strict threshold comparison (existing nanpin model): reaching means strictly below. */
export function thresholdFlags(ratePct, managementPct, callPct) {
  if (ratePct === null || ratePct === undefined) return { below_management: false, below_call: false, applicable: false };
  return { below_management: ratePct < managementPct, below_call: ratePct < callPct, applicable: true };
}

/* Deep-freeze-safe clone for input snapshots in responses (inputs are echoed normalized). */
export function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
