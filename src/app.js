import { createSync } from "./sync.js";
import { hasFloodlightAccount, isMobile, prepareMobile, startFloodlightAccount, startMobileUpdates } from "./mobile.js";
import { whitePositionFromHex, kelvinAtPosition, whiteAtPosition, whitePlaybackPosition, whiteSeekPhase, whiteBreathingCommand, whiteBreathingPaceCommand, whiteBreathingAvailable } from "./white-breathing.js";
import { createControlQueue } from "./controls.js";
import { createPaintLimit } from "./paint-limit.js";
import { availableScenes, diyBreatheAvailable, diyBreatheCommand, sceneCommand } from "./scenes.js";
import { createAutomationEditorState } from "./automation-editors.js";
import { homeNetworkMessage } from "./home-network.js";
import { freeName, nextPresetName } from "./names.js";
import { makeSortable } from "./sortable.js";
import { bindLightPicker, controlTarget, controlledDevices, lightPickerHtml, loadDeselected, renameDeselected, storeDeselected, withControlTarget } from "./light-picker.js";
import { createErrorPanel, createStatusReporter, summarizeError } from "./errors.js";
import { GROUP_COLORS, needsApproval, newShortcut, pendingApprovals, reorderFromLayout, shortcutSections } from "./shortcuts.js";
import { defaultRunOnUseAfter, disableScheduleFor, isScheduleEnabled, runOnUseError, schedulePauseLabel, sortedScheduleEntries, usesAllLights } from "./schedules.js";

const invoke = window.__TAURI__?.core?.invoke;
const demoMode = !invoke;
const showError = createErrorPanel(invoke);

const demoSettings = {
  devices: [
    { name: "Studio lamp", identifier: "LOCAL-BLE-ID-1", profile: "h6005", enabled: true },
    { name: "Bedroom", identifier: "LOCAL-BLE-ID-2", profile: "classic", enabled: true },
  ],
  color: "#ff4f22",
  white: "#ffd5ad",
  brightness: 0.4,
  connectionHoldSeconds: 6,
  breathingIntervalMs: 350,
  breathingColorStep: 1,
  whiteBreathingSweepSeconds: 30,
  diyBreatheSpeed: 50,
  presets: [
    { name: "daytime", mode: "white", value: "#d6e1ff", brightness: 1 },
    { name: "eveningtime", mode: "white", value: "#ff8912", brightness: 0.35 },
    { name: "nighttime", mode: "color", value: "#ff4500", brightness: 0.35 },
    { name: "nighttimedark", mode: "color", value: "#ff4500", brightness: 0.03 },
    { name: "crashtime", mode: "color", value: "#ff4500", brightness: 0 },
  ],
  shortcutGroups: [
    { id: "demo-mac", name: "Mac", color: "#0a84ff" },
    { id: "demo-vlc", name: "Close VLC in", color: "#30d158" },
  ],
  shortcuts: [
    { id: "demo-low-power", name: "Low Power on", command: "pmset -a lowpowermode 1", runAsAdministrator: true, privilegedApprovedCommand: "pmset -a lowpowermode 1", group: "demo-mac" },
    { id: "demo-lid", name: "Lid closed: stay on", command: "pmset -a disablesleep 1", runAsAdministrator: true, privilegedApprovedCommand: "", group: "demo-mac" },
    { id: "demo-vlc-2", name: "2m", command: "sleep 2; osascript -e 'quit app \"VLC\"'", runAsAdministrator: false, privilegedApprovedCommand: "", group: "demo-vlc" },
    { id: "demo-vlc-5", name: "5m", command: "sleep 5; osascript -e 'quit app \"VLC\"'", runAsAdministrator: false, privilegedApprovedCommand: "", group: "demo-vlc" },
  ],
  schedules: [
    { id: "demo-evening", name: "Evening wind-down", time: "21:30", enabled: true, lights: ["Studio lamp", "Bedroom"], preset: "eveningtime", floodlights: "off", shellCommand: "shortcuts run 'Wind Down'", runAsAdministrator: true, privilegedApprovedCommand: "shortcuts run 'Wind Down'", privilegedApprovedAt: "2026-09-04T08:00:00-07:00" },
  ],
};

let settings;
let sync;
let currentHomeNetwork = null;
let currentNetworkState = "loading";
let networkRefreshing = 0;
let networkRequest = 0;
const networkSelections = new Map();
let discovered = [];
const controlQueue = createControlQueue(
  (command) => call("execute_control", { command }),
  {
    onStart: () => setStatus("Connecting…", "busy"),
    onSuccess: (message) => setStatus(message),
    onError: (error) => setStatus(String(error), "error"),
  },
);
const breathingSeekQueue = createControlQueue(
  (command) => call("execute_control", { command }),
  { onError: (error) => setStatus(String(error), "error") },
);
let latestBreathingFrame = null;
let breathingSeekRequestId = 0;
let whitePointerDown = false;
let huePointerDown = false;
let activeEffect = null;
// A built-in scene id, "diy" for the H6005's own breathing, or null.
let activeScene = null;
let controlsInFlight = 0;
let refreshingEffectState = false;
let demoEffectActive = false;
let expandedEditorKey = null;
const deselectedLights = loadDeselected();
const automationEditors = createAutomationEditorState();
let windowFocused = document.hasFocus();
let approvingPrivilegedJob = false;
let editingShortcuts = false;
let expandedShortcut = null;
let approvingShortcuts = null;
const runningShortcuts = new Set();
let privilegedService = demoMode
  ? { installed: true, healthy: true, current: true, message: "Ready for unattended administrator jobs" }
  : { installed: false, healthy: false, current: false, message: "Not installed" };

const $ = (selector) => document.querySelector(selector);
const root = document.documentElement;
const escapeHtml = (value) => String(value).replace(/[&<>'"]/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;",
})[character]);
const canonicalIdentifier = (value) => String(value).trim().toLocaleUpperCase();
const normalizeIdentifier = canonicalIdentifier;
const protocolForDeviceName = (name) => String(name).toLocaleLowerCase().includes("h6005") ? "h6005" : "classic";
const configuredDeviceFor = (discoveredDevice) => settings.devices.find(
  (configuredDevice) => normalizeIdentifier(configuredDevice.identifier) === normalizeIdentifier(discoveredDevice.identifier),
);

function hexToRgb(value) {
  const hex = value.replace("#", "");
  return [0, 2, 4].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
}

