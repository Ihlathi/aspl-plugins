const { posix } = require("node:path");

function normalizedLabel(item) {
  return item.label?.replaceAll("&", "").toLowerCase();
}

function openInNewHub(ctx, source, files) {
  const menu = (ctx.Menu ?? require("electron").Menu).getApplicationMenu();
  const fileMenu = menu?.items.find((item) => normalizedLabel(item) === "file");
  const item = fileMenu?.submenu?.items.find((entry) => normalizedLabel(entry) === "new window");
  if (!item || item.enabled === false) throw new Error("AdvantageScope’s File → New Window command is unavailable.");

  return new Promise((resolve, reject) => {
    const candidates = new Map();
    let done = false;
    let timer;
    let retry;

    function finish(error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(retry);
      ctx.app.removeListener("browser-window-created", observe);
      ctx.app.removeListener("before-quit", onQuit);
      for (const remove of candidates.values()) remove();
      if (error) reject(error);
      else resolve();
    }

    function onQuit() {
      finish(new Error("AdvantageScope is closing."));
    }

    function deliver(win) {
      if (done || win.isDestroyed()) return;
      const url = win.webContents.getURL();
      if (!URL.canParse(url) || posix.basename(new URL(url).pathname) !== "hub.html") return;
      try {
        if (ctx.sendToApp(win, "open-files", { files, merge: false })) finish();
      } catch (error) {
        finish(error);
      }
    }

    const loaded = new Set();
    function observe(_event, win) {
      const contents = win.webContents;
      function onLoad() {
        loaded.add(win);
        deliver(win);
      }
      function onClose() {
        loaded.delete(win);
        candidates.get(win)?.();
        candidates.delete(win);
      }
      contents.on("did-finish-load", onLoad);
      win.once("closed", onClose);
      candidates.set(win, () => {
        contents.removeListener("did-finish-load", onLoad);
        win.removeListener("closed", onClose);
      });
    }

    ctx.app.on("browser-window-created", observe);
    ctx.app.once("before-quit", onQuit);
    timer = setTimeout(() => finish(new Error("The new AdvantageScope window did not become ready.")), 8000);
    retry = setInterval(() => { for (const win of loaded) deliver(win); }, 50);
    try {
      // The stock menu creates the hub, so its preload and ASPL message port are set up normally.
      item.click({}, source, source?.webContents);
      ctx.app.removeListener("browser-window-created", observe);
      if (!done && !candidates.size) finish(new Error("AdvantageScope did not create a new window."));
    } catch (error) {
      finish(error);
    }
  });
}

module.exports = { openInNewHub };
