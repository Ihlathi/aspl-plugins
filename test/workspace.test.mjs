import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const renderer = readFileSync(new URL("../plugins/aspl-workspace/renderer.js", import.meta.url), "utf8");
const stockId = "advantagescope";

class Element {
  attributes = new Map();
  children = [];
  classes = new Set();
  dataset = {};
  hidden = false;
  textContent = "";

  classList = {
    add: (name) => this.classes.add(name),
    toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name)
  };

  constructor(document) {
    this.document = document;
  }

  setAttribute(name, value) {
    this.attributes.set(name, value);
  }

  addEventListener(name, listener) {
    this[name] = listener;
  }

  append(...nodes) {
    for (const node of nodes) this.insertBefore(node, null);
  }

  insertBefore(node, next) {
    const index = next === null ? this.children.length : this.children.indexOf(next);
    assert.ok(index >= 0);
    this.children.splice(index, 0, node);
    node.parent = this;
  }

  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }

  contains(node) {
    return this === node || this.children.some((child) => child.contains(node));
  }

  focus() {
    this.document.activeElement = this;
  }

  scrollIntoView() {}
}

function setup() {
  const document = { createElement: () => new Element(document) };
  document.body = document.createElement();
  const stockContent = document.createElement();
  document.body.append(stockContent);
  const services = new Map();
  const aspl = {
    provide(id, api) {
      if (services.has(id)) return false;
      services.set(id, api);
      return true;
    },
    use: (id) => services.get(id)
  };
  const errors = [];
  const timers = [];
  const window = {
    aspl,
    setTimeout: (callback, duration) => timers.push({ callback, duration })
  };
  runInNewContext(renderer, { window, document, console: { error: (...args) => errors.push(args) } });
  const [stock, panels, bar, toasts] = document.body.children;
  const [tabs, leftStatus, rightStatus] = bar.children;
  return {
    api: aspl.use("aspl-workspace"), document, stock, panels, tabs, leftStatus, rightStatus, toasts, errors, timers
  };
}

test("stock stays first and view tabs are ordered with stable ties", () => {
  const { api, panels, tabs } = setup();
  assert.equal(api.getActiveView(), stockId);
  assert.equal(panels.hidden, true);
  assert.equal(tabs.children[0].attributes.get("aria-pressed"), "true");

  const render = () => assert.fail("inactive views should be lazy");
  api.registerView({ id: "late", title: "Late", order: 10, render });
  api.registerView({ id: "early", title: "Early", icon: "★", location: "sidebar", order: -2, render });
  api.registerView({ id: "tie", title: "Tie", order: -2, render });
  assert.deepEqual(tabs.children.map((tab) => tab.title), ["AdvantageScope", "Early", "Tie", "Late"]);
  assert.equal(tabs.children[1].children[0].textContent, "★");
  assert.throws(() => api.registerView({ id: "early", title: "Duplicate", render }), /already registered/);
  assert.throws(() => api.registerView({ id: stockId, title: "Reserved", render }), /Reserved/);
});

test("switching mounts once, toggles visibility, and keeps stock content in place", () => {
  const { api, document, stock, panels, tabs } = setup();
  const calls = [];
  api.registerView({
    id: "one",
    title: "One",
    render(panel) {
      calls.push("render");
      assert.equal(panel.parent, panels);
      panel.textContent = "persistent";
    },
    onShow: () => calls.push("show"),
    onHide: () => calls.push("hide")
  });
  api.registerView({ id: "two", title: "Two", render() {} });
  tabs.children[1].click();
  const [titlebar, firstPanel] = panels.children;
  assert.equal(titlebar.className, "aspl-workspace__titlebar");
  assert.equal(titlebar.attributes.get("aria-hidden"), "true");
  assert.equal(titlebar.textContent, "One");
  assert.equal(api.getActiveView(), "one");
  assert.equal(panels.hidden, false);
  assert.equal(document.body.classes.has("aspl-workspace--active"), true);
  assert.equal(firstPanel.hidden, false);
  assert.equal(tabs.children[0].attributes.get("aria-pressed"), "false");
  assert.equal(tabs.children[1].attributes.get("aria-pressed"), "true");

  api.switchView("missing");
  api.switchView("one");
  api.switchView("two");
  assert.equal(firstPanel.hidden, true);
  assert.equal(titlebar.textContent, "Two");
  assert.equal(panels.children[2].hidden, false);
  api.switchView("one");
  assert.equal(titlebar.textContent, "One");
  assert.equal(panels.children[1], firstPanel);
  assert.equal(firstPanel.textContent, "persistent");
  assert.equal(panels.children[2].hidden, true);
  tabs.children[0].click();

  assert.equal(api.getActiveView(), stockId);
  assert.equal(panels.hidden, true);
  assert.equal(titlebar.textContent, "");
  assert.equal(document.body.classes.has("aspl-workspace--active"), false);
  assert.equal(document.body.children[0], stock);
  assert.deepEqual(calls, ["render", "show", "hide", "show", "hide"]);
});

