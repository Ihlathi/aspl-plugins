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
const profileTypes = { custom: "Custom SSH Host", roborio: "FRC roboRIO" };
const mac = /^Mac/.test(window.navigator?.platform ?? "");
const openInNewWindow = (event) => mac ? event.metaKey : event.ctrlKey;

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
  if (!status?.profileId) return "No Robot";
  if (status.connected) return status.storage ? status.storage.percent + "%" : "Online";
  if (status && !status.configured) return "Set up";
  return "Offline";
}

function connectionTitle() {
  if (!status?.profileId) return "Add a robot profile";
  if (status.connected) return "Connected to " + status.host;
  return status?.error || (status?.configured === false ? "Configure this SSH profile" : "Robot offline");
}

function updateConnection() {
  const connected = Boolean(status?.connected);
  const label = connectionLabel();
  const title = connectionTitle();
  const profileName = status?.profileName || activeProfile()?.name;
  if (statusPill) {
    statusPill.dot.hidden = !profileName;
    statusPill.dot.dataset.online = connected;
    statusPill.label.textContent = profileName ? profileName + " " + label : "Logs · No Robot";
    statusPill.button.title = title;
  }
  workspace.setBadge(viewId, status?.available ? String(status.available) : null);

  if (!ui) return;
  ui.dot.dataset.online = connected;
  ui.connectionText.textContent = label;
  ui.connection.title = title;
  ui.connection.hidden = !profileName;
  ui.storage.hidden = !profileName;
  ui.updateSettingsStatus();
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

function closeOverlays() {
  ui?.menu.close();
  if (ui?.confirmation.dialog.open) ui.confirmation.dialog.close();
}

function resetLists() {
  closeOverlays();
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
  if (next.autoSyncing && !previous?.autoSyncing && ui) {
    prepareCancel();
    receiveProgress({ stage: "connecting", automatic: true, revision: next.revision });
  }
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
  if (ui && previous?.autoSyncing !== next.autoSyncing) renderContent();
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
  const choices = config.profiles.map((profile) => {
    const choice = element("option", "", profile.name);
    choice.value = profile.id;
    return choice;
  });
  if (!config.profiles.length) {
    const empty = element("option", "", "Select Robot");
    empty.value = "";
    empty.disabled = true;
    choices.push(empty);
  }
  const add = element("option", "", "+ New Profile…");
  add.value = "__new_profile__";
  add.dataset.newProfile = "true";
  ui.profiles.replaceChildren(...choices, element("hr"), add);
  ui.profiles.value = config.activeProfileId ?? "";
  renderContent();
}

function configReady() {
  return Boolean(config && appliedRevision === revision());
}

function ready() {
  return configReady() && Boolean(activeProfile());
}

function locked() {
  return busy || syncing || status?.autoSyncing || changingProfile;
}

function updateControls() {
  if (!ui) return;
  const transferring = syncing || status?.autoSyncing;
  ui.profiles.disabled = locked() || !configReady();
  ui.settings.disabled = locked() || !configReady();
  ui.sync.disabled = locked() || !ready() || status?.configured === false;
  ui.sync.textContent = status?.autoSyncing ? "Auto-downloading…" : syncing ? "Syncing…" : "Sync Logs";
  ui.cancel.hidden = !transferring;
  ui.transfer.hidden = !transferring;
  ui.refresh.disabled = !ready() || (tab === "remote" && !status?.configured) || locked();
}

async function changeProfile(id) {
  changingProfile = true;
  closeOverlays();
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
  if (!ui || (!syncing && !progress.automatic) || progress.revision !== revision()) return;
  if (progress.stage === "connecting") {
    ui.transferText.textContent = progress.automatic ? "Checking for new logs…" : "Connecting…";
    ui.transferText.title = "";
    ui.transferBar.removeAttribute("value");
    ui.transferBar.title = "";
    return;
  }
  ui.transferText.textContent = progress.index + "/" + progress.files + " · " + progress.name;
  ui.transferText.title = progress.name;
  if (progress.total > 0) ui.transferBar.value = Math.min(100, (progress.transferred / progress.total) * 100);
  else ui.transferBar.removeAttribute("value");
  ui.transferBar.title = formatSize(progress.transferred) + " of " + formatSize(progress.total);
}

function prepareCancel() {
  ui.cancel.disabled = false;
  ui.cancel.textContent = "Cancel";
}

function recordSyncResult(result, automatic = false) {
  const copied = result.count + (result.count === 1 ? " log pulled" : " logs pulled");
  const prefix = automatic ? "Auto-download: " : "";
  if (result.cancelled) {
    record(prefix + "Cancelled · " + copied, "info", true);
  } else if (result.retained) {
    record(prefix + copied + " · " + result.retained + " changed on the robot and were kept", "warn", true);
  } else if (!automatic || result.count) {
    record(prefix + (result.skipped ? copied + " · " + result.skipped + " already local" : copied), "success", true);
  }
}

function refreshAfterSync() {
  return Promise.all([refreshList("local"), status?.connected && refreshList("remote")]);
}

async function runSync(selectedFiles = null) {
  if (!ready() || locked()) return;
  closeOverlays();
  syncing = true;
  const name = activeProfile().name;
  prepareCancel();
  receiveProgress({ stage: "connecting", revision: revision() });
  updateControls();
  renderContent();
  record(selectedFiles ? "Pulling " + selectedFiles[0] : "Sync started for " + name);
  try {
    recordSyncResult(await invoke("sync", { selectedFiles, expectedRevision: revision() }));
  } catch (error) {
    record(message(error), "error", true);
  } finally {
    syncing = false;
    updateControls();
    renderContent();
    await refreshAfterSync();
  }
}

function receiveAutoSync({ revision: current, result, error }) {
  if (current !== revision()) return;
  if (error) record("Auto-download: " + error, "error", true);
  else recordSyncResult(result, true);
  void refreshAfterSync();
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

async function fileAction(action, filename, name, current = revision()) {
  if (!ready() || locked() || current !== revision()) return;
  closeOverlays();
  busy = true;
  updateControls();
  renderContent();
  try {
    if (["open", "merge", "new-window"].includes(action)) {
      await invoke("open-in-ascope", { filename, merge: action === "merge", newWindow: action === "new-window" }, current);
      if (action !== "new-window") workspace.switchView("advantagescope");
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

function canUseRow(name) {
  return ready() && !locked() && (name === "local" || status?.connected);
}

function askToDelete(file, name) {
  const current = revision();
  const place = name === "local" ? "This file will be deleted from this computer."
    : "This file will be deleted from " + activeProfile().name + ".";
  ui.confirmation.open("Delete log?", file.name, place, () => fileAction("delete", file.name, name, current));
}

function rowMenu(file, name, anchor, position) {
  if (!canUseRow(name)) return;
  const action = (id) => () => fileAction(id, file.name, name);
  const entries = name === "local" ? [
    ["Open", action("open")],
    ["Open in New Window", action("new-window")],
    ["Merge into Current", action("merge")],
    [mac ? "Reveal in Finder" : /^Win/.test(window.navigator?.platform ?? "") ? "Reveal in Explorer" : "Reveal in File Manager", action("reveal")],
    null,
    ["Delete…", () => askToDelete(file, name), true]
  ] : [
    ["Pull", () => runSync([file.name])],
    null,
    ["Delete from Robot…", () => askToDelete(file, name), true]
  ];
  ui.menu.open(entries, anchor, position);
}

function rowActions(file, name) {
  const cell = element("td");
  const actions = element("div", "lm-row-actions");
  const open = name === "local"
    ? button("Open", (event) => fileAction(openInNewWindow(event) ? "new-window" : "open", file.name, name), "lm-emphasis")
    : button("Pull", () => runSync([file.name]), "lm-emphasis");
  if (name === "local") open.title = mac ? "⌘-click to open in a new window" : "Ctrl-click to open in a new window";
  const more = button("⋯", () => rowMenu(file, name, more), "lm-more");
  more.setAttribute("aria-label", "Actions for " + file.name);
  more.setAttribute("aria-haspopup", "menu");
  open.disabled = more.disabled = !canUseRow(name);
  actions.append(open, more);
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
      closeOverlays();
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
        button("Set Team Number", () => ui.openSettings(), "lm-setup"));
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
    if (name === "remote" && file.synced) {
      const synced = element("span", "lm-synced", "Local");
      synced.title = "A local file has the same name and size";
      title.append(synced);
    }
    row.className = "lm-log-row";
    row.addEventListener("contextmenu", (event) => {
      if (!canUseRow(name)) return;
      event.preventDefault();
      const position = event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : undefined;
      rowMenu(file, name, row.querySelector(".lm-more"), position);
    });
    if (name === "local") {
      row.tabIndex = 0;
      const openRow = (event) => {
        if (event.target.closest("button")) return;
        const action = openInNewWindow(event) ? "new-window" : "open";
        void fileAction(action, file.name, name);
      };
      row.addEventListener("dblclick", openRow);
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && event.target === row) openRow(event);
      });
    }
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
  ui.menu.close();
  const empty = configReady() && !activeProfile();
  ui.toolbar.hidden = empty || tab === "activity";
  ui.footer.hidden = empty || tab === "activity";
  if (empty) {
    const wrapper = element("div", "lm-onboarding");
    const card = element("section", "lm-onboarding-card");
    const actions = element("div", "lm-onboarding-actions");
    actions.append(button(profileTypes.custom, () => ui.openSettings("custom"), "lm-primary"),
      button(profileTypes.roborio, () => ui.openSettings("roborio")));
    card.append(element("h2", "", "Add a Robot Profile"),
      element("p", "", "Connect to a robot to browse and download its logs."), actions);
    wrapper.append(card);
    ui.content.replaceChildren(wrapper);
    return;
  }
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
  closeOverlays();
  for (const [id, item] of Object.entries(ui.tabs)) item.setAttribute("aria-pressed", String(id === tab));
  ui.search.value = search[name] || "";
  ui.search.placeholder = name === "remote" ? "Filter remote logs" : "Filter local logs";
  ui.search.setAttribute("aria-label", ui.search.placeholder);
  ui.content.scrollTop = 0;
  updateControls();
  renderContent();
  void refreshShown();
}

function confirmationDialog() {
  const dialog = element("dialog", "lm-confirmation");
  const title = element("h2");
  title.id = "lm-confirmation-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const subject = element("strong", "lm-confirm-subject");
  const detail = element("p");
  const actions = element("div", "lm-settings-footer");
  let confirm;
  const cancel = button("Cancel", () => dialog.close());
  cancel.autofocus = true;
  actions.append(cancel, button("Delete", () => {
    const action = confirm;
    dialog.close();
    void action();
  }, "lm-danger"));
  dialog.append(title, subject, detail, actions);
  return {
    dialog,
    open(heading, exactName, description, action) {
      if (dialog.open) return;
      title.textContent = heading;
      subject.textContent = exactName;
      detail.textContent = description;
      confirm = action;
      dialog.showModal();
    }
  };
}

function contextMenu(root, scroll) {
  const menu = element("div", "lm-context-menu");
  menu.hidden = true;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Log actions");
  let anchor;

  function close(restoreFocus = false) {
    if (menu.hidden) return;
    menu.hidden = true;
    anchor?.setAttribute("aria-expanded", "false");
    if (restoreFocus && anchor?.isConnected) anchor.focus({ preventScroll: true });
    anchor = undefined;
  }

  function clickAway(event) {
    if (!menu.contains(event.target) && !anchor?.contains(event.target)) close();
  }

  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      close(true);
      return;
    }
    const buttons = [...menu.querySelectorAll("button")];
    const index = buttons.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      buttons[(index + step + buttons.length) % buttons.length]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      buttons.at(event.key === "Home" ? 0 : -1)?.focus();
    }
  });
  const dismiss = () => close();
  scroll.addEventListener("scroll", dismiss);
  document.addEventListener("pointerdown", clickAway, true);
  window.addEventListener("resize", dismiss);
  root.append(menu);

  return {
    close,
    dispose() {
      close();
      document.removeEventListener("pointerdown", clickAway, true);
      window.removeEventListener("resize", dismiss);
      scroll.removeEventListener("scroll", dismiss);
    },
    open(entries, from, position) {
      if (!menu.hidden && anchor === from && !position) {
        close(true);
        return;
      }
      close();
      anchor = from;
      anchor.setAttribute("aria-expanded", "true");
      menu.replaceChildren(...entries.map((entry) => {
        if (!entry) {
          const separator = element("div", "lm-menu-separator");
          separator.setAttribute("role", "separator");
          return separator;
        }
        const [label, callback, danger] = entry;
        const item = button(label, () => {
          close(true);
          callback();
        }, danger ? "lm-menu-danger" : "");
        item.setAttribute("role", "menuitem");
        item.tabIndex = -1;
        return item;
      }));
      const rootRect = root.getBoundingClientRect();
      const anchorRect = anchor.getBoundingClientRect();
      menu.hidden = false;
      const x = position ? position.x : anchorRect.right - menu.offsetWidth;
      const y = position ? position.y : anchorRect.bottom + 4;
      menu.style.left = Math.max(4, Math.min(x - rootRect.left, root.clientWidth - menu.offsetWidth - 4)) + "px";
      menu.style.top = Math.max(4, Math.min(y - rootRect.top, root.clientHeight - menu.offsetHeight - 4)) + "px";
      menu.querySelector("button")?.focus({ preventScroll: true });
    }
  };
}

