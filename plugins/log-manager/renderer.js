const workspace = window.aspl.use("aspl-workspace");
const viewId = "log-manager";
const tabs = { local: "Local", remote: "Remote", activity: "Activity" };
const invoke = (name, ...args) => window.aspl.invoke(viewId + ":" + name, ...args);
const listen = (name, handler) => window.aspl.on(viewId + ":" + name, handler);

let config;
let status;
let ui;
let statusPill;
let visible = false;
let tab = "local";
let busy = false;
let syncing = false;
let changingProfile = false;
let activity = [];
let configRequest = 0;
let appliedRevision = -1;
const lists = { local: [], remote: [] };
const listErrors = {};
const listRequests = { local: 0, remote: 0 };
const search = { local: "", remote: "" };
const sort = { local: { field: "mtime", direction: -1 }, remote: { field: "mtime", direction: -1 } };
let confirming;
let confirmationTimer;

function element(tag, className = "", text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, callback, className = "") {
  const node = element("button", className, label);
  node.type = "button";
  node.addEventListener("click", callback);
  return node;
}

function activeProfile() {
  return config?.profiles.find(({ id }) => id === config.activeProfileId);
}

function revision() {
  return status?.revision;
}

function connectionLabel() {
  if (status?.connected) return status.storage ? status.storage.percent + "%" : "Online";
  if (status && !status.configured) return "Set up";
  return "Offline";
}

function connectionTitle() {
  if (status?.connected) return "Connected to " + status.host;
  return status?.error || (status?.configured === false ? "Configure this SSH profile" : "Robot offline");
}

function updateConnection() {
  const connected = Boolean(status?.connected);
  const label = connectionLabel();
  const title = connectionTitle();
  const profileName = status?.profileName || activeProfile()?.name || "roboRIO";
  if (statusPill) {
    statusPill.dot.dataset.online = connected;
    statusPill.label.textContent = profileName + " " + label;
    statusPill.button.title = title;
  }
  workspace.setBadge(viewId, status?.available ? String(status.available) : null);

  if (!ui) return;
  ui.dot.dataset.online = connected;
  ui.connectionText.textContent = label;
  ui.connection.title = title;
  const storage = status?.storage;
  ui.storageBar.hidden = !storage;
  ui.storageText.textContent = storage ? formatSize(storage.used) + " of " + formatSize(storage.total) : "Storage unavailable";
  if (storage) {
    ui.storageBar.value = Math.min(100, storage.percent);
    ui.storageBar.dataset.level = storage.percent >= 90 ? "error" : storage.percent >= 80 ? "warn" : "normal";
  }
  updateControls();
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return bytes.toLocaleString(undefined, { maximumFractionDigits: unit === 0 ? 0 : 1 }) + " " + units[unit];
}

