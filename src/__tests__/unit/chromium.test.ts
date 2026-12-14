import { describe, it, expect } from "@jest/globals";
import { pxPerCss, CHROMIUM_MAX_DIMENSION, pickDomTarget, normText, buildDomCollectJs, buildDomPrepareJs, judgeTextEntry, maskPasswordEntry, buildDomFocusJs, buildDomReadJs, type DomCandidate } from "../../core/chromium.js";

describe("pxPerCss", () => {
    it("is devicePixelRatio when the raw capture fits the cap (FluentTalk popover, 380x600 @2)", () => {
        expect(pxPerCss({ w: 380, h: 600, dpr: 2 })).toBe(2);
    });

    it("is 1 on a non-retina window under the cap", () => {
        expect(pxPerCss({ w: 1280, h: 800, dpr: 1 })).toBe(1);
    });

    it("drops below dpr so the longest side lands exactly on the cap (1440x900 @2 = 2880 raw)", () => {
        const k = pxPerCss({ w: 1440, h: 900, dpr: 2 });
        expect(k).toBeCloseTo(CHROMIUM_MAX_DIMENSION / 1440);
        expect(Math.round(1440 * k)).toBe(CHROMIUM_MAX_DIMENSION);
    });

    it("uses the longest side for a portrait window", () => {
        expect(Math.round(1200 * pxPerCss({ w: 700, h: 1200, dpr: 2 }))).toBe(CHROMIUM_MAX_DIMENSION);
    });

    it("round-trips a delivered pixel to CSS and back within half a pixel", () => {
        const vp = { w: 1440, h: 900, dpr: 2 };
        const k = pxPerCss(vp);
        const px = { x: 1234, y: 567 };
        const css = { x: px.x / k, y: px.y / k };
        expect(Math.abs(Math.round(css.x * k) - px.x)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(Math.round(css.y * k) - px.y)).toBeLessThanOrEqual(0.5);
    });
});

const cand = (i: number, text: string, extra: Partial<DomCandidate> = {}): DomCandidate => ({
    i, tag: "button", text, testID: null, label: null, placeholder: null, value: null,
    rect: { x: 0, y: 0, w: 10, h: 10 }, ...extra,
});

describe("pickDomTarget", () => {
    it("prefers an exact text match over case-insensitive and substring matches", () => {
        const cs = [cand(0, "Save draft"), cand(1, "save"), cand(2, "Save")];
        expect(pickDomTarget(cs, "Save", undefined)).toEqual({ kind: "ok", cand: cs[2] });
    });

    it("falls back to case-insensitive exact, then to substring", () => {
        expect(pickDomTarget([cand(0, "Save draft"), cand(1, "SAVE")], "save", undefined)).toEqual({ kind: "ok", cand: cand(1, "SAVE") });
        expect(pickDomTarget([cand(0, "Save draft")], "save", undefined)).toEqual({ kind: "ok", cand: cand(0, "Save draft") });
    });

    it("compares whitespace-collapsed text", () => {
        expect(pickDomTarget([cand(0, "Sign in")], "  Sign   in ", undefined).kind).toBe("ok");
    });

    it("refuses to guess between several equally good matches", () => {
        const cs = [cand(0, "Copy"), cand(1, "Copy")];
        expect(pickDomTarget(cs, "Copy", undefined)).toEqual({ kind: "ambiguous", matches: cs });
    });

    it("index picks within the winning tier; out of range is none", () => {
        const cs = [cand(0, "Copy"), cand(1, "Copy"), cand(2, "Copy link")];
        expect(pickDomTarget(cs, "Copy", 1)).toEqual({ kind: "ok", cand: cs[1] });
        expect(pickDomTarget(cs, "Copy", 5)).toEqual({ kind: "none" });
    });

    it("with no text (testID / component), every candidate is equally good", () => {
        expect(pickDomTarget([cand(0, "")], undefined, undefined).kind).toBe("ok");
        expect(pickDomTarget([cand(0, ""), cand(1, "")], undefined, undefined).kind).toBe("ambiguous");
        expect(pickDomTarget([], undefined, undefined)).toEqual({ kind: "none" });
    });
});

describe("normText", () => {
    it("collapses runs of whitespace, including newlines", () => {
        expect(normText("  a \n\t b  ")).toBe("a b");
    });
});

describe("injected DOM scripts are valid JavaScript", () => {
    const parses = (js: string) => () => new Function(`return ${js};`);
    it.each([
        ["tap/testID", { mode: "tap", testID: "save-btn" }],
        ["tap/text with quotes", { mode: "tap", text: "Don't \"stop\"" }],
        ["tap/component", { mode: "tap", component: "SpeakButton" }],
        ["input/textMatch", { mode: "input", textMatch: "Email" }],
        ["input/untargeted", { mode: "input" }],
    ] as const)("collector: %s", (_n, q) => {
        expect(parses(buildDomCollectJs(q))).not.toThrow();
    });
    it("prepare", () => expect(parses(buildDomPrepareJs(3))).not.toThrow());
});

