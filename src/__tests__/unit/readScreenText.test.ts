import { describe, it, expect, jest } from "@jest/globals";
import type { ExecutionResult } from "../../core/types.js";

// An app mid-reload or before its first commit has no fiber roots, and the read used to come back
// as a successful empty screen: wait_for({ gone: true }) then matched on nothing.

let respond: () => ExecutionResult = () => ({ success: true, result: "{}" });
jest.unstable_mockModule("../../core/jsExecute.js", () => ({
    executeInApp: async () => respond(),
}));

const { readScreenText, readTextSnapshot } = await import("../../core/textSnapshot.js");

describe("readScreenText with no fiber roots", () => {
    it("throws for wait_for, so an empty pre-render screen is a failed read, not an absent text", async () => {
        respond = () => ({ success: true, result: JSON.stringify({ route: null, lines: [], noRoots: true }) });
        await expect(readScreenText("iPhone", { timeoutMs: 1000, testIDs: false, tool: "wait_for", failOnNoRoots: true })).rejects.toThrow(/no React tree/);
    });

    it("leaves the action-outcome reader as it was: an empty snapshot", async () => {
        respond = () => ({ success: true, result: JSON.stringify({ route: null, lines: [], noRoots: true }) });
        await expect(readTextSnapshot("iPhone")).resolves.toEqual({ route: null, items: [] });
    });
});

describe("buildTextSnapshotExpression", () => {
    it("reports noRoots when the hook found no roots", async () => {
        const { buildTextSnapshotExpression } = await import("../../core/textSnapshot.js");
        expect(buildTextSnapshotExpression()).toContain("noRoots: roots.length === 0");
    });
});
