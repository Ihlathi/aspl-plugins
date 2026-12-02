# ASPL Workspace

ASPL Workspace adds a 34 px bottom bar to AdvantageScope's hub. The first tab opens the stock AdvantageScope workspace. Plugin views fill the area above the bar. In windows with custom chrome, a draggable header displays the active view's title.

Install this directory as `~/.aspl/plugins/aspl-workspace/`. In a consumer plugin's manifest, include `"aspl-workspace"` in `dependencies` and `"hub.html"` in `windows`. Retrieve the API with `window.aspl.use("aspl-workspace")` in the consumer's renderer.

```js
const workspace = window.aspl.use("aspl-workspace");

const unregisterView = workspace.registerView({
  id: "robot-health",
  title: "Robot Health",
  icon: "♥",
  render(container) {
    const heading = document.createElement("h1");
    heading.textContent = "Robot Health";
    container.append(heading);
  }
});

const unregisterStatus = workspace.registerStatusItem({
  id: "robot-health:connection",
  render(container) {
    container.textContent = "Robot online";
  }
});

workspace.setBadge("robot-health", "1");
workspace.notify("Robot connected", "success");

// Call unregisterStatus() and unregisterView() when disposing of the consumer UI.
```

| Method | Behavior |
| --- | --- |
| `registerView({ id, title, icon?, location?, order?, render, onShow?, onHide? })` | Adds a tab. `icon` is a text glyph. `location` defaults to `"bottom"`. All requested locations use the bottom bar in v0.1. |
| `switchView(id)` | Activates a registered view. Pass `"advantagescope"` to go back to stock. Unknown IDs are ignored. |
| `getActiveView()` | Returns the active view ID. The initial value is `"advantagescope"`. |
| `setBadge(id, text)` | Sets a registered view's badge to a string. Pass `null` to clear it. Unknown IDs are ignored. |
| `registerStatusItem({ id, align?, order?, render })` | Mounts a compact widget immediately. Set `align` to `"left"` to place it beside the tabs. The default is `"right"`. |
| `notify(message, level?, durationMs?)` | Shows a toast for 4,000 ms by default. Supported levels are `"info"` (default), `"success"`, `"warn"`, and `"error"`. |

Both registration methods return an idempotent unregister function. Use unique IDs within each registration type. `"advantagescope"` is reserved for the stock view. Smaller `order` values appear first within each group, with registration order breaking ties. The default order is `0`.

A view's `render(container)` runs on its first activation. The container stays mounted between visits, and `onShow` and `onHide` run on each transition. Unregistering an active view calls `onHide` and returns to AdvantageScope. Either kind of `render` may return a cleanup function for subscriptions or timers. Workspace calls it when the registration is removed.
