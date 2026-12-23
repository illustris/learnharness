// Run from an idle checkout (use a disposable copy if another Next dev owns .next).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createCanvas } from '@napi-rs/canvas';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import puppeteer from 'puppeteer-core';
import { boundedSmokeOperation, stopOwnedSmokeServer } from './lib/owned-smoke-lifetime.mjs';

const root = path.resolve(import.meta.dirname, '..');
assert.notEqual(process.platform, 'win32');
assert.ok(process.env.LH_TEST_CHROME, 'Set LH_TEST_CHROME to Chromium');
assert.ok(!fs.existsSync(path.join(root, '.next/dev/lock')), 'Use an isolated checkout with an idle .next');
const tmp = fs.realpathSync(os.tmpdir());
assert.ok(!tmp.startsWith(root));
const evidence = fs.mkdtempSync(path.join(tmp, 'archive-screens-'));
const work = fs.mkdtempSync(path.join(tmp, 'archive-smoke-'));
const downloads = path.join(work, 'downloads');
const user = 'archive-learner';
const id = `chat_${randomUUID()}`;
const title = 'Counting pairs';
const date = '2026-01-01T00:00:00.000Z';
const section = '[data-testid="learning-data"]';
const sync = '[data-testid="session-sync"]';
const action = `${section} button[aria-label="Action for ${title}"]`;
const desktop = { width: 1280, height: 900 };
let interrupt;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
	process.on(signal, () => {
		failed = true;
		interrupt?.();
	});
}
const narrow = { width: 480, height: 800 };
let stage = 'setup';
let failed = false;

function seed(dir, hosted) {
	fs.mkdirSync(dir, { recursive: true });
	const save = chat => fs.writeFileSync(path.join(dir, `${chat.id}.json`), JSON.stringify(chat));
	const base = { id, title, createdAt: date, updatedAt: date };
	const prompt = { id: 'prompt', role: 'user', timestamp: 1, content: 'Show two pairs.' };
	save({ ...base, id: `chat_${randomUUID()}`, title: 'Not selected', messages: [prompt] });
	if (hosted) {
		save({ ...base, messages: [{ ...prompt, content: 'Keep my original lesson.' }] });
		return;
	}
	const canvas = createCanvas(160, 80);
	const ctx = canvas.getContext('2d');
	ctx.fillStyle = '#147b80';
	for (const x of [10, 40, 100, 130]) ctx.fillRect(x, 30, 20, 20);
	const png = canvas.toBuffer('image/png');
	const snapshotId = createHash('sha256').update(png).digest('hex');
	const source = '/synthetic/pairs.png';
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const call = (name, args, timestamp) => ({ id: `call_${name}`, role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'synthetic', usage, timestamp, stopReason: 'toolUse', content: [{ type: 'toolCall', name, id: name, arguments: args }] });
	const result = (toolName, details, text, timestamp) => ({ id: `result_${toolName}`, role: 'toolResult', toolCallId: toolName, toolName, details, content: [{ type: 'text', text }], isError: false, timestamp });
	const answer = { kind: 'quiz', questionText: '2 + 2?', dontKnow: true, answers: [], answeredAt: date };
	save({ ...base, imageSnapshots: { [snapshotId]: { mimeType: 'image/png', width: 160, height: 80, data: png.toString('base64') } }, messages: [
		prompt, call('show_image', { path: source, caption: title }, 2),
		result('show_image', { path: source, caption: title, snapshotId, mimeType: 'image/png', width: 160, height: 80 }, 'Shown.', 3),
		call('quiz', { type: 'check', nodeId: 'addition', question: '2 + 2?', correctAnswer: '4', explanation: 'Two pairs make four.', options: [{ label: '4', value: '4' }, { label: '5', value: '5' }] }, 4),
		result('quiz', answer, JSON.stringify(answer), 5),
	] });
}

async function listen(server) {
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return `http://127.0.0.1:${server.address().port}`;
}

