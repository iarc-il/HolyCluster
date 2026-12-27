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

test.describe("after a failed redraw", () => {
    test.use({ allowed_browser_errors: [[/simulated redraw failure/], { scope: "test" }] });

    test("the next wheel zoom draws the map again", async ({ page }) => {
        const { x, y } = await open_map(page);
        await page.mouse.move(x, y);
        await page.waitForTimeout(300);
        await page.evaluate(() => {
            const clear = CanvasRenderingContext2D.prototype.clearRect;
            CanvasRenderingContext2D.prototype.clearRect = () => {
                CanvasRenderingContext2D.prototype.clearRect = clear;
                window.__redraw_failed = true;
                throw new Error("simulated redraw failure");
            };
        });
        await page.mouse.wheel(0, -100);
        await expect.poll(() => page.evaluate(() => window.__redraw_failed)).toBe(true);
        await page.waitForTimeout(1000);

        // Read before the settled zoom redraws the map through React.
        const drawn = await page.evaluate(
            ([client_x, client_y]) =>
                new Promise(resolve => {
                    window.__mapProfile.reset();
                    document.elementFromPoint(client_x, client_y).dispatchEvent(
                        new WheelEvent("wheel", {
                            deltaY: -100,
                            bubbles: true,
                            cancelable: true,
                        }),
                    );
                    requestAnimationFrame(() =>
                        resolve(
                            window.__mapProfile
                                .snapshot()
                                .some(row => row.metric === "do_redraw.full" && row.count > 0),
                        ),
                    );
                }),
            [x, y],
        );
        expect(drawn).toBe(true);
    });
});

test.describe("after a failed redraw on a high density screen", () => {
    test.use({
        deviceScaleFactor: 2,
        allowed_browser_errors: [[/simulated draw failure/], { scope: "test" }],
    });

    test("the map keeps its scale", async ({ page }) => {
        const { x, y } = await open_map(page);
        await page.mouse.move(x, y);
        await page.waitForTimeout(300);
        await page.evaluate(() => {
            window.__map_scales = [];
            window.__draw_failed = false;
            const fill = CanvasRenderingContext2D.prototype.fill;
            CanvasRenderingContext2D.prototype.fill = function (...args) {
                // Only the map cache draws are wanted, and it is not in the document.
                if (this.canvas.isConnected) return fill.apply(this, args);
                if (!window.__draw_failed) {
                    window.__draw_failed = true;
                    throw new Error("simulated draw failure");
                }
                window.__map_scales.push(this.getTransform().a);
                return fill.apply(this, args);
            };
        });
        await page.mouse.wheel(0, -100);
        await expect.poll(() => page.evaluate(() => window.__draw_failed)).toBe(true);
        await page.mouse.wheel(0, -100);
        await expect.poll(() => page.evaluate(() => window.__map_scales.length)).toBeGreaterThan(0);
        await page.waitForTimeout(500);
        expect(await page.evaluate(() => [...new Set(window.__map_scales)])).toEqual([2]);
    });
});
