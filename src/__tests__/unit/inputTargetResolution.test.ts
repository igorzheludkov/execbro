import { afterEach, describe, expect, it } from "@jest/globals";
import { buildInputExpression, type InputQuery } from "../../core/inputTarget.js";

/**
 * Behavioural tests for the input_text targeting fixes driven by 30 days of telemetry to 2026-12-14: index ignored on a single match, predicates combined with AND, an exact-name tiebreak for textMatch, textMatch reaching the testID, and labels rendered outside the field's wrapper.
 *
 * Each runs the emitted resolver against a synthetic fiber tree, the same way inputTargetWrapperTestID.test.ts does.
 */

type Fiber = {
    type: unknown;
    memoizedProps?: Record<string, unknown>;
    stateNode?: unknown;
    child?: Fiber | null;
    sibling?: Fiber | null;
    return?: Fiber | null;
};

function node(type: unknown, props: Record<string, unknown>, children: Fiber[] = []): Fiber {
    const f: Fiber = { type, memoizedProps: props, child: children[0] ?? null, sibling: null, return: null };
    for (let i = 0; i < children.length; i++) {
        children[i].return = f;
        children[i].sibling = children[i + 1] ?? null;
    }
    return f;
}

/** A mounted field: host under an authored composite that owns onChangeText. `bare` drops the handler and the authored name, like a plain <TextInput />. */
function field(tag: number, props: Record<string, unknown> = {}, component = "Field", bare = false): Fiber {
    const host = node("RCTSinglelineTextInputView", props);
    host.stateNode = { canonical: { publicInstance: { __nativeTag: tag, isFocused: () => false } } };
    return bare ? node({ name: "TextInput" }, props, [host]) : node({ name: component }, { ...props, onChangeText: () => {} }, [host]);
}

const text = (s: string) => node({ name: "Text" }, { children: s }, [node("RCTText", { children: s })]);

function install(root: Fiber) {
    (globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
        renderers: new Map([[1, {}]]),
        getFiberRoots: () => new Set([{ current: root }])
    };
}

afterEach(() => {
    delete (globalThis as Record<string, unknown>).__REACT_DEVTOOLS_GLOBAL_HOOK__;
});

type Result = {
    found: boolean;
    nativeTag?: number | null;
    reason?: string;
    ambiguous?: boolean;
    allInputs?: Array<{ label: string | null }>;
    candidates?: Array<{ label: string | null }>;
};

async function find(query?: InputQuery): Promise<Result> {
    const expr = buildInputExpression({ kind: "find" }, query);
    return (await new Function(`return (${expr});`)()) as Result;
}

const screen = (...children: Fiber[]) => install(node({ name: "Screen" }, {}, [node("RCTView", {}, children)]));

describe("index on a target that matched one field", () => {
    it("ignores index=1 when the testID matches exactly one of three inputs", async () => {
        screen(field(1, { testID: "sign-in-name-input" }), field(2, { testID: "sign-in-email-input" }), field(3, { testID: "sign-in-password-input" }));
        const r = await find({ testID: "sign-in-email-input", index: 1 });
        expect(r.found).toBe(true);
        expect(r.nativeTag).toBe(2);
    });

    it("still reports an out-of-range index when two inputs match", async () => {
        screen(field(1, { placeholder: "Email" }), field(2, { placeholder: "Email again" }));
        const r = await find({ textMatch: "email", index: 5 });
        expect(r.found).toBe(false);
        expect(r.reason).toContain("is out of range");
    });

    it("resolves the sole mounted input for an untargeted out-of-range index", async () => {
        screen(field(7, { placeholder: "Search" }));
        const r = await find({ index: 3 });
        expect(r.found).toBe(true);
        expect(r.nativeTag).toBe(7);
    });

    it("indexes the inputs on screen for an untargeted index, not the focused ones", async () => {
        screen(field(1, { placeholder: "Name" }), field(2, { placeholder: "Email" }), field(3, { placeholder: "Phone" }));
        const r = await find({ index: 2 });
        expect(r.found).toBe(true);
        expect(r.nativeTag).toBe(3);
    });
});