async function provider(origin) {
	const { privateKey, publicKey } = await generateKeyPair('RS256');
	const key = await exportJWK(publicKey);
	const client = 'learnharness';
	const codes = new Map();
	let exchanges = 0;
	const server = createServer((req, res) => {
		const json = data => { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
		async function handle() {
			const { pathname, searchParams: params } = new URL(req.url, issuer);
			if (pathname === '/.well-known/openid-configuration') return json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
			if (pathname === '/origin-check') {
				res.writeHead(200, { 'content-type': 'text/html' });
				return res.end(`<form action="${origin}/api/learning-archives/export/preview" method="post"><button>Check origin</button></form>`);
			}
			if (pathname === '/jwks') return json({ keys: [{ ...key, kid: 'fixture', use: 'sig', alg: 'RS256' }] });
			if (pathname === '/authorize') {
				assert.equal(params.get('client_id'), client);
				assert.equal(params.get('code_challenge_method'), 'S256');
				const back = new URL(params.get('redirect_uri'));
				assert.equal(back.href, `${origin}/api/auth/callback`);
				const code = randomUUID();
				codes.set(code, params);
				back.searchParams.set('code', code);
				back.searchParams.set('state', params.get('state'));
				res.writeHead(302, { location: back.href });
				return res.end();
			}
			if (pathname === '/token' && req.method === 'POST') {
				const chunks = [];
				for await (const chunk of req) chunks.push(chunk);
				const body = new URLSearchParams(Buffer.concat(chunks).toString());
				const auth = codes.get(body.get('code'));
				assert.ok(codes.delete(body.get('code')));
				assert.equal(body.get('client_id'), client);
				assert.equal(body.get('redirect_uri'), auth.get('redirect_uri'));
				assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), auth.get('code_challenge'));
				const token = await new SignJWT({ sub: user, nonce: auth.get('nonce'), azp: client, name: 'Synthetic Learner' })
					.setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer).setAudience(client).setIssuedAt().setExpirationTime('15m').sign(privateKey);
				exchanges++;
				return json({ id_token: token, access_token: randomUUID(), expires_in: 900, token_type: 'Bearer' });
			}
			res.writeHead(404).end();
		}
		handle().catch(() => { failed = true; res.writeHead(400).end(); });
	});
	const issuer = await listen(server);
	return { issuer, server, authenticated: () => exchanges > 0, env: { LH_OIDC_ISSUER: issuer, LH_OIDC_CLIENT_ID: client, LH_COOKIE_INSECURE: '1', LH_OIDC_STATE_KEY: randomBytes(32).toString('base64') } };
}

function mockFonts(home) {
	const require = createRequire(import.meta.url);
	const { getFontAxes } = require('next/dist/compiled/@next/font/dist/google/get-font-axes.js');
	const { getGoogleFontsUrl } = require('next/dist/compiled/@next/font/dist/google/get-google-fonts-url.js');
	const fonts = Object.fromEntries(['JetBrains Mono', 'Source Sans 3'].map(family => [getGoogleFontsUrl(family, getFontAxes(family, ['variable'], ['normal']), 'swap'), `@font-face {font-family:'${family}';src:local('Arial');font-weight:100 900;}`]));
	const file = path.join(home, 'fonts.cjs');
	fs.writeFileSync(file, `module.exports=${JSON.stringify(fonts)};`);
	return file;
}

async function closeBrowser(browser) {
	if (!browser) return;
	const child = browser.process();
	if (await boundedSmokeOperation(async () => { await browser.close(); return true; }, 5000, false)) return;
	if (child && child.exitCode === null && child.signalCode === null) {
		const exit = once(child, 'exit');
		child.kill('SIGKILL');
		assert.ok(await boundedSmokeOperation(() => exit, 3000, false));
	}
}

