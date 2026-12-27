/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The one branch that decides whether a person is told their shell is local. Run:
//   node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
//     --test $(find test/pidux/unit -name '*.test.ts' | sort)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { terminalNeedsLocalWarning, isMachineLocalShell } from '../../../src/vs/workbench/contrib/pidux/browser/terminalHonesty.js';

test('a pidux window warns, a local one does not', () => {
	const cases: Array<{ schemes: string[]; want: boolean; because: string }> = [
		{ schemes: ['pidux'], want: true, because: 'the whole window is remote' },
		{ schemes: ['file', 'pidux'], want: true, because: 'a mixed window is the one where nobody knows which side they are on' },
		{ schemes: ['file'], want: false, because: 'nothing is remote, so there is nothing to be surprised about' },
		{ schemes: [], want: false, because: 'no folder at all' },
		{ schemes: ['pidux-ish'], want: false, because: 'a scheme that merely starts the same way is not ours' },
	];
	for (const c of cases) {
		assert.equal(terminalNeedsLocalWarning(c.schemes), c.want, c.because);
	}
});

test('the notice is only for a shell this machine started', () => {
	const cases: Array<{ launch: { executable?: string }; want: boolean; because: string }> = [
		{ launch: { executable: '/bin/bash' }, want: true, because: 'a program was run here, which is the thing that can mislead' },
		{ launch: {}, want: false, because: 'a pty-backed terminal has no executable, which is the shape the pidux remote shell has, and calling that local would be a lie about the one shell that really is the daemon' },
		{ launch: { executable: '' }, want: false, because: 'an empty program is not a program; treating "" as local would warn about nothing' },
		{ launch: { executable: 'ws://10.0.0.5:8790' }, want: true, because: 'the predicate reads what the launch config says, not what it means — only a shell the machine execs gets here' },
	];
	for (const c of cases) {
		assert.equal(isMachineLocalShell(c.launch), c.want, c.because);
	}
});

test('a shell restored after a window reload is machine-local', () => {
	// Window restore rebuilds a shell from `{ attachPersistentProcess }` alone — no executable —
	// so the old rule ("warn iff an executable was named") classified it as remote and the notice
	// never fired. That is the worst case for the notice to miss: a reloaded window shows a prompt
	// that looks exactly like the one the person was using, on whichever box the daemon runs on.
	assert.strictEqual(isMachineLocalShell({ attachPersistentProcess: { id: 4, pid: 900 } }), true);
});

test('a shell that names an executable and also reattaches is still one local shell', () => {
	// Both reasons point the same way, and the caller spends its one notice per window on a
	// boolean — so the two reasons must not be able to multiply into two warnings.
	assert.strictEqual(isMachineLocalShell({ executable: '/bin/bash', attachPersistentProcess: {} }), true);
});

test('a pty-backed shell with neither field is the daemon box, not a local lie', () => {
	// pidux's own remote terminal: no executable was ever named and nothing is reattached to it,
	// and it is the one shell in the window that genuinely is the daemon's machine.
	assert.strictEqual(isMachineLocalShell({}), false);
});

test('an empty executable is not a named shell', () => {
	// Only pty-backed terminals look like this; an empty string must not read as "local".
	assert.strictEqual(isMachineLocalShell({ executable: '' }), false);
});
