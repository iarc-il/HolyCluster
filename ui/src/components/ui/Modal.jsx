import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { TOUR_CLOSE_MODAL_EVENT } from "@/components/tour/tour_events.js";
import Button from "@/components/ui/Button.jsx";
import { useColors } from "@/hooks/useColors";
import { useUiRefreshBlocker } from "@/hooks/useUiRefresh.jsx";

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
const modal_stack = [];

function Modal({
    title = null,
    button,
    on_open = null,
    on_apply = null,
    on_cancel = null,
    apply_text = "Apply",
    cancel_text = "Cancel",
    external_open = null,
    external_close = null,
    apply_disabled = false,
    backdrop = false,
    modal_style = null,
    data_tour = null,
    trigger_class_name = "",
    dialog_data_tour = null,
    children,
    footer = null,
}) {
    const [show_modal, set_show_modal] = useState(false);
    const [applying, set_applying] = useState(false);
    const { colors } = useColors();
    const trigger_ref = useRef(null);
    const modal_ref = useRef(null);
    const previously_focused_ref = useRef(null);
    const modal_instance_ref = useRef({});
    useUiRefreshBlocker(show_modal, "modal");

    const close = useCallback(() => {
        set_show_modal(false);
        previously_focused_ref.current?.focus();
    }, []);

    const apply = useCallback(async () => {
        if (on_apply == null || apply_disabled || applying) return;
        set_applying(true);
        try {
            if (await on_apply()) {
                close();
            }
        } finally {
            set_applying(false);
        }
    }, [apply_disabled, applying, close, on_apply]);

    const on_keydown = useCallback(
        event => {
            if (!show_modal) return;

            if (event.key === "Escape") {
                if (on_cancel != null) {
                    on_cancel();
                }
                close();
            } else if (event.key === "Enter") {
                if (on_apply && !apply_disabled && !applying) {
                    event.preventDefault();
                    void apply();
                }
            }
        },
        [applying, apply, apply_disabled, on_apply, on_cancel, show_modal],
    );
    const on_keydown_ref = useRef(on_keydown);
    on_keydown_ref.current = on_keydown;

    useEffect(() => {
        if (external_open) {
            if (on_open != null) on_open();
            set_show_modal(true);
        }
    }, [external_open]);

    useEffect(() => {
        if (external_close === false) {
            set_show_modal(false);
        }
    }, [external_close]);

    useEffect(() => {
        if (!show_modal) return;

        previously_focused_ref.current = document.activeElement;
        const modal_instance = modal_instance_ref.current;
        modal_stack.push(modal_instance);

        function handle_keydown(event) {
            if (modal_stack[modal_stack.length - 1] !== modal_instance) return;
            on_keydown_ref.current(event);
        }

        document.addEventListener("keydown", handle_keydown);
        return () => {
            document.removeEventListener("keydown", handle_keydown);
            const index = modal_stack.indexOf(modal_instance);
            if (index !== -1) {
                modal_stack.splice(index, 1);
            }
        };
    }, [show_modal]);

    useEffect(() => {
        if (!show_modal) return;

        function close_for_tour() {
            if (on_cancel != null) {
                on_cancel();
            }

            close();
        }

        document.addEventListener(TOUR_CLOSE_MODAL_EVENT, close_for_tour);
        return () => document.removeEventListener(TOUR_CLOSE_MODAL_EVENT, close_for_tour);
    }, [show_modal, on_cancel]);

    useEffect(() => {
        if (!show_modal) return;
        const modal = modal_ref.current;
        if (!modal) return;

        const focusable = modal.querySelectorAll(FOCUSABLE);
        const auto = modal.querySelector("[data-autofocus]");
        const target = auto ?? focusable[0];
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        target?.focus();

        function trap(event) {
            if (event.key !== "Tab") return;
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first?.focus();
            }
        }
        modal.addEventListener("keydown", trap);
        return () => modal.removeEventListener("keydown", trap);
    }, [show_modal]);

    return (
        <>
            <div
                ref={trigger_ref}
                className={`cursor-pointer ${trigger_class_name}`}
                data-tour={data_tour}
                onClick={() => {
                    if (on_open != null) {
                        on_open();
                    }
                    set_show_modal(true);
                }}
            >
                {button}
            </div>
            {show_modal &&
                createPortal(
                    <div
                        ref={modal_ref}
                        role="dialog"
                        aria-modal={true}
                        data-tour={dialog_data_tour}
                        className="flex pt-24 fixed inset-0 z-[60] outline-none focus:outline-none overflow-y-auto"
                        style={{
                            color: colors.theme.text,
                            backgroundColor: backdrop ? "rgba(0, 0, 0, 0.6)" : "transparent",
                        }}
                    >
                        <div className="relative min-w-0 my-6 mx-auto pb-6">
                            <div className="absolute top-0 right-0 p-2 cursor-pointer z-[70]">
                                <svg
                                    width="24"
                                    height="24"
                                    viewBox="0 0 1024 1024"
                                    data-tour="modal-close-button"
                                    onClick={() => {
                                        if (on_cancel != null) {
                                            on_cancel();
                                        }
                                        close();
                                    }}
                                >
                                    <path
                                        fill="#FF0000"
                                        d="M195.2 195.2a64 64 0 0 1 90.496 0L512 421.504 738.304 195.2a64 64 0 0 1 90.496 90.496L602.496 512 828.8 738.304a64 64 0 0 1-90.496 90.496L512 602.496 285.696 828.8a64 64 0 0 1-90.496-90.496L421.504 512 195.2 285.696a64 64 0 0 1 0-90.496z"
                                    />
                                </svg>
                            </div>
                            <div
                                data-tour={dialog_data_tour ? `${dialog_data_tour}-content` : null}
                                className="rounded-lg shadow-xl relative flex flex-col w-full outline-none focus:outline-none border"
                                style={{
                                    backgroundColor: colors.theme.modals,
                                    borderColor: colors.theme.borders,
                                    ...modal_style,
                                }}
                            >
                                {title != null ? (
                                    <div className="flex items-start items-center p-4 border-b border-solid border-gray-300 rounded-t gap-3">
                                        {title}
                                    </div>
                                ) : null}
                                <div>{children}</div>
                                {footer != null ? (
                                    <div className="flex items-center justify-around p-3 border-t border-solid border-blueGray-200 rounded-b">
                                        {footer}
                                    </div>
                                ) : on_cancel != null && on_apply != null ? (
                                    <div className="flex items-center justify-around p-3 border-t border-solid border-blueGray-200 rounded-b">
                                        {on_cancel != null ? (
                                            <Button
                                                color="red"
                                                data-tour="modal-cancel-button"
                                                on_click={() => {
                                                    on_cancel();
                                                    close();
                                                }}
                                            >
                                                {cancel_text}
                                            </Button>
                                        ) : null}
                                        {on_apply != null ? (
                                            <Button
                                                color="blue"
                                                data-tour="modal-apply-button"
                                                disabled={apply_disabled || applying}
                                                on_click={apply}
                                            >
                                                {/* Both stay mounted: a page translator can replace
                                                    the button's content, and React then crashes when
                                                    it removes a node. */}
                                                <span hidden={applying}>{apply_text}</span>
                                                <span hidden={!applying}>Applying...</span>
                                            </Button>
                                        ) : null}
                                    </div>
                                ) : null}
                            </div>
                        </div>
                    </div>,
                    document.body,
                )}
        </>
    );
}

export default Modal;