function message(error) {
  return String(error?.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}

function record(text, level = "info", notify = false) {
  activity.unshift({ text, level, time: new Date() });
  if (activity.length > 100) activity.pop();
  if (ui && tab === "activity") renderContent();
  if (notify) workspace.notify(text, level);
}

function clearConfirmation() {
  confirming = null;
  clearTimeout(confirmationTimer);
}

function resetLists() {
  clearConfirmation();
  for (const name of ["local", "remote"]) {
    lists[name] = [];
    listRequests[name]++;
    delete listErrors[name];
  }
  if (ui) renderContent();
}

async function refreshConfig() {
  const request = ++configRequest;
  const initialRevision = revision();
  try {
    const next = await invoke("get-config");
    if (request !== configRequest || revision() !== initialRevision) return;
    config = next;
    appliedRevision = initialRevision ?? -1;
    updateProfileSelector();
    updateConnection();
    if (visible) await refreshShown();
  } catch (error) {
    if (request === configRequest) record(message(error), "error", true);
  }
}

function receiveStatus(next) {
  if (status && next.revision < status.revision) return;
  const previous = status;
  status = next;
  if (previous?.revision !== next.revision) {
    resetLists();
    void refreshConfig();
  } else if (visible && tab === "remote" &&
      (previous.connected !== next.connected || previous.remoteVersion !== next.remoteVersion)) {
    if (next.connected) {
      void refreshList("remote");
    } else {
      listRequests.remote++;
      lists.remote = [];
      listErrors.remote = "Robot offline";
      renderContent();
    }
  }
  updateConnection();
}

async function refreshList(name, reportErrors = false) {
  const expected = revision();
  if (!activeProfile() || appliedRevision !== expected) return;
  const request = ++listRequests[name];
  try {
    const files = await invoke("list-" + name, expected);
    if (expected !== revision() || request !== listRequests[name]) return;
    lists[name] = files;
    delete listErrors[name];
  } catch (error) {
    if (expected !== revision() || request !== listRequests[name]) return;
    listErrors[name] = message(error);
    if (reportErrors) record(listErrors[name], "error", true);
  }
  if (ui && tab === name) renderContent();
}

function refreshShown() {
  if (tab === "local") return refreshList("local");
  if (tab === "remote" && status?.connected) return refreshList("remote");
}

function updateProfileSelector() {
  if (!ui || !config) return;
  ui.profiles.replaceChildren(...config.profiles.map((profile) => {
    const choice = element("option", "", profile.name);
    choice.value = profile.id;
    return choice;
  }));
  ui.profiles.value = config.activeProfileId;
  renderContent();
}

function ready() {
  return Boolean(activeProfile() && appliedRevision === revision());
}

function updateControls() {
  if (!ui) return;
  const locked = busy || syncing || changingProfile;
  ui.profiles.disabled = locked || !ready();
  ui.settings.disabled = locked || !ready();
  ui.sync.disabled = locked || !ready() || status?.configured === false;
  ui.sync.textContent = syncing ? "Syncing…" : "Sync Logs";
  ui.cancel.hidden = !syncing;
  ui.transfer.hidden = !syncing;
  ui.refresh.disabled = !ready() || (tab === "remote" && !status?.configured) || locked;
}

async function changeProfile(id) {
  changingProfile = true;
  clearConfirmation();
  updateControls();
  renderContent();
  try {
    await invoke("set-active-profile", id, revision());
    receiveStatus(await invoke("get-status"));
    await refreshConfig();
  } catch (error) {
    updateProfileSelector();
    record(message(error), "error", true);
  } finally {
    changingProfile = false;
    updateControls();
    renderContent();
  }
}

function receiveProgress(progress) {
  if (!ui || !syncing || progress.revision !== revision()) return;
  if (progress.stage === "connecting") {
    ui.transferText.textContent = "Connecting…";
    ui.transferBar.removeAttribute("value");
    return;
  }
  ui.transferText.textContent = progress.index + "/" + progress.files + " · " + progress.name;
  ui.transferText.title = progress.name;
  if (progress.total > 0) ui.transferBar.value = Math.min(100, (progress.transferred / progress.total) * 100);
  else ui.transferBar.removeAttribute("value");
  ui.transferBar.title = formatSize(progress.transferred) + " of " + formatSize(progress.total);
}

async function runSync(selectedFiles = null) {
  if (!ready() || busy || syncing || changingProfile) return;
  clearConfirmation();
  syncing = true;
  const name = activeProfile().name;
  ui.cancel.disabled = false;
  ui.cancel.textContent = "Cancel";
  receiveProgress({ stage: "connecting", revision: revision() });
  updateControls();
  renderContent();
  record(selectedFiles ? "Pulling " + selectedFiles[0] : "Sync started for " + name);
  try {
    const result = await invoke("sync", { selectedFiles, expectedRevision: revision() });
    const copied = result.count + (result.count === 1 ? " log pulled" : " logs pulled");
    if (result.cancelled) {
      record("Sync cancelled · " + copied, "info", true);
    } else if (result.retained) {
      record(copied + " · " + result.retained + " changed on the robot and were kept", "warn", true);
    } else {
      record(result.skipped ? copied + " · " + result.skipped + " already local" : copied, "success", true);
    }
  } catch (error) {
    record(message(error), "error", true);
  } finally {
    syncing = false;
    updateControls();
    renderContent();
    await Promise.all([refreshList("local"), status?.connected && refreshList("remote")]);
  }
}

async function cancelSync() {
  ui.cancel.disabled = true;
  ui.cancel.textContent = "Cancelling…";
  try {
    await invoke("cancel-sync");
  } catch (error) {
    ui.cancel.disabled = false;
    ui.cancel.textContent = "Cancel";
    record(message(error), "error", true);
  }
}

async function fileAction(action, filename, name) {
  if (!ready() || busy || syncing || changingProfile) return;
  clearConfirmation();
  busy = true;
  updateControls();
  renderContent();
  try {
    const current = revision();
    if (action === "open" || action === "merge") {
      await invoke("open-in-ascope", filename, action === "merge", current);
      workspace.switchView("advantagescope");
    } else if (action === "reveal") {
      await invoke("reveal", filename, current);
    } else {
      await invoke("delete-" + name, filename, current);
      record("Deleted " + filename + " from " + (name === "local" ? "this computer" : activeProfile().name));
      await refreshList(name);
    }
  } catch (error) {
    record(message(error), "error", true);
  } finally {
    busy = false;
    updateControls();
    renderContent();
  }
}

function sortRows(files, name) {
  const { field, direction } = sort[name];
  return files.sort((a, b) => direction * (field === "name"
    ? a.name.localeCompare(b.name, undefined, { numeric: true })
    : a[field] - b[field]) || a.name.localeCompare(b.name));
}

function rowActions(file, name) {
  const cell = element("td");
  const actions = element("div", "lm-row-actions");
  if (name === "local") {
    actions.append(
      button("Open", () => fileAction("open", file.name, name), "lm-emphasis"),
      button("Merge", () => fileAction("merge", file.name, name)),
      button("Reveal", () => fileAction("reveal", file.name, name))
    );
  } else {
    actions.append(button("Pull", () => runSync([file.name]), "lm-emphasis"));
  }
  const key = name + ":" + file.name;
  const deleting = confirming === key;
  const remove = button(deleting ? "Confirm Delete" : "Delete", () => {
    if (confirming === key) {
      void fileAction("delete", file.name, name);
    } else {
      clearConfirmation();
      confirming = key;
      confirmationTimer = setTimeout(() => {
        clearConfirmation();
        renderContent();
      }, 5000);
      renderContent();
      ui.content.querySelector(".lm-confirm-delete")?.focus();
    }
  }, deleting ? "lm-confirm-delete" : "lm-delete");
  remove.setAttribute("aria-label", (deleting ? "Confirm delete " : "Delete ") + file.name);
  actions.append(remove);
  for (const action of actions.children) action.disabled = !ready() || busy || syncing || changingProfile ||
    (name === "remote" && !status?.connected);
  cell.append(actions);
  return cell;
}

function renderFiles(name) {
  const table = element("table", "lm-table");
  const head = element("thead");
  const header = element("tr");
  for (const [field, label] of [["name", "Name"], ["size", "Size"], ["mtime", "Modified"]]) {
    const th = element("th", "lm-col-" + field);
    th.scope = "col";
    const current = sort[name];
    const selected = current.field === field;
    th.setAttribute("aria-sort", selected ? (current.direction === 1 ? "ascending" : "descending") : "none");
    const indicator = selected ? (current.direction === 1 ? " ↑" : " ↓") : "";
    th.append(button(label + indicator, () => {
      clearConfirmation();
      sort[name] = { field, direction: selected ? -current.direction : field === "name" ? 1 : -1 };
      renderContent();
      ui.content.querySelector(".lm-col-" + field + " button")?.focus();
    }));
    header.append(th);
  }
  const actions = element("th", "lm-col-actions");
  actions.scope = "col";
  actions.setAttribute("aria-label", "Actions");
  header.append(actions);
  head.append(header);
  table.append(head);

  const body = element("tbody");
  const query = search[name].toLowerCase();
  const files = sortRows(lists[name].filter((file) => file.name.toLowerCase().includes(query)), name);
  if (!files.length) {
    const empty = element("td", "lm-empty");
    empty.colSpan = 4;
    const profile = activeProfile();
    if (!ready()) empty.textContent = "Loading log profile…";
    else if (name === "remote" && !status?.configured) empty.textContent = "Configure this SSH profile in Settings.";
    else if (name === "remote" && !status?.connected) empty.textContent = "Robot offline. Connect to refresh remote logs.";
    else if (listErrors[name]) empty.textContent = listErrors[name];
    else if (query) empty.textContent = "No matching logs.";
    else if (name === "local" && profile.type === "roborio" && !profile.teamNumber &&
        !profile.hostOverride && !status?.connected) {
      empty.append(element("div", "", "Enter your FRC team number to find your roboRIO."),
        button("Set Team Number", ui.openSettings, "lm-setup"));
    } else empty.textContent = name === "local" ? "No local logs. Sync logs from your robot to get started." : "No logs in the remote folder.";
    const row = element("tr");
    row.append(empty);
    body.append(row);
  }
  for (const file of files) {
    const row = element("tr");
    const title = element("td", "lm-file");
    const filename = element("span", "", file.name);
    filename.title = file.name;
    title.append(filename);
    const modified = new Date(file.mtime);
    row.append(title, element("td", "lm-size", formatSize(file.size)),
      element("td", "lm-date", Number.isNaN(modified.getTime()) ? "—" : modified.toLocaleString()), rowActions(file, name));
    body.append(row);
  }
  table.append(body);
  ui.content.replaceChildren(table);
  ui.footerCount.textContent = files.length + (files.length === 1 ? " log" : " logs");
}

function renderContent() {
  if (!ui) return;
  ui.toolbar.hidden = tab === "activity";
  ui.footer.hidden = tab === "activity";
  if (tab === "activity") {
    if (!activity.length) {
      ui.content.replaceChildren(element("p", "lm-empty", "Sync and file operations will appear here."));
      return;
    }
    const entries = element("ol", "lm-activity");
    for (const { text, level, time } of activity) {
      const row = element("li");
      row.dataset.level = level;
      const when = element("time", "", time.toLocaleTimeString());
      when.dateTime = time.toISOString();
      row.append(when, element("span", "", text));
      entries.append(row);
    }
    ui.content.replaceChildren(entries);
    return;
  }
  const profile = activeProfile();
  const location = (tab === "local" ? profile?.savePath : profile?.robotPath) || "";
  ui.footerPath.textContent = location;
  ui.footerPath.title = location;
  renderFiles(tab);
}

function switchTab(name) {
  tab = name;
  clearConfirmation();
  for (const [id, item] of Object.entries(ui.tabs)) item.setAttribute("aria-pressed", String(id === tab));
  ui.search.value = search[name] || "";
  ui.search.placeholder = name === "remote" ? "Filter remote logs" : "Filter local logs";
  ui.search.setAttribute("aria-label", ui.search.placeholder);
  ui.content.scrollTop = 0;
  updateControls();
  renderContent();
  void refreshShown();
}

function settingsDialog() {
  const dialog = element("dialog", "lm-settings");
  dialog.setAttribute("aria-labelledby", "lm-settings-title");
  const form = element("form");
  const header = element("div", "lm-settings-header");
  const title = element("h2", "", "Log Settings");
  title.id = "lm-settings-title";
  const mode = element("select");
  mode.setAttribute("aria-label", "Profile to configure");
  header.append(title, mode);
  const fields = element("div", "lm-settings-fields");
  const error = element("p", "lm-settings-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const footer = element("div", "lm-settings-footer");
  const cancel = button("Cancel", () => dialog.close());
  const submit = element("button", "lm-primary", "Save");
  submit.type = "submit";
  footer.append(cancel, submit);
  form.append(header, fields, error, footer);
  dialog.append(form);

  let draft;
  let expected;
  let editing = false;

  function showError(err) {
    error.textContent = message(err);
    error.hidden = false;
  }

  function addField(label, key, options = {}) {
    const wrapper = element("div", "lm-field");
    const title = element("label", "", label);
    const input = element("input");
    input.id = "lm-settings-" + key;
    title.htmlFor = input.id;
    input.type = options.type || "text";
    input.value = draft[key] ?? "";
    input.required = Boolean(options.required);
    if (options.placeholder) input.placeholder = options.placeholder;
    if (options.inputMode) input.inputMode = options.inputMode;
    input.addEventListener("input", () => { draft[key] = input.value; });
    if (options.picker) {
      const row = element("div", "lm-field-row");
      const browse = button("Browse…", async (event) => {
        event.preventDefault();
        try {
          const current = draft;
          const selected = await invoke(options.picker);
          if (selected && draft === current && dialog.open) {
            input.value = selected;
            draft[key] = selected;
          }
        } catch (err) {
          showError(err);
        }
      });
      row.append(input, browse);
      wrapper.append(title, row);
    } else {
      wrapper.append(title, input);
    }
    fields.append(wrapper);
    return input;
  }

  function drawFields() {
    error.hidden = true;
    fields.replaceChildren();
    if (draft.type === "roborio") {
      addField("Team Number", "teamNumber", { placeholder: "e.g. 619", inputMode: "numeric" });
    } else {
      addField("Profile Name", "name", { required: true, placeholder: "e.g. Terra Orange Pi" });
      const address = element("div", "lm-address");
      const host = addField("Host", "host", { required: true, placeholder: "Hostname or IP address" });
      const port = addField("Port", "port", { type: "number", required: true });
      port.min = 1;
      port.max = 65535;
      address.append(host.parentElement, port.parentElement);
      fields.append(address);
      addField("Username", "username", { required: true });
      const auth = element("label", "lm-field");
      const select = element("select");
      for (const [value, label] of [["password", "Password"], ["key", "Private Key"]]) {
        const choice = element("option", "", label);
        choice.value = value;
        select.append(choice);
      }
      select.value = draft.authMode;
      select.addEventListener("change", () => {
        draft.authMode = select.value;
        drawFields();
        fields.querySelector("select")?.focus();
      });
      auth.append(element("span", "", "Authentication"), select);
      fields.append(auth);
      if (draft.authMode === "key") {
        addField("Private Key File", "privateKeyPath", { required: true, picker: "pick-key-file" });
        addField("Key Passphrase", "passphrase", { type: "password", placeholder: "Optional" });
      } else {
        addField("Password", "password", { type: "password", placeholder: "Leave blank for an empty password" });
      }
    }
    addField("Remote Path", "robotPath", { required: true });
    addField("Save Location", "savePath", { required: true, picker: "pick-folder" });
    if (draft.type === "custom") {
      addField("File Extensions", "extensionText", { required: true, placeholder: ".wpilog, .mcap, .rlog or *" });
      const label = element("label", "lm-checkbox");
      const checkbox = element("input");
      checkbox.type = "checkbox";
      checkbox.checked = draft.deleteAfterSync;
      checkbox.addEventListener("change", () => { draft.deleteAfterSync = checkbox.checked; });
      label.append(checkbox, element("span", "", "Delete remote logs after successful sync"));
      fields.append(label);
    }
  }

  function startDraft() {
    const profile = activeProfile();
    editing = mode.value === "active";
    if (editing) {
      draft = { ...profile, extensionText: profile.extensions.join(", ") };
    } else {
      const type = mode.value;
      const isRio = type === "roborio";
      const number = config.profiles.filter((entry) => entry.type === "roborio").length + 1;
      draft = {
        id: window.crypto.randomUUID(),
        type,
        name: isRio ? (number === 1 ? "roboRIO" : "roboRIO " + number) : "",
        teamNumber: "",
        host: "",
        port: 22,
        username: "",
        authMode: "password",
        robotPath: isRio ? "/home/lvuser/akitlogs" : "/home/robot/logs",
        savePath: profile.savePath,
        extensionText: ".wpilog, .mcap, .rlog",
        deleteAfterSync: false
      };
    }
    drawFields();
  }

  mode.addEventListener("change", startDraft);
  dialog.addEventListener("cancel", (event) => {
    if (submit.disabled) event.preventDefault();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const profile = { ...draft };
    if (profile.type === "custom") profile.extensions = draft.extensionText.split(/[\s,]+/).filter(Boolean);
    delete profile.extensionText;
    const profiles = editing ? config.profiles.map((entry) => entry.id === profile.id ? profile : entry)
      : [...config.profiles, profile];
    for (const input of form.elements) input.disabled = true;
    try {
      await invoke("save-config", { activeProfileId: profile.id, profiles }, expected);
      dialog.close();
      receiveStatus(await invoke("get-status"));
      await refreshConfig();
    } catch (err) {
      if (dialog.open) showError(err);
      else record(message(err), "error", true);
    } finally {
      for (const input of form.elements) input.disabled = false;
    }
  });

  return {
    dialog,
    open() {
      if (!ready()) return;
      expected = revision();
      mode.replaceChildren(...[["active", activeProfile().name], ["roborio", "New roboRIO Profile"],
        ["custom", "New Custom SSH Host"]].map(([value, label]) => {
        const choice = element("option", "", label);
        choice.value = value;
        return choice;
      }));
      startDraft();
      dialog.showModal();
    }
  };
}

function render(container) {
  const root = element("section", "lm-root");
  root.setAttribute("aria-label", "Log Manager");
  const header = element("div", "lm-header");
  const target = element("div", "lm-target");
  const profiles = element("select");
  profiles.setAttribute("aria-label", "Log profile");
  profiles.addEventListener("change", () => void changeProfile(profiles.value));
  const connection = element("span", "lm-connection");
  const dot = element("span", "lm-dot");
  const connectionText = element("span");
  connection.append(dot, connectionText);
  target.append(profiles, connection);

  const storage = element("div", "lm-storage");
  const storageText = element("span", "lm-storage-text");
  const storageBar = element("progress");
  storageBar.max = 100;
  storageBar.setAttribute("aria-label", "Remote filesystem used");
  storage.append(storageText, storageBar);

  const nav = element("div", "lm-tabs");
  nav.setAttribute("role", "group");
  nav.setAttribute("aria-label", "Log views");
  const tabButtons = Object.fromEntries(Object.entries(tabs).map(([id, label]) => {
    const item = button(label, () => switchTab(id));
    nav.append(item);
    return [id, item];
  }));

  const settings = settingsDialog();
  const settingsButton = button("Settings", settings.open);
  const controls = element("div", "lm-controls");
  const transfer = element("div", "lm-transfer");
  const transferText = element("span");
  transferText.setAttribute("role", "status");
  const transferBar = element("progress");
  transferBar.max = 100;
  transferBar.setAttribute("aria-label", "Current file download progress");
  transfer.append(transferText, transferBar);
  const sync = button("Sync Logs", () => runSync(), "lm-primary");
  const cancel = button("Cancel", cancelSync);
  controls.append(transfer, sync, cancel, settingsButton);
  header.append(target, storage, nav, controls);

  const toolbar = element("div", "lm-toolbar");
  const filter = element("input");
  filter.type = "search";
  filter.addEventListener("input", () => {
    clearConfirmation();
    search[tab] = filter.value;
    renderContent();
  });
  const refresh = button("Refresh", () => refreshList(tab, true));
  toolbar.append(filter, refresh);

  const content = element("div", "lm-scroll");
  const footer = element("div", "lm-footer");
  const footerPath = element("span");
  const footerCount = element("span");
  footer.append(footerPath, footerCount);

  root.append(header, toolbar, content, footer, settings.dialog);
  container.append(root);
  ui = {
    profiles, connection, dot, connectionText, storageBar, storageText, tabs: tabButtons,
    settings: settingsButton, settingsDialog: settings.dialog, openSettings: settings.open, transfer, transferText, transferBar,
    sync, cancel, toolbar, search: filter, refresh, content, footer, footerPath, footerCount
  };
  updateProfileSelector();
  updateConnection();
  switchTab(tab);
  return () => {
    clearConfirmation();
    ui = undefined;
  };
}

const unregisterView = workspace.registerView({
  id: viewId,
  title: "Logs",
  icon: "⇵",
  render,
  onShow() {
    visible = true;
    void refreshShown();
  },
  onHide() {
    visible = false;
    clearConfirmation();
    if (ui?.settingsDialog.open) ui.settingsDialog.close();
    renderContent();
  }
});

const unregisterStatus = workspace.registerStatusItem({
  id: viewId + ":connection",
  render(container) {
    const pill = button("", () => workspace.switchView(viewId), "lm-pill");
    const dot = element("span", "lm-dot");
    const label = element("span", "lm-pill-label");
    pill.append(dot, label);
    container.append(pill);
    statusPill = { button: pill, dot, label };
    updateConnection();
    return () => { statusPill = undefined; };
  }
});

const unsubscribeStatus = listen("status", receiveStatus);
const unsubscribeProgress = listen("progress", receiveProgress);
void invoke("get-status").then((initial) => {
  if (!status) receiveStatus(initial);
}).catch((error) => record(message(error), "error", true));

window.addEventListener("pagehide", () => {
  unsubscribeProgress();
  unsubscribeStatus();
  unregisterStatus();
  unregisterView();
}, { once: true });
