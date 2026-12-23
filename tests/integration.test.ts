import { agent, defaults, temp } from "./setup.ts";
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Runner, type RunnerOptions } from "../src/runner.ts";
import { Scheduler } from "../src/scheduler.ts";
import { getFinalOutput } from "../src/format.ts";
import { loadRunById, listRuns } from "../src/store.ts";
import type { NativeRetryStats, RunDefaults, RunOverrides } from "../src/types.ts";

const cli = path.join(
	path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
	"bundle/cli.js",
);
const provider = fileURLToPath(new URL("./fixtures/mock-provider.ts", import.meta.url));
const runnerFor = (scheduler = new Scheduler(), options: RunnerOptions = {}) =>
	new Runner({
		scheduler,
		invocation: { command: process.execPath, prefix: [cli, "--extension", provider] },
		killGraceMs: 1000,
		...options,
	});
const worker = { ...agent, tools: ["bash"], model: "subagents-test/fixture" };
process.env.SUBAGENTS_TEST_PROVIDER_LOG = path.join(temp, "provider.jsonl");
const calls = () =>
	fs.existsSync(process.env.SUBAGENTS_TEST_PROVIDER_LOG!)
		? fs.readFileSync(process.env.SUBAGENTS_TEST_PROVIDER_LOG!, "utf8").trim().split("\n").filter(Boolean).length
		: 0;

function installFixtureExtensions() {
	const extDir = path.join(process.env.PI_CODING_AGENT_DIR!, "extensions");
	const agentsDir = path.join(process.env.PI_CODING_AGENT_DIR!, "agents");
	fs.mkdirSync(extDir, { recursive: true });
	fs.mkdirSync(agentsDir, { recursive: true });
	const extension = fileURLToPath(new URL("../src/index.ts", import.meta.url));
	fs.writeFileSync(path.join(extDir, "subagents.ts"), `export { default } from ${JSON.stringify(extension)};`);
	fs.writeFileSync(path.join(extDir, "provider.ts"), `export { default } from ${JSON.stringify(provider)};`);
	fs.writeFileSync(
		path.join(agentsDir, "fixture-child.md"),
		"---\nname: fixture-child\ndescription: local test child\nmodel: subagents-test/fixture\nskills: false\ncontextFiles: false\nmaxTurns: 2\ntimeout: 10\n---\nComplete the fixture.",
	);
	return extDir;
}

test(
	"real pi RPC loads explicit guard with --no-extensions and resumes saved sessions",
	{ timeout: 20000 },
	async () => {
		const runner = runnerFor();
		const run = await runner.run(defaults, worker, "complete the fixture", { timeoutSeconds: 10 });
		assert.equal(run.status, "ok", `${run.errorMessage}\n${run.stderr}`);
		assert.match(getFinalOutput(run.messages), /fixture complete/);
		assert.equal(run.usage.cost, 0.01);
		assert.equal((await runner.scheduler.snapshot()).turns, 1);
		const resumed = await runner.run(defaults, worker, "follow up", { resumeFrom: run, timeoutSeconds: 10 });
		assert.equal(resumed.status, "ok", `${resumed.errorMessage}\n${resumed.stderr}`);
		assert.equal(resumed.usage.cost, 0.01);
		assert.ok(
			Number(getFinalOutput(resumed.messages).split("history=")[1]) >
				Number(getFinalOutput(run.messages).split("history=")[1]),
		);
	},
);

