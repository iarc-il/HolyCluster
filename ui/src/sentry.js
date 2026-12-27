import { isError, toError } from "@/utils/errors.js";
import * as Sentry from "@sentry/react";

import { get_user_id } from "@/utils/user_id.js";

const default_options = {
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT,
    release: import.meta.env.VITE_SENTRY_RELEASE,
};

// Error-local evidence prevents one operation from being attached to another failure.
const error_diagnostics = new WeakMap();
const dom_errors = new Set([
    "AbortError",
    "InvalidStateError",
    "TransactionInactiveError",
    "NotFoundError",
    "NotAllowedError",
    "SecurityError",
    "QuotaExceededError",
    "UnknownError",
    "VersionError",
    "ConstraintError",
    "DataError",
    "ReadOnlyError",
    "OperationError",
]);

export function annotateDiagnosticError(value, evidence) {
    const error = toError(value);
    const original_is_object =
        value !== null && ["object", "function"].includes(typeof value) && value !== error;
    const diagnostics = {
        ...(original_is_object ? error_diagnostics.get(value) : undefined),
        ...error_diagnostics.get(error),
        ...evidence,
    };
    error_diagnostics.set(error, diagnostics);
    if (original_is_object) error_diagnostics.set(value, diagnostics);
    return error;
}

function originalKind(value) {
    return isError(value) ? "error" : value === null ? "null" : typeof value;
}

function diagnosticPrimitive(value) {
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string") return value;
    return undefined;
}

function addPrimitiveBoundaryStacks(event, error, component_stack) {
    const values = event.exception?.values ?? [];
    const primary = values.at(-1) ?? {};
    const capture_frames = Sentry.defaultStackParser(error.stack ?? "").slice(-50);
    const component_frames = Sentry.defaultStackParser(component_stack ?? "").slice(-50);
    const capture = {
        ...primary,
        type: error.name,
        value: error.message,
        stacktrace: { frames: capture_frames },
    };
    const component = {
        type: `React ErrorBoundary ${error.name}`,
        value: error.message,
        stacktrace: { frames: component_frames },
    };
    return {
        ...event,
        exception: {
            ...event.exception,
            values: [component, ...values.slice(0, -1), capture],
        },
    };
}

export function recordBoundaryDiagnostics(scope, value, component_stack) {
    const error = toError(value);
    const evidence = {
        ...error_diagnostics.get(error),
        operation: error_diagnostics.get(error)?.operation ?? "react_boundary",
        boundary: true,
        component_stack: component_stack ? "present" : "absent",
    };
    error_diagnostics.set(error, evidence);
    if (!scope?.addEventProcessor) return error;

    scope.addEventProcessor(event => {
        const prepared = isError(value)
            ? event
            : addPrimitiveBoundaryStacks(event, error, component_stack);
        return {
            ...prepared,
            contexts: {
                ...prepared.contexts,
                diagnostic: {
                    ...prepared.contexts?.diagnostic,
                    ...evidence,
                    original_kind: originalKind(value),
                    original_value: diagnosticPrimitive(value),
                    original_stack:
                        isError(value) && typeof value.stack === "string" && value.stack.length
                            ? "present"
                            : "absent",
                    javascript_stack_origin: isError(value)
                        ? typeof value.stack === "string" && value.stack.length
                            ? "original"
                            : "absent"
                        : "synthetic_capture",
                    component_stack: component_stack ? "present" : "absent",
                },
            },
        };
    });
    return error;
}

