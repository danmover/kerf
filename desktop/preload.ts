// The only thing the desktop app adds to the page: window.kerfDesktop, for
// Settings → Desktop, Settings → Account's sign-in and Settings → Claude's
// Claude Code connection. The page itself has no access to Node or Electron.

import { contextBridge, ipcRenderer } from "electron";

declare const __KERF_LOCAL_LAB__: boolean;

contextBridge.exposeInMainWorld("kerfDesktop", {
  info: () => ipcRenderer.invoke("kerf:desktop-info"),
  setGraphics: (backend: string) => ipcRenderer.invoke("kerf:set-graphics", backend),
  relaunch: () => ipcRenderer.invoke("kerf:relaunch"),
  graphicsFailed: () => ipcRenderer.invoke("kerf:graphics-failed"),
  /** the window's own material behind Kerf's chrome: "auto" (Mica, vibrancy) or "none"; answers the material now on */
  setMaterial: (m: string) => ipcRenderer.invoke("kerf:set-material", m),
  /** the window's frame follows Kerf's theme: "dark", "light" or "system" */
  setTheme: (t: string) => ipcRenderer.invoke("kerf:set-theme", t),
  /** the interface size: the whole window scaled (Settings → Appearance, or Ctrl with + - 0); answers the size in use */
  setZoom: (f: number) => ipcRenderer.invoke("kerf:set-zoom", f),
  onZoom: (fn: (f: number) => void) => {
    const h = (_e: unknown, f: number) => fn(f);
    ipcRenderer.on("kerf:zoom", h);
    return () => void ipcRenderer.off("kerf:zoom", h);
  },
  /** who is signed in (desktop/access/), signing out, and the owner's account tools */
  access: __KERF_LOCAL_LAB__ ? undefined : {
    info: () => ipcRenderer.invoke("kerf:access-info"),
    signOut: () => ipcRenderer.invoke("kerf:access-sign-out"),
    setStay: (on: boolean) => ipcRenderer.invoke("kerf:access-stay", on),
    owner: (op: unknown) => ipcRenderer.invoke("kerf:access-owner", op),
  },
  claudeCode: {
    info: () => ipcRenderer.invoke("kerf:claude-code-info"),
    setEnabled: (on: boolean) => ipcRenderer.invoke("kerf:set-claude-code", on),
    newToken: () => ipcRenderer.invoke("kerf:claude-code-new-token"),
    connect: () => ipcRenderer.invoke("kerf:claude-code-connect"),
    check: () => ipcRenderer.invoke("kerf:claude-code-check"),
    connectApp: () => ipcRenderer.invoke("kerf:claude-app-connect"),
    /** Claude Code's tool calls, run by the page; the main process only passes them on */
    serve: (page: { run: (id: number, method: string, params: unknown, client?: string) => Promise<unknown>; cancel: (id: number) => void }) => {
      ipcRenderer.on("kerf:mcp-cancel", (_e, id: number) => page.cancel(id));
      ipcRenderer.on("kerf:mcp-request", async (_e, r: { id: number; method: string; params: unknown; client?: string }) => {
        try {
          const result = await page.run(r.id, r.method, r.params, r.client);
          await ipcRenderer.invoke("kerf:mcp-response", { id: r.id, result });
        } catch (e) {
          await ipcRenderer.invoke("kerf:mcp-response", { id: r.id, error: (e as Error)?.message ?? String(e) });
        }
      });
      return ipcRenderer.invoke("kerf:mcp-ready");
    },
  },
});