test("real Pi retries concurrent 429s independently inside one task attempt per child", { timeout: 30000 }, async () => {
	const cwd = path.join(temp, "retry-project");
	fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(cwd, ".pi", "settings.json"),
		JSON.stringify({ retry: { enabled: true, maxRetries: 6, baseDelayMs: 5 } }));
	const runner = runnerFor(undefined, {
		invocation: { command: process.execPath, prefix: [cli, "--approve", "--extension", provider] },
	});
	const updates: NativeRetryStats[] = [];
	const [recovered, failed] = await Promise.all([
		runner.run({ ...defaults, cwd }, worker, "NATIVE_RETRY_429", { timeoutSeconds: 20 }),
		runner.run({ ...defaults, cwd }, worker, "NATIVE_RETRY_429 EXHAUST", { timeoutSeconds: 20 }, undefined, undefined, (run) => {
			if (run.nativeRetries) updates.push(run.nativeRetries);
		}),
	]);
	assert.equal(recovered.status, "ok", recovered.errorMessage);
	assert.equal(recovered.errorMessage, undefined);
	assert.equal(recovered.usage.turns, 5);
	assert.deepEqual(recovered.nativeRetries, {
		count: 4, totalDelayMs: 75, recovered: 1, exhausted: 0, attempt: 4, maxAttempts: 6,
		delayMs: 40, status: "recovered", httpStatus: 429,
	});
	assert.equal(failed.status, "error");
	assert.match(failed.errorMessage!, /upstream_rate_limited/);
	assert.equal(failed.usage.turns, 7);
	assert.deepEqual(failed.nativeRetries, {
		count: 6, totalDelayMs: 315, recovered: 0, exhausted: 1, attempt: 6, maxAttempts: 6,
		delayMs: 160, status: "exhausted", httpStatus: 429,
	});
	assert.deepEqual([...new Set(updates.filter((u) => u.status === "retrying").map((u) => u.delayMs))], [5, 10, 20, 40, 80, 160]);
	for (const run of [recovered, failed]) {
		assert.equal(run.attempts, 1);
		const stored = loadRunById(run.id)!;
		assert.deepEqual(stored.nativeRetries, run.nativeRetries);
		assert.deepEqual(stored.attemptHistory![0].nativeRetries, run.nativeRetries);
		assert.deepEqual(listRuns(10).find((r) => r.id === run.id)?.nativeRetries, run.nativeRetries);
	}
	const tree = await runner.scheduler.snapshot();
	assert.equal(tree.turns, 12);
	assert.ok(Math.abs(tree.cost - 0.12) < 1e-8);
	assert.deepEqual(tree.requests, []);
});

test("real pi waits for a slow extension beyond the ordinary 15s RPC deadline", { timeout: 40000 }, async () => {
	const slow = path.join(temp, "slow-start.ts");
	fs.writeFileSync(slow, "export default async function () { await new Promise(resolve => setTimeout(resolve, 15250)); }");
	const before = calls();
	const runner = runnerFor(undefined, {
		invocation: { command: process.execPath, prefix: [cli, "--extension", provider, "--extension", slow] },
		stallTimeoutMs: 2000,
	});
	const run = await runner.run(defaults, worker, "complete the fixture", { timeoutSeconds: 35 });
	assert.equal(run.status, "ok", `${run.errorMessage}\n${run.stderr}`);
	assert.ok(run.attemptHistory![0].startupMs! > 15_000);
	assert.equal(calls() - before, 1);
});

test("real pi resumes a truncated session tail without mutating the source or rebilling history", { timeout: 20000 }, async () => {
	const runner = runnerFor();
	const original = await runner.run(defaults, worker, "original", { timeoutSeconds: 10 });
	assert.equal(original.status, "ok", `${original.errorMessage}\n${original.stderr}`);
	fs.appendFileSync(original.sessionFile!, '{"type":"usage","usage":');
	const source = fs.readFileSync(original.sessionFile!);
	const resumed = await runner.run(defaults, worker, "continuation", { resumeFrom: original, timeoutSeconds: 10 });
	assert.equal(resumed.status, "ok", `${resumed.errorMessage}\n${resumed.stderr}`);
	assert.ok(Math.abs(resumed.usage.cost - 0.01) < 1e-12);
	assert.ok(Math.abs((await runner.scheduler.snapshot()).cost - 0.02) < 1e-12);
	assert.deepEqual(fs.readFileSync(original.sessionFile!), source);
	for (const line of fs.readFileSync(resumed.sessionFile!, "utf8").trim().split("\n")) assert.doesNotThrow(() => JSON.parse(line));
});

