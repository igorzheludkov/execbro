/**
 * wait_for: block until text, a testID or a route is on screen (or gone). Polls the
 * action outcome's one-evaluate text read. A timeout is a result, not an error.
 * Spec: docs/devtools-core/specs/2026-08-05-agent-loop-primitives-design.md §4.
 */

import type { ScreenText } from "./textSnapshot.js";

export const POLL_GAP_MS = 250;
export const READ_CAP_MS = 3000;
export const READ_FLOOR_MS = 200;
/** Max timeoutMs. Below 60000 because MCP SDK clients time a request out at 60 s by default, and a timed-out wait runs a little past its deadline (last read, liveness probe, mirror refresh): at 60000 the client gave up before the timeout report arrived. */
export const WAIT_MAX_MS = 55000;
const SCREEN_LINES = 40;
const NEAR_MAX = 3;

export interface WaitConditions { text?: string[]; testID?: string; route?: string; gone?: boolean }
export interface WaitDeps { now(): number; sleep(ms: number): Promise<void>; read(timeoutMs: number): Promise<ScreenText> }
export interface WaitResult { matched: boolean; waitedMs: number; reads: number; failed: number; last: ScreenText | null; lastError?: string }
export interface InFlight { method: string; url: string; ageMs: number }

const IN_FLIGHT_MAX = 5;

/**
 * Requests of the current run that have not completed and started within the window. A request
 * in flight when the app reloaded or crashed never completes, so without the epoch and age
 * filters it would be listed on every later timeout as if the backend were hanging.
 */
export function inFlightRequests(
    requests: Array<{ method: string; url: string; timestamp: Date; epoch: number; completed?: boolean }>,
    opts: { epoch: number; now: number; windowMs: number }
): { list: InFlight[]; more: number } {
    const all = requests
        .filter((r) => !r.completed && r.epoch === opts.epoch && opts.now - r.timestamp.getTime() <= opts.windowMs)
        .map((r) => ({ method: r.method, url: r.url, ageMs: opts.now - r.timestamp.getTime() }))
        .sort((a, b) => a.ageMs - b.ageMs);
    return { list: all.slice(0, IN_FLIGHT_MAX), more: Math.max(0, all.length - IN_FLIGHT_MAX) };
}

export function conditionsHold(s: ScreenText, c: WaitConditions): boolean {
    if (c.route !== undefined && s.route !== c.route) return false;
    // null = not asked about.
    const textHit = c.text ? c.text.some((t) => s.lines.some((l) => l.includes(t))) : null;
    const idHit = c.testID !== undefined ? s.testIDs.includes(c.testID) : null;
    return c.gone ? textHit !== true && idHit !== true : textHit !== false && idHit !== false;
}

export async function pollUntil(c: WaitConditions, timeoutMs: number, deps: WaitDeps): Promise<WaitResult> {
    const start = deps.now();
    const deadline = start + timeoutMs;
    let reads = 0;
    let failed = 0;
    let last: ScreenText | null = null;
    let lastError: string | undefined;
    for (;;) {
        const budget = Math.max(READ_FLOOR_MS, Math.min(READ_CAP_MS, deadline - deps.now()));
        reads++;
        try {
            last = await deps.read(budget);
            if (conditionsHold(last, c)) return { matched: true, waitedMs: deps.now() - start, reads, failed, last };
        } catch (e) {
            failed++;
            lastError = e instanceof Error ? e.message : String(e);
        }
        if (deps.now() + POLL_GAP_MS >= deadline) return { matched: false, waitedMs: deps.now() - start, reads, failed, last, lastError };
        await deps.sleep(POLL_GAP_MS);
    }
}

const fold = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

function describeConditions(c: WaitConditions): string {
    const parts: string[] = [];
    if (c.text) parts.push(`text ${c.text.map((t) => JSON.stringify(t)).join(" or ")}`);
    if (c.testID !== undefined) parts.push(`testID ${JSON.stringify(c.testID)}`);
    if (c.route !== undefined) parts.push(`route ${JSON.stringify(c.route)}`);
    return (c.gone ? "gone: " : "") + parts.join(", ");
}

export function formatWaitReport(c: WaitConditions, r: WaitResult, inFlight: InFlight[], moreInFlight = 0): string {
    const route = r.last?.route ?? "unknown";
    const s = r.last;
    const screenText = s
        ? [`Screen text (${Math.min(SCREEN_LINES, s.lines.length)} of ${s.lines.length} lines):`, ...s.lines.slice(0, SCREEN_LINES).map((l) => `  ${l}`)]
        : [];
    // The screen text comes back on a match too: the agent waited because it is about to act on this screen.
    if (r.matched) return [`Matched after ${r.waitedMs} ms (${r.reads} reads): ${describeConditions(c)}. Route: ${route}.`, ...screenText].join("\n");
    const out = [`Not matched after ${r.waitedMs} ms (${r.reads} reads${r.failed ? `, ${r.failed} failed` : ""}): ${describeConditions(c)}. A timeout is a result, not an error.`];
    out.push(`Route: ${route}`);
    if (s) {
        if (c.gone) {
            const still = [
                ...(c.text ?? []).flatMap((t) => s.lines.filter((l) => l.includes(t))),
                ...(c.testID !== undefined && s.testIDs.includes(c.testID) ? [`testID ${c.testID}`] : []),
            ].slice(0, NEAR_MAX);
            if (still.length) out.push(`Still present: ${still.map((l) => JSON.stringify(l)).join(", ")}`);
        } else {
            const near = [
                ...(c.text ?? []).flatMap((t) => s.lines.filter((l) => !l.includes(t) && fold(l).includes(fold(t)))),
                ...(c.testID !== undefined ? s.testIDs.filter((id) => id !== c.testID && fold(id).includes(fold(c.testID!))).map((id) => `testID ${id}`) : []),
            ].slice(0, NEAR_MAX);
            if (near.length) out.push(`Near: ${near.map((l) => JSON.stringify(l)).join(", ")} (case or spacing differs)`);
        }
    }
    for (const q of inFlight) out.push(`In flight: ${q.method} ${q.url}, started ${(q.ageMs / 1000).toFixed(1)} s ago`);
    if (moreInFlight > 0) out.push(`In flight: ${moreInFlight} more`);
    if (r.lastError) out.push(`Last read error: ${r.lastError}`);
    return [...out, ...screenText].join("\n");
}
