import { describe, it, expect, afterEach } from "@jest/globals";
import { buildDomCollectJs, buildDomPrepareJs, type DomCollection, type DomQuery } from "../../core/chromium.js";

/**
 * Just enough DOM to run the injected collector and prepare scripts for real.
 * Only what those scripts touch; a hidden element measures 0x0, as in a browser.
 */
interface FakeEl {
    tagName: string;
    attrs: Record<string, string>;
    textContent: string;
    innerText: string;
    hidden?: boolean;
    rect?: { x: number; y: number; width: number; height: number };
    type?: string;
    value?: string;
    isContentEditable?: boolean;
    children: FakeEl[];
    parent?: FakeEl;
    scrolls: unknown[];
}

function el(tagName: string, opts: Partial<FakeEl> = {}, children: FakeEl[] = []): FakeEl {
    const e: FakeEl = { tagName, attrs: {}, textContent: "", innerText: "", scrolls: [], ...opts, children };
    for (const c of children) c.parent = e;
    return e;
}

function descendants(e: FakeEl): FakeEl[] {
    return e.children.flatMap((c) => [c, ...descendants(c)]);
}

function wire(e: FakeEl): void {
    const node = e as unknown as Record<string, unknown>;
    node.id = e.attrs.id ?? "";
    node.isConnected = true;
    node.parentElement = e.parent ?? null;
    node.getAttribute = (n: string) => e.attrs[n] ?? null;
    node.getBoundingClientRect = () => {
        const r = e.hidden ? { x: 0, y: 0, width: 0, height: 0 } : (e.rect ?? { x: 10, y: 10, width: 100, height: 20 });
        return { ...r, top: r.y, left: r.x, bottom: r.y + r.height, right: r.x + r.width };
    };
    node.contains = (o: FakeEl) => { for (let p: FakeEl | undefined = o; p; p = p.parent) if (p === e) return true; return false; };
    node.querySelectorAll = (sel: string) => {
        const all = descendants(e);
        return sel === "*" ? all : all.filter((d) => d.tagName === "INPUT" || d.tagName === "TEXTAREA" || d.isContentEditable);
    };
    node.scrollIntoView = (opts: unknown) => { e.scrolls.push(opts); };
    e.children.forEach(wire);
}

const g = globalThis as Record<string, unknown>;
const GLOBALS = ["document", "getComputedStyle", "innerWidth", "innerHeight", "devicePixelRatio", "__eb_domTargets"];

function mount(body: FakeEl): void {
    wire(body);
    g.document = { body, activeElement: body, elementFromPoint: () => null };
    g.getComputedStyle = () => ({ visibility: "visible" });
    g.innerWidth = 400;
    g.innerHeight = 600;
    g.devicePixelRatio = 1;
}

const collect = (q: DomQuery) => JSON.parse(new Function(`return ${buildDomCollectJs(q)};`)()) as DomCollection;

afterEach(() => { for (const k of GLOBALS) delete g[k]; });

describe("DOM collector, text mode", () => {
    it("does not fall back to a visible container when the matching text is hidden inside it", () => {
        const hidden = el("SPAN", { textContent: "Delete", innerText: "", hidden: true });
        const menu = el("DIV", { textContent: "Menu Delete", innerText: "Menu" }, [el("SPAN", { textContent: "Menu", innerText: "Menu" }), hidden]);
        mount(el("BODY", {}, [menu]));
        expect(collect({ mode: "tap", text: "Delete" }).candidates).toEqual([]);
    });

    it("still finds the visible innermost match", () => {
        const btn = el("BUTTON", { textContent: "Save", innerText: "Save" }, [el("SPAN", { textContent: "Save", innerText: "Save" })]);
        mount(el("BODY", {}, [btn]));
        const r = collect({ mode: "tap", text: "Save" });
        expect(r.candidates.map((c) => c.tag)).toEqual(["span"]);
    });
});

describe("DOM collector, text mode on a deep page", () => {
    it("keeps innermost matches in linear time, not one contains() per pair", () => {
        let leaf = el("SPAN", { textContent: "x", innerText: "x" });
        for (let n = 0; n < 300; n++) leaf = el("DIV", { textContent: "x", innerText: "x" }, [leaf]);
        const sibling = el("P", { textContent: "x", innerText: "x" });
        mount(el("BODY", {}, [leaf, sibling]));
        let calls = 0;
        for (const d of [leaf, ...descendants(leaf), sibling]) {
            const node = d as unknown as { contains: (o: unknown) => boolean };
            const orig = node.contains;
            node.contains = (o: unknown) => { calls++; return orig(o); };
        }
        const r = collect({ mode: "tap", text: "x" });
        expect(r.candidates.map((c) => c.tag)).toEqual(["span", "p"]);
        expect(calls).toBeLessThan(1000);
    });
    it("reports a hidden window in its viewport", () => {
        mount(el("BODY", {}, []));
        (g.document as Record<string, unknown>).visibilityState = "hidden";
        expect(collect({ mode: "tap", text: "x" }).viewport.hidden).toBe(true);
    });
});

