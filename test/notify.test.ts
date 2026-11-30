import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldNotify } from "../src/notify.ts";

test("notify on first result and state changes only", () => {
	assert.equal(shouldNotify("unknown", "ok"), true);
	assert.equal(shouldNotify("unknown", "failed"), true);
	assert.equal(shouldNotify("ok", "ok"), false);
	assert.equal(shouldNotify("failed", "failed"), false);
	assert.equal(shouldNotify("ok", "failed"), true);
	assert.equal(shouldNotify("failed", "ok"), true);
});
