import { useLocalStorage } from "@uidotdev/usehooks";
import { useEffect, useRef, useState } from "react";
import { toast } from "react-toastify";

import CallsignInput from "@/components/CallsignInput.jsx";
import Button from "@/components/ui/Button.jsx";
import Input from "@/components/ui/Input.jsx";
import Modal from "@/components/ui/Modal.jsx";
import Spinner from "@/components/ui/Spinner.jsx";
import { band_plans } from "@/data/band_plans.js";
import { useColors } from "@/hooks/useColors";
import use_radio from "@/hooks/useRadio";
import { useSettings } from "@/hooks/useSettings";
import { useUiRefreshBlocker } from "@/hooks/useUiRefresh.jsx";
import { ReadyState, useWs, useWsMessage } from "@/hooks/useWs";

export const QUICK_SPOT_EVENT = "quick-spot";

function SubmitIcon({ size }) {
    const { colors } = useColors();
    return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
            <title>Submit spot</title>
            <path
                d="M9 12H15M12 9V15M3 12C3 13.1819 3.23279 14.3522 3.68508 15.4442C4.13738 16.5361 4.80031 17.5282 5.63604 18.364C6.47177 19.1997 7.46392 19.8626 8.55585 20.3149C9.64778 20.7672 10.8181 21 12 21C13.1819 21 14.3522 20.7672 15.4442 20.3149C16.5361 19.8626 17.5282 19.1997 18.364 18.364C19.1997 17.5282 19.8626 16.5361 20.3149 15.4442C20.7672 14.3522 21 13.1819 21 12C21 9.61305 20.0518 7.32387 18.364 5.63604C16.6761 3.94821 14.3869 3 12 3C9.61305 3 7.32387 3.94821 5.63604 5.63604C3.94821 7.32387 3 9.61305 3 12Z"
                stroke={colors.buttons.utility}
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
        </svg>
    );
}

const empty_temp_data = {
    spotter_callsign: "",
    callsign: "",
    freq: 0,
    comment: "",
};

