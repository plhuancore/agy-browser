//! Tool definitions advertised to the agent. Each tool name is handled by the
//! extension's `TOOLS` table in `extension/background.js`.

use serde_json::{json, Value};

pub const INSTRUCTIONS: &str = "\
Drives the user's real Chrome (their logins and cookies) through the cc-in-chrome extension.
Workflow: snapshot -> act by ref (click / fill / type) -> snapshot again only when you need to see the result.
- Prefer `snapshot` over `screenshot`: it is text, cheap, and gives refs like e12 for click/fill/type.
- Refs stay valid until the element leaves the page; after navigation take a new snapshot.
- Use `fill` with several fields at once for forms; it is much faster than typing.
- Actions apply to the current tab (the last one you opened/selected); pass tabId to target another.
- Use screenshot only for visual questions; its pixel coordinates can be passed to click x/y.
- Chain several steps in one `batch` call when you don't need to look between them.
- alert/confirm/prompt dialogs are answered automatically (accept) and reported; pass dialog: \"dismiss\" on the action to cancel instead.";

/// Tools whose input can open alert/confirm/prompt dialogs.
const ACTIONS: &[&str] = &["click", "press_key", "type", "fill", "navigate", "evaluate", "drag"];

fn tab_id() -> Value {
    json!({ "type": "integer", "description": "Tab to act on. Defaults to the current tab." })
}

fn tool(name: &str, description: &str, mut properties: Value, required: &[&str]) -> Value {
    properties["tabId"] = tab_id();
    if ACTIONS.contains(&name) {
        properties["dialog"] = json!({
            "type": "string",
            "enum": ["accept", "dismiss"],
            "description": "How to answer a confirm/prompt dialog this action opens (default accept).",
        });
        properties["promptText"] = json!({ "type": "string", "description": "Text to enter if a prompt() dialog opens." });
    }
    json!({
        "name": name,
        "description": description,
        "inputSchema": { "type": "object", "properties": properties, "required": required },
    })
}

