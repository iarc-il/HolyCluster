import { expect, test } from "./fixtures/tour.js";

const PROFILE_STORE = {
    version: 1,
    active_profile_name: "Default",
    profiles: [
        {
            name: "Default",
            data: {
                callsign_filters: {
                    is_alert_filters_active: true,
                    is_show_only_filters_active: true,
                    is_hide_filters_active: true,
                    // Matches only the first tour spot ("CQ DX from Tokyo").
                    filters: [{ action: "alert", type: "comment", value: "CQ DX" }],
                },
            },
        },
    ],
};

// Composite of everything drawn above the base map (spots and any alert layer),
// as a list of alpha values.
function snapshot_spot_layers(page) {
    return page.evaluate(() => {
        const canvases = [...document.querySelectorAll('[data-tour="map-canvas"] canvas')].slice(2);
        const { width, height } = canvases[0];
        const scratch = document.createElement("canvas");
        scratch.width = width;
        scratch.height = height;
        const ctx = scratch.getContext("2d", { willReadFrequently: true });
        for (const canvas of canvases) ctx.drawImage(canvas, 0, 0);
        const { data } = ctx.getImageData(0, 0, width, height);
        return Array.from({ length: width * height }, (_, i) => data[i * 4 + 3]);
    });
}

test("alerted spots animate while the other spots stay drawn", async ({ page }) => {
    await page.addInitScript(profile_store => {
        localStorage.setItem("profiles", JSON.stringify(profile_store));
    }, PROFILE_STORE);
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto("/");
    await expect(page.locator('[data-tour="map-canvas"]')).toBeVisible();
    await expect(page.locator("tbody [data-spot-id]").first()).toBeVisible();

    const frames = [];
    for (let i = 0; i < 4; i++) {
        await page.waitForTimeout(250);
        frames.push(await snapshot_spot_layers(page));
    }

    const opaque = frames[0].filter(alpha => alpha > 0).length;
    let changed = 0;
    for (let i = 0; i < frames[0].length; i++) {
        if (frames.some(frame => frame[i] !== frames[0][i])) changed++;
    }

    // The dashed line of the alerted spot moves between frames...
    expect(changed).toBeGreaterThan(50);
    // ...while the five other spots (most of what is drawn) do not.
    expect(opaque - changed).toBeGreaterThan(changed);
});
