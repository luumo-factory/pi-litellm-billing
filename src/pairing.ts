// Pure logic: tie `x-litellm-model-id` response headers to the assistant message they produced.
//
// Pi emits `after_provider_response` for every HTTP response (retries and errors included) before the stream is
// consumed, then `message_end` once per assistant message. Calls inside one session are sequential, so per session we
// collect the ids of 2xx responses since the last assistant `message_end`. Exactly one => unambiguous. Zero (header
// missing, non-LiteLLM) or more than one (e.g. two successful responses for one message) => no answer; the caller
// leaves Pi's cost untouched rather than guess.

export class HeaderPairing {
	private pending = new Map<string, string[]>(); // session -> ids from 2xx responses; "" marks a 2xx without the header

	onResponse(session: string, status: number, headers: Record<string, string> | undefined): void {
		if (status < 200 || status >= 300) return;
		let id = "";
		for (const [k, v] of Object.entries(headers ?? {})) if (k.toLowerCase() === "x-litellm-model-id" && typeof v === "string") id = v.trim();
		const list = this.pending.get(session) ?? [];
		list.push(id);
		this.pending.set(session, list);
	}

	/** Called at assistant message_end: returns the paired id (or undefined) and resets the session's state. */
	take(session: string): string | undefined {
		const list = this.pending.get(session);
		this.pending.delete(session);
		if (!list || list.length !== 1 || !list[0]) return undefined;
		return list[0];
	}

	/** Called when a new provider request starts: drops responses of requests that never produced an assistant message (e.g. compaction). */
	reset(session: string): void {
		this.pending.delete(session);
	}

	clear(session: string): void {
		this.pending.delete(session);
	}
}
