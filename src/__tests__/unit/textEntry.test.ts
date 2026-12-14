import { describe, expect, it, jest } from "@jest/globals";
import { diagnoseMismatch, enterText, isFieldTransform, isHidTypeable, isInsertedFormattingOnly, keyboardTypeNote, type TextEntryDeps } from "../../core/textEntry.js";
import type { InputOp, InputQuery, InputResult } from "../../core/inputTarget.js";

const found = (over: Partial<Extract<InputResult, { found: true }>> = {}): InputResult => ({
    found: true,
    focused: true,
    nativeTag: 1,
    value: null,
    testID: null,
    placeholder: null,
    maxLength: null,
    keyboardType: null,
    controlled: true,
    hasOnChangeText: true,
    ok: true,
    ...over
});

function deps(results: InputResult[], over: Partial<TextEntryDeps> = {}): TextEntryDeps {
    const queue = [...results];
    return {
        runOp: jest.fn(async () => queue.shift() ?? found()),
        typeHid: jest.fn(async () => ({ success: true })),
        raise: jest.fn(async () => ({ raised: true, changed: false })),
        ...over
    };
}

const opsOf = (d: TextEntryDeps): string[] =>
    (d.runOp as jest.Mock).mock.calls.map((c) => (c[0] as InputOp).kind);

