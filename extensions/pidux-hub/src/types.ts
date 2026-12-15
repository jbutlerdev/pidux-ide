/**
 * Shared types for the pidux-hub extension. No vscode imports here.
 */

// ─── Server descriptor ───────────────────────────────────────────────────────

export interface Server {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}

// ─── Hub event (wire frame) ─────────────────────────────────────────────────

export interface HubEvent {
  type: string;
  session_id?: string;
  data?: unknown;
}

// ─── Filesystem types (protocol-v2 §1) ───────────────────────────────────────

export interface Entry {
  path: string;
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtime: string;
  sha256?: string;
}

export interface FileBody {
  path: string;
  text: string;
  sha256: string;
  mtime: string;
}

export interface WriteReq {
  root: string;
  path: string;
  text: string;
  sha256?: string;
  mkdir?: boolean;
}

export interface WriteRes {
  ok: true;
  sha256: string;
  mtime: string;
}

export interface Hit {
  path: string;
  line: number;
  column: number;
  text: string;
  // No `preview`: the daemon sends the matched line as `text` and nothing
  // else, so a second, never-populated preview field was speculative surface.
}

export interface SearchRes {
  result: Hit[];
  limitReached: boolean;
}

export interface FindRes {
  paths: string[];
}

// ─── LSP types (protocol-v2 §2) ──────────────────────────────────────────────

export interface LspEnsureReq {
  cmd: string;
  args?: string[];
  cwd: string;
  languages: string[];
}

export interface LspEnsureRes {
  lsp_id: string;
  reused: boolean;
  languages: string[];
}

// ─── Errors ──────────────────────────────────────────────────────────────────

export class ConflictError extends Error {
  readonly serverSha256: string;
  readonly serverMtime: string;
  constructor(sha256: string, mtime: string) {
    super("conflict: file changed on server");
    this.name = "ConflictError";
    this.serverSha256 = sha256;
    this.serverMtime = mtime;
  }
}

export class PermissionError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "PermissionError";
    this.status = status;
  }
}

// ─── FIM types ───────────────────────────────────────────────────────────────

export interface FimContext {
  prefix: string;
  suffix: string;
  workspace: string[];
}

export interface FimOptions {
  /** Neighbouring files to include (default 5) */
  maxNeighbours?: number;
  /** Total byte budget for workspace context (default 32768) */
  byteBudget?: number;
  /** Debounce in ms (default 90) */
  debounceMs?: number;
  /** Model name for the completion request */
  model?: string;
  /** Max tokens to generate */
  maxTokens?: number;
  /** Stop sequences */
  stop?: string[];
}
