/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
// What Find in Files and Quick Open ask the daemon for, and what they show from
// the answer. Run:
//   node --experimental-strip-types --test extensions/pidux-hub/src/remoteSearchCore.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  anchorIncludes, findGlobFor, findListingLooksFull, folderRelative, fuzzyFilterPaths, limitHitFor, matchGlobs, matchRangeFor, previewRangeFor, findParams, rgPatternFor, searchParams,
} from './remoteSearchCore.js';

type Query = Parameters<typeof rgPatternFor>[0];

test('a case-sensitive plain search stays a plain search', () => {
  // The daemon passes --fixed-strings when regex is not "true". Sending an
  // escaped pattern in that mode would search for the backslashes.
  const cases: [Query, string][] = [
    [{ pattern: 'a.b', isCaseSensitive: true }, 'a.b'],
    [{ pattern: 'a.b*c+d', isCaseSensitive: true }, 'a.b*c+d'],
    [{ pattern: 'console.log("hi")', isCaseSensitive: true }, 'console.log("hi")'],
  ];
  for (const [query, want] of cases) {
    assert.deepEqual(rgPatternFor(query), { query: want, regex: 'false' }, `pattern ${query.pattern}`);
  }
});

test('the default search is the one the Search view shows: Aa off', () => {
  // Omitted means case-INsensitive (the view's toggle is off), which needs rg's
  // regex mode — so the literal has to be escaped on the way in, and "a.b" must
  // still not match "axb".
  assert.deepEqual(rgPatternFor({ pattern: 'a.b' }), { query: '(?i:a\\.b)', regex: 'true' });
});

test('the flags vscode offers are built into the pattern the daemon can honour', () => {
  // The daemon's search route has no -i and no -w, but rg's regex engine does:
  // (?i:…) and \b(…)\b. Going through regex mode means the literal has to be
  // escaped first, or "a.b" also matches "axb".
  const cases: [Query, string][] = [
    [{ pattern: 'a.b', isCaseSensitive: false }, '(?i:a\\.b)'],
    [{ pattern: 'foo', isWordMatch: true, isCaseSensitive: true }, '\\b(?:foo)\\b'],
    [{ pattern: 'a.b', isCaseSensitive: false, isWordMatch: true }, '(?i:\\b(?:a\\.b)\\b)'],
    [{ pattern: 'a+', isRegExp: true, isCaseSensitive: true }, 'a+'],
    [{ pattern: 'a+', isRegExp: true }, '(?i:a+)'],
    [{ pattern: 'a+', isRegExp: true, isWordMatch: true, isCaseSensitive: true }, '\\b(?:a+)\\b'],
  ];
  for (const [query, want] of cases) {
    assert.deepEqual(rgPatternFor(query), { query: want, regex: 'true' }, JSON.stringify(query));
  }
});

test('an empty pattern searches for nothing rather than for everything', () => {
  // rg would match every line of every file; the Search view would look broken.
  assert.deepEqual(rgPatternFor({ pattern: '' }), { query: '', regex: 'false' });
  assert.deepEqual(searchParams({ pattern: '' }, { root: '/repo', maxResults: 50 }), {});
});

test('the search params name the root, the cap and the includes', () => {
  assert.deepEqual(
    searchParams({ pattern: 'TODO', isCaseSensitive: true }, { root: '/srv/repo', maxResults: 25 }),
    { root: '/srv/repo', query: 'TODO', regex: 'false', max: '25' },
  );
  // rg takes one --glob per pattern; the daemon has a single include, so more
  // than one becomes one alternation.
  assert.equal(
    searchParams({ pattern: 'x' }, { root: '/r', includes: ['src/**/*.ts'] }).include,
    'src/**/*.ts',
  );
  assert.equal(
    searchParams({ pattern: 'x' }, { root: '/r', includes: ['a/*.ts', 'b/*.md'] }).include,
    '{a/*.ts,b/*.md}',
  );
});

