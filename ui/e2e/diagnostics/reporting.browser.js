import { readFile } from "node:fs/promises";
import { TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";
import { expect, test, testWithBrowserErrors } from "../fixtures/browser.js";

const missing_secret =
    /^(?:console: TypeError: |pageerror: (?:TypeError: )?)(?:Cannot read properties of undefined \(reading 'secret'\)|missing is undefined|message.missing is undefined|can't access property "secret", (?:missing|\(void 0\)|[\w]+.missing) is undefined|undefined is not an object \(evaluating '(?:\(void 0\)|[\w]+.missing).secret'\))(?:\n|$)/;

function assetPath(filename) {
    if (!filename) return null;
    try {
        const path = new URL(filename, "http://127.0.0.1").pathname;
        return path.startsWith("/assets/") ? path : null;
    } catch {
        return null;
    }
}

async function mappedSources(event) {
    const sources = [];
    for (const value of event.exception.values) {
        for (const frame of value.stacktrace?.frames ?? []) {
            const path = assetPath(frame.filename);
            if (!path || !frame.lineno || !frame.colno) continue;
            const map = JSON.parse(await readFile(`dist/diagnostics${path}.map`, "utf8"));
            const original = originalPositionFor(new TraceMap(map), {
                line: frame.lineno,
                column: frame.colno - 1,
            });
            if (original.source && original.line) {
                const source = map.sourcesContent[map.sources.indexOf(original.source)];
                sources.push(source?.split("\n")[original.line - 1]);
            }
        }
    }
    return sources;
}

async function capture(
    page,
    scenario,
    { select = event => event.contexts?.diagnostic, count = 1 } = {},
) {
    const events = [];
    const timers = new Set();
    page.on("close", () => {
        for (const timer of timers) clearTimeout(timer);
    });
    await page.routeWebSocket("**/*", socket => {
        if (new URL(socket.url()).pathname !== "/ws") return;
        const socket_timers = new Set();
        socket.onClose(() => {
            for (const timer of socket_timers) {
                clearTimeout(timer);
                timers.delete(timer);
            }
        });
        socket.onMessage(() => {
            socket.send(
                JSON.stringify({
                    type: "radio",
                    event: "status",
                    status: "unavailable",
                    version: 1,
                }),
            );
            const timer = setTimeout(() => {
                timers.delete(timer);
                socket_timers.delete(timer);
                socket.send(
                    JSON.stringify({
                        type: scenario === "websocket_update" ? "update" : "radio",
                        event: "diagnostic_failure",
                        secret: "payload",
                    }),
                );
            }, 100);
            timers.add(timer);
            socket_timers.add(timer);
        });
    });
    await page.route("**/api/1/envelope/**", async route => {
        const lines = route.request().postData().split("\n");
        for (let index = 1; index + 1 < lines.length; index += 2) {
            if (JSON.parse(lines[index]).type === "event")
                events.push(JSON.parse(lines[index + 1]));
        }
        await route.fulfill({ status: 200, body: "{}" });
    });
    await page.goto("/e2e/diagnostics/index.html");
    await page.waitForFunction(() => window.diagnostics_ready);
    const result = await page.evaluate(scenario => window.run_diagnostic(scenario), scenario);
    if (count === 0) return { result, events };
    await expect.poll(() => events.filter(select).length).toBeGreaterThanOrEqual(count);
    const selected = events.filter(select).slice(0, count);
    for (const event of selected) {
        expect(event.release).toBe("diagnostic-browser-test");
        expect(JSON.stringify(event).length).toBeLessThan(16000);
    }
    return count === 1 ? selected[0] : selected;
}

testWithBrowserErrors(
    "reports the original failure through the production React boundary and SDK",
    [missing_secret],
    async ({ page }) => {
        const event = await capture(page, "boundary");
        expect(event.contexts.diagnostic).toMatchObject({
            capture_path: "react_boundary",
            original_kind: "error",
            original_stack: "present",
        });
        expect(event.fingerprint).toEqual(["{{ default }}", "react_boundary"]);
        expect(
            event.exception.values.some(
                value =>
                    value.type === "TypeError" &&
                    value.stacktrace?.frames?.some(
                        frame => assetPath(frame.filename) && frame.lineno > 0 && frame.colno > 0,
                    ),
            ),
        ).toBe(true);
        expect(
            event.exception.values.some(
                value =>
                    value.type === "React ErrorBoundary TypeError" &&
                    value.stacktrace?.frames?.length > 0,
            ),
        ).toBe(true);
        expect((await mappedSources(event)).join("\n")).toContain("return missing.secret;");
        await expect(page.getByRole("alert")).toBeVisible();
    },
);

testWithBrowserErrors(
    "reports primitive boundary failures with separate synthetic and component stacks",
    [/^console: diagnostic primitive boundary failure$/],
    async ({ page }) => {
        const event = await capture(page, "boundary_primitive");
        expect(event.contexts.diagnostic).toMatchObject({
            capture_path: "react_boundary",
            original_kind: "string",
            original_stack: "absent",
            javascript_stack_origin: "synthetic_capture",
            component_stack: "present",
        });
        expect(event.fingerprint).toEqual(["{{ default }}", "react_boundary"]);
        expect(event.exception.values).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    type: "React ErrorBoundary NonErrorThrown",
                    stacktrace: { frames: expect.any(Array) },
                }),
                expect.objectContaining({
                    type: "NonErrorThrown",
                    value: "diagnostic primitive boundary failure",
                    stacktrace: { frames: expect.any(Array) },
                }),
            ]),
        );
        expect(JSON.stringify(event)).not.toContain("Application error (message redacted)");
        await expect(page.getByRole("alert")).toBeVisible();
    },
);