function rgbToHex(rgb) {
  return `#${rgb.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;
}

function hueFromHex(value) {
  const [red, green, blue] = hexToRgb(value).map((channel) => channel / 255);
  const maximum = Math.max(red, green, blue);
  const minimum = Math.min(red, green, blue);
  const difference = maximum - minimum;
  if (difference === 0) return 0;
  let hue;
  if (maximum === red) hue = ((green - blue) / difference) % 6;
  else if (maximum === green) hue = (blue - red) / difference + 2;
  else hue = (red - green) / difference + 4;
  return (hue * 60 + 360) % 360;
}

function colorAtHue(hue) {
  const sector = ((hue % 360) + 360) % 360 / 60;
  const intermediate = Math.round(255 * (1 - Math.abs((sector % 2) - 1)));
  const colors = [
    [255, intermediate, 0], [intermediate, 255, 0], [0, 255, intermediate],
    [0, intermediate, 255], [intermediate, 0, 255], [255, 0, intermediate],
  ];
  return rgbToHex(colors[Math.floor(sector) % 6]);
}


function paintHue(hue) {
  const normalizedHue = Math.max(0, Math.min(360, hue));
  $("#hue-knob").style.setProperty("--knob-position", `${normalizedHue / 360 * 100}%`);
  const color = colorAtHue(normalizedHue);
  $("#color-swatch").style.background = color;
  root.style.setProperty("--current-color", color);
  $("#hue-track").setAttribute("aria-valuenow", String(normalizedHue));
}

function applyBreathingPlayback(frame) {
  if (!frame || !["breathe", "white-breathe"].includes(activeEffect)) return;
  if (latestBreathingFrame && (frame.generation < latestBreathingFrame.generation ||
      (frame.generation === latestBreathingFrame.generation && frame.frameId < latestBreathingFrame.frameId))) return;
  if (latestBreathingFrame && frame.generation > latestBreathingFrame.generation) {
    breathingSeekRequestId = 0;
    breathingSeekQueue.clear();
  }
  latestBreathingFrame = frame;
  requestBreathingPaint();
}

function paintBreathingPlayback() {
  const frame = latestBreathingFrame;
  if (document.hidden || !frame || !["breathe", "white-breathe"].includes(activeEffect)) return;
  if (frame.requestId >= breathingSeekRequestId) {
    if (frame.mode === "white" && !whitePointerDown) paintWhite(whitePlaybackPosition(frame.position));
    else if (frame.mode !== "white" && !huePointerDown) paintHue(frame.position / 1530 * 360);
  }
}
const requestBreathingPaint = createPaintLimit(paintBreathingPlayback, 100);

function updateHue(hue, shouldSend = true) {
  const normalizedHue = Math.max(0, Math.min(360, hue));
  paintHue(normalizedHue);
  if (shouldSend && activeEffect === "breathe") {
    return breathingSeekQueue.enqueue({
      command: "seek_breathing",
      position: Math.round(normalizedHue / 360 * 1530) % 1530,
      request_id: ++breathingSeekRequestId,
    });
  }
  settings.color = colorAtHue(normalizedHue);
  if (!shouldSend) return;
  settings.mode = "color";
  root.dataset.lightMode = settings.mode;
  queueControl({ command: "color", value: settings.color, brightness: settings.brightness, device: null });
}

function paintWhite(position) {
  const normalizedPosition = Math.max(0, Math.min(1, position));
  $("#white-knob").style.setProperty("--knob-position", `${normalizedPosition * 100}%`);
  const white = whiteAtPosition(normalizedPosition);
  $("#white-swatch").style.background = white;
  root.style.setProperty("--current-white", white);
  $("#white-track").setAttribute("aria-valuenow", String(Math.round(normalizedPosition * 100)));
}

function updateWhite(position, shouldSend = true) {
  const normalizedPosition = Math.max(0, Math.min(1, position));
  paintWhite(normalizedPosition);
  if (shouldSend && activeEffect === "white-breathe") {
    return breathingSeekQueue.enqueue({
      command: "seek_breathing",
      position: whiteSeekPhase(normalizedPosition, latestBreathingFrame?.position),
      request_id: ++breathingSeekRequestId,
    });
  }
  settings.white = whiteAtPosition(normalizedPosition);
  if (!shouldSend) return;
  settings.mode = "white";
  root.dataset.lightMode = settings.mode;
  settings.whiteKelvin = kelvinAtPosition(normalizedPosition);
  queueControl({ command: "white", value: settings.white, kelvin: settings.whiteKelvin, brightness: settings.brightness, device: null });
}

function makeDraggable(track, update) {
  const applyPointer = (event) => {
    const bounds = track.getBoundingClientRect();
    update(Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)));
  };
  track.addEventListener("pointerdown", (event) => {
    track.setPointerCapture(event.pointerId);
    applyPointer(event);
  });
  track.addEventListener("pointermove", (event) => {
    if (track.hasPointerCapture(event.pointerId)) applyPointer(event);
  });
  track.addEventListener("pointerup", (event) => {
    if (track.hasPointerCapture(event.pointerId)) track.releasePointerCapture(event.pointerId);
    if (!((track.id === "hue-track" && activeEffect === "breathe") || (track.id === "white-track" && activeEffect === "white-breathe"))) save();
  });
}

const setStatus = createStatusReporter({
  render(message, kind) {
    if ($("#status").textContent !== message) $("#status").textContent = message;
    $("#status").title = message;
    $("#status-dot").className = kind === "ready" ? "" : kind;
  },
  recordError: showError,
});

function setDiscoveryBusy(isBusy) {
  const button = $("#discover-button");
  button.disabled = isBusy;
  button.textContent = isBusy ? "Scanning…" : "Discover";
  button.setAttribute("aria-busy", String(isBusy));
  if (isBusy) {
    $("#discovered-devices").innerHTML = '<div class="discovery-progress"><span class="spinner"></span><span>Looking for nearby lights…</span></div>';
  }
}

function renderFloodlightTimer({ state, error, attempt, nextRetryAt, minutes }) {
  const note = $("#floodlight-retry");
  if (state === "retrying") {
    const time = new Date(nextRetryAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    note.textContent = `Couldn’t turn off after ${minutes} min (attempt ${attempt}). Retrying at ${time}, for up to 12 hours.`;
    note.title = summarizeError(error);
    note.hidden = false;
  } else if (state === "failed") {
    note.hidden = true;
    setStatus(`Gave up turning floodlights off after 12 hours: ${error}`, "error");
  } else {
    note.hidden = true;
    if (state === "off") setStatus(`Floodlights off (${minutes} min timer)`);
  }
}

function setFloodlightsBusy(isBusy) {
  document.querySelectorAll("[data-floodlights]").forEach((button) => {
    button.disabled = isBusy;
    button.setAttribute("aria-busy", String(isBusy));
  });
}

// Mirror effects started or stopped elsewhere (CLI, automations) and follow breathing playback.
async function refreshEffectState() {
  if (document.hidden || refreshingEffectState) return;
  refreshingEffectState = true;
  try {
    const status = await call("connection_status");
    if (!status.effectActive && controlsInFlight === 0) {
      if (activeEffect) setEffectActive(null);
    } else if (status.breathing && controlsInFlight === 0) {
      const effect = status.breathing.mode === "white" ? "white-breathe" : "breathe";
      if (activeEffect !== effect) setEffectActive(effect);
      applyBreathingPlayback(status.breathing);
    }
  } catch {
    // The next poll tries again.
  } finally {
    refreshingEffectState = false;
  }
}

async function call(command, args = {}) {
  if (command !== "execute_control") return callBackend(command, args);
  if (settings) args = { ...args, command: withControlTarget(args.command, controlTarget(settings.devices, deselectedLights)) };
  controlsInFlight += 1;
  try {
    return await callBackend(command, args);
  } finally {
    controlsInFlight -= 1;
    await refreshEffectState();
  }
}

async function callBackend(command, args = {}) {
  if (isMobile && command === "set_floodlights" && !hasFloodlightAccount()) return sync.floodlights(args, args.signal);
  if (command === "set_floodlights") args = { on: args.on, offAfterSeconds: args.offAfterSeconds };
  if (demoMode) {
    if (command === "connection_status") return { effectActive: demoEffectActive };
    if (command === "execute_control" && !["seek_breathing", "set_white_breathing_pace"].includes(args.command.command)) {
      demoEffectActive = ["party", "breathe", "breathe_white"].includes(args.command.command);
    }
    if (command === "home_network_status") return { fingerprint: "router-sha256:" + "0".repeat(64) };
    if (command === "get_settings") return structuredClone(demoSettings);
    if (command === "discover_lights") return [
      { name: "Govee H6005", identifier: "local-ble-id-1" },
      { name: "Govee new lamp", identifier: "LOCAL-DEMO-ID" },
    ];
    if (command === "set_floodlights") return args.on && args.offAfterSeconds ? `Floodlights on for ${args.offAfterSeconds / 60} min` : `Floodlights ${args.on ? "on" : "off"}`;
    if (command === "privileged_service_status") return privilegedService;
    if (command === "install_privileged_service") {
      privilegedService = { installed: true, healthy: true, current: true, message: "Ready for unattended administrator jobs" };
      return "Privileged automation service installed";
    }
    if (command === "uninstall_privileged_service") {
      privilegedService = { installed: false, healthy: false, current: false, message: "Not installed" };
      return "Privileged automation service removed";
    }
    if (command === "approve_privileged_job") return "Administrator command approved for unattended use";
    if (command === "revoke_privileged_job" || command === "revoke_shortcut") return "Administrator job approval revoked";
    if (command === "run_shortcut") {
      await new Promise((resolve) => setTimeout(resolve, 600));
      return `${settings.shortcuts.find((shortcut) => shortcut.id === args.id)?.name} done`;
    }
    if (command === "approve_shortcuts") {
      const pending = pendingApprovals(settings.shortcuts);
      pending.forEach((shortcut) => { shortcut.privilegedApprovedCommand = shortcut.command.trim(); });
      demoSettings.shortcuts = structuredClone(settings.shortcuts);
      return `Approved ${pending.length}`;
    }
    return command === "test_schedule" ? "Updated 2 light(s). Shell command completed." : "Updated 2 light(s)";
  }
  if (isMobile && ["hide_window", "quit_app"].includes(command)) return;
  return invoke(command, args);
}

async function save() {
  try {
    await call("save_settings", { settings });
    await sync?.changed();
    setStatus("Saved");
    return true;
  } catch (error) {
    setStatus(String(error), "error");
    return false;
  }
}

function renderLightSelection() {
  paintHue(hueFromHex(settings.color));
  updateWhite(whitePositionFromHex(settings.white), false);
  $("#brightness").value = Math.round(settings.brightness * 100);
  $("#brightness-output").value = `${Math.round(settings.brightness * 100)}%`;
  root.dataset.lightMode = settings.mode === "white" ? "white" : "color";
  syncRangeFill($("#brightness"));
}

function queueControl(command) {
  setEffectActive(null);
  // Brightness changes keep a scene running.
  if (command.command !== "brightness") setActiveScene(null);
  return controlQueue.enqueue(command);
}

function setEffectActive(effect) {
  const changed = effect !== activeEffect;
  if (changed) {
    breathingSeekQueue.clear();
    breathingSeekRequestId = 0;
    latestBreathingFrame = null;
  }
  activeEffect = effect;
  if (effect) setActiveScene(null);
  $("#hue-track").setAttribute("aria-label", effect === "breathe" ? "Breathing hue; drag to move within the cycle" : "Color hue");
  $("#color-picker-hint").textContent = effect === "breathe" ? "Breathing · drag to move" : "Drag to choose a hue";
  // Only after a change: during a drag, both ends of the hue track are the same red.
  if (changed && effect !== "breathe" && settings) paintHue(hueFromHex(settings.color));
  $("#white-track").setAttribute("aria-label", effect === "white-breathe" ? "Breathing warmth; drag to move within the sweep" : "White warmth");
  $("#white-picker-hint").textContent = effect === "white-breathe" ? "Breathing · drag to move" : "Dedicated white LEDs";
  if (changed && effect !== "white-breathe" && settings) paintWhite(whitePositionFromHex(settings.white));
  const whiteButton = $("#white-breathing-button");
  whiteButton.classList.toggle("active", effect === "white-breathe");
  whiteButton.setAttribute("aria-pressed", String(effect === "white-breathe"));
  whiteButton.querySelector("span").textContent = effect === "white-breathe" ? "Stop white breathing" : "Breathe white";
  $("#white-breathing-pace").hidden = effect !== "white-breathe";
  [["#party-button", "party", "Party"], ["#breathing-button", "breathe", "Breathe"]].forEach(([selector, name, label]) => {
    const button = $(selector);
    const active = effect === name;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
    button.textContent = active ? `Stop ${label.toLowerCase()}` : label;
  });
}

const modelName = (profile) => profile === "h6005" ? "H6005" : "H6001";

const controlled = () => controlledDevices(settings.devices, deselectedLights);

function renderLightPicker() {
  const html = lightPickerHtml(settings.devices, deselectedLights, escapeHtml);
  $("#light-picker").innerHTML = html;
  $("#light-picker").hidden = !html;
}

function renderScenes() {
  const devices = controlled();
  const chips = availableScenes(devices).map(({ id, label, models, partial }) =>
    `<button class="preset-chip scene-chip" data-scene="${id}" aria-pressed="false"${partial ? ` title="${models.map(modelName).join(", ")} only"` : ""}>${label}</button>`);
  if (diyBreatheAvailable(devices)) {
    const partial = devices.some((device) => device.enabled && device.profile !== "h6005");
    chips.push(`<button class="preset-chip scene-chip" data-scene="diy" aria-pressed="false"${partial ? ' title="H6005 only"' : ""}><span class="swatch"></span>Breathe color</button>`);
  }
  $("#scene-chips").innerHTML = chips.join("");
  const hidden = chips.length === 0;
  $("#scenes-heading").hidden = hidden;
  $("#scene-chips").hidden = hidden;
  if (activeScene && !$(`[data-scene="${activeScene}"]`)) activeScene = null;
  setActiveScene(activeScene);
}

function setActiveScene(scene) {
  activeScene = scene;
  document.querySelectorAll("[data-scene]").forEach((chip) => chip.setAttribute("aria-pressed", String(chip.dataset.scene === scene)));
  $("#diy-breathe-pace").hidden = scene !== "diy";
  if (settings) {
    $("#diy-breathe-speed").value = settings.diyBreatheSpeed;
    $("#diy-breathe-speed-output").value = String(settings.diyBreatheSpeed);
    syncRangeFill($("#diy-breathe-speed"));
  }
}

const sceneControl = (scene) => scene === "diy" ? diyBreatheCommand(settings.color, settings.diyBreatheSpeed) : sceneCommand(scene);

// Clicking the running scene again restores the saved selection.
async function toggleScene(scene) {
  const starting = activeScene !== scene;
  setStatus(starting ? "Starting scene…" : "Stopping scene…", "busy");
  keepBreathingSelection();
  try {
    // Stopping first saves breathing's last color as the selection.
    if (activeEffect) {
      await call("execute_control", { command: { command: "stop_effect" } });
      setEffectActive(null);
    }
    const message = await call("execute_control", { command: starting ? sceneControl(scene) : { command: "stop_effect" } });
    setActiveScene(starting && !message.includes("Bluetooth is off") ? scene : null);
    setStatus(message);
  } catch (error) {
    setActiveScene(null);
    setStatus(String(error), "error");
  }
}

// Android can't see the Mac's network, so it reuses the home network the Mac saved.
const macHomeNetwork = () => settings.schedules.find((schedule) => schedule.floodlightNetwork)?.floodlightNetwork ?? null;
const networkMessage = (schedule) => !isMobile
  ? homeNetworkMessage(schedule, currentHomeNetwork, currentNetworkState)
  : schedule.floodlights === "on_home_network" && schedule.floodlightNetwork ? "When the Mac is on its home network."
    : macHomeNetwork() ? "" : "Save a home network on the Mac first.";

async function refreshHomeNetwork() {
  if (isMobile) return macHomeNetwork();
  const request = ++networkRequest;
  networkRefreshing += 1;
  let fingerprint = null;
  try {
    const status = await call("home_network_status");
    fingerprint = status.fingerprint;
    if (request === networkRequest) {
      currentHomeNetwork = fingerprint;
      currentNetworkState = "ready";
    }
  } catch (error) {
    if (request === networkRequest) {
      currentHomeNetwork = null;
      currentNetworkState = "error";
    }
    // Background checks only update the inline help; choosing the home-network option reports failures.
    console.warn("Home network lookup failed:", error);
  } finally {
    networkRefreshing -= 1;
  }
  document.querySelectorAll("[data-network-help]").forEach((help) => {
    const schedule = settings.schedules[Number(help.closest("[data-schedule-index]").dataset.scheduleIndex)];
    help.textContent = networkMessage(schedule);
  });
  return fingerprint;
}

function refreshVisibleNetwork() {
  if (settings && !networkRefreshing && document.querySelector("#automations-page.active")) {
    void refreshHomeNetwork();
  }
}

function updateAutomationEditorActivity() {
  const active = windowFocused && !document.hidden && Boolean($("#automations-page.active"));
  if (automationEditors.setActive(active) && settings) renderSchedules();
}

window.addEventListener("blur", () => {
  windowFocused = false;
  updateAutomationEditorActivity();
});
window.addEventListener("focus", () => {
  windowFocused = true;
  updateAutomationEditorActivity();
  refreshVisibleNetwork();
});
document.addEventListener("visibilitychange", () => {
  updateAutomationEditorActivity();
  if (!document.hidden) {
    paintBreathingPlayback();
    refreshVisibleNetwork();
  }
});

function showPage(pageId) {
  if (pageId === "automations-page") {
    void refreshHomeNetwork();
  }
  document.querySelectorAll(".page").forEach((page) => page.classList.toggle("active", page.id === pageId));
  document.querySelectorAll(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.page === pageId));
  updateAutomationEditorActivity();
  sizeShellCommandInputs();
}

function renderQuickPresets() {
  $("#quick-presets").innerHTML = settings.presets.length
    ? settings.presets.map((preset) => `<button class="preset-chip" data-preset="${escapeHtml(preset.name)}"><span class="swatch" style="background:${escapeHtml(preset.value)}"></span>${escapeHtml(preset.name)}</button>`).join("")
    : '<div class="empty">Add a preset to get started.</div>';
}

// Exposes each slider's position as --fill (0–1) so designs can draw filled tracks.
function syncRangeFill(input) {
  const minimum = Number(input.min || 0);
  const maximum = Number(input.max || 100);
  input.style.setProperty("--fill", String((Number(input.value) - minimum) / (maximum - minimum || 1)));
}

function syncRangeFills() {
  document.querySelectorAll('input[type="range"]').forEach(syncRangeFill);
}

function renderPresets() {
  $("#preset-editor").innerHTML = settings.presets.length ? settings.presets.map((preset, index) => {
    const editorKey = `preset:${index}`;
    if (expandedEditorKey !== editorKey) {
      return `<button class="compact-editor-card" data-expand-editor="${editorKey}"><span class="swatch" style="background:${escapeHtml(preset.value)}"></span><span class="summary-copy"><strong>${escapeHtml(preset.name || "Untitled preset")}</strong><small>${preset.mode === "color" ? "Color" : "White"} · ${Math.round(preset.brightness * 100)}%</small></span><svg class="disclosure ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>`;
    }
    const colorPosition = preset.mode === "color"
      ? Math.round(hueFromHex(preset.value))
      : Math.round(whitePositionFromHex(preset.value) * 100);
    const colorClass = preset.mode === "color" ? "preset-hue-range" : "preset-white-range";
    const colorMaximum = preset.mode === "color" ? 360 : 100;
    return `
    <article class="editor-card expanded-editor" data-editor-key="${editorKey}" data-preset-index="${index}">
      <div class="card-title collapsible-card-title" data-collapse-editor-header><strong>${escapeHtml(preset.name || "Untitled preset")}</strong><span><button class="text-button" data-set-preset-current="${index}">Set to current</button><button class="remove-button" data-remove-preset="${index}">Remove</button><button class="collapse-button" data-collapse-editor aria-label="Collapse preset"><svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button></span></div>
      <div class="field-grid">
        <label class="field">Name<input data-preset-field="name" value="${escapeHtml(preset.name)}"></label>
        <label class="field">Mode<select data-preset-field="mode"><option value="color" ${preset.mode === "color" ? "selected" : ""}>Color</option><option value="white" ${preset.mode === "white" ? "selected" : ""}>White</option></select></label>
        <label class="field">${preset.mode === "color" ? "Hue" : "Warmth"}<input class="preset-color-range ${colorClass}" type="range" min="0" max="${colorMaximum}" data-preset-color value="${colorPosition}"></label>
        <label class="field">Brightness <span>${Math.round(preset.brightness * 100)}%</span><input type="range" min="0" max="100" value="${Math.round(preset.brightness * 100)}" data-preset-field="brightness"></label>
      </div>
    </article>`;
  }).join("") : '<div class="empty">No presets yet. Add one with ＋.</div>';
  syncRangeFills();
}

