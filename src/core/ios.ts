import { existsSync } from "fs";
import { copyFile, mkdir, writeFile } from "fs/promises";
import path from "path";
import os from "os";
import sharp from "sharp";
import { getActiveSimulatorUdid } from "./state.js";
import { notifyDriverMissing } from "./logbox.js";
import { execFileAsync } from "./exec.js";
import { EnvironmentError, execFailureMessage, type FailureKind } from "./errors.js";
import { versionAtLeast } from "./iosPhysical.js";

// simctl command timeout in milliseconds
const SIMCTL_TIMEOUT = 30000;

// IDB command timeout in milliseconds
const IDB_TIMEOUT = 30000;

// AXe command timeout in milliseconds
const AXE_TIMEOUT = 30000;

// iOS UI driver type — controlled by IOS_DRIVER env var
type IOSDriverType = "idb" | "axe";

// Valid button types for IDB ui button command
export const IOS_BUTTON_TYPES = [
  "HOME",
  "LOCK",
  "SIDE_BUTTON",
  "SIRI",
  "APPLE_PAY",
] as const;
export type iOSButtonType = (typeof IOS_BUTTON_TYPES)[number];

// Track connected IDB simulators to avoid redundant connect calls
const connectedIdbSimulators = new Set<string>();

/**
 * Get the IDB executable path
 * Supports IDB_PATH environment variable for custom installations
 */
function getIdbPath(): string {
  return process.env.IDB_PATH || "idb";
}

/**
 * Get the active iOS UI driver.
 * Defaults to AXe; set IOS_DRIVER=idb in MCP server env to use IDB instead.
 */
function getIosDriver(): IOSDriverType {
  const driver = process.env.IOS_DRIVER?.toLowerCase();
  if (driver === "idb") return "idb";
  return "axe";
}

/**
 * Get the AXe executable path.
 * Supports AXE_PATH environment variable for custom installations.
 */
function getAxePath(): string {
  return process.env.AXE_PATH || "axe";
}

/**
 * Run AXe command with execFile (no shell) for proper argument handling.
 */
