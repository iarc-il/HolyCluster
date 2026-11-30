import { expect, test } from "./fixtures/tour.js";

test("clicking a spot on the map pins it and clicking empty map does not", async ({ page }) => {
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto("/");
    const map = page.locator('[data-tour="map-canvas"]');
    await expect(map).toBeVisible();
    await expect(page.locator("tbody [data-spot-id]").first()).toBeVisible();

    // Spots are the only thing drawn on the top canvas by default, so any
    // opaque pixel there is on a spot's arc or marker.
    const spot_points = await page.evaluate(() => {
        const canvas = document.querySelectorAll('[data-tour="map-canvas"] canvas')[2];
        const scale = canvas.width / canvas.getBoundingClientRect().width;
        const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
        const points = [];
        for (let y = 0; y < canvas.height; y += 4) {
            for (let x = 0; x < canvas.width; x += 4) {
                if (data[(y * canvas.width + x) * 4 + 3] === 255) {
                    points.push([x / scale, y / scale]);
                }
            }
        }
        return points;
    });
    expect(spot_points.length).toBeGreaterThan(0);

    const box = await map.boundingBox();
    const pinned_rows = page.locator('tbody [data-pinned="true"]');
    await expect(pinned_rows).toHaveCount(0);

    // Clicking where nothing was drawn must not pin anything.
    await page.mouse.click(box.x + 3, box.y + 3);
    await expect(pinned_rows).toHaveCount(0);

    const [x, y] = spot_points[Math.floor(spot_points.length / 2)];
    await page.mouse.move(box.x + x, box.y + y);
    await page.mouse.click(box.x + x, box.y + y);
    await expect(pinned_rows).toHaveCount(1);
});
