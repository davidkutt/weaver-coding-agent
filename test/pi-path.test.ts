import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileNames, linkNames, openedNames, piPath, piReadPath } from "../extensions/lib/pi-path.ts";
import { openedByPi, PI_FILE_TOOLS, temporaryTree } from "./pi-tools.ts";

const tree = temporaryTree("weaver-pi-path-");
after(() => tree.remove());

describe("piPath", () => {
	const cwd = "/work/repo";
	const spellings = [
		"src/app.ts",
		"/etc/hosts",
		"@.env",
		"@@.env",
		"@/etc/hosts",
		"@~/notes.md",
		"\u00A0@x",
		"~",
		"~/notes.md",
		"~/../x",
		"~user/x",
		"$HOME/x",
		"a\u00A0b\u2003c\u202Fd\u3000e",
		"@\u00A0x",
		"file:///etc/hosts",
		"@file:///etc/a%20b%2Ec",
		"FILE:///etc/hosts",
		"file:/etc/hosts",
		"src/../.env",
		".env/.",
		".env/x/..",
		"src//./app.ts",
		"//etc//hosts",
		" x ",
		'"x"',
		"it's",
		"u\u0308.md",
		"\u00FC.md",
		"a\\b",
	];

	for (const tool of PI_FILE_TOOLS) {
		it(`is the path Pi's ${tool} opens`, async (t) => {
			if ((await openedByPi(tool, "x", cwd)) === undefined) return t.skip(`Pi's ${tool} is not available here`);
			for (const path of spellings) assert.equal(piPath(path, cwd), await openedByPi(tool, path, cwd), JSON.stringify(path));
		});
	}

	// A new Pi may strip other characters or turn other spaces into plain ones; the list above would not show it.
	const special = Array.from({ length: 0x10ffff }, (_, index) => index + 1)
		.filter((code) => code < 0xd800 || code > 0xdfff)
		.map((code) => String.fromCodePoint(code))
		.filter((char) => (char < "\x80" ? /[^a-z0-9/]/i : /[\p{Z}\p{Cc}\p{Cf}\p{P}]/u).test(char));
	for (const tool of PI_FILE_TOOLS) {
		it(`keeps and changes the characters Pi's ${tool} does: every space, control and punctuation character, in front, inside and at the end`, async (t) => {
			if ((await openedByPi(tool, "x", cwd)) === undefined) return t.skip(`Pi's ${tool} is not available here`);
			assert.ok(special.length > 1000 && special.includes("@") && special.includes("\u3000"));
			for (const char of special) {
				for (const path of [`${char}x`, `a${char}x${char}`]) assert.equal(piPath(path, cwd), await openedByPi(tool, path, cwd), JSON.stringify(path));
			}
		});
	}

	it("throws where Pi opens nothing", async () => {
		for (const path of ["file://host/x", "@file:///a%2Fb", "file://%"]) {
			assert.throws(() => piPath(path, cwd), path);
			assert.equal(await openedByPi("write", path, cwd), undefined, path);
		}
	});

	it("resolves ~ against the home directory", () => assert.equal(piPath("@~/x", cwd), join(homedir(), "x")));
});

describe("piReadPath", () => {
	it("is the path Pi's read opens, with macOS's spellings of a file name", async () => {
		const files = ["it\u2019s.md", "both\u2019s.md", "both's.md", "Shot 1.00\u202FPM.md", "l\u2019e\u0301te\u0301.md", "plain.md"];
		for (const file of files) tree.file(`read/${file}`);
		const cwd = tree.dir("read");
		for (const path of ["it's.md", "both's.md", "Shot 1.00 PM.md", "l'\u00E9t\u00E9.md", "@it's.md", "plain.md", "missing's.md"]) {
			assert.equal(piReadPath(path, cwd), await openedByPi("read", path, cwd), path);
		}
		assert.equal(piReadPath("it's.md", cwd), join(cwd, "it\u2019s.md"));
	});
});

describe("linkNames, fileNames and openedNames", () => {
	it("lists every name on the way through links, also to a file that does not exist", () => {
		tree.file("links/real/a.md");
		tree.link("links/dir", "real");
		tree.link("links/far", join(tree.root, "links/dir"));
		tree.link("links/real/up", "../later/new.md");
		const at = (rel: string) => join(tree.root, "links", rel);
		assert.deepEqual(linkNames(at("real/a.md")), [at("real/a.md")]);
		assert.deepEqual(linkNames(at("far/a.md")), [at("far/a.md"), at("dir/a.md"), at("real/a.md")]);
		assert.deepEqual(linkNames(at("dir/up")), [at("dir/up"), at("real/up"), at("later/new.md")]);
	});
	it("ends on a loop", () => {
		tree.link("links/loop", "loop");
		assert.ok(linkNames(join(tree.root, "links/loop/x")).length <= 41);
	});
	it("adds the name below a known directory that the path reaches another way", () => {
		tree.file("known/a.md");
		tree.link("other", "known");
		const names = openedNames("write", "@other/a.md", tree.root, [tree.dir("known")]);
		assert.deepEqual(names, [join(tree.root, "other/a.md"), join(tree.root, "known/a.md")]);
	});
	it("knows a directory by every path it has in the list, also as the place of one that does not exist yet", () => {
		// Pi in the home directory, which it knows by another path, while ~/.agents is missing.
		tree.file("home/a.md");
		tree.link("home2", "home");
		const at = (rel: string) => join(tree.root, rel);
		const dirs = [at("home2"), at("home/.agents")];
		for (const known of [dirs, dirs.toReversed()]) {
			assert.deepEqual(new Set(fileNames(at("home/a.md"), known)), new Set([at("home/a.md"), at("home2/a.md")]), "the repository's rules see the file");
			assert.ok(fileNames(at("home2/.agents/skills/x.md"), known).includes(at("home/.agents/skills/x.md")), "and so does the harness");
		}
	});
	it("takes the path literally in fileNames: Pi's spellings are Pi's", () => {
		assert.deepEqual(fileNames(join(tree.root, "@other/a.md"), []), [join(tree.root, "@other/a.md")]);
	});
	it("refuses a path longer than any system opens", () => {
		assert.throws(() => fileNames(`/${"a".repeat(4096)}`, []), /longer than 4096 bytes/);
		assert.throws(() => fileNames(`/${"\u00E4".repeat(2048)}`, []), /longer than 4096 bytes/);
		assert.deepEqual(fileNames(`/${"a".repeat(4095)}`, []), [`/${"a".repeat(4095)}`]);
	});
});
