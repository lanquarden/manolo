import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx, PI_WORKSPACE, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { owner, person, testServer } from '@earendil-works/pi-roam/v1/testing';
import { Report } from './usage-proof/contract.ts';
import * as contract from './usage-proof/contract.ts';
import { buildSevenDayReport } from './usage-proof/usage-report.ts';
import { build } from '../updates/scripts/publish.mjs';
import { describe, select } from '../updates/release.mjs';
import { usageArtifact } from './usage-proof/artifact.mjs';

const coverage = (overrides = {}) => ({
	visibleSessions: 1,
	readSessions: 1,
	missingSessions: 0,
	incompatibleSessions: 0,
	unreadableSessions: 0,
	...overrides,
});

async function isolated(t, compatible = true) {
	const dir = mkdtempSync(join(import.meta.dirname, '.ur-'));
	const previous = [process.env.TMPDIR, process.env.MANOLO_USAGE_CONTROLLER];
	process.env.TMPDIR = dir;
	if (compatible) process.env.MANOLO_USAGE_CONTROLLER = '1';
	else delete process.env.MANOLO_USAGE_CONTROLLER;
	const server = await testServer({ plugins: ['assistant/usage-proof'], dataDir: join(dir, 'data') }, ctx);
	// Let built-in plugin grant refreshes settle before selecting fixture workspaces.
	await new Promise((resolve) => setTimeout(resolve, 150));
	t.after(async () => {
		await server.close(ctx).catch(() => {});
		for (const [index, key] of ['TMPDIR', 'MANOLO_USAGE_CONTROLLER'].entries()) {
			if (previous[index] === undefined) delete process.env[key];
			else process.env[key] = previous[index];
		}
		rmSync(dir, { recursive: true, force: true });
	});
	return { server, dir };
}

async function fixtureSession(client, server, name) {
	const pi = withTicks(await client.get(Workspace, { workspace: PI_WORKSPACE }, ctx), 'make');
	const { workspace } = await pi.makeWorkspace({
		kind: 'pi.coding.project',
		name,
		input: { folder: mkdtempSync(join(server.dataDir, 'fixture-')), private: true },
	}, ctx);
	const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make', 'move');
	const made = await project.makeWorkspace({ kind: 'pi.sessions.session', name: 'Private fixture', input: { shared: false } }, ctx);
	return { project: workspace, session: made.workspace };
}

async function fixtureSessions(client, server, name, count) {
	const pi = withTicks(await client.get(Workspace, { workspace: PI_WORKSPACE }, ctx), 'make');
	const { workspace } = await pi.makeWorkspace({
		kind: 'pi.coding.project',
		name,
		input: { folder: mkdtempSync(join(server.dataDir, 'fixture-')), private: true },
	}, ctx);
	const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make', 'move');
	const sessions = [];
	for (let i = 0; i < count; i++) {
		const made = await project.makeWorkspace(
			{ kind: 'pi.sessions.session', name: `Private fixture ${i}`, input: { shared: false } },
			ctx,
		);
		sessions.push(made.workspace);
	}
	return { project: workspace, sessions };
}

function store(dir, session, entries) {
	const folder = join(dir, 'workers', session);
	mkdirSync(folder, { recursive: true });
	const db = new DatabaseSync(join(folder, 'store.sqlite'));
	db.exec('CREATE TABLE "pi.harness.durable:entries" (id INTEGER PRIMARY KEY AUTOINCREMENT, record TEXT)');
	const put = db.prepare('INSERT INTO "pi.harness.durable:entries"(record) VALUES (?)');
	for (const record of entries) put.run(JSON.stringify(record));
	db.close();
}

test('0.1.4 artifact is packaged in the production catalog, opt-in, and excludes unattended collection', async () => {
	const built = await build();
	const found = built.filter((item) => item.name === 'manolo.usage');
	assert.equal(found.length, 1);
	const artifact = found[0];
	assert.equal(artifact.version, '0.1.4');
	assert.deepEqual(artifact.capabilities, ['usage-read']);
	assert.equal(artifact.files.length, 13);
	assert.ok(artifact.files.some((file) => file.path === 'usage-report.ts'));
	assert.ok(artifact.files.some((file) => file.path === 'usage-web.tsx'));
	for (const removed of ['usage-query.ts', 'usage-schema.ts', 'usage-attempts.ts', 'usage-tasks.ts', 'usage.ts', 'usage-collector.ts']) {
		assert.equal(artifact.files.some((file) => file.path === removed), false, removed);
	}
	assert.equal('Dashboard' in contract, false);
	assert.deepEqual(Object.keys(contract).sort(), ['Report', 'reports']);
	const direct = await usageArtifact();
	assert.equal(direct.version, '0.1.4');
	assert.deepEqual(artifact.files.map((file) => [file.path, file.sha256]), direct.files.map((file) => [file.path, file.sha256]));
	const manifest = { artifacts: built.map(describe) };
	assert.deepEqual(select(manifest, {}), []);
	const selected = select(manifest, { 'manolo.usage': ['usage-read'] });
	assert.deepEqual(selected.map((item) => item.name), ['manolo.usage']);
	assert.throws(() => select(manifest, { 'manolo.usage': ['assistant'] }), /approval required/);
});

