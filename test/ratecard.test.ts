import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEntry, parseModelInfo, computeCost, pick } from "../src/ratecard.ts";

const entry = (lp: any, mi: any) => ({ litellm_params: lp, model_info: { id: "m1", ...mi } });

test("precedence: litellm_params 0.0 beats model_info; null/undefined fall through", () => {
	assert.equal(pick({ a: 0 }, { a: 5 }, "a"), 0);
	assert.equal(pick({ a: null }, { a: 5 }, "a"), 5);
	assert.equal(pick({}, { a: 5 }, "a"), 5);
	assert.equal(pick({}, { a: null }, "a"), null);
	const c = parseEntry(entry({ input_cost_per_token: 0, output_cost_per_token: 0 }, { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 }))!;
	assert.equal(computeCost(c, { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 })!.total, 0);
});

test("basic cost = tokens x rates", () => {
	const c = parseEntry(entry({}, { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1e-7, cache_creation_input_token_cost: 2.5e-6 }))!;
	const r = computeCost(c, { input: 100, output: 10, cacheRead: 1000, cacheWrite: 40 })!;
	assert.ok(Math.abs(r.input - 2e-4) < 1e-12);
	assert.ok(Math.abs(r.output - 1e-4) < 1e-12);
	assert.ok(Math.abs(r.cacheRead - 1e-4) < 1e-12);
	assert.ok(Math.abs(r.cacheWrite - 1e-4) < 1e-12);
	assert.ok(Math.abs(r.total - 5e-4) < 1e-12);
});

const tiered = () => parseEntry(entry({}, {
	input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, cache_read_input_token_cost: 1e-7,
	input_cost_per_token_above_200k_tokens: 2e-6, output_cost_per_token_above_200k_tokens: 3e-6,
	input_cost_per_token_above_128k_tokens: 1.5e-6, input_cost_per_token_above_272k_tokens_priority: 9,
}))!;

test("tiers: strictly greater than threshold, highest wins, unpriced classes inherit base", () => {
	const c = tiered();
	assert.deepEqual(c.tiers.map((t) => t.above), [128000, 200000]);
	assert.equal(computeCost(c, { input: 128000, output: 1, cacheRead: 0, cacheWrite: 0 })!.input, 128000 * 1e-6); // boundary: base
	assert.equal(computeCost(c, { input: 128001, output: 1, cacheRead: 0, cacheWrite: 0 })!.input, 128001 * 1.5e-6);
	assert.equal(computeCost(c, { input: 200000, output: 1, cacheRead: 0, cacheWrite: 0 })!.input, 200000 * 1.5e-6);
	const hi = computeCost(c, { input: 100000, output: 10, cacheRead: 100001, cacheWrite: 0 })!; // prompt includes cacheRead
	assert.equal(hi.input, 100000 * 2e-6);
	assert.equal(hi.output, 10 * 3e-6);
	assert.equal(hi.cacheRead, 100001 * 1e-7); // inherited
	// 128k tier prices only input; output inherits base
	assert.equal(computeCost(c, { input: 130000, output: 10, cacheRead: 0, cacheWrite: 0 })!.output, 10 * 2e-6);
});

test("cache write 1h part", () => {
	const c = parseEntry(entry({}, { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6, cache_creation_input_token_cost: 1e-6, cache_creation_input_token_cost_above_1hr: 2e-6 }))!;
	const r = computeCost(c, { input: 0, output: 0, cacheRead: 0, cacheWrite: 100, cacheWrite1h: 40 })!;
	assert.ok(Math.abs(r.cacheWrite - (60e-6 + 80e-6)) < 1e-12);
});

test("missing price for a used class => undefined; unused class is fine", () => {
	const c = parseEntry(entry({}, { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 }))!;
	assert.equal(computeCost(c, { input: 1, output: 1, cacheRead: 5, cacheWrite: 0 }), undefined);
	assert.ok(computeCost(c, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }));
});

test("parseModelInfo: keyed by model_info.id, skips unpriced/idless; garbage input", () => {
	const m = parseModelInfo({ data: [entry({}, { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 }), { model_info: { id: "x" } }, { model_info: { input_cost_per_token: 1 } }] });
	assert.deepEqual([...m.keys()], ["m1"]);
	assert.equal(parseModelInfo(null).size, 0);
	assert.equal(parseModelInfo({ data: "x" }).size, 0);
});
