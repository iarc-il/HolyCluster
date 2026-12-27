import { probe_module_asset } from "@/module_load_recovery.js";
import { prepareSentryEvent, recordModuleRecovery } from "@/sentry";
import { afterEach, describe, expect, it, vi } from "vitest";

function request(path, fields = {}) {
    return {
        name: new URL(path, window.location.origin).href,
        startTime: 0,
        duration: 12.4,
        transferSize: 0,
        decodedBodySize: 0,
        ...fields,
    };
}

function diagnostic(message) {
    return prepareSentryEvent(
        { exception: { values: [{ type: "TypeError", value: message }] } },
        { originalException: new TypeError(message) },
    ).contexts.diagnostic;
}

describe("module asset evidence", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("records the browser's own request for the module that failed", () => {
        vi.spyOn(performance, "getEntriesByType").mockReturnValue([
            request("/assets/Other-1.js", { responseStatus: 200 }),
            request("/assets/About-1.js?secret", { responseStatus: 503 }),
        ]);
        const url = `${window.location.origin}/assets/About-1.js`;
        const evidence = diagnostic(`Failed to fetch dynamically imported module: ${url}`);
        expect(evidence.asset_requests).toEqual([
            expect.objectContaining({ path: "/assets/About-1.js", status: 503, duration_ms: 12 }),
        ]);
        expect(evidence.service_worker).toBe(false);
        expect(JSON.stringify(evidence.asset_requests)).not.toContain("secret");
    });

    it("records the latest asset requests when the browser does not name the module", () => {
        vi.spyOn(performance, "getEntriesByType").mockReturnValue([
            ...Array.from({ length: 6 }, (_, index) => request(`/assets/a${index}.js`)),
            request("/spots?callsign=K1ABC"),
            request("https://secret.example/assets/a.js"),
        ]);
        const evidence = diagnostic("Importing a module script failed.");
        expect(evidence.asset_requests.map(entry => entry.path)).toEqual([
            "/assets/a1.js",
            "/assets/a2.js",
            "/assets/a3.js",
            "/assets/a4.js",
            "/assets/a5.js",
        ]);
    });

    function response(status, body = async () => new ArrayBuffer(7)) {
        return {
            status,
            ok: status < 400,
            headers: new Headers({ "content-type": "text/javascript; charset=utf-8" }),
            arrayBuffer: body,
        };
    }

    it.each([
        [
            "loaded",
            async () => response(200),
            { asset_status: 200, asset_bytes: 7, asset_content_type: "text/javascript" },
        ],
        ["http_error", async () => response(404), { asset_status: 404 }],
        ["request_failed", () => Promise.reject(new TypeError()), {}],
        ["body_failed", async () => response(200, () => Promise.reject(new TypeError())), {}],
    ])("reports a repeated request as %s", async (asset_outcome, fetch, fields) => {
        vi.stubGlobal("fetch", vi.fn(fetch));
        const evidence = await probe_module_asset("/assets/About-1.js");
        expect(evidence).toMatchObject({ asset: "/assets/About-1.js", asset_outcome, ...fields });
        expect(evidence.asset_duration_ms).toBeGreaterThanOrEqual(0);
    });

    it("stops a repeated request that never answers", async () => {
        vi.useFakeTimers();
        vi.stubGlobal(
            "fetch",
            (_url, { signal }) =>
                new Promise((_resolve, reject) =>
                    signal.addEventListener("abort", () => reject(signal.reason)),
                ),
        );
        const probe = probe_module_asset("/assets/About-1.js");
        await vi.advanceTimersByTimeAsync(5000);
        expect((await probe).asset_outcome).toBe("timed_out");
    });

    it("sends only bounded recovery evidence with the error", () => {
        function recovery(diagnostic) {
            const error = new SyntaxError("Unexpected end of script");
            recordModuleRecovery(error, diagnostic);
            const event = prepareSentryEvent(
                { exception: { values: [{ type: "SyntaxError", value: error.message }] } },
                { originalException: error },
            );
            expect(event.contexts.diagnostic.category).toBe("module_load");
            expect(event.fingerprint).toEqual(["module_load", "other"]);
            return event.contexts.module_recovery;
        }
        const evidence = {
            failure: "dynamic_import",
            page_entry: "/assets/current.js",
            probed_entry: "/assets/next.js",
            probe_outcome: "html_parsed",
            probe_status: 200,
            probe_content_type: "text/html",
            probe_reason: "new_build",
            reason: "already_attempted",
            asset: "/assets/About-1.js",
            asset_outcome: "loaded",
            asset_status: 200,
            asset_content_type: "text/javascript",
            asset_bytes: 7,
            asset_duration_ms: 3,
            retries: 3,
            recovery_ms: 7500,
            offline_s_ago: 9,
            online_s_ago: 2,
        };
        expect(recovery({ ...evidence, private_value: "K1ABC secret" })).toEqual(evidence);
        expect(
            recovery({
                failure: "secret",
                page_entry: "/assets/a.js?secret",
                asset: "/assets/a.js?secret",
                asset_outcome: "secret",
                asset_status: 1,
                asset_content_type: "a secret",
                asset_bytes: -1,
                retries: "secret",
            }),
        ).toEqual({});
    });
});
