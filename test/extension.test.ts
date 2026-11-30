import { test } from "node:test";
import assert from "node:assert/strict";
import ext from "../src/extension.ts";

function harness() {
	const h: Record<string, Function> = {};
	ext({ on: (n: string, f: Function) => void (h[n] = f) });
	return h;
}

test("PI_LITELLM_BILLING=off registers nothing", () => {
	process.env.PI_LITELLM_BILLING = "off";
	assert.deepEqual(Object.keys(harness()), []);
	delete process.env.PI_LITELLM_BILLING;
});

test("handlers never throw on garbage context and return nothing", async () => {
	const h = harness();
	await h.session_start({}, {});
	await h.model_select({}, {});
	h.before_provider_request({}, {});
	h.after_provider_response({ status: 200, headers: {} }, undefined);
	assert.equal(await h.message_end({ message: { role: "assistant" } }, {}), undefined);
	assert.equal(await h.message_end({ message: { role: "user" } }, { sessionManager: { getSessionId: () => "s" } }), undefined);
	h.session_shutdown({}, {});
});

test("no UI (print/RPC): no status calls", async () => {
	const h = harness();
	let called = false;
	const ctx = { hasUI: false, ui: { setStatus() { called = true; }, notify() { called = true; } }, model: undefined, sessionManager: { getSessionId: () => "s" } };
	await h.session_start({}, ctx);
	assert.equal(called, false);
	h.session_shutdown({}, ctx);
});
