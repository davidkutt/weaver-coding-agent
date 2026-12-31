/**
 * The path policy for one repository, as Pi's safety-gate.ts builds it, plus the parts of the
 * harness only Cursor has (lib/harness.ts). The rules themselves stay in extensions/lib/.
 */

import { dirname } from "node:path";
import { canonicalPath } from "../../extensions/lib/canonical-path.ts";
import { CURSOR_HARNESS_FILES, cursorHarnessDirs, cursorHarnessExceptions } from "../../extensions/lib/harness.ts";
import { fileNames } from "../../extensions/lib/pi-path.ts";
import { existingMatches, loadProtectConfig } from "../../extensions/lib/protect-config.ts";
import type { PathPolicy } from "../../extensions/lib/safety-rules.ts";
import type { AdapterContext } from "./context.ts";
import { gitRootAbove, isInside } from "./payload.ts";

/** The deepest workspace root that contains `path`, taken as it is spelled, else the nearest git work tree above it. */
function repositoryAt(path: string, roots: readonly string[]): string | undefined {
	const containing = roots.filter((root) => isInside(path, root)).sort((a, b) => b.length - a.length);
	return containing[0] ?? gitRootAbove(path);
}

/**
 * The repository a path belongs to: the deepest workspace root that contains it, else the nearest
 * git work tree above it (a Cursor worktree under `~/.cursor/worktrees/` that is not a workspace
 * root), else none.
 */
export function repositoryFor(path: string, roots: readonly string[]): string | undefined {
	return repositoryAt(canonicalPath(path), roots);
}

/**
 * Every repository whose rules speak about `path`: the one its file lies in (repositoryFor), then
 * those that hold a symlink on the way to it, because a rule may name the link. All `roots` when the
 * file cannot be told. The names come from the same function as in weaver, but from the path as
 * Cursor gives it: hooks get an absolute path (docs/research/cursor-hooks.md, C1), so Pi's spellings
 * (`@`, `file://`, Unicode spaces) are plain characters here.
 */
export function repositoriesFor(path: string, roots: readonly string[]): (string | undefined)[] {
	const repos = new Set([repositoryFor(path, roots)]);
	let names = roots;
	try {
		names = fileNames(path, roots);
	} catch {
		// protectedFileReason blocks the path where rules apply
	}
	for (const name of names) {
		let found = repositoryAt(name, roots);
		while (found) {
			const repo = canonicalPath(found);
			repos.add(repo);
			// Found through a link: the repository that holds the link lies further up.
			found = repo === found ? undefined : repositoryAt(dirname(found), roots);
		}
	}
	return [...repos];
}

export type PolicyResult = { policy: PathPolicy; repo?: string } | { error: string; repo: string };

/** Whether paths are compared without regard to case: on macOS (APFS), unless the context says otherwise. */
export function caseInsensitive(context: AdapterContext): boolean {
	return context.caseInsensitive ?? process.platform === "darwin";
}

/**
 * The policy for `repo`, or the error of an invalid `.pi/protect.json` there. Without a repository
 * only the built-in rules and the harness apply.
 */
export function policyFor(repo: string | undefined, context: AdapterContext): PolicyResult {
	const harnessDirs = cursorHarnessDirs({ weaverDir: context.weaverDir, home: context.home, env: context.env });
	const knownDirs = [...(repo ? [canonicalPath(repo)] : []), ...harnessDirs];
	const harness = {
		harnessDirs,
		harnessExceptions: cursorHarnessExceptions({ home: context.home }),
		harnessFiles: CURSOR_HARNESS_FILES,
		agent: "Cursor",
		canonical: canonicalPath,
		names: (path: string) => fileNames(path, knownDirs),
		caseInsensitive: caseInsensitive(context),
	};
	if (!repo) return { policy: { cwd: context.home, write: [], read: [], ...harness } };
	let config;
	try {
		config = loadProtectConfig(repo);
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error), repo };
	}
	const read = config?.read ?? [];
	return {
		repo,
		policy: {
			cwd: repo,
			write: config?.write ?? [],
			read,
			readFiles: read.length ? existingMatches(repo, read, harness.caseInsensitive) : [],
			commands: config?.commands ?? [],
			...harness,
		},
	};
}
