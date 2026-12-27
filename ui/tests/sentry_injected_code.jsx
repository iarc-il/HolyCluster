import { prepareSentryEvent } from "@/sentry";
import { describe, expect, it } from "vitest";

const wrapper = {
    filename: `${window.location.origin}/assets/vendor-sentry-DxZaUBfH.js`,
    function: "r",
};
const app = { filename: `${window.location.origin}/assets/index-CM1lR1ZX.js`, function: "draw" };
const chrome = { filename: "chrome-extension://abc/inpage.js", function: "connect" };
const firefox = { filename: "moz-extension://abc/page-script.js", function: "eventCallback" };
const facebook = {
    filename: "iabjs://navigation_performance_logger_android",
    function: "sendDataToNative",
};
const anonymous = { filename: "<anonymous>", function: "new Promise" };

function value(frames, handled = false) {
    return {
        type: "Error",
        value: "failed",
        mechanism: { type: "auto.browser.global_handlers.onerror", handled },
        stacktrace: { frames },
    };
}

function prepare(...values) {
    return prepareSentryEvent({ exception: { values } });
}

describe("injected code failures", () => {
    it.each([
        ["an extension", [value([chrome])]],
        ["an extension behind the reporter's wrapper", [value([wrapper, firefox])]],
        ["an extension with native frames", [value([wrapper, chrome, anonymous, chrome])]],
        ["an extension error with a cause", [value([chrome]), value([chrome], true)]],
        ["the Facebook in-app browser", [value([wrapper, facebook, facebook])]],
    ])("drops errors from %s", (_name, values) => {
        expect(prepare(...values)).toBeNull();
    });

    it.each([
        ["application code called by an extension", [value([chrome, app])]],
        ["an extension called by application code", [value([app, chrome])]],
        ["a cause in application code", [value([app]), value([chrome], true)]],
        ["the reporter called by an extension", [value([chrome, wrapper])]],
        ["a value without frames", [value([]), value([chrome])]],
        ["a handled error", [value([chrome], true)]],
    ])("keeps %s", (_name, values) => {
        expect(prepare(...values)).not.toBeNull();
    });

    it("keeps an extension error that broke a component", () => {
        const input = value([chrome]);
        input.mechanism.type = "auto.function.react.error_boundary";
        expect(prepare(input)).not.toBeNull();
    });
});