test("real pi applies inherited and explicit thinking to the selected child model", { timeout: 60000 }, async (t) => {
	const reasoningModel = "subagents-test/fixture-reasoning";
	const cases: {
		name: string;
		agentModel?: string;
		agentThinking?: RunOverrides["thinking"];
		parentThinking?: RunDefaults["thinkingLevel"];
		overrides?: RunOverrides;
		expectedModel: string;
		expectedThinking?: RunOverrides["thinking"];
	}[] = [
		{
			name: "model override inherits max",
			agentModel: worker.model,
			overrides: { model: reasoningModel },
			expectedModel: "fixture-reasoning",
			expectedThinking: "max",
		},
		{
			name: "agent model inherits xhigh",
			agentModel: reasoningModel,
			parentThinking: "xhigh",
			expectedModel: "fixture-reasoning",
			expectedThinking: "xhigh",
		},
		{
			name: "agent thinking overrides parent",
			agentModel: reasoningModel,
			agentThinking: "low",
			expectedModel: "fixture-reasoning",
			expectedThinking: "low",
		},
		{
			name: "explicit off overrides agent and parent",
			agentModel: reasoningModel,
			agentThinking: "low",
			overrides: { thinking: "off" },
			expectedModel: "fixture-reasoning",
		},
		{
			name: "explicit max overrides parent low with inherited model",
			parentThinking: "low",
			overrides: { thinking: "max" },
			expectedModel: "fixture-reasoning",
			expectedThinking: "max",
		},
		{
			name: "pi clamps unsupported max to high",
			agentModel: "subagents-test/fixture-limited-reasoning",
			expectedModel: "fixture-limited-reasoning",
			expectedThinking: "high",
		},
		{
			name: "pi disables thinking for models without reasoning",
			agentModel: worker.model,
			expectedModel: "fixture",
		},
	];
	for (const scenario of cases) {
		await t.test(scenario.name, { timeout: 15000 }, async () => {
			const before = calls();
			const run = await runnerFor().run(
				{ ...defaults, model: reasoningModel, thinkingLevel: scenario.parentThinking ?? "max" },
				{ ...worker, model: scenario.agentModel, thinking: scenario.agentThinking },
				"complete the fixture",
				{ timeoutSeconds: 10, ...scenario.overrides },
			);
			assert.equal(run.status, "ok", `${run.errorMessage}\n${run.stderr}`);
			const requests = fs
				.readFileSync(process.env.SUBAGENTS_TEST_PROVIDER_LOG!, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.slice(before)
				.map((line) => JSON.parse(line));
			assert.equal(requests.length, 1);
			assert.equal(requests[0].model, scenario.expectedModel);
			assert.equal(requests[0].reasoning, scenario.expectedThinking);
		});
	}
});

test("real turn guard prevents the third provider call and captures bash evidence", { timeout: 15000 }, async () => {
	const before = calls();
	const run = await runnerFor().run(defaults, worker, "LOOP_TOOLS", { maxTurns: 2, timeoutSeconds: 10 });
	assert.equal(run.status, "max-turns", `${run.errorMessage}\n${run.stderr}`);
	assert.equal(calls() - before, 2);
	assert.equal(run.usage.turns, 2, JSON.stringify({ messages: run.messages, usage: run.usage, stderr: run.stderr }));
	assert.equal(run.artifacts?.verification.length, 2);
	assert.match(run.artifacts!.verification[0].output, /verified/);
});

test("real shared turn budget spans successive workers", { timeout: 20000 }, async () => {
	const scheduler = new Scheduler(undefined, { maxTurns: 1 });
	const runner = runnerFor(scheduler);
	const first = await runner.run(defaults, worker, "one", { timeoutSeconds: 10 });
	assert.equal(first.status, "ok", `${first.errorMessage}\n${first.stderr}`);
	const before = calls();
	const second = await runner.run(defaults, worker, "two", { timeoutSeconds: 10 });
	assert.equal(second.status, "budget");
	assert.equal(calls(), before);
	assert.equal((await scheduler.snapshot()).cost, 0.01);
});

test("real observed cost ceiling stops a tool loop", { timeout: 15000 }, async () => {
	const before = calls();
	const run = await runnerFor().run(defaults, worker, "LOOP_TOOLS", { maxCost: 0.01, timeoutSeconds: 10 });
	assert.equal(run.status, "budget", `${run.errorMessage}\n${run.stderr}`);
	assert.equal(calls() - before, 1);
});

test("real pi streaming resets the watchdog while a silent tool hits the stall limit", { timeout: 15000 }, async () => {
	const runner = runnerFor(undefined, { stallTimeoutMs: 500 });
	const streaming = await runner.run(defaults, worker, "STREAM_PROGRESS");
	assert.equal(streaming.status, "ok", `${streaming.errorMessage}\n${streaming.stderr}`);
	assert.equal(streaming.usage.cost, 0.01);
	const stalled = await runner.run(defaults, worker, "SLOW_CHILD");
	assert.equal(stalled.status, "timeout", `${stalled.errorMessage}\n${stalled.stderr}`);
	assert.match(stalled.errorMessage!, /stall timeout/);
	assert.equal(stalled.usage.cost, 0.01);
	assert.equal((await runner.scheduler.snapshot()).leases.length, 0);
});

test("real request cap holds through streamed responses and excludes request queue time from stalls", { timeout: 30000 }, async () => {
	const log = path.join(temp, "request-cap.jsonl");
	const scheduler = new Scheduler(undefined, { concurrency: 4, maxProcesses: 4, maxRequests: 1 });
	const stallTimeoutMs = 2000;
	const runner = runnerFor(scheduler, { stallTimeoutMs });
	const controller = new AbortController();
	const release = await scheduler.acquireRequest("test-blocker");
	process.env.SUBAGENTS_TEST_REQUEST_LOG = log;
	const pending = Array.from({ length: 4 }, () =>
		runner.run(defaults, worker, "STREAM_PROGRESS", { timeoutSeconds: 22 }, undefined, controller.signal));
	try {
		// Measure a full stall window *after* admission to the queue, not while
		// four Pi processes are loading or competing for the scheduler lock.
		try {
			await waitForRequestQueue(scheduler, { count: pending.length });
			await delay(stallTimeoutMs + 200);
			assert.equal((await scheduler.snapshot()).requests.filter((r) => !r.active).length, pending.length);
			assert.equal(fs.existsSync(log), false, "a provider started without a permit");
		} finally { await release(); }
		const runs = await Promise.all(pending);
		for (const run of runs) {
			assert.equal(run.status, "ok", `${run.errorMessage}\n${run.stderr}`);
			assert.match(fs.readFileSync(run.sessionFile!, "utf8"), /subagents-ex-request-wait/);
		}
		const events = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		let active = 0;
		let peak = 0;
		for (const event of events) { active += event.phase === "start" ? 1 : -1; peak = Math.max(peak, active); }
		assert.equal(events.length, 8);
		assert.equal(peak, 1);
		assert.equal(active, 0);
		const tree = await scheduler.snapshot();
		assert.deepEqual(tree.requests, []);
		assert.deepEqual(tree.leases, []);
		assert.ok(Math.abs(tree.cost - 0.04) < 1e-12);
	} finally {
		controller.abort();
		await Promise.allSettled(pending);
		delete process.env.SUBAGENTS_TEST_REQUEST_LOG;
	}
});

test("cancellation removes a real provider-capped waiter despite spare global capacity", { timeout: 30000 }, async () => {
	const log = path.join(temp, "request-cancel.jsonl");
	const gate = path.join(temp, "release-stream");
	process.env.SUBAGENTS_TEST_REQUEST_LOG = log;
	process.env.SUBAGENTS_TEST_STREAM_GATE = gate;
	const scheduler = new Scheduler(undefined, { concurrency: 2, maxRequests: 2, maxRequestsByProvider: { "subagents-test": 1 } });
	const runner = runnerFor(scheduler, { stallTimeoutMs: 5000 });
	const holder = new AbortController();
	const waiter = new AbortController();
	const pending: Promise<unknown>[] = [];
	try {
		// Keep a real stream open until the other worker has queued and exited.
		// Startup time is not evidence that the worker reached request admission.
		const first = runner.run(defaults, worker, "STREAM_PROGRESS", { timeoutSeconds: 20 }, undefined, holder.signal);
		pending.push(first);
		for (let i = 0; i < 300 && !fs.existsSync(log); i++) await delay(20);
		assert.ok(fs.existsSync(log), "first request did not start");
		let waiterId = "";
		const second = runner.run(defaults, worker, "queued request", { timeoutSeconds: 12 }, undefined, waiter.signal,
			(run) => { waiterId = run.id; });
		pending.push(second);
		await waitForRequestQueue(scheduler, { leaseId: waiterId });
		waiter.abort();
		const cancelled = await second;
		assert.equal(cancelled.status, "aborted", `${cancelled.errorMessage}\n${cancelled.stderr}`);
		assert.deepEqual((await scheduler.snapshot()).requests.map((r) => r.active), [true]);
		fs.writeFileSync(gate, "");
		const completed = await first;
		assert.equal(completed.status, "ok", `${completed.errorMessage}\n${completed.stderr}`);
		const events = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(events.filter((event) => event.phase === "start").length, 1);
		assert.deepEqual((await scheduler.snapshot()).requests, []);
		assert.deepEqual((await scheduler.snapshot()).leases, []);
	} finally {
		waiter.abort();
		holder.abort();
		await Promise.allSettled(pending);
		delete process.env.SUBAGENTS_TEST_STREAM_GATE;
		delete process.env.SUBAGENTS_TEST_REQUEST_LOG;
	}
});

async function waitForRequestQueue(scheduler: Scheduler, { count = 1, leaseId }: { count?: number; leaseId?: string }) {
	for (let i = 0; i < 350; i++) {
		const queued = (await scheduler.snapshot()).requests.filter((r) => !r.active && (leaseId === undefined || leaseId === r.leaseId));
		if (queued.length === count) return;
		await delay(20);
	}
	assert.fail(`Expected ${count} queued request(s) for ${leaseId ?? "all workers"}`);
}

test("actual automatic compaction shares request permits with streamed assistant responses", { timeout: 20000 }, async () => {
	const settingsFile = path.join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
	const settings = fs.readFileSync(settingsFile);
	const log = path.join(temp, "native-request-cap.jsonl");
	process.env.SUBAGENTS_TEST_REQUEST_LOG = log;
	fs.writeFileSync(settingsFile, JSON.stringify({ retry: { enabled: false }, packages: [],
		compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 1 } }));
	const events = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
	const scheduler = new Scheduler(undefined, { concurrency: 2, maxRequests: 1 });
	const runner = runnerFor(scheduler, { stallTimeoutMs: 5000 });
	const controller = new AbortController();
	const pending: Promise<unknown>[] = [];
	try {
		const native = runner.run(defaults, { ...worker, model: "subagents-test/fixture-compact" }, "NATIVE_COMPACT", { timeoutSeconds: 12 }, undefined, controller.signal);
		pending.push(native);
		for (let i = 0; i < 100 && !events().some((event) => event.kind === "summary"); i++)
			await new Promise((resolve) => setTimeout(resolve, 40));
		assert.ok(events().some((event) => event.kind === "summary"), "must exercise the actual native summarizer");
		const streamed = runner.run(defaults, worker, "STREAM_PROGRESS", { timeoutSeconds: 12 }, undefined, controller.signal);
		pending.push(streamed);
		const runs = await Promise.all([native, streamed]);
		for (const run of runs) assert.equal(run.status, "ok", `${run.errorMessage}\n${run.stderr}`);
		let active = 0, peak = 0;
		for (const event of events()) { active += event.phase === "start" ? 1 : -1; peak = Math.max(peak, active); }
		assert.equal(peak, 1);
		assert.equal(active, 0);
		assert.match(fs.readFileSync(runs[0].sessionFile!, "utf8"), /"type":"compaction"/);
		const tree = await scheduler.snapshot();
		assert.deepEqual(tree.requests, []);
		assert.deepEqual(tree.leases, []);
		assert.ok(Math.abs(tree.cost - events().filter((event) => event.phase === "start").length * 0.01) < 1e-12);
	} finally { controller.abort(); await Promise.allSettled(pending); fs.writeFileSync(settingsFile, settings); delete process.env.SUBAGENTS_TEST_REQUEST_LOG; }
});

