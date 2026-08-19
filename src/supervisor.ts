/**
 * The reload decision, isolated from VS Code.
 *
 * Everything this module needs from the outside world arrives through `Probes`,
 * so the policy can be exercised without a window, a network, or a clock.
 */

/**
 * Result of asking "is this window's remote channel answering?".
 *
 * `unknown` is the answer that matters most in practice: a busy remote is slow,
 * not gone, and reading slowness as a disconnect reloads working windows. A
 * genuine disconnect refuses immediately, because the provider is unregistered;
 * only a live-but-loaded remote leaves the question hanging.
 */
export type Health = 'healthy' | 'unhealthy' | 'unknown';

export type State =
	/** Nothing observed yet. A window may be connected or may have never resolved. */
	| { kind: 'starting' }
	/** The remote channel answered on the last tick. */
	| { kind: 'healthy' }
	/**
	 * The channel has not answered for `ticks` consecutive observations.
	 *
	 * `everConnected` is false when the window has not answered even once: its
	 * first connection either failed, which VS Code treats as fatal and never
	 * retries, or has not landed yet. The two are indistinguishable from here, so
	 * such a window waits `CONNECTING_TICKS` rather than the reconnect grace.
	 */
	| { kind: 'degraded'; ticks: number; everConnected: boolean }
	/** A reload or a prompt has been issued. Terminal: nothing is issued twice. */
	| { kind: 'reloadPending' }
	/**
	 * The user declined a reload, or paused this window. Terminal until an
	 * explicit resume: recovering on its own must not re-arm a window whose
	 * owner has already said no, or a flapping link asks forever.
	 */
	| { kind: 'idle'; reason: 'declined' | 'paused' };

export type Action =
	| { kind: 'none' }
	| { kind: 'reload' }
	/** Ask the user instead of reloading. `reason` explains why we did not just do it. */
	| { kind: 'prompt'; reason: 'dirty' | 'configured' };

/** Out-of-band input: the user's answer to a prompt, or a palette command. */
export type Command = 'decline' | 'pause' | 'resume';

export interface Probes {
	/**
	 * Round-trips the window's own remote channel.
	 * A rejection means "cannot tell", which is neither healthy nor unhealthy.
	 */
	health(): Promise<Health>;
	/**
	 * Whether the SSH host answers right now.
	 * A rejection means "cannot confirm", which is treated as unreachable.
	 */
	hostReachable(): Promise<boolean>;
	/** Whether any editor holds unsaved changes. */
	isDirty(): boolean;
}

export interface Config {
	/**
	 * How many consecutive unhealthy observations before a reload is considered.
	 *
	 * Counted in observations rather than elapsed time on purpose: VS Code
	 * retries on its own for up to three hours, and the grace period exists to
	 * let it. A wall clock would hand the whole grace period to a laptop that
	 * merely slept through it, reloading before core got a single attempt.
	 */
	graceTicks: number;
	/**
	 * Reload even with unsaved editors. On by default: VS Code's backup tracker
	 * backs up every modified working copy when the shutdown reason is `RELOAD`,
	 * unconditionally, and restores them on the other side — so the prompt this
	 * skips was guarding against a loss that does not happen. `files.hotExit:
	 * "off"` is the one setting that disables those backups; turning this off is
	 * the answer there.
	 */
	reloadWhenDirty: boolean;
	/** Ask first even when nothing is unsaved. */
	promptBeforeReload: boolean;
}

export interface Outcome {
	state: State;
	action: Action;
	/** Why the tick did what it did, for the log. */
	note?: string;
}

export const INITIAL: State = { kind: 'starting' };

/**
 * Observations a never-connected window waits before reloading.
 *
 * A remote authority that is still resolving refuses `workspace.fs` exactly as a
 * dead one does, and this extension runs in the local extension host, which is
 * up about a second after the window opens — long before the connection it is
 * judging. Measured: a resolve that succeeds lands in ~9s, and one that fails is
 * not declared for ~32s. So a handful of observations tells the two apart, while
 * still deciding before VS Code itself gives up.
 *
 * Not the reconnect grace, which is for windows VS Code is actively retrying:
 * this window has nothing retrying it, so the wait is only as long as a
 * connection needs to arrive.
 */
export const CONNECTING_TICKS = 4;

