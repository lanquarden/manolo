// Private owner-usage report over approved accounting-only metadata.
// No filesystem, SQLite, network, environment, argv, or credential access belongs here.
// Accounting rules are adapted from the #322 Usage accounting reader:
// answered final calls only, per-session/provider response-id dedup, component-or-total
// tokens, and provider-billed cost kept separate from catalogue estimates.

export const DAY_MS = 86_400_000;
export const REPORT_DAYS = 7;
export const MAX_METADATA_RECORDS = 250_000;
export const REPORT_UNAVAILABLE = "Private usage report unavailable: trusted owner context required";

const FINAL_REASONS = new Set(["stop", "length", "toolUse"]);
const MAX_TEXT = 160;
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const ID = /^[A-Za-z0-9@][A-Za-z0-9._:@/+~-]{0,159}$/;
const CREDENTIAL =
	/^(?:(?:sk|rk|pk|gsk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|AKIA|ASIA|AIza|ya29|xox[baprs])[-_A-Za-z0-9]|(?:bearer|basic)\s|-----BEGIN)/i;
const JWT = /eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
const EMAIL = /[^\s@]+@[^\s@]+/;
const URL_SCHEME = /^(?:https?|ftp|file|data|javascript|vbscript|ssh|git|mailto):/i;
const INLINE_KEY =
	/(?:^|[^A-Za-z0-9])(?:sk|rk|pk|gsk|gh[pousr]|github_pat|glpat|xox[baprs]|hf|npm)[-_][A-Za-z0-9_-]{6,}/i;
const INLINE_TOKEN = /(?:AKIA|ASIA|AIza|ya29\.)[A-Za-z0-9_-]{6,}|-----BEGIN/i;
const INLINE_AUTH =
	/(?:^|[^A-Za-z0-9])(?:bearer|basic|api[_-]?key|access[_-]?token|password|secret|token)[\s:=/+_-]+\S/i;
const RAW_UUID = /(?:^|[^0-9a-f])(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:$|[^0-9a-f])/i;
const RAW_LONG_ID = /(?:^|[^0-9a-z])(?:[0-9a-f]{24,})(?:$|[^0-9a-z])/i;
const RAW_ATTRIBUTION_ID = /^Kurowire:(?:agent|grid|sector):/i;
const RAW_ID_PREFIX = /^(?:agent|project|session|workspace|person|grid|sector|thing):/i;

const denied = () => new Error(REPORT_UNAVAILABLE);
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isCount = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isDuration = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Reject URLs, controls, bidi overrides and credential-like text before anything is displayed. */
function unsafeText(value) {
	if (BAD_CHARS.test(value) || value.length > MAX_TEXT) return true;
	const text = value.trim();
	if (!text || text.includes("://") || URL_SCHEME.test(text) || CREDENTIAL.test(text) || JWT.test(text)) return true;
	return EMAIL.test(text) || INLINE_KEY.test(text) || INLINE_TOKEN.test(text) || INLINE_AUTH.test(text);
}

/** A provider, requested model or served model identifier; never prose or a URL. */
function safeId(value) {
	if (typeof value !== "string" || unsafeText(value)) return undefined;
	const text = value.trim();
	if (!ID.test(text) || text.includes("..") || text.includes("//") || text.endsWith("/")) return undefined;
	return text;
}

function isRawIdLabel(text) {
	return RAW_ATTRIBUTION_ID.test(text) || RAW_ID_PREFIX.test(text) || RAW_UUID.test(text) || RAW_LONG_ID.test(text);
}

function labelKind(value) {
	if (typeof value !== "string" || value.trim() === "") return { kind: "missing" };
	const text = value.trim();
	if (unsafeText(text)) return { kind: "unsafe" };
	if (isRawIdLabel(text)) return { kind: "id", raw: text };
	return { kind: "safe", text };
}

/** Allocate display labels for one dimension by internal kind, reserving literal safe and special labels. */
function makeLabeler(records, field, prefix, reserved) {
	const used = new Set(reserved);
	const safe = new Map();
	const texts = new Set();
	for (const record of records) {
		const kind = labelKind(record[field]);
		if (kind.kind === "safe") texts.add(kind.text);
	}
	// Keep every literal safe label as recorded unless it collides with a reserved special label.
	for (const text of texts) {
		let display = text;
		if (used.has(display)) {
			let n = 1;
			display = `${text} (label)`;
			while (used.has(display)) display = `${text} (label ${++n})`;
		}
		used.add(display);
		safe.set(text, display);
	}
	const ids = new Map();
	let ordinal = 1;
	return (value) => {
		const kind = labelKind(value);
		if (kind.kind === "safe") return safe.get(kind.text);
		if (kind.kind !== "id") return undefined;
		let display = ids.get(kind.raw);
		if (display === undefined) {
			do {
				display = `${prefix} ${ordinal++}`;
			} while (used.has(display));
			ids.set(kind.raw, display);
			used.add(display);
		}
		return display;
	};
}

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const startOfUtcDay = (ms) => Date.parse(`${dayOf(ms)}T00:00:00Z`);