test("badges are plain text and null clears the badge", () => {
  const { api, tabs } = setup();
  api.registerView({ id: "view", title: "View", render() {} });
  const badge = tabs.children[1].children.at(-1);
  assert.equal(badge.hidden, true);
  api.setBadge("view", "<3>");
  assert.equal(badge.textContent, "<3>");
  assert.equal(badge.hidden, false);
  api.setBadge("view", null);
  api.setBadge("missing", "2");
  assert.equal(badge.textContent, "");
  assert.equal(badge.hidden, true);
});

test("status items mount in their groups and unregister exactly once", () => {
  const { api, leftStatus, rightStatus } = setup();
  let cleaned = 0;
  const unregister = api.registerStatusItem({
    id: "network",
    render(node) {
      assert.equal(node.parent, rightStatus);
      node.textContent = "Connected";
      return () => cleaned++;
    }
  });
  api.registerStatusItem({ id: "sync", order: -1, render: (node) => { node.textContent = "Synced"; } });
  api.registerStatusItem({ id: "time", align: "left", render: (node) => { node.textContent = "Clock"; } });
  assert.deepEqual(rightStatus.children.map((node) => node.textContent), ["Synced", "Connected"]);
  assert.deepEqual(leftStatus.children.map((node) => node.textContent), ["Clock"]);

  unregister();
  api.registerStatusItem({ id: "network", render: (node) => { node.textContent = "Reconnected"; } });
  unregister();
  assert.deepEqual(rightStatus.children.map((node) => node.textContent), ["Synced", "Reconnected"]);
  assert.equal(cleaned, 1);
});

test("unregistering the active view returns to stock and disposes its panel", () => {
  const { api, document, tabs, panels } = setup();
  const calls = [];
  const unregister = api.registerView({
    id: "active",
    title: "Active",
    render: () => () => calls.push("cleanup"),
    onHide: () => calls.push("hide")
  });
  api.switchView("active");
  panels.children[1].focus();
  unregister();
  unregister();

  assert.deepEqual(calls, ["hide", "cleanup"]);
  assert.equal(api.getActiveView(), stockId);
  assert.equal(panels.hidden, true);
  assert.equal(panels.children.length, 1);
  assert.equal(document.activeElement, tabs.children[0]);

  const unregisterLazy = api.registerView({
    id: "lazy",
    title: "Lazy",
    render: () => assert.fail("unregister must not render an inactive view")
  });
  unregisterLazy();
  assert.equal(tabs.children.length, 1);
});

test("callback failures do not stop other views or status items", () => {
  const { api, errors, tabs, panels, rightStatus } = setup();
  const fail = () => { throw new Error("plugin failure"); };
  const unregister = api.registerView({
    id: "broken", title: "Broken", render: fail, onShow: fail, onHide: fail
  });
  api.switchView("broken");
  assert.equal(api.getActiveView(), "broken");
  unregister();

  const unregisterStatus = api.registerStatusItem({ id: "broken", render: fail });
  const unregisterCleanup = api.registerStatusItem({ id: "cleanup", render: () => fail });
  unregisterStatus();
  unregisterCleanup();
  assert.equal(rightStatus.children.length, 0);

  api.registerView({ id: "healthy", title: "Healthy", render() {} });
  tabs.children[1].click();
  assert.equal(api.getActiveView(), "healthy");
  assert.equal(panels.children.length, 2);
  assert.equal(errors.length, 5);
  assert.ok(errors.every((args) => args[0].startsWith("[aspl-workspace]")));
});

test("switches and unregistration requested by callbacks finish in lifecycle order", () => {
  const { api, panels } = setup();
  const calls = [];
  const unregister = api.registerView({
    id: "first",
    title: "First",
    render() {
      calls.push("render");
      unregister();
      api.switchView("next");
      return () => calls.push("cleanup");
    },
    onShow: () => calls.push("show"),
    onHide: () => calls.push("hide")
  });
  api.registerView({ id: "next", title: "Next", render: () => calls.push("next") });
  api.switchView("first");

  assert.deepEqual(calls, ["render", "show", "hide", "cleanup", "next"]);
  assert.equal(api.getActiveView(), "next");
  assert.equal(panels.children.length, 2);
  assert.equal(panels.children[0].textContent, "Next");
  assert.equal(panels.children[1].attributes.get("aria-label"), "Next");
});

test("toasts use text and dismiss after the requested duration", () => {
  const { api, toasts, timers } = setup();
  api.notify("<connected>", "success", 500);
  api.notify("Default");
  assert.equal(toasts.children[0].textContent, "<connected>");
  assert.equal(toasts.children[0].dataset.level, "success");
  assert.equal(toasts.children[1].dataset.level, "info");
  assert.deepEqual(timers.map((timer) => timer.duration), [500, 4000]);
  timers[0].callback();
  assert.equal(toasts.children.length, 1);
  assert.equal(toasts.children[0].textContent, "Default");
  timers[1].callback();
  assert.equal(toasts.children.length, 0);
});
