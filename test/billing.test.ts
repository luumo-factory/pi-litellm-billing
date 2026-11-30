import { test } from "node:test";
import assert from "node:assert/strict";
import { Billing } from "../src/billing.ts";
import { RateCardStore, rootOf, DEBOUNCE_MS } from "../src/store.ts";

const info = (id: string, inp = 1e-6) => ({ model_info: { id, input_cost_per_token: inp, output_cost_per_token: 2e-6 }, litellm_params: {} });
const okFetch = (data: any[], calls: string[] = []) => async (url: string, init: any) => {
	calls.push(url + "|" + init.headers.Authorization);
	return { ok: true, status: 200, json: async () => ({ data }) };
};
const msg = () => ({ role: "assistant", content: [], usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100, cost: { input: 9, output: 9, cacheRead: 0, cacheWrite: 0, total: 18 } } });
const H = (id?: string) => (id ? { "x-litellm-model-id": id } : {});

async function mk(data = [info("A"), info("B", 3e-6)]) {
	const store = new RateCardStore(okFetch(data) as any);
	store.register("http://x", "k");
	await store.refresh("http://x");
	return { store, b: new Billing(store) };
}

test("rootOf strips trailing /v1 and slashes", () => {
	assert.equal(rootOf("http://h:4000/v1"), "http://h:4000");
	assert.equal(rootOf("http://h:4000/v1/"), "http://h:4000");
	assert.equal(rootOf("http://h:4000"), "http://h:4000");
});

test("happy path replaces cost", async () => {
	const { b } = await mk();
	b.onResponse("s", 200, H("A"));
	const r = b.onMessageEnd("s", msg())!;
	assert.ok(Math.abs((r.usage.cost as any).total - (1000e-6 + 200e-6)) < 1e-12);
	assert.equal((r.usage.cost as any).totalFromProvider, true);
});

test("fallbacks: no header, unknown id, non-assistant, no cards", async () => {
	const { b } = await mk();
	b.onResponse("s", 200, H());
	assert.equal(b.onMessageEnd("s", msg()), undefined);
	b.onResponse("s", 200, H("ZZZ"));
	assert.equal(b.onMessageEnd("s", msg()), undefined);
	b.onResponse("s", 200, H("A"));
	assert.equal(b.onMessageEnd("s", { ...msg(), role: "user" }), undefined);
	const empty = new Billing(new RateCardStore(okFetch([]) as any));
	empty.onResponse("s", 200, H("A"));
	assert.equal(empty.onMessageEnd("s", msg()), undefined);
});

test("missing price for used class leaves message alone", async () => {
	const { b } = await mk();
	const m = msg();
	m.usage.cacheRead = 10;
	b.onResponse("s", 200, H("A"));
	assert.equal(b.onMessageEnd("s", m), undefined);
});

test("retry: 429 then 200 pairs with the 200", async () => {
	const { b } = await mk();
	b.onResponse("s", 429, H("A"));
	b.onResponse("s", 200, H("B"));
	const r = b.onMessageEnd("s", msg())!;
	assert.ok(Math.abs((r.usage.cost as any).input - 3e-3) < 1e-12);
});

test("double 2xx for one message => untouched, and state resets", async () => {
	const { b } = await mk();
	b.onResponse("s", 200, H("A"));
	b.onResponse("s", 200, H("A"));
	assert.equal(b.onMessageEnd("s", msg()), undefined);
	b.onResponse("s", 200, H("A"));
	assert.ok(b.onMessageEnd("s", msg()));
});

test("stale response from a request without message (compaction) is dropped by next request", async () => {
	const { b } = await mk();
	b.onResponse("s", 200, H("B")); // compaction call, no message_end
	b.onRequest("s");
	b.onResponse("s", 200, H("A"));
	assert.ok(Math.abs((b.onMessageEnd("s", msg())!.usage.cost as any).input - 1e-3) < 1e-12);
});

test("interleaved sessions do not mix", async () => {
	const { b } = await mk();
	b.onResponse("s1", 200, H("A"));
	b.onResponse("s2", 200, H("B"));
	const r2 = b.onMessageEnd("s2", msg())!;
	const r1 = b.onMessageEnd("s1", msg())!;
	assert.ok(Math.abs((r1.usage.cost as any).input - 1e-3) < 1e-12);
	assert.ok(Math.abs((r2.usage.cost as any).input - 3e-3) < 1e-12);
	assert.equal(b.onMessageEnd("s1", msg()), undefined);
});

test("header name is case-insensitive", async () => {
	const { b } = await mk();
	b.onResponse("s", 200, { "X-LiteLLM-Model-Id": "A" });
	assert.ok(b.onMessageEnd("s", msg()));
});

test("fetch failure keeps old cards and reports once", async () => {
	let fail = false;
	const results: any[] = [];
	const store = new RateCardStore((async () => (fail ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({ data: [info("A")] }) })) as any);
	store.onRefresh = (r) => results.push(r);
	store.register("r", "k");
	assert.equal((await store.refresh("r")).ok, true);
	fail = true;
	const r = await store.refresh("r");
	assert.equal(r.ok, false);
	assert.equal(store.size, 1);
	assert.equal(results.length, 2);
	const thrower = new RateCardStore((async () => { throw new Error("boom"); }) as any);
	thrower.register("r", "k");
	assert.deepEqual(await thrower.refresh("r"), { ok: false, root: "r", error: "boom" });
	assert.equal((await thrower.refresh("nope")).ok, false);
});

test("unseen id triggers refresh, debounced to >=60s", async () => {
	let t = 1_000_000;
	const calls: string[] = [];
	const store = new RateCardStore(okFetch([info("A")], calls) as any, () => t);
	store.register("r", "k");
	const b = new Billing(store);
	await store.refresh("r");
	assert.equal(calls.length, 1);
	t += 10_000;
	b.onResponse("s", 200, H("NEW"));
	b.onMessageEnd("s", msg(), "r"); // within 60s => deferred, no immediate fetch
	await new Promise((r) => setImmediate(r));
	assert.equal(calls.length, 1);
	b.onResponse("s", 200, H("NEW2"));
	b.onMessageEnd("s", msg(), "r"); // still only one pending
	store.stop();
	t += DEBOUNCE_MS;
	b.onResponse("s", 200, H("NEW3"));
	b.onMessageEnd("s", msg(), "r"); // past debounce => immediate
	await new Promise((r) => setImmediate(r));
	assert.equal(calls.length, 2);
	assert.ok(calls[1].startsWith("r/model/info|Bearer k"));
	store.stop();
});