/** Last seven inclusive UTC days, ending on now's UTC date. Records are accepted only up to now. */
export function reportingWindow(now = Date.now()) {
	if (!Number.isSafeInteger(now) || now <= 0) throw new RangeError("Expected a positive millisecond clock");
	const todayStart = startOfUtcDay(now);
	const startMs = todayStart - (REPORT_DAYS - 1) * DAY_MS;
	const endExclusiveMs = todayStart + DAY_MS;
	return Object.freeze({
		days: REPORT_DAYS,
		startDay: dayOf(startMs),
		endDay: dayOf(now),
		startMs,
		endExclusiveMs,
		now,
	});
}

function blank() {
	return {
		requests: 0,
		meteredRecords: 0,
		unmeteredRecords: 0,
		tokens: 0,
		componentRecords: 0,
		totalOnlyRecords: 0,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		residualTokens: 0,
		partialCacheRecords: 0,
		servedModelRecords: 0,
		providerChargeRecords: 0,
		providerChargesUsd: 0,
		estimateRecords: 0,
		estimatesUsd: 0,
		reasoningTokens: 0,
		reasoningRecords: 0,
		elapsedMs: 0,
		elapsedReports: 0,
	};
}

function accumulate(target, item) {
	target.requests++;
	if (item.metered) {
		target.meteredRecords++;
		target.tokens += item.tokens;
		target.residualTokens += item.residualTokens;
		if (item.components) {
			target.componentRecords++;
			target.input += item.input;
			target.output += item.output;
			target.cacheRead += item.cacheRead;
			target.cacheWrite += item.cacheWrite;
		} else target.totalOnlyRecords++;
		target.partialCacheRecords += item.partialCache;
	} else target.unmeteredRecords++;
	if (item.servedModel) target.servedModelRecords++;
	if (item.providerBilled) {
		target.providerChargeRecords++;
		target.providerChargesUsd += item.total;
	} else if (item.estimated) {
		target.estimateRecords++;
		target.estimatesUsd += item.total;
	}
	if (item.reasoning !== undefined) {
		target.reasoningTokens += item.reasoning;
		target.reasoningRecords++;
	}
	if (item.durationMs !== undefined) {
		target.elapsedMs += item.durationMs;
		target.elapsedReports++;
	}
}

function finalized(source) {
	return {
		requests: source.requests,
		meteredRecords: source.meteredRecords,
		unmeteredRecords: source.unmeteredRecords,
		tokens: source.meteredRecords > 0 ? source.tokens : null,
		componentRecords: source.componentRecords,
		totalOnlyRecords: source.totalOnlyRecords,
		input: source.componentRecords > 0 ? source.input : null,
		output: source.componentRecords > 0 ? source.output : null,
		cacheRead: source.componentRecords > 0 ? source.cacheRead : null,
		cacheWrite: source.componentRecords > 0 ? source.cacheWrite : null,
		residualTokens: source.meteredRecords > 0 ? source.residualTokens : null,
		partialCacheRecords: source.partialCacheRecords,
		servedModelRecords: source.servedModelRecords,
		providerChargeRecords: source.providerChargeRecords,
		providerChargesUsd: source.providerChargeRecords > 0 ? source.providerChargesUsd : null,
		providerChargeUnreportedRecords: source.requests - source.providerChargeRecords,
		estimateRecords: source.estimateRecords,
		estimatesUsd: source.estimateRecords > 0 ? source.estimatesUsd : null,
		reasoningTokens: source.reasoningRecords > 0 ? source.reasoningTokens : null,
		reasoningRecords: source.reasoningRecords,
		elapsedMs: source.elapsedReports > 0 ? source.elapsedMs : null,
		elapsedReports: source.elapsedReports,
	};
}

function rankGroups(map) {
	const groups = [...map.entries()].map(([label, counts]) => ({ label, ...finalized(counts) }));
	groups.sort((a, b) => {
		const at = a.tokens ?? -1;
		const bt = b.tokens ?? -1;
		if (bt !== at) return bt - at;
		if (b.requests !== a.requests) return b.requests - a.requests;
		return a.label < b.label ? -1 : a.label > b.label ? 1 : 0;
	});
	return groups;
}

function labelProject(value, display) {
	if (value === undefined || value === null) return "Unattributed";
	if (typeof value === "string" && value.trim() === "") return "Unattributed";
	const kind = labelKind(value);
	if (kind.kind === "unsafe") return "Unknown";
	return display(value) ?? "Unknown";
}

