export function is_ios_client(navigator_object = window.navigator) {
    return (
        /iPhone|iPad|iPod/i.test(navigator_object.userAgent) ||
        (/Macintosh/i.test(navigator_object.userAgent) && navigator_object.maxTouchPoints > 1)
    );
}

export function is_mobile_client(navigator_object = window.navigator) {
    return (
        navigator_object.userAgentData?.mobile === true ||
        /Android/i.test(navigator_object.userAgent) ||
        is_ios_client(navigator_object)
    );
}

export function client_type(navigator_object = window.navigator) {
    return is_mobile_client(navigator_object) ? "mobile" : "desktop";
}

const BRAND_FAMILIES = [
    ["edge", "edge"],
    ["opera", "opera"],
    ["brave", "brave"],
    ["samsung", "samsung"],
    ["yabrowser", "yandex"],
    ["google chrome", "chrome"],
];

const USER_AGENT_FAMILIES = [
    [/EdgA|EdgiOS|Edg\//i, "edge"],
    [/OPR|Opera/i, "opera"],
    [/SamsungBrowser/i, "samsung"],
    [/YaBrowser/i, "yandex"],
    [/Vivaldi/i, "vivaldi"],
    [/Firefox|FxiOS/i, "firefox"],
    [/Chrome|CriOS/i, "chrome"],
    [/Safari/i, "safari"],
];

// Only matches crawlers that identify themselves; "bot/" avoids phone models like CUBOT
const BOT_PATTERN = /bot\/|spider|crawl|headless/i;

export function browser_type(navigator_object = window.navigator) {
    if (navigator_object.webdriver || BOT_PATTERN.test(navigator_object.userAgent)) return "bot";
    const brands =
        navigator_object.userAgentData?.brands?.map(({ brand }) => brand.toLowerCase()) ?? [];
    // Brave hides its brand in some versions but always exposes navigator.brave
    if (navigator_object.brave) return "brave";
    if (brands.length > 0) {
        const match = BRAND_FAMILIES.find(([brand]) => brands.some(name => name.includes(brand)));
        return match?.[1] ?? "other";
    }

    const match = USER_AGENT_FAMILIES.find(([pattern]) => pattern.test(navigator_object.userAgent));
    return match?.[1] ?? "other";
}
