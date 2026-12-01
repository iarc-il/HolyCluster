import { get_mode_shape } from "@/data/mode_shapes.js";
import { calculate_geographic_azimuth } from "@/utils.js";
import * as d3 from "d3";

function with_alpha(color, alpha) {
    if (typeof color !== "string") return color;

    const value = color.trim();
    const short_hex_match = value.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
    if (short_hex_match) {
        const [, r, g, b] = short_hex_match;
        return with_alpha(`#${r}${r}${g}${g}${b}${b}`, alpha);
    }

    const hex_match = value.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    if (!hex_match) return value;

    const [, r, g, b] = hex_match;
    return `rgba(${Number.parseInt(r, 16)}, ${Number.parseInt(g, 16)}, ${Number.parseInt(b, 16)}, ${alpha})`;
}

export function make_visibility_check(projection) {
    const rotation = projection.rotate();
    const center = [-rotation[0], -rotation[1]];
    return point => d3.geoDistance(center, point) <= Math.PI / 2;
}

// Spot arcs are drawn at this projection precision while a gesture is in progress.
const FAST_PRECISION = 3;
const DEG = Math.PI / 180;
// Pixels beyond the clip circle that a spot can still reach (stroke width, markers).
const CULL_MARGIN_PX = 30;

function to_unit_vector([lon, lat]) {
    const cos_lat = Math.cos(lat * DEG);
    return [cos_lat * Math.cos(lon * DEG), cos_lat * Math.sin(lon * DEG), Math.sin(lat * DEG)];
}

const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
const cross = (u, v) => [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
];

// Returns a predicate that is false only for spots that cannot put a pixel inside the
// clip circle: the great-circle arc between the endpoints stays outside the spherical
// cap that the circle shows. Conservative: any degenerate case keeps the spot.
export function make_spot_cull_check(projection, dims, is_globe) {
    const reach = (dims.radius + CULL_MARGIN_PX) / projection.scale();
    // Azimuthal equidistant: r = scale * d. Orthographic: r = scale * sin(d), d <= 90deg.
    const cap = is_globe ? Math.asin(Math.min(1, reach)) : reach;
    if (!is_globe && cap >= Math.PI - 1e-3) return () => true;

    const cap_cos = Math.cos(cap + 1e-6);
    const [rotate_lon, rotate_lat] = projection.rotate();
    const center = to_unit_vector([-rotate_lon, -rotate_lat]);

    return spot => {
        const a = to_unit_vector(spot.spotter_loc);
        const b = to_unit_vector(spot.dx_loc);
        if (dot(center, a) >= cap_cos || dot(center, b) >= cap_cos) return true;

        const normal = cross(a, b);
        const normal_len2 = dot(normal, normal);
        if (normal_len2 < 1e-12) return true;

        // Closest point of the whole great circle to the center: the center minus its
        // component along the normal.
        const along = dot(center, normal) / normal_len2;
        const closest = center.map((value, i) => value - along * normal[i]);
        const closest_len = Math.hypot(...closest);
        if (closest_len < 1e-9) return true;

        // The arc drawn is the short one, so the closest point only counts if it lies
        // between a and b. Otherwise an endpoint is the closest point, already checked.
        const is_on_arc =
            dot(cross(a, closest), normal) >= 0 && dot(cross(closest, b), normal) >= 0;
        return is_on_arc && dot(center, closest) / closest_len >= cap_cos;
    };
}

export function build_geojson_line(spot) {
    return {
        type: "LineString",
        coordinates: [spot.spotter_loc, spot.dx_loc],
        properties: {
            band: spot.band,
            freq: Number(spot.freq) * 1000,
            mode: spot.mode,
        },
    };
}

function draw_dx_shape_path(context, spot, dx_x, dx_y, dx_size) {
    const shape = get_mode_shape(spot.mode);
    if (shape === "square") {
        context.rect(dx_x - dx_size / 2, dx_y - dx_size / 2, dx_size, dx_size);
    } else if (shape === "triangle") {
        context.moveTo(dx_x, dx_y - dx_size / 2);
        context.lineTo(dx_x - dx_size / 2, dx_y + dx_size / 2);
        context.lineTo(dx_x + dx_size / 2, dx_y + dx_size / 2);
    } else {
        const local_dx_size = dx_size / 1.6;
        const hex_points = [];
        for (let i = 0; i < 6; i++) {
            const angle = (Math.PI / 3) * i;
            const x = dx_x + local_dx_size * Math.cos(angle);
            const y = dx_y + local_dx_size * Math.sin(angle);
            hex_points.push([x, y]);
        }
        context.moveTo(hex_points[0][0], hex_points[0][1]);
        for (let i = 1; i < hex_points.length; i++) {
            context.lineTo(hex_points[i][0], hex_points[i][1]);
        }
    }
    context.closePath();
}

