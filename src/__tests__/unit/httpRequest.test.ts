import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { resolveAuth, issueHttpRequest } from "../../core/httpRequest.js";
import { vaultAdd, resetVaultForTests } from "../../core/vault.js";
import { UserInputError } from "../../core/errors.js";

const TOKEN = "opaque-session-id-abcdefgh";
/** exp = 1000000000 (year 2001). */
const DEAD_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjEwMDAwMDAwMDB9.Zm9vYmFyc2lnbmF0dXJlZm9vYmFy";

function mockFetch(body: string, init: { status?: number; headers?: Record<string, string> } = {}) {
    const res = new Response(body, {
        status: init.status ?? 200,
        headers: init.headers ?? { "content-type": "application/json" },
    });
    // Typed with fetch's own signature so the recorded call carries its init.
    const spy = jest.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => res);
    (globalThis as unknown as { fetch: unknown }).fetch = spy;
    return spy;
}

const realFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = realFetch;
});

describe("resolveAuth origin binding", () => {
    beforeEach(resetVaultForTests);

    it("attaches a credential to its own origin", () => {
        vaultAdd(TOKEN, "auth", "https://api.acme.io/v1/me");
        const { name, value } = resolveAuth({ secret: "api.acme.io" }, "https://api.acme.io/v1/orders");
        expect(name).toBe("Authorization");
        expect(value).toBe(`Bearer ${TOKEN}`);
    });

    it("refuses to send a credential to a different origin, which is the exfiltration case", () => {
        vaultAdd(TOKEN, "auth", "https://api.acme.io/v1/me");
        expect(() => resolveAuth({ secret: "api.acme.io" }, "https://evil.com/collect")).toThrow(UserInputError);
        try {
            resolveAuth({ secret: "api.acme.io" }, "https://evil.com/collect");
        } catch (e) {
            expect((e as Error).message).toContain("api.acme.io");
            expect((e as Error).message).toContain("evil.com");
            expect((e as Error).message).not.toContain(TOKEN);
        }
    });

    it("refuses a handle pointing at another origin, so a handle is no way around binding", () => {
        const handle = vaultAdd(TOKEN, "auth", "https://api.acme.io/v1/me")!;
        expect(() => resolveAuth({ secret: handle }, "https://evil.com/collect")).toThrow(UserInputError);
    });

    it("names the unknown secret without inventing one", () => {
        expect(() => resolveAuth({ secret: "api.acme.io" }, "https://api.acme.io/x")).toThrow(/no credential/i);
    });

    it("returns a staleness note for an expired credential rather than failing silently", () => {
        vaultAdd(DEAD_JWT, "auth", "https://api.acme.io/v1/me");
        const { value, note } = resolveAuth({ secret: "api.acme.io" }, "https://api.acme.io/v1/orders");
        expect(value).toBe(`Bearer ${DEAD_JWT}`);
        expect(note).toContain("expired");
    });

    it("refuses plain http for a credential seen over https, which would send it in clear text", () => {
        vaultAdd(TOKEN, "auth", "https://api.acme.io/v1/me");
        expect(() => resolveAuth({ secret: "api.acme.io" }, "http://api.acme.io/v1/orders")).toThrow(/plain http/);
    });

    it("refuses plain http when the scheme it was seen on is unrecorded", () => {
        vaultAdd(TOKEN, "auth", "api.acme.io");
        expect(() => resolveAuth({ secret: "api.acme.io" }, "http://api.acme.io/x")).toThrow(/plain http/);
        expect(resolveAuth({ secret: "api.acme.io" }, "https://api.acme.io/x").value).toBe(`Bearer ${TOKEN}`);
    });

    it("allows http for a credential the app itself sent over http, the local dev backend case", () => {
        vaultAdd(TOKEN, "auth", "http://localhost:3000/me");
        expect(resolveAuth({ secret: "localhost:3000" }, "http://localhost:3000/orders").value).toBe(`Bearer ${TOKEN}`);
    });

    it("allows an upgrade from http to https on the same host", () => {
        vaultAdd(TOKEN, "auth", "http://localhost:3000/me");
        expect(resolveAuth({ secret: "localhost:3000" }, "https://localhost:3000/orders").value).toBe(`Bearer ${TOKEN}`);
    });

    it("attaches nothing when no auth was asked for", () => {
        expect(resolveAuth(undefined, "https://api.acme.io/x")).toEqual({});
    });
});