function errorCategory(message, name) {
    if (
        typeof message === "string" &&
        /Failed to execute '(insertBefore|appendChild|removeChild)'|not a child of this node/.test(
            message,
        )
    )
        return "dom_tree_mutation";
    if (dom_errors.has(name)) return name;
    if (typeof message !== "string") return "unknown";
    if (
        /dynamically imported module|Loading (chunk|CSS chunk)|^Importing a module script failed\.$/.test(
            message,
        )
    )
        return "module_load";
    if (/fullscreen/i.test(message)) return "fullscreen";
    if (/^Minified React error #\d+;/.test(message)) return "react_invariant";
    return "unknown";
}

function documentTranslationClass() {
    try {
        const classes = globalThis.document?.documentElement?.classList;
        if (!classes) return "unavailable";
        const ltr = classes.contains("translated-ltr");
        const rtl = classes.contains("translated-rtl");
        if (ltr && rtl) return "both";
        if (ltr) return "ltr";
        if (rtl) return "rtl";
        return "absent";
    } catch {
        return "unavailable";
    }
}

// Edge's translator marks the elements it rewrites instead of the document.
const edge_translation_attributes = ["_msttexthash", "_msthash", "_mstmutation"];
let edge_translation_seen = false;
let edge_translation_observer = null;

// An error boundary reports after React removed the page, so the markers are
// recorded when they appear.
function watchEdgeTranslation() {
    try {
        edge_translation_observer = new MutationObserver(() => {
            edge_translation_seen = true;
            edge_translation_observer.disconnect();
        });
        edge_translation_observer.observe(document.documentElement, {
            attributeFilter: edge_translation_attributes,
            subtree: true,
        });
    } catch {}
}

function edgeTranslationMarkers() {
    // The crash can come before the observer is notified.
    if (edge_translation_observer?.takeRecords().length > 0) edge_translation_seen = true;
    if (edge_translation_seen) return true;
    try {
        return Boolean(
            globalThis.document?.querySelector(
                edge_translation_attributes.map(name => `[${name}]`).join(),
            ),
        );
    } catch {
        return null;
    }
}

const PAGE_SAMPLE_INTERVAL_MS = 60 * 1000;
let first_page_sample = null;
let last_page_sample = null;
let page_sample_timer = null;
let last_error_source = null;
let printing = false;

function pageSample() {
    const canvases = [...document.getElementsByTagName("canvas")];
    const pixels = canvases.reduce((total, canvas) => total + canvas.width * canvas.height, 0);
    const heap = globalThis.performance.memory?.usedJSHeapSize;
    return {
        page_age_s: Math.round(globalThis.performance.now() / 1000),
        dom_nodes: document.getElementsByTagName("*").length,
        canvas_count: canvases.length,
        canvas_megapixels: Math.round(pixels / 1e4) / 100,
        ...(Number.isFinite(heap) ? { js_heap_mb: Math.round(heap / 2 ** 20) } : {}),
    };
}

// A crash can remove the page before it is reported, and a leak shows only over time,
// so the first and the latest samples are kept.
function watchPage() {
    if (page_sample_timer !== null) return;
    page_sample_timer = setInterval(() => {
        try {
            last_page_sample = pageSample();
            first_page_sample ??= last_page_sample;
        } catch {}
    }, PAGE_SAMPLE_INTERVAL_MS);
    // The browser reports where a thrown value came from even when the value is not an Error.
    globalThis.addEventListener?.(
        "error",
        event => {
            if (typeof event.message !== "string") return;
            last_error_source = {
                source_class: event.filename ? sourceClass(event.filename) : "absent",
                line: event.lineno,
                column: event.colno,
                error_kind: originalKind(event.error),
                trusted: event.isTrusted,
            };
        },
        true,
    );
    // Printing can run a nested event loop.
    globalThis.addEventListener?.("beforeprint", () => {
        printing = true;
    });
    globalThis.addEventListener?.("afterprint", () => {
        printing = false;
    });
}

function runtimeEvidence(capture_path) {
    try {
        const error_source = capture_path === "global_error" ? last_error_source : null;
        if (error_source) last_error_source = null;
        return {
            ...pageSample(),
            visibility: document.visibilityState,
            focused: document.hasFocus(),
            ready_state: document.readyState,
            printing,
            automated: globalThis.navigator?.webdriver === true,
            ...(error_source ? { error_source } : {}),
            ...(first_page_sample ? { first_sample: first_page_sample } : {}),
            ...(last_page_sample ? { last_sample: last_page_sample } : {}),
        };
    } catch {
        return undefined;
    }
}

function sourceClass(filename) {
    if (typeof filename !== "string") return "unknown";
    if (/^(chrome|moz|safari-web)-extension:/.test(filename)) return "extension";
    if (/^https?:/.test(filename)) {
        try {
            const url = new URL(filename);
            if (/^\/assets\//.test(url.pathname)) {
                return url.origin === globalThis.location?.origin
                    ? "same_origin_asset_path"
                    : "external_asset_path";
            }
            return url.origin === globalThis.location?.origin
                ? "same_origin_url"
                : "cross_origin_url";
        } catch {
            return "inline_or_unrecognized";
        }
    }
    if (/^\/assets\//.test(filename)) return "same_origin_asset_path";
    if (/^(?:file:|[A-Z]:\\|\/)/.test(filename)) return "local_or_unrecognized";
    if (/^(?:\.\.\/){0,3}(?:src|node_modules)\//.test(filename)) return "relative_source_path";
    return "inline_or_unrecognized";
}

function frameProvenance(frames) {
    const classes = frames.map(frame => sourceClass(frame.filename));
    const app = classes.some(value =>
        ["same_origin_asset_path", "same_origin_url", "relative_source_path"].includes(value),
    );
    const external = classes.some(value =>
        ["cross_origin_url", "external_asset_path", "extension"].includes(value),
    );
    if (app && external) return "mixed";
    if (app) return "app_frames";
    if (external) return "external_frames";
    return "unknown";
}

function frameSourceEvidence(exception) {
    const sources = [];
    const values = exception?.values ?? [];
    for (let exception_index = values.length - 1; exception_index >= 0; exception_index -= 1) {
        const frames = values[exception_index].stacktrace?.frames ?? [];
        for (let frame_index = frames.length - 1; frame_index >= 0; frame_index -= 1) {
            sources.push({
                exception_index,
                frame_index,
                source_class: sourceClass(frames[frame_index].filename),
            });
            if (sources.length === 50) return sources.reverse();
        }
    }
    return sources.reverse();
}

const diagnostic_actions = new Set([
    "tour_started",
    "tour_stopped",
    "profile_switched",
    "SetModeAndFreq",
    "HighlightSpot",
    "GetCapabilities",
    "ListRadioModels",
    "ListSerialPorts",
    "DescribeRadioModel",
    "GetRadioConfiguration",
    "SetRadioConfiguration",
    "TestRadioConnection",
    "RetryRadio",
    "SetAzimuth",
    "Stop",
    "ListRotatorModels",
    "DescribeRotatorModel",
    "GetRotatorConfiguration",
    "SetRotatorConfiguration",
    "TestRotatorConnection",
    "RetryRotator",
]);

export function recordDiagnosticAction(action) {
    if (diagnostic_actions.has(action)) {
        Sentry.addBreadcrumb({ category: "app.action", message: action, level: "info" });
    }
}

const module_recovery_values = {
    failure: new Set(["dynamic_import", "webkit_truncated_module"]),
    probe_outcome: new Set(["not_started", "response", "html_parsed", "request_failed", "aborted"]),
    probe_reason: new Set([
        "invalid_page_entry",
        "request_failed",
        "aborted",
        "redirected",
        "http_error",
        "not_html",
        "body_failed",
        "missing_entry",
        "invalid_entry",
        "same_entry",
        "entry_mismatch",
        "new_build",
    ]),
    decision: new Set(["manual", "blocked", "waiting", "navigate"]),
    reason: new Set([
        "update_not_confirmed",
        "blocked",
        "active_page",
        "storage_unavailable",
        "already_attempted",
        "missing_target",
        "new_build",
    ]),
    visibility: new Set(["hidden", "visible"]),
    asset_outcome: new Set([
        "loaded",
        "http_error",
        "request_failed",
        "body_failed",
        "timed_out",
        "page_closed",
    ]),
};

export function reportModuleRecoveryDiagnostic(diagnostic = {}) {
    const context = {};
    for (const field of [
        "failure",
        "probe_outcome",
        "probe_reason",
        "decision",
        "reason",
        "visibility",
        "asset_outcome",
    ]) {
        if (module_recovery_values[field].has(diagnostic[field]))
            context[field] = diagnostic[field];
    }
    for (const field of ["page_entry", "probed_entry"]) {
        if (/^\/assets\/[A-Za-z0-9_-]{1,128}\.js$/.test(diagnostic[field])) {
            context[field] = diagnostic[field];
        }
    }
    if (/^\/assets\/[A-Za-z0-9_-]{1,128}\.(?:js|css)$/.test(diagnostic.asset)) {
        context.asset = diagnostic.asset;
    }
    for (const field of ["asset_bytes", "asset_duration_ms"]) {
        if (Number.isSafeInteger(diagnostic[field]) && diagnostic[field] >= 0) {
            context[field] = diagnostic[field];
        }
    }
    if (/^[a-f0-9]{32}$/.test(diagnostic.exception_event_id)) {
        context.exception_event_id = diagnostic.exception_event_id;
    }
    for (const field of ["probe_status", "asset_status"]) {
        const status = diagnostic[field];
        if (Number.isInteger(status) && status >= 100 && status <= 599) context[field] = status;
    }
    for (const field of ["probe_content_type", "asset_content_type"]) {
        if (/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(diagnostic[field])) {
            context[field] = diagnostic[field];
        }
    }
    if (typeof diagnostic.reload_requested === "boolean") {
        context.reload_requested = diagnostic.reload_requested;
    }
    if (typeof diagnostic.online === "boolean") context.online = diagnostic.online;

    try {
        return Sentry.captureEvent({
            message: "Module load recovery",
            level: "warning",
            fingerprint: ["module_load_recovery", context.reason ?? "unknown"],
            contexts: { module_recovery: context },
            tags: { error_category: "module_load" },
        });
    } catch {
        return undefined;
    }
}

export function moduleAsset(message) {
    if (typeof message !== "string") return undefined;
    const raw_url = message.match(/https?:\/\/\S+/)?.[0];
    if (!raw_url) return undefined;
    try {
        const url = new URL(raw_url);
        if (/^\/assets\/[A-Za-z0-9_-]{1,128}\.(?:js|css)$/.test(url.pathname)) {
            return { path: url.pathname, origin: sourceClass(raw_url) };
        }
    } catch {}
    return undefined;
}

function assetTiming(entry) {
    return {
        path: new URL(entry.name).pathname,
        started_s_ago: Math.round((globalThis.performance.now() - entry.startTime) / 1000),
        duration_ms: Math.round(entry.duration),
        ...(entry.responseStatus ? { status: entry.responseStatus } : {}),
        transfer_size: entry.transferSize,
        decoded_size: entry.decodedBodySize,
    };
}

// Safari does not name the module that failed, so the latest asset requests are kept.
function moduleRequestEvidence(asset) {
    try {
        const entries = globalThis.performance.getEntriesByType("resource").filter(entry => {
            const url = new URL(entry.name);
            return (
                url.origin === globalThis.location.origin &&
                (asset
                    ? url.pathname === asset.path
                    : /^\/assets\/[A-Za-z0-9_-]{1,128}\.(?:js|css)$/.test(url.pathname))
            );
        });
        return {
            asset_requests: entries.slice(-5).map(assetTiming),
            service_worker: Boolean(globalThis.navigator?.serviceWorker?.controller),
            connection: globalThis.navigator?.connection?.effectiveType,
        };
    } catch {
        return {};
    }
}

function isLazySecondary(primary, boundary, original_frames) {
    if (!boundary || primary?.type !== "TypeError" || original_frames?.length) return false;
    const message = primary.value ?? "";
    if (
        !/^undefined is not an object \(evaluating '[A-Za-z_$][\w$]*\._result\.default'\)$/.test(
            message,
        ) &&
        !/^can't access property "default", [A-Za-z_$][\w$]*\._result is undefined$/.test(
            message,
        ) &&
        message !== "Cannot read properties of undefined (reading 'default')"
    )
        return false;
    const frame = primary.stacktrace?.frames?.at(-1);
    if (frame?.function === "T" && /(?:^|\/)react\.production\.min\.js$/.test(frame.filename ?? ""))
        return true;
    // beforeSend runs before server-side source map lookup.
    if (sourceClass(frame?.filename) !== "same_origin_asset_path") return false;
    try {
        return /^\/assets\/vendor-react-[A-Za-z0-9_-]{1,128}\.js$/.test(
            new URL(frame.filename, globalThis.location?.origin).pathname,
        );
    } catch {
        return false;
    }
}

function isExternalCrawlerNoise(event, primary, frames, capture_path, original_frames, original) {
    if (
        event.contexts?.browser?.name !== "Bytespider" ||
        capture_path !== "global_error" ||
        primary?.mechanism?.handled !== false ||
        primary.type !== "ReferenceError" ||
        primary.value !== "globalData is not defined" ||
        original_frames?.length
    )
        return false;
    // A relative /gtm.js or an unknown filename does not prove external origin.
    const external_gtm = frame => {
        if (sourceClass(frame.filename) !== "cross_origin_url") return false;
        try {
            return new URL(frame.filename).pathname === "/gtm.js";
        } catch {
            return false;
        }
    };
    const external_stack = stack =>
        stack.some(external_gtm) &&
        stack.every(frame => external_gtm(frame) || frame.filename === "<anonymous>");
    if (!external_stack(frames)) return false;
    if (original !== undefined) {
        if (
            !isError(original) ||
            original.name !== primary.type ||
            original.message !== primary.value
        )
            return false;
        return external_stack(Sentry.defaultStackParser(original.stack ?? ""));
    }
    return true;
}

// Crawlers that run the page without implementing WebSocket cannot use the app.
function isCrawlerWithoutWebSocket(primary) {
    return (
        typeof globalThis.WebSocket === "undefined" &&
        /bot\//i.test(globalThis.navigator?.userAgent ?? "") &&
        primary?.type === "ReferenceError" &&
        primary.value === "WebSocket is not defined"
    );
}

// Every supported browser has StorageEvent. Automated browsers can lack it.
function isBrowserWithoutStorageEvent(primary) {
    return (
        typeof globalThis.StorageEvent === "undefined" &&
        primary?.type === "ReferenceError" &&
        primary.value === "StorageEvent is not defined"
    );
}

// The .NET bridge of link scanners that open the page in CefSharp rejects with this string.
function isLinkScannerRejection(primary, capture_path, original) {
    const message = /^Object Not Found Matching Id:\d+, MethodName:\w+, ParamCount:\d+$/;
    return (
        capture_path === "unhandled_rejection" &&
        typeof original === "string" &&
        message.test(original) &&
        primary?.value === original
    );
}

function isIndexerModuleLoad(event, category) {
    return (
        (category === "module_load" || event.contexts?.module_recovery !== undefined) &&
        /\bmeta-webindexer\//.test(globalThis.navigator?.userAgent ?? "")
    );
}

// Code that a browser extension or an in-app browser adds to the page.
function isInjectedFrame(frame) {
    return sourceClass(frame.filename) === "extension" || /^iabjs:\/\//.test(frame.filename);
}

function isReporterWrapperFrame(frame) {
    if (sourceClass(frame.filename) !== "same_origin_asset_path") return false;
    const { pathname } = new URL(frame.filename, globalThis.location?.origin);
    return /^\/assets\/vendor-sentry-[A-Za-z0-9_-]+\.js$/.test(pathname);
}

// Injected code that fails on its own. An error with any application frame is kept,
// because injected code can also break the application.
function isInjectedCodeFailure(exception, boundary, evidence) {
    const values = exception?.values ?? [];
    if (boundary || evidence.operation) return false;
    if (!values.some(value => value.mechanism?.handled === false)) return false;
    return values.every(value => {
        const frames = value.stacktrace?.frames ?? [];
        return (
            frames.length > 0 &&
            isInjectedFrame(frames[frames.length - 1]) &&
            frames.every(
                (frame, index) =>
                    isInjectedFrame(frame) ||
                    frame.filename === "<anonymous>" ||
                    (index === 0 && isReporterWrapperFrame(frame)),
            )
        );
    });
}

function isRuntimeBridgeCandidate(
    event,
    primary,
    frames,
    capture_path,
    boundary,
    evidence,
    original,
    original_frames,
) {
    const message = "Invalid call to runtime.sendMessage(). Tab not found.";
    return (
        capture_path === "unhandled_rejection" &&
        primary?.mechanism?.handled === false &&
        primary.value === message &&
        event.exception?.values?.length === 1 &&
        (event.message === undefined || event.message === message) &&
        !evidence.original_frames?.length &&
        !boundary &&
        !evidence.operation &&
        evidence.component_stack !== "present" &&
        evidence.original_stack !== "present" &&
        (evidence.original_value === undefined || evidence.original_value === message) &&
        frames.length === 0 &&
        !original_frames?.length &&
        (original === undefined ||
            original === message ||
            (isError(original) &&
                original.message === message &&
                !Object.prototype.hasOwnProperty.call(original, "cause") &&
                !Object.prototype.hasOwnProperty.call(original, "errors")))
    );
}

function isPrimitiveFirefoxGlobalOom(event, original, evidence, boundary) {
    const values = event.exception?.values ?? [];
    const primary = values[0];
    if (
        original !== "out of memory" ||
        values.length !== 1 ||
        primary.value !== "out of memory" ||
        (event.message !== undefined && event.message !== "out of memory") ||
        primary.mechanism?.type !== "auto.browser.global_handlers.onerror" ||
        primary.mechanism.handled !== false ||
        primary.mechanism.synthetic !== true ||
        boundary ||
        evidence.operation ||
        evidence.component_stack === "present" ||
        evidence.original_stack === "present" ||
        evidence.javascript_stack_origin === "original" ||
        evidence.original_frames?.length ||
        (evidence.original_kind !== undefined && evidence.original_kind !== "string") ||
        (evidence.original_value !== undefined && evidence.original_value !== "out of memory")
    )
        return false;
    const ua =
        event.request?.headers?.["User-Agent"] ??
        event.request?.headers?.["user-agent"] ??
        globalThis.navigator?.userAgent ??
        "";
    // The global handler can attach app frames to a primitive without an original stack.
    return (
        /Windows NT [\d.]+/.test(ua) &&
        /Gecko\/\d+/.test(ua) &&
        /Firefox\/[\d.]+/.test(ua) &&
        !/Mobile|Android|FxiOS|Edg\/|OPR\/|SeaMonkey\//.test(ua) &&
        (!event.contexts?.browser?.name || event.contexts.browser.name === "Firefox") &&
        (!event.contexts?.os?.name || event.contexts.os.name === "Windows") &&
        !["mobile", "tablet"].includes(event.contexts?.device?.type)
    );
}

export function prepareSentryEvent(event, hint = {}) {
    const prepared_event = { ...event };
    if (event.contexts?.module_recovery) {
        prepared_event.breadcrumbs = [];
        prepared_event.request = undefined;
    }
    let exception = event.exception;
    const original = hint.originalException;
    const boundary_evidence = event.contexts?.diagnostic ?? {};
    const evidence = { ...error_diagnostics.get(original), ...boundary_evidence };
    // Sentry prepends causes. The original exception is the last non-boundary value.
    let primary_index = (exception?.values?.length ?? 0) - 1;
    while (
        primary_index >= 0 &&
        exception.values[primary_index].type?.startsWith("React ErrorBoundary ")
    ) {
        primary_index -= 1;
    }
    const mechanisms = exception?.values?.map(value => value.mechanism?.type) ?? [];
    const boundary =
        evidence.boundary === true ||
        evidence.operation === "react_boundary" ||
        mechanisms.includes("auto.function.react.error_boundary") ||
        exception?.values?.some(value => value.type?.startsWith("React ErrorBoundary "));
    if (isPrimitiveFirefoxGlobalOom(event, original, evidence, boundary)) return null;
    const has_original = Object.prototype.hasOwnProperty.call(hint, "originalException");
    const needs_synthetic_stack =
        has_original &&
        !isError(original) &&
        !exception?.values?.some(value => value.type === "NonErrorThrown");
    if (needs_synthetic_stack && primary_index >= 0) {
        const normalized = toError(original);
        const frames = Sentry.defaultStackParser(normalized.stack ?? "").slice(-50);
        exception = {
            ...exception,
            values: exception.values.map((value, index) =>
                index === primary_index
                    ? {
                          ...value,
                          type: normalized.name,
                          value: normalized.message,
                          stacktrace: { frames },
                      }
                    : value,
            ),
        };
    }
    let original_frames;
    if (
        isError(original) &&
        typeof original.stack === "string" &&
        exception?.values?.length &&
        (boundary || !exception.values[primary_index]?.stacktrace?.frames?.length)
    ) {
        const frames = Sentry.defaultStackParser(original.stack);
        if (
            frames.length &&
            primary_index >= 0 &&
            !exception.values[primary_index].stacktrace?.frames?.length
        ) {
            exception = {
                ...exception,
                values: exception.values.map((value, index) =>
                    index === primary_index ? { ...value, stacktrace: { frames } } : value,
                ),
            };
        } else if (frames.length && boundary) {
            const recovered = frames.slice(-50);
            const already_present = exception.values.some(
                value =>
                    JSON.stringify(value.stacktrace?.frames?.slice(-50)) ===
                    JSON.stringify(recovered),
            );
            if (!already_present) original_frames = recovered;
        }
    }

    const contexts = { ...event.contexts };
    const primary = exception?.values?.[primary_index] ?? exception?.values?.[0];
    const frames = exception?.values?.flatMap(value => value.stacktrace?.frames ?? []) ?? [];
    const capture_path = boundary
        ? "react_boundary"
        : mechanisms.includes("auto.browser.global_handlers.onunhandledrejection")
          ? "unhandled_rejection"
          : mechanisms.includes("auto.browser.global_handlers.onerror")
            ? "global_error"
            : "other";
    const diagnostic = {
        ...evidence,
        capture_path,
        original_kind: evidence.original_kind ?? originalKind(original),
        original_value: diagnosticPrimitive(
            evidence.original_value ?? (has_original ? original : undefined),
        ),
        original_stack:
            evidence.original_stack ??
            (isError(original) && typeof original.stack === "string" && original.stack.length
                ? "present"
                : "absent"),
        javascript_stack_origin:
            evidence.javascript_stack_origin ??
            (isError(original)
                ? typeof original.stack === "string" && original.stack.length
                    ? "original"
                    : "absent"
                : needs_synthetic_stack
                  ? "synthetic_capture"
                  : "absent"),
        category: errorCategory(
            original?.message ?? primary?.value,
            original?.name ?? primary?.type,
        ),
        script_origins: [...new Set(frames.map(frame => sourceClass(frame.filename)))].slice(0, 5),
        frame_sources: frameSourceEvidence(exception),
        provenance: frameProvenance(frames),
    };
    if (
        isRuntimeBridgeCandidate(
            event,
            primary,
            frames,
            capture_path,
            boundary,
            evidence,
            original,
            original_frames,
        )
    ) {
        diagnostic.category = "browser_runtime_bridge_candidate";
    }
    if (isLazySecondary(primary, boundary, original_frames)) {
        diagnostic.category = "react_lazy_secondary";
        if (!event.fingerprint) {
            prepared_event.fingerprint = ["react_lazy_secondary", capture_path];
        }
    }
    if (isExternalCrawlerNoise(event, primary, frames, capture_path, original_frames, original))
        return null;
    if (isCrawlerWithoutWebSocket(primary)) return null;
    if (isBrowserWithoutStorageEvent(primary)) return null;
    if (isLinkScannerRejection(primary, capture_path, original)) return null;
    if (isIndexerModuleLoad(event, diagnostic.category)) return null;
    if (isInjectedCodeFailure(exception, boundary, evidence)) return null;
    const native_name = original?.name ?? primary?.type;
    if (dom_errors.has(native_name)) diagnostic.native_name = native_name;
    const translation_class = documentTranslationClass();
    if (
        diagnostic.category === "dom_tree_mutation" ||
        (diagnostic.category === "NotFoundError" &&
            boundary &&
            ["ltr", "rtl", "both"].includes(translation_class))
    ) {
        diagnostic.category = "dom_tree_mutation";
        diagnostic.document_translation_class = translation_class;
        diagnostic.edge_translation_markers = edgeTranslationMarkers();
    }
    if (
        !prepared_event.fingerprint &&
        ["react_boundary", "unhandled_rejection", "global_error"].includes(capture_path)
    ) {
        prepared_event.fingerprint = ["{{ default }}", capture_path];
    }
    diagnostic.native_bridge_frames = frames.some(frame =>
        ["sendDataToNative", "sendBeforeUnloadMessage"].includes(frame.function),
    );
    if (original_frames) diagnostic.original_frames = original_frames;
    if (diagnostic.category === "react_invariant") {
        const code = Number(
            (original?.message ?? primary?.value)?.match(/^Minified React error #(\d+);/)?.[1],
        );
        if (Number.isInteger(code) && code > 0 && code <= 1000) diagnostic.react_code = code;
    }
    if (diagnostic.category === "module_load") {
        const asset = moduleAsset(original?.message ?? primary?.value);
        if (asset) {
            diagnostic.asset = asset.path;
            diagnostic.asset_origin = asset.origin;
        }
        Object.assign(diagnostic, moduleRequestEvidence(asset));
        diagnostic.online =
            typeof globalThis.navigator?.onLine === "boolean"
                ? globalThis.navigator.onLine
                : undefined;
    }
    if (exception?.values?.length || original) {
        contexts.diagnostic = diagnostic;
        const runtime = runtimeEvidence(capture_path);
        if (runtime) contexts.runtime_state = runtime;
    }
    if (Object.keys(contexts).length) prepared_event.contexts = contexts;
    prepared_event.exception = exception;

    return prepared_event;
}

export function initializeSentry(options = {}) {
    const settings = { ...default_options, ...options };

    if (!settings.dsn) {
        return false;
    }

    // Registered first, so that the source is known when Sentry reports the same error.
    watchPage();
    Sentry.init({
        dsn: settings.dsn,
        environment: settings.environment,
        release: settings.release,
        sendDefaultPii: false,
        autoSessionTracking: false,
        tracesSampleRate: 0,
        replaysOnErrorSampleRate: 0,
        replaysSessionSampleRate: 0,
        beforeSend: prepareSentryEvent,
    });
    watchEdgeTranslation();

    const user_id = get_user_id();
    if (user_id) Sentry.setUser({ id: user_id });

    return true;
}
