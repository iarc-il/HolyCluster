import { expect, test } from "./fixtures/tour.js";

test("starts and follows media queries without MediaQueryList.addEventListener", async ({
    page,
}) => {
    // Safari 13 only has addListener and removeListener.
    await page.addInitScript(() => {
        MediaQueryList.prototype.addEventListener = undefined;
        MediaQueryList.prototype.removeEventListener = undefined;
    });
    await page.setViewportSize({ width: 1800, height: 1000 });
    await page.goto("/");
    await expect(page.locator('[data-tour="map-canvas"]')).toBeVisible();
    await expect(page.locator('[data-tour="mobile-main-tab-explore"]')).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('[data-tour="mobile-main-tab-explore"]')).toBeVisible();
});
