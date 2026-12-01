# ASPL SSH

ASPL SSH is a main-process library for SSH commands and SFTP transfers. Copy this directory into `~/.aspl/plugins/aspl-ssh/`. The bundled `main.js` uses Node's built-in modules and requires no npm install or native addons on the target machine.

Add `"aspl-ssh"` to your plugin manifest's `dependencies`. Get the API from the consumer's main entry point with `ctx.use("aspl-ssh")`.

```js
const path = require("node:path");

module.exports = (ctx) => {
  const ssh = ctx.use("aspl-ssh");

  ctx.handle("robot:download-log", async () => {
    const { host, session } = await ssh.probe(
      ["172.22.11.2", "10.12.34.2", "roborio-1234-frc.local"],
      { username: "lvuser", password: "" }
    );
    try {
      const result = await session.exec("hostname");
      const file = path.join(ctx.app.getPath("downloads"), "match.wpilog");
      await session.downloadFile("/home/lvuser/logs/match.wpilog", file);
      return { host, hostname: result.stdout.trim(), file };
    } finally {
      session.close();
    }
  });
};
```

## Connection API

- `connect({ host, port = 22, username, password?, privateKey?, passphrase?, readyTimeout = 10000, keepaliveInterval = 10000, signal? })` resolves to a session after authentication. Pass `password: ""` for an empty password, including keyboard-interactive password prompts. Pass the private key contents as a string or Buffer, with `passphrase` for an encrypted key.
- `probe(hosts, options)` tries host strings concurrently with the same connection options and a default ready timeout of 2,500 ms. It resolves to the first authenticated `{ host, session }` and cancels the other attempts. If all fail, the `AggregateError` includes each host's error.
- Timeouts and keepalive intervals are in milliseconds. Pass `keepaliveInterval: 0` to disable keepalives. Connections accept the server's presented host key by default.

## Session API

| Method | Result |
| --- | --- |
| `exec(command, { onStdout?, onStderr?, signal? }?)` | Resolves to `{ stdout, stderr, code, signal }`. The callbacks receive UTF-8 string chunks. A nonzero exit status is returned as `code`. An unavailable exit code or signal is `null`. Aborting closes the command channel. |
| `listDir(remotePath)` | Resolves to entries with `name`, `path`, `size`, `mtime`, `isDirectory`, and `isFile`. |
| `stat(remotePath)` | Resolves to `{ path, size, mtime, isDirectory, isFile }`. |
| `downloadFile(remotePath, localPath, { onProgress?, signal? }?)` | Streams into an exclusively created `<localPath>.aspl-part`, then renames it over the destination on success. A failed or cancelled download removes its partial file. The destination's parent directory must exist. |
| `uploadFile(localPath, remotePath, { onProgress?, signal? }?)` | Streams a local file to the remote path, replacing its contents. A failed or cancelled upload can leave a partial file there. |
| `removeFile(remotePath)` | Deletes the remote file. |
| `isConnected()` | Returns a boolean. |
| `close()` | Starts disconnecting the session and its SFTP channel. Repeated calls are safe. |

SFTP methods share one lazily opened channel per session. File sizes and transfer progress are in bytes, and `mtime` is in Unix seconds. Progress callbacks receive `{ transferred, total }`, starting at zero. Electron's `before-quit` event closes active sessions and cancels pending connections. The initializer also returns a disposal function for hosts that support explicit disposal.

## Development

From this directory, install dev dependencies with `npm ci --ignore-scripts`. Run `npm run build` to regenerate the bundle and third-party notices. Run `npm test` to build and test an isolated copy of the bundle against a loopback SSH server.
