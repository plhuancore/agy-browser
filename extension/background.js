// cc-in-chrome bridge: connects to the cc-in-chrome MCP hub on localhost and
// executes tool calls in this Chrome using chrome.debugger (CDP) and
// chrome.scripting. Tool names match src/tools.rs.

const PORT = 8765;
const CONSOLE_LIMIT = 300;
const NETWORK_LIMIT = 500;
const GROUP_TITLE = 'cc-in-chrome';
// Glowing border + simulated cursor on tabs the agent is driving. Set to false for zero visual overhead.
const SHOW_OVERLAY = true;
// Tools that don't act on a page, so they shouldn't light it up.
const NO_OVERLAY = new Set(['tabs_list', 'tab_close']);
const DIALOG_POLICIES = new Set(['accept', 'dismiss']);

let ws = null;
// Each agent session (one MCP server process) drives its own current tab, so parallel
// agents don't steal each other's tab. Tools receive their session as p._session.
const currentTabs = {};
// Chrome suspends idle service workers; keep current tabs across restarts.
// Shared window for tabs opened with newWindow, created unfocused on first use.
let ccWindowId = null;
const restored = chrome.storage.session.get(['currentTabs', 'ccWindowId']).then((s) => {
  for (const [session, tabId] of Object.entries(s.currentTabs || {})) currentTabs[session] ??= tabId;
  ccWindowId ??= s.ccWindowId ?? null;
});
const currentTab = (p) => currentTabs[p._session] ?? null;
function setCurrentTab(p, id) {
  if (id == null) delete currentTabs[p._session];
  else currentTabs[p._session] = id;
  chrome.storage.session.set({ currentTabs });
}
const attached = new Set();
const consoleLogs = new Map(); // tabId -> [{ level, text }]
// tabId -> { seq, byId: Map("n12" -> entry), byRequest: Map(CDP requestId -> entry) }
const networkLogs = new Map();

// ---------------------------------------------------------------- connection

let probing = false;

async function connect() {
  if (probing || (ws && ws.readyState <= WebSocket.OPEN)) return;
  // Probe first: Chrome logs a refused WebSocket as an extension error, a caught fetch it doesn't.
  probing = true;
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/ping`, { cache: 'no-store' });
    if (!res.headers.has('x-cc-in-chrome')) throw new Error('port is used by another service');
  } catch {
    setTimeout(connect, 2000);
    return;
  } finally {
    probing = false;
  }
  if (ws && ws.readyState <= WebSocket.OPEN) return;
  const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ext`);
  ws = sock;
  sock.onopen = () => setBadge(true);
  sock.onerror = () => {};
  sock.onclose = () => {
    if (ws === sock) ws = null;
    setBadge(false);
    setTimeout(connect, 2000);
  };
  sock.onmessage = (ev) => onRequest(sock, ev.data);
}

// Runs one tool. `dialog` / `promptText` on any call set how JS dialogs opened during it are answered.
async function runTool(name, params) {
  const tool = TOOLS[name];
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  if (params.dialog != null && !DIALOG_POLICIES.has(params.dialog)) throw new Error('dialog must be "accept" or "dismiss"');
  const tabId = params.tabId ?? currentTab(params);
  if (tabId == null || (params.dialog == null && params.promptText == null)) return tool(params);
  const prev = dialogPolicy[tabId];
  dialogPolicy[tabId] = { accept: params.dialog !== 'dismiss', promptText: params.promptText };
  try {
    return await tool(params);
  } finally {
    if (prev) dialogPolicy[tabId] = prev;
    else delete dialogPolicy[tabId];
  }
}

async function onRequest(sock, data) {
  let msg;
  try { msg = JSON.parse(data); } catch { return; }
  if (msg.id == null) return;
  await restored;
  const params = { ...msg.params, _session: msg.session || 'default' };
  const lightUp = !NO_OVERLAY.has(msg.method);
  const before = params.tabId ?? currentTab(params);
  if (lightUp && before != null) overlay(before, { type: 'show' });
  let reply;
  try {
    reply = { id: msg.id, result: await runTool(msg.method, params) };
  } catch (e) {
    reply = { id: msg.id, error: e?.message || String(e) };
  }
  // Navigation replaces the page (and its overlay), so light the tab up again afterwards.
  const after = currentTab(params);
  // Tell the agent about alert/confirm/prompt dialogs its action opened (they were answered).
  const notes = [...new Set([before, after, params.tabId])].flatMap((t) => takeDialogNotes(t));
  if (notes.length) {
    const t = notes.join('\n');
    if (reply.result) reply.result = { ...reply.result, content: [...(reply.result.content || []), { type: 'text', text: `\n${t}` }] };
    else reply.error = `${reply.error}\n${t}`;
  }
  if (lightUp && after != null) overlay(after, { type: 'show' });
  if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(reply));
}

function setBadge(on) {
  chrome.action.setBadgeText({ text: on ? 'ON' : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
}

// Traffic every 20s keeps the service worker alive while connected; the alarm
// wakes it up to reconnect after Chrome has suspended it.
setInterval(() => {
  if (ws?.readyState === WebSocket.OPEN) ws.send('{"type":"keepalive"}');
}, 20000);
chrome.alarms.create('cc-reconnect', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();

// ------------------------------------------------------------------- helpers

const text = (t) => ({ content: [{ type: 'text', text: t }] });
// Merge runs of adjacent text parts into one, keeping images in place.
function joinText(parts) {
  const out = [];
  for (const c of parts) {
    const last = out[out.length - 1];
    if (c.type === 'text' && last?.type === 'text') last.text += `\n${c.text}`;
    else out.push({ ...c });
  }
  return out;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function resolveTab(p) {
  const id = p.tabId ?? currentTab(p);
  if (id != null) {
    try {
      // An explicit tabId targets that call only; the current tab changes via tab_new / tab_select.
      return await chrome.tabs.get(id);
    } catch {
      if (p.tabId != null) throw new Error(`Tab ${p.tabId} not found`);
    }
  }
  // Never fall back to the user's active tab: it may belong to them or another agent's group.
  throw new Error(
    'This session has no tab yet. Use navigate or tab_new to open one in the cc-in-chrome group, ' +
      'or tabs_list + tab_select to work in an existing tab.',
  );
}

// Put a tab in this window's "cc-in-chrome" group, creating the group if needed.
// The cc-in-chrome window, created without taking focus. Returns the window and, when it was
// just created, its initial blank tab (to use instead of opening a second one).
async function ccWindow() {
  const existing = ccWindowId != null && (await chrome.windows.get(ccWindowId).catch(() => null));
  if (existing) return { window: existing, blankTab: null };
  const last = await chrome.windows.getLastFocused().catch(() => null);
  const window = await chrome.windows.create({
    url: 'about:blank',
    focused: false,
    type: 'normal',
    width: last?.width,
    height: last?.height,
  });
  ccWindowId = window.id;
  chrome.storage.session.set({ ccWindowId });
  return { window, blankTab: window.tabs[0] };
}

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId !== ccWindowId) return;
  ccWindowId = null;
  chrome.storage.session.set({ ccWindowId });
});

async function addToGroup(tab) {
  try {
    const [group] = await chrome.tabGroups.query({ windowId: tab.windowId, title: GROUP_TITLE });
    if (group) {
      await chrome.tabs.group({ groupId: group.id, tabIds: tab.id });
    } else {
      const groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: tab.windowId } });
      await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'blue' });
    }
  } catch {
    // Popup and app windows can't hold groups; the tab still works ungrouped.
  }
}

const cdp = (tabId, method, params = {}) => chrome.debugger.sendCommand({ tabId }, method, params);

async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (!/already attached/i.test(e.message)) throw e;
  }
  attached.add(tabId);
  await cdp(tabId, 'Runtime.enable');
  // Page events report JS dialogs (answered automatically so the tab never blocks) and file
  // choosers (intercepted so no native picker pops up; upload_file fills them instead).
  await cdp(tabId, 'Page.enable').catch(() => {});
  await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
  await cdp(tabId, 'Network.enable', { maxPostDataSize: 65536 }).catch(() => {});
  // The agent works in background tabs so the user keeps their focus; make the page behave as if
  // focused anyway (document.hasFocus(), focus/blur handlers, :focus styles).
  await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  // Overrides are dropped when the debugger detaches; put the device emulation back.
  const emulation = emulations[tabId];
  if (emulation) await applyEmulation(tabId, emulation).catch(() => {});
}