/** Folds a user command into the state. Pure, so the caller cannot diverge from it. */
export function applyCommand(_state: State, command: Command): State {
	switch (command) {
		case 'decline':
			return { kind: 'idle', reason: 'declined' };
		case 'pause':
			return { kind: 'idle', reason: 'paused' };
		case 'resume':
			return INITIAL;
	}
}

/**
 * Advances the policy by one observation.
 *
 * Not re-entrant: a tick reads the state it was given and returns the next one,
 * so overlapping calls would both see the pre-reload state and both ask for a
 * reload. The caller must await each tick before starting the next.
 */
export async function tick(state: State, probes: Probes, config: Config): Promise<Outcome> {
	const unchanged = (note?: string): Outcome =>
		note === undefined ? { state, action: { kind: 'none' } } : { state, action: { kind: 'none' }, note };

	if (state.kind === 'idle') {
		return unchanged();
	}

	const health = await probes.health().catch(() => 'unknown' as const);
	if (health === 'unknown') {
		// Neither answer is safe to assume: 'healthy' would clear a real outage,
		// 'unhealthy' would march a working window toward a reload.
		return unchanged('no answer either way, holding state');
	}

	// A window that answers needs nothing, whatever it needed before. The absence
	// of this edge is what made the original reload windows that had recovered.
	if (health === 'healthy') {
		switch (state.kind) {
			case 'healthy':
				return unchanged();
			case 'starting':
				return { state: { kind: 'healthy' }, action: { kind: 'none' } };
			case 'degraded':
			case 'reloadPending':
				return { state: { kind: 'healthy' }, action: { kind: 'none' }, note: 'connection recovered' };
		}
	}

	// Asking twice is the dialog loop, so a decision once made is not revisited.
	if (state.kind === 'reloadPending') {
		return unchanged();
	}

	// A window that has answered at least once is one VS Code will keep trying to
	// reconnect, patiently and well, so the grace period is worth spending. A
	// window that never answered has no such retry behind it, so it serves a much
	// shorter wait — long enough only for a first connection to arrive.
	//
	// The error dialog is not what this races. It appears within about 30ms of
	// this extension activating, so it is always already up; `window.dialogStyle:
	// custom` is what lets the eventual reload clear it. See the README.
	//
	// `starting` means the very first observation is already unhealthy, so this
	// window never connected at all. Anything else got here from `healthy`.
	const everConnected = state.kind === 'degraded' ? state.everConnected : state.kind !== 'starting';
	const ticks = (state.kind === 'degraded' ? state.ticks : 0) + 1;
	if (!everConnected) {
		// Nothing is retrying this window, so the reconnect grace does not apply —
		// but the first connection may still be on its way, and one in flight
		// refuses the probe exactly as a failed one does. Reloading on the first
		// refusal cancels a connection that was about to succeed and drops the
		// replacement window on top of a half-built one.
		if (ticks <= CONNECTING_TICKS) {
			return {
				state: { kind: 'degraded', ticks, everConnected },
				action: { kind: 'none' },
				note: `not connected yet ${ticks}/${CONNECTING_TICKS + 1}, giving the first connection time to land`,
			};
		}
	} else if (ticks <= config.graceTicks) {
		return {
			state: { kind: 'degraded', ticks, everConnected },
			action: { kind: 'none' },
			note: `unhealthy ${ticks}/${config.graceTicks + 1}, waiting for VS Code to reconnect on its own`,
		};
	}

	// Reloading spends the one resolve attempt VS Code does not retry, so it is
	// only worth spending when the host can actually answer.
	const reachable = await probes.hostReachable().catch(() => false);
	if (!reachable) {
		return {
			state: { kind: 'degraded', ticks, everConnected },
			action: { kind: 'none' },
			note: 'host still unreachable, not spending the one resolve attempt',
		};
	}

	if (!config.reloadWhenDirty && probes.isDirty()) {
		return {
			state: { kind: 'reloadPending' },
			action: { kind: 'prompt', reason: 'dirty' },
			note: 'unsaved editors, asking instead of reloading',
		};
	}

	if (config.promptBeforeReload) {
		return {
			state: { kind: 'reloadPending' },
			action: { kind: 'prompt', reason: 'configured' },
			note: 'promptBeforeReload is on, asking first',
		};
	}

	return { state: { kind: 'reloadPending' }, action: { kind: 'reload' }, note: 'host reachable, reloading' };
}