describe("predicates combine with AND", () => {
    it("narrows component matches by textMatch", async () => {
        screen(field(1, { placeholder: "Your name" }, "AuthField"), field(2, { placeholder: "Paste the code from the email" }, "AuthField"));
        const r = await find({ component: "AuthField", textMatch: "code from the email" });
        expect(r.found).toBe(true);
        expect(r.nativeTag).toBe(2);
    });

    it("ignores a primitive component name next to textMatch instead of letting it filter", async () => {
        screen(field(1, { placeholder: "Sets" }, "Stepper"), field(2, { placeholder: "Result in reps" }, "Stepper"));
        const r = await find({ component: "TextInput", textMatch: "Result in reps" });
        expect(r.found).toBe(true);
        expect(r.nativeTag).toBe(2);
    });

    it("misses when component and textMatch each match a different field", async () => {
        screen(field(1, { placeholder: "Email" }, "EmailField"), field(2, { placeholder: "Password" }, "PasswordField"));
        const r = await find({ component: "EmailField", textMatch: "Password" });
        expect(r.found).toBe(false);
        expect(r.reason).toContain("no TextInput matched that target");
    });

    it("narrows testID matches by textMatch", async () => {
        screen(field(1, { testID: "row-input", placeholder: "Weight" }), field(2, { testID: "row-input", placeholder: "Reps" }));
        const r = await find({ testID: "row-input", textMatch: "reps" });
        expect(r.found).toBe(true);
        expect(r.nativeTag).toBe(2);
    });
});

describe("exact-name tiebreak for textMatch", () => {
    it("picks the field named exactly the query over one that merely contains it", async () => {
        screen(field(1, { placeholder: "Search by name, email or company" }), field(2, { placeholder: "Email" }));
        const r = await find({ textMatch: "email" });
        expect(r.found).toBe(true);
        expect(r.nativeTag).toBe(2);
    });

    it("leaves an explicit index authoritative", async () => {
        screen(field(1, { placeholder: "Search by name, email or company" }), field(2, { placeholder: "Email" }));
        const r = await find({ textMatch: "Email", index: 0 });
        expect(r.nativeTag).toBe(1);
    });

    it("still refuses a real two-way ambiguity with no exact name", async () => {
        screen(field(1, { placeholder: "Search equipment name" }), field(2, { placeholder: "Equipment name (optional)" }));
        const r = await find({ textMatch: "equipment name" });
        expect(r.found).toBe(false);
        expect(r.ambiguous).toBe(true);
    });
});

describe("textMatch reaching the testID", () => {
    it("matches a field whose only identifier is its testID", async () => {
        screen(field(1, { testID: "sign-in-email-input" }), field(2, { testID: "sign-in-password-input" }));
        expect((await find({ textMatch: "Email" })).nativeTag).toBe(1);
    });

    it("matches whole words of the testID only", async () => {
        screen(field(1, { testID: "username-input" }), field(2, { testID: "email-input" }));
        expect((await find({ textMatch: "name" })).found).toBe(false);
        expect((await find({ textMatch: "mail" })).found).toBe(false);
    });

    it("splits camelCase testIDs too", async () => {
        screen(field(1, { testID: "signInEmailInput" }), field(2, { testID: "signInPasswordInput" }));
        expect((await find({ textMatch: "password" })).nativeTag).toBe(2);
    });

    it("is only a fallback: a placeholder hit wins over a testID hit", async () => {
        screen(field(1, { testID: "email-input", placeholder: "Login" }), field(2, { placeholder: "Email" }));
        expect((await find({ textMatch: "email" })).nativeTag).toBe(2);
    });
});