test('owner Report RPC projects real accounting metadata without raw identifiers or content', async (t) => {
	const { server } = await isolated(t);
	const by = await owner(server, ctx);
	const client = await server.client(by, ctx);
	const { project, session } = await fixtureSession(client, server, 'Report fixture');
	const now = Date.now();
	const entry = (timestamp, fields = {}) => ({
		kind: 'pi.assistant',
		model: [{
			timestamp, provider: 'p-a', model: 'm-a', responseModel: 'm-served', responseId: 'raw-response-id-one',
			stopReason: 'stop', content: 'PRIVATE-CONTENT-TOOLS-ARGS',
			usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18, reasoning: 1,
				cost: { total: 0.05, totalFromProvider: true } },
			...fields,
		}],
	});
	store(server.dataDir, session, [
		// Older duplicate is ignored in favour of the newest physical entry.
		entry(now - 60000, { responseId: 'raw-response-id-one', usage: { input: 999, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 999, cost: { total: 99, totalFromProvider: true } } }),
		entry(now - 60000),
		entry(now - 120000, { responseId: 'raw-response-estimate', responseModel: null, usage: { totalTokens: 7, cost: { total: 0.12 } } }),
		{
			kind: 'pi.assistant',
			model: [{ timestamp: now - 60000, provider: 'p-b', model: 'm-b', responseId: 'raw-response-unmetered', stopReason: 'stop', content: 'PRIVATE-CONTENT' }],
		},
		entry(now - 60000, { responseId: 'raw-response-error', stopReason: 'error' }),
		entry(now - 8 * 86400000, { responseId: 'raw-response-old', responseModel: 'm-old' }),
		{
			kind: 'pi.assistant',
			model: [{ timestamp: 'not-an-integer', provider: 'p-a', model: 'm-a', responseId: 'raw-response-invalid', stopReason: 'stop' }],
		},
	]);
	const exporter = await client.get(Report, {}, ctx);
	const result = await exporter.report(ctx);
	const report = JSON.parse(result.json);
	assert.equal(report.window.days, 7);
	assert.equal(report.totals.requests, 3);
	assert.equal(report.totals.tokens, 25);
	assert.equal(report.totals.unmeteredRecords, 1);
	assert.equal(report.totals.providerChargeRecords, 1);
	assert.equal(report.totals.providerChargesUsd, 0.05);
	assert.equal(report.totals.estimateRecords, 1);
	assert.equal(report.totals.estimatesUsd, 0.12);
	assert.equal(report.coverage.visibleSessions, 1);
	assert.equal(report.coverage.readSessions, 1);
	assert.equal(report.coverage.excluded.duplicateResponseId, 1);
	assert.equal(report.coverage.excluded.errors, 1);
	assert.equal(report.coverage.excluded.invalidOrFutureTimestamp, 1);
	assert.equal(report.coverage.excluded.outsideWindow, 1);
	assert.equal(report.byProject[0].label, 'Report fixture');
	assert.ok(report.byAgent.some((group) => group.label === 'Unknown'));
	assert.deepEqual(report.byModel.map((group) => group.label).sort(), ['p-a / m-a', 'p-a / m-served', 'p-b / m-b']);
	for (const marker of ['raw-response', 'PRIVATE-CONTENT', session, project, 'raw-private']) {
		assert.equal(result.json.includes(marker), false, `JSON leaked ${marker}`);
		assert.equal(result.html.includes(marker), false, `HTML leaked ${marker}`);
	}
	assert.match(result.html, /Private usage report/);
	assert.equal(Object.keys(await server.workers(ctx)).length, 0);

	const guest = await person(server, { name: 'Guest', in: [project], role: 'admin' }, ctx);
	const denied = async (who) => {
		await assert.rejects(async () => {
			const other = await server.client(who, ctx);
			const called = await other.get(Report, {}, ctx);
			await called.report(ctx);
		}, /forbidden|owner|Usage unavailable/i);
	};
	await denied(guest);
	await denied({ kind: 'worker', session });
});

