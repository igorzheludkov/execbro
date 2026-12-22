import { describe, it, expect } from "@jest/globals";
import { WAIT_MAX_MS, READ_CAP_MS, conditionsHold, pollUntil, formatWaitReport, inFlightRequests, type WaitConditions, type WaitDeps } from "../../core/waitFor.js";
import type { ScreenText } from "../../core/textSnapshot.js";

const screen = (lines: string[], route: string | null = "Home", testIDs: string[] = []): ScreenText => ({ route, lines, testIDs });

/** Fake clock: sleep and read advance time; reads come from a script. */
function deps(script: Array<ScreenText | Error>, readCostMs = 100): WaitDeps & { timeouts: number[] } {
    let t = 0;
    let i = 0;
    const timeouts: number[] = [];
    return {
        timeouts,
        now: () => t,
        sleep: async (ms) => { t += ms; },
        read: async (timeoutMs) => {
            timeouts.push(timeoutMs);
            t += Math.min(readCostMs, timeoutMs);
            const r = script[Math.min(i++, script.length - 1)];
            if (r instanceof Error) throw r;
            return r;
        },
    };
}

describe("conditionsHold", () => {
    it("matches a substring of one line, case-sensitive", () => {
        expect(conditionsHold(screen(["Order confirmed #42"]), { text: ["confirmed"] })).toBe(true);
        expect(conditionsHold(screen(["Order Confirmed"]), { text: ["confirmed"] })).toBe(false);
    });
    it("matches any entry of a text array", () => {
        expect(conditionsHold(screen(["Invalid password"]), { text: ["Welcome", "Invalid password"] })).toBe(true);
    });
    it("gone needs every entry absent", () => {
        expect(conditionsHold(screen(["Loading"]), { text: ["Loading", "Spinner"], gone: true })).toBe(false);
        expect(conditionsHold(screen(["Done"]), { text: ["Loading", "Spinner"], gone: true })).toBe(true);
    });
    it("testID is exact, route is exact, all conditions together", () => {
        const s = screen(["Hi"], "Checkout", ["pay-btn"]);
        expect(conditionsHold(s, { testID: "pay-btn", route: "Checkout" })).toBe(true);
        expect(conditionsHold(s, { testID: "pay", route: "Checkout" })).toBe(false);
        expect(conditionsHold(s, { testID: "pay-btn", route: "Cart" })).toBe(false);
    });
    it("gone does not invert route", () => {
        expect(conditionsHold(screen([], "Home"), { text: ["Loading"], route: "Home", gone: true })).toBe(true);
        expect(conditionsHold(screen([], "Cart"), { text: ["Loading"], route: "Home", gone: true })).toBe(false);
    });
    it("matches text past the 80-character outcome clip", () => {
        const long = "x".repeat(90) + " Payment accepted";
        expect(conditionsHold(screen([long]), { text: ["Payment accepted"] })).toBe(true);
    });
});

describe("pollUntil", () => {
    it("returns after one read when the condition already holds", async () => {
        const r = await pollUntil({ text: ["Hi"] }, 10000, deps([screen(["Hi"])]));
        expect(r).toMatchObject({ matched: true, reads: 1, failed: 0 });
    });
    it("polls every 250 ms after a read until it matches", async () => {
        const d = deps([screen([]), screen([]), screen(["Hi"])]);
        const r = await pollUntil({ text: ["Hi"] }, 10000, d);
        expect(r).toMatchObject({ matched: true, reads: 3 });
        expect(r.waitedMs).toBe(3 * 100 + 2 * 250);
    });
    it("times out with the last successful read", async () => {
        const r = await pollUntil({ text: ["Never"] }, 2000, deps([screen(["Other"])]));
        expect(r.matched).toBe(false);
        expect(r.last?.lines).toEqual(["Other"]);
        expect(r.waitedMs).toBeLessThanOrEqual(2000 + 250);
    });
    it("skips failed reads: gone is not satisfied by a reload", async () => {
        const d = deps([screen(["Loading"]), new Error("context destroyed"), screen(["Loading"])]);
        const r = await pollUntil({ text: ["Loading"], gone: true }, 1500, d);
        expect(r.matched).toBe(false);
        expect(r.failed).toBeGreaterThan(0);
    });
    it("cuts each read's timeout to the remaining budget, floor 200, cap 3000", async () => {
        const d = deps([screen([])], 5000);
        await pollUntil({ text: ["x"] }, 4000, d);
        expect(d.timeouts[0]).toBe(3000);
        expect(d.timeouts.every((t) => t >= 200 && t <= 3000)).toBe(true);
    });
});