async function runAxe(
  ...args: string[]
): Promise<{ stdout: string; stderr: string }> {
  const axePath = getAxePath();
  const { stdout, stderr } = await execFileAsync(axePath, args, {
    timeout: AXE_TIMEOUT,
    // describe-ui on a dense screen passes Node's 1 MB default and failed as
    // "stdout maxBuffer length exceeded", silently dropping the accessibility strategy.
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    stdout: stdout.trim(),
    stderr: stderr.trim(),
  };
}

/**
 * Run IDB command with execFile (no shell) for proper argument handling
 * This matches the original ios-simulator-mcp implementation
 */
async function runIdb(
  ...args: string[]
): Promise<{ stdout: string; stderr: string }> {
  const idbPath = getIdbPath();
  const { stdout, stderr } = await execFileAsync(idbPath, args, {
    timeout: IDB_TIMEOUT,
    // describe-ui on a dense screen passes Node's 1 MB default and failed as
    // "stdout maxBuffer length exceeded", silently dropping the accessibility strategy.
    maxBuffer: 32 * 1024 * 1024,
  });
  return {
    stdout: stdout.trim(),
    stderr: stderr.trim(),
  };
}

/**
 * Check if IDB is available
 */
export async function isIdbAvailable(): Promise<boolean> {
  try {
    await runIdb("--help");
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if AXe CLI is available
 */
export async function isAxeAvailable(): Promise<boolean> {
  try {
    const { stdout } = await runAxe("--version");
    installedAxeVersion = stdout.match(/\d+\.\d+(?:\.\d+)?/)?.[0] ?? null;
    return true;
  } catch {
    return false;
  }
}

/**
 * AXe 1.8.0 could not drive an iPhone Duo simulator and 2.2.0 could (2026-12-08).
 * The first working version in between was not bisected, so this is the known-good
 * one, and an older AXe gets a warning, never a refusal: it still drives ordinary
 * simulators.
 */
export const AXE_MIN_VERSION = "2.2.0";
let installedAxeVersion: string | null = null;

/** A line to show when the installed AXe is older than the known-good version; null when it is not, or not known yet. */
export function axeVersionWarning(version: string | null = installedAxeVersion): string | null {
  if (!version || versionAtLeast(version, AXE_MIN_VERSION)) return null;
  return `AXe ${version} is older than ${AXE_MIN_VERSION}. Older versions fail on newer simulators (1.8.0 on iPhone Duo). Upgrade with: brew upgrade cameroncooke/axe/axe`;
}

/**
 * Check if the active iOS UI driver is available.
 * Used by tap.ts for early fail-fast checks.
 */
export async function isUiDriverAvailable(): Promise<boolean> {
  const driver = getIosDriver();
  return driver === "axe" ? isAxeAvailable() : isIdbAvailable();
}

/**
 * Get install instructions for the active iOS UI driver.
 */
export function getUiDriverInstallHint(): string {
  const driver = getIosDriver();
  if (driver === "axe") {
    return "AXe is not installed. Install with: brew install cameroncooke/axe/axe\nAXe is the recommended iOS UI driver. See: https://github.com/cameroncooke/AXe";
  }
  return "IDB is not installed. Install with: brew install idb-companion\nTip: Consider switching to AXe (recommended) — brew install cameroncooke/axe/axe and set IOS_DRIVER=axe";
}

const AXE_FRAMEWORKS_HINT =
  "AXe could not load Xcode's private simulator frameworks, so it cannot drive the simulator. " +
  "Update AXe (brew upgrade cameroncooke/axe/axe) and check that xcode-select points at a full Xcode: " +
  "xcode-select -p should print .../Xcode.app/Contents/Developer (fix with sudo xcode-select -s /Applications/Xcode.app).";

/** A UI-driver command failure. AXe's private-framework load error means the driver cannot work on this machine at all, so it is tagged like a missing driver. */
function driverFailure(action: string, error: unknown): iOSResult {
  const message = error instanceof Error ? error.message : String(error);
  const detail = execFailureMessage(error);
  // Checked on stderr too, so the match does not depend on how the exec layer words its message.
  if (/Failed to load essential private frameworks/i.test(`${message}\n${detail}`)) {
    return { success: false, error: `Failed to ${action}: ${AXE_FRAMEWORKS_HINT}\n${detail}`, failureKind: "driver_not_installed" };
  }
  const outdated = getIosDriver() === "axe" ? axeVersionWarning() : null;
  return { success: false, error: `Failed to ${action}: ${message}${outdated ? `\n${outdated}` : ""}` };
}

/**
 * Map IDB button names (uppercase/underscores) to AXe button names (lowercase/hyphens).
 */
function toAxeButtonName(idbButton: iOSButtonType): string {
  const map: Record<iOSButtonType, string> = {
    HOME: "home",
    LOCK: "lock",
    SIDE_BUTTON: "side-button",
    SIRI: "siri",
    APPLE_PAY: "apple-pay",
  };
  return map[idbButton];
}

/**
 * Ensure IDB is connected to the specified simulator
 * IDB requires `idb connect <UDID>` before any UI commands work
 */
async function ensureIdbConnected(
  udid: string,
): Promise<{ success: boolean; error?: string }> {
  // Skip if already connected in this session
  if (connectedIdbSimulators.has(udid)) {
    return { success: true };
  }

  try {
    await runIdb("connect", udid);
    connectedIdbSimulators.add(udid);
    return { success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // "Already connected" is not an error
    if (
      errorMessage.includes("already connected") ||
      errorMessage.includes("Connected")
    ) {
      connectedIdbSimulators.add(udid);
      return { success: true };
    }
    return {
      success: false,
      error: `Failed to connect IDB to simulator: ${errorMessage}`,
    };
  }
}

/**
 * Shared pre-flight check for all UI driver functions:
 * 1. Check driver availability
 * 2. Resolve target simulator UDID
 * 3. Ensure IDB connection (IDB only)
 */
async function ensureUiDriverReady(
  udid?: string,
): Promise<
  | { ready: true; driver: IOSDriverType; targetUdid: string }
  | { ready: false; error: iOSResult }
> {
  const driver = getIosDriver();

  if (driver === "axe") {
    if (!(await isAxeAvailable())) {
      notifyDriverMissing("ios");
      return {
        ready: false,
        error: { success: false, error: getUiDriverInstallHint(), failureKind: "driver_not_installed" },
      };
    }
  } else {
    if (!(await isIdbAvailable())) {
      notifyDriverMissing("ios");
      return {
        ready: false,
        error: { success: false, error: getUiDriverInstallHint(), failureKind: "driver_not_installed" },
      };
    }
  }

  const targetUdid = udid || (await getActiveOrBootedSimulatorUdid());
  if (!targetUdid) {
    return {
      ready: false,
      error: {
        success: false,
        error: await buildNoSimulatorError(),
        failureKind: "no_ios_simulator",
      },
    };
  }

  if (driver === "idb") {
    const connectResult = await ensureIdbConnected(targetUdid);
    if (!connectResult.success) {
      return {
        ready: false,
        error: { success: false, error: connectResult.error },
      };
    }
  }

  return { ready: true, driver, targetUdid };
}

// iOS Simulator info
export interface iOSSimulator {
  udid: string;
  name: string;
  state: "Booted" | "Shutdown" | "Creating" | string;
  runtime: string;
  deviceType?: string;
  isAvailable?: boolean;
}

// Result of iOS operations
export interface iOSResult {
  success: boolean;
  result?: string;
  error?: string;
  data?: Buffer;
  // For screenshots: scale factor to convert image coords to device coords
  scaleFactor?: number;
  originalWidth?: number;
  originalHeight?: number;
  // For listIOSSimulators: structured simulator list
  simulators?: iOSSimulator[];
  // Structured cause for telemetry, forwarded by tools as `_failureKind`
  failureKind?: FailureKind;
  // Screenshot captured, but copying it to the caller's outputPath failed
  saveError?: string;
}

// Accessibility element from IDB describe commands
export interface iOSAccessibilityElement {
  AXLabel?: string;
  AXValue?: string;
  AXFrame?: string; // String format: "{{x, y}, {width, height}}"
  frame?: { x: number; y: number; width: number; height: number }; // Parsed object format
  AXUniqueId?: string;
  type?: string;
  children?: iOSAccessibilityElement[];
  [key: string]: unknown; // Allow additional accessibility properties
}

// Result for describe commands that include elements
export interface iOSDescribeResult extends iOSResult {
  elements?: iOSAccessibilityElement[];
}

// Shared message for callers that hit a missing-Xcode preflight. Includes
// the actual install command so the agent (or user) can act without guessing.
export const XCODE_MISSING_ERROR =
  "Xcode command line tools are not installed or not selected. " +
  "Run `xcode-select --install` for the CLT, or install full Xcode from the App Store " +
  "and run `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`. " +
  "simctl ships with full Xcode (the standalone CLT does not include it).";

// Memoized result — Xcode CLT presence does not change mid-session in
// practice, and `xcrun simctl help` adds 50–200 ms per ios_* call without
// caching. A success is kept for the life of the process. A failure is not:
// one failed probe used to mean "iOS unavailable" until the MCP server was
// restarted, although the same `xcrun simctl help` answered in under 2 s later
// in that session (seen 2026-12-08, macOS 27 with Xcode 26.6 and 27.1 installed).
// It is asked again after SIMCTL_RETRY_MS, so a missing Xcode still costs one
// probe per window, not one per call.
const SIMCTL_RETRY_MS = 30_000;
let simctlAvailableCache: Promise<boolean> | null = null;
let simctlRetryAt = 0;

/**
 * Check if simctl is available. A success is cached for the lifetime of the
 * process; a failure only for SIMCTL_RETRY_MS.
 */
export async function isSimctlAvailable(): Promise<boolean> {
  if (simctlAvailableCache) return simctlAvailableCache;
  if (Date.now() < simctlRetryAt) return false;
  const probe = (async () => {
    try {
      await execFileAsync("xcrun", ["simctl", "help"], { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  })();
  simctlAvailableCache = probe;
  const available = await probe;
  if (!available && simctlAvailableCache === probe) {
    simctlAvailableCache = null;
    simctlRetryAt = Date.now() + SIMCTL_RETRY_MS;
  }
  return available;
}

/**
 * Reset the cached simctl availability check. Test-only.
 */
export function resetSimctlAvailableCache(): void {
  simctlAvailableCache = null;
  simctlRetryAt = 0;
}

/**
 * List iOS simulators
 */
export async function listIOSSimulators(
  onlyBooted: boolean = false,
): Promise<iOSResult> {
  try {
    const simctlAvailable = await isSimctlAvailable();
    if (!simctlAvailable) {
      return {
        success: false,
        error:
          XCODE_MISSING_ERROR,
      };
    }

    const { stdout } = await execFileAsync("xcrun", ["simctl", "list", "devices", "-j"], {
      timeout: SIMCTL_TIMEOUT,
    });

    const data = JSON.parse(stdout);
    const simulators: iOSSimulator[] = [];

    // Parse devices from each runtime
    for (const [runtime, devices] of Object.entries(data.devices)) {
      if (!Array.isArray(devices)) continue;

      for (const device of devices as Array<{
        udid: string;
        name: string;
        state: string;
        isAvailable?: boolean;
        deviceTypeIdentifier?: string;
      }>) {
        if (!device.isAvailable) continue;
        if (onlyBooted && device.state !== "Booted") continue;

        // Extract iOS version from runtime string
        const runtimeMatch = runtime.match(/iOS[- ](\d+[.-]\d+)/i);
        const runtimeVersion = runtimeMatch
          ? `iOS ${runtimeMatch[1].replace("-", ".")}`
          : runtime;

        simulators.push({
          udid: device.udid,
          name: device.name,
          state: device.state,
          runtime: runtimeVersion,
          deviceType: device.deviceTypeIdentifier,
          isAvailable: device.isAvailable,
        });
      }
    }

    if (simulators.length === 0) {
      return {
        success: true,
        result: onlyBooted
          ? "No booted iOS simulators. Start a simulator first."
          : "No available iOS simulators found.",
        simulators: [],
      };
    }

    // Sort: Booted first, then by name
    simulators.sort((a, b) => {
      if (a.state === "Booted" && b.state !== "Booted") return -1;
      if (a.state !== "Booted" && b.state === "Booted") return 1;
      return a.name.localeCompare(b.name);
    });

    const formatted = simulators
      .map((s) => {
        const status = s.state === "Booted" ? "🟢 Booted" : "⚪ Shutdown";
        return `${s.name} (${s.runtime}) - ${status}\n  UDID: ${s.udid}`;
      })
      .join("\n\n");

    return {
      success: true,
      result: `iOS Simulators:\n\n${formatted}`,
      simulators,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to list simulators: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Build the actionable "no booted simulator" error message. Lists up to 6
 * recently-available shutdown simulators by name+UDID and points the agent
 * at `ios_boot_simulator`, so it can recover instead of giving up.
 */
export async function buildNoSimulatorError(): Promise<string> {
  const base =
    "No iOS simulator is currently running. " +
    "Boot one with `ios_boot_simulator` (pass udid or name), " +
    "or run `xcrun simctl boot <udid>` directly.";
  try {
    const { stdout } = await execFileAsync("xcrun", ["simctl", "list", "devices", "-j"], {
      timeout: SIMCTL_TIMEOUT,
    });
    const data = JSON.parse(stdout) as {
      devices: Record<string, Array<{ udid: string; name: string; state: string; isAvailable?: boolean }>>;
    };
    const shutdown: Array<{ name: string; udid: string }> = [];
    for (const list of Object.values(data.devices)) {
      if (!Array.isArray(list)) continue;
      for (const d of list) {
        if (d.isAvailable === false) continue;
        if (d.state === "Shutdown") shutdown.push({ name: d.name, udid: d.udid });
      }
    }
    if (shutdown.length === 0) return base;
    const top = shutdown.slice(0, 6).map((d) => `  - ${d.name} (${d.udid})`).join("\n");
    const more = shutdown.length > 6 ? `\n  ...and ${shutdown.length - 6} more (run list_devices)` : "";
    return `${base}\n\nAvailable simulators (shutdown):\n${top}${more}`;
  } catch {
    return base;
  }
}

/**
 * Get the booted simulator UDID
 */
export async function getBootedSimulatorUdid(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("xcrun", ["simctl", "list", "devices", "booted", "-j"], {
      timeout: SIMCTL_TIMEOUT,
    });

    const data = JSON.parse(stdout);

    for (const devices of Object.values(data.devices)) {
      if (!Array.isArray(devices)) continue;

      for (const device of devices as Array<{ udid: string; state: string }>) {
        if (device.state === "Booted") {
          return device.udid;
        }
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Find a booted simulator's UDID by its device name
 * Matches Metro's deviceName against simulator names from simctl
 */
export async function findSimulatorByName(
  deviceName: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("xcrun", ["simctl", "list", "devices", "booted", "-j"], {
      timeout: SIMCTL_TIMEOUT,
    });

    const data = JSON.parse(stdout);
    const booted = (Object.values(data.devices).filter(Array.isArray).flat() as Array<{
      udid: string;
      name: string;
      state: string;
    }>).filter((d) => d.state === "Booted");
    return pickSimulatorByName(booted, deviceName);
  } catch {
    return null;
  }
}

/**
 * An exact name wins over any partial one, and a partial match counts only when
 * it is the only one. Returning the first partial hit linked "iPhone 17 Pro Max"
 * to the booted "iPhone 17 Pro" whenever simctl listed that one first, so both
 * apps got one UDID and every UDID-scoped tool hit the wrong simulator.
 */
export function pickSimulatorByName(
  booted: Array<{ udid: string; name: string }>,
  deviceName: string,
): string | null {
  const wanted = deviceName.toLowerCase().trim();
  const exact = booted.find((d) => d.name.toLowerCase().trim() === wanted);
  if (exact) return exact.udid;
  const partial = booted.filter((d) => {
    const name = d.name.toLowerCase().trim();
    return name.includes(wanted) || wanted.includes(name);
  });
  return partial.length === 1 ? partial[0].udid : null;
}

/**
 * Get the active simulator UDID (Metro-connected) or fall back to first booted simulator
 * This enables automatic device scoping based on Metro connection
 */
export async function getActiveOrBootedSimulatorUdid(): Promise<string | null> {
  // First, check if there's an active Metro-connected simulator
  const activeUdid = getActiveSimulatorUdid();
  if (activeUdid) {
    return activeUdid;
  }

  // Fall back to first booted simulator
  return getBootedSimulatorUdid();
}

// ============================================================================
// Simulators with more than one screen
// ============================================================================

/**
 * The iPhone Duo simulator (Xcode 27) has two integrated screens. `simctl io
 * screenshot` without `--display` captures the primary one, the outer screen,
 * which is dark while the device is open: every frame came back black, the
 * pixel diff of every tap read "no change", and the DPR derived from that frame
 * (2034 / 951) was 2 instead of 3. CoreDevice knows which screen is lit, and
 * `devicectl device info displays` (Xcode 26.6 and 27.1 both answer it for a
 * simulator) says so per display; simctl takes the same display id.
 *
 * A device is asked before its first capture, and the capture waits for the
 * answer at most PROBE_WAIT_MS: a slower answer lands in the cache in the
 * background and applies from the next capture. A one-screen simulator is never
 * asked again, and neither is one whose devicectl fails before it was ever seen
 * with two screens. A multi-screen one is asked again at most every
 * DISPLAY_TTL_MS, because folding it switches screens.
 */
export interface SimDisplays {
  multi: boolean;
  activeId: number | null;
  primaryId: number | null;
}

const DISPLAY_TTL_MS = 3000;
/** How long a capture waits for devicectl before going ahead with what is known. */
const PROBE_WAIT_MS = 1000;
const DEVICECTL_TIMEOUT = 10_000;
type DisplayState = SimDisplays & { expires: number };
const displayCache = new Map<string, DisplayState>();
/** devicectl calls in flight, shared by every caller that needs the same device's answer. */
const displayProbes = new Map<string, Promise<void>>();
/** The screen the cached DPR, pixel size, root frame and orientation describe (null = the primary). */
const geometryDisplay = new Map<string, number | null>();

/**
 * Read `devicectl device info displays --json-output` into which integrated
 * screen is active and which is primary. External displays (AirPlay, CarPlay)
 * are ignored. Null when the JSON is not what devicectl writes.
 */
export function parseSimDisplays(json: string): SimDisplays | null {
  let displays: unknown;
  try {
    displays = JSON.parse(json)?.result?.displays;
  } catch {
    return null;
  }
  if (!Array.isArray(displays)) return null;
  const integrated = displays.filter(
    (d): d is { displayId: number; active?: boolean; primary?: boolean } =>
      !!d &&
      typeof d.displayId === "number" &&
      !!d.type &&
      typeof d.type === "object" &&
      "integrated" in d.type,
  );
  if (integrated.length <= 1) return { multi: false, activeId: null, primaryId: null };
  return {
    multi: true,
    activeId: integrated.find((d) => d.active === true)?.displayId ?? null,
    primaryId: integrated.find((d) => d.primary === true)?.displayId ?? null,
  };
}

/**
 * The next state of a device's screens after a devicectl answer (null when it
 * failed).
 */
function nextDisplayState(
  prev: DisplayState | undefined,
  parsed: SimDisplays | null,
  now: number,
): DisplayState {
  if (!parsed) {
    // No devicectl on this Xcode, a hang, a device shutting down. A device never
    // seen with two screens is taken as one for the session, so a broken
    // devicectl costs one probe, not one per capture. A known multi-screen device
    // keeps its last known screens and is asked again soon: falling back to the
    // primary would capture the dark outer screen of an open Duo.
    return prev?.multi
      ? { ...prev, expires: now + DISPLAY_TTL_MS }
      : { multi: false, activeId: null, primaryId: null, expires: Infinity };
  }
  if (!parsed.multi) return { ...parsed, expires: Infinity };
  // No screen marked active (assumed: locked, or caught mid-fold; not seen on a
  // device yet): keep the last lit one rather than fall back to the primary.
  return {
    multi: true,
    activeId: parsed.activeId ?? (prev?.multi ? prev.activeId : null),
    primaryId: parsed.primaryId ?? (prev?.multi ? prev.primaryId : null),
    expires: now + DISPLAY_TTL_MS,
  };
}

function startDisplayProbe(udid: string): Promise<void> {
  let probe = displayProbes.get(udid);
  if (!probe) {
    probe = (async () => {
      let parsed: SimDisplays | null = null;
      try {
        const { stdout } = await execFileAsync(
          "xcrun",
          ["devicectl", "device", "info", "displays", "--device", udid, "-q", "--json-output", "/dev/stdout"],
          { timeout: DEVICECTL_TIMEOUT },
        );
        parsed = parseSimDisplays(stdout);
      } catch {
        // nextDisplayState decides what a failure means for this device.
      }
      displayCache.set(udid, nextDisplayState(displayCache.get(udid), parsed, Date.now()));
    })().finally(() => displayProbes.delete(udid));
    displayProbes.set(udid, probe);
  }
  return probe;
}

async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([promise, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  clearTimeout(timer);
}

/** The `--display` value for a capture, or null for simctl's default (primary) screen. */
function captureDisplayFor(info: SimDisplays): number | null {
  return info.multi && info.activeId !== null && info.activeId !== info.primaryId
    ? info.activeId
    : null;
}

/**
 * The display to capture right now. Asks devicectl when the device is new or a
 * multi-screen device's answer is older than DISPLAY_TTL_MS, and waits for it at
 * most PROBE_WAIT_MS.
 */
async function currentCaptureDisplay(udid: string): Promise<number | null> {
  const cached = displayCache.get(udid);
  if (!cached || cached.expires <= Date.now()) {
    await waitAtMost(startDisplayProbe(udid), PROBE_WAIT_MS);
  }
  const state = displayCache.get(udid);
  return state ? captureDisplayFor(state) : null;
}

/** True once devicectl has shown the device with more than one integrated screen. */
function isKnownMultiScreen(udid: string | undefined): udid is string {
  return !!udid && displayCache.get(udid)?.multi === true;
}

/**
 * Forget the DPR, pixel size, root frame and orientation measured on a screen
 * that is no longer lit. Without this, a tap after folding converted (168, 1799)
 * px with the open screen's numbers to (85, 915) pt, off the 466x678 pt outer
 * screen, and AXe refused it.
 */
function forgetScreenGeometry(udid: string): void {
  for (const key of [udid, "__default__"]) {
    dprCache.delete(key);
    pixelSizeCache.delete(key);
    safeAreaTopCache.delete(key);
  }
  orientationCache.delete(udid);
  lastLandscape.delete(udid);
}

/**
 * Make the cached geometry describe the screen that is lit now, and return that
 * screen's `--display`. Captures call it, and so do the readers that use the
 * caches without capturing (get_screen_state, get_screen_layout,
 * inspect_at_point, measure, a tap or swipe with screenshot and verify off): a
 * reset that only a capture triggered left those on the old screen's scale.
 */
async function syncScreenGeometry(udid: string): Promise<number | null> {
  const display = await currentCaptureDisplay(udid);
  if (geometryDisplay.has(udid) && geometryDisplay.get(udid) !== display) {
    forgetScreenGeometry(udid);
  }
  geometryDisplay.set(udid, display);
  return display;
}

/**
 * `simctl io screenshot` of the screen that is lit. Every simulator capture goes
 * through here, so the frame, its pixel size and the DPR derived from it all
 * describe the same screen.
 */
export async function captureSimulatorScreen(
  udid: string,
  outPath: string,
  // A caller that already settled the screen passes its answer: asking again while
  // the first devicectl call is in flight waited a second PROBE_WAIT_MS.
  settledDisplay?: number | null,
): Promise<void> {
  const display = settledDisplay !== undefined ? settledDisplay : await syncScreenGeometry(udid);
  const args = ["simctl", "io", udid, "screenshot"];
  if (display !== null) args.push(`--display=${display}`);
  args.push(outPath);
  await execFileAsync("xcrun", args, { timeout: SIMCTL_TIMEOUT });
}

/** Forget what is known about every device's screens, root frame and orientation. Test-only. */
export function resetSimDisplayCache(): void {
  displayCache.clear();
  displayProbes.clear();
  geometryDisplay.clear();
  safeAreaTopCache.clear();
  orientationCache.clear();
  lastLandscape.clear();
}

/**
 * Take a screenshot from an iOS simulator
 */
export async function iosScreenshot(
  outputPath?: string,
  udid?: string,
  // A standalone screenshot reads the orientation fresh. A tap's verification frames
  // (about five per tap) reuse the 3s cache the tap aimed with: the fresh read takes
  // ~350ms, longer than the capture itself.
  freshOrientation = true,
): Promise<iOSResult> {
  try {
    const simctlAvailable = await isSimctlAvailable();
    if (!simctlAvailable) {
      return {
        success: false,
        error:
          XCODE_MISSING_ERROR,
      };
    }

    // Resolve target UDID (prefer Metro-connected simulator)
    const targetUdid = udid || (await getActiveOrBootedSimulatorUdid());
    if (!targetUdid) {
      return {
        success: false,
        error: await buildNoSimulatorError(),
        failureKind: "no_ios_simulator",
      };
    }

    // Always capture into tmp: simctl writing straight to a caller's path is what failed whenever that folder did not exist.
    const capturePath = defaultScreenshotPath();

    // Settle which screen is lit before the rotation is read: after a fold the
    // old screen's root frame is still cached, and getUiRotation, running beside
    // the capture, would turn the new frame by it.
    const display = await syncScreenGeometry(targetUdid);
    const [, { rotation }] = await Promise.all([
      captureSimulatorScreen(targetUdid, capturePath, display),
      getUiRotation(targetUdid, freshOrientation),
    ]);
    // simctl captures the portrait framebuffer; turn it to the app's frame so
    // the image and every layout coordinate agree.
    if (rotation !== "none") {
      const turned = await sharp(capturePath).rotate(rotation === "ccw" ? -90 : 90).toBuffer();
      await writeFile(capturePath, turned);
    }

    const result = await finalizeScreenshotFile(capturePath);
    if (outputPath) {
      try {
        await mkdir(path.dirname(outputPath), { recursive: true });
        await copyFile(capturePath, outputPath);
        result.result = outputPath;
      } catch (error) {
        // The capture is good; a bad path must not throw it away.
        result.saveError = `Could not save to ${outputPath}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    return result;
  } catch (error) {
    return {
      success: false,
      error: `Failed to capture screenshot: ${execFailureMessage(error)}`,
    };
  }
}

/**
 * Default path for a capture the caller did not name.
 *
 * Shared so the simulator and physical-device paths cannot drift into two
 * different temp-file conventions.
 */
export function defaultScreenshotPath(prefix = "ios-screenshot"): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(os.tmpdir(), `${prefix}-${timestamp}.png`);
}

/**
 * Turn a captured PNG on disk into the iOSResult the tools return.
 *
 * Split out of iosScreenshot so the physical-device path (pymobiledevice3 over
 * usbmux) produces byte-identical output to the simulator path — the downscale
 * factor in particular is what every coordinate-consuming tool trusts, so two
 * copies of it is the one thing that must not happen here.
 */
export async function finalizeScreenshotFile(
  finalOutputPath: string,
): Promise<iOSResult> {
  // Resize image if needed (API limit: 2000px max for multi-image requests)
  // Return scale factor so AI can convert image coords to device coords
  const MAX_DIMENSION = 2000;
  const image = sharp(finalOutputPath);
  const metadata = await image.metadata();
  const originalWidth = metadata.width || 0;
  const originalHeight = metadata.height || 0;

  let imageData: Buffer;
  let scaleFactor = 1;

  if (originalWidth > MAX_DIMENSION || originalHeight > MAX_DIMENSION) {
    // Calculate scale to fit within MAX_DIMENSION
    scaleFactor = Math.max(originalWidth, originalHeight) / MAX_DIMENSION;

    imageData = await image
      .resize(MAX_DIMENSION, MAX_DIMENSION, {
        fit: "inside",
        withoutEnlargement: true,
      })
      .jpeg({ quality: 85 })
      .toBuffer();
  } else {
    imageData = await image.jpeg({ quality: 85 }).toBuffer();
  }

  return {
    success: true,
    result: finalOutputPath,
    data: imageData,
    scaleFactor,
    originalWidth,
    originalHeight,
  };
}

/**
 * Install an app on an iOS simulator
 */
export async function iosInstallApp(
  appPath: string,
  udid?: string,
): Promise<iOSResult> {
  try {
    const simctlAvailable = await isSimctlAvailable();
    if (!simctlAvailable) {
      return {
        success: false,
        error:
          XCODE_MISSING_ERROR,
      };
    }

    // Verify app exists
    if (!existsSync(appPath)) {
      return {
        success: false,
        error: `App bundle not found: ${appPath}`,
      };
    }

    // Resolve target UDID (prefer Metro-connected simulator)
    const targetUdid = udid || (await getActiveOrBootedSimulatorUdid());
    if (!targetUdid) {
      return {
        success: false,
        error: await buildNoSimulatorError(),
        failureKind: "no_ios_simulator",
      };
    }

    await execFileAsync("xcrun", ["simctl", "install", targetUdid, appPath], {
      timeout: 120000, // 2 minute timeout for install
    });

    return {
      success: true,
      result: `Successfully installed ${path.basename(appPath)}`,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to install app: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Launch an app on an iOS simulator
 */
export async function iosLaunchApp(
  bundleId: string,
  udid?: string,
): Promise<iOSResult> {
  try {
    const simctlAvailable = await isSimctlAvailable();
    if (!simctlAvailable) {
      return {
        success: false,
        error:
          XCODE_MISSING_ERROR,
      };
    }

    // Resolve target UDID (prefer Metro-connected simulator)
    const targetUdid = udid || (await getActiveOrBootedSimulatorUdid());
    if (!targetUdid) {
      return {
        success: false,
        error: await buildNoSimulatorError(),
        failureKind: "no_ios_simulator",
      };
    }

    await execFileAsync("xcrun", ["simctl", "launch", targetUdid, bundleId], {
      timeout: SIMCTL_TIMEOUT,
    });

    return {
      success: true,
      result: `Launched ${bundleId}`,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    let hint = "";
    if (msg.includes("FBSOpenApplicationErrorDomain")) {
      hint =
        "\n\nCommon causes:\n- App is not installed on this simulator (install it with `xcrun simctl install booted <path.app>`, or run your project's iOS build)\n- Bundle ID is incorrect (check with: xcrun simctl listapps booted)";
    }
    return {
      success: false,
      error: `Failed to launch app: ${msg}${hint}`,
    };
  }
}

/**
 * Open a URL in the iOS simulator
 */
export async function iosOpenUrl(
  url: string,
  udid?: string,
): Promise<iOSResult> {
  try {
    const simctlAvailable = await isSimctlAvailable();
    if (!simctlAvailable) {
      return {
        success: false,
        error:
          XCODE_MISSING_ERROR,
      };
    }

    // Resolve target UDID (prefer Metro-connected simulator)
    const targetUdid = udid || (await getActiveOrBootedSimulatorUdid());
    if (!targetUdid) {
      return {
        success: false,
        error: await buildNoSimulatorError(),
        failureKind: "no_ios_simulator",
      };
    }

    await execFileAsync("xcrun", ["simctl", "openurl", targetUdid, url], {
      timeout: SIMCTL_TIMEOUT,
    });

    return {
      success: true,
      result: `Opened URL: ${url}`,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    let hint = "";
    if (
      msg.includes("LSApplicationWorkspaceError") ||
      msg.includes("OpenApplicationErrorDomain")
    ) {
      hint =
        "\n\nCommon causes:\n- Custom URL scheme not registered in the app's Info.plist\n- App that handles this URL scheme is not installed\n- For Expo apps, use the exp:// URL format";
    }
    return {
      success: false,
      error: `Failed to open URL: ${msg}${hint}`,
    };
  }
}

/**
 * Terminate an app on an iOS simulator
 */
export async function iosTerminateApp(
  bundleId: string,
  udid?: string,
): Promise<iOSResult> {
  try {
    const simctlAvailable = await isSimctlAvailable();
    if (!simctlAvailable) {
      return {
        success: false,
        error:
          XCODE_MISSING_ERROR,
      };
    }

    // Resolve target UDID (prefer Metro-connected simulator)
    const targetUdid = udid || (await getActiveOrBootedSimulatorUdid());
    if (!targetUdid) {
      return {
        success: false,
        error: await buildNoSimulatorError(),
        failureKind: "no_ios_simulator",
      };
    }

    await execFileAsync("xcrun", ["simctl", "terminate", targetUdid, bundleId], {
      timeout: SIMCTL_TIMEOUT,
    });

    return {
      success: true,
      result: `Terminated ${bundleId}`,
    };
  } catch (error) {
    // simctl exits 3 with "found nothing to terminate" when the app is not
    // running. The caller asked for the app to be stopped and it is stopped,
    // so this is the outcome they wanted, not a failure: 13 of the 13
    // ios_terminate_app failures in the week to 2026-09-19 were this, and
    // every one of them was an app that had already exited. simctl gives the
    // same error for a bundle id that is not installed at all, which is why
    // the result says plainly that nothing was running rather than claiming a
    // termination happened.
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("found nothing to terminate")) {
      return {
        success: true,
        result: `${bundleId} was not running (nothing to terminate). If you expected it to be running, check the bundle id.`,
      };
    }

    return {
      success: false,
      error: `Failed to terminate app: ${message}`,
    };
  }
}

/**
 * Boot an iOS simulator
 */
export async function iosBootSimulator(udid: string): Promise<iOSResult> {
  try {
    const simctlAvailable = await isSimctlAvailable();
    if (!simctlAvailable) {
      return {
        success: false,
        error:
          XCODE_MISSING_ERROR,
      };
    }

    await execFileAsync("xcrun", ["simctl", "boot", udid], {
      timeout: 60000, // 1 minute timeout for boot
    });

    // Open Simulator app
    await execFileAsync("open", ["-a", "Simulator"], { timeout: 10000 }).catch(() => {
      // Ignore if Simulator app doesn't open
    });

    // The device inventory just changed — drop the cached copy so the next
    // resolve/tap sees this simulator as booted without waiting out the TTL.
    const { resetDeviceDiscoveryCache } = await import("./deviceDiscovery.js");
    resetDeviceDiscoveryCache();

    return {
      success: true,
      result: `Simulator ${udid} is now booting`,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Already booted is not an error
    if (
      errorMessage.includes("Unable to boot device in current state: Booted")
    ) {
      return {
        success: true,
        result: "Simulator is already booted",
      };
    }

    return {
      success: false,
      error: `Failed to boot simulator: ${errorMessage}`,
    };
  }
}

// ============================================================================
// iOS UI Interaction Tools
// These tools require an iOS UI driver to be installed:
//   Recommended: AXe — brew install cameroncooke/axe/axe
//   Alternative: IDB — brew install idb-companion
// AXe is the default driver. Set IOS_DRIVER=idb to fall back to IDB.
// ============================================================================

/**
 * How the app's UI is turned relative to the simulator's native portrait frame.
 *
 * Verified on an iOS 26 simulator: in landscape, React Native and AXe
 * describe-ui both speak landscape points (874x402), while AXe's touch
 * injection and simctl's screenshot stay in the portrait native frame
 * (402x874). Every tap aimed with app coordinates missed, and still reported
 * success. Device orientation 3 needs "ccw", 4 needs "cw" (both checked by
 * hand); anything else with a landscape app keeps the last direction seen.
 */
export type UiRotation = "none" | "ccw" | "cw";

const ORIENTATION_TTL_MS = 3000;
const orientationCache = new Map<string, { value: number; expires: number }>();
const lastLandscape = new Map<string, "ccw" | "cw">();

async function readDeviceOrientation(udid: string, fresh: boolean): Promise<number | null> {
  const cached = orientationCache.get(udid);
  if (!fresh && cached && cached.expires > Date.now()) return cached.value;
  try {
    const { stdout } = await execFileAsync(
      "xcrun",
      ["simctl", "spawn", udid, "notifyutil", "-g", "com.apple.backboardd.orientation"],
      { timeout: SIMCTL_TIMEOUT },
    );
    const value = Number(stdout.trim().split(/\s+/).pop());
    if (!Number.isFinite(value)) return null;
    // The cached root frame says which way the app is turned; it is stale the
    // moment the device turns, and unknown on the first read (it may predate one).
    if (!cached || cached.value !== value) {
      safeAreaTopCache.delete(udid);
      safeAreaTopCache.delete("__default__");
    }
    // ponytail: 3s reuse so a tap after its own screenshot pays nothing; a rotation inside that window misaims one call.
    orientationCache.set(udid, { value, expires: Date.now() + ORIENTATION_TTL_MS });
    return value;
  } catch {
    return null;
  }
}

export async function getUiRotation(
  udid: string,
  fresh = false,
): Promise<{ rotation: UiRotation; app: { width: number; height: number } | null }> {
  const orientation = await readDeviceOrientation(udid, fresh);
  const app = await getIOSScreenPointSize(udid);
  if (!app || app.width <= app.height) return { rotation: "none", app };
  let rotation: "ccw" | "cw" = lastLandscape.get(udid) ?? "ccw";
  if (orientation === 3) rotation = "ccw";
  if (orientation === 4) rotation = "cw";
  lastLandscape.set(udid, rotation);
  return { rotation, app };
}

/** App-frame point -> the native portrait point AXe/IDB inject at. */
export function toNativePoint(
  x: number,
  y: number,
  rotation: UiRotation,
  app: { width: number; height: number },
): [number, number] {
  if (rotation === "ccw") return [app.height - y, x];
  if (rotation === "cw") return [y, app.width - x];
  return [x, y];
}

async function nativeMapper(udid: string): Promise<(x: number, y: number) => [number, number]> {
  const { rotation, app } = await getUiRotation(udid);
  return (x, y) => (app ? toNativePoint(x, y, rotation, app) : [x, y]);
}

/**
 * Tap at coordinates on an iOS simulator using IDB
 */
export async function iosTap(
  x: number,
  y: number,
  options?: { duration?: number; udid?: string },
): Promise<iOSResult> {
  try {
    const preflight = await ensureUiDriverReady(options?.udid);
    if (!preflight.ready) return preflight.error;
    const { driver, targetUdid } = preflight;

    const [nx, ny] = (await nativeMapper(targetUdid))(x, y);
    const xRounded = Math.round(nx);
    const yRounded = Math.round(ny);

    if (driver === "axe") {
      if (options?.duration !== undefined) {
        // Long press: use axe touch with delay (convert ms to seconds)
        const delaySecs = String(options.duration / 1000);
        await runAxe(
          "touch",
          "-x",
          String(xRounded),
          "-y",
          String(yRounded),
          "--down",
          "--up",
          "--delay",
          delaySecs,
          "--udid",
          targetUdid,
        );
      } else {
        await runAxe(
          "tap",
          "-x",
          String(xRounded),
          "-y",
          String(yRounded),
          "--udid",
          targetUdid,
        );
      }
    } else {
      const args: string[] = ["ui", "tap", "--udid", targetUdid];
      if (options?.duration !== undefined) {
        args.push("--duration", String(options.duration));
      }
      args.push("--json", "--", String(xRounded), String(yRounded));
      const { stderr } = await runIdb(...args);
      if (stderr) throw new Error(stderr);
    }

    return {
      success: true,
      result: `Tapped at (${Math.round(x)}, ${Math.round(y)})`,
    };
  } catch (error) {
    // The driver's stderr is the reason; the "Command failed: <argv>" line in front of it only repeats x, y and the UDID.
    const stderr = String((error as { stderr?: unknown })?.stderr ?? "").trim();
    return {
      success: false,
      error: `Failed to tap: ${stderr || (error instanceof Error ? error.message : String(error))}`,
    };
  }
}

/**
 * Swipe gesture on an iOS simulator
 */
export async function iosSwipe(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  options?: { duration?: number; delta?: number; udid?: string },
): Promise<iOSResult> {
  try {
    const preflight = await ensureUiDriverReady(options?.udid);
    if (!preflight.ready) return preflight.error;
    const { driver, targetUdid } = preflight;

    const toNative = await nativeMapper(targetUdid);
    const [x1, y1] = toNative(startX, startY).map(Math.round);
    const [x2, y2] = toNative(endX, endY).map(Math.round);

    if (driver === "axe") {
      const args: string[] = [
        "swipe",
        "--start-x",
        String(x1),
        "--start-y",
        String(y1),
        "--end-x",
        String(x2),
        "--end-y",
        String(y2),
      ];
      if (options?.duration !== undefined) {
        // Both axe and idb expect duration in seconds (matches the MCP tool schema).
        args.push("--duration", String(options.duration));
      }
      if (options?.delta !== undefined) {
        args.push("--delta", String(options.delta));
      }
      args.push("--udid", targetUdid);
      await runAxe(...args);
    } else {
      const args: string[] = ["ui", "swipe", "--udid", targetUdid];
      if (options?.duration !== undefined) {
        args.push("--duration", String(options.duration));
      }
      if (options?.delta !== undefined) {
        args.push("--delta", String(options.delta));
      }
      args.push("--json", "--", String(x1), String(y1), String(x2), String(y2));
      const { stderr } = await runIdb(...args);
      if (stderr) throw new Error(stderr);
    }

    return {
      success: true,
      result: `Swiped from (${Math.round(startX)}, ${Math.round(startY)}) to (${Math.round(endX)}, ${Math.round(endY)})`,
    };
  } catch (error) {
    return driverFailure("swipe", error);
  }
}

/**
 * Input text into the active field on an iOS simulator
 */
export async function iosInputText(
  text: string,
  udid?: string,
): Promise<iOSResult> {
  try {
    const preflight = await ensureUiDriverReady(udid);
    if (!preflight.ready) return preflight.error;
    const { driver, targetUdid } = preflight;

    if (driver === "axe") {
      // Submit one HID event per chunk instead of AXe's default 200. Text
      // arriving out of order has been observed on device ("Alice" landing as
      // "Aicel", "CASEB" as "CSEBA" — in both cases the second keystroke last),
      // and a single large submission is the plausible cause. Measured at the
      // same latency as plain `axe type` (1432ms vs 1519ms for 19 chars), so
      // the serialisation is free.
      await runAxe("batch", "--udid", targetUdid, "--type-chunk-size", "1", "--step", `type '${text.replace(/'/g, "'\\''")}'`);
    } else {
      const { stderr } = await runIdb("ui", "text", "--udid", targetUdid, text);
      if (stderr) throw new Error(stderr);
    }

    return {
      success: true,
      // Deliberately NOT "Typed text: ..." — this driver only knows that
      // scancodes went out. What the field received is decided by the
      // simulator's active keyboard layout, and echoing the request here read
      // as a confirmation of receipt (issue #14). The caller verifies.
      result: `Sent keystrokes for "${text}" to the focused field (delivery only — not read back)`,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to input text: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Press a hardware button on an iOS simulator
 */
export async function iosButton(
  button: iOSButtonType,
  options?: { duration?: number; udid?: string },
): Promise<iOSResult> {
  try {
    // Validate button type
    if (!IOS_BUTTON_TYPES.includes(button)) {
      return {
        success: false,
        error: `Invalid button type: ${button}. Valid options: ${IOS_BUTTON_TYPES.join(", ")}`,
      };
    }

    const preflight = await ensureUiDriverReady(options?.udid);
    if (!preflight.ready) return preflight.error;
    const { driver, targetUdid } = preflight;

    if (driver === "axe") {
      const args: string[] = ["button", toAxeButtonName(button)];
      if (options?.duration !== undefined) {
        args.push("--duration", String(options.duration));
      }
      args.push("--udid", targetUdid);
      await runAxe(...args);
    } else {
      const args: string[] = ["ui", "button", "--udid", targetUdid];
      if (options?.duration !== undefined) {
        args.push("--duration", String(options.duration));
      }
      args.push(button);
      const { stderr } = await runIdb(...args);
      if (stderr) throw new Error(stderr);
    }

    return {
      success: true,
      result: `Pressed ${button} button`,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to press button: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Send a key event to an iOS simulator
 */
export async function iosKeyEvent(
  keycode: number,
  options?: { duration?: number; udid?: string },
): Promise<iOSResult> {
  try {
    const preflight = await ensureUiDriverReady(options?.udid);
    if (!preflight.ready) return preflight.error;
    const { driver, targetUdid } = preflight;

    if (driver === "axe") {
      const args: string[] = ["key", String(keycode)];
      if (options?.duration !== undefined) {
        args.push("--duration", String(options.duration));
      }
      args.push("--udid", targetUdid);
      await runAxe(...args);
    } else {
      const args: string[] = ["ui", "key", "--udid", targetUdid];
      if (options?.duration !== undefined) {
        args.push("--duration", String(options.duration));
      }
      args.push(String(keycode));
      const { stderr } = await runIdb(...args);
      if (stderr) throw new Error(stderr);
    }

    return {
      success: true,
      result: `Sent key event: ${keycode}`,
    };
  } catch (error) {
    return driverFailure("send key event", error);
  }
}

/** press_key names (DOM KeyboardEvent.key) to HID usage codes. Letters and digits are added below. */
const KEY_TO_HID: Record<string, number> = {
  Enter: 40, Escape: 41, Backspace: 42, Tab: 43, " ": 44,
  ArrowRight: 79, ArrowLeft: 80, ArrowDown: 81, ArrowUp: 82,
  Home: 74, PageUp: 75, Delete: 76, End: 77, PageDown: 78,
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 58 + i])),
  ...Object.fromEntries(Array.from({ length: 26 }, (_, i) => [String.fromCharCode(97 + i), 4 + i])),
  ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [String(i + 1), 30 + i])),
  "0": 39,
};

/** CDP modifier bits (chromium.ts MOD) to left-hand HID modifier codes: Control, Shift, Alt, Command. */
const MOD_BIT_TO_HID: Array<[number, number]> = [[2, 224], [8, 225], [1, 226], [4, 227]];

/**
 * A parsed press_key combo as HID codes. Character keys are key positions, so a
 * non-US active keyboard layout turns them into that layout's letters; named keys
 * are layout-independent.
 */
export function hidKeyFor(combo: { mods: number; key: { key: string } }): { keycode: number; modifiers: number[] } | { error: string } {
  const keycode = KEY_TO_HID[combo.key.key];
  if (keycode === undefined) {
    return { error: `"${combo.key.key}" has no HID keycode here. Named keys, a-z and 0-9 are supported; use input_text for other characters.` };
  }
  return { keycode, modifiers: MOD_BIT_TO_HID.filter(([bit]) => combo.mods & bit).map(([, hid]) => hid) };
}

/**
 * Hold modifiers and press one key (AXe key-combo). IDB has no combo command,
 * so under IDB this is refused rather than sent as separate presses.
 */
export async function iosKeyCombo(modifiers: number[], keycode: number, udid?: string): Promise<iOSResult> {
  if (getIosDriver() !== "axe") {
    return { success: false, error: "Modifier combos need the AXe driver (brew install cameroncooke/axe/axe, then unset IOS_DRIVER): IDB has no key-combo command." };
  }
  try {
    const preflight = await ensureUiDriverReady(udid);
    if (!preflight.ready) return preflight.error;
    await runAxe("key-combo", "--modifiers", modifiers.join(","), "--key", String(keycode), "--udid", preflight.targetUdid);
    return { success: true, result: `Sent key combo: ${modifiers.join("+")}+${keycode}` };
  } catch (error) {
    return driverFailure("send key combo", error);
  }
}

/**
 * Send a sequence of key events to an iOS simulator
 */
export async function iosKeySequence(
  keycodes: number[],
  udid?: string,
): Promise<iOSResult> {
  try {
    if (!keycodes || keycodes.length === 0) {
      return {
        success: false,
        error: "At least one keycode is required",
      };
    }

    const preflight = await ensureUiDriverReady(udid);
    if (!preflight.ready) return preflight.error;
    const { driver, targetUdid } = preflight;

    if (driver === "axe") {
      await runAxe(
        "key-sequence",
        "--keycodes",
        keycodes.join(","),
        "--udid",
        targetUdid,
      );
    } else {
      const args: string[] = [
        "ui",
        "key-sequence",
        "--udid",
        targetUdid,
        ...keycodes.map(String),
      ];
      const { stderr } = await runIdb(...args);
      if (stderr) throw new Error(stderr);
    }

    return {
      success: true,
      result: `Sent key sequence: ${keycodes.join(", ")}`,
    };
  } catch (error) {
    return driverFailure("send key sequence", error);
  }
}

/**
 * Format accessibility tree for human-readable output
 */
function formatAccessibilityTree(
  elements: iOSAccessibilityElement[],
  depth: number = 0,
): string {
  const lines: string[] = [];
  const indent = "  ".repeat(depth);

  for (const element of elements) {
    const parts: string[] = [];

    if (element.type) parts.push(`[${element.type}]`);
    if (element.AXLabel) parts.push(`"${element.AXLabel}"`);
    if (element.AXValue) parts.push(`value="${element.AXValue}"`);
    if (element.frame) {
      const f = element.frame;
      const centerX = Math.round(f.x + f.width / 2);
      const centerY = Math.round(f.y + f.height / 2);
      parts.push(
        `frame=(${f.x}, ${f.y}, ${f.width}x${f.height}) tap=(${centerX}, ${centerY})`,
      );
    }

    if (parts.length > 0) {
      lines.push(`${indent}${parts.join(" ")}`);
    }

    if (element.children && element.children.length > 0) {
      lines.push(formatAccessibilityTree(element.children, depth + 1));
    }
  }

  return lines.join("\n");
}

/**
 * Probe the iOS root accessibility element for the top safe-area inset in points.
 * React-native-screens modal/sheet presentations cause measureInWindow to return y
 * relative to the content origin (below the inset) instead of the window. Knowing
 * the inset lets us detect and correct the shifted coordinate space.
 *
 * Cached so repeated taps don't each incur a describe-ui call. The probe costs
 * ~200ms and ran on essentially every fiber+native tap under the old 5s TTL;
 * the inset itself only changes on rotation, so a longer TTL is safe (a rotation
 * mid-session costs at most one stale correction until the entry expires).
 */
const SAFE_AREA_CACHE_TTL_MS = 30_000;
const safeAreaTopCache = new Map<
  string,
  { value: number; screen: { width: number; height: number } | null; expires: number }
>();

/**
 * The root element's frame carries both the inset and the screen's point size, so the
 * one describe-ui call answers both. Splitting them into two probes would double the
 * ~200ms cost for callers (the layout tools) that need the size to derive the
 * point -> delivered-pixel scale.
 */
async function probeIOSRootFrame(
  udid?: string,
): Promise<{ value: number; screen: { width: number; height: number } | null }> {
  const cacheKey = udid || "__default__";
  if (isKnownMultiScreen(udid)) await syncScreenGeometry(udid);
  const cached = safeAreaTopCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached;

  let value = 0;
  let screen: { width: number; height: number } | null = null;
  try {
    const preflight = await ensureUiDriverReady(udid);
    if (preflight.ready) {
      const { driver, targetUdid } = preflight;
      let stdout: string;
      if (driver === "axe") {
        stdout = (await runAxe("describe-ui", "--udid", targetUdid)).stdout;
      } else {
        const r = await runIdb("ui", "describe-all", "--udid", targetUdid, "--json", "--nested");
        stdout = r.stdout;
      }
      const data = JSON.parse(stdout);
      const root = Array.isArray(data) ? data[0] : data;
      const y = root?.frame?.y;
      if (typeof y === "number" && y > 0) value = Math.round(y);
      const w = root?.frame?.width;
      const h = root?.frame?.height;
      if (typeof w === "number" && w > 0 && typeof h === "number" && h > 0) {
        screen = { width: w, height: h };
      }
    }
  } catch {
    // Fall through: value stays 0 (no correction)
  }

  const entry = { value, screen, expires: Date.now() + SAFE_AREA_CACHE_TTL_MS };
  safeAreaTopCache.set(cacheKey, entry);
  return entry;
}

export async function getIOSSafeAreaTop(udid?: string): Promise<number> {
  return (await probeIOSRootFrame(udid)).value;
}

/** Screen size in points, or null when the UI driver could not be reached. */
export async function getIOSScreenPointSize(
  udid?: string,
): Promise<{ width: number; height: number } | null> {
  return (await probeIOSRootFrame(udid)).screen;
}

/**
 * Get accessibility info for the entire screen
 */
export async function iosDescribeAll(
  udid?: string,
): Promise<iOSDescribeResult> {
  try {
    const preflight = await ensureUiDriverReady(udid);
    if (!preflight.ready) return preflight.error;
    const { driver, targetUdid } = preflight;

    let stdout: string;
    if (driver === "axe") {
      const result = await runAxe("describe-ui", "--udid", targetUdid);
      stdout = result.stdout;
    } else {
      const result = await runIdb(
        "ui",
        "describe-all",
        "--udid",
        targetUdid,
        "--json",
        "--nested",
      );
      if (result.stderr) throw new Error(result.stderr);
      stdout = result.stdout;
    }

    // Parse JSON response
    const elements = JSON.parse(stdout) as iOSAccessibilityElement[];

    // Format for human-readable output
    const formatted = formatAccessibilityTree(elements);
    const header =
      'Note: All coordinates are in iOS points. Use tap(text="...") for tapping — do not pass these coordinates to tap(x, y) directly.\n\n';

    return {
      success: true,
      result: header + (formatted || "No accessibility elements found"),
      elements,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to describe screen: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * I1 (2026-05-16): when a native iOS system sheet (auth prompt, permission request,
 * Safari sign-in sheet) is on screen, the RN app's fiber tree still describes the
 * underlying screen — but those pressables aren't interactable until the sheet is
 * dismissed. Detect the overlay so the screenshot output can warn the agent and
 * point it at tap(x, y, native=true) for the overlay's actual buttons.
 *
 * Heuristic: scan the top three levels of the AXe accessibility tree for an
 * element whose type matches an iOS sheet/alert role, OR whose AXLabel matches a
 * well-known system-overlay phrase. False positives are rare because the patterns
 * are specific to system-presented sheets — RN content rarely uses these labels.
 */
const IOS_SYSTEM_OVERLAY_TYPES = /^(Alert|ActionSheet|Sheet|Dialog|SystemDialog)$/i;
const IOS_SYSTEM_OVERLAY_LABEL_PATTERNS =
  /Wants to Use|Sign in to|Sign In to|Allow .* to (use|access)|Open in Safari|Continue with|Use Face ID|Use Touch ID|Use Passcode/i;

/**
 * Telltale of an RN accessibilityLabel rollup vs a system-presented sheet:
 * a rollup concatenates multiple child labels with commas / newlines (3+ separators),
 * while a system sheet's label is a single sentence. Without this guard the label
 * patterns above false-positive on screens like AppA's login wrapper whose
 * rollup happens to contain "Continue with" amongst many other phrases.
 */
function looksLikeRNLabelRollup(label: string): boolean {
  const commas = (label.match(/,/g) ?? []).length;
  const newlines = (label.match(/\n/g) ?? []).length;
  return commas + newlines >= 3;
}

export async function detectIOSSystemOverlay(
  udid?: string,
): Promise<{ detected: boolean; description?: string } | null> {
  try {
    const desc = await iosDescribeAll(udid);
    if (!desc.success || !desc.elements) return null;

    const found = (function walk(
      elements: iOSAccessibilityElement[],
      depth: number,
    ): { type: string; label: string } | null {
      if (depth > 2) return null;
      for (const el of elements) {
        if (el.type && IOS_SYSTEM_OVERLAY_TYPES.test(el.type)) {
          return { type: el.type, label: el.AXLabel ?? "" };
        }
        if (
          el.AXLabel &&
          IOS_SYSTEM_OVERLAY_LABEL_PATTERNS.test(el.AXLabel) &&
          !looksLikeRNLabelRollup(el.AXLabel)
        ) {
          return { type: el.type ?? "Unknown", label: el.AXLabel };
        }
        if (el.children && el.children.length > 0) {
          const nested = walk(el.children, depth + 1);
          if (nested) return nested;
        }
      }
      return null;
    })(desc.elements, 0);

    if (!found) return { detected: false };
    return { detected: true, description: found.label || found.type };
  } catch {
    return null;
  }
}

export function formatIOSSystemOverlayWarning(detection: {
  detected: boolean;
  description?: string;
}): string {
  if (!detection.detected) return "";
  const desc = detection.description?.slice(0, 120) ?? "system sheet";
  return (
    `\n\n⚠️ Native iOS overlay detected: "${desc}". The pressables list above reflects the ` +
    `React Native screen UNDERNEATH and may be stale. For overlay buttons, take the coordinates ` +
    `from the screenshot and call tap(x, y, native=true, platform="ios").`
  );
}

/**
 * Get accessibility info at a specific point
 */
export async function iosDescribePoint(
  x: number,
  y: number,
  udid?: string,
): Promise<iOSDescribeResult> {
  try {
    const preflight = await ensureUiDriverReady(udid);
    if (!preflight.ready) return preflight.error;
    const { driver, targetUdid } = preflight;

    const xRounded = Math.round(x);
    const yRounded = Math.round(y);

    let stdout: string;
    if (driver === "axe") {
      const result = await runAxe(
        "describe-ui",
        "--point",
        `${xRounded},${yRounded}`,
        "--udid",
        targetUdid,
      );
      stdout = result.stdout;
    } else {
      const result = await runIdb(
        "ui",
        "describe-point",
        "--udid",
        targetUdid,
        "--json",
        "--",
        String(xRounded),
        String(yRounded),
      );
      if (result.stderr) throw new Error(result.stderr);
      stdout = result.stdout;
    }

    // Parse JSON response - may be single element or array
    let element: iOSAccessibilityElement;
    try {
      const parsed = JSON.parse(stdout);
      element = Array.isArray(parsed) ? parsed[0] : parsed;
    } catch {
      return {
        success: true,
        result: `No accessibility element found at (${xRounded}, ${yRounded})`,
        elements: [],
      };
    }

    // Format for human-readable output
    const parts: string[] = [];
    if (element.type) parts.push(`Type: ${element.type}`);
    if (element.AXLabel) parts.push(`Label: "${element.AXLabel}"`);
    if (element.AXValue) parts.push(`Value: "${element.AXValue}"`);
    if (element.frame) {
      const f = element.frame;
      const centerX = Math.round(f.x + f.width / 2);
      const centerY = Math.round(f.y + f.height / 2);
      parts.push(`Frame: (${f.x}, ${f.y}) ${f.width}x${f.height}`);
      parts.push(`Tap: (${centerX}, ${centerY})`);
    }

    return {
      success: true,
      result:
        parts.length > 0
          ? `Element at (${xRounded}, ${yRounded}):\n${parts.join("\n")}`
          : `No accessibility element found at (${xRounded}, ${yRounded})`,
      elements: element ? [element] : [],
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to describe point: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Helper to flatten nested accessibility elements
 */
function flattenElements(
  elements: iOSAccessibilityElement[],
): iOSAccessibilityElement[] {
  const result: iOSAccessibilityElement[] = [];
  for (const el of elements) {
    result.push(el);
    if (el.children && el.children.length > 0) {
      result.push(...flattenElements(el.children));
    }
  }
  return result;
}

/**
 * Tap an element by its accessibility label using IDB
 * This simplifies the workflow: no need to manually find coordinates
 */
export async function iosTapElement(options: {
  label?: string;
  labelContains?: string;
  index?: number;
  duration?: number;
  udid?: string;
}): Promise<iOSResult> {
  try {
    const { label, labelContains, index = 0, duration, udid } = options;

    if (!label && !labelContains) {
      return {
        success: false,
        error:
          "Either 'label' (exact match) or 'labelContains' (partial match) is required",
      };
    }

    // Get all accessibility elements
    const describeResult = await iosDescribeAll(udid);
    if (!describeResult.success || !describeResult.elements) {
      return {
        success: false,
        error: describeResult.error || "Failed to get accessibility elements",
      };
    }

    // Flatten the tree and find matching elements
    const allElements = flattenElements(describeResult.elements);
    const matches = allElements.filter((el) => {
      if (!el.AXLabel) return false;
      if (label) return el.AXLabel === label;
      if (labelContains)
        return el.AXLabel.toLowerCase().includes(labelContains.toLowerCase());
      return false;
    });

    if (matches.length === 0) {
      const searchTerm = label
        ? `label="${label}"`
        : `labelContains="${labelContains}"`;
      return {
        success: false,
        error: `No element found with ${searchTerm}`,
      };
    }

    // Select element by index (default 0 = first match)
    if (index >= matches.length) {
      return {
        success: false,
        error: `Index ${index} out of range. Found ${matches.length} matching element(s).`,
      };
    }

    const element = matches[index];

    // Check if element has frame coordinates
    if (!element.frame) {
      return {
        success: false,
        error: `Element "${element.AXLabel}" has no frame coordinates`,
      };
    }

    // Calculate center
    const centerX = Math.round(element.frame.x + element.frame.width / 2);
    const centerY = Math.round(element.frame.y + element.frame.height / 2);

    // Tap at center
    const tapResult = await iosTap(centerX, centerY, { duration, udid });

    if (tapResult.success) {
      return {
        success: true,
        result: `Tapped "${element.AXLabel}" at (${centerX}, ${centerY})`,
      };
    }

    return tapResult;
  } catch (error) {
    return {
      success: false,
      error: `Failed to tap element: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// ============================================================================
// Element Finding Functions (for efficient UI automation without screenshots)
// ============================================================================

/**
 * UI Element from iOS accessibility tree (simplified for find_element)
 */
export interface IOSUIElement {
  label: string;
  value: string;
  type: string;
  identifier: string;
  frame: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  center: { x: number; y: number };
  enabled: boolean;
  traits: string[];
}

/**
 * Result of iOS element find operations
 */
export interface IOSFindElementResult {
  success: boolean;
  found: boolean;
  element?: IOSUIElement;
  allMatches?: IOSUIElement[];
  matchCount?: number;
  error?: string;
}

/**
 * Result of iOS wait for element operations
 */
export interface IOSWaitForElementResult extends IOSFindElementResult {
  elapsedMs?: number;
  timedOut?: boolean;
}

/**
 * Options for finding iOS elements
 */
export interface IOSFindElementOptions {
  label?: string;
  labelContains?: string;
  value?: string;
  valueContains?: string;
  type?: string;
  identifier?: string;
  identifierContains?: string;
  index?: number;
}

/**
 * Parse IDB accessibility output into simplified element array
 */
function parseIdbAccessibilityForFindElement(output: string): IOSUIElement[] {
  const elements: IOSUIElement[] = [];

  try {
    const data = JSON.parse(output);

    const extractElements = (node: Record<string, unknown>): void => {
      const frame = node.frame as
        | { x: number; y: number; width: number; height: number }
        | undefined;

      if (frame) {
        const element: IOSUIElement = {
          label: (node.AXLabel as string) || (node.label as string) || "",
          value: (node.AXValue as string) || (node.value as string) || "",
          type: (node.type as string) || (node.AXType as string) || "",
          identifier:
            (node.AXIdentifier as string) ||
            (node.identifier as string) ||
            (node.AXUniqueId as string) ||
            "",
          frame: {
            x: frame.x || 0,
            y: frame.y || 0,
            width: frame.width || 0,
            height: frame.height || 0,
          },
          center: {
            x: Math.round((frame.x || 0) + (frame.width || 0) / 2),
            y: Math.round((frame.y || 0) + (frame.height || 0) / 2),
          },
          enabled: (node.enabled as boolean) !== false,
          traits: (node.traits as string[]) || [],
        };

        if (
          element.label ||
          element.value ||
          element.type ||
          element.identifier
        ) {
          elements.push(element);
        }
      }

      const children = node.children as Record<string, unknown>[] | undefined;
      if (children && Array.isArray(children)) {
        for (const child of children) {
          extractElements(child);
        }
      }
    };

    if (Array.isArray(data)) {
      for (const item of data) {
        extractElements(item as Record<string, unknown>);
      }
    } else {
      extractElements(data as Record<string, unknown>);
    }
  } catch {
    // If JSON parsing fails, return empty array
  }

  return elements;
}

/**
 * Check if an element's center is within the screen viewport.
 * Filters out off-screen elements in scroll views, horizontal pagers, etc.
 */
function isIOSElementInViewport(
  element: IOSUIElement,
  screenWidth: number,
  screenHeight: number,
): boolean {
  const { center } = element;
  return (
    center.x >= 0 &&
    center.x <= screenWidth &&
    center.y >= 0 &&
    center.y <= screenHeight
  );
}

/**
 * Extract screen dimensions from the parsed UI tree.
 * The root Application element's frame represents the screen size.
 */
function extractIOSScreenSize(
  rawOutput: string,
): { width: number; height: number } | null {
  try {
    const data = JSON.parse(rawOutput);
    const root = Array.isArray(data) ? data[0] : data;
    const frame = root?.frame as
      | { width?: number; height?: number }
      | undefined;
    if (frame?.width && frame?.height) {
      return { width: frame.width, height: frame.height };
    }
  } catch {
    // Fall through
  }
  return null;
}

/**
 * Match iOS element against find options
 */
function matchesIOSFindElement(
  element: IOSUIElement,
  options: IOSFindElementOptions,
): boolean {
  if (options.label !== undefined) {
    if (element.label !== options.label) return false;
  }
  if (options.labelContains !== undefined) {
    if (
      !element.label.toLowerCase().includes(options.labelContains.toLowerCase())
    )
      return false;
  }
  if (options.value !== undefined) {
    if (element.value !== options.value) return false;
  }
  if (options.valueContains !== undefined) {
    if (
      !element.value.toLowerCase().includes(options.valueContains.toLowerCase())
    )
      return false;
  }
  if (options.type !== undefined) {
    if (!element.type.toLowerCase().includes(options.type.toLowerCase()))
      return false;
  }
  if (options.identifier !== undefined) {
    if (element.identifier !== options.identifier) return false;
  }
  if (options.identifierContains !== undefined) {
    if (
      !element.identifier
        .toLowerCase()
        .includes(options.identifierContains.toLowerCase())
    )
      return false;
  }
  return true;
}

/**
 * Get UI accessibility tree from iOS simulator using IDB (for find_element)
 */
export async function iosGetUITree(udid?: string): Promise<{
  success: boolean;
  elements?: IOSUIElement[];
  rawOutput?: string;
  error?: string;
}> {
  try {
    const preflight = await ensureUiDriverReady(udid);
    if (!preflight.ready) return preflight.error;
    const { driver, targetUdid } = preflight;

    let stdout: string;
    if (driver === "axe") {
      const result = await runAxe("describe-ui", "--udid", targetUdid);
      stdout = result.stdout;
    } else {
      const result = await runIdb("ui", "describe-all", "--udid", targetUdid);
      stdout = result.stdout;
    }

    const elements = parseIdbAccessibilityForFindElement(stdout);

    return {
      success: true,
      elements,
      rawOutput: stdout,
    };
  } catch (error) {
    return {
      success: false,
      error: `Failed to get UI tree: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Bug 3 (2026-05-16): RN rolls up child Text labels into a parent View's
 * accessibilityLabel when the parent is marked `accessible`. Result: a screen-root
 * View whose label is a 200+ char concatenation of every visible text. `labelContains`
 * matches it, frame is the whole screen, centroid happens to land on whatever button
 * sits near the middle — and the tap silently lands on the wrong target.
 *
 * Heuristic filter: an element is an aggregator wrapper when EITHER
 *   (a) its label is much longer than the query AND contains concatenation hints
 *       (newlines, commas, semicolons — RN rollup typically joins with `, ` or `\n`)
 *   (b) its frame covers >50% of the viewport (a real button never does this)
 *
 * Both heuristics together catch the AppA LoginScreen wrapper case the doc cites.
 */
function isAggregatorWrapper(
  element: IOSUIElement,
  query: string,
  screenSize: { width: number; height: number } | null,
): boolean {
  const labelLen = element.label?.length ?? 0;
  const queryLen = query.length;
  const isLongConcatenatedLabel =
    queryLen > 0 &&
    labelLen > queryLen * 5 &&
    labelLen > 60 &&
    /[,;\n]/.test(element.label ?? "");

  let isFullScreenFrame = false;
  if (screenSize && element.frame) {
    const elArea = (element.frame.width ?? 0) * (element.frame.height ?? 0);
    const screenArea = screenSize.width * screenSize.height;
    if (screenArea > 0) {
      isFullScreenFrame = elArea > screenArea * 0.5;
    }
  }

  return isLongConcatenatedLabel || isFullScreenFrame;
}

/** A pre-fetched accessibility tree, as returned by iosGetUITree. */
export type IOSUITree = Awaited<ReturnType<typeof iosGetUITree>>;

/**
 * Find element(s) in the iOS UI tree matching the given criteria.
 *
 * `tree` lets a caller reuse an accessibility dump it already has. Each fetch
 * shells out to `axe describe-ui` (~210ms measured 2026-08-01) and the tap
 * strategy runs two or three passes with different predicates, so re-fetching
 * per pass was costing 400-600ms per accessibility tap for a tree that cannot
 * change between passes.
 */
export async function iosFindElement(
  options: IOSFindElementOptions,
  udid?: string,
  tree?: IOSUITree,
): Promise<IOSFindElementResult> {
  try {
    if (
      !options.label &&
      !options.labelContains &&
      !options.value &&
      !options.valueContains &&
      !options.type &&
      !options.identifier &&
      !options.identifierContains
    ) {
      return {
        success: false,
        found: false,
        error:
          "At least one search criteria (label, labelContains, value, valueContains, identifier, identifierContains, or type) must be provided",
      };
    }

    const treeResult = tree ?? (await iosGetUITree(udid));
    if (!treeResult.success || !treeResult.elements) {
      return {
        success: false,
        found: false,
        error: treeResult.error,
      };
    }

    // Filter to viewport-visible elements first, then match criteria.
    // This prevents selecting off-screen duplicates in scroll views / pagers.
    const screenSize = treeResult.rawOutput
      ? extractIOSScreenSize(treeResult.rawOutput)
      : null;
    const visibleElements = screenSize
      ? treeResult.elements.filter((el) =>
          isIOSElementInViewport(el, screenSize.width, screenSize.height),
        )
      : treeResult.elements;

    let matches = visibleElements.filter((el) =>
      matchesIOSFindElement(el, options),
    );

    // If no visible matches, fall back to all elements (element may be partially visible
    // or the screen size extraction failed)
    if (matches.length === 0) {
      matches = treeResult.elements.filter((el) =>
        matchesIOSFindElement(el, options),
      );
    }

    // Bug 3 (2026-05-16): when matching by partial string (labelContains / identifierContains),
    // drop aggregator-wrapper elements that match only because their label rolls up every
    // visible child's text. Without this filter, tapping such a wrapper's centroid
    // silently lands on the wrong on-screen element.
    //
    // When ALL matches are aggregator wrappers (the common case — RN often rolls labels
    // up to a single accessible wrapper, leaving no individual element with a matching
    // label), refuse with a clear error pointing the agent at component= or coordinates.
    // This is safer than silently tapping the wrapper centroid (which lands wherever the
    // wrapper's geometric center happens to be — usually NOT on the requested button).
    if (options.labelContains !== undefined && matches.length > 0) {
      const filtered = matches.filter(
        (el) => !isAggregatorWrapper(el, options.labelContains!, screenSize),
      );
      if (filtered.length > 0) {
        matches = filtered;
      } else {
        return {
          success: true,
          found: false,
          matchCount: 0,
          error:
            `Only matches for labelContains="${options.labelContains}" were aggregator wrappers ` +
            `(RN accessibilityLabel rollup of a parent View covering the whole screen). ` +
            `Tapping the wrapper would land on the wrong element. ` +
            `Try component="ComponentName" instead, or pass coordinates (x, y) from a screenshot.`,
        };
      }
    }
    if (options.identifierContains !== undefined && matches.length > 0) {
      const filtered = matches.filter(
        (el) => !isAggregatorWrapper(el, options.identifierContains!, screenSize),
      );
      if (filtered.length > 0) {
        matches = filtered;
      } else {
        return {
          success: true,
          found: false,
          matchCount: 0,
          error:
            `Only matches for identifierContains="${options.identifierContains}" were aggregator wrappers. ` +
            `Try component="ComponentName" or pass coordinates (x, y) from a screenshot.`,
        };
      }
    }

    if (matches.length === 0) {
      return {
        success: true,
        found: false,
        matchCount: 0,
      };
    }

    const index = options.index ?? 0;
    const selectedElement = matches[index];

    if (!selectedElement) {
      return {
        success: true,
        found: false,
        matchCount: matches.length,
        error: `Index ${index} out of bounds. Found ${matches.length} matching element(s).`,
      };
    }

    return {
      success: true,
      found: true,
      element: selectedElement,
      allMatches: matches,
      matchCount: matches.length,
    };
  } catch (error) {
    return {
      success: false,
      found: false,
      error: `Failed to find element: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// DPR cache: UDID → device pixel ratio. Kept for the session on a one-screen
// simulator; on a multi-screen one (iPhone Duo) forgetScreenGeometry drops it
// when the lit screen changes.
const dprCache = new Map<string, number>();
/**
 * Screen size in device pixels, recorded on the same cold pass that resolves the DPR.
 * The layout tools need it to predict the delivery downscale, and re-deriving it later
 * would mean a second screenshot for a number this call already had in hand.
 */
const pixelSizeCache = new Map<string, { width: number; height: number }>();

/**
 * Pure calculation: DPR = screenshotPixelWidth / screenPointWidth.
 * Exported for unit testing.
 */
export function calculateDPR(
  screenshotPixelWidth: number,
  screenPointWidth: number,
): number {
  return Math.round(screenshotPixelWidth / screenPointWidth);
}

/**
 * Query the actual device pixel ratio for an iOS simulator.
 * Uses screenshot pixel width vs accessibility root frame width.
 * Result is cached per UDID until the lit screen changes (only a multi-screen
 * simulator's does; see syncScreenGeometry).
 */
export async function getDevicePixelRatio(
  udid?: string,
  pixelDims?: { width: number; height: number },
): Promise<number> {
  const cacheKey = udid || "__default__";
  if (isKnownMultiScreen(udid)) await syncScreenGeometry(udid);
  const cached = dprCache.get(cacheKey);
  if (cached) return cached;

  const resolvedUdid = udid || (await getActiveOrBootedSimulatorUdid());
  if (!resolvedUdid) {
    throw new EnvironmentError(await buildNoSimulatorError(), "no_ios_simulator");
  }

  let pixelWidth: number;
  let pixelHeight: number;

  if (pixelDims && pixelDims.width > 0 && pixelDims.height > 0) {
    // The caller already captured a frame this turn (tap always does) — reuse
    // its dimensions instead of shelling out for a screenshot of our own, which
    // measured ~230ms of the ~470ms first-call cost.
    pixelWidth = pixelDims.width;
    pixelHeight = pixelDims.height;
  } else {
    // Take screenshot to get pixel dimensions
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const screenshotPath = path.join(
      os.tmpdir(),
      `ios-dpr-screenshot-${timestamp}.png`,
    );
    await captureSimulatorScreen(resolvedUdid, screenshotPath);
    const metadata = await sharp(screenshotPath).metadata();
    pixelWidth = metadata.width!;
    pixelHeight = metadata.height!;
  }

  if (pixelWidth > 0 && pixelHeight > 0) {
    pixelSizeCache.set(cacheKey, { width: pixelWidth, height: pixelHeight });
  }

  // Try accessibility tree for exact DPR, fall back to inference
  const driver = getIosDriver();
  const driverOk =
    driver === "axe" ? await isAxeAvailable() : await isIdbAvailable();
  if (driverOk) {
    try {
      let stdout: string;
      if (driver === "axe") {
        const result = await runAxe("describe-ui", "--udid", resolvedUdid);
        stdout = result.stdout;
      } else {
        await ensureIdbConnected(resolvedUdid);
        const result = await runIdb(
          "ui",
          "describe-all",
          "--udid",
          resolvedUdid,
          "--json",
          "--nested",
        );
        stdout = result.stdout;
      }
      const screenSize = extractIOSScreenSize(stdout);
      if (screenSize) {
        // Long sides: in landscape the frame is 874 wide while simctl's
        // capture stays portrait (1206), and 1206/874 rounded to a 1x scale
        // that was then cached for the whole session.
        const dpr = calculateDPR(
          Math.max(pixelWidth, pixelHeight),
          Math.max(screenSize.width, screenSize.height),
        );
        dprCache.set(cacheKey, dpr);
        return dpr;
      }
    } catch {
      // driver failed — fall through to inference
    }
  }

  // Fallback: infer DPR from screenshot pixel dimensions
  const { inferIOSDevicePixelRatio } = await import("./ocr.js");
  const dpr = inferIOSDevicePixelRatio(pixelWidth, pixelHeight);
  dprCache.set(cacheKey, dpr);
  return dpr;
}

/**
 * Screen size in device pixels, or null when no simulator could be measured.
 * Piggybacks on the DPR probe's cache, so this is free once either has run.
 */
export async function getIOSScreenPixelSize(
  udid?: string,
  pixelDims?: { width: number; height: number },
): Promise<{ width: number; height: number } | null> {
  const cacheKey = udid || "__default__";
  if (isKnownMultiScreen(udid)) await syncScreenGeometry(udid);
  const cached = pixelSizeCache.get(cacheKey);
  if (cached) return cached;
  // Resolving the DPR is what populates the size cache; its own failure modes
  // (no simulator, no UI driver) are not this caller's problem — it degrades to null.
  await getDevicePixelRatio(udid, pixelDims).catch(() => undefined);
  return pixelSizeCache.get(cacheKey) ?? null;
}

/** Clear DPR cache (for testing or when devices change) */
export function clearDPRCache(): void {
  dprCache.clear();
  pixelSizeCache.clear();
}

/**
 * Wait for element to appear on iOS screen with polling
 */
export async function iosWaitForElement(
  options: IOSFindElementOptions & {
    timeoutMs?: number;
    pollIntervalMs?: number;
  },
  udid?: string,
): Promise<IOSWaitForElementResult> {
  const timeoutMs = options.timeoutMs ?? 10000;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const startTime = Date.now();

  if (
    !options.label &&
    !options.labelContains &&
    !options.value &&
    !options.valueContains &&
    !options.type
  ) {
    return {
      success: false,
      found: false,
      timedOut: false,
      error:
        "At least one search criteria (label, labelContains, value, valueContains, or type) must be provided",
    };
  }

  while (Date.now() - startTime < timeoutMs) {
    const result = await iosFindElement(options, udid);

    if (result.found && result.element) {
      return {
        ...result,
        elapsedMs: Date.now() - startTime,
        timedOut: false,
      };
    }

    if (!result.success) {
      return {
        ...result,
        elapsedMs: Date.now() - startTime,
        timedOut: false,
      };
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  return {
    success: true,
    found: false,
    elapsedMs: Date.now() - startTime,
    timedOut: true,
    error: `Timed out after ${timeoutMs}ms waiting for element`,
  };
}