test('Report RPC refuses when the compatible controller marker is absent', async (t) => {
	const { server } = await isolated(t, false);
	const by = await owner(server, ctx);
	const client = await server.client(by, ctx);
	await assert.rejects(async () => {
		const exporter = await client.get(Report, {}, ctx);
		await exporter.report(ctx);
	}, /forbidden|Usage unavailable/i);
	assert.equal(Object.keys(await server.workers(ctx)).length, 0);
});

test('owner Report RPC distinguishes missing, incompatible and unreadable session stores', async (t) => {
	const { server } = await isolated(t);
	const by = await owner(server, ctx);
	const client = await server.client(by, ctx);
	const { sessions } = await fixtureSessions(client, server, 'Coverage fixture', 5);
	const [good, missing, invalid, malformedSchema, unreadable] = sessions;
	const now = Date.now();
	store(server.dataDir, good, [{
		kind: 'pi.assistant',
		model: [{
			timestamp: now - 1000, provider: 'local', model: 'fixture', responseModel: 'fixture', responseId: 'r1',
			stopReason: 'stop', usage: { input: 10, output: 2 },
		}],
	}]);
	// missing has no worker directory at all.
	mkdirSync(join(server.dataDir, 'workers', invalid), { recursive: true });
	writeFileSync(join(server.dataDir, 'workers', invalid, 'store.sqlite'), 'this is not a sqlite database');
	mkdirSync(join(server.dataDir, 'workers', malformedSchema), { recursive: true });
	const empty = new DatabaseSync(join(server.dataDir, 'workers', malformedSchema, 'store.sqlite'));
	empty.close();
	mkdirSync(join(server.dataDir, 'workers', unreadable, 'store.sqlite'), { recursive: true });
	const result = JSON.parse((await (await client.get(Report, {}, ctx)).report(ctx)).json);
	assert.equal(result.totals.requests, 1);
	assert.equal(result.totals.tokens, 12);
	assert.equal(result.coverage.visibleSessions, 5);
	assert.equal(result.coverage.readSessions, 1);
	assert.equal(result.coverage.missingSessions, 1);
	assert.equal(result.coverage.incompatibleSessions, 2);
	assert.equal(result.coverage.unreadableSessions, 1);
	assert.equal(Object.keys(await server.workers(ctx)).length, 0);
});

test('report labels keep literal Project 1/Agent 1 and Unknown/Unattributed distinct from ordinal aliases in both orders', async () => {
	const now = Date.parse('2026-03-15T12:00:00.000Z');
	const rawProject = 'Kurowire:grid:11111111-1111-4111-8111-111111111111';
	const rawAgent = 'Kurowire:agent:22222222-2222-4222-8222-222222222222';
	for (const literalFirst of [false, true]) {
		const literal = {
			sessionKey: 'private', entry: literalFirst ? 4 : 2, timestamp: now, stopReason: 'stop',
			provider: 'provider-a', model: 'model-a', project: 'Project 1', agent: 'Agent 1',
			input: 20, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
		};
		const raw = {
			sessionKey: 'private', entry: literalFirst ? 2 : 4, timestamp: now, stopReason: 'stop',
			provider: 'provider-a', model: 'model-a', project: rawProject, agent: rawAgent,
			input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10,
		};
		const reservedLabel = {
			sessionKey: 'private', entry: 3, timestamp: now, stopReason: 'stop',
			provider: 'provider-a', model: 'model-a', project: 'Unknown', agent: 'Unknown',
			input: 5, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
		};
		const missing = {
			sessionKey: 'private', entry: 1, timestamp: now, stopReason: 'stop',
			provider: 'provider-a', model: 'model-a', project: null, agent: null,
			input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
		};
		const report = await buildSevenDayReport({
			host: { readAuthorizedUsageMetadata: async () => ({ records: [literal, raw, reservedLabel, missing], coverage: coverage() }) },
			now,
		});
		const projects = Object.fromEntries(report.byProject.map((group) => [group.label, group.tokens]));
		const agents = Object.fromEntries(report.byAgent.map((group) => [group.label, group.tokens]));
		assert.deepEqual(projects, {
			'Project 1': 20,
			'Project 2': 10,
			'Unknown (label)': 5,
			Unattributed: 1,
		});
		assert.deepEqual(agents, {
			'Agent 1': 20,
			'Agent 2': 10,
			'Unknown (label)': 5,
			Unknown: 1,
		});
		const text = JSON.stringify(report);
		for (const marker of [rawProject, rawAgent, '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']) {
			assert.equal(text.includes(marker), false, marker);
		}
	}
});

