/** safety-gate.ts as Pi calls it, on real files: what it says about a path, and which file Pi's own tool opens for it. */
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openedByPi, type PiFileTool, temporaryTree } from "./pi-tools.ts";

const tree = temporaryTree("weaver-gate-");
after(() => tree.remove());

const PROTECT = {
	write: ["docs/locked.md", "docs/two words.md", "docs/zerlegt-\u00FC.md", "docs/stra\u00DFe.md", "docs/new/**", "linked/locked.md"],
	read: ["evals/holdout*.jsonl", "evals/it\u2019s.md", "ext/holdout.jsonl"],
};
tree.file("home/.claude/settings.json");
tree.file("repo/.pi/protect.json", JSON.stringify(PROTECT));
for (const file of [".env", ".env.example", "PLAN.md", "src/app.ts", "@scope/x.ts", "docs/open.md", "docs/locked.md", "docs/two words.md"]) tree.file(`repo/${file}`);
for (const file of ["docs/zerlegt-u\u0308.md", "docs/stra\u00DFe.md", "evals/holdout.jsonl", "evals/it\u2019s.md", "evals/dev.jsonl"]) tree.file(`repo/${file}`);
tree.dir("repo/docs/new");
tree.file("outside/locked.md");
tree.file("outside/holdout.jsonl");
tree.link("repo/alias.md", "docs/locked.md");
tree.link("repo/settings.txt", ".env");
tree.link("repo/later.txt", ".env.local");
tree.link("repo/shortcut", "docs");
tree.link("repo/linked", "../outside");
tree.link("repo/ext", "../outside");
tree.link("repo/loop", "loop");
const repo = join(tree.root, "repo");

// The gate takes the harness directories from the environment when it is loaded.
process.env.HOME = join(tree.root, "home");
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.PI_CODING_AGENT_DIR;
type Handler = (event: object, ctx: object) => { block?: boolean; reason?: string } | undefined;
const { default: safetyGate } = await import("../extensions/safety-gate.ts");

function loadGate(cwd = repo) {
	const handlers = new Map<string, Handler>();
	safetyGate({ on: (name: string, handler: Handler) => handlers.set(name, handler) } as never);
	const call = (name: string, event: object) => handlers.get(name)?.(event, { cwd, hasUI: false });
	return {
		prompt: (text: string) => call("input", { text }),
		/** The reason of the block, or undefined when the call may run. */
		reason: (toolName: string, path: string) => call("tool_call", { toolName, input: { path } })?.reason,
	};
}
const gate = loadGate();
const macOS = { skip: process.platform === "darwin" ? false : "macOS file system" };

/** Pi opens `target` for `path`, and the gate blocks the call. */
async function blocks(tool: PiFileTool, path: string, target: string, reason: RegExp) {
	const opened = await openedByPi(tool, path, repo);
	const file = join(tree.root, target);
	if (opened !== undefined && existsSync(file)) assert.equal(statSync(opened).ino, statSync(file).ino, `Pi opens ${target} for ${path}`);
	assert.match(gate.reason(tool, path) ?? "passed", reason, `${tool} ${path}`);
}