test("cancelling a queued native compaction does not start an unadmitted summarizer", { timeout: 30000 }, async () => {
	const settingsFile = path.join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
	const settings = fs.readFileSync(settingsFile);
	const log = path.join(temp, "native-request-cancel.jsonl");
	const nativeGate = path.join(temp, "release-native-assistant");
	const streamedGate = path.join(temp, "release-competing-assistant");
	process.env.SUBAGENTS_TEST_REQUEST_LOG = log;
	fs.writeFileSync(settingsFile, JSON.stringify({ retry: { enabled: false }, packages: [],
		compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 1 } }));
	const events = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
	const scheduler = new Scheduler(undefined, { concurrency: 2, maxRequests: 1 });
	const runner = runnerFor(scheduler, { stallTimeoutMs: 5000 });
	const controller = new AbortController();
	const other = new AbortController();
	const pending: Promise<unknown>[] = [];
	let nativeId = "", streamedId = "";
	try {
		process.env.SUBAGENTS_TEST_STREAM_GATE = nativeGate;
		const native = runner.run(defaults, { ...worker, model: "subagents-test/fixture-compact" }, "STREAM_PROGRESS", { timeoutSeconds: 22 }, undefined, controller.signal,
			(run) => { nativeId = run.id; });
		pending.push(native);
		for (let i = 0; i < 300 && !fs.existsSync(log); i++) await delay(20);
		assert.ok(fs.existsSync(log), "native assistant did not start");
		// Let the first assistant finish only after the competing request is
		// ahead of its automatic compaction in the admission queue.
		process.env.SUBAGENTS_TEST_STREAM_GATE = streamedGate;
		const streamed = runner.run(defaults, worker, "STREAM_PROGRESS", { timeoutSeconds: 20 }, undefined, other.signal,
			(run) => { streamedId = run.id; });
		pending.push(streamed);
		await waitForRequestQueue(scheduler, { leaseId: streamedId });
		fs.writeFileSync(nativeGate, "");
		await waitForRequestQueue(scheduler, { leaseId: nativeId });
		controller.abort();
		const cancelled = await native;
		fs.writeFileSync(streamedGate, "");
		const completed = await streamed;
		assert.equal(cancelled.status, "aborted", `${cancelled.errorMessage}\n${cancelled.stderr}`);
		assert.equal(completed.status, "ok", `${completed.errorMessage}\n${completed.stderr}`);
		assert.equal(events().filter((event) => event.kind === "summary").length, 0);
		assert.deepEqual((await scheduler.snapshot()).requests, []);
		assert.deepEqual((await scheduler.snapshot()).leases, []);
	} finally {
		controller.abort(); other.abort();
		await Promise.allSettled(pending);
		fs.writeFileSync(settingsFile, settings);
		delete process.env.SUBAGENTS_TEST_STREAM_GATE;
		delete process.env.SUBAGENTS_TEST_REQUEST_LOG;
	}
});

