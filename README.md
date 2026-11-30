# pi-litellm-billing

Pi extension that makes **LiteLLM the source of truth for `usage.cost`**.

## Why
Pi computes cost from per-model rates in `models.json`, which drift from what LiteLLM really charges (subscription
deployments priced 0.0, per-deployment overrides, tiered long-context prices, 1h cache writes). LiteLLM already knows the
exact rates of the deployment that served each request, so this extension uses them.

## Install
- `pi install git:github.com/luumo-factory/pi-litellm-billing` (or `pi install ./pi-litellm-billing`), or
- copy this directory to `<agent-dir>/extensions/pi-litellm-billing/` (`index.ts` is the entry point), or
- try once: `pi -e ./pi-litellm-billing`.

No dependencies. Works with any provider that talks to a LiteLLM proxy (detected by response header, not provider name).

## How it works
1. **Rate cards**: `GET <root>/model/info` (Bearer = the provider's API key; root = provider `baseUrl` without trailing `/v1`),
   fetched at session start / model change, refreshed hourly (unref'd timer) and once (debounced, ≥60 s apart) when an unseen
   model id shows up. Cards are keyed by `model_info.id` (the deployment id).
   Per cost field: `litellm_params[field]` if not null/undefined (so a `0.0` override wins), else `model_info[field]`.
   Fields: input, output, cache read, cache creation (+ `_above_1hr` for the 1h part of `usage.cacheWrite1h`).
   Tiered `*_above_<N>k_tokens` fields are handled generically: the highest threshold with
   `input + cacheRead + cacheWrite > N*1000` replaces the base rates for the whole request; classes a tier doesn't price keep the base rate.
2. **Pairing**: `after_provider_response` records `x-litellm-model-id` of each 2xx response, per session (non-2xx such as a 429 before a successful retry are ignored).
   `before_provider_request` clears leftovers of requests that never produced an assistant message (e.g. compaction).
3. **Cost**: at assistant `message_end`, if exactly one 2xx response is paired and its id has a card, `usage.cost` becomes
   `tokens × rates` (`input, output, cacheRead, cacheWrite, total`, `totalFromProvider: true`) and the handler returns `{ message }`.
   Pi replaces the message object in place before persisting it and before emitting it to listeners/RPC
   (`dist/core/agent-session.js`: `_emitExtensionEvent` → `_replaceMessageInPlace`, then `appendMessage(event.message)`), so session JSONL and RPC carry the LiteLLM cost.
4. **UI** (TUI only): footer status `$ LiteLLM billing ✓ 29 cards` or `$ LiteLLM billing – off (<reason>)`, plus one notice per refresh.
   Nothing is shown or logged in print/JSON/RPC modes without UI, and nothing per message.

## Fallbacks (message left untouched, Pi's `models.json` cost stands)
No `x-litellm-model-id` header (non-LiteLLM provider) · unknown id · `/model/info` unreachable/forbidden (cache unchanged) ·
no price for a token class that was used · 2+ successful responses paired with one message · any exception (handlers never throw into Pi).

## Env
| Variable | Effect |
|---|---|
| `PI_LITELLM_BILLING=off` (`0`, `false`, `disabled`) | disable the extension entirely |

## Tests
`npm test` = `node --test --experimental-strip-types test/*.test.ts` (Node ≥ 22). Pure logic (`src/ratecard.ts`, `src/pairing.ts`,
`src/store.ts`, `src/billing.ts`) is separate from Pi wiring (`src/extension.ts`).

## Live acceptance (30 Nov 2026)
Against a LiteLLM proxy, `pi --no-session --mode json` with an isolated `PI_CODING_AGENT_DIR` (copy of the production
models.json/settings.json + this extension only). Key used: `LITELLM_API_KEY` (name only). Results are in the hand-over report.
`/spend/logs` returned 403 for that key, so no comparison with LiteLLM's spend log was possible; rates were checked against `/model/info` instead.
