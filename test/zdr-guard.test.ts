/**
 * extensions/zdr-guard.ts: no request leaves for OpenRouter without the zero-data-retention rules.
 * The rules of the check itself, the check around fetch with Pi's real clients against the mock
 * (one per interface Pi uses for OpenRouter), the notices, and where the extension is loaded.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type AssistantMessage, type Context, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { failureKind, FLASH, PROVIDER } from "../extensions/lib/router-logic.ts";
import { installGuard, isOpenRouter, missingRules, modelProblem, refusal, REQUIRED_ROUTING } from "../extensions/lib/zdr-guard.ts";
import extension from "../extensions/zdr-guard.ts";
import { MockOpenRouter } from "./e2e/mock-openrouter.ts";

const WEAVER = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const json = (path: string) => JSON.parse(readFileSync(join(WEAVER, path), "utf-8"));
const CHAT = "https://openrouter.ai/api/v1/chat/completions";
const body = (provider?: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ model: FLASH, messages: [], ...(provider === undefined ? {} : { provider }), ...extra });

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("the rules a request needs", () => {
	it("are the ones agent/models.json sets", () => {
		assert.deepEqual(json("agent/models.json").providers[PROVIDER].compat.openRouterRouting, REQUIRED_ROUTING);
	});

	it("are all three, with exactly these values", () => {
		assert.deepEqual(missingRules(REQUIRED_ROUTING), []);
		assert.deepEqual(missingRules({ ...REQUIRED_ROUTING, only: ["deepinfra"] }), [], "narrowing the providers further is fine");
		for (const nothing of [undefined, null, "zdr", [], {}]) assert.deepEqual(missingRules(nothing), ["zdr", "data_collection: deny", "require_parameters"]);
		assert.deepEqual(missingRules({ ...REQUIRED_ROUTING, zdr: false }), ["zdr"]);
		assert.deepEqual(missingRules({ ...REQUIRED_ROUTING, zdr: "true" }), ["zdr"]);
		assert.deepEqual(missingRules({ ...REQUIRED_ROUTING, data_collection: "allow" }), ["data_collection: deny"]);
		assert.deepEqual(missingRules({ zdr: true, data_collection: "deny" }), ["require_parameters"]);
	});
});

describe("refusal", () => {
	it("lets a request through that carries the rules, on any path", () => {
		for (const path of ["/api/v1/chat/completions", "/api/v1/messages?beta=true", "/api/v1/responses", "/api/v1/systemone"]) {
			assert.equal(refusal(`https://openrouter.ai${path}`, "POST", body(REQUIRED_ROUTING)), undefined, path);
		}
	});

	it("refuses every other one that sends something to OpenRouter", () => {
		assert.match(refusal(CHAT, "POST", body())!, /deepseek-v4\.1-flash-1214 would run without zero data retention \(missing: zdr, data_collection: deny, require_parameters\)\. The rules come from models\.json/);
		assert.match(refusal(CHAT, "POST", body({ ...REQUIRED_ROUTING, zdr: false }))!, /\(missing: zdr\)/);
		assert.match(refusal("https://openrouter.ai/api/v1/messages?beta=true", "POST", body())!, /Pi does not send these rules for Claude.*Pick another model with \/model/);
		assert.match(refusal(CHAT, "POST", body(undefined, { modalities: ["image"] }))!, /image and classifier models/);
		for (const url of ["https://eu.openrouter.ai/api/v1/chat/completions", "https://OPENROUTER.ai./api/v1/chat/completions", "https://openrouter.ai/some/new/path"]) assert.ok(refusal(url, "POST", body()), url);
		for (const unreadable of [undefined, null, "", "not json", "[]", new Uint8Array([1]), new FormData()]) assert.ok(refusal(CHAT, "POST", unreadable), "a body it cannot read is refused");
		assert.ok(refusal(CHAT, "put", body()));
	});

	it("leaves reading, the login and every other host alone", () => {
		assert.equal(refusal("https://openrouter.ai/api/v1/models/user", "GET", undefined), undefined);
		assert.equal(refusal("https://openrouter.ai/api/v1/auth/keys", "POST", '{"code":"x"}'), undefined);
		assert.ok(refusal("https://openrouter.ai/api/v1/auth/keys/../../v1/chat/completions", "POST", body()));
		for (const url of ["https://api.anthropic.com/v1/messages", "https://api.openai.com/v1/responses", "https://openrouter.ai.example.com/v1", "https://notopenrouter.ai/v1", "http://localhost:8181/mcp"]) {
			assert.equal(refusal(url, "POST", body()), undefined, url);
		}
	});

	it("covers the base URL the openrouter provider is configured with, and only what lies below it", () => {
		const bases = ["http://localhost:4000/openrouter/v1/", "not a url"];
		assert.ok(refusal("http://localhost:4000/openrouter/v1/chat/completions", "POST", body(), bases));
		assert.equal(refusal("http://localhost:4000/other/v1/chat/completions", "POST", body(), bases), undefined);
		assert.equal(refusal("http://localhost:4000/openrouter/v10/chat/completions", "POST", body(), bases), undefined);
		assert.equal(isOpenRouter(new URL("http://localhost:4001/openrouter/v1"), bases), false);
	});

	it("reads as a final error: Pi does not retry it, and the router does not try another model", () => {
		for (const reason of [refusal(CHAT, "POST", body())!, refusal("https://openrouter.ai/api/v1/messages", "POST", body())!]) {
			const errorMessage = `403: ${JSON.stringify({ message: reason, code: 403 })}`;
			assert.equal(isRetryableAssistantError({ stopReason: "error", errorMessage } as AssistantMessage), false);
			assert.equal(failureKind(errorMessage), "other");
		}
	});
});

describe("the check around fetch", () => {
	it("answers a refused request itself, passes the others on unchanged, and goes on once", async () => {
		const sent: [unknown, unknown][] = [];
		globalThis.fetch = async (input, init) => {
			sent.push([input, init]);
			return new Response("sent");
		};
		installGuard();
		const guarded = globalThis.fetch;
		installGuard(["http://127.0.0.1:9/v1"]);
		assert.equal(globalThis.fetch, guarded, "a second call adds the base URL, not a second layer");

		const refused = await fetch(CHAT, { method: "POST", body: body() });
		assert.equal(refused.status, 403);
		assert.match((await refused.json()).error.message, /^weaver stopped this request before it was sent: openrouter\/deepseek/);
		for (const input of [new URL(CHAT), new Request(CHAT, { method: "POST", body: body(REQUIRED_ROUTING) })]) {
			assert.equal((await fetch(input, input instanceof URL ? { method: "POST", body: body() } : undefined)).status, 403);
		}
		assert.equal((await fetch("http://127.0.0.1:9/v1/chat/completions", { method: "POST", body: body() })).status, 403);
		assert.equal(sent.length, 0, "nothing reached the network");

		const init = { method: "POST", body: body(REQUIRED_ROUTING) };
		assert.equal(await (await fetch(CHAT, init)).text(), "sent");
		assert.equal(sent[0][0], CHAT);
		assert.equal(sent[0][1], init, "the request is the caller's, untouched");
	});

	it("comes back when something replaced fetch: Pi's hook before each request puts it there", async () => {
		const { handlers } = load();
		let sent = 0;
		globalThis.fetch = async () => {
			sent++;
			return new Response("sent");
		};
		handlers.get("before_provider_headers")!({}, {});
		assert.equal((await fetch(CHAT, { method: "POST", body: body() })).status, 403);
		assert.equal(sent, 0);
	});
});

describe("Pi's own OpenRouter clients", () => {
	const mock = new MockOpenRouter(() => ({ text: "ok" }));
	const scratch = mkdtempSync(join(tmpdir(), "weaver-zdr-"));
	let runtime: ModelRuntime;
	const context: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
	const options = { apiKey: "sk-or-mock", maxTokens: 64 };
	before(async () => {
		const models = json("agent/models.json");
		models.providers[PROVIDER].baseUrl = `http://127.0.0.1:${await mock.start()}/api/v1`;
		writeFileSync(join(scratch, "models.json"), JSON.stringify(models));
		runtime = await ModelRuntime.create({ modelsPath: join(scratch, "models.json"), authPath: join(scratch, "auth.json"), modelsStorePath: join(scratch, "store.json"), refreshOnCreate: false });
	});
	after(async () => {
		await mock.stop();
		rmSync(scratch, { recursive: true, force: true });
	});
	const guard = () => {
		mock.posts.length = 0;
		installGuard(runtime.getModels(PROVIDER).map((model) => model.baseUrl));
	};

	it("reach the network for a model with the rules", async () => {
		guard();
		const message = await runtime.completeSimple(runtime.getModel(PROVIDER, FLASH)!, context, options);
		assert.equal(message.stopReason, "stop", message.errorMessage);
		assert.deepEqual(mock.posts.map((post) => post.body.provider), [REQUIRED_ROUTING]);
	});

	it("are stopped for a Claude model, which Pi asks through the Anthropic interface", async () => {
		guard();
		const claude = runtime.getModels(PROVIDER).filter((model) => model.api === "anthropic-messages");
		assert.ok(claude.some((model) => model.id.startsWith("anthropic/")) && claude.some((model) => model.id.startsWith("~anthropic/")));
		for (const model of [claude[0], claude.at(-1)!]) {
			const message = await runtime.completeSimple(model, context, options);
			assert.equal(message.stopReason, "error");
			assert.match(message.errorMessage!, new RegExp(`stopped this request before it was sent: openrouter/${model.id} would run`));
		}
		assert.equal(mock.posts.length, 0);
	});

	it("are stopped for image models and classifiers, which codemode can call", async () => {
		guard();
		const image = await runtime.generateImages(runtime.getModelsOfType("image", PROVIDER)[0], { input: [{ type: "text", text: "a fox" }] }, options);
		assert.match(image.errorMessage!, /stopped this request before it was sent/);
		const classifier = await runtime.classify(
			runtime.getModelsOfType("classifier", PROVIDER)[0],
			{ state: { text: "x" }, questions: { q: { type: "bool", instructions: "x", criteria: { true: "a", false: "b" } } } },
			options,
		);
		assert.match(classifier.errorMessage!, /stopped this request before it was sent/);
		assert.equal(mock.posts.length, 0);
	});

	it("have a problem reported up front for exactly the models that would be stopped", () => {
		const models = runtime.getModels(PROVIDER);
		assert.ok(models.length > 100);
		for (const model of models) assert.equal(modelProblem(model) === undefined, model.api === "openai-completions", `${model.id} (${model.api})`);
		assert.match(modelProblem({ provider: PROVIDER, id: "x/y", api: "openai-completions" })!, /openrouter\/x\/y cannot be used.*models\.json.*doctor\.sh/);
		assert.equal(modelProblem({ provider: "anthropic", id: "claude-x", api: "anthropic-messages" }), undefined, "other providers are not weaver's business");
		assert.equal(modelProblem(undefined), undefined);
	});
});

type Handler = (event: unknown, ctx: unknown) => unknown;
/** The extension loaded into a stand-in for Pi, with what it tells the user. */
function load() {
	const handlers = new Map<string, Handler>();
	extension({ on: (event: string, handler: Handler) => handlers.set(event, handler) } as never);
	const notices: string[] = [];
	const ctx = (model: unknown, models: unknown[]) => ({ hasUI: true, ui: { notify: (text: string) => notices.push(text) }, model, modelRegistry: { getAll: () => models } });
	return { handlers, notices, ctx };
}