function labelAgent(value, display) {
	if (typeof value !== "string" || value.trim() === "") return "Unknown";
	const kind = labelKind(value);
	if (kind.kind === "unsafe") return "Unknown";
	return display(value) ?? "Unknown";
}

function modelLabel(record) {
	const provider = safeId(record.provider) ?? "Unknown";
	const requested = safeId(record.model);
	const served = safeId(record.responseModel);
	return { provider, served, requested, label: `${provider} / ${served ?? requested ?? "Unknown"}` };
}

function measurement(record) {
	const input = record.input;
	const output = record.output;
	const cacheRead = record.cacheRead ?? 0;
	const cacheWrite = record.cacheWrite ?? 0;
	let tokens = 0;
	let components = false;
	let partialCache = 0;
	if (isCount(input) && isCount(output) && isCount(cacheRead) && isCount(cacheWrite)) {
		const sum = input + output + cacheRead + cacheWrite;
		if (isCount(sum) && (!record.totalTokens || sum === record.totalTokens)) {
			tokens = sum;
			components = true;
			partialCache = Number(record.cacheRead == null || record.cacheWrite == null);
		}
	}
	if (!tokens && isCount(record.totalTokens) && record.totalTokens > 0) {
		// Prefer a reported total when components are missing or disagree.
		tokens = record.totalTokens;
		components = false;
		partialCache = 1;
	}
	const metered = tokens > 0;
	let total = 0;
	let providerBilled = false;
	let estimated = false;
	if (typeof record.total === "number" && Number.isFinite(record.total) && record.total >= 0) {
		const fromProvider = record.totalFromProvider === true || record.totalFromProvider === 1;
		if (fromProvider) providerBilled = true;
		else if (record.total > 0) estimated = true;
		if (providerBilled || estimated) total = record.total;
	}
	const reasoning =
		isCount(record.reasoning) && record.reasoning <= (components ? output : 0) ? record.reasoning : undefined;
	const durationMs = isDuration(record.durationMs) ? record.durationMs : undefined;
	return {
		metered,
		tokens,
		components,
		input: components ? input : 0,
		output: components ? output : 0,
		cacheRead: components ? cacheRead : 0,
		cacheWrite: components ? cacheWrite : 0,
		partialCache: metered ? partialCache : 0,
		residualTokens: metered ? tokens - (components ? input + output + cacheRead + cacheWrite : 0) : 0,
		providerBilled,
		estimated,
		total,
		reasoning,
		durationMs,
	};
}

function assertCoverage(coverage, window) {
	if (!isRecord(coverage)) throw denied();
	const allowed = new Set([
		"visibleSessions",
		"readSessions",
		"missingSessions",
		"incompatibleSessions",
		"unreadableSessions",
		"earliestRecordAt",
	]);
	const keys = Reflect.ownKeys(coverage);
	if (keys.some((key) => typeof key !== "string" || !allowed.has(key))) throw denied();
	const fields = [
		"visibleSessions",
		"readSessions",
		"missingSessions",
		"incompatibleSessions",
		"unreadableSessions",
	];
	for (const field of fields) if (!isCount(coverage[field])) throw denied();
	const total =
		coverage.readSessions +
		coverage.missingSessions +
		coverage.incompatibleSessions +
		coverage.unreadableSessions;
	if (total !== coverage.visibleSessions) throw denied();
	const earliest = coverage.earliestRecordAt;
	if (earliest !== undefined && earliest !== null && (!Number.isSafeInteger(earliest) || earliest <= 0 || earliest > window.now))
		throw denied();
	return {
		visibleSessions: coverage.visibleSessions,
		readSessions: coverage.readSessions,
		missingSessions: coverage.missingSessions,
		incompatibleSessions: coverage.incompatibleSessions,
		unreadableSessions: coverage.unreadableSessions,
		earliestRecordAt: earliest ?? null,
	};
}

