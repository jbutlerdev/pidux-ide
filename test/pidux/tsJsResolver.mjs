/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Node test shim. Everything under src/ imports with ESM ".js" specifiers —
// that is the workbench convention, and the compiler rejects ".ts" — but the
// files on disk are ".ts" and `node --experimental-strip-types --test` has no
// idea a ".js" name may only exist as TypeScript. vscode's own dev loader makes
// this mapping; this is the small version of it, so the exact same sources run
// under the workbench build AND under a plain `node --test` invocation with no
// build step.
//
// Test-only: nothing the app ships imports this file.
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
	if (
		(specifier.startsWith('./') || specifier.startsWith('../'))
		&& specifier.endsWith('.js')
		&& typeof context.parentURL === 'string'
		&& context.parentURL.endsWith('.ts')
	) {
		const asTs = new URL(specifier, context.parentURL);
		const candidate = fileURLToPath(asTs).replace(/\.js$/, '.ts');
		if (existsSync(candidate)) {
			// Hand the .ts URL back to node's own resolver so it still gets to
			// decide the format and apply type stripping.
			return nextResolve(pathToFileURL(candidate).href, context);
		}
	}
	return nextResolve(specifier, context);
}
