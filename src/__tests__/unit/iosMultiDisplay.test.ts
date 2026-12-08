import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";
import { writeFileSync } from "fs";
import sharp from "sharp";

/**
 * Simulators with two screens (the iPhone Duo, Xcode 27). simctl captures the
 * primary (outer) screen unless told otherwise, which is dark while the device
 * is open. No simulator contact: the exec layer is stubbed, and devicectl
 * answers with the JSON shape it writes for a real Duo.
 */

type ExecFn = (file: string, args: string[], opts?: unknown) => Promise<{ stdout: string; stderr: string }>;
const execMock = jest.fn<ExecFn>();
jest.unstable_mockModule("../../core/exec.js", () => ({
    execFileAsync: execMock,
    quoteForDeviceShell: (v: string) => `'${v}'`,
    execAsync: jest.fn(),
    withCancelableTimeout: jest.fn(),
}));

const {
    iosScreenshot,
    parseSimDisplays,
    resetSimDisplayCache,
    resetSimctlAvailableCache,
    isSimctlAvailable,
    getDevicePixelRatio,
    getIOSScreenPixelSize,
    clearDPRCache,
} = await import("../../core/ios.js");

const UDID = "82126A2D-89C9-4DD1-8A2E-89AECEF1AB89";

/** `devicectl device info displays --json-output`, trimmed to the fields read. */
function displaysJson(activeId: number, extra: object[] = []): string {
    return JSON.stringify({
        info: { commandType: "devicectl.device.info.displays", outcome: "success" },
        result: {
            displays: [
                { displayId: 1, name: "LCD", primary: true, active: activeId === 1, type: { integrated: {} }, nativeSize: [1398, 2034] },
                { displayId: 3, name: "LCD-1", primary: false, active: activeId === 3, type: { integrated: {} }, nativeSize: [2007, 2853] },
                ...extra,
            ],
        },
    });
}

const ONE_SCREEN = JSON.stringify({
    info: { outcome: "success" },
    result: { displays: [{ displayId: 1, name: "LCD", primary: true, active: true, type: { integrated: {} } }] },
});

/** Stand-ins for the two screens' frames: open = landscape, closed = portrait. */
let openPng: Buffer;
let closedPng: Buffer;
let devicectlAnswer: () => Promise<{ stdout: string; stderr: string }>;
let captures: Array<{ display: string | null; target: string }>;
let devicectlCalls = 0;
let now = 1_000_000;

function device() {
    execMock.mockImplementation(async (file, args) => {
        if (file === "xcrun" && args[0] === "devicectl") {
            devicectlCalls++;
            return devicectlAnswer();
        }
        if (file === "xcrun" && args[1] === "io" && args[3] === "screenshot") {
            const display = args.find((a) => a.startsWith("--display="))?.slice("--display=".length) ?? null;
            const target = args[args.length - 1];
            captures.push({ display, target });
            writeFileSync(target, display === "3" ? openPng : closedPng);
            return { stdout: "", stderr: "" };
        }
        // AXe's root frame. On a real Duo it is portrait on both screens (669x951
        // open, 466x678 closed) while the open screen's capture is landscape, so
        // it never asks for a rotation; 20x30 at 3x matches both stand-in frames.
        if (file === "axe" && args[0] === "describe-ui") {
            return { stdout: JSON.stringify([{ frame: { x: 0, y: 0, width: 20, height: 30 } }]), stderr: "" };
        }
        return { stdout: "", stderr: "" };
    });
}

beforeEach(async () => {
    execMock.mockReset();
    resetSimctlAvailableCache();
    resetSimDisplayCache();
    clearDPRCache();
    captures = [];
    devicectlCalls = 0;
    now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    openPng = await sharp({ create: { width: 90, height: 60, channels: 3, background: "#0f0" } }).png().toBuffer();
    closedPng = await sharp({ create: { width: 60, height: 90, channels: 3, background: "#00f" } }).png().toBuffer();
});

afterEach(() => {
    jest.restoreAllMocks();
});