test('owner Report RPC refuses the whole report on a bounded-reader overflow', async (t) => {
	const { server } = await isolated(t);
	const by = await owner(server, ctx);
	const client = await server.client(by, ctx);
	const { session } = await fixtureSession(client, server, 'Oversize fixture');
	const folder = join(server.dataDir, 'workers', session);
	mkdirSync(folder, { recursive: true });
	const db = new DatabaseSync(join(folder, 'store.sqlite'));
	db.exec('CREATE TABLE "pi.harness.durable:entries" (id INTEGER PRIMARY KEY AUTOINCREMENT, record TEXT)');
	db.prepare('INSERT INTO "pi.harness.durable:entries"(record) VALUES (?)')
		.run(JSON.stringify({ kind: 'pi.other', oversized: 'x'.repeat(4 * 1024 * 1024 + 1024) }));
	db.close();
	await assert.rejects(async () => (await client.get(Report, {}, ctx)).report(ctx), /Usage unavailable/);
});

test('owner Report RPC keeps literal Project 1 distinct from a raw-project ordinal alias', async (t) => {
	const { server } = await isolated(t);
	const by = await owner(server, ctx);
	const client = await server.client(by, ctx);
	const rawProjectName = '11111111-1111-4111-8111-111111111111';
	const literal = await fixtureSession(client, server, 'Project 1');
	const raw = await fixtureSession(client, server, rawProjectName);
	const now = Date.now();
	for (const [session, tokens, responseId] of [[literal.session, 20, 'literal'], [raw.session, 10, 'raw']]) {
		store(server.dataDir, session, [{
			kind: 'pi.assistant',
			model: [{ timestamp: now - 1000, provider: 'local', model: 'fixture', responseId, stopReason: 'stop', usage: { input: tokens, output: 0 } }],
		}]);
	}
	const report = JSON.parse((await (await client.get(Report, {}, ctx)).report(ctx)).json);
	const projects = Object.fromEntries(report.byProject.map((group) => [group.label, group.tokens]));
	assert.deepEqual(projects, { 'Project 1': 20, 'Project 2': 10 });
	const text = JSON.stringify(report);
	assert.equal(text.includes(rawProjectName), false);
	assert.equal(text.includes('11111111-1111-4111-8111-111111111111'), false);
});

test('report labels use distinct report-local ordinals for raw IDs and keep missing Unknown', async () => {
	const now = Date.parse('2026-03-15T12:00:00.000Z');
	const rawProject = 'Kurowire:grid:11111111-1111-4111-8111-111111111111';
	const rawAgent = 'Kurowire:agent:22222222-2222-4222-8222-222222222222';
	const rawProject2 = 'Kurowire:grid:33333333-3333-4333-8333-333333333333';
	const rawAgent2 = 'Kurowire:agent:44444444-4444-4444-8444-444444444444';
	const rows = [
		{
			sessionKey: 'private', entry: 1, timestamp: now, stopReason: 'stop', provider: 'provider-a', model: 'model-a',
			project: rawProject, agent: rawAgent, input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10,
		},
		{
			sessionKey: 'private', entry: 2, timestamp: now, stopReason: 'stop', provider: 'provider-a', model: 'model-a',
			project: 'Project Safe', agent: 'Agent Safe', input: 20, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 20,
		},
		{
			sessionKey: 'private', entry: 3, timestamp: now, stopReason: 'stop', provider: 'provider-a', model: 'model-a',
			project: rawProject2, agent: rawAgent2, input: 5, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
		},
		{
			sessionKey: 'private', entry: 4, timestamp: now, stopReason: 'stop', provider: 'provider-a', model: 'model-a',
			input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
		},
	];
	const report = await buildSevenDayReport({
		host: { readAuthorizedUsageMetadata: async () => ({ records: rows, coverage: coverage() }) },
		now,
	});
	const projects = Object.fromEntries(report.byProject.map((group) => [group.label, group.tokens]));
	const agents = Object.fromEntries(report.byAgent.map((group) => [group.label, group.tokens]));
	assert.equal(projects['Project Safe'], 20);
	assert.equal(projects.Unattributed, 1);
	assert.deepEqual(Object.values(projects).filter((tokens) => tokens === 5 || tokens === 10).sort(), [10, 5]);
	assert.equal(projects['Project 1'] + projects['Project 2'], 15);
	assert.equal(agents['Agent Safe'], 20);
	assert.equal(agents.Unknown, 1);
	assert.equal(agents['Agent 1'] + agents['Agent 2'], 15);
	const text = JSON.stringify(report);
	for (const marker of [rawProject, rawAgent, rawProject2, rawAgent2, '11111111', '22222222', '33333333', '44444444']) {
		assert.equal(text.includes(marker), false, marker);
	}
});
