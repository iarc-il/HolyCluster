import { browser_type, client_type, is_mobile_client } from "@/utils/client_type.js";
import { expect, it } from "vitest";

it("classifies mobile user agents", () => {
    expect(client_type({ userAgent: "Firefox Android" })).toBe("mobile");
    expect(client_type({ userAgent: "iPad" })).toBe("mobile");
});

it("classifies desktop-style iPadOS user agents as mobile", () => {
    expect(
        is_mobile_client({
            userAgent:
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
            maxTouchPoints: 5,
        }),
    ).toBe(true);
});

it("uses user-agent client hints when available", () => {
    expect(
        is_mobile_client({
            userAgent: "Desktop Browser",
            userAgentData: { mobile: true },
        }),
    ).toBe(true);
});

it("classifies other user agents as desktop", () => {
    expect(client_type({ userAgent: "Desktop Browser" })).toBe("desktop");
});

it.each([
    ["Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36", "chrome"],
    ["Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0", "edge"],
    ["Mozilla/5.0 Firefox/132.0", "firefox"],
    ["Mozilla/5.0 Version/18.0 Safari/605.1.15", "safari"],
    ["Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0", "opera"],
    [
        "Mozilla/5.0 (Linux; Android 10; K) SamsungBrowser/31.0 Chrome/148.0.0.0 Mobile Safari/537.36",
        "samsung",
    ],
    ["Mozilla/5.0 Chrome/130.0.0.0 YaBrowser/24.1.0.0 Safari/537.36", "yandex"],
    ["Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36 Vivaldi/6.9", "vivaldi"],
    [
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
        "other",
    ],
])("classifies browser families", (userAgent, expected) => {
    expect(browser_type({ userAgent })).toBe(expected);
});

it("uses browser brands before the user-agent fallback", () => {
    expect(
        browser_type({
            userAgent: "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
            userAgentData: { brands: [{ brand: "Microsoft Edge", version: "130" }] },
        }),
    ).toBe("edge");
    expect(
        browser_type({
            userAgent: "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
            userAgentData: { brands: [{ brand: "Chromium", version: "130" }] },
        }),
    ).toBe("other");
});

it.each([
    ["Opera", "opera"],
    ["Brave", "brave"],
    ["Samsung Internet", "samsung"],
    ["YaBrowser", "yandex"],
    ["Google Chrome", "chrome"],
])("classifies the %s brand", (brand, expected) => {
    expect(
        browser_type({
            userAgent: "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
            userAgentData: {
                brands: [
                    { brand: "Chromium", version: "130" },
                    { brand, version: "130" },
                ],
            },
        }),
    ).toBe(expected);
});

it("detects Brave when it hides its brand", () => {
    expect(
        browser_type({
            userAgent: "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
            userAgentData: { brands: [{ brand: "Chromium", version: "130" }] },
            brave: { isBrave: () => Promise.resolve(true) },
        }),
    ).toBe("brave");
});

it.each([
    "Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ShapBot/0.1.0",
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Spiderworld-LAB",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/130.0.0.0 Safari/537.36",
])("classifies %s as a bot", userAgent => {
    expect(browser_type({ userAgent })).toBe("bot");
});

it("classifies automated browsers as bots", () => {
    expect(
        browser_type({
            userAgent: "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
            userAgentData: { brands: [{ brand: "Google Chrome", version: "130" }] },
            webdriver: true,
        }),
    ).toBe("bot");
});

it("does not classify phone models ending in bot as bots", () => {
    expect(
        browser_type({
            userAgent:
                "Mozilla/5.0 (Linux; Android 12; CUBOT X70) Chrome/130.0.0.0 Mobile Safari/537.36",
        }),
    ).toBe("chrome");
});
