# cc-in-chrome

Lets AI agents (Claude Code, agy, …) drive **your real Chrome**, with your logins and cookies, using the same architecture as Claude in Chrome:

```
agent ──stdio (MCP)──> cc-in-chrome (Rust) ── hub WebSocket 127.0.0.1:8765
                                                 ▲ /ext            ▲ /peer
                                      Chrome extension     other agent sessions
                                      (chrome.debugger + chrome.scripting)
```

- Each agent session has its own "current tab", so agents running in parallel don't take each other's tabs.
- The first agent session takes the port and becomes the **hub**. Later sessions connect to it through `/peer`. If the hub exits, the next session takes over.
- The hub only accepts connections with a `chrome-extension://…` Origin (on `/ext`) or with no Origin (local processes, on `/peer`), so web pages can't connect to it.

## Why it's faster than Playwright MCP

- It attaches to the Chrome you already have open instead of launching a new browser.
- `snapshot` is built inside the page in a few milliseconds and lists only interactive elements with a `ref`, instead of dumping the whole accessibility tree.
- Actions don't take a snapshot afterwards; the agent takes one only when it needs to.
- `fill` sets several fields in one call.

Measured on the test page: snapshot ~10ms, filling 3 fields ~5ms, click ~130ms, screenshot ~25–180ms.

## Install

You need Rust (`cargo`) and Chrome. Running the tests also needs Node.js and Python 3.

1. Build the server (from the repo folder):
   ```sh
   cargo build --release
   ```
2. Load the extension: open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension/` folder.
   While an agent is running, the extension icon shows an **ON** badge.
3. Register the MCP server with your agent (replace `<repo>` with the absolute path of this repo):
   - **agy** (`~/.gemini/antigravity-cli/mcp_config.json`, under `mcpServers`):
     ```json
     "cc-in-chrome": {
       "command": "<repo>/target/release/cc-in-chrome"
     }
     ```
   - **Claude Code**:
     ```sh
     claude mcp add cc-in-chrome -s user -- <repo>/target/release/cc-in-chrome
     ```
4. Install the skill so the agent knows how to use the tools well:
   ```sh
   ln -s <repo>/skill ~/.gemini/skills/cc-in-chrome   # agy
   ln -s <repo>/skill ~/.claude/skills/cc-in-chrome   # Claude Code
   ```

### After updating the code

- Changed `extension/`: click **Reload** on the extension in `chrome://extensions`.
- Changed `src/`: run `cargo build --release` again, then restart the agent so it runs the new binary and sees new tools.

## Tools

| Tool | What it does |
|---|---|
| `tabs_list`, `tab_new`, `tab_select`, `tab_close` | Manage tabs. Tabs the agent opens go into the **cc-in-chrome** tab group; other tools act on the current tab by default |
| `navigate` | A URL, or `back` / `forward` / `reload`; waits for the page to load |
| `wait_for` | Wait for some text to appear, or for a number of ms |
| **Reading the page** | |
| `snapshot` | Outline of the page with refs (`mode: all` adds text; `ref` limits it to one part, such as a dialog or form). Includes iframes, also cross-origin ones; their refs look like `f3e5` |
| `get_text` | Visible text of the page, or of the element matching `selector` |
| `screenshot` | Image of the viewport; `ref` or `region: [x0, y0, x1, y1]` zooms in on one area at full resolution |
| **Acting** | |
| `click` | By `ref` or at `x,y` (CSS px, matching the screenshot); `modifiers: "Shift"`, `"Meta"`… to hold keys during the click. A ref click fails if the element is disabled or covered (cookie banner, modal) and names what covers it; `force: true` clicks anyway |
| `fill` | Set inputs, selects and checkboxes, one field or several (`fields`) |
| `type`, `press_key` | Real keyboard input through CDP (`Meta+a`, `Tab Tab Enter`…) |
| `hover` | Move the mouse onto a `ref` or `x,y` to open hover menus and tooltips |
| `drag` | Drag from `ref`/`x,y` to `toRef`/`toX,toY`: sliders, sortable lists, canvases, and HTML5 drag and drop |
| `scroll` | Scroll the page in a direction, or scroll a `ref` into view |
| `upload_file` | Choose local files for an upload field (by the ref of the input, its label or the upload button), or for a file chooser that just opened; the native file picker never appears |
| `batch` | Run several tools in one call (`actions: [{ tool, args }]`); stops at the first error |
| **Debugging** | |
| `evaluate` | Run a JavaScript expression in the page and return its JSON value (promises are awaited) |
| `console_logs` | Console messages and exceptions of the tab, filtered by regex |
| `network_requests`, `network_request` | List of requests (fetch/XHR/document by default, filtered by regex, type or failure) and the headers and bodies of one request. Cookie and authorization headers are hidden unless `showSecrets` is passed |
| `emulate` | Device emulation like Chrome's device toolbar: viewport, DPR, mobile, touch, user agent, landscape, dark mode. Presets for iPhone/Pixel/Galaxy/iPad/laptop/desktop, or a custom size; `device: "off"` turns it off |

