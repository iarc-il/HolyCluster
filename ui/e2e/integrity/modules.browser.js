import { readFile, readdir } from "node:fs/promises";
import { expect, test, testWithBrowserErrors } from "../fixtures/browser.js";

const missing_module =
    /^console: Failed to load resource: the server responded with a status of 404 \(Not Found\)$/;

const html = await readFile(new URL("../../dist/integrity/index.html", import.meta.url), "utf8");
const entry = html.match(/<script type="module"[^>]*src="([^"]+)"/)[1];
const stale_html = html.replaceAll(entry, "/assets/obsolete.js");

test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.addInitScript(() => localStorage.setItem("first_launch", "false"));
    await page.route(/https:\/\//, route =>
        route.fulfill({
            status: 200,
            contentType:
                route.request().resourceType() === "stylesheet"
                    ? "text/css"
                    : "application/javascript",
            body: "",
        }),
    );
    await page.routeWebSocket(/\/(ws|radio|spots_ws|submit_spot)$/, () => {});
    for (const endpoint of ["propagation", "dxpeditions", "history", "voacap"]) {
        await page.route(`**/${endpoint}*`, route =>
            route.fulfill({
                contentType: "application/json",
                body: endpoint === "propagation" ? "null" : "[]",
            }),
        );
    }
});

async function serve(page, { fresh = html, storage = true } = {}) {
    let documents = 0;
    let probes = 0;
    if (!storage) {
        await page.addInitScript(() => {
            Object.defineProperty(window, "sessionStorage", {
                get() {
                    throw new Error("Storage blocked");
                },
            });
        });
    }
    await page.route("**/assets/obsolete.js", route => route.fulfill({ status: 404, body: "" }));
    await page.route("**/", route => {
        if (route.request().resourceType() === "document") {
            documents++;
            return route.fulfill({
                contentType: "text/html",
                body: documents === 1 ? stale_html : html,
            });
        }
        probes++;
        return fresh === null
            ? route.abort()
            : route.fulfill({ contentType: "text/html", body: fresh });
    });
    return { documents: () => documents, probes: () => probes };
}

testWithBrowserErrors(
    "recovers an obsolete initial module before the app can start",
    [missing_module],
    async ({ page }) => {
        const counts = await serve(page);
        await page.goto("/");
        await expect.poll(counts.documents).toBe(2);
        await expect(page.locator('[data-tour="about-trigger"]')).toBeAttached();
        await expect.poll(counts.probes).toBe(2);
    },
);

for (const [name, options] of [
    ["same broken build", { fresh: stale_html }],
    ["offline probe", { fresh: null }],
    ["unavailable session storage", { storage: false }],
]) {
    testWithBrowserErrors(
        `does not reload with ${name}`,
        name === "offline probe"
            ? [
                  missing_module,
                  /^console: Failed to load resource: (?:net::ERR_FAILED|Load failed)$/,
              ]
            : [missing_module],
        async ({ page }) => {
            const counts = await serve(page, options);
            await page.goto("/");
            await page.waitForTimeout(700);
            expect(counts.documents()).toBe(1);
            expect(counts.probes()).toBe(options.storage === false ? 0 : 1);
        },
    );
}

testWithBrowserErrors(
    "recovers a failed lazy module once and stops on a broken target build",
    [
        missing_module,
        /^console: TypeError: (?:Cannot read properties of undefined \(reading 'default'\)|can't access property "default", .+ is undefined|undefined is not an object \(evaluating '.+\.default'\))(?:\n|$)/,
    ],
    async ({ page }) => {
        let documents = 0;
        let probes = 0;
        const obsolete_metadata = stale_html.replace(
            /(<script type="module"[^>]*src=")[^"]+/,
            `$1${entry}`,
        );
        await page.route("**/assets/Addons-*.js", route =>
            route.fulfill({ status: 404, body: "" }),
        );
        await page.route("**/addons", route => {
            const document = route.request().resourceType() === "document";
            if (document) documents++;
            else probes++;
            return route.fulfill({
                contentType: "text/html",
                body: document && documents === 1 ? obsolete_metadata : html,
            });
        });
        await page.goto("/addons");
        await expect.poll(() => documents).toBe(2);
        await expect.poll(() => probes).toBeGreaterThanOrEqual(2);
        await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();
        await page.waitForTimeout(700);
        expect(documents).toBe(2);
    },
);

testWithBrowserErrors(
    "recovers a truncated lazy module reported by WebKit",
    [
        /^console: SyntaxError: Unexpected end of script(?:\n|$)/,
        /^console: TypeError: (?:Cannot read properties of undefined \(reading 'default'\)|can't access property "default", .+ is undefined|undefined is not an object \(evaluating '.+\._result\.default'\))(?:\n|$)/,
    ],
    async ({ page, browserName }) => {
        test.skip(browserName !== "webkit", "WebKit reports the production error signature");
        let documents = 0;
        let probes = 0;
        let finish_startup_probe;
        const startup_probe = new Promise(resolve => {
            finish_startup_probe = resolve;
        });
        const obsolete_metadata = stale_html.replace(
            /(<script type="module"[^>]*src=")[^"]+/,
            `$1${entry}`,
        );
        await page.route("**/assets/Addons-*.js", async route => {
            await startup_probe;
            await route.fulfill({
                contentType: "application/javascript",
                body: "export const incomplete = {",
            });
        });
        await page.route("**/addons", async route => {
            const document = route.request().resourceType() === "document";
            if (document) documents++;
            else probes++;
            await route.fulfill({
                contentType: "text/html",
                body: document
                    ? documents === 1
                        ? obsolete_metadata
                        : html
                    : probes === 1
                      ? obsolete_metadata
                      : html,
            });
            if (!document && probes === 1) finish_startup_probe();
        });

        await page.goto("/addons");
        await expect.poll(() => documents).toBe(2);
        await expect.poll(() => probes).toBeGreaterThanOrEqual(2);
        await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();
    },
);

test("runs release-note JSX in the production module graph", async ({ page }) => {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto("/");
    await page.locator('[data-tour="about-trigger"]').click();
    await page.locator('[data-tour="about-tab-release-notes"]').click();
    await expect(page.getByText("The winner is")).toBeVisible();
    expect(errors).toEqual([]);
});

// A cycle lets app-core report an error before the reporting chunk is initialized.
test("loads the error reporting chunk before the application code", async () => {
    const assets = new URL("../../dist/integrity/assets/", import.meta.url);
    const reporting = (await readdir(assets)).filter(name => /^vendor-sentry-.*\.js$/.test(name));
    expect(reporting).toHaveLength(1);
    const source = await readFile(new URL(reporting[0], assets), "utf8");
    expect(source).toContain("vendor-react-");
    expect(source).not.toContain("app-core-");
});
