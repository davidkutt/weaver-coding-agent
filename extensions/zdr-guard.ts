/**
 * Zero data retention, enforced: a request to OpenRouter without `zdr`, `data_collection: deny` and
 * `require_parameters` never leaves this process. Pi gets an error that names the model, the
 * missing rules and the way out instead (lib/zdr-guard.ts).
 *
 * The check sits around `fetch`, so it covers every way a model is picked or called: `--model`,
 * `/model`, the router, resumed sessions, compaction and summaries, subagents in this process,
 * codemode's image and classifier models. Background subagents run in a process of their own and
 * load this file by name (agent/settings.json). It must stay the first extension in package.json.
 *
 * On top of it come early notices, before a prompt is typed: at session start and when a model is
 * picked that OpenRouter would get without the rules.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PROVIDER } from "./lib/router-logic.ts";
import { installGuard, modelProblem, NO_RULES } from "./lib/zdr-guard.ts";

export default function (pi: ExtensionAPI) {
	installGuard();

	function warn(ctx: ExtensionContext, problem: string | undefined) {
		if (!problem) return;
		if (ctx.hasUI) ctx.ui.notify(problem, "error");
		else process.stderr.write(`[zdr-guard] ${problem}\n`);
	}

	pi.on("session_start", (_event, ctx) => {
		const models = ctx.modelRegistry.getAll().filter((model) => model.provider === PROVIDER);
		installGuard(models.map((model) => model.baseUrl));
		// Without a readable models.json the chat models are there, but none has the rules.
		const chat = models.filter((model) => model.api === "openai-completions");
		warn(ctx, modelProblem(ctx.model) ?? (chat.length > 0 && chat.every(modelProblem) ? NO_RULES : undefined));
	});
	pi.on("model_select", (event, ctx) => warn(ctx, modelProblem(event.model)));
	// Another extension or Pi itself may have replaced fetch since: put the check back around it.
	pi.on("before_provider_headers", () => installGuard());
}