async function run(hosted, exercise) {
	const name = hosted ? 'destination' : 'source';
	stage = `${name} startup`;
	const home = path.join(work, name);
	const data = path.join(home, 'data');
	const chats = path.join(hosted ? path.join(data, 'users', user) : data, 'chats');
	seed(chats, hosted);
	const auth = path.join(home, 'auth.json');
	fs.writeFileSync(auth, '{}');
	const probe = createServer();
	const origin = await listen(probe);
	await new Promise(resolve => probe.close(resolve));
	let oidc, server, browser;
	let diagnostics = true;
	try {
		if (hosted) oidc = await provider(origin);
		const env = { PATH: process.env.PATH, HOME: home, TMPDIR: home, LH_DATA_DIR: data, LH_AUTH_FILE: auth, NODE_ENV: 'development', NEXT_TELEMETRY_DISABLED: '1', NEXT_FONT_GOOGLE_MOCKED_RESPONSES: mockFonts(home), ...oidc?.env };
		server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '--hostname', '127.0.0.1', '--port', new URL(origin).port], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
		const ready = Promise.withResolvers();
		interrupt = () => ready.resolve(false);
		let tail = '';
		server.stdout.on('data', chunk => { tail = (tail + chunk).slice(-4096); if (tail.includes('Ready in')) ready.resolve(true); });
		server.once('error', ready.reject);
		server.once('exit', () => ready.resolve(false));
		assert.ok(await boundedSmokeOperation(() => ready.promise, 90000, false));
		browser = await puppeteer.launch({ executablePath: process.env.LH_TEST_CHROME, env, userDataDir: path.join(home, 'browser'), headless: true, defaultViewport: desktop, protocolTimeout: 120000,
			handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
			args: ['--disable-background-networking', '--disable-sync', '--disable-component-update', '--no-first-run', '--disable-default-apps', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
		const page = await browser.newPage();
		page.setDefaultTimeout(90000);
		interrupt = () => { void page.close().catch(() => {}); };
		assert.ok(!failed);
		page.on('pageerror', error => {
			failed = true;
			if (diagnostics) console.error('Browser error:', error.name, error.stack?.split('\n').slice(1, 3).map(line => line.replace(/\?.*/, '')));
		});
		page.on('response', r => {
			const pathname = new URL(r.url()).pathname;
			if (r.status() >= 400 && pathname.startsWith('/api/learning-archives') && stage !== 'hosted origin refusal') console.error('Archive request failed:', r.request().method(), r.status());
		});
		await page.setRequestInterception(true);
		page.on('request', request => {
			const url = new URL(request.url());
			const local = url.origin === origin || url.origin === oidc?.issuer || url.protocol === 'data:';
			if (!local || /^\/api\/chat(?:\/|$)|\/(archive-resume|suggest|extract)$/.test(url.pathname)) {
				failed = true;
				if (diagnostics) console.error('Blocked request:', url.protocol, url.hostname, request.resourceType());
				return request.abort();
			}
			return request.continue();
		});
		stage = `${name} navigation`;
		const response = await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 180000 });
		assert.equal(response.status(), 200);
		if (hosted) {
			assert.ok(oidc.authenticated());
			stage = 'hosted origin refusal';
			await page.goto(`${oidc.issuer}/origin-check`);
			const [refusal] = await Promise.all([page.waitForNavigation(), page.click('button')]);
			assert.equal(refusal.status(), 403);
			await page.goto(origin, { waitUntil: 'domcontentloaded' });
		}
		await page.waitForSelector('[data-testid="session-row"]');
		await settings(page);
		// A failed issue or dismissal may leave a live credential visible.
		diagnostics = false;
		await sessionSync(page, hosted);
		diagnostics = true;
		const result = await exercise(page, chats);
		assert.ok(!failed);
		return result;
	} catch (error) {
		const page = (await browser?.pages())?.at(-1);
		if (page && diagnostics) {
			const file = path.join(evidence, `${name}-failure.png`);
			await page.screenshot({path:file}).catch(()=>{});
			console.error('Browser state:', file, error.name);
		}
		throw error;
	} finally {
		const cleanup = await Promise.allSettled([closeBrowser(browser), server?.pid && stopOwnedSmokeServer(server), oidc?.server.close()]);
		oidc?.server.closeAllConnections();
		assert.ok(cleanup.every(item => item.status === 'fulfilled'));
	}
}

async function settings(page) {
	stage = 'settings entry';
	// Leave room for the 480px proof using the application's own sidebar control.
	const sidebar = await page.waitForSelector('aside.sidebar-motion');
	if (await sidebar.evaluate(el => el.getAttribute('aria-hidden') === 'false')) {
		await page.locator('button[aria-label="Close sidebar"]').click();
		await page.waitForFunction(el => el.clientWidth === 0, {}, sidebar);
	}
	await page.keyboard.down('Control');
	await page.keyboard.press('Comma');
	await page.keyboard.up('Control');
	stage = 'general settings';
	await page.locator('[data-testid="settings-nav-general"]').click();
	stage = 'learning data section';
	await page.waitForSelector(section);
}

