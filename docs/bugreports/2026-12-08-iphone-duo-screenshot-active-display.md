# iPhone Duo simulator: black screenshots, and taps off the screen after a fold

**Date:** 2026-12-08
**Environment:** macOS 27.2.1, Xcode 27.1 (Device Hub), `xcode-select` on Xcode 26.6, iOS 27.1 "iPhone Duo" simulator, AXe 2.2.0, execbro 2.29.0.

## Symptoms

1. **Duo open (inner screen lit):** every `screenshot` is black, and `tap` and `swipe` always report `verification.meaningful: false`, although the action worked (the `outcome` text diff shows the screen changed).
2. **Folded later in the same session:**
   - `tap(x: 168, y: 1799)` is sent to AXe as (85, 915) pt, outside the 466×678 pt outer screen, and AXe refuses it ("The input was refused. No input was sent.");
   - a direction `swipe` starts at the bottom edge and scrolls nothing.
3. **Unrelated to the Duo:** once in a session, `list_devices` said "iOS unavailable" until the server was restarted, although `xcrun simctl help` answered in 1.8 s when tried later.

## Cause

1. **simctl captures the wrong screen.** The Duo has two integrated screens: `xcrun devicectl device info displays` lists display 1 "LCD" (outer, `primary: true`) and display 3 "LCD-1" (inner). `simctl io <udid> screenshot` without `--display` captures the primary screen, which is off while the device is open.
2. **The DPR is wrong, and never reset.**
   - `getDevicePixelRatio` derived the DPR from that black outer frame: 2034 / 951 rounds to 2 instead of 3.
   - It cached the DPR and the pixel size for the session, and nothing reset them when the lit screen changed.
   - While the Duo stayed open the wrong factor was applied both ways, so taps still landed. After the fold the element list came from the right frame (3x) and the tap conversion from the cached 2x.
3. **`isSimctlAvailable()` cached a failed probe** for the life of the process.

## Fix (`src/core/ios.ts`)

**Which screen to capture.** Every simulator capture (`iosScreenshot`, `getDevicePixelRatio`) goes through `captureSimulatorScreen`, which asks `devicectl device info displays` which integrated screen is lit and passes `--display=<id>` when that is not the primary one. devicectl from both Xcode 26.6 and 27.1 answers this for a simulator.

**When devicectl is asked:**
- A capture waits for the answer at most 1 s. A slower answer lands in the cache in the background and applies from the next capture.
- A one-screen simulator is never asked again.
- A multi-screen one is asked again at most every 3 s, because a fold switches screens.

**When devicectl fails or is unclear:**
- A device never seen with two screens is taken as one screen for the session, so a devicectl that hangs or lacks `info displays` costs one probe.
- A known multi-screen device keeps its last known screens and is asked again after 3 s.
- When no screen is marked active (assumed: locked, or caught mid-fold; not seen on a device), the last lit screen is kept.

**Cached geometry follows the lit screen.** When the lit screen changes, the cached DPR, pixel size, root frame and orientation for that device are dropped. This is checked before every capture, and also by the readers that use those caches without capturing (`getDevicePixelRatio`, `getIOSScreenPixelSize`, the root-frame probe behind `get_screen_state`, `get_screen_layout`, `inspect_at_point`, `measure`, and a `tap` or `swipe` with screenshot and verify off). For one-screen simulators those readers do nothing new. `iosScreenshot` settles the screen before it reads the rotation, so the first frame after a fold is not turned by the old screen's root frame.

**`isSimctlAvailable()`** keeps a success for the process, but a failure only for 30 s.

**Cost:** the first capture of each device waits for devicectl, about 0.2 s warm and capped at 1 s (a cold first call took 2.4 s on this Mac, so it then finishes in the background). A multi-screen device adds one devicectl call at most every 3 s.

## Verification

- **Unit tests:** `src/__tests__/unit/iosMultiDisplay.test.ts`, 14 tests: parsing, open and closed captures, a one-screen device asked once, a failing devicectl never asked again, a hanging devicectl that does not hold the capture, a failed call or no active screen on an open Duo, a fold seen by a capture, by a reader that does not capture, and by the rotation of the first frame. With the matching line of the fix removed, the fold, failed-call, no-active-screen and reader tests each fail.
- **Full suite (first commit):** 2921 passed, 6 failed in 5 suites (`executeDeferredHandle`, `noAppAttached`, `captureOrientationCache`, `blankFrame`, `iosScreenshotCapture`). Those 5 pass when run alone, 18/18. In the full run each took 55 to 207 s, so they look like load timeouts.
- **On the Duo, with the built branch** (`iosScreenshot` + `getDevicePixelRatio`): folded 1398×2034 at DPR 3; open 2853×2007 at DPR 3, and the picture is the app.
- **Before the fix,** with the published 2.29.0 on the open Duo: black frames (2034×1398 raw), and the DPR behaved as 2.
- **Not tested live:** a fold inside one running server, and what devicectl prints while the Duo is locked or mid-fold. Only the unit tests cover them.

## Not changed

- **Touch input.** AXe 2.x drives the Duo on whichever screen is lit. With AXe 1.8.0 no touch landed on the Duo at all, while AXe still printed "completed successfully", so AXe 2.x is required there.
- **Rotation on a real Duo.** On the open Duo `getUiRotation` reads AXe's root frame as 669×951 (portrait) and applies no rotation. simctl already returns display 3 in landscape (2853×2007), so the result is right, but by coincidence rather than by design.
