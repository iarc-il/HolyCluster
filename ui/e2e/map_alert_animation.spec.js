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

// Alpha values of the map canvases from `first` up to `last`, composited. The canvases are the map
// (0), VOACAP (1), spots (2) and then the layers above the spots.
function snapshot_canvases(page, first, last) {
    return page.evaluate(
        ([first, last]) => {
            const canvases = [
                ...document.querySelectorAll('[data-tour="map-canvas"] canvas'),
            ].slice(first, last);
            const { width, height } = canvases[0];
            const scratch = document.createElement("canvas");
            scratch.width = width;
            scratch.height = height;
            const ctx = scratch.getContext("2d", { willReadFrequently: true });
            for (const canvas of canvases) ctx.drawImage(canvas, 0, 0);
            const { data } = ctx.getImageData(0, 0, width, height);
            return Array.from({ length: width * height }, (_, i) => data[i * 4 + 3]);
        },
        [first, last],
    );
}

function count_changed(frames) {
    let changed = 0;
    for (let i = 0; i < frames[0].length; i++) {
        if (frames.some(frame => frame[i] !== frames[0][i])) changed++;
    }
    return changed;
}

test("alerted spots animate without redrawing the other spots", async ({ page }) => {
    await page.addInitScript(profile_store => {
        localStorage.setItem("profiles", JSON.stringify(profile_store));
    }, PROFILE_STORE);
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto("/");
    await expect(page.locator('[data-tour="map-canvas"]')).toBeVisible();
    await expect(page.locator("tbody [data-spot-id]").first()).toBeVisible();

    const all_frames = [];
    const spots_frames = [];
    for (let i = 0; i < 4; i++) {
        await page.waitForTimeout(250);
        all_frames.push(await snapshot_canvases(page, 2));
        spots_frames.push(await snapshot_canvases(page, 2, 3));
    }

    const opaque = all_frames[0].filter(alpha => alpha > 0).length;
    const changed = count_changed(all_frames);

    // The dashed line of the alerted spot moves between frames...
    expect(changed).toBeGreaterThan(50);
    // ...while the five other spots (most of what is drawn) do not.
    expect(opaque - changed).toBeGreaterThan(changed);
    // The spots canvas itself holds the other spots and is not redrawn by the animation.
    expect(spots_frames[0].some(alpha => alpha > 0)).toBe(true);
    expect(count_changed(spots_frames)).toBe(0);
});
