import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, Suspense } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const detection = vi.hoisted(() => ({ check: vi.fn(), probe: vi.fn() }));
const diagnostics = vi.hoisted(() => ({ record: vi.fn() }));
const websocket = vi.hoisted(() => ({ current: null, send: vi.fn() }));

vi.mock("@/sentry.js", async importOriginal => ({
    ...(await importOriginal()),
    recordModuleRecovery: diagnostics.record,
}));
vi.mock("@/module_load_recovery.js", () => ({
    detect_ui_build: detection.check,
    probe_module_asset: detection.probe,
}));
vi.mock("@/hooks/useWs", () => ({
    ReadyState: { OPEN: 1 },
    useWs: () => websocket.current,
}));

import RouteErrorBoundary from "@/components/RouteErrorBoundary.jsx";
import {
    UiRefreshProvider,
    useUiRefresh,
    useUiRefreshBlocker,
    useUiRefreshGraceBlocker,
} from "@/hooks/useUiRefresh.jsx";
import { lazy_module } from "@/lazy_module.jsx";

function Consumer() {
    Consumer.refresh = useUiRefresh();
    return null;
}

function Blocker({ active, reason = "modal" }) {
    useUiRefreshBlocker(active, reason);
    return null;
}

function GraceBlocker() {
    GraceBlocker.blocker = useUiRefreshGraceBlocker("radio", 5 * 60 * 1000);
    return null;
}

const next_build = { current_entry: "/assets/current.js", target_entry: "/assets/next.js" };

function load_error(
    message = "Importing a module script failed.",
    { name = "TypeError", source_url } = {},
) {
    const error = new Error(message);
    error.name = name;
    if (source_url) error.sourceURL = source_url;
    return error;
}

async function render_module(load, { navigate = vi.fn(), blocked = false } = {}) {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const Module = lazy_module(load);
    render(
        <UiRefreshProvider navigate={navigate}>
            <Consumer />
            <Blocker active={blocked} />
            <RouteErrorBoundary>
                <Suspense fallback="loading">
                    <Module />
                </Suspense>
            </RouteErrorBoundary>
        </UiRefreshProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    return navigate;
}

function render_provider(props = {}) {
    return render(
        <UiRefreshProvider {...props}>
            <Consumer />
        </UiRefreshProvider>,
    );
}

beforeEach(() => {
    vi.useFakeTimers();
    detection.check.mockReset();
    detection.probe.mockReset();
    diagnostics.record.mockReset();
    websocket.current = null;
    websocket.send.mockReset();
    sessionStorage.clear();
    document.head.insertAdjacentHTML(
        "beforeend",
        '<meta name="ui-entry" content="/assets/current.js">',
    );
});

afterEach(() => {
    cleanup();
    document.querySelector('meta[name="ui-entry"]')?.remove();
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

it("keeps a grace blocker until its matching result or timeout", async () => {
    detection.check.mockResolvedValue(null);
    render(
        <UiRefreshProvider>
            <GraceBlocker />
            <Consumer />
        </UiRefreshProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));

    act(() => GraceBlocker.blocker.start("configuration"));
    expect(Consumer.refresh.blockers).toEqual(["radio"]);
    act(() => GraceBlocker.blocker.finish("other"));
    expect(Consumer.refresh.blockers).toEqual(["radio"]);
    await act(() => vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1));
    expect(Consumer.refresh.blockers).toEqual(["radio"]);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(Consumer.refresh.blockers).toEqual([]);

    act(() => GraceBlocker.blocker.start("retry"));
    expect(Consumer.refresh.blockers).toEqual(["radio"]);
    act(() => GraceBlocker.blocker.finish("retry"));
    expect(Consumer.refresh.blockers).toEqual([]);
});

it("keeps blocker registration stable through Strict Mode cleanup", async () => {
    detection.check.mockResolvedValue(null);
    const view = render(
        <StrictMode>
            <UiRefreshProvider>
                <Blocker active={true} />
                <Consumer />
            </UiRefreshProvider>
        </StrictMode>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(Consumer.refresh.blockers).toEqual(["modal"]);

    view.rerender(
        <StrictMode>
            <UiRefreshProvider>
                <Blocker active={false} />
                <Consumer />
            </UiRefreshProvider>
        </StrictMode>,
    );
    expect(Consumer.refresh.blockers).toEqual([]);
});

it.each([
    ["TypeError", "Importing a module script failed.", undefined],
    ["SyntaxError", "Unexpected end of script", "/assets/dxcc-0-79NMQeoG.js"],
])("moves to a new build after a stale module fails with a %s", async (name, message, path) => {
    detection.check.mockResolvedValueOnce(null).mockResolvedValueOnce(next_build);
    const source_url = path && window.location.origin + path;
    const load = vi.fn().mockRejectedValue(load_error(message, { name, source_url }));
    const navigate = await render_module(load, { blocked: true });
    expect(navigate).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(load).toHaveBeenCalledOnce();
    expect(diagnostics.record).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
});

it("loads a module that failed once without an error or a report", async () => {
    detection.check.mockResolvedValue(null);
    const load = vi
        .fn()
        .mockRejectedValueOnce(load_error())
        .mockResolvedValue({ default: () => "the map" });
    const navigate = await render_module(load);
    expect(screen.queryByText("loading")).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(screen.queryByText("the map")).not.toBeNull();
    expect(navigate).not.toHaveBeenCalled();
    expect(diagnostics.record).not.toHaveBeenCalled();
    expect(Consumer.refresh.stale_recovery).toBeNull();
});

it("waits for the connection before it tries a module again", async () => {
    detection.check.mockResolvedValue(null);
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const load = vi
        .fn()
        .mockRejectedValueOnce(load_error())
        .mockResolvedValue({ default: () => "the map" });
    await render_module(load);
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(load).toHaveBeenCalledOnce();
    online.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("online")));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByText("the map")).not.toBeNull();
});