describe("enterText", () => {
    it("writes through onChangeText and verifies the exact string", async () => {
        const d = deps([found(), found({ value: "hello" }), found({ value: "hello" })]);
        const r = await enterText({ text: "hello" }, d);
        expect(r).toMatchObject({ success: true, value: "hello", path: "react", verified: true });
        expect(r.retried).toBeFalsy();
    });

    it("retries once on a mismatch and succeeds", async () => {
        // The reproduced corruption is a reorder: CASEB landed as CSEBA.
        // No clear between attempts: setValue sets the whole value, so clearing
        // first is redundant (and on the native path, harmful).
        const d = deps([
            found(),
            found({ value: "CASEB" }),
            found({ value: "CSEBA" }),
            found({ value: "CASEB" }),
            found({ value: "CASEB" })
        ]);
        const r = await enterText({ text: "CASEB" }, d);
        expect(r).toMatchObject({ success: true, value: "CASEB", retried: true, verified: true });
        expect(opsOf(d)).not.toContain("clear");
    });

    it("fails hard when the mismatch survives the retry", async () => {
        const d = deps([
            found(),
            found({ value: "CASEB" }),
            found({ value: "CSEBA" }),
            found({ value: "CASEB" }),
            found({ value: "CSEBA" })
        ]);
        const r = await enterText({ text: "CASEB" }, d);
        expect(r.success).toBe(false);
        expect(r.sent).toBe("CASEB");
        expect(r.landed).toBe("CSEBA");
        expect(r.verified).toBe(false);
    });

    it("never accepts a reorder as success", async () => {
        const d = deps([found(), found({ value: "CSEBA" }), found({ value: "CSEBA" })]);
        const r = await enterText({ text: "CASEB" }, d);
        // Same length, same characters, non-empty — every loose check passes it.
        expect(r.success).toBe(false);
    });

    it("refuses when nothing is focused and no target was given", async () => {
        const d = deps([{ found: false, reason: "no focused TextInput", candidates: [] }]);
        const r = await enterText({ text: "x" }, d);
        expect(r.success).toBe(false);
        expect(r.error).toContain("no focused TextInput");
    });

    it("passes ambiguity and candidates straight through", async () => {
        const candidates = [
            { index: 0, component: "FormInput", label: "Title *", placeholder: "Type here", value: "", testID: "t" },
            { index: 1, component: "FormInput", label: "Goal", placeholder: "Type here", value: "", testID: "g" }
        ];
        const d = deps([{ found: false, ambiguous: true, reason: "2 inputs match", candidates }]);
        const r = await enterText({ text: "x", textMatch: "Type here" }, d);
        expect(r.success).toBe(false);
        expect(r.ambiguous).toBe(true);
        expect(r.candidates).toEqual(candidates);
    });

    // The screen can re-render between the resolve and the focus (a keyboard
    // raise is enough), so the second resolve misses where the first hit. That
    // path used to return the bare reason, leaving the caller with nothing to
    // re-target from — it then guessed again, which is the failure loop this
    // reproduces. Telemetry: 80% of "no TextInput matched" on 2.6.1 arrived
    // with no candidate list.
    it("keeps candidates when the target disappears between resolve and focus", async () => {
        const candidates = [
            { index: 0, component: "FormInput", label: "Email", placeholder: null, value: null, testID: "email" }
        ];
        const d = deps([
            found({ focused: false }),
            { found: false, reason: "no TextInput matched that target (1 input(s) mounted)", candidates, totalInputs: 1 }
        ]);
        const r = await enterText({ text: "x", testID: "email" }, d);
        expect(r.success).toBe(false);
        expect(r.error).toContain("no TextInput matched that target");
        expect(r.candidates).toEqual(candidates);
        expect(r.totalInputs).toBe(1);
    });

    it("focuses the target itself when it is not already focused", async () => {
        const d = deps([
            found({ focused: false }),
            found({ focused: true }),
            found({ value: "a@b" }),
            found({ value: "a@b" })
        ]);
        await enterText({ text: "a@b", testID: "email" }, d);
        expect(opsOf(d)).toContain("focus");
    });

    it("does not re-focus a field that already has focus", async () => {
        const d = deps([found({ focused: true }), found({ value: "x" }), found({ value: "x" })]);
        await enterText({ text: "x" }, d);
        expect(opsOf(d)).not.toContain("focus");
    });

    it("appends by default", async () => {
        const d = deps([found({ value: "ab" }), found({ value: "abcd" }), found({ value: "abcd" })]);
        await enterText({ text: "cd" }, d);
        const setCall = (d.runOp as jest.Mock).mock.calls.find(
            (c) => (c[0] as InputOp).kind === "setValue"
        );
        expect((setCall![0] as { value: string }).value).toBe("abcd");
    });

    it("replaces when asked", async () => {
        const d = deps([found({ value: "ab" }), found({ value: "cd" }), found({ value: "cd" })]);
        await enterText({ text: "cd", replace: true }, d);
        const setCall = (d.runOp as jest.Mock).mock.calls.find(
            (c) => (c[0] as InputOp).kind === "setValue"
        );
        expect((setCall![0] as { value: string }).value).toBe("cd");
    });

    it("restores the previous value when a replace write fails", async () => {
        const d = deps([
            found({ value: "original" }),
            found({ ok: false, via: "no onChangeText (uncontrolled input)" }),
            found({ value: "original" })
        ]);
        const r = await enterText({ text: "new", replace: true }, d);
        expect(r.success).toBe(false);
        expect(r.error).toContain("restored");
        const written = (d.runOp as jest.Mock).mock.calls
            .filter((c) => (c[0] as InputOp).kind === "setValue")
            .map((c) => (c[0] as { value: string }).value);
        expect(written).toContain("original");
    });

    it("says so when the previous value could not be restored", async () => {
        const d = deps([
            found({ value: "original" }),
            found({ ok: false, via: "write failed" }),
            { found: false, reason: "gone" }
        ]);
        const r = await enterText({ text: "new", replace: true }, d);
        expect(r.error).toContain("COULD NOT be restored");
    });

    it("never lets a keyboard-raise failure fail the call", async () => {
        const d = deps([found(), found({ value: "hi" }), found({ value: "hi" })], {
            raise: jest.fn(async () => ({ raised: false, changed: false, reason: "osascript error 1002" }))
        });
        const r = await enterText({ text: "hi" }, d);
        expect(r.success).toBe(true);
        expect(r.keyboard).toMatchObject({ raised: false, reason: "osascript error 1002" });
    });

    it("raises the keyboard only after the text is in", async () => {
        const d = deps([found(), found({ value: "hi" }), found({ value: "hi" })]);
        await enterText({ text: "hi" }, d);
        expect(d.raise).toHaveBeenCalled();
        // Ordering matters: the raise is a convenience, never a precondition.
        const raiseOrder = (d.raise as jest.Mock).mock.invocationCallOrder[0];
        const lastOp = (d.runOp as jest.Mock).mock.invocationCallOrder.slice(-1)[0];
        expect(raiseOrder).toBeGreaterThan(lastOp);
    });

    it("leaves the keyboard alone when no raise is supplied", async () => {
        // The iOS raise activates Simulator and takes the developer's keyboard focus, so it is opt-in.
        const d = deps([found(), found({ value: "hi" }), found({ value: "hi" })], { raise: undefined });
        const r = await enterText({ text: "hi" }, d);
        expect(r).toMatchObject({ success: true, verified: true });
        expect(r.keyboard).toBeUndefined();
    });

    it("reports verified:false for an uncontrolled field with no accessibility read-back", async () => {
        // Without readNativeFields there is no way to see what landed, so the
        // write must be reported as unconfirmed rather than as a success.
        const d = deps([found({ controlled: false, hasOnChangeText: false, value: null })]);
        const r = await enterText({ text: "hi" }, d);
        expect(r.success).toBe(true);
        expect(r.verified).toBe(false);
        expect(r.error).toContain("uncontrolled");
    });

    it("uses setNativeProps for an uncontrolled field with NO handler", async () => {
        // Nothing to fire, so writing the native text directly is exact,
        // instant and Unicode-safe where HID is none of those.
        const d = deps([found({ controlled: false, hasOnChangeText: false, value: null })]);
        const r = await enterText({ text: "Привіт світ 世界" }, d);
        expect(r.path).toBe("native");
        expect(d.typeHid).not.toHaveBeenCalled();
        const ops = (d.runOp as jest.Mock).mock.calls.map((c) => (c[0] as InputOp).kind);
        expect(ops).toContain("setNative");
    });

    it("switches an uncontrolled+handler field to setNativeProps for non-ASCII", async () => {
        // HID has no keycode for these, so faithfulness is not on offer; the
        // resolver's setNative also fires onChangeText, so the app still gets it.
        for (const text of ["Привіт", "世界", "Señor", "aeñ"]) {
            const d = deps([found({ controlled: false, hasOnChangeText: true, value: null })]);
            const r = await enterText({ text }, d);
            expect(r.path).toBe("native");
            expect(d.typeHid).not.toHaveBeenCalled();
        }
    });

    it("keeps HID for plain ASCII, including symbols", async () => {
        const d = deps([found({ controlled: false, hasOnChangeText: true, value: null })]);
        const r = await enterText({ text: "a@b.com #1 {ok}" }, d);
        expect(r.path).toBe("hid");
    });

    it("keeps HID when an uncontrolled field HAS a handler", async () => {
        // setNativeProps would set the text without firing onChangeText, so the
        // field would show text the app never received.
        const d = deps([found({ controlled: false, hasOnChangeText: true, value: null })]);
        const r = await enterText({ text: "Alice" }, d);
        expect(r.path).toBe("hid");
        const ops = (d.runOp as jest.Mock).mock.calls.map((c) => (c[0] as InputOp).kind);
        expect(ops).not.toContain("setNative");
    });

    it("uses HID even when an uncontrolled field carries an onChangeText", async () => {
        // The test app's uncontrolled inputs pass `onChangeText={() => {}}`.
        // Branching on the handler would take the React path, call the no-op,
        // read back null, and report the text "landed differently than sent" —
        // reproduced on device before this branch keyed on `controlled`.
        const d = deps([found({ controlled: false, hasOnChangeText: true, value: null })]);
        const r = await enterText({ text: "Alice", testID: "name-input" }, d);
        expect(r.path).toBe("hid");
        expect(r.success).toBe(true);
        expect(r.verified).toBe(false);
        expect(d.typeHid).toHaveBeenCalledWith("Alice");
    });

    it("clears first on replace when the prior text could not be read", async () => {
        // HID appends at the caret. An uncontrolled iOS field the accessibility
        // tree cannot resolve leaves `previous` empty because nothing was read,
        // not because the field was empty — skipping the clear on that turned
        // every replace into an append and built up garbage across calls.
        const d = deps([found({ controlled: false, hasOnChangeText: true, value: null })], {
            readNativeFields: jest.fn(async () => ({ fields: [{ id: null, text: "old", focused: false }, { id: null, text: "other", focused: false }] }))
        });
        const r = await enterText({ text: "Alice", replace: true }, d);
        expect(r.path).toBe("hid");
        expect(opsOf(d)).toContain("clear");
        expect(d.typeHid).toHaveBeenCalledWith("Alice");
    });

    it("verifies an uncontrolled write by the text that landed when the tree reshaped", async () => {
        // Two fields before, three after (the keyboard's own field mounted), so
        // the index-aligned diff identifies nothing. Exactly one field holds
        // what was written, and none did before: that is the field.
        let call = 0;
        const d = deps([found({ controlled: false, hasOnChangeText: true, value: null })], {
            readNativeFields: jest.fn(async () => {
                call += 1;
                return call === 1
                    ? { fields: [{ id: null, text: "", focused: false }, { id: null, text: "x", focused: false }] }
                    : { fields: [{ id: null, text: "x", focused: false }, { id: null, text: "Alice", focused: false }, { id: null, text: "", focused: false }] };
            })
        });
        const r = await enterText({ text: "Alice", replace: true }, d);
        expect(r).toMatchObject({ success: true, verified: true, value: "Alice" });
    });

    it("does not clear a field to retry an append whose prior text was unreadable", async () => {
        // `desired` is predicted from an empty field, so a correct append reads
        // as a mismatch. The retry clears first (HID appends at the caret), so
        // it would destroy the text the caller asked to append to.
        let call = 0;
        const d = deps([found({ controlled: false, hasOnChangeText: true, value: null })], {
            readNativeFields: jest.fn(async () => {
                call += 1;
                return call === 1
                    ? { fields: [{ id: null, text: "", focused: false }, { id: null, text: "", focused: false }] }
                    : { fields: [{ id: null, text: "notesAlice", focused: false }, { id: null, text: "", focused: false }] };
            })
        });
        const r = await enterText({ text: "Alice" }, d);
        expect(r).toMatchObject({ success: true, verified: true, value: "notesAlice" });
        expect(r.retried).toBeFalsy();
        expect(opsOf(d)).not.toContain("clear");
    });

    it("never reports an uncontrolled write as a mismatch", async () => {
        const d = deps([found({ controlled: false, hasOnChangeText: true, value: null })]);
        const r = await enterText({ text: "Alice" }, d);
        expect(r.sent).toBeUndefined();
        expect(r.landed).toBeUndefined();
    });
});

