// Disposable real-runtime integration for the actual signed manolo.usage 0.1.4 artifact.
// No live data, external registry, production keys or real host are used.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { SIGN_IN_STORAGE } from '@earendil-works/pi-roam/v1';
import { build } from '../updates/scripts/publish.mjs';
import { describe, signedBytes, verifyRelease } from '../updates/release.mjs';
import { createRegistry, manifestDigest } from '../updates/oci.mjs';
import { testRegistry } from '../updates/test-registry.mjs';
import { healthCheck } from '../updates/controller.mjs';
import { request } from '../updates/request.mjs';
import { readReceipt, verifyInstalled } from '../updates/install.mjs';
import { classify } from '../scripts/ci-changes.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BASELINE = { 'manolo.home': ['checkpoints'], 'manolo.kurowire': ['assistant', 'orchestration'] };
const ENABLED = { ...BASELINE, 'manolo.usage': ['usage-read-v1'] };

async function freePort() {
	const socket = createServer().listen(0, '127.0.0.1');
	await once(socket, 'listening');
	const port = socket.address().port;
	socket.close();
	await once(socket, 'close');
	return port;
}

const pair = () => generateKeyPairSync('ed25519', {
	publicKeyEncoding: { type: 'spki', format: 'pem' },
	privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const envelope = (manifest, pem) => ({
	manifest,
	signature: sign(null, signedBytes(manifest), pem).toString('base64'),
});

async function feed(t, catalog) {
	const repository = await testRegistry(t);
	const registry = createRegistry({ repository });
	const dev = pair(), ops = pair();
	for (const item of catalog) await registry.put(`${item.name}-${item.version}`, 'artifact', item);
	const manifest = {
		schema: 1,
		sequence: 1,
		commit: '1'.repeat(40),
		channel: 'canary',
		artifacts: catalog.map((item) => ({ ...describe(item), digest: manifestDigest('artifact', item) })),
	};
	const canary = envelope(manifest, dev.privateKey);
	verifyRelease(canary, { canary: dev.publicKey }, 'canary');
	const tested = await registry.put('canary-1', 'release', canary);
	await registry.put('canary', 'release', canary);
	const stableEnvelope = envelope({ ...manifest, channel: 'stable', promotedFrom: tested }, ops.privateKey);
	verifyRelease(stableEnvelope, { stable: ops.publicKey }, 'stable');
	const digest = await registry.put('stable-1', 'release', stableEnvelope);
	assert.equal(await registry.put('stable', 'release', stableEnvelope), digest);
	return { repository, digest, canary: dev.publicKey, stable: ops.publicKey };
}

async function installPlugins(home, artifacts) {
	for (const artifact of artifacts) {
		for (const file of artifact.files) {
			const target = join(home, '.config/pi/server/default/plugins', artifact.name, file.path);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, Buffer.from(file.content, 'base64'), { flag: 'wx' });
		}
	}
}

async function configurePolicy(home, grants, digest) {
	const file = join(home, 'policy.json');
	await writeFile(`${file}.new`, JSON.stringify({ channel: 'pinned', digest, grants }));
	await rename(`${file}.new`, file);
}

async function startRuntime(t, home, source) {
	const proxyPort = await freePort();
	const roamPort = await freePort();
	const secret = randomBytes(32).toString('hex');
	const env = {
		HOME: home,
		PATH: process.env.PATH,
		LANG: 'C.UTF-8',
		TMPDIR: process.env.TMPDIR,
		MANOLO_HOME_KEY: secret,
		PROXY_HOST: '127.0.0.1',
		PROXY_PORT: String(proxyPort),
		ROAM_PORT: String(roamPort),
	};
	if (source !== undefined) {
		Object.assign(env, {
			MANOLO_UPDATE_REPOSITORY: source.repository,
			MANOLO_UPDATE_KEYS: home,
			MANOLO_UPDATE_POLICY: join(home, 'policy.json'),
			MANOLO_UPDATE_INTERVAL: '86400',
		});
	}
	const child = spawn(process.execPath, [join(ROOT, 'runtime/home.mjs')], {
		cwd: home,
		env,
		stdio: 'ignore',
	});
	const closed = once(child, 'close');
	let stopped = false;
	const close = async () => {
		if (stopped) return;
		stopped = true;
		if (child.exitCode === null && child.signalCode === null) {
			child.kill('SIGTERM');
			await closed;
		}
	};
	t.after(close);
	const proxyOrigin = `http://127.0.0.1:${proxyPort}`;
	const roamOrigin = `http://127.0.0.1:${roamPort}`;
	for (let i = 0; i < 300 && child.exitCode === null; i++) {
		if ((await fetch(`${proxyOrigin}/__roam_proxy/readyz`).catch(() => null))?.ok)
			return { child, close, proxyOrigin, roamOrigin, secret };
		await delay(100);
	}
	throw new Error(`real runtime did not become ready (${child.exitCode ?? 'running'})`);
}

async function waitActive(home, expectedDigest, names) {
	for (let i = 0; i < 400; i++) {
		const status = await request(home, 'status').catch(() => undefined);
		if (
			status?.ok &&
			!status.busy &&
			status.active?.digest === expectedDigest &&
			JSON.stringify(Object.keys(status.active.versions).sort()) === JSON.stringify([...names].sort())
		)
			return status;
		if (!status?.busy && status?.last?.ok === false) throw new Error(status.last.reason ?? 'updater failed');
		await delay(50);
	}
	throw new Error('updater did not settle on expected selection');
}

async function health(origin, name) {
	const response = await fetch(`${origin}/__manolo/health/${name}`, { headers: { origin }, signal: AbortSignal.timeout(6000) });
	assert.equal(response.status, 200);
	return response.json();
}

async function assertOwnerUsagePage(t, runtime) {
	const session = await fetch(`${runtime.proxyOrigin}/__manolo/session`, {
		method: 'POST',
		headers: { origin: runtime.proxyOrigin, 'x-manolo-key': runtime.secret },
	});
	assert.equal(session.status, 200);
	const { token } = await session.json();
	assert.equal(typeof token, 'string');
	assert.ok(token.length > 0);
	const browser = await chromium.launch({
		executablePath: execFileSync('which', [process.env.CHROMIUM_BIN ?? 'chrome-headless-shell'], { encoding: 'utf8' }).trim(),
	});
	t.after(() => browser.close());
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
	await page.route('**/*', (route) =>
		new URL(route.request().url()).origin === runtime.roamOrigin ? route.continue() : route.abort(),
	);
	await page.routeWebSocket('**/*', (socket) => {
		if (new URL(socket.url()).origin === runtime.roamOrigin.replace('http:', 'ws:')) socket.connectToServer();
		else void socket.close();
	});
	page.setDefaultTimeout(12000);
	await page.goto(`${runtime.roamOrigin}/_pi-roam/signed-in`);
	await page.evaluate(([key, value]) => localStorage.setItem(key, value), [SIGN_IN_STORAGE, token]);
	await page.goto(`${runtime.roamOrigin}/?app=manolo.usage.report`);
	const usage = page.locator('[data-usage]');
	await usage.getByRole('heading', { name: 'Usage · last seven UTC days' }).waitFor();
	await usage.locator('[data-usage-report]').waitFor();
	const text = await usage.innerText();
	assert.match(text, /Reporting window/);
	assert.match(text, /Coverage and gaps/);
	assert.match(text, /Catalogue estimates · not spend/);
	assert.match(text, /By project/);
	assert.doesNotMatch(text, /Usage unavailable/);
	await browser.close();
}

test('actual 0.1.4 Usage: stock CLI lacks marker; real runtime passes and owner opens aggregate UI', { timeout: 120000 }, async t => {
	const catalog = await build(ROOT);
	const names = ['manolo.home', 'manolo.kurowire', 'manolo.usage'];
	const selected = catalog.filter((item) => names.includes(item.name));
	assert.deepEqual(selected.map((item) => [item.name, item.version]), [
		['manolo.home', '1.0.2'],
		['manolo.kurowire', '0.16.4'],
		['manolo.usage', '0.1.4'],
	]);

	const stockHome = await mkdtemp(join(process.env.TMPDIR, 'usage-stock-'));
	t.after(() => rm(stockHome, { recursive: true, force: true }));
	await installPlugins(stockHome, selected);
	const port = await freePort();
	const cli = join(ROOT, 'node_modules/@earendil-works/pi-roam/dist/pi-roam.js');
	const stock = spawn(process.execPath, [cli, 'server', '--pi', 'default', '--port', String(port)], {
		cwd: stockHome,
		env: { HOME: stockHome, PATH: process.env.PATH, LANG: 'C.UTF-8', TMPDIR: process.env.TMPDIR },
		stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
	});
	const stockClosed = once(stock, 'close');
	t.after(async () => {
		if (stock.exitCode === null && stock.signalCode === null) {
			stock.kill();
			await stockClosed;
		}
	});
	const [listening] = await Promise.race([once(stock, 'message', { signal: AbortSignal.timeout(30000) }), stockClosed]);
	assert.deepEqual(listening, { kind: 'listening', port });
	const stockOrigin = `http://127.0.0.1:${port}`;
	assert.deepEqual(await health(stockOrigin, 'manolo.home'), { ok: true });
	assert.deepEqual(await health(stockOrigin, 'manolo.usage'), { ok: false });
	stock.kill();
	await stockClosed;

	const runtimeHome = await mkdtemp(join(process.env.TMPDIR, 'usage-runtime-'));
	t.after(() => rm(runtimeHome, { recursive: true, force: true }));
	await installPlugins(runtimeHome, selected);
	const runtime = await startRuntime(t, runtimeHome);
	assert.deepEqual(await health(runtime.roamOrigin, 'manolo.usage'), { ok: true });
	await assertOwnerUsagePage(t, runtime);
	await runtime.close();
});

test('actual signed catalog: no-selector baseline, pinned preflight, real-runtime add, browser, hot-removal refusal and cold pinned removal', { timeout: 180000 }, async t => {
	const catalog = await build(ROOT);
	const usage = catalog.find((item) => item.name === 'manolo.usage');
	assert.equal(usage.version, '0.1.4');
	assert.deepEqual(usage.capabilities, ['usage-read']);
	const source = await feed(t, catalog);
	const home = await mkdtemp(join(process.env.TMPDIR, 'usage-signed-'));
	t.after(() => rm(home, { recursive: true, force: true }));
	await writeFile(join(home, 'canary.pem'), source.canary);
	await writeFile(join(home, 'stable.pem'), source.stable);
	await configurePolicy(home, BASELINE, source.digest);

	let runtime = await startRuntime(t, home, source);
	await waitActive(home, source.digest, Object.keys(BASELINE));
	const baseline = await readReceipt(home);
	assert.deepEqual(
		baseline.active.artifacts.map((item) => [item.name, item.version]).sort(),
		[['manolo.home', '1.0.2'], ['manolo.kurowire', '0.16.4']],
	);
	const kurowireDigest = manifestDigest('artifact', baseline.active.artifacts.find((item) => item.name === 'manolo.kurowire'));
	assert.equal(kurowireDigest, manifestDigest('artifact', catalog.find((item) => item.name === 'manolo.kurowire')));
	assert.equal(await verifyInstalled({ home, artifacts: baseline.active.artifacts }), true);
	const usageRoot = join(home, '.config/pi/server/default/plugins/manolo.usage');
	await assert.rejects(access(usageRoot), { code: 'ENOENT' });
	await healthCheck(runtime.roamOrigin, baseline.active.artifacts);

	const preflight = await request(home, 'usage-check');
	assert.equal(preflight.ok, true);
	assert.equal(preflight.action, 'add');
	assert.equal(preflight.selector, 'usage-read-v1');
	assert.equal(preflight.candidate.digest, source.digest);
	assert.deepEqual(Object.keys(preflight.candidate.versions).sort(), ['manolo.home', 'manolo.kurowire', 'manolo.usage']);
	assert.deepEqual(await readReceipt(home), baseline);

	await configurePolicy(home, ENABLED, source.digest);
	const applied = await request(home, 'apply');
	assert.equal(applied.ok, true);
	assert.equal(applied.active.digest, source.digest);
	assert.equal(applied.active.versions['manolo.kurowire'], '0.16.4');
	assert.equal(applied.active.versions['manolo.usage'], '0.1.4');
	const active = await readReceipt(home);
	assert.deepEqual(active.active.artifacts.map((item) => item.name).sort(), ['manolo.home', 'manolo.kurowire', 'manolo.usage']);
	assert.equal(manifestDigest('artifact', active.active.artifacts.find((item) => item.name === 'manolo.kurowire')), kurowireDigest);
	assert.equal(await verifyInstalled({ home, artifacts: active.active.artifacts }), true);
	assert.equal(JSON.parse(await readFile(join(usageRoot, 'plugin.json'), 'utf8')).version, '0.1.4');
	await access(join(usageRoot, 'server.ts'));
	assert.deepEqual(await health(runtime.roamOrigin, 'manolo.usage'), { ok: true });
	await healthCheck(runtime.roamOrigin, active.active.artifacts);
	await assertOwnerUsagePage(t, runtime);

	// A running home never hot-removes Usage; it keeps the active receipt and plugin.
	await configurePolicy(home, BASELINE, source.digest);
	const hot = await request(home, 'apply');
	assert.equal(hot.ok, false);
	assert.match(hot.reason, /Usage still active: stop the home before changing policy; restart pinned/);
	assert.equal((await request(home, 'check')).ok, false);
	assert.equal(await verifyInstalled({ home, artifacts: active.active.artifacts }), true);
	await access(join(usageRoot, 'server.ts'));

	// Stopped pinned restart performs the cold removal before plugin discovery.
	await runtime.close();
	runtime = await startRuntime(t, home, source);
	await waitActive(home, source.digest, Object.keys(BASELINE));
	const after = await readReceipt(home);
	assert.deepEqual(after.active.artifacts.map((item) => [item.name, item.version]).sort(), [
		['manolo.home', '1.0.2'],
		['manolo.kurowire', '0.16.4'],
	]);
	assert.equal(after.active.digest, source.digest);
	assert.equal(manifestDigest('artifact', after.active.artifacts.find((item) => item.name === 'manolo.kurowire')), kurowireDigest);
	assert.equal(await verifyInstalled({ home, artifacts: after.active.artifacts }), true);
	await assert.rejects(access(usageRoot), { code: 'ENOENT' });
	await healthCheck(runtime.roamOrigin, after.active.artifacts);
	await runtime.close();

	// Classifier: production Usage artifact changes and publish catalog now trigger a capability canary;
	// Stage A host-only files and docs do not, and no workflow gets Usage-specific wiring.
	const gatewayFiles = new Set((await readFile(join(ROOT, 'scripts/gateway-files.txt'), 'utf8')).split('\n').filter(Boolean));
	assert.deepEqual(classify(['assistant/usage-proof/usage-web.tsx', 'updates/scripts/publish.mjs'], gatewayFiles),
		{ home: false, gateway: false, whatsapp: false, canary: true });
	assert.deepEqual(classify(['assistant/usage-proof.md', 'assistant/usage-report.spec.mjs', 'assistant/usage-proof.integration.spec.mjs'], gatewayFiles),
		{ home: false, gateway: false, whatsapp: false, canary: false });
	assert.deepEqual(classify(['runtime/home.mjs', 'updates/controller.mjs', 'docs/capabilities.md'], gatewayFiles),
		{ home: true, gateway: false, whatsapp: false, canary: false });
});
