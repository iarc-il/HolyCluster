import { prepareSentryEvent } from "@/sentry";
import { afterEach, describe, expect, it, vi } from "vitest";

const app = { filename: "/assets/index-CM1lR1ZX.js", function: "draw" };

function prepare(type, message, mechanism, original) {
    return prepareSentryEvent(
        {
            exception: {
                values: [
                    {
                        type,
                        value: message,
                        mechanism: { type: mechanism, handled: false },
                        stacktrace: { frames: [app] },
                    },
                ],
            },
        },
        { originalException: original },
    );
}

describe("automated browser failures", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("drops a missing StorageEvent only where the browser lacks it", () => {
        const message = "StorageEvent is not defined";
        const report = () =>
            prepare(
                "ReferenceError",
                message,
                "auto.function.react.error_boundary",
                new ReferenceError(message),
            );
        expect(report()).not.toBeNull();
        vi.stubGlobal("StorageEvent", undefined);
        expect(report()).toBeNull();
    });

    it("drops only the link scanner's bridge rejection", () => {
        const rejection = "auto.browser.global_handlers.onunhandledrejection";
        const message = "Object Not Found Matching Id:4, MethodName:update, ParamCount:4";
        expect(prepare("NonErrorThrown", message, rejection, message)).toBeNull();
        expect(prepare("Error", message, rejection, new Error(message))).not.toBeNull();
        const other = "Object Not Found";
        expect(prepare("NonErrorThrown", other, rejection, other)).not.toBeNull();
    });

    it("drops module loads that failed in the Meta indexer", () => {
        const message =
            "Failed to fetch dynamically imported module: https://a.example/assets/a.js";
        const report = text => prepare("TypeError", text, "generic", new TypeError(text));
        expect(report(message)).not.toBeNull();
        vi.stubGlobal("navigator", { userAgent: "meta-webindexer/1.1", onLine: false });
        expect(report(message)).toBeNull();
        expect(report("draw is not a function")).not.toBeNull();
        const recovery = { contexts: { module_recovery: { failure: "dynamic_import" } } };
        expect(prepareSentryEvent(recovery)).toBeNull();
        vi.unstubAllGlobals();
        expect(prepareSentryEvent(recovery)).not.toBeNull();
    });
});
