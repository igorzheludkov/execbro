import type { FailureKind } from "./errors.js";
import type { InputCandidate, InputOp, InputQuery, InputResult } from "./inputTarget.js";
import type { RaiseResult } from "./keyboardRaise.js";
import { resolveWrittenField, type NativeField, type NativeFieldsResult } from "./nativeInputValue.js";
import {
    diagnoseStaleness,
    inputIdentity,
    recordScreen,
    type StalenessVerdict
} from "./screenStaleness.js";
import { FORMATTING_INSERTED_NOTE, isInsertedFormattingOnly, scriptOf } from "./typedTextVerify.js";

export { isInsertedFormattingOnly };

export type EnterTextArgs = {
    /** The text to write. */
    text: string;
    testID?: string;
    component?: string;
    /** Matches value, placeholder, accessibilityLabel or the visible field label. */
    textMatch?: string;
    /** Choice among matches when a target is not unique. */
    index?: number;
    /** Replace the field's contents instead of appending. */
    replace?: boolean;
    device?: string;
};

/** How the text was written. See the branch in `write` for why each exists. */
export type WritePath = "react" | "hid" | "native" | "cdp";

export type TextEntryResult = {
    success: boolean;
    value?: string;
    path?: WritePath;
    /**
     * True only when the landed text was read back and matched — exactly, or
     * modulo the field's own decoration, in which case `formatted` is set too.
     */
    verified?: boolean;
    /**
     * The field decorated the requested text (a currency symbol, a unit, a
     * display mask). The write landed; `value` carries the field's rendering of it.
     */
    formatted?: boolean;
    retried?: boolean;
    /** Something true about the write that is neither success nor failure. */
    note?: string;
    keyboard?: RaiseResult;
    error?: string;
    sent?: string;
    landed?: string | null;
    ambiguous?: boolean;
    /** `candidates` holds what matched, not what is on screen. See InputMissing.matchedOnly. */
    matchedOnly?: boolean;
    candidates?: InputCandidate[];
    /** Total inputs mounted, so a capped candidate list cannot read as complete. */
    totalInputs?: number;
    /**
     * On a targeting miss: whether the screen moved under the agent. A miss
     * caused by someone using the app in parallel is not an input_text defect,
     * and must not be counted as one — see core/screenStaleness.ts.
     */
    staleness?: StalenessVerdict;
    /** Structured cause, forwarded to telemetry by the tool layer. */
    failureKind?: FailureKind;
};

/**
 * The two axes an `input_text` outcome is reported on, and whether it is worth
 * a failure artifact.
 *
 * Separated from the tool handler because the interesting part is this
 * classification, not the plumbing around it — and because the three-way
 * `meaningful` (true / false / no opinion) is exactly the distinction that was
 * lost when everything went through one success boolean.
 */
export type TextEntryAxes = {
    /** A write was attempted. `meaningful` means nothing without this. */
    wrote: boolean;
    /**
     * Did the text verifiably land? `undefined` when nothing was written —
     * a call that never wrote has no opinion, which is NOT the same as "no".
     */
    meaningful?: boolean;
    /** Which artifact to capture, or null when there is nothing worth seeing. */
    artifactOutcome: "failure" | "unmeaningful" | null;
};

export function textEntryAxes(r: TextEntryResult): TextEntryAxes {
    // A write was attempted exactly when a path was chosen. `verified` is the
    // only positive evidence the text is in the field; everything else —
    // mismatch, unreadable field — is an unconfirmed or wrong write.
    const wrote = r.path !== undefined;

    const isTargetingMiss = !r.success && !wrote && r.candidates !== undefined;
    const isMismatch = !r.success && wrote;
    // The gap this closes: these reported success and were counted as clean.
    const isUnverified = r.success && wrote && r.verified !== true;

    return {
        wrote,
        ...(wrote && { meaningful: r.verified === true }),
        artifactOutcome: isUnverified
            ? "unmeaningful"
            : isTargetingMiss || isMismatch
                ? "failure"
                : null
    };
}

/**
 * How long a targeted resolve waits before its one retry. Long enough for a
 * stack push/pop to commit (RN's default screen transition is ~350ms), short
 * enough that a genuine miss still answers fast.
 */
const RESOLVE_SETTLE_MS = 500;
const EMPTY_SCREEN_SETTLE_MS = 800;