// A currency or similar masked field decorates the value it was given. The
// requested text IS in the field; reporting that as a failure sent the caller
// retrying a write that had already landed. 4 of the 5 mismatches on 2.6.1
// were exactly this ("10" -> "$10").
describe("fields that decorate the value they were given", () => {
    // A masked field reports its decorated value on every read, including the
    // one after the retry — so the read-back is fixed, not queued.
    const landing = (landed: string): TextEntryDeps => {
        let first = true;
        return deps([], {
            runOp: jest.fn(async () => {
                if (first) {
                    first = false;
                    return found();
                }
                return found({ value: landed });
            })
        });
    };

    it.each([
        ["10", "$10"],
        ["5.00", "$5.00"],
        ["55.55", "$55.55"],
        ["1.00", "$1.00"],
        ["1234", "1234%"]
    ])("accepts %s landing as %s", async (sent, landed) => {
        const r = await enterText({ text: sent }, landing(landed));
        expect(r.success).toBe(true);
        expect(r.value).toBe(landed);
        expect(r.error).toBeUndefined();
    });

    // Telemetry 30d to 2026-12-14: inserted formatting was almost always a display mask the agent moved past, so it lands as formatted with a note instead of failing.
    it.each([
        ["11988887777", "(11) 98888-7777"],
        ["1234567", "1,234,567"]
    ])("accepts the display mask %s -> %s as formatted, with a note", async (sent, landed) => {
        const d = landing(landed);
        const r = await enterText({ text: sent }, d);
        expect(r).toMatchObject({ success: true, verified: true, formatted: true, value: landed });
        expect(r.note).toContain("display mask");
        expect(r.retried).toBeFalsy();
        expect(r.error).toBeUndefined();
    });

    // A cents field ("3700" -> "37.00") has the same shape and cannot be told apart, so the note names the reinterpretation.
    it("accepts the cents-shaped case with the same note", async () => {
        const r = await enterText({ text: "3700" }, landing("37.00"));
        expect(r).toMatchObject({ success: true, verified: true, formatted: true, value: "37.00" });
        expect(r.note).toContain("reinterpreted");
        expect(r.note).toContain("check the app's state");
    });

    it("leaves the note off a plain decoration", async () => {
        const r = await enterText({ text: "10" }, landing("$10"));
        expect(r.note).toBeUndefined();
    });

    it("still fails on the HID reorder that motivated the exact comparison", async () => {
        const r = await enterText({ text: "CASEB" }, landing("CSEBA"));
        expect(r.success).toBe(false);
    });

    it("still fails when nothing landed", async () => {
        const r = await enterText({ text: "5.90" }, landing(""));
        expect(r.success).toBe(false);
    });
});

describe("isHidTypeable", () => {
    it("accepts printable ASCII", () => {
        expect(isHidTypeable("Alice in Wonderland")).toBe(true);
        expect(isHidTypeable("a@b.com !#$%^&*()_+-={}[]|\\:\";'<>?,./`~")).toBe(true);
        expect(isHidTypeable("")).toBe(true);
    });

    it("rejects Cyrillic, CJK and emoji", () => {
        expect(isHidTypeable("Привіт")).toBe(false);
        expect(isHidTypeable("世界")).toBe(false);
        expect(isHidTypeable("🎉")).toBe(false);
    });

    it("rejects Spanish accents, which look Latin but have no keycode", () => {
        // The easy one to miss: the text is otherwise ASCII.
        expect(isHidTypeable("Señor")).toBe(false);
        expect(isHidTypeable("á")).toBe(false);
        expect(isHidTypeable("über")).toBe(false);
    });
});