function summarize(records, coverage, window) {
	const totals = blank();
	const models = new Map();
	const projects = new Map();
	const agents = new Map();
	const days = new Map();
	for (let i = 0; i < window.days; i++) days.set(dayOf(window.startMs + i * DAY_MS), blank());
	const seenResponses = new Set();
	const acceptedSessions = new Set();
	const excluded = {
		outsideWindow: 0,
		invalidOrFutureTimestamp: 0,
		errors: 0,
		aborted: 0,
		deferred: 0,
		otherStopReason: 0,
		duplicateResponseId: 0,
	};
	let malformedRecords = 0;
	let acceptedCalls = 0;
	let earliest = coverage.earliestRecordAt;
	const candidates = [];

	for (const record of records) {
		if (!isRecord(record)) {
			malformedRecords++;
			continue;
		}
		const timestamp = record.timestamp;
		if (Number.isSafeInteger(timestamp) && timestamp > 0 && timestamp <= window.now)
			earliest = earliest === null ? timestamp : Math.min(earliest, timestamp);
		const key = record.sessionKey;
		if (
			typeof key !== "string" ||
			key.length === 0 ||
			key.length > 256 ||
			BAD_CHARS.test(key) ||
			!isCount(record.entry)
		) {
			malformedRecords++;
			continue;
		}
		candidates.push({ record, index: candidates.length });
	}
	// Mirror the accounting reader's newest-entry-first pass within each session.
	candidates.sort((a, b) => b.record.entry - a.record.entry || a.index - b.index);
	const accepted = [];
	for (const { record } of candidates) {
		const timestamp = record.timestamp;
		if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp > window.now) {
			excluded.invalidOrFutureTimestamp++;
			continue;
		}
		if (timestamp < window.startMs || timestamp >= window.endExclusiveMs) {
			excluded.outsideWindow++;
			continue;
		}
		if (!FINAL_REASONS.has(record.stopReason)) {
			if (record.stopReason === "error") excluded.errors++;
			else if (record.stopReason === "aborted") excluded.aborted++;
			else if (record.stopReason === "deferred") excluded.deferred++;
			else excluded.otherStopReason++;
			continue;
		}
		// Exact replay identity is private to this computation and never emitted.
		if (typeof record.responseId === "string" && record.responseId.trim()) {
			const replay = JSON.stringify([record.sessionKey, record.provider, record.responseId]);
			if (seenResponses.has(replay)) {
				excluded.duplicateResponseId++;
				continue;
			}
			seenResponses.add(replay);
		}
		accepted.push(record);
	}
	const projectDisplay = makeLabeler(accepted, "project", "Project", ["Unattributed", "Unknown"]);
	const agentDisplay = makeLabeler(accepted, "agent", "Agent", ["Unknown"]);
	for (const record of accepted) {
		const timestamp = record.timestamp;
		const model = modelLabel(record);
		const project = labelProject(record.project, projectDisplay);
		const agent = labelAgent(record.agent, agentDisplay);
		const day = dayOf(timestamp);
		const item = { ...measurement(record), servedModel: model.served !== undefined };
		acceptedCalls++;
		acceptedSessions.add(record.sessionKey);
		accumulate(totals, item);
		for (const [map, label] of [
			[models, model.label],
			[projects, project],
			[agents, agent],
			[days, day],
		]) {
			let group = map.get(label);
			if (group === undefined) map.set(label, (group = blank()));
			accumulate(group, item);
		}
	}

	const earliestIso = earliest === null ? null : new Date(earliest).toISOString();
	return {
		schema: "owner-private-usage-7d/v1",
		generatedAt: new Date(window.now).toISOString(),
		window: {
			days: window.days,
			startDay: window.startDay,
			endDay: window.endDay,
			startUtc: new Date(window.startMs).toISOString(),
			endExclusiveUtc: new Date(window.endExclusiveMs).toISOString(),
		},
		totals: finalized(totals),
		byModel: rankGroups(models),
		byProject: rankGroups(projects),
		byAgent: rankGroups(agents),
		byDay: [...days.entries()].map(([label, counts]) => ({ label, ...finalized(counts) })),
		coverage: {
			visibleSessions: coverage.visibleSessions,
			readSessions: coverage.readSessions,
			missingSessions: coverage.missingSessions,
			incompatibleSessions: coverage.incompatibleSessions,
			unreadableSessions: coverage.unreadableSessions,
			sessionsWithAcceptedCalls: acceptedSessions.size,
			earliestRecordAt: earliestIso,
			earliestBeforeReportingStart: earliest === null ? null : earliest < window.startMs,
			recordsSupplied: records.length,
			malformedRecords,
			acceptedCalls,
			excluded,
			unmeteredRecords: totals.unmeteredRecords,
			componentRecords: totals.componentRecords,
			totalOnlyRecords: totals.totalOnlyRecords,
			partialCacheRecords: totals.partialCacheRecords,
			servedModelRecords: totals.servedModelRecords,
			providerChargeRecords: totals.providerChargeRecords,
			providerChargeUnreportedRecords: totals.requests - totals.providerChargeRecords,
			estimateRecords: totals.estimateRecords,
			elapsedReports: totals.elapsedReports,
			elapsedMs: totals.elapsedMs,
		},
	};
}

/**
 * Production entry. `host` must be created by the trusted owner-authenticated host
 * after live owner/session visibility checks; never pass CLI/env/path/scope data,
 * and never substitute a fixture object in production. The host method receives
 * only the frozen UTC reporting window and returns approved accounting metadata.
 */