test("actual native summary failure and in-flight abort release request admission", { timeout: 25000 }, async (t) => {
	for (const mode of ["failure", "abort"] as const) await t.test(mode, async () => {
		const settingsFile = path.join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
		const settings = fs.readFileSync(settingsFile);
		const log = path.join(temp, `native-request-${mode}.jsonl`);
		process.env.SUBAGENTS_TEST_REQUEST_LOG = log;
		fs.writeFileSync(settingsFile, JSON.stringify({ retry: { enabled: false }, packages: [],
			compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 1 } }));
		const events = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
		const scheduler = new Scheduler(undefined, { concurrency: 2, maxRequests: 1 });
		const runner = runnerFor(scheduler, { stallTimeoutMs: 5000 });
		const controller = new AbortController();
		const other = new AbortController();
		const pending: Promise<unknown>[] = [];
		try {
			const native = runner.run(defaults, { ...worker, model: "subagents-test/fixture-compact" },
				mode === "failure" ? "NATIVE_SUMMARY_FAIL" : "NATIVE_SUMMARY_ABORT", { timeoutSeconds: 12 }, undefined, controller.signal);
			pending.push(native);
			for (let i = 0; i < 100 && !events().some((event) => event.kind === "summary"); i++)
				await new Promise((resolve) => setTimeout(resolve, 40));
			assert.ok(events().some((event) => event.kind === "summary" && event.phase === "start"));
			const streamed = runner.run(defaults, worker, "STREAM_PROGRESS", { timeoutSeconds: 12 }, undefined, other.signal);
			pending.push(streamed);
			const [finished, completed] = await Promise.all([native, streamed]);
			// The fixture aborts actual compaction through ctx.abort(), not a process kill.
			// The completed assistant response remains valid after failed/aborted maintenance.
			assert.equal(finished.status, "ok", `${finished.errorMessage}\n${finished.stderr}`);
			assert.equal(completed.status, "ok", `${completed.errorMessage}\n${completed.stderr}`);
			assert.ok(events().some((event) => event.kind === "summary" && event.phase === "end" && event.outcome === (mode === "abort" ? "aborted" : "error")));
			let active = 0, peak = 0;
			for (const event of events()) { active += event.phase === "start" ? 1 : -1; peak = Math.max(peak, active); }
			assert.equal(peak, 1);
			assert.equal(active, 0);
			assert.deepEqual((await scheduler.snapshot()).requests, []);
			assert.deepEqual((await scheduler.snapshot()).leases, []);
		} finally {
			controller.abort(); other.abort(); await Promise.allSettled(pending);
			fs.writeFileSync(settingsFile, settings); delete process.env.SUBAGENTS_TEST_REQUEST_LOG;
		}
	});
});

