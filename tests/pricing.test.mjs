import test from "node:test";
import assert from "node:assert/strict";

import { buildPricing, estimateCost } from "../harness/pricing.mjs";

const cfg = {
  pricing_usd_per_1m: {
    "nvidia/nemotron-3-ultra-550b-a55b": { input: 0, cache_write: 0, cache_read: 0, output: 0 },
    "paid-model": { input: 2, cache_write: 2.5, cache_read: 0.2, output: 10 },
  },
  reference_pricing_usd_per_1m: { input: 1.0, cache_write: 1.25, cache_read: 0.1, output: 5.0 },
  provider: { name: "openai", upstream: "https://integrate.api.nvidia.com/v1" },
};
const tokens = { prompt_tokens: 1_000_000, uncached_prompt_tokens: 600_000, cache_creation_tokens: 200_000, cached_tokens: 400_000, completion_tokens: 100_000 };

test("zero-priced and unpriced NIM models use simulated reference pricing", () => {
  const pricing = buildPricing(cfg);
  // pure input 400k*1 + cache write 200k*1.25 + cache read 400k*0.1 + output 100k*5
  const free = estimateCost("nvidia/nemotron-3-ultra-550b-a55b", tokens, pricing);
  assert.equal(free.simulated, true);
  assert.equal(free.cost_usd, 1.19);
  const unknown = estimateCost("nvidia/unknown-model", tokens, pricing);
  assert.equal(unknown.simulated, true);
  assert.equal(unknown.cost_usd, 1.19);
});

test("real non-zero prices win and unknown paid models stay null", () => {
  const pricing = buildPricing({ ...cfg, provider: { name: "anthropic", upstream: "https://api.anthropic.com" } });
  const paid = estimateCost("paid-model", tokens, pricing);
  assert.equal(paid.simulated, false);
  assert.equal(paid.cost_usd, 2.38);
  assert.equal(estimateCost("nvidia/unknown-model", tokens, pricing), null);
});
