/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Wire types for the piduxd ⇄ pidux-ide contract.
 *
 * This file is a transcription of docs/protocol-v2.md (plus the v1 shapes it
 * inherits from `hub.Event`, `db.Session`, `db.Message` and the pi session
 * jsonl entry). It is the *only* place these shapes are declared for the
 * workbench side, and it must not drift from the doc: if a field changes
 * there, it changes here in the same commit.
 *
 * Purity rule (repo-wide for everything under contrib/pidux that tests
 * import): no `vscode` imports, no workbench imports, no DOM, no globals.
 * Anything the fork needs from the editor is passed in by the
 * `*Contribution.ts` / `*View.ts` glue files, which are not imported by tests.
 */

// ─── Hub envelope (v1, hub.Event) ───────────────────────────────────────────

/** One server→client frame on `GET /ws`. Unknown `type`s must be ignored. */
export interface HubEvent<D = unknown> {
	type: string;
	session_id?: string;
	data?: D;

	// protocol-v2 §3: presence frames carry their payload at the top level, not
	// under `data` (see daemon/internal/presence/presence.go, which marshals
	// {"type","session_id","actor","file","cursor",…} directly). They are
	// declared here because a fold that reads them out of `data` instead simply
	// never sees a peer — no error, no crash, an empty presence list forever.
	actor?: PresenceActor;
	file?: string | null;
	cursor?: TextPos | null;
	selection?: TextSelection | null;
	following?: string | null;
	actors?: PresenceActor[];
}

/** A request the workbench would send. Kept as data (not a fetch call) so the
 *  builders are pure and testable; the glue layer performs it. */
export interface HttpRequest {
	method: 'GET' | 'POST' | 'PUT' | 'DELETE';
	/** Path only, ids already encoded. The glue prepends the base URL and adds auth. */
	path: string;
	/**
	 * Query parameters, carried apart from `path` on purpose: the bridge's route
	 * table refuses a path containing `?` (that is what stops a parameter being
	 * smuggled past it), so a builder that legitimately needs one says so here.
	 */
	query?: Record<string, string | number>;
	body?: unknown;
}

// ─── Sessions (db.Session, protocol-v2 §4 adds two columns) ─────────────────

export type SessionMode = 'hosted' | 'attached' | 'history';
export type ExecutionMode = 'auto' | 'involved';
export type InvolvedStrategy = 'virtual' | 'worktree';
/** db values: idle|running|exited|detached|closed. The daemon broadcasts these
 *  as `{type:"status", data:{status}}` frames. */
export type RowStatus = 'idle' | 'running' | 'exited' | 'detached' | 'closed' | string;

export interface SessionRow {
	id: string;
	mode: SessionMode;
	name: string | null;
	cwd: string;
	status: RowStatus;
	model: string | null;
	provider: string | null;
	pid: number | null;
	session_file: string | null;
	created_at: string;
	last_active_at: string;
	message_count: number;
	archived: boolean;
	execution_mode: ExecutionMode;
	involved_strategy: InvolvedStrategy;
}

// ─── Transcript (pi session jsonl entry, hub event "message") ───────────────

export interface ContentBlock {
	type: string; // text | thinking | toolCall | toolUse | image
	text?: string;
	name?: string;
	id?: string;
	input?: unknown;
}

export interface MessageEntry {
	type: string; // 'message' | 'session' | 'model_change' | …
	id: string;
	parentId?: string | null;
	timestamp: string;
	message?: { role: string; content: string | ContentBlock[]; toolName?: string };
	[key: string]: unknown;
}

/** `user_prompt` event data (server.go deliverPrompt). */
export interface UserPromptData {
	text: string;
	source: string; // remote | cron | …
	disposition?: string;
	command?: string; // 'builtin' for daemon-translated slash commands
}

/** `component` event data (docs/COMPONENTS.md). */
export interface Component {
	id: string;
	title?: string;
	tree: ComponentNode;
	updated_at: string;
}

export interface ComponentNode {
	type: string;
	text?: string;
	title?: string;
	label?: string;
	collapsed?: boolean;
	tone?: string;
	value?: number;
	max?: number;
	children?: ComponentNode[];
	items?: Array<{ label?: string; done?: boolean; note?: string }>;
	tabs?: Array<{ label?: string; children?: ComponentNode[] }>;
	buttons?: Array<{ label?: string; action?: string; value?: string; tone?: string }>;
	rows?: Array<[string, string]>;
	[key: string]: unknown;
}

/** `session_ui` event data. Either a notify (`method:"notify"`), a resolved
 *  marker (`method:"ui_resolved"`) or a relayed `extension_ui_request` record
 *  carrying the blocked dialog's `id`, `method`, `title`, `options`, … */
export interface SessionUiData {
	type?: string;
	id?: string;
	method: string;
	title?: string;
	message?: string;
	text?: string;
	urgency?: string;
	options?: string[];
	/** What an `input`/`editor` dialog pre-fills the text box with. Android reads
	 *  it; the desktop dropped it, so the same agent question offered a suggested
	 *  answer on the phone and an empty box on the laptop. */
	prefill?: string;
	prompt?: string;
	placeholder?: string;
	multi?: boolean;
	[key: string]: unknown;
}

/** `GET /api/sessions/{id}/commands`. */
export interface SlashCommand {
	name: string;
	description?: string;
	information?: string;
	[key: string]: unknown;
}
export interface CommandsResponse {
	commands: SlashCommand[];
}

// ─── Involved mode (protocol-v2 §4) ─────────────────────────────────────────

export type ChangeOp = 'create' | 'edit' | 'delete';
export type ChangeStatus = 'pending' | 'applied' | 'rejected' | 'steered';

/** Unified-diff hunk as computed by the DAEMON (`git diff --no-index
 *  --unified=3`). A client that computes its own diff can disagree; that is a
 *  bug, not a feature. */
export interface Hunk {
	id: number;
	/** 1-based line in the base buffer; 0 for a pure insertion before line 1. */
	old_start: number;
	old_lines: number;
	/** 1-based line in the proposed buffer (display only; apply uses the old side). */
	new_start: number;
	new_lines: number;
	/** Diff body lines, each prefixed with '+', '-' or ' ' (git may also emit
	 *  the '\ No newline at end of file' directive). */
	lines: string[];
}

export interface ProposedChange {
	id: string;
	session_id: string;
	tool_call_id?: string;
	path: string;
	op: ChangeOp;
	base_sha256: string | null;
	content: string | null;
	hunks: Hunk[];
	status: ChangeStatus;
	created_at: string;
	resolved_at?: string;
	error?: string;
}

// ─── Presence (protocol-v2 §3) ──────────────────────────────────────────────

export type ActorKind = 'human' | 'agent';

export interface PresenceActor {
	id: string;
	name: string;
	kind: ActorKind;
	color?: string;
}

/** Editor position as the wire speaks it: `line` is 1-based, `character` is a
 *  UTF-16 unit offset (same convention as `Hit.column` in §1 and Monaco). */
export interface TextPos {
	line: number;
	character: number;
}

export interface TextSelection {
	start: TextPos;
	end: TextPos;
}

/** `presence_update` data. */
export interface PresenceUpdateData {
	actor: PresenceActor;
	file: string | null;
	cursor?: TextPos | null;
	selection?: TextSelection | null;
	following?: string | null;
}

/** One entry of `presence_state` data.actors — same shape as an update. */
export interface PresenceStateActor {
	actor: PresenceActor;
	file?: string | null;
	cursor?: TextPos | null;
	selection?: TextSelection | null;
	following?: string | null;
}

export interface PresenceStateData {
	actors: PresenceStateActor[];
}