testWithBrowserErrors(
    "reports translation state for a detached React text node",
    [
        /^console: NotFoundError: (?:Failed to execute 'removeChild' on 'Node': The node to be removed is not a child of this node\.|Node\.removeChild: The node to be removed is not a child of this node|The object can not be found here\.)(?:\n|$)/,
    ],
    async ({ page }) => {
        const event = await capture(page, "dom_mutation");
        expect(event.contexts.diagnostic).toMatchObject({
            category: "dom_tree_mutation",
            native_name: "NotFoundError",
            document_translation_class: "ltr",
            // The marked element is already unmounted when the boundary reports.
            edge_translation_markers: true,
        });
        expect(["ltr", "rtl", "both", "absent", "unavailable"]).toContain(
            event.contexts.diagnostic.document_translation_class,
        );
        expect(JSON.stringify(event.contexts.diagnostic)).not.toContain("translated");
        await expect(page.getByRole("alert")).toBeVisible();
    },
);

testWithBrowserErrors(
    "correlates module recovery decisions through the production provider and SDK",
    [],
    async ({ page }) => {
        const [original, companion] = await capture(page, "module_recovery", {
            select: event =>
                event.contexts?.diagnostic?.category === "module_load" ||
                event.contexts?.module_recovery,
            count: 2,
        });
        expect(original.contexts.diagnostic).toMatchObject({
            category: "module_load",
            online: true,
        });
        expect(original.exception.values).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    type: "TypeError",
                    value: "Importing a module script failed.",
                }),
            ]),
        );
        expect(companion).toMatchObject({
            message: "Module load recovery",
            breadcrumbs: [],
            contexts: {
                module_recovery: {
                    failure: "dynamic_import",
                    exception_event_id: original.event_id,
                    page_entry: "/assets/current.js",
                    probed_entry: "/assets/next.js",
                    probe_outcome: "html_parsed",
                    probe_status: 200,
                    probe_content_type: "text/html",
                    probe_reason: "new_build",
                    decision: "navigate",
                    reason: "new_build",
                    reload_requested: true,
                    online: true,
                    visibility: "visible",
                },
            },
        });
        expect(companion.request).toBeUndefined();
        expect(JSON.stringify(companion)).not.toContain("K1ABC");
        expect(JSON.stringify(companion)).not.toContain("private");
    },
);