describe("labels rendered outside the field's wrapper", () => {
    it("matches bare inputs by the Text the form renders before each", async () => {
        screen(
            text("Colonia"), field(1, {}, "", true),
            text("Codigo Postal"), field(2, {}, "", true),
            text("Numero ext"), field(3, {}, "", true)
        );
        expect((await find({ textMatch: "Codigo Postal" })).nativeTag).toBe(2);
        expect((await find({ textMatch: "Colonia" })).nativeTag).toBe(1);
        const all = await find({ textMatch: "Numero ext" });
        expect(all.nativeTag).toBe(3);
        expect(all.allInputs?.map((c) => c.label)).toEqual(["Colonia", "Codigo Postal", "Numero ext"]);
    });

    it("finds a label one level up, beside the field's own row", async () => {
        screen(
            node("RCTView", {}, [text("Password"), node("RCTView", {}, [field(1, {}, "", true)])]),
            node("RCTView", {}, [text("Confirm"), node("RCTView", {}, [field(2, {}, "", true)])])
        );
        expect((await find({ textMatch: "Password" })).nativeTag).toBe(1);
    });

    it("never takes the label of the field before it", async () => {
        // The second input has no label of its own; the Text before the first input belongs to the first.
        screen(text("Name"), field(1, {}, "", true), field(2, {}, "", true));
        const r = await find({ textMatch: "Name" });
        expect(r.found).toBe(true);
        expect(r.nativeTag).toBe(1);
        expect(r.allInputs?.map((c) => c.label)).toEqual(["Name", null]);
    });

    it("never labels the first field of a form with a heading outside the form", async () => {
        install(node({ name: "Screen" }, {}, [text("Create account"), node("RCTView", {}, [field(1, {}, "", true), field(2, {}, "", true)])]));
        const r = await find({ textMatch: "Create account" });
        expect(r.found).toBe(false);
    });

    it("reads a string label prop on an ancestor (react-native-paper outlined)", async () => {
        screen(
            node({ name: "PaperTextInput" }, { label: "Email" }, [node({ name: "TextInputOutlined" }, { label: "Email" }, [field(1, { placeholder: " ", testID: "text-input-outlined" }, "", true)])]),
            node({ name: "PaperTextInput" }, { label: "Password" }, [node({ name: "TextInputOutlined" }, { label: "Password" }, [field(2, { placeholder: " ", testID: "text-input-outlined" }, "", true)])])
        );
        expect((await find({ textMatch: "Password" })).nativeTag).toBe(2);
    });

    it("ignores a label prop that is not a string", async () => {
        screen(node({ name: "PaperTextInput" }, { label: { type: "Text" } }, [field(1, {}, "", true)]), field(2, { placeholder: "Other" }));
        const r = await find({ textMatch: "Text" });
        expect(r.found).toBe(false);
    });
});

describe("OTP box run and focus result", () => {
    // maxLength set on the inner host only, as a wrapper that does not forward it to its own props leaves it.
    const box = (tag: number, testID: string) => {
        const host = node("RCTSinglelineTextInputView", { testID, maxLength: 1 });
        host.stateNode = { canonical: { publicInstance: { __nativeTag: tag, isFocused: () => false, focus: () => {} } } };
        return node({ name: "OtpBox" }, { testID, onChangeText: () => {} }, [host]);
    };

    it("reports the field's mount-order index and the run of one-character boxes from it", async () => {
        screen(field(1, { placeholder: "Email" }), box(2, "otp-0"), box(3, "otp-1"), box(4, "otp-2"), field(5, { placeholder: "Note" }));
        const r = (await find({ testID: "otp-0" })) as Result & { inputIndex?: number; boxTags?: number[]; maxLength?: number | null };
        expect(r).toMatchObject({ found: true, inputIndex: 1, boxTags: [2, 3, 4], maxLength: 1 });
        const second = (await find({ index: 2 })) as Result & { boxTags?: number[] };
        expect(second).toMatchObject({ found: true, nativeTag: 3, boxTags: [3, 4] });
    });

    it("reports whether focus() took, not that it was asked for", async () => {
        screen(box(2, "otp-0"));
        const expr = buildInputExpression({ kind: "focus" }, { testID: "otp-0" });
        const r = (await new Function(`return (${expr});`)()) as { ok: boolean; focused: boolean };
        expect(r).toMatchObject({ ok: true, focused: false });
    });
});

