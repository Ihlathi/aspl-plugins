import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const plugin = new URL("../plugins/aspl-ssh/", import.meta.url);
const require = createRequire(new URL("package.json", plugin));
const { Server, utils } = require("ssh2");
const { STATUS_CODE: status } = utils.sftp;
const hostKey = utils.generateKeyPairSync("ed25519").private;
const passphrase = "test passphrase";
const keyPair = utils.generateKeyPairSync("ed25519", { passphrase, cipher: "aes256-ctr" });
const publicKey = utils.parseKey(keyPair.public);
const mtime = 1700000000;
const payload = Buffer.alloc(150_000, "ASPL");
let temp;
let initialize;

before(async () => {
  temp = await mkdtemp(join(tmpdir(), "aspl-ssh-"));
  const bundle = join(temp, "main.cjs");
  await copyFile(new URL("main.js", plugin), bundle);
  initialize = require(bundle);
});

after(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});

function attributes(file) {
  return {
    mode: file ? 0o100644 : 0o040755,
    size: file?.length ?? 0,
    atime: mtime,
    mtime
  };
}

function serveFiles(sftp, files) {
  const handles = new Map();
  let next = 0;

  function open(id, file) {
    const handle = Buffer.alloc(4);
    handle.writeUInt32BE(++next);
    handles.set(next, file);
    sftp.handle(id, handle);
  }

  const lookup = (handle) => handles.get(handle.readUInt32BE());
  sftp.on("OPENDIR", (id, path) => {
    if (path === "/logs") open(id, { directory: true });
    else sftp.status(id, status.NO_SUCH_FILE);
  });
  sftp.on("READDIR", (id, handle) => {
    const file = lookup(handle);
    if (!file?.directory || file.listed) {
      sftp.status(id, status.EOF);
      return;
    }
    file.listed = true;
    sftp.name(id, [
      { filename: "match.wpilog", attrs: attributes(files.get("/logs/match.wpilog")) },
      { filename: "archive", attrs: attributes() }
    ]);
  });
  sftp.on("STAT", (id, path) => {
    if (files.has(path)) sftp.attrs(id, attributes(files.get(path)));
    else if (path === "/logs") sftp.attrs(id, attributes());
    else sftp.status(id, status.NO_SUCH_FILE);
  });
  sftp.on("OPEN", (id, path, flags) => {
    if (flags & utils.sftp.OPEN_MODE.WRITE) files.set(path, Buffer.alloc(0));
    if (files.has(path)) open(id, { path });
    else sftp.status(id, status.NO_SUCH_FILE);
  });
  sftp.on("FSTAT", (id, handle) => {
    sftp.attrs(id, attributes(files.get(lookup(handle).path)));
  });
  sftp.on("READ", (id, handle, offset, length) => {
    const data = files.get(lookup(handle).path).subarray(offset, offset + length);
    if (data.length) sftp.data(id, data);
    else sftp.status(id, status.EOF);
  });
  sftp.on("WRITE", (id, handle, offset, data) => {
    const { path } = lookup(handle);
    const file = files.get(path);
    assert.equal(offset, file.length);
    files.set(path, Buffer.concat([file, data]));
    sftp.status(id, status.OK);
  });
  sftp.on("REMOVE", (id, path) => {
    sftp.status(id, files.delete(path) ? status.OK : status.NO_SUCH_FILE);
  });
  sftp.on("CLOSE", (id, handle) => {
    handles.delete(handle.readUInt32BE());
    sftp.status(id, status.OK);
  });
}