export async function buildSevenDayReport(options) {
	if (!isRecord(options)) throw denied();
	const keys = Reflect.ownKeys(options);
	if (keys.some((key) => key !== "host" && key !== "now")) throw denied();
	const { host, now = Date.now() } = options;
	if (
		(host === null || (typeof host !== "object" && typeof host !== "function")) ||
		typeof host.readAuthorizedUsageMetadata !== "function"
	)
		throw denied();
	const window = reportingWindow(now);
	let snapshot;
	try {
		snapshot = await host.readAuthorizedUsageMetadata(Object.freeze({ ...window }));
	} catch {
		throw denied();
	}
	if (!isRecord(snapshot) || !Array.isArray(snapshot.records) || snapshot.records.length > MAX_METADATA_RECORDS)
		throw denied();
	const coverage = assertCoverage(snapshot.coverage, window);
	return summarize(snapshot.records, coverage, window);
}

const htmlEscape = (value) =>
	String(value)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
const integer = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const utcText = (iso) => iso.replace("T", " ").replace(/\.\d{3}Z$/, " UTC").replace("Z", " UTC");
const usd = (n) => (n === null ? "Unknown" : `$${n.toFixed(4)}`);

function notes(counts) {
	const parts = [];
	if (counts.requests === 0) return "No answered calls recorded";
	if (counts.meteredRecords > 0) {
		const componentText =
			counts.componentRecords === counts.meteredRecords
				? "all metered calls have components"
				: `components for ${counts.componentRecords}/${counts.meteredRecords} metered calls`;
		parts.push(componentText);
		if (counts.totalOnlyRecords > 0)
			parts.push(`${integer(counts.residualTokens ?? 0)} residual tokens from ${counts.totalOnlyRecords} total-only call${counts.totalOnlyRecords === 1 ? "" : "s"}`);
		if (counts.partialCacheRecords > 0)
			parts.push(`${counts.partialCacheRecords} call${counts.partialCacheRecords === 1 ? "" : "s"} with missing cache fields`);
	}
	if (counts.unmeteredRecords > 0)
		parts.push(`${counts.unmeteredRecords} unmetered call${counts.unmeteredRecords === 1 ? "" : "s"} (token count unknown)`);
	if (counts.requests > 0 && counts.servedModelRecords < counts.requests)
		parts.push(`${counts.requests - counts.servedModelRecords} using recorded requested model fallback`);
	if (counts.providerChargeRecords < counts.requests)
		parts.push(`provider cost unknown for ${counts.requests - counts.providerChargeRecords} call${counts.requests - counts.providerChargeRecords === 1 ? "" : "s"}`);
	return parts.join(" · ");
}

function callsCell(counts) {
	if (counts.requests === 0) return '<span class="muted">0</span>';
	const unknown = counts.unmeteredRecords > 0
		? ` <span class="muted">(${counts.unmeteredRecords} unmetered)</span>`
		: "";
	return `${integer(counts.requests)}${unknown}`;
}

function tokenCell(counts) {
	if (counts.requests === 0) return '<span class="muted">—</span>';
	if (counts.tokens === null) return '<span class="unknown">Unknown</span>';
	const partial = counts.unmeteredRecords > 0
		? ` <span class="muted">+ ${counts.unmeteredRecords} unknown</span>`
		: "";
	return `${integer(counts.tokens)}${partial}`;
}

function costCell(counts, key) {
	const records = key === "provider" ? counts.providerChargeRecords : counts.estimateRecords;
	const value = key === "provider" ? counts.providerChargesUsd : counts.estimatesUsd;
	if (records === 0) return `<span class="unknown">${key === "provider" ? "Unknown" : "Not recorded"}</span>`;
	const note = key === "provider"
		? `${integer(records)} billed call${records === 1 ? "" : "s"}`
		: `${integer(records)} estimate${records === 1 ? "" : "s"} · not spend`;
	return `<strong>${htmlEscape(usd(value))}</strong><br><span class="muted">${note}</span>`;
}

