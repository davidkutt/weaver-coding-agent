/**
 * No request leaves for OpenRouter without the zero-data-retention rules: `zdr: true`,
 * `data_collection: "deny"` and `require_parameters: true` in the body's `provider` field.
 *
 * The rules come from agent/models.json, and Pi copies them only into chat-completions requests.
 * Claude models (Anthropic interface), image models and classifiers never get them, and without a
 * readable models.json no model does. So the last word is a check around `fetch`, which every one of
 * Pi's OpenRouter clients uses: it reads the finished body and answers a request without the rules
 * itself, with HTTP 403 and the reason. Pi's own hook does not suffice: `before_provider_request` skips
 * compaction, summaries and codemode's models, and Pi sends the request when a handler throws.
 *
 * When in doubt it refuses. Requests to other hosts pass untouched. Kept free of Pi types.
 */

import { PROVIDER } from "./router-logic.ts";

export const REQUIRED_ROUTING = { zdr: true, data_collection: "deny", require_parameters: true } as const;
export const RULES = "zdr, data_collection: deny, require_parameters";

const OTHER_MODEL = "Pick another model with /model, for example router/escalate.";
const FIX_MODELS_JSON =
	"The rules come from models.json in Pi's agent directory, which is missing, broken or incomplete. Run ~/dev/weaver/scripts/doctor.sh, fix what it reports, then restart Pi.";

/** Said at session start when no single model is to blame. */
export const NO_RULES = `Nothing is sent to OpenRouter: its models have no rules for zero data retention (${RULES}). ${FIX_MODELS_JSON}`;

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

/** The rules a `provider` field (or an `openRouterRouting` block) lacks, as readable names. */
export function missingRules(routing: unknown): string[] {
	const given = record(routing);
	return Object.entries(REQUIRED_ROUTING)
		.filter(([key, value]) => given[key] !== value)
		.map(([key, value]) => (value === true ? key : `${key}: ${value}`));
}

// ---------------------------------------------------------------- before a request: the model

export interface ModelLike {
	provider: string;
	id: string;
	api?: string;
	compat?: unknown;
}

/**
 * Why requests to this model would be refused, or undefined. Pi merges the routing block into the
 * `compat` of every OpenRouter chat model, but only its chat-completions client sends it.
 */
export function modelProblem(model: ModelLike | undefined): string | undefined {
	if (model?.provider !== PROVIDER) return undefined;
	const name = `${PROVIDER}/${model.id}`;
	if (model.api !== "openai-completions") {
		return `${name} cannot be used: Pi reaches it through an interface (${model.api}) where it does not ask for zero data retention (${RULES}). ${OTHER_MODEL}`;
	}
	const missing = missingRules(record(model.compat).openRouterRouting);
	return missing.length ? `${name} cannot be used: it has no rules for zero data retention (missing: ${missing.join(", ")}). ${FIX_MODELS_JSON}` : undefined;
}

// ---------------------------------------------------------------- the request itself

/** OpenRouter's own hosts, or below a base URL the `openrouter` provider is configured with. */
export function isOpenRouter(url: URL, bases: Iterable<string> = []): boolean {
	const host = url.hostname.replace(/\.$/, "");
	if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) return true;
	for (const base of bases) {
		if (!URL.canParse(base)) continue;
		const { origin, pathname } = new URL(base);
		const prefix = pathname.replace(/\/+$/, "");
		if (url.origin === origin && (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) return true;
	}
	return false;
}

/** The key exchange of `/login openrouter`: a code, no prompt. Everything else that is sent needs the rules. */
const LOGIN_PATH = /^\/api\/v1\/auth\/keys$/;

/** Why this request must not be sent, or undefined when it may. */
export function refusal(url: string, method: string, body: unknown, bases: Iterable<string> = []): string | undefined {
	if (!URL.canParse(url)) return undefined;
	const target = new URL(url);
	if (!isOpenRouter(target, bases)) return undefined;
	if (/^(GET|HEAD)$/i.test(method) || LOGIN_PATH.test(target.pathname)) return undefined;
	let parsed: Record<string, unknown> | undefined;
	try {
		if (typeof body === "string") parsed = record(JSON.parse(body));
	} catch {
		// Not JSON: nothing to check, so it is refused below.
	}
	const missing = missingRules(parsed?.provider);
	if (parsed && missing.length === 0) return undefined;
	const model = typeof parsed?.model === "string" ? `${PROVIDER}/${parsed.model.slice(0, 100)}` : `a request to ${target.pathname}`;
	const head = `weaver stopped this request before it was sent: ${model} would run without zero data retention (missing: ${missing.join(", ")}).`;
	if (target.pathname.endsWith("/chat/completions") && !Array.isArray(parsed?.modalities)) return `${head} ${FIX_MODELS_JSON}`;
	return `${head} Pi does not send these rules for Claude, image and classifier models on OpenRouter. ${OTHER_MODEL}`;
}

/** The refusal in the shape of an API error. 403: neither Pi nor the router retries it or tries another model. */
function refusalResponse(message: string): Response {
	return new Response(JSON.stringify({ type: "error", error: { type: "permission_error", code: 403, message } }), {
		status: 403,
		headers: { "content-type": "application/json" },
	});
}

interface Slot {
	bases: Set<string>;
	fetch?: typeof globalThis.fetch;
}

/** Shared by every copy of this module in the process: /reload and subagents load their own. */
const SLOT = Symbol.for("weaver.zdr-guard");

/**
 * Puts the check around `globalThis.fetch`; safe to repeat. `bases` are base URLs of the `openrouter`
 * provider besides openrouter.ai (a proxy, the tests' mock); they add up over the process.
 */
export function installGuard(bases: Iterable<string> = []): void {
	const holder = globalThis as unknown as Record<symbol, Slot | undefined>;
	const slot = (holder[SLOT] ??= { bases: new Set() });
	for (const base of bases) slot.bases.add(base);
	if (slot.fetch && globalThis.fetch === slot.fetch) return;
	const send = globalThis.fetch;
	slot.fetch = async (input, init) => {
		const request = typeof input === "object" && "url" in input ? input : undefined;
		// A Request keeps its body in a stream: unreadable here, so it is refused for OpenRouter.
		const reason = refusal(request?.url ?? String(input), init?.method ?? request?.method ?? "GET", init?.body, slot.bases);
		return reason ? refusalResponse(reason) : send(input, init);
	};
	globalThis.fetch = slot.fetch;
}
