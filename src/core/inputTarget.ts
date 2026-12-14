/**
 * The single fiber resolver for text inputs.
 *
 * Replaces the three copy-pasted walkers that lived in focusedInput.ts and
 * fixes both of their blind spots — each of which made the tools report
 * "no focused TextInput" while a field WAS focused:
 *
 *   1. They took roots[0] and stopped, hiding inputs mounted under a second
 *      fiber root (modal and portal roots).
 *   2. They read stateNode.canonical.publicInstance unconditionally, which is
 *      Fabric-only. Paper exposes the instance as stateNode itself.
 *
 * The emitted source is compiled by Hermes, not tsc: no async/await, and no
 * require() beyond the injected __eb_require. Non-ASCII in embedded literals is
 * escaped server-side by executeInApp, so values go in via JSON.stringify.
 */

export type InputQuery = {
    testID?: string;
    component?: string;
    /** Matches the input's value, placeholder, accessibilityLabel or visible field label, and its testID when none of those match. */
    textMatch?: string;
    /** Zero-based choice among matches. Required when a target matches more than one input, ignored when it matches one. Untargeted, it indexes every input on screen. */
    index?: number;
    /**
     * The already-resolved field, pinned by native tag.
     *
     * Set by callers AFTER a resolve so every later operation addresses the
     * same field. A query is a description, and a write changes the thing being
     * described: `textMatch` matching a field's VALUE stops matching the moment
     * the value is replaced, so the read-back and retry then re-resolved to
     * nothing and a landed write was reported as "no TextInput matched that
     * target". Falls back to the rest of the query when the tag is gone, which
     * is what a genuine remount looks like.
     */
    nativeTag?: number;
};

/** What an agent needs to tell two inputs apart and target the right one. */
export type InputCandidate = {
    index: number;
    component: string | null;
    label: string | null;
    placeholder: string | null;
    value: string | null;
    testID: string | null;
};

import type { FailureKind } from "./errors.js";
import { RN_PRIMITIVES_SRC, GENERIC_COMPONENT_SRC } from "./injectedFilters.js";
import { FIBER_ROOTS_JS } from "./injected/fiberRoots.js";
import { SECURE_VALUE_JS } from "./injected/secureValue.js";
import { VISIBILITY_HELPERS_JS } from "./injected/visibility.js";

export type InputOp =
    | { kind: "find" }
    | { kind: "focus" }
    | { kind: "read" }
    | { kind: "setValue"; value: string }
    /** Writes native text directly, for a field with no handler to drive. */
    | { kind: "setNative"; value: string }
    | { kind: "clear" }
    | { kind: "blur" };

export type InputFound = {
    found: true;
    focused: boolean;
    nativeTag: number | null;
    value: string | null;
    /** The resolved field's testID, so a native read-back can find the same one. */
    testID: string | null;
    /**
     * The field's placeholder. iOS reports an EMPTY field's AXValue as its
     * placeholder and exposes no placeholder attribute to subtract, so without
     * this the accessibility read of an empty field is indistinguishable from
     * one holding that word — which is how an append to an empty field came to
     * write the placeholder into it for real.
     */
    placeholder: string | null;
    /**
     * The field's maxLength, when it declares one. Without it a truncated write
     * is indistinguishable from a HID keystroke race — and the race is what the
     * retry exists for, so retrying a field that is simply full clears it and
     * types the same truncated text again.
     */
    maxLength: number | null;
    /**
     * The keyboard the field asks for. Both write paths bypass it — React
     * writes call onChangeText directly, HID types hardware scancodes — so a
     * numeric field accepts letters no user could have entered. Verified on an
     * iPhone Air simulator against the test app's numeric-input: writing "abc"
     * into keyboardType="number-pad" reported verified, and the app's own
     * onChangeText received "abc".
     */
    keyboardType: string | null;
    /**
     * True when the field's value prop mirrors its text — the only way to read
     * it back from JS, and therefore the only way a write can be verified.
     */
    controlled: boolean;
    hasOnChangeText: boolean;
    /**
     * The text RN's own TextInput last received from native, read from its
     * `lastNativeText` state hook. Null when that hook could not be found, and
     * always null for a secure field (see `secure`). Only native input events
     * update it — a setNativeProps write does not — so it is a read-back for
     * keystrokes, used where no accessibility tree exists (a physical iPhone).
     */
    nativeText?: string | null;
    /** secureTextEntry: the text is never read out, `nativeText` stays null. */
    secure?: boolean;
    /** `find` only: the field's position among all mounted inputs, in mount order (what an untargeted index addresses). */
    inputIndex?: number;
    /** `find` only: native tags of the inputs in a row, starting at this one in mount order, that take one character (maxLength 1): an OTP box run. */
    boxTags?: number[];
    ok: boolean;
    via?: string;
    /**
     * Every input on screen, not just the resolved one. Returned by `find`
     * alone — it is the baseline screenStaleness compares the NEXT miss
     * against, and a miss can only be judged a race if we know what the screen
     * looked like when it was last working. Capped like the candidate lists.
     */
    allInputs?: InputCandidate[];
};

