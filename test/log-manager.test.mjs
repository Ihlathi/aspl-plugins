import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import { join, posix } from "node:path";
import { test } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const initialize = require("../plugins/log-manager/main.js");
const renderer = await readFile(new URL("../plugins/log-manager/renderer.js", import.meta.url), "utf8");
const mtime = 1700000000;
const event = { sender: { id: 1 } };
const win = { id: 2 };

async function fixture(t, { beforeInitialize } = {}) {
  const home = await mkdtemp(join(os.tmpdir(), "aspl-log-manager-"));
  t.mock.method(os, "homedir", () => home);
  const handlers = new Map();
  const outputs = new EventEmitter();
  const calls = { probe: [], connect: [], commands: [], messages: [], open: [], fallback: [], reveal: [], pick: [], newWindow: [] };
  const remote = new Map([["match.wpilog", "robot log"], ["capture.mcap", "capture"], ["note.txt", "note"]]);
  const app = new EventEmitter();
  let entered;
  let readyForCancel;
  let stall = false;
  let failConnect = false;
  let forward = true;
  let liveSession;
  let nextHub;
  let hubPortReady = false;
  let downloads = 0;
  let closes = 0;
  const removed = [];
  const ssh = {
    async probe(hosts, options) {
      calls.probe.push({ hosts, options });
      if (failConnect) throw new Error("Connection refused");
      return { host: hosts[0], session: session() };
    },
    async connect(options) {
      calls.connect.push(options);
      if (failConnect) throw new Error("Connection refused");
      return session();
    }
  };

  function session() {
    let connected = true;
    const connection = {
      isConnected: () => connected,
      close() {
        if (connected) closes++;
        connected = false;
      },
      async exec(command) {
        calls.commands.push(command);
        return { stdout: "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda 1000 420 580 42% /\n", code: 0 };
      },
      async listDir() {
        return [
          ...Array.from(remote, ([name, data]) => ({ name, size: data.length, mtime, isFile: true })),
          { name: "folder.wpilog", isFile: false },
          { name: "../unsafe.wpilog", isFile: true }
        ];
      },
      async stat(file) {
        const data = remote.get(posix.basename(file));
        return { isFile: data !== undefined, size: data?.length, mtime };
      },
      async downloadFile(source, destination, { onProgress, signal }) {
        downloads++;
        const data = remote.get(posix.basename(source));
        assert.equal(typeof data, "string");
        onProgress({ transferred: 0, total: data.length });
        if (stall) {
          readyForCancel();
          await delay(5000, undefined, { signal });
        }
        await writeFile(destination, data);
        onProgress({ transferred: data.length, total: data.length });
      },
      async removeFile(file) {
        removed.push(file);
        remote.delete(posix.basename(file));
      }
    };
    liveSession = connection;
    return connection;
  }

  const pluginDir = join(home, ".aspl", "plugins", "log-manager");
  await beforeInitialize?.({ home, pluginDir });
  app.on("open-file", (_event, file) => calls.fallback.push(file));
  const dispose = initialize({
    app, pluginDir,
    use(id) { assert.equal(id, "aspl-ssh"); return ssh; },
    handle(channel, handler) { handlers.set(channel, handler); },
    removeHandler(channel) { handlers.delete(channel); },
    send(channel, data) {
      calls.messages.push({ channel, data });
      outputs.emit(channel, data);
    },
    sendToApp(window, name, data) {
      if (window === nextHub && !hubPortReady) return false;
      calls.open.push({ window, name, data });
      return forward;
    },
    BrowserWindow: { fromWebContents(sender) { assert.equal(sender, event.sender); return win; } },
    Menu: {
      getApplicationMenu: () => ({ items: [{ label: "&File", submenu: { items: [{
        label: "New &Window", click(_event, source) {
          calls.newWindow.push(source);
          function create(id, page) {
            const window = Object.assign(new EventEmitter(), { id, isDestroyed: () => false });
            window.webContents = Object.assign(new EventEmitter(), { getURL: () => "file:///app/" + page });
            app.emit("browser-window-created", {}, window);
            return window;
          }
          const auxiliary = create(3, "preferences.html");
          nextHub = create(4, "hub.html");
          setImmediate(() => {
            auxiliary.webContents.emit("did-finish-load");
            nextHub.webContents.emit("did-finish-load");
            hubPortReady = true;
          });
        }
      }] } }] })
    },
    dialog: { async showOpenDialog(window, options) {
      calls.pick.push({ window, options });
      return { canceled: false, filePaths: [join(home, "selected")] };
    } },
    shell: { showItemInFolder(file) { calls.reveal.push(file); } }
  });

  t.after(async () => {
    dispose();
    await rm(home, { recursive: true, force: true });
  });
  const invoke = async (method, ...args) => handlers.get("log-manager:" + method)(event, ...args);
  return {
    app, home, calls, invoke, handlers, removed, remote, outputs,
    get downloads() { return downloads; },
    get closes() { return closes; },
    useFallback() { forward = false; },
    setOffline(offline) { failConnect = offline; },
    disconnect() { liveSession?.close(); },
    get newHub() { return nextHub; },
    stallDownload() {
      entered = new Promise((resolve) => { readyForCancel = resolve; });
      stall = true;
      return entered;
    },
    async change(overrides = {}) {
      const config = await invoke("get-config");
      const profile = config.profiles[0] ?? { id: "roborio", type: "roborio" };
      const paths = overrides.savePath !== undefined ? { useDefaultSavePath: false } : {};
      return (await invoke("save-config", {
        activeProfileId: profile.id,
        profiles: [{ ...profile, ...paths, ...overrides }]
      })).profiles[0];
    }
  };
}