test('a huge maxResults does not become a huge rg cap', () => {
  // rg's --max-count is PER FILE, so the provider still has to truncate; the
  // number sent only bounds the work rg does per file.
  const params = searchParams({ pattern: 'x' }, { root: '/r', maxResults: 100000 });
  assert.equal(Number(params.max) <= 500, true, `max ${params.max} must stay bounded`);
});

// A hit as the daemon reports it: rg counts lines and columns from 1, and the
// provider's job is to hand vscode the 0-based numbers its model adds one to.
const hit = (over: Partial<{ path: string; line: number; column: number; text: string }>) => ({
  path: 'src/a.ts', line: 7, column: 4, text: '    hello world', ...over,
});

/**
 * What `searchTreeModel/match.ts` does to a reported match, and the only oracle
 * that makes "the highlight is in the right place" a fact rather than a hope:
 * the document range is built with +1 on all four numbers and the preview line is
 * read out of the array with the raw index. Written here deliberately — if that
 * file changes, this test is where the disagreement surfaces.
 */
const asVscodeSeesIt = (r: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) => ({
  document: [r.startLineNumber + 1, r.startColumn + 1, r.endLineNumber + 1, r.endColumn + 1],
  previewLineIndex: 0,
});

test('a hit on line 7 column 4 is a selection on line 7 column 4', () => {
  // rg said line 7, the words start at index 4 of the preview text. After vscode
  // adds its one, that must read "Ln 7, Col 5" — not line 8.
  const r = matchRangeFor(hit({}), { pattern: 'hello' });
  assert.deepEqual(asVscodeSeesIt(r).document, [7, 5, 7, 10],
    'the document range the Search view selects and reveals');
  assert.deepEqual(r, { startLineNumber: 6, startColumn: 4, endLineNumber: 6, endColumn: 9 });
  assert.equal(hit({}).text.slice(r.startColumn, r.endColumn), 'hello', 'the range selects the words themselves');
});

test('the highlight starts where the words are, not where rg says', () => {
  // The daemon converts rg's byte column, but locating the words in the line text
  // we were given is both cheaper to trust and right for a case-insensitive or
  // regex search.
  assert.deepEqual(matchRangeFor(hit({}), { pattern: 'HELLO', isCaseSensitive: false }),
    { startLineNumber: 6, startColumn: 4, endLineNumber: 6, endColumn: 9 });
  assert.deepEqual(matchRangeFor(hit({}), { pattern: 'h.llo', isRegExp: true }),
    { startLineNumber: 6, startColumn: 4, endLineNumber: 6, endColumn: 9 });
});

test('a match is located in code units, not bytes', () => {
  // "wörld" is one byte longer in UTF-8 than in UTF-16; a highlight off by that
  // much lands on the wrong characters.
  const nonAscii = hit({ text: 'héllo wörld', column: 6, line: 2 });
  const r = matchRangeFor(nonAscii, { pattern: 'wörld' });
  assert.deepEqual(r, { startLineNumber: 1, startColumn: 6, endLineNumber: 1, endColumn: 11 });
  assert.equal(nonAscii.text.slice(r.startColumn, r.endColumn), 'wörld');
});

test('a highlight survives a line that does not contain the words', () => {
  // An older daemon, or a line trimmed for preview: fall back to the reported
  // column instead of producing an inverted or out-of-bounds range.
  const gone = hit({ text: 'xyz', column: 40 });
  const r = matchRangeFor(gone, { pattern: 'hello' });
  assert.equal(r.startLineNumber, 6);
  assert.equal(r.startColumn, 3, 'the daemon column, converted and clamped into the line');
  assert.equal(r.endColumn, 3, 'nothing to highlight, so a zero-width range at the clamped column');

  const atZero = hit({ column: -3, text: 'xyz' });
  assert.equal(matchRangeFor(atZero, { pattern: 'hello' }).startColumn, 0, 'never negative: Monaco rejects that');
});

