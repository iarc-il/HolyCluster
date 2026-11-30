import { expect, test } from "./fixtures/tour.js";

// Spots are the only thing drawn on the top canvas by default, so any opaque
// pixel there is on a spot's arc or marker.
function find_spot_points(page) {
    return page.evaluate(() => {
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
}

test("clicking a spot on the map pins it, also after the view changed", async ({ page }) => {
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto("/");
    const map = page.locator('[data-tour="map-canvas"]');
    await expect(map).toBeVisible();
    await expect(page.locator("tbody [data-spot-id]").first()).toBeVisible();

    const box = await map.boundingBox();
    const pinned_rows = page.locator('tbody [data-pinned="true"]');
    await expect(pinned_rows).toHaveCount(0);

    // Hover a spot first so the hit map is built for the initial view.
    const before_points = await find_spot_points(page);
    expect(before_points.length).toBeGreaterThan(0);
    const [before_x, before_y] = before_points[Math.floor(before_points.length / 2)];
    await page.mouse.move(box.x + before_x, box.y + before_y);

    // Zoom, wait for the redraws to settle, then the hit map must follow the new view.
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(800);

    const points = await find_spot_points(page);
    expect(points.length).toBeGreaterThan(0);
    const [x, y] = points[Math.floor(points.length / 2)];
    await page.mouse.move(box.x + x, box.y + y);
    await page.mouse.click(box.x + x, box.y + y);
    await expect(pinned_rows).toHaveCount(1);
});