function clockTime(value) {
  const [hours, minutes] = value.split(":").map(Number);
  return new Date(2000, 0, 1, hours, minutes).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function renderSchedules() {
  // Android edits the paired Mac's automations; only the Mac runs them.
  const paired = !isMobile || Boolean(sync?.paired());
  $("#add-schedule").hidden = !paired;
  if (!paired) {
    $("#schedule-editor").innerHTML = '<div class="empty">Pair with your Mac in Settings.</div>';
    return;
  }
  settings.schedules.forEach((schedule) => { schedule.allLights = usesAllLights(schedule); });
  const presetOptions = '<option value="">No preset</option>' + settings.presets.map((preset) => `<option value="${escapeHtml(preset.name)}">${escapeHtml(preset.name)}</option>`).join("");
  $("#schedule-editor").innerHTML = settings.schedules.length ? sortedScheduleEntries(settings.schedules).map(({ schedule, index }) => {
    const allLights = usesAllLights(schedule);
    const enabled = isScheduleEnabled(schedule);
    const pauseLabel = schedulePauseLabel(schedule);
    if (!automationEditors.expandedIds.has(schedule.id)) {
      const runOnUse = schedule.runOnUse ? ` · or once used after ${clockTime(schedule.runOnUseAfter)}` : "";
      return `<button class="compact-editor-card schedule-summary" data-expand-schedule="${escapeHtml(schedule.id)}" data-enabled="${enabled}" aria-expanded="false"><span class="summary-copy"><strong>${escapeHtml(schedule.name || "Untitled automation")}</strong><small class="schedule-when" data-run-on-use="${escapeHtml(runOnUse)}">Every day at <time class="schedule-time" datetime="${escapeHtml(schedule.time)}">${escapeHtml(clockTime(schedule.time))}</time>${escapeHtml(runOnUse)}</small><small data-schedule-pause-status="${index}" ${pauseLabel ? "" : "hidden"}>${escapeHtml(pauseLabel)}</small></span><svg class="disclosure ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>`;
    }
    const floodlightAction = schedule.floodlights || "unchanged";
    const systemAppearance = schedule.systemAppearance || "unchanged";
    const approved = Boolean(schedule.privilegedApprovedCommand) && schedule.privilegedApprovedCommand === schedule.shellCommand.trim();
    const hasStaleApproval = Boolean(schedule.privilegedApprovedCommand) && !approved;
    const approveLabel = !privilegedService.installed
      ? "Install service first"
      : !privilegedService.healthy
        ? "Repair service first"
        : "Approve root command";
    const approvalControls = schedule.runAsAdministrator || schedule.privilegedApprovedCommand ? `
      <div class="approval-row field full">
        ${schedule.runAsAdministrator && !approved ? `<button class="primary compact" data-approve-privileged="${escapeHtml(schedule.id)}" ${approvingPrivilegedJob ? "disabled" : ""}>${approveLabel}</button>` : ""}
        ${schedule.privilegedApprovedCommand ? `<button class="text-button" data-revoke-privileged="${escapeHtml(schedule.id)}">Revoke</button>` : ""}
        <span class="approval-state ${approved ? "" : "pending"}">${approved ? "Approved for unattended use" : hasStaleApproval ? "Command changed · approval required" : "Approval required"}</span>
      </div>` : "";
    const warning = schedule.runAsAdministrator
      ? approved
        ? "Runs unattended through the root-owned Grindlewald helper. Editing the command requires approval again."
        : "This command will not run as root until you approve its exact contents with macOS."
      : schedule.privilegedApprovedCommand
        ? "A dormant administrator approval remains. Revoke it if you no longer need it."
        : "Runs locally through <code>/bin/zsh -lc</code>.";
    return `
    <article class="editor-card schedule-card" data-schedule-index="${index}">
      <div class="card-title collapsible-card-title schedule-title" data-collapse-schedule-header="${escapeHtml(schedule.id)}">
        <label class="schedule-enable"><input type="checkbox" data-schedule-field="enabled" aria-label="Enable automation" ${enabled ? "checked" : ""}></label>
        <div class="schedule-name">
          <button class="schedule-name-button" data-edit-schedule-name title="Edit automation name">${escapeHtml(schedule.name || "Untitled automation")}</button>
          <textarea class="schedule-name-input" data-schedule-name-input aria-label="Automation name" rows="1" hidden>${escapeHtml(schedule.name)}</textarea>
        </div>
        <select class="schedule-disable" data-disable-schedule aria-label="Disable automation for" ${enabled ? "" : "hidden disabled"}>
          <option value="" selected disabled>Disable for</option>
          ${Array.from({ length: 8 }, (_, index) => `<option value="${index + 1}">${index + 1} ${index === 0 ? "day" : "days"}</option>`).join("")}
        </select>
        ${isMobile && schedule.macCommand ? "" : `<button class="remove-button schedule-remove" data-remove-schedule="${index}" aria-label="Remove automation" title="Remove automation"><svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg></button>`}
        <button class="collapse-button" data-collapse-schedule="${escapeHtml(schedule.id)}" aria-label="Collapse automation" aria-expanded="true"><svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button>
      </div>
      <div class="field-grid">
        <small class="field full schedule-pause-status" data-schedule-pause-status="${index}" ${pauseLabel ? "" : "hidden"}>${escapeHtml(pauseLabel)}</small>
        <label class="field">Every day at<input type="time" data-schedule-field="time" value="${escapeHtml(schedule.time)}"></label>
        <div class="field run-on-use"><label><input type="checkbox" data-schedule-field="runOnUse" ${schedule.runOnUse ? "checked" : ""}>or once the ${isMobile ? "Mac" : "computer"} is used after</label><input type="time" data-schedule-field="runOnUseAfter" aria-label="Computer used after" value="${escapeHtml(schedule.runOnUseAfter || defaultRunOnUseAfter(schedule.time))}" ${schedule.runOnUse ? "" : "disabled"}><small data-run-on-use-error role="alert" hidden></small></div>
        <label class="field">Preset<select data-schedule-field="preset">${presetOptions.replace(`value="${escapeHtml(schedule.preset)}"`, (option) => `${option} selected`)}</select></label>
        <div class="field full">Lights <span class="check-row"><label class="check-pill"><input type="checkbox" data-schedule-field="allLights" ${allLights ? "checked" : ""}>All lights</label>${settings.devices.map((device) => `<label class="check-pill"><input type="checkbox" data-schedule-light="${escapeHtml(device.name)}" ${!allLights && schedule.lights.includes(device.name) ? "checked" : ""}>${escapeHtml(device.name)}</label>`).join("") || "No lights configured"}</span><small>${!schedule.preset || (!allLights && !schedule.lights.length) ? "This preset will not change the lights." : allLights ? "This preset will change all enabled lights." : "This preset will change the selected lights."}</small></div>
        <div class="field full">Floodlights <span class="radio-row" role="radiogroup" aria-label="Floodlights"><label class="radio-pill"><input type="radio" name="floodlights-${escapeHtml(schedule.id)}" value="on_home_network" data-floodlight-network ${floodlightAction === "on_home_network" ? "checked" : ""}><span>Turn on if on home network</span></label><label class="radio-pill"><input type="radio" name="floodlights-${escapeHtml(schedule.id)}" value="on" data-schedule-field="floodlights" ${floodlightAction === "on" ? "checked" : ""}>Turn on</label><label class="radio-pill"><input type="radio" name="floodlights-${escapeHtml(schedule.id)}" value="off" data-schedule-field="floodlights" ${floodlightAction === "off" ? "checked" : ""}>Turn off</label></span><small data-network-help>${escapeHtml(networkMessage(schedule))}</small></div>
        <div class="field full">System appearance<span class="radio-row appearance-options" role="radiogroup" aria-label="System appearance"><label class="radio-pill"><input type="radio" name="appearance-${escapeHtml(schedule.id)}" value="unchanged" data-schedule-field="systemAppearance" ${systemAppearance === "unchanged" ? "checked" : ""}>Leave unchanged</label><label class="radio-pill"><input type="radio" name="appearance-${escapeHtml(schedule.id)}" value="light" data-schedule-field="systemAppearance" ${systemAppearance === "light" ? "checked" : ""}>Light</label><label class="radio-pill"><input type="radio" name="appearance-${escapeHtml(schedule.id)}" value="dark" data-schedule-field="systemAppearance" ${systemAppearance === "dark" ? "checked" : ""}>Dark</label></span></div>
        ${isMobile ? (schedule.macCommand ? '<small class="field full">Also runs a Mac command</small>' : "") : `<label class="field full">Optional shell command<textarea data-schedule-field="shellCommand" placeholder="shortcuts run 'Wind Down'">${escapeHtml(schedule.shellCommand)}</textarea></label>
        <label class="check-pill administrator-check"><input type="checkbox" data-schedule-field="runAsAdministrator" ${schedule.runAsAdministrator ? "checked" : ""}>Run unattended as administrator</label>
        ${approvalControls}`}
      </div>
      ${isMobile ? "" : `<div class="warning">${warning} Only approve commands you trust. Referenced script files can change without reapproval.</div>
      <button class="secondary" data-test-schedule="${escapeHtml(schedule.id)}">Test automation now</button>`}
    </article>`;
  }).join("") : '<div class="empty">No automations yet. Add one with ＋.</div>';
  sizeShellCommandInputs();
}

const boltIcon = '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M13 2 4 14h7l-1 8 9-12h-7Z"/></svg>';
const lockIcon = '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

const chevronIcon = '<svg class="disclosure ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg>';
const removeIcon = '<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';

function shortcutTile(shortcut, color) {
  const icon = needsApproval(shortcut) ? lockIcon : shortcut.runAsAdministrator ? boltIcon : "";
  const action = editingShortcuts ? `data-expand-shortcut="${escapeHtml(shortcut.id)}"` : `data-run-shortcut="${escapeHtml(shortcut.id)}"`;
  return `<button class="preset-chip shortcut-button" ${action} data-shortcut-id="${escapeHtml(shortcut.id)}" aria-busy="${runningShortcuts.has(shortcut.id)}" title="${escapeHtml(shortcut.command)}" ${color ? `style="--group:${escapeHtml(color)}"` : ""}>${icon}<span>${escapeHtml(shortcut.name || "Untitled")}</span>${editingShortcuts ? chevronIcon : ""}</button>`;
}

function shortcutEditor(shortcut, index) {
  const groups = [{ id: "", name: "None" }, ...settings.shortcutGroups];
  return `
    <article class="editor-card expanded-editor shortcut-editor" data-shortcut-index="${index}" data-shortcut-id="${escapeHtml(shortcut.id)}">
      <div class="card-title collapsible-card-title" data-collapse-shortcut><input class="device-name-input" data-shortcut-field="name" value="${escapeHtml(shortcut.name)}" aria-label="Name" spellcheck="false"><span><button class="remove-button" data-remove-shortcut="${index}">Delete</button><button class="collapse-button" data-collapse-shortcut aria-label="Collapse shortcut">${chevronIcon}</button></span></div>
      <div class="field-grid">
        <label class="field full">Command<textarea data-shortcut-field="command" placeholder="Shell command" spellcheck="false">${escapeHtml(shortcut.command)}</textarea></label>
        <div class="field full">Group<span class="check-row">${groups.map((group) => `<button class="group-pill" data-set-shortcut-group="${escapeHtml(group.id)}" aria-pressed="${(shortcut.group || "") === group.id || (!group.id && !settings.shortcutGroups.some((item) => item.id === shortcut.group))}" ${group.color ? `style="--group:${escapeHtml(group.color)}"` : ""}>${escapeHtml(group.name || "Untitled")}</button>`).join("")}</span></div>
        <span class="shortcut-root-row"><label class="check-pill"><input type="checkbox" data-shortcut-field="runAsAdministrator" ${shortcut.runAsAdministrator ? "checked" : ""}>Run as root</label>${shortcut.privilegedApprovedCommand ? `<button class="text-button" data-revoke-shortcut="${escapeHtml(shortcut.id)}">Revoke</button>` : ""}</span>
      </div>
    </article>`;
}

function groupHeading(group) {
  if (!editingShortcuts) return `<h3 class="shortcut-group-heading" data-group-heading="${escapeHtml(group.id)}" style="--group:${escapeHtml(group.color || "var(--secondary)")}">${escapeHtml(group.name)}</h3>`;
  return `<div class="shortcut-group-heading editing" data-group-heading="${escapeHtml(group.id)}" style="--group:${escapeHtml(group.color || "var(--secondary)")}">
    <input class="device-name-input" data-group-field="name" data-group-id="${escapeHtml(group.id)}" value="${escapeHtml(group.name)}" aria-label="Group name" spellcheck="false">
    <span class="group-colors" role="group" aria-label="Color">${GROUP_COLORS.map((color) => `<button class="group-color" data-group-color="${color}" data-group-id="${escapeHtml(group.id)}" style="--swatch:${color}" aria-label="Color ${color}" aria-pressed="${group.color === color}"></button>`).join("")}</span>
    <button class="icon-button" data-remove-group="${escapeHtml(group.id)}" aria-label="Remove group" title="Remove group">${removeIcon}</button>
  </div>`;
}

function renderShortcuts() {
  if (isMobile) return;
  settings.shortcuts ??= [];
  settings.shortcutGroups ??= [];
  const list = $("#shortcut-list");
  list.classList.toggle("editing", editingShortcuts);
  $("#edit-shortcuts").textContent = editingShortcuts ? "Done" : "Edit";
  $("#edit-shortcuts").setAttribute("aria-pressed", String(editingShortcuts));
  $("#add-shortcut").hidden = !editingShortcuts;
  $("#add-shortcut-group").hidden = !editingShortcuts;
  const pending = pendingApprovals(settings.shortcuts);
  $("#shortcut-approval").hidden = !pending.length;
  $("#shortcut-approval-message").textContent = `${pending.length} root ${pending.length === 1 ? "command needs" : "commands need"} approval`;
  $("#approve-shortcuts").disabled = Boolean(approvingShortcuts);
  if (!settings.shortcuts.length && !settings.shortcutGroups.length) {
    list.innerHTML = '<div class="empty">No shortcuts yet. Press Edit, then ＋.</div>';
    return;
  }
  list.innerHTML = shortcutSections(settings.shortcuts, settings.shortcutGroups).map(({ group, entries }) => (group ? groupHeading(group) : "")
    + entries.map(({ shortcut, index }) => editingShortcuts && expandedShortcut === shortcut.id
      ? shortcutEditor(shortcut, index)
      : shortcutTile(shortcut, group?.color)).join("")).join("");
}

// Installs or repairs the helper if needed, then approves every pending root command with one prompt.
function approveShortcuts() {
  approvingShortcuts ??= (async () => {
    renderShortcuts();
    try {
      if (!privilegedService.installed || !privilegedService.healthy) {
        setStatus("Waiting for administrator approval…", "busy");
        setStatus(await call("install_privileged_service"));
        await refreshPrivilegedService();
      }
      if (!await save()) return false;
      setStatus("Waiting for administrator approval…", "busy");
      setStatus(await call("approve_shortcuts"));
      if (!demoMode) settings.shortcuts = (await call("get_settings")).shortcuts;
      return true;
    } catch (error) {
      setStatus(String(error), "error");
      return false;
    } finally {
      approvingShortcuts = null;
      renderShortcuts();
    }
  })();
  return approvingShortcuts;
}

async function runShortcut(id) {
  const shortcut = settings.shortcuts.find((item) => item.id === id);
  if (!shortcut || runningShortcuts.has(id)) return;
  if (needsApproval(shortcut) && !await approveShortcuts()) return;
  runningShortcuts.add(id);
  renderShortcuts();
  setStatus(`Running ${shortcut.name}…`, "busy");
  try { setStatus(await call("run_shortcut", { id })); }
  catch (error) { setStatus(String(error), "error"); }
  finally {
    runningShortcuts.delete(id);
    renderShortcuts();
  }
}

function sizeShellCommandInput(input) {
  if (!input.getClientRects().length) return;
  input.style.height = "auto";
  const style = getComputedStyle(input);
  input.style.height = `${input.scrollHeight + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)}px`;
}

function sizeShellCommandInputs() {
  document.querySelectorAll('textarea[data-schedule-field="shellCommand"]').forEach(sizeShellCommandInput);
}

window.addEventListener("resize", sizeShellCommandInputs);

function renderPrivilegedService() {
  if (isMobile) return;
  const title = privilegedService.installed
    ? !privilegedService.healthy ? "Repair required" : privilegedService.current ? "Ready" : "Update required"
    : "Not installed";
  $("#privileged-service-title").textContent = title;
  $("#privileged-service-message").textContent = privilegedService.message;
  $("#privileged-service-dot").classList.toggle("off", !privilegedService.installed || !privilegedService.healthy || !privilegedService.current);
  $("#privileged-service-install").textContent = privilegedService.installed
    ? privilegedService.healthy ? "Update" : "Repair"
    : "Install";
  $("#privileged-service-remove").hidden = !privilegedService.installed;
  $("#service-notice").hidden = !privilegedService.installed || (privilegedService.healthy && privilegedService.current);
  $("#service-notice-title").textContent = title;
  $("#service-notice-message").textContent = privilegedService.message;
  $("#service-notice-action").textContent = privilegedService.healthy ? "Update now" : "Repair now";
}

async function refreshPrivilegedService() {
  if (isMobile) return;
  privilegedService = await call("privileged_service_status");
  renderPrivilegedService();
}

function refreshScheduleAvailability() {
  if (document.hidden) return;
  if (!settings) return;
  document.querySelectorAll("[data-schedule-pause-status]").forEach((status) => {
    const schedule = settings.schedules[Number(status.dataset.schedulePauseStatus)];
    if (!schedule) return;
    const label = schedulePauseLabel(schedule);
    if (status.textContent !== label) status.textContent = label;
    status.hidden = !label;
    const summary = status.closest("[data-expand-schedule]");
    if (summary) summary.dataset.enabled = String(isScheduleEnabled(schedule));
    const card = status.closest("[data-schedule-index]");
    if (!card) return;
    const enabled = isScheduleEnabled(schedule);
    card.querySelector('[data-schedule-field="enabled"]').checked = enabled;
    const dropdown = card.querySelector("[data-disable-schedule]");
    dropdown.hidden = !enabled;
    dropdown.disabled = !enabled;
  });
}

function renderDevices() {
  $("#device-editor").innerHTML = settings.devices.length ? settings.devices.map((device, index) => {
    const editorKey = `device:${index}`;
    if (expandedEditorKey !== editorKey) {
      return `<div class="light-tile" data-device-index="${index}"><input type="checkbox" data-device-field="enabled" aria-label="${escapeHtml(device.name)} enabled" ${device.enabled ? "checked" : ""}><button class="light-tile-open" data-expand-editor="${editorKey}"><strong>${escapeHtml(device.name)}</strong><small>${device.identifier.startsWith("UNPAIRED-") ? "Unpaired" : device.profile === "h6005" ? "H6005" : "H6001"}</small></button></div>`;
    }
    return `
    <article class="editor-card expanded-editor" data-editor-key="${editorKey}" data-device-index="${index}">
      <div class="card-title collapsible-card-title" data-collapse-editor-header><span class="inline"><input type="checkbox" data-device-field="enabled" aria-label="Enabled" ${device.enabled ? "checked" : ""}><input class="device-name-input" data-device-field="name" value="${escapeHtml(device.name)}" aria-label="Name" spellcheck="false"></span><span><button class="remove-button" data-remove-device="${index}">Remove</button><button class="collapse-button" data-collapse-editor aria-label="Collapse light"><svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" aria-hidden="true"><path d="m9 5 7 7-7 7"/></svg></button></span></div>
      <div class="field-grid">
        <label class="field">Protocol<select data-device-field="profile"><option value="classic" ${device.profile === "classic" ? "selected" : ""}>Classic (H6001)</option><option value="h6005" ${device.profile === "h6005" ? "selected" : ""}>H6005</option></select></label>
        <label class="field full">Bluetooth identifier<input class="identifier-input" data-device-field="identifier" value="${escapeHtml(canonicalIdentifier(device.identifier))}" spellcheck="false"></label>
      </div>
    </article>`;
  }).join("") : '<div class="empty">No lights connected.</div>';
  document.querySelectorAll(".device-name-input").forEach(sizeNameInput);

  $("#discovered-devices").innerHTML = discovered.map((device, index) => {
    const configuredDevice = configuredDeviceFor(device);
    const detail = configuredDevice
      ? `<small class="already-added">Already added as ${escapeHtml(configuredDevice.name)}</small>`
      : `<small class="muted">Detected ${protocolForDeviceName(device.name) === "h6005" ? "H6005" : "Classic (H6001)"} protocol</small>`;
    const action = configuredDevice
      ? '<button class="secondary compact" disabled>Added</button>'
      : `<button class="primary compact" data-add-discovered="${index}">Add</button>`;
    const pairs = !configuredDevice ? settings.devices.filter(light => light.identifier.startsWith("UNPAIRED-")).map(light => `<button class="secondary compact" data-pair-light="${escapeHtml(light.identifier)}" data-discovered-index="${index}">Pair ${escapeHtml(light.name)}</button>`).join("") : "";
    return `<article class="editor-card"><div class="card-title"><span><strong>${escapeHtml(device.name)}</strong>${detail}</span>${action}</div><div class="sync-actions">${pairs}</div></article>`;
  }).join("");
}

function renderExperimentTargets() {
  const target = $("#experimental-target");
  target.innerHTML = settings.devices
    .filter((device) => device.enabled)
    .map((device) => `<option value="${escapeHtml(device.name)}">${escapeHtml(device.name)} · ${device.profile === "h6005" ? "H6005" : "H6001"}</option>`)
    .join("") || '<option value="">No enabled lights</option>';
  $("#experimental-test").disabled = !settings.devices.some((device) => device.enabled);
}

function renderBreathingControls() {
  const interval = $("#breathing-interval");
  interval.value = settings.breathingIntervalMs;
  const label = `${settings.breathingIntervalMs} ms`;
  interval.setAttribute("aria-valuetext", label);
  $("#breathing-interval-output").value = label;
  $("#breathing-color-step").value = settings.breathingColorStep;
  $("#breathing-color-step-output").value = String(settings.breathingColorStep);
  $("#white-breathing-sweep").value = settings.whiteBreathingSweepSeconds;
  const sweepLabel = `${settings.whiteBreathingSweepSeconds} s each way`;
  $("#white-breathing-sweep-output").value = sweepLabel;
  $("#white-breathing-sweep").setAttribute("aria-valuetext", sweepLabel);
  $(".white-breathing-controls").hidden = !whiteBreathingAvailable(controlled());
  syncRangeFills();
}

function renderAll() {
  renderLightPicker();
  renderLightSelection();
  paintBreathingPlayback();
  $("#connection-hold-seconds").value = settings.connectionHoldSeconds;
  renderBreathingControls();
  renderScenes();
  renderQuickPresets();
  renderPresets();
  renderSchedules();
  renderShortcuts();
  renderDevices();
  renderExperimentTargets();
  renderPrivilegedService();
  syncRangeFills();
}

function uniqueId() {
  return globalThis.crypto?.randomUUID?.() || `schedule-${Date.now()}`;
}

function sizeNameInput(input) {
  const style = getComputedStyle(input);
  const context = document.createElement("canvas").getContext("2d");
  context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const textWidth = Math.max(...(input.value || " ").split("\n").map((line) => context.measureText(line).width));
  const inset = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
  input.style.width = `${Math.ceil(textWidth + inset + 1)}px`;
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight + parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)}px`;
}

function confirmScheduleRemoval(schedule) {
  const dialog = $("#remove-schedule-dialog");
  $("#remove-schedule-message").textContent = `Remove “${schedule.name || "Untitled automation"}”? This cannot be undone.`;
  dialog.returnValue = "cancel";
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "remove"), { once: true });
    dialog.showModal();
  });
}

document.addEventListener("click", async (event) => {
  const editScheduleName = event.target.closest("[data-edit-schedule-name]");
  if (editScheduleName) {
    const input = editScheduleName.parentElement.querySelector("textarea");
    editScheduleName.hidden = true;
    input.hidden = false;
    sizeNameInput(input);
    input.focus();
    input.select();
    return;
  }
  const expandSchedule = event.target.closest("[data-expand-schedule]");
  if (expandSchedule) {
    const id = expandSchedule.dataset.expandSchedule;
    automationEditors.expandedIds.add(id);
    renderSchedules();
    [...document.querySelectorAll("[data-collapse-schedule]")].find((button) => button.dataset.collapseSchedule === id)?.focus();
    return;
  }
  const collapseSchedule = event.target.closest("[data-collapse-schedule]");
  const scheduleHeader = event.target.closest("[data-collapse-schedule-header]");
  if (collapseSchedule || (scheduleHeader && !event.target.closest("button, input, select, option, textarea, label"))) {
    const id = collapseSchedule?.dataset.collapseSchedule || scheduleHeader.dataset.collapseScheduleHeader;
    automationEditors.expandedIds.delete(id);
    renderSchedules();
    [...document.querySelectorAll("[data-expand-schedule]")].find((button) => button.dataset.expandSchedule === id)?.focus();
    return;
  }
  const collapseEditor = event.target.closest("[data-collapse-editor]");
  if (collapseEditor) {
    expandedEditorKey = null;
    renderPresets();
    renderDevices();
    return;
  }
  const collapseEditorHeader = event.target.closest("[data-collapse-editor-header]");
  const clickedHeaderControl = event.target.closest("button, input, select, textarea, a");
  if (collapseEditorHeader && !clickedHeaderControl) {
    event.preventDefault();
    expandedEditorKey = null;
    renderPresets();
    renderDevices();
    return;
  }
  const expandEditor = event.target.closest("[data-expand-editor]");
  if (expandEditor) {
    expandedEditorKey = expandEditor.dataset.expandEditor;
    renderPresets();
    renderDevices();
    return;
  }
  const clickedEditor = event.target.closest("[data-editor-key]");
  // Re-rendering here would detach a tile's switch before its change event reaches the document,
  // and ＋ has just opened its new preset.
  if (expandedEditorKey && clickedEditor?.dataset.editorKey !== expandedEditorKey && !event.target.closest(".light-tile input, #add-preset")) {
    expandedEditorKey = null;
    renderPresets();
    renderDevices();
  }

  const pageButton = event.target.closest("[data-page], [data-page-link]");
  if (pageButton) showPage(pageButton.dataset.page || pageButton.dataset.pageLink);

  const presetButton = event.target.closest("[data-preset]");
  if (presetButton) queueControl({ command: "preset", name: presetButton.dataset.preset, device: null });

  const powerButton = event.target.closest("[data-power]");
  if (powerButton) queueControl({ command: "power", on: powerButton.dataset.power === "true", device: null });

  const floodlightButton = event.target.closest("[data-floodlights]");
  if (floodlightButton) {
    // Any manual floodlight command cancels a pending timed auto-off.
    renderFloodlightTimer({ state: "idle" });
    const on = floodlightButton.dataset.floodlights === "true";
    const offAfterSeconds = Number(floodlightButton.dataset.floodlightsOffAfter) || null;
    setFloodlightsBusy(true);
    setStatus(`Turning floodlights ${on ? "on" : "off"}…`, "busy");
    // Cancel stops waiting; a relayed request is withdrawn if the Mac hasn't taken it yet.
    const cancel = new AbortController();
    const cancelled = new Promise((_, reject) => cancel.signal.addEventListener("abort", () => reject(cancel.signal.reason)));
    const cancelButton = $("#status-cancel");
    cancelButton.onclick = () => cancel.abort(Error("Cancelled"));
    cancelButton.hidden = false;
    try {
      setStatus(await Promise.race([call("set_floodlights", { on, offAfterSeconds, signal: cancel.signal }), cancelled]));
    } catch (error) {
      if (cancel.signal.aborted) setStatus("Cancelled");
      else setStatus(String(error.message ?? error), "error");
    } finally {
      cancelButton.hidden = true;
      cancelButton.onclick = null;
      setFloodlightsBusy(false);
    }
  }

  const setPresetCurrent = event.target.closest("[data-set-preset-current]");
  if (setPresetCurrent) {
    const preset = settings.presets[Number(setPresetCurrent.dataset.setPresetCurrent)];
    preset.mode = settings.mode === "white" ? "white" : "color";
    preset.value = preset.mode === "white" ? settings.white : settings.color;
    preset.brightness = settings.brightness;
    await save(); renderAll();
  }
  const removePreset = event.target.closest("[data-remove-preset]");
  if (removePreset) {
    expandedEditorKey = null;
    const [removed] = settings.presets.splice(Number(removePreset.dataset.removePreset), 1);
    settings.schedules.forEach((schedule) => { if (schedule.preset === removed.name) schedule.preset = ""; });
    await save(); renderAll();
  }
  const removeSchedule = event.target.closest("[data-remove-schedule]");
  if (removeSchedule) {
    const index = Number(removeSchedule.dataset.removeSchedule);
    const schedule = settings.schedules[index];
    if (!await confirmScheduleRemoval(schedule)) return;
    if (schedule.privilegedApprovedCommand) {
      setStatus("Revoking administrator approval…", "busy");
      try { await call("revoke_privileged_job", { id: schedule.id }); }
      catch (error) { setStatus(String(error), "error"); return; }
    }
    automationEditors.expandedIds.delete(schedule.id);
    settings.schedules.splice(index, 1); await save(); renderSchedules();
  }
  const removeDevice = event.target.closest("[data-remove-device]");
  if (removeDevice) {
    expandedEditorKey = null;
    const [removed] = settings.devices.splice(Number(removeDevice.dataset.removeDevice), 1);
    settings.schedules.forEach((schedule) => { schedule.lights = schedule.lights.filter((name) => name !== removed.name); });
    await save(); renderAll();
  }

  const pairLight = event.target.closest("[data-pair-light]");
  if (pairLight) {
    try { await sync.pair(pairLight.dataset.pairLight, discovered[Number(pairLight.dataset.discoveredIndex)].identifier); }
    catch (error) { setStatus(String(error), "error"); }
    return;
  }
  const addDiscovered = event.target.closest("[data-add-discovered]");
  if (addDiscovered) {
    const device = discovered[Number(addDiscovered.dataset.addDiscovered)];
    const configuredDevice = configuredDeviceFor(device);
    if (configuredDevice) {
      setStatus(`Already added as ${configuredDevice.name}`);
      renderDevices();
      return;
    }
    settings.devices.push({ ...device, name: freeName(settings.devices.map((other) => other.name), device.name), identifier: canonicalIdentifier(device.identifier), profile: protocolForDeviceName(device.name), enabled: true });
    expandedEditorKey = `device:${settings.devices.length - 1}`;
    await save(); renderAll();
  }

  const test = event.target.closest("[data-test-schedule]");
  if (test) {
    await save(); setStatus("Running test…", "busy");
    try { setStatus(await call("test_schedule", { id: test.dataset.testSchedule })); }
    catch (error) { setStatus(String(error), "error"); }
  }

  const runShortcutButton = event.target.closest("[data-run-shortcut]");
  if (runShortcutButton) return runShortcut(runShortcutButton.dataset.runShortcut);
  const expandShortcut = event.target.closest("[data-expand-shortcut]");
  if (expandShortcut) {
    expandedShortcut = expandShortcut.dataset.expandShortcut;
    renderShortcuts();
    return;
  }
  const collapseShortcut = event.target.closest("[data-collapse-shortcut]");
  if (collapseShortcut && (event.target.closest(".collapse-button") || !event.target.closest("button, input"))) {
    expandedShortcut = null;
    renderShortcuts();
    return;
  }
  const setGroup = event.target.closest("[data-set-shortcut-group]");
  if (setGroup) {
    const shortcut = settings.shortcuts[Number(setGroup.closest("[data-shortcut-index]").dataset.shortcutIndex)];
    shortcut.group = setGroup.dataset.setShortcutGroup;
    await save(); renderShortcuts();
    return;
  }
  const groupColor = event.target.closest("[data-group-color]");
  if (groupColor) {
    settings.shortcutGroups.find((group) => group.id === groupColor.dataset.groupId).color = groupColor.dataset.groupColor;
    await save(); renderShortcuts();
    return;
  }
  const removeGroup = event.target.closest("[data-remove-group]");
  if (removeGroup) {
    const id = removeGroup.dataset.removeGroup;
    settings.shortcutGroups = settings.shortcutGroups.filter((group) => group.id !== id);
    settings.shortcuts.forEach((shortcut) => { if (shortcut.group === id) shortcut.group = ""; });
    await save(); renderShortcuts();
    return;
  }
  const removeShortcut = event.target.closest("[data-remove-shortcut]");
  if (removeShortcut) {
    const index = Number(removeShortcut.dataset.removeShortcut);
    const shortcut = settings.shortcuts[index];
    if (shortcut.privilegedApprovedCommand) {
      setStatus("Revoking administrator approval…", "busy");
      try { await call("revoke_shortcut", { id: shortcut.id }); }
      catch (error) { setStatus(String(error), "error"); return; }
    }
    settings.shortcuts.splice(index, 1);
    expandedShortcut = null;
    await save(); renderShortcuts();
    return;
  }
  const revokeShortcut = event.target.closest("[data-revoke-shortcut]");
  if (revokeShortcut) {
    setStatus("Waiting for administrator approval…", "busy");
    try {
      setStatus(await call("revoke_shortcut", { id: revokeShortcut.dataset.revokeShortcut }));
      const shortcut = settings.shortcuts.find((item) => item.id === revokeShortcut.dataset.revokeShortcut);
      if (shortcut) shortcut.privilegedApprovedCommand = "";
      renderShortcuts();
    } catch (error) { setStatus(String(error), "error"); }
    return;
  }

  const approvePrivileged = event.target.closest("[data-approve-privileged]");
  if (approvePrivileged) {
    if (approvingPrivilegedJob) return;
    if (!privilegedService.installed || !privilegedService.healthy) {
      showPage("settings-page");
      setStatus(privilegedService.installed
        ? "Repair the privileged automation service first"
        : "Install the privileged automation service first", "error");
      return;
    }
    approvingPrivilegedJob = true;
    document.querySelectorAll("[data-approve-privileged]").forEach((button) => { button.disabled = true; });
    try {
      if (!await save()) return;
      setStatus("Waiting for administrator approval…", "busy");
      setStatus(await call("approve_privileged_job", { id: approvePrivileged.dataset.approvePrivileged }));
      settings = demoMode ? settings : await call("get_settings");
      if (demoMode) {
        const schedule = settings.schedules.find((item) => item.id === approvePrivileged.dataset.approvePrivileged);
        schedule.privilegedApprovedCommand = schedule.shellCommand.trim();
        schedule.privilegedApprovedAt = new Date().toISOString();
      }
      renderSchedules();
    } catch (error) { setStatus(String(error), "error"); }
    finally {
      approvingPrivilegedJob = false;
      document.querySelectorAll("[data-approve-privileged]").forEach((button) => { button.disabled = false; });
    }
  }

  const revokePrivileged = event.target.closest("[data-revoke-privileged]");
  if (revokePrivileged) {
    setStatus("Waiting for administrator approval…", "busy");
    try {
      setStatus(await call("revoke_privileged_job", { id: revokePrivileged.dataset.revokePrivileged }));
      const schedule = settings.schedules.find((item) => item.id === revokePrivileged.dataset.revokePrivileged);
      schedule.runAsAdministrator = false;
      schedule.privilegedApprovedCommand = "";
      schedule.privilegedApprovedAt = "";
      renderSchedules();
    } catch (error) { setStatus(String(error), "error"); }
  }
});

document.addEventListener("input", (event) => {
  if (event.target.matches('input[type="range"]')) syncRangeFill(event.target);
  if (event.target.matches('textarea[data-schedule-field="shellCommand"]')) {
    sizeShellCommandInput(event.target);
  }
  if (event.target.matches(".device-name-input")) sizeNameInput(event.target);
  if (event.target.matches('[data-preset-index] input[data-preset-field="brightness"]')) {
    event.target.closest("label").querySelector("span").textContent = `${event.target.value}%`;
  }
  if (!event.target.hasAttribute("data-schedule-name-input")) return;
  const card = event.target.closest("[data-schedule-index]");
  const schedule = settings.schedules[Number(card.dataset.scheduleIndex)];
  // Keep the last name while the field is empty; an automation can't be saved without one.
  schedule.name = event.target.value.trim() ? event.target.value : schedule.name;
  card.querySelector("[data-edit-schedule-name]").textContent = schedule.name || "Untitled automation";
  sizeNameInput(event.target);
  save();
});

document.addEventListener("focusout", (event) => {
  if (!event.target.hasAttribute("data-schedule-name-input")) return;
  if (!event.target.value.trim()) event.target.value = event.target.parentElement.querySelector("[data-edit-schedule-name]").textContent;
  event.target.hidden = true;
  event.target.parentElement.querySelector("[data-edit-schedule-name]").hidden = false;
});

// A click also fires when the radio is already selected, allowing the home network to be saved again.
document.addEventListener("click", async (event) => {
  if (!event.target.matches("[data-floodlight-network]")) return;
  const card = event.target.closest("[data-schedule-index]");
  const schedule = settings.schedules[Number(card.dataset.scheduleIndex)];
  const previous = structuredClone(schedule);
  const selection = Symbol();
  networkSelections.set(schedule.id, selection);
  const fingerprint = await refreshHomeNetwork();
  if (networkSelections.get(schedule.id) !== selection || !settings.schedules.includes(schedule)) return;
  if (!fingerprint) {
    setStatus(networkMessage(schedule), "error");
    renderSchedules();
    return;
  }
  schedule.floodlights = "on_home_network";
  schedule.floodlightNetwork = fingerprint;
  if (!await save()) Object.assign(schedule, previous);
  renderSchedules();
});

document.addEventListener("change", async (event) => {
  const presetCard = event.target.closest("[data-preset-index]");
  if (presetCard && (event.target.dataset.presetField || event.target.hasAttribute("data-preset-color"))) {
    const preset = settings.presets[Number(presetCard.dataset.presetIndex)];
    if (event.target.hasAttribute("data-preset-color")) {
      preset.value = preset.mode === "color"
        ? colorAtHue(Number(event.target.value))
        : whiteAtPosition(Number(event.target.value) / 100);
    } else {
      const field = event.target.dataset.presetField;
      const oldName = preset.name;
      if (field === "name") {
        const name = event.target.value.trim();
        if (!name) {
          event.target.value = oldName;
          return;
        }
        preset.name = freeName(settings.presets.filter((other) => other !== preset).map((other) => other.name), name);
      } else {
        preset[field] = field === "brightness" ? Number(event.target.value) / 100 : event.target.value;
      }
      if (field === "name") {
        sync?.renamePreset(oldName, preset.name);
        settings.schedules.forEach((schedule) => { if (schedule.preset === oldName) schedule.preset = preset.name; });
      }
    }
    await save(); renderAll();
  }
  if (event.target.dataset.groupField) {
    const group = settings.shortcutGroups.find((item) => item.id === event.target.dataset.groupId);
    group.name = event.target.value.trim() || "Untitled";
    await save(); renderShortcuts();
    return;
  }
  const shortcutCard = event.target.closest("[data-shortcut-index]");
  if (shortcutCard && event.target.dataset.shortcutField) {
    const shortcut = settings.shortcuts[Number(shortcutCard.dataset.shortcutIndex)];
    const field = event.target.dataset.shortcutField;
    shortcut[field] = event.target.type === "checkbox" ? event.target.checked : event.target.value;
    if (field === "name" && !shortcut.name.trim()) shortcut.name = "Untitled";
    await save(); renderShortcuts();
    return;
  }
  const scheduleCard = event.target.closest("[data-schedule-index]");
  if (scheduleCard && event.target.hasAttribute("data-disable-schedule")) {
    const schedule = settings.schedules[Number(scheduleCard.dataset.scheduleIndex)];
    const previousDeadline = schedule.disabledUntil;
    try {
      disableScheduleFor(schedule, Number(event.target.value));
      if (!await save()) schedule.disabledUntil = previousDeadline;
    } catch (error) {
      setStatus(String(error), "error");
    }
    renderSchedules();
    return;
  }
  if (scheduleCard && (event.target.dataset.scheduleField || event.target.dataset.scheduleLight)) {
    const schedule = settings.schedules[Number(scheduleCard.dataset.scheduleIndex)];
    const previous = structuredClone(schedule);
    if (event.target.dataset.scheduleField) {
      const field = event.target.dataset.scheduleField;
      schedule[field] = event.target.type === "checkbox" ? event.target.checked : event.target.value;
      if (field === "enabled") schedule.disabledUntil = null;
      if (field === "allLights") schedule.lights = [];
      if (field === "runOnUse" && schedule.runOnUse) schedule.runOnUseAfter = scheduleCard.querySelector('[data-schedule-field="runOnUseAfter"]').value;
      if (field === "floodlights") {
        networkSelections.delete(schedule.id);
        schedule.floodlightNetwork = null;
        await refreshHomeNetwork();
      }
    }
    if (event.target.dataset.scheduleLight) {
      schedule.allLights = false;
      const light = event.target.dataset.scheduleLight;
      schedule.lights = event.target.checked ? [...new Set([...schedule.lights, light])] : schedule.lights.filter((name) => name !== light);
    }
    const useError = runOnUseError(schedule);
    if (useError || !await save()) Object.assign(schedule, previous);
    renderSchedules();
    if (useError) {
      const message = $(`[data-schedule-index="${scheduleCard.dataset.scheduleIndex}"] [data-run-on-use-error]`);
      message.textContent = useError;
      message.hidden = false;
    }
  }
  const deviceCard = event.target.closest("[data-device-index]");
  if (deviceCard && event.target.dataset.deviceField) {
    const device = settings.devices[Number(deviceCard.dataset.deviceIndex)];
    const oldName = device.name;
    const field = event.target.dataset.deviceField;
    if (field === "name" && !event.target.value.trim()) {
      event.target.value = device.name;
      sizeNameInput(event.target);
      return;
    }
    if (field === "identifier") {
      const identifier = canonicalIdentifier(event.target.value);
      const owner = settings.devices.find((other) => other !== device && canonicalIdentifier(other.identifier) === identifier);
      if (!identifier || owner) {
        event.target.value = canonicalIdentifier(device.identifier);
        if (owner) setStatus(`${owner.name} already uses that Bluetooth identifier`, "error");
        return;
      }
    }
    device[field] = event.target.type === "checkbox"
      ? event.target.checked
      : field === "identifier" ? canonicalIdentifier(event.target.value) : field === "name" ? freeName(settings.devices.filter((other) => other !== device).map((other) => other.name), event.target.value.trim()) : event.target.value;
    if (field === "name") {
      settings.schedules.forEach((schedule) => { schedule.lights = schedule.lights.map((name) => name === oldName ? device.name : name); });
      if (renameDeselected(deselectedLights, oldName, device.name)) storeDeselected(deselectedLights);
    }
    await save(); renderAll();
  }
});

$("#hue-track").addEventListener("pointerdown", () => { huePointerDown = true; });
for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) {
  $("#hue-track").addEventListener(event, () => {
    huePointerDown = false;
    paintBreathingPlayback();
  });
}
makeDraggable($("#hue-track"), (position) => updateHue(position * 360));
$("#white-track").addEventListener("pointerdown", () => { whitePointerDown = true; });
for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) {
  $("#white-track").addEventListener(event, () => {
    whitePointerDown = false;
    paintBreathingPlayback();
  });
}
makeDraggable($("#white-track"), updateWhite);
// The keys a native slider answers to; null for any other key.
function sliderKeyValue(event, { step, maximum }) {
  if (event.metaKey) return null;
  const value = Number(event.currentTarget.getAttribute("aria-valuenow"));
  const target = {
    ArrowLeft: value - step, ArrowDown: value - step, ArrowRight: value + step, ArrowUp: value + step,
    PageDown: value - step * 5, PageUp: value + step * 5, Home: 0, End: maximum,
  }[event.key];
  return target === undefined ? null : Math.max(0, Math.min(maximum, target));
}
$("#hue-track").addEventListener("keydown", (event) => {
  const hue = sliderKeyValue(event, { step: 3, maximum: 360 });
  if (hue === null) return;
  event.preventDefault();
  updateHue(hue);
  if (activeEffect !== "breathe") save();
});
$("#white-track").addEventListener("keydown", (event) => {
  const warmth = sliderKeyValue(event, { step: 2, maximum: 100 });
  if (warmth === null) return;
  event.preventDefault();
  updateWhite(warmth / 100);
  if (activeEffect !== "white-breathe") save();
});
$("#brightness").addEventListener("input", (event) => {
  settings.brightness = Number(event.target.value) / 100;
  $("#brightness-output").value = `${event.target.value}%`;
  queueControl({ command: "brightness", value: settings.brightness, device: null });
});
$("#brightness").addEventListener("change", save);

// Stopping breathing keeps its last color as the selection (the backend saves it too).
function keepBreathingSelection() {
  const frame = latestBreathingFrame;
  if (!frame || !["breathe", "white-breathe"].includes(activeEffect)) return;
  if (frame.mode === "white") {
    const position = whitePlaybackPosition(frame.position);
    Object.assign(settings, { mode: "white", white: whiteAtPosition(position), whiteKelvin: kelvinAtPosition(position) });
  } else {
    Object.assign(settings, { mode: "color", color: colorAtHue(frame.position / 1530 * 360) });
  }
  root.dataset.lightMode = settings.mode;
}

async function toggleEffect(effect) {
  const starting = activeEffect !== effect;
  setStatus(starting ? `Starting ${effect}…` : `Stopping ${effect}…`, "busy");
  keepBreathingSelection();
  try {
    if (starting && activeEffect) {
      await call("execute_control", { command: { command: "stop_effect" } });
      setEffectActive(null);
    }
    const message = await call("execute_control", {
      command: starting
        ? effect === "party"
          ? { command: "party", device: null }
          : effect === "white-breathe"
            ? whiteBreathingCommand(settings.whiteBreathingSweepSeconds)
            : {
              command: "breathe",
              interval_ms: settings.breathingIntervalMs,
              color_step: settings.breathingColorStep,
              device: null,
            }
        : { command: "stop_effect" },
    });
    setEffectActive(starting && !message.includes("Bluetooth is off") ? effect : null);
    setStatus(message);
  } catch (error) {
    setEffectActive(null);
    setStatus(String(error), "error");
  }
}

$("#scene-chips").addEventListener("click", (event) => {
  const chip = event.target.closest("[data-scene]");
  if (chip) toggleScene(chip.dataset.scene);
});
$("#diy-breathe-speed").addEventListener("input", (event) => {
  settings.diyBreatheSpeed = Number(event.target.value);
  $("#diy-breathe-speed-output").value = event.target.value;
  syncRangeFill(event.target);
});
$("#diy-breathe-speed").addEventListener("change", async () => {
  if (!await save()) return;
  if (activeScene !== "diy") return;
  try {
    setStatus(await call("execute_control", { command: sceneControl("diy") }));
  } catch (error) {
    setStatus(String(error), "error");
  }
});
$("#party-button").addEventListener("click", () => toggleEffect("party"));
$("#breathing-button").addEventListener("click", () => toggleEffect("breathe"));
$("#white-breathing-button").addEventListener("click", () => toggleEffect("white-breathe"));
$("#white-breathing-sweep").addEventListener("input", (event) => {
  settings.whiteBreathingSweepSeconds = Number(event.target.value);
  renderBreathingControls();
});
$("#white-breathing-sweep").addEventListener("change", async () => {
  if (!await save()) return;
  if (activeEffect === "white-breathe") {
    try {
      setStatus(await call("execute_control", {
        command: whiteBreathingPaceCommand(settings.whiteBreathingSweepSeconds),
      }));
    } catch (error) {
      setStatus(String(error), "error");
    }
  }
});
$("#breathing-interval").addEventListener("input", (event) => {
  settings.breathingIntervalMs = Number(event.target.value);
  renderBreathingControls();
});
$("#breathing-interval").addEventListener("change", async () => {
  await save();
  if (activeEffect === "breathe") {
    await toggleEffect("breathe");
    await toggleEffect("breathe");
  }
});
$("#breathing-color-step").addEventListener("input", (event) => {
  const nextStep = Number(event.target.value);
  settings.breathingColorStep = nextStep;
  renderBreathingControls();
});
$("#breathing-color-step").addEventListener("change", async () => {
  await save();
  if (activeEffect === "breathe") {
    await toggleEffect("breathe");
    await toggleEffect("breathe");
  }
});

$("#experimental-candidate").addEventListener("change", (event) => {
  $("#experimental-payload").value = event.target.value;
});
$("#experimental-test").addEventListener("click", () => {
  const device = $("#experimental-target").value;
  if (!device) return setStatus("Choose an enabled light", "error");
  queueControl({ command: "experiment", payload: $("#experimental-payload").value.trim(), device });
});
$("#experimental-restore").addEventListener("click", () => {
  const device = $("#experimental-target").value || null;
  queueControl({ command: "color", value: settings.color, brightness: settings.brightness, device });
});

$("#add-preset").addEventListener("click", async () => {
  settings.presets.push({ name: nextPresetName(settings.presets.map((preset) => preset.name)), mode: "color", value: "#8e72e8", brightness: 0.5 });
  expandedEditorKey = `preset:${settings.presets.length - 1}`;
  await save(); renderAll();
});
$("#edit-shortcuts").addEventListener("click", () => {
  editingShortcuts = !editingShortcuts;
  expandedShortcut = null;
  renderShortcuts();
});
$("#add-shortcut").addEventListener("click", async () => {
  const shortcut = newShortcut(uniqueId());
  settings.shortcuts.unshift(shortcut);
  expandedShortcut = shortcut.id;
  await save(); renderShortcuts();
  $("#shortcut-list .shortcut-editor [data-shortcut-field=\"name\"]")?.select();
});
$("#add-shortcut-group").addEventListener("click", async () => {
  settings.shortcutGroups.push({ id: uniqueId(), name: "New group", color: GROUP_COLORS[settings.shortcutGroups.length % GROUP_COLORS.length] });
  await save(); renderShortcuts();
  [...document.querySelectorAll('[data-group-field="name"]')].at(-1)?.select();
});
$("#approve-shortcuts").addEventListener("click", () => approveShortcuts());
makeSortable($("#shortcut-list"), {
  itemSelector: ".shortcut-button",
  ignoreSelector: ".shortcut-editor",
  onSort: async (children) => {
    const layout = children.map((child) => child.dataset.groupHeading !== undefined
      ? { group: child.dataset.groupHeading }
      : { shortcut: child.dataset.shortcutId });
    settings.shortcuts = reorderFromLayout(settings.shortcuts, layout);
    await save(); renderShortcuts();
  },
});
$("#add-schedule").addEventListener("click", async () => {
  const fingerprint = await refreshHomeNetwork();
  settings.schedules.push({ id: uniqueId(), name: "New automation", time: "20:00", runOnUse: false, runOnUseAfter: "", enabled: true, lights: [], allLights: true, preset: settings.presets[0]?.name || "", floodlights: "on_home_network", floodlightNetwork: fingerprint, systemAppearance: "unchanged", shellCommand: "", runAsAdministrator: false, privilegedApprovedCommand: "", privilegedApprovedAt: "" });
  automationEditors.expandedIds.add(settings.schedules.at(-1).id);
  await save(); renderSchedules();
});
bindLightPicker($("#light-picker"), (name, selected) => {
  if (selected) deselectedLights.delete(name);
  else deselectedLights.add(name);
  storeDeselected(deselectedLights);
  renderScenes();
  renderBreathingControls();
});

makeSortable($("#device-editor"), {
  itemSelector: ".light-tile",
  ignoreSelector: "input",
  onSort: async (tiles) => {
    const expanded = expandedEditorKey?.startsWith("device:") ? settings.devices[Number(expandedEditorKey.slice(7))] : null;
    settings.devices = tiles.map((tile) => settings.devices[Number(tile.dataset.deviceIndex)]);
    if (expanded) expandedEditorKey = `device:${settings.devices.indexOf(expanded)}`;
    await save(); renderAll();
  },
});

$("#discover-button").addEventListener("click", async () => {
  setStatus("Scanning for Govee lights…", "busy");
  setDiscoveryBusy(true);
  try {
    discovered = (await call("discover_lights")).map((device) => ({
      ...device,
      identifier: canonicalIdentifier(device.identifier),
    }));
    await sync?.observe(discovered);
    const existingCount = discovered.filter(configuredDeviceFor).length;
    renderDevices();
    setStatus(discovered.length
      ? `Found ${discovered.length} light(s) · ${existingCount} already added`
      : "No Govee lights found");
  } catch (error) {
    renderDevices();
    setStatus(String(error), "error");
  } finally {
    setDiscoveryBusy(false);
  }
});
$("#connection-hold-seconds").addEventListener("change", async (event) => {
  settings.connectionHoldSeconds = Math.max(1, Math.min(60, Math.round(Number(event.target.value) || 6)));
  event.target.value = settings.connectionHoldSeconds;
  await save();
});
async function installPrivilegedService() {
  const buttons = [$("#privileged-service-install"), $("#service-notice-action")];
  buttons.forEach((button) => { button.disabled = true; });
  setStatus("Waiting for administrator approval…", "busy");
  try {
    setStatus(await call("install_privileged_service"));
    await refreshPrivilegedService();
  } catch (error) { setStatus(String(error), "error"); }
  finally { buttons.forEach((button) => { button.disabled = false; }); }
}
$("#privileged-service-install").addEventListener("click", installPrivilegedService);
$("#service-notice-action").addEventListener("click", installPrivilegedService);
$("#privileged-service-remove").addEventListener("click", async () => {
  setStatus("Waiting for administrator approval…", "busy");
  try {
    setStatus(await call("uninstall_privileged_service"));
    settings.schedules.forEach((schedule) => {
      schedule.runAsAdministrator = false;
      schedule.privilegedApprovedCommand = "";
      schedule.privilegedApprovedAt = "";
    });
    settings.shortcuts?.forEach((shortcut) => { shortcut.privilegedApprovedCommand = ""; });
    await refreshPrivilegedService();
    renderSchedules();
    renderShortcuts();
  } catch (error) { setStatus(String(error), "error"); }
});
window.addEventListener("focus", refreshEffectState);
window.addEventListener("focus", refreshScheduleAvailability);
setInterval(refreshScheduleAvailability, 1000);
setInterval(refreshEffectState, 500);
refreshEffectState();

$("#quit-button").addEventListener("click", () => call("quit_app"));

const pageOrder = isMobile ? ["controller-page", "automations-page", "settings-page"] : ["controller-page", "shortcuts-page", "automations-page", "settings-page"];
// ⌘← and ⌘→ keep their usual line-start/line-end meaning inside text fields.
const editsText = (element) => element.matches?.('textarea, [contenteditable], input:not([type="range"], [type="checkbox"], [type="radio"], [type="button"])');

document.addEventListener("keydown", (event) => {
  if ($("#remove-schedule-dialog")?.open) return;
  const pageIndex = pageOrder.findIndex((id) => $(`#${id}`).classList.contains("active"));
  const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (event.metaKey && !event.altKey && !event.ctrlKey && /^[1-4]$/.test(event.key)) {
    event.preventDefault();
    if (pageOrder[Number(event.key) - 1]) showPage(pageOrder[Number(event.key) - 1]);
  } else if (event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey && step && !editsText(event.target)) {
    event.preventDefault();
    showPage(pageOrder[Math.max(0, Math.min(pageOrder.length - 1, pageIndex + step))]);
  } else if (event.key === "Escape") {
    event.preventDefault();
    call("hide_window");
  }
});

