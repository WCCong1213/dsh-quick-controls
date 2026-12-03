/**
 * Host half of dsh-quick-controls (快速刷新 / 快速重启).
 *
 *   POST /quick-controls/restart  — schedule a detached relaunch of the desktop app
 *   GET  /quick-controls/status   — diagnostics (version, port, helper availability)
 *
 * "Quick refresh" needs no Host route at all: it is a pure client-side
 * location.reload(). Only restart crosses into the process layer here.
 *
 * The Host cannot replace its own process tree. We hand the exact launch facts
 * to a detached helper (relauncher.mjs) that survives the shutdown: it closes
 * the Electron MAIN process (process.ppid), waits for the single-instance lock
 * and the listening port to clear, then relaunches through the same VBS wrapper
 * the desktop shortcut uses, preserving WORKBUDDY_BODY_REPORT=1.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The browser half is a client plugin; the Host half needs only webServer.
// (The earlier attempt omitted this and failed with
//  'cannot get property "webServer" without inject'.)
export const inject = ['webServer'];

const VERSION = '0.1.2';
const ROUTE = '/quick-controls';
const DESKTOP_ORIGIN = 'dsh-app://app';
const HELPER = fileURLToPath(new URL('./relauncher.mjs', import.meta.url));

const VBS = join(homedir(), '.dsh', 'launch', '启动DeepSeek Harness_带bodyreport.vbs');
const EXE = process.execPath; // D:\Deepseek Harness\DeepSeek Harness.exe
const CWD = dirname(EXE);

/**
 * The helper must run under real Node, not Electron's executable: Electron
 * started with a .mjs argument tries to boot it as an app (single-instance
 * lock, no window) instead of executing it as a script.
 */
const NODE_CANDIDATES = [
	join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
	join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
	join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs', 'node.exe'),
	'C:\\Program Files\\nodejs\\node.exe',
];
function pickNode() {
	for (const candidate of NODE_CANDIDATES) {
		try {
			if (candidate && existsSync(candidate)) return candidate;
		} catch { /* keep looking */ }
	}
	return '';
}

function header(headers, name) {
	const value = headers[name];
	return typeof value === 'string' ? value : undefined;
}

function isLoopback(hostHeader) {
	if (typeof hostHeader !== 'string' || hostHeader === '') return false;
	const name = hostHeader.split(':')[0].toLowerCase().replace(/^\[|\]$/g, '');
	return name === 'localhost' || name === '127.0.0.1' || name === '::1' || name.startsWith('127.');
}

/** Reject cross-site and non-loopback/non-desktop origins. The webserver itself
 *  binds to 127.0.0.1, so the route is not reachable off this machine. */
function trustedRequest(req) {
	const site = header(req.headers, 'sec-fetch-site');
	if (site === 'cross-site') return false;
	const origin = header(req.headers, 'origin');
	if (origin !== undefined && origin !== DESKTOP_ORIGIN && origin !== `${DESKTOP_ORIGIN}/`) {
		if (!isLoopback(origin.replace(/^https?:\/\//, ''))) return false;
	}
	return true;
}

function json(res, status, body) {
	res.statusCode = status;
	res.setHeader('content-type', 'application/json; charset=utf-8');
	res.setHeader('cache-control', 'no-store');
	res.setHeader('access-control-allow-origin', DESKTOP_ORIGIN);
	res.setHeader('vary', 'origin');
	res.end(JSON.stringify(body));
}

function servingPort(ctx) {
	try {
		const url = new URL(ctx.webServer.getOrigin());
		const port = Number(url.port);
		if (Number.isInteger(port) && port > 0) return port;
	} catch { /* fall through */ }
	const envPort = Number(process.env.DSH_PORT || 0);
	return Number.isInteger(envPort) && envPort > 0 ? envPort : 0;
}

export function apply(ctx) {
	const alive = { lastPing: 0, count: 0, version: '' };

	ctx.effect(() => ctx.webServer.register({
		kind: 'prefix',
		path: ROUTE,
		handler: async (req, res) => {
			if (!trustedRequest(req)) {
				json(res, 403, { ok: false, reason: 'forbidden-origin' });
				return;
			}
			const path = (req.url ?? ROUTE).split('?')[0];
			const action = path.slice(ROUTE.length).replace(/\/+$/, '');

			if (req.method === 'OPTIONS') {
				res.statusCode = 204;
				res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
				res.setHeader('access-control-allow-headers', 'content-type');
				res.setHeader('access-control-allow-origin', DESKTOP_ORIGIN);
				res.end();
				return;
			}

			if (action === '/status' && req.method === 'GET') {
				json(res, 200, {
					ok: true,
					plugin: 'dsh-quick-controls',
					version: VERSION,
					port: servingPort(ctx),
					mainPid: process.ppid,
					hostPid: process.pid,
					helper: existsSync(HELPER),
					vbs: existsSync(VBS),
					client: alive,
				});
				return;
			}

			if (action === '/alive' && req.method === 'POST') {
				let version = '';
				try {
					const chunks = [];
					for await (const chunk of req) chunks.push(chunk);
					const raw = Buffer.concat(chunks).toString('utf8');
					version = raw ? (JSON.parse(raw).version || '') : '';
				} catch { /* best effort */ }
				alive.lastPing = Date.now();
				alive.count += 1;
				alive.version = typeof version === 'string' ? version : '';
				json(res, 200, { ok: true });
				return;
			}

			if (action === '/restart') {
				if (req.method !== 'POST') {
					json(res, 405, { ok: false, reason: 'method-not-allowed' });
					return;
				}
				if (!existsSync(HELPER)) {
					json(res, 500, { ok: false, reason: 'helper-missing' });
					return;
				}
				const mainPid = process.ppid; // host child's parent = Electron main
				const node = pickNode();
				if (!node) {
					json(res, 500, { ok: false, reason: 'node-not-found' });
					return;
				}
				const spec = {
					mainPid,
					port: servingPort(ctx),
					exe: EXE,
					vbs: existsSync(VBS) ? VBS : '',
					cwd: CWD,
				};
				let child;
				try {
					child = spawn(node, [HELPER], {
						cwd: CWD,
						detached: true,
						stdio: 'ignore',
						windowsHide: true,
						env: { ...process.env, QC_SPEC: JSON.stringify(spec) },
					});
					child.on('error', () => {});
					child.unref();
				} catch {
					json(res, 500, { ok: false, reason: 'helper-spawn-failed' });
					return;
				}
				json(res, 200, { ok: true, accepted: true, mainPid, helperPid: child.pid });
				return;
			}

			json(res, 404, { ok: false, reason: 'not-found' });
		},
	}), 'quick-controls: routes');
}
