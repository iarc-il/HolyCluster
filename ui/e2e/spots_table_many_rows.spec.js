import { expect, test } from "./fixtures/browser.js";

const SPOT_COUNT = 500;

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

function history_spots(start_time, end_time) {
    return Array.from({ length: SPOT_COUNT }, (_, index) => ({
        time: start_time + 1 + (index % (end_time - start_time - 2)),
        spotter_callsign: `S${index}BNC`,
        dx_callsign: `D${index}BNC`,
        freq: 14.074,
        band: 20,
        mode: "FT8",
        dx_dxcc_code: 339,
        spotter_dxcc_code: 291,
        dx_continent: "AS",
        spotter_continent: "NA",
        dx_loc: [139.69, 35.68],
        spotter_loc: [-71.06, 42.36],
        comment: "bench spot",
    }));
}

test("shows hundreds of history spots in the table without freezing the page", async ({ page }) => {
    let initial_start = null;

    await page.addInitScript(profile_store => {
        localStorage.clear();
        sessionStorage.clear();
        localStorage.setItem("first_launch", "false");
        localStorage.setItem("active_view", "0");
        localStorage.setItem("mobile_tab", JSON.stringify("map"));
        localStorage.setItem("profiles", JSON.stringify(profile_store));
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

            if (request.event === "spots") {
                if (initial_start === null) initial_start = request.start_time;
                const is_initial = request.start_time === initial_start;
                websocket.send(
                    JSON.stringify({
                        version: 1,
                        type: "history",
                        event: "spots",
                        start_time: request.start_time,
                        end_time: request.end_time,
                        spots: {
                            spots: is_initial
                                ? history_spots(request.start_time, request.end_time)
                                : [],
                        },
                    }),
                );
                return;
            }

            websocket.send(
                JSON.stringify({
                    version: 1,
                    type: "history",
                    event: "propagation",
                    start_time: request.start_time,
                    end_time: request.end_time,
                    metrics: {},
                }),
            );
        });
    });

    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto("/");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    const get_layout_count = async () => {
        const { metrics } = await cdp.send("Performance.getMetrics");
        return metrics.find(metric => metric.name === "LayoutCount").value;
    };
    const layouts_before = await get_layout_count();
    await page.locator("[data-tour='map-history-toggle']").click();

    await expect(page.locator("[data-spot-id]")).toHaveCount(SPOT_COUNT);

    // Text still shrinks to fit its column
    const callsign_cell = page
        .locator("[data-spot-id]")
        .first()
        .locator("td", { hasText: "BNC" })
        .nth(0);
    await expect
        .poll(
            () =>
                callsign_cell.evaluate(cell => {
                    const text = cell.querySelector("a").parentElement;
                    const container = text.parentElement;
                    return {
                        fits: text.scrollWidth <= container.clientWidth,
                        shrunk: Number.parseFloat(text.style.fontSize) < 14,
                    };
                }),
            { timeout: 30000 },
        )
        .toEqual({ fits: true, shrunk: true });

    // Fitting each row's text separately used to force a layout of the whole table per
    // measurement (minutes of frozen page at 1000 spots). Count layouts rather than time
    // so the check does not depend on how fast the machine is.
    const layouts = (await get_layout_count()) - layouts_before;
    expect(layouts).toBeLessThan(SPOT_COUNT);
});
