/**
 * The models weaver is configured to use, as Pi resolves them from this repository alone: Pi's
 * bundled catalog plus agent/models.json, without a refreshed model list and without the network.
 * Every one of them must exist there and carry the zero-data-retention routing in each request.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { FLASH, GLM, KIMI, PROVIDER } from "../extensions/lib/router-logic.ts";
import { parseRole } from "../scripts/field-note.ts";
import { createClient, runLoop } from "../scripts/probe-openrouter.ts";
import { MockOpenRouter } from "./e2e/mock-openrouter.ts";

const WEAVER = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROUTING = { zdr: true, data_collection: "deny", require_parameters: true };
const json = (path: string) => JSON.parse(readFileSync(join(WEAVER, path), "utf-8"));

const settings = json("agent/settings.json");
/** The entries agent/models.json adds; the block goes once Pi's own catalog has the models. */
const own: { id: string; compat?: Record<string, unknown> }[] = json("agent/models.json").providers[PROVIDER].models ?? [];
const enabled: string[] = settings.enabledModels.filter((id: string) => id.startsWith(`${PROVIDER}/`)).map((id: string) => id.slice(PROVIDER.length + 1));

describe("configured models", () => {
	it("are the router's models everywhere: enabledModels, compaction, subagents and roles", () => {
		assert.deepEqual(enabled, [FLASH, GLM, KIMI]);
		for (const key of settings.enabledModels) {
			assert.deepEqual(settings.compaction.modelOverrides[key], { reserveTokens: 800_000 }, `${key} compacts at the same point`);
		}
		assert.equal(Object.keys(settings.compaction.modelOverrides).length, settings.enabledModels.length, "no override for a model that is gone");
		assert.equal(settings.subagents.defaultModel, `${PROVIDER}/${FLASH}`);
		assert.equal(settings.subagents.agentOverrides.oracle.model, `${PROVIDER}/${GLM}`);
		const roles = readdirSync(join(WEAVER, "agent/agents")).map((file) => parseRole(readFileSync(join(WEAVER, "agent/agents", file), "utf-8"))!);
		assert.deepEqual(
			Object.fromEntries(roles.map((role) => [role.name, role.model])),
			{ planner: `${PROVIDER}/${GLM}`, reviewer: `${PROVIDER}/${GLM}`, scout: `${PROVIDER}/${FLASH}`, worker: `${PROVIDER}/${FLASH}` },
		);
	});

	it("exist without a refreshed catalog, with OpenRouter's limits, thinking levels and routing", async () => {
		// The probe's client: Pi's model runtime with agent/models.json as it is, an empty model store
		// and no refresh. It throws for a models.json Pi rejects and for a model Pi does not know.
		const client = await createClient("sk-or-unused", { maxTokens: 256 });
		const models = new Map(enabled.map((id) => [id, client.model(id)]));
		client.dispose();
		for (const [id, model] of models) {
			assert.equal(model.api, "openai-completions", id);
			assert.equal(model.baseUrl, "https://openrouter.ai/api/v1", id);
			assert.equal(model.contextWindow, 1_048_576, id);
			assert.equal(model.reasoning, true, id);
			assert.deepEqual([model.thinkingLevelMap?.low, model.thinkingLevelMap?.high, model.thinkingLevelMap?.max], ["low", "high", "max"], id);
			assert.deepEqual(model.input, ["text", "image"], id);
			assert.ok(model.cost.input > 0 && model.cost.output > 0, `${id} has a price`);
			const compat = model.compat as { openRouterRouting?: unknown; thinkingFormat?: string };
			assert.deepEqual(compat.openRouterRouting, ROUTING, `${id} keeps the provider-level routing`);
			assert.equal(compat.thinkingFormat, "openrouter", id);
		}
		// Thinking cannot be switched off on GLM; DeepSeek needs the empty reasoning_content.
		assert.equal(models.get(GLM)?.thinkingLevelMap?.off, null);
		assert.equal((models.get(FLASH)?.compat as Record<string, unknown>).requiresReasoningContentOnAssistantMessages, true);
	});

	it("have no routing or endpoint of their own in agent/models.json, so the provider's block decides", () => {
		for (const model of own) {
			assert.ok(enabled.includes(model.id), `${model.id} is declared but not used`);
			assert.ok(!("openRouterRouting" in (model.compat ?? {})), `${model.id} would override the ZDR routing`);
			assert.ok(!("baseUrl" in model), `${model.id} would leave the provider's base URL`);
		}
	});
});

describe("requests to the configured models", () => {
	const mock = new MockOpenRouter((request) =>
		request.messages.some((message) => message.role === "assistant") ? { text: "5" } : { reasoning: "add", tools: [{ name: "add", input: { a: 2, b: 3 } }] },
	);
	let client: Awaited<ReturnType<typeof createClient>>;
	before(async () => {
		client = await createClient("sk-or-mock", { maxTokens: 256, baseUrl: `http://127.0.0.1:${await mock.start()}/api/v1` });
	});
	after(async () => {
		client.dispose();
		await mock.stop();
	});

	for (const id of enabled) {
		it(`carry zdr, data_collection: deny and require_parameters for ${id}`, async () => {
			mock.requests.length = 0;
			const turns = await runLoop(client, id, id === FLASH ? "high" : "max", `routing-${id}`);
			assert.deepEqual(turns.map((turn) => turn.error), [undefined, undefined]);
			assert.equal(mock.requests.length, 2);
			for (const request of mock.requests) {
				assert.equal(request.model, id);
				assert.deepEqual(request.body.provider, ROUTING);
			}
		});
	}
});
