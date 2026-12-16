/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Follow mode: viewport locking onto a remote actor's cursor.
 *
 * The whole module is viewport *line* arithmetic (not pixels), which keeps it
 * testable and lets the glue hand it `editor.getVisibleRanges()` directly.
 * Two mechanisms keep the viewport from jittering on every keystroke:
 *
 *  1. a comfort band — while the followed cursor stays inside
 *     `[first + margin, last - margin]` nothing moves at all;
 *  2. a hysteresis threshold — even when the band is left, a target that is
 *     within `hysteresisLines` of the current top is ignored (no 1-line
 *     nudges as the peer types along a long line).
 *
 * And the human always wins: any pointer movement inside `breakMs` suspends
 * follow ("follow breaks when I move the mouse") and it re-engages on its own
 * once the user stops touching the mouse.
 */

import type { TextPos } from '../protocol.js';

export interface FollowViewport {
	/** 1-based, inclusive. */
	firstVisibleLine: number;
	lastVisibleLine: number;
	/** Total lines in the model, when known — clamps the target at EOF. */
	maxLine?: number;
}

export interface FollowOptions {
	now: number;
	marginLines?: number;
	/** Where the followed line lands in the viewport when we do move (0..1). */
	targetFraction?: number;
	hysteresisLines?: number;
	/** How long a pointer move suspends follow. */
	breakMs?: number;
}

export type FollowReason = 'keep' | 'follow' | 'mouse-break' | 'not-following' | 'no-cursor';

export interface FollowTarget {
	/** Line to scroll so it is the viewport top. Equal to the current top when
	 *  the viewport must not move. */
	topLine: number;
	reason: FollowReason;
}

export interface FollowState {
	/** actor id being followed, or null. */
	following: string | null;
	/** ms from the injected clock; 0 = never. */
	lastPointerMoveAt: number;
}

export const DEFAULT_MARGIN_FRACTION = 0.25;
export const DEFAULT_TARGET_FRACTION = 0.4;
export const DEFAULT_HYSTERESIS_LINES = 2;
export const DEFAULT_BREAK_MS = 3000;

export function initialFollow(): FollowState {
	return { following: null, lastPointerMoveAt: 0 };
}

export function startFollowing(state: FollowState, actorId: string, now: number): FollowState {
	if (!actorId) {
		throw new Error('follow requires an actor id');
	}
	return { following: actorId, lastPointerMoveAt: state.lastPointerMoveAt };
}

export function stopFollowing(state: FollowState): FollowState {
	return { following: null, lastPointerMoveAt: state.lastPointerMoveAt };
}

/** The user touched the mouse: follow suspends for `breakMs` (see isBroken). */
export function notePointerMove(state: FollowState, now: number): FollowState {
	return { following: state.following, lastPointerMoveAt: now };
}

/** True while a recent pointer move suspends follow. */
export function isBroken(state: FollowState, now: number, breakMs: number = DEFAULT_BREAK_MS): boolean {
	return state.lastPointerMoveAt > 0 && now - state.lastPointerMoveAt < breakMs;
}

/**
 * Compute where to scroll. `currentTopLine` is the live viewport top so the
 * hysteresis comparison is against what the user is actually looking at.
 */
export function computeFollowScroll(
	state: FollowState,
	cursor: TextPos | null,
	viewport: FollowViewport,
	currentTopLine: number,
	opts: FollowOptions
): FollowTarget {
	const hold = { topLine: currentTopLine, reason: 'keep' as FollowReason };
	if (!state.following) {
		return { topLine: currentTopLine, reason: 'not-following' };
	}
	if (!cursor) {
		return { topLine: currentTopLine, reason: 'no-cursor' };
	}
	if (isBroken(state, opts.now, opts.breakMs)) {
		return { topLine: currentTopLine, reason: 'mouse-break' };
	}

	const first = Math.max(1, Math.trunc(viewport.firstVisibleLine));
	const last = Math.max(first, Math.trunc(viewport.lastVisibleLine));
	const height = last - first + 1;
	const margin = opts.marginLines !== undefined
		? Math.max(0, Math.trunc(opts.marginLines))
		: Math.max(1, Math.floor(height * DEFAULT_MARGIN_FRACTION));
	const bandTop = first + margin;
	const bandBottom = last - margin;

	// (1) comfort band: comfortably visible → hands off.
	if (bandTop <= bandBottom && cursor.line >= bandTop && cursor.line <= bandBottom) {
		return hold;
	}
	// A viewport too short to have a band only moves when the line is off-screen.
	if (bandTop > bandBottom && cursor.line >= first && cursor.line <= last) {
		return hold;
	}

	const fraction = clamp01(opts.targetFraction ?? DEFAULT_TARGET_FRACTION);
	let target = cursor.line - Math.round(height * fraction);
	target = Math.max(1, target);
	if (viewport.maxLine !== undefined) {
		target = Math.min(target, Math.max(1, Math.trunc(viewport.maxLine) - height + 1));
	}

	// (2) hysteresis: near enough to the current top is not worth scrolling.
	const hysteresis = Math.max(0, Math.trunc(opts.hysteresisLines ?? DEFAULT_HYSTERESIS_LINES));
	if (Math.abs(target - currentTopLine) < hysteresis) {
		return hold;
	}
	return { topLine: target, reason: 'follow' };
}

function clamp01(v: number): number {
	return v < 0 ? 0 : v > 1 ? 1 : v;
}