describe("review fixes", () => {
    const focus = (f: Fiber) => { ((f.child as Fiber).stateNode as { canonical: { publicInstance: { isFocused: () => boolean } } }).canonical.publicInstance.isFocused = () => true; return f; };

    it("writes to the focused field when an untargeted index is given, not to a hidden screen's first input", async () => {
        screen(field(1, { placeholder: "Hidden screen" }), field(2, { placeholder: "Email" }), focus(field(3, { placeholder: "Password" })));
        const r = await find({ index: 0 });
        expect(r.nativeTag).toBe(3);
    });

    it("names the filter that excluded the field the testID matched, instead of doubting the testID", async () => {
        screen(field(1, { testID: "email" }, "EmailField"), field(2, { testID: "pw" }, "PasswordField"));
        const r = await find({ testID: "pw", component: "EmailField" });
        expect(r.found).toBe(false);
        expect(r.reason).toContain('testID "pw" matched 1 input(s) (index 1), but component "EmailField" excluded them');
        expect(r.reason).not.toContain("did you mean");
    });

    it("lets a testID naming one field win over a textMatch aimed at the value just replaced", async () => {
        screen(field(1, { testID: "price", value: "9.99" }), field(2, { testID: "qty", value: "1" }));
        expect((await find({ testID: "price", textMatch: "5.99" })).nativeTag).toBe(1);
    });

    it("keeps the testID miss message when the testID matches nothing", async () => {
        screen(field(1, { testID: "price-input" }), field(2, { testID: "qty-input" }));
        const r = await find({ testID: "price", textMatch: "5.99" });
        expect(r.found).toBe(false);
        expect(r.reason).toContain('did you mean testID "price-input"');
    });

    it("does not let a group wrapper's label prop label every field in it", async () => {
        screen(node({ name: "Group" }, { label: "Address" }, [field(1, {}, "", true), field(2, {}, "", true)]));
        const r = await find({ index: 0 });
        expect(r.allInputs?.map((c) => c.label)).toEqual([null, null]);
    });

    it("treats a sibling too deep to peek through as holding an input", async () => {
        let deep = field(1, {}, "", true);
        for (let i = 0; i < 16; i++) deep = node("RCTView", {}, [deep]);
        screen(node("RCTView", {}, [text("Street"), deep]), field(2, {}, "", true));
        const r = await find({ index: 0 });
        expect(r.allInputs?.[1].label).toBeNull();
    });

    it("does not take prose over 40 characters as a label", async () => {
        screen(text("Enter the address where the parcel should be delivered"), field(1, {}, "", true), field(2, { placeholder: "Other" }));
        const r = await find({ index: 0 });
        expect(r.allInputs?.[0].label).toBeNull();
    });
});

describe("inputs on hidden screens (a device check on 2026-12-14: the screen underneath had its own Email field)", () => {
    // A native-stack keeps the previous screen mounted, unfocused, under the current one.
    const stack = (under: Fiber[], current: Fiber[]) => install(node({ name: "Stack" }, {}, [
        node({ name: "SceneView" }, { focused: false }, [node("RCTView", {}, under)]),
        node({ name: "SceneView" }, { focused: true }, [node("RCTView", {}, current)])
    ]));

    it("resolves textMatch among the visible inputs, so the exact-name tiebreak still works", async () => {
        stack([field(1, { placeholder: "Email" })], [field(2, { placeholder: "Email" }), field(3, { placeholder: "Search by name, email or company" })]);
        expect((await find({ textMatch: "Email" })).nativeTag).toBe(2);
    });

    it("still reaches a field that only exists on a hidden screen", async () => {
        stack([field(1, { testID: "old-form-name" })], [field(2, { testID: "search" })]);
        expect((await find({ testID: "old-form-name" })).nativeTag).toBe(1);
    });

    it("treats the one visible input as the only input for an untargeted call", async () => {
        stack([field(1, { placeholder: "Email" })], [field(2, { placeholder: "Notes" })]);
        expect((await find()).nativeTag).toBe(2);
    });

    it("lists only the visible inputs on a miss", async () => {
        stack([field(1, { placeholder: "Email" })], [field(2, { placeholder: "Notes" }), field(3, { placeholder: "Title" })]);
        const r = await find({ textMatch: "Nope" });
        expect(r.found).toBe(false);
        expect(r.reason).toContain("2 input(s)");
    });

    it("keeps every input when the detector would hide them all", async () => {
        install(node({ name: "SceneView" }, { focused: false }, [node("RCTView", {}, [field(1, { placeholder: "Email" })])]));
        expect((await find()).nativeTag).toBe(1);
    });
});