test(
	"real nested delegation uses the default launcher, yields the parent slot, and bills descendants once",
	{ timeout: 30000 },
	async () => {
		const extDir = installFixtureExtensions();
		const runner = new Runner({ scheduler: new Scheduler(undefined, { concurrency: 1, maxRequests: 1 }), killGraceMs: 1000 });
		try {
			const run = await runner.run(defaults, { ...worker, extensions: true, tools: ["subagent"] }, "DELEGATE", {
				timeoutSeconds: 20,
				maxTurns: 3,
			});
			assert.equal(run.status, "ok", `${run.errorMessage}\n${run.stderr}`);
			const result = run.messages.find((m) => m.role === "toolResult" && m.toolName === "subagent");
			assert.ok(result && result.role === "toolResult");
			assert.equal(result.isError, false, JSON.stringify(result.content));
			assert.equal(run.usage.cost, 0.03);
			const tree = await runner.scheduler.snapshot();
			assert.equal(tree.runs, 2);
			assert.equal(tree.turns, 3);
			assert.equal(tree.cost, 0.03);
		} finally {
			fs.rmSync(extDir, { recursive: true, force: true });
		}
	},
);

test("real nested wrappers preserve managed provenance and bill unrelated tool usage", { timeout: 45000 }, async () => {
	const extDir = installFixtureExtensions();
	try {
		for (const prompt of ["WRAPPED_DELEGATE", "NESTED_WRAPPED_DELEGATE", "COLLECT_WRAPPED_DELEGATE"]) {
			const runner = new Runner({ scheduler: new Scheduler(undefined, { concurrency: 1 }), killGraceMs: 1000 });
			const run = await runner.run(defaults, { ...worker, extensions: true,
				tools: ["fixture_wrap", "fixture_collect", "fixture_charge", "subagent", "subagent_task_output"] }, prompt, {
				timeoutSeconds: 20, maxTurns: 3,
			});
			assert.equal(run.status, "ok", `${run.errorMessage}\n${run.stderr}`);
			const toolName = prompt === "COLLECT_WRAPPED_DELEGATE" ? "fixture_collect" : "fixture_wrap";
			const result = run.messages.find((m) => m.role === "toolResult" && m.toolName === toolName);
			assert.ok(result && result.role === "toolResult");
			assert.equal(result.isError, false, JSON.stringify(result.content));
			assert.ok(Math.abs(run.usage.cost - 0.032) < 1e-12, JSON.stringify(run.usage));
			assert.equal(run.usage.input, 32);
			const tree = await runner.scheduler.snapshot();
			assert.equal(tree.runs, 2);
			assert.equal(tree.turns, 3);
			assert.ok(Math.abs(tree.cost - 0.032) < 1e-12, JSON.stringify(tree));
		}
	} finally { fs.rmSync(extDir, { recursive: true, force: true }); }
});