describe("append and replace on an uncontrolled field", () => {
    const nativeDeps = (fields: Array<{ id: string | null; text: string | null; focused: boolean }>) => ({
        readNativeFields: jest.fn(async () => ({ fields }))
    });

    it("reads the prior text from accessibility so append does not behave as replace", async () => {
        // target.value is always null for an uncontrolled field, so treating it
        // as "" made append overwrite — and the retry then cleared the field,
        // making the wrong answer verify clean.
        const d = deps([found({ controlled: false, hasOnChangeText: true, testID: "f", value: null })], {
            ...nativeDeps([{ id: "f", text: "abc", focused: true }])
        });
        await enterText({ text: "de", testID: "f" }, d);
        expect(d.typeHid).toHaveBeenCalledWith("de");
    });

    it("clears before an HID replace, since typing appends at the caret", async () => {
        const d = deps([found({ controlled: false, hasOnChangeText: true, testID: "f", value: null })], {
            ...nativeDeps([{ id: "f", text: "old", focused: true }])
        });
        await enterText({ text: "new", testID: "f", replace: true }, d);
        const ops = (d.runOp as jest.Mock).mock.calls.map((c) => (c[0] as InputOp).kind);
        expect(ops).toContain("clear");
        // After a clear the caret is at the start, so the full value is typed.
        expect(d.typeHid).toHaveBeenCalledWith("new");
    });

    it("does not clear when the field is already empty", async () => {
        // The read must reflect the write, or verification mismatches and the
        // retry clears — which would mask what this test is checking.
        let call = 0;
        const d = deps([found({ controlled: false, hasOnChangeText: true, testID: "f", value: null })], {
            readNativeFields: jest.fn(async () => ({
                fields: [{ id: "f", text: call++ === 0 ? "" : "new", focused: true }]
            }))
        });
        const r = await enterText({ text: "new", testID: "f", replace: true }, d);
        expect(r.verified).toBe(true);
        const ops = (d.runOp as jest.Mock).mock.calls.map((c) => (c[0] as InputOp).kind);
        expect(ops).not.toContain("clear");
    });
});

describe("a numeric keyboard is a restriction on the USER, not on the write", () => {
    // Verified on an iPhone Air simulator against the test app's numeric-input
    // (keyboardType="number-pad"): input_text wrote "abc" and the field's own
    // onChangeText received "abc". Neither write path goes through the
    // on-screen keyboard, so the field cannot refuse what it displays.
    it("notes text the field's own keyboard could not have produced", () => {
        expect(keyboardTypeNote("number-pad", "abc")).toContain("could not have entered");
        expect(keyboardTypeNote("decimal-pad", "12a3")).toContain("decimal-pad");
    });

    it("says nothing about digits, or about a keyboard that takes letters", () => {
        expect(keyboardTypeNote("number-pad", "4815")).toBe("");
        expect(keyboardTypeNote("email-address", "a@b.c")).toBe("");
        expect(keyboardTypeNote(null, "abc")).toBe("");
    });

    it("does not retry a field that is simply full", async () => {
        // maxLength truncates every attempt identically, and the HID retry
        // CLEARS the field first — so retrying destroys the box's content to
        // land the same character again. Verified against the test app's
        // maxLength={1} otp-input with "512210".
        const d = deps([found({
            controlled: false, hasOnChangeText: true, testID: "otp", value: null, maxLength: 1
        })], {
            readNativeFields: jest.fn(async () => ({ fields: [{ id: "otp", text: "5", focused: true }] }))
        });
        const r = await enterText({ text: "512210", testID: "otp", replace: true }, d);
        expect(r.success).toBe(false);
        expect(r.retried).toBeFalsy();
        expect(r.error).toContain("maxLength is 1");
    });
});

describe("field transforms vs. real corruption", () => {
    it("accepts the case the field applied itself", () => {
        // RN defaults autoCapitalize to "sentences": every uncontrolled field
        // turns a typed "abc" into "Abc". Reproduced on the test app's
        // name-input once the placeholder bug stopped hiding it.
        expect(isFieldTransform("abc", "Abc")).toBe(true);
    });

    it("accepts autocorrect respacing", () => {
        expect(isFieldTransform("50 000", "50000")).toBe(true);
    });

    it("still rejects the HID reorder it exists to catch", () => {
        expect(isFieldTransform("CASEB", "CSEBA")).toBe(false);
    });

    it("still rejects a value the field reinterpreted", () => {
        // The test app's cents-input: "3700" means 37.00, a different number.
        expect(isFieldTransform("3700", "37.00")).toBe(false);
        // A phone mask inserts characters, so it cannot be told apart from the
        // above by the digits alone — it stays a mismatch.
        expect(isFieldTransform("5551234567", "(555) 123-4567")).toBe(false);
    });

    it("names both readings of an inserted-formatting mismatch", () => {
        const phone = diagnoseMismatch("5551234567", "(555) 123-4567");
        expect(phone).toContain("display mask");
        expect(phone).toContain("reinterpreted");
        // The cents field produces the same shape, which is exactly why the
        // message hands the decision to the caller instead of guessing.
        expect(diagnoseMismatch("3700", "37.00")).toContain("read the app's own state");
    });

    it("isInsertedFormattingOnly matches only formatting inserted around the same characters", () => {
        expect(isInsertedFormattingOnly("11988887777", "(11) 98888-7777")).toBe(true);
        expect(isInsertedFormattingOnly("3700", "37.00")).toBe(true);
        expect(isInsertedFormattingOnly("CASEB", "CSEBA")).toBe(false);
        expect(isInsertedFormattingOnly("37.00", "3700")).toBe(false);
        expect(isInsertedFormattingOnly("", "--")).toBe(false);
    });

    it("says nothing of the sort when characters were actually lost", () => {
        expect(diagnoseMismatch("CASEB", "CSEBA")).not.toContain("display mask");
        expect(diagnoseMismatch("abc", "")).not.toContain("display mask");
    });

    it("names the keyboard layout when ASCII came back as another script", () => {
        // A Cyrillic simulator layout turns "testing" into "Еуіештп" with no
        // error anywhere, and a bare "landed differently" sends the reader
        // looking for a bug in the app's validation.
        const d = diagnoseMismatch("testing", "Еуіештп");
        expect(d).toContain("Cyrillic");
        expect(d).toContain("active keyboard");
        expect(d).toContain("Nothing is wrong with the field");
    });

    it("does not blame the layout when the text sent was not ASCII to begin with", () => {
        expect(diagnoseMismatch("привет", "привет!")).not.toContain("active keyboard");
    });

    it("names a truncation instead of calling it a corruption", () => {
        expect(diagnoseMismatch("512210", "5")).toContain("maxLength");
    });
});

