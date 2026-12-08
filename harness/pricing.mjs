/**
 * USD cost estimation helpers.
 *
 * Real per-1M rates come from `pricing_usd_per_1m`. Models whose rates are all zero, and
 * models with no price on a free/local upstream (NVIDIA NIM, ollama), are priced with
 * `reference_pricing_usd_per_1m`. Those costs are SIMULATED reference costs, used only to
 * compare agents; they are not real invoices.
 */

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_REFERENCE_PRICING_USD_PER_1M = Object.freeze({
  input: 1.0,
  cache_write: 1.25,
  cache_read: 0.1,
  output: 5.0,
});

const FREE_UPSTREAM_RE = /^https?:\/\/(integrate\.api\.nvidia\.com|localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i;

export function isFreeUpstream(provider) {
  if (!provider) return false;
  if (String(provider.name || "").toLowerCase() === "ollama") return true;
  return FREE_UPSTREAM_RE.test(String(provider.upstream || ""));
}

export function normalizeRates(p) {
  const inRate = Number(p.input ?? p.input_per_1m ?? 0);
  return {
    input: inRate,
    cache_write: Number(p.cache_write ?? p.cache_write_per_1m ?? inRate),
    cache_read: Number(p.cache_read ?? p.cached_input_per_1m ?? inRate),
    output: Number(p.output ?? p.output_per_1m ?? 0),
  };
}

/**
 * Resolves the rates for a model.
 * Returns { rates, simulated } or null when the model is unknown and paid (cost stays null).
 */
export function resolveRates(modelName, pricesMap, { referenceRates = null, freeUpstream = false } = {}) {
  const p = pricesMap?.[modelName];
  if (p) {
    const rates = normalizeRates(p);
    const allZero = Object.values(rates).every((v) => v === 0);
    if (allZero && referenceRates) return { rates: normalizeRates(referenceRates), simulated: true };
    return { rates, simulated: false };
  }
  if (referenceRates && freeUpstream) return { rates: normalizeRates(referenceRates), simulated: true };
  return null;
}

/**
 * Token shape shared by trial, by_model and report rows.
 * `uncached_prompt_tokens` includes cache_creation (it is not added again).
 */
export function tokenShape(raw) {
  const prompt = Number(raw.prompt_tokens || 0);
  const cached = Number(raw.cached_tokens || 0);
  return {
    uncached_prompt_tokens: Number(raw.uncached_prompt_tokens ?? Math.max(0, prompt - cached)),
    cache_creation_tokens: Number(raw.cache_creation_tokens || 0),
    cached_tokens: cached,
    completion_tokens: Number(raw.completion_tokens || 0),
  };
}

export function costFromRates(rates, tokens) {
  const cacheCreate = Number(tokens.cache_creation_tokens || 0);
  const pureInput = Math.max(0, Number(tokens.uncached_prompt_tokens || 0) - cacheCreate);
  const cachedRead = Number(tokens.cached_tokens || 0);
  const completion = Number(tokens.completion_tokens || 0);
  const cost =
    (pureInput / 1_000_000) * rates.input +
    (cacheCreate / 1_000_000) * rates.cache_write +
    (cachedRead / 1_000_000) * rates.cache_read +
    (completion / 1_000_000) * rates.output;
  return round(cost, 6);
}

/** Backward-compatible numeric API. Returns USD or null. */
export function estimateCostUsd(modelName, tokens, pricesMap, opts = {}) {
  const r = resolveRates(modelName, pricesMap, opts);
  if (!r) return null;
  return costFromRates(r.rates, tokens);
}

/** Pricing context built once by buildPricing(). Returns { cost_usd, simulated } or null. */
export function estimateCost(modelName, tokens, pricing) {
  const r = resolveRates(modelName, pricing?.prices, pricing);
  if (!r) return null;
  return { cost_usd: costFromRates(r.rates, tokens), simulated: r.simulated };
}

export function buildPricing(cfg, pricesPath = null, provider = null) {
  const prices = { ...(cfg?.pricing_usd_per_1m || {}) };
  if (pricesPath) {
    const custom = JSON.parse(fs.readFileSync(path.resolve(pricesPath), "utf8"));
    Object.assign(prices, custom);
  }
  const ref = cfg?.reference_pricing_usd_per_1m;
  return {
    prices,
    referenceRates: ref && typeof ref === "object" ? normalizeRates(ref) : normalizeRates(DEFAULT_REFERENCE_PRICING_USD_PER_1M),
    freeUpstream: isFreeUpstream(provider || cfg?.provider),
  };
}

function round(n, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}