test("first launch starts empty and persists an empty config after deleting the last profile", async (t) => {
  const f = await fixture(t);
  const config = { activeProfileId: null, profiles: [] };
  const file = join(f.home, ".aspl/config/log-manager.json");
  assert.deepEqual(await f.invoke("get-config"), config);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), config);
  assert.equal((await f.invoke("get-status")).profileId, null);
  await assert.rejects(f.invoke("list-remote"), /Add a robot profile/);
  assert.equal(f.calls.probe.length, 0);
  await f.change();
  await f.invoke("list-remote");
  assert.deepEqual(await f.invoke("save-config", config), config);
  assert.equal(f.closes, 1);
  assert.equal((await f.invoke("get-status")).configured, false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), config);
});

test("named roboRIO profiles derive a safe Documents path and keep custom locations on rename", async (t) => {
  const f = await fixture(t);
  const name = "Terra / FRC: 619";
  const expectedPath = join(f.home, "Documents", "log-manager", "Terra _ FRC_ 619");
  assert.equal(await f.invoke("default-save-path", name), expectedPath);
  assert.equal(await f.invoke("default-save-path", "../"), join(f.home, "Documents", "log-manager", "_"));
  const profile = await f.change({ name, teamNumber: "0619", deleteAfterSync: true });
  assert.deepEqual(profile, {
    id: "roborio", type: "roborio", name, teamNumber: "619", hostOverride: "",
    robotPath: "/home/lvuser/akitlogs", savePath: expectedPath,
    extensions: [".wpilog"], deleteAfterSync: true, autoDownload: false, useDefaultSavePath: true
  });
  assert.deepEqual(await f.invoke("list-remote"), [{ name: "match.wpilog", size: 9, mtime: mtime * 1000, synced: false }]);
  assert.deepEqual(f.calls.probe[0].hosts, ["172.22.11.2", "10.6.19.2", "roborio-619-frc.local"]);
  const { username, password, port } = f.calls.probe[0].options;
  assert.deepEqual({ username, password, port }, { username: "lvuser", password: "", port: 22 });
  assert.equal((await f.change({ name: "Practice Robot" })).savePath,
    join(f.home, "Documents", "log-manager", "Practice Robot"));
  await f.change({ savePath: join(f.home, "custom") });
  const renamed = await f.change({ name: "Competition Robot" });
  assert.equal(renamed.savePath, join(f.home, "custom"));
  assert.equal(f.calls.probe.length, 1);
  assert.deepEqual(JSON.parse(await readFile(join(f.home, ".aspl/config/log-manager.json"), "utf8")).profiles[0], renamed);
});

test("imports legacy paths and connects directly to an explicit roboRIO override", async (t) => {
  const f = await fixture(t, {
    async beforeInitialize({ home, pluginDir }) {
      const legacy = join(pluginDir, "..", "rio-log-manager");
      await mkdir(legacy, { recursive: true });
      await writeFile(join(legacy, "settings.json"), JSON.stringify({
        rio_ip: "rio.example", robot_path: "/old-logs", save_path: join(home, "old")
      }));
    }
  });
  const { profiles: [profile] } = await f.invoke("get-config");
  assert.equal(profile.robotPath, "/old-logs");
  assert.equal(profile.savePath, join(f.home, "old"));
  await f.invoke("list-remote");
  assert.equal(f.calls.connect[0].host, "rio.example");
  assert.equal(f.calls.probe.length, 0);
});