// Device presets for `emulate`, matching Chrome's device toolbar. Rendering is still Chrome's
// (Blink), so a Safari UA only changes what the site serves, not how WebKit would draw it.
const IOS_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD_UA =
  'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const DEVICES = {
  'iphone-se': { width: 375, height: 667, deviceScaleFactor: 2, mobile: true, userAgent: IOS_UA },
  'iphone-15': { width: 393, height: 852, deviceScaleFactor: 3, mobile: true, userAgent: IOS_UA },
  'iphone-15-pro-max': { width: 430, height: 932, deviceScaleFactor: 3, mobile: true, userAgent: IOS_UA },
  'pixel-8': { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, userAgent: ANDROID_UA },
  'galaxy-s24': { width: 360, height: 780, deviceScaleFactor: 3, mobile: true, userAgent: ANDROID_UA },
  'ipad-mini': { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true, userAgent: IPAD_UA },
  'ipad-pro-11': { width: 834, height: 1194, deviceScaleFactor: 2, mobile: true, userAgent: IPAD_UA },
  'laptop': { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false },
  'desktop': { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
};
const emulations = {}; // tabId -> emulation config, persisted so a restarted worker can reapply it
chrome.storage.session.get('emulations').then((s) => Object.assign(emulations, s.emulations, { ...emulations }));
function saveEmulations() {
  chrome.storage.session.set({ emulations });
}

async function applyEmulation(tabId, e) {
  const portrait = e.height >= e.width;
  await cdp(tabId, 'Emulation.setDeviceMetricsOverride', {
    width: e.width,
    height: e.height,
    deviceScaleFactor: e.deviceScaleFactor,
    mobile: e.mobile,
    screenWidth: e.width,
    screenHeight: e.height,
    screenOrientation: { type: portrait ? 'portraitPrimary' : 'landscapePrimary', angle: portrait ? 0 : 90 },
  });
  await cdp(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: e.touch, maxTouchPoints: e.touch ? 5 : 1 });
  // Clicks from the agent are mouse events; let touch-only UIs see them as taps.
  await cdp(tabId, 'Emulation.setEmitTouchEventsForMouse', { enabled: e.touch, configuration: e.mobile ? 'mobile' : 'desktop' });
  await cdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: e.userAgent || '' });
  await cdp(tabId, 'Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-color-scheme', value: e.colorScheme || '' }],
  });
}

async function clearEmulation(tabId) {
  await cdp(tabId, 'Emulation.clearDeviceMetricsOverride');
  await cdp(tabId, 'Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp(tabId, 'Emulation.setEmitTouchEventsForMouse', { enabled: false });
  await cdp(tabId, 'Emulation.setUserAgentOverride', { userAgent: '' });
  await cdp(tabId, 'Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: '' }] });
}

function describeEmulation(e) {
  return `${e.device ? `${e.device} ` : ''}${e.width}x${e.height} @${e.deviceScaleFactor}x` +
    `${e.mobile ? ', mobile' : ''}${e.touch ? ', touch' : ''}${e.userAgent ? ', device UA' : ''}${e.colorScheme ? `, ${e.colorScheme}` : ''}`;
}

chrome.debugger.onDetach.addListener(({ tabId }) => attached.delete(tabId));
chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  frameLinks.delete(tabId);
  fileChoosers.delete(tabId);
  dialogNotes.delete(tabId);
  consoleLogs.delete(tabId);
  networkLogs.delete(tabId);
  if (emulations[tabId]) {
    delete emulations[tabId];
    saveEmulations();
  }
  const sessions = Object.keys(currentTabs).filter((s) => currentTabs[s] === tabId);
  for (const s of sessions) delete currentTabs[s];
  if (sessions.length) chrome.storage.session.set({ currentTabs });
});

const fmtArg = (a) =>
  a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : a.description ?? a.type;

// tabId -> { accept, promptText } while a call that passed `dialog` runs; default is accept.
const dialogPolicy = {};
const dialogNotes = new Map(); // tabId -> ["Dialog confirm("…") accepted"]
const fileChoosers = new Map(); // tabId -> { backendNodeId, mode } of the last intercepted chooser

function takeDialogNotes(tabId) {
  const notes = dialogNotes.get(tabId);
  if (!notes) return [];
  dialogNotes.delete(tabId);
  return notes;
}

function onDialog(tabId, p) {
  // alert / beforeunload can only be accepted meaningfully; confirm and prompt follow the policy.
  const policy = dialogPolicy[tabId] || { accept: true };
  const accept = p.type === 'alert' || p.type === 'beforeunload' ? true : policy.accept;
  const promptText = p.type === 'prompt' ? policy.promptText ?? p.defaultPrompt ?? '' : undefined;
  cdp(tabId, 'Page.handleJavaScriptDialog', { accept, promptText }).catch(() => {});
  const msg = p.message.length > 200 ? `${p.message.slice(0, 200)}…` : p.message;
  const answer = accept ? `accepted${p.type === 'prompt' ? ` with "${promptText}"` : ''}` : 'dismissed';
  const list = dialogNotes.get(tabId) || [];
  list.push(`Dialog ${p.type}("${msg}") was ${answer}.` +
    (p.type === 'confirm' || p.type === 'prompt' ? ' Pass dialog: "dismiss" (or promptText) on the action to answer differently.' : ''));
  dialogNotes.set(tabId, list);
}

chrome.debugger.onEvent.addListener(({ tabId }, method, p) => {
  if (method.startsWith('Network.')) return onNetworkEvent(tabId, method, p);
  if (method === 'Page.javascriptDialogOpening') return onDialog(tabId, p);
  if (method === 'Page.fileChooserOpened') {
    fileChoosers.set(tabId, { backendNodeId: p.backendNodeId, mode: p.mode });
    const list = dialogNotes.get(tabId) || [];
    list.push(`A file chooser opened (${p.mode === 'selectMultiple' ? 'multiple files' : 'one file'}); call upload_file { paths } to choose files.`);
    dialogNotes.set(tabId, list);
    return;
  }
  let entry;
  if (method === 'Runtime.consoleAPICalled') entry = { level: p.type, text: p.args.map(fmtArg).join(' ') };
  else if (method === 'Runtime.exceptionThrown')
    entry = { level: 'exception', text: p.exceptionDetails.exception?.description || p.exceptionDetails.text };
  else return;
  const list = consoleLogs.get(tabId) || [];
  list.push(entry);
  if (list.length > CONSOLE_LIMIT) list.shift();
  consoleLogs.set(tabId, list);
});

function onNetworkEvent(tabId, method, p) {
  let log = networkLogs.get(tabId);
  if (!log) networkLogs.set(tabId, (log = { seq: 0, byId: new Map(), byRequest: new Map() }));
  if (method === 'Network.requestWillBeSent') {
    const prev = log.byRequest.get(p.requestId);
    if (prev && p.redirectResponse) {
      // Redirects reuse the requestId: close out the hop and start a new entry.
      prev.status = p.redirectResponse.status;
      prev.responseHeaders = p.redirectResponse.headers;
      prev.end = p.timestamp;
      prev.redirectedTo = p.request.url;
    }
    const entry = {
      id: `n${++log.seq}`,
      requestId: p.requestId,
      method: p.request.method,
      url: p.request.url,
      type: p.type || 'Other',
      requestHeaders: p.request.headers,
      postData: p.request.postData,
      hasPostData: p.request.hasPostData,
      start: p.timestamp,
    };
    log.byId.set(entry.id, entry);
    log.byRequest.set(p.requestId, entry);
    if (log.byId.size > NETWORK_LIMIT) log.byId.delete(log.byId.keys().next().value);
    return;
  }
  const entry = log.byRequest.get(p.requestId);
  if (!entry) return;
  if (method === 'Network.responseReceived') {
    entry.status = p.response.status;
    entry.statusText = p.response.statusText;
    entry.responseHeaders = p.response.headers;
    entry.mimeType = p.response.mimeType;
    entry.cached = p.response.fromDiskCache || p.response.fromServiceWorker;
  } else if (method === 'Network.requestWillBeSentExtraInfo') {
    // Carries the headers actually sent, including cookies.
    entry.requestHeaders = { ...entry.requestHeaders, ...p.headers };
  } else if (method === 'Network.loadingFinished') {
    entry.end = p.timestamp;
    entry.size = p.encodedDataLength;
  } else if (method === 'Network.loadingFailed') {
    entry.end = p.timestamp;
    entry.error = p.canceled ? 'canceled' : p.blockedReason ? `blocked: ${p.blockedReason}` : p.errorText;
  }
}

const SECRET_HEADERS = /^(cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token|x-csrf-token)$/i;

function fmtHeaders(headers = {}, showSecrets) {
  return Object.entries(headers)
    .map(([k, v]) => `  ${k}: ${!showSecrets && SECRET_HEADERS.test(k) ? `<${String(v).length} chars hidden>` : v}`)
    .join('\n');
}

function fmtSize(bytes) {
  if (bytes == null) return '';
  return bytes < 1024 ? `${bytes}B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)}KB` : `${(bytes / 1048576).toFixed(1)}MB`;
}

function clip(s, max) {
  return s.length > max ? `${s.slice(0, max)}\n… truncated (${s.length} chars total)` : s;
}

async function inPage(tabId, func, ...args) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  const out = res?.result;
  if (out?.error) throw new Error(out.error);
  return out;
}

