import { QUICK_SPOT_EVENT } from "@/components/SubmitSpot.jsx";
import CallsignSearch from "@/components/search/CallsignSearch.jsx";
import Button from "@/components/ui/Button.jsx";
import X from "@/components/ui/X.jsx";
import { forwardRef, useEffect, useLayoutEffect, useRef, useState } from "react";
import SpotContextMenu from "./SpotContextMenu";
import Popup from "./ui/Popup";

import {
    TOUR_TABLE_CONTEXT_MENU_EVENT,
    TOUR_TABLE_SPOT_ROW_EVENT,
} from "@/components/tour/tour_events.js";
import { get_dxcc_label } from "@/data/dxcc_entities.js";
import { get_dxcc_flag } from "@/data/flags.js";
import { STATES } from "@/data/states.js";
import { view_callsign_history } from "@/hooks/useCallsignSearch";
import { useColors } from "@/hooks/useColors";
import { useFilters } from "@/hooks/useFilters";
import useRadio from "@/hooks/useRadio";
import { useSettings } from "@/hooks/useSettings";
import { useSpotData } from "@/hooks/useSpotData";
import { useSpotInteraction } from "@/hooks/useSpotInteraction";
import { useTimeZone } from "@/hooks/useTimeZone";
import { get_missing_alert_flash_phase } from "@/utils.js";
import { get_spot_dxcc_display } from "@/utils/spot_dxcc.js";

const cell_classes = {
    time: "w-[15%] md:w-[11%] xl:w-[8%]",
    flag: "w-[7%] md:w-[6%] xl:w-[8%]",
    dx_callsign: "w-[22%] md:w-[19%] xl:w-[15%]",
    freq: "w-[16%] md:w-[14%] xl:w-[11%]",
    band: "w-[11%] hidden align-middle md:table-cell xl:w-[10%]",
    spotter_callsign: "w-[22%] md:w-[19%] xl:w-[15%]",
    mode: "w-[20%] md:w-[20%] xl:w-[9%]",
    comment: "w-[24%] text-left hidden whitespace-normal [overflow-wrap:anywhere] xl:table-cell",
};

const MISSING_ALERT_FLASH_COLOR_VAR = "--missing-alert-flash-color";
const MISSING_ALERT_FLASH_BORDER_COLOR_VAR = "--missing-alert-flash-border-color";
const MISSING_ALERT_FLASH_BG_ALPHA_VAR = "--missing-alert-flash-bg-alpha";
const MISSING_ALERT_FLASH_OUTLINE_ALPHA_VAR = "--missing-alert-flash-outline-alpha";
const MISSING_ALERT_FLASH_GLOW_ALPHA_VAR = "--missing-alert-flash-glow-alpha";
const MISSING_ALERT_FLASH_GLOW_RADIUS_VAR = "--missing-alert-flash-glow-radius";
const MISSING_ALERT_FLASH_CSS_VAR_NAMES = [
    MISSING_ALERT_FLASH_COLOR_VAR,
    MISSING_ALERT_FLASH_BORDER_COLOR_VAR,
    MISSING_ALERT_FLASH_BG_ALPHA_VAR,
    MISSING_ALERT_FLASH_OUTLINE_ALPHA_VAR,
    MISSING_ALERT_FLASH_GLOW_ALPHA_VAR,
    MISSING_ALERT_FLASH_GLOW_RADIUS_VAR,
];
const tour_table_header_height = 32;
const tour_table_row_height = 28;

const EMPTY_REASON_ACTIONS = {
    radio_band: { label: "Radio-band filter", button: "Use selected bands" },
    bands: { label: "Band filters", button: "Enable all" },
    modes: { label: "Mode filters", button: "Enable all" },
    dx_continents: { label: "DX continent filters", button: "Enable all" },
    spotter_continents: { label: "Spotter continent filters", button: "Enable all" },
    show_only: { label: "Show-only filters", button: "Turn off" },
    hide: { label: "Hide filters", button: "Turn off" },
};

function get_empty_spots_copy(empty_state) {
    if (empty_state.kind === "history") {
        return { title: "No spots in selected time range", hint: null };
    }
    if (empty_state.kind === "source") {
        const source =
            empty_state.source === "cluster" ? "cluster" : empty_state.source.toUpperCase();
        return { title: `No ${source} spots received`, hint: null };
    }

    return { title: "No spots" };
}

export function get_active_spot_table_style({
    is_previewed,
    is_pinned,
    is_radio_match,
    normal_background,
    normal_text,
    band,
    light_band,
    band_text,
}) {
    let background_color = normal_background;
    let text_color = normal_text;
    let edge_style;

    if (is_pinned) {
        background_color = light_band;
        text_color = band_text;
        edge_style = `inset 4px 0 0 ${band}`;
    } else if (is_radio_match) {
        background_color = `color-mix(in srgb, ${normal_background} 60%, ${light_band})`;
    } else if (is_previewed) {
        background_color = `color-mix(in srgb, ${normal_background} 88%, ${light_band})`;
        edge_style = `inset 2px 0 0 ${band}`;
    }

    return { background_color, text_color, edge_style };
}

export function get_tour_row_index(spots_count, table_height) {
    if (spots_count <= 0) return -1;

    const usable_height = Math.max(0, table_height - tour_table_header_height);
    const visible_rows = Math.max(1, Math.floor(usable_height / tour_table_row_height));
    return Math.min(spots_count - 1, Math.floor((visible_rows - 1) / 2));
}