function table(rows, firstHeader, kind) {
	if (rows.length === 0) return `<p class="muted">No ${htmlEscape(kind)} groups recorded.</p>`;
	const body = rows.map((row) => {
		const componentOrToken = kind === "model"
			? `<td class="num">${countsNullable(row.input)}</td><td class="num">${countsNullable(row.output)}</td><td class="num">${countsNullable(row.cacheRead)}</td><td class="num">${countsNullable(row.cacheWrite)}</td>`
			: "";
		return `<tr>
			<th scope="row">${htmlEscape(row.label)}</th>
			<td class="num">${callsCell(row)}</td>
			<td class="num">${tokenCell(row)}</td>
			${componentOrToken}
			<td class="num">${costCell(row, "provider")}</td>
			<td class="num">${costCell(row, "estimate")}</td>
			<td class="notes">${htmlEscape(notes(row))}</td>
		</tr>`;
	}).join("\n");
	const components = kind === "model"
		? '<th scope="col" class="num">Input</th><th scope="col" class="num">Output</th><th scope="col" class="num">Cache read</th><th scope="col" class="num">Cache write</th>'
		: "";
	return `<div class="table-wrap"><table>
		<thead><tr><th scope="col">${htmlEscape(firstHeader)}</th><th scope="col" class="num">Answered calls</th><th scope="col" class="num">Known tokens</th>${components}<th scope="col" class="num">Recorded provider charges (USD)</th><th scope="col" class="num">Catalogue estimates (USD)</th><th scope="col">Field coverage</th></tr></thead>
		<tbody>${body}</tbody>
	</table></div>`;
}