function draw_spot_dx(
    context,
    spot,
    color,
    stroke_color,
    dx_x,
    dx_y,
    dx_size,
    missing_flash_phase,
    missing_flash_color,
) {
    const is_missing_alerted = Boolean(spot.missingNeeded?.is_needed);

    if (is_missing_alerted) {
        context.beginPath();
        draw_dx_shape_path(context, spot, dx_x, dx_y, dx_size + 5 + missing_flash_phase * 5);
        context.strokeStyle = with_alpha(missing_flash_color, 0.45 + missing_flash_phase * 0.45);
        context.lineWidth = 2 + missing_flash_phase * 2;
        context.stroke();
    }

    context.beginPath();
    context.strokeStyle = stroke_color;
    context.fillStyle = color;
    context.lineWidth = 1;
    draw_dx_shape_path(context, spot, dx_x, dx_y, dx_size);
    context.fill();
    if (is_missing_alerted) {
        context.fillStyle = with_alpha(missing_flash_color, 0.2 + missing_flash_phase * 0.65);
        context.fill();
        context.strokeStyle = with_alpha(missing_flash_color, 0.85);
        context.lineWidth = 1.5;
    }
    context.stroke();
}

function draw_spot(
    context,
    spot,
    colors,
    dash_offset,
    missing_flash_phase,
    { is_bold, path_generator, projection, is_visible },
) {
    const line = build_geojson_line(spot);
    let color;

    context.beginPath();
    if (is_bold) {
        color = colors.light_bands[spot.band];
        context.lineWidth = 6;
    } else {
        color = colors.bands[spot.band];
        context.lineWidth = 2;
    }

    context.strokeStyle = color;

    if (spot.is_alerted) {
        context.setLineDash([10, 10]);
        context.lineDashOffset = dash_offset;
    } else {
        context.setLineDash([]);
    }
    path_generator(line);
    context.stroke();
    context.setLineDash([]);

    if (is_visible(spot.dx_loc)) {
        const dx_size = is_bold ? 12 : 10;
        const [dx_x, dx_y] = projection(spot.dx_loc);
        draw_spot_dx(
            context,
            spot,
            color,
            colors.map.spot_outline,
            dx_x,
            dx_y,
            dx_size,
            missing_flash_phase,
            colors.spots?.missing_alert_flash ?? "#ef4444",
        );
    }

    if (is_visible(spot.spotter_loc)) {
        const [spotter_x, spotter_y] = projection(spot.spotter_loc);
        const spotter_radius = is_bold ? 5 : 3;

        context.beginPath();
        context.strokeStyle = colors.map.spot_outline;
        context.fillStyle = color;
        context.lineWidth = 1;
        context.arc(spotter_x, spotter_y, spotter_radius, 0, 2 * Math.PI);
        context.fill();
        context.stroke();
    }
}

function is_centered_on_location(projection, location) {
    if (location == null) return false;
    const [center_lon, center_lat] = projection.rotate().map(value => -value);
    return (
        Math.abs(center_lon - location[0]) < 0.000001 &&
        Math.abs(center_lat - location[1]) < 0.000001
    );
}

function draw_rotator_azimuth(context, dims, azimuth, color, line_width) {
    if (azimuth == null) return;

    const heading = Number(azimuth);
    if (!Number.isFinite(heading)) return;

    const angle = (90 - heading) * (Math.PI / 180);
    const direction_x = Math.cos(angle);
    const direction_y = -Math.sin(angle);
    const radius = dims.radius;
    const start_radius = 0;
    const end_x = dims.center_x + radius * direction_x;
    const end_y = dims.center_y + radius * direction_y;
    const start_x = dims.center_x + start_radius * direction_x;
    const start_y = dims.center_y + start_radius * direction_y;
    const head_size = 12 * dims.scale;
    const head_angle = Math.PI / 7;
    const left_angle = angle + Math.PI - head_angle;
    const right_angle = angle + Math.PI + head_angle;
    const shaft_end_x = end_x - head_size * Math.cos(head_angle) * direction_x;
    const shaft_end_y = end_y - head_size * Math.cos(head_angle) * direction_y;

    context.save();
    context.beginPath();
    context.moveTo(start_x, start_y);
    context.lineTo(shaft_end_x, shaft_end_y);
    context.strokeStyle = with_alpha(color, 0.95);
    context.lineWidth = line_width;
    context.stroke();

    context.beginPath();
    context.moveTo(end_x, end_y);
    context.lineTo(
        end_x + head_size * Math.cos(left_angle),
        end_y - head_size * Math.sin(left_angle),
    );
    context.lineTo(
        end_x + head_size * Math.cos(right_angle),
        end_y - head_size * Math.sin(right_angle),
    );
    context.closePath();
    context.fillStyle = with_alpha(color, 0.95);
    context.fill();
    context.restore();
}

