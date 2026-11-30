import { play_alert_sound } from "@/utils.js";
import { createContext, useContext, useEffect, useMemo } from "react";
import useCallsignSearch from "./useCallsignSearch";
import { useFilters } from "./useFilters";
import useHistorySpots from "./useHistorySpots";
import use_radio from "./useRadio";
import { useSettings } from "./useSettings";
import useSpotFiltering from "./useSpotFiltering";
import { useSpotInteraction } from "./useSpotInteraction";
import useSpotWebSocket from "./useSpotWebSocket";

const SpotDataContext = createContext(undefined);

export function useSpotData() {
    return useContext(SpotDataContext);
}

export const SpotDataProvider = ({
    children,
    startTime,
    endTime,
    window_size_ms,
    step_size_ms,
    callsign_search,
    set_callsign_search,
}) => {
    const {
        raw_spots: ws_raw_spots,
        new_spot_ids: ws_new_spot_ids,
        network_state,
        set_spot_buffering,
    } = useSpotWebSocket();
    const {
        raw_spots: history_raw_spots,
        fetch_state,
        committed_start,
        committed_end,
    } = useHistorySpots(startTime, endTime, window_size_ms, step_size_ms);
    const {
        raw_spots: search_raw_spots,
        fetch_state: search_fetch_state,
        error: search_error,
        truncated: search_truncated,
    } = useCallsignSearch(callsign_search);

    const is_history_mode = !!(startTime && endTime);
    const is_callsign_search = !!callsign_search;
    // Hard guarantee, independent of whatever fed history_raw_spots: while in
    // history mode the table may only ever show spots inside the selected
    // window. Never fall through to live spots here, regardless of source.
    const history_window_spots = useMemo(() => {
        if (!is_history_mode) return null;
        return history_raw_spots.filter(spot => {
            const time_ms = spot.time * 1000;
            return time_ms >= startTime.getTime() && time_ms <= endTime.getTime();
        });
    }, [is_history_mode, history_raw_spots, startTime, endTime]);
    let raw_spots = ws_raw_spots;
    if (is_callsign_search) {
        raw_spots = search_raw_spots;
    } else if (is_history_mode) {
        raw_spots = history_window_spots;
    }
    const new_spot_ids = is_history_mode || is_callsign_search ? new Set() : ws_new_spot_ids;
    const {
        spots,
        empty_state,
        filter_missing_flags,
        set_filter_missing_flags,
        spots_per_band_count,
        spots_per_mode_count,
        current_freq_spots,
    } = useSpotFiltering(raw_spots, { is_history_mode, is_callsign_search });

    const { pinned_spot } = useSpotInteraction();
    const { settings } = useSettings();
    const { callsign_filters } = useFilters();
    const { highlight_spot, is_radio_available } = use_radio();

    // Play alert sound when new alerted spots arrive
    useEffect(() => {
        if (
            !is_history_mode &&
            !is_callsign_search &&
            new_spot_ids.size > 0 &&
            settings.alert_sound_enabled &&
            callsign_filters.is_alert_filters_active
        ) {
            const alerted_count = spots.filter(
                spot => new_spot_ids.has(spot.id) && spot.is_alerted,
            ).length;

            if (alerted_count > 0) {
                play_alert_sound();
            }
        }
    }, [
        new_spot_ids,
        spots,
        settings.alert_sound_enabled,
        callsign_filters.is_alert_filters_active,
    ]);

    // Highlight spot on radio when pinned
    useEffect(() => {
        if (pinned_spot && settings.highlight_enabled && is_radio_available()) {
            highlight_spot(
                raw_spots.find(spot => spot.id === pinned_spot),
                settings.highlight_port,
            );
        }
    }, [pinned_spot]);

    return (
        <SpotDataContext.Provider
            value={{
                spots,
                raw_spots,
                empty_state,
                new_spot_ids,
                filter_missing_flags,
                set_filter_missing_flags,
                spots_per_band_count,
                spots_per_mode_count,
                network_state,
                set_spot_buffering,
                current_freq_spots,
                is_history_mode,
                fetch_state,
                committed_start,
                committed_end,
                callsign_search,
                set_callsign_search,
                is_callsign_search,
                search_fetch_state,
                search_error,
                search_truncated,
            }}
        >
            {children}
        </SpotDataContext.Provider>
    );
};