test("switches to a custom SSH profile and filters local and remote extensions", async (t) => {
  const f = await fixture(t);
  await f.change();
  const { profiles } = await f.invoke("get-config");
  const { revision } = await f.invoke("get-status");
  await f.invoke("list-remote");
  const key = join(f.home, "id_ed25519");
  await writeFile(key, "private test key");
  await f.invoke("save-config", {
    activeProfileId: "roborio",
    profiles: [...profiles, {
      id: "terra", type: "custom", name: "Terra Orange Pi", host: "orange-pi.local",
      port: 2222, username: "terra", authMode: "key", privateKeyPath: key, passphrase: "key passphrase",
      robotPath: "/srv/test's logs", savePath: f.home, extensions: [".MCAP"]
    }]
  }, revision);

  await f.invoke("set-active-profile", "terra");
  assert.equal(f.closes, 1);
  await assert.rejects(f.invoke("list-local", revision), /profile changed/);
  await writeFile(join(f.home, "local.MCAP"), "local");
  await writeFile(join(f.home, "other.wpilog"), "other");
  assert.deepEqual((await f.invoke("list-local")).map(({ name }) => name), ["local.MCAP"]);
  assert.deepEqual((await f.invoke("list-remote")).map(({ name }) => name), ["capture.mcap"]);
  const { host, port, username, privateKey, passphrase, password } = f.calls.connect[0];
  assert.deepEqual({ host, port, username, key: privateKey.toString(), passphrase, password }, {
    host: "orange-pi.local", port: 2222, username: "terra", key: "private test key", passphrase: "key passphrase", password: undefined
  });
  assert.equal(await f.invoke("pick-key-file"), join(f.home, "selected"));
  assert.equal(await f.invoke("pick-folder"), join(f.home, "selected"));
  assert.deepEqual(f.calls.pick.map(({ options }) => options.properties), [
    ["openFile", "showHiddenFiles"], ["openDirectory", "createDirectory"]
  ]);
});

test("rejects invalid filenames and local symlinks across delete, open, reveal, and pull", async (t) => {
  const f = await fixture(t);
  await f.change({ savePath: f.home, extensions: ["*"] });
  for (const name of ["../outside.wpilog", "..\\outside.wpilog", "/var/log/test", "C:stream", "a\0b", ".."]) {
    for (const method of ["delete-local", "delete-remote", "open-in-ascope", "reveal"]) {
      await assert.rejects(f.invoke(method, method === "open-in-ascope" ? { filename: name } : name), /Invalid log filename/);
    }
    await assert.rejects(f.invoke("sync", { selectedFiles: [name] }), /Invalid log filename/);
  }
  await writeFile(join(f.home, "outside"), "keep");
  await mkdir(join(f.home, "logs"));
  await f.change({ savePath: join(f.home, "logs") });
  await symlink(join(f.home, "outside"), join(f.home, "logs", "match.wpilog"));
  for (const method of ["delete-local", "open-in-ascope", "reveal"]) {
    await assert.rejects(f.invoke(method, method === "open-in-ascope" ? { filename: "match.wpilog" } : "match.wpilog"), /regular file/);
  }
  await assert.rejects(f.invoke("sync", { selectedFiles: ["match.wpilog"] }), /regular file/);
  assert.equal(await readFile(join(f.home, "outside"), "utf8"), "keep");
  assert.equal(f.downloads, 0);
  assert.equal(f.removed.length, 0);
});

test("sync reports per-file bytes, skips unchanged logs, and deletes only after a completed copy", async (t) => {
  const f = await fixture(t);
  await f.change({ savePath: f.home });
  const first = await f.invoke("sync");
  assert.deepEqual(first, { count: 1, skipped: 0, retained: 0, cancelled: false });
  assert.equal(await readFile(join(f.home, "match.wpilog"), "utf8"), "robot log");
  const progress = f.calls.messages.filter(({ channel, data }) => channel === "log-manager:progress" && data.stage === "downloading");
  assert.deepEqual(progress.map(({ data }) => [data.name, data.transferred, data.total]), [
    ["match.wpilog", 0, 9], ["match.wpilog", 9, 9]
  ]);
  assert.deepEqual(f.removed, []);
  assert.equal((await f.invoke("sync")).skipped, 1);
  assert.equal(f.downloads, 1);
  await f.change({ deleteAfterSync: true });
  assert.equal((await f.invoke("sync")).count, 1);
  assert.deepEqual(f.removed, ["/home/lvuser/akitlogs/match.wpilog"]);
  assert.equal(await readFile(join(f.home, "match.wpilog"), "utf8"), "robot log");
  assert.equal((await readdir(f.home)).some((file) => file.startsWith(".aspl-log-")), false);
});