async function same_build({ on_diagnostic }) {
    on_diagnostic?.({ probe_reason: "same_entry", probed_entry: "/assets/current.js" });
    return null;
}

it("reports a module once when it cannot be loaded", async () => {
    detection.check.mockResolvedValue(null);
    const error = load_error();
    const navigate = await render_module(vi.fn().mockRejectedValue(error));
    await act(() => vi.advanceTimersByTimeAsync(7500));
    expect(navigate).not.toHaveBeenCalled();
    expect(diagnostics.record).toHaveBeenCalledExactlyOnceWith(
        error,
        expect.objectContaining({ reason: "update_not_confirmed", retries: 3 }),
    );
});

it.each([
    [
        "storage_unavailable",
        () =>
            vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
                throw new Error("blocked");
            }),
    ],
    [
        "already_attempted",
        () => sessionStorage.setItem("holycluster_ui_last_auto_target", "/assets/next.js"),
    ],
])("shows the error when navigation to a new build is %s", async (reason, arrange) => {
    detection.check.mockResolvedValueOnce(null).mockResolvedValue(next_build);
    arrange();
    const navigate = await render_module(vi.fn().mockRejectedValue(load_error()));
    await act(() => vi.advanceTimersByTimeAsync(7500));
    expect(navigate).not.toHaveBeenCalled();
    expect(diagnostics.record).toHaveBeenCalledExactlyOnceWith(
        expect.any(Error),
        expect.objectContaining({ reason }),
    );
    expect(screen.queryByRole("alert")).not.toBeNull();
});

it("loads a failed module again when the user tries again", async () => {
    detection.check.mockResolvedValue(null);
    const load = vi.fn().mockRejectedValue(load_error());
    await render_module(load);
    await act(() => vi.advanceTimersByTimeAsync(7500));
    expect(Consumer.refresh.stale_recovery.status).toBe("manual");
    load.mockResolvedValue({ default: () => "the map" });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.queryByText("the map")).not.toBeNull();
    expect(Consumer.refresh.stale_recovery).toBeNull();
});

