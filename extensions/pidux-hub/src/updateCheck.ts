/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * The IDE's update check, transport side.
 *
 * The extension host asks rather than the workbench because this is the only
 * process that holds both the daemon's token and the machine's real platform: a
 * daemon sitting on a server has no idea what OS the person reading the notice
 * is running, and the published assets are named by it. Guessing the platform
 * from the daemon would offer a Linux beta tester a macOS tarball — or, worse,
 * nothing at all, which reads as "you are up to date".
 */

export interface IDEUpdateBody {
	readonly commit?: string;
	readonly version?: string;
	readonly platform?: string;
	readonly publishedAt?: string;
	readonly url?: string;
	readonly releaseUrl?: string;
	readonly reason?: string;
	readonly checkError?: string;
}

/** The tag the release assets carry: `linux-x64`, `darwin-arm64`, … */
export function platformTag(platform: string, arch: string): string {
	const os = platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'win32' : 'linux';
	const cpu = arch === 'arm64' ? 'arm64' : 'x64';
	return `${os}-${cpu}`;
}

export function ideUpdateRequest(platform: string, arch: string): {
	method: 'GET'; path: string; query: Record<string, string>;
} {
	return { method: 'GET', path: '/api/update/ide', query: { platform: platformTag(platform, arch) } };
}

/**
 * The daemon's answer, or a reason we could not ask.
 *
 * `status 0` is what performFor returns for a refused *and* a timed-out request;
 * flattening both into `checkError` is what keeps the panel from reading "no
 * answer" as "no update exists", which is the difference between a quiet start
 * and a user who never learns a fix shipped.
 */
export function updateBody(status: number, body: unknown): IDEUpdateBody {
	if (status < 200 || status >= 300) {
		const detail = typeof body === 'object' && body !== null
			? String((body as { error?: unknown }).error ?? (body as { message?: unknown }).message ?? status)
			: String(body ?? status);
		return { checkError: `the daemon refused the update check (${detail})` };
	}
	if (typeof body !== 'object' || body === null) {
		return { checkError: `the daemon answered the update check with ${typeof body}` };
	}
	const b = body as Record<string, unknown>;
	// Empty means absent: the daemon omits a field by leaving it out, and a
	// transport that hands through "" makes every reader invent its own truthiness.
	const text = (k: string): string | undefined =>
		(typeof b[k] === 'string' && b[k] !== '' ? (b[k] as string) : undefined);
	return {
		commit: text('commit'),
		version: text('version'),
		platform: text('platform'),
		publishedAt: text('publishedAt'),
		url: text('url'),
		releaseUrl: text('releaseUrl'),
		reason: text('reason'),
		checkError: text('checkError'),
	};
}
