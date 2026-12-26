/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// "Is there a newer pidux-ide than the one I am running?"
//
// The policy lives here, in the workbench, because only the workbench knows what
// it is running (the build's own commit is stamped into the product at build
// time) and only the workbench can promise never to nag twice about the same
// build. The extension is transport — it asks the daemon, the daemon asks
// GitHub, and GitHub is the one host this product already phones for the
// daemon's own self-update. The client gains no new destination.
//
// The direction that matters most is the false positive: an app that tells a
// beta tester to download 800 MB for nothing teaches them to ignore the notice
// that would have saved them. So every path that cannot *prove* a newer build
// exists says `none` or `unknown` — never `available`.

/** What this window knows about itself. Both fields come from the product. */
export interface LocalBuild {
	readonly version?: string;
	readonly commit?: string;
}

/** What the daemon's /api/update/ide answered. */
export interface IDEBuildInfo {
	readonly commit?: string;
	readonly version?: string;
	readonly platform?: string;
	readonly publishedAt?: string;
	readonly url?: string;
	readonly releaseUrl?: string;
	/** The daemon could not tell — it says why rather than guessing. */
	readonly reason?: string;
	readonly checkError?: string;
}

export type UpdateVerdict =
	| { readonly kind: 'none'; readonly why: string }
	| { readonly kind: 'unknown'; readonly why: string }
	| { readonly kind: 'available'; readonly url: string; readonly label: string; readonly commit?: string };

/**
 * Two shas from two sources: the product stamps a full sha, GitHub hands back
 * whatever the publish step wrote. Compare on the shortest common prefix (at
 * least 7, the length git itself abbreviates to) rather than equality, or the
 * same build looks like two builds.
 */
export function sameCommit(a: string, b: string): boolean {
	const x = a.trim().toLowerCase();
	const y = b.trim().toLowerCase();
	if (!x || !y) {
		return false;
	}
	const n = Math.min(x.length, y.length);
	if (n < 7) {
		return false;
	}
	return x.slice(0, n) === y.slice(0, n);
}

/** Numeric `1.2.3` compare. Anything it cannot parse is "not newer", never a crash. */
/** Whether a version string is the `1.2.3` shape at all — junk is not "older". */
export function versionIsParsable(v: string): boolean {
	return /^v?\d+\.\d+\.\d+/.test(v.trim());
}

export function versionIsNewer(candidate: string, against: string): boolean {
	const parse = (v: string): number[] | undefined => {
		const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
		return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
	};
	const a = parse(candidate);
	const b = parse(against);
	if (!a || !b) {
		return false;
	}
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) {
			return a[i] > b[i];
		}
	}
	return false;
}

export function updateDecision(
	local: LocalBuild,
	remote: IDEBuildInfo | undefined,
	opts?: { readonly dismissedCommit?: string; readonly force?: boolean },
): UpdateVerdict {
	const force = opts?.force === true;
	if (!remote) {
		// No answer at all. A window that nags about a daemon it cannot reach
		// competes with the real notification about the build that exists.
		return force ? { kind: 'unknown', why: 'the daemon did not answer the update check' } : { kind: 'none', why: 'no answer' };
	}
	if (remote.checkError) {
		return force ? { kind: 'unknown', why: remote.checkError } : { kind: 'none', why: `check failed: ${remote.checkError}` };
	}
	if (remote.reason) {
		// The daemon knows a release exists and cannot identify it. That is worth
		// showing when a human asked for the check; on its own it is not news.
		return force ? { kind: 'unknown', why: remote.reason } : { kind: 'none', why: remote.reason };
	}

	const url = remote.url ?? remote.releaseUrl;
	if (!remote.commit && !remote.version) {
		return { kind: 'unknown', why: 'the published build carries nothing to compare against' };
	}

	if (remote.commit && local.commit) {
		if (sameCommit(remote.commit, local.commit)) {
			return { kind: 'none', why: 'this window is the published build' };
		}
		if (opts?.dismissedCommit && sameCommit(opts.dismissedCommit, remote.commit)) {
			return { kind: 'none', why: 'this build was already dismissed' };
		}
		if (!url) {
			return { kind: 'unknown', why: 'a newer build exists but no download was published for this platform' };
		}
		return { kind: 'available', url, commit: remote.commit, label: labelFor(remote) };
	}

	// No commit on one side (an older publish, or a source build): fall back to
	// the version, which only moves when vscode's does.
	if (!remote.version || !local.version) {
		return { kind: 'unknown', why: 'neither side has a comparable version' };
	}
	if (!versionIsParsable(remote.version) || !versionIsParsable(local.version)) {
		return { kind: 'unknown', why: `the published version “${remote.version}” is not something to compare` };
	}
	if (!versionIsNewer(remote.version, local.version)) {
		return { kind: 'none', why: `version ${remote.version} is not newer than ${local.version}` };
	}
	if (!url) {
		return { kind: 'unknown', why: 'a newer build exists but no download was published for this platform' };
	}
	if (opts?.dismissedCommit && remote.commit && sameCommit(opts.dismissedCommit, remote.commit)) {
		return { kind: 'none', why: 'this build was already dismissed' };
	}
	return { kind: 'available', url, commit: remote.commit, label: labelFor(remote) };
}

/** What the notification says the build is: a version and a short sha, not a wall of text. */
export function labelFor(remote: IDEBuildInfo): string {
	const bits: string[] = [];
	if (remote.version) {
		bits.push(`v${remote.version.replace(/^v/, '')}`);
	}
	if (remote.commit) {
		bits.push(remote.commit.slice(0, 7));
	}
	if (remote.publishedAt) {
		const when = Date.parse(remote.publishedAt);
		if (!isNaN(when)) {
			bits.push(new Date(when).toISOString().slice(0, 16).replace('T', ' '));
		}
	}
	return bits.join(' · ') || 'a newer build';
}

/** The platform tag the daemon's release assets are named with. */
export function platformTag(platform: string, arch: string): string {
	const os = platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'win32' : 'linux';
	const cpu = arch === 'arm64' ? 'arm64' : arch === 'arm' ? 'arm64' : 'x64';
	return `${os}-${cpu}`;
}