export function is_animated_spot(spot) {
    return Boolean(spot.is_alerted || spot.missingNeeded?.is_needed);
}

// Spots are split over three transparent canvases so the alert animation only has to
// redraw its own layer: "base" draws the regular spots, "alert" the animated (alerted)
// spots, and "top" what must stay above both: the hovered/pinned regular spot, the
// azimuth line, the rotator arrows and the home marker.
export function draw_spots(
    context,
    spots,
    colors,
    hovered_spot,
    pinned_spot,
    hovered_band,
    current_freq_spots,
    dims,
    dash_offset,
    projection,
    is_globe,
    home_location,
    rotator_azimuth,
    rotator_target_azimuth,
    missing_flash_phase,
    layer,
    fast = false,
) {
    const saved_precision = projection.precision();
    if (fast) projection.precision(FAST_PRECISION);
    const restore_precision = () => {
        if (fast) projection.precision(saved_precision);
    };
    const path_generator = d3.geoPath().projection(projection).context(context);
    const is_visible = is_globe ? make_visibility_check(projection) : () => true;

    context.save();

    context.beginPath();
    context.arc(dims.center_x, dims.center_y, dims.radius, 0, 2 * Math.PI);
    context.clip();

    const may_be_visible = make_spot_cull_check(projection, dims, is_globe);
    const draw = (spot, is_bold) => {
        if (!may_be_visible(spot)) return;
        draw_spot(context, spot, colors, dash_offset, missing_flash_phase, {
            is_bold,
            path_generator,
            projection,
            is_visible,
        });
    };

    const bold_spots = [];
    for (const spot of spots) {
        if (hovered_spot.id === spot.id || pinned_spot === spot.id) {
            bold_spots.push(spot);
        } else if (layer === (is_animated_spot(spot) ? "alert" : "base")) {
            const is_band_highlighted = hovered_band != null && spot.band === hovered_band;
            const is_freq_highlighted = current_freq_spots.includes(spot.id);
            draw(spot, is_band_highlighted || is_freq_highlighted);
        }
    }

    if (layer === "top") {
        // Draw azimuth line before the bold spot so it appears under it
        let azimuth_spot;
        if (pinned_spot) {
            azimuth_spot = bold_spots.find(spot => spot.id === pinned_spot);
        } else {
            azimuth_spot = bold_spots[bold_spots.length - 1];
        }

        if (azimuth_spot && !is_globe && hovered_spot.source !== "table") {
            const [center_lon, center_lat] = projection.rotate().map(x => -x);
            const azimuth = calculate_geographic_azimuth(
                center_lat,
                center_lon,
                azimuth_spot.dx_loc[1],
                azimuth_spot.dx_loc[0],
            );

            const angle = (90 - azimuth) * (Math.PI / 180);
            const x = dims.center_x + dims.radius * Math.cos(angle);
            const y = dims.center_y - dims.radius * Math.sin(angle);

            context.beginPath();
            context.moveTo(dims.center_x, dims.center_y);
            context.lineTo(x, y);
            context.strokeStyle = colors.map.azimuth_line;
            context.lineWidth = 1;
            context.setLineDash([5, 5]);
            context.stroke();
            context.setLineDash([]);
        }
    }

    // Bold spot drawn last (on top) of its layer
    for (const spot of bold_spots) {
        if (layer === (is_animated_spot(spot) ? "alert" : "top")) draw(spot, true);
    }

    if (layer !== "top") {
        context.restore();
        restore_precision();
        return;
    }

    if (!is_globe && is_centered_on_location(projection, home_location)) {
        draw_rotator_azimuth(context, dims, rotator_target_azimuth, "#facc15", 3);
        draw_rotator_azimuth(context, dims, rotator_azimuth, "#ef4444", 4);
    }

    if (home_location && is_visible(home_location)) {
        const home_pos = projection(home_location);
        if (home_pos) {
            const [home_x, home_y] = home_pos;
            context.beginPath();
            context.arc(home_x, home_y, 6.5, 0, 2 * Math.PI);
            context.fillStyle = with_alpha(colors.map.home_marker, 0.95);
            context.fill();
            context.strokeStyle = with_alpha(colors.map.home_marker_border, 0.95);
            context.lineWidth = 1.8;
            context.stroke();

            context.beginPath();
            context.arc(home_x, home_y, 2, 0, 2 * Math.PI);
            context.fillStyle = with_alpha(colors.map.home_marker_center, 1);
            context.fill();
        }
    }

    context.restore();
    restore_precision();
}