if (window.__TAURI__?.event?.listen) {
  await window.__TAURI__.event.listen("floodlight-timer", ({ payload }) => renderFloodlightTimer(payload));
  await window.__TAURI__.event.listen("breathing-frame", ({ payload }) => applyBreathingPlayback(payload));
  // Presets (including background schedules) are saved by the backend; mirror them here.
  await window.__TAURI__.event.listen("light-selection", ({ payload }) => {
    if (!payload || !settings) return;
    Object.assign(settings, payload);
    renderLightSelection();
  });
}

settings = demoMode ? structuredClone(demoSettings) : await call("get_settings");
await refreshPrivilegedService();
renderAll();
const requestedPage = new URLSearchParams(location.search).get("page");
if (requestedPage === "presets") showPage("settings-page");
else if ((isMobile ? ["automations", "settings"] : ["shortcuts", "automations", "settings"]).includes(requestedPage)) showPage(`${requestedPage}-page`);

prepareMobile();

// On Android, the TP-Link card works before sync starts, and sync can sign it in.
const floodlightLogin = isMobile && !demoMode ? startFloodlightAccount(invoke, (login) => sync?.shareAccount(login)) : null;
if (isMobile && !demoMode) startMobileUpdates(invoke);

sync = await createSync({
  platform:isMobile ? "android" : "macos",
  ...(!demoMode ? {load:()=>call("load_sync_state"),store:value=>call("save_sync_state",{value}),copy:text=>call("copy_error_details",{text})} : {}),
  getSettings:()=>settings,
  applySettings:async next=>{settings=next; await call("save_settings", {settings});},
  onChange:()=>renderAll(),
  executeFloodlights:({on,offAfterSeconds})=>call("set_floodlights",{on,offAfterSeconds}),
  floodlightAccount:demoMode ? {} : isMobile ? floodlightLogin : {load:()=>call("floodlight_credentials")},
});
renderSchedules();
