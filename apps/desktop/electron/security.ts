import { dialog, shell, type Session, type WebContents } from "electron";

function loopback(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      ["http:", "https:"].includes(parsed.protocol) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function restrictSession(session: Session, origin: string): void {
  session.setPermissionCheckHandler(
    (_contents, permission, requestingOrigin) =>
      permission === "clipboard-sanitized-write" && requestingOrigin === origin,
  );
  session.setPermissionRequestHandler((_contents, permission, callback, details) =>
    callback(
      permission === "clipboard-sanitized-write" &&
        details.isMainFrame &&
        details.requestingUrl.startsWith(origin + "/"),
    ),
  );
  session.webRequest.onBeforeRequest((request, done) => {
    const url = request.url;
    const allowed =
      request.resourceType === "mainFrame"
        ? url.startsWith(origin + "/")
        : loopback(url) ||
          url.startsWith("ws" + origin.slice(4) + "/") ||
          url.startsWith("blob:" + origin + "/") ||
          url.startsWith("data:");
    done({ cancel: !allowed });
  });
}

export function restrictNavigation(contents: WebContents, origin: string): void {
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-redirect", (event, url, _inPlace, mainFrame) => {
    if (mainFrame || !loopback(url)) event.preventDefault();
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    if (loopback(url) && !url.startsWith(origin + "/") && contents.getURL().startsWith(origin + "/")) {
      void dialog
        .showMessageBox({
          type: "question",
          message: "在系统浏览器中打开本机面板？",
          detail: url,
          buttons: ["取消", "打开"],
          cancelId: 0,
          defaultId: 0,
        })
        .then(({ response }) => {
          return response === 1 ? shell.openExternal(url) : undefined;
        })
        .catch(() => {});
    }
    return { action: "deny" };
  });
}