it("does not retry errors that are not module load failures", async () => {
    detection.check.mockResolvedValue(null);
    for (const error of [
        load_error("e.jsx is not a function"),
        ...[
            undefined,
            "https://external.invalid/assets/dxcc-0-79NMQeoG.js",
            `${window.location.origin}/assets/dxcc-0-79NMQeoG.js?partial=1`,
        ].map(source_url =>
            load_error("Unexpected end of script", { name: "SyntaxError", source_url }),
        ),
    ]) {
        const load = vi.fn().mockRejectedValue(error);
        await render_module(load);
        expect(screen.queryByRole("alert")).not.toBeNull();
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        expect(load).toHaveBeenCalledOnce();
        cleanup();
    }
    expect(diagnostics.record).not.toHaveBeenCalled();
});

it("keeps recovery evidence with a fresh check queued behind a periodic check", async () => {
    let finish_periodic;
    detection.check
        .mockReturnValueOnce(new Promise(resolve => (finish_periodic = resolve)))
        .mockImplementation(same_build);
    await render_module(vi.fn().mockRejectedValue(load_error()));
    expect(detection.check).toHaveBeenCalledOnce();
    await act(async () => finish_periodic(null));
    await act(() => vi.advanceTimersByTimeAsync(7500));
    expect(diagnostics.record).toHaveBeenCalledExactlyOnceWith(
        expect.any(Error),
        expect.objectContaining({ probed_entry: "/assets/current.js", probe_reason: "same_entry" }),
    );
});