describe("an iOS placeholder read back as the field's text", () => {
    // Reproduced on an iPhone Air simulator against the test app's name-input
    // (placeholder "Enter name", empty): the append read the placeholder as the
    // prior text, the retry cleared the field and typed "Enter nameabc", and
    // the app's own onChangeText confirmed it received that string — while the
    // call reported "verified".
    const placeholderDeps = (text: string) =>
        deps([found({ controlled: false, hasOnChangeText: true, testID: "f", value: null, placeholder: "Enter name" })], {
            readNativeFields: jest.fn(async () => ({
                fields: [{ id: "f", text, focused: true, secure: false }]
            }))
        });

    it("does not prepend the placeholder to an append", async () => {
        const d = placeholderDeps("Enter name");
        await enterText({ text: "abc", testID: "f" }, d);
        expect(d.typeHid).toHaveBeenCalledWith("abc");
        expect(d.typeHid).not.toHaveBeenCalledWith("Enter nameabc");
    });

    it("reads a cleared field as empty instead of failing the clear", async () => {
        // An emptied field reports its placeholder again, which compared
        // unequal to "" and failed a replace that had worked.
        const d = placeholderDeps("Enter name");
        const r = await enterText({ text: "", testID: "f", replace: true }, d);
        expect(r.success).toBe(true);
        expect(r.verified).toBe(true);
    });
});

describe("a masked (secureTextEntry) field", () => {
    // Reproduced on an iPhone Air simulator against the test app's
    // password-input: iOS reports AXValue "•••••••" with subrole
    // AXSecureTextField. Read as prior text, that made `desired` bullets +
    // text, which nothing can match — so the retry cleared the field and typed
    // the bullets in for real, then failed the call anyway.
    const secureDeps = () =>
        deps([found({ controlled: false, hasOnChangeText: true, testID: "pw", value: null })], {
            readNativeFields: jest.fn(async () => ({
                fields: [{ id: "pw", text: "•••••••••••", focused: true, secure: true }]
            }))
        });

    it("types only what was asked, never the mask it read back", async () => {
        const d = secureDeps();
        await enterText({ text: "password123", testID: "pw" }, d);
        expect(d.typeHid).toHaveBeenCalledWith("password123");
        expect(d.typeHid).toHaveBeenCalledTimes(1);
    });

    it("succeeds as unverified rather than failing on the mask", async () => {
        const d = secureDeps();
        const r = await enterText({ text: "password123", testID: "pw" }, d);
        expect(r.success).toBe(true);
        expect(r.verified).toBe(false);
        expect(r.error).toContain("masked");
        expect(opsOf(d)).not.toContain("clear");
    });

    it("still clears before a replace, since an unreadable field may hold text", async () => {
        const d = secureDeps();
        await enterText({ text: "password123", testID: "pw", replace: true }, d);
        expect(opsOf(d)).toContain("clear");
    });
});

describe("retry clearing", () => {
    it("does not clear before retrying a native write", async () => {
        // publicInstance.clear() races the setNativeProps that follows it, which
        // made every non-ASCII retry land empty on a real device. The native
        // path sets the whole value, so the clear was redundant anyway.
        const d = deps([found({ controlled: false, hasOnChangeText: false, testID: "f", value: null })], {
            readNativeFields: jest.fn(async () => ({ fields: [{ id: "f", text: "stale", focused: true }] }))
        });
        await enterText({ text: "Привіт", testID: "f", replace: true }, d);
        const ops = (d.runOp as jest.Mock).mock.calls.map((c) => (c[0] as InputOp).kind);
        expect(ops).toContain("setNative");
        expect(ops).not.toContain("clear");
    });

    it("still clears before retrying an HID write, which appends", async () => {
        const d = deps([found({ controlled: false, hasOnChangeText: true, testID: "f", value: null })], {
            readNativeFields: jest.fn(async () => ({ fields: [{ id: "f", text: "stale", focused: true }] }))
        });
        await enterText({ text: "abc", testID: "f", replace: true }, d);
        const ops = (d.runOp as jest.Mock).mock.calls.map((c) => (c[0] as InputOp).kind);
        expect(ops).toContain("clear");
    });
});

describe("resolving through a screen transition", () => {
    const miss = (reason = "no TextInput matched that target (1 input(s) mounted)"): InputResult => ({
        found: false,
        reason,
        candidates: [],
        totalInputs: 1
    });

    it("re-resolves a targeted miss once before failing", async () => {
        // The field mounts a beat after the tool looked: the fiber tree still
        // held the screen being navigated away from.
        const d = deps([miss(), found(), found({ value: "hi" }), found({ value: "hi" })],
            { delay: jest.fn(async () => {}) });
        const r = await enterText({ text: "hi", testID: "message-text-input" }, d);
        expect(r.success).toBe(true);
        expect(opsOf(d).filter((k) => k === "find")).toHaveLength(2);
    });

    it("gives up after the one retry", async () => {
        const d = deps([miss(), miss()], { delay: jest.fn(async () => {}) });
        const r = await enterText({ text: "hi", testID: "message-text-input" }, d);
        expect(r.success).toBe(false);
        expect(opsOf(d).filter((k) => k === "find")).toHaveLength(2);
    });

    it("does not wait on an ambiguous match — waiting cannot resolve a choice", async () => {
        const d = deps([{ found: false, ambiguous: true, reason: "2 inputs match this target" }],
            { delay: jest.fn(async () => {}) });
        const r = await enterText({ text: "hi", testID: "message-text-input" }, d);
        expect(r.success).toBe(false);
        expect(opsOf(d).filter((k) => k === "find")).toHaveLength(1);
    });

    it("does not retry an untargeted call — nothing has focus now and waiting will not change that", async () => {
        const d = deps([miss("no focused TextInput. Pass testID")], { delay: jest.fn(async () => {}) });
        const r = await enterText({ text: "hi" }, d);
        expect(r.success).toBe(false);
        expect(opsOf(d).filter((k) => k === "find")).toHaveLength(1);
    });
});

