import "./setup.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { openDashboard } from "../src/dashboard.ts";
import { renderSubagentResult } from "../src/render.ts";
import { emptyUsage, newRunRecord } from "../src/types.ts";
import { resultFor } from "../src/orchestrator.ts";
import { TaskManager } from "../src/tasks.ts";
import { listRuns, saveRun } from "../src/store.ts";

const theme = { fg: (_color: unknown, text: string) => text, bold: (text: string) => text };
test("dashboard emits physical lines within terminal width and scrolls selection into view", async () => {
	const tasks = Array.from({ length: 24 }, (_, i) => ({
		id: `task-${i}`,
		label: `label-${i} 日本語`,
		summary: "first\nsecond",
		usage: emptyUsage(),
		startedAt: Date.now(),
		status: "running",
		kind: "single",
	}));
	let closed = false;
	let hydrations = 0;
	const ctx = {
		ui: {
			custom: async (factory: Function) => {
				const component = factory({ requestRender() {}, terminal: { rows: 30 } }, theme, {}, () => {
					closed = true;
				});
				try {
					for (const width of [8, 25, 80])
						for (const line of component.render(width)) {
							assert.ok(!line.includes("\n"));
							assert.ok(visibleWidth(line) <= width);
						}
					for (let i = 0; i < 20; i++) component.handleInput("\u001b[B");
					const selected = component.render(100).find((line: string) => line.startsWith("›"));
					assert.match(selected, /task-3/);
					assert.equal(hydrations, 0, "routine list rendering must not hydrate saved task results");
					component.handleInput("\r");
					assert.equal(hydrations, 1, "opening a task explicitly hydrates its compact saved result");
					for (const line of component.render(12)) {
						assert.ok(!line.includes("\n"));
						assert.ok(visibleWidth(line) <= 12);
					}
					component.handleInput("\u001b");
				} finally {
					component.handleInput("q");
				}
			},
		},
	};
	await openDashboard(ctx as any, {
		list: () => [...tasks], runningCount: () => tasks.length,
		get: (id: string) => { hydrations++; return tasks.find((task) => task.id === id); },
	} as any, () => []);
	assert.ok(closed);
});

test("dashboard distinguishes live Pi backoff from exhausted retries in task and history views", async () => {
	const tasks = new TaskManager();
	const run = newRunRecord("run-retry-dashboard", "reviewer", "bundled", "review", process.cwd());
	run.status = "running";
	run.attempts = 1;
	run.nativeRetries = {
		count: 2, totalDelayMs: 6000, recovered: 0, exhausted: 0, attempt: 2, maxAttempts: 2,
		delayMs: 4000, status: "retrying", httpStatus: 429,
	};
	const result = () => resultFor({ mode: "single", results: [run], status: run.status === "running" ? "running" : "error",
		agentScope: "user", projectAgentsDir: null });
	let finish!: () => void;
	const gate = new Promise<void>((resolve) => { finish = resolve; });
	const task = tasks.start("single", run.agent, false, async (_signal, update) => {
		update(result());
		await gate;
		return result();
	});
	await Promise.resolve();
	assert.match(task.summary, /Pi retry 2\/2/);
	const check = async (label: RegExp) => {
		saveRun(run);
		await openDashboard({ ui: { custom: async (factory: Function) => {
			const component = factory({ requestRender() {}, terminal: { rows: 40 } }, theme, {}, () => {});
			const view = () => component.render(120).join("\n");
			try {
				assert.match(view(), label);
				component.handleInput("\r");
				assert.match(view(), label);
				component.handleInput("\u001b");
				component.handleInput("\u001b[B");
				component.handleInput("\r");
				assert.match(view(), label);
				component.handleInput("\u001b");
			} finally { component.handleInput("q"); }
		} } } as any, tasks, () => listRuns(1));
	};
	try {
		await check(/Pi retry 2\/2 · 4s backoff · HTTP 429/);
	} finally {
		run.status = "error";
		run.endedAt = Date.now();
		run.nativeRetries = { ...run.nativeRetries, status: "exhausted", exhausted: 1 };
		finish();
		await task.done;
	}
	await check(/Pi retries: 2 · 1 exhausted \(2\/2\) · 6s backoff/);
});

test("empty background result renders the task card", () => {
	const component = renderSubagentResult(
		{ content: [{ type: "text", text: "fallback" }], details: { mode: "background", taskId: "task-abc", results: [] } },
		{ expanded: false },
		theme,
	);
	assert.match(component.render(80).join("\n"), /Collect with subagent_task_output/);
});