function settingsDialog(confirmation) {
  const dialog = element("dialog", "lm-settings");
  const top = element("div", "lm-settings-header");
  const title = element("h2", "", "Log Manager Settings");
  title.id = "lm-settings-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const actions = element("div", "lm-settings-actions");
  const cancel = button("Cancel", () => dialog.close());
  const submit = element("button", "lm-primary", "Save Profile");
  submit.type = "submit";
  submit.setAttribute("form", "lm-settings-form");
  actions.append(cancel, submit);
  top.append(title, actions);

  const layout = element("div", "lm-settings-layout");
  const sidebar = element("aside", "lm-settings-sidebar");
  sidebar.setAttribute("aria-label", "Robot profiles");
  const profileList = element("div", "lm-settings-profiles");
  const newProfile = button("+ New Profile", () => startNew("custom"), "lm-new-profile");
  sidebar.append(element("h3", "", "Profiles"), profileList, newProfile);

  const form = element("form", "lm-settings-editor");
  form.id = "lm-settings-form";
  const editorHeading = element("h3", "lm-editor-heading");
  const fields = element("div", "lm-settings-fields");
  const error = element("p", "lm-settings-error");
  error.setAttribute("role", "alert");
  error.hidden = true;
  const testRow = element("div", "lm-test-row");
  const test = button("Test Connection", testConnection);
  const testStatus = element("span", "lm-test-status");
  testStatus.setAttribute("role", "status");
  testRow.append(test, testStatus);
  const remove = button("Delete Profile", askToDeleteProfile, "lm-delete-profile");
  form.append(editorHeading, fields, testRow, error, remove);
  layout.append(sidebar, form);

  const notifications = element("div", "aspl-workspace__toasts lm-settings-notifications");
  notifications.setAttribute("popover", "manual");
  notifications.setAttribute("aria-live", "polite");
  dialog.append(top, layout, notifications);

  let draft;
  let saveInput;
  let expected;
  let editing = false;
  let saving = false;
  let testRequest = 0;
  let notificationTimer;
  let pathRequest = 0;
  let dots = new Map();
  const testResults = new Map();

  function showError(err) {
    error.textContent = message(err);
    error.hidden = false;
  }

  function clearNotification() {
    clearTimeout(notificationTimer);
    notifications.hidePopover?.();
    notifications.replaceChildren();
  }

  function resetTest() {
    testRequest++;
    clearNotification();
    test.disabled = saving;
    testStatus.textContent = "";
    delete testStatus.dataset.level;
  }

  function updateDots() {
    for (const [id, dot] of dots) {
      const live = status?.profileId === id;
      const known = testResults.get(id);
      dot.dataset.state = live ? (status.connected ? "online" : "offline") : (known ?? "idle");
      dot.title = live ? (status.connected ? "Connected" : connectionTitle())
        : known ? (known === "online" ? "Last connection test passed" : "Last connection test failed") : "Inactive";
    }
  }

  function drawSidebar() {
    dots = new Map();
    profileList.replaceChildren();
    for (const profile of config.profiles) {
      const item = button("", () => startEdit(profile), "lm-profile-item");
      const dot = element("span", "lm-dot");
      const label = element("span", "lm-profile-label");
      const name = element("span", "lm-profile-name", profile.name);
      name.title = profile.name;
      label.append(name, element("span", "lm-type-badge", profileTypes[profile.type]));
      item.append(dot, label);
      item.setAttribute("aria-pressed", String(editing && draft.id === profile.id));
      profileList.append(item);
      dots.set(profile.id, dot);
    }
    if (!config.profiles.length) profileList.append(element("p", "lm-no-profiles", "No profiles yet"));
    newProfile.setAttribute("aria-pressed", String(!editing));
    updateDots();
  }

  async function updateDefaultPath() {
    const current = draft;
    const id = ++pathRequest;
    try {
      const value = await invoke("default-save-path", current.name);
      if (draft === current && id === pathRequest && current.useDefaultSavePath && dialog.open) {
        current.savePath = value;
        saveInput.value = value;
      }
    } catch (err) {
      if (draft === current && id === pathRequest && dialog.open) showError(err);
    }
  }

  function addField(label, key, options = {}) {
    const wrapper = element("div", "lm-field");
    const title = element("label", "", label);
    const input = element("input");
    input.id = "lm-settings-" + key;
    input.name = key;
    title.htmlFor = input.id;
    input.type = options.type || "text";
    input.value = draft[key] ?? "";
    input.required = Boolean(options.required);
    if (options.placeholder) input.placeholder = options.placeholder;
    if (options.inputMode) input.inputMode = options.inputMode;

    function change(value) {
      draft[key] = value;
      resetTest();
      if (key === "name" && draft.useDefaultSavePath) void updateDefaultPath();
      if (key === "savePath") draft.useDefaultSavePath = false;
    }

    input.addEventListener("input", () => change(input.value));
    const row = element("div", "lm-field-row");
    row.append(input);
    if (options.picker) {
      row.append(button("Browse…", async () => {
        const current = draft;
        try {
          const selected = await invoke(options.picker);
          if (selected && draft === current && input.isConnected && dialog.open) {
            input.value = selected;
            change(selected);
          }
        } catch (err) {
          if (draft === current && dialog.open) showError(err);
        }
      }));
    }
    if (key === "savePath") {
      row.append(button("Use Default", () => {
        draft.useDefaultSavePath = true;
        void updateDefaultPath();
      }));
    }
    wrapper.append(title, row);
    fields.append(wrapper);
    return input;
  }

  function addSelect(label, value, choices, onChange) {
    const wrapper = element("label", "lm-field");
    const select = element("select");
    for (const [key, text] of Object.entries(choices)) {
      const option = element("option", "", text);
      option.value = key;
      select.append(option);
    }
    select.value = value;
    select.addEventListener("change", () => onChange(select.value));
    wrapper.append(element("span", "", label), select);
    fields.append(wrapper);
    return select;
  }

  function toggle(parent, label, key) {
    const wrapper = element("label", "lm-checkbox");
    const input = element("input");
    input.type = "checkbox";
    input.checked = draft[key];
    input.addEventListener("change", () => { draft[key] = input.checked; });
    wrapper.append(input, element("span", "", label));
    parent.append(wrapper);
  }

  function drawFields() {
    error.hidden = true;
    fields.replaceChildren();
    editorHeading.textContent = editing ? "Edit Profile" : "New Robot Profile";
    remove.hidden = !editing;
    if (!editing) addSelect("Profile Type", draft.type, profileTypes, (type) => startNew(type, true));
    const name = addField("Profile Name", "name", { required: true, placeholder: "e.g. Terra Orange Pi" });
    if (draft.type === "roborio") {
      addField("Team Number", "teamNumber", { placeholder: "e.g. 619", inputMode: "numeric" });
      addField("Host Override", "hostOverride", { placeholder: "Optional" });
    } else {
      const address = element("div", "lm-address");
      const host = addField("Host", "host", { required: true, placeholder: "Hostname or IP address" });
      const port = addField("Port", "port", { type: "number", required: true });
      port.min = 1;
      port.max = 65535;
      address.append(host.parentElement.parentElement, port.parentElement.parentElement);
      fields.append(address);
      addField("Username", "username", { required: true });
      addSelect("Authentication", draft.authMode, { password: "Password", key: "Private Key" }, (value) => {
        draft.authMode = value;
        resetTest();
        drawFields();
        fields.querySelector(".lm-auth-choice")?.focus();
      }).className = "lm-auth-choice";
      if (draft.authMode === "key") {
        addField("Private Key File", "privateKeyPath", { required: true, picker: "pick-key-file" });
        addField("Key Passphrase", "passphrase", { type: "password", placeholder: "Optional" });
      } else {
        addField("Password", "password", { type: "password", placeholder: "Leave blank for an empty password" });
      }
    }
    addField("Remote Path", "robotPath", { required: true });
    saveInput = addField("Save Location", "savePath", { picker: "pick-folder" });
    addField("File Extensions", "extensionText", { required: true, placeholder: ".wpilog, .mcap, .rlog or *" });
    const options = element("div", "lm-settings-toggles");
    fields.append(options);
    toggle(options, "Delete remote logs after successful sync", "deleteAfterSync");
    toggle(options, "Auto-download logs when connected", "autoDownload");
    return name;
  }

  function startDraft(profile, isEditing) {
    draft = { ...profile, extensionText: profile.extensions.join(", ") };
    editing = isEditing;
    resetTest();
    drawSidebar();
    form.scrollTop = 0;
    drawFields().focus({ preventScroll: true });
    if (draft.useDefaultSavePath) void updateDefaultPath();
  }

  function startEdit(profile) {
    startDraft(profile, true);
  }

  function startNew(type, preserve = false) {
    const isRio = type === "roborio";
    const previous = preserve && !editing ? draft : null;
    startDraft({
      id: previous?.id ?? window.crypto.randomUUID(),
      type,
      name: previous?.name ?? "",
      host: "",
      port: 22,
      username: "",
      authMode: "password",
      robotPath: isRio ? "/home/lvuser/akitlogs" : "/home/robot/logs",
      useDefaultSavePath: previous?.useDefaultSavePath ?? true,
      savePath: previous?.savePath,
      extensions: isRio ? [".wpilog"] : [".wpilog", ".mcap", ".rlog"],
      deleteAfterSync: previous?.deleteAfterSync ?? false,
      autoDownload: previous?.autoDownload ?? false
    }, false);
  }

  function currentProfile() {
    const { extensionText, ...profile } = draft;
    return { ...profile, extensions: extensionText.split(/[\s,]+/).filter(Boolean) };
  }

  async function testConnection() {
    if (!form.reportValidity()) return;
    const id = ++testRequest;
    const selected = draft.id;
    test.disabled = true;
    clearNotification();
    testStatus.textContent = "Testing SSH connection…";
    delete testStatus.dataset.level;
    try {
      const { host, latencyMs } = await invoke("test-connection", currentProfile());
      if (id !== testRequest || !dialog.open) return;
      testStatus.textContent = "Connected to " + host + " · " + latencyMs + " ms";
      testStatus.dataset.level = "success";
      testResults.set(selected, "online");
    } catch (err) {
      if (id !== testRequest || !dialog.open) return;
      testStatus.textContent = "Connection failed";
      testStatus.dataset.level = "error";
      testResults.set(selected, "offline");
      const detail = "SSH connection failed · " + message(err);
      const canShowPopover = typeof notifications.showPopover === "function";
      record(detail, "error", !canShowPopover);
      if (canShowPopover) {
        // Lift the workspace-positioned toast above the modal's backdrop.
        const toast = element("div", "aspl-workspace__toast", detail);
        toast.dataset.level = "error";
        notifications.replaceChildren(toast);
        notifications.showPopover();
        notificationTimer = setTimeout(clearNotification, 4000);
      }
    } finally {
      if (id === testRequest) {
        test.disabled = saving;
        updateDots();
      }
    }
  }

  async function persist(next, deletedId) {
    if (saving) return;
    saving = true;
    error.hidden = true;
    resetTest();
    form.inert = sidebar.inert = true;
    cancel.disabled = submit.disabled = true;
    let deleted = false;
    try {
      await invoke("save-config", next, expected);
      if (deletedId) deleted = true;
      else dialog.close();
      receiveStatus(await invoke("get-status"));
      await refreshConfig();
    } catch (err) {
      if (dialog.open) showError(err);
      else record(message(err), "error", true);
    } finally {
      saving = false;
      form.inert = sidebar.inert = false;
      cancel.disabled = submit.disabled = test.disabled = false;
    }

    if (deleted && dialog.open && configReady()) {
      testResults.delete(deletedId);
      expected = revision();
      const remaining = activeProfile();
      if (remaining) startEdit(remaining);
      else startNew("custom");
    }
  }

  function askToDeleteProfile() {
    if (!editing || !configReady() || expected !== revision()) {
      showError("The log profiles changed. Reopen Settings and try again.");
      return;
    }
    const profile = config.profiles.find(({ id }) => id === draft.id);
    confirmation.open("Delete robot profile?", profile.name,
      "This removes the profile settings. Its local and remote log files are kept.", () => {
        const profiles = config.profiles.filter(({ id }) => id !== profile.id);
        const activeProfileId = config.activeProfileId === profile.id ? profiles[0]?.id ?? null : config.activeProfileId;
        return persist({ profiles, activeProfileId }, profile.id);
      });
  }

  dialog.addEventListener("close", clearNotification);
  dialog.addEventListener("cancel", (event) => {
    if (saving) event.preventDefault();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const profile = currentProfile();
    const profiles = editing ? config.profiles.map((entry) => entry.id === profile.id ? profile : entry)
      : [...config.profiles, profile];
    void persist({ activeProfileId: editing ? config.activeProfileId : profile.id, profiles });
  });

  return {
    dialog,
    updateDots,
    open(type) {
      if (!configReady() || dialog.open || locked()) return;
      expected = revision();
      dialog.showModal();
      const existing = activeProfile();
      if (!type && existing) startEdit(existing);
      else startNew(type ?? "custom");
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
  profiles.addEventListener("change", () => {
    if (profiles.selectedOptions[0]?.dataset.newProfile) {
      profiles.value = config.activeProfileId ?? "";
      ui.openSettings("custom");
    } else {
      void changeProfile(profiles.value);
    }
  });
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

  const confirmation = confirmationDialog();
  const settings = settingsDialog(confirmation);
  const settingsButton = button("Settings", () => settings.open());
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
    closeOverlays();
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

  root.append(header, toolbar, content, footer, settings.dialog, confirmation.dialog);
  const menu = contextMenu(root, content);
  container.append(root);
  ui = {
    profiles, connection, dot, connectionText, storage, storageBar, storageText, tabs: tabButtons,
    settings: settingsButton, settingsDialog: settings.dialog, openSettings: settings.open, updateSettingsStatus: settings.updateDots,
    menu, confirmation, transfer, transferText, transferBar,
    sync, cancel, toolbar, search: filter, refresh, content, footer, footerPath, footerCount
  };
  updateProfileSelector();
  updateConnection();
  if (status?.autoSyncing) {
    prepareCancel();
    receiveProgress({ stage: "connecting", automatic: true, revision: revision() });
  }
  switchTab(tab);
  return () => {
    closeOverlays();
    menu.dispose();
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
    closeOverlays();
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
const unsubscribeAutoSync = listen("auto-sync", receiveAutoSync);
void invoke("get-status").then((initial) => {
  if (!status) receiveStatus(initial);
}).catch((error) => record(message(error), "error", true));

window.addEventListener("pagehide", () => {
  unsubscribeProgress();
  unsubscribeAutoSync();
  unsubscribeStatus();
  unregisterStatus();
  unregisterView();
}, { once: true });
