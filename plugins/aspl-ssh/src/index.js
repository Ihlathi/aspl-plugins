const { open, rename, unlink } = require("node:fs/promises");
const { Socket } = require("node:net");
const { posix } = require("node:path");
const { Client } = require("ssh2");

const CHUNK_SIZE = 32 * 1024;

function request(target, method, ...args) {
  return new Promise((resolve, reject) => {
    target[method](...args, (error, value) => {
      if (error) reject(error);
      else resolve(value);
    });
  });
}

async function withSignal(promise, signal) {
  if (!signal) return promise;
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

async function withRemoteFile(sftp, path, flags, signal, transfer) {
  signal?.throwIfAborted();
  const opening = request(sftp, "open", path, flags);
  let handle;
  try {
    handle = await withSignal(opening, signal);
  } catch (error) {
    // An OPEN already sent to the server can still succeed after cancellation.
    if (signal?.aborted) {
      void opening.then((lateHandle) => request(sftp, "close", lateHandle)).catch(() => {});
    }
    throw error;
  }

  try {
    await transfer(handle);
  } catch (error) {
    void request(sftp, "close", handle).catch(() => {});
    throw error;
  }
  await withSignal(request(sftp, "close", handle), signal);
}

function fileInfo(path, attrs) {
  return {
    path,
    size: attrs.size,
    mtime: attrs.mtime,
    isDirectory: attrs.isDirectory(),
    isFile: attrs.isFile()
  };
}

class Session {
  #client;
  #socket;
  #connected = true;
  #sftp;
  #sftpReady;

  constructor(client, socket) {
    this.#client = client;
    this.#socket = socket;
    client.on("end", () => { this.#connected = false; });
    client.on("close", () => { this.#connected = false; });
  }

  isConnected() {
    return this.#connected && !this.#socket.destroyed;
  }

  close() {
    if (!this.isConnected()) return;
    this.#connected = false;
    this.#sftp?.end();
    this.#client.end();

    // A peer that never answers our TCP FIN must not keep Electron alive.
    const timer = setTimeout(() => this.#socket.destroy(), 500);
    timer.unref();
    this.#socket.once("close", () => clearTimeout(timer));
  }

  #assertConnected() {
    if (!this.isConnected()) throw new Error("SSH session is closed");
  }

  #getSftp() {
    this.#assertConnected();
    if (!this.#sftpReady) {
      const opening = request(this.#client, "sftp").then((sftp) => {
        const clear = () => {
          if (this.#sftp === sftp) {
            this.#sftp = undefined;
            this.#sftpReady = undefined;
          }
        };
        sftp.once("close", clear);
        sftp.on("error", () => {
          clear();
          sftp.end();
        });
        if (!this.isConnected()) {
          sftp.end();
          this.#assertConnected();
        }
        this.#sftp = sftp;
        return sftp;
      });
      this.#sftpReady = opening;
      void opening.catch(() => {
        if (this.#sftpReady === opening) this.#sftpReady = undefined;
      });
    }
    return this.#sftpReady;
  }

  async exec(command, { onStdout, onStderr, signal } = {}) {
    signal?.throwIfAborted();
    this.#assertConnected();
    let channel;
    const result = new Promise((resolve, reject) => {
      this.#client.exec(command, (error, stream) => {
        if (error) {
          reject(error);
          return;
        }

        channel = stream;
        let stdout = "";
        let stderr = "";
        let code = null;
        let exitSignal = null;
        const fail = (error) => {
          reject(error);
          stream.close();
        };
        stream.on("error", fail);
        stream.stderr.on("error", fail);

        if (signal?.aborted) {
          stream.close();
          return;
        }

        stream.setEncoding("utf8");
        stream.stderr.setEncoding("utf8");
        stream.on("data", (chunk) => {
          stdout += chunk;
          try {
            onStdout?.(chunk);
          } catch (error) {
            fail(error);
          }
        });
        stream.stderr.on("data", (chunk) => {
          stderr += chunk;
          try {
            onStderr?.(chunk);
          } catch (error) {
            fail(error);
          }
        });
        stream.on("exit", (status, name) => {
          code = status ?? null;
          exitSignal = name ?? null;
        });
        const complete = () => {
          if (this.isConnected()) resolve({ stdout, stderr, code, signal: exitSignal });
          else reject(new Error("SSH session closed during command execution"));
        };
        stream.once("close", () => {
          if (stream.stderr.readableEnded) complete();
          else stream.stderr.once("end", complete);
        });
      });
    });

    try {
      return await withSignal(result, signal);
    } finally {
      if (signal?.aborted) channel?.close();
    }
  }

  async listDir(remotePath) {
    const entries = await request(await this.#getSftp(), "readdir", remotePath);
    return entries.map(({ filename, attrs }) => ({
      name: filename,
      ...fileInfo(posix.join(remotePath, filename), attrs)
    }));
  }

  async stat(remotePath) {
    const attrs = await request(await this.#getSftp(), "stat", remotePath);
    return fileInfo(remotePath, attrs);
  }

  async downloadFile(remotePath, localPath, { onProgress, signal } = {}) {
    signal?.throwIfAborted();
    const sftp = await withSignal(this.#getSftp(), signal);
    signal?.throwIfAborted();
    const partialPath = localPath + ".aspl-part";
    // Exclusive creation gives each transfer sole ownership of its partial file.
    const partial = await open(partialPath, "wx");
    let renamed = false;
    try {
      await withRemoteFile(sftp, remotePath, "r", signal, async (handle) => {
        const { size: total } = await withSignal(request(sftp, "fstat", handle), signal);
        const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
        let transferred = 0;
        onProgress?.({ transferred, total });
        while (true) {
          signal?.throwIfAborted();
          const bytesRead = await withSignal(
            request(sftp, "read", handle, buffer, 0, buffer.length, transferred), signal
          );
          if (bytesRead === 0) break;
          await partial.writeFile(buffer.subarray(0, bytesRead));
          transferred += bytesRead;
          onProgress?.({ transferred, total });
        }
      });
      await partial.close();
      signal?.throwIfAborted();
      await rename(partialPath, localPath);
      renamed = true;
    } finally {
      try {
        await partial.close();
      } finally {
        if (!renamed) await unlink(partialPath);
      }
    }
  }

  async uploadFile(localPath, remotePath, { onProgress, signal } = {}) {
    signal?.throwIfAborted();
    const sftp = await withSignal(this.#getSftp(), signal);
    signal?.throwIfAborted();
    const local = await open(localPath, "r");
    try {
      const attrs = await local.stat();
      // Check the local source before opening (and potentially truncating) the destination.
      if (!attrs.isFile()) {
        throw new Error("Upload source must be a regular file");
      }
      const total = attrs.size;
      let transferred = 0;
      onProgress?.({ transferred, total });
      await withRemoteFile(sftp, remotePath, "w", signal, async (handle) => {
        const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
        while (true) {
          signal?.throwIfAborted();
          const { bytesRead } = await local.read(buffer, 0, buffer.length, transferred);
          signal?.throwIfAborted();
          if (bytesRead === 0) break;
          await withSignal(request(sftp, "write", handle, buffer, 0, bytesRead, transferred), signal);
          transferred += bytesRead;
          onProgress?.({ transferred, total });
        }
      });
    } finally {
      await local.close();
    }
  }

  async removeFile(remotePath) {
    await request(await this.#getSftp(), "unlink", remotePath);
  }
}

module.exports = function initialize(ctx) {
  const pending = new Set();
  const sessions = new Set();
  let disposed = false;

  async function connect({
    host, port = 22, username, password, privateKey, passphrase,
    readyTimeout = 10000, keepaliveInterval = 10000, signal
  }) {
    signal?.throwIfAborted();
    if (disposed) throw new Error("ASPL SSH is disposed");
    if (typeof host !== "string" || !host.trim()) throw new TypeError("SSH host is required");

    return new Promise((resolve, reject) => {
      const client = new Client();
      const socket = new Socket();
      let session;
      const fail = (error) => {
        socket.destroy();
        reject(error);
      };
      const cancel = () => fail(new Error("ASPL SSH is disposed"));
      const abort = () => fail(signal.reason);
      const cleanup = () => {
        pending.delete(cancel);
        signal?.removeEventListener("abort", abort);
      };

      pending.add(cancel);
      signal?.addEventListener("abort", abort, { once: true });
      // Also covers input errors from client.connect() before ssh2 adds its own listeners.
      socket.on("error", fail);
      socket.once("close", () => {
        cleanup();
        sessions.delete(session);
        reject(new Error("SSH connection closed before authentication completed"));
      });

      client.on("error", fail);
      client.on("keyboard-interactive", (_name, _instructions, _language, prompts, finish) => {
        finish(prompts.map(() => password));
      });
      client.once("ready", () => {
        if (socket.destroyed) return;
        cleanup();
        session = new Session(client, socket);
        sessions.add(session);
        resolve(session);
      });

      try {
        socket.connect({ host, port });
        client.connect({
          host, port, username, password, privateKey, passphrase,
          readyTimeout, keepaliveInterval, tryKeyboard: typeof password === "string", sock: socket
        });
      } catch (error) {
        fail(error);
      }
    });
  }

  async function probe(hosts, { readyTimeout = 2500, signal, ...options } = {}) {
    signal?.throwIfAborted();
    if (!Array.isArray(hosts) || hosts.length === 0) {
      throw new TypeError("SSH probe requires at least one host");
    }

    const controllers = Array.from(hosts, () => new AbortController());
    const cancel = () => {
      for (const controller of controllers) controller.abort(signal.reason);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    let winner;
    try {
      return await Promise.any(Array.from(hosts, async (host, index) => {
        try {
          const session = await connect({ ...options, host, readyTimeout, signal: controllers[index].signal });
          if (winner || signal?.aborted) {
            session.close();
            signal?.throwIfAborted();
            return winner;
          }

          winner = { host, session };
          for (const [otherIndex, controller] of controllers.entries()) {
            if (otherIndex !== index) controller.abort();
          }
          return winner;
        } catch (error) {
          throw new Error(host + ": " + error.message, { cause: error });
        }
      }));
    } catch (error) {
      signal?.throwIfAborted();
      const details = error.errors.map((failure) => failure.message).join("; ");
      throw new AggregateError(error.errors, "SSH probe failed for all hosts (" + details + ")");
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    ctx.app?.removeListener?.("before-quit", dispose);
    for (const cancel of pending) cancel();
    for (const session of sessions) session.close();
  }

  if (ctx.provide("aspl-ssh", { connect, probe }) !== false) {
    ctx.app?.on?.("before-quit", dispose);
  } else {
    dispose();
  }
  return dispose;
};
