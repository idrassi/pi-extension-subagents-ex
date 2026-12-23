import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { AttemptRecord, NativeRetryStats, RunRecord } from "./types.ts";

type RetryEvent = Extract<AgentSessionEvent, { type: "auto_retry_start" | "auto_retry_end" }>;

/** Only a valid Pi backoff can extend the progress watchdog. */
export function validRetryEvent(event: RetryEvent): boolean {
	if (!Number.isSafeInteger(event.attempt) || event.attempt < 1) return false;
	if (event.type === "auto_retry_end") return typeof event.success === "boolean";
	return Number.isSafeInteger(event.maxAttempts) && event.maxAttempts >= event.attempt &&
		Number.isFinite(event.delayMs) && event.delayMs >= 0 && event.delayMs <= 2_147_483_647;
}

// Error bodies can be very large or contain sensitive provider diagnostics.
function httpStatus(error: unknown): number | undefined {
	if (typeof error !== "string") return undefined;
	const match = /^(?:Error:\s*)?(?:HTTP\s+)?([45]\d\d)\b/i.exec(error.slice(0, 64));
	return match ? Number(match[1]) : undefined;
}

/** Pi sends one start per scheduled retry, but just one end per sequence. */
export function observeRetry(run: RunRecord, attempt: AttemptRecord, event: RetryEvent): boolean {
	const previous = attempt.nativeRetries;
	if (event.type === "auto_retry_start") {
		attempt.nativeRetries = {
			count: (previous?.count ?? 0) + 1,
			totalDelayMs: (previous?.totalDelayMs ?? 0) + event.delayMs,
			recovered: previous?.recovered ?? 0,
			exhausted: previous?.exhausted ?? 0,
			attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs,
			status: "retrying", httpStatus: httpStatus(event.errorMessage),
		};
	} else {
		if (previous?.status !== "retrying") return false;
		const cancelled = attempt.stopReason === "aborted" || event.finalError === "Retry cancelled";
		const status = cancelled ? "cancelled" : event.success ? "recovered"
			: event.attempt >= previous.maxAttempts ? "exhausted" : "failed";
		attempt.nativeRetries = {
			...previous, status,
			recovered: previous.recovered + Number(status === "recovered"),
			exhausted: previous.exhausted + Number(status === "exhausted"),
			httpStatus: httpStatus(event.finalError) ?? previous.httpStatus,
		};
	}
	// At most four task attempts. Preserve each attempt's own counters while
	// showing run totals and the latest sequence in lightweight progress updates.
	const totals = { ...attempt.nativeRetries };
	for (const prior of run.attemptHistory ?? []) {
		if (prior === attempt || !prior.nativeRetries) continue;
		for (const key of ["count", "totalDelayMs", "recovered", "exhausted"] as const)
			totals[key] += prior.nativeRetries[key];
	}
	run.nativeRetries = totals;
	return true;
}

/** No terminal event after a crash or cancellation is not evidence of exhaustion. */
export function interruptRetry(target: { nativeRetries?: NativeRetryStats }, cancelled = false): void {
	if (target.nativeRetries?.status === "retrying")
		target.nativeRetries = { ...target.nativeRetries, status: cancelled ? "cancelled" : "interrupted" };
}
