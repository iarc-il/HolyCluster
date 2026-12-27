import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@sentry/react", async importOriginal => ({ ...(await importOriginal()), init: vi.fn() }));

let sentry;

function prepare(mechanism = "auto.browser.global_handlers.onerror") {
    return sentry.prepareSentryEvent({
        exception: {
            values: [
                { type: "Error", value: "failed", mechanism: { type: mechanism, handled: false } },
            ],
        },
    }).contexts.runtime_state;
}

describe("runtime state evidence", () => {
    beforeEach(async () => {
        vi.useFakeTimers();
        vi.resetModules();
        sentry = await import("@/sentry");
        sentry.initializeSentry({ dsn: "https://public@example.com/1" });
    });

    afterEach(() => {
        vi.useRealTimers();
        document.body.innerHTML = "";
    });

    it("keeps the page size from before a crash removed the page", () => {
        document.body.innerHTML = '<canvas width="1000" height="1000"></canvas>';
        vi.advanceTimersByTime(60 * 1000);
        document.body.insertAdjacentHTML("beforeend", '<canvas width="2000" height="1000">');
        vi.advanceTimersByTime(60 * 1000);
        document.body.innerHTML = "";
        expect(prepare()).toMatchObject({
            canvas_count: 0,
            visibility: "visible",
            printing: false,
            first_sample: { canvas_count: 1, canvas_megapixels: 1 },
            last_sample: { canvas_count: 2, canvas_megapixels: 3 },
        });
    });

    it("records where a thrown value came from, for that error only", () => {
        const thrown = new ErrorEvent("error", {
            message: "uncaught exception: undefined",
            filename: "https://secret.example/K1ABC.js",
            lineno: 12,
            colno: 34,
            error: undefined,
        });
        window.dispatchEvent(thrown);
        expect(prepare("generic")).not.toHaveProperty("error_source");
        const state = prepare();
        expect(state.error_source).toMatchObject({
            source_class: "cross_origin_url",
            line: 12,
            column: 34,
        });
        expect(JSON.stringify(state)).not.toContain("K1ABC");
        expect(prepare()).not.toHaveProperty("error_source");
    });

    it("records that the page was printing", () => {
        window.dispatchEvent(new Event("beforeprint"));
        expect(prepare().printing).toBe(true);
        window.dispatchEvent(new Event("afterprint"));
        expect(prepare().printing).toBe(false);
    });
});
