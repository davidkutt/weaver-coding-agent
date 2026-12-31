/** safety-gate.ts as Pi calls it, on real files: what it says about a path or a command, and which file Pi's own tool opens for the path. */
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openedByPi, type PiFileTool, temporaryTree } from "./pi-tools.ts";

const tree = temporaryTree("weaver-gate-");
after(() => tree.remove());

const PROTECT = {
	write: ["docs/locked.md", "docs/two words.md", "docs/zerlegt-\u00FC.md", "docs/stra\u00DFe.md", "docs/GRO\u1E9E.md", "docs/new/**", "linked/locked.md"],
	read: ["evals/holdout*.jsonl", "evals/it\u2019s.md", "ext/holdout.jsonl"],
};
tree.file("home/.claude/settings.json");
tree.file("repo/.pi/protect.json", JSON.stringify(PROTECT));
for (const file of [".env", ".env.example", "PLAN.md", "src/app.ts", "@scope/x.ts", "docs/open.md", "docs/locked.md", "docs/two words.md"]) tree.file(`repo/${file}`);
for (const file of ["docs/zerlegt-u\u0308.md", "docs/stra\u00DFe.md", "docs/gro\u00DF.md", "evals/holdout.jsonl", "evals/it\u2019s.md", "evals/dev.jsonl"]) tree.file(`repo/${file}`);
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
tree.link("repo/gitlink", ".git");
tree.link("repo/pilink", ".pi");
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
		/** The same for a bash command. */
		command: (command: string) => call("tool_call", { toolName: "bash", input: { command } })?.reason,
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
		for (const name of ["STRASSE", "stra\u1E9Ee", "STRA\u1E9EE", "Stra\u00DFe"]) {
			await blocks("write", `@docs/${name}.md`, "repo/docs/stra\u00DFe.md", /protected by \.pi\/protect\.json/);
		}
		await blocks("write", "@docs/gross.md", "repo/docs/gro\u00DF.md", /protected by \.pi\/protect\.json/);
		assert.equal(gate.reason("write", "@docs/strase.md"), undefined);
	});

	it("recognizes the repository and the harness under macOS's other paths to them", macOS, async () => {
		await blocks("write", `/System/Volumes/Data${repo}/docs/locked.md`, "repo/docs/locked.md", /write: docs\/locked\.md/);
		await blocks("write", `/System/Volumes/Data${tree.root}/home/.claude/settings.json`, "home/.claude/settings.json", /part of the agent harness/);
		const { dev, ino } = statSync(join(repo, "docs/locked.md"), { bigint: true });
		await blocks("edit", `/.vol/${dev}/${ino}`, "repo/docs/locked.md", /cannot tell which file/);
	});

	it("in the home directory under macOS's other path keeps its rules and the harness, also while ~/.agents is missing", macOS, () => {
		tree.file("home/.pi/protect.json", JSON.stringify({ write: ["locked.md"], read: ["holdout.jsonl"] }));
		assert.ok(!existsSync(join(tree.root, "home/.agents")));
		const home = `${tree.root}/home`;
		for (const [cwd, other] of [[`/System/Volumes/Data${home}`, home], [home, `/System/Volumes/Data${home}`]]) {
			const inHome = loadGate(cwd);
			for (const path of ["locked.md", `${cwd}/locked.md`, `${other}/locked.md`]) assert.match(inHome.reason("write", path) ?? "passed", /write: locked\.md/, path);
			for (const path of ["holdout.jsonl", `${other}/holdout.jsonl`]) assert.match(inHome.reason("read", path) ?? "passed", /read: holdout\.jsonl/, path);
			for (const path of [".agents/skills/x/SKILL.md", `${other}/.agents/skills/x/SKILL.md`]) assert.match(inHome.reason("write", path) ?? "passed", /part of the agent harness/, path);
			assert.equal(inHome.reason("write", `${other}/notes.md`), undefined);
		}
	});

	it("blocks a path that does not tell which file it is", () => {
		assert.match(gate.reason("write", "file://host/x") ?? "", /cannot tell which file file:\/\/host\/x is/);
	});

	it("blocks a path longer than any system opens, without looking at each of its levels", () => {
		const long = `${"a/".repeat(10_000)}x.txt`;
		for (const path of [long, `@${long}`]) {
			for (const tool of ["write", "read"]) assert.match(gate.reason(tool, path) ?? "", /cannot tell which file .*\(the path is longer than 4096 bytes\)/, tool);
		}
		assert.equal(gate.reason("write", `${"a/".repeat(100)}x.txt`), undefined);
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

describe("safety gate: the file a shell command writes or reads", () => {
	const env = /environment file/;
	const writes = (path: string) => [`echo x > ${path}`, `echo x >> ${path}`, `echo x >| "${path}"`, `make &> ${path}`, `ls | tee ${path}`, `ls | tee -a ${path}`, `cp src/app.ts ${path}`, `dd if=src/app.ts of=${path}`, `truncate -s 0 ${path}`, `sed -i s/a/b/ ${path}`];

	it("follows links, as for the file tools", () => {
		for (const command of writes("settings.txt")) assert.match(gate.command(command) ?? "passed", env, command);
		for (const command of writes("later.txt")) assert.match(gate.command(command) ?? "passed", /\.env\.local is an environment file/, command);
		for (const command of writes("linked/locked.md")) assert.match(gate.command(command) ?? "passed", /write: linked\/locked\.md/, command);
		assert.match(gate.command("echo x > shortcut/new/a.md") ?? "passed", /write: docs\/new\/\*\*/);
		assert.match(gate.command(`cd src && echo x > ${repo}/settings.txt`) ?? "passed", env);
	});

	it("reads through links are held to the read rules", () => {
		for (const command of ["cat ext/holdout.jsonl", "wc -l < ext/holdout.jsonl", `head ${repo}/ext/holdout.jsonl`]) {
			assert.match(gate.command(command) ?? "passed", /the command would read ext\/holdout\.jsonl is protected by \.pi\/protect\.json \(read: /, command);
		}
	});

	it("recognizes the repository, the harness and names as macOS does", macOS, () => {
		const other = `/System/Volumes/Data${repo}`;
		for (const command of writes(`${other}/docs/locked.md`)) assert.match(gate.command(command) ?? "passed", /write: docs\/locked\.md/, command);
		assert.match(gate.command(`cat ${other}/evals/holdout.jsonl`) ?? "passed", /read: evals\/holdout/);
		assert.match(gate.command(`echo x > /System/Volumes/Data${tree.root}/home/.claude/settings.json`) ?? "passed", /part of the agent harness/);
		assert.match(gate.command("echo x > docs/STRA\u1E9EE.md") ?? "passed", /protected by \.pi\/protect\.json/);
		const { dev, ino } = statSync(join(repo, "docs/locked.md"), { bigint: true });
		assert.match(gate.command(`echo x > /.vol/${dev}/${ino}`) ?? "passed", /redirect would write \/\.vol\/\d+\/\d+ does not tell which file it is/);
	});

	// The shell shortens these before it opens the file: `${X}` without a value to nothing, `[cc…]` to one letter.
	const unset = "${X}".repeat(1200);
	const changes = (path: string) => [...writes(path), `rm ${path}`, `mv ${path} old`, `mv src/app.ts ${path}`];

	it("blocks a long word that the shell shortens to a protected file behind a link", () => {
		for (const path of [`gitlink/${unset}config`, `gitlink/[${"c".repeat(5000)}]onfig`, `pilink/${unset}gate.json`, `shortcut/new/${unset}a.md`]) {
			for (const command of changes(path)) assert.match(gate.command(command) ?? "passed", /^Blocked by safety-gate/, command.slice(0, 60));
		}
	});

	it("blocks such a word under macOS's other path to the repository and the harness", macOS, () => {
		for (const path of [`${repo}/docs/new/${unset}a.md`, `${tree.root}/home/.claude/${unset}settings.json`, `${tree.root}/home/.agents/${unset}x.md`]) {
			for (const command of changes(`/System/Volumes/Data${path}`)) assert.match(gate.command(command) ?? "passed", /^Blocked by safety-gate/, command.slice(0, 60));
		}
	});

	it("leaves everything else alone", () => {
		const elsewhere = ["shortcut/open.md", "linked/other.md", "new.txt", "new dir/a.txt", "a/new/dir/b.txt", "../sibling/a.txt", "/tmp/scratch.txt", "/private/tmp/scratch.txt", "@scope/x.ts", "loop", ".env.example"];
		for (const path of [...elsewhere, "/dev/null", "/dev/stderr", "/dev/stdout", "/dev/fd/2", "/dev/tty", "$OUT/log.txt"]) {
			for (const command of [`echo x > ${path}`, `ls | tee ${path}`]) assert.equal(gate.command(command), undefined, command);
		}
		const commands = ["npm test 2>&1 | tail -5", "cat .env", "cat evals/dev.jsonl", "cat shortcut/open.md", "ls linked", "ls packages/@scope/x node_modules/@types/node", "cp docs/locked.md /tmp/copy.md", "curl -s https://example.com/a.json"];
		for (const command of commands) assert.equal(gate.command(command), undefined, command);
		// A word too long for a path is data.
		assert.equal(gate.command(`echo ${"QUJD/".repeat(2000)} | base64 -d`), undefined);
	});
});
