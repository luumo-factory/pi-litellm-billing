// Pure logic: LiteLLM /model/info -> rate cards -> usage.cost. No Pi imports.

/** USD per token, per token class; null = LiteLLM has no price for it. */
export type Rates = { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; cacheWrite1h: number | null };
/** Prices that apply when prompt tokens exceed `above` (LiteLLM replaces the base rates for the whole request). */
export type Tier = { above: number; rates: Rates };
export type RateCard = { id: string; base: Rates; tiers: Tier[] }; // tiers sorted by `above` ascending

export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number };
export type Cost = { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };

type Bag = Record<string, unknown> | null | undefined;

const FIELDS: Record<keyof Rates, string> = {
	input: "input_cost_per_token",
	output: "output_cost_per_token",
	cacheRead: "cache_read_input_token_cost",
	cacheWrite: "cache_creation_input_token_cost",
	cacheWrite1h: "cache_creation_input_token_cost_above_1hr",
};

/** litellm_params wins when set (even 0.0, which is how subscription deployments are priced), else model_info. */
export function pick(lp: Bag, mi: Bag, field: string): number | null {
	for (const bag of [lp, mi]) {
		const v = bag?.[field];
		if (v !== undefined && v !== null) {
			const n = typeof v === "number" ? v : Number(v);
			return Number.isFinite(n) ? n : null;
		}
	}
	return null;
}

function ratesFor(lp: Bag, mi: Bag, suffix: string): Rates {
	const r = {} as Rates;
	for (const k of Object.keys(FIELDS) as (keyof Rates)[]) {
		// 1h cache has no tier variants in LiteLLM's schema except "_above_1hr"; keep it base-only.
		r[k] = k === "cacheWrite1h" ? (suffix ? null : pick(lp, mi, FIELDS[k])) : pick(lp, mi, FIELDS[k] + suffix);
	}
	return r;
}

/** Tier thresholds present in either bag, e.g. "_above_100k_tokens" -> 100000. */
export function tierSuffixes(lp: Bag, mi: Bag): { above: number; suffix: string }[] {
	const found = new Map<number, string>();
	for (const bag of [lp, mi]) {
		for (const key of Object.keys(bag ?? {})) {
			const m = /^(?:input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost)_above_(\d+)k_tokens$/.exec(key);
			if (m) found.set(Number(m[1]) * 1000, `_above_${m[1]}k_tokens`);
		}
	}
	return [...found.entries()].map(([above, suffix]) => ({ above, suffix })).sort((a, b) => a.above - b.above);
}

/** One /model/info entry -> rate card, or undefined when it has no usable id or no token pricing at all. */
export function parseEntry(entry: any): RateCard | undefined {
	const mi: Bag = entry?.model_info;
	const lp: Bag = entry?.litellm_params;
	const id = mi?.id;
	if (typeof id !== "string" || !id) return undefined;
	const base = ratesFor(lp, mi, "");
	if (base.input === null && base.output === null) return undefined;
	const tiers: Tier[] = [];
	for (const { above, suffix } of tierSuffixes(lp, mi)) {
		const t = ratesFor(lp, mi, suffix);
		// A tier only overrides the classes it prices; the rest inherit the base rate.
		const merged = {} as Rates;
		for (const k of Object.keys(base) as (keyof Rates)[]) merged[k] = t[k] ?? base[k];
		tiers.push({ above, rates: merged });
	}
	return { id, base, tiers };
}

export function parseModelInfo(json: any): Map<string, RateCard> {
	const out = new Map<string, RateCard>();
	const data = Array.isArray(json?.data) ? json.data : [];
	for (const e of data) {
		const c = parseEntry(e);
		if (c) out.set(c.id, c);
	}
	return out;
}

/**
 * usage -> dollars. Returns undefined when a token class that was used has no price (caller then leaves Pi's cost alone).
 * Tier selection: highest threshold below input+cacheRead+cacheWrite (LiteLLM semantics: strictly greater).
 */
export function computeCost(card: RateCard, usage: Usage): Cost | undefined {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	let rates = card.base;
	for (const t of card.tiers) if (prompt > t.above) rates = t.rates;
	const need = (tokens: number, rate: number | null): number | undefined => (tokens === 0 ? 0 : rate === null ? undefined : tokens * rate);
	const input = need(usage.input, rates.input);
	const output = need(usage.output, rates.output);
	const cacheRead = need(usage.cacheRead, rates.cacheRead);
	// Part of the cache write was written with 1h retention: bill that part at the 1h rate when LiteLLM has one.
	const w1h = Math.min(Math.max(usage.cacheWrite1h ?? 0, 0), usage.cacheWrite);
	let cacheWrite: number | undefined;
	if (usage.cacheWrite === 0) cacheWrite = 0;
	else if (rates.cacheWrite === null) cacheWrite = undefined;
	else cacheWrite = (usage.cacheWrite - w1h) * rates.cacheWrite + w1h * (rates.cacheWrite1h ?? rates.cacheWrite);
	if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return undefined;
	return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}
