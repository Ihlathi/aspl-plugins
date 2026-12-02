# Log Manager

Log Manager pulls logs from FRC roboRIOs, Linux robots, and coprocessors over SSH and SFTP. It adds a **Logs** view and a live connection and disk-usage indicator to the AdvantageScope hub.

## Install

Install `aspl-workspace`, `aspl-ssh`, and `log-manager` in `~/.aspl/plugins/` and restart AdvantageScope. Log Manager has no npm dependencies.

## Add a robot

Open **Logs** and choose **Custom SSH Host** or **FRC roboRIO**. You can add more targets from **+ New Profile…** in the header dropdown or from Settings.

- **FRC roboRIO** uses `lvuser` with an empty password. Enter your FRC team number to probe USB (`172.22.11.2`), the team IP (`10.TE.AM.2`), and `roborio-<team>-frc.local`. A USB connection works without a team number. Enter a host override to use a specific address.
- **Custom SSH Host** supports password or private-key authentication. Use **Browse** to select a private key. The default filters include `.wpilog`, `.mcap`, and `.rlog`.

Both profile types have editable connection details, remote paths, save locations, and file extensions. Use comma-separated extensions or `*` for all regular files. **Test Connection** checks the draft SSH settings and reports the host and connection time. The default local folder is `Documents/log-manager/<profile name>`. Renaming a profile updates its default path. Use **Browse** or enter another path to keep a custom location across renames. Existing downloads stay in the folder where they were saved.

## Sync and open logs

- **Sync Logs** copies new or changed files. **Remote → Pull** downloads an individual file. A **Local** marker on a remote row means the local folder has a file with the same name and size.
- Enable **Auto-download logs when connected** to pull missing files once per SSH connection. It skips matching names and sizes, even if their modification times differ. Each reconnect checks again.
- Enable **Delete remote logs after successful sync** on either profile type to remove newly downloaded files from the robot. Files that change during the transfer stay on the robot. **Cancel** stops a transfer and keeps completed files.
- Double-click a local row or click **Open** to load it in AdvantageScope. On macOS, hold **Cmd** while opening or double-clicking to open in a new window. On Windows and Linux, hold **Ctrl**.
- Right-click a row or click **⋯** for actions such as **Open in New Window**, **Merge into Current**, **Reveal**, and **Delete**. File and profile deletions prompt for confirmation.

Configuration is stored in `~/.aspl/config/log-manager.json`. Keep this file private because it can contain passwords and passphrases. SSH uses the host-key behavior provided by `aspl-ssh`. On first run, a sibling `rio-log-manager/settings.json` with a configured IP can supply a legacy profile.

## Development

From the repository root, run `node --test test/log-manager.test.mjs` to test with mocked SSH sessions, native menus, and workspace APIs.
