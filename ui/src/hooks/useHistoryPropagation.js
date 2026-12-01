import { ReadyState, useServerClock, useWs } from "@/hooks/useWs";
import {
    ensure_propagation_loaded,
    get_propagation,
    get_version,
    subscribe,
} from "@/utils/propagation_cache_db.jsx";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

// Matches the cache eviction cutoff in propagation_cache_db.jsx — no point
// buffering data that would just be evicted the moment it lands.
const PREFETCH_RETENTION_MS = 5 * 86_400_000;
const BUCKET_MS = 30 * 60 * 1000;
const EMPTY_SNAPSHOT = { propagation_history: null, is_complete: false };

function snap_to_bucket_start(ms) {
    return Math.floor(ms / BUCKET_MS) * BUCKET_MS;
}

function snap_to_bucket_end(ms) {
    return Math.ceil(ms / BUCKET_MS) * BUCKET_MS;
}

function is_same_snapshot(left, right) {
    if (left.is_complete !== right.is_complete) return false;
    const a = left.propagation_history;
    const b = right.propagation_history;
    if (a === b) return true;
    if (!a || !b || a.start_time !== b.start_time || a.end_time !== b.end_time) return false;
    return Object.keys({ ...a.metrics, ...b.metrics }).every(metric => {
        const x = a.metrics[metric] ?? [];
        const y = b.metrics[metric] ?? [];
        return (
            x.length === y.length &&
            x.every(
                (sample, i) => sample.timestamp === y[i].timestamp && sample.value === y[i].value,
            )
        );
    });
}

export default function useHistoryPropagation(startTime, endTime) {
    const { send, subscribe: subscribe_ws, wait_for_open, readyState } = useWs();
    const { now_ms } = useServerClock();
    const inflight = useRef(new Set());
    const latest_request_ref = useRef(null);
    const fetch_running_ref = useRef(false);
    const chain_controller_ref = useRef(null);

    const start_ms = startTime ? startTime.getTime() : null;
    const end_ms = endTime ? endTime.getTime() : null;

    // Prefetched buckets outside the range bump the store version too. Subscribe
    // to the range snapshot itself (stable identity while nothing in range
    // changed) so React skips the render, instead of re-rendering the whole
    // REST data provider tree per landing.
    const snapshot_cache_ref = useRef({
        version: -1,
        start_ms: null,
        end_ms: null,
        snapshot: EMPTY_SNAPSHOT,
    });
    const get_snapshot = useCallback(() => {
        if (start_ms === null || end_ms === null) return EMPTY_SNAPSHOT;
        const cache = snapshot_cache_ref.current;
        const version = get_version();
        if (cache.version === version && cache.start_ms === start_ms && cache.end_ms === end_ms) {
            return cache.snapshot;
        }
        const next = get_propagation(start_ms, end_ms);
        const snapshot = is_same_snapshot(cache.snapshot, next) ? cache.snapshot : next;
        snapshot_cache_ref.current = { version, start_ms, end_ms, snapshot };
        return snapshot;
    }, [start_ms, end_ms]);
    const snapshot = useSyncExternalStore(subscribe, get_snapshot);

    const ensure_loaded = useCallback(
        (s, e, signal) =>
            ensure_propagation_loaded(send, subscribe_ws, wait_for_open, s, e, signal),
        [send, subscribe_ws, wait_for_open],
    );

    // Buffers one bucket at a time in a given direction — like a video
    // player filling its buffer ahead of the playhead, each fetch only kicks
    // off the next bucket once it lands, walking outward until it hits "now"
    // (forward) or the retention cutoff (backward). No fixed window count:
    // it keeps going, deduped against in-flight ranges, until the effect
    // below aborts it (the range moved on) or it runs out of bound.
    const prefetch_chain = useCallback(
        (s, e, direction, signal) => {
            const key = `${s}:${e}`;
            if (inflight.current.has(key)) return;
            inflight.current.add(key);

            ensure_loaded(s, e, signal)
                .then(() => {
                    if (signal.aborted) return;
                    const next_s = s + BUCKET_MS * direction;
                    const next_e = e + BUCKET_MS * direction;
                    const current_time_ms = now_ms();
                    if (direction > 0 && next_e > current_time_ms + 60_000) return;
                    if (direction < 0 && next_s < current_time_ms - PREFETCH_RETENTION_MS) return;
                    prefetch_chain(next_s, next_e, direction, signal);
                })
                .catch(() => {})
                .finally(() => inflight.current.delete(key));
        },
        [ensure_loaded, now_ms],
    );

    // Cancel work from the old connection and on unmount. Reopening queues
    // the desired window again, even when its bounds have not changed.
    useEffect(
        () => () => {
            latest_request_ref.current = null;
            chain_controller_ref.current?.abort();
        },
        [readyState],
    );

    // Only one propagation fetch is ever in flight at a time. A fast drag
    // just keeps overwriting "the range we actually want" instead of firing
    // a new WebSocket request per mousemove — when the in-flight one
    // resolves, it immediately serves whatever is newest, skipping every
    // intermediate position instead of piling up a burst of now-stale
    // requests.
    useEffect(() => {
        if (
            start_ms === null ||
            end_ms === null ||
            readyState === ReadyState.CLOSED ||
            readyState === ReadyState.CLOSING
        ) {
            latest_request_ref.current = null;
            chain_controller_ref.current?.abort();
            return;
        }

        latest_request_ref.current = { start_ms, end_ms };

        if (fetch_running_ref.current) return;
        fetch_running_ref.current = true;

        (async () => {
            while (latest_request_ref.current) {
                const { start_ms: s, end_ms: e } = latest_request_ref.current;
                latest_request_ref.current = null;

                const bucket_start_ms = snap_to_bucket_start(s);
                const bucket_end_ms = Math.max(snap_to_bucket_end(e), bucket_start_ms + BUCKET_MS);

                chain_controller_ref.current?.abort();
                const controller = new AbortController();
                chain_controller_ref.current = controller;

                try {
                    await ensure_loaded(s, e, controller.signal);
                    if (controller.signal.aborted) continue;
                    prefetch_chain(bucket_end_ms, bucket_end_ms + BUCKET_MS, 1, controller.signal);
                    prefetch_chain(
                        bucket_start_ms - BUCKET_MS,
                        bucket_start_ms,
                        -1,
                        controller.signal,
                    );
                } catch (err) {
                    if (err.name !== "AbortError") {
                        console.error("Failed to fetch history propagation:", err);
                    }
                }
            }
            fetch_running_ref.current = false;
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [start_ms, end_ms, readyState]);

    return {
        propagation_history: snapshot.propagation_history,
        fetch_state: start_ms === null ? "idle" : snapshot.is_complete ? "done" : "loading",
    };
}
