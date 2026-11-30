import { FitText } from "@/components/SpotsTable.jsx";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("FitText", () => {
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.unstubAllGlobals();
    });

    it("does not refit unchanged text when its child element is recreated", () => {
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                disconnect() {}
            },
        );
        const get_computed_style = vi
            .spyOn(globalThis, "getComputedStyle")
            .mockReturnValue({ fontSize: "14px" });
        vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
        vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(200);
        let frame_callbacks = [];
        vi.stubGlobal("requestAnimationFrame", callback => frame_callbacks.push(callback));
        const flush_frames = () => {
            const callbacks = frame_callbacks;
            frame_callbacks = [];
            for (const callback of callbacks) callback();
        };

        const { rerender } = render(
            <FitText value="K1ABC">
                <a href="/K1ABC">K1ABC</a>
            </FitText>,
        );
        flush_frames();
        flush_frames();
        expect(get_computed_style).toHaveBeenCalledTimes(1);

        rerender(
            <FitText value="K1ABC">
                <a href="/K1ABC">K1ABC</a>
            </FitText>,
        );
        flush_frames();
        flush_frames();
        expect(get_computed_style).toHaveBeenCalledTimes(1);

        rerender(
            <FitText value="K2XYZ">
                <a href="/K2XYZ">K2XYZ</a>
            </FitText>,
        );
        flush_frames();
        flush_frames();
        expect(get_computed_style).toHaveBeenCalledTimes(2);
    });
});
