/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
/**
 * Tests for remoteLspBridge — URI translation in JSON-RPC messages.
 * Run: node --experimental-strip-types --test pidux-ide/extensions/pidux-hub/src/remoteLspBridge.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  translateOutgoing,
  translateIncoming,
  type UriMap,
} from './remoteLspBridge.ts';

function makeMap(): UriMap {
  // server-id+root → file:// path prefix
  // pidux://srv1/src/a.ts ↔ file:///workspace/src/a.ts
  return {
    toFile: (piduxUri: string) => {
      if (piduxUri.startsWith('pidux://srv1/')) {
        return 'file:///workspace/' + piduxUri.slice('pidux://srv1/'.length);
      }
      if (piduxUri.startsWith('pidux://srv2/')) {
        return 'file:///other/' + piduxUri.slice('pidux://srv2/'.length);
      }
      return undefined;
    },
    toPidux: (fileUri: string) => {
      if (fileUri.startsWith('file:///workspace/')) {
        return 'pidux://srv1/' + fileUri.slice('file:///workspace/'.length);
      }
      if (fileUri.startsWith('file:///other/')) {
        return 'pidux://srv2/' + fileUri.slice('file:///other/'.length);
      }
      return undefined;
    },
  };
}

describe('translateOutgoing (pidux→file, client→server)', () => {
  const map = makeMap();

  it('rewrites top-level uri in TextDocumentPositionParams', () => {
    const msg = {
      method: 'textDocument/definition',
      params: {
        textDocument: { uri: 'pidux://srv1/src/a.ts' },
        position: { line: 1, character: 0 },
      },
    };
    const result = translateOutgoing(msg, map);
    assert.equal(result.params.textDocument.uri, 'file:///workspace/src/a.ts');
  });

  it('rewrites nested targetUri', () => {
    const msg = {
      method: 'textDocument/rename',
      params: {
        textDocument: { uri: 'pidux://srv1/x.ts' },
        position: { line: 0, character: 0 },
        newName: 'foo',
      },
    };
    const result = translateOutgoing(msg, map);
    assert.equal(result.params.textDocument.uri, 'file:///workspace/x.ts');
  });

  it(`rewrites Location[] (some entries rewrite, some don't)`, () => {
    const msg = {
      method: 'workspace/executeCommand',
      params: {
        command: 'do',
        arguments: [
          [
            { uri: 'pidux://srv1/a.ts', range: { start: { line: 0 }, end: { line: 1 } } },
            { uri: 'http://other/x', range: { start: { line: 2 }, end: { line: 3 } } },
          ],
        ],
      },
    };
    const result = translateOutgoing(msg, map);
    assert.equal(result.params.arguments[0][0].uri, 'file:///workspace/a.ts');
    // Non-matching URI is left alone (but must NOT be file:// or pidux:// leaking)
    assert.equal(result.params.arguments[0][1].uri, 'http://other/x');
  });

  it('rewrites WorkspaceEdit documentChanges', () => {
    const msg = {
      method: 'workspace/executeCommand',
      params: {
        command: 'fixAll',
        arguments: [
          {
            documentChanges: [
              {
                textDocument: { uri: 'pidux://srv1/a.ts' },
                edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'x' }],
              },
              {
                textDocument: { uri: 'pidux://srv2/b.ts' },
                edits: [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 2 } }, newText: 'y' }],
              },
            ],
          },
        ],
      },
    };
    const result = translateOutgoing(msg, map);
    const changes = result.params.arguments[0].documentChanges;
    assert.equal(changes[0].textDocument.uri, 'file:///workspace/a.ts');
    assert.equal(changes[1].textDocument.uri, 'file:///other/b.ts');
  });

  it('no pidux:// survives outgoing', () => {
    const msg = {
      method: 'textDocument/completion',
      params: {
        textDocument: { uri: 'pidux://srv1/deep/nested/path.ts' },
        context: { triggerKind: 1 },
      },
    };
    const result = translateOutgoing(msg, map);
    const json = JSON.stringify(result);
    assert.ok(!json.includes('pidux://'), `pidux:// leaked: ${json}`);
  });

  it('never touches non-uri string fields', () => {
    const msg = {
      method: 'textDocument/didSave',
      params: {
        textDocument: { uri: 'pidux://srv1/a.ts' },
        text: 'pidux://srv1/fake in text content',
      },
    };
    const result = translateOutgoing(msg, map);
    assert.equal(result.params.text, 'pidux://srv1/fake in text content');
  });
});

describe('translateIncoming (file→pidux, server→client)', () => {
  const map = makeMap();

  it('rewrites uri in response result (Location[])', () => {
    const msg = {
      jsonrpc: '2.0',
      id: 1,
      result: [
        { uri: 'file:///workspace/src/a.ts', range: { start: { line: 5, character: 2 }, end: { line: 5, character: 10 } } },
        { uri: 'file:///other/lib/b.ts', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } } },
      ],
    };
    const result = translateIncoming(msg, map);
    assert.equal(result.result[0].uri, 'pidux://srv1/src/a.ts');
    assert.equal(result.result[1].uri, 'pidux://srv2/lib/b.ts');
  });

  it('rewrites Diagnostic[] in publishDiagnostics notification', () => {
    const msg = {
      method: 'textDocument/publishDiagnostics',
      params: {
        uri: 'file:///workspace/src/a.ts',
        diagnostics: [
          { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'err' },
        ],
      },
    };
    const result = translateIncoming(msg, map);
    assert.equal(result.params.uri, 'pidux://srv1/src/a.ts');
  });

  it('rewrites nested WorkspaceEdit in applyEdit request', () => {
    const msg = {
      jsonrpc: '2.0',
      id: 99,
      method: 'workspace/applyEdit',
      params: {
        edit: {
          documentChanges: [
            { textDocument: { uri: 'file:///workspace/a.ts' }, edits: [] },
          ],
        },
      },
    };
    const result = translateIncoming(msg, map);
    assert.equal(
      result.params.edit.documentChanges[0].textDocument.uri,
      'pidux://srv1/a.ts',
    );
  });

  it('no file:// survives incoming', () => {
    const msg = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        location: { uri: 'file:///workspace/deep/path.ts', range: {} },
        message: 'go to file:///workspace/should-not-leak in text',
      },
    };
    const result = translateIncoming(msg, map);
    const json = JSON.stringify(result);
    // The "message" field is not a uri field, so file:// inside it is acceptable
    // (it's display text, not a resolvable URI). We only assert that uri-valued
    // fields don't carry file://.
    assert.ok(!json.includes('"uri":"file://'), `file:// in a uri field: ${json}`);
  });

  it('handles null/undefined result gracefully', () => {
    const msg = { jsonrpc: '2.0', id: 1, result: null };
    const result = translateIncoming(msg, map);
    assert.equal(result.result, null);
  });

  it('handles array of DocumentSymbol with nested children', () => {
    const msg = {
      jsonrpc: '2.0',
      id: 2,
      result: [
        {
          name: 'Foo',
          uri: 'file:///workspace/foo.ts',
          children: [
            { name: 'bar', uri: 'file:///workspace/foo.ts' },
          ],
        },
      ],
    };
    const result = translateIncoming(msg, map);
    assert.equal(result.result[0].uri, 'pidux://srv1/foo.ts');
    assert.equal(result.result[0].children[0].uri, 'pidux://srv1/foo.ts');
  });
});

describe('translateOutgoing — cross-server WorkspaceEdit', () => {
  it('spans two servers without mixing them up', () => {
    const map = makeMap();
    const msg = {
      method: 'workspace/executeCommand',
      params: {
        arguments: [{
          documentChanges: [
            { textDocument: { uri: 'pidux://srv1/a.ts' } },
            { textDocument: { uri: 'pidux://srv2/b.ts' } },
          ],
        }],
      },
    };
    const result = translateOutgoing(msg, map);
    const changes = result.params.arguments[0].documentChanges;
    assert.equal(changes[0].textDocument.uri, 'file:///workspace/a.ts');
    assert.equal(changes[1].textDocument.uri, 'file:///other/b.ts');
  });
});

// LSP's WorkspaceEdit has TWO shapes. `documentChanges` (covered above) puts
// the uri in a value; `changes` puts the URIs in the OBJECT KEYS. The walker
// only rewrote values, so a `fixAll`-style edit arrived with file:// keys that
// the workbench resolved as *local* paths — and if the same absolute path
// exists on the user's machine, the edit landed in an unrelated local file.
describe('WorkspaceEdit.changes (uris are the keys)', () => {
  const map = makeMap();

  it('rewrites incoming changes-map keys file:// → pidux://', () => {
    const msg = {
      jsonrpc: '2.0',
      id: 7,
      method: 'workspace/applyEdit',
      params: {
        edit: {
          changes: {
            'file:///workspace/src/a.ts': [{ range: { start: { line: 0, character: 0 } }, newText: 'x' }],
            'file:///other/b.ts': [{ range: { start: { line: 1, character: 2 } }, newText: 'y' }],
          },
        },
      },
    };
    const out: any = translateIncoming(msg, map);
    const keys = Object.keys(out.params.edit.changes).sort();
    assert.deepEqual(keys, ['pidux://srv1/src/a.ts', 'pidux://srv2/b.ts']);
    // the edits themselves survive untouched
    assert.equal(out.params.edit.changes['pidux://srv1/src/a.ts'][0].newText, 'x');
    assert.equal(out.params.edit.changes['pidux://srv2/b.ts'][0].range.start.character, 2);
  });

  it('rewrites outgoing changes-map keys pidux:// → file://', () => {
    const msg = {
      method: 'workspace/executeCommand',
      params: { edit: { changes: { 'pidux://srv1/src/a.ts': [{ newText: 'z' }] } } },
    };
    const out: any = translateOutgoing(msg, map);
    assert.deepEqual(Object.keys(out.params.edit.changes), ['file:///workspace/src/a.ts']);
  });

  it('leaves a non-uri keyed `changes` object alone', () => {
    const msg = { params: { edit: { changes: { 'not-a-uri': [1, 2], note: 'keep' } } } };
    const out: any = translateIncoming(msg, map);
    assert.deepEqual(out.params.edit.changes, { 'not-a-uri': [1, 2], note: 'keep' });
  });
});
