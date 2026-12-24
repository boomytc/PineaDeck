import { app, Menu } from "electron";
import { resolve } from "node:path";
import { Desktop } from "./desktop.js";

app.setName("PineaDeck");
app.enableSandbox();
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const root = app.isPackaged ? process.resourcesPath : resolve(app.getAppPath(), "../..");
  const desktop = new Desktop(root);
  let exiting = false;
  app.on("second-instance", () => desktop.show());
  app.on("activate", (_event, hasVisibleWindows) => {
    if (app.isReady() && !hasVisibleWindows) desktop.show();
  });
  app.on("window-all-closed", () => {
    /* tray owns the background service */
  });
  app.on("before-quit", (event) => {
    event.preventDefault();
    if (exiting) return;
    exiting = true;
    void desktop.shutdown().finally(() => app.exit());
  });
  process.on("SIGTERM", () => app.quit());
  process.on("SIGINT", () => app.quit());
  void app.whenReady().then(() => {
    if (process.platform === "darwin") {
      if (!app.isPackaged) app.dock?.setIcon(resolve(app.getAppPath(), "icons/icon.png"));
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }]),
      );
    }
    desktop.start();
  });
}
