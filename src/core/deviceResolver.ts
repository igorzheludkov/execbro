import { findDisconnectedDeviceName, getConnectedApps } from "./connection.js";
import { listAllDevices, resetDeviceDiscoveryCache } from "./deviceDiscovery.js";
import { awaitingDeviceKeys, getConnectionMetadata } from "./connectionState.js";
import { listDevices, recordDevice } from "./projectMemory.js";

// Chromium apps have no simulator or adb identity, so every native path below
// is meaningless for them. Filtering here (not widening DeviceTarget) keeps
// tap/swipe's native branches unreachable for a chromium device string.
type NativeRegistryEntry = ReturnType<typeof getConnectedApps>[number] & {
    app: { platform: "ios" | "android" };
};
function nativeRegistry(): NativeRegistryEntry[] {
    return getConnectedApps().filter((e): e is NativeRegistryEntry => e.app.platform !== "chromium");
}

export type DeviceTargetSource =
    | "registry"
    | "udid"
    | "adb-serial"
    | "name-match"
    | "default";

export interface DeviceTarget {
    platform: "ios" | "android";
    iosUdid?: string;
    androidSerial?: string;
    deviceName: string;
    source: DeviceTargetSource;
}

export type DeviceResolverErrorCode =
    | "MULTIPLE_DEVICES_MATCH"
    | "NO_DEVICES_FOUND"
    | "DEVICE_NOT_FOUND"
    | "SIMULATOR_NOT_BOOTED"
    | "CONFLICTING_IDENTIFIERS";

/** Resolution failures that a stale device inventory could plausibly explain. */
const STALE_INVENTORY_RETRY_CODES = new Set<DeviceResolverErrorCode>([
    "NO_DEVICES_FOUND",
    "DEVICE_NOT_FOUND",
    "SIMULATOR_NOT_BOOTED"
]);

export interface DeviceResolverError {
    code: DeviceResolverErrorCode;
    message: string;
    candidates?: Array<{ name: string; platform: "ios" | "android"; identifier: string }>;
    /** The device is an iPhone running the app, not a simulator: Metro-only paths (input_text's React write) can still reach it. */
    physicalIos?: true;
}

export type ResolveResult =
    | { ok: true; target: DeviceTarget; note?: string }
    | { ok: false; error: DeviceResolverError };

export interface ResolveDeviceOptions {
    /**
     * Accept a simulator that is present in the inventory but not booted.
     * Opt-in, and used by exactly one caller: `ios_boot_simulator`, whose whole
     * job is booting a shut-down simulator. Without it, step 1 answered that
     * tool's own UDID with "not booted — boot it with ios_boot_simulator({...})",
     * i.e. the tool was told to call itself: 10 of 11 calls failed on that one
     * circular error in the 7d telemetry (2026-08-22). Every other tool needs a
     * device it can actually talk to, so the booted gate stays on by default.
     */
    allowShutdown?: boolean;
}

const UDID_REGEX = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
const ADB_SERIAL_REGEX = /^emulator-\d+$/;

/**
 * Lowercase and strip separators (whitespace, `_`, `-`) so substring matches
 * survive punctuation drift between caller input and the device's reported
 * name (e.g. "SM_A356N" vs "SM-A356N - 15 - API 35").
 */
function normalizeName(value: string | null | undefined): string {
    if (!value) return "";
    return value.toLowerCase().replace(/[\s_\-]+/g, "");
}

function err(
    code: DeviceResolverErrorCode,
    message: string,
    candidates?: DeviceResolverError["candidates"]
): ResolveResult {
    return { ok: false, error: { code, message, candidates } };
}

function ok(target: DeviceTarget): ResolveResult {
    return { ok: true, target };
}

/**
 * Render a DeviceResolverError as a single string suitable for tool responses.
 * Appends the candidates list when present so the agent can disambiguate
 * without an extra list_devices call.
 */
export function formatResolverError(error: DeviceResolverError): string {
    if (!error.candidates || error.candidates.length === 0) return error.message;
    const lines = error.candidates.map(
        (c) => `  - ${c.name} (${c.platform}) → device="${c.identifier}"`
    );
    return `${error.message}\nCandidates:\n${lines.join("\n")}`;
}