describe("parseSimDisplays", () => {
    it("reads the lit and the primary screen of an open Duo", () => {
        expect(parseSimDisplays(displaysJson(3))).toEqual({ multi: true, activeId: 3, primaryId: 1 });
    });

    it("treats one integrated screen as one screen, whatever external displays are attached", () => {
        const withCarPlay = JSON.stringify({
            result: {
                displays: [
                    { displayId: 1, primary: true, active: true, type: { integrated: {} } },
                    { displayId: 7, primary: false, active: true, type: { external: {} } },
                ],
            },
        });
        expect(parseSimDisplays(withCarPlay)).toEqual({ multi: false, activeId: null, primaryId: null });
    });

    it("returns null for output that is not devicectl's JSON", () => {
        expect(parseSimDisplays("")).toBeNull();
        expect(parseSimDisplays("ERROR: The capability is not supported by this device.")).toBeNull();
        expect(parseSimDisplays(JSON.stringify({ result: {} }))).toBeNull();
    });
});

describe("capturing the screen that is lit", () => {
    it("captures the inner screen of an open Duo, not the dark primary one", async () => {
        devicectlAnswer = async () => ({ stdout: displaysJson(3), stderr: "" });
        device();

        const r = await iosScreenshot(undefined, UDID);

        expect(r.success).toBe(true);
        expect(captures[captures.length - 1].display).toBe("3");
        expect(r.originalWidth).toBe(90);
        expect(r.originalHeight).toBe(60);
    });

    it("keeps simctl's default when the primary screen is the lit one (Duo closed)", async () => {
        devicectlAnswer = async () => ({ stdout: displaysJson(1), stderr: "" });
        device();

        await iosScreenshot(undefined, UDID);

        expect(captures.map((c) => c.display)).toEqual([null]);
    });

    it("asks a one-screen simulator once, and never again", async () => {
        devicectlAnswer = async () => ({ stdout: ONE_SCREEN, stderr: "" });
        device();

        await iosScreenshot(undefined, UDID);
        now += 10 * 60_000;
        await iosScreenshot(undefined, UDID);

        expect(devicectlCalls).toBe(1);
        expect(captures.every((c) => c.display === null)).toBe(true);
    });

    it("still captures when devicectl fails, and asks again only after a minute", async () => {
        devicectlAnswer = async () => { throw Object.assign(new Error("xcrun: error: unable to find utility \"devicectl\""), { code: 72 }); };
        device();

        const first = await iosScreenshot(undefined, UDID);
        await iosScreenshot(undefined, UDID);
        expect(first.success).toBe(true);
        expect(devicectlCalls).toBe(1);

        now += 61_000;
        await iosScreenshot(undefined, UDID);
        expect(devicectlCalls).toBe(2);
    });

    it("follows a fold, and re-measures the screen instead of keeping the open one's numbers", async () => {
        devicectlAnswer = async () => ({ stdout: displaysJson(3), stderr: "" });
        device();
        expect(await getDevicePixelRatio(UDID)).toBe(3);
        expect(await getIOSScreenPixelSize(UDID)).toEqual({ width: 90, height: 60 });

        // Folded: the outer (primary) screen is lit now.
        devicectlAnswer = async () => ({ stdout: displaysJson(1), stderr: "" });
        now += 4000;
        await iosScreenshot(undefined, UDID);

        expect(captures[captures.length - 1].display).toBeNull();
        expect(await getIOSScreenPixelSize(UDID)).toEqual({ width: 60, height: 90 });
    });
});

describe("isSimctlAvailable", () => {
    it("does not keep one failed probe for the rest of the session", async () => {
        let helpCalls = 0;
        let healthy = false;
        execMock.mockImplementation(async (file, args) => {
            if (file === "xcrun" && args[0] === "simctl" && args[1] === "help") {
                helpCalls++;
                if (!healthy) throw Object.assign(new Error("Command failed: xcrun simctl help"), { killed: true, signal: "SIGTERM" });
            }
            return { stdout: "", stderr: "" };
        });

        expect(await isSimctlAvailable()).toBe(false);
        healthy = true;
        expect(await isSimctlAvailable()).toBe(false);
        expect(helpCalls).toBe(1);

        now += 31_000;
        expect(await isSimctlAvailable()).toBe(true);
        expect(await isSimctlAvailable()).toBe(true);
        expect(helpCalls).toBe(2);
    });
});