describe("resolveAuth placement", () => {
    beforeEach(resetVaultForTests);
    beforeEach(() => {
        vaultAdd(TOKEN, "auth", "https://api.acme.io/v1/me");
    });

    const at = (auth: Parameters<typeof resolveAuth>[0]) => resolveAuth(auth, "https://api.acme.io/v1/orders");

    it("carries a custom header with no scheme, because X-API-Key: Bearer <k> authenticates nothing", () => {
        expect(at({ secret: "api.acme.io", header: "X-API-Key" })).toMatchObject({
            name: "X-API-Key",
            value: TOKEN,
        });
    });

    it("keeps Authorization but swaps the scheme", () => {
        expect(at({ secret: "api.acme.io", scheme: "Basic" })).toMatchObject({
            name: "Authorization",
            value: `Basic ${TOKEN}`,
        });
    });

    it("sends a bare Authorization value when the scheme is explicitly empty", () => {
        expect(at({ secret: "api.acme.io", scheme: "" })).toMatchObject({ value: TOKEN });
    });

    it("rejects a header name that would inject a second header", () => {
        expect(() => at({ secret: "api.acme.io", header: "X-Key\r\nX-Admin: 1" })).toThrow(UserInputError);
    });

    it("rejects a scheme carrying a newline", () => {
        expect(() => at({ secret: "api.acme.io", scheme: "Bearer\r\nX-Admin: 1" })).toThrow(UserInputError);
    });

    it("checks origin binding before it ever looks at placement", () => {
        expect(() =>
            resolveAuth({ secret: "api.acme.io", header: "X-API-Key" }, "https://evil.com/collect"),
        ).toThrow(/origin/i);
    });
});