function waitLoad(tabId, timeout = 20000) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeout);
    function listener(id, info) {
      if (id === tabId && info.status === 'complete') done();
    }
    function done() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// After an input event: if it started a navigation, wait for the new page.
async function settle(tabId) {
  await sleep(120);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab?.status === 'loading') await waitLoad(tabId, 10000);
}

// Refs: "e12" is in the top frame, "f5e12" is e12 in frame 5 (an iframe).
function parseRef(ref) {
  const m = /^(?:f(\d+))?(e\d+)$/.exec(String(ref));
  if (!m) throw new Error(`Bad ref "${ref}"; use a ref from snapshot, like e12 or f3e5`);
  return { frameId: m[1] ? Number(m[1]) : 0, local: m[2] };
}

async function inFrame(tabId, frameId, func, ...args) {
  let res;
  try {
    [res] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func, args });
  } catch (e) {
    if (frameId && /frame|No tab/i.test(e.message)) throw new Error(`Frame ${frameId} is gone; take a new snapshot`);
    throw e;
  }
  const out = res?.result;
  if (out?.error) throw new Error(out.error);
  return out;
}

// tabId -> Map(frameId -> token). A token "P.n" names the n-th iframe element of frame P,
// recorded by the last snapshot; it is how a child frame's coordinates are mapped to the tab.
const frameLinks = new Map();

function frameChain(tabId, frameId) {
  const chain = []; // [{ parent, token }] from the frame up to the top
  const links = frameLinks.get(tabId);
  for (let f = frameId; f !== 0; ) {
    const token = links?.get(f);
    if (!token) throw new Error(`Frame ${f} is not linked to its iframe; take a new snapshot`);
    const parent = Number(token.split('.')[0]);
    chain.push({ parent, token });
    f = parent;
  }
  return chain;
}

// Map a point in a frame to tab viewport coordinates, checking each iframe is not covered.
async function toTabPoint(tabId, frameId, pt, check) {
  for (const { parent, token } of frameChain(tabId, frameId)) {
    pt = await inFrame(tabId, parent, pageFrameOffset, token, pt.x, pt.y, check);
  }
  return pt;
}

// Viewport point for a ref, scrolled into view. With check, fails if the element is disabled
// or covered at every point tried (agent-browser style), instead of clicking whatever is on top.
async function locate(tabId, ref, check = false) {
  const { frameId, local } = parseRef(ref);
  // Bring the iframes into view first so the element's own scroll isn't undone.
  if (frameId) {
    for (const { parent, token } of frameChain(tabId, frameId).reverse()) {
      await inFrame(tabId, parent, pageFrameIntoView, token);
    }
  }
  const pt = await inFrame(tabId, frameId, pageLocate, local, check);
  return toTabPoint(tabId, frameId, pt, check);
}

async function rectOf(tabId, ref) {
  const { frameId, local } = parseRef(ref);
  const r = await inFrame(tabId, frameId, pageRect, local);
  const tl = await toTabPoint(tabId, frameId, { x: r.x, y: r.y }, false);
  return { x: tl.x, y: tl.y, width: r.width, height: r.height };
}

// Outline of every frame, stitched so each iframe's content sits under its iframe line.
async function snapshotFrames(tabId, opts) {
  const root = opts.ref ? parseRef(opts.ref) : { frameId: 0, local: null };
  const listened = await chrome.scripting
    .executeScript({ target: { tabId, allFrames: true }, func: pageFrameListen })
    .catch(() => [{ frameId: 0 }]);
  const frameIds = listened.map((r) => r.frameId);
  const outlines = new Map();
  await Promise.all(
    frameIds.map(async (frameId) => {
      const args = { ...opts, frameId, ref: frameId === root.frameId ? root.local : null };
      try {
        outlines.set(frameId, await inFrame(tabId, frameId, pageSnapshot, args));
      } catch (e) {
        if (frameId === root.frameId) throw e;
      }
    }),
  );
  const hasFrames = [...outlines.values()].some((o) => o.lines.some((l) => l.includes('\u0001')));
  const links = new Map();
  if (hasFrames) {
    await sleep(40); // let the tokens posted to child frames arrive
    const tokens = await chrome.scripting
      .executeScript({ target: { tabId, allFrames: true }, func: () => window.__ccMyToken ?? null })
      .catch(() => []);
    for (const t of tokens) if (t.result && t.frameId) links.set(t.frameId, t.result);
  }
  frameLinks.set(tabId, links);
  const byToken = new Map([...links].map(([f, t]) => [t, f]));
  let truncated = false;
  const expand = (frameId, indent, seen) => {
    const o = outlines.get(frameId);
    if (!o) return [`${indent}(frame content not available)`];
    truncated ||= o.truncated;
    return o.lines.flatMap((line) => {
      const i = line.indexOf('\u0001');
      if (i < 0) return [indent + line];
      const child = byToken.get(line.slice(i + 1));
      const pad = indent + line.slice(0, i);
      if (child == null || seen.has(child)) return [`${pad}(frame content not available)`];
      return expand(child, pad, new Set(seen).add(child));
    });
  };
  const top = outlines.get(root.frameId);
  let body = expand(root.frameId, '', new Set([root.frameId])).join('\n');
  if (body.length > opts.maxChars) {
    body = body.slice(0, opts.maxChars);
    truncated = true;
  }
  return `${top.header}${opts.ref ? `Scope: ${opts.ref}\n` : ''}\n${body || '(no matching elements)'}` +
    `${truncated ? '\n… truncated; use viewportOnly, snapshot { ref } or a larger maxChars' : ''}`;
}

function overlay(tabId, cmd) {
  if (!SHOW_OVERLAY) return Promise.resolve();
  return chrome.scripting.executeScript({ target: { tabId }, func: pageOverlay, args: [cmd] }).catch(() => {});
}

// Glide the simulated cursor to (x, y) and give it time to arrive before acting there.
async function moveCursor(tabId, x, y) {
  if (!SHOW_OVERLAY) return;
  await overlay(tabId, { type: 'move', x, y });
  await sleep(180);
}

async function mouseClick(tabId, x, y, button = 'left', count = 1, modifiers = 0) {
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers });
  for (let i = 1; i <= count; i++) {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i, modifiers });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i, modifiers });
  }
}

// "Shift", "Meta+Shift", "Ctrl+Alt" -> CDP modifier bitmask.
function parseModifiers(s) {
  if (!s) return 0;
  let bits = 0;
  for (const m of s.split(/[+\s]+/).filter(Boolean)) {
    const key = Object.keys(MODIFIERS).find((k) => k.toLowerCase() === m.toLowerCase());
    if (!key) throw new Error(`Unknown modifier "${m}"; use Shift, Ctrl, Alt, Meta (Cmd)`);
    bits |= MODIFIERS[key];
  }
  return bits;
}

// Resolve a point from { ref } or { x, y } (keys may be prefixed, e.g. toRef / toX / toY).
async function pointOf(tabId, ref, x, y, what) {
  if (ref) return locate(tabId, ref);
  if (x == null || y == null) throw new Error(`Provide ${what}`);
  return { x, y };
}

// Drag with the mouse. Pointer/mouse-event UIs (sliders, sortable lists, canvases) follow the moves;
// HTML5 draggable elements are intercepted and their drag data is dropped on the target.
async function mouseDrag(tabId, from, to, steps) {
  let intercepted = null;
  const onEvent = (src, method, p) => {
    if (src.tabId === tabId && method === 'Input.dragIntercepted') intercepted = p.data;
  };
  chrome.debugger.onEvent.addListener(onEvent);
  await cdp(tabId, 'Input.setInterceptDrags', { enabled: true }).catch(() => {});
  try {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1 });
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps;
      const y = from.y + ((to.y - from.y) * i) / steps;
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
      if (SHOW_OVERLAY && i % 3 === 0) overlay(tabId, { type: 'move', x, y });
      await sleep(16);
      if (intercepted) break;
    }
    if (intercepted) {
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await cdp(tabId, 'Input.dispatchDragEvent', { type, x: to.x, y: to.y, data: intercepted });
      }
    }
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', clickCount: 1 });
  } finally {
    chrome.debugger.onEvent.removeListener(onEvent);
    await cdp(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
  }
  return !!intercepted;
}

const KEYS = {
  Enter: [13, '\r'], Tab: [9], Backspace: [8], Delete: [46], Escape: [27],
  ArrowUp: [38], ArrowDown: [40], ArrowLeft: [37], ArrowRight: [39],
  Home: [36], End: [35], PageUp: [33], PageDown: [34], Space: [32, ' '],
};
const MODIFIERS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Command: 4, Shift: 8 };
// macOS ignores editing shortcuts sent via CDP unless the command is named.
const EDIT_COMMANDS = { a: ['selectAll'], c: ['copy'], v: ['paste'], x: ['cut'], z: ['undo'] };