/**
 * The pin, end to end.
 *
 * Live sequence 2026-08-22: set cents-input to "42.50" by testID, then
 * {textMatch:"42.50", text:"99.00", replace:true}. The field ended up holding
 * "99.00" and the tool reported "no TextInput matched that target" — because
 * every op after the resolve re-derived the field from a predicate that the
 * write itself had just destroyed. 83 of the 145 bad_target failures in 7 days
 * are that shape.
 */
describe("pinning the resolved field across the write", () => {
    // A miniature resolver: a field that answers to its current value or its
    // placeholder, and to its native tag. The value predicate stops matching
    // the instant a write lands, exactly as the real one does.
    const app = (startValue: string, tag: number | null = 42, placeholder = "Cents") => {
        let current = startValue;
        let writes = 0;
        const queries: (InputQuery | undefined)[] = [];
        const runOp = jest.fn(async (op: InputOp, q?: InputQuery): Promise<InputResult> => {
            queries.push(q);
            const byTag = tag !== null && q?.nativeTag === tag;
            const byText = q?.textMatch != null && (current.includes(q.textMatch) || placeholder.includes(q.textMatch));
            if (q !== undefined && !byTag && !byText) {
                return { found: false, reason: "no TextInput matched that target", candidates: [], totalInputs: 1 };
            }
            if (op.kind === "setValue" || op.kind === "setNative") {
                current = op.value;
                writes += 1;
            }
            if (op.kind === "clear") {
                current = "";
                writes += 1;
            }
            return found({ nativeTag: tag, value: current });
        });
        return { runOp: runOp as TextEntryDeps["runOp"], queries, writes: () => writes, value: () => current };
    };

    it("writes ONCE and verifies, where the same call used to report a targeting miss", async () => {
        const a = app("42.50");
        const d = deps([], { runOp: a.runOp });
        const r = await enterText({ text: "99.00", replace: true, textMatch: "42.50" }, d);

        expect(r).toMatchObject({ success: true, value: "99.00", verified: true });
        // The one assertion that matters: the double mutation is what damages a
        // user's app state, and a retry is a second write into a live field.
        expect(a.writes()).toBe(1);
        expect(r.retried).toBeFalsy();
        expect(a.value()).toBe("99.00");
    });

    it("carries the tag on every op after the resolve, and never on the resolve itself", async () => {
        const a = app("42.50");
        await enterText({ text: "99.00", replace: true, textMatch: "42.50" }, deps([], { runOp: a.runOp }));

        expect(a.queries[0]?.nativeTag).toBeUndefined();
        expect(a.queries.slice(1).length).toBeGreaterThan(0);
        expect(a.queries.slice(1).every((q) => q?.nativeTag === 42)).toBe(true);
    });

    it("reports UNVERIFIED rather than mutating twice when there is no tag to pin", async () => {
        // The field exposes no native tag, so the pin is unavailable and the
        // read-back re-resolves with the dead predicate. A miss there is
        // "unknown", not "empty" — the honest answer is an unverified success,
        // and crucially still ONE write.
        const a = app("42.50", null);
        const r = await enterText({ text: "99.00", replace: true, textMatch: "42.50" }, deps([], { runOp: a.runOp }));

        expect(r).toMatchObject({ success: true, verified: false });
        expect(r.error).toContain("could not be read back");
        expect(a.writes()).toBe(1);
        expect(a.value()).toBe("99.00");
    });

    it("leaves a placeholder-matched target behaving exactly as before", async () => {
        // A write does not invalidate a placeholder, so this path was never
        // broken and must not change.
        const a = app("42.50");
        const d = deps([], { runOp: a.runOp });
        const r = await enterText({ text: "99.00", replace: true, textMatch: "Cents" }, d);

        expect(r).toMatchObject({ success: true, value: "99.00", verified: true });
        expect(a.writes()).toBe(1);
        expect(r.retried).toBeFalsy();
    });
});

describe("enterText on a physical iPhone (keystrokeReadBackOnly)", () => {
    const uncontrolled = (over: Partial<Extract<InputResult, { found: true }>> = {}) =>
        found({ controlled: false, value: null, testID: "f", ...over });

    it("verifies typed text against RN's own record of it", async () => {
        let text = "";
        const d = deps([uncontrolled(), uncontrolled()], {
            typeHid: jest.fn(async (t: string) => { text += t; return { success: true }; }),
            readNativeFields: jest.fn(async () => ({ fields: [{ id: "f", text, focused: true }] })),
            keystrokeReadBackOnly: true
        });
        const r = await enterText({ text: "abc", testID: "f" }, d);
        expect(r).toMatchObject({ success: true, path: "hid", verified: true, value: "abc" });
    });

    it("reports a setNativeProps write unverified instead of comparing it to a stale read", async () => {
        // Non-ASCII cannot be typed, so it is set natively. lastNativeText never sees that,
        // and comparing against it would retry a write that had landed.
        const readNativeFields = jest.fn(async () => ({ fields: [{ id: "f", text: "", focused: true }] }));
        const d = deps([uncontrolled(), uncontrolled(), uncontrolled()], { readNativeFields, keystrokeReadBackOnly: true });
        const r = await enterText({ text: "Привіт", testID: "f" }, d);
        expect(r).toMatchObject({ success: true, path: "native", verified: false });
        expect(r.retried).toBeFalsy();
        expect(r.error).toMatch(/physical iPhone/);
    });
});