async function fixture(t, { stallFirst = false } = {}) {
  const clients = new Set();
  const activity = new EventEmitter();
  const files = new Map([["/logs/match.wpilog", payload], ["/empty", Buffer.alloc(0)]]);
  let connections = 0;
  let channels = 0;
  let sftpChannels = 0;

  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    const connection = ++connections;
    clients.add(client);
    activity.emit("connected");
    client.on("error", () => {});
    client.once("close", () => {
      clients.delete(client);
      activity.emit("disconnected");
    });
    client.on("authentication", (auth) => {
      if (stallFirst && connection === 1) return;

      switch (auth.username) {
        case "operator":
        case "lvuser": {
          const expected = auth.username === "lvuser" ? "" : "password";
          if (auth.method === "password" && auth.password === expected) auth.accept();
          else auth.reject(["password"]);
          break;
        }
        case "keyboard":
          if (auth.method === "keyboard-interactive") {
            auth.prompt([{ prompt: "Password: ", echo: false }], (answers) => {
              if (answers.length === 1 && answers[0] === "") auth.accept();
              else auth.reject();
            });
          } else {
            auth.reject(["keyboard-interactive"]);
          }
          break;
        case "key":
          if (auth.method === "publickey" &&
              auth.key.algo === publicKey.type &&
              auth.key.data.equals(publicKey.getPublicSSH()) &&
              (!auth.signature || publicKey.verify(auth.blob, auth.signature, auth.hashAlgo) === true)) {
            auth.accept();
          } else {
            auth.reject(["publickey"]);
          }
          break;
        default:
          auth.reject();
      }
    });
    client.on("session", (accept) => {
      const session = accept();
      session.on("exec", (acceptExec, _reject, { command }) => {
        const channel = acceptExec();
        channel.resume();
        channels++;
        channel.once("close", () => {
          channels--;
          activity.emit("channel-closed");
        });
        if (command === "wait") {
          channel.write("started");
        } else if (command === "signal") {
          channel.exit("SIGTERM");
          channel.end();
        } else {
          const unicode = Buffer.from("out 📡");
          channel.write(unicode.subarray(0, 5));
          channel.write(unicode.subarray(5));
          channel.stderr.write("err");
          channel.exit(7);
          channel.end();
        }
      });
      session.on("sftp", (acceptSftp) => {
        sftpChannels++;
        serveFiles(acceptSftp(), files);
      });
    });
  });

  const app = new EventEmitter();
  let api;
  const dispose = initialize({
    app,
    provide(id, value) {
      assert.equal(id, "aspl-ssh");
      api = value;
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    dispose();
    for (const client of clients) client.end();
    await new Promise((resolve) => server.close(resolve));
  });

  const options = {
    host: "127.0.0.1", port: server.address().port, username: "lvuser", password: ""
  };
  return {
    api, options, app, dispose, files, activity, clients,
    get connections() { return connections; },
    get channels() { return channels; },
    get sftpChannels() { return sftpChannels; }
  };
}

test("authenticates with a password, a blank password, keyboard-interactive, and an encrypted key",
  { timeout: 10000 }, async (t) => {
    const { api, options, activity, clients } = await fixture(t);
    for (const credentials of [
      { username: "operator", password: "password" },
      { username: "lvuser", password: "" },
      { username: "keyboard", password: "" },
      { username: "key", password: undefined, privateKey: keyPair.private, passphrase }
    ]) {
      const session = await api.connect({ ...options, ...credentials });
      assert.equal(session.isConnected(), true);
      const disconnected = once(activity, "disconnected");
      session.close();
      session.close();
      assert.equal(session.isConnected(), false);
      await disconnected;
      assert.equal(clients.size, 0);
    }
    await assert.rejects(api.connect({ ...options, username: "operator", password: "" }), /auth/i);
  }
);

test("probe skips an unreachable host, cancels a slower handshake, and reports failures",
  { timeout: 10000 }, async (t) => {
    const remote = await fixture(t, { stallFirst: true });
    const { api, options, activity, clients } = remote;
    const disconnected = once(activity, "disconnected");
    const winner = await api.probe(["::1", "127.0.0.1", "127.0.0.1"], options);
    assert.equal(winner.host, "127.0.0.1");
    assert.equal(winner.session.isConnected(), true);
    assert.equal(remote.connections, 2);
    await disconnected;
    assert.equal(clients.size, 1);
    winner.session.close();

    await assert.rejects(
      api.probe(["127.0.0.1", "localhost"], { ...options, username: "unknown" }),
      (error) => error instanceof AggregateError &&
        error.errors.length === 2 &&
        /127\.0\.0\.1: .*localhost: /.test(error.message)
    );
    await assert.rejects(api.probe([], options), /at least one host/);
  }
);

test("exec captures UTF-8 stdout, stderr, exit status and signal, and aborts its channel",
  { timeout: 10000 }, async (t) => {
    const remote = await fixture(t);
    const session = await remote.api.connect(remote.options);
    const stdout = [];
    const stderr = [];
    const result = await session.exec("test", {
      onStdout: (chunk) => stdout.push(chunk),
      onStderr: (chunk) => stderr.push(chunk)
    });
    assert.deepEqual(result, { stdout: "out 📡", stderr: "err", code: 7, signal: null });
    assert.equal(stdout.join(""), result.stdout);
    assert.equal(stderr.join(""), result.stderr);
    assert.deepEqual(await session.exec("signal"), {
      stdout: "", stderr: "", code: null, signal: "SIGTERM"
    });

    const controller = new AbortController();
    await assert.rejects(session.exec("wait", {
      signal: controller.signal,
      onStdout: () => controller.abort()
    }), { name: "AbortError" });
    while (remote.channels) await once(remote.activity, "channel-closed");
    assert.equal(session.isConnected(), true);
  }
);

