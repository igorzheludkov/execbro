# iPhone Duo simulator: black screenshots, and taps off the screen after a fold

**Date:** 2026-12-08
**Environment:** macOS 27.2.1, Xcode 27.1 (Device Hub), `xcode-select` on Xcode 26.6,
iOS 27.1 "iPhone Duo" simulator, AXe 2.2.0, execbro 2.29.0.

## Symptoms

1. **Duo open (inner screen lit):**
   - every `screenshot` is black;
   - `tap` and `swipe` always report `verification.meaningful: false`, although the
     action worked (the `outcome` text diff shows the screen changed).
2. **Folded later in the same session:**
   - `tap(x: 168, y: 1799)` is sent to AXe as (85, 915) pt, outside the 466×678 pt
     outer screen, and AXe refuses it ("The input was refused. No input was sent.");
   - a direction `swipe` starts at the bottom edge and scrolls nothing.
3. **Unrelated to the Duo:** once in a session, `list_devices` said "iOS unavailable"
   until the server was restarted, although `xcrun simctl help` answered in 1.8 s
   when tried later.

## Cause

1. **simctl captures the wrong screen.**
   - The Duo has two integrated screens. `xcrun devicectl device info displays` lists
     display 1 "LCD" (outer, `primary: true`) and display 3 "LCD-1" (inner).
   - `simctl io <udid> screenshot` without `--display` captures the primary screen,
     and that screen is off while the device is open.
2. **The DPR is wrong, and never reset.**
   - `getDevicePixelRatio` derived the DPR from that black outer frame: 2034 / 951
     rounds to 2 instead of 3.
   - It cached the DPR and the pixel size for the session, and nothing reset them
     when the lit screen changed.
   - While the Duo stayed open the wrong factor was applied both ways, so taps still
     landed. After the fold the element list came from the right frame (3x) and the
     tap conversion from the cached 2x.
3. **`isSimctlAvailable()` cached a failed probe** for the life of the process.

## Fix (`src/core/ios.ts`)

- **`captureSimulatorScreen(udid, path)`**, used by `iosScreenshot` and
  `getDevicePixelRatio`:
  - It asks `devicectl device info displays` once per device, alongside that
    device's first capture.
  - **One integrated screen:** never asked again.
  - **Several screens:** asked again at most every 3 s, because a fold switches
    screens. When the lit screen is not the primary one, the capture passes
    `--display=<id>`.
  - **Failed probe:** the capture keeps simctl's default, and devicectl is asked
    again after 60 s.
  - devicectl from both Xcode 26.6 and 27.1 answers this for a simulator.
- **A change of capture display resets the cached DPR, pixel size, root frame and
  orientation** for that device.
- **`isSimctlAvailable()` keeps a success for the process**, but a failure only for
  30 s.

**Cost:**
- One devicectl call per device per server process, run in parallel with the first
  capture: ~0.2 s warm, ~2.4 s the first time on this Mac.
- An open Duo also captures its first frame twice.
- Later Duo captures took ~0.6 s.

## Verification

- **Unit tests:** `src/__tests__/unit/iosMultiDisplay.test.ts`, 9 tests. The fold
  test fails when the cache reset is removed.
- **Full suite:** 2921 passed, 6 failed in 5 suites. Those 5 (`executeDeferredHandle`,
  `noAppAttached`, `captureOrientationCache`, `blankFrame`, `iosScreenshotCapture`)
  pass when run alone, 18/18. In the full run each took 55–207 s, so they look like
  load timeouts.
- **On the Duo, with the built branch** (`iosScreenshot` + `getDevicePixelRatio`):
  - folded: 1398×2034, DPR 3;
  - open: 2853×2007, DPR 3, and the picture is the app.
- **Before the fix**, with the published 2.29.0 on the open Duo: black frames
  (2034×1398 raw), and the DPR behaved as 2.
- **Not tested live:** a fold inside one running server. Only the unit test covers it.

## Not changed

- **Touch input.** AXe 2.x drives the Duo on whichever screen is lit. With AXe
  1.8.0 no touch landed on the Duo at all, while AXe still printed
  "completed successfully", so AXe 2.x is required there.
- **Rotation.** On the open Duo, `getUiRotation` reads AXe's root frame as 669×951
  (portrait) and applies no rotation. simctl already returns display 3 in landscape
  (2853×2007), so the result is right, but by coincidence rather than by design.