const control = label => `${section} ::-p-aria(${label})`;
const click = (page, label) => page.locator(control(label)).click();
async function capture(page, selector, name) {
	for (const [size, viewport] of [['desktop', desktop], ['narrow', narrow]]) {
		await page.setViewport(viewport);
		const target = await page.waitForSelector(selector, { visible: true });
		await target.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
		await page.waitForFunction(node => {
			const rect = node.getBoundingClientRect();
			return rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight && node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
		}, {}, target);
		const file = path.join(evidence, `${name}-${size}.png`);
		await page.screenshot({ path: file });
		console.log(file);
		assert.ok(await page.evaluate(node => [document.documentElement, node].every(el => el.scrollWidth <= el.clientWidth + 1), name === 'held' ? target : await page.$(section)));
	}
	await page.setViewport(desktop);
}

async function selectSession(page, container, search) {
	const checkbox = `${container} fieldset input[type=checkbox]`;
	await page.waitForFunction(sel => document.querySelectorAll(sel).length === 2, {}, checkbox);
	await page.type(search, title);
	await page.waitForFunction(sel => document.querySelectorAll(sel).length === 1, {}, checkbox);
	const input = await page.waitForSelector(checkbox);
	await input.focus();
	await page.keyboard.press('Space');
	await page.waitForFunction(el => el.checked, {}, input);
}

async function sessionSync(page, hosted) {
	stage = 'session sync disclosure';
	const button = label => `${sync} ::-p-aria(${label})`;
	const toggle = control('Session sync');
	assert.equal(await page.$eval(toggle, el => el.getAttribute('aria-expanded')), 'false');
	await page.locator(toggle).click();
	await page.waitForSelector(button('Connect'), { visible: true });
	assert.equal(await page.$eval(toggle, el => el.getAttribute('aria-expanded')), 'true');
	if (hosted) {
		await hostGrant(page, button);
	} else {
		assert.equal(await page.$(button('Create token')), null);
		await capture(page, button('Connect'), 'sync-connect');
	}
	await page.locator(toggle).click();
	await page.waitForSelector(button('Connect'), { hidden: true });
}