export type InputMissing = {
    found: false;
    reason: string;
    /** True when the target matched several inputs and none was chosen. */
    ambiguous?: boolean;
    /**
     * True when `candidates` holds the inputs that MATCHED, not the inputs on
     * screen. Without it the renderer compares the list against `totalInputs`
     * and prints "showing 1 of 4" — which says the list was truncated when in
     * fact 1 of the 4 mounted inputs matched and all of them are listed. Agents
     * read that as "there are more, try a higher index" and pass one, which is
     * where the `index 1 is out of range` events on 2.8.1 come from.
     */
    matchedOnly?: boolean;
    candidates?: InputCandidate[];
    /**
     * How many inputs exist in total. The candidate list is capped, and a cap
     * that is not reported reads as "this is everything" — which is how a
     * caller concludes the field it wants is absent when it is simply beyond
     * the cut.
     */
    totalInputs?: number;
    /** The caller named a target and no mounted input answered to it: their mistake, not the tool's. */
    badTarget?: boolean;
    /** Structured cause when the miss is a setup state (no fiber roots, or a failed evaluation). */
    failureKind?: FailureKind;
};

export type InputResult = InputFound | InputMissing;

const HOST_INPUT_TYPES = `["RCTSinglelineTextInputView","RCTMultilineTextInputView","AndroidTextInput"]`;

const NO_FOCUS_REASON =
    "no focused TextInput. Pass testID (or component) so this tool can focus a field itself, " +
    "or tap the field first. A tap reporting success does not guarantee React focus.";

