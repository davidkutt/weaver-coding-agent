import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Which file Pi's read, write, edit, grep, find and ls open for the path in a tool call, so that
 * safety-gate.ts checks that file and not only the text the model wrote. The second half (linkNames,
 * fileNames) is the operating system's part and holds for every program: the Cursor adapter and the
 * rules for shell commands use it too, without Pi's spellings.
 */

/**
 * The absolute path Pi makes of `path`: Unicode spaces become plain ones, one leading `@` goes, `~`
 * and `file://` are resolved. The same steps in the same order as `resolveToCwd` in Pi 1.5.0
 * (dist/core/tools/path-utils.js, dist/utils/paths.js), which Pi does not export;
 * test/pi-path.test.ts compares the result with Pi's own tools. Throws where Pi throws: on a
 * `file://` URL that names no local file.
 */
export function piPath(path: string, cwd: string): string {
	const spaced = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
	const plain = spaced.startsWith("@") ? spaced.slice(1) : spaced;
	if (plain === "~" || plain.startsWith("~/")) return resolve(cwd, join(homedir(), plain.slice(2)));
	return resolve(cwd, plain.startsWith("file://") ? fileURLToPath(plain) : plain);
}

/**
 * The path Pi's read opens (`resolveReadPathAsync`): when `path` does not exist, the first of the
 * spellings macOS uses in file names that does.
 */
export function piReadPath(path: string, cwd: string): string {
	const plain = piPath(path, cwd);
	const decomposed = plain.normalize("NFD");
	const curly = (value: string) => value.replace(/'/g, "\u2019");
	const spellings = [plain, plain.replace(/ (AM|PM)\./gi, "\u202F$1."), decomposed, curly(plain), curly(decomposed)];
	return spellings.find((spelling) => existsSync(spelling)) ?? plain;
}

/** More links than macOS (32) and Linux (40) follow; opening such a path fails. */
const MAX_LINKS = 40;

function linkTarget(path: string): string | undefined {
	try {
		// lstat first: a command may name hundreds of paths, and an error for every plain folder is slow.
		return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(path) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Every name `path` has on the way to its file: the path itself, then one name per symlink that is
 * followed; the last one is free of symlinks. A rule may name any of them. A link whose target does
 * not exist yet is followed too, because writing to the link creates the target.
 */
export function linkNames(path: string): string[] {
	const root = parse(resolve(path)).root;
	const names = [resolve(path)];
	let current = root;
	let pending = names[0].slice(root.length).split(sep);
	while (pending.length && names.length <= MAX_LINKS) {
		const [part, ...rest] = pending;
		const next = join(current, part);
		const target = linkTarget(next);
		if (target === undefined) {
			current = next;
			pending = rest;
			continue;
		}
		if (isAbsolute(target)) current = root;
		pending = [...target.split(sep), ...rest];
		names.push(join(current, ...pending));
	}
	return names;
}

function identity(path: string): string | undefined {
	try {
		const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
		return stats && `${stats.dev}:${stats.ino}`;
	} catch {
		return undefined;
	}
}

/**
 * `path` as a path below the one of the `known` directories (by identity) it lies in, once for each
 * path that directory is known by, or `path` itself. macOS reaches a directory by more than one path
 * without any symlink (`/System/Volumes/Data/Users` is `/Users`), and realpath keeps the one it was given.
 */
function belowKnownDir(path: string, known: ReadonlyMap<string, readonly string[]>): string[] {
	for (let dir = path; ; dir = dirname(dir)) {
		const id = identity(dir);
		const found = id === undefined ? undefined : known.get(id);
		if (found) return found.map((spelling) => join(spelling, path.slice(dir.length)));
		if (dir === dirname(dir)) return [path];
	}
}

/** `path`, or the part of it that exists. */
function existingPart(path: string): string {
	let current = path;
	while (!existsSync(current)) current = dirname(current);
	return current;
}

/** Throws when `path`, or the part of it that exists, can be opened but has no real path (macOS: `/.vol/<device>/<inode>`). */
function requireRealPath(path: string): void {
	const current = existingPart(path);
	try {
		realpathSync.native(current);
	} catch {
		realpathSync(current);
	}
}

/** No system opens a longer path (macOS: 1024 bytes, Linux: 4096), and every level of it costs lookups. */
export const MAX_PATH_BYTES = 4096;

/**
 * Every absolute name of the file at the absolute `path`, for openedPathReason in safety-rules.ts:
 * one per symlink on the way, and the same below the directory of `dirs` it lies in. `dirs` are the
 * canonical directories the rules speak about: the repository and the harness. Throws when the file
 * cannot be told; the caller blocks then.
 */
export function fileNames(path: string, dirs: readonly string[]): string[] {
	if (Buffer.byteLength(path) > MAX_PATH_BYTES) throw new Error(`the path is longer than ${MAX_PATH_BYTES} bytes`);
	const names = linkNames(path);
	requireRealPath(names[names.length - 1]);
	// A directory that does not exist yet (`~/.agents`) is known by the one it would lie in. That may be
	// the repository under another path: both count, or the rules of one of them would miss the file.
	const known = new Map<string, string[]>();
	for (const dir of dirs.map(existingPart)) {
		const id = identity(dir);
		if (id !== undefined) known.set(id, [...(known.get(id) ?? []), dir]);
	}
	return [...new Set([...names, ...names.flatMap((name) => belowKnownDir(name, known))])];
}

/** The names of the file that Pi's `tool` opens for `path` (fileNames). Throws where fileNames and piPath do. */
export function openedNames(tool: string, path: string, cwd: string, dirs: readonly string[]): string[] {
	return fileNames(tool === "read" ? piReadPath(path, cwd) : piPath(path, cwd), dirs);
}