async function hostGrant(page, button) {
	const noToken = async () => assert.ok(await page.evaluate(() => {
		const pattern = /lhs1_[\w-]{43}/;
		return !pattern.test(document.documentElement.outerHTML) &&
			[...document.querySelectorAll('input,textarea')].every(el => !pattern.test(el.value));
	}));
	const actionPeers = async (label, method = 'POST') => {
		const [response] = await Promise.all([
			page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === '/api/session-sync/peers'),
			page.locator(button(label)).click(),
		]);
		assert.ok(response.ok());
		const body = await response.text();
		assert.ok(!body.includes('lhs1_'));
		const status = JSON.parse(body);
		assert.ok(!Object.hasOwn(status, 'token'));
		return status.peers;
	};
	stage = 'session sync disposable grant';
	await page.locator(`${sync} input[aria-label="Link name"]`).fill('Smoke connector');
	await page.locator(button('Create token')).click();
	const field = `${sync} input[aria-label="New sync token"]`;
	const token = await page.waitForSelector(field, { visible: true });
	assert.ok(await token.evaluate(el => el.readOnly && /^lhs1_[\w-]{43}$/.test(el.value)));
	const credential = await token.evaluate(el => el.value);
	await page.locator(button('Dismiss token')).click();
	await page.waitForSelector(field, { hidden: true });
	await noToken();

	stage = 'session sync keyboard offer';
	await selectSession(page, sync, button('Search sessions to share'));
	const offer = await page.waitForSelector(button('Offer selected'), { visible: true });
	await page.waitForFunction(el => !el.disabled, {}, offer);
	await offer.focus();
	await page.keyboard.press('Enter');
	await page.waitForSelector(button('Withdraw'), { visible: true });
	stage = 'session sync refreshed pending offer';
	const peers = await actionPeers('Refresh', 'GET');
	assert.equal(peers.length, 1);
	const { shares } = peers[0];
	assert.equal(shares.length, 1);
	assert.equal(shares[0].chatId, id);
	assert.equal(shares[0].state, 'offered');
	await page.waitForFunction((sel, text) => {
		const content = document.querySelector(sel).innerText;
		return content.includes(text) && content.includes('Pending');
	}, {}, sync, title);
	await noToken();
	await capture(page, button('Withdraw'), 'sync-pending');

	stage = 'session sync withdrawal and automatic offers';
	const [withdrawn] = await actionPeers('Withdraw');
	assert.ok(!withdrawn.shares.some(share => share.state === 'offered'));
	await page.waitForSelector(button('Withdraw'), { hidden: true });
	const policy = 'Automatically offer all sessions';
	const [enabled] = await actionPeers(policy);
	assert.equal(enabled.autoOffer, true);
	assert.equal(enabled.shares.find(s => s.chatId === id).state, 'stopped');
	assert.equal(enabled.shares.filter(s => s.state === 'offered').length, 1);
	await page.waitForSelector(button('Withdraw'), { visible: true });
	await capture(page, button(policy), 'sync-auto-offer');
	const [refreshed] = await actionPeers('Refresh', 'GET');
	assert.equal(refreshed.autoOffer, true);
	const [disabled] = await actionPeers(policy);
	assert.equal(disabled.autoOffer, false);
	assert.deepEqual(disabled.shares, enabled.shares);
	stage = 'session sync automatic acceptance';
	const accept = 'Automatically accept sessions';
	const matching = 'Also link matching local copies. Their contents and changes may sync back to this peer.';
	assert.equal(disabled.autoAccept, 'off');
	assert.equal((await actionPeers(accept))[0].autoAccept, 'new');
	await page.waitForSelector(button(matching), { visible: true });
	assert.equal((await actionPeers(matching))[0].autoAccept, 'all');
	assert.equal((await actionPeers('Refresh', 'GET'))[0].autoAccept, 'all');
	await capture(page, button(accept), 'sync-auto-accept');
	const [manual] = await actionPeers(accept);
	assert.equal(manual.autoAccept, 'off');
	assert.deepEqual(manual.shares, disabled.shares);
	await page.waitForSelector(button(matching), { hidden: true });
	stage = 'session sync live invitation';
	// The browser no longer holds the secret. Only this Node fixture plays the
	// paired connector; do not put the credential in URLs or page diagnostics.
	const endpoint = new URL('/api/session-sync', page.url());
	const originId = randomUUID(), offerId = randomUUID(), chatId = `chat_${randomUUID()}`;
	const createdAt = new Date().toISOString();
	const identity = createHash('sha256').update(JSON.stringify(['chat', chatId, createdAt, 'teach'])).digest('hex');
	const invitation = { offerId, chatId, identity, title: 'A lesson from the connector' };
	const exchange = { op: 'exchange', offers: [invitation], accepted: [], closed: [], acks: [] };
	async function machine(packet) {
		const response = await fetch(endpoint, {
			method: 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(30_000),
			headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
			body: JSON.stringify({ v: 1, originId, ...packet }),
		});
		assert.equal(response.status, 200);
		const body = await response.text();
		assert.ok(!body.includes('lhs1_'));
		return JSON.parse(body);
	}
	const first = await machine(exchange);
	assert.ok(first.op === 'exchange' && !first.accepted.includes(offerId));
	const sent = performance.now();
	await page.waitForFunction((sel, name) => [...document.querySelectorAll(`${sel} li`)].some(item =>
		item.innerText.includes('Incoming invitation') && item.innerText.includes(name)), { timeout: 5000 }, sync, invitation.title);
	const elapsed = performance.now() - sent;
	assert.ok(elapsed < 5000);
	console.log(`Incoming invitation visible ${Math.round(elapsed)} ms after exchange`);
	await noToken();
	await capture(page, button('Accept'), 'sync-incoming');
	stage = 'session sync acceptance notification';
	const initial = await machine({ op: 'watch', cursor: null });
	assert.ok(initial.op === 'watch' && initial.originId === first.originId && initial.cursor && initial.offerIds === null);
	const [linked] = await actionPeers('Accept');
	assert.ok(linked.shares.some(s => s.offerId === offerId && s.state === 'accepted'));
	const change = await machine({ op: 'watch', cursor: initial.cursor });
	assert.ok(change.op === 'watch' && change.originId === first.originId && change.cursor !== initial.cursor);
	assert.ok((await machine(exchange)).accepted.includes(offerId));
	await noToken();
	stage = 'session sync revocation';
	assert.equal((await actionPeers('Revoke token')).length, 0);
	await page.waitForSelector(button('Revoke token'), { hidden: true });
	await noToken();
}

