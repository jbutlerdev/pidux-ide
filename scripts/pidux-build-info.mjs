#!/usr/bin/env node
// The build identity that rides next to the tarball.
//
// The daemon's GET /api/update/ide reads this asset to answer "is there a newer
// pidux-ide?". The fork's product version only moves when vscode's does, so a
// compare on the version alone would tell every beta tester they were up to date
// forever — the release would exist and the notice would never fire. The commit
// is the only field that distinguishes two builds of the same version.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const outDir = process.argv[2];
if (!outDir) {
	console.error('usage: pidux-build-info.mjs <out-dir> [platform] [product-json-to-stamp]');
	process.exit(1);
}
// The version the running app reports is package.json's, not product.json's:
// the build stamps package.json's version into the bundle, and that is what
// IProductService.version returns to the notice.
const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
if (!pkg.version) {
	// A build-info without a version is a shrug the client cannot use; better to
	// fail the publish loudly than to ship an asset that silently never matches.
	console.error('package.json has no "version" - refusing to publish a build-info nobody can compare');
	process.exit(1);
}
const commit = process.env.GITHUB_SHA || process.env.PIDUX_BUILD_COMMIT || '';
if (!commit) {
	console.error('no commit (GITHUB_SHA / PIDUX_BUILD_COMMIT) - the notice could never tell two builds apart');
	process.exit(1);
}
const info = {
	commit,
	version: pkg.version,
	platform: process.argv[3] || 'linux-x64',
	publishedAt: new Date().toISOString(),
};
const file = resolve(outDir, 'build-info.json');
writeFileSync(file, JSON.stringify(info) + '\n');
console.log(`wrote ${file}: ${JSON.stringify(info)}`);

// The second half of the same fact, written where the *running app* can read it.
//
// Upstream's product.json carries neither `commit` nor `version`, so a packaged app
// reports an identity of `{}`: the notice compares nothing against nothing and stays
// silent in the one build a beta tester actually runs — measured on the laptop, while
// every test that ran from sources was green (a dev build gets its version from
// package.json). Stamping from these values is what makes "the app" and "the release
// next to it" tell the same story, which the publish step then asserts.
const productPath = process.argv[4];
if (productPath) {
	const target = resolve(productPath);
	const product = JSON.parse(readFileSync(target, 'utf8'));
	writeFileSync(target, JSON.stringify({ ...product, commit: info.commit, version: info.version }, null, 4) + '\n');
	console.log(`stamped ${target}: commit=${info.commit} version=${info.version}`);
}
