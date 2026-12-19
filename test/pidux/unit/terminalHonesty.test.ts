/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// The one branch that decides whether a person is told their shell is local. Run:
//   node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
//     --test $(find test/pidux/unit -name '*.test.ts' | sort)
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { terminalNeedsLocalWarning } from '../../../src/vs/workbench/contrib/pidux/browser/terminalHonesty.js';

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
