// Pi wiring: LiteLLM becomes the source of truth for usage.cost. See README.md.
import { Billing } from "./billing.ts";
import { shouldNotify } from "./notify.ts";
import { rootOf, RateCardStore, type RefreshResult } from "./store.ts";

const KEY = "litellm-billing";

export default function (pi: any): void {
	if (/^(off|0|false|disabled)$/i.test(process.env.PI_LITELLM_BILLING ?? "")) return;

	const store = new RateCardStore((url, init) => fetch(url, init));
	const billing = new Billing(store);
	let ui: any; // latest ctx.ui, only when a UI exists (not in print/RPC without UI)
	let state: "unknown" | "ok" | "failed" = "unknown";
	let lastError = "";

	const render = () => {
		try {
			if (!ui) return;
			if (state === "ok") ui.setStatus(KEY, `$ LiteLLM billing ✓ ${store.size} cards`);
			else if (state === "failed") ui.setStatus(KEY, store.size > 0 ? `$ LiteLLM billing ! refresh failed (${lastError}), ${store.size} cached cards` : `$ LiteLLM billing – off (${lastError})`);
			else ui.setStatus(KEY, undefined);
		} catch {}
	};

	store.onRefresh = (r: RefreshResult) => {
		const next = r.ok ? "ok" : "failed";
		const notify = shouldNotify(state, next);
		state = next;
		if (!r.ok) lastError = r.error;
		try {
			if (notify) ui?.notify?.(r.ok ? `LiteLLM billing: ${store.size} rate cards loaded from ${r.root}` : `LiteLLM billing: no rate cards from ${r.root} (${r.error}); using models.json cost`, r.ok ? "info" : "warning");
		} catch {}
		render();
	};

	/** Register the current model's LiteLLM root; returns the root, or undefined if unusable. */
	const register = async (ctx: any, model: any): Promise<string | undefined> => {
		try {
			if (!model) return undefined;
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (!auth?.ok || !auth.apiKey) return undefined;
			const base = auth.baseUrl ?? model.baseUrl;
			if (!base) return undefined;
			const root = rootOf(base);
			store.register(root, auth.apiKey);
			return root;
		} catch {
			return undefined;
		}
	};

	const rootFor = async (ctx: any, model: any) => {
		const root = await register(ctx, model);
		if (root) store.startHourly();
		return root;
	};

	const session = (ctx: any): string | undefined => {
		try {
			return ctx.sessionManager.getSessionId();
		} catch {
			return undefined;
		}
	};

	const init = async (ctx: any) => {
		try {
			ui = ctx.hasUI ? ctx.ui : undefined;
			render();
			const root = await rootFor(ctx, ctx.model);
			if (root) await store.refresh(root);
		} catch {}
	};

	pi.on("session_start", (_e: any, ctx: any) => init(ctx));
	pi.on("model_select", async (e: any, ctx: any) => {
		try {
			ui = ctx.hasUI ? ctx.ui : undefined;
			const root = await rootFor(ctx, e.model);
			if (root && store.size === 0) await store.refresh(root);
		} catch {}
	});
	pi.on("session_shutdown", () => {
		try {
			store.stop();
			ui?.setStatus?.(KEY, undefined);
		} catch {}
	});

	pi.on("before_provider_request", (_e: any, ctx: any) => {
		try {
			const s = session(ctx);
			if (s) billing.onRequest(s);
		} catch {}
	});
	pi.on("after_provider_response", (e: any, ctx: any) => {
		try {
			const s = session(ctx);
			if (s) billing.onResponse(s, e.status, e.headers);
		} catch {}
	});
	pi.on("message_end", async (e: any, ctx: any) => {
		try {
			if (e.message?.role !== "assistant") return;
			const s = session(ctx);
			if (!s) return;
			const root = ctx.model ? await register(ctx, ctx.model) : undefined;
			const message = billing.onMessageEnd(s, e.message, root);
			if (message) return { message };
		} catch {}
	});
}
