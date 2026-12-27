import { expect, test } from "./fixtures/tour.js";

for (const translated of ["before the click", "while sending"]) {
    test(`submits a spot when the submit button is translated ${translated}`, async ({ page }) => {
        let websocket;
        let submitted;
        const submission = new Promise(resolve => {
            submitted = resolve;
        });
        await page.routeWebSocket("**/ws", socket => {
            websocket = socket;
            socket.onMessage(message => {
                if (JSON.parse(message).type === "submit") submitted();
            });
        });
        await page.setViewportSize({ width: 1800, height: 1000 });
        await page.goto("/");

        await page.locator('[data-tour="top-bar-submit-spot"]').click();
        const dialog = page.locator('[data-tour="submit-spot-modal"]');
        const inputs = dialog.locator("input");
        await inputs.nth(0).fill("K1TEST");
        await inputs.nth(1).fill("JA1XYZ");
        await inputs.nth(2).fill("14074");
        const submit = dialog.getByRole("button", { name: "Submit" });
        await submit.evaluate(button => {
            // Page translators can replace the whole content of an element.
            window.__translate_submit_button = () => {
                const translation = document.createElement("font");
                translation.setAttribute("_mstmutation", "1");
                translation.textContent = "Enviar";
                button.replaceChildren(translation);
            };
        });
        const apply = dialog.locator('[data-tour="modal-apply-button"]');
        if (translated === "before the click") {
            await page.evaluate(() => window.__translate_submit_button());
        }
        await apply.click();
        await submission;
        await expect(apply).toBeDisabled();

        if (translated === "while sending") {
            await expect(dialog.locator("svg.animate-spin")).toBeVisible();
            await page.evaluate(() => window.__translate_submit_button());
        }
        websocket.send(JSON.stringify({ type: "submit", status: "success" }));

        await expect(page.getByText("Spot submitted successfully!")).toBeVisible();
        await expect(dialog).toHaveCount(0);
        await expect(page.locator('[data-tour="map-canvas"]')).toBeVisible();
    });
}
