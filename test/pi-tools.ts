/** What the tests of the safety gate share: Pi's own file tools, asked for the path they open, and a temporary tree. */
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";

/** Pi must not download ripgrep for its grep tool here. */
process.env.PI_OFFLINE = "1";

export const PI_FILE_TOOLS = ["write", "edit", "read", "ls", "find", "grep"] as const;
export type PiFileTool = (typeof PI_FILE_TOOLS)[number];

/**
 * The absolute path Pi's `tool` opens for `path`, taken from the tool itself through its file
 * operations; nothing is read or written. Undefined when Pi gives up before it opens anything, as
 * grep does without ripgrep.
 */
export async function openedByPi(tool: PiFileTool, path: string, cwd: string): Promise<string | undefined> {
	let opened: string | undefined;
	const stop = (absolute: string): never => {
		opened = absolute;
		throw new Error("path seen");
	};
	const run = {
		write: () => createWriteToolDefinition(cwd, { operations: { mkdir: async () => {}, writeFile: async (absolute) => stop(absolute) } }).execute,
		edit: () => createEditToolDefinition(cwd, { operations: { access: async (absolute) => stop(absolute), readFile: async (absolute) => stop(absolute), writeFile: async () => {} } }).execute,
		read: () => createReadToolDefinition(cwd, { operations: { access: async (absolute) => stop(absolute), readFile: async (absolute) => stop(absolute) } }).execute,
		ls: () => createLsToolDefinition(cwd, { operations: { exists: stop, stat: stop, readdir: stop } }).execute,
		find: () => createFindToolDefinition(cwd, { operations: { exists: stop, glob: () => [] } }).execute,
		grep: () => createGrepToolDefinition(cwd, { operations: { isDirectory: stop, readFile: stop } }).execute,
	}[tool]() as (id: string, args: object, signal: undefined, onUpdate: undefined, ctx: object) => Promise<unknown>;
	const args = { path, content: "", pattern: "x", edits: [{ oldText: "a", newText: "b" }] };
	await run("call", args, undefined, undefined, { cwd }).catch(() => {});
	return opened;
}

/** A temporary tree that removes exactly what was put into it. */
export function temporaryTree(name: string) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), name)));
	const made = [root];
	const dir = (rel: string): string => {
		const path = join(root, rel);
		if (made.includes(path)) return path;
		dir(dirname(rel));
		mkdirSync(path);
		made.push(path);
		return path;
	};
	return {
		root,
		dir,
		file(rel: string, content = ""): void {
			writeFileSync(join(dir(dirname(rel)), rel.slice(rel.lastIndexOf("/") + 1)), content);
			made.push(join(root, rel));
		},
		link(rel: string, target: string): void {
			symlinkSync(target, join(dir(dirname(rel)), rel.slice(rel.lastIndexOf("/") + 1)));
			made.push(join(root, rel));
		},
		remove(): void {
			for (const path of made.reverse()) {
				if (lstatSync(path).isDirectory()) rmdirSync(path);
				else unlinkSync(path);
			}
		},
	};
}