test("real pi retains committed native compaction usage after cancellation and across sibling resumes", { timeout: 30000 }, async () => {
	const runner = runnerFor(undefined, { stallTimeoutMs: 500 });
	const run = await runner.run(defaults, worker, "COMPACT_THEN_HANG", { timeoutSeconds: 10 });
	assert.equal(run.status, "timeout", `${run.errorMessage}\n${run.stderr}`);
	assert.match(run.errorMessage!, /stall timeout/);
	assert.ok(Math.abs(run.usage.cost - 0.32) < 1e-12, JSON.stringify(run.usage));
	assert.equal(run.usage.input, 320);
	assert.ok(Math.abs((await runner.scheduler.snapshot()).cost - 0.32) < 1e-12);
	const entries = fs.readFileSync(run.sessionFile!, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.ok(entries.some((entry) => entry.type === "compaction" && entry.usage?.cost.total === 0.3));
	for (const task of ["first sibling", "second sibling"]) {
		const resumed = await runner.run(defaults, worker, task, { resumeFrom: run, timeoutSeconds: 10 });
		assert.equal(resumed.status, "ok", `${resumed.errorMessage}\n${resumed.stderr}`);
		assert.ok(Math.abs(resumed.usage.cost - 0.01) < 1e-12);
	}
	assert.ok(Math.abs((await runner.scheduler.snapshot()).cost - 0.34) < 1e-12);
});

test("child shutdown reports uncollected background usage before closing RPC", { timeout: 30000 }, async () => {
	const extDir = installFixtureExtensions();
	const runner = new Runner({ scheduler: new Scheduler(undefined, { concurrency: 2 }), killGraceMs: 5000 });
	try {
		const run = await runner.run(
			defaults,
			{ ...worker, extensions: true, tools: ["subagent"] },
			"BACKGROUND_DELEGATE",
			{ timeoutSeconds: 20, maxTurns: 3 },
		);
		assert.equal(run.status, "ok", `${run.errorMessage}\n${run.stderr}`);
		assert.equal(run.usage.cost, 0.03);
		assert.equal((await runner.scheduler.snapshot()).cost, 0.03);
		const session = fs.readFileSync(run.sessionFile!, "utf8");
		assert.match(session, /subagents-ex-accounting/);
	} finally {
		fs.rmSync(extDir, { recursive: true, force: true });
	}
});

test("real sibling resumes do not adopt each other's completed background tasks", { timeout: 40000 }, async () => {
	const extDir = installFixtureExtensions();
	const runner = new Runner({ scheduler: new Scheduler(undefined, { concurrency: 2 }), killGraceMs: 5000 });
	const agent = { ...worker, extensions: true, tools: ["subagent"] };
	try {
		const original = await runner.run(defaults, agent, "original", { timeoutSeconds: 20 });
		assert.equal(original.status, "ok", `${original.errorMessage}\n${original.stderr}`);
		const first = await runner.run(defaults, agent, "BACKGROUND_DELEGATE", { resumeFrom: original, timeoutSeconds: 20 });
		assert.equal(first.status, "ok", `${first.errorMessage}\n${first.stderr}`);
		assert.ok(Math.abs(first.usage.cost - 0.03) < 1e-12, JSON.stringify(first.usage));
		const second = await runner.run(defaults, agent, "independent follow-up", { resumeFrom: original, timeoutSeconds: 20 });
		assert.equal(second.status, "ok", `${second.errorMessage}\n${second.stderr}`);
		assert.ok(Math.abs(second.usage.cost - 0.01) < 1e-12, JSON.stringify(second.usage));
		const headers = [original, first, second].map((run) => JSON.parse(fs.readFileSync(run.sessionFile!, "utf8").split("\n")[0]));
		assert.equal(headers[0].id, headers[1].id);
		assert.equal(headers[0].id, headers[2].id);
		assert.ok(Math.abs((await runner.scheduler.snapshot()).cost - 0.05) < 1e-12);
		assert.doesNotMatch(fs.readFileSync(second.sessionFile!, "utf8"), /subagents-ex-accounting/);
	} finally { fs.rmSync(extDir, { recursive: true, force: true }); }
});

test(
	"tree-budget cancellation retains descendant charges even before their tool result returns",
	{ timeout: 30000 },
	async () => {
		const extDir = installFixtureExtensions();
		const runner = new Runner({
			scheduler: new Scheduler(undefined, { concurrency: 1, maxCost: 0.015 }),
			killGraceMs: 5000,
		});
		try {
			const run = await runner.run(
				defaults,
				{ ...worker, extensions: true, tools: ["subagent"] },
				"FOREGROUND_SLOW_DELEGATE",
				{ timeoutSeconds: 20, maxTurns: 3 },
			);
			assert.equal(run.status, "budget", `${run.errorMessage}\n${run.stderr}`);
			assert.equal(run.usage.cost, 0.02);
			assert.equal(run.usage.input, 20);
			assert.equal(run.attemptHistory?.[0].usage.cost, 0.02);
			assert.equal((await runner.scheduler.snapshot()).cost, 0.02);
		} finally {
			fs.rmSync(extDir, { recursive: true, force: true });
		}
	},
);
