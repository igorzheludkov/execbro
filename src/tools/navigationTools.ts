import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerToolWithTelemetry } from "../core/register.js";
import { performNavigation } from "../core/navigate.js";
import { nativeAppFor, resolveConnectedAppByDevice } from "../core/connection.js";
import { nativeNavigate } from "../core/nativeApp.js";
import { readScreenText } from "../core/textSnapshot.js";
import { WAIT_MAX_MS, pollUntil, formatWaitReport, inFlightRequests, type WaitConditions, type InFlight } from "../core/waitFor.js";
import { withDeadline } from "../core/networkIdle.js";
import { refreshMirror } from "../core/sdkMirrorPoller.js";
import { networkBuffers, getEpoch } from "../core/state.js";
import { delay } from "../core/jsExecute.js";

export function registerNavigationTools(server: McpServer): void {
    registerToolWithTelemetry(
        server,
        "navigate",
        {
            description:
                "Navigate the app's router directly, and verify it actually moved.\n" +
                "PURPOSE: Jump to a screen without tapping through the UI, with a settled before/after route check.\n" +
                "WHY THIS EXISTS: hand-written router calls report success whenever nothing throws. A path sent to a React Navigation ref changes nothing and warns only in LogBox, so a no-op reads as a success.\n" +
                "DESTINATIONS ARE NOT INTERCHANGEABLE: Expo Router takes paths (\"/event-details?id=1\"); React Navigation takes route names (\"TarotNav\"). The response reports which router resolved. Unknown React Navigation names are rejected before dispatch, with nearest-match suggestions.\n" +
                "WORKFLOW: navigate({ to: \"/settings\" }) -> check changed -> get_screen_state.\n" +
                "LIMITATIONS: on React Navigation, push/replace go to the focused stack (a route name that stack does not own is not handled). changed=false means it settled without moving; indeterminate=true means no settled reading.\n" +
                "DISCOVERY: navigate({ routeTable: true }) with no destination just LISTS the registered route names — call it first when you do not know them.\n" +
                "NATIVE ANDROID: on an app with execbro-sdk-android, drives its Jetpack Navigation NavController. to is a route pattern (\"settings\", \"detail/{id}\") and params fill its placeholders.\n" +
                "GOOD: navigate({ to: \"TarotNav\" }); navigate({ action: \"back\" }); navigate({ routeTable: true })\n" +
                "BAD: navigate({ to: \"/TarotNav\" }) on React Navigation — that is a path, not a route name.",
            inputSchema: {
                to: z
                    .string()
                    .optional()
                    .describe("Destination: a path for Expo Router, a route name for React Navigation. Required unless action is \"back\" or \"reset\"."),
                // Undeclared keys are stripped, so `screen` arrived as "A destination is required".
                screen: z.string().optional().describe("Alias for `to`."),
                params: z
                    .record(z.unknown())
                    .optional()
                    .describe("Route params, passed as the second navigate argument."),
                action: z
                    .enum(["navigate", "push", "replace", "back", "reset"])
                    .optional()
                    .describe("Default \"navigate\"."),
                routeTable: z
                    .boolean()
                    .optional()
                    .describe("Include the app's registered route names in the response. Pass it alone, with no `to`, to just list them."),
                device: z
                    .string()
                    .optional()
                    .describe("Target device name (substring match).")
            }
        },
        async ({ to: toArg, screen, params, action, routeTable, device }) => {
            const to = toArg ?? screen;
            const options = { action: action ?? "navigate", to, params, device, includeRouteTable: routeTable } as const;
            const native = nativeAppFor("navigate", device);
            const result = native ? await nativeNavigate(native, options) : await performNavigation(options);

            if (!result.success) {
                return {
                    content: [{ type: "text", text: `Error: ${result.error ?? "Navigation failed"}` }],
                    isError: true,
                    ...(result.failureKind && { _failureKind: result.failureKind })
                };
            }

            const lines = [JSON.stringify(result, null, 2)];
            if (result.via) lines.push(`Navigated to "${to}" through "${result.via}" (its navigator had not mounted yet).`);
            // A bare routeTable request is a listing: nothing was asked to
            // move, so "the route did not change" reads as a failed navigation.
            const listedOnly = to === undefined && action !== "back" && action !== "reset";
            if (listedOnly) {
                // No note: the table is the answer.
            } else if (result.indeterminate) {
                lines.push("NOTE: no settled route reading — the app may still be transitioning. Re-check with get_screen_state.");
            } else if (!result.changed) {
                lines.push("NOTE: the route did not change. A guard may have blocked it, or the destination was already current.");
            }
            return { content: [{ type: "text", text: lines.join("\n\n") }] };
        }
    );

    registerToolWithTelemetry(
        server,
        "wait_for",
        {
            description:
                "Wait until text, a testID or a route is on screen, or until text or a testID is gone. Blocks in the server and polls about every 250 ms, so one call replaces a loop of get_screen_state reads or a blind sleep.\n" +
                "WHEN TO USE: after a tap whose outcome lists a request as pending, a spinner or toast, a timer, a deep link or a cold launch. tap's outcome already waits up to 3s for what the tap started; wait_for is for anything slower.\n" +
                "MATCHING: text is a case-sensitive substring of one line of visible text; pass several to wait for whichever comes first (success or error). testID and route are exact; route is the focused screen's name, not a path. All given conditions must hold at once. gone:true waits for text and testID to be absent.\n" +
                "ON SCREEN means mounted and not on a hidden navigation screen, not inside the viewport: a line scrolled out of view still counts.\n" +
                "RETURNS the screen text of the matching read, so the next step (typing into the form that just appeared) needs no get_screen_state call.\n" +
                "A TIMEOUT IS A RESULT, not an error: it reports the route, near misses (case or spacing), requests still in flight and the screen text.\n" +
                "GOOD: wait_for({ text: [\"Welcome\", \"Invalid password\"] }); wait_for({ text: \"Loading\", gone: true, timeoutMs: 20000 }); wait_for({ route: \"Checkout\" })\n" +
                "BAD: wait_for({ text: \"OK\" }) right after a tap that already showed it in outcome.text.",
            inputSchema: {
                text: z.union([z.string(), z.array(z.string()).min(1)]).optional().describe("Text to wait for; with an array, any one of them."),
                testID: z.string().optional().describe("testID of an element to wait for."),
                route: z.string().optional().describe("Current route name (the focused screen's name, e.g. \"Checkout\"), not an Expo Router path."),
                gone: z.boolean().optional().describe("Wait for text and testID to be absent instead."),
                timeoutMs: z.number().int().min(100).max(WAIT_MAX_MS).optional().describe(`Default 10000, max ${WAIT_MAX_MS}.`),
                device: z.string().optional().describe("Target device name (substring match)."),
            },
        },
        async ({ text, testID, route, gone, timeoutMs, device }) => {
            const conditions: WaitConditions = { text: text === undefined ? undefined : [text].flat(), testID, route, gone };
            if (!conditions.text && testID === undefined && route === undefined) {
                return { content: [{ type: "text", text: "Error: pass text, testID or route." }], isError: true };
            }
            const resolved = resolveConnectedAppByDevice(device);
            if (resolved.kind === "ambiguous") {
                return { content: [{ type: "text", text: `Error: "${device}" matches ${resolved.matches.length} apps: ${resolved.matches.map((a) => a.deviceInfo.deviceName).join(", ")}. Pass a more specific device.` }], isError: true };
            }
            if (resolved.kind === "none") {
                return { content: [{ type: "text", text: "Error: no app connected. Call ensure_connection({ waitMs: 20000 }) first." }], isError: true };
            }
            const deviceName = resolved.app.deviceInfo.deviceName;
            const result = await pollUntil(conditions, timeoutMs ?? 10000, {
                now: () => Date.now(),
                sleep: delay,
                read: (ms) => readScreenText(deviceName, { timeoutMs: ms, testIDs: testID !== undefined, tool: "wait_for", failOnNoRoots: true }),
            });
            if (result.reads === result.failed) {
                return { content: [{ type: "text", text: `Error: could not read the screen (${result.reads} reads failed). Last error: ${result.lastError}` }], isError: true };
            }
            let inFlight: { list: InFlight[]; more: number } = { list: [], more: 0 };
            if (!result.matched) {
                await withDeadline(refreshMirror(deviceName), 500);
                inFlight = inFlightRequests(networkBuffers.get(deviceName)?.getAll({}) ?? [], {
                    epoch: getEpoch(deviceName), now: Date.now(), windowMs: (timeoutMs ?? 10000) + 30000,
                });
            }
            return { content: [{ type: "text", text: formatWaitReport(conditions, result, inFlight.list, inFlight.more) }] };
        }
    );
}