it("reports detection and manual refresh without delaying navigation", async () => {
    websocket.current = { readyState: 1, send: websocket.send };
    detection.check.mockResolvedValue({
        current_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    const navigate = vi.fn();
    render_provider({ navigate });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(websocket.send).toHaveBeenCalledWith("ui_refresh", {
        event: "detected",
        blocker: "none",
    });

    act(() => Consumer.refresh.manual_reload());
    expect(websocket.send).toHaveBeenCalledWith("ui_refresh", {
        event: "manual_reload",
        blocker: "none",
    });
    expect(navigate).toHaveBeenCalledTimes(1);
});

it("reports blocked and automatic refresh evaluations", async () => {
    websocket.current = { readyState: 1, send: websocket.send };
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    detection.check.mockResolvedValue({
        current_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    const navigate = vi.fn();
    render(
        <UiRefreshProvider navigate={navigate}>
            <Blocker active={true} />
            <Consumer />
        </UiRefreshProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(60 * 60 * 1000));
    expect(websocket.send).toHaveBeenCalledWith("ui_refresh", {
        event: "blocked",
        blocker: "modal",
    });
    expect(navigate).not.toHaveBeenCalled();

    cleanup();
    websocket.send.mockClear();
    detection.check.mockResolvedValue({
        current_entry: "/assets/current.js",
        target_entry: "/assets/newest.js",
    });
    render_provider({ navigate });
    await act(() => vi.advanceTimersByTimeAsync(0));
    act(() => Consumer.refresh.automatic_reload());
    expect(websocket.send).toHaveBeenCalledWith("ui_refresh", {
        event: "auto_reload",
        blocker: "none",
    });
    expect(navigate).toHaveBeenCalledTimes(1);
});

it("waits for an active build check before automatically refreshing", async () => {
    let finish_check;
    detection.check
        .mockResolvedValueOnce({
            current_entry: "/assets/current.js",
            target_entry: "/assets/next.js",
        })
        .mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    finish_check = resolve;
                }),
        );
    const navigate = vi.fn();
    render_provider({ navigate });
    await act(() => vi.advanceTimersByTimeAsync(0));

    await act(() => vi.advanceTimersByTimeAsync(60 * 60 * 1000));
    expect(detection.check).toHaveBeenCalledTimes(2);
    expect(navigate).not.toHaveBeenCalled();

    await act(async () => finish_check(null));
    expect(navigate).toHaveBeenCalledTimes(1);
});

it("automatically refreshes a visible page after one hour without activity", async () => {
    detection.check.mockResolvedValue({
        current_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    const navigate = vi.fn();
    render_provider({ navigate });
    await act(() => vi.advanceTimersByTimeAsync(0));

    await act(() => vi.advanceTimersByTimeAsync(60 * 60 * 1000 - 1));
    expect(navigate).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(navigate).toHaveBeenCalledTimes(1);
});

it("ignores synthetic interaction when calculating inactivity", async () => {
    detection.check.mockResolvedValue({
        current_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    const navigate = vi.fn();
    render_provider({ navigate });
    await act(() => vi.advanceTimersByTimeAsync(0));
    await act(() => vi.advanceTimersByTimeAsync(59 * 60 * 1000));
    act(() => window.dispatchEvent(new Event("pointerdown")));
    await act(() => vi.advanceTimersByTimeAsync(60 * 1000));
    expect(navigate).toHaveBeenCalledTimes(1);
});

it("checks and refreshes immediately when an updated page becomes hidden", async () => {
    detection.check.mockResolvedValueOnce(null).mockResolvedValueOnce({
        current_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const navigate = vi.fn();
    render_provider({ navigate });
    await act(() => vi.advanceTimersByTimeAsync(0));

    visibility.mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(detection.check).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenCalledTimes(1);
});

it("requires manual recovery after the target was already attempted", async () => {
    sessionStorage.setItem("holycluster_ui_last_auto_target", "/assets/next.js");
    detection.check.mockResolvedValue({
        current_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const navigate = vi.fn();
    render_provider({ navigate });
    await act(() => vi.advanceTimersByTimeAsync(0));

    visibility.mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(navigate).not.toHaveBeenCalled();
    expect(Consumer.refresh.manual_required).toBe(true);
});

it("waits another hour after a blocker clears", async () => {
    detection.check.mockResolvedValue({
        current_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    const navigate = vi.fn();
    const view = render(
        <UiRefreshProvider navigate={navigate}>
            <Blocker active={true} />
            <Consumer />
        </UiRefreshProvider>,
    );
    await act(() => vi.advanceTimersByTimeAsync(60 * 60 * 1000));
    expect(navigate).not.toHaveBeenCalled();

    view.rerender(
        <UiRefreshProvider navigate={navigate}>
            <Blocker active={false} />
            <Consumer />
        </UiRefreshProvider>,
    );
    expect(navigate).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(60 * 60 * 1000));
    expect(navigate).toHaveBeenCalledTimes(1);
});

it("records a manual navigation marker without consuming the automatic attempt", async () => {
    detection.check.mockResolvedValue({
        current_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    const navigate = vi.fn();
    render_provider({ navigate });
    await act(() => vi.advanceTimersByTimeAsync(0));

    act(() => Consumer.refresh.manual_reload());
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem("holycluster_ui_navigation"))).toEqual({
        source_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    expect(sessionStorage.getItem("holycluster_ui_last_auto_target")).toBeNull();
});

it("requires storage for automatic navigation but still allows manual reload", async () => {
    detection.check.mockResolvedValue({
        current_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    const navigate = vi.fn();
    render_provider({ navigate });
    await act(() => vi.advanceTimersByTimeAsync(0));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("Storage blocked");
    });

    act(() => expect(Consumer.refresh.automatic_reload()).toBe(false));
    expect(navigate).not.toHaveBeenCalled();
    act(() => Consumer.refresh.manual_reload());
    expect(navigate).toHaveBeenCalledTimes(1);
});

it("allows only one automatic navigation for a target", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    detection.check.mockResolvedValue({
        current_entry: "/assets/current.js",
        target_entry: "/assets/next.js",
    });
    const navigate = vi.fn();
    render_provider({ navigate });
    await act(() => vi.advanceTimersByTimeAsync(0));

    act(() => {
        expect(Consumer.refresh.automatic_reload()).toBe(true);
        expect(Consumer.refresh.automatic_reload()).toBe(false);
    });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem("holycluster_ui_last_auto_target")).toBe("/assets/next.js");
});

it("reports and clears a navigation outcome when the transport is ready", async () => {
    sessionStorage.setItem(
        "holycluster_ui_navigation",
        JSON.stringify({
            source_entry: "/assets/old.js",
            target_entry: "/assets/current.js",
        }),
    );
    websocket.current = { readyState: 1, send: websocket.send };
    detection.check.mockResolvedValue(null);
    render(
        <StrictMode>
            <UiRefreshProvider>
                <Consumer />
            </UiRefreshProvider>
        </StrictMode>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(websocket.send).toHaveBeenCalledTimes(1);
    expect(websocket.send).toHaveBeenCalledWith("ui_refresh", {
        event: "loaded_target",
        blocker: "none",
    });
    expect(sessionStorage.getItem("holycluster_ui_navigation")).toBeNull();
});

it.each([
    ["/assets/current.js", "target_mismatch"],
    ["/assets/old.js", "loaded_target"],
])("classifies a pending navigation from %s as %s", (source_entry, event) => {
    sessionStorage.setItem(
        "holycluster_ui_navigation",
        JSON.stringify({ source_entry, target_entry: "/assets/next.js" }),
    );
    detection.check.mockResolvedValue(null);
    render_provider();
    expect(Consumer.refresh.navigation_outcome).toEqual({ event, blocker: "none" });
});

it("checks once during Strict Mode setup", async () => {
    detection.check.mockResolvedValue(null);
    render(
        <StrictMode>
            <UiRefreshProvider>
                <Consumer />
            </UiRefreshProvider>
        </StrictMode>,
    );
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(detection.check).toHaveBeenCalledTimes(1);
});

it("checks immediately and once per hour without overlapping checks", async () => {
    let finish_first;
    detection.check
        .mockReturnValueOnce(new Promise(resolve => (finish_first = resolve)))
        .mockResolvedValue(null);

    render_provider();
    expect(detection.check).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(60 * 60 * 1000));
    expect(detection.check).toHaveBeenCalledTimes(1);

    await act(async () => finish_first(null));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(detection.check).toHaveBeenCalledTimes(2);
});

it("keeps checking while an update is pending and replaces its target", async () => {
    detection.check
        .mockResolvedValueOnce({
            current_entry: "/assets/current.js",
            target_entry: "/assets/next.js",
        })
        .mockResolvedValueOnce({
            current_entry: "/assets/current.js",
            target_entry: "/assets/newest.js",
        });

    render_provider({ navigate: vi.fn() });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(Consumer.refresh.target_entry).toBe("/assets/next.js");

    await act(() => vi.advanceTimersByTimeAsync(60 * 60 * 1000));
    expect(Consumer.refresh.target_entry).toBe("/assets/newest.js");
});

it("checks on the online event only after a failed check", async () => {
    detection.check.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(null);
    render_provider();
    await act(() => vi.advanceTimersByTimeAsync(0));

    act(() => window.dispatchEvent(new Event("online")));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(detection.check).toHaveBeenCalledTimes(2);

    act(() => window.dispatchEvent(new Event("online")));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(detection.check).toHaveBeenCalledTimes(2);
});

it("checks immediately when the document becomes hidden", async () => {
    detection.check.mockResolvedValue(null);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    render_provider();
    await act(() => vi.advanceTimersByTimeAsync(0));

    visibility.mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(detection.check).toHaveBeenCalledTimes(2);
});

it("does not check when navigation makes the document hidden", async () => {
    detection.check.mockResolvedValue(null);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    render_provider();
    await act(() => vi.advanceTimersByTimeAsync(0));

    act(() => window.dispatchEvent(new Event("holycluster:ui-navigation")));
    visibility.mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(detection.check).toHaveBeenCalledTimes(1);
});

it("performs a fresh hidden check after an older check completes", async () => {
    let finish_first;
    detection.check
        .mockReturnValueOnce(new Promise(resolve => (finish_first = resolve)))
        .mockResolvedValue(null);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    render_provider();

    visibility.mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(detection.check).toHaveBeenCalledTimes(1);

    await act(async () => finish_first(null));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(detection.check).toHaveBeenCalledTimes(2);
});