function countsNullable(value) {
	return value === null ? '<span class="unknown">Unknown</span>' : integer(value);
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f5f6f7;--paper:#fff;--ink:#182026;--muted:#5e6a73;--line:#d8dee3;--accent:#22577a;--warn:#855800;--ok:#2e6147;--soft:#eef3f6}
@media(prefers-color-scheme:dark){:root{--bg:#10161b;--paper:#18212a;--ink:#edf2f5;--muted:#a3b0ba;--line:#35434e;--accent:#8dc7e8;--warn:#f1c36d;--ok:#9bd2b2;--soft:#202d38}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:1220px;margin:auto;padding:28px 22px 48px}h1{font-size:1.65rem;margin:0 0 6px}h2{font-size:1.1rem;margin:28px 0 10px}h3{font-size:1rem;margin:20px 0 8px}
p{margin:7px 0}.lede{color:var(--muted);max-width:900px}.banner{background:#fff3cd;color:#4d3600;border:1px solid #d2a600;border-radius:8px;padding:10px 13px;margin:14px 0}.meta{color:var(--muted);font-size:.92rem}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin:20px 0}.card{background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:14px}.card .label{color:var(--muted);font-size:.78rem;text-transform:uppercase;letter-spacing:.055em}.card .value{font-size:1.48rem;font-weight:650;margin:5px 0}.card .small{color:var(--muted);font-size:.84rem}
section{background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:16px;margin:16px 0}.table-wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:760px;font-size:.9rem}th,td{padding:9px 8px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}thead th{color:var(--muted);font-size:.77rem;letter-spacing:.025em;text-transform:uppercase}tbody th{font-weight:600}.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}.notes{color:var(--muted);font-size:.8rem;min-width:210px}.muted{color:var(--muted)}.unknown{color:var(--warn);font-weight:600}
dl{display:grid;grid-template-columns:minmax(190px,260px) 1fr;gap:7px 18px;margin:10px 0}dt{color:var(--muted)}dd{margin:0}.note{background:var(--soft);border-left:3px solid var(--accent);padding:10px 12px;border-radius:4px}.costs{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px}.cost{border:1px solid var(--line);border-radius:8px;padding:12px}.cost .tag{font-size:.76rem;font-weight:700;text-transform:uppercase;letter-spacing:.05em}.cost.provider .tag{color:var(--ok)}.cost.estimate .tag{color:var(--warn)}
footer{color:var(--muted);font-size:.82rem;margin-top:22px}code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.88em}@media(max-width:680px){main{padding:18px 12px 36px}dl{grid-template-columns:1fr}dd{margin-bottom:6px}.cards{grid-template-columns:1fr 1fr}}
@media print{body{background:#fff;color:#000}section,.card{break-inside:avoid}main{max-width:none;padding:0}}
`;

function coverageList(report, fixture) {
	const c = report.coverage;
	const t = report.totals;
	const earliest = c.earliestRecordAt === null
		? "No dated accounting record supplied"
		: `${utcText(c.earliestRecordAt)} — ${c.earliestBeforeReportingStart ? "before reporting start" : "on or after reporting start"}`;
	const excluded = c.excluded;
	const componentKnown = t.componentRecords > 0
		? (t.input ?? 0) + (t.output ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0)
		: null;
	return `<section aria-labelledby="coverage-title">
		<h2 id="coverage-title">Coverage, bounds and field gaps</h2>
		<dl>
			<dt>Reporting window</dt><dd>${htmlEscape(report.window.startDay)} through ${htmlEscape(report.window.endDay)} inclusive (${t.requests === 0 ? "7 UTC days with no answered calls" : "7 UTC days"}). Exact bounds: ${htmlEscape(utcText(report.window.startUtc))} to ${htmlEscape(utcText(report.window.endExclusiveUtc))} (exclusive).</dd>
			<dt>Generated as of</dt><dd>${htmlEscape(utcText(report.generatedAt))}; records after this instant are excluded as future/invalid.</dd>
			<dt>Earliest dated record supplied</dt><dd>${htmlEscape(earliest)}. This is the earliest record in the approved metadata supplied by the host, not an inventory of archived or inaccessible stores.</dd>
			<dt>Visible-session coverage</dt><dd>${integer(c.visibleSessions)} visible and authorized by the host; ${integer(c.readSessions)} read; ${integer(c.missingSessions)} missing; ${integer(c.incompatibleSessions)} incompatible; ${integer(c.unreadableSessions)} unreadable. ${integer(c.sessionsWithAcceptedCalls)} read session${c.sessionsWithAcceptedCalls === 1 ? "" : "s"} contributed answered calls.</dd>
			<dt>Accounting records supplied</dt><dd>${integer(c.recordsSupplied)} total; ${integer(c.acceptedCalls)} accepted; ${integer(c.malformedRecords)} malformed metadata record${c.malformedRecords === 1 ? "" : "s"}. Excluded: ${integer(excluded.outsideWindow)} outside window; ${integer(excluded.invalidOrFutureTimestamp)} invalid/future timestamp; ${integer(excluded.errors)} error; ${integer(excluded.aborted)} aborted; ${integer(excluded.deferred)} deferred; ${integer(excluded.otherStopReason)} other non-final stop; ${integer(excluded.duplicateResponseId)} duplicate response replay.</dd>
			<dt>Token-field coverage</dt><dd>${integer(t.requests)} accepted calls: ${integer(t.meteredRecords)} metered and ${integer(t.unmeteredRecords)} unmetered. ${integer(t.componentRecords)} metered call${t.componentRecords === 1 ? "" : "s"} used full component fields (${componentKnown === null ? "none" : integer(componentKnown)} component tokens), ${integer(t.totalOnlyRecords)} used a reported total only (${integer(t.residualTokens ?? 0)} residual tokens), ${integer(t.partialCacheRecords)} lacked one or both cache fields. Served model IDs were recorded for ${integer(t.servedModelRecords)} call${t.servedModelRecords === 1 ? "" : "s"}; the recorded requested model is a fallback, not proof of the backend model.</dd>
			<dt>Cost-field coverage</dt><dd>${integer(t.providerChargeRecords)} of ${integer(t.requests)} accepted calls carry provider-billed totals; provider charges are unknown for ${integer(t.providerChargeUnreportedRecords)} calls. ${integer(t.estimateRecords)} call${t.estimateRecords === 1 ? "" : "s"} have positive catalogue estimates, shown separately and never treated as spend. Reasoning is a subset of output, not added to tokens. ${t.elapsedReports > 0 ? `Elapsed time reported for ${integer(t.elapsedReports)} call${t.elapsedReports === 1 ? "" : "s"} (${integer(t.elapsedMs ?? 0)} ms in total); elapsed time is not active effort.` : "No elapsed-time reports were supplied."}</dd>
		</dl>
		<p class="note"><strong>Private view:</strong> generated from approved accounting-only metadata supplied by the host. No raw session, workspace, entry or response identifiers; no prompts, transcript text, tool content, credentials or filesystem paths are included. Display labels are sanitized; unsafe or missing values remain Unknown or Unattributed. ${fixture ? "<strong>Disposable fixture only:</strong> every record and label below is synthetic; no live accounting store, identity or provider was read." : "The host must enforce live owner sign-in and current visible-session authorization."}</p>
	</section>`;
}

/** Render one static, self-contained HTML document. No scripts or external requests. */
export function renderReportHtml(report, { fixture = false } = {}) {
	const t = report.totals;
	const c = report.coverage;
	const componentTokens =
		t.componentRecords > 0
			? (t.input ?? 0) + (t.output ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0)
			: null;
	const tokenValue = t.requests === 0
		? "No answered calls"
		: t.tokens === null
			? "Unknown"
			: `${integer(t.tokens)}${t.unmeteredRecords > 0 ? " known" : ""}`;
	const providerValue = t.providerChargeRecords > 0 ? usd(t.providerChargesUsd) : "Unknown";
	const estimateValue = t.estimateRecords > 0 ? usd(t.estimatesUsd) : "Not recorded";
	const dailyRows = report.byDay.map((row) => `<tr>
		<th scope="row">${htmlEscape(row.label)}</th>
		<td class="num">${callsCell(row)}</td>
		<td class="num">${tokenCell(row)}</td>
		<td class="num">${costCell(row, "provider")}</td>
		<td class="num">${costCell(row, "estimate")}</td>
		<td class="notes">${htmlEscape(notes(row))}</td>
	</tr>`).join("\n");
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<title>Private usage report · 7 UTC days</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header>
	<h1>Private usage report · 7 UTC days</h1>
	<p class="lede">Owner-private accounting summary grouped by model, project and agent where recorded. Measured provider charges are shown separately from catalogue estimates. Unknown is not zero.</p>
	${fixture ? '<p class="banner" role="note"><strong>Disposable synthetic fixture.</strong> No live accounting records, personal identities, private stores, exports or provider calls were accessed.</p>' : ""}
	<p class="meta">Window: <strong>${htmlEscape(report.window.startDay)} → ${htmlEscape(report.window.endDay)}</strong> inclusive UTC days · exact bounds ${htmlEscape(utcText(report.window.startUtc))} to ${htmlEscape(utcText(report.window.endExclusiveUtc))} exclusive · generated ${htmlEscape(utcText(report.generatedAt))}</p>
</header>
<div class="cards">
	<div class="card"><div class="label">Answered calls</div><div class="value">${integer(t.requests)}</div><div class="small">${integer(t.unmeteredRecords)} unmetered · ${integer(t.totalOnlyRecords)} total-only</div></div>
	<div class="card"><div class="label">Known tokens</div><div class="value">${htmlEscape(tokenValue)}</div><div class="small">${componentTokens === null ? "No component token fields" : `${integer(componentTokens)} component tokens · ${integer(t.residualTokens ?? 0)} residual`}</div></div>
	<div class="card"><div class="label">Recorded provider charges</div><div class="value">${htmlEscape(providerValue)}</div><div class="small">${t.providerChargeRecords > 0 ? `${integer(t.providerChargeRecords)} provider-billed call${t.providerChargeRecords === 1 ? "" : "s"}; unknown for ${integer(t.providerChargeUnreportedRecords)}` : "No provider-billed totals supplied"}</div></div>
	<div class="card"><div class="label">Catalogue estimates · not spend</div><div class="value">${htmlEscape(estimateValue)}</div><div class="small">${t.estimateRecords > 0 ? `${integer(t.estimateRecords)} estimated call${t.estimateRecords === 1 ? "" : "s"}; never added to charges` : "No positive estimates supplied"}</div></div>
	<div class="card"><div class="label">Coverage</div><div class="value">${integer(c.readSessions)} of ${integer(c.visibleSessions)} sessions read</div><div class="small">${integer(c.missingSessions)} missing · ${integer(c.incompatibleSessions)} incompatible · ${integer(c.unreadableSessions)} unreadable</div></div>
</div>
<section aria-labelledby="costs-title">
	<h2 id="costs-title">Cost distinction</h2>
	<div class="costs">
		<div class="cost provider"><div class="tag">Provider charges · measured only when reported</div><p><strong>${htmlEscape(providerValue)}</strong> across ${integer(t.providerChargeRecords)} provider-billed call${t.providerChargeRecords === 1 ? "" : "s"}.</p><p class="muted">Only totals explicitly marked as provider-billed are included. A missing provider-billed total is unknown, not $0.</p></div>
		<div class="cost estimate"><div class="tag">Catalogue estimates · not spend</div><p><strong>${htmlEscape(estimateValue)}</strong> across ${integer(t.estimateRecords)} estimated call${t.estimateRecords === 1 ? "" : "s"}.</p><p class="muted">Catalogue estimates are reported separately and are never summed into provider charges or treated as an invoice.</p></div>
	</div>
</section>
<section aria-labelledby="model-title"><h2 id="model-title">By model</h2>${table(report.byModel, "Provider / served or requested model", "model")}</section>
<section aria-labelledby="project-title"><h2 id="project-title">By project</h2>${table(report.byProject, "Project label", "project")}</section>
<section aria-labelledby="agent-title"><h2 id="agent-title">By agent, where recorded</h2>${table(report.byAgent, "Agent label", "agent")}</section>
<section aria-labelledby="day-title"><h2 id="day-title">By UTC day</h2><div class="table-wrap"><table><thead><tr><th scope="col">UTC date</th><th scope="col" class="num">Answered calls</th><th scope="col" class="num">Known tokens</th><th scope="col" class="num">Provider charges</th><th scope="col" class="num">Estimates · not spend</th><th scope="col">Field coverage</th></tr></thead><tbody>${dailyRows}</tbody></table></div></section>
${coverageList(report, fixture)}
<footer>Standalone private Usage report · accounting metadata only · window and values are bounded to the supplied authorized snapshot; refresh requires a new authorized read. This is not an invoice or evidence of delivery, acceptance or outcome.</footer>
</main>
</body>
</html>
`;
}