describe("the extension", () => {
	const ruled = { provider: PROVIDER, id: FLASH, api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", compat: { openRouterRouting: REQUIRED_ROUTING } };
	const bare = { ...ruled, id: "z-ai/glm-5.3", compat: {} };
	const claude = { ...ruled, id: "anthropic/claude-x", api: "anthropic-messages" };
	const router = { provider: "router", id: "escalate", api: "virtual" };

	it("says at session start that models.json is missing, or that a resumed model cannot be used", () => {
		const { handlers, notices, ctx } = load();
		const start = handlers.get("session_start")!;
		start({}, ctx(router, [ruled, bare, claude]));
		start({}, ctx({ provider: "anthropic", id: "claude-x", api: "anthropic-messages" }, []));
		assert.deepEqual(notices, []);
		start({}, ctx(router, [bare, claude]));
		assert.match(notices[0], /^Nothing is sent to OpenRouter: .*models\.json.*doctor\.sh/);
		start({}, ctx(claude, [ruled, claude]));
		assert.match(notices[1], /^openrouter\/anthropic\/claude-x cannot be used/);
		assert.equal(notices.length, 2);
	});

	it("says so when such a model is picked with /model", () => {
		const { handlers, notices, ctx } = load();
		handlers.get("model_select")!({ model: ruled }, ctx(ruled, []));
		handlers.get("model_select")!({ model: claude }, ctx(claude, []));
		assert.equal(notices.length, 1);
		assert.match(notices[0], /anthropic-messages.*Pick another model with \/model, for example router\/escalate/);
	});

	it("is loaded first in every session and by name in every subagent", () => {
		assert.equal(json("package.json").pi.extensions[0], "./extensions/zdr-guard.ts");
		assert.ok(json("agent/settings.json").subagents.defaultSubagentOnlyExtensions.includes("~/dev/weaver/extensions/zdr-guard.ts"));
		// A role with a list of its own would not get the default list.
		for (const file of readdirSync(join(WEAVER, "agent/agents"))) {
			assert.doesNotMatch(readFileSync(join(WEAVER, "agent/agents", file), "utf-8"), /^(extensions|subagentOnlyExtensions):/m, file);
		}
	});
});