describe("formatWaitReport", () => {
    it("names near misses by case and spacing, in-flight requests and screen text on a timeout", () => {
        const text = formatWaitReport({ text: ["Order confirmed"] }, {
            matched: false, waitedMs: 10000, reads: 31, failed: 2, last: screen(["Order  Confirmed!", "Total $9"], "Checkout"),
        }, [{ method: "POST", url: "https://api.x/orders", ageMs: 8100 }]);
        expect(text).toContain("Not matched after 10000 ms (31 reads, 2 failed)");
        expect(text).toContain("Route: Checkout");
        expect(text).toContain('Near: "Order  Confirmed!"');
        expect(text).toContain("In flight: POST https://api.x/orders, started 8.1 s ago");
        expect(text).toContain("Total $9");
    });
    it("for gone, lists what is still present", () => {
        const text = formatWaitReport({ text: ["Loading"], gone: true }, {
            matched: false, waitedMs: 3000, reads: 9, failed: 0, last: screen(["Loading…"]),
        }, []);
        expect(text).toContain('Still present: "Loading…"');
    });
    it("returns the screen text on a match, so the agent can act on the new screen", () => {
        const text = formatWaitReport({ text: ["Enter your password"] }, {
            matched: true, waitedMs: 1240, reads: 5, failed: 0, last: screen(["Enter your password", "Password: (empty)", "Sign in"], "Login"),
        }, []);
        expect(text).toBe([
            'Matched after 1240 ms (5 reads): text "Enter your password". Route: Login.',
            "Screen text (3 of 3 lines):",
            "  Enter your password",
            "  Password: (empty)",
            "  Sign in",
        ].join("\n"));
    });
    it("caps the screen text at 40 lines", () => {
        const lines = Array.from({ length: 50 }, (_, i) => `Row ${i}`);
        const text = formatWaitReport({ text: ["Row 0"] }, { matched: true, waitedMs: 0, reads: 1, failed: 0, last: screen(lines) }, []);
        expect(text).toContain("Screen text (40 of 50 lines):");
        expect(text).not.toContain("Row 40");
    });
});

describe("inFlightRequests", () => {
    const now = 1_000_000;
    const req = (id: string, ageMs: number, epoch: number, completed = false) =>
        ({ requestId: id, method: "GET", url: `https://x/${id}`, timestamp: new Date(now - ageMs), epoch, completed }) as never;

    it("lists only incomplete requests of the current run that started within the window, newest first", () => {
        const out = inFlightRequests([req("old-run", 1000, 1), req("ancient", 600_000, 2), req("done", 1000, 2, true), req("a", 5000, 2), req("b", 1000, 2)], { epoch: 2, now, windowMs: 40_000 });
        expect(out.list.map((r) => r.url)).toEqual(["https://x/b", "https://x/a"]);
        expect(out.more).toBe(0);
    });

    it("caps the list at 5 and counts the rest", () => {
        const many = Array.from({ length: 8 }, (_, i) => req(`r${i}`, 1000 + i, 3));
        const out = inFlightRequests(many, { epoch: 3, now, windowMs: 40_000 });
        expect(out.list).toHaveLength(5);
        expect(out.more).toBe(3);
    });

    it("the report says how many more", () => {
        const text = formatWaitReport({ text: ["x"] }, { matched: false, waitedMs: 1, reads: 1, failed: 0, last: screen([]) },
            [{ method: "GET", url: "https://x/a", ageMs: 1000 }], 3);
        expect(text).toContain("In flight: 3 more");
    });
});

describe("WAIT_MAX_MS", () => {
    it("leaves room under the MCP SDK's 60 s default request timeout for the last read and the report", () => {
        // Conservative bound on the overrun past the deadline: a full read (READ_CAP_MS), the 1.5 s liveness probe, the 500 ms mirror refresh.
        expect(WAIT_MAX_MS + READ_CAP_MS + 1500 + 500).toBeLessThanOrEqual(60000);
    });
});
