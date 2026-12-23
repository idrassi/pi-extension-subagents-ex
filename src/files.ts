import * as fs from "node:fs";
import { platform } from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import lockfile from "proper-lockfile";

function stageJson(file: string, value: unknown): string {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
		return tmp;
	} catch (error) {
		fs.rmSync(tmp, { force: true });
		throw error;
	}
}

export function writeJson(file: string, value: unknown): void {
	const tmp = stageJson(file, value);
	try {
		fs.renameSync(tmp, file);
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

// A competing Windows handle can briefly prevent atomic replacement. Keep the
// writer lock and retry only the rename; unlocked readers must never see a gap.
const renameDelays = [10, 20, 40, 80, 160];

export async function writeSharedJson(file: string, value: unknown): Promise<void> {
	const tmp = stageJson(file, value);
	try {
		for (let attempt = 0; ; attempt++) {
			try {
				fs.renameSync(tmp, file);
				return;
			} catch (error) {
				const ms = renameDelays[attempt];
				const code = (error as NodeJS.ErrnoException).code;
				if (ms === undefined || platform() !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code ?? ""))
					throw error;
				await delay(ms);
			}
		}
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

export function readJson<T>(file: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
}

export async function withLock<T>(file: string, fn: () => T | Promise<T>): Promise<T> {
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	// Transactions are small snapshots. Recover locks left by SIGKILL promptly; retry
	// longer than the stale interval so cancellation cannot strand an execution slot.
	const release = await lockfile.lock(file, {
		realpath: false,
		stale: 2000,
		update: 1000,
		retries: { retries: 200, minTimeout: 10, maxTimeout: 100 },
	});
	try {
		return await fn();
	} finally {
		await release();
	}
}

export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}