describe("DOM collector, input mode on a wrapper", () => {
    it("lists every field under a wrapper testID instead of picking the first", () => {
        const form = el("FORM", { attrs: { "data-testid": "login-form" } }, [
            el("INPUT", { type: "email", value: "" }),
            el("INPUT", { type: "password", value: "" }),
        ]);
        mount(el("BODY", {}, [form]));
        expect(collect({ mode: "input", testID: "login-form" }).candidates).toHaveLength(2);
    });

    it("never names a tap target or matches text by a password's value", () => {
        const pw = el("INPUT", { type: "password", value: "hunter2", attrs: { id: "password" } });
        mount(el("BODY", {}, [pw]));
        expect(collect({ mode: "tap", testID: "password" }).candidates.map((c) => c.text)).toEqual(["[password]"]);
        expect(collect({ mode: "tap", text: "hunter" }).candidates).toEqual([]);
    });

    it("never lists a password field's value", () => {
        const form = el("FORM", { attrs: { "data-testid": "login-form" } }, [
            el("INPUT", { type: "email", value: "a@b.co" }),
            el("INPUT", { type: "password", value: "hunter2" }),
        ]);
        mount(el("BODY", {}, [form]));
        expect(collect({ mode: "input", testID: "login-form" }).candidates.map((c) => c.value)).toEqual(["a@b.co", "[password]"]);
    });

    it("resolves a wrapper around exactly one field", () => {
        const wrap = el("DIV", { attrs: { "data-testid": "email" } }, [el("INPUT", { type: "email", value: "" }), el("BUTTON", { type: "submit" })]);
        mount(el("BODY", {}, [wrap]));
        expect(collect({ mode: "input", testID: "email" }).candidates.map((c) => c.tag)).toEqual(["input"]);
    });
});

describe("DOM collector, input mode on a rich-text editor", () => {
    // Telemetry: one Lexical editor came back as "2 fields match this target" (the host and a wrapper inside it).
    const editor = () => {
        const p = el("P", { isContentEditable: true, innerText: "\uFEFF\n\nEnviar mensagem para Matriz v5" });
        const inner = el("DIV", { isContentEditable: true, innerText: "\uFEFF\n\nEnviar mensagem para Matriz v5" }, [p]);
        const host = el("DIV", { isContentEditable: true, innerText: "\uFEFF\n\nEnviar mensagem para Matriz v5", attrs: { "aria-label": "Enviar mensagem para Matriz v5" } }, [inner]);
        return { host, inner, p };
    };

    it("lists the editing host once, not every node inside it", () => {
        const { host } = editor();
        mount(el("BODY", {}, [host]));
        expect(collect({ mode: "input", textMatch: "Enviar mensagem" }).candidates).toHaveLength(1);
        expect(collect({ mode: "input", textMatch: "Enviar mensagem" }).candidates[0].label).toBe("Enviar mensagem para Matriz v5");
    });

    it("resolves a testID on a node inside the editor to its host", () => {
        const { host, inner } = editor();
        inner.attrs["data-testid"] = "composer-inner";
        mount(el("BODY", {}, [host]));
        collect({ mode: "input", testID: "composer-inner" });
        expect(g.__eb_domTargets).toEqual([host]);
    });

    it("an untargeted call takes the focused editor even when focus sits on a node inside it", () => {
        const { host, p } = editor();
        mount(el("BODY", {}, [host]));
        (g.document as Record<string, unknown>).activeElement = p;
        expect(collect({ mode: "input" }).focused).toBe(true);
        expect(g.__eb_domTargets).toEqual([host]);
    });

    it("an untargeted call follows focus into an open shadow root and keeps a 0x0 focused field", () => {
        const field = el("TEXTAREA", { value: "", hidden: true });
        const shadowHost = el("X-EDITOR");
        mount(el("BODY", {}, [shadowHost]));
        wire(field);
        (shadowHost as unknown as Record<string, unknown>).shadowRoot = { activeElement: field };
        (g.document as Record<string, unknown>).activeElement = shadowHost;
        const r = collect({ mode: "input" });
        expect(r.focused).toBe(true);
        expect(r.total).toBe(1);
        expect(g.__eb_domTargets).toEqual([field]);
    });
});

describe("prepare script", () => {
    it("scrolls instantly, so the rect it reads next is the post-scroll one on a scroll-behavior:smooth page", () => {
        const target = el("BUTTON", { rect: { x: 10, y: 900, width: 100, height: 20 } });
        mount(el("BODY", {}, [target]));
        g.__eb_domTargets = [target];
        new Function(`return ${buildDomPrepareJs(0)};`)();
        expect(target.scrolls).toEqual([{ block: "center", inline: "center", behavior: "instant" }]);
    });
});
