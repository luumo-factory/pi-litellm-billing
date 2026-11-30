// Pure core: pairs headers with messages and rewrites usage.cost. No Pi imports.
import { HeaderPairing } from "./pairing.ts";
import { computeCost, type Cost } from "./ratecard.ts";
import { RateCardStore } from "./store.ts";

export type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number; cost?: unknown; [k: string]: unknown };
export type AssistantLike = { role: string; usage?: Usage; [k: string]: unknown };

export class Billing {
	readonly pairing = new HeaderPairing();
	readonly store: RateCardStore;
	constructor(store: RateCardStore) {
		this.store = store;
	}

	onResponse(session: string, status: number, headers: Record<string, string> | undefined): void {
		this.pairing.onResponse(session, status, headers);
	}
	onRequest(session: string): void {
		this.pairing.reset(session);
	}

	/**
	 * Assistant message finished: returns the message with LiteLLM's cost, or undefined to leave Pi's cost alone.
	 * `root` (when known) triggers a debounced refresh if the model id has no card yet.
	 */
	onMessageEnd<M extends AssistantLike>(session: string, message: M, root?: string): M | undefined {
		if (message?.role !== "assistant") return undefined;
		const id = this.pairing.take(session);
		if (!id) return undefined;
		const card = this.store.card(id);
		if (!card) {
			if (root) this.store.requestRefresh(root);
			return undefined;
		}
		const u = message.usage;
		if (!u) return undefined;
		const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
		const cost: Cost | undefined = computeCost(card, {
			input: n(u.input),
			output: n(u.output),
			cacheRead: n(u.cacheRead),
			cacheWrite: n(u.cacheWrite),
			cacheWrite1h: n(u.cacheWrite1h),
		});
		if (!cost) return undefined;
		return { ...message, usage: { ...u, cost: { ...cost, totalFromProvider: true } } };
	}
}