test("SFTP reuses its channel and transfers, lists, stats, and removes files",
  { timeout: 10000 }, async (t) => {
    const remote = await fixture(t);
    const session = await remote.api.connect(remote.options);
    const path = "/logs/match.wpilog";
    const file = { path, size: payload.length, mtime, isDirectory: false, isFile: true };
    const directory = { path: "/logs/archive", size: 0, mtime, isDirectory: true, isFile: false };
    const [entries, info] = await Promise.all([session.listDir("/logs"), session.stat(path)]);
    assert.deepEqual(entries, [{ name: "match.wpilog", ...file }, { name: "archive", ...directory }]);
    assert.deepEqual(info, file);
    assert.equal(remote.sftpChannels, 1);

    const target = join(temp, "download.wpilog");
    const partial = target + ".aspl-part";
    await writeFile(target, "previous");

    const abortDownload = new AbortController();
    await assert.rejects(session.downloadFile(path, target, {
      signal: abortDownload.signal,
      onProgress({ transferred }) {
        if (transferred > 0) abortDownload.abort();
      }
    }), { name: "AbortError" });
    assert.equal(await readFile(target, "utf8"), "previous");
    await assert.rejects(readFile(partial), { code: "ENOENT" });

    await assert.rejects(session.downloadFile("/missing", target), { code: status.NO_SUCH_FILE });
    await assert.rejects(readFile(partial), { code: "ENOENT" });

    await writeFile(partial, "other transfer");
    await assert.rejects(session.downloadFile(path, target), { code: "EEXIST" });
    assert.equal(await readFile(partial, "utf8"), "other transfer");
    await rm(partial);

    const progress = [];
    let targetDuringTransfer;
    await session.downloadFile(path, target, {
      onProgress(update) {
        progress.push(update);
        if (update.transferred === update.total) targetDuringTransfer = readFileSync(target, "utf8");
      }
    });
    assert.equal(targetDuringTransfer, "previous");
    assert.deepEqual(await readFile(target), payload);
    await assert.rejects(readFile(partial), { code: "ENOENT" });
    assert.deepEqual(progress[0], { transferred: 0, total: payload.length });
    assert.deepEqual(progress.at(-1), { transferred: payload.length, total: payload.length });

    const uploaded = "/logs/uploaded.wpilog";
    const abortUpload = new AbortController();
    await assert.rejects(session.uploadFile(target, uploaded, {
      signal: abortUpload.signal,
      onProgress({ transferred }) {
        if (transferred > 0) abortUpload.abort();
      }
    }), { name: "AbortError" });
    assert.ok(remote.files.get(uploaded).length < payload.length);

    const uploadProgress = [];
    await session.uploadFile(target, uploaded, { onProgress: (update) => uploadProgress.push(update) });
    assert.deepEqual(remote.files.get(uploaded), payload);
    assert.deepEqual(uploadProgress.at(-1), { transferred: payload.length, total: payload.length });
    await session.removeFile(uploaded);
    await assert.rejects(session.stat(uploaded), { code: status.NO_SUCH_FILE });

    const empty = join(temp, "empty");
    await session.downloadFile("/empty", empty);
    assert.equal((await readFile(empty)).length, 0);
    await session.uploadFile(empty, "/empty-upload");
    assert.equal(remote.files.get("/empty-upload").length, 0);
    assert.equal(remote.sftpChannels, 1);
  }
);

test("abort and Electron quit close pending handshakes and active sessions", { timeout: 10000 }, async (t) => {
  const remote = await fixture(t);
  const sockets = new Set();
  const blackhole = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.resume();
  });
  await new Promise((resolve, reject) => {
    blackhole.once("error", reject);
    blackhole.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => blackhole.close(resolve));
  });

  const pendingOptions = { ...remote.options, port: blackhole.address().port };
  const controller = new AbortController();
  const firstSocket = once(blackhole, "connection");
  const probing = assert.rejects(remote.api.probe(["127.0.0.1"], {
    ...pendingOptions, signal: controller.signal
  }), { name: "AbortError" });
  const [abortedSocket] = await firstSocket;
  const abortedEnd = once(abortedSocket, "end");
  controller.abort();
  await probing;
  await abortedEnd;

  const active = await remote.api.connect(remote.options);
  await active.stat("/logs");
  const secondSocket = once(blackhole, "connection");
  const connecting = assert.rejects(remote.api.connect(pendingOptions), /disposed/);
  const [pendingSocket] = await secondSocket;
  const pendingEnd = once(pendingSocket, "end");
  const disconnected = once(remote.activity, "disconnected");
  remote.app.emit("before-quit");
  assert.equal(active.isConnected(), false);
  await connecting;
  await pendingEnd;
  await disconnected;

  remote.dispose();
  assert.equal(remote.app.listenerCount("before-quit"), 0);
  await assert.rejects(remote.api.connect(remote.options), /disposed/);
});
