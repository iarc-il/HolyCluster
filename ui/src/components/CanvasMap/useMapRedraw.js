import { useEffect } from "react";

import { get_missing_alert_flash_phase } from "@/utils.js";
import { is_animated_spot } from "./draw_spots.js";
import { do_redraw, draw_alert_layer } from "./render_helpers.js";

// The dash offset moves 1 px per frame at about 30 fps, as fast as 0.5 px at 60 fps.
const ANIMATION_FRAME_MS = 30;
const DASH_STEP = 1;

export function useMapRedraw({
    dims,
    projection_ref,
    canvas_refs,
    render_state_ref,
    gesture_active_ref,
    center_lon,
    center_lat,
    radius_in_km,
    map_controls,
    callsign_filters,
    colors,
    night_time_ms,
    spots,
    hovered_spot,
    pinned_spot,
    hovered_band,
    current_freq_spots,
    overlay_highlights_key,
    hovered_zone,
    hovered_dxcc,
    home_location,
    rotator_azimuth,
    rotator_target_azimuth,
    voacap_state,
    animation_id_ref,
}) {
    useEffect(() => {
        if (!dims || !projection_ref.current) return;
        if (gesture_active_ref.current) return;
        do_redraw(dims, projection_ref, render_state_ref, canvas_refs);
    }, [
        dims,
        center_lon,
        center_lat,
        radius_in_km,
        map_controls.night,
        map_controls.is_globe,
        map_controls.show_cq_zones,
        map_controls.show_itu_zones,
        map_controls.show_us_states,
        map_controls.show_can_states,
        map_controls.show_maidenhead_grid,
        callsign_filters.filters,
        callsign_filters.is_alert_filters_active,
        callsign_filters.is_show_only_filters_active,
        callsign_filters.is_hide_filters_active,
        overlay_highlights_key,
        map_controls.show_equator,
        colors.map,
        colors.map_countries,
        night_time_ms,
    ]);

    useEffect(() => {
        if (!dims || !projection_ref.current) return;
        if (!map_controls.night || night_time_ms != null) return;

        let timeout_id = null;

        function schedule_redraw() {
            const ms_until_next_minute = 60_000 - (render_state_ref.current.now_ms() % 60_000);
            timeout_id = setTimeout(() => {
                if (!gesture_active_ref.current) {
                    do_redraw(dims, projection_ref, render_state_ref, canvas_refs);
                }
                schedule_redraw();
            }, ms_until_next_minute);
        }

        schedule_redraw();

        return () => {
            clearTimeout(timeout_id);
        };
    }, [dims, map_controls.night, night_time_ms]);

    useEffect(() => {
        if (!dims || !projection_ref.current) return;
        if (gesture_active_ref.current) return;
        do_redraw(dims, projection_ref, render_state_ref, canvas_refs, { skip_map: true });
    }, [
        dims,
        spots,
        colors,
        hovered_spot,
        pinned_spot,
        hovered_band,
        current_freq_spots,
        map_controls.show_dxcc_labels,
        map_controls.show_maidenhead_grid,
        hovered_zone.system,
        hovered_zone.number,
        hovered_dxcc?.feature_index,
        hovered_dxcc?.label,
        hovered_dxcc?.entity,
        home_location,
        rotator_azimuth,
        rotator_target_azimuth,
        map_controls.voacap_enabled,
        voacap_state.data,
        voacap_state.loading,
        voacap_state.stale,
    ]);

    useEffect(() => {
        if (!dims) return;

        let last_frame_ms = 0;

        function animate(frame_ms) {
            animation_id_ref.current = requestAnimationFrame(animate);

            if (gesture_active_ref.current) return;
            if (frame_ms - last_frame_ms < ANIMATION_FRAME_MS) return;

            const rs = render_state_ref.current;
            if (!rs.spots.some(is_animated_spot)) return;
            last_frame_ms = frame_ms;

            const dash_offset_ref = canvas_refs.dash_offset_ref;
            dash_offset_ref.current -= DASH_STEP;
            if (dash_offset_ref.current < -20) {
                dash_offset_ref.current = 0;
            }
            canvas_refs.missing_flash_phase_ref.current = get_missing_alert_flash_phase();

            const projection = projection_ref.current;
            if (!projection) return;
            draw_alert_layer(
                dims,
                projection,
                render_state_ref,
                canvas_refs,
                "draw_spots.animation",
            );
        }

        animation_id_ref.current = requestAnimationFrame(animate);

        return () => {
            if (animation_id_ref.current != null) {
                cancelAnimationFrame(animation_id_ref.current);
                animation_id_ref.current = null;
            }
        };
    }, [dims]);
}
