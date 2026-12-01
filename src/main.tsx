import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
import "./styles/app.css";
import "./styles/chat.css";
import "./styles/brand.css";
import "./styles/topbar.css";
import "./styles/motion.css";
import "./styles/theme.css";
import "./styles/syntax.css";
import { App } from "./App";
import { watchStalls } from "./app/stalls";

// every freeze of the page from here on is recorded with what it was doing (Settings, Graphics)
watchStalls();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// the desktop app can offer Kerf's design tools to the person's own Claude Code
if ("kerfDesktop" in window) void import("./ai/claudeCode").then((m) => m.serveClaudeCode());
// and follows its link to Claude Code, for the light in the top bar
if ("kerfDesktop" in window) void import("./app/claudeCodeLink").then((m) => m.watchLink());
// and checks the 3D view can use the graphics card, going back to Auto graphics if a chosen backend fails
if ("kerfDesktop" in window)
  void Promise.all([import("./app/desktop"), import("./app/ui")]).then(([d, ui]) => {
    void d.startWindowMaterial();
    return d.checkDesktopGraphics((t) => ui.toast(t, 12000));
  });
