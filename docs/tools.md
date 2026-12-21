# Available Tools

Reference for the MCP tools provided by React Native AI DevTools. For the exact tool list your installed version exposes, ask the agent — the server advertises them on connection.

## Usage Guide

| Tool              | Description                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_usage_guide` | Get recommended workflows for all tools. Call without params for overview, with a topic (`setup`, `inspect`, `layout`, `interact`, `logs`, `network`, `state`, `bundle`) for the full guide |

The server also sends instructions on connection, so MCP clients automatically learn about `get_usage_guide`.

## Connection & Logs

| Tool                    | Description                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `scan_metro`            | Scan for Metro servers and auto-connect. **Called automatically by the agent** at session start — no need to invoke manually |
| `list_devices`          | Simulators, emulators and physical devices in one call; USB iPhones in their own section |
| `connect_metro`         | Connect to a specific Metro port. **Usually called automatically** — use manually only when you need a non-standard port     |
| `disconnect_metro`      | Disconnect from all Metro servers. Frees the CDP slot for the built-in RN debugger. Reconnect with `scan_metro`              |
| `get_apps`              | List connected apps. Run `scan_metro` first if none connected                                                                |
| `get_connection_status` | Get detailed connection health, uptime, and recent disconnects                                                               |
| `electron_launch_app`   | Start an Electron project from its source folder with the CDP port open and connect its windows as chromium targets. Source folders only (a `.app` / `.asar` is refused); follows the port if the app pins its own |
| `ensure_connection`     | Verify/establish connection with health checks; `waitMs` waits for a just-launched app to attach (after a launch tool, for that device even when other apps are connected) |
| `get_logs`              | Retrieve console logs (filtering, truncation, summary)                                                                       |
| `search_logs`           | Search logs for specific text (truncation)                                                                                   |
| `clear_logs`            | Clear the log buffer                                                                                                         |
| `get_log_details`       | Full payload of one log event: complete backtrace, stack trace or oversized message. Ids come from `get_logs` |
| `get_timeline`          | Your own actions, route changes, network requests, console logs, app restarts and Fast Refresh edits in one time-ordered list. Defaults to the window since your last action, so `tap(...)` then `get_timeline()` shows what the tap caused. `since` / `until` take `"-5m"` or epoch ms; `sources` narrows it |

## Network Tracking

| Tool                   | Description                                                   |
| ---------------------- | ------------------------------------------------------------- |
| `get_network_requests` | Retrieve network requests (filtering, summary)                |
| `search_network`       | Search requests by URL pattern                                |
| `get_request_details`  | One request's headers, body, timing. Body comes back as its shape; `query="dotted.path"` returns a field in full and renders only that side, `include` overrides. Credentials render as `[secret:<handle>]` — no argument lifts that, `verbose` included |
| `clear_network`        | Clear the network request buffer                              |
| `network_mock`         | Replace or tamper with responses (add / list / remove / clear); `operation` targets one GraphQL operation |
| `network_condition`    | Simulate offline / slow / normal network                      |
| `network_replay`       | Re-issue a captured request, with optional overrides          |
| `http_request`         | Issue a request from the host rather than through the app, carrying a vaulted credential by `auth: { secret }`. Placement defaults to `Authorization: Bearer`; `header` sends a key header (`X-API-Key`) and `scheme` another scheme (`Basic`, or `""` for a bare value). No app TLS trust, proxy or cookie jar, and mock rules do not intercept it — so a difference against `app_request` separates a server bug from a client one. Cookie-authenticated sessions cannot be sent from here: use `app_request` |
| `list_secrets`         | The credentials captured this session, by handle, with origin, age and JWT expiry. Values are never shown. Memory-only |
| `vault_capture`        | Read a credential out of the running app into the vault without returning it — for a cold session, a background-refreshed token, or one held in a keychain |

## App Inspection & Execution

| Tool                 | Description                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `execute_in_app`     | Run a JS expression in the app. `state`/`store`, `apollo`/`cache()`/`deref()`, `router`, `summary()` and `require()` are pre-resolved in scope; oversized results are bounded structurally. `timeoutMs` sizes the promise poll ladder; a promise that outlives it returns a handle to collect with `collect`/`waitMs`. A fetch here carries no app auth; when one is refused (401/403) the reply points at `app_request` and the captured call |
| `app_request`        | Issue an HTTP request from inside the app as the logged-in user. `auth="auto"` resolves the bearer token in-app, so no credential enters the transcript |
| `list_debug_globals` | Discover available debug objects (Apollo, Redux, Expo Router, etc.)                         |
| `run_app_command` | Run a command a native Android app registered with execbro-sdk-android; with no name, list them |
| `inspect_global`     | Inspect a global object to see its properties and callable methods                          |
| `redux_get_state`    | Read the Redux store, whole or at a path |
| `redux_dispatch`     | Dispatch one action, or an array of actions in order against the same store in one round trip; `returnPath` reads the result once at the end |
| `reload_app`         | Reload the app (auto-connects if needed, and reconnects afterwards - the reply says so when the fresh runtime is still booting). Use sparingly - Fast Refresh handles most changes |

> **Tip:** Install the [SDK](https://www.npmjs.com/package/execbro-sdk) — optional, but recommended: full network capture from app startup (including request/response bodies), enhanced log collection, and direct agent control over navigation, state stores, and any custom reference you pass in.

## Layout & Component Inspection

| Tool                       | Description                                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `get_screen_state`         | Screenshot-free orientation snapshot — active route + navigation stack, overlays, and every on-screen pressable, text, and image with a tap-ready `(x, y)`. Switches and checkboxes carry their value as `[switch:ON]`/`[switch:OFF]`. Use `pressablesOnly=true` for just the tappable list. Lists only what is visible (clipped by scroll containers), masks `secureTextEntry` values, and prints the count of targets pruned as hidden past 5 (`showPruned=true` names them) |
| `get_screen_layout`        | Screen map of visible components with positions, sizes, and text content. Use `extended=true` for layout styles |
| `get_component_tree`       | React fiber tree. Compact names-only by default; pass `structureOnly=false` for the full detailed tree          |
| `find_components`          | Find components by name pattern. Use `includeLayout=true` for styles                                            |
| `inspect_component`        | Inspect a component's props, state (hooks), and children                                                        |
| `inspect_at_point`         | Per-ancestor frames + props + style + `source: {file, line, column}` at (x, y) — pure JS, no overlay flicker    |
| `measure`                  | On-screen `{x, y, width, height}` of a named component instance, in the same screen space as screenshots, the layout tools and `tap`; says when it sits behind the keyboard |
| `get_images`               | Access shared image buffer (screenshots, tap verification frames)                                               |

All of these tools — plus the screenshot summaries and `tap` — speak one screen-space coordinate system. A coordinate from any of them can be passed to any other unchanged, with no conversion.

On a screen presented as a modal sheet (`presentation:'modal'`), UIKit insets it from the top of the window and React Native's own measurements do not include that inset. Every one of these tools corrects for it, derived from the sheet's measured height rather than assumed, so they keep agreeing with each other and with a screenshot; `get_screen_state` names the correction when it applies.

See [Layout & Component Inspection guide](layout-inspection.md) for detailed workflows.

## Bundle Tools

| Tool                  | Description                                |
| --------------------- | ------------------------------------------ |
| `get_bundle_status`   | Get Metro bundler status and build state   |
| `get_bundle_errors`   | Get compilation errors with file locations. `clear=true` also resets the buffer |
| `get_refresh_status`  | Did the running JS runtime accept a Fast Refresh update since `since`? Answers "did my edit land" without polling logs or screenshots |
| `logbox`              | React Native's LogBox overlay (dev only): `dismiss` clears it and returns its content, `push` shows a message, `ignore` adds patterns, `detect` reads it |

## UI Interaction (Cross-Platform)

| Tool                          | Description                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `navigate`   | Navigate the router directly and verify the route actually changed. Expo Router takes paths, React Navigation takes route names; unknown names are rejected before dispatch with nearest-match suggestions, and the error lists the registered routes. A screen inside a navigator that has not mounted yet is reached through its parent route automatically, and the response names that parent. `routeTable=true` with no destination just lists the route names. An app written as a plain `<NavigationContainer>` with no `ref` prop is reached through a mounted screen's own navigation object instead; that path has no `getRootState`, so the route table is empty and destination validation is skipped, and the note says so |
| `tap`                         | **Unified tap** — auto-detects platform, tries fiber tree → accessibility → OCR → coordinates. Accepts text, testID, component name, or coordinates from any layout tool or screenshot summary. Returns an `outcome` block saying what happened in the app during the tap: route before and after, text that changed on screen (`"Taps: 0" → "Taps: 1"`), requests made meanwhile with their status (it waits up to 3s for requests the tap started), new console errors and warnings. Returns a post-tap screenshot by default and verifies visual change via before/after diff, with `verification.regions` locating where the screen changed (screenshot pixels — feed a centre straight into `inspect_at_point`). Use `native=true` for coordinate taps without React Native connection (system dialogs, non-RN apps). Use `duration` (ms) to long press — held touch for context menus, drag starts and multi-select, reported back with `longPress.handlerFound`. Switches and checkboxes resolve by `testID`/`component` despite having no `onPress`, and the response carries `switch.before/after/changed` read back from the element. Use `device` (substring match) or `udid` (iOS, exact) to pin to a specific device when multiple are connected |
| `input_text`                  | **Unified text entry** — target a field with `testID`/`component`/`textMatch` (focuses itself, no prior tap needed) and it writes through React, reading the result back and comparing exactly. `replace:true` clears the field first instead of appending. Use `native=true` to type into whatever the OS reports as focused with no RN targeting at all — system dialogs, non-RN screens; auto-applied when no fiber tree is reachable even without the flag. The comparison forgives what the field itself did (`autoCapitalize`, autocorrect respacing, a display mask) and names a `maxLength` truncation rather than retrying it; a masked `secureTextEntry` field is reported as delivered but unverifiable, since the accessibility tree only ever exposes bullets. A `testID` that sits on a WRAPPER around the input resolves too, provided exactly one mounted input is under it; a wrapper around several is refused rather than guessed between. `testID`, `component` and `textMatch` combine (every filter given must match), `index` is ignored when the target matches one field, and with no target the focused field wins; inputs on the visible screen are matched before those on screens kept mounted behind it. ASCII in and another script out is named as the simulator's active keyboard layout remapping US keycodes, not as a field problem. `showKeyboard:true` raises the software keyboard afterwards (off by default; on iOS it takes the developer's keyboard focus). `dismissKeyboard:true` blurs the field after a verified write, so the next tap reaches a button the keyboard covered. |
| `wait_for` | Block until text (any of several), a `testID` or a route is on screen, or text/testID is gone with `gone=true`. Polls the screen text every 250 ms (about 130 ms a read, no measuring), so "on screen" means mounted and not on a hidden navigation scene. `route` is the focused screen's name, not an Expo Router path. A match returns the screen text, so acting on the new screen needs no `get_screen_state`. A timeout is a result, not an error: it lists the route, near misses by case or spacing, requests still in flight in the current run and the screen text. React Native only |
| `dismiss_keyboard`            | Blur the focused TextInput, closing the on-screen keyboard. Nothing focused with the keyboard already down is a success, not an error. Nothing focused with the keyboard UP is a real failure: a native field owns it (system dialog, WebView, non-RN screen), so only a platform dismiss will close it. Right after typing, `input_text({ dismissKeyboard: true })` does the same without the extra call |
| `swipe`                       | **Unified swipe** — auto-detects platform (iOS/Android), dispatches to the native driver, and returns the same `outcome` block as `tap` plus `outcome.scroll` (`ScrollView y 0 → 473 of 758`), and a `verification` block. Responses are compact by default; `verbose:true` (on `tap` too) returns the raw pixel statistics, gesture coordinates and driver message. `verification.meaningful` is false when the swipe produced no visual change, and `warning` then names which one it was — end-of-list, non-scrollable surface, wrong axis, missed coordinates, or (with no React Native connection) that the screen could not be inspected at all. Set `burst:true` to surface transient overscroll/bounce feedback. Set `verify:false, screenshot:false` for the fastest path. |
| `pinch`                       | **Real two-finger pinch-to-zoom — ANDROID EMULATOR ONLY (iOS in progress).** Sends two genuine kernel touch contacts through the emulator's multi-touch bridge, so it drives any surface on screen (React Native, native views, WebViews, maps), not just RN. `direction:"out"` zooms in, `"in"` zooms out; `x`/`y` set the focal point in the shared screenshot-pixel space; `scale` is the finger-separation ratio and chains into multiple gestures when too large for one; `angle` picks the finger axis. `span` is the fraction of the screen the gesture occupies — 1 by default for `"out"`, 0.5 for `"in"` (a pinch-in starts with the fingers far apart, so a full span lands them on a top bar or bottom sheet). Lower it further if a gesture still lands on surrounding UI. Returns `verification.meaningful` like `swipe`. Physical Android devices and iOS return an explicit error rather than a partial result |
| `press_key`                   | Press a named key (`Enter`, `Escape`, `Tab`, `Backspace`, arrows, `Home`/`End`, `F1`-`F12`) or one character, optionally with modifiers joined by `+` (`Shift+Tab`, `Meta+K`). `repeat` up to 50; `testID`/`text` focus a target first. Works on chromium, Android (no modifiers, `adb input keyevent` sends none) and the iOS simulator (character keys are key positions, so a non-US active layout types that layout's letter). A physical iPhone on iOS 27+ takes `Enter`, `Backspace`, `Escape`, `Tab`, arrows and printable characters, without modifiers |
| `screenshot`                  | Cross-platform capture: dispatches on the resolved target, running the iOS / Android screenshot path unchanged (a USB-attached iPhone/iPad included), or capturing a chromium page viewport over CDP with the same element summary as `get_screen_state` |
| `handle_dialog`               | Accept or dismiss a JavaScript `alert` / `confirm` / `prompt` / `beforeunload` on a chromium page (`promptText` for a prompt). While one is open the page is paused: `tap`, `press_key`, `swipe` and `execute_in_app` return the dialog, and other page tools refuse until it is answered. Chromium only; an RN `Alert` is native UI, reached with `tap` |

**Examples:**

```
tap with text="Submit"                    # Finds and taps by visible text
tap with testID="login-btn"               # Finds by testID prop
tap with component="HamburgerIcon"        # Finds by React component name
tap with x=300 y=600                      # Taps at coordinates from any layout tool or screenshot
tap with text="Menu" strategy="ocr"       # Forces OCR strategy only
tap with x=300 y=600 native=true          # Taps directly via ADB/simctl (no RN connection needed)
tap with testID="row-3" duration=800      # Long press — holds the touch (RN's onLongPress fires at 500ms)
swipe with startX=200 startY=600 endX=200 endY=200            # Scroll up; reads verification.meaningful
swipe with startX=200 startY=600 endX=200 endY=200 burst=true # Catches overscroll/bounce feedback
wait_for with text=["Welcome","Invalid password"]     # After a tap: waits for either outcome
wait_for with text="Loading" gone=true                # Waits for a spinner to go
```

## Android (ADB)

| Tool                       | Description                                                 |
| -------------------------- | ----------------------------------------------------------- |
| `android_screenshot`       | Legacy Android-only alias of `screenshot`                   |
| `android_launch_app`       | Launch an app by package name                               |
| `android_list_packages`    | List installed packages (with optional filter)              |
| `android_long_press`       | Long press at raw coordinates, for holds with no RN connection (prefer `tap` with `duration`) |
| `android_key_event`        | Send key events (HOME, BACK, ENTER, etc.)                   |

## iOS (Simulator)

| Tool                   | Description                                               |
| ---------------------- | --------------------------------------------------------- |
| `ios_screenshot`       | Legacy iOS-only alias of `screenshot`                     |
| `ios_launch_app`       | Launch an app by bundle ID, on a simulator or a USB iPhone (iOS 17+, through `devicectl`). `ensure_connection({ waitMs })` afterwards waits for that device |
| `ios_open_url`         | Open a URL (deep links or web URLs)                       |
| `ios_terminate_app`    | Terminate a running app, on a simulator or a USB iPhone. An app that had already quit is reported as stopped, not as a failure — simctl gives the same error for an uninstalled bundle id, so the result never claims a termination happened |
| `ios_boot_simulator`   | Boot a simulator by UDID                                  |
| `ios_button`           | Press hardware button: HOME, LOCK, SIRI (requires IDB)    |

### Physical iOS devices

A USB-attached iPhone or iPad is reached by `screenshot` (iOS 15 and later), `ios_launch_app` / `ios_terminate_app` (iOS 17 and later), and on iOS 27 and later by `tap` (by `x`/`y`, or by `testID` / `text` / `component` while the app is connected; long press with `duration`; portrait and landscape), `swipe` (with the scroll offset and the reason a swipe did nothing), `input_text` (real keystrokes, read back from React Native's own text state) and `press_key` (named keys and characters, no modifiers). `get_screen_state`, `get_screen_layout` and `inspect_at_point` read the phone's app in the same screenshot pixels. With the app connected and no simulator booted, calls reach the phone without `device`; otherwise pass its UDID from `list_devices` (or the identifier `xcrun devicectl list devices` prints). The physical lookup runs only after the simulator lookup fails, so nothing changes for simulator use. If the phone locks, its app drops off Metro; execbro checks every 15 s and reattaches once it is unlocked.

Not on a phone yet: the pressable list inside the `screenshot` response (use `get_screen_state`), and modifier key combos. Requires `pymobiledevice3` (11.32.0 or later for taps), a mounted developer disk image, and for taps Developer Mode, the Xcode 27 disk image and an unlocked phone; see [setup.md](setup.md#physical-ios-device).

## Account & Feedback

| Tool                 | Description                                                                 |
| -------------------- | --------------------------------------------------------------------------- |
| `get_license_status` | Installation ID and license tier                                            |
| `activate_license`   | Activate a license key                                                      |
| `delete_account`     | Delete the account tied to this installation                                |
| `send_feedback`      | Send feedback, a feature request or a bug report; it becomes a GitHub issue |