testWithBrowserErrors(
    "reports bounded DXCC predicate evidence through the production SDK",
    [/^(?:console: InternalError: |pageerror: )too much recursion(?:\n|$)/],
    async ({ page }) => {
        const event = await capture(page, "dxcc_predicate");
        expect(event.contexts.diagnostic).toMatchObject({
            dxcc_failure_field: "spotter_dxcc_code",
            dxcc_failure_predicate: "canada",
            dxcc_input_type: "number",
            dxcc_input_length: null,
            capture_path: "global_error",
        });
        expect(event.exception.values).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    type: "InternalError",
                    value: "too much recursion",
                }),
            ]),
        );
        const serialized = JSON.stringify(event);
        expect(serialized).not.toContain("PRIVATE-CALLSIGN");
        expect(serialized.length).toBeLessThan(16000);
    },
);

testWithBrowserErrors(
    "reports bounded DXCC render evidence through the production SDK",
    [/^(?:console: InternalError: |pageerror: )too much recursion(?:\n|$)/],
    async ({ page }) => {
        const event = await capture(page, "dxcc_render");
        expect(event.contexts.diagnostic).toMatchObject({
            operation: "spot_render",
            dxcc_failure_field: "dx_dxcc_code",
            dxcc_failure_predicate: "label",
            dxcc_input_type: "number",
            dxcc_input_length: null,
            dxcc_input_positive_integer: true,
            spot_source: "live",
            capture_path: "global_error",
        });
        const serialized = JSON.stringify(event);
        expect(serialized).not.toContain("PRIVATE-CALLSIGN");
        expect(serialized).not.toContain("PRIVATE-COUNTRY");
        expect(serialized.length).toBeLessThan(16000);
    },
);

testWithBrowserErrors(
    "preserves complete boundary cause chains",
    [/^console: TypeError: diagnostic boundary failure(?:\n|$)/],
    async ({ page }) => {
        const event = await capture(page, "boundary_cause");
        expect(event.contexts.diagnostic).toMatchObject({
            capture_path: "react_boundary",
            original_kind: "error",
            javascript_stack_origin: "original",
            component_stack: "present",
        });
        expect(event.exception.values).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ type: "Error", value: "diagnostic boundary cause" }),
                expect.objectContaining({
                    type: "TypeError",
                    value: "diagnostic boundary failure",
                }),
            ]),
        );
        for (const value of event.exception.values) {
            expect(value.stacktrace?.frames?.length).toBeGreaterThan(0);
        }
    },
);

testWithBrowserErrors(
    "retains WebSocket operation evidence through a real subscriber and boundary",
    [missing_secret],
    async ({ page }) => {
        const event = await capture(page, "websocket");
        expect(event.contexts.diagnostic).toMatchObject({
            operation: "websocket_message",
            stage: "subscriber",
            message_type: "radio",
            transport: "unified",
            capture_path: "react_boundary",
            original_stack: "present",
        });
        expect((await mappedSources(event)).join("\n")).toContain("return message.missing.secret;");
        await expect(page.getByRole("alert")).toBeVisible();
    },
);

test("reports direct update subscriber failures without changing callback behavior", async ({
    page,
}) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error));
    const event = await capture(page, "websocket_update");
    expect(event.contexts.diagnostic).toMatchObject({
        operation: "websocket_message",
        stage: "subscriber",
        message_type: "update",
        transport: "unified",
        original_stack: "present",
    });
    expect(errors).toEqual([]);
    await expect(page.getByRole("alert")).toHaveCount(0);
});