test('a bad pattern cannot take the Search view down', () => {
  // vscode hands us whatever the user typed; a regex that throws must fall back
  // to the column, not reject the whole result.
  const r = matchRangeFor(hit({}), { pattern: 'a[', isRegExp: true });
  assert.equal(r.startLineNumber, 6);
  assert.equal(r.startColumn, 3, 'falls back to the reported column, converted');
});

test('the anchor a folder search gets is a literal path, not a glob', () => {
  // The workspace path is joined onto the user's patterns and handed to rg as
  // --glob, where [ { and , are syntax. Escaped: a folder called a[1] searches
  // itself instead of matching nothing.
  assert.deepEqual(anchorIncludes('a[1]', undefined), ['a\\[1\\]/**/*']);
  assert.deepEqual(anchorIncludes('src', ['*.ts', '*.js']), ['src/*.ts', 'src/*.js']);
  assert.deepEqual(anchorIncludes('.', undefined), ['**/*'], 'the root itself needs no prefix');
  // Several patterns are brace-joined by searchParams, so a comma in the path
  // would otherwise invent a second pattern out of one folder name.
  assert.deepEqual(anchorIncludes('a,b', ['x']), ['a\\,b/x']);
});

test('the user\'s excludes are read against the folder, not the root', () => {
  // The daemon answers in root-relative paths; "files to exclude" is written
  // relative to the folder being searched. Comparing them without converting
  // makes folder `sub` + exclude `sub/**` drop every hit — an empty Search view
  // for files that are right there.
  assert.equal(folderRelative('sub/src/a.ts', 'sub'), 'src/a.ts');
  assert.equal(folderRelative('other/a.ts', 'sub'), 'other/a.ts', 'outside the folder is left alone');
  assert.equal(folderRelative('src/a.ts', '.'), 'src/a.ts', 'a root search needs no conversion');
  assert.equal(matchGlobs(folderRelative('sub/out/x.js', 'sub'), ['out/**']), true,
    'and now the exclude the user typed actually fires');
});

test('the pre-filter is a superset of the fuzzy match, never a substring', () => {
  // Quick Open is fuzzy: `myctrl` must find `myController.ts`, so rg cannot be
  // asked for `*myctrl*` — that answers "no such file" to the commonest way of
  // typing it. What rg CAN express is the characters in order, which is every
  // path our own matcher could accept.
  assert.equal(findGlobFor('myctrl'), '**/*[mM]*[yY]*[cC]*[tT]*[rR]*[lL]*',
    'case-folded classes: the only c in myController.ts is a capital');
  assert.equal(findGlobFor('readme'), '**/*[rR]*[eE]*[aA]*[dD]*[mM]*[eE]*');
  assert.equal(findGlobFor('x.y'), '**/*[xX]*.*[yY]*', 'a dot is a literal, not a wildcard');
  assert.equal(findGlobFor('src/**/*.ts'), 'src/**/*.ts', 'real glob syntax goes through as typed');
  assert.equal(findGlobFor('a[1]'), 'a[1]', 'typed glob syntax is the glob the user asked for, not a guess');
  assert.equal(findGlobFor('my ctrl'), '', 'several words may match across directories: list and match here');
  assert.equal(findGlobFor('src/my'), '', 'a path-ish query spans components, which * cannot cross');
  assert.equal(findGlobFor('ünïcode'), '', 'a word rg would read as glob syntax is not a pre-filter');
  assert.equal(findGlobFor(''), '');
  assert.equal(findListingLooksFull(['a', 'b'], 2), true, 'a full listing is the only signal of a drop');
  assert.equal(findListingLooksFull(['a'], 2), false);
});
test('limitHit says what was dropped, whichever way we learned it', () => {
  const many = (n: number) => ({ result: Array.from({ length: n }, () => hit({})), limitReached: false });
  assert.equal(limitHitFor(many(3), 10), false, 'all of them shown');
  assert.equal(limitHitFor(many(3), 2), true, 'we dropped one ourselves');
  assert.equal(limitHitFor({ result: [], limitReached: true }, 500), true, 'the daemon stopped early');
});

