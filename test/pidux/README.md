# pidux tests that cannot live in `src/`

The `src/vs/workbench/contrib/pidux/**` logic (reducer, hunk selection, presence
TTL, follow-scroll, request builders) is covered by `unit/*.test.ts`, which run
under plain `node --test` with no build step:

```
node --experimental-strip-types --import ./test/pidux/registerTsHooks.mjs \
     --test 'test/pidux/unit/*.test.ts'
```

They live here rather than next to the sources they test for one reason:
`node:test` is not available to the workbench, and the build's own file globbing
over `src/**/*.ts` does not honour `tsconfig.json`'s `exclude` closely enough —
with these files in `src/`, `npm run compile-client` dies inside the transpiler
(`Expected fileName to be present in command line`) because the program and the
build disagree about which files are roots. Sources stay pure vscode-layer code;
these tests import them by relative path.

`package.json` says `"type": "module"` because `test/package.json` (upstream)
declares the whole `test/` tree CommonJS, and these are ESM.

`registerTsHooks.mjs` / `tsJsResolver.mjs`: sources under `src/` import with
`.js` specifiers, which is what the compiler demands and what the workbench
loader understands, but plain node has no idea a `.js` name may only exist as
TypeScript. The hook maps it back, so the same files run under both.