export type TextEntryDeps = {
    runOp: (op: InputOp, query?: InputQuery, device?: string) => Promise<InputResult>;
    typeHid: (text: string) => Promise<{ success: boolean; error?: string }>;
    /**
     * Raises the software keyboard after the write. Absent unless the caller
     * asked for it: on iOS it activates Simulator, which steals the host's
     * window focus, so whatever the developer is typing lands in the simulator.
     */
    raise?: () => Promise<RaiseResult>;
    /**
     * Reads the platform accessibility tree. Uncontrolled fields mirror nothing
     * into props, so this is the only way to verify a write into one.
     */
    readNativeFields?: () => Promise<NativeFieldsResult>;
    /** Injected so the native read-back's settle poll is testable without waiting. */
    delay?: (ms: number) => Promise<void>;
    /**
     * `readNativeFields` sees keystrokes only (a physical iPhone, where it reads
     * RN's own lastNativeText: setNativeProps never updates it). A setNativeProps
     * write is then reported unverified instead of compared against a stale read.
     */
    keystrokeReadBackOnly?: boolean;
};

/**
 * Whether `landed` is `sent` wearing the field's own decoration — a currency
 * symbol, a unit, a trailing percent — rather than a different value.
 *
 * ONLY leading and trailing non-alphanumerics are ignored. Interior
 * punctuation is load-bearing: a field that renders "100" as "1.00" holds a
 * different NUMBER, and stripping punctuation wholesale would report that as a
 * clean write. A false success there is strictly worse than the false failure
 * this exists to prevent, so the rule stays narrow — an interior change is
 * still a mismatch.
 */
export function isDecoratedValue(sent: string, landed: string | null): boolean {
    if (landed === null || sent.length === 0) return false;
    const bare = landed
        .replace(/^[^\p{L}\p{N}]+/u, "")
        .replace(/[^\p{L}\p{N}]+$/u, "");
    return bare !== landed && bare === sent;
}

/**
 * Whether the difference is the FIELD transforming input rather than the write
 * going wrong: its decoration, its autoCapitalize, its autocorrect spacing.
 *
 * Every case here leaves the characters intact and in order, so the corruption
 * this comparison exists to catch — a HID reorder, CASEB landing as CSEBA —
 * still fails all of them. What it stops is failing a write the field itself
 * completed: RN defaults autoCapitalize to "sentences", so an uncontrolled
 * field turns a typed "abc" into "Abc" and the exact compare then reported a
 * landed write as a mismatch AND spent the retry clearing the field to type it
 * again — producing the same "Abc" the second time.
 */
export function isFieldTransform(sent: string, landed: string | null): boolean {
    if (landed === null || sent.length === 0) return false;
    if (isDecoratedValue(sent, landed)) return true;
    if (landed.toLowerCase() === sent.toLowerCase()) return true;
    // iOS smart punctuation and autocorrect respace text; the characters are
    // all there. An inserted non-space character (a phone mask's brackets, a
    // decimal point) is NOT covered — that can change the value.
    return landed.replace(/\s+/gu, "") === sent.replace(/\s+/gu, "");
}

/** Keyboards that cannot produce a letter, whatever the layout. */
const DIGIT_ONLY_KEYBOARDS = new Set(["number-pad", "numeric", "decimal-pad", "phone-pad"]);

/**
 * A note when the tool wrote something the field's own keyboard could not
 * produce. Not a failure — the write landed and the app received it — but a
 * test that passes only because the harness typed the untypeable is worth
 * saying out loud. Verified on an iPhone Air simulator: "abc" into a
 * keyboardType="number-pad" field reaches the app's onChangeText intact.
 */
export function keyboardTypeNote(keyboardType: string | null, text: string): string {
    if (keyboardType === null || !DIGIT_ONLY_KEYBOARDS.has(keyboardType)) return "";
    if (!/\p{L}/u.test(text)) return "";
    return ` NOTE: this field asks for keyboardType="${keyboardType}", which cannot produce letters —` +
        ` a user could not have entered this text. Both write paths bypass the on-screen keyboard.`;
}

/**
 * Names the likely cause of a mismatch. The field's own keyboard settings
 * transform text on the way in, and "landed differently" alone sends the
 * reader hunting for a bug in the write when the write was fine.
 */
