import { probe_module_asset } from "@/module_load_recovery.js";
import { moduleAsset, recordModuleRecovery } from "@/sentry.js";
import { lazy } from "react";

const RETRY_DELAYS_MS = [500, 2000, 5000];
const never = new Promise(() => {});

let page_recovery = null;
let retry_count = 0;
let last_offline;
let last_online;
const renew_failed = new Set();

window.addEventListener("offline", () => {
    last_offline = performance.now();
});
window.addEventListener("online", () => {
    last_online = performance.now();
});

// The refresh provider knows whether the page can move to another build.
export function set_page_recovery(recovery) {
    page_recovery = recovery;
    return () => {
        if (page_recovery === recovery) page_recovery = null;
    };
}

function same_origin_asset(value) {
    const asset = moduleAsset(value);
    return asset?.origin === "same_origin_asset_path" ? asset.path : null;
}

function is_truncated_module(error) {
    return (
        error?.name === "SyntaxError" &&
        error.message === "Unexpected end of script" &&
        typeof error.sourceURL === "string" &&
        !/[?#]/.test(error.sourceURL.replace(/\?retry=\d+$/, "")) &&
        same_origin_asset(error.sourceURL) !== null
    );
}

// For other errors, sourceURL names the script that raised the error.
function failed_asset(error) {
    return same_origin_asset(is_truncated_module(error) ? error.sourceURL : error.message);
}

function is_module_load_failure(error) {
    return (
        /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i.test(
            error?.message,
        ) || is_truncated_module(error)
    );
}

async function wait_to_retry(delay) {
    await new Promise(resolve => setTimeout(resolve, delay));
    if (!navigator.onLine) {
        await new Promise(resolve => window.addEventListener("online", resolve, { once: true }));
    }
}

async function retry_module(load, asset) {
    try {
        return await load();
    } catch (error) {
        if (!asset || !is_module_load_failure(error)) throw error;
    }
    // Chromium keeps a failed module for the life of the page, so it needs a new address.
    retry_count++;
    return await import(/* @vite-ignore */ `${asset}?retry=${retry_count}`);
}

function seconds_since(time) {
    return time === undefined ? undefined : Math.round((performance.now() - time) / 1000);
}

async function load_module(load) {
    let failure;
    try {
        return await load();
    } catch (error) {
        if (!is_module_load_failure(error)) throw error;
        failure = error;
    }

    const started = performance.now();
    const asset = failed_asset(failure);
    const evidence = {
        failure: is_truncated_module(failure) ? "webkit_truncated_module" : "dynamic_import",
        retries: 0,
    };
    if (await page_recovery?.update(evidence)) return never;

    for (const delay of RETRY_DELAYS_MS) {
        await wait_to_retry(delay);
        evidence.retries++;
        try {
            return await retry_module(load, asset);
        } catch (error) {
            if (!is_module_load_failure(error)) throw error;
        }
        if (asset) {
            Object.assign(evidence, await probe_module_asset(asset));
            // The server has the module, so only this page still holds the failure.
            if (evidence.asset_outcome === "loaded") break;
        }
    }

    if (await page_recovery?.update(evidence)) return never;
    if (evidence.asset_outcome === "loaded" && page_recovery?.reload(evidence)) return never;

    recordModuleRecovery(failure, {
        ...evidence,
        recovery_ms: Math.round(performance.now() - started),
        offline_s_ago: seconds_since(last_offline),
        online_s_ago: seconds_since(last_online),
    });
    page_recovery?.failed();
    throw failure;
}

export function lazy_module(load) {
    let Module;
    function renew() {
        Module = lazy(() =>
            load_module(load).catch(error => {
                renew_failed.add(renew);
                throw error;
            }),
        );
    }
    renew();
    return function LazyModule(props) {
        return <Module {...props} />;
    };
}

// React keeps the failure of a lazy component, so a new attempt needs a new component.
export function renew_failed_modules() {
    if (renew_failed.size === 0) return;
    for (const renew of renew_failed) renew();
    renew_failed.clear();
    page_recovery?.renewed();
}