async function pressKey(tabId, combo) {
  const parts = combo.split('+');
  let key = parts.pop();
  let modifiers = 0;
  for (const m of parts) {
    if (!(m in MODIFIERS)) throw new Error(`Unknown modifier "${m}" in "${combo}"`);
    modifiers |= MODIFIERS[m];
  }
  let keyCode, keyText, code;
  if (KEYS[key]) {
    [keyCode, keyText] = KEYS[key];
    code = key;
    if (key === 'Space') key = ' ';
  } else if (key.length === 1) {
    const upper = key.toUpperCase();
    keyCode = upper.charCodeAt(0);
    code = /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(key) ? `Digit${key}` : undefined;
    keyText = key;
  } else {
    throw new Error(`Unknown key "${key}"`);
  }
  const shortcut = modifiers & (MODIFIERS.Alt | MODIFIERS.Control | MODIFIERS.Meta);
  if (shortcut) keyText = undefined;
  const base = { modifiers, key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  await cdp(tabId, 'Input.dispatchKeyEvent', {
    ...base,
    type: keyText ? 'keyDown' : 'rawKeyDown',
    text: keyText,
    unmodifiedText: keyText,
    commands: shortcut ? EDIT_COMMANDS[key.toLowerCase()] : undefined,
  });
  await cdp(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// region: { x, y, width, height } in viewport CSS px -> zoomed crop at the screen's full resolution.
async function captureViewport(tab, region) {
  const { cssLayoutViewport: vp, cssVisualViewport: vv } = await cdp(tab.id, 'Page.getLayoutMetrics');
  if (region) return captureRegion(tab, region, vp, vv);
  // Keep the glow and cursor out of what the agent sees.
  await overlay(tab.id, { type: 'conceal' });
  let shot;
  try {
    shot = await Promise.race([
      cdp(tab.id, 'Page.captureScreenshot', { format: 'jpeg', quality: 80 }),
      sleep(8000).then(() => {
        throw new Error('Screenshot timed out: the tab is not painting (its window may be minimized). Ask the user to restore it, or use snapshot.');
      }),
    ]);
  } finally {
    overlay(tab.id, { type: 'reveal' });
  }
  const w = Math.round(vp.clientWidth);
  const h = Math.round(vp.clientHeight);
  let data = shot.data;
  const bitmap = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${data}`)).blob());
  if (bitmap.width !== w) {
    // Retina captures are 2x; resize to CSS pixels so coordinates match click x/y.
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
    data = await blobToBase64(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 }));
  }
  return {
    content: [
      { type: 'image', data, mimeType: 'image/jpeg' },
      { type: 'text', text: `Viewport ${w}x${h} CSS px of ${tab.url}` },
    ],
  };
}

async function captureRegion(tab, r, vp, vv) {
  const x0 = Math.max(0, r.x);
  const y0 = Math.max(0, r.y);
  const x1 = Math.min(vp.clientWidth, r.x + r.width);
  const y1 = Math.min(vp.clientHeight, r.y + r.height);
  if (x1 - x0 < 1 || y1 - y0 < 1) throw new Error('The region is outside the viewport');
  // Small regions are scaled up so detail stays readable (up to 4x, capped at ~1600px wide).
  const { result } = await cdp(tab.id, 'Runtime.evaluate', { expression: 'devicePixelRatio', returnByValue: true });
  const dpr = result.value || 1;
  const scale = Math.max(1, Math.min(4, 1600 / ((x1 - x0) * dpr)));
  await overlay(tab.id, { type: 'conceal' });
  let shot;
  try {
    shot = await Promise.race([
      cdp(tab.id, 'Page.captureScreenshot', {
        format: 'png',
        // Clip is in document coordinates.
        clip: { x: vv.pageX + x0, y: vv.pageY + y0, width: x1 - x0, height: y1 - y0, scale },
      }),
      sleep(8000).then(() => {
        throw new Error('Screenshot timed out: the tab is not painting (its window may be minimized).');
      }),
    ]);
  } finally {
    overlay(tab.id, { type: 'reveal' });
  }
  const zoom = Math.round(scale * dpr * 10) / 10;
  return {
    content: [
      { type: 'image', data: shot.data, mimeType: 'image/png' },
      {
        type: 'text',
        text: `Region (${Math.round(x0)}, ${Math.round(y0)})-(${Math.round(x1)}, ${Math.round(y1)}) of the viewport at ${zoom}x zoom. ` +
          'Pixel coordinates in this image do not map to click x/y; add the region origin after dividing by the zoom.',
      },
    ],
  };
}

function normalizeUrl(url) {
  return /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
}

// --------------------------------------------------------------------- tools

const TOOLS = {
  async tabs_list(p) {
    const tabs = await chrome.tabs.query({});
    const groupNames = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g.title || '(unnamed)']));
    const lines = tabs.map(
      (t) =>
        `${t.id === currentTab(p) ? '*' : ' '} ${t.id}  ${t.title || '(no title)'}  ${t.url || ''}` +
        `${t.active ? '  [active]' : ''}${groupNames.has(t.groupId) ? `  [group: ${groupNames.get(t.groupId)}]` : ''}` +
        `${t.windowId === ccWindowId ? '  [window: cc-in-chrome]' : ''}`,
    );
    return text(lines.join('\n') || 'No tabs');
  },

  async tab_new(p) {
    let tab;
    if (p.newWindow) {
      // In cc-in-chrome's own unfocused window the tab can be active (it paints, animates and screenshots
      // without flashing) while the user's window keeps focus.
      const { window, blankTab } = await ccWindow();
      tab = blankTab ?? (await chrome.tabs.create({ windowId: window.id, url: 'about:blank', active: true }));
      if (p.activate) await chrome.windows.update(window.id, { focused: true });
    } else {
      // Opened in the background: the user keeps working where they are.
      tab = await chrome.tabs.create({ url: 'about:blank', active: !!p.activate });
    }
    setCurrentTab(p, tab.id);
    await addToGroup(tab);
    if (p.url) {
      // Attach before loading so network and console capture include the page's first requests.
      await attach(tab.id).catch(() => {});
      const loaded = waitLoad(tab.id);
      await chrome.tabs.update(tab.id, { url: normalizeUrl(p.url) });
      await loaded;
    }
    const t = await chrome.tabs.get(tab.id);
    return text(`Opened tab ${t.id}: ${t.title} (${t.url || t.pendingUrl})`);
  },

  async tab_select(p) {
    // Only switches which tab this session acts on; it doesn't bring the tab to the front.
    const tab = await chrome.tabs.get(p.tabId);
    setCurrentTab(p, tab.id);
    if (p.group) await addToGroup(tab);
    if (p.activate) await chrome.tabs.update(tab.id, { active: true });
    return text(`Current tab is ${tab.id}: ${tab.title}`);
  },

  async tab_close(p) {
    const tab = await resolveTab(p);
    await chrome.tabs.remove(tab.id);
    return text(`Closed tab ${tab.id}`);
  },

  async navigate(p) {
    // With no tab of its own yet, open one in the cc-in-chrome group instead of taking over the user's tab.
    if (p.tabId == null && currentTab(p) == null &&!['back', 'forward', 'reload'].includes(p.url)) {
      return TOOLS.tab_new(p);
    }
    const tab = await resolveTab(p);
    await attach(tab.id).catch(() => {}); // capture the new page's requests from the start
    const loaded = waitLoad(tab.id);
    if (p.url === 'back') await chrome.tabs.goBack(tab.id);
    else if (p.url === 'forward') await chrome.tabs.goForward(tab.id);
    else if (p.url === 'reload') await chrome.tabs.reload(tab.id);
    else await chrome.tabs.update(tab.id, { url: normalizeUrl(p.url) });
    await loaded;
    const t = await chrome.tabs.get(tab.id);
    return text(`Loaded: ${t.title} (${t.url})`);
  },

  async snapshot(p) {
    const tab = await resolveTab(p);
    return text(await snapshotFrames(tab.id, {
      ref: p.ref || null,
      mode: p.mode || 'interactive',
      viewportOnly: !!p.viewportOnly,
      maxChars: p.maxChars || 20000,
    }));
  },

  async click(p) {
    const tab = await resolveTab(p);
    await attach(tab.id);
    let { x, y } = p;
    if (p.ref) ({ x, y } = await locate(tab.id, p.ref, !p.force));
    if (x == null || y == null) throw new Error('Provide ref, or x and y');
    await moveCursor(tab.id, x, y);
    const modifiers = parseModifiers(p.modifiers);
    await mouseClick(tab.id, x, y, p.button || 'left', p.double ? 2 : 1, modifiers);
    overlay(tab.id, { type: 'click', x, y });
    await settle(tab.id);
    return text(`Clicked ${p.ref || `(${Math.round(x)}, ${Math.round(y)})`}${p.modifiers ? ` with ${p.modifiers}` : ''}`);
  },

  async hover(p) {
    const tab = await resolveTab(p);
    await attach(tab.id);
    const { x, y } = await pointOf(tab.id, p.ref, p.x, p.y, 'ref, or x and y');
    await moveCursor(tab.id, x, y);
    await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await sleep(p.ms ?? 300); // let hover menus and tooltips open
    return text(`Hovering ${p.ref || `(${Math.round(x)}, ${Math.round(y)})`}. Take a snapshot to see what opened.`);
  },

  async drag(p) {
    const tab = await resolveTab(p);
    await attach(tab.id);
    const from = await pointOf(tab.id, p.ref, p.x, p.y, 'the start: ref, or x and y');
    const to = await pointOf(tab.id, p.toRef, p.toX, p.toY, 'the end: toRef, or toX and toY');
    // Locating the target may scroll it into view; locate the source again so both are on screen.
    const start = p.ref && p.toRef ? await locate(tab.id, p.ref) : from;
    await moveCursor(tab.id, start.x, start.y);
    const html5 = await mouseDrag(tab.id, start, to, Math.max(5, Math.min(40, p.steps ?? 15)));
    overlay(tab.id, { type: 'click', x: to.x, y: to.y });
    await settle(tab.id);
    const end = p.toRef || `(${Math.round(to.x)}, ${Math.round(to.y)})`;
    return text(`Dragged ${p.ref || `(${Math.round(start.x)}, ${Math.round(start.y)})`} to ${end}${html5 ? ' (HTML5 drag and drop)' : ''}`);
  },

  async upload_file(p) {
    const tab = await resolveTab(p);
    await attach(tab.id);
    if (!p.paths?.length) throw new Error('Provide paths: absolute paths of local files');
    let target;
    if (p.ref) {
      // The ref may be the visible "Upload" button or label; find its file input.
      const token = `u${Date.now()}`;
      if (parseRef(p.ref).frameId) {
        throw new Error('That upload field is in an iframe: click its upload button, then call upload_file without ref.');
      }
      const found = await inPage(tab.id, pageMarkFileInput, p.ref, token);
      const { root } = await cdp(tab.id, 'DOM.getDocument', { depth: 0 });
      const { nodeId } = await cdp(tab.id, 'DOM.querySelector', { nodeId: root.nodeId, selector: `[data-cc-upload="${token}"]` });
      inPage(tab.id, (t) => document.querySelector(`[data-cc-upload="${t}"]`)?.removeAttribute('data-cc-upload'), token).catch(() => {});
      if (!nodeId) throw new Error(`Could not reach the file input for ${p.ref} (it may be in a shadow root); click it, then call upload_file without ref.`);
      target = { nodeId, multiple: found.multiple };
    } else {
      const chooser = fileChoosers.get(tab.id);
      if (!chooser) throw new Error('No file chooser is open. Pass the ref of the file input or upload button, or click the upload button first.');
      target = { backendNodeId: chooser.backendNodeId, multiple: chooser.mode === 'selectMultiple' };
      fileChoosers.delete(tab.id);
    }
    if (p.paths.length > 1 && !target.multiple) throw new Error('This input accepts one file; pass a single path.');
    const { multiple, ...node } = target;
    await cdp(tab.id, 'DOM.setFileInputFiles', { files: p.paths, ...node });
    await settle(tab.id);
    return text(`Set ${p.paths.length} file(s): ${p.paths.map((f) => f.split('/').pop()).join(', ')}`);
  },

  async batch(p) {
    if (!Array.isArray(p.actions) || !p.actions.length) throw new Error('Provide actions: [{ tool, args }]');
    const content = [];
    for (const [i, a] of p.actions.entries()) {
      if (a.tool === 'batch') throw new Error('batch cannot contain batch');
      const params = { tabId: p.tabId, ...a.args, _session: p._session };
      let res;
      try {
        res = await runTool(a.tool, params);
      } catch (e) {
        content.push({ type: 'text', text: `[${i + 1}] ${a.tool}: Error: ${e?.message || e}` });
        if (!p.continueOnError) {
          content.push({ type: 'text', text: `Stopped; ${p.actions.length - i - 1} action(s) not run.` });
          return { content, isError: true };
        }
        continue;
      }
      for (const c of res.content || []) {
        content.push(c.type === 'text' ? { type: 'text', text: `[${i + 1}] ${a.tool}: ${c.text}` } : c);
      }
      const notes = takeDialogNotes(params.tabId ?? currentTab(params));
      if (notes.length) content.push({ type: 'text', text: notes.join('\n') });
    }
    return { content: content.length ? joinText(content) : [{ type: 'text', text: 'Done' }] };
  },

  async fill(p) {
    const tab = await resolveTab(p);
    const fields = p.fields || [{ ref: p.ref, value: p.value }];
    if (!fields.every((f) => f.ref)) throw new Error('Provide ref and value, or fields');
    // Fields may live in different frames; fill each frame's fields in one call.
    const byFrame = new Map();
    fields.forEach((f, i) => {
      const { frameId, local } = parseRef(f.ref);
      if (!byFrame.has(frameId)) byFrame.set(frameId, []);
      byFrame.get(frameId).push({ i, ref: local, shown: f.ref, value: f.value });
    });
    const results = [];
    for (const [frameId, list] of byFrame) {
      const out = await inFrame(tab.id, frameId, pageFill, list.map(({ ref, value }) => ({ ref, value })));
      list.forEach((f, k) => (results[f.i] = out[k].replace(f.ref, f.shown)));
    }
    return text(results.join('\n'));
  },

  async type(p) {
    const tab = await resolveTab(p);
    await attach(tab.id);
    if (p.ref) {
      const { x, y } = await locate(tab.id, p.ref, !p.force);
      await moveCursor(tab.id, x, y);
      await mouseClick(tab.id, x, y);
      overlay(tab.id, { type: 'click', x, y });
    }
    if (p.clear) await inFrame(tab.id, p.ref ? parseRef(p.ref).frameId : 0, pageSelectFocused);
    await cdp(tab.id, 'Input.insertText', { text: p.text });
    if (p.submit) {
      await pressKey(tab.id, 'Enter');
      await settle(tab.id);
    }
    return text(`Typed ${p.text.length} chars${p.ref ? ` into ${p.ref}` : ''}${p.submit ? ' and pressed Enter' : ''}`);
  },

  async press_key(p) {
    const tab = await resolveTab(p);
    await attach(tab.id);
    for (const combo of p.keys.trim().split(/\s+/)) await pressKey(tab.id, combo);
    await settle(tab.id);
    return text(`Pressed ${p.keys}`);
  },

  async scroll(p) {
    const tab = await resolveTab(p);
    let x, y;
    if (p.ref) {
      ({ x, y } = await locate(tab.id, p.ref));
      if (!p.direction) return text(`Scrolled ${p.ref} into view`);
    } else {
      const vp = await inPage(tab.id, () => ({ w: innerWidth, h: innerHeight }));
      x = vp.w / 2;
      y = vp.h / 2;
    }
    await attach(tab.id);
    const px = (p.amount ?? 5) * 100;
    const dir = p.direction || 'down';
    await cdp(tab.id, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y,
      deltaX: dir === 'left' ? -px : dir === 'right' ? px : 0,
      deltaY: dir === 'up' ? -px : dir === 'down' ? px : 0,
    });
    await sleep(150);
    const pos = await inPage(tab.id, () => ({ y: Math.round(scrollY), h: document.documentElement.scrollHeight, vh: innerHeight }));
    return text(`Scrolled ${dir}. Page position ${pos.y}/${pos.h - pos.vh}px`);
  },

  async screenshot(p) {
    const tab = await resolveTab(p);
    await attach(tab.id);
    let region = null;
    if (p.ref) {
      region = await rectOf(tab.id, p.ref);
      const pad = p.padding ?? 8;
      region = { x: region.x - pad, y: region.y - pad, width: region.width + 2 * pad, height: region.height + 2 * pad };
    } else if (p.region) {
      const [x0, y0, x1, y1] = p.region;
      if ([x0, y0, x1, y1].some((v) => typeof v !== 'number') || x1 <= x0 || y1 <= y0) {
        throw new Error('region must be [x0, y0, x1, y1] with x1 > x0 and y1 > y0');
      }
      region = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    }
    // Background tabs don't paint, so capturing one would hang. Bring it forward just for the
    // capture and hand the window straight back to the tab the user was on.
    let restoreTabId = null;
    if (!tab.active) {
      const [userTab] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      restoreTabId = userTab?.id ?? null;
      await chrome.tabs.update(tab.id, { active: true });
      await sleep(150);
    }
    try {
      return await captureViewport(tab, region);
    } finally {
      if (restoreTabId != null) chrome.tabs.update(restoreTabId, { active: true }).catch(() => {});
    }
  },

  async get_text(p) {
    const tab = await resolveTab(p);
    return text(await inPage(tab.id, pageText, p.selector || null, p.maxChars || 30000));
  },

  async evaluate(p) {
    const tab = await resolveTab(p);
    await attach(tab.id);
    const r = await cdp(tab.id, 'Runtime.evaluate', {
      expression: p.code, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    const v = r.result.value;
    if (v === undefined) return text(r.result.description ?? 'undefined');
    return text(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  },

  async console_logs(p) {
    const tab = await resolveTab(p);
    const firstTime = !attached.has(tab.id);
    await attach(tab.id);
    let list = consoleLogs.get(tab.id) || [];
    if (p.pattern) {
      const re = new RegExp(p.pattern, 'i');
      list = list.filter((e) => re.test(e.text));
    }
    list = list.slice(-(p.limit || 100));
    if (p.clear) consoleLogs.delete(tab.id);
    const out = list.map((e) => `[${e.level}] ${e.text}`).join('\n');
    return text(out || (firstTime ? 'Started capturing console for this tab; call again after reproducing.' : 'No console messages'));
  },

  async network_requests(p) {
    const tab = await resolveTab(p);
    const firstTime = !attached.has(tab.id);
    await attach(tab.id);
    const log = networkLogs.get(tab.id);
    let list = log ? [...log.byId.values()] : [];
    if (!p.all && !p.type) list = list.filter((e) => ['Fetch', 'XHR', 'Document', 'EventSource', 'WebSocket'].includes(e.type));
    if (p.type) list = list.filter((e) => e.type.toLowerCase() === p.type.toLowerCase());
    if (p.pattern) {
      const re = new RegExp(p.pattern, 'i');
      list = list.filter((e) => re.test(e.url));
    }
    if (p.failed) list = list.filter((e) => e.error || e.status >= 400);
    list = list.slice(-(p.limit || 50));
    if (p.clear && log) {
      log.byId.clear();
      log.byRequest.clear();
    }
    const lines = list.map((e) => {
      const status = e.error ? `ERR(${e.error})` : e.status ?? 'pending';
      const ms = e.end != null ? `${Math.round((e.end - e.start) * 1000)}ms` : '';
      const extra = [ms, fmtSize(e.size), e.cached ? 'cached' : '', e.redirectedTo ? `-> ${e.redirectedTo}` : '']
        .filter(Boolean)
        .join(', ');
      return `${e.id} ${e.method} ${status} ${e.type} ${clip(e.url, 300)}${extra ? `  (${extra})` : ''}`;
    });
    if (lines.length) return text(`${lines.join('\n')}\n\nUse network_request { id } for headers and bodies.`);
    return text(
      firstTime
        ? 'Started capturing network for this tab. Reproduce the action (or navigate { url: "reload" }) and call again.'
        : 'No matching requests' + (p.all ? '' : ' (only fetch/xhr/document shown; pass all: true for scripts, images, …)'),
    );
  },

  async network_request(p) {
    const tab = await resolveTab(p);
    const entry = networkLogs.get(tab.id)?.byId.get(p.id);
    if (!entry) throw new Error(`No request ${p.id} on this tab; list them with network_requests`);
    const max = p.maxBodyChars || 20000;
    const out = [
      `${entry.method} ${entry.url}`,
      `Status: ${entry.error ? `failed (${entry.error})` : `${entry.status ?? 'pending'} ${entry.statusText || ''}`}  Type: ${entry.type}` +
        `${entry.mimeType ? `  MIME: ${entry.mimeType}` : ''}${entry.end != null ? `  Time: ${Math.round((entry.end - entry.start) * 1000)}ms` : ''}`,
      '',
      'Request headers:',
      fmtHeaders(entry.requestHeaders, p.showSecrets),
    ];
    let postData = entry.postData;
    if (!postData && entry.hasPostData) {
      postData = (await cdp(tab.id, 'Network.getRequestPostData', { requestId: entry.requestId }).catch(() => null))?.postData;
    }
    if (postData) out.push('', 'Request body:', clip(postData, max));
    if (entry.responseHeaders) out.push('', 'Response headers:', fmtHeaders(entry.responseHeaders, p.showSecrets));
    if (entry.status != null && !entry.redirectedTo && p.body !== false) {
      const body = await cdp(tab.id, 'Network.getResponseBody', { requestId: entry.requestId }).catch((e) => ({ error: e.message }));
      if (body.error) out.push('', `Response body: unavailable (${body.error})`);
      else if (body.base64Encoded && !/json|text|xml|javascript|html/i.test(entry.mimeType || '')) {
        out.push('', `Response body: binary ${entry.mimeType || ''}, ${fmtSize(Math.floor((body.body.length * 3) / 4))}`);
      } else {
        let b = body.base64Encoded ? new TextDecoder().decode(Uint8Array.from(atob(body.body), (c) => c.charCodeAt(0))) : body.body;
        if (/json/i.test(entry.mimeType || '')) {
          try { b = JSON.stringify(JSON.parse(b), null, 2); } catch {}
        }
        out.push('', 'Response body:', clip(b, max));
      }
    }
    return text(out.join('\n'));
  },

  async emulate(p) {
    const tab = await resolveTab(p);
    await attach(tab.id);
    if (p.device === 'off' || p.reset) {
      await clearEmulation(tab.id);
      delete emulations[tab.id];
      saveEmulations();
      return text('Emulation off: the tab uses the window size again. Reload if the site picked its layout from the user agent.');
    }
    const hasChange = ['device', 'width', 'height', 'deviceScaleFactor', 'mobile', 'touch', 'userAgent', 'landscape', 'colorScheme']
      .some((k) => p[k] !== undefined);
    if (!hasChange) {
      const cur = emulations[tab.id];
      return text(cur ? `Emulating ${describeEmulation(cur)}` : 'No emulation; the tab uses the window size.');
    }
    let base = emulations[tab.id] || {};
    if (p.device) {
      const preset = DEVICES[p.device];
      if (!preset) throw new Error(`Unknown device "${p.device}". Presets: ${Object.keys(DEVICES).join(', ')}; or pass width/height.`);
      base = { device: p.device, ...preset, touch: preset.mobile };
    }
    const e = {
      ...base,
      width: p.width ?? base.width,
      height: p.height ?? base.height,
      deviceScaleFactor: p.deviceScaleFactor ?? base.deviceScaleFactor ?? 1,
      mobile: p.mobile ?? base.mobile ?? false,
      userAgent: p.userAgent ?? base.userAgent,
      colorScheme: p.colorScheme ?? base.colorScheme,
    };
    e.touch = p.touch ?? base.touch ?? e.mobile;
    if (!e.width || !e.height) throw new Error('Pass a device preset, or both width and height.');
    if (p.device === undefined && (p.width !== undefined || p.height !== undefined)) delete e.device;
    if (p.landscape !== undefined && p.landscape !== e.width > e.height) [e.width, e.height] = [e.height, e.width];
    await applyEmulation(tab.id, e);
    emulations[tab.id] = e;
    saveEmulations();
    return text(
      `Emulating ${describeEmulation(e)} on tab ${tab.id}. Media queries apply now` +
        `${e.userAgent ? '; navigate { url: "reload" } if the site chooses its layout from the user agent' : ''}.`,
    );
  },

  async wait_for(p) {
    const tab = await resolveTab(p);
    if (!p.text) {
      await sleep(p.ms ?? 1000);
      return text(`Waited ${p.ms ?? 1000}ms`);
    }
    const deadline = Date.now() + (p.timeout ?? 10000);
    while (Date.now() < deadline) {
      const found = await chrome.scripting
        .executeScript({ target: { tabId: tab.id, allFrames: true }, func: (t) => !!document.body?.innerText.includes(t), args: [p.text] })
        .then((rs) => rs.some((r) => r.result))
        .catch(() => false);
      if (found) return text(`Found "${p.text}"`);
      await sleep(250);
    }
    throw new Error(`"${p.text}" did not appear within ${p.timeout ?? 10000}ms`);
  },
};

// ------------------------------------------------------- injected page code
// These run inside the page (extension isolated world) and must be self-contained.
// Refs live on window.__cc, which persists in the isolated world between calls.

function pageSnapshot(opts) {
  const S = (window.__cc ||= { n: 0, ids: new WeakMap(), els: new Map() });
  const refOf = (el) => {
    let id = S.ids.get(el);
    if (!id) {
      id = `e${++S.n}`;
      S.ids.set(el, id);
      S.els.set(id, new WeakRef(el));
    }
    return id;
  };
  const clean = (s, n = 80) => {
    s = (s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? `${s.slice(0, n)}…` : s;
  };

  const INTERACTIVE = new Set([
    'link', 'button', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'slider', 'spinbutton',
    'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'file', 'clickable',
  ]);
  // Roles whose text is already in their name, so their subtree isn't listed.
  const LEAF = new Set([
    'link', 'button', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'slider', 'spinbutton', 'switch',
    'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'file', 'heading', 'img',
  ]);
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'svg']);
  const prefix = opts.frameId ? `f${opts.frameId}` : '';
  // Give each iframe a token and tell its document; the extension uses it to stitch the frame's
  // outline in here and to map the frame's coordinates.
  S.frameTokens ||= new WeakMap();
  S.frames ||= new Map();
  S.fn ||= 0;
  const tagFrame = (el) => {
    let token = S.frameTokens.get(el);
    if (!token) {
      token = `${opts.frameId}.${++S.fn}`;
      S.frameTokens.set(el, token);
    }
    S.frames.set(token, new WeakRef(el));
    try {
      el.contentWindow?.postMessage({ __ccFrameToken: token }, '*');
    } catch {}
    return token;
  };
  const INPUT_ROLES = {
    checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', image: 'button',
    range: 'slider', file: 'file', search: 'searchbox', number: 'spinbutton',
  };
  const LANDMARKS = { NAV: 'navigation', MAIN: 'main', FORM: 'form', DIALOG: 'dialog', HEADER: 'banner', FOOTER: 'contentinfo', ASIDE: 'complementary' };

  const roleOf = (el, style, parentPointer) => {
    const explicit = el.getAttribute('role');
    if (explicit && explicit !== 'presentation' && explicit !== 'none') return explicit.split(' ')[0];
    const tag = el.tagName;
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : null;
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'INPUT') return el.type === 'hidden' ? null : INPUT_ROLES[el.type] || 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (/^H[1-6]$/.test(tag)) return 'heading';
    if (tag === 'IMG') return el.alt ? 'img' : null;
    if (LANDMARKS[tag]) return LANDMARKS[tag];
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'textbox';
    // Divs with click handlers: pointer cursor that doesn't just inherit from the parent.
    if (el.hasAttribute('onclick') || (style.cursor === 'pointer' && !parentPointer)) return 'clickable';
    return null;
  };

  const nameOf = (el) => {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const t = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
      if (t.trim()) return clean(t);
    }
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    if (el.labels?.length) {
      // Wrapping labels contain the control itself (e.g. a select's options); drop it from the name.
      const label = el.labels[0].cloneNode(true);
      label.querySelectorAll('input, select, textarea').forEach((c) => c.remove());
      const t = clean(label.textContent);
      if (t) return t;
    }
    if (el.tagName === 'IMG') return clean(el.alt);
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type)) return clean(el.value);
    const isField = ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) || el.isContentEditable;
    return clean(
      (!isField && el.innerText) || el.getAttribute('placeholder') || el.getAttribute('title') ||
        el.querySelector?.('img[alt]')?.alt || '',
    );
  };

  const describe = (el, role) => {
    const level = /^H[1-6]$/.test(el.tagName) ? el.tagName[1] : el.getAttribute('aria-level') || '';
    let s = role === 'heading' ? `heading h${level}` : role;
    const name = nameOf(el);
    if (name) s += ` "${name}"`;
    s += ` [ref=${prefix}${refOf(el)}]`;
    if (role === 'link') {
      const href = el.getAttribute('href');
      if (href && !href.startsWith('javascript:')) s += ` -> ${clean(href, 100)}`;
    }
    if (['INPUT', 'TEXTAREA'].includes(el.tagName) && !['checkbox', 'radio', 'submit', 'button', 'reset', 'file'].includes(el.type)) {
      const v = el.type === 'password' ? (el.value ? '••••' : '') : el.value;
      if (v) s += ` value="${clean(v, 60)}"`;
    }
    if (el.tagName === 'SELECT') {
      s += ` value="${clean(el.selectedOptions[0]?.text, 40)}" options: ${clean([...el.options].map((o) => o.text).join(' | '), 150)}`;
    }
    if (el.isContentEditable && role === 'textbox') {
      const v = clean(el.innerText, 60);
      if (v) s += ` value="${v}"`;
    }
    if (el.checked || el.getAttribute('aria-checked') === 'true') s += ' checked';
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s += ' disabled';
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) s += ` expanded=${expanded}`;
    if (el.getAttribute('aria-selected') === 'true') s += ' selected';
    return s;
  };

  const all = opts.mode === 'all';
  const lines = [];
  let size = 0;
  let truncated = false;
  const emit = (depth, s) => {
    if (size > opts.maxChars) {
      truncated = true;
      return;
    }
    const line = '  '.repeat(depth) + s;
    lines.push(line);
    size += line.length + 1;
  };
  const onScreen = (r) => r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;

  let visit = (el, depth, parentPointer) => {
    if (truncated || SKIP.has(el.tagName) || el.getAttribute('aria-hidden') === 'true') return;
    const style = getComputedStyle(el);
    if (style.display === 'none') return;
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      const r = el.getBoundingClientRect();
      if (style.visibility === 'hidden' || r.width < 2 || r.height < 2 || (opts.viewportOnly && !onScreen(r))) return;
      const name = clean(el.title || el.name || el.getAttribute('aria-label') || '');
      const src = el.getAttribute('src');
      emit(depth, `iframe${name ? ` "${name}"` : ''}${src ? ` -> ${clean(src, 100)}` : ''}`);
      if (!truncated) lines.push('  '.repeat(depth + 1) + '\u0001' + tagFrame(el));
      return;
    }
    const role = roleOf(el, style, parentPointer);
    let next = depth;
    if (role && (all || INTERACTIVE.has(role) || role === 'heading') && style.visibility !== 'hidden') {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && (!opts.viewportOnly || onScreen(r))) {
        emit(depth, describe(el, role));
        next = depth + 1;
        if (LEAF.has(role)) return;
      }
    }
    const pointer = style.cursor === 'pointer';
    const kids = el.shadowRoot ? [...el.shadowRoot.childNodes, ...el.childNodes] : el.childNodes;
    for (const c of kids) {
      if (c.nodeType === 1) visit(c, next, pointer);
      else if (all && c.nodeType === 3) {
        const t = clean(c.textContent, 200);
        if (t) emit(next, `text: ${t}`);
      }
    }
  };

  let start = document.body || document.documentElement;
  if (opts.ref) {
    start = S.els.get(opts.ref)?.deref();
    if (!start?.isConnected) return { error: `Ref ${opts.ref} not found; take a new snapshot` };
    // List the scoped element itself, then its contents.
    const style = getComputedStyle(start);
    const role = roleOf(start, style, false);
    if (role) {
      emit(0, describe(start, role));
      if (LEAF.has(role)) visit = () => {};
    }
  }
  if (opts.ref) {
    const kids = start.shadowRoot ? [...start.shadowRoot.childNodes, ...start.childNodes] : start.childNodes;
    for (const c of kids) {
      if (c.nodeType === 1) visit(c, 1, getComputedStyle(start).cursor === 'pointer');
      else if (all && c.nodeType === 3) {
        const t = clean(c.textContent, 200);
        if (t) emit(1, `text: ${t}`);
      }
    }
  } else {
    visit(start, 0, false);
  }
  const header =
    `Page: ${document.title}\nURL: ${location.href}\n` +
    `Viewport: ${innerWidth}x${innerHeight}, scrolled ${Math.round(scrollY)}/${Math.max(0, document.documentElement.scrollHeight - innerHeight)}px\n`;
  return { header, lines, truncated };
}

function pageOverlay(cmd) {
  const COLOR = '37, 99, 235'; // matches the blue "cc-in-chrome" tab group
  const IDLE_MS = 8000;
  let o = window.__ccOverlay;
  if (!o?.host.isConnected) {
    // Closed shadow root + aria-hidden keeps it out of snapshot and get_text; built without
    // <style> or innerHTML so page CSP and Trusted Types can't block it.
    const host = document.createElement('cc-in-chrome-overlay');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      .wrap { position: fixed; inset: 0; pointer-events: none; }
      .glow { position: fixed; inset: 0; opacity: 0; transition: opacity .3s;
        box-shadow: inset 0 0 0 2px rgba(${COLOR}, .9), inset 0 0 32px 8px rgba(${COLOR}, .45);
        animation: pulse 2s ease-in-out infinite; }
      @keyframes pulse { 50% { box-shadow: inset 0 0 0 2px rgba(${COLOR}, .6), inset 0 0 20px 4px rgba(${COLOR}, .28); } }
      .on .glow { opacity: 1; }
      .cursor { position: fixed; left: 0; top: 0; width: 24px; height: 24px; opacity: 0;
        transition: transform .18s cubic-bezier(.2, .7, .3, 1), opacity .2s;
        filter: drop-shadow(0 1px 2px rgba(0, 0, 0, .35)); }
      .on .cursor.seen { opacity: 1; }
      .ripple { position: fixed; width: 30px; height: 30px; margin: -15px 0 0 -15px; border-radius: 50%;
        border: 2px solid rgba(${COLOR}, .95); animation: ripple .45s ease-out forwards; }
      @keyframes ripple { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.5); opacity: 0; } }
    `);
    root.adoptedStyleSheets = [sheet];
    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    const glow = document.createElement('div');
    glow.className = 'glow';
    const NS = 'http://www.w3.org/2000/svg';
    const cursor = document.createElementNS(NS, 'svg');
    cursor.setAttribute('class', 'cursor');
    cursor.setAttribute('viewBox', '0 0 24 24');
    const arrow = document.createElementNS(NS, 'path');
    arrow.setAttribute('d', 'M4 2 L20 11.5 L13 13.1 L9.4 20 Z');
    arrow.setAttribute('fill', `rgb(${COLOR})`);
    arrow.setAttribute('stroke', '#fff');
    arrow.setAttribute('stroke-width', '1.5');
    arrow.setAttribute('stroke-linejoin', 'round');
    cursor.append(arrow);
    wrap.append(glow, cursor);
    root.append(wrap);
    document.documentElement.append(host);
    o = window.__ccOverlay = { host, root, wrap, cursor, timer: 0 };
  }

  if (cmd.type === 'conceal' || cmd.type === 'reveal') {
    o.host.style.display = cmd.type === 'conceal' ? 'none' : '';
    return;
  }
  clearTimeout(o.timer);
  o.wrap.classList.add('on');
  o.timer = setTimeout(() => o.wrap.classList.remove('on'), IDLE_MS);
  if (cmd.x == null) return;

  // The arrow's tip is at (4, 2) in its 24x24 box.
  const transform = `translate(${cmd.x - 4}px, ${cmd.y - 2}px)`;
  if (!o.cursor.classList.contains('seen')) {
    // First appearance: place it without gliding in from the corner.
    o.cursor.style.transition = 'none';
    o.cursor.style.transform = transform;
    o.cursor.getBoundingClientRect();
    o.cursor.style.transition = '';
    o.cursor.classList.add('seen');
  } else {
    o.cursor.style.transform = transform;
  }
  if (cmd.type === 'click') {
    const ripple = document.createElement('div');
    ripple.className = 'ripple';
    ripple.style.left = `${cmd.x}px`;
    ripple.style.top = `${cmd.y}px`;
    o.root.append(ripple);
    setTimeout(() => ripple.remove(), 500);
  }
}

function pageRect(ref) {
  const el = window.__cc?.els.get(ref)?.deref();
  if (!el?.isConnected) return { error: `Ref ${ref} not found; take a new snapshot` };
  el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

// Find the file input behind a ref (the input itself, a label for it, or an upload button
// next to a hidden input) and tag it so CDP can find the node.
function pageMarkFileInput(ref, token) {
  const el = window.__cc?.els.get(ref)?.deref();
  if (!el?.isConnected) return { error: `Ref ${ref} not found; take a new snapshot` };
  const isFile = (n) => n?.tagName === 'INPUT' && n.type === 'file';
  let input = isFile(el) ? el : isFile(el.control) ? el.control : el.querySelector?.('input[type=file]');
  for (let n = el.parentElement; !input && n && n !== document.documentElement; n = n.parentElement) {
    const inputs = n.querySelectorAll('input[type=file]');
    if (inputs.length === 1) input = inputs[0];
    else if (inputs.length > 1) break;
  }
  if (!input) {
    const inputs = document.querySelectorAll('input[type=file]');
    if (inputs.length === 1) input = inputs[0];
  }
  if (!input) return { error: `No file input found for ${ref}. Click it and call upload_file without ref if it opens a file chooser.` };
  input.setAttribute('data-cc-upload', token);
  return { multiple: input.multiple };
}

function pageLocate(ref, check) {
  const el = window.__cc?.els.get(ref)?.deref();
  if (!el?.isConnected) return { error: `Ref ${ref} not found; take a new snapshot` };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const center = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  if (!check) return center;
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
    return { error: `${ref} is disabled; wait for it to be enabled (wait_for), or pass force: true` };
  }
  if (r.width < 1 || r.height < 1) return { error: `${ref} has no size (hidden); take a new snapshot` };
  // Hit test through open shadow roots; the cc overlay has pointer-events: none so it never hits.
  const hitAt = (x, y) => {
    let h = document.elementFromPoint(x, y);
    while (h?.shadowRoot) {
      const inner = h.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === h) break;
      h = inner;
    }
    return h;
  };
  const within = (node, target) => {
    for (let n = node; n; n = n.parentNode || n.host) if (n === target) return true;
    return false;
  };
  // A click lands on el if the topmost element is el, inside it, an ancestor of it (el lets
  // clicks through), or a label for it.
  const reaches = (h) =>
    h && (within(h, el) || within(el, h) || (h.closest?.('label') && h.closest('label').control === el));
  const vw = innerWidth;
  const vh = innerHeight;
  const points = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75], [0.5, 0.2], [0.5, 0.8]]
    .map(([fx, fy]) => ({ x: r.left + r.width * fx, y: r.top + r.height * fy }))
    .filter((p) => p.x >= 0 && p.y >= 0 && p.x < vw && p.y < vh);
  if (!points.length) return { error: `${ref} is outside the viewport and could not be scrolled into view` };
  let blocker = null;
  for (const p of points) {
    const h = hitAt(p.x, p.y);
    if (reaches(h)) return p;
    blocker ||= h;
  }
  const what = blocker
    ? `<${blocker.tagName.toLowerCase()}${blocker.id ? `#${blocker.id}` : ''}${
        typeof blocker.className === 'string' && blocker.className.trim() ? `.${blocker.className.trim().split(/\s+/)[0]}` : ''
      }>${(blocker.innerText || '').trim() ? ` "${blocker.innerText.trim().replace(/\s+/g, ' ').slice(0, 50)}"` : ''}`
    : 'another element';
  return {
    error: `${ref} is covered by ${what}, so a click would land on that instead. ` +
      'Close or dismiss it (or scroll), then retry; pass force: true to click anyway.',
  };
}

// Runs in every frame: remember the token the parent frame posts for this document.
function pageFrameListen() {
  if (!window.__ccFrameListen) {
    window.__ccFrameListen = true;
    addEventListener('message', (e) => {
      if (e.source && e.source === window.parent && e.source !== window && e.data?.__ccFrameToken) {
        window.__ccMyToken = e.data.__ccFrameToken;
      }
    });
  }
  return true;
}

function pageFrameIntoView(token) {
  const el = window.__cc?.frames?.get(token)?.deref();
  if (!el?.isConnected) return { error: 'The iframe is gone; take a new snapshot' };
  const r = el.getBoundingClientRect();
  if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) {
    el.scrollIntoView({ block: r.height > innerHeight ? 'start' : 'center', inline: 'nearest', behavior: 'instant' });
  }
  return true;
}

// Point (x, y) inside the iframe `token` -> point in this frame's viewport.
function pageFrameOffset(token, x, y, check) {
  const el = window.__cc?.frames?.get(token)?.deref();
  if (!el?.isConnected) return { error: 'The iframe is gone; take a new snapshot' };
  const at = () => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      x: r.left + el.clientLeft + parseFloat(cs.paddingLeft) + x,
      y: r.top + el.clientTop + parseFloat(cs.paddingTop) + y,
    };
  };
  let p = at();
  if (p.y < 0 || p.y >= innerHeight || p.x < 0 || p.x >= innerWidth) {
    scrollBy({ left: p.x < 0 || p.x >= innerWidth ? p.x - innerWidth / 2 : 0, top: p.y < 0 || p.y >= innerHeight ? p.y - innerHeight / 2 : 0, behavior: 'instant' });
    p = at();
  }
  if (check) {
    const h = document.elementFromPoint(p.x, p.y);
    if (h && h !== el) {
      return { error: `The iframe is covered by <${h.tagName.toLowerCase()}${h.id ? `#${h.id}` : ''}> at that point; dismiss it, or pass force: true` };
    }
  }
  return p;
}

function pageFill(fields) {
  return fields.map(({ ref, value }) => {
    const el = window.__cc?.els.get(ref)?.deref();
    if (!el?.isConnected) return `${ref}: not found; take a new snapshot`;
    el.focus();
    if (el.tagName === 'SELECT') {
      const opt = [...el.options].find((o) => o.value === String(value) || o.text.trim() === String(value));
      if (!opt) return `${ref}: no option "${value}"`;
      el.value = opt.value;
    } else if (el.type === 'checkbox' || el.type === 'radio') {
      const want = value === true || value === 'true';
      if (el.checked !== want) el.click();
      return `${ref}: ${want ? 'checked' : 'unchecked'}`;
    } else if (el.isContentEditable) {
      el.textContent = String(value);
    } else {
      // Use the native setter so frameworks like React notice the change.
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(value));
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return `${ref}: set`;
  });
}

function pageSelectFocused() {
  const el = document.activeElement;
  if (el && typeof el.select === 'function') el.select();
  else if (el?.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }
}

function pageText(selector, maxChars) {
  const root = selector ? document.querySelector(selector) : document.body;
  if (!root) return { error: `No element matches ${selector}` };
  let t = root.innerText.replace(/\n{3,}/g, '\n\n').trim();
  if (t.length > maxChars) t = `${t.slice(0, maxChars)}\n… truncated (${t.length} chars total)`;
  return `Page: ${document.title}\nURL: ${location.href}\n\n${t}`;
}