function SubmitSpot({ dev_mode }) {
    const [temp_data, set_temp_data] = useState(empty_temp_data);
    const { send, network_state } = useWs();
    const [submit_status, set_submit_status] = useState({
        status: "pending",
        reason: "",
    });
    const { colors, setTheme } = useColors();
    const { settings } = useSettings();

    const [external_close, set_external_close] = useState(true);
    const [external_open, set_external_open] = useState(0);
    const quick_spot_ref = useRef(null);
    const submission_timer_ref = useRef(null);
    const submission_active_ref = useRef(false);
    const [submission_active, set_submission_active] = useState(false);
    const [is_open, set_is_open] = useState(false);
    const [is_testing, set_is_testing] = useState(false);
    let { radio_freq } = use_radio();
    radio_freq = radio_freq ?? 0;
    useUiRefreshBlocker(submission_active, "submission");

    function finish_submission() {
        window.clearTimeout(submission_timer_ref.current);
        submission_timer_ref.current = null;
        submission_active_ref.current = false;
        set_submission_active(false);
    }

    useEffect(
        () => () => {
            window.clearTimeout(submission_timer_ref.current);
            submission_active_ref.current = false;
        },
        [],
    );

    useEffect(() => {
        if (is_open) {
            return;
        }

        set_temp_data(prev => ({
            ...prev,
            freq: Math.round((radio_freq / 1000 || 0) * 10) / 10,
        }));
    }, [radio_freq, is_open]);

    useEffect(() => {
        function open_quick_spot(event) {
            quick_spot_ref.current = event.detail;
            set_external_close(true);
            set_external_open(value => value + 1);
        }

        document.addEventListener(QUICK_SPOT_EVENT, open_quick_spot);
        return () => document.removeEventListener(QUICK_SPOT_EVENT, open_quick_spot);
    }, []);

    useWsMessage("submit", response => {
        if (response.status === "success") {
            finish_submission();
            set_submit_status({ status: "success", reason: "" });
            set_is_open(false);
            set_external_close(false);
            let theme;
            if (settings.theme === "Light") {
                theme = "light";
            } else {
                theme = "dark";
            }
            toast.success("Spot submitted successfully!", { theme });
        } else if (response.status === "failure") {
            finish_submission();
            set_submit_status({ status: "failure", reason: response.error_type });
        }
    });

    const readyState = network_state === "connected" ? ReadyState.OPEN : ReadyState.CLOSED;

    function is_freq_in_band_plan(freq) {
        const freq_khz = Number.parseFloat(freq);
        if (Number.isNaN(freq_khz) || freq_khz <= 0) return false;
        return Object.values(band_plans).some(band => freq_khz >= band.min && freq_khz <= band.max);
    }

    function try_to_submit_spot() {
        if (readyState === ReadyState.OPEN && !submission_active_ref.current) {
            if (!is_freq_in_band_plan(temp_data.freq)) {
                set_submit_status({ status: "failure", reason: "FrequencyOutOfBand" });
                return;
            }
            const message = {
                spotter_callsign: temp_data.spotter_callsign,
                dx_callsign: temp_data.callsign,
                freq: temp_data.freq,
                comment: temp_data.comment,
            };
            if (is_testing) {
                message.testing = true;
            }
            if (!send("submit", message)) {
                set_submit_status({ status: "failure", reason: "ClusterConnectionFailed" });
                return;
            }
            submission_active_ref.current = true;
            set_submission_active(true);
            set_submit_status({ status: "sending", reason: "" });
            submission_timer_ref.current = window.setTimeout(() => {
                submission_timer_ref.current = null;
                submission_active_ref.current = false;
                set_submission_active(false);
                set_submit_status({ status: "failure", reason: "ResponseTimeout" });
            }, 60_000);
        }
    }

    const is_sending = submit_status.status === "sending";
    const not_connected = readyState !== ReadyState.OPEN;

    let formatted_failure;
    let formatted_state;
    if (not_connected) {
        formatted_state = "Connection error";
        formatted_failure = "Couldn't reach the server";
    } else if (submit_status.status === "failure") {
        formatted_state = "Failed to submit spot";
        if (submit_status.reason === "InvalidSpotter") {
            formatted_failure = "The spotter callsign is invalid";
        } else if (submit_status.reason === "LoginFailed") {
            formatted_failure = "Login to cluster failed";
        } else if (submit_status.reason === "SpotNotSubmitted") {
            formatted_failure = "Unknown";
        } else if (submit_status.reason === "OtherError") {
            formatted_failure = "Other unspecified error";
        } else if (submit_status.reason === "InvalidFrequency") {
            formatted_failure = "Invalid frequency";
        } else if (submit_status.reason === "InvalidDXCallsign") {
            formatted_failure = "Invalid DX callsign";
        } else if (submit_status.reason === "ClusterConnectionFailed") {
            formatted_failure = "Couldn't reach the remote cluster server";
        } else if (submit_status.reason === "ResponseTimeout") {
            formatted_failure = "The server did not respond";
        } else if (submit_status.reason === "FrequencyOutOfBand") {
            formatted_failure = "Frequency is out of range";
        }
    }

    function find_base_callsign(callsign) {
        return callsign.split("/").reduce((a, b) => (a.length > b.length ? a : b));
    }
    const is_stuart_mode = find_base_callsign(settings.callsign || "") === "VE9CF";
    const [stuart_less_noise, set_stuart_less_noise] = useLocalStorage("stuart_less_noise", false);

    return (
        <>
            {is_stuart_mode && is_open && (
                <style>{`
                    @keyframes stuart-color {
                        0% { color: #c084fc; border-color: #c084fc; }
                        25% { color: #22d3ee; border-color: #22d3ee; }
                        50% { color: #f472b6; border-color: #f472b6; }
                        75% { color: #facc15; border-color: #facc15; }
                        100% { color: #c084fc; border-color: #c084fc; }
                    }
                    @keyframes stuart-glow {
                        0%, 100% { box-shadow: 0 0 15px rgba(192, 132, 252, 0.5), 0 0 30px rgba(192, 132, 252, 0.2); border-color: #c084fc; }
                        25% { box-shadow: 0 0 15px rgba(34, 211, 238, 0.5), 0 0 30px rgba(34, 211, 238, 0.2); border-color: #22d3ee; }
                        50% { box-shadow: 0 0 15px rgba(244, 114, 182, 0.5), 0 0 30px rgba(244, 114, 182, 0.2); border-color: #f472b6; }
                        75% { box-shadow: 0 0 15px rgba(250, 204, 21, 0.5), 0 0 30px rgba(250, 204, 21, 0.2); border-color: #facc15; }
                    }
                `}</style>
            )}
            <Modal
                title={
                    is_stuart_mode ? (
                        <h3
                            className="text-3xl"
                            style={
                                stuart_less_noise
                                    ? { color: colors.theme.text }
                                    : { animation: "stuart-color 3s linear infinite" }
                            }
                        >
                            Stuart Mode Activated
                        </h3>
                    ) : (
                        <h3 className="text-3xl" style={{ color: colors.theme.text }}>
                            Submit a new spot
                        </h3>
                    )
                }
                button={<SubmitIcon size="32" />}
                data_tour="top-bar-submit-spot"
                dialog_data_tour="submit-spot-modal"
                external_open={external_open}
                on_open={() => {
                    set_is_open(true);
                    set_external_close(true);
                    set_temp_data({
                        ...empty_temp_data,
                        ...(quick_spot_ref.current ?? {}),
                        spotter_callsign: settings.callsign || "",
                    });
                    quick_spot_ref.current = null;
                }}
                on_apply={() => {
                    try_to_submit_spot();
                    return false;
                }}
                on_cancel={() => {
                    set_is_open(false);
                    set_submit_status({ status: "pending", reason: "" });
                }}
                apply_text={
                    // Both stay mounted, for the reason given in Modal.
                    <>
                        <span hidden={is_sending}>Submit</span>
                        <span hidden={!is_sending} translate="no">
                            <Spinner size="20" color="lightblue" />
                        </span>
                    </>
                }
                apply_disabled={readyState !== ReadyState.OPEN || submission_active}
                external_close={external_close}
                modal_style={
                    is_stuart_mode && !stuart_less_noise
                        ? {
                              animation: "stuart-glow 3s linear infinite",
                              borderWidth: "2px",
                          }
                        : null
                }
            >
                <table
                    className="mt-3 mx-2 w-full border-separate border-spacing-y-2"
                    data-tour="submit-spot-form"
                    style={{ color: colors.theme.text }}
                >
                    <tbody>
                        <tr>
                            <td>Spotter callsign:</td>
                            <td>
                                <CallsignInput
                                    value={temp_data.spotter_callsign}
                                    className="w-32"
                                    maxLength={11}
                                    data-tour="submit-spot-spotter-callsign"
                                    onChange={event => {
                                        set_temp_data({
                                            ...temp_data,
                                            spotter_callsign: event.target.value,
                                        });
                                    }}
                                />
                            </td>
                        </tr>
                        <tr>
                            <td>DX callsign:</td>
                            <td>
                                <CallsignInput
                                    value={temp_data.callsign}
                                    className="w-32"
                                    maxLength={11}
                                    autoFocus={true}
                                    data-tour="submit-spot-dx-callsign"
                                    onChange={event => {
                                        set_temp_data({
                                            ...temp_data,
                                            callsign: event.target.value,
                                        });
                                    }}
                                />
                            </td>
                        </tr>
                        <tr>
                            <td>Frequency:</td>
                            <td>
                                <Input
                                    value={temp_data.freq}
                                    className="w-32"
                                    data-tour="submit-spot-frequency"
                                    onChange={event => {
                                        const value = event.target.value;
                                        if (/^\d*\.?\d{0,1}$/.test(value)) {
                                            if (
                                                Number.parseFloat(value) <= 990000000 ||
                                                value === ""
                                            ) {
                                                set_temp_data({
                                                    ...temp_data,
                                                    freq: value,
                                                });
                                            }
                                        }
                                    }}
                                />
                                &nbsp;KHz
                            </td>
                        </tr>
                        <tr>
                            <td>Comment:</td>
                        </tr>
                        <tr>
                            <td colSpan="2">
                                <Input
                                    value={temp_data.comment}
                                    className="w-18"
                                    data-tour="submit-spot-comment"
                                    onChange={event => {
                                        set_temp_data({
                                            ...temp_data,
                                            comment: event.target.value,
                                        });
                                    }}
                                />
                            </td>
                        </tr>
                        {dev_mode ? (
                            <tr>
                                <td colSpan="2">
                                    Testing only: &nbsp;
                                    <input
                                        type="checkbox"
                                        checked={is_testing}
                                        data-tour="submit-spot-testing-only"
                                        onChange={_ => set_is_testing(!is_testing)}
                                    />
                                </td>
                            </tr>
                        ) : (
                            ""
                        )}
                        {is_stuart_mode ? (
                            <tr>
                                <td colSpan="2">
                                    Less noise: &nbsp;
                                    <input
                                        type="checkbox"
                                        checked={stuart_less_noise}
                                        onChange={_ => set_stuart_less_noise(!stuart_less_noise)}
                                    />
                                </td>
                            </tr>
                        ) : (
                            ""
                        )}
                    </tbody>
                </table>
                {submit_status.status === "failure" || not_connected ? (
                    <p className="pb-2 px-2 text-red-400">
                        {formatted_state}: {formatted_failure}
                    </p>
                ) : (
                    ""
                )}
            </Modal>
        </>
    );
}

export default SubmitSpot;
