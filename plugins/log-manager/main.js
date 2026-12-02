const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { defaultSavePath, normalizeProfile, normalizeConfig, readConfig, writeConfig, rioHosts } = require("./config");
const { openInNewHub } = require("./hub-window");

const prefix = "log-manager:";
const monitorInterval = 5000;
const pollTimeout = 4000;

function validName(name) {
  return typeof name === "string" && name.length > 0 && name !== "." && name !== ".." &&
    path.posix.basename(name) === name && path.win32.basename(name) === name &&
    !/[\\/:\x00-\x1f]/.test(name) &&
    (process.platform !== "win32" || !/[ .]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:[. ]|$)/i.test(name));
}

function accepts(profile, name) {
  return validName(name) && profile.extensions.some((ext) => ext === "*" || name.toLowerCase().endsWith(ext));
}

function filePath(root, name, paths = path) {
  if (!validName(name)) throw new Error("Invalid log filename.");
  const fullPath = paths.resolve(root, name);
  if (paths.dirname(fullPath) !== paths.resolve(root)) throw new Error("Log file is outside the configured folder.");
  return fullPath;
}

function markSynced(remote, local) {
  const sizes = new Map(local.map(({ name, size }) => [name, size]));
  return remote.map((file) => ({ ...file, synced: sizes.get(file.name) === file.size }));
}

function connectionSettings(profile) {
  if (!profile) return null;
  const { id, type, teamNumber, hostOverride, host, port, username, authMode, privateKeyPath, passphrase, password } = profile;
  return JSON.stringify([id, type, ...(type === "roborio" ? [teamNumber, hostOverride]
    : [host, port, username, authMode, ...(authMode === "key" ? [privateKeyPath, passphrase] : [password])])]);
}

async function localFile(fullPath) {
  const stat = await fs.lstat(fullPath).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("Log must be a regular file.");
  return { size: stat.size, mtime: stat.mtimeMs };
}