/** Collects every root, defines the shape-tolerant helpers, resolves __eb_host. */
function prelude(query: InputQuery | undefined): string {
    const wantTestID = query?.testID != null ? JSON.stringify(query.testID) : "null";
    const wantComponent = query?.component != null ? JSON.stringify(query.component) : "null";
    const wantText = query?.textMatch != null ? JSON.stringify(query.textMatch) : "null";

    return `
  var hook = global.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  ${FIBER_ROOTS_JS}
  ${SECURE_VALUE_JS}
  ${VISIBILITY_HELPERS_JS}
  var allRoots = __eb_fiberRoots(true);
  if (allRoots.length === 0) return hook ? { found: false, reason: "no fiber roots", failureKind: "no_fiber_roots" } : { found: false, reason: "no devtools hook", failureKind: "devtools_hook_missing" };

  var HOSTS = ${HOST_INPUT_TYPES};
  var wantTestID = ${wantTestID};
  var wantComponent = ${wantComponent};
  var wantText = ${wantText};
  var wantTag = ${query?.nativeTag != null ? String(query.nativeTag) : "null"};

  function __eb_name(t) { return typeof t === "string" ? t : (t && (t.displayName || t.name)) || null; }

  function __eb_pub(f) {
    var sn = f && f.stateNode;
    if (!sn) return null;
    if (sn.canonical && sn.canonical.publicInstance) return sn.canonical.publicInstance;
    if (sn.canonical) return sn.canonical;
    return sn;
  }

  var RN_PRIMITIVES = ${RN_PRIMITIVES_SRC};
  var GENERIC_COMPONENT = ${GENERIC_COMPONENT_SRC};

  // Is the component target the name of a PRIMITIVE rather than of anything the app authored? Used far below, and only to decide what a ZERO-match component filter means.
  //
  // Verified live on device 2026-08-22, six mounted inputs: component: "TextInput" matched all six, because the match is a case-insensitive SUBSTRING over the collected authored names and wrappers called InternalTextInput / StyledTextInput contain it. RN's own TextInput fiber never reaches that list (RN_PRIMITIVES filters it, and it is a forwardRef whose name __eb_name cannot read), so on an app whose wrappers are named otherwise the same target matches nothing at all — that is the production shape (VisitSearchBarV2, SheetPriceCardV2, StepperV2). App-dependent, not universal, so the filter itself stays exactly as it is.
  //
  // The two injected filters list neither TextInput nor AndroidTextInput (verified 2026-08-22 — RCT* is covered by RN_PRIMITIVES, those two by nothing), so the host list this file already declares carries the rest.
  //
  // Only when the caller ALSO gave no testID and no textMatch: those run their own branch, and a fall-through there would resolve a field they never described.
  var __eb_primName = wantComponent !== null &&
    (RN_PRIMITIVES.test(wantComponent) || GENERIC_COMPONENT.test(wantComponent) ||
     HOSTS.indexOf(wantComponent) !== -1 || String(wantComponent).toLowerCase() === "textinput");
  var __eb_primitiveComponent = wantTestID === null && wantText === null && __eb_primName;

  // The fiber whose onChangeText we call and whose value we read: the INNERMOST
  // composite carrying it. Host fibers are skipped — props are spread down to
  // them, so the host's onChangeText is the same function reached one level up,
  // but only the composite is a documented RN contract of (text: string).
  function __eb_owner(hostFiber) {
    for (var p = hostFiber; p; p = p.return) {
      if (typeof p.type === "string") continue;
      if (p.memoizedProps && typeof p.memoizedProps.onChangeText === "function") return p;
    }
    return null;
  }

  // A field's descriptive props. An input with NO onChangeText has no owner
  // composite at all, so reading placeholder/value from the owner alone makes
  // handler-less fields invisible to textMatch and blank in candidate lists.
  function __eb_props(hostFiber) {
    var o = __eb_owner(hostFiber);
    return (o && o.memoizedProps) || hostFiber.memoizedProps || {};
  }

  // The field wrapper — the OUTERMOST ancestor still carrying onChangeText.
  //
  // A generic capped climb cannot find this. Measured on a real form: the
  // wrapper (FormInput) sits 10 levels above the host behind four plain Views,
  // so a 4-composite budget is spent on Views long before reaching it, and
  // every input resolves to nothing. get_screen_state only names it because it
  // matches that fiber directly. onChangeText is the signal that separates a
  // field's own wrapper from the layout Views around it.
  function __eb_fieldFiber(hostFiber) {
    var best = null;
    var p = hostFiber;
    var d = 0;
    while (p && d < 30) {
      if (typeof p.type !== "string" && p.memoizedProps &&
          typeof p.memoizedProps.onChangeText === "function") {
        var n = __eb_name(p.type);
        if (n && !RN_PRIMITIVES.test(n) && !GENERIC_COMPONENT.test(n)) best = p;
      }
      p = p.return;
      d++;
    }
    return best;
  }

  // testID at the host or its controlling owner ONLY — never an arbitrary
  // ancestor. Climbing freely picks up a ScrollView's internal nativeID: on a
  // 7-field form every input answered to testID "7", so one target matched
  // them all. nativeID is accepted only as a fallback on those same two fibers.
  function __eb_testIDOf(hostFiber) {
    var owner = __eb_owner(hostFiber);
    var scope = owner && owner !== hostFiber ? [hostFiber, owner] : [hostFiber];
    var s;
    for (s = 0; s < scope.length; s++) {
      var mp = scope[s].memoizedProps;
      if (mp && mp.testID) return mp.testID;
    }
    for (s = 0; s < scope.length; s++) {
      var mp2 = scope[s].memoizedProps;
      if (mp2 && mp2.nativeID) return mp2.nativeID;
    }
    return null;
  }

  // The authored component name. Prefer the field wrapper; fall back to the
  // capped composite climb get_screen_state uses for inputs that have no
  // wrapper of their own. The filters matter either way — without them every
  // input reports "TextAncestorContext", which names nothing and matches all.
  function __eb_componentFiber(hostFiber) {
    var field = __eb_fieldFiber(hostFiber);
    if (field) return field;
    var an = hostFiber.return;
    var composites = 0;
    var dep = 0;
    while (an && dep < 12 && composites < 4) {
      if (typeof an.type !== "string" && an.type !== null) {
        var n = __eb_name(an.type);
        if (n) {
          composites++;
          if (!RN_PRIMITIVES.test(n) && !GENERIC_COMPONENT.test(n)) return an;
        }
      }
      an = an.return;
      dep++;
    }
    return null;
  }

  function __eb_componentOf(hostFiber) {
    var cf = __eb_componentFiber(hostFiber);
    return cf ? __eb_name(cf.type) : null;
  }

  // EVERY authored name on the path from the host up to the field wrapper.
  //
  // Display resolves a field to one name (the wrapper), but get_screen_state
  // names the same field by its INNERMOST composite — so a caller reading the
  // screen can legitimately hold either name. Matching against the display name
  // alone made one of the two names printed on screen fail to resolve, and the
  // resulting "no TextInput matched that target" is indistinguishable from the
  // field genuinely not being there.
  //
  // Bounded the same way the display climb is: at the wrapper when there is
  // one, else the 4-composite budget — never further, or a target would match
  // on the name of the screen the field happens to sit in.
  function __eb_componentNames(hostFiber) {
    var names = [];
    var stop = __eb_fieldFiber(hostFiber);
    var p = hostFiber;
    var d = 0;
    var composites = 0;
    while (p && d < 30) {
      if (typeof p.type !== "string" && p.type !== null) {
        var n = __eb_name(p.type);
        if (n) {
          composites++;
          if (!RN_PRIMITIVES.test(n) && !GENERIC_COMPONENT.test(n) && names.indexOf(n) === -1) {
            names.push(n);
          }
        }
      }
      if (stop) { if (p === stop) break; }
      else if (composites >= 4) break;
      p = p.return;
      d++;
    }
    return names;
  }

  // The field's visible label — the text the wrapper renders beside the input
  // ("First Name"), which is how a human identifies a field and how
  // get_screen_state prints it. Host input subtrees are skipped so a field's
  // own value never becomes its label.
  function __eb_labelOf(hostFiber) {
    var cf = __eb_componentFiber(hostFiber);
    var parts = [];
    if (cf) (function collect(f, d) {
      if (!f || d > 14 || parts.length >= 4) return;
      // Never descend into an input: a field's own value must not become its label.
      if (HOSTS.indexOf(__eb_name(f.type)) !== -1) return;
      var mp = f.memoizedProps;
      if (mp && typeof mp.children === "string" && mp.children.trim().length > 0) {
        // Take the outermost fiber of a text branch and stop. A single label
        // repeats down its Text -> RCTText chain, which otherwise renders as
        // "Title Title Title *".
        parts.push(mp.children.trim());
        if (f.sibling) collect(f.sibling, d);
        return;
      }
      if (f.child) collect(f.child, d + 1);
      if (f.sibling) collect(f.sibling, d);
    })(cf.child, 0);
    return parts.length ? parts.join(" ").slice(0, 80) : __eb_outerLabel(hostFiber);
  }

  // One fiber and its subtree, bounded: its first text, and whether it holds an input. Never walks the fiber's own siblings. A subtree too big to walk counts as holding an input, so an input nested past the cap never lends its label to the next field.
  function __eb_peek(f) {
    var out = { text: null, input: false };
    var n = 0;
    (function walk(x, d, solo) {
      while (x && !out.input) {
        if (n++ >= 200) { out.input = true; return; }
        if (HOSTS.indexOf(__eb_name(x.type)) !== -1) { out.input = true; return; }
        var mp = x.memoizedProps;
        if (out.text === null && mp && typeof mp.children === "string" && mp.children.trim().length > 0) out.text = mp.children.trim();
        if (x.child) { if (d < 14) walk(x.child, d + 1, false); else out.input = true; }
        x = solo ? null : x.sibling;
      }
    })(f, 0, true);
    return out;
  }

  // The label when nothing inside the field's wrapper names it: the form renders it OUTSIDE.
  //
  // Telemetry 30d to 2026-12-14: many "no TextInput matched that target" misses on a textMatch are fields with no placeholder, label or testID whose label sits elsewhere: six bare <TextInput /> under sibling Texts (textMatch=Colonia, Codigo Postal, Numero ext), and react-native-paper outlined inputs (placeholder " ", testID "text-input-outlined") whose label is a string prop on an ancestor.
  //
  // First a string label prop on a near ancestor. Then the closest sibling BEFORE the field's branch that holds text, climbing a few levels. Both climbs stop at any level holding another input, so one field's label (or a group wrapper's) never leaks to its neighbour. A text over 40 characters is prose, not a label. Known limit: in a flat form a short screen title right before the first field (<Text>Create account</Text><TextInput />) still labels it.
  function __eb_outerLabel(hostFiber) {
    var a, d, s;
    climb: for (var ab = hostFiber, a = hostFiber.return, d = 0; a && d < 8; ab = a, a = a.return, d++) {
      for (s = a.child; s; s = s.sibling) if (s !== ab && __eb_peek(s).input) break climb;
      if (a.memoizedProps && typeof a.memoizedProps.label === "string" && a.memoizedProps.label.trim()) return a.memoizedProps.label.trim().slice(0, 80);
    }
    for (var b = hostFiber, d2 = 0; b.return && d2 < 6; b = b.return, d2++) {
      var before = [];
      for (s = b.return.child; s && s !== b; s = s.sibling) before.push(s);
      for (var j = before.length - 1; j >= 0; j--) {
        var pk = __eb_peek(before[j]);
        if (pk.input) return null;
        if (pk.text) return pk.text.length <= 40 ? pk.text : null;
      }
      for (s = b.sibling; s; s = s.sibling) if (__eb_peek(s).input) return null;
    }
    return null;
  }

  // maxLength from the owner's props, else the host's: a wrapper that sets it on the inner TextInput only leaves it off the owner.
  function __eb_maxLen(h) {
    var m = __eb_props(h).maxLength;
    if (typeof m !== "number" && h.memoizedProps) m = h.memoizedProps.maxLength;
    return typeof m === "number" ? m : null;
  }

  function __eb_describe(hostFiber, idx) {
    var op = __eb_props(hostFiber);
    return {
      index: idx,
      component: __eb_componentOf(hostFiber),
      label: __eb_labelOf(hostFiber),
      placeholder: op.placeholder != null ? String(op.placeholder) : null,
      value: op.value != null ? maskSecureValue(op, String(op.value), hostFiber) : null,
      testID: __eb_testIDOf(hostFiber)
    };
  }

  var __eb_inputs = [];
  // Inputs under a hidden scene (a screen kept mounted under a push, an unfocused tab or drawer route), judged by the same predicate get_screen_state prunes with.
  var __eb_hiddenIn = [];
  for (var k = 0; k < allRoots.length; k++) {
    (function walk(f, depth, hid) {
      if (!f || depth > 600) return;
      var under = hid || isHiddenNavigationScene(__eb_name(f.type), f.memoizedProps);
      if (HOSTS.indexOf(__eb_name(f.type)) !== -1) {
        __eb_inputs.push(f);
        if (under) __eb_hiddenIn.push(f);
      }
      if (f.child) walk(f.child, depth + 1, under);
      if (f.sibling) walk(f.sibling, depth, hid);
    })(allRoots[k].current, 0, false);
  }
  if (__eb_inputs.length === 0) return { found: false, reason: "no TextInput found on screen", totalInputs: 0 };
  // Visible inputs first. Telemetry 30d to 2026-12-14 and a device check: textMatch "Email" was ambiguous because the screen underneath the current one had its own "Email" field. When the detector hides everything it is wrong, so every input stays in play.
  var __eb_mounted = __eb_inputs;
  var __eb_shown = [];
  for (var si = 0; si < __eb_mounted.length; si++) {
    if (__eb_hiddenIn.indexOf(__eb_mounted[si]) === -1) __eb_shown.push(__eb_mounted[si]);
  }
  if (__eb_shown.length > 0) __eb_inputs = __eb_shown;

  // EVERY match is collected. Taking the first silently is how a form gets the
  // right text written into the wrong field and still verifies clean — the
  // exact class of confident-but-wrong result this tool exists to remove.
  var __eb_matches = [];
  // Inputs whose ancestor chain carries the wanted testID — a wrapper match.
  var __eb_wrapHits = [];
  var i;

  // The pin, tried FIRST: the native tag of a field already resolved by an earlier op in the same call.
  //
  // A query is a description and a write changes the thing being described, so every predicate below is destroyed by the very write it was used to aim. The tag is not — it survives the value being replaced, which is the whole reason it exists. Telemetry 2026-08-22: 83 of the 145 bad_target failures in 7 days are a textMatch aimed at a value the same call had just overwritten.
  //
  // Verified live 2026-08-22 on RN 0.85 with newArchEnabled: __eb_pub resolves to a ReactNativeElement carrying a real __nativeTag, so this works on Fabric as well as on the legacy architecture. A host that yields no tag matches nothing here and falls straight through, which is also what a genuine remount does — the fall-through IS the safety net, and no other fallback is wanted.
  if (wantTag !== null) {
    for (i = 0; i < __eb_mounted.length; i++) {
      var tp = __eb_pub(__eb_mounted[i]);
      if (tp && tp.__nativeTag === wantTag) __eb_matches.push(__eb_mounted[i]);
    }
  }
  var __eb_pinned = __eb_matches.length > 0;
  if (__eb_pinned && __eb_inputs.indexOf(__eb_matches[0]) === -1) __eb_inputs = __eb_mounted;
  var __eb_index = ${typeof query?.index === "number" ? String(query.index) : "null"};

  function __eb_words(s) { return String(s).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_.\\s]+/g, " ").toLowerCase().trim(); }

  var __eb_anyTarget = wantTestID !== null || wantComponent !== null || wantText !== null;
  for (var __eb_pass = 0; !__eb_pinned && __eb_pass < 2; __eb_pass++) {
    if (__eb_pass === 1) {
      // Nothing visible matched the target: it may sit on a scene the detector misjudged, so the target is tried against every mounted input, as before.
      if (__eb_matches.length > 0 || !__eb_anyTarget || __eb_inputs === __eb_mounted) break;
      __eb_inputs = __eb_mounted;
      __eb_matches = [];
      __eb_wrapHits = [];
    }
    if (wantTestID !== null) {
      for (i = 0; i < __eb_inputs.length; i++) {
        if (__eb_testIDOf(__eb_inputs[i]) === wantTestID) __eb_matches.push(__eb_inputs[i]);
      }
      // The testID is on a WRAPPER, not on the TextInput itself. A custom
      // <Input testID="login-password"> that puts its testID on the container
      // View is the ordinary RN shape, and the deliberately narrow scope of
      // __eb_testIDOf (host + controlling owner) cannot see it. Telemetry for
      // the week to 2026-09-19: 10 of the 17 bad_target misses named a testID
      // that plainly belonged to the screen in view (login-password,
      // salary-input, local-payee-information-view-iban-input) while NOT ONE
      // mounted input carried any testID at all.
      //
      // Accepted ONLY when exactly one input answers. That is what keeps the
      // collision this scope was narrowed for: a ScrollView's shared ancestor
      // id answers for every field beneath it, and an ambiguous match is no
      // match. testID only, never nativeID, and never when the strict pass
      // already found something.
      if (__eb_matches.length === 0) {
        for (i = 0; i < __eb_inputs.length; i++) {
          for (var wa = __eb_inputs[i].return, wd = 0; wa && wd < 12; wa = wa.return, wd++) {
            var wp = wa.memoizedProps;
            if (wp && wp.testID === wantTestID) { __eb_wrapHits.push(__eb_inputs[i]); break; }
          }
        }
        if (__eb_wrapHits.length === 1) __eb_matches.push(__eb_wrapHits[0]);
      }
    }
    var __eb_tidHits = wantTestID !== null ? __eb_matches.slice() : [];
    // Names the filter that emptied a set the testID had matched, for the miss message.
    var __eb_excludedBy = null;
    // Every predicate given narrows the set: they combine with AND. Telemetry 30d to 2026-12-14: an else-if chain silently dropped textMatch whenever component was also given, so component=TextInput textMatch="Result in reps" answered "5 inputs match, pass index" and component=AuthField textMatch="code from the email" answered 2.
    var __eb_set = wantTestID !== null ? __eb_matches : __eb_inputs;
    // A primitive component name describes nothing the app authored, so next to another predicate it is ignored rather than allowed to filter the field out.
    if (wantComponent !== null && !(__eb_primName && (wantTestID !== null || wantText !== null))) {
      var wc = String(wantComponent).toLowerCase();
      var __eb_byComp = [];
      for (i = 0; i < __eb_set.length; i++) {
        var cns = __eb_componentNames(__eb_set[i]);
        var hit = false;
        for (var ci = 0; ci < cns.length; ci++) {
          if (cns[ci].toLowerCase().indexOf(wc) !== -1) { hit = true; break; }
        }
        if (hit) __eb_byComp.push(__eb_set[i]);
      }
      if (__eb_set.length > 0 && __eb_byComp.length === 0) __eb_excludedBy = 'component "' + wantComponent + '"';
      __eb_set = __eb_byComp;
    }
    if (wantText !== null) {
      var wt = String(wantText).toLowerCase();
      var __eb_byText = [];
      for (i = 0; i < __eb_set.length; i++) {
        var mp3 = __eb_props(__eb_set[i]);
        var hay = String(
          (mp3.value || "") + " " + (mp3.placeholder || "") + " " +
          (mp3.accessibilityLabel || "") + " " + (__eb_labelOf(__eb_set[i]) || "")
        ).toLowerCase();
        if (hay.indexOf(wt) !== -1) __eb_byText.push(__eb_set[i]);
      }
      // The testID as a last resort, as whole words split on - _ . and camelCase, so "name" does not reach "username-input". Telemetry 30d to 2026-12-14: textMatch=Email missed an input whose only identifier was testID "sign-in-email-input".
      if (__eb_byText.length === 0) {
        var wtw = " " + __eb_words(wantText) + " ";
        for (i = 0; i < __eb_set.length; i++) {
          var tid = __eb_testIDOf(__eb_set[i]);
          if (tid && (" " + __eb_words(tid) + " ").indexOf(wtw) !== -1) __eb_byText.push(__eb_set[i]);
        }
      }
      // Several substring hits, but exactly one field is NAMED the query: take it. Telemetry 30d to 2026-12-14: textMatch=Email matched the Email field and "Search by name, email or company", and one install failed on that 6 times. Only without an index: an index chooses among the substring hits and stays authoritative.
      if (__eb_byText.length > 1 && __eb_index === null) {
        var wte = wt.trim();
        var __eb_exact = [];
        for (i = 0; i < __eb_byText.length; i++) {
          var mp4 = __eb_props(__eb_byText[i]);
          var names = [mp4.placeholder, mp4.accessibilityLabel, __eb_labelOf(__eb_byText[i]), __eb_testIDOf(__eb_byText[i])];
          for (var ni = 0; ni < names.length; ni++) {
            if (names[ni] != null && String(names[ni]).trim().toLowerCase() === wte) { __eb_exact.push(__eb_byText[i]); break; }
          }
        }
        if (__eb_exact.length === 1) __eb_byText = __eb_exact;
      }
      // testID is the more precise identifier: when it names exactly one field and only textMatch disagrees, the testID wins. A textMatch aimed at the value being replaced stops matching once the value changes.
      if (__eb_set.length > 0 && __eb_byText.length === 0) {
        if (wantTestID !== null && __eb_set.length === 1) __eb_byText = __eb_set;
        else __eb_excludedBy = 'textMatch "' + wantText + '"';
      }
      __eb_set = __eb_byText;
    }
    if (wantTestID !== null || wantComponent !== null || wantText !== null) __eb_matches = __eb_set;
  }
  // No match on either pass: the untargeted fallback and the candidate lists below speak about the visible screen.
  if (!__eb_pinned && __eb_matches.length === 0 && __eb_shown.length > 0) __eb_inputs = __eb_shown;

  // Untargeted — or a component filter that named a primitive and matched NOTHING.
  //
  // The second case is C1. A component: "TextInput" target selects every input on an app whose wrappers happen to contain that substring, and that 6-way "pass index to choose one" answer is correct and useful, so it is left alone. On an app whose wrappers do not, the same target selected zero and the caller was told "no TextInput matched that target (6 input(s) mounted)" — which reads as the field being absent when six of them are right there. Telemetry 2026-08-22: 145 bad_target failures in 7 days, 32 targeted by component, 12 of those on that one literal string.
  //
  // A primitive name describes nothing the app authored, so it cannot be evidence that the field is missing. Falling through resolves it the way an untargeted call would, and still refuses to guess when there is a real choice to get wrong.
  if (__eb_matches.length === 0 && (__eb_primitiveComponent || (wantTestID === null && wantComponent === null && wantText === null))) {
    // A focused field wins and the index is ignored: inputs of screens kept mounted under a push or in other tabs are numbered too, and clients often fill an optional index with 0. Only with nothing focused does an index address the inputs in mount order, which is how every list this tool prints numbers them (choosing among focused inputs then turned a lone index into a no-focus miss).
    for (i = 0; i < __eb_inputs.length; i++) {
      var pf = __eb_pub(__eb_inputs[i]);
      if (pf && pf.isFocused && pf.isFocused()) __eb_matches.push(__eb_inputs[i]);
    }
    if (__eb_matches.length > 0) __eb_index = null;
    else if (__eb_index !== null) __eb_matches = __eb_inputs.slice();
    // Nothing focused, but only ONE input is mounted: resolve to it instead of
    // demanding a tap or a testID. The refusal to guess exists to stop text
    // landing in the WRONG field, and a wrong field needs a second candidate to
    // exist. Telemetry 2026-08-10: a search sheet with a single field failed
    // this way while there was nothing else the caller could have meant.
    if (__eb_matches.length === 0 && __eb_inputs.length === 1) __eb_matches.push(__eb_inputs[0]);
  }

  // A primitive component target that matched nothing was never a description of a field, so the miss it produces is the no-focus miss, not a "your target is wrong" miss.
  var targeted = (wantTestID !== null || wantComponent !== null || wantText !== null) && !__eb_primitiveComponent;

  if (__eb_matches.length === 0) {
    var candidates = [];
    for (var c = 0; c < __eb_inputs.length && candidates.length < 12; c++) {
      candidates.push(__eb_describe(__eb_inputs[c], c));
    }
    var reason = targeted
      ? ("no TextInput matched that target (" + __eb_inputs.length + " input(s) mounted)")
      : ${JSON.stringify(NO_FOCUS_REASON)};

    // C3, and error-message quality ONLY: no matcher is loosened, nothing is guessed, the miss is still a miss. Verified live 2026-08-22 — testID "name-inpu" against a mounted "name-input" returned the bare "no TextInput matched that target" plus the candidate list, and the list pushes everything useful past the 200-char truncation telemetry applies to the message, so the closest match goes at the FRONT of the string.
    //
    // Telemetry 2026-08-22: 26 of the 145 bad_target failures in 7 days are strict-equality testID misses (login.username.input, search-input, church-search-list-search-input) — names that plainly belong to the screen the caller was looking at, off by a prefix. Containment either way catches those for one lowercase compare per mounted input, which is what this can afford: it runs inside the user's app on every failed call.
    if (__eb_wrapHits.length > 1) {
      // A wrapper DID carry the id, but it wraps more than one field, so
      // resolving it would be a guess between them.
      reason = 'testID "' + wantTestID + '" is on a wrapper around ' + __eb_wrapHits.length +
        ' of the ' + __eb_inputs.length + ' mounted input(s), not on any one of them — target the field itself by placeholder or label (textMatch=), or pass index';
    } else if (__eb_excludedBy !== null && __eb_tidHits.length > 0) {
      // The testID is right; another filter threw the field out. "did you mean" here pushed agents to change a correct testID.
      var tidAt = [];
      for (i = 0; i < __eb_tidHits.length; i++) tidAt.push(__eb_inputs.indexOf(__eb_tidHits[i]));
      reason = 'testID "' + wantTestID + '" matched ' + __eb_tidHits.length + ' input(s) (index ' + tidAt.join(", ") + '), but ' + __eb_excludedBy + ' excluded them; drop or fix that filter';
    } else if (wantTestID !== null) {
      var wid = String(wantTestID).toLowerCase();
      var anyTestID = false;
      for (var h = 0; h < candidates.length; h++) {
        var cid = candidates[h].testID ? String(candidates[h].testID).toLowerCase() : "";
        if (cid && (cid.indexOf(wid) !== -1 || wid.indexOf(cid) !== -1)) {
          reason = 'did you mean testID "' + candidates[h].testID + '" (index ' + candidates[h].index + ')? no mounted input has testID "' + wantTestID + '" (' + __eb_inputs.length + " input(s) mounted)";
          anyTestID = true;
          break;
        }
        if (cid) anyTestID = true;
      }
      // Not one mounted input carries a testID of any kind, and no wrapper
      // above them does either. Repeating the target back is then the least
      // useful thing to say: the caller is guessing at ids this screen simply
      // does not have, and the answer is to stop guessing and describe the
      // field. Six of the eight installs that hit this cluster retried the
      // same invented id at least once.
      if (!anyTestID) {
        reason = 'no input on this screen has a testID (' + __eb_inputs.length +
          ' mounted, none with one, and no wrapper carries "' + wantTestID +
          '" either) — target by placeholder or label instead (textMatch=), or by index, using the list below';
      }
    }
    return {
      found: false,
      reason: reason,
      badTarget: targeted,
      candidates: candidates,
      totalInputs: __eb_inputs.length
    };
  }

  // A pinned tag already names ONE field, so an index carried over from the original query does not apply to it — the index chose among the PREDICATE's matches, and there is only ever one match for a tag. Left in, "index 2" against a single pinned match reports "index 2 is out of range — 1 input(s) matched": a failure invented by the pin, on a call that had just resolved correctly. The index keeps its meaning on the fall-through, where the predicate is doing the matching again.
  if (__eb_pinned) __eb_index = null;
  // One match already names the field, so an index has nothing left to choose. Telemetry 30d to 2026-12-14: 15 of 19 "index N is out of range" failures were index=1 on a target that matched exactly one input (testID=sign-in-email-input, 1 of 3 mounted): agents copy the index from the screen-wide list or count from 1.
  if (__eb_matches.length === 1) __eb_index = null;
  var __eb_pick = __eb_index === null ? 0 : __eb_index;
  if (__eb_index !== null) {
    if (__eb_index < 0 || __eb_index >= __eb_matches.length) {
      return {
        found: false,
        reason: "index " + __eb_index + " is out of range — " + __eb_matches.length + " input(s) matched",
        matchedOnly: true,
        candidates: __eb_matches.map(__eb_describe),
        totalInputs: __eb_inputs.length
      };
    }
  } else if (__eb_matches.length > 1) {
    // Candidates that describe IDENTICALLY are not a choice. A screen kept
    // mounted underneath its own re-push (React Navigation does this) presents
    // the same testID, placeholder, label and value twice, and "pass index to
    // choose one" then asks the caller to pick between two lines of the same
    // text — a coin flip it cannot inform. The later fiber is the visible one:
    // the walk is DFS in mount order, so the screen pushed last is walked last.
    // Only a genuinely distinguishable set still refuses.
    var __eb_shape = [];
    for (i = 0; i < __eb_matches.length; i++) __eb_shape.push(JSON.stringify(__eb_describe(__eb_matches[i], 0)));
    var __eb_identical = true;
    for (i = 1; i < __eb_shape.length; i++) {
      if (__eb_shape[i] !== __eb_shape[0]) { __eb_identical = false; break; }
    }
    if (!__eb_identical) {
      return {
        found: false,
        ambiguous: true,
        reason: __eb_matches.length + " inputs match this target — pass index to choose one, or target more precisely",
        candidates: __eb_matches.map(__eb_describe),
        totalInputs: __eb_inputs.length
      };
    }
    __eb_pick = __eb_matches.length - 1;
  }

  var __eb_host = __eb_matches[__eb_pick];

  var __eb_ownerFiber = __eb_owner(__eb_host);
  var __eb_pubi = __eb_pub(__eb_host);
  // Controlled means the value prop MIRRORS the field's text — the only way to
  // read a field back from JS. RN does not reflect native text into fiber props
  // for uncontrolled inputs (verified on device: the host's text prop stays
  // undefined after typing, though mostRecentEventCount increments; an
  // uncontrolled field
  // cannot be verified this way no matter which write path put the text there.
  var __eb_controlled = !!(__eb_ownerFiber &&
    typeof __eb_ownerFiber.memoizedProps.value === "string");
  var __eb_value = __eb_controlled
    ? String(__eb_ownerFiber.memoizedProps.value) : null;
  var __eb_props_host = __eb_props(__eb_host);
  var __eb_placeholder = __eb_props_host && __eb_props_host.placeholder != null
    ? String(__eb_props_host.placeholder) : null;
  var __eb_maxLength = __eb_maxLen(__eb_host);
  var __eb_keyboardType = __eb_props_host && __eb_props_host.keyboardType != null
    ? String(__eb_props_host.keyboardType) : null;
  var __eb_secure = !!(__eb_props_host && __eb_props_host.secureTextEntry);
  // RN's InternalTextInput keeps the last text native reported in a useState
  // hook, the one right before the {mostRecentEventCount, selection} state
  // (useTextInputStateSynchronization). Found by that neighbour, not by hook
  // position, so a hook added upstream does not silently read the wrong one.
  var __eb_nativeText = null;
  if (!__eb_secure) {
    for (var nf = __eb_host, nd = 0; nf && nd < 8 && __eb_nativeText === null; nf = nf.return, nd++) {
      if (nf.tag !== 0 && nf.tag !== 11 && nf.tag !== 15) continue;
      for (var nh = nf.memoizedState; nh && nh.next; nh = nh.next) {
        var ns = nh.next.memoizedState;
        if (ns && typeof ns === "object" && "mostRecentEventCount" in ns && "selection" in ns) {
          __eb_nativeText = typeof nh.memoizedState === "string" ? nh.memoizedState : "";
          break;
        }
      }
    }
  }
  var __eb_focused = !!(__eb_pubi && __eb_pubi.isFocused && __eb_pubi.isFocused());
  var __eb_tag = __eb_pubi && __eb_pubi.__nativeTag != null ? __eb_pubi.__nativeTag : null;
`;
}

