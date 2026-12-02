const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function defaultSavePath(name) {
  const safe = String(name ?? "").trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/^[. ]+|[. ]+$/g, "");
  const folder = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(safe) ? "_" + safe : safe;
  return path.join(os.homedir(), "Documents", "log-manager", folder || "Robot");
}

function normalizeProfile(profile) {
  if (!profile || typeof profile.id !== "string" || !profile.id.trim() ||
      !["roborio", "custom"].includes(profile.type)) {
    throw new Error("Each log profile needs an ID and a supported type.");
  }

  const isRio = profile.type === "roborio";
  const name = profile.name?.trim() || (isRio ? "roboRIO" : "Custom SSH Host");
  const defaultPath = defaultSavePath(name);
  const useDefaultSavePath = profile.useDefaultSavePath ?? (!profile.savePath || profile.savePath === defaultPath);
  const robotPath = profile.robotPath ?? (isRio ? "/home/lvuser/akitlogs" : "/home/robot/logs");
  const savePath = useDefaultSavePath === true ? defaultPath : profile.savePath;
  if (typeof robotPath !== "string" || !path.posix.isAbsolute(robotPath) || robotPath.includes("\0")) {
    throw new Error("Enter an absolute remote path, such as /home/robot/logs.");
  }
  if (typeof savePath !== "string" || !path.isAbsolute(savePath) || savePath.includes("\0")) {
    throw new Error("Enter an absolute save location or choose a folder.");
  }

  const extensions = profile.extensions ?? (isRio ? [".wpilog"] : [".wpilog", ".mcap", ".rlog"]);
  if (!Array.isArray(extensions) || !extensions.length ||
      extensions.some((ext) => typeof ext !== "string" || !/^(\*|\.[\w-]+(?:\.[\w-]+)*)$/.test(ext))) {
    throw new Error("Enter file extensions such as .wpilog, .mcap, or * for all files.");
  }

  const base = {
    id: profile.id,
    type: profile.type,
    name,
    robotPath: path.posix.resolve(robotPath),
    savePath: path.resolve(savePath),
    useDefaultSavePath: useDefaultSavePath === true,
    extensions: [...new Set(extensions.map((ext) => ext.toLowerCase()))],
    deleteAfterSync: profile.deleteAfterSync === true,
    autoDownload: profile.autoDownload === true
  };

  if (isRio) {
    const teamNumber = String(profile.teamNumber ?? "").trim();
    if (teamNumber && (!/^\d{1,5}$/.test(teamNumber) || Number(teamNumber) < 1 || Number(teamNumber) > 25599)) {
      throw new Error("Enter a valid FRC team number.");
    }
    return {
      ...base,
      teamNumber: teamNumber ? String(Number(teamNumber)) : "",
      hostOverride: profile.hostOverride?.trim() ?? ""
    };
  }

  const port = profile.port === undefined ? 22 : Number(profile.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Enter a valid SSH port.");
  const authMode = profile.authMode ?? "password";
  if (authMode !== "password" && authMode !== "key") throw new Error("Choose an SSH authentication method.");
  const privateKeyPath = profile.privateKeyPath?.trim() ?? "";
  if (privateKeyPath && !path.isAbsolute(privateKeyPath)) throw new Error("Choose an absolute private key path.");
  return {
    ...base,
    host: profile.host?.trim() ?? "",
    port,
    username: profile.username?.trim() ?? "",
    authMode,
    password: typeof profile.password === "string" ? profile.password : "",
    privateKeyPath,
    passphrase: typeof profile.passphrase === "string" ? profile.passphrase : ""
  };
}

function normalizeConfig(next) {
  if (!Array.isArray(next?.profiles)) throw new Error("Log profiles must be a list.");
  const profiles = next.profiles.map(normalizeProfile);
  if (new Set(profiles.map(({ id }) => id)).size !== profiles.length) throw new Error("Log profile IDs must be unique.");
  const activeProfileId = profiles.length ? next.activeProfileId : null;
  if (profiles.length && !profiles.some(({ id }) => id === activeProfileId)) throw new Error("Choose an existing log profile.");
  return { activeProfileId, profiles };
}

function writeConfig(file, config) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const pending = file + "." + randomUUID();
  try {
    fs.writeFileSync(pending, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(pending, file);
  } finally {
    fs.rmSync(pending, { force: true });
  }
}

function readConfig(file, pluginDir, log) {
  let fallback = { activeProfileId: null, profiles: [] };
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (error) {
    if (error.code !== "ENOENT") {
      log("Could not read Log Manager settings: " + error.message);
      return fallback;
    }
  }

  if (pluginDir) {
    try {
      const legacyPath = path.resolve(pluginDir, "..", "rio-log-manager", "settings.json");
      const legacy = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
      if (typeof legacy.rio_ip === "string" && legacy.rio_ip.trim()) {
        fallback = normalizeConfig({
          activeProfileId: "roborio",
          profiles: [{
            id: "roborio", type: "roborio", hostOverride: legacy.rio_ip,
            robotPath: legacy.robot_path, savePath: legacy.save_path
          }]
        });
      }
    } catch (error) {
      if (error.code !== "ENOENT") log("Could not import legacy Log Manager settings: " + error.message);
    }
  }
  try {
    writeConfig(file, fallback);
  } catch (error) {
    log("Could not create Log Manager settings: " + error.message);
  }
  return fallback;
}

function rioHosts({ teamNumber, hostOverride }) {
  if (hostOverride) return [hostOverride];
  const hosts = ["172.22.11.2"];
  if (teamNumber) {
    const team = Number(teamNumber);
    hosts.push(`10.${Math.floor(team / 100)}.${team % 100}.2`, `roborio-${team}-frc.local`);
  }
  return hosts;
}

module.exports = { defaultSavePath, normalizeProfile, normalizeConfig, readConfig, writeConfig, rioHosts };