/**
 * Resolve a single `device` string (UDID, adb serial, RN-registry deviceName,
 * sim/emu name, or undefined) into a structured DeviceTarget.
 *
 * Resolution order:
 *   1. UDID format → iOS simulator lookup (errors if shutdown, unless `allowShutdown`).
 *   2. Exact adb serial match against attached emulators and physical devices.
 *   3. Substring match against the RN-connected registry.
 *   4. Substring match against booted iOS sims and online Android devices.
 *   5. No `device` argument → pick the single running device, or error.
 */
async function resolveDeviceTargetInner(
    device?: string,
    options: ResolveDeviceOptions = {}
): Promise<ResolveResult> {
    const trimmed = device?.trim();

    // Step 1: UDID match.
    if (trimmed && UDID_REGEX.test(trimmed)) {
        const inv = await listAllDevices();
        const sim = inv.ios.simulators.find((s) => s.udid.toLowerCase() === trimmed.toLowerCase());
        if (!sim) {
            return err(
                "DEVICE_NOT_FOUND",
                `No iOS simulator with UDID "${trimmed}". Call list_devices to see available identifiers.`
            );
        }
        if (sim.state !== "booted" && !options.allowShutdown) {
            return err(
                "SIMULATOR_NOT_BOOTED",
                `Simulator "${sim.name}" (${sim.udid}) is not booted. Boot it with ios_boot_simulator({ udid: "${sim.udid}" }).`
            );
        }
        return ok({
            platform: "ios",
            iosUdid: sim.udid,
            deviceName: sim.name,
            source: "udid"
        });
    }

    // Step 2: exact adb serial match.
    //
    // This step used to be gated on ADB_SERIAL_REGEX (`/^emulator-\d+$/`), which
    // only ever matches emulators. Real physical serials ("P2228K000422",
    // "29091FDH30061X") never reached serial resolution at all: they fell
    // through to step-3 substring matching against device *names* and died with
    // `"P2228K000422" did not match any connected RN app, booted simulator, or
    // attached Android device` — so the physical branch below was unreachable
    // for exactly the devices it was written for. 3 failures/wk in the 7d
    // telemetry, but a complete dead end for anyone on a physical Android
    // device (2026-08-22).
    //
    // The shape test is gone; what identifies a serial is that the inventory
    // actually reports it, so we probe for an exact match and fall through when
    // there is none. The extra probe is cheap: `listAllDevices` is cached with a
    // 30s TTL, and step 4 queries the same inventory anyway.
    if (trimmed) {
        const inv = await listAllDevices();
        const emu = inv.android.emulators.find((e) => e.serial === trimmed);
        if (emu) {
            // Prefer the RN registry's deviceName when an app is connected on
            // this serial — the registry name (e.g. "sdk_gphone16k_arm64 - 16 -
            // API 36") matches what every other code path emits; the AVD
            // identifier ("Pixel_9_-_16kb") is confusing as a response label.
            // OB2 (2026-05-20).
            const registryApp = nativeRegistry().find(
                (e) => e.app.platform === "android" && e.app.adbSerial === trimmed
            );
            return ok({
                platform: "android",
                androidSerial: trimmed,
                deviceName: registryApp?.app.deviceInfo.deviceName || emu.name,
                source: "adb-serial"
            });
        }
        const phys = inv.android.physical.find((p) => p.serial === trimmed);
        if (phys) {
            const registryApp = nativeRegistry().find(
                (e) => e.app.platform === "android" && e.app.adbSerial === trimmed
            );
            return ok({
                platform: "android",
                androidSerial: trimmed,
                deviceName: registryApp?.app.deviceInfo.deviceName || phys.model,
                source: "adb-serial"
            });
        }
        // No exact serial match. An `emulator-NNNN` argument is unambiguously a
        // serial and nothing else, so it keeps its precise error instead of
        // falling through to name matching and reporting a generic miss.
        if (ADB_SERIAL_REGEX.test(trimmed)) {
            return err(
                "DEVICE_NOT_FOUND",
                `No Android device with serial "${trimmed}". Call list_devices to see attached devices.`
            );
        }
    }

    // Step 3: Registry substring match.
    if (trimmed) {
        const apps = nativeRegistry();
        const needle = normalizeName(trimmed);
        const partial = apps.filter((entry) => {
            const name = normalizeName(entry.app.deviceInfo.deviceName);
            return name.includes(needle);
        });
        // An exact name beats the substrings it is contained in: "iPhone 17 Pro"
        // must not be ambiguous with a connected "iPhone 17 Pro Max".
        const exact = partial.filter((entry) => normalizeName(entry.app.deviceInfo.deviceName) === needle);
        const matches = exact.length > 0 ? exact : partial;
        if (matches.length === 1) {
            const m = matches[0].app;
            // When the iOS app's UDID hasn't been backfilled yet (the
            // findSimulatorByName race during connection), look it up on
            // demand. Without this, downstream callers default to whichever
            // simulator simctl reports as active — which on a multi-sim
            // setup can be the OTHER device. Bug #5 (2026-05-20).
            let iosUdid = m.simulatorUdid;
            if (m.platform === "ios" && !iosUdid && m.deviceInfo.deviceName) {
                let inv: Awaited<ReturnType<typeof listAllDevices>> | null = null;
                try {
                    inv = await listAllDevices();
                } catch {
                    // best-effort; fall through with undefined udid
                }
                const sim = inv?.ios.simulators.find(
                    (s) => s.state === "booted" && s.name === m.deviceInfo.deviceName
                );
                if (sim) iosUdid = sim.udid;
                // No booted simulator carries this name: a USB iPhone. Returning
                // an undefined UDID let callers default to whichever simulator
                // is booted, so the error is what lets them try the physical path.
                else if (inv) {
                    return {
                        ok: false,
                        error: {
                            code: "DEVICE_NOT_FOUND",
                            message: `"${m.deviceInfo.deviceName}" is a physical iOS device, not a simulator, and this tool has no physical-device path. screenshot, tap, swipe, input_text, press_key and ios_launch_app / ios_terminate_app reach it over USB through pymobiledevice3 (interaction on iOS 27+). If one of those returned this message, the phone is not visible over USB: check the cable and that pymobiledevice3 is installed.`,
                            physicalIos: true
                        }
                    };
                }
            }
            return ok({
                platform: m.platform,
                iosUdid,
                androidSerial: m.adbSerial,
                deviceName: m.deviceInfo.deviceName,
                source: "registry"
            });
        }
        if (matches.length > 1) {
            return err(
                "MULTIPLE_DEVICES_MATCH",
                `"${trimmed}" matches multiple connected devices. Pass a more specific identifier (full name, UDID, or adb serial).`,
                matches.map((m) => ({
                    name: m.app.deviceInfo.deviceName,
                    platform: m.app.platform,
                    identifier: m.app.simulatorUdid ?? m.app.adbSerial ?? m.app.deviceInfo.deviceName
                }))
            );
        }
    }

    // Step 4: OS-level name match.
    const inv = await listAllDevices();
    if (trimmed) {
        const needle = normalizeName(trimmed);
        const iosBooted = inv.ios.simulators.filter((s) => s.state === "booted");
        const androidRunning = inv.android.emulators.filter((e) => e.state === "running");
        const androidOnline = inv.android.physical.filter((p) => p.state === "device");
        // Same rule as the registry step: an exact name anywhere wins over substrings.
        const anyExact =
            iosBooted.some((s) => normalizeName(s.name) === needle) ||
            androidRunning.some((e) => normalizeName(e.name) === needle) ||
            androidOnline.some((p) => normalizeName(p.model) === needle);
        const hit = (name: string) => (anyExact ? normalizeName(name) === needle : normalizeName(name).includes(needle));
        const iosBootedMatches = iosBooted.filter((s) => hit(s.name));
        const androidRunningMatches = androidRunning.filter((e) => hit(e.name));
        const androidPhysicalMatches = androidOnline.filter((p) => hit(p.model));

        const totalMatches =
            iosBootedMatches.length + androidRunningMatches.length + androidPhysicalMatches.length;

        if (totalMatches === 1) {
            if (iosBootedMatches.length === 1) {
                const s = iosBootedMatches[0];
                return ok({
                    platform: "ios",
                    iosUdid: s.udid,
                    deviceName: s.name,
                    source: "name-match"
                });
            }
            if (androidRunningMatches.length === 1) {
                const e = androidRunningMatches[0];
                return ok({
                    platform: "android",
                    androidSerial: e.serial ?? undefined,
                    deviceName: e.name,
                    source: "name-match"
                });
            }
            const p = androidPhysicalMatches[0];
            return ok({
                platform: "android",
                androidSerial: p.serial,
                deviceName: p.model,
                source: "name-match"
            });
        }
        if (totalMatches > 1) {
            const candidates = [
                ...iosBootedMatches.map((s) => ({ name: s.name, platform: "ios" as const, identifier: s.udid })),
                ...androidRunningMatches.map((e) => ({ name: e.name, platform: "android" as const, identifier: e.serial ?? e.name })),
                ...androidPhysicalMatches.map((p) => ({ name: p.model, platform: "android" as const, identifier: p.serial }))
            ];
            return err(
                "MULTIPLE_DEVICES_MATCH",
                `"${trimmed}" matches multiple devices. Pass a UDID or adb serial to disambiguate.`,
                candidates
            );
        }
        // Distinguish "never seen this name" from "this device was attached
        // earlier and has since dropped off" — the second reads as a typo
        // otherwise, and sends the reader to re-check their spelling instead of
        // the device.
        const dropped = findDisconnectedDeviceName(trimmed);
        if (dropped) {
            return err(
                "DEVICE_NOT_FOUND",
                `Device "${dropped.name}" DISCONNECTED — it was attached earlier in this session and is not reachable now. ` +
                `The name is correct; the device dropped off. Run scan_metro to re-attach, or list_devices to see whether ` +
                `the emulator/simulator is still running.`
            );
        }
        return err(
            "DEVICE_NOT_FOUND",
            `"${trimmed}" did not match any connected RN app, booted simulator, or attached Android device. Call list_devices to enumerate options.`
        );
    }

    // Step 5: No `device` argument — pick the single available device.
    const bootedSims = inv.ios.simulators.filter((s) => s.state === "booted");
    const runningEmus = inv.android.emulators.filter((e) => e.state === "running");
    const onlinePhys = inv.android.physical.filter((p) => p.state === "device");
    const totalRunning = bootedSims.length + runningEmus.length + onlinePhys.length;

    if (totalRunning === 0) {
        // Final fallback: if a single RN app is connected (e.g. physical iOS
        // not in simctl), use it.
        const apps = nativeRegistry();
        if (apps.length === 1) {
            const m = apps[0].app;
            return ok({
                platform: m.platform,
                iosUdid: m.simulatorUdid,
                androidSerial: m.adbSerial,
                deviceName: m.deviceInfo.deviceName,
                source: "default"
            });
        }
        // The app under test was on a phone that dropped off Metro (locked, or
        // the app went to the background). "Boot a simulator" points at the
        // wrong fix; name the phone instead.
        const away = awaitingDeviceKeys().map((k) => getConnectionMetadata(k)?.deviceInfo.deviceName).filter(Boolean);
        if (away.length > 0) {
            return err(
                "NO_DEVICES_FOUND",
                `${away.join(", ")} (physical device) dropped off Metro, most often because the phone locked, the app went to the background, or the app was closed. ` +
                `Unlock it and bring the app to the front (or relaunch it); execbro reattaches by itself within 15s. ` +
                `Coordinate taps still reach it with device: "<UDID from list_devices>".`
            );
        }
        return err(
            "NO_DEVICES_FOUND",
            "No devices found. Boot an iOS simulator or start an Android emulator, then retry."
        );
    }

    if (totalRunning > 1) {
        const candidates = [
            ...bootedSims.map((s) => ({ name: s.name, platform: "ios" as const, identifier: s.udid })),
            ...runningEmus.map((e) => ({ name: e.name, platform: "android" as const, identifier: e.serial ?? e.name })),
            ...onlinePhys.map((p) => ({ name: p.model, platform: "android" as const, identifier: p.serial }))
        ];

        // One RN app connected: that is the device being debugged, whatever else is booted.
        // Count devices, not registry entries: one app can sit under two keys.
        const apps = nativeRegistry();
        const appDevices = new Set(apps.map((e) => e.app.simulatorUdid ?? e.app.adbSerial ?? e.app.deviceInfo.deviceName));
        const app = appDevices.size === 1 ? apps[0].app : undefined;
        const appName = app?.deviceInfo.deviceName;
        // The UDID or serial is already on the app: match it before trying names.
        const byId = app && candidates.find((c) => c.identifier === (app.simulatorUdid ?? app.adbSerial));
        if (byId) {
            return {
                ok: true,
                note: `defaulted to ${byId.name}, the device the connected app runs on; pass device= to override.`,
                target: {
                    platform: byId.platform,
                    iosUdid: byId.platform === "ios" ? byId.identifier : undefined,
                    androidSerial: byId.platform === "android" ? byId.identifier : undefined,
                    deviceName: appName || byId.name,
                    source: "default",
                },
            };
        }
        if (appName) {
            const viaApp = await resolveDeviceTargetInner(appName, options);
            if (viaApp.ok) {
                return { ...viaApp, note: `defaulted to ${appName}, the device the connected app runs on; pass device= to override.` };
            }
        }

        try {
            const remembered = listDevices();
            for (const dev of remembered) {
                const match = candidates.find((c) => c.identifier === dev.identifier);
                if (match) {
                    const day = Number.isFinite(dev.lastUsedAt)
                        ? new Date(dev.lastUsedAt).toISOString().slice(0, 10)
                        : "unknown";
                    return {
                        ok: true,
                        note: `defaulted to ${match.name} (${match.identifier}) — last used ${day}; pass device= to override.`,
                        target: {
                            platform: match.platform,
                            iosUdid: match.platform === "ios" ? match.identifier : undefined,
                            androidSerial: match.platform === "android" ? match.identifier : undefined,
                            deviceName: match.name,
                            source: "default",
                        },
                    };
                }
            }
        } catch {
            // Project-memory lookup must never break device resolution; fall
            // through to the existing MULTIPLE_DEVICES_MATCH error below.
        }

        return err(
            "MULTIPLE_DEVICES_MATCH",
            "Multiple devices available. Specify device='...'. Call list_devices to enumerate.",
            candidates
        );
    }

    if (bootedSims.length === 1) {
        const s = bootedSims[0];
        return ok({ platform: "ios", iosUdid: s.udid, deviceName: s.name, source: "default" });
    }
    if (runningEmus.length === 1) {
        const e = runningEmus[0];
        return ok({
            platform: "android",
            androidSerial: e.serial ?? undefined,
            deviceName: e.name,
            source: "default"
        });
    }
    const p = onlinePhys[0];
    return ok({ platform: "android", androidSerial: p.serial, deviceName: p.model, source: "default" });
}

