/**
 * The text an action's outcome compares before and after: every visible line of text,
 * input value (masked) and switch value, in tree order, plus the current route. One
 * Runtime.evaluate and no measureInWindow, because get_screen_state's measurement wait
 * cost ~870ms per read on a Pixel 9 emulator, twice per tap. Tree order stands in for
 * position: a line that changes keeps its place in the tree.
 */

import { VISIBILITY_HELPERS_JS } from "./injected/visibility.js";
import { SECURE_VALUE_JS } from "./injected/secureValue.js";
import { buildNavHandlesSource, buildRouteTableSource } from "./navigation.js";
import { executeInApp } from "./jsExecute.js";
import { snapshotFromLines, type OutcomeSnapshot } from "./actionOutcome.js";

/* eslint-disable no-var */
declare var isLogBoxSubtree: (name: string | null) => boolean;
declare var isHiddenNavigationScene: (name: string | null, props: unknown) => boolean;
declare var maskSecureValue: (props: unknown, value: unknown, fiber?: unknown) => unknown;

/**
 * Self-contained: injected with toString(), and relies only on the helpers in
 * TEXT_SNAPSHOT_HELPERS_JS being in scope.
 */
export function walkTextSnapshot(root: any): string[] {
    var out: string[] = [];
    function nameOf(f: any): string | null {
        if (!f || !f.type) return null;
        if (typeof f.type === "string") return f.type;
        return f.type.displayName || f.type.name || null;
    }
    function rawText(f: any, d: number): string {
        if (!f || d > 50) return "";
        // A HostText fiber has type null and carries the raw string as its props.
        var p = f.memoizedProps;
        var s = typeof p === "string" || typeof p === "number" ? String(p) : "";
        var c = f.child;
        while (c) {
            s += rawText(c, d + 1);
            c = c.sibling;
        }
        return s;
    }
    function visit(f: any, d: number): void {
        if (!f || d > 5000) return;
        var name = nameOf(f);
        var p = f.memoizedProps || {};
        if (isLogBoxSubtree(name) || isHiddenNavigationScene(name, p)) return;
        if (typeof p.onChangeText === "function") {
            var label = p.placeholder || p.accessibilityLabel || p.testID || "input";
            var v = typeof p.value === "string" && p.value.length > 0 ? maskSecureValue(p, p.value, f)
                : typeof p.defaultValue === "string" && p.defaultValue.length > 0 ? maskSecureValue(p, p.defaultValue, f)
                : null;
            out.push(label + ": " + (v === null ? "(empty)" : v));
            return;
        }
        if (typeof p.onValueChange === "function" && typeof p.value === "boolean") {
            out.push(("[switch:" + (p.value ? "ON" : "OFF") + "] " + (p.accessibilityLabel || p.testID || "")).trim());
            return;
        }
        if (name === "RCTText") {
            var t = rawText(f, 0).replace(/\s+/g, " ").trim();
            if (t) out.push(t);
            return;
        }
        var c = f.child;
        while (c) {
            visit(c, d + 1);
            c = c.sibling;
        }
    }
    visit(root, 0);
    return out;
}

/** Self-contained like walkTextSnapshot: testIDs of mounted, non-hidden elements, tree order. */
export function walkTestIDs(root: any): string[] {
    var out: string[] = [];
    function nameOf(f: any): string | null {
        if (!f || !f.type) return null;
        if (typeof f.type === "string") return f.type;
        return f.type.displayName || f.type.name || null;
    }
    function visit(f: any, d: number): void {
        if (!f || d > 5000) return;
        var name = nameOf(f);
        var p = f.memoizedProps || {};
        if (isLogBoxSubtree(name) || isHiddenNavigationScene(name, p)) return;
        if (typeof p === "object" && typeof p.testID === "string" && p.testID) out.push(p.testID);
        var c = f.child;
        while (c) {
            visit(c, d + 1);
            c = c.sibling;
        }
    }
    visit(root, 0);
    return out;
}

export const TEXT_SNAPSHOT_HELPERS_JS = `${VISIBILITY_HELPERS_JS}\n${SECURE_VALUE_JS}`;

export function buildTextSnapshotExpression(opts: { testIDs?: boolean } = {}): string {
    const ids = opts.testIDs === true;
    return `(function(){
${buildNavHandlesSource()}
${buildRouteTableSource()}
${TEXT_SNAPSHOT_HELPERS_JS}
var walk = ${walkTextSnapshot.toString()};
${ids ? `var walkIds = ${walkTestIDs.toString()};` : ""}
var roots = __eb_fiberRoots(false);
var lines = [];
var ids = [];
for (var ri = 0; ri < roots.length; ri++) {
    lines = lines.concat(walk(roots[ri].current));
    ${ids ? "ids = ids.concat(walkIds(roots[ri].current));" : ""}
}
var route = null;
try { route = __eb_routeTable().current; } catch (e) {}
return JSON.stringify({ route: route, lines: lines${ids ? ", testIDs: ids" : ""}, noRoots: roots.length === 0 });
})()`;
}

export interface ScreenText {
    route: string | null;
    lines: string[];
    testIDs: string[];
}

/** Unclipped lines (and testIDs when asked), bounded: no retry, no reconnect. */
/**
 * failOnNoRoots: a reloading or not-yet-rendered app has no fiber roots, and its read is an empty
 * screen. For wait_for that is not "the text is gone", so it throws and the poll counts a failed read.
 */
export async function readScreenText(device: string, opts: { timeoutMs: number; testIDs: boolean; tool: string; failOnNoRoots?: boolean }): Promise<ScreenText> {
    const r = await executeInApp(buildTextSnapshotExpression({ testIDs: opts.testIDs }), false, {
        timeoutMs: opts.timeoutMs, maxRetries: 0, autoReconnect: false, originatingToolName: opts.tool,
    }, device);
    if (!r.success || typeof r.result !== "string") throw new Error(r.error ?? "text snapshot read failed");
    const parsed = JSON.parse(r.result) as { route: string | null; lines: string[]; testIDs?: string[]; noRoots?: boolean };
    if (opts.failOnNoRoots && parsed.noRoots) throw new Error("no React tree yet (the app is reloading or has not rendered)");
    return { route: parsed.route, lines: parsed.lines, testIDs: parsed.testIDs ?? [] };
}

/** Bounded like get_timeline's reads: no retry, no reconnect, 3s. */
export async function readTextSnapshot(device: string): Promise<OutcomeSnapshot> {
    const s = await readScreenText(device, { timeoutMs: 3000, testIDs: false, tool: "action_outcome" });
    return snapshotFromLines(s.route, s.lines);
}