const missing_alert_callsign_style = {
    backgroundColor: `rgb(var(${MISSING_ALERT_FLASH_COLOR_VAR}, 239 68 68) / var(${MISSING_ALERT_FLASH_BG_ALPHA_VAR}, 0))`,
    boxShadow: `0 0 0 2px rgb(var(${MISSING_ALERT_FLASH_BORDER_COLOR_VAR}, 255 255 255) / var(${MISSING_ALERT_FLASH_OUTLINE_ALPHA_VAR}, 0)), 0 0 var(${MISSING_ALERT_FLASH_GLOW_RADIUS_VAR}, 0) rgb(var(${MISSING_ALERT_FLASH_COLOR_VAR}, 239 68 68) / var(${MISSING_ALERT_FLASH_GLOW_ALPHA_VAR}, 0))`,
};

function get_rgb_channels(color, fallback) {
    if (typeof color !== "string") return fallback;

    const value = color.trim();
    const short_hex_match = value.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
    if (short_hex_match) {
        const [, r, g, b] = short_hex_match;
        return get_rgb_channels(`#${r}${r}${g}${g}${b}${b}`, fallback);
    }

    const hex_match = value.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (!hex_match) return fallback;

    const [, r, g, b] = hex_match;
    return [r, g, b].map(channel => Number.parseInt(channel, 16)).join(" ");
}

function get_missing_alert_flash_css_vars(colors) {
    const phase = get_missing_alert_flash_phase();
    return {
        [MISSING_ALERT_FLASH_COLOR_VAR]: get_rgb_channels(
            colors.spots.missing_alert_flash,
            "239 68 68",
        ),
        [MISSING_ALERT_FLASH_BORDER_COLOR_VAR]: get_rgb_channels(
            colors.spots.missing_alert_flash_border,
            "255 255 255",
        ),
        [MISSING_ALERT_FLASH_BG_ALPHA_VAR]: String(0.12 + phase * 0.82),
        [MISSING_ALERT_FLASH_OUTLINE_ALPHA_VAR]: String(phase * 0.7),
        [MISSING_ALERT_FLASH_GLOW_ALPHA_VAR]: String(0.2 + phase * 0.7),
        [MISSING_ALERT_FLASH_GLOW_RADIUS_VAR]: `${2 + phase * 10}px`,
    };
}

const pota_cell_classes = {
    ...cell_classes,
    time: "w-[15%] md:w-[9%] xl:w-[8%]",
    flag: "w-[13%]",
    dx_callsign: "w-[15%]",
    freq: "w-[12%]",
    band: "w-[12%] hidden align-middle md:table-cell",
    spotter_callsign: "w-[15%]",
    mode: "w-[10%]",
    pota_reference: "w-[15%] hidden md:table-cell",
};

const sota_cell_classes = {
    ...pota_cell_classes,
    flag: "w-[7%]",
    dx_callsign: "w-[13%]",
    freq: "w-[10%]",
    band: "w-[10%] hidden align-middle md:table-cell",
    spotter_callsign: "w-[14%]",
    mode: "w-[9%]",
    pota_reference: "w-[14%] hidden md:table-cell",
    sota_points: "w-[11%] hidden md:table-cell",
};

const columns = [
    { title: "Time", field: "time" },
    { title: "", field: "flag", sorting: false },
    { title: "DX", field: "dx_callsign" },
    { title: "Freq", field: "freq" },
    { title: "Band", field: "band" },
    { title: "Spotter", field: "spotter_callsign" },
    { title: "Mode", field: "mode" },
    { title: "Comment", field: "comment", sorting: false },
];

const lotw_status_details = {
    frequent: {
        label: "LoTW: active (last upload within 180 days)",
        symbol: "✓",
        className: "bg-emerald-700 text-white",
    },
    infrequent: {
        label: "LoTW: user, last upload over 180 days ago",
        symbol: "~",
        className: "bg-amber-500 text-slate-950",
    },
    non_user: {
        label: "LoTW: no user activity found",
        symbol: "—",
        className: "bg-slate-500 text-white",
    },
};

export function get_lotw_status_details(status) {
    return (
        lotw_status_details[status] ?? {
            label: "LoTW status unavailable",
            symbol: "?",
            className: "bg-slate-400 text-slate-950",
        }
    );
}

export function LoTWStatus({ status, tooltip_style }) {
    const popup_anchor = useRef(null);
    const [is_hovered, set_is_hovered] = useState(false);

    if (status === "non_user") return null;

    const { label, symbol, className } = get_lotw_status_details(status);

    return (
        <>
            <span
                ref={popup_anchor}
                className={`inline-flex size-3 items-center justify-center rounded-full text-[9px] leading-none ${className}`}
                role="img"
                aria-label={label}
                onMouseEnter={() => set_is_hovered(true)}
                onMouseLeave={() => set_is_hovered(false)}
            >
                {symbol}
            </span>
            {is_hovered && (
                <Popup anchor_ref={popup_anchor} keep_in_view={true}>
                    <div
                        className="py-1 px-2 rounded shadow-lg text-xs whitespace-nowrap"
                        role="tooltip"
                        style={tooltip_style}
                    >
                        {label}
                    </div>
                </Popup>
            )}
        </>
    );
}

const pota_columns = [
    { title: "Time", field: "time" },
    { title: "", field: "flag", sorting: false },
    { title: "Activator", field: "dx_callsign" },
    { title: "Freq", field: "freq" },
    { title: "Band", field: "band" },
    { title: "Spotter", field: "spotter_callsign" },
    { title: "Mode", field: "mode" },
    { title: "Ref", field: "pota_reference" },
];

const sota_columns = [...pota_columns, { title: "Points", field: "sota_points" }];

