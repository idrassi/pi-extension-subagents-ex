// Deterministic RPC peer for transport, retry, persistence and cancellation tests.
import { createInterface } from "node:readline";
import * as fs from "node:fs";
const scenario = process.argv[2];
const sessionFile = process.argv[process.argv.indexOf("--session") + 1];
const messages = fs.existsSync(sessionFile)
	? fs
			.readFileSync(sessionFile, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((s) => JSON.parse(s))
	: [];
const send = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const response = (req, data) => send({ type: "response", id: req.id, command: req.type, success: true, data });
const usage = (n) => ({
	input: n * 10,
	output: n * 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: n * 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: n / 10 },
});
const assistant = (text, n = 1, stopReason = "stop", errorMessage) => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "test",
	provider: "test",
	model: "test",
	usage: usage(n),
	stopReason,
	errorMessage,
	timestamp: Date.now(),
});
const record = (message) => {
	messages.push(message);
	fs.appendFileSync(sessionFile, `${JSON.stringify(message)}\n`);
	send({ type: "message_end", message });
};
const settle = () => send({ type: "agent_settled" });
let prompt;
if (scenario === "hang") process.on("SIGTERM", () => {});
const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
	const req = JSON.parse(line);
	if (req.type === "get_commands") {
		if (scenario === "startup-hang") {
			process.stderr.write("x".repeat(40_000) + "startup diagnostics\n");
			send({ type: "extension_ui_request", method: "notify", id: "status", message: "not a command response" });
			return;
		}
		if (scenario === "slow-start") {
			// A session_start hook may run work before the reader handles our command.
			settle();
			await new Promise((r) => setTimeout(r, 400));
		}
		const guard = { name: "subagents-ex-guard", source: scenario === "template" ? "prompt" : "extension" };
		return response(req, { commands: scenario === "no-guard" ? [] : [guard] });
	}
	if (req.type === "get_session_stats") {
		if (scenario === "stats-error")
			return send({ type: "response", id: req.id, command: req.type, success: false, error: "stats unavailable" });
		const totals = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 };
		for (const msg of messages) {
			for (const key of Object.keys(totals.tokens)) totals.tokens[key] += msg.usage?.[key] ?? 0;
			totals.cost += msg.usage?.cost.total ?? 0;
		}
		if (scenario === "extra-stats" && messages.length) {
			totals.cost += 0.3;
			totals.tokens.input += 30;
		}
		return response(req, totals);
	}
	if (req.type === "steer") {
		response(req);
		record(assistant(`steered: ${req.message}`));
		return settle();
	}
	if (req.type !== "prompt") return;
	prompt = req.message;
	if (scenario === "handled") return response(req, { disposition: "handled" });
	if (scenario === "slow-ack") await new Promise((r) => setTimeout(r, 900));
	response(req);
	if (scenario === "linger") setInterval(() => {}, 1000);
	if (scenario === "hang") {
		record(assistant("waiting", 1, "toolUse"));
		setInterval(() => {}, 1000);
		return;
	}
	if (scenario === "noise") {
		record(assistant("waiting", 1, "toolUse"));
		setInterval(() => {
			process.stderr.write("still alive\n");
			send({ type: "response", id: "unrelated", success: true, data: {} });
		}, 50);
		return;
	}
	if (scenario === "stream-progress" || scenario === "tool-progress") {
		if (scenario === "tool-progress")
			send({ type: "tool_execution_start", toolCallId: "working", toolName: "bash", args: {} });
		for (let i = 0; i < 12; i++) {
			await new Promise((r) => setTimeout(r, 75));
			send(
				scenario === "stream-progress"
					? { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "working" } }
					: { type: "tool_execution_update", toolCallId: "working", toolName: "bash", partialResult: {} },
			);
		}
		if (scenario === "tool-progress")
			send({ type: "tool_execution_end", toolCallId: "working", toolName: "bash", result: {}, isError: false });
	}
	if (["delegate-wait", "collection-wait", "delegate-then-hang"].includes(scenario)) {
		const toolName = scenario === "collection-wait" ? "subagent_task_output" : "subagent";
		send({ type: "tool_execution_start", toolCallId: "nested", toolName, args: {} });
		await new Promise((r) => setTimeout(r, 800));
		send({ type: "tool_execution_end", toolCallId: "nested", toolName, result: {}, isError: false });
		if (scenario === "delegate-then-hang") {
			setInterval(() => {}, 1000);
			return;
		}
	}
	if (scenario === "message-burst") {
		for (let i = 0; i < 100; i++) record(assistant(`message-${i}`));
		settle();
		return;
	}
	if (scenario === "steer") {
		record(assistant("working", 1, "toolUse"));
		return;
	}
	if (scenario === "exit") return process.exit(2);
	if (scenario === "invalid-frame") {
		process.stdout.write("not json\n");
		return;
	}
	if (scenario.startsWith("compaction-abort")) {
		record(assistant("answer", 1, scenario === "compaction-abort-recovery" ? "length" : "stop"));
		send({ type: "agent_end", willRetry: false });
		send({ type: "compaction_end", reason: "overflow", aborted: true, willRetry: false });
		if (scenario === "compaction-abort-followup") send({ type: "agent_start" });
		return send({ type: "agent_settled", aborted: true });
	}
	if (scenario.startsWith("native-")) {
		const retry = (delayMs) => {
			record({ ...assistant("", 1, "error", "429: busy"), subagentsExUsageEventId: `limited-${messages.length}` });
			send({ type: "agent_end", willRetry: true });
			send({ type: "auto_retry_start", attempt: 1, maxAttempts: 1, delayMs,
				errorMessage: "Error: 429: private-retry-body" });
		};
		if (scenario === "native-replay") {
			retry(5);
			if (sessionFile.endsWith("-1.jsonl")) {
				record(assistant("", 2, "error", "503: unavailable"));
				send({ type: "auto_retry_end", attempt: 1, success: false, finalError: "503: unavailable" });
				return settle();
			}
			record(assistant("tool", 2, "toolUse"));
			send({ type: "auto_retry_end", attempt: 1, success: true });
			retry(10);
		} else {
			retry(800);
			if (scenario === "native-hang") return;
			if (scenario === "native-cancel" || scenario === "native-cancel-legacy") {
				send({ type: "auto_retry_end", attempt: 1, success: false, finalError: "Retry cancelled" });
				return scenario === "native-cancel-legacy" ? settle() : send({ type: "agent_settled", aborted: true });
			}
			await new Promise((resolve) => setTimeout(resolve, 800));
		}
		record(assistant("recovered", 3));
		send({ type: "auto_retry_end", attempt: 1, success: true });
		return settle();
	}
	if (scenario === "recovered") {
		record(assistant("", 1, "error", "transient failure"));
		send({ type: "agent_end" }); // Not settled; pi may retry after this event.
		await new Promise((r) => setTimeout(r, 10));
		record(assistant("recovered", 2));
	} else if (scenario === "retry") {
		const first = sessionFile.endsWith("-1.jsonl");
		// Model asynchronous shutdown after stdin closes, before retrying.
		if (first) rl.once("close", () => setTimeout(() => process.stderr.write("retry cleanup complete\n"), 150));
		record(assistant(first ? '{"answer":"wrong type"}' : '{"answer":42}', first ? 1 : 2));
	} else if (scenario === "nested") {
		record({
			role: "toolResult",
			toolName: "subagent",
			toolCallId: "nested",
			content: [{ type: "text", text: "nested output" }],
			details: { results: [{ treeId: process.env.PI_SUBAGENTS_EX_TREE_ID }] },
			isError: false,
			timestamp: Date.now(),
			usage: usage(4),
		});
		record(assistant("complete", 2));
	} else if (scenario === "utf8") {
		const message = assistant("日本語 🎉");
		messages.push(message);
		fs.appendFileSync(sessionFile, `${JSON.stringify(message)}\n`);
		const bytes = Buffer.from(`${JSON.stringify({ type: "message_end", message })}\n`);
		const cut = bytes.indexOf(Buffer.from("日")) + 1;
		process.stdout.write(bytes.subarray(0, cut));
		await new Promise((r) => setTimeout(r, 10));
		process.stdout.write(bytes.subarray(cut));
	} else {
		record(
			assistant(
				scenario === "large"
					? String(prompt.length)
					: scenario === "resume"
						? `history=${messages.length}`
						: "complete",
			),
		);
	}
	settle();
});
