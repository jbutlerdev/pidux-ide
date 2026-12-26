/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// Registers the ".js" → ".ts" resolver for `node --test` runs of the pidux
// sources. Use it as:
//
//   node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
//        --test 'src/vs/workbench/contrib/pidux/**/*.test.ts'
//
// See tsJsResolver.mjs for why the mapping is needed.
import { register } from 'node:module';

register('./tsJsResolver.mjs', import.meta.url);