/** The always-present fields of a found result. */
const BASE = `
    found: true,
    focused: __eb_focused,
    nativeTag: __eb_tag,
    value: __eb_value,
    testID: __eb_testIDOf(__eb_host),
    placeholder: __eb_placeholder,
    maxLength: __eb_maxLength,
    keyboardType: __eb_keyboardType,
    controlled: __eb_controlled,
    hasOnChangeText: !!__eb_ownerFiber,
    nativeText: __eb_nativeText,
    secure: __eb_secure`;

export function buildInputExpression(op: InputOp, query?: InputQuery): string {
    let action: string;

    switch (op.kind) {
        case "find":
            // The only op that reports the whole screen. Every later op
            // addresses one already-resolved field, so paying for the full list
            // there would be five serialisations of the same thing per write.
            action = `
  var __eb_all = [];
  for (var ai = 0; ai < __eb_inputs.length && __eb_all.length < 12; ai++) {
    __eb_all.push(__eb_describe(__eb_inputs[ai], ai));
  }
  var __eb_at = __eb_inputs.indexOf(__eb_host);
  var __eb_boxes = [];
  for (var bi = __eb_at; bi < __eb_inputs.length && __eb_maxLen(__eb_inputs[bi]) === 1; bi++) {
    var bp = __eb_pub(__eb_inputs[bi]);
    if (!bp || bp.__nativeTag == null) break;
    __eb_boxes.push(bp.__nativeTag);
  }
  return { ${BASE}, ok: true, allInputs: __eb_all, inputIndex: __eb_at, boxTags: __eb_boxes };`;
            break;

        case "read":
            action = `
  return { ${BASE}, ok: true };`;
            break;

        case "focus":
            action = `
  if (__eb_pubi && typeof __eb_pubi.focus === "function") {
    __eb_pubi.focus();
    // Whether focus took, not that it was asked for: textEntry types keystrokes only into a field that holds focus.
    return { ${BASE}, focused: typeof __eb_pubi.isFocused === "function" ? !!__eb_pubi.isFocused() : true, ok: true, via: "publicInstance.focus" };
  }
  return { ${BASE}, ok: false, via: "input exposes no focus() method" };`;
            break;

        case "blur":
            action = `
  if (__eb_pubi && typeof __eb_pubi.blur === "function") {
    __eb_pubi.blur();
    return { ${BASE}, focused: false, ok: true, via: "publicInstance.blur" };
  }
  return { ${BASE}, ok: false, via: "input exposes no blur() method" };`;
            break;

        case "setValue":
            action = `
  var next = ${JSON.stringify(op.value)};
  if (__eb_ownerFiber) {
    __eb_ownerFiber.memoizedProps.onChangeText(next);
    return { ${BASE}, value: next, ok: true, via: "onChangeText" };
  }
  return { ${BASE}, ok: false, via: "no onChangeText (uncontrolled input)" };`;
            break;

        case "setNative":
            // Sets the native text, then fires onChangeText if the field has
            // one. Both halves matter: without the first the field shows
            // nothing, without the second the app never receives the text —
            // and a field that displays text the app does not have is the
            // "looks right, isn't" failure this tool exists to remove.
            action = `
  var nv = ${JSON.stringify((op as { kind: "setNative"; value: string }).value)};
  if (!__eb_pubi || typeof __eb_pubi.setNativeProps !== "function") {
    return { ${BASE}, ok: false, via: "input exposes no setNativeProps" };
  }
  __eb_pubi.setNativeProps({ text: nv });
  if (__eb_ownerFiber) {
    __eb_ownerFiber.memoizedProps.onChangeText(nv);
    return { ${BASE}, value: __eb_controlled ? nv : __eb_value, ok: true, via: "setNativeProps+onChangeText" };
  }
  return { ${BASE}, ok: true, via: "setNativeProps" };`;
            break;

        case "clear":
            // Only a controlled field can be cleared through its handler. On an
            // uncontrolled one that handler may be a no-op (or may not drive the
            // text at all), so calling it clears nothing while reporting success.
            action = `
  if (__eb_controlled) {
    __eb_ownerFiber.memoizedProps.onChangeText("");
    return { ${BASE}, value: "", ok: true, via: "onChangeText" };
  }
  if (__eb_pubi && typeof __eb_pubi.clear === "function") {
    __eb_pubi.clear();
    return { ${BASE}, value: null, ok: true, via: "publicInstance.clear" };
  }
  return { ${BASE}, ok: false, via: "input exposes no clear() method" };`;
            break;
    }

    return `(() => {${prelude(query)}${action}
})()`;
}