`alert` / `confirm` / `prompt` dialogs are answered automatically (accept), so the tab never blocks, and the answer is reported in the output of the action that opened the dialog. Pass `dialog: "dismiss"` or `promptText` to that action to answer differently.

## Configuration

| Environment variable | Default | |
|---|---|---|
| `CC_IN_CHROME_PORT` | `8765` | If you change it, also change `PORT` in `extension/background.js` |
| `CC_IN_CHROME_EXTENSION_ID` | (empty) | Only accept the extension with this ID |
| `CC_IN_CHROME_NEW_WINDOW` | (empty) | Set to `1` to open new tabs in cc-in-chrome's own window by default (same as passing `newWindow: true`) |

## Separate window

By default, the agent's tabs open in the background in the window you are using. With `tab_new { newWindow: true }` (or `CC_IN_CHROME_NEW_WINDOW=1`), tabs open in a separate window named cc-in-chrome:

- The window is created without taking focus, and all agent sessions share it.
- The agent's tab is active in that window, so animations keep running and `screenshot` doesn't make your screen flash.
- Don't minimize this window: Chrome stops painting the page and `screenshot` fails after 8 seconds.

## Visual feedback

While the agent drives a tab, the tab's border glows and a simulated cursor moves to where it clicks, with a ripple effect. The glow turns off after 8 seconds without actions. The overlay never shows up in `snapshot`, `get_text` or `screenshot`, and doesn't block clicks.

- Change the color: edit `COLOR` in `pageOverlay` (`extension/background.js`).
- Turn it off: set `SHOW_OVERLAY = false`. Each click gets about 190ms faster because it no longer waits for the cursor to move.

## Tests

```sh
tests/run.sh
```

This runs 65 end-to-end checks (tabs and groups, focus, forms, per-session tabs, console, network, device emulation, hover, drag and drop, file upload, dialogs, batch, iframes, covered and disabled elements, hub handover) against headless Chrome for Testing. The first run downloads Chrome for Testing into `tests/.cache`. The tests use their own ports (`HUB_PORT=8797`, `SITE_PORT=8811`), so they don't affect a running agent session.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Tools say "extension is not connected" and the icon has no **ON** badge | Check that "cc-in-chrome bridge" is enabled in `chrome://extensions`, click **Reload**, wait a few seconds and try again |
| The agent doesn't see new tools, or still runs an old version | An old server process (including one from before the rename) may still hold port 8765. Find it with `lsof -iTCP:8765 -sTCP:LISTEN`, stop it, then restart the agent |
| "Another debugger is already attached" | DevTools is open on that tab; close DevTools |
| `screenshot` times out | The tab's window is minimized; restore it |

## Current limitations

- Closed shadow DOM is not listed (open shadow DOM is). `get_text` reads only the top frame.
- `upload_file` with a ref doesn't work inside iframes; click the upload button and call it without ref.
- In a tab with the debugger attached, file choosers are intercepted so `upload_file` can fill them. If the agent `tab_select`s one of your tabs, clicking an upload button there shows no file picker until the tab is closed or Chrome detaches the debugger.
- No GIF recording like Claude in Chrome.
- While the agent is acting, Chrome shows the "cc-in-chrome bridge started debugging this browser" bar. `chrome.debugger` requires it, and Claude in Chrome has it too.