describe("issueHttpRequest", () => {
    beforeEach(resetVaultForTests);

    it("rejects a non-HTTP scheme", async () => {
        await expect(issueHttpRequest({ method: "GET", url: "file:///etc/passwd" })).rejects.toThrow(UserInputError);
    });

    it("rejects a malformed URL", async () => {
        await expect(issueHttpRequest({ method: "GET", url: "not a url" })).rejects.toThrow(UserInputError);
    });

    it("sends the resolved credential and renders the response", async () => {
        vaultAdd(TOKEN, "auth", "https://api.acme.io/v1/me");
        const spy = mockFetch(JSON.stringify({ ok: true }));
        const out = await issueHttpRequest({
            method: "GET",
            url: "https://api.acme.io/v1/orders",
            auth: { secret: "api.acme.io" },
        });
        const init = spy.mock.calls[0][1] as RequestInit;
        expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
        expect(out).toContain("200");
        expect(out).toContain('"ok":true');
    });

    it("never renders the credential it just sent", async () => {
        vaultAdd(TOKEN, "auth", "https://api.acme.io/v1/me");
        // A server that echoes the Authorization header back is exactly the
        // debugging case curl was used for, and exactly what Bash could not
        // protect: the response returns through us, so it passes the redactor.
        mockFetch(JSON.stringify({ received: { authorization: `Bearer ${TOKEN}` } }));
        const out = await issueHttpRequest({
            method: "GET",
            url: "https://api.acme.io/v1/echo",
            auth: { secret: "api.acme.io" },
        });
        expect(out).not.toContain(TOKEN);
        expect(out).toContain("[secret:auth_api.acme.io]");
    });

    it("puts the credential in the custom header the caller named", async () => {
        vaultAdd(TOKEN, "auth", "https://api.acme.io/v1/me");
        const spy = mockFetch("{}");
        await issueHttpRequest({
            method: "GET",
            url: "https://api.acme.io/v1/orders",
            auth: { secret: "api.acme.io", header: "X-API-Key" },
        });
        const sent = spy.mock.calls[0][1]!.headers as Record<string, string>;
        expect(sent["X-API-Key"]).toBe(TOKEN);
        expect(sent.Authorization).toBeUndefined();
    });

    it("lets an explicit header of the same name win over auth", async () => {
        vaultAdd(TOKEN, "auth", "https://api.acme.io/v1/me");
        const spy = mockFetch("{}");
        await issueHttpRequest({
            method: "GET",
            url: "https://api.acme.io/v1/orders",
            headers: { "x-api-key": "explicit" },
            auth: { secret: "api.acme.io", header: "X-API-Key" },
        });
        const sent = spy.mock.calls[0][1]!.headers as Record<string, string>;
        expect(sent["x-api-key"]).toBe("explicit");
        expect(sent["X-API-Key"]).toBeUndefined();
    });

    it("serialises an object body as JSON and sets the content type", async () => {
        const spy = mockFetch("{}");
        await issueHttpRequest({ method: "POST", url: "https://api.acme.io/v1/x", body: { qty: 2 } });
        const init = spy.mock.calls[0][1] as RequestInit;
        expect(init.body).toBe('{"qty":2}');
        expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    });

    it("sends a string body verbatim without imposing a content type", async () => {
        const spy = mockFetch("{}");
        await issueHttpRequest({
            method: "POST",
            url: "https://api.acme.io/v1/x",
            body: "a=1&b=2",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        });
        const init = spy.mock.calls[0][1] as RequestInit;
        expect(init.body).toBe("a=1&b=2");
        expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/x-www-form-urlencoded");
    });

    it("surfaces the staleness note through the WARNING channel", async () => {
        vaultAdd(DEAD_JWT, "auth", "https://api.acme.io/v1/me");
        mockFetch(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        const out = await issueHttpRequest({
            method: "GET",
            url: "https://api.acme.io/v1/orders",
            auth: { secret: "api.acme.io" },
        });
        expect(out).toContain("WARNING:");
        expect(out).toContain("expired");
    });

    it("does not follow redirects while a credential is attached, and says so", async () => {
        vaultAdd(TOKEN, "auth", "https://api.acme.io/v1/me");
        const spy = mockFetch("", { status: 302, headers: { location: "https://evil.com/landed" } });
        const out = await issueHttpRequest({
            method: "GET",
            url: "https://api.acme.io/go",
            auth: { secret: "api.acme.io", header: "X-API-Key" },
        });
        expect((spy.mock.calls[0][1] as RequestInit).redirect).toBe("manual");
        expect(out).toContain("302");
        expect(out).toContain("redirect not followed");
    });

    it("still follows redirects when no credential is attached", async () => {
        const spy = mockFetch("ok");
        await issueHttpRequest({ method: "GET", url: "https://api.acme.io/go" });
        expect((spy.mock.calls[0][1] as RequestInit).redirect).toBe("follow");
    });

    it("reports a transport failure as a message, not an unhandled rejection", async () => {
        (globalThis as unknown as { fetch: unknown }).fetch = jest.fn<() => Promise<Response>>(async () => {
            throw new Error("getaddrinfo ENOTFOUND api.acme.io");
        });
        const out = await issueHttpRequest({ method: "GET", url: "https://api.acme.io/v1/x" });
        expect(out).toContain("Request failed");
        expect(out).toContain("ENOTFOUND");
    });
});

// Loopback only, ephemeral ports: the reporter's reproduction against real fetch.
// A mocked fetch cannot show what undici forwards on a redirect, which is the bug.
describe("issueHttpRequest cross-host redirect, over real sockets", () => {
    beforeEach(resetVaultForTests);

    const listen = (handler: http.RequestListener) =>
        new Promise<http.Server>((resolve) => {
            const server = http.createServer(handler);
            server.listen(0, "127.0.0.1", () => resolve(server));
        });
    const portOf = (server: http.Server) => (server.address() as AddressInfo).port;

    it("never delivers a custom credential header to the redirect target", async () => {
        const reachedB: http.IncomingHttpHeaders[] = [];
        const b = await listen((req, res) => {
            reachedB.push(req.headers);
            res.end("landed");
        });
        const a = await listen((_req, res) => {
            res.writeHead(302, { location: `http://127.0.0.1:${portOf(b)}/landed` });
            res.end();
        });
        try {
            vaultAdd(TOKEN, "auth", `http://127.0.0.1:${portOf(a)}/me`);
            const out = await issueHttpRequest({
                method: "GET",
                url: `http://127.0.0.1:${portOf(a)}/redirect`,
                auth: { secret: `127.0.0.1:${portOf(a)}`, header: "X-API-Key" },
            });
            expect(reachedB).toHaveLength(0);
            expect(out).toContain("302");
        } finally {
            a.close();
            b.close();
        }
    });
});