export function diagnoseMismatch(sent: string, landed: string | null): string {
    if (landed === null) return "";
    // Plain ASCII went out and another script came back: the keystrokes were
    // re-mapped by the simulator's ACTIVE keyboard layout, which is the one
    // cause that looks nothing like a field bug and reads exactly like one.
    // The HID path types US keycodes; a Cyrillic layout turns "testing" into
    // "Еуіештп" with no error anywhere. Telemetry for the week to 2026-09-19:
    // 6 of the 71 input_text failures, every one of them a bare "landed
    // differently" that named no cause. typedTextVerify already says this on
    // the type-and-verify path — the same evidence was simply unreachable here.
    const remapped = scriptOf(landed);
    if (remapped !== null && !/[^\u0000-\u007F]/u.test(sent)) {
        return ` — the keystrokes were re-mapped into ${remapped}, which is the simulator's active keyboard` +
            ` layout interpreting US keycodes. Nothing is wrong with the field. Switch the simulator to a` +
            ` Latin keyboard layout — the keystrokes only go through one when the React write path is` +
            ` unavailable (native:true, or no fiber tree reachable)`;
    }
    if (landed !== sent && landed.toLowerCase() === sent.toLowerCase()) {
        return " — only the capitalisation differs, which is the field's keyboard transforming input" +
            " (RN TextInput defaults autoCapitalize to 'sentences'); set autoCapitalize=\"none\" to type verbatim";
    }
    if (landed.replace(/\s+/g, "") === sent.replace(/\s+/g, "")) {
        return " — only whitespace differs, which is usually iOS smart punctuation or autocorrect spacing";
    }
    // Every character present, in order, with extra ones inserted. Telemetry
    // over 2026-06..09: 17 failures of this shape, and they are two different
    // things in one bucket — roughly two-thirds display masks (the write
    // landed) and one-third a field reinterpreting the number (it did not).
    // Nothing in the two strings separates them: "5551234567" -> "(555)
    // 123-4567" and "3700" -> "37.00" have identical characters and identical
    // lengths. So this names both and hands the choice to the only party that
    // can make it.
    if (isInsertedFormattingOnly(sent, landed)) {
        return " — every character you sent is present, in order, with formatting inserted. That is" +
            " either a display mask (a phone or thousands separator: the write landed and the app holds" +
            " what you sent) or a field that reinterpreted the value (a cents field renders \"3700\" as" +
            " \"37.00\" — a different number). The text alone cannot tell these apart: read the app's own" +
            " state to decide";
    }
    if (landed.length > 0 && landed.length < sent.length && sent.startsWith(landed)) {
        return ` — the field kept only the first ${landed.length} of ${sent.length} characters, which is a` +
            ` maxLength (or a one-character-per-box OTP input: write each box separately)`;
    }
    if (landed.length === sent.length && [...landed].sort().join("") === [...sent].sort().join("")) {
        return " — the same characters arrived in a different order, which is the HID keystroke race;" +
            " the retry already ran, so this one did not settle";
    }
    return "";
}

/**
 * Whether the HID driver can express this text at all.
 *
 * AXe types US-keyboard HID keycodes: A-Z, a-z, 0-9, space and the ASCII
 * symbols. Nothing outside that map has a keycode to send — which rules out
 * Cyrillic and CJK, and equally Spanish accents (á, ñ, ü), a case that is easy
 * to miss because the text otherwise looks Latin. `adb shell input text` is no
 * better: non-ASCII throws a NullPointerException inside InputShellCommand.
 */
export function isHidTypeable(text: string): boolean {
    // Printable ASCII plus tab/newline. Deliberately excludes the C1 range and
    // anything above 0x7E.
    return /^[\x20-\x7E\t\n]*$/.test(text);
}

/**
 * Turns a resolver miss into a result, diagnosing whether the screen moved
 * under the agent on the way.
 *
 * The diagnosis is confined to "nothing matched". An ambiguous target or an
 * out-of-range index means the field WAS found — the agent simply has not
 * named one of several — and reporting those as interference would excuse a
 * targeting problem the agent can fix on its own.
 */
function missResult(miss: Extract<InputResult, { found: false }>, device?: string): TextEntryResult {
    const nothingMatched = !miss.ambiguous && !miss.matchedOnly;
    const staleness =
        nothingMatched && miss.candidates
            ? diagnoseStaleness(device, {
                elements: miss.candidates.map(inputIdentity),
                // A miss on an untargeted call IS the report that nothing has
                // focus, so this is knowable without another round-trip.
                focused: false
            })
            : undefined;

    const screenMoved = staleness !== undefined && staleness.kind !== "genuine_miss";
    // A wrong, ambiguous or out-of-range target is the caller's to fix, unless the screen moved under it.
    const failureKind = miss.failureKind ??
        ((miss.badTarget || miss.ambiguous || miss.matchedOnly) && !screenMoved ? "bad_arguments" as const : undefined);
    // Zero React Native inputs can also mean the field is native, which only native: true can type into.
    const nativeHint = miss.totalInputs === 0 ? ". If the field is native (not a React Native TextInput), retry with native: true" : "";
    return {
        success: false,
        error: screenMoved
            ? `${miss.reason}${nativeHint}\n  ${staleness.note}`
            : `${miss.reason}${nativeHint}`,
        ...(failureKind && { failureKind }),
        ...(miss.ambiguous && { ambiguous: true }),
        ...(miss.matchedOnly && { matchedOnly: true }),
        ...(miss.candidates && { candidates: miss.candidates }),
        ...(miss.totalInputs !== undefined && { totalInputs: miss.totalInputs }),
        ...(staleness && { staleness })
    };
}

