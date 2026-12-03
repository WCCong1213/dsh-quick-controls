/**
 * Browser half of dsh-quick-controls (快速刷新 / 快速重启).
 *
 * Two text buttons in `sidebar.footer.action` (left sidebar footer, above
 * Settings, present in both wide and collapsed states):
 *
 *   刷新 — pure client-side location.reload(); never touches the service
 *   重启 — POST /quick-controls/restart, then poll the port and reload
 *          automatically once the successor answers.
 *
 * The restart handshake (startedAt/ticking) lives in module scope so the
 * component's unmount/remount during reload never loses it.
 */
window.__ModuleLoader__.load({
	id: '@local/dsh-quick-controls',
	factory(require) {
		const React = require('react');
		const h = React.createElement;

		const NAME = '@local/dsh-quick-controls';
		const VERSION = '0.1.1';
		const API = '/quick-controls';
		const RESTART_TIMEOUT_MS = 90000;

		const STYLE = `
.dsh-qc-wrap{display:flex;align-items:center;gap:4px;padding:2px 0}
.dsh-qc-wrap[data-wide="0"]{gap:2px}
.dsh-qc-btn{display:inline-flex;align-items:center;justify-content:center;min-width:44px;height:26px;
  padding:0 10px;border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.4));border-radius:7px;
  background:transparent;color:var(--dsw-alias-label-secondary,currentColor);font:inherit;font-size:12px;
  line-height:1;cursor:pointer;white-space:nowrap;transition:background .15s,color .15s,border-color .15s}
.dsh-qc-wrap[data-wide="0"] .dsh-qc-btn{min-width:26px;padding:0 6px;font-size:11px}
.dsh-qc-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.14));
  color:var(--dsw-alias-label-primary,currentColor)}
.dsh-qc-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsh-qc-btn:disabled{opacity:.55;cursor:default}
.dsh-qc-btn[data-state="busy"]{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.dsh-qc-btn[data-state="error"]{color:var(--dsw-alias-state-error-primary,#d13438);
  border-color:var(--dsw-alias-state-error-primary,#d13438)}
`;

		// Module-scope handshake so a React unmount cannot drop it.
		let startedAt = 0;
		let ticking = false;

		async function isUp() {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), 900);
			try {
				const res = await fetch(window.location.href, {
					method: 'GET', signal: controller.signal, cache: 'no-store', credentials: 'same-origin',
				});
				return Boolean(res); // any HTTP response proves a fresh listener
			} catch {
				return false;
			} finally {
				clearTimeout(timer);
			}
		}

		function watchRestart() {
			if (ticking) return;
			ticking = true;
			const deadline = startedAt + RESTART_TIMEOUT_MS;
			const poll = async () => {
				let done = false;
				try {
					if (await isUp()) {
						done = true;
						window.location.reload();
					}
				} catch { /* keep polling */ }
				if (!done && Date.now() < deadline) {
					setTimeout(poll, 500);
				} else {
					ticking = false;
				}
			};
			setTimeout(poll, 1500);
		}

		function QuickControls({ wide }) {
			const [restartState, setRestartState] = React.useState('idle');
			const [hint, setHint] = React.useState('');
			const [refreshState, setRefreshState] = React.useState('idle');

			const onRefresh = () => {
				if (refreshState !== 'idle') return;
				setRefreshState('busy');
				window.location.reload();
			};

			const onRestart = async () => {
				if (restartState !== 'idle') return;
				setRestartState('busy');
				setHint('');
				startedAt = Date.now();
				let accepted = false;
				try {
					const res = await fetch(`${API}/restart`, {
						method: 'POST', credentials: 'same-origin',
						headers: { accept: 'application/json' },
					});
					const data = await res.json().catch(() => ({}));
					accepted = res.ok && data && data.ok === true;
					if (!accepted) {
						setRestartState('error');
						setHint((data && data.reason) || `http-${res.status}`);
						return;
					}
					setTimeout(watchRestart, 0);
				} catch (error) {
					setRestartState('error');
					setHint((error && error.message) || 'restart-failed');
				} finally {
					if (!accepted) startedAt = 0;
				}
			};

			const wideMode = Boolean(wide);
			const refreshLabel = refreshState === 'busy' ? (wideMode ? '刷新中' : '刷')
				: wideMode ? '刷新' : '刷';
			const restartLabel = restartState === 'busy' ? (wideMode ? '重启中' : '重')
				: restartState === 'error' ? (wideMode ? '重启失败' : '失败')
					: wideMode ? '重启' : '重';

			const restartTitle = restartState === 'busy' ? '重启中…（就绪后自动刷新）'
				: restartState === 'error' ? `重启失败：${hint}`
					: '快速重启：平滑重启 DSH 服务，就绪后自动刷新';
			const refreshTitle = refreshState === 'busy' ? '正在刷新…' : '快速刷新：只重新加载当前页面，不重启服务';

			return h('div', { className: 'dsh-qc-wrap', 'data-plugin': NAME, 'data-wide': wideMode ? '1' : '0' },
				h('style', { 'data-plugin-css': NAME }, STYLE),
				h('button', {
					type: 'button', className: 'dsh-qc-btn', 'data-state': refreshState,
					title: refreshTitle, 'aria-label': '快速刷新', disabled: refreshState !== 'idle',
					onClick: onRefresh,
				}, refreshLabel),
				h('button', {
					type: 'button', className: 'dsh-qc-btn', 'data-state': restartState,
					title: restartTitle, 'aria-label': '快速重启', disabled: restartState !== 'idle',
					onClick: onRestart,
				}, restartLabel),
			);
		}

		return {
			inject: ['slots'],
			apply(ctx) {
				ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
					name: 'sidebar.footer.action',
					id: 'quick-controls',
					order: 90,
				}, (props) => h(QuickControls, { wide: Boolean(props && props.wide) })));
				// Ping the Host so /status proves the client really mounted.
				fetch(`${API}/alive`, {
					method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ version: VERSION }),
				}).catch(() => {});
			},
		};
	},
});