async function download(page) {
	stage = 'keyboard session selection';
	const client = await page.createCDPSession();
	await client.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
	await click(page, 'Sessions');
	await page.waitForFunction((sel, text) => document.querySelector(sel).innerText.includes(text), {}, section, title);
	await click(page, 'Select all');
	await click(page, 'Clear selection');
	assert.equal(await page.$$eval(`${section} input[type=checkbox]:checked`, nodes => nodes.length), 0);
	await selectSession(page, section, `${section} input[type=search]`);
	await capture(page, `${section} input[type=checkbox]:checked`, 'selection');
	stage = 'export review';
	await click(page, 'Review export');
	await page.waitForSelector(control('Download archive'));
	await capture(page, `${section} ::-p-aria(Download archive)`, 'export');
	await click(page, 'Download archive');
	const file = path.join(downloads, 'learnharness.lharchive');
	assert.ok(await boundedSmokeOperation(async () => {
		for (let i = 0; i < 600; i++) {
			if (fs.existsSync(file) && fs.statSync(file).size > 0) return true;
			await delay(100);
		}
		return false;
	}, 65000, false));
	return file;
}

async function transfer(page, dir, file) {
	const original = path.join(dir, `${id}.json`);
	const before = fs.readFileSync(original);
	const files = () => fs.readdirSync(dir).filter(file => file.endsWith('.json')).sort();
	const initial = files();
	assert.equal(initial.length, 2);
	const upload = async () => {
		const picker = await page.waitForSelector('[data-testid="archive-file"]');
		await picker.uploadFile(file);
		await page.waitForSelector(action, { visible: true });
	};
	stage = 'cancel reviewed upload';
	await upload();
	const cancelled = page.waitForResponse(r => r.request().method() === 'DELETE' && new URL(r.url()).pathname.startsWith('/api/learning-archives/uploads/'));
	await click(page, 'Cancel upload');
	assert.ok((await cancelled).ok());
	await page.waitForSelector(action, { hidden: true });
	assert.deepEqual(files(), initial);
	stage = 'fork conflict';
	await upload();
	assert.equal(await page.$eval(action, el => el.firstElementChild.textContent), 'Skip');
	await page.locator(action).click();
	await page.locator('[role="menuitemradio"][value="fork"]').click();
	assert.ok(await page.$eval(control('Apply import'), button => button.disabled));
	await click(page, 'Refresh preview');
	await page.waitForFunction(sel => document.querySelector(sel)?.firstElementChild?.textContent === 'Fork' && !document.querySelector(sel).disabled, {}, action);
	await capture(page, action, 'fork');
	const apply = async () => {
		await click(page, 'Apply import');
		await page.waitForFunction(sel => document.querySelector(sel)?.innerText.includes('Import complete'), {}, section);
	};
	stage = 'apply reviewed fork';
	await apply();
	const after = files();
	assert.equal(after.length, initial.length + 1);
	const fork = after.find(file => !initial.includes(file)).slice(0, -5);
	const imported = path.join(dir, `${fork}.json`);
	const stored = fs.readFileSync(imported);
	assert.ok(JSON.parse(stored).archive.holdId);
	const link = `${section} a[href="/chat/${fork}"]`;
	await page.waitForSelector(link);
	await capture(page, link, 'result');
	stage = 'held session';
	const href = await page.$eval(link, el => el.href);
	await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 180000 });
	await page.waitForFunction(() => document.querySelector('[data-testid="image-card"] img')?.naturalWidth === 160);
	await capture(page, '::-p-aria(Resume imported session)', 'held');
	stage = 'repeat import';
	await page.goto(new URL(href).origin, { waitUntil: 'domcontentloaded' });
	await page.waitForSelector('[aria-label="Open sidebar"][aria-hidden="false"]');
	await settings(page);
	await upload();
	assert.equal(await page.$eval(action, el => el.firstElementChild.textContent), 'Skip');
	await page.waitForFunction(sel => /identical/i.test(document.querySelector(sel).innerText), {}, section);
	await apply();
	assert.deepEqual(files(), after);
	assert.ok(fs.readFileSync(original).equals(before));
	assert.ok(fs.readFileSync(imported).equals(stored));
}

try {
	fs.mkdirSync(downloads);
	const file = await run(false, download);
	await run(true, (page, dir) => transfer(page, dir, file));
	assert.ok(!failed);
} catch {
	// Never echo server diagnostics, callback URLs, records or upload bodies.
	console.error(`Archive smoke failed during ${stage}`);
	process.exitCode = 1;
} finally {
	fs.rmSync(work, { recursive: true, force: true });
}