describe("an empty screen, right after a tap or a launch", () => {
    // 18 "no TextInput found on screen" failures, many 0.5s after a tap that started a screen transition.
    const empty: InputResult = { found: false, reason: "no TextInput found on screen", totalInputs: 0 };

    it("re-resolves once, even untargeted, before failing", async () => {
        const delay = jest.fn(async (_ms: number) => {});
        const d = deps([empty, found(), found({ value: "hi" }), found({ value: "hi" })], { delay });
        const r = await enterText({ text: "hi" }, d);
        expect(r.success).toBe(true);
        const waited = delay.mock.calls[0][0] as number;
        expect(waited).toBeGreaterThanOrEqual(500);
        expect(waited).toBeLessThanOrEqual(800);
    });

    it("points at native: true when the screen still has no RN input", async () => {
        const d = deps([empty, empty], { delay: jest.fn(async () => {}) });
        const r = await enterText({ text: "hi" }, d);
        expect(r.success).toBe(false);
        expect(r.error).toContain("native: true");
    });
});

describe("failure kinds", () => {
    const quick = { delay: jest.fn(async () => {}) };

    it("tags a target nothing answers to as bad_arguments", async () => {
        const miss: InputResult = { found: false, reason: "no TextInput matched that target", badTarget: true, candidates: [], totalInputs: 2 };
        const r = await enterText({ text: "hi", testID: "nope" }, deps([miss, miss], quick));
        expect(r.failureKind).toBe("bad_arguments");
    });

    it("tags an ambiguous target and an out-of-range index as bad_arguments", async () => {
        const amb = await enterText({ text: "hi", testID: "x" }, deps([{ found: false, ambiguous: true, reason: "2 inputs match this target" }], quick));
        expect(amb.failureKind).toBe("bad_arguments");
        const idx = await enterText({ text: "hi", testID: "x", index: 3 }, deps([{ found: false, matchedOnly: true, reason: "index 3 is out of range" }], quick));
        expect(idx.failureKind).toBe("bad_arguments");
    });

    it("forwards the evaluation's own failure kind", async () => {
        const dead: InputResult = { found: false, reason: "No apps connected", failureKind: "no_apps_connected" };
        const r = await enterText({ text: "hi", testID: "x" }, deps([dead, dead], quick));
        expect(r.failureKind).toBe("no_apps_connected");
    });

    it("leaves a no-focus miss untagged", async () => {
        const r = await enterText({ text: "hi" }, deps([{ found: false, reason: "no focused TextInput", candidates: [], totalInputs: 2 }], quick));
        expect(r.failureKind).toBeUndefined();
    });
});

describe("keystrokes only into the field that holds focus (telemetry 30d to 2026-12-14)", () => {
    const pw = (over: Partial<Extract<InputResult, { found: true }>> = {}) => found({
        controlled: false, hasOnChangeText: true, value: null,
        allInputs: [
            { index: 0, component: null, label: "Email", placeholder: null, value: "a@b.test", testID: null },
            { index: 1, component: null, label: "Password", placeholder: null, value: null, testID: null }
        ],
        ...over
    });
    // Answers by op kind; `native` flips once setNative has run, so the read-back can see the React write.
    function byKind(target: InputResult, focus: InputResult = found()) {
        const state = { native: false };
        const runOp = jest.fn(async (op: InputOp) => {
            if (op.kind === "setNative") state.native = true;
            return op.kind === "find" ? target : op.kind === "focus" ? focus : found();
        });
        return { state, runOp };
    }

    it("writes through React when the read-back holds another input's text, instead of retrying keystrokes", async () => {
        const { state, runOp } = byKind(pw());
        const d = deps([], {
            runOp,
            readNativeFields: jest.fn(async () => ({
                fields: state.native ? [{ id: null, text: "a@b.test", focused: false }, { id: null, text: "7e3aab", focused: true }] : [{ id: null, text: "a@b.test", focused: true }]
            })),
            delay: jest.fn(async () => {})
        });
        const r = await enterText({ text: "7e3aab", textMatch: "Password", replace: true }, d);
        expect(r).toMatchObject({ success: true, path: "native", verified: true, value: "7e3aab" });
        expect(r.note).toContain("different field");
        expect(r.retried).toBeFalsy();
        expect(d.typeHid).toHaveBeenCalledTimes(1);
    });

    it("reports unverified, not a mismatch, when the read-back keeps finding the other field", async () => {
        const { runOp } = byKind(pw());
        const d = deps([], {
            runOp,
            readNativeFields: jest.fn(async () => ({ fields: [{ id: null, text: "a@b.test", focused: true }] })),
            delay: jest.fn(async () => {})
        });
        const r = await enterText({ text: "7e3aab", textMatch: "Password", replace: true }, d);
        expect(r).toMatchObject({ success: true, path: "native", verified: false });
        expect(r.sent).toBeUndefined();
    });

    it("does not type when another field holds native focus", async () => {
        const { state, runOp } = byKind(pw({ testID: "pw" }));
        const d = deps([], {
            runOp,
            readNativeFields: jest.fn(async () => ({
                fields: [{ id: "email", text: "a@b.test", focused: true }, { id: "pw", text: state.native ? "secret" : "", focused: false }]
            }))
        });
        const r = await enterText({ text: "secret", testID: "pw", replace: true }, d);
        expect(d.typeHid).not.toHaveBeenCalled();
        expect(r).toMatchObject({ success: true, path: "native", verified: true });
    });

    it("re-focuses once, and writes through React when focus still did not take", async () => {
        const { runOp } = byKind(pw({ focused: false }), found({ focused: false }));
        const d = deps([], { runOp });
        const r = await enterText({ text: "secret", textMatch: "Password" }, d);
        expect(opsOf(d).filter((k) => k === "focus")).toHaveLength(2);
        expect(d.typeHid).not.toHaveBeenCalled();
        expect(r.path).toBe("native");
    });

    it("types once the re-focus takes", async () => {
        const d = deps([pw({ focused: false }), found({ focused: false }), found({ focused: true })]);
        const r = await enterText({ text: "secret", textMatch: "Password" }, d);
        expect(d.typeHid).toHaveBeenCalledWith("secret");
        expect(r.path).toBe("hid");
    });
});