/**
 * Public resolver: delegates to the inner resolution, then records the resolved
 * device to project memory (best-effort, never throws). The inner function also
 * consults project memory to auto-default on no-hint ambiguity (see Step 5).
 */
export async function resolveDeviceTarget(
    device?: string,
    options: ResolveDeviceOptions = {}
): Promise<ResolveResult> {
    let result = await resolveDeviceTargetInner(device, options);

    // The device inventory is cached (see deviceDiscovery), so a device booted
    // or plugged in moments ago can be missing from it. Every "I can't find it"
    // outcome is therefore retried once against a freshly queried inventory —
    // this is what makes the longer cache TTL safe: staleness can cost an extra
    // ~150ms on a genuine miss, but never a wrong answer.
    if (!result.ok && STALE_INVENTORY_RETRY_CODES.has(result.error.code)) {
        resetDeviceDiscoveryCache();
        result = await resolveDeviceTargetInner(device, options);
    }

    if (result.ok) {
        try {
            const t = result.target;
            const identifier = t.iosUdid ?? t.androidSerial ?? t.deviceName;
            let appId: string | undefined;
            try {
                appId = nativeRegistry().find(
                    (e) =>
                        e.app.simulatorUdid === identifier ||
                        e.app.adbSerial === identifier ||
                        e.app.deviceInfo.deviceName === t.deviceName,
                )?.app.deviceInfo.appId;
            } catch {
                // registry lookup is best-effort
            }
            recordDevice({ identifier, name: t.deviceName, platform: t.platform, appId });
        } catch {
            // recording must never affect resolution
        }
    }
    return result;
}
