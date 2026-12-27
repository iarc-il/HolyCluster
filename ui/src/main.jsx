import React, { Suspense } from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";

import BuildUpdate from "@/components/BuildUpdate.jsx";
import MainContainer from "@/components/MainContainer.jsx";
import RouteErrorBoundary from "@/components/RouteErrorBoundary.jsx";
import { ColorsProvider } from "@/hooks/useColors";
import { FiltersProvider } from "@/hooks/useFilters";
import { ProfilesProvider } from "@/hooks/useProfiles";
import { RadioProvider } from "@/hooks/useRadio";
import { RotatorProvider } from "@/hooks/useRotator";
import { SettingsProvider } from "@/hooks/useSettings";
import { SpotInteractionProvider } from "@/hooks/useSpotInteraction";
import { TimeZoneProvider } from "@/hooks/useTimeZone";
import { UiRefreshProvider } from "@/hooks/useUiRefresh.jsx";
import { UpdateProvider } from "@/hooks/useUpdate";
import { WsProvider } from "@/hooks/useWs";
import "@/index.css";
import { lazy_module } from "@/lazy_module.jsx";
import { initializeSentry } from "@/sentry";
import { install_media_query_compat } from "@/utils/media_query_compat.js";

const Addons = lazy_module(() => import("@/components/addons/Addons"));
const OmniRigError = lazy_module(() => import("@/components/OmniRigError.jsx"));

window.__holycluster_remove_module_recovery?.();
window.__holycluster_remove_module_recovery = undefined;
initializeSentry();
install_media_query_compat();

const container = document.getElementById("root");
const root = import.meta.hot?.data.root ?? ReactDOM.createRoot(container);

if (import.meta.hot) {
    import.meta.hot.data.root = root;
}

root.render(
    <React.StrictMode>
        <WsProvider>
            <UiRefreshProvider>
                <BuildUpdate />
                <RouteErrorBoundary>
                    <BrowserRouter>
                        <ProfilesProvider>
                            <Suspense fallback={null}>
                                <Routes>
                                    <Route
                                        path="/"
                                        element={
                                            <ColorsProvider>
                                                <TimeZoneProvider>
                                                    <FiltersProvider>
                                                        <SettingsProvider>
                                                            <RadioProvider>
                                                                <UpdateProvider>
                                                                    <RotatorProvider>
                                                                        <SpotInteractionProvider>
                                                                            <MainContainer />
                                                                        </SpotInteractionProvider>
                                                                    </RotatorProvider>
                                                                </UpdateProvider>
                                                            </RadioProvider>
                                                        </SettingsProvider>
                                                    </FiltersProvider>
                                                </TimeZoneProvider>
                                            </ColorsProvider>
                                        }
                                    />
                                    <Route
                                        path="/addons"
                                        element={
                                            <SettingsProvider>
                                                <Addons />
                                            </SettingsProvider>
                                        }
                                    />
                                    <Route path="/omnirig-error" element={<OmniRigError />} />
                                </Routes>
                            </Suspense>
                        </ProfilesProvider>
                    </BrowserRouter>
                </RouteErrorBoundary>
            </UiRefreshProvider>
        </WsProvider>
    </React.StrictMode>,
);
