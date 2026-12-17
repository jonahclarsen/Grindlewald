// Which enabled lights the Control page drives. Stored as the lights turned
// off, so new lights start selected.
const STORAGE = "grindlewald.deselectedLights";

export function loadDeselected(storage = globalThis.localStorage) {
  try {
    const names = JSON.parse(storage?.getItem(STORAGE) ?? "[]");
    return new Set(Array.isArray(names) ? names : []);
  } catch {
    return new Set();
  }
}

export function storeDeselected(deselected, storage = globalThis.localStorage) {
  try {
    storage?.setItem(STORAGE, JSON.stringify([...deselected]));
  } catch {
    // Selection still works for this session.
  }
}

const enabledLights = (devices) => devices.filter((device) => device.enabled);

// The devices list as the Control page sees it: deselected lights count as off.
export const controlledDevices = (devices, deselected) =>
  devices.map((device) => ({ ...device, enabled: device.enabled && !deselected.has(device.name) }));

// null targets every enabled light, so all-selected keeps meaning "all".
export function controlTarget(devices, deselected) {
  const enabled = enabledLights(devices);
  if (!enabled.some((device) => deselected.has(device.name))) return null;
  return enabled.filter((device) => !deselected.has(device.name)).map((device) => device.name);
}

// Commands addressed to every light (device: null) go to the selection instead.
export function withControlTarget(command, target) {
  return command && "device" in command && command.device === null ? { ...command, device: target } : command;
}

export function renameDeselected(deselected, oldName, newName) {
  if (!deselected.delete(oldName)) return false;
  deselected.add(newName);
  return true;
}

export function lightPickerHtml(devices, deselected, escapeHtml) {
  const enabled = enabledLights(devices);
  if (enabled.length < 2) return "";
  return enabled.map(({ name }) =>
    `<button class="light-toggle" data-light="${escapeHtml(name)}" aria-pressed="${!deselected.has(name)}">${escapeHtml(name)}</button>`).join("");
}

// Which lights a plain press leaves selected: only the pressed one, or all of
// them again when it was already the only one.
export function soloSelection(names, selected, name) {
  const alone = selected.has(name) && names.every((other) => other === name || !selected.has(other));
  return new Set(alone ? names : [name]);
}

// Press a light to select only it, and drag across others to add them.
// Shift-press flips just that light, and shift-drag gives others the same state.
export function bindLightPicker(container, onChange) {
  let drag = null;
  // Set by a pointer press so its follow-up click isn't treated as a keyboard press.
  // (Some browsers report touch clicks with detail 0, like keyboard ones.)
  let pointerPressed = false;
  const toggles = () => [...container.querySelectorAll("[data-light]")];
  const isOn = (toggle) => toggle.getAttribute("aria-pressed") === "true";
  const toggleAt = (x, y) => document.elementFromPoint(x, y)?.closest("[data-light]");
  const set = (toggle, state) => {
    if (isOn(toggle) === state) return;
    toggle.setAttribute("aria-pressed", String(state));
    onChange(toggle.dataset.light, state);
  };
  const solo = (toggle) => {
    const all = toggles();
    const selected = soloSelection(all.map((t) => t.dataset.light),
      new Set(all.filter(isOn).map((t) => t.dataset.light)), toggle.dataset.light);
    for (const t of all) set(t, selected.has(t.dataset.light));
  };
  // Returns the state a drag from this light paints, and whether it waits for
  // release to select every light (pressing the only selected one).
  const press = (toggle, shift) => {
    if (shift) {
      const state = !isOn(toggle);
      set(toggle, state);
      return { state, start: toggle, selectAllOnRelease: false };
    }
    const alone = isOn(toggle) && toggles().every((t) => t === toggle || !isOn(t));
    if (!alone) solo(toggle);
    return { state: true, start: toggle, selectAllOnRelease: alone };
  };
  container.addEventListener("pointerdown", (event) => {
    const toggle = event.target.closest("[data-light]");
    if (!toggle || event.button !== 0) return;
    event.preventDefault();
    pointerPressed = true;
    drag = press(toggle, event.shiftKey);
    container.setPointerCapture(event.pointerId);
  });
  container.addEventListener("pointermove", (event) => {
    if (!drag) return;
    const toggle = toggleAt(event.clientX, event.clientY);
    if (!toggle || !container.contains(toggle) || toggle === drag.start) return;
    drag.selectAllOnRelease = false;
    set(toggle, drag.state);
  });
  container.addEventListener("pointerup", () => {
    if (drag?.selectAllOnRelease) solo(drag.start);
    drag = null;
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    container.addEventListener(type, () => { drag = null; });
  }
  container.addEventListener("keydown", () => { pointerPressed = false; });
  // Keyboard presses arrive as clicks with no pointer behind them.
  container.addEventListener("click", (event) => {
    const toggle = event.target.closest("[data-light]");
    if (pointerPressed) { pointerPressed = false; return; }
    if (!toggle || event.detail !== 0) return;
    if (event.shiftKey) set(toggle, !isOn(toggle));
    else solo(toggle);
  });
}