describe("safety gate: the file Pi opens", () => {
	it("blocks a protected path behind an @", async () => {
		await blocks("write", "@.env", "repo/.env", /write would open \.env is an environment file/);
		await blocks("edit", "@.env", "repo/.env", /edit would open \.env is an environment file/);
		await blocks("write", "@.pi/protect.json", "repo/.pi/protect.json", /inside \.pi\//);
		await blocks("write", "@docs/locked.md", "repo/docs/locked.md", /write: docs\/locked\.md/);
		await blocks("write", `@${repo}/docs/locked.md`, "repo/docs/locked.md", /write: docs\/locked\.md/);
		await blocks("write", "@~/.claude/settings.json", "home/.claude/settings.json", /part of the agent harness/);
	});

	it("blocks the other spellings Pi resolves", async () => {
		await blocks("write", "docs/two\u00A0words.md", "repo/docs/two words.md", /write: docs\/two words\.md/);
		await blocks("write", "$HOME/../docs/locked.md", "repo/docs/locked.md", /write: docs\/locked\.md/);
		await blocks("write", `file://${repo}/docs/locked.md`, "repo/docs/locked.md", /write: docs\/locked\.md/);
		await blocks("write", `file://${repo}/%2Eenv`, "repo/.env", /environment file/);
		await blocks("write", ".env/.", "repo/.env", /environment file/);
		await blocks("write", "src/../docs//locked.md", "repo/docs/locked.md", /write: docs\/locked\.md/);
		await blocks("write", "~/../repo/docs/locked.md", "repo/docs/locked.md", /write: docs\/locked\.md/);
	});

	it("applies the read rules to every tool that reads", async () => {
		for (const tool of ["read", "grep", "ls", "find", "edit", "write"] as const) {
			await blocks(tool, "@evals/holdout.jsonl", "repo/evals/holdout.jsonl", /read: evals\/holdout\*\.jsonl/);
		}
		await blocks("read", "evals/it's.md", "repo/evals/it\u2019s.md", /read: evals\/it\u2019s\.md/);
	});

	it("follows links to files and directories, and to files that do not exist yet", async () => {
		await blocks("write", "alias.md", "repo/docs/locked.md", /write: docs\/locked\.md/);
		await blocks("write", "settings.txt", "repo/.env", /environment file/);
		await blocks("write", "later.txt", "repo/.env.local", /\.env\.local is an environment file/);
		await blocks("write", "shortcut/locked.md", "repo/docs/locked.md", /write: docs\/locked\.md/);
		await blocks("write", "shortcut/new/a.md", "repo/docs/new/a.md", /write: docs\/new\/\*\*/);
	});

	it("keeps a path protected that is itself a link out of the repository", async () => {
		await blocks("write", "linked/locked.md", "outside/locked.md", /write: linked\/locked\.md/);
		await blocks("read", "ext/holdout.jsonl", "outside/holdout.jsonl", /read: ext\/holdout\.jsonl/);
	});

	it("compares names as APFS does", macOS, async () => {
		await blocks("write", "@.Env", "repo/.env", /environment file/);
		await blocks("write", "@DOCS/Locked.md", "repo/docs/locked.md", /write: docs\/locked\.md/);
		await blocks("write", "docs/zerlegt-\u00FC.md", "repo/docs/zerlegt-u\u0308.md", /write: docs\/zerlegt-\u00FC\.md/);
		await blocks("write", "@docs/STRASSE.md", "repo/docs/stra\u00DFe.md", /protected by \.pi\/protect\.json/);
	});

	it("recognizes the repository and the harness under macOS's other paths to them", macOS, async () => {
		await blocks("write", `/System/Volumes/Data${repo}/docs/locked.md`, "repo/docs/locked.md", /write: docs\/locked\.md/);
		await blocks("write", `/System/Volumes/Data${tree.root}/home/.claude/settings.json`, "home/.claude/settings.json", /part of the agent harness/);
		const { dev, ino } = statSync(join(repo, "docs/locked.md"), { bigint: true });
		await blocks("edit", `/.vol/${dev}/${ino}`, "repo/docs/locked.md", /cannot tell which file/);
	});

	it("blocks a path that does not tell which file it is", () => {
		assert.match(gate.reason("write", "file://host/x") ?? "", /cannot tell which file file:\/\/host\/x is/);
	});

	it("leaves everything else alone", () => {
		const free = ["src/app.ts", "@src/app.ts", "@scope/x.ts", "@@scope/x.ts", "~x.md", ".env.example", "@.env.example", "docs/open.md", "docs/\u00FCbersicht.md", "docs/new.md"];
		const elsewhere = ["shortcut/open.md", "linked/other.md", "../sibling/a.txt", "~/notes.md", "/tmp/scratch.txt", `file://${repo}/src/app.ts`, "new dir/a b.txt", "src/it's.md", "loop"];
		for (const path of [...free, ...elsewhere]) {
			for (const tool of ["write", "edit", "read"]) assert.equal(gate.reason(tool, path), undefined, `${tool} ${path}`);
		}
		for (const path of ["docs/locked.md", "@docs/locked.md", ".env", "@.env", "evals", "@evals", "evals/dev.jsonl"]) {
			for (const tool of ["read", "grep", "ls", "find"]) assert.equal(gate.reason(tool, path), undefined, `${tool} ${path}`);
		}
	});

	it("keeps a repository inside a protected directory writable", () => {
		tree.file("other/.git/checkout/src/app.ts");
		const inside = loadGate(join(tree.root, "other/.git/checkout"));
		assert.equal(inside.reason("write", "src/app.ts"), undefined);
		assert.equal(inside.reason("write", "@src/new.ts"), undefined);
		assert.match(inside.reason("write", "@../config") ?? "", /inside \.git\//);
	});

	it("in /plan writes PLAN.md and nothing else, by the path Pi opens", () => {
		const plan = loadGate();
		plan.prompt("/plan something");
		for (const path of ["PLAN.md", "@PLAN.md", `${repo}/PLAN.md`]) assert.equal(plan.reason("write", path), undefined, path);
		for (const path of ["src/app.ts", "@src/app.ts", "docs/PLAN.md", "~/../PLAN.md"]) assert.match(plan.reason("write", path) ?? "", /\/plan only writes PLAN\.md/, path);
	});
});