describe("maskPasswordEntry", () => {
    it("keeps the verdict of a password write but none of its text", () => {
        const ok = maskPasswordEntry({ success: true, verified: true, value: "hunter2x", path: "cdp" });
        expect(ok).toEqual({ success: true, verified: true, value: "[password, 8 chars]", path: "cdp" });
        const bad = maskPasswordEntry({ success: false, error: "e", sent: "hunter2x", landed: "hunter2" });
        expect(JSON.stringify(bad)).not.toContain("hunter");
        expect(bad).toMatchObject({ sent: "[password, 8 chars]", landed: "[password, 7 chars]" });
    });
});

describe("judgeTextEntry", () => {
    it("does not verify a rich-text field that did not change or was not cleared", () => {
        expect(judgeTextEntry({ before: "hello", sent: "hello", replace: false, landed: "hello", maxLength: null, rich: true }).success).toBe(false);
        expect(judgeTextEntry({ before: "Hello", sent: "Bye", replace: true, landed: "HelloBye", maxLength: null, rich: true }).success).toBe(false);
        expect(judgeTextEntry({ before: "\uFEFF\n\nType here", sent: "Bye", replace: true, landed: "\uFEFFBye", maxLength: null, rich: true }).success).toBe(true);
    });
    it("tags a failed write with the cdp path", () => {
        expect(judgeTextEntry({ before: "", sent: "abc", replace: true, landed: "", maxLength: null }).path).toBe("cdp");
    });
    it("does not call a dropped minus sign formatting", () => {
        expect(judgeTextEntry({ before: "", sent: "-50", replace: true, landed: "50 \u20ac", maxLength: null }).success).toBe(false);
    });
    it("reports a display mask as a formatted success", () => {
        const r = judgeTextEntry({ before: "", sent: "11988887777", replace: true, landed: "(11) 98888-7777", maxLength: null });
        expect(r).toMatchObject({ success: true, verified: true, formatted: true, value: "(11) 98888-7777" });
        expect(r.note).toBeTruthy();
        expect(judgeTextEntry({ before: "", sent: "9500000", replace: true, landed: "95.000,00", maxLength: null }).success).toBe(true);
        expect(judgeTextEntry({ before: "", sent: "0,0050000000", replace: true, landed: "500.000,00", maxLength: null }).success).toBe(false);
    });
    it("verifies an append against the prior value", () => {
        expect(judgeTextEntry({ before: "Hello", sent: " world", replace: false, landed: "Hello world", maxLength: null }))
            .toEqual({ success: true, verified: true, value: "Hello world", path: "cdp" });
    });

    it("verifies a replace against the sent text alone", () => {
        expect(judgeTextEntry({ before: "old", sent: "new", replace: true, landed: "new", maxLength: null }).verified).toBe(true);
    });

    it("reports a controlled input that reverted the write, with sent and landed", () => {
        const r = judgeTextEntry({ before: "", sent: "abc1", replace: true, landed: "abc", maxLength: null });
        expect(r.success).toBe(false);
        expect(r.sent).toBe("abc1");
        expect(r.landed).toBe("abc");
        expect(r.error).toContain("does not hold");
    });

    it("names a maxLength truncation instead of a generic mismatch", () => {
        const r = judgeTextEntry({ before: "", sent: "123456", replace: true, landed: "1234", maxLength: 4 });
        expect(r.success).toBe(false);
        expect(r.error).toContain("maxLength (4)");
    });

    it("treats a field that vanished as a failure", () => {
        expect(judgeTextEntry({ before: "", sent: "x", replace: true, landed: null, maxLength: null }).success).toBe(false);
    });

    // Production failures from a rich-text chat editor whose placeholder lives inside the contenteditable.
    it.each([
        ["\uFEFF\n\nEnviar mensagem para Pedro Alves", "resposta teste"],
        ["\uFEFF\n\nEnviar mensagem para Matriz v5", "zZZ E2E 30/11 resposta do atendente"],
        ["\n\nEscreva uma nota interna (visível só para atendentes)…", "nota secreta teste"],
    ])("verifies a contenteditable append whose prior text was only a placeholder: %j", (before, sent) => {
        expect(judgeTextEntry({ before, sent, replace: false, landed: sent, maxLength: null, rich: true }))
            .toMatchObject({ success: true, verified: true, value: sent });
        expect(judgeTextEntry({ before, sent, replace: false, landed: `\uFEFF${sent}\u200B`, maxLength: null, rich: true }).success).toBe(true);
    });

    it("still fails a contenteditable that stayed empty or kept only its placeholder", () => {
        const before = "\uFEFF\n\nEnviar mensagem para Pedro Alves";
        expect(judgeTextEntry({ before, sent: "oi", replace: false, landed: "", maxLength: null, rich: true }).success).toBe(false);
        expect(judgeTextEntry({ before, sent: "oi", replace: false, landed: before, maxLength: null, rich: true }).success).toBe(false);
    });

    it("keeps the strict check on a plain input, where the prior value is exact", () => {
        expect(judgeTextEntry({ before: "abc", sent: "d", replace: false, landed: "d", maxLength: null }).success).toBe(false);
    });
});

describe("input scripts are valid JavaScript", () => {
    const parses = (js: string) => () => new Function(`return ${js};`);
    it("focus (append, replace, clear) and read", () => {
        expect(parses(buildDomFocusJs(0, false, false))).not.toThrow();
        expect(parses(buildDomFocusJs(1, true, false))).not.toThrow();
        expect(parses(buildDomFocusJs(2, true, true))).not.toThrow();
        expect(parses(buildDomReadJs(0))).not.toThrow();
    });
});