async function listLocal(profile) {
  const entries = await fs.readdir(profile.savePath, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = await Promise.all(entries.filter((entry) => entry.isFile() && accepts(profile, entry.name))
    .map(async ({ name }) => {
      const file = await localFile(filePath(profile.savePath, name));
      return file && { name, ...file };
    }));
  return files.filter(Boolean).sort((a, b) => b.mtime - a.mtime);
}

async function listRemote(session, profile) {
  const files = await session.listDir(profile.robotPath);
  return files.filter((file) => file.isFile && accepts(profile, file.name))
    .map(({ name, size, mtime }) => ({ name, size, mtime: mtime * 1000 }))
    .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
}

function storageFromDf(stdout) {
  const line = stdout.trim().split("\n").at(-1);
  const fields = line.match(/\s+(\d+)\s+(\d+)\s+\d+\s+(\d+)%\s+/);
  if (!fields) return null;
  const [, total, used, percent] = fields.map(Number);
  return { total: total * 1024, used: used * 1024, percent };
}

async function abortable(promise, signal) {
  let abort;
  const cancellation = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([cancellation, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

module.exports = function initialize(ctx) {
  const ssh = ctx.use("aspl-ssh");
  const configFile = path.join(os.homedir(), ".aspl", "config", "log-manager.json");
  let config = readConfig(configFile, ctx.pluginDir, ctx.log ?? (() => {}));
  const channels = [];
  let revision = 0;
  let disposed = false;
  let operation = null;
  let monitorTimer;
  const lifetime = new AbortController();
  const activeProfile = () => config.profiles.find(({ id }) => id === config.activeProfileId);

  function isConfigured(profile) {
    return Boolean(profile && (profile.type === "roborio" || (profile.host && profile.username &&
      (profile.authMode !== "key" || profile.privateKeyPath))));
  }

  function newTarget() {
    const profile = activeProfile();
    return {
      profile,
      controller: new AbortController(),
      attempts: 0,
      retryAt: 0,
      status: {
        revision, profileId: profile?.id ?? null, profileName: profile?.name ?? null,
        configured: isConfigured(profile), connected: false, host: null, storage: null,
        error: null, remoteVersion: 0, available: 0, autoSyncing: false
      }
    };
  }

  let target = newTarget();

  function updateStatus(current, changes) {
    if (disposed || current !== target) return;
    const next = { ...current.status, ...changes };
    if (JSON.stringify(next) === JSON.stringify(current.status)) return;
    current.status = next;
    ctx.send(prefix + "status", next);
  }

  function recordOffline(current, error) {
    current.connection?.session.close();
    current.connection = null;
    current.autoPending = false;
    const delay = Math.min(monitorInterval * 2 ** current.attempts, 60000);
    current.attempts = Math.min(current.attempts + 1, 4);
    current.retryAt = Date.now() + delay;
    updateStatus(current, {
      connected: false, host: null, storage: null, available: 0, error: error.message
    });
  }

  async function connect(current, manual = false) {
    const signal = current.controller.signal;
    signal.throwIfAborted();
    if (current.connection?.session.isConnected()) return current.connection;
    if (current.connecting) return current.connecting;
    if (!current.status.configured) throw new Error("Set the SSH host, username, and authentication in Settings.");
    if (!manual && Date.now() < current.retryAt) throw new Error(current.status.error || "Robot is offline.");

    const profile = current.profile;
    current.connecting = (async () => {
      let connection;
      try {
        connection = await openConnection(profile, signal);
        signal.throwIfAborted();
        current.connection = connection;
        current.attempts = 0;
        current.retryAt = 0;
        current.autoPending = current.profile.autoDownload && current.suppressAuto !== current.connecting;
        updateStatus(current, { connected: true, host: connection.host, error: null });
        queueMicrotask(() => maybeAutoDownload(current));
        return connection;
      } catch (error) {
        connection?.session.close();
        if (!signal.aborted) recordOffline(current, error);
        throw error;
      }
    })();
    try {
      return await current.connecting;
    } finally {
      current.connecting = null;
      current.suppressAuto = null;
    }
  }

  async function openConnection(profile, signal) {
    if (!isConfigured(profile)) throw new Error("Set the SSH host, username, and authentication in Settings.");
    const options = { port: 22, username: "lvuser", password: "", readyTimeout: 2500, signal };
    if (profile.type === "roborio" && !profile.hostOverride) return ssh.probe(rioHosts(profile), options);

    const host = profile.type === "roborio" ? profile.hostOverride : profile.host;
    if (profile.type === "custom") {
      options.port = profile.port;
      options.username = profile.username;
      if (profile.authMode === "key") {
        delete options.password;
        options.privateKey = await fs.readFile(profile.privateKeyPath, { signal });
        options.passphrase = profile.passphrase;
      } else {
        options.password = profile.password;
      }
    }
    return { host, session: await ssh.connect({ ...options, host }) };
  }

  function closeTarget(current) {
    current.controller.abort();
    current.connection?.session.close();
  }

  function scheduleMonitor() {
    clearTimeout(monitorTimer);
    const current = target;
    if (disposed || !current.status.configured) return;
    monitorTimer = setTimeout(() => void monitor(current), Math.max(0, current.retryAt - Date.now()));
    monitorTimer.unref();
  }

  async function monitor(current) {
    const signal = current.controller.signal;
    try {
      // Never time out a background SFTP scan while a user mutation is running.
      if (operation) return;
      const { session } = await connect(current);
      if (signal.aborted || operation) return;
      const timeout = AbortSignal.timeout(pollTimeout);
      const pollSignal = AbortSignal.any([signal, timeout]);
      const profile = current.profile;
      const remotePath = "'" + profile.robotPath.replaceAll("'", "'\\''") + "'";
      const [disk, remote, local] = await Promise.allSettled([
        session.exec("LC_ALL=C df -kP " + remotePath, { signal: pollSignal }),
        abortable(listRemote(session, profile), pollSignal),
        listLocal(profile)
      ]);
      if (signal.aborted || current.connection?.session !== session || operation || profile !== current.profile) return;
      if (!session.isConnected() || timeout.aborted) {
        recordOffline(current, new Error("Robot stopped responding."));
        return;
      }

      const storage = disk.status === "fulfilled" && disk.value.code === 0 ? storageFromDf(disk.value.stdout) : null;
      const changes = { storage };
      if (remote.status === "fulfilled") {
        const files = markSynced(remote.value, local.status === "fulfilled" ? local.value : []);
        const listing = JSON.stringify(files);
        if (current.listing !== listing) {
          current.listing = listing;
          changes.remoteVersion = current.status.remoteVersion + 1;
        }
        changes.available = local.status === "fulfilled" ? files.filter((file) => !file.synced).length : 0;
      } else {
        changes.available = 0;
        current.listing = null;
      }
      updateStatus(current, changes);
    } catch (error) {
      if (!signal.aborted && current.connection) recordOffline(current, error);
    } finally {
      if (!signal.aborted && !disposed) {
        monitorTimer = setTimeout(() => void monitor(current), Math.max(monitorInterval, current.retryAt - Date.now()));
        monitorTimer.unref();
      }
    }
  }

  function snapshot(expectedRevision, requireProfile = true) {
    if (disposed) throw new Error("Log Manager is closed.");
    if (expectedRevision !== undefined && expectedRevision !== revision) {
      throw new Error("The log profile changed. Refresh and try again.");
    }
    if (requireProfile && !target.profile) throw new Error("Add a robot profile first.");
    return target;
  }

  function save(next) {
    if (operation) throw new Error("Wait for the current log operation to finish.");
    if (JSON.stringify(next) === JSON.stringify(config)) return config;
    writeConfig(configFile, next);
    revision++;
    const previous = target;
    config = next;
    const profile = activeProfile();
    if (connectionSettings(profile) !== connectionSettings(previous.profile)) {
      closeTarget(previous);
      target = newTarget();
      ctx.send(prefix + "status", target.status);
      scheduleMonitor();
    } else {
      previous.profile = profile;
      if (!profile?.autoDownload) previous.autoPending = false;
      updateStatus(previous, { revision, profileName: profile?.name ?? null, available: 0, storage: null });
    }
    return config;
  }

  async function withOperation(action, { sync = false } = {}) {
    if (operation) throw new Error("Another log operation is already running.");
    const controller = new AbortController();
    operation = { controller, sync };
    try {
      return await action(controller.signal);
    } finally {
      operation = null;
      queueMicrotask(() => maybeAutoDownload(target));
    }
  }

  function handle(name, handler) {
    const channel = prefix + name;
    ctx.handle(channel, handler);
    channels.push(channel);
  }

  function checkedFile(profile, name, remote = false) {
    const fullPath = remote ? filePath(profile.robotPath, name, path.posix) : filePath(profile.savePath, name);
    if (!accepts(profile, name)) throw new Error("This filename does not match the profile’s extensions.");
    return fullPath;
  }

  async function existingLocal(current, filename) {
    const fullPath = checkedFile(current.profile, filename);
    if (!await localFile(fullPath)) throw new Error("The local log no longer exists.");
    current.controller.signal.throwIfAborted();
    return fullPath;
  }

  handle("get-config", () => config);
  handle("default-save-path", (_event, name) => defaultSavePath(name));
  handle("test-connection", async (_event, profile) => {
    const draft = normalizeProfile(profile);
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(6000)]);
    const started = performance.now();
    const { host, session } = await openConnection(draft, signal);
    try {
      signal.throwIfAborted();
      return { host, latencyMs: Math.round(performance.now() - started) };
    } finally {
      session.close();
    }
  });
  handle("get-status", () => target.status);
  handle("save-config", (_event, next, expectedRevision) => {
    snapshot(expectedRevision, false);
    return save(normalizeConfig(next));
  });
  handle("set-active-profile", (_event, id, expectedRevision) => {
    snapshot(expectedRevision, false);
    if (!config.profiles.some((profile) => profile.id === id)) throw new Error("Log profile does not exist.");
    return id === config.activeProfileId ? config : save({ ...config, activeProfileId: id });
  });

  function pick(properties) {
    return async (event) => {
      const win = ctx.BrowserWindow.fromWebContents(event.sender);
      const options = { properties };
      const result = await (win ? ctx.dialog.showOpenDialog(win, options) : ctx.dialog.showOpenDialog(options));
      return result.canceled ? null : result.filePaths[0] ?? null;
    };
  }

  handle("pick-folder", pick(["openDirectory", "createDirectory"]));
  handle("pick-key-file", pick(["openFile", "showHiddenFiles"]));
  handle("list-local", (_event, expectedRevision) => listLocal(snapshot(expectedRevision).profile));
  handle("list-remote", async (_event, expectedRevision) => {
    const current = snapshot(expectedRevision);
    const profile = current.profile;
    const { session } = await connect(current, true);
    const [files, local] = await Promise.all([listRemote(session, profile), listLocal(profile)]);
    snapshot(expectedRevision);
    current.controller.signal.throwIfAborted();
    return markSynced(files, local);
  });

  function maybeAutoDownload(current) {
    if (disposed || operation || target !== current || !current.autoPending || !current.connection?.session.isConnected()) return;
    current.autoPending = false;
    updateStatus(current, { autoSyncing: true });
    const expectedRevision = revision;
    void syncFiles(current, { automatic: true }).then(
      (result) => ctx.send(prefix + "auto-sync", { revision: expectedRevision, result }),
      (error) => ctx.send(prefix + "auto-sync", { revision: expectedRevision, error: error.message })
    ).finally(() => updateStatus(current, { autoSyncing: false }));
  }

  function syncFiles(current, { selection = null, automatic = false } = {}) {
    const profile = current.profile;
    return withOperation(async (signal) => {
      let count = 0;
      let skipped = 0;
      let retained = 0;
      let staging;
      const progress = (value) => ctx.send(prefix + "progress", { profileId: profile.id, revision, automatic, ...value });
      try {
        progress({ stage: "connecting" });
        const { session } = await abortable(connect(current, true), signal);
        if (!selection) current.autoPending = false;
        const files = await abortable(listRemote(session, profile), signal);
        const byName = new Map(files.map((file) => [file.name, file]));
        const chosen = selection ? selection.map((name) => {
          const file = byName.get(name);
          if (!file) throw new Error("Remote log is unavailable: " + name);
          return file;
        }) : files;

        if (chosen.length) await fs.mkdir(profile.savePath, { recursive: true });
        for (const [index, file] of chosen.entries()) {
          signal.throwIfAborted();
          const remote = checkedFile(profile, file.name, true);
          const destination = checkedFile(profile, file.name);
          const existing = await localFile(destination);
          const alreadyLocal = existing?.size === file.size;
          const unchanged = alreadyLocal && Math.floor(existing.mtime / 1000) === file.mtime / 1000;
          if (automatic ? alreadyLocal : !selection && !profile.deleteAfterSync && unchanged) {
            skipped++;
            continue;
          }

          staging ??= await fs.mkdtemp(path.join(profile.savePath, ".aspl-log-"));
          const temporary = path.join(staging, "download");
          let lastProgress = 0;
          await session.downloadFile(remote, temporary, {
            signal,
            onProgress({ transferred, total }) {
              const now = Date.now();
              if (transferred === 0 || transferred === total || now - lastProgress >= 80) {
                lastProgress = now;
                progress({ stage: "downloading", name: file.name, index: index + 1, files: chosen.length, transferred, total });
              }
            }
          });
          signal.throwIfAborted();
          const saved = await localFile(temporary);
          if (!saved || saved.size < file.size) throw new Error("Incomplete download: " + file.name);
          const mtime = file.mtime / 1000;
          await fs.utimes(temporary, mtime, mtime);
          signal.throwIfAborted();
          await fs.rename(temporary, destination);
          count++;

          if (profile.deleteAfterSync) {
            signal.throwIfAborted();
            const latest = await abortable(session.stat(remote), signal);
            if (saved.size === file.size && latest.isFile && latest.size === file.size && latest.mtime === mtime) {
              signal.throwIfAborted();
              await session.removeFile(remote);
            } else {
              retained++;
            }
          }
        }
        return { count, skipped, retained, cancelled: false };
      } catch (error) {
        if (signal.aborted) return { count, skipped, retained, cancelled: true };
        throw error;
      } finally {
        if (staging) await fs.rm(staging, { recursive: true, force: true });
      }
    }, { sync: true });
  }

  handle("sync", (_event, { selectedFiles, expectedRevision } = {}) => {
    const current = snapshot(expectedRevision);
    if (selectedFiles != null && (!Array.isArray(selectedFiles) || !selectedFiles.length)) {
      throw new Error("Select at least one log to pull.");
    }
    const selection = selectedFiles == null ? null : [...new Set(selectedFiles)];
    for (const name of selection ?? []) checkedFile(current.profile, name, true);
    return syncFiles(current, { selection });
  });

  handle("cancel-sync", () => {
    if (!operation?.sync) return false;
    target.autoPending = false;
    target.suppressAuto = target.connecting;
    operation.controller.abort();
    return true;
  });

  handle("delete-local", (_event, filename, expectedRevision) => {
    const current = snapshot(expectedRevision);
    return withOperation(async () => {
      await fs.unlink(await existingLocal(current, filename));
      return true;
    });
  });

  handle("delete-remote", (_event, filename, expectedRevision) => {
    const current = snapshot(expectedRevision);
    const remote = checkedFile(current.profile, filename, true);
    return withOperation(async () => {
      const { session } = await connect(current, true);
      const files = await listRemote(session, current.profile);
      if (!files.some(({ name }) => name === filename)) throw new Error("The remote log no longer exists.");
      current.controller.signal.throwIfAborted();
      await session.removeFile(remote);
      return true;
    });
  });

  handle("open-in-ascope", async (event, { filename, merge, newWindow } = {}, expectedRevision) => {
    const fullPath = await existingLocal(snapshot(expectedRevision), filename);
    const win = ctx.BrowserWindow.fromWebContents(event.sender);
    if (newWindow === true) {
      await openInNewHub(ctx, win, [fullPath]);
    } else if (!ctx.sendToApp(win, "open-files", { files: [fullPath], merge: merge === true })) {
      ctx.app.emit("open-file", { preventDefault() {} }, fullPath);
    }
    return true;
  });

  handle("reveal", async (_event, filename, expectedRevision) => {
    const fullPath = await existingLocal(snapshot(expectedRevision), filename);
    ctx.shell.showItemInFolder(fullPath);
    return true;
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    lifetime.abort();
    clearTimeout(monitorTimer);
    operation?.controller.abort();
    closeTarget(target);
    ctx.app.removeListener("before-quit", dispose);
    // ASPL prefixes the channels internally and exposes no handler remover.
    const removeHandler = ctx.removeHandler ?? ((channel) => require("electron").ipcMain.removeHandler("aspl:" + channel));
    for (const channel of channels) removeHandler(channel);
  }

  ctx.app.on("before-quit", dispose);
  scheduleMonitor();
  return dispose;
};