test('the file listing asks rg for names, and only filters itself when it must', () => {
  // rg's --glob must match the WHOLE path, so a typed word is not a glob: send
  // no glob and fuzzy-filter here, or Quick Open finds nothing for "myctrl".
  assert.deepEqual(findParams({ root: '/r', query: '', maxResults: 30 }),
    { root: '/r', max: '5000' }, 'no glob: the listing is fetched and matched here');
  assert.deepEqual(findParams({ root: '/r', query: 'src/**/*.ts' }),
    { root: '/r', query: 'src/**/*.ts', max: '5000' });
  assert.equal(findParams({ root: '/r', query: '', maxResults: 20 }).max, '5000',
    'over-fetch: the cap the user asked for applies AFTER the fuzzy filter');
});

test('Quick Open finds a file typed out of order and in the wrong case', () => {
  const paths = ['src/zzz.ts', 'src/myController.ts', 'README.md', 'test/my.ctl.spec.ts'];
  assert.deepEqual(fuzzyFilterPaths(paths, 'myctrl', 10), ['src/myController.ts']);
  assert.deepEqual(fuzzyFilterPaths(paths, 'readme', 10), ['README.md']);
  assert.deepEqual(fuzzyFilterPaths(paths, '', 2), ['README.md', 'src/myController.ts'],
    'an empty query is the listing, truncated and in name order');
});

test('the closest name sorts first', () => {
  // vscode re-ranks too, but showing 20 candidates means the order the daemon
  // returns them in is what a user sees while typing.
  const ranked = fuzzyFilterPaths(['a/b/repo-ish/deep.ts', 'src/repo.ts', 'x/repo/x.ts'], 'repo', 10);
  assert.equal(ranked[0], 'src/repo.ts', 'the file named after the query wins');
});

test('excludes drop the paths a user excluded', () => {
  assert.equal(matchGlobs('a/node_modules/b.js', ['**/node_modules/**']), true);
  assert.equal(matchGlobs('a/b.js', ['**/node_modules/**']), false);
  // A glob without a separator is a basename pattern in vscode's Search view.
  assert.equal(matchGlobs('x/y/y.min.js', ['*.min.js']), true);
  assert.equal(matchGlobs('x/y.min.js', ['*.min.js']), true);
  assert.equal(matchGlobs('x/y.test.ts', ['**/*.test.ts']), true);
  assert.equal(matchGlobs('x/test.ts', ['**/*.test.ts']), false, '"test.ts" is not "*.test.ts"');
  assert.equal(matchGlobs('anything', []), false, 'no excludes means nothing is excluded');
  assert.equal(matchGlobs('anything', ['**/([unclosed/**']), false, 'a broken glob must not throw');
});

test('both ranges count from zero, and the preview covers one line', () => {
  // The convention that cost two debugging rounds: vscode's model adds one to the
  // document range and indexes the preview array with the raw line number
  // (searchTreeModel/match.ts). Written in the 1-based API convention, the source
  // range selects the line BELOW the hit and the preview range asks for a line the
  // preview does not have — which is not a missing highlight but a search that
  // dies with "Cannot read properties of undefined (reading substring)".
  const q = { pattern: 'hello' };
  assert.deepEqual(matchRangeFor(hit({}), q), {
    startLineNumber: 6, startColumn: 4, endLineNumber: 6, endColumn: 9,
  });
  assert.deepEqual(previewRangeFor(hit({}), q), {
    startLineNumber: 0, startColumn: 4, endLineNumber: 0, endColumn: 9,
  });
  // A match on a later line still previews from index 0: previewText is that one line.
  assert.equal(previewRangeFor(hit({ line: 200, text: 'say hello now', column: 4 }), { pattern: 'hello' }).startLineNumber, 0);
});