pub fn list() -> Vec<Value> {
    vec![
        json!({
            "name": "tabs_list",
            "description": "List open tabs with their ids, titles and URLs. The current tab is marked with *; grouped tabs show [group: name].",
            "inputSchema": { "type": "object", "properties": {} },
        }),
        json!({
            "name": "tab_new",
            "description": "Open a new background tab in the \"cc-in-chrome\" tab group (optionally at a URL), wait for it to load and make it the current tab. \
                            It does not take the user's focus.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "activate": { "type": "boolean", "description": "Bring the tab to the front. Only when the user wants to watch." },
                    "newWindow": { "type": "boolean", "description": "Open it in cc-in-chrome's own window (created unfocused, shared by all sessions) instead of the user's window." },
                },
            },
        }),
        json!({
            "name": "tab_select",
            "description": "Make a tab the current tab for this session (tools act on it). Does not bring it to the front.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "integer" },
                    "group": { "type": "boolean", "description": "Also move the tab into the \"cc-in-chrome\" tab group." },
                    "activate": { "type": "boolean", "description": "Also bring the tab to the front. Only when the user asks." },
                },
                "required": ["tabId"],
            },
        }),
        tool("tab_close", "Close a tab (defaults to the current tab).", json!({}), &[]),
        tool(
            "navigate",
            "Go to a URL in the current tab and wait for the page to load (opens a new tab in the cc-in-chrome group if this session has none yet). \
             Also accepts \"back\", \"forward\" or \"reload\".",
            json!({
                "url": { "type": "string" },
                "newWindow": { "type": "boolean", "description": "When this opens a new tab: put it in cc-in-chrome's own window." },
            }),
            &["url"],
        ),
        tool(
            "snapshot",
            "Text outline of the page with refs for interactive elements, e.g. `button \"Sign in\" [ref=e7]`. \
             mode \"interactive\" (default) lists controls and headings; \"all\" also lists text, images and landmarks. \
             Pass `ref` to outline only that element's subtree (a dialog, form, menu or list). \
             iframes are included (also cross-origin): their elements have refs like f3e5, used like any other ref.",
            json!({
                "ref": { "type": "string", "description": "Only this element and its contents." },
                "mode": { "type": "string", "enum": ["interactive", "all"] },
                "viewportOnly": { "type": "boolean", "description": "Only elements currently on screen." },
                "maxChars": { "type": "integer", "description": "Truncate output after this many characters (default 20000)." },
            }),
            &[],
        ),
        tool(
            "click",
            "Click an element by ref, or at viewport coordinates x/y (CSS pixels, as in screenshot). \
             A ref click fails, instead of clicking something else, if the element is disabled or covered \
             (cookie banner, modal, overlay); the error names what covers it.",
            json!({
                "ref": { "type": "string" },
                "x": { "type": "number" },
                "y": { "type": "number" },
                "button": { "type": "string", "enum": ["left", "right", "middle"] },
                "double": { "type": "boolean" },
                "modifiers": { "type": "string", "description": "Keys held during the click, e.g. \"Shift\", \"Meta\" (Cmd), \"Ctrl+Shift\"." },
                "force": { "type": "boolean", "description": "Click the ref's position even if it is disabled or covered." },
            }),
            &[],
        ),
        tool(
            "hover",
            "Move the mouse over an element (ref) or viewport point (x/y) and leave it there, to open hover menus, \
             tooltips and hover states. Take a snapshot or screenshot afterwards to see the result.",
            json!({
                "ref": { "type": "string" },
                "x": { "type": "number" },
                "y": { "type": "number" },
                "ms": { "type": "integer", "description": "Wait after hovering (default 300)." },
            }),
            &[],
        ),
        tool(
            "drag",
            "Drag with the mouse from ref (or x/y) to toRef (or toX/toY): sliders, sortable lists, kanban cards, \
             canvases, and HTML5 draggable elements.",
            json!({
                "ref": { "type": "string", "description": "Element to drag." },
                "x": { "type": "number" },
                "y": { "type": "number" },
                "toRef": { "type": "string", "description": "Element to drop on." },
                "toX": { "type": "number" },
                "toY": { "type": "number" },
                "steps": { "type": "integer", "description": "Intermediate mouse moves (default 15)." },
            }),
            &[],
        ),
        tool(
            "upload_file",
            "Choose local files for a file input without the native picker. Pass the ref of the file input, its label \
             or the upload button next to a hidden input; or, after a click opened a file chooser, call it without ref. \
             Paths are local; relative paths resolve against the agent's working directory.",
            json!({
                "paths": { "type": "array", "items": { "type": "string" } },
                "ref": { "type": "string" },
            }),
            &["paths"],
        ),
        tool(
            "fill",
            "Set values of inputs, textareas, selects (option value or label), checkboxes/radios (true/false) \
             without typing. Pass `fields` to fill several at once.",
            json!({
                "ref": { "type": "string" },
                "value": { "type": ["string", "boolean"] },
                "fields": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": { "ref": { "type": "string" }, "value": { "type": ["string", "boolean"] } },
                        "required": ["ref", "value"],
                    },
                },
            }),
            &[],
        ),
        tool(
            "type",
            "Type text with real keyboard input into the focused element, or into `ref` after clicking it. \
             Use for editors and inputs where `fill` is not picked up.",
            json!({
                "text": { "type": "string" },
                "ref": { "type": "string" },
                "clear": { "type": "boolean", "description": "Select existing content first so it is replaced." },
                "submit": { "type": "boolean", "description": "Press Enter afterwards." },
                "force": { "type": "boolean", "description": "Click into ref even if it looks disabled or covered." },
            }),
            &["text"],
        ),
        tool(
            "press_key",
            "Press keys. Space-separated sequence of keys or combos, e.g. \"Enter\", \"Tab Tab Enter\", \"Meta+a\", \"Shift+ArrowDown\".",
            json!({ "keys": { "type": "string" } }),
            &["keys"],
        ),
        tool(
            "scroll",
            "Scroll the page (or scroll an element into view when only `ref` is given).",
            json!({
                "direction": { "type": "string", "enum": ["up", "down", "left", "right"] },
                "amount": { "type": "number", "description": "Wheel ticks, ~100px each (default 5)." },
                "ref": { "type": "string" },
            }),
            &[],
        ),
        tool(
            "screenshot",
            "JPEG of the tab's viewport, sized in CSS pixels so its coordinates work with click x/y. \
             A background tab is brought forward for ~0.2s to paint, then the user's tab is restored. \
             Pass `ref` (an element) or `region` to zoom in: a sharp crop at full resolution, for small text, icons and details.",
            json!({
                "ref": { "type": "string", "description": "Zoom to this element." },
                "padding": { "type": "integer", "description": "Margin around ref in CSS px (default 8)." },
                "region": {
                    "type": "array",
                    "items": { "type": "number" },
                    "minItems": 4,
                    "maxItems": 4,
                    "description": "[x0, y0, x1, y1] in viewport CSS px, as in a full screenshot.",
                },
            }),
            &[],
        ),
        tool(
            "get_text",
            "Visible text of the page (or of the first element matching `selector`).",
            json!({
                "selector": { "type": "string" },
                "maxChars": { "type": "integer", "description": "Default 30000." },
            }),
            &[],
        ),
        tool(
            "evaluate",
            "Evaluate a JavaScript expression in the page and return its JSON value. Promises are awaited; \
             wrap statements in an IIFE.",
            json!({ "code": { "type": "string" } }),
            &["code"],
        ),
        tool(
            "console_logs",
            "Console messages and uncaught exceptions captured since the extension first acted on the tab.",
            json!({
                "pattern": { "type": "string", "description": "Regex filter." },
                "limit": { "type": "integer", "description": "Most recent N (default 100)." },
                "clear": { "type": "boolean" },
            }),
            &[],
        ),
        tool(
            "network_requests",
            "Requests the tab has made since cc-in-chrome attached to it (tabs opened by tab_new/navigate are captured \
             from the first request). Shows fetch/XHR/document by default. Each line has an id for network_request.",
            json!({
                "pattern": { "type": "string", "description": "Regex matched against the URL." },
                "type": { "type": "string", "description": "Resource type: fetch, xhr, document, script, stylesheet, image, font, websocket, ..." },
                "all": { "type": "boolean", "description": "Include every resource type (scripts, images, fonts, ...)." },
                "failed": { "type": "boolean", "description": "Only errors and HTTP status >= 400." },
                "limit": { "type": "integer", "description": "Most recent N (default 50)." },
                "clear": { "type": "boolean", "description": "Empty the log after listing." },
            }),
            &[],
        ),
        tool(
            "network_request",
            "Full detail of one request from network_requests: status, timing, request/response headers, request body \
             and response body (JSON pretty-printed). Cookie/Authorization-like headers are hidden unless showSecrets.",
            json!({
                "id": { "type": "string", "description": "Id from network_requests, e.g. n12." },
                "body": { "type": "boolean", "description": "Include the response body (default true)." },
                "maxBodyChars": { "type": "integer", "description": "Truncate bodies (default 20000)." },
                "showSecrets": { "type": "boolean", "description": "Show cookie and auth header values." },
            }),
            &["id"],
        ),
        tool(
            "emulate",
            "Device emulation, like Chrome's device toolbar: sets the tab's viewport size, pixel ratio, mobile mode, \
             touch and user agent without resizing the window. Pick a `device` preset or give width/height; \
             `device: \"off\"` restores the normal view. With no arguments, reports the current emulation. \
             Stays on for the tab across navigations.",
            json!({
                "device": {
                    "type": "string",
                    "enum": ["iphone-se", "iphone-15", "iphone-15-pro-max", "pixel-8", "galaxy-s24", "ipad-mini", "ipad-pro-11", "laptop", "desktop", "off"],
                },
                "width": { "type": "integer", "description": "Viewport width in CSS px (overrides the preset)." },
                "height": { "type": "integer", "description": "Viewport height in CSS px." },
                "deviceScaleFactor": { "type": "number", "description": "Device pixel ratio, e.g. 2 or 3." },
                "mobile": { "type": "boolean", "description": "Mobile viewport behavior (meta viewport, overlay scrollbars)." },
                "touch": { "type": "boolean", "description": "Touch input; defaults to the value of mobile." },
                "userAgent": { "type": "string", "description": "Custom user agent; presets set an iOS/Android one." },
                "landscape": { "type": "boolean", "description": "Rotate to landscape (true) or portrait (false)." },
                "colorScheme": { "type": "string", "enum": ["light", "dark"], "description": "Emulate prefers-color-scheme." },
            }),
            &[],
        ),
        json!({
            "name": "batch",
            "description": "Run several tools in one call, in order, e.g. fill a form, click submit, wait for text, snapshot. \
                            Saves round trips when you don't need to look between steps. Stops at the first error unless \
                            continueOnError. Each action is { tool, args }; tabId here is the default for every action.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "actions": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "tool": { "type": "string" },
                                "args": { "type": "object" },
                            },
                            "required": ["tool"],
                        },
                    },
                    "continueOnError": { "type": "boolean" },
                    "tabId": tab_id(),
                },
                "required": ["actions"],
            },
        }),
        tool(
            "wait_for",
            "Wait until `text` appears on the page, or for `ms` milliseconds.",
            json!({
                "text": { "type": "string" },
                "ms": { "type": "integer" },
                "timeout": { "type": "integer", "description": "Max wait for text in ms (default 10000)." },
            }),
            &[],
        ),
    ]
}
