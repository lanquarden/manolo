import { pluginFile } from "@earendil-works/chord/plugins";
import { Worker } from "node:worker_threads";
import type { SelectionRow } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";

type Scope = { grids: ReadonlyMap<string, string>; sessions: ReadonlySet<string> };
export type ScanInput = {
	dir: string;
	owner: string;
	projects: Map<string, string>;
	sessions: Map<string, string>;
	now: number;
	scope?: Scope;
};
export type UsageReportScan = {
	records: unknown[];
	coverage: {
		visibleSessions: number;
		readSessions: number;
		missingSessions: number;
		incompatibleSessions: number;
		unreadableSessions: number;
	};
	now: number;
};

// One disposable reader per plugin instance. Never queue another caller or share snapshots.
export const MAX_DIRECTORY = 256;
let busy = false;
let draining = false;
const unavailable = () => new Error("Usage unavailable");
export const readerBusy = unavailable();
export const scanBudget = unavailable();

async function exclusive<T>(run: () => Promise<T>) {
	if (busy || draining) throw readerBusy;
	busy = true;
	try {
		return await run();
	} finally {
		busy = false;
	}
}

export async function withUsageReportReader<T>(run: (scan: typeof scanReportUsage) => Promise<T>) {
	return exclusive(() => run(scanReportUsage));
}

export function usageReport(...args: Parameters<typeof scanReportUsage>) {
	return withUsageReportReader((scan) => scan(...args));
}

async function scanReportUsage(
	dir: string,
	owner: string,
	directory: readonly SelectionRow[],
	now = Date.now(),
	beforeScan?: (session?: string) => void,
	scope?: Scope,
	reader: string | URL = pluginFile("usage-scan.ts"),
	signal?: AbortSignal,
): Promise<UsageReportScan> {
	if (signal?.aborted || directory.length > MAX_DIRECTORY) throw unavailable();
	const projects = new Map(directory.filter((r) => r.kind === Project.name).map((r) => [String(r.row), r.name]));
	const sessions = new Map(
		directory.filter((r) => r.kind === SessionWorkspace.name).map((r) => [String(r.row), String(r.parent)]),
	);
	return runWorker({
		dir,
		owner,
		projects,
		sessions,
		now,
		scope,
	}, reader, beforeScan, signal);
}

async function runWorker(
	workerData: ScanInput,
	reader: string | URL,
	beforeScan?: (session?: string) => void,
	signal?: AbortSignal,
): Promise<UsageReportScan> {
	const worker = new Worker(reader, {
		workerData,
		execArgv: [],
		resourceLimits: { maxOldGenerationSizeMb: 128 },
	});
	let timedOut = false;
	let deadline: NodeJS.Timeout | undefined;
	let cancel!: () => void;
	try {
		return await new Promise<UsageReportScan>((resolve, reject) => {
			cancel = () => {
				timedOut = true;
				reject(unavailable());
			};
			if (signal) signal.addEventListener("abort", cancel, { once: true });
			else deadline = setTimeout(cancel, 15_000);
			worker.once("error", () => reject(unavailable()));
			worker.once("exit", () => reject(unavailable()));
			worker.on("message", (message) => {
				if (message.kind === "result") return resolve(message.result);
				if (message.kind === "budget") return reject(scanBudget);
				if (message.kind !== "check") return reject(unavailable());
				try {
					beforeScan?.(message.session);
					worker.postMessage(true);
				} catch (error) {
					reject(error);
				}
			});
		});
	} finally {
		clearTimeout(deadline);
		signal?.removeEventListener("abort", cancel);
		// A native SQLite operation can outlast the deadline. Release the
		// caller but retain the slot until the old thread actually exits.
		worker.removeAllListeners("message");
		draining = true;
		const stopped = worker.terminate().then(() => { draining = false; });
		if (!timedOut) await stopped;
	}
}