test("uses network history after a real upgrade abort without unhandled errors", async ({
    page,
}) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
        window.cache_opens = 0;
        window.cache_aborts = 0;
        window.cache_rejections = [];
        window.addEventListener("unhandledrejection", event => {
            window.cache_rejections.push(event.reason?.name);
        });
        const open = IDBFactory.prototype.open;
        IDBFactory.prototype.open = function (...args) {
            const request = open.apply(this, args);
            if (args[0] === "holycluster_propagation_cache") {
                window.cache_opens++;
                // Register after idb's synchronous listener so schema creation
                // succeeds before the controlled native transaction abort.
                queueMicrotask(() =>
                    request.addEventListener("upgradeneeded", () => {
                        window.cache_aborts++;
                        request.transaction.abort();
                    }),
                );
            }
            return request;
        };
    });
    await page.route("**/api/1/envelope/**", route => route.fulfill({ status: 200, body: "{}" }));
    await page.goto("/e2e/diagnostics/index.html");
    await page.waitForFunction(() => window.diagnostics_ready);
    const result = await page.evaluate(() => window.run_diagnostic("cache_abort"));
    expect(result).toMatchObject({ is_complete: true, requests: 1, updates: 1, handlers: 0 });
    expect(result.propagation_history.metrics.sfi).toHaveLength(1);
    expect(result.propagation_history.metrics.sfi[0].value).toBe(123);
    expect(
        await page.evaluate(() => ({ opens: window.cache_opens, aborts: window.cache_aborts })),
    ).toEqual({ opens: 1, aborts: 1 });
    // Cross an event-loop boundary so rejected upgrade completion promises
    // have time to dispatch unhandledrejection.
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 0)));
    expect(await page.evaluate(() => window.cache_rejections)).toEqual([]);
    expect(errors).toEqual([]);
});

test("retains native version rejection at the open boundary", async ({ page }) => {
    const event = await capture(page, "version");
    expect(event.contexts.diagnostic).toMatchObject({
        operation: "cache_hydration",
        stage: "open",
        native_name: "VersionError",
        requested_version: 1,
    });
    expect(event.contexts.diagnostic).not.toHaveProperty("observed_version");
});

testWithBrowserErrors(
    "reports where an undefined value was thrown",
    [/undefined/],
    async ({ page }) => {
        await page.route("**/assets/throw-undefined.js", route =>
            route.fulfill({ contentType: "text/javascript", body: "\nthrow undefined;" }),
        );
        const event = await capture(page, "throw_undefined");
        expect(event.contexts.diagnostic).toMatchObject({
            capture_path: "global_error",
            original_kind: "undefined",
        });
        expect(event.contexts.runtime_state).toMatchObject({
            ready_state: "complete",
            error_source: {
                source_class: "same_origin_asset_path",
                line: 2,
                trusted: true,
            },
        });
        expect(event.contexts.runtime_state.dom_nodes).toBeGreaterThan(0);
    },
);

for (const [scenario, kind, stack] of [
    ["cross_realm", "error", "present"],
    ["primitive", "string", "absent"],
    ["stackless", "error", "absent"],
]) {
    testWithBrowserErrors(
        `reports a real ${scenario} unhandled rejection`,
        scenario === "primitive" ? [/^pageerror: private secret rejection$/] : [missing_secret],
        async ({ page }) => {
            const event = await capture(page, scenario);
            expect(event.contexts.diagnostic).toMatchObject({
                capture_path: "unhandled_rejection",
                original_kind: kind,
                original_stack: stack,
            });
            expect(event.fingerprint).toEqual(["{{ default }}", "unhandled_rejection"]);
        },
    );
}

for (const scenario of ["missing_store", "closed_database"]) {
    test(`uses memory after real IndexedDB ${scenario} failures`, async ({ page }) => {
        const { result, events } = await capture(page, scenario, { count: 0 });
        expect(result).toEqual({
            records: [{ id: 1, start: 0, end: 10, data: [1] }],
            remaining: [],
            transactions: 1,
            updates: 2,
            flushed: true,
        });
        expect(events).toEqual([]);
    });
}

test("distinguishes real IndexedDB subscriber failures", async ({ page }) => {
    const event = await capture(page, "subscriber");
    expect(event.contexts.diagnostic).toMatchObject({
        operation: "cache_hydration",
        stage: "notify",
        requested_version: 1,
        observed_version: 1,
        expected_store_present: true,
    });
});
