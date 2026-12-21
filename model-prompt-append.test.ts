import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

// Exercise the single-file extension without loading Pi or calling a provider.
const source = stripTypeScriptTypes(
	readFileSync(new URL("./model-prompt-append.ts", import.meta.url), "utf8"),
)
	.replace(/^import .*;$/gm, "")
	.replace(/export default function\s*\(pi\s*\)/, "function register(pi)");

const rule = (models: unknown = ["*"], append: unknown = "Guideline") => ({ models, append });
const config = (rules: unknown) => ({ modelPromptAppend: { rules } });

/** `settings` stands in for Pi's effective settings; reassign `run.settings` to simulate `/reload`. */
function harness(settings: unknown) {
	let handler: (event: unknown, ctx: unknown) => Promise<void>;
	const sandbox: Record<string, any> = {};
	vm.createContext(sandbox);
	vm.runInContext(source, sandbox);
	const statuses = new Map<string, string | undefined>();
	const ui = {
		setStatus: (key: string, text: string | undefined) => statuses.set(key, text),
	};
	const run = Object.assign(
		async ({ provider = "openai-codex", id = "gpt-6-astra", guidelines = [] }: { provider?: string; id?: string; guidelines?: string[] } = {}) => {
			await handler!(
				{ systemPromptOptions: { promptGuidelines: guidelines } },
				{ cwd: "/project", model: { provider, id }, hasUI: true, ui },
			);
			return guidelines;
		},
		// The "zz-" key sorts last, so the footer renders this status rightmost.
		{ settings, status: () => statuses.get("zz-model-prompt-append") },
	);
	(sandbox.register as (pi: unknown) => void)({
		on: (_: string, fn: typeof handler) => { handler = fn; },
		getSettings: () => structuredClone(run.settings),
	});
	return run;
}

test("literal and wildcard matching are case insensitive", async () => {
	for (const pattern of ["GPT-6-ASTRA", "OPENAI-CODEX/GPT-6-ASTRA", "*GPT-6*"]) {
		assert.deepEqual(await harness(config([rule([pattern])]))(), ["Guideline"]);
	}
});

test("virtual selection matches its ID, provider and wildcard rules, not physical targets", async () => {
	const run = harness(config([
		rule(["auto"], "Virtual ID"),
		rule(["jev/auto"], "Virtual selection"),
		rule(["*"], "Any selection"),
		rule(["*gpt-6*", "openai/gpt-6-astra"], "Physical target"),
	]));
	assert.deepEqual(await run({ provider: "jev", id: "auto" }), [
		"Virtual ID", "Virtual selection", "Any selection",
	]);
});

test("missing settings are inert", async () => {
	for (const settings of [{}, { modelPromptAppend: {} }, config([])]) {
		assert.deepEqual(await harness(settings)(), []);
	}
});

// The extension relies on Pi for merging and trust, so pin that contract against the real SettingsManager.
test("Pi's effective settings keep the custom key; trusted project rules replace global rules", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "model-prompt-append-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const write = (path: string, value: unknown) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(value));
	};
	const rules = (cwd: string, trusted: boolean) => {
		const manager = SettingsManager.create(join(dir, cwd), join(dir, "agent"));
		manager.setProjectTrusted(trusted);
		return (manager.getSettings() as { modelPromptAppend?: unknown }).modelPromptAppend;
	};
	write(join(dir, "agent", "settings.json"), config([rule()]));
	write(join(dir, "replaces", ".pi", "settings.json"), config([rule(["x"], "Project")]));
	write(join(dir, "disables", ".pi", "settings.json"), config([]));
	write(join(dir, "inherits", ".pi", "settings.json"), { modelPromptAppend: {} });

	assert.deepEqual(rules("replaces", false), config([rule()]).modelPromptAppend);
	assert.deepEqual(rules("replaces", true), config([rule(["x"], "Project")]).modelPromptAppend);
	assert.deepEqual(rules("disables", true), config([]).modelPromptAppend);
	assert.deepEqual(rules("inherits", true), config([rule()]).modelPromptAppend);
});

test("preserves other guidelines, deduplicates, and reevaluates the model", async () => {
	const run = harness(config([rule(["gpt-6-astra"], ["Existing", "New", " "]), rule(["*gpt*"], "New")]));
	assert.deepEqual(await run({ guidelines: ["Existing"] }), ["Existing", "New"]);
	assert.deepEqual(await run({ id: "other" }), []);
});

test("footer status shows while the selected model has appended guidelines", async () => {
	const run = harness(config([rule(["*gpt-6*"], ["A", "B"])]));
	assert.equal(run.status(), undefined);
	await run();
	assert.equal(run.status(), "prompt append (2)");
	await run({ id: "other" });
	assert.equal(run.status(), undefined);
});

test("footer status clears when settings become invalid", async () => {
	const run = harness(config([rule()]));
	await run();
	assert.equal(run.status(), "prompt append (1)");
	run.settings = config("typo");
	await assert.rejects(run());
	assert.equal(run.status(), undefined);
});

test("malformed rules report their location before any prompt mutation", async () => {
	for (const invalid of [rule("*"), rule([42]), null, rule(["*"], [42])]) {
		const guidelines = ["Existing"];
		await assert.rejects(harness(config([rule(), invalid]))({ guidelines }), /modelPromptAppend\.rules\[1\]/);
		assert.deepEqual(guidelines, ["Existing"]);
	}
});

test("invalid configuration is not treated as missing", async () => {
	await assert.rejects(harness(config("typo"))(), /modelPromptAppend\.rules must be an array/);
	await assert.rejects(harness({ modelPromptAppend: 42 })(), /modelPromptAppend must be an object/);
});
