# Log Manager

Log Manager pulls logs from a roboRIO or Linux robot over SSH and SFTP. It adds a **Logs** view and a connection and disk-usage indicator to the AdvantageScope hub.

## Install

Install `aspl-workspace`, `aspl-ssh`, and `log-manager` into your ASPL plugins directory (`~/.aspl/plugins/`). Restart AdvantageScope. Log Manager has no npm dependencies.

## roboRIO

1. Open **Logs → Settings** and enter your FRC team number. The default remote folder is `/home/lvuser/akitlogs`, and logs are saved to `Documents/AdvantageScope Logs`.
2. Log Manager probes USB (`172.22.11.2`), the team IP (`10.TE.AM.2`), and `roborio-<team>-frc.local`. A USB connection can work without a team number. The default SSH login is `lvuser` with an empty password.
3. Click **Sync Logs** to copy new or changed `.wpilog` files, or **Pull** for one file on the **Remote** tab. In **Local**, click **Open** or **Merge** to load the log in AdvantageScope.

## Linux robot or coprocessor

In **Settings**, choose **New Custom SSH Host**. Name the profile, enter the host and SSH user, and choose password or private-key authentication. Password authentication supports an empty password. **Browse** can select a private key and a local save folder. Set the remote folder and use the default filters (`.wpilog`, `.mcap`, `.rlog`), enter comma-separated extensions, or enter `*` to include all regular files. AdvantageScope handles opening and merging the log formats supported by the installed version.

Use the profile selector in the Logs header to switch robots. Give robots separate save folders if they can generate different logs with the same filename. Sync updates a changed log with the same name in the selected save folder.

## Sync and settings

- The workspace badge counts remote logs that are new or changed relative to the local folder. The bottom pill opens **Logs** and shows the active target's connection and disk use.
- **Cancel** stops the current download. Files already copied remain available in **Local**. The **Activity** tab shows recent results and errors.
- Remote deletion is off by default. Custom profiles can enable **Delete remote logs after successful sync**. Log Manager retains robot files that change during the download. To manually delete a file, click **Delete**, then **Confirm Delete** on that row.
- Profiles are stored in `~/.aspl/config/log-manager.json`. Passwords and private-key passphrases are stored in this local file. Keep it private. Log Manager uses the SSH dependency's default host-key behavior.
- To specify a roboRIO address manually, set its `hostOverride` in the config with AdvantageScope closed. The same file can set a roboRIO profile's extensions or `deleteAfterSync` when needed.
- On first run, a sibling `rio-log-manager/settings.json` is imported if present. Its IP becomes the host override, and its remote and local paths carry over.

## Development

From the repository root, run `node --test test/log-manager.test.mjs` to test with mocked SSH sessions and workspace APIs.