describe("a keystroke failure falls back to the React write", () => {
    it("writes with setNativeProps+onChangeText when typeHid fails, and says so", async () => {
        const d = deps([found({ controlled: false, hasOnChangeText: true, value: null })], {
            typeHid: jest.fn(async () => ({ success: false, error: "no keystroke path to the physical iPhone" })),
            readNativeFields: jest.fn(async () => ({ fields: [{ id: null, text: "x", focused: true }] })),
            keystrokeReadBackOnly: true
        });
        const r = await enterText({ text: "hello", replace: true }, d);
        expect(r).toMatchObject({ success: true, path: "native", verified: false });
        expect(r.note).toContain("keystrokes failed (no keystroke path to the physical iPhone)");
        expect(opsOf(d)).toContain("setNative");
        expect(d.typeHid).toHaveBeenCalledTimes(1);
    });
});

describe("a keyboard layout that re-maps keystrokes falls back to the React write", () => {
    // The field reads `before` until keystrokes are typed, then the remapped text, then what React wrote once setNative has run.
    function remapping(before: string, remapped: string, written: string) {
        const state = { typed: false, native: false };
        const runOp = jest.fn(async (op: InputOp) => {
            if (op.kind === "setNative") state.native = true;
            return op.kind === "find" ? found({ controlled: false, hasOnChangeText: true, value: null, testID: "notes" }) : found();
        });
        const typeHid = jest.fn(async () => { state.typed = true; return { success: true }; });
        const readNativeFields = jest.fn(async () => ({ fields: [{ id: "notes", text: state.native ? written : state.typed ? remapped : before, focused: true }] }));
        return { runOp, typeHid, readNativeFields };
    }

    it("writes with setNativeProps+onChangeText once, instead of retrying keystrokes into the same layout", async () => {
        const { runOp, typeHid, readNativeFields } = remapping("", "Руда тщеуі", "hello notes");
        const d = deps([], { runOp, typeHid, readNativeFields, delay: jest.fn(async () => {}) });
        const r = await enterText({ text: "hello notes", testID: "notes" }, d);
        expect(r).toMatchObject({ success: true, path: "native", verified: true, value: "hello notes" });
        expect(r.note).toContain("re-mapped the keystrokes into Cyrillic");
        expect(r.retried).toBeFalsy();
        expect(d.typeHid).toHaveBeenCalledTimes(1);
        expect(opsOf(d)).not.toContain("clear");
    });

    it("leaves a non-Latin field alone: text already in that script is not a remap", async () => {
        const { runOp, typeHid, readNativeFields } = remapping("Привіт", "Привіт hi", "Привіт hi");
        const d = deps([], { runOp, typeHid, readNativeFields, delay: jest.fn(async () => {}) });
        await enterText({ text: " hi", testID: "notes" }, d);
        expect(opsOf(d)).not.toContain("setNative");
    });
});

describe("OTP boxes (telemetry 30d to 2026-12-14)", () => {
    // Six controlled one-character boxes at mount-order indexes 0..5, tags 10..15. `goneAfter` unmounts every box once that many are filled.
    function boxes(goneAfter = Infinity, maxLength: number | null = 1, spread = false) {
        const values = ["", "", "", "", "", ""];
        const filled = () => values.filter((v) => v !== "").length;
        const runOp = jest.fn(async (op: InputOp, q?: InputQuery): Promise<InputResult> => {
            if (filled() >= goneAfter) return { found: false, reason: "no TextInput found on screen", totalInputs: 0 };
            const i = q?.nativeTag != null ? q.nativeTag - 10 : q?.index ?? 0;
            if (op.kind === "setValue") {
                if (spread && op.value.length > 1) Array.from(op.value).forEach((c, k) => { values[i + k] = c; });
                else values[i] = op.value;
            }
            return found({
                nativeTag: 10 + i, value: values[i], maxLength, controlled: true,
                inputIndex: i, boxTags: maxLength === 1 ? [10, 11, 12, 13, 14, 15].slice(i) : [],
                allInputs: values.map((v, k) => ({ index: k, component: null, label: null, placeholder: null, value: v, testID: `otp-${k}` }))
            });
        });
        return { values, runOp };
    }

    it("writes one character into each box", async () => {
        const { values, runOp } = boxes();
        const r = await enterText({ text: "382915", testID: "otp-0" }, deps([], { runOp }));
        expect(values.join("")).toBe("382915");
        expect(r).toMatchObject({ success: true, verified: true, value: "382915", path: "react" });
        expect(r.note).toContain("each of 6 boxes");
    });

    it("stops with success when the boxes disappear mid-way", async () => {
        const { values, runOp } = boxes(3);
        const r = await enterText({ text: "382915", testID: "otp-0" }, deps([], { runOp, delay: jest.fn(async () => {}) }));
        expect(values.join("")).toBe("382");
        expect(r).toMatchObject({ success: true, verified: false });
        expect(r.note).toContain("filled 3 of 6");
    });

    it("keeps the maxLength diagnosis when there are not enough boxes", async () => {
        const d = deps([found({ controlled: true, value: "", maxLength: 1, inputIndex: 0, boxTags: [1, 2, 3, 4] }), found({ value: "3" }), found({ value: "3" })]);
        const r = await enterText({ text: "382915", testID: "otp-0" }, d);
        expect(r.success).toBe(false);
        expect(r.error).toContain("maxLength is 1");
    });

    it("accepts a whole code the app spread across its boxes itself", async () => {
        const { runOp } = boxes(Infinity, null, true);
        const r = await enterText({ text: "382915", testID: "otp-0" }, deps([], { runOp, delay: jest.fn(async () => {}) }));
        expect(r).toMatchObject({ success: true, verified: true, value: "382915" });
        expect(r.note).toContain("spread the code");
    });
});
