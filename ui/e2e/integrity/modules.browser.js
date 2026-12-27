import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { expect, test, testWithBrowserErrors } from "../fixtures/browser.js";

const missing_module =
    /^console: Failed to load resource: the server responded with a status of 404 \(Not Found\)$/;
const failed_import =
    /^console: TypeError: (?:Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed)/;
const failed_request =
    /^console: (?:Failed to load resource: |.*(?:Load failed|due to access control checks))/;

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
    [missing_module, failed_import],
    async ({ page }) => {
        let documents = 0;
        let probes = 0;
        const obsolete_metadata = stale_html.replace(
            /(<script type="module"[^>]*src=")[^"]+/,
            `$1${entry}`,
        );
        await page.route("**/assets/Addons-*.js*", route =>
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
        await expect(page.getByRole("button", { name: "Reload" })).toBeVisible({ timeout: 12000 });
        await page.waitForTimeout(700);
        expect(documents).toBe(2);
    },
);

testWithBrowserErrors(
    "recovers a truncated lazy module reported by WebKit",
    [/^console: SyntaxError: Unexpected end of script(?:\n|$)/],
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
        await page.route("**/assets/Addons-*.js*", async route => {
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
        await expect(page.getByRole("button", { name: "Reload" })).toBeVisible({ timeout: 12000 });
    },
);

const map_chunk = (await readdir(new URL("../../dist/integrity/assets/", import.meta.url))).find(
    name => /^index-.*\.js$/.test(name) && !entry.endsWith(name),
);

const content_types = {
    css: "text/css",
    html: "text/html",
    js: "text/javascript",
    json: "application/json",
    svg: "image/svg+xml",
};

// WebKit keeps a request that Playwright aborts, so these tests drop real connections.
async function serve_with_drops(drops, run) {
    const state = { down: true, documents: 0, dropped: new Set() };
    const root = new URL("../../dist/integrity/", import.meta.url);
    const server = createServer(async (request, response) => {
        const { pathname } = new URL(request.url, "http://localhost");
        const name = pathname.split("/").pop();
        if (state.down && drops(name)) {
            state.dropped.add(name);
            request.socket.destroy();
            return;
        }
        if (pathname === "/" && request.headers["sec-fetch-dest"] === "document") {
            state.documents++;
        }
        try {
            const body = await readFile(new URL(`.${pathname}`, root)).catch(() => {
                if (pathname !== "/") throw new Error("missing");
                return html;
            });
            const type = pathname === "/" ? "html" : name.split(".").pop();
            response.setHeader("content-type", content_types[type] ?? "application/octet-stream");
            response.end(body);
        } catch {
            response.writeHead(404).end();
        }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
        await run(`http://127.0.0.1:${server.address().port}/`, state);
    } finally {
        server.closeAllConnections();
        server.close();
    }
}

const is_map_data = name => name.startsWith("dxcc-");

for (const [name, drops, documents] of [
    ["map", name => name === map_chunk, 1],
    // Chromium keeps a failed dependency, which only a reload can clear.
    ["map data", is_map_data, 2],
]) {
    testWithBrowserErrors(
        `loads the map after a dropped connection for the ${name}`,
        [failed_request],
        async ({ page, browserName }) => {
            test.skip(
                browserName === "webkit" && drops === is_map_data,
                "WebKit keeps a failed dependency even after a reload",
            );
            await serve_with_drops(drops, async (url, state) => {
                await page.goto(url);
                await expect.poll(() => state.dropped.size).toBeGreaterThan(0);
                await page.waitForTimeout(300);
                state.down = false;
                await expect(page.locator("canvas").first()).toBeVisible({ timeout: 20000 });
                await expect(page.getByText("Something went wrong")).toHaveCount(0);
                expect(state.documents).toBeLessThanOrEqual(documents);
            });
        },
    );
}

testWithBrowserErrors(
    "reloads at most once while the map data stays unavailable",
    [failed_request, failed_import],
    async ({ page }) => {
        await serve_with_drops(is_map_data, async (url, state) => {
            test.setTimeout(60000);
            await page.goto(url);
            await expect(page.getByText("Something went wrong")).toBeVisible({ timeout: 30000 });
            await page.waitForTimeout(700);
            expect(state.documents).toBeLessThanOrEqual(2);
        });
    },
);

testWithBrowserErrors(
    "loads the map with Try again after the connection returns",
    [failed_request, failed_import],
    async ({ page }) => {
        await serve_with_drops(
            name => name === map_chunk,
            async (url, state) => {
                test.setTimeout(60000);
                await page.goto(url);
                await expect(page.getByText("Something went wrong")).toBeVisible({
                    timeout: 30000,
                });
                state.down = false;
                await page.getByRole("button", { name: "Try again" }).click();
                await expect(page.locator("canvas").first()).toBeVisible({ timeout: 8000 });
                await expect(page.getByRole("button", { name: "Reload" })).toHaveCount(0);
                expect(state.documents).toBeLessThanOrEqual(2);
            },
        );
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
