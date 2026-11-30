// Pure: when to show a notice. First refresh result, and every ok<->failed change; repeats stay quiet.
export type Health = "unknown" | "ok" | "failed";
export function shouldNotify(prev: Health, next: "ok" | "failed"): boolean {
	return prev !== next;
}
