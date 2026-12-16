import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/instrument-sans";
import "@fontsource/source-serif-4/400.css";
import "@fontsource/source-serif-4/600.css";
import "@fontsource/source-serif-4/700.css";
import "@fontsource-variable/jetbrains-mono";
import "./styles/base.css";
import "./styles/app.css";
import "./styles/trip.css";
import "./styles/phone.css";
import "./styles/paper.css";
import "./styles/map.css";
import "./styles/masters.css";
import "./styles/company-data.css";
import "./styles/driver.css";
import "./styles/consignments.css";
import { QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import Platform from "./platform/Platform";
import "./styles/platform.css";
import { BrandProvider } from "./ui/brand";
import { queryClient } from "./store";

// The platform dashboard (/platform) is for the developers who run this server: its own sign-in, no company's brand.
const platform = location.pathname === "/platform" || location.pathname.startsWith("/platform/");

createRoot(document.getElementById("root")!).render(
  platform ? <React.StrictMode><Platform /></React.StrictMode> :
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrandProvider>
        <App />
      </BrandProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