function queryOf(a: EnterTextArgs): InputQuery | undefined {
    const q: InputQuery = {};
    if (a.testID != null) q.testID = a.testID;
    if (a.component != null) q.component = a.component;
    if (a.textMatch != null) q.textMatch = a.textMatch;
    if (a.index != null) q.index = a.index;
    return Object.keys(q).length > 0 ? q : undefined;
}

/**
 * Resolve -> focus -> write -> read back -> retry once -> raise keyboard.
 *
 * The read-back comparison is EXACT. The corruption reproduced on device is a
 * reorder (CASEB -> CSEBA), which every loose check — length, non-empty,
 * prefix — passes. A success from this function means the field holds the
 * requested string, or it says it could not confirm that.
 */
export async function enterText(args: EnterTextArgs, deps: TextEntryDeps): Promise<TextEntryResult> {
    const q = queryOf(args);

    // 1. Resolve. A miss is a hard failure — this is precisely where the old
    //    tools typed into the void and reported success.
    let target = await deps.runOp({ kind: "find" }, q, args.device);
    // A targeted miss taken DURING a screen transition is not a miss: the field
    // is a few hundred ms from mounting, and the fiber tree still holds the
    // screen being navigated away from. Telemetry 2026-08-10: four of the
    // thirteen captured failures were one flow typing into a chat composer
    // while the profile screen was still animating out, and the identical
    // predicate resolved when the agent retried by hand. One re-resolve buys
    // that whole class back. Only for a targeted query — an untargeted call
    // reports what has focus right now, and waiting cannot change that.
    // A screen with no inputs at all is the same transition seen earlier (or a launch still mounting), so it is retried even untargeted, and waits longer: a whole screen is mounting, not one field.
    const emptyScreen = !target.found && target.totalInputs === 0;
    if (!target.found && (q || emptyScreen) && !target.ambiguous && !target.matchedOnly) {
        const wait = deps.delay ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
        await wait(emptyScreen ? EMPTY_SCREEN_SETTLE_MS : RESOLVE_SETTLE_MS);
        target = await deps.runOp({ kind: "find" }, q, args.device);
    }
    if (!target.found) return missResult(target, args.device);

    // Pin the field we just resolved, by native tag, for every operation that follows.
    //
    // A query is a DESCRIPTION and a write changes the thing being described. `textMatch` matching a field's value stops matching the instant the value is replaced, so the write, the read-back and the retry each re-resolved from scratch against a predicate the write itself had destroyed — and a landed write came back as "no TextInput matched that target". Telemetry 2026-08-22: 83 of the 145 bad_target failures in 7 days, the single largest bucket, all textMatch=<the value being replaced> with replace=true (5.99, 2.85, 10.00, 55534). Reproduced on the simulator: set cents-input to "42.50" by testID, then {textMatch:"42.50", text:"99.00", replace:true} — the field ends up holding "99.00" and the tool reports a targeting failure.
    //
    // InputQuery.nativeTag documents exactly this and has since it was added; wantTag was injected into the resolver and never read, and nothing ever set it. Both ends existed, the middle did not.
    //
    // The rest of the query is kept alongside the tag on purpose: the resolver falls back to it when the tag is gone, which is what a genuine remount looks like. Verified live 2026-08-22 on RN 0.85 with newArchEnabled: __eb_pub resolves to a ReactNativeElement whose __nativeTag is a real number, so the pin works on both architectures. A field that still yields no tag simply keeps today's behaviour.
    const opQuery: InputQuery | undefined =
        target.nativeTag != null ? { ...(q ?? {}), nativeTag: target.nativeTag } : q;

    // The resolve succeeded, so this is the last moment the screen is known to
    // have been in a state the agent could work with — the baseline the next
    // miss is judged against.
    if (target.allInputs) {
        recordScreen(args.device, {
            elements: target.allInputs.map(inputIdentity),
            focused: target.focused
        });
    }

    // One character per box. Telemetry 30d to 2026-12-14: text="382xxx" into testID=otp-verify-input-0 kept 1 of 6 characters, and the agent's box-by-box retries then found the screen gone.
    if (Array.from(args.text).length > 1 && (target.boxTags?.length ?? 0) >= Array.from(args.text).length) {
        return writeBoxes(args, target.boxTags!, deps);
    }

    // 2. Focus it ourselves if needed. A tap reporting success does not
    //    guarantee React focus — reproduced on device.
    // Keystrokes land wherever native focus is, so they are typed only into a field known to hold it; otherwise the React write is used. Telemetry 30d to 2026-12-14: textMatch=Password failed 5 times in a row reading back the email field's text.
    let keystrokes = true;
    if (!target.focused) {
        // One re-focus when the first did not take.
        for (let attempt = 0; attempt < 2; attempt++) {
            const focused = await deps.runOp({ kind: "focus" }, opQuery, args.device);
            // Forward the candidate list exactly as the resolve path does. A
            // re-render between the two resolves (a keyboard raise is enough) makes
            // this miss where the first hit, and returning the bare reason leaves
            // the caller with nothing to re-target from — it guesses again, misses
            // again. On 2.6.1 that was 80% of all "no TextInput matched" errors.
            if (!focused.found) return missResult(focused, args.device);
            if (!focused.ok) return { success: false, error: focused.via ?? "could not focus the input" };
            keystrokes = focused.focused;
            if (keystrokes) break;
        }
    }

    // An uncontrolled field's current text is not in props, so `target.value` is
    // always null for one. Taking that as "" made append silently behave as
    // replace, and the retry then CLEARED the field to make the wrong answer
    // verify clean. The accessibility tree is the only place the real previous
    // text exists, so it has to be read before `desired` is computed.
    let nativeBefore: NativeField[] = [];
    const usesNativeReadBack = !target.controlled && deps.readNativeFields !== undefined;
    let previous = target.value ?? "";
    let previousKnown = target.controlled;
    // A masked field reports its mask, not its text: reading "•••••••" as the
    // prior value made `desired` a string of bullets, which no write can ever
    // match — and the mismatch then spent the retry CLEARING the field and
    // typing the bullets-plus-text into it for real.
    let maskedField = false;
    // iOS reports an EMPTY field's AXValue as its PLACEHOLDER and exposes no
    // placeholder attribute to subtract, so the accessibility read of an empty
    // field is indistinguishable from one holding that word. The fiber target
    // knows the placeholder, so subtract it here — the same rule
    // parseAndroidFields already applies to `hint`.
    //
    // Verified on an iPhone Air simulator: appending "abc" to the empty
    // name-input read "Enter name" as the prior text, so the retry cleared the
    // field and typed "Enter nameabc" — the app's own onChangeText received
    // that string — and the call reported success.
    //
    // The tradeoff, taken knowingly and shared with Android: a field whose real
    // content happens to equal its placeholder reads as empty.
    // Also collects the notes on a write that fell back from keystrokes to the React write.
    let kbNote = keyboardTypeNote(target.keyboardType, args.text);
    const asFieldText = (t: string | null): string | null =>
        t !== null && target.placeholder !== null && t === target.placeholder ? "" : t;
    if (usesNativeReadBack) {
        nativeBefore = (await deps.readNativeFields!()).fields;
        const current = resolveWrittenField(nativeBefore, nativeBefore, target.testID);
        if (current?.secure === true) maskedField = true;
        if (current && current.text !== null && current.secure !== true) {
            previous = asFieldText(current.text) ?? "";
            previousKnown = true;
        }
        // Natively another field has focus (Android reports it): JS focus() did not move the first responder.
        if (target.testID !== null && nativeBefore.some((f) => f.focused && f.id !== null && f.id !== target.testID)) keystrokes = false;
    }

    const desired = args.replace ? args.text : previous + args.text;

    // Three paths, chosen by what the field can actually honour:
    //
    //   controlled            -> onChangeText. The value prop mirrors the text,
    //                            so this both writes and stays verifiable.
    //   uncontrolled + handler, ASCII -> real keystrokes. The most faithful
    //                            simulation, and the retry now catches its
    //                            keystroke race, so the racy path is only taken
    //                            where it can actually succeed.
    //   uncontrolled + handler, non-ASCII -> setNativeProps AND a direct
    //                            onChangeText call. HID cannot express these
    //                            characters at all, so faithfulness is not on
    //                            offer; firing the handler is what keeps the
    //                            app from missing text the field displays.
    //   uncontrolled, no handler -> setNativeProps. Nothing to fire.
    // `fromEmpty` says whether the field was just cleared. It matters only for
    // HID, which appends at the caret rather than setting a value: typing the
    // delta into a populated field is right, but typing it into a cleared one
    // would lose whatever came before.
    let lastWritePath: WritePath | null = null;
    const write = async (fromEmpty: boolean): Promise<{ path: WritePath; ok: boolean; error?: string }> => {
        let r = await writeOnce(fromEmpty);
        // Failed keystrokes (no USB path to a physical iPhone, the HID driver erroring) leave the React write, which needs only Metro.
        if (r.path === "hid" && !r.ok) {
            keystrokes = false;
            kbNote += ` NOTE: keystrokes failed (${r.error ?? "unknown error"}), so the text was written with setNativeProps+onChangeText instead.`;
            r = await writeOnce(fromEmpty);
        }
        lastWritePath = r.path;
        return r;
    };
    const writeOnce = async (fromEmpty: boolean): Promise<{ path: WritePath; ok: boolean; error?: string }> => {
        if (target.controlled) {
            const r = await deps.runOp({ kind: "setValue", value: desired }, opQuery, args.device);
            return { path: "react", ok: r.found && r.ok, error: r.found ? r.via : r.reason };
        }
        if (keystrokes && target.hasOnChangeText && isHidTypeable(args.text)) {
            const r = await deps.typeHid(fromEmpty ? desired : args.text);
            return { path: "hid", ok: r.success, error: r.error };
        }
        const r = await deps.runOp({ kind: "setNative", value: desired }, opQuery, args.device);
        return { path: "native", ok: r.found && r.ok, error: r.found ? r.via : r.reason };
    };

    // `undefined` from readBack means "could not determine" and must surface as
    // unverified — never as a mismatch, which is what comparing against an
    // always-null read produced before.
    const readBack = async (): Promise<string | null | undefined> => {
        if (target.controlled) {
            const r = await deps.runOp({ kind: "read" }, opQuery, args.device);
            // A re-resolve that MISSES is "unknown", never "empty". Reading it as an empty field is what turned a landed write into a reported failure: the read-back re-resolves with the caller's original query, and a textMatch aimed at the value just overwritten cannot match any more, so this returned null, null compared unequal to the desired text, and the retry mutated the field a SECOND time. Telemetry 2026-08-22: 83 of the 145 bad_target failures in 7 days are that shape, all of them textMatch=<a value the call itself had just replaced>.
            // `undefined` routes it to the "could not be read back" path below, which is the honest answer. Independent of the pin: it holds wherever the field has no native tag to pin.
            return r.found ? r.value : undefined;
        }
        if (!usesNativeReadBack) return undefined;
        if (deps.keystrokeReadBackOnly && lastWritePath !== "hid") return undefined;
        // A native write updates the view asynchronously, and the accessibility
        // dump is a separate process — reading immediately captures the state
        // from before the write. Poll until the text appears, then stop. Going
        // through MCP hid this because the call latency happened to cover it.
        const wait = deps.delay ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
        let last: string | null | undefined;
        for (const ms of [0, 250, 500]) {
            if (ms > 0) await wait(ms);
            const after = await deps.readNativeFields!();
            if (after.error) {
                last = undefined;
                continue;
            }
            const hit = resolveWrittenField(nativeBefore, after.fields, target.testID, args.text);
            if (hit?.secure === true) {
                maskedField = true;
                return undefined;
            }
            last = hit ? asFieldText(hit.text) : undefined;
            if (last === desired) return last;
        }
        return last;
    };

    // HID appends at the caret, so a replace must clear first or it concatenates.
    // A masked field's prior text is unreadable, so "it looked empty" is not
    // evidence that it was: a replace must clear it anyway or it appends. The
    // same holds whenever the prior text could not be read AT ALL — an
    // uncontrolled iOS field the accessibility tree could not resolve leaves
    // `previous` empty because nothing was read, not because the field was
    // empty, and skipping the clear on that turned replace into append. Seen in
    // the field: repeated replace:true calls building up
    // "Border WidthRadiusRadius XlXlRadius Xl" in one search box. Clearing a
    // field that really was empty costs one no-op call.
    const needsClearFirst =
        args.replace === true && !target.controlled && target.hasOnChangeText && keystrokes &&
        isHidTypeable(args.text) && (!previousKnown || previous.length > 0 || maskedField);
    if (needsClearFirst) await deps.runOp({ kind: "clear" }, opQuery, args.device);

    let first = await write(needsClearFirst);
    if (!first.ok) {
        // A failed replace already cleared the field. Put it back rather than
        // leaving the user's data destroyed with no mention of it.
        if (args.replace && target.hasOnChangeText && previous.length > 0) {
            const restored = await deps.runOp({ kind: "setValue", value: previous }, opQuery, args.device);
            return {
                success: false,
                path: first.path,
                error: `${first.error ?? "write failed"} (previous value ${
                    restored.found && restored.ok ? "restored" : "COULD NOT be restored"
                })`
            };
        }
        return { success: false, path: first.path, error: first.error ?? "write failed" };
    }

    let landed = await readBack();

    // The read-back holds another input's text (or comes from a native field with another testID): the keystrokes went to, or were read from, the wrong field, and retrying them repeats that.
    const otherFieldText = (l: string | null | undefined): boolean =>
        typeof l === "string" && l.length > 0 && l !== desired &&
        ((target.allInputs ?? []).some((c) => c.value === l) ||
            nativeBefore.some((f) => f.text === l && f.id !== null && target.testID !== null && f.id !== target.testID));
    if (first.path === "hid" && otherFieldText(landed)) {
        keystrokes = false;
        kbNote += " NOTE: the keystrokes were typed into, or read back from, a different field, so the text was written with setNativeProps+onChangeText instead.";
        first = await write(false);
        if (!first.ok) return { success: false, path: first.path, error: first.error ?? "write failed" };
        landed = await readBack();
        // Still the other field: the read-back cannot see the target, which is unverified, not a mismatch.
        if (otherFieldText(landed)) landed = undefined;
    }

    // ASCII keystrokes came back in another script: the simulator's active keyboard layout (Cyrillic, CJK) re-mapped the US keycodes. Every keystroke retry repeats that, while the React write does not depend on the layout. setNative sets the whole value, so the garbage needs no clear (a clear after HID races the setNative and wipes it).
    const remappedScript = typeof landed === "string" && landed !== desired && scriptOf(desired) === null ? scriptOf(landed) : null;
    if (first.path === "hid" && remappedScript !== null) {
        keystrokes = false;
        kbNote += ` NOTE: the simulator's keyboard layout re-mapped the keystrokes into ${remappedScript}, so the text was written with setNativeProps+onChangeText instead. Switch the simulator to a Latin layout to type real keystrokes.`;
        first = await write(false);
        if (!first.ok) return { success: false, path: first.path, error: first.error ?? "write failed" };
        landed = await readBack();
    }

    // Could not read the field at all — say so instead of guessing either way.
    if (landed === undefined) {
        const keyboard = await deps.raise?.();
        return {
            success: true,
            ...(kbNote ? { note: kbNote } : {}),
            path: first.path,
            verified: false,
            keyboard,
            error: maskedField
                ? "the text was typed but CANNOT be verified: this field is masked (secureTextEntry)," +
                  " so the accessibility tree exposes bullets instead of its contents"
                : target.controlled
                  ? "the value could not be read back"
                  : deps.keystrokeReadBackOnly
                  ? "this field is uncontrolled and was written with setNativeProps, which React Native's own text state does not record, so on a physical iPhone there is nothing to read it back from"
                  : "this field is uncontrolled and could not be located in the accessibility tree" +
                    (target.testID ? "" : " (it has no testID, and no single field's text changed)")
        };
    }

    let retried = false;
    // A field that is simply FULL truncates every attempt identically, so the
    // retry cannot recover anything — and on the HID path it clears the field
    // first, destroying what is there to type the same truncated text again.
    // maxLength is what separates this from the keystroke race the retry does
    // fix. Verified against the test app's maxLength={1} otp-input.
    const atMaxLength =
        target.maxLength != null &&
        landed !== undefined && landed !== null &&
        landed.length === target.maxLength &&
        desired.length > target.maxLength;
    // An append onto a field whose prior text could not be read: `desired` is a
    // PREDICTION made from an empty starting point, so the write landing
    // correctly still reads as a mismatch against it. The tail is what proves
    // it — the same rule typedTextVerify applies to the native HID path. Left
    // to the retry, this CLEARS the field (HID appends at the caret, so the
    // retry must clear) and destroys exactly the text the caller asked to
    // append to, then reports the truncated result as verified.
    const appendedOntoUnknown =
        !previousKnown && args.replace !== true && typeof landed === "string" &&
        args.text.length > 0 && landed.endsWith(args.text);
    // A decorated value is the write having landed, not having gone wrong, so
    // it must not burn the retry either — rewriting only makes the field
    // decorate it again. The same goes for a display mask.
    const formattedOnly = (l: string | null | undefined): l is string =>
        typeof l === "string" && !isFieldTransform(desired, l) && isInsertedFormattingOnly(desired, l);
    if (landed !== desired && !isFieldTransform(desired, landed) && !formattedOnly(landed) && !atMaxLength && !appendedOntoUnknown) {
        retried = true;
        // Clear only for HID, which appends at the caret. The other paths set
        // the whole value, so a clear is redundant — and actively harmful:
        // publicInstance.clear() after HID typing races the setNativeProps that
        // follows and wipes it, which made every non-ASCII retry land empty.
        const clearedForRetry = first.path === "hid";
        if (clearedForRetry) {
            await deps.runOp({ kind: "clear" }, opQuery, args.device);
        } else {
            // A native write immediately after another input operation is
            // sometimes swallowed — the value simply does not change. Give the
            // previous operation a beat to settle before rewriting, rather than
            // repeating the same call into the same contention.
            const wait = deps.delay ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
            await wait(300);
        }
        const second = await write(clearedForRetry);
        if (!second.ok) {
            return { success: false, path: second.path, retried, error: second.error ?? "rewrite failed" };
        }
        first = second;
        landed = await readBack();
    }

    if (appendedOntoUnknown && landed !== desired) {
        const keyboard = await deps.raise?.();
        return {
            success: true,
            ...(kbNote ? { note: kbNote } : {}),
            value: landed ?? undefined,
            path: first.path,
            verified: true,
            keyboard
        };
    }

    // The field holds what it was asked to hold, plus its own formatting. The
    // exact comparison above is deliberately strict, but reporting this as a
    // failure sent callers retrying a write that had already landed.
    if (landed !== undefined && landed !== desired && (isFieldTransform(desired, landed) || formattedOnly(landed))) {
        const keyboard = await deps.raise?.();
        const note = ((formattedOnly(landed) ? FORMATTING_INSERTED_NOTE : "") + kbNote).trim();
        return {
            success: true,
            ...(note ? { note } : {}),
            value: landed ?? undefined,
            path: first.path,
            verified: true,
            formatted: true,
            ...(retried && { retried }),
            keyboard
        };
    }

    if (landed !== desired) {
        // A read that failed only on the retry is still "unconfirmed", not a
        // mismatch — we have no evidence about what the field holds.
        if (landed === undefined) {
            const keyboard = await deps.raise?.();
            return {
                success: true, ...(kbNote ? { note: kbNote } : {}), path: first.path, verified: false, retried, keyboard,
                error: "the rewrite could not be read back, so the result is unconfirmed"
            };
        }
        // Box 0 kept a prefix: an OTP input that takes the whole code there and spreads it across the boxes itself has landed it.
        if (landed !== null && landed.length > 0 && desired.startsWith(landed) && target.inputIndex != null) {
            const now = await deps.runOp({ kind: "find" }, opQuery, args.device);
            let held = "";
            for (const box of now.found && now.allInputs ? now.allInputs.slice(target.inputIndex) : []) {
                if (held.length >= desired.length || !box.value) break;
                held += box.value;
            }
            if (held === desired) {
                const keyboard = await deps.raise?.();
                return { success: true, value: held, path: first.path, verified: true, retried, keyboard, note: "the app spread the code across its one-character boxes itself" };
            }
        }
        return {
            success: false,
            path: first.path,
            verified: false,
            retried,
            sent: desired,
            landed,
            error: `text landed differently than it was sent${
                atMaxLength
                    ? ` — the field's maxLength is ${target.maxLength}, so only ${JSON.stringify(landed)} of` +
                      ` ${JSON.stringify(desired)} can ever be entered; write one character per box, or shorten the text`
                    : diagnoseMismatch(desired, landed)
            }` +
                (!previousKnown && !args.replace
                    ? " — note the field's prior text could not be read, so the appended result was predicted from an empty starting point; pass replace:true to write an exact value"
                    : "")
        };
    }

    // Last, and never fatal.
    const keyboard = await deps.raise?.();
    return {
        success: true,
        ...(kbNote ? { note: kbNote } : {}),
        value: landed,
        path: first.path,
        verified: true,
        ...(retried && { retried }),
        keyboard
    };
}

/**
 * Writes `args.text` one character per box into the run of one-character inputs whose native tags are `tags`.
 *
 * A box that is gone after the first means the screen changed, which is usually the app taking the code and submitting it: success, with a note. Every op is pinned to the box's tag, and a result for any other input counts as the box being gone: a pin whose tag is gone falls back to the focused field.
 */
async function writeBoxes(args: EnterTextArgs, tags: number[], deps: TextEntryDeps): Promise<TextEntryResult> {
    const chars = Array.from(args.text);
    let path: WritePath | undefined;
    let verified = true;
    for (let i = 0; i < chars.length; i++) {
        const boxDeps: TextEntryDeps = {
            ...deps,
            raise: undefined,
            runOp: async (op, q, d) => {
                const r = await deps.runOp(op, { ...q, nativeTag: tags[i] }, d);
                return r.found && r.nativeTag !== tags[i] ? { found: false, reason: "the box is gone" } : r;
            }
        };
        const r = await enterText({ text: chars[i], replace: true, device: args.device }, boxDeps);
        if (!r.success && r.path === undefined && i > 0) {
            return {
                success: true, path, verified: false, value: chars.slice(0, i).join(""),
                note: `filled ${i} of ${chars.length} one-character boxes, then the boxes were gone: the screen changed, which usually means the app took the code and submitted it`
            };
        }
        if (!r.success) return { ...r, error: `box ${i + 1} of ${chars.length}: ${r.error ?? "write failed"}` };
        path = path ?? r.path;
        verified = verified && r.verified === true;
    }
    const keyboard = await deps.raise?.();
    return { success: true, value: args.text, path, verified, keyboard, note: `wrote one character into each of ${chars.length} boxes, since each takes one character` };
}