test("cancelling a download leaves the robot copy intact", async (t) => {
  const f = await fixture(t);
  await f.change({ savePath: f.home, deleteAfterSync: true });
  const entered = f.stallDownload();
  const pending = f.invoke("sync", { selectedFiles: ["match.wpilog"] });
  await entered;
  await assert.rejects(f.invoke("delete-remote", "match.wpilog"), /operation is already running/);
  assert.equal(await f.invoke("cancel-sync"), true);
  assert.deepEqual(await pending, { count: 0, skipped: 0, retained: 0, cancelled: true });
  assert.deepEqual(f.removed, []);
  assert.equal(await f.invoke("cancel-sync"), false);
  assert.deepEqual(await f.invoke("list-local"), []);
  assert.equal((await readdir(f.home)).some((file) => file.startsWith(".aspl-log-")), false);
});

test("growing files are kept on the robot even with delete after sync enabled", async (t) => {
  const f = await fixture(t);
  await f.change({ savePath: f.home, deleteAfterSync: true });
  f.outputs.on("log-manager:progress", ({ transferred }) => {
    if (transferred === 9) f.remote.set("match.wpilog", "robot log grew");
  });
  assert.deepEqual(await f.invoke("sync"), { count: 1, skipped: 0, retained: 1, cancelled: false });
  assert.deepEqual(f.removed, []);
  assert.equal(await readFile(join(f.home, "match.wpilog"), "utf8"), "robot log");
});

test("forwards open and merge to AdvantageScope and falls back to open-file", async (t) => {
  const f = await fixture(t);
  await f.change({ savePath: f.home });
  const file = join(f.home, "match.wpilog");
  await writeFile(file, "local");
  await f.invoke("open-in-ascope", { filename: "match.wpilog", merge: false });
  await f.invoke("open-in-ascope", { filename: "match.wpilog", merge: true });
  assert.deepEqual(f.calls.open, [false, true].map((merge) => ({
    window: win, name: "open-files", data: { files: [file], merge }
  })));
  f.useFallback();
  await f.invoke("open-in-ascope", { filename: "match.wpilog", merge: false });
  await f.invoke("reveal", "match.wpilog");
  assert.deepEqual(f.calls.fallback, [file]);
  assert.deepEqual(f.calls.reveal, [file]);
});

test("opens a fresh native hub and waits for its message port before opening a log", async (t) => {
  const f = await fixture(t);
  await f.change({ savePath: f.home });
  const filename = "match.wpilog";
  const file = join(f.home, filename);
  await writeFile(file, "local");
  await f.invoke("open-in-ascope", { filename, newWindow: true, merge: true });
  assert.deepEqual(f.calls.newWindow, [win]);
  assert.deepEqual(f.calls.open, [{ window: f.newHub, name: "open-files", data: { files: [file], merge: false } }]);
  assert.deepEqual(f.calls.fallback, []);
  assert.equal(f.app.listenerCount("browser-window-created"), 0);
  assert.equal(f.newHub.webContents.listenerCount("did-finish-load"), 0);
});

test("tests an unsaved connection, reports the host and latency, and closes the test session", async (t) => {
  const f = await fixture(t);
  const result = await f.invoke("test-connection", {
    id: "draft", type: "custom", name: "Coprocessor", host: "coprocessor.local", username: "robot"
  });
  assert.equal(result.host, "coprocessor.local");
  assert.ok(result.latencyMs >= 0);
  assert.equal(f.closes, 1);
  assert.equal((await f.invoke("get-status")).connected, false);
  assert.deepEqual((await f.invoke("get-config")).profiles, []);
});

test("auto-download checks name and size once per connection and only deletes downloaded files", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.home, "match.wpilog"), "local log");
  f.remote.set("practice.wpilog", "practice data");
  const result = once(f.outputs, "log-manager:auto-sync");
  await f.change({ savePath: f.home, autoDownload: true, deleteAfterSync: true });
  const list = await f.invoke("list-remote");
  assert.equal(list.find(({ name }) => name === "match.wpilog").synced, true);
  assert.deepEqual((await result)[0].result, { count: 1, skipped: 1, retained: 0, cancelled: false });
  assert.equal(await readFile(join(f.home, "match.wpilog"), "utf8"), "local log");
  assert.equal(await readFile(join(f.home, "practice.wpilog"), "utf8"), "practice data");
  assert.deepEqual(f.removed, ["/home/lvuser/akitlogs/practice.wpilog"]);
  assert.equal(f.downloads, 1);

  f.remote.set("later.wpilog", "new after connection");
  await f.change({ name: "Scrimmage" });
  await f.invoke("list-remote");
  assert.equal(f.calls.probe.length, 1);
  assert.equal(f.downloads, 1);

  f.disconnect();
  const reconnect = once(f.outputs, "log-manager:auto-sync");
  await f.invoke("list-remote");
  assert.equal((await reconnect)[0].result.count, 1);
  assert.equal(f.downloads, 2);
  assert.deepEqual(f.removed, ["/home/lvuser/akitlogs/practice.wpilog", "/home/lvuser/akitlogs/later.wpilog"]);
});