function get_sota_points_style(points) {
    const clamped_points = Math.max(1, Math.min(10, Number(points)));
    const ratio = (clamped_points - 1) / 9;
    const hue = Math.round(ratio * 120);
    return {
        backgroundColor: `hsl(${hue}, 75%, 42%)`,
        color: clamped_points >= 4 && clamped_points <= 7 ? "#111827" : "#ffffff",
    };
}

// Every row has several FitText. Measuring each one right after resizing the previous
// one forces a layout of the whole table per measurement, so all the pending texts
// are fitted together: reset them, measure them all, then resize them all.
const pending_fits = new Set();

function fit_pending_texts() {
    const fits = [...pending_fits];
    pending_fits.clear();

    for (const { text } of fits) {
        if (text.style.fontSize !== "") text.style.fontSize = "";
    }

    const minimum_size = 9;
    const shrunk = [];
    const sizes = fits.map(fit => {
        const { container, text } = fit;
        const available_width = container.clientWidth;
        fit.width = available_width;
        if (available_width <= 0 || text.scrollWidth <= available_width) return null;

        const style = getComputedStyle(text);
        const maximum_size = Number.parseFloat(style.fontSize) || 14;
        const padding =
            Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
        const ratio = (available_width - padding) / (text.scrollWidth - padding);
        return Math.max(
            Math.min(minimum_size, maximum_size),
            Math.floor(maximum_size * ratio * 4) / 4,
        );
    });

    fits.forEach((fit, index) => {
        if (sizes[index] === null) return;
        fit.size = sizes[index];
        fit.text.style.fontSize = `${fit.size}px`;
        shrunk.push(fit);
    });

    // Text width is not exactly proportional to the font size, so step down until it fits
    for (let pass = 0; pass < 3; pass += 1) {
        const overflowing = shrunk.filter(
            ({ container, text, size }) =>
                size > minimum_size && text.scrollWidth > container.clientWidth,
        );
        if (overflowing.length === 0) return;

        const next_sizes = overflowing.map(({ container, text, size }) =>
            Math.max(
                minimum_size,
                Math.floor(((size * container.clientWidth) / text.scrollWidth) * 4) / 4 - 0.25,
            ),
        );
        overflowing.forEach((fit, index) => {
            fit.size = next_sizes[index];
            fit.text.style.fontSize = `${fit.size}px`;
        });
    }
}

function queue_fit(fit) {
    if (pending_fits.size === 0) requestAnimationFrame(fit_pending_texts);
    pending_fits.add(fit);
}

export function FitText({ value, children, className = "", style, title }) {
    const container_ref = useRef(null);
    const text_ref = useRef(null);

    useLayoutEffect(() => {
        const container = container_ref.current;
        const text = text_ref.current;
        if (!container || !text) return;

        const fit = { container, text, width: null, size: null };
        queue_fit(fit);
        if (typeof ResizeObserver === "undefined") return () => pending_fits.delete(fit);

        const resize_observer = new ResizeObserver(() => {
            if (container.clientWidth !== fit.width) queue_fit(fit);
        });
        resize_observer.observe(container);
        return () => {
            resize_observer.disconnect();
            pending_fits.delete(fit);
        };
    }, [value]);

    return (
        <span ref={container_ref} className="block w-full min-w-0 whitespace-nowrap">
            <span
                ref={text_ref}
                className={`inline-block ${className}`}
                style={style}
                title={title}
            >
                {children}
            </span>
        </span>
    );
}

export function get_spot_entity_label(spot) {
    return get_dxcc_label(spot.dx_dxcc_code);
}

function Callsign({ callsign }) {
    return (
        <FitText value={callsign} title={callsign}>
            <a href={`https://www.qrz.com/db/${callsign}`} target="_blank" rel="noreferrer">
                {callsign}
            </a>
        </FitText>
    );
}

