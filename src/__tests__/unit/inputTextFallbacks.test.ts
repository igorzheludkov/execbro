import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import type { ConnectedApp } from "../../core/types.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean; _errorContext?: string; _meaningful?: boolean }>;
const handlers = new Map<string, Handler>();

jest.unstable_mockModule("../../core/register.js", () => ({
    registerToolWithTelemetry: (_server: unknown, name: string, _config: unknown, handler: Handler) => {
        handlers.set(name, handler);
    }
}));

// The resolver's answer for an iPhone running the app with no booted simulator of that name.
jest.unstable_mockModule("../../core/deviceResolver.js", () => ({
    resolveDeviceTarget: async () => ({
        ok: false,
        error: { code: "DEVICE_NOT_FOUND", message: "\"Igor's iPhone\" is a physical iOS device, not a simulator", physicalIos: true }
    }),
    formatResolverError: (e: { message: string }) => e.message
}));

// Not reachable over USB.
jest.unstable_mockModule("../../pro/physicalTap.js", () => ({
    physicalTargetFor: async () => null,
    appOnPhone: () => undefined,
    outcomeHintFor: async (d?: string) => d,
    physicalTap: async () => ({ success: false }),
    physicalSwipe: async () => ({ success: false })
}));

// A controlled RN field, written and read back through the fiber over Metro.
let fieldValue = "";
const ops: string[] = [];
jest.unstable_mockModule("../../core/inputTargetTools.js", () => ({
    runInputOp: async (op: { kind: string; value?: string }) => {
        ops.push(op.kind);
        if (op.kind === "setValue") fieldValue = op.value ?? "";
        return { found: true, ok: true, focused: true, controlled: true, value: fieldValue, testID: "email", placeholder: null, keyboardType: null, hasOnChangeText: true };
    }
}));

// The chromium page's CDP socket is dead, so chromiumInputText fails without touching anything.
jest.unstable_mockModule("../../core/cdpCommand.js", () => ({
    sendCdpCommand: async () => { throw new Error("socket closed"); },
    evaluateJson: async () => { throw new Error("socket closed"); }
}));

const { connectedApps } = await import("../../core/state.js");
const { registerInteractionTools } = await import("../../tools/interactionTools.js");
registerInteractionTools({ registerTool: () => undefined } as never);

beforeEach(() => {
    fieldValue = "";
    ops.length = 0;
    connectedApps.clear();
});

describe("input_text on a physical iPhone without USB", () => {
    it("writes through the React path when an RN target is given", async () => {
        const r = await handlers.get("input_text")!({ text: "a@b.co", testID: "email", device: "Igor's iPhone" });
        expect(r.isError).toBeFalsy();
        expect(fieldValue).toBe("a@b.co");
        expect(ops).toContain("setValue");
        expect(r._meaningful).toBe(true);
        expect(r._errorContext).toContain("testID=email");
    });

    it("keeps the resolver error with native:true", async () => {
        const r = await handlers.get("input_text")!({ text: "1234", native: true, device: "Igor's iPhone" });
        expect(r.isError).toBe(true);
        expect(r.content[0].text).toContain("physical iOS device");
        expect(ops).toHaveLength(0);
    });
});

describe("input_text on chromium", () => {
    it("records the call arguments in telemetry context", async () => {
        connectedApps.set("w", {
            ws: { readyState: 1 },
            deviceInfo: { id: "w", title: "App", description: "", appId: "", type: "page", webSocketDebuggerUrl: "ws://x/w", deviceName: "App" },
            port: 9222,
            platform: "chromium"
        } as unknown as ConnectedApp);
        const r = await handlers.get("input_text")!({ text: "secret", testID: "email", replace: true });
        expect(r.isError).toBe(true);
        expect(r._errorContext).toContain("testID=email");
        expect(r._errorContext).toContain("replace=true");
        expect(r._errorContext).not.toContain("secret");
    });
});