test("background monitor reuses the session, publishes disk and new log status, and cleans up on quit", async (t) => {
  const f = await fixture(t);
  await f.change();
  const status = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Storage status timed out")), 2000);
    function receive(next) {
      if (!next.storage) return;
      clearTimeout(timer);
      f.outputs.off("log-manager:status", receive);
      resolve(next);
    }
    f.outputs.on("log-manager:status", receive);
  });
  assert.equal(status.available, 1);
  assert.deepEqual(status.storage, { percent: 42, used: 420 * 1024, total: 1000 * 1024 });
  assert.equal(f.calls.commands[0], "LC_ALL=C df -kP '/home/lvuser/akitlogs'");
  await f.invoke("list-remote");
  assert.equal(f.calls.probe.length, 1);
  f.app.emit("before-quit");
  assert.equal(f.closes, 1);
  assert.equal(f.handlers.size, 0);
  assert.equal(f.app.listenerCount("before-quit"), 0);
});

test("background monitor backs off when offline and reconnects when the robot returns", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = await fixture(t);
  f.setOffline(true);
  await f.change();
  t.mock.timers.tick(0);
  await tick();
  assert.equal(f.calls.probe.length, 1);
  assert.equal((await f.invoke("get-status")).connected, false);

  t.mock.timers.tick(5000);
  await tick();
  assert.equal(f.calls.probe.length, 2);
  f.setOffline(false);
  t.mock.timers.tick(9999);
  await tick();
  assert.equal(f.calls.probe.length, 2);

  t.mock.timers.tick(1);
  await tick();
  assert.equal(f.calls.probe.length, 3);
  assert.equal((await f.invoke("get-status")).connected, true);
});

test("renderer registers a live workspace pill and badge before the view mounts", async () => {
  const calls = [];
  const handlers = new Map();
  const view = {};
  const workspace = {
    registerView(spec) { Object.assign(view, spec); return () => calls.push("unregister-view"); },
    registerStatusItem(spec) { spec.render({ append() {} }); return () => calls.push("unregister-status"); },
    setBadge(id, count) { calls.push([id, count]); },
    switchView(id) { calls.push(["switch-view", id]); }
  };
  const appStatus = { revision: 0, profileId: "roborio", profileName: "<b>robot</b>", configured: true, connected: true,
    storage: { percent: 42 }, available: 2 };
  const aspl = {
    use(id) { assert.equal(id, "aspl-workspace"); return workspace; },
    async invoke(method) {
      assert.ok(["log-manager:get-config", "log-manager:get-status"].includes(method));
      return method.endsWith("status") ? appStatus : { activeProfileId: "roborio", profiles: [{ id: "roborio" }] };
    },
    on(channel, listener) {
      handlers.set(channel, listener);
      return () => handlers.delete(channel);
    }
  };
  const nodes = [];
  const document = { createElement(tag) {
    const node = { tag, dataset: {}, append() {}, addEventListener(type, listener) { this[type] = listener; } };
    nodes.push(node);
    return node;
  } };
  let cleanup;
  const window = { aspl, addEventListener(type, listener) { assert.equal(type, "pagehide"); cleanup = listener; } };
  runInNewContext("(function (aspl) {\n" + renderer + "\n})(window.aspl);", { window, document, clearTimeout });
  await delay(0);
  assert.equal(view.id, "log-manager");
  assert.equal(view.title, "Logs");
  assert.equal(typeof view.onShow, "function");
  assert.equal(nodes.find(({ className }) => className === "lm-pill-label").textContent, "<b>robot</b> 42%");
  assert.ok(calls.some(([id, count]) => id === "log-manager" && count === "2"));
  nodes.find(({ tag }) => tag === "button").click();
  assert.deepEqual(calls.at(-1), ["switch-view", "log-manager"]);
  handlers.get("log-manager:status")({ ...appStatus, connected: false, storage: null, available: 0 });
  assert.equal(nodes.find(({ className }) => className === "lm-pill-label").textContent, "<b>robot</b> Offline");
  assert.deepEqual(calls.at(-1), ["log-manager", null]);
  cleanup();
  assert.equal(handlers.size, 0);
});