const Spot = forwardRef(function Spot(
    {
        spot,
        is_even,
        hovered_spot,
        pinned_spot,
        set_pinned_spot,
        set_hovered_spot,
        set_cat_to_spot,
        can_set_cat,
        on_context_menu,
        is_new_spot,
        cell_classes,
        is_pota_mode,
        show_sota_points,
        is_tour_row,
    },
    ref,
) {
    const { current_freq_spots, is_history_mode, is_callsign_search } = useSpotData();
    const { settings } = useSettings();
    const [is_fading, set_is_fading] = useState(false);

    useEffect(() => {
        if (is_new_spot) {
            set_is_fading(false);

            const timer = setTimeout(() => {
                set_is_fading(true);
            }, 100);
            return () => clearTimeout(timer);
        }
        set_is_fading(false);
    }, [is_new_spot]);

    const { format_time, format_date } = useTimeZone();
    const spot_date = new Date(spot.time * 1000);
    const formatted_time = format_time(spot_date);
    // A callsign search spans days, so the time alone is ambiguous
    const formatted_date = is_callsign_search ? format_date(spot_date) : null;
    const is_same_freq = current_freq_spots.includes(spot.id);
    const is_pinned = spot.id === pinned_spot;
    const is_previewed = spot.id === hovered_spot.id;

    const { colors, dev_mode } = useColors();
    let row_classes;

    const is_missing_alerted = Boolean(spot.missingNeeded?.is_needed);
    const is_regular_alerted = spot.is_alerted && !spot.is_dxpedition;
    const is_dxpedition_alerted = spot.is_alerted && spot.is_dxpedition;

    if (is_regular_alerted) {
        row_classes = "outline-4 outline outline-dashed outline-offset-[-2px] border-white";
    }

    const color = colors.bands[spot.band];
    let background_color;
    let text_color;

    let normal_bg_color;
    let normal_text_color;
    if (is_even) {
        normal_bg_color = colors.table.odd_row;
        normal_text_color = colors.table.even_text;
    } else {
        normal_bg_color = colors.table.even_row;
        normal_text_color = colors.table.odd_text;
    }

    const active_style = get_active_spot_table_style({
        is_previewed,
        is_pinned,
        is_radio_match: is_same_freq,
        normal_background: normal_bg_color,
        normal_text: normal_text_color,
        band: color,
        light_band: colors.light_bands[spot.band],
        band_text: colors.text[spot.band],
    });

    if (!is_pinned && !is_previewed && is_new_spot && !is_fading) {
        background_color = colors.light_bands[spot.band];
        text_color = colors.text[spot.band];
    } else {
        background_color = active_style.background_color;
        text_color = active_style.text_color;
    }

    const [is_flag_hovered, set_is_flag_hovered] = useState(false);
    const [is_reference_hovered, set_is_reference_hovered] = useState(false);
    const [is_missing_hovered, set_is_missing_hovered] = useState(false);
    const { dx_label, is_us_state_entity, is_canada_entity } = get_spot_dxcc_display(
        spot,
        is_history_mode ? "history" : "live",
    );
    const state_name = is_canada_entity
        ? STATES.Canada?.[spot.dx_state]
        : is_us_state_entity
          ? STATES.USA?.[spot.dx_state]
          : null;

    let dx_column;
    let dx_state;
    if (
        settings.show_state_abbreviations &&
        spot.dx_state &&
        (is_us_state_entity || is_canada_entity || dev_mode)
    ) {
        dx_state = `(${spot.dx_state})`;
    } else {
        dx_state = "";
    }
    if (settings.show_flags) {
        const flag = get_dxcc_flag(spot.dx_dxcc_code);
        dx_column = flag ? (
            <>
                <img
                    className="m-auto"
                    width="16"
                    src={flag}
                    loading="lazy"
                    decoding="async"
                    alt={`${dx_label} flag`}
                />
                {dx_state}
            </>
        ) : (
            ""
        );
    } else {
        dx_column = (
            <small className="leading-none">
                {dx_label} {dx_state}
            </small>
        );
    }

    const popup_anchor = useRef(null);
    const reference_popup_anchor = useRef(null);
    const missing_popup_anchor = useRef(null);
    const comment = (spot.comment ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

    return (
        <tr
            ref={ref}
            data-tour={is_tour_row ? "spot-row" : undefined}
            data-tour-state={is_tour_row ? (is_pinned ? "pinned" : "unpinned") : undefined}
            data-pinned={is_pinned}
            data-spot-id={spot.id}
            style={{
                backgroundColor: background_color,
                outlineColor: is_regular_alerted ? colors.light_bands[spot.band] : "",
                border: is_regular_alerted ? `3px solid ${colors.spots.alert_border}` : "",
                color: text_color,
                transition: is_new_spot
                    ? "background-color 2.5s ease-out, color 2.5s ease-out"
                    : "none",
            }}
            className={`${row_classes} h-7 z-40`}
            onMouseEnter={() => set_hovered_spot({ source: "table", id: spot.id })}
            onClick={() => set_pinned_spot(spot.id)}
        >
            <td className={cell_classes.time} style={{ boxShadow: active_style.edge_style }}>
                {is_pinned ? (
                    <div className="m-auto w-fit">
                        <X
                            size="16"
                            on_click={event => {
                                event.stopPropagation();
                                return set_pinned_spot(null);
                            }}
                        />
                    </div>
                ) : formatted_date ? (
                    <div className="leading-tight">
                        {formatted_time}
                        <div className="text-xs opacity-70">{formatted_date}</div>
                    </div>
                ) : (
                    formatted_time
                )}
            </td>

            <td
                onContextMenu={event => {
                    event.preventDefault();
                    on_context_menu(event, spot, "flag");
                }}
                className={cell_classes.flag}
                data-tour={is_tour_row ? "spot-row-flag" : undefined}
            >
                <div
                    className="relative cursor-pointer"
                    ref={popup_anchor}
                    onMouseEnter={_ => set_is_flag_hovered(true)}
                    onMouseLeave={_ => set_is_flag_hovered(false)}
                >
                    {dx_column}
                </div>
                {is_flag_hovered && settings.show_flags ? (
                    <Popup anchor_ref={popup_anchor}>
                        <div
                            className="py-0 px-2 h-[24px] whitespace-nowrap rounded shadow-lg"
                            style={{
                                color: colors.theme.text,
                                background: colors.theme.background,
                            }}
                        >
                            {dx_label}
                            {spot.dx_state && (is_us_state_entity || is_canada_entity) && state_name
                                ? `, ${state_name}`
                                : ""}
                        </div>
                    </Popup>
                ) : (
                    ""
                )}
            </td>
            <td
                className={`${cell_classes.dx_callsign} font-semibold`}
                data-tour={is_tour_row ? "spot-row-dx-callsign" : undefined}
                style={{
                    outline: is_dxpedition_alerted
                        ? `2px solid ${colors.spots.dxpedition_alert}`
                        : "none",
                    outlineOffset: "-3px",
                    padding: "4px",
                }}
                onContextMenu={event => {
                    event.preventDefault();
                    on_context_menu(event, spot, "callsign", false);
                }}
            >
                <span
                    ref={missing_popup_anchor}
                    className="relative block w-full min-w-0"
                    onMouseEnter={() => {
                        if (spot.missingNeeded?.is_needed) set_is_missing_hovered(true);
                    }}
                    onMouseLeave={() => set_is_missing_hovered(false)}
                >
                    <span className="flex w-full min-w-0 items-center gap-1">
                        <span
                            className={`min-w-0 flex-1 ${is_missing_alerted ? "rounded px-1" : ""}`}
                            style={is_missing_alerted ? missing_alert_callsign_style : undefined}
                        >
                            <Callsign callsign={spot.dx_callsign} />
                        </span>
                        <LoTWStatus
                            status={spot.dx_lotw_status}
                            tooltip_style={{
                                color: colors.theme.text,
                                background: colors.theme.background,
                            }}
                        />
                        {is_dxpedition_alerted && <span title="DXpedition">⭐</span>}
                    </span>
                </span>
                {is_missing_hovered && spot.missingNeeded?.is_needed && (
                    <Popup anchor_ref={missing_popup_anchor}>
                        <div
                            className="py-1 px-2 rounded shadow-lg max-w-xs whitespace-normal"
                            style={{
                                color: colors.theme.text,
                                background: colors.theme.background,
                            }}
                        >
                            {spot.missingNeeded.reasons.slice(0, 5).map((reason, index) => (
                                <div key={index} className="text-xs">
                                    {reason.label}
                                </div>
                            ))}
                            {spot.missingNeeded.reasons.length > 5 && (
                                <div className="text-xs opacity-75 mt-1">
                                    +{spot.missingNeeded.reasons.length - 5} more
                                </div>
                            )}
                        </div>
                    </Popup>
                )}
            </td>
            <td
                className={cell_classes.freq}
                data-tour={is_tour_row ? "spot-row-frequency" : undefined}
                style={{ fontWeight: is_same_freq ? 600 : undefined }}
                onClick={
                    can_set_cat
                        ? event => {
                              event.stopPropagation();
                              set_cat_to_spot(spot, { notify_logger: true });
                          }
                        : undefined
                }
            >
                <div className="w-full md:hidden">
                    <FitText
                        value={spot.freq}
                        className={`rounded-full px-1 tabular-nums ${can_set_cat ? "cursor-pointer" : ""}`}
                        style={{ backgroundColor: color, color: colors.text[spot.band] }}
                        title={String(spot.freq)}
                    >
                        {spot.freq}
                    </FitText>
                </div>
                <div className="hidden w-full md:block">
                    <FitText
                        value={spot.freq}
                        className={`rounded-full px-1 tabular-nums ${can_set_cat ? "cursor-pointer" : ""}`}
                        title={String(spot.freq)}
                    >
                        {spot.freq}
                    </FitText>
                </div>
            </td>
            <td className={cell_classes.band} data-tour={is_tour_row ? "spot-row-band" : undefined}>
                <p
                    className="inline-block min-w-[2.75rem] px-1 rounded-full font-medium whitespace-nowrap"
                    style={{
                        backgroundColor: color,
                        color: colors.text[spot.band],
                    }}
                >
                    {spot.band}
                </p>
            </td>
            <td
                className={cell_classes.spotter_callsign}
                data-tour="spot-row-spotter"
                onContextMenu={event => {
                    event.preventDefault();
                    on_context_menu(event, spot, "callsign", true);
                }}
            >
                <Callsign callsign={spot.spotter_callsign} />
            </td>
            <td className={cell_classes.mode} data-tour={is_tour_row ? "spot-row-mode" : undefined}>
                {spot.mode}
            </td>
            {is_pota_mode ? (
                <>
                    <td className={cell_classes.pota_reference}>
                        <div
                            ref={reference_popup_anchor}
                            className="cursor-help"
                            onMouseEnter={() => set_is_reference_hovered(true)}
                            onMouseLeave={() => set_is_reference_hovered(false)}
                        >
                            {spot.pota_reference}
                        </div>
                        {is_reference_hovered && spot.pota_name ? (
                            <Popup anchor_ref={reference_popup_anchor} keep_in_view={true}>
                                <div
                                    className="py-1 px-2 rounded shadow-lg max-w-xs whitespace-normal"
                                    style={{
                                        color: colors.theme.text,
                                        background: colors.theme.background,
                                    }}
                                >
                                    {spot.pota_name}
                                </div>
                            </Popup>
                        ) : (
                            ""
                        )}
                    </td>
                    {show_sota_points ? (
                        <td className={cell_classes.sota_points}>
                            {spot.sota_points != null ? (
                                <span
                                    className="inline-block min-w-[1.75rem] px-2 rounded-full font-semibold"
                                    style={get_sota_points_style(spot.sota_points)}
                                >
                                    {spot.sota_points}
                                </span>
                            ) : (
                                ""
                            )}
                        </td>
                    ) : (
                        ""
                    )}
                </>
            ) : (
                <td
                    className={cell_classes.comment}
                    title={comment}
                    data-tour={is_tour_row ? "spot-row-comment" : undefined}
                >
                    {comment}
                </td>
            )}
        </tr>
    );
});

function update_parity_map(parity, prev_sort, table_sort, spots) {
    if (
        prev_sort.current.column !== table_sort.column ||
        prev_sort.current.ascending !== table_sort.ascending
    ) {
        parity.clear();
        prev_sort.current = table_sort;
    }

    const current_ids = new Set(spots.map(s => s.id));
    for (const id of parity.keys()) {
        if (!current_ids.has(id)) parity.delete(id);
    }

    for (let i = 0; i < spots.length; i++) {
        const id = spots[i].id;
        if (!parity.has(id)) {
            if (i > 0) {
                parity.set(id, !parity.get(spots[i - 1].id));
            } else if (spots.length > 1 && parity.has(spots[1].id)) {
                parity.set(id, !parity.get(spots[1].id));
            } else {
                parity.set(id, true);
            }
        } else if (i > 0 && parity.get(id) === parity.get(spots[i - 1].id)) {
            parity.set(id, !parity.get(spots[i - 1].id));
        }
    }
}

function HeaderCell({ title, field, cell_classes, table_sort, set_table_sort, sorting = true }) {
    const { colors } = useColors();
    let direction = <span className="w-[0.8em] h-[1.5em] shrink-0" />;
    if (table_sort.column === field && sorting) {
        if (table_sort.ascending) {
            direction = (
                <svg className="w-[0.8em] h-[1.5em] shrink-0" viewBox="0 0 16 16" fill="none">
                    <path
                        d="M10 8L14 8V10L8 16L2 10V8H6V0L10 4.76995e-08V8Z"
                        fill={colors.table.header_arrow}
                    />
                </svg>
            );
        } else {
            direction = (
                <svg className="w-[0.8em] h-[1.5em] shrink-0" viewBox="0 0 16 16" fill="none">
                    <path
                        d="M6 8L2 8L2 6L8 5.24536e-07L14 6L14 8L10 8L10 16L6 16L6 8Z"
                        fill={colors.table.header_arrow}
                    />
                </svg>
            );
        }
    }
    function set_sort() {
        if (table_sort.column === field) {
            set_table_sort({ ...table_sort, ascending: !table_sort.ascending });
        } else {
            set_table_sort({ column: field, ascending: false });
        }
    }
    return (
        <td
            className={`sticky top-0 z-40 h-8 ${sorting ? "cursor-pointer " : ""}${cell_classes[field]}`}
            data-tour={`table-header-${field}`}
            data-tour-state={
                sorting && table_sort.column === field
                    ? table_sort.ascending
                        ? "ascending"
                        : "descending"
                    : "inactive"
            }
            style={{
                backgroundColor: colors.table.header,
                color: colors.table.header_text,
                borderBottom: `2px solid ${colors.table.header_arrow}`,
            }}
            onClick={() => (sorting ? set_sort() : "")}
        >
            <div className="flex justify-center items-center h-full font-bold">
                {direction}
                <span>{title}</span>
            </div>
        </td>
    );
}

function SpotsTable({ table_sort, set_table_sort, set_cat_to_spot }) {
    const { colors } = useColors();
    const { is_cat_available } = useRadio();
    const can_set_cat = is_cat_available();
    const {
        spots,
        empty_state,
        new_spot_ids,
        current_freq_spots,
        network_state,
        is_history_mode,
        fetch_state,
    } = useSpotData();
    const {
        hovered_spot,
        set_hovered_spot,
        pinned_spot,
        set_pinned_spot,
        is_pota_mode,
        selected_reference_type,
    } = useSpotInteraction();
    const {
        get_filter_add_status,
        add_filter_if_allowed,
        setFilterKeys,
        setRadioModeFilter,
        setCallsignFilters,
    } = useFilters();
    const { settings } = useSettings();
    const row_refs = useRef({});
    const table_flash_ref = useRef(null);
    const [tour_row_index, set_tour_row_index] = useState(4);
    const has_missing_alerted_spots = spots.some(spot => spot.missingNeeded?.is_needed);

    useEffect(() => {
        const element = table_flash_ref.current;
        if (!element) return;

        if (!has_missing_alerted_spots) {
            for (const name of MISSING_ALERT_FLASH_CSS_VAR_NAMES) {
                element.style.removeProperty(name);
            }
            return;
        }

        const request_frame =
            globalThis.requestAnimationFrame ?? (callback => setTimeout(callback, 16));
        const cancel_frame = globalThis.cancelAnimationFrame ?? clearTimeout;
        let animation_id = null;

        function animate() {
            const flash_vars = get_missing_alert_flash_css_vars(colors);
            for (const [name, value] of Object.entries(flash_vars)) {
                element.style.setProperty(name, value);
            }
            animation_id = request_frame(animate);
        }

        animate();

        return () => {
            if (animation_id != null) {
                cancel_frame(animation_id);
            }
        };
    }, [has_missing_alerted_spots, colors.spots]);

    useEffect(() => {
        const element = table_flash_ref.current;
        if (!element) return;

        function update_tour_row_index() {
            set_tour_row_index(get_tour_row_index(spots.length, element.clientHeight));
        }

        update_tour_row_index();

        if (typeof ResizeObserver === "undefined") {
            window.addEventListener("resize", update_tour_row_index);
            return () => window.removeEventListener("resize", update_tour_row_index);
        }

        const resize_observer = new ResizeObserver(update_tour_row_index);
        resize_observer.observe(element);
        return () => resize_observer.disconnect();
    }, [spots.length]);

    const parity_map = useRef(new Map());
    const prev_sort = useRef(table_sort);
    update_parity_map(parity_map.current, prev_sort, table_sort, spots);
    const show_sota_points = selected_reference_type === "sota";
    const table_cell_classes = show_sota_points
        ? sota_cell_classes
        : is_pota_mode
          ? pota_cell_classes
          : cell_classes;
    const table_columns = show_sota_points ? sota_columns : is_pota_mode ? pota_columns : columns;
    const selected_tour_row_index =
        spots.length > 0 ? Math.min(tour_row_index, spots.length - 1) : -1;
    const show_empty_state =
        empty_state != null &&
        (is_history_mode ? fetch_state === "done" : network_state === "connected");
    const empty_copy = show_empty_state ? get_empty_spots_copy(empty_state) : null;

    function apply_empty_reason(reason) {
        switch (reason) {
            case "radio_band":
                setRadioModeFilter(false);
                break;
            case "bands":
                setFilterKeys("bands", true, settings.disabled_bands);
                break;
            case "modes":
                setFilterKeys("modes", true, settings.disabled_modes);
                break;
            case "dx_continents":
                setFilterKeys("dx_continents", true);
                break;
            case "spotter_continents":
                setFilterKeys("spotter_continents", true);
                break;
            case "show_only":
                setCallsignFilters(state => ({ ...state, is_show_only_filters_active: false }));
                break;
            case "hide":
                setCallsignFilters(state => ({ ...state, is_hide_filters_active: false }));
                break;
        }
    }

    const [context_menu, set_context_menu] = useState({
        visible: false,
        x: 0,
        y: 0,
        spot: null,
        is_spotter: false,
        menu_type: "callsign",
    });

    const build_filter_action = ({ add_label, remove_label, build_filter }) => ({
        label: spot => {
            const candidate_filter = build_filter(spot);
            const status = get_filter_add_status(candidate_filter);
            const resolved_add_label =
                typeof add_label === "function" ? add_label(spot) : add_label;
            const resolved_remove_label =
                typeof remove_label === "function" ? remove_label(spot) : remove_label;
            return status.status === "remove" ? resolved_remove_label : resolved_add_label;
        },
        onClick: spot => {
            const candidate_filter = build_filter(spot);
            add_filter_if_allowed(candidate_filter);
        },
    });

    const get_context_menu_actions = menu_type => {
        if (menu_type === "flag") {
            return [
                build_filter_action({
                    add_label: spot => `Add Alert for ${get_spot_entity_label(spot)}`,
                    remove_label: spot => `Remove Alert for ${get_spot_entity_label(spot)}`,
                    build_filter: spot => ({
                        action: "alert",
                        type: "entity",
                        value: spot.dx_dxcc_code,
                        spotter_or_dx: "dx",
                    }),
                }),
                build_filter_action({
                    add_label: spot => `Add Show Only ${get_spot_entity_label(spot)}`,
                    remove_label: spot => `Remove Show Only ${get_spot_entity_label(spot)}`,
                    build_filter: spot => ({
                        action: "show_only",
                        type: "entity",
                        value: spot.dx_dxcc_code,
                        spotter_or_dx: "dx",
                    }),
                }),
                build_filter_action({
                    add_label: spot => `Add Hide ${get_spot_entity_label(spot)}`,
                    remove_label: spot => `Remove Hide ${get_spot_entity_label(spot)}`,
                    build_filter: spot => ({
                        action: "hide",
                        type: "entity",
                        value: spot.dx_dxcc_code,
                        spotter_or_dx: "dx",
                    }),
                }),
            ];
        }
        return [
            {
                label: spot => "Open QRZ Profile",
                onClick: spot => {
                    const callsign = context_menu.is_spotter
                        ? spot.spotter_callsign
                        : spot.dx_callsign;
                    window.open(`https://www.qrz.com/db/${callsign}`, "_blank");
                },
            },
            ...(context_menu.is_spotter
                ? []
                : [
                      {
                          label: spot => "Quick Spot",
                          onClick: spot => {
                              document.dispatchEvent(
                                  new CustomEvent(QUICK_SPOT_EVENT, {
                                      detail: {
                                          callsign: spot.dx_callsign,
                                          freq: spot.freq,
                                          comment: "",
                                      },
                                  }),
                              );
                          },
                      },
                      // The history search looks up DX callsigns only
                      {
                          label: () => "View History",
                          onClick: spot => view_callsign_history(spot.dx_callsign),
                      },
                  ]),
            {
                label: spot => (spot.id === pinned_spot ? "Unpin Spot" : "Pin Spot"),
                onClick: spot => {
                    set_pinned_spot(spot.id === pinned_spot ? null : spot.id);
                },
            },
            build_filter_action({
                add_label: "Add Alert",
                remove_label: "Remove Alert",
                build_filter: spot => {
                    const is_spotter = context_menu.is_spotter;
                    return {
                        action: "alert",
                        type: "prefix",
                        value: is_spotter ? spot.spotter_callsign : spot.dx_callsign,
                        spotter_or_dx: is_spotter ? "spotter" : "dx",
                    };
                },
            }),
            build_filter_action({
                add_label: "Add Show Only Filter",
                remove_label: "Remove Show Only Filter",
                build_filter: spot => {
                    const is_spotter = context_menu.is_spotter;
                    return {
                        action: "show_only",
                        type: "prefix",
                        value: is_spotter ? spot.spotter_callsign : spot.dx_callsign,
                        spotter_or_dx: is_spotter ? "spotter" : "dx",
                    };
                },
            }),
            build_filter_action({
                add_label: "Add Hide Filter",
                remove_label: "Remove Hide Filter",
                build_filter: spot => {
                    const is_spotter = context_menu.is_spotter;
                    return {
                        action: "hide",
                        type: "prefix",
                        value: is_spotter ? spot.spotter_callsign : spot.dx_callsign,
                        spotter_or_dx: is_spotter ? "spotter" : "dx",
                    };
                },
            }),
        ];
    };

    const handle_context_menu = (event, spot, menu_type, is_spotter = false) => {
        event.preventDefault();
        const x = event.clientX;
        const y = event.clientY;

        set_context_menu({
            visible: true,
            x,
            y,
            spot,
            is_spotter,
            menu_type,
        });
    };

    useEffect(() => {
        function handle_tour_table_context_menu(event) {
            const detail = event.detail ?? {};
            if (detail.open === false) {
                set_context_menu(current => ({ ...current, visible: false }));
                return;
            }

            const spot = spots[selected_tour_row_index];
            if (!spot || !detail.target || !detail.menu_type) return;

            const target = document.querySelector(detail.target);
            if (!target) return;

            const rect = target.getBoundingClientRect();
            set_context_menu({
                visible: true,
                x: rect.left + rect.width / 2,
                y: rect.top + rect.height / 2,
                spot,
                is_spotter: detail.is_spotter === true,
                menu_type: detail.menu_type,
            });
        }

        document.addEventListener(TOUR_TABLE_CONTEXT_MENU_EVENT, handle_tour_table_context_menu);
        return () => {
            document.removeEventListener(
                TOUR_TABLE_CONTEXT_MENU_EVENT,
                handle_tour_table_context_menu,
            );
        };
    }, [selected_tour_row_index, spots]);

    useEffect(() => {
        function handle_tour_table_spot_row(event) {
            const detail = event.detail ?? {};
            if (detail.pinned === false) {
                set_pinned_spot(null);
                return;
            }

            const spot = spots[selected_tour_row_index];
            if (detail.pinned === true && spot) {
                set_pinned_spot(spot.id);
            }
        }

        document.addEventListener(TOUR_TABLE_SPOT_ROW_EVENT, handle_tour_table_spot_row);
        return () => {
            document.removeEventListener(TOUR_TABLE_SPOT_ROW_EVENT, handle_tour_table_spot_row);
        };
    }, [selected_tour_row_index, set_pinned_spot, spots]);

    useEffect(() => {
        const hovered_ref = row_refs.current[hovered_spot.id];

        if (
            hovered_ref !== undefined &&
            ["spotter", "dx", "arc", "bar", "dxpedition"].includes(hovered_spot.source) &&
            pinned_spot === null
        ) {
            hovered_ref.scrollIntoView({ block: "center", behavior: "instant" });
        }
    }, [hovered_spot, pinned_spot]);

    return (
        <>
            <div
                className="relative text-sm h-full w-full border-x-4 flex flex-col min-h-0"
                data-tour="spots-table"
                style={{
                    borderColor: colors.theme.borders,
                    backgroundColor: colors.theme.background,
                }}
            >
                <CallsignSearch data_tour="table-search" />
                <div
                    ref={table_flash_ref}
                    className="flex-1 min-h-0 overflow-y-scroll overflow-x-hidden"
                >
                    <table
                        className="table-fixed w-full text-center border-separate border-spacing-0"
                        onMouseLeave={_ => set_hovered_spot({ source: null, id: null })}
                    >
                        <tbody className="divide-y">
                            <tr data-tour="table-header-row">
                                {table_columns.map(col => (
                                    <HeaderCell
                                        key={col.field}
                                        title={col.title}
                                        field={col.field}
                                        cell_classes={table_cell_classes}
                                        table_sort={table_sort}
                                        set_table_sort={set_table_sort}
                                        sorting={col.sorting}
                                    />
                                ))}
                            </tr>
                            {empty_copy && (
                                <tr>
                                    <td colSpan={table_columns.length}>
                                        <div
                                            className="mx-auto max-w-sm px-4 py-10"
                                            data-tour="spots-empty-state"
                                            aria-live="polite"
                                            style={{ color: colors.theme.text }}
                                        >
                                            <div className="text-center font-semibold">
                                                {empty_copy.title}
                                            </div>
                                            {empty_state.kind === "hidden" &&
                                                empty_state.reasons.map(reason => {
                                                    const action = EMPTY_REASON_ACTIONS[reason];
                                                    if (!action) return null;
                                                    return (
                                                        <div
                                                            key={reason}
                                                            className="mt-3 flex items-center justify-between gap-4 text-left"
                                                            data-tour={`spots-empty-reason-${reason}`}
                                                        >
                                                            <span>{action.label}</span>
                                                            <Button
                                                                className="shrink-0 px-3 py-1"
                                                                on_click={() =>
                                                                    apply_empty_reason(reason)
                                                                }
                                                            >
                                                                {action.button}
                                                            </Button>
                                                        </div>
                                                    );
                                                })}
                                        </div>
                                    </td>
                                </tr>
                            )}
                            {spots.map((spot, index) => (
                                <Spot
                                    ref={element => (row_refs.current[spot.id] = element)}
                                    key={spot.id}
                                    spot={spot}
                                    is_even={parity_map.current.get(spot.id)}
                                    hovered_spot={hovered_spot}
                                    pinned_spot={pinned_spot}
                                    set_pinned_spot={set_pinned_spot}
                                    set_hovered_spot={set_hovered_spot}
                                    set_cat_to_spot={set_cat_to_spot}
                                    can_set_cat={can_set_cat}
                                    on_context_menu={handle_context_menu}
                                    is_new_spot={new_spot_ids.has(spot.id)}
                                    cell_classes={table_cell_classes}
                                    is_pota_mode={is_pota_mode}
                                    show_sota_points={show_sota_points}
                                    is_tour_row={index === selected_tour_row_index}
                                />
                            ))}
                        </tbody>
                    </table>
                </div>
                <CallsignSearch
                    className="flex md:hidden"
                    compact={true}
                    border_position="top"
                    data_tour="table-search-mobile"
                />
            </div>
            {context_menu.visible && (
                <SpotContextMenu
                    x={context_menu.x}
                    y={context_menu.y}
                    spot={context_menu.spot}
                    is_spotter={context_menu.is_spotter}
                    on_close={() => set_context_menu({ ...context_menu, visible: false })}
                    actions={get_context_menu_actions(context_menu.menu_type)}
                    data_tour="table-context-menu"
                    data_tour_state={context_menu.menu_type}
                />
            )}
        </>
    );
}

export default SpotsTable;
