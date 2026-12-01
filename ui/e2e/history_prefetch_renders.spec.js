import { expect, test } from "./fixtures/browser.js";

const PROFILE_STORE = {
    version: 1,
    active_profile_name: "Default",
    profiles: [
        {
            name: "Default",
            data: {
                history: {
                    window_size_ms: 30 * 60 * 1000,
                    step_size_ms: 30 * 60 * 1000,
                    display_hours: 1,
                },
            },
        },
    ],
};

function history_spot(time) {
    return {
        time,
        spotter_callsign: "K1TEST",
        dx_callsign: "JA1HST",
        freq: 14.074,
        band: 20,
        mode: "FT8",
        dx_dxcc_code: 339,
        spotter_dxcc_code: 291,
        dx_continent: "AS",
        spotter_continent: "NA",
        dx_loc: [139.69, 35.68],
        spotter_loc: [-71.06, 42.36],
        comment: "Historical spot",
    };
}

test("prefetched history windows outside the selected range do not re-render the app", async ({
    page,
}) => {
    let history_spot_requests = 0;
    let initial_start = null;

    await page.addInitScript(profile_store => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem("first_launch", "false");
        localStorage.setItem("active_view", "0");
        localStorage.setItem("mobile_tab", JSON.stringify("map"));
        localStorage.setItem("profiles", JSON.stringify(profile_store));

        // React reports every commit to the devtools hook when one is present.
        // Count how often the data providers actually re-rendered: a component
        // that rendered gets a fresh hook state object, one that bailed out
        // keeps the previous one.
        const watched = ["SpotDataProvider", "RestDataProvider"];
        const last_state = {};
        window.__renders = Object.fromEntries(watched.map(name => [name, 0]));
        const find = (fiber, name) => {
            for (let f = fiber; f; f = f.sibling) {
                if (typeof f.type === "function" && f.type.name === name) return f;
                const found = find(f.child, name);
                if (found) return found;
            }
            return null;
        };
        window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
            supportsFiber: true,
            renderers: new Map(),
            inject: () => 1,
            onCommitFiberRoot: (_id, root) => {
                for (const name of watched) {
                    const fiber = find(root.current, name);
                    if (fiber && fiber.memoizedState !== last_state[name]) {
                        last_state[name] = fiber.memoizedState;
                        window.__renders[name] += 1;
                    }
                }
            },
            onCommitFiberUnmount: () => {},
            onPostCommitFiberRoot: () => {},
            checkDCE: () => {},
        };
    }, PROFILE_STORE);

    await page.route("**/propagation", route =>
        route.fulfill({ status: 200, contentType: "application/json", body: "null" }),
    );
    await page.route("**/dxpeditions", route =>
        route.fulfill({ status: 200, contentType: "application/json", body: "[]" }),
    );

    await page.routeWebSocket("**/ws", websocket => {
        websocket.send(
            JSON.stringify({
                version: 1,
                type: "radio",
                event: "status",
                status: "unavailable",
                catserver_version: "catserver-v2.0.0",
            }),
        );
        websocket.onMessage(message => {
            const request = JSON.parse(message);

            if (request.type === "spots" && request.action === "initial") {
                websocket.send(
                    JSON.stringify({ version: 1, type: "spots", event: "initial", spots: [] }),
                );
                return;
            }
            if (request.type !== "history") return;

            const base = {
                version: 1,
                type: "history",
                event: request.event,
                start_time: request.start_time,
                end_time: request.end_time,
            };
            if (request.event === "propagation") {
                websocket.send(JSON.stringify({ ...base, metrics: {} }));
                return;
            }

            history_spot_requests += 1;
            if (initial_start === null) initial_start = request.start_time;
            // Only the selected range has spots; every prefetched window is empty.
            const spots =
                request.start_time === initial_start ? [history_spot(request.start_time + 60)] : [];
            websocket.send(JSON.stringify({ ...base, spots: { spots } }));
        });
    });

    await page.goto("/");
    await page.locator("[data-tour='map-history-toggle']").click();
    await expect(page.getByText("JA1HST", { exact: true })).toBeVisible();
    const renders_start = await page.evaluate(() => window.__renders);
    const requests_start = history_spot_requests;
    // Fail loudly if the watched providers were not found in the fiber tree.
    for (const [name, count] of Object.entries(renders_start)) {
        expect(count, `${name} not found`).toBeGreaterThan(0);
    }

    // Wait for the prefetch chains to finish walking out to the cache bounds:
    // no new request for 2 s (4 polls). There is no simpler completion signal.
    let last_requests = -1;
    let stable_polls = 0;
    await expect
        .poll(
            async () => {
                stable_polls = history_spot_requests === last_requests ? stable_polls + 1 : 0;
                last_requests = history_spot_requests;
                await page.waitForTimeout(500);
                return stable_polls >= 4;
            },
            { timeout: 60000, intervals: [500] },
        )
        .toBe(true);

    const landed = history_spot_requests - requests_start;
    const renders_end = await page.evaluate(() => window.__renders);
    expect(landed).toBeGreaterThan(50);
    // Every prefetched window used to re-render the providers once or more.
    for (const name of Object.keys(renders_end)) {
        expect(renders_end[name] - renders_start[name], name).toBeLessThan(landed / 4);
    }
});
