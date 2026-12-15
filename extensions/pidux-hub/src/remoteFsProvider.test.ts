/**
 * Tests for remoteFsProvider — URI translation round-trips, REST helpers, ConflictError, PermissionError.
 * Run: node --experimental-strip-types --test pidux-ide/extensions/pidux-hub/src/remoteFsProvider.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  parsePiduxUri,
  buildPiduxUri,
  ConflictError,
  PermissionError,
} from "./remoteFsProvider.ts";

// --- URI translation round-trip table (>=12 cases) ---

describe("URI translation round-trip", () => {
  const cases: Array<[string, string, string, string]> = [
    // [uri_string, expected_serverId, expected_root, expected_relpath]
    // root/relpath are the *decoded* path that gets sent to the API.
    ["pidux://srv1/src/a.ts", "srv1", "src/a.ts", "src/a.ts"],
    ["pidux://srv1/", "srv1", "", ""],
    ["pidux://srv1//", "srv1", "", ""],  // trailing slash normalized
    ["pidux://srv1/a/b/c.txt", "srv1", "a/b/c.txt", "a/b/c.txt"],
    // spaces — %20 decodes to space
    ["pidux://srv1/my%20dir/file.ts", "srv1", "my dir/file.ts", "my dir/file.ts"],
    // unicode (raw utf8 in the URI)
    ["pidux://srv1/\u00e9\u00e8/caf\u00e9.ts", "srv1", "\u00e9\u00e8/caf\u00e9.ts", "\u00e9\u00e8/caf\u00e9.ts"],
    // %2F in a URI is semantically equivalent to "/" (RFC 3986)
    ["pidux://srv1/a%2Fb/c", "srv1", "a/b/c", "a/b/c"],
    // .. (passed through; server rejects, client does not sanitize)
    ["pidux://srv1/../etc/passwd", "srv1", "../etc/passwd", "../etc/passwd"],
    // dot segments (passed through)
    ["pidux://srv1/./a/./b", "srv1", "./a/./b", "./a/./b"],
    // trailing slash
    ["pidux://srv1/dir/", "srv1", "dir/", "dir/"],
    // leading double-slash preserved (empty first segment = absolute-like)
    ["pidux://srv1//a", "srv1", "/a", "/a"],
    // double-slash in the middle
    ["pidux://srv1/a//b", "srv1", "a//b", "a//b"],
    // windows separator (passed through raw — not silently converted)
    ["pidux://srv1/a\\b\\c.ts", "srv1", "a\\b\\c.ts", "a\\b\\c.ts"],
    // query string — stripped
    ["pidux://srv1/file.ts?foo=bar", "srv1", "file.ts", "file.ts"],
    // fragment — stripped
    ["pidux://srv1/file.ts#section", "srv1", "file.ts", "file.ts"],
  ];

  for (const [uri, serverId, root, relpath] of cases) {
    it(`parse(${JSON.stringify(uri)})`, () => {
      const parsed = parsePiduxUri(uri);
      assert.equal(parsed.serverId, serverId);
      assert.equal(parsed.root, root);
      assert.equal(parsed.relpath, relpath);
    });
  }

  it("buildPiduxUri round-trips parse for all non-query/fragment cases", () => {
    for (const [uri, serverId, root] of cases) {
      if (uri.includes("?") || uri.includes("#")) continue;
      // skip cases where %2F normalizes (semantically equivalent to /)
      if (uri.includes("%2F")) continue;
      // skip the normalized double-slash (pidux://srv1// ≡ pidux://srv1/)
      if (uri === "pidux://srv1//") continue;
      const built = buildPiduxUri(serverId, root);
      assert.equal(built, uri, `round-trip failed for ${uri}`);
    }
  });

  it("fuzz: generated paths survive round-trip", () => {
    const segments = [
      "a", "b", "file.ts", "foo bar", "\u00fc", "\u00e9", "a_b",
      "a-b", "a.b", "123", "\u4e16\u754c", "hello world",
    ];
    for (let i = 0; i < 200; i++) {
      const parts: string[] = [];
      const n = (i % 4) + 1;
      for (let j = 0; j < n; j++) {
        parts.push(segments[(i * 7 + j * 13) % segments.length]);
      }
      const root = parts.join("/");
      const uri = buildPiduxUri("srv1", root);
      const parsed = parsePiduxUri(uri);
      assert.equal(parsed.serverId, "srv1");
      assert.equal(parsed.root, root, `round-trip failed: ${uri} → ${JSON.stringify(parsed)}`);
    }
  });

  it("parsePiduxUri rejects non-pidux scheme", () => {
    assert.throws(() => parsePiduxUri("http://x/y"), /pidux/);
  });
});

describe("rename", () => {
  const calls: any[] = [];
  const fetch = async (url: string, opts: any) => {
    calls.push({ url, opts });
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" } as any;
  };

  it("refuses to move a file it cannot conflict-check", async () => {
    const { rename } = await import("./remoteFsProvider.ts");
    await assert.rejects(
      () => rename(fetch as any, "http://h", "t", "/r", "a.ts", "b.ts"),
      /without its sha256/,
    );
    await assert.rejects(
      () => rename(fetch as any, "http://h", "t", "/r", "a.ts", "b.ts", ""),
      /without its sha256/,
    );
    assert.equal(calls.length, 0, "the request must not go out at all");
  });

  it("sends no sha256 field for a directory (rather than an empty one)", async () => {
    const { rename } = await import("./remoteFsProvider.ts");
    await rename(fetch as any, "http://h", "t", "/r", "src", "src2", undefined, true);
    const body = JSON.parse(calls.at(-1)!.opts.body);
    assert.equal("sha256" in body, false, `empty sha would mean "skip the CAS": ${calls.at(-1)!.opts.body}`);
  });

  it("passes the source hash through for a file", async () => {
    const { rename } = await import("./remoteFsProvider.ts");
    await rename(fetch as any, "http://h", "t", "/r", "a.ts", "b.ts", "abc");
    assert.equal(JSON.parse(calls.at(-1)!.opts.body).sha256, "abc");
  });
});

// --- ConflictError / PermissionError ---

describe("ConflictError", () => {
  it("carries server sha256 and mtime from 409 response", () => {
    const err = new ConflictError("abc123", "2024-01-01T00:00:00Z");
    assert.equal(err.serverSha256, "abc123");
    assert.equal(err.serverMtime, "2024-01-01T00:00:00Z");
    assert.equal(err.name, "ConflictError");
    assert.ok(err instanceof Error);
  });
});

describe("PermissionError", () => {
  it("carries HTTP status", () => {
    const err = new PermissionError("root denied", 403);
    assert.equal(err.status, 403);
    assert.equal(err.name, "PermissionError");
  });
});

// --- REST helpers (mocked fetch) ---

describe("fs REST helpers", () => {
  function mockFetch(responses: Record<string, { status: number; body: unknown }>) {
    return async (url: string, _opts?: any) => {
      const key = Object.keys(responses).find((k) => url.includes(k));
      if (!key) throw new Error(`unmocked url: ${url}`);
      const r = responses[key];
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        json: async () => r.body,
        text: async () => JSON.stringify(r.body),
      };
    };
  }

  it("readFile returns FileBody on 200", async () => {
    const { readFile } = await import("./remoteFsProvider.ts");
    const fetch = mockFetch({
      "/api/fs/read": {
        status: 200,
        body: { path: "a.ts", text: "hello", sha256: "abc", mtime: "2024-01-01T00:00:00Z" },
      },
    });
    const body = await readFile(fetch as any, "http://x", "tok", "/root", "a.ts");
    assert.equal(body.text, "hello");
    assert.equal(body.sha256, "abc");
  });

  it("writeFile throws ConflictError on 409", async () => {
    const { writeFile } = await import("./remoteFsProvider.ts");
    const fetch = mockFetch({
      "/api/fs/write": {
        status: 409,
        body: { error: "conflict", sha256: "new_hash", mtime: "2024-06-01T12:00:00Z" },
      },
    });
    await assert.rejects(
      () => writeFile(fetch as any, "http://x", "tok", { root: "/r", path: "a.ts", text: "x" }),
      (e: any) => {
        assert.ok(e instanceof ConflictError);
        assert.equal(e.serverSha256, "new_hash");
        return true;
      },
    );
  });

  it("stat throws PermissionError on 403", async () => {
    const { stat } = await import("./remoteFsProvider.ts");
    const fetch = mockFetch({
      "/api/fs/stat": { status: 403, body: { error: "root not allowed" } },
    });
    await assert.rejects(
      () => stat(fetch as any, "http://x", "tok", "/root", "a.ts"),
      (e: any) => {
        assert.ok(e instanceof PermissionError);
        assert.equal(e.status, 403);
        return true;
      },
    );
  });

  it("readdir returns entries array", async () => {
    const { readdir } = await import("./remoteFsProvider.ts");
    const fetch = mockFetch({
      "/api/fs/readdir": {
        status: 200,
        body: { entries: [{ path: "a", name: "a", type: "file", size: 1, mtime: "x" }] },
      },
    });
    const entries = await readdir(fetch as any, "http://x", "tok", "/root", ".");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, "a");
  });

  it("find returns paths", async () => {
    const { find } = await import("./remoteFsProvider.ts");
    const fetch = mockFetch({
      "/api/fs/find": { status: 200, body: { paths: ["a.ts", "b.ts"] } },
    });
    const paths = await find(fetch as any, "http://x", "tok", "/root", "*.ts");
    assert.deepEqual(paths, ["a.ts", "b.ts"]);
  });

  it("search returns hits", async () => {
    const { search } = await import("./remoteFsProvider.ts");
    const fetch = mockFetch({
      "/api/fs/search": {
        status: 200,
        body: { result: [{ path: "a.ts", line: 1, column: 0, text: "foo" }], limitReached: false },
      },
    });
    const res = await search(fetch as any, "http://x", "tok", "/root", "foo");
    assert.equal(res.result.length, 1);
    assert.equal(res.result[0].path, "a.ts");
  });
});
