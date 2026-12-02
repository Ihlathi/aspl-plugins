(() => {
  "use strict";

  const serviceId = "aspl-workspace";
  const stockId = "advantagescope";
  const views = new Map();
  const statusItems = new Map();
  const toastLevels = new Set(["info", "success", "warn", "error"]);
  const viewChanges = [];
  let activeView = stockId;
  let changingView = false;

  function element(tag, name) {
    const node = document.createElement(tag);
    node.className = serviceId + "__" + name;
    return node;
  }

  const panels = element("div", "panels");
  panels.hidden = true;
  const titlebar = element("div", "titlebar");
  titlebar.setAttribute("aria-hidden", "true");
  panels.append(titlebar);
  const bar = element("div", "bar");
  const tabs = element("nav", "tabs");
  tabs.setAttribute("aria-label", "Workspace views");
  const leftStatus = element("div", "status");
  const rightStatus = element("div", "status");
  const toasts = element("div", "toasts");
  toasts.setAttribute("role", "log");
  toasts.setAttribute("aria-label", "Workspace notifications");
  bar.append(tabs, leftStatus, rightStatus);

  function runCallback(id, name, callback, ...args) {
    try {
      return callback?.(...args);
    } catch (error) {
      console.error("[" + serviceId + "] " + id + " " + name + " failed", error);
    }
  }

  // Finish the current lifecycle before honoring a switch or removal requested by a callback.
  function changeViews(change) {
    viewChanges.push(change);
    if (changingView) return;
    changingView = true;
    try {
      while (viewChanges.length) viewChanges.shift()();
    } finally {
      changingView = false;
    }
  }

  function makeTab(id, title, icon) {
    const button = element("button", "tab");
    button.type = "button";
    button.title = title;
    button.setAttribute("aria-pressed", "false");
    if (icon) {
      const glyph = element("span", "icon");
      glyph.setAttribute("aria-hidden", "true");
      glyph.textContent = icon;
      button.append(glyph);
    }
    const label = element("span", "label");
    label.textContent = title;
    const badge = element("span", "badge");
    badge.hidden = true;
    button.append(label, badge);
    button.addEventListener("click", () => switchView(id));
    return { button, badge };
  }

  const stock = makeTab(stockId, "AdvantageScope");
  stock.button.setAttribute("aria-pressed", "true");
  tabs.append(stock.button);

  function checkId(items, id) {
    if (typeof id !== "string" || !id.trim()) throw new TypeError("Expected a non-empty workspace item ID");
    if (items.has(id)) throw new Error("Workspace item already registered: " + id);
  }

  function insertOrdered(group, items, item) {
    const following = [...items.values()]
      .filter((entry) => entry.group === group && entry.order > item.order)
      .sort((a, b) => a.order - b.order)[0];
    group.insertBefore(item.node, following?.node ?? null);
  }

  function registerView({ id, title, icon, location = "bottom", order = 0, render, onShow, onHide }) {
    if (id === stockId) throw new Error("Reserved workspace view ID: " + id);
    checkId(views, id);
    const { button, badge } = makeTab(id, title, icon);
    // Keep the requested location with the view. All locations resolve to the bottom bar in v0.1.
    const view = { button, badge, title, location, group: tabs, node: button, order, render, onShow, onHide };
    insertOrdered(tabs, views, view);
    views.set(id, view);

    return () => changeViews(() => {
      if (views.get(id) !== view) return;
      if (activeView === id) activate(stockId);
      views.delete(id);
      if (view.button === document.activeElement) stock.button.focus();
      view.button.remove();
      view.panel?.remove();
      runCallback(id, "cleanup", view.cleanup);
    });
  }

  function activate(id) {
    const next = views.get(id);
    if (id === activeView || (id !== stockId && !next)) return;

    const previousId = activeView;
    const previous = views.get(previousId);
    const button = (next ?? stock).button;
    (previous ?? stock).button.setAttribute("aria-pressed", "false");
    button.setAttribute("aria-pressed", "true");
    activeView = id;

    if (previous?.panel.contains(document.activeElement)) button.focus();
    if (previous) {
      previous.panel.hidden = true;
      runCallback(previousId, "onHide", previous.onHide);
    }

    titlebar.textContent = next?.title ?? "";
    panels.hidden = !next;
    document.body.classList.toggle(serviceId + "--active", Boolean(next));
    button.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (!next) return;

    if (!next.panel) {
      next.panel = element("section", "panel");
      next.panel.setAttribute("aria-label", next.title);
      panels.append(next.panel);
      next.cleanup = runCallback(id, "render", next.render, next.panel);
    }
    next.panel.hidden = false;
    runCallback(id, "onShow", next.onShow);
  }

  function switchView(id) {
    changeViews(() => activate(id));
  }

  function getActiveView() {
    return activeView;
  }

  function setBadge(id, text) {
    const view = views.get(id);
    if (!view) return;
    view.badge.textContent = text ?? "";
    view.badge.hidden = !view.badge.textContent;
  }

  function registerStatusItem({ id, align = "right", order = 0, render }) {
    checkId(statusItems, id);
    const node = element("div", "status-item");
    const group = align === "left" ? leftStatus : rightStatus;
    const item = { node, group, order };
    insertOrdered(group, statusItems, item);
    statusItems.set(id, item);
    const cleanup = runCallback(id, "render", render, node);

    return () => {
      if (statusItems.get(id) !== item) return;
      statusItems.delete(id);
      node.remove();
      runCallback(id, "cleanup", cleanup);
    };
  }

  function notify(message, level = "info", durationMs = 4000) {
    const toast = element("div", "toast");
    toast.dataset.level = toastLevels.has(level) ? level : "info";
    toast.textContent = message;
    toasts.append(toast);
    window.setTimeout(() => toast.remove(), durationMs);
  }

  const api = { registerView, switchView, getActiveView, setBadge, registerStatusItem, notify };
  if (window.aspl.provide(serviceId, api) === false) return;
  document.body.classList.add(serviceId);
  document.body.append(panels, bar, toasts);
})();
