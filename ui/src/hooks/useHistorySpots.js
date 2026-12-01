import { ReadyState, useServerClock, useWs } from "@/hooks/useWs";
import { ensure_spots_loaded, get_spots, get_version, subscribe } from "@/utils/spot_cache_db.jsx";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

// Matches the cache eviction cutoff in spot_cache_db.jsx — no point buffering
// data that would just be evicted the moment it lands.
const PREFETCH_RETENTION_MS = 5 * 86_400_000;
const EMPTY_SNAPSHOT = { spots: [], is_complete: false };

export default function useHistorySpots(startTime, endTime, window_size_ms, step_size_ms) {
    const { send, subscribe: subscribe_ws, wait_for_open, readyState } = useWs();
    const { now_ms } = useServerClock();
    const inflight = useRef(new Set());
    const latest_request_ref = useRef(null);
    const fetch_running_ref = useRef(false);
    const chain_controller_ref = useRef(null);

    const start_ms = startTime ? startTime.getTime() : null;
    const end_ms = endTime ? endTime.getTime() : null;

    // The store notifies on every landed window, including prefetched ones far
    // outside the selected range. Subscribing to the range snapshot itself
    // (stable identity while nothing in range changed) lets React skip the
    // render entirely, instead of re-rendering the provider tree per landing.
    const snapshot_cache_ref = useRef({
        version: -1,
        start_ms: null,
        end_ms: null,
        snapshot: EMPTY_SNAPSHOT,
    });
    const get_snapshot = useCallback(() => {
        const cache = snapshot_cache_ref.current;
        if (start_ms === null || end_ms === null) return EMPTY_SNAPSHOT;
        const version = get_version();
        if (cache.version === version && cache.start_ms === start_ms && cache.end_ms === end_ms) {
            return cache.snapshot;
        }
        const next = get_spots(start_ms, end_ms);
        const previous = cache.snapshot;
        const same =
            previous.is_complete === next.is_complete &&
            previous.spots.length === next.spots.length &&
            previous.spots.every((spot, i) => spot === next.spots[i]);
        const snapshot = same ? previous : next;
        snapshot_cache_ref.current = { version, start_ms, end_ms, snapshot };
        return snapshot;
    }, [start_ms, end_ms]);
    const snapshot = useSyncExternalStore(subscribe, get_snapshot);

    const ensure_loaded = useCallback(
        (s, e, signal) => ensure_spots_loaded(send, subscribe_ws, wait_for_open, s, e, signal),
        [send, subscribe_ws, wait_for_open],
    );

    // Buffers one window at a time in a given direction — like a video
    // player filling its buffer ahead of the playhead, each fetch only kicks
    // off the next window once it lands, walking outward until it hits "now"
    // (forward) or the retention cutoff (backward). No fixed window count:
    // it keeps going, deduped against in-flight ranges, until the effect
    // below aborts it (the range moved on) or it runs out of bound.
    const prefetch_chain = useCallback(
        (s, e, step_ms, direction, signal) => {
            const key = `${s}:${e}`;
            if (inflight.current.has(key)) return;
            inflight.current.add(key);

            ensure_loaded(s, e, signal)
                .then(() => {
                    if (signal.aborted) return;
                    const next_s = s + step_ms * direction;
                    const next_e = e + step_ms * direction;
                    const current_time_ms = now_ms();
                    if (direction > 0 && next_e > current_time_ms + 60_000) return;
                    if (direction < 0 && next_s < current_time_ms - PREFETCH_RETENTION_MS) return;
                    prefetch_chain(next_s, next_e, step_ms, direction, signal);
                })
                .catch(() => {})
                .finally(() => inflight.current.delete(key));
        },
        [ensure_loaded, now_ms],
    );

    // Invalidate pending work on connection loss and on unmount. The range
    // effect below queues the desired window again when the socket reopens.
    useEffect(
        () => () => {
            latest_request_ref.current = null;
            chain_controller_ref.current?.abort();
        },
        [readyState],
    );

    // Only one history fetch is ever in flight at a time. A fast drag just
    // keeps overwriting "the range we actually want" instead of firing a new
    // WebSocket request per mousemove — when the in-flight one resolves, it
    // immediately serves whatever is newest, skipping every intermediate
    // position instead of piling up a burst of now-stale requests.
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

        latest_request_ref.current = {
            start_ms,
            end_ms,
            step_ms: step_size_ms || window_size_ms || end_ms - start_ms,
        };

        if (fetch_running_ref.current) return;
        fetch_running_ref.current = true;

        (async () => {
            while (latest_request_ref.current) {
                const { start_ms: s, end_ms: e, step_ms: step } = latest_request_ref.current;
                latest_request_ref.current = null;

                chain_controller_ref.current?.abort();
                const controller = new AbortController();
                chain_controller_ref.current = controller;

                try {
                    await ensure_loaded(s, e, controller.signal);
                    if (controller.signal.aborted) continue;
                    prefetch_chain(s + step, e + step, step, 1, controller.signal);
                    prefetch_chain(s - step, e - step, step, -1, controller.signal);
                } catch (err) {
                    if (err.name !== "AbortError") {
                        console.error("Failed to fetch history spots:", err);
                    }
                }
            }
            fetch_running_ref.current = false;
        })();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [start_ms, end_ms, readyState]);

    return {
        raw_spots: snapshot.spots,
        fetch_state: start_ms === null ? "idle" : snapshot.is_complete ? "done" : "loading",
        committed_start: snapshot.is_complete ? startTime : null,
        committed_end: snapshot.is_complete ? endTime : null,
    };
}
