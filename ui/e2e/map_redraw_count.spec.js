import { expect, test } from "./fixtures/tour.js";

async function count_redraws(page) {
    const rows = await page.evaluate(() => window.__mapProfile.snapshot());
    const count = metric => rows.find(row => row.metric === metric)?.count ?? 0;
    return { full: count("do_redraw.full") };
}

// A fixed radius keeps the drag from also changing the auto radius, which is a different view.
const PROFILE_STORE = {
    version: 1,
    active_profile_name: "Default",
    profiles: [
        { name: "Default", data: { map_view: { auto_radius: false, radius_in_km: 10000 } } },
    ],
};

async function open_map(page) {
    await page.addInitScript(store => {
        if (!localStorage.getItem("profiles")) {
            localStorage.setItem("profiles", JSON.stringify(store));
        }
    }, PROFILE_STORE);
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto("/?profileMap=1");
    const map = page.locator('[data-tour="map-canvas"]');
    await expect(map).toBeVisible();
    await expect(page.locator("tbody [data-spot-id]").first()).toBeVisible();
    await page.waitForTimeout(1000);
    const box = await map.boundingBox();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test("releasing a map drag draws the full map once", async ({ page }) => {
    const { x, y } = await open_map(page);
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let step = 1; step <= 10; step++) await page.mouse.move(x + step * 8, y + step * 2);
    await page.evaluate(() => window.__mapProfile.reset());
    await page.mouse.up();
    await page.waitForTimeout(1000);
    const { full } = await count_redraws(page);
    expect(full).toBe(1);
});
