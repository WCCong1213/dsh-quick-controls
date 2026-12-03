#!/usr/bin/env node
/**
 * Detached quick-restart helper for the desktop app.
 *
 * Spawned detached by the Host route so it survives the shutdown. It never
 * runs inside the Electron process tree.
 *
 * The spec arrives as JSON in the QC_SPEC environment variable:
 *   { mainPid, port, exe, vbs, cwd }
 *
 * Sequence:
 *   1. wait for the HTTP ack to flush
 *   2. terminate ONLY the Electron main process (no /T: do not take down the
 *      host child, tool runners, or the agent session tree with it)
 *   3. wait for the old PID to vanish, then WAIT LONGER for Electron's
 *      single-instance lock to clear — launching too early makes the new
 *      instance hit requestSingleInstanceLock(), fail, and quit (the
 *      "closed but never came back" symptom)
 *   4. relaunch through the same VBS wrapper the desktop shortcut uses
 *   5. VERIFY a new main process actually exists; retry the launch up to
 *      3 times with growing gaps
 *
 * Every step is appended to ~/.dsh/quick-controls/relaunch.log so a failed
 * restart can be diagnosed instead of guessed at.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const LOG = join(homedir(), '.dsh', 'quick-controls', 'relaunch.log');

function log(message) {
	try {
		mkdirSync(dirname(LOG), { recursive: true });
		appendFileSync(LOG, `${new Date().toISOString()} ${message}\n`);
	} catch { /* logging must never break the restart */ }
}

function ps(script, timeout = 15000) {
	const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
		encoding: 'utf8', windowsHide: true, timeout,
	});
	if (result.error) return '';
	return String(result.stdout ?? '').trim();
}

/** PIDs of the app's top-level processes (the window-owning main process). */
function mainPids() {
	// Only the bare invocation `"D:\...\DeepSeek Harness.exe"` with no arguments
	// is the window-owning main process; host children, GPU/renderer helpers and
	// subprocess runners all carry extra arguments and must not be counted.
	const out = ps(
		`Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" `
		+ `| Where-Object { $_.CommandLine -match 'DeepSeek Harness\\.exe"?\\s*$' } `
		+ `| ForEach-Object { $_.ProcessId }`,
	);
	return out.split(/\s+/).filter((v) => /^\d+$/.test(v)).map(Number);
}

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readSpec() {
	const raw = process.env.QC_SPEC;
	if (!raw) throw new Error('missing QC_SPEC');
	const spec = JSON.parse(raw);
	if (!spec || !Number.isInteger(spec.mainPid) || spec.mainPid <= 0) throw new Error('invalid spec');
	return spec;
}

function terminateMain(pid) {
	// Windows: taskkill WITHOUT /T. Only the main process; children that matter
	// (tool runners, the agent session) exit on their own via IPC.
	try {
		const result = spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
		return result && result.status === 0;
	} catch {
		return false;
	}
}

function launch(spec) {
	if (process.platform === 'win32' && spec.vbs) {
		// The VBS wrapper sets WORKBUDDY_BODY_REPORT=1 and the working directory,
		// exactly like the desktop shortcut. Strip ELECTRON_RUN_AS_NODE in case
		// this helper itself was started in Electron's node mode — otherwise the
		// relaunched app would inherit it and start headless with no window.
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		delete env.QC_SPEC;
		const wscript = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
		const child = spawn(existsSync(wscript) ? wscript : 'wscript.exe', [spec.vbs], {
			cwd: spec.cwd || undefined,
			detached: true, stdio: 'ignore', windowsHide: true, env,
		});
		child.on('error', () => {});
		child.unref();
		log(`launch via VBS ${spec.vbs}`);
		return;
	}
	const env = { ...process.env, WORKBUDDY_BODY_REPORT: '1' };
	delete env.ELECTRON_RUN_AS_NODE;
	delete env.QC_SPEC;
	const child = spawn(spec.exe, [], {
		cwd: spec.cwd || undefined,
		detached: true, stdio: 'ignore', windowsHide: true, env,
	});
	child.on('error', () => {});
	child.unref();
	log(`launch via exe ${spec.exe}`);
}

async function waitGone(pid, maxMs) {
	const deadline = Date.now() + maxMs;
	while (Date.now() < deadline) {
		if (!alive(pid)) return true;
		await sleep(300);
	}
	return !alive(pid);
}

async function main() {
	let spec;
	try {
		spec = readSpec();
	} catch (error) {
		log(`bad spec: ${error && error.message ? error.message : error}`);
		return;
	}

	log(`start mainPid=${spec.mainPid} port=${spec.port} exec=${process.execPath}`);
	await sleep(900); // let the HTTP 200 flush and the button state settle

	const before = mainPids();
	log(`main pids before: [${before.join(',')}]`);

	if (terminateMain(spec.mainPid)) log(`taskkill succeeded for ${spec.mainPid}`);
	else log(`taskkill FAILED for ${spec.mainPid}`);

	const gone = await waitGone(spec.mainPid, 15000);
	log(`old main gone: ${gone}`);

	// If the old process is still alive the kill failed. Relaunching now would
	// race the single-instance lock and could leave two instances fighting.
	if (!gone) {
		log('ABORT: old main process did not exit; nothing was relaunched');
		return;
	}

	// Electron's single-instance lock releases a little after the process
	// object disappears. Wait, then confirm nothing is left.
	await sleep(2500);

	for (let attempt = 1; attempt <= 3; attempt++) {
		launch(spec);
		// Give the new instance time to take the lock and bind its ports.
		const deadline = Date.now() + 12000;
		while (Date.now() < deadline) {
			const now = mainPids();
			// A pid that was not there before we started IS the new instance;
			// merely finding some main process proves nothing.
			const fresh = now.filter((pid) => pid !== spec.mainPid && !before.includes(pid));
			if (fresh.length > 0) {
				log(`attempt ${attempt}: new main pids [${fresh.join(',')}] — up`);
				return;
			}
			await sleep(500);
		}
		log(`attempt ${attempt}: still no new main process (all pids: [${mainPids().join(',')}])`);
		await sleep(1500 + attempt * 1000);
	}

	log('FAILED: gave up after 3 launch attempts');
}

main().catch((error) => log(`fatal: ${error && error.message ? error.message : error}`));
