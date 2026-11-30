// Rate card store: fetches /model/info per LiteLLM root, caches cards by model id, refreshes hourly and on unseen ids.
// No Pi imports; fetch and clock are injectable for tests.
import { parseModelInfo, type RateCard } from "./ratecard.ts";

export type Fetcher = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type RefreshResult = { ok: true; root: string; count: number } | { ok: false; root: string; error: string };

export const HOURLY_MS = 60 * 60 * 1000;
export const DEBOUNCE_MS = 60 * 1000;

/** Provider baseUrl -> LiteLLM root: trailing slashes and a trailing /v1 stripped. */
export function rootOf(baseUrl: string): string {
	return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

type Source = { root: string; apiKey: string };

export class RateCardStore {
	private cards = new Map<string, RateCard>();
	private sources = new Map<string, Source>();
	private lastAttempt = new Map<string, number>();
	private timer: ReturnType<typeof setInterval> | undefined;
	private pendingTimer: ReturnType<typeof setTimeout> | undefined;
	/** Called once per refresh attempt (success or failure): the single log line per refresh. */
	onRefresh: (r: RefreshResult) => void = () => {};

	private fetcher: Fetcher;
	private now: () => number;
	private timeoutMs: number;
	constructor(fetcher: Fetcher, now: () => number = Date.now, timeoutMs = 10_000) {
		this.fetcher = fetcher;
		this.now = now;
		this.timeoutMs = timeoutMs;
	}

	get size(): number {
		return this.cards.size;
	}
	card(id: string): RateCard | undefined {
		return this.cards.get(id);
	}
	/** Remember where to fetch from (key stays in memory only). */
	register(root: string, apiKey: string): void {
		this.sources.set(root, { root, apiKey });
	}

	/** Fetch /model/info; on any failure the cache is left unchanged. */
	async refresh(root: string): Promise<RefreshResult> {
		const src = this.sources.get(root);
		this.lastAttempt.set(root, this.now());
		let result: RefreshResult;
		if (!src) result = { ok: false, root, error: "no credentials" };
		else {
			try {
				const ctl = new AbortController();
				const t = setTimeout(() => ctl.abort(), this.timeoutMs);
				try {
					const res = await this.fetcher(`${root}/model/info`, { headers: { Authorization: `Bearer ${src.apiKey}` }, signal: ctl.signal });
					if (!res.ok) result = { ok: false, root, error: `HTTP ${res.status}` };
					else {
						const parsed = parseModelInfo(await res.json());
						if (parsed.size === 0) result = { ok: false, root, error: "no priced models in /model/info" };
						else {
							for (const [id, c] of parsed) this.cards.set(id, c);
							result = { ok: true, root, count: parsed.size };
						}
					}
				} finally {
					clearTimeout(t);
				}
			} catch (e) {
				result = { ok: false, root, error: e instanceof Error ? e.message : String(e) };
			}
		}
		try {
			this.onRefresh(result);
		} catch {}
		return result;
	}

	/** Unseen id appeared: refresh once, but not more often than every 60 s per root. Returns whether a refresh was started. */
	requestRefresh(root: string): boolean {
		if (this.pendingTimer || !this.sources.has(root)) return false;
		const wait = Math.max(0, (this.lastAttempt.get(root) ?? -Infinity) + DEBOUNCE_MS - this.now());
		if (wait === 0) {
			void this.refresh(root);
			return true;
		}
		this.pendingTimer = setTimeout(() => {
			this.pendingTimer = undefined;
			void this.refresh(root);
		}, wait);
		this.pendingTimer.unref?.();
		return true;
	}

	startHourly(): void {
		if (this.timer) return;
		this.timer = setInterval(() => {
			for (const root of this.sources.keys()) void this.refresh(root);
		}, HOURLY_MS);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		if (this.pendingTimer) clearTimeout(this.pendingTimer);
		this.timer = this.pendingTimer = undefined;
	}
}
