// Per-record Lamport clocks and tombstones converge without trusting wall clocks.
// Govee lights advertise the last two bytes of their Bluetooth address
// (ihoment_H6005_1A2B). macOS hides that address behind a per-host UUID, so this
// suffix is the only identity both platforms can see.
const ADVERTISED = /_H[0-9A-Z]{4}_([0-9A-F]{4})$/i;
export function hardwareHint(name, address) {
  const mac = /^(?:[0-9A-F]{2}:){4}([0-9A-F]{2}):([0-9A-F]{2})$/i.exec(address ?? '');
  return (mac ? mac[1] + mac[2] : ADVERTISED.exec(name ?? '')?.[1])?.toUpperCase();
}
const hintOf = value => value.hint ?? hardwareHint(value.name, value.addresses.android);
export function newer(a, b) {
  return !b || a.clock > b.clock || (a.clock === b.clock && a.actor > b.actor);
}
export function mergeRecords(left, right) {
  const merged = structuredClone(left);
  for (const [id, record] of Object.entries(right)) {
    const current = merged[id];
    const winner = newer(record, current) ? record : current;
    merged[id] = structuredClone(winner);
    // Platforms own independent addresses. An offline rename must not erase a
    // newly paired address on the other platform.
    if (current?.kind === 'devices' && record.kind === 'devices' && current.value && record.value) {
      const loser = winner === record ? current : record;
      const addresses = {...loser.value.addresses, ...winner.value.addresses};
      merged[id].value.addresses = Object.fromEntries(Object.entries(addresses).sort(([a],[b]) => a.localeCompare(b)));
      if (!merged[id].value.hint && loser.value.hint) merged[id].value.hint = loser.value.hint;
    }
  }
  return merged;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const key = (kind, value) => kind === 'devices' ? value.identifier : value.name;
// Automations run only on the Mac, but both platforms edit them. Shell commands
// and root approvals never leave the Mac; macCommand only says one exists.
const MAC_ONLY = {shellCommand:'', runAsAdministrator:false, privilegedApprovedCommand:'', privilegedApprovedAt:''};
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
// Values the relay would reject (such as a legacy Wi-Fi name) are left out.
export function sharedAutomation(schedule, platform, existing) {
  return {
    name:String(schedule.name).slice(0, 100), time:schedule.time, runOnUse:Boolean(schedule.runOnUse),
    runOnUseAfter:TIME.test(schedule.runOnUseAfter) ? schedule.runOnUseAfter : '',
    enabled:schedule.enabled !== false, disabledUntil:Number.isFinite(schedule.disabledUntil) ? Math.round(schedule.disabledUntil) : null,
    lights:(schedule.lights ?? []).filter(name => name.length <= 100).slice(0, 64), allLights:schedule.allLights ?? !schedule.lights?.length,
    preset:schedule.preset ?? '', floodlights:schedule.floodlights ?? 'unchanged',
    floodlightNetwork:/^router-sha256:[0-9a-f]{64}$/.test(schedule.floodlightNetwork ?? '') ? schedule.floodlightNetwork : null,
    systemAppearance:schedule.systemAppearance ?? 'unchanged',
    macCommand:platform === 'macos' ? Boolean(schedule.shellCommand?.trim()) : Boolean(existing?.macCommand),
  };
}
function localAutomation(id, value, mine, platform) {
  const {macCommand, disabledUntil, ...shared} = structuredClone(value);
  const schedule = {...MAC_ONLY, ...mine, ...shared, id};
  if (disabledUntil == null) delete schedule.disabledUntil; else schedule.disabledUntil = disabledUntil;
  if (platform === 'android') schedule.macCommand = macCommand;
  return schedule;
}
export class SyncModel {
  constructor(platform, stored = {}, randomId = () => crypto.randomUUID()) {
    this.platform = platform; this.randomId = randomId;
    this.state = {actor:randomId(), clock:0, records:{}, baseline:{devices:[],presets:[]}, ids:{devices:{},presets:{}}, ...structuredClone(stored)};
    this.state.baseline.automations ??= [];
  }
  write(id, kind, value, extra = {}) {
    this.state.records[id] = {kind, value, clock:++this.state.clock, actor:this.state.actor, ...extra};
  }
  // Follows lights combined into another record so local references survive.
  resolveId(id) {
    for (let hops = 0; this.state.records[id] && !this.state.records[id].value && this.state.records[id].mergedInto && hops < 8; hops++) id = this.state.records[id].mergedInto;
    return id;
  }
  resolve(id) { return this.state.records[this.resolveId(id)]; }
  capture(settings) {
    for (const kind of ['devices', 'presets']) {
      const previous = this.state.baseline[kind];
      const ids = this.state.ids[kind];
      for (const value of settings[kind]) {
        const localKey = key(kind, value);
        let id = ids[localKey];
        // A renamed light retains its local identifier. Preset renames are delete + add.
        if (!id) ids[localKey] = id = this.randomId();
        const old = previous.find(item => key(kind,item) === localKey);
        if (same(old, value)) continue;
        const existing = this.state.records[id]?.value;
        const paired = kind === 'devices' && !value.identifier.startsWith('UNPAIRED-');
        const hint = existing?.hint ?? (paired ? hardwareHint(value.name, value.identifier) : undefined);
        const shared = kind === 'devices' ? {
          name:value.name, profile:value.profile, enabled:value.enabled,
          addresses:{...(existing?.addresses ?? {}), ...(paired ? {[this.platform]:value.identifier} : {})},
          ...(hint ? {hint} : {}),
        } : {name:value.name,mode:value.mode,value:value.value,brightness:value.brightness};
        this.write(id, kind, shared);
      }
      for (const old of previous) {
        const oldKey = key(kind,old);
        if (!settings[kind].some(value => key(kind,value) === oldKey)) {
          for (const [id, record] of Object.entries(this.state.records)) {
            if (id === ids[oldKey] || (record.kind === kind && record.value?.name === old.name)) this.write(id, kind, null);
          }
          delete ids[oldKey];
        }
      }
      this.state.baseline[kind] = structuredClone(settings[kind]);
    }
    if (Array.isArray(settings.schedules)) this.captureAutomations(settings.schedules);
  }
  captureAutomations(schedules) {
    const previous = this.state.baseline.automations;
    const current = schedules.map(schedule => ({id:schedule.id, value:sharedAutomation(schedule, this.platform, this.state.records[schedule.id]?.value)}));
    for (const {id, value} of current) {
      if (!same(previous.find(item => item.id === id)?.value, value)) this.write(id, 'automations', value);
    }
    for (const {id} of previous) if (!current.some(item => item.id === id)) this.write(id, 'automations', null);
    this.state.baseline.automations = current;
  }
  materializeAutomations(schedules) {
    const result = [];
    for (const schedule of schedules) {
      const record = this.state.records[schedule.id];
      if (record?.kind !== 'automations') result.push(schedule); // Not captured yet, as while pairing.
      else if (record.value) result.push(localAutomation(schedule.id, record.value, schedule, this.platform));
      else if (this.platform === 'macos' && schedule.shellCommand?.trim()) {
        // Only the Mac removes an automation that runs one of its commands.
        this.write(schedule.id, 'automations', sharedAutomation(schedule, this.platform));
        result.push(schedule);
      }
    }
    for (const [id, record] of Object.entries(this.state.records).sort(([a],[b]) => a.localeCompare(b))) {
      if (record.kind === 'automations' && record.value && !schedules.some(schedule => schedule.id === id)) result.push(localAutomation(id, record.value, undefined, this.platform));
    }
    return result;
  }
  merge(records) {
    this.state.records = mergeRecords(this.state.records, records);
    this.state.clock = Math.max(this.state.clock, ...Object.values(records).map(record => record.clock));
  }
  renamePreset(oldName, name) {
    const id = this.state.ids.presets[oldName];
    const record = this.state.records[id];
    if (!record?.value || oldName === name) return;
    this.write(id, 'presets', {...record.value, name});
    delete this.state.ids.presets[oldName];
    this.state.ids.presets[name] = id;
    const previous = this.state.baseline.presets.find(preset => preset.name === oldName);
    if (previous) previous.name = name;
  }
  materialize(settings) {
    const previousIds = this.state.ids;
    const result = {...settings, devices:[], presets:[]};
    // Rewrite automation references just as a rename in Settings does.
    if (settings.schedules) result.schedules = this.materializeAutomations(settings.schedules).map(schedule => {
      const presetId = previousIds.presets[schedule.preset];
      const preset = presetId ? this.state.records[presetId] : undefined;
      const lights = (schedule.lights ?? []).flatMap(name => {
        const device = settings.devices.find(device => device.name === name);
        const id = device && previousIds.devices[device.identifier];
        const record = id ? this.resolve(id) : undefined;
        return record ? (record.value ? [record.value.name] : []) : [name];
      });
      return {...schedule, ...(schedule.lights ? {lights} : {}), ...(preset ? {preset:preset.value?.name ?? ''} : {})};
    });
    this.state.ids = {devices:{},presets:{}};
    for (const [id, record] of Object.entries(this.state.records).sort(([a],[b]) => a.localeCompare(b))) {
      if (!record.value || record.kind === 'automations') continue;
      const value = record.kind === 'devices' ? {
        name:record.value.name, profile:record.value.profile, enabled:record.value.enabled,
        identifier:record.value.addresses[this.platform] ?? `UNPAIRED-${id.toUpperCase()}`,
      } : structuredClone(record.value);
      // Conflicting offline additions of the same name resolve deterministically.
      const existing = result[record.kind].findIndex(item => item.name === value.name);
      if (existing >= 0) result[record.kind].splice(existing, 1);
      result[record.kind].push(value);
      this.state.ids[record.kind][key(record.kind,value)] = id;
    }
    // Order is per platform: each keeps its own arrangement and appends new lights and presets.
    for (const kind of ['devices', 'presets']) {
      const rank = new Map(settings[kind].map((item, index) => [this.resolveId(previousIds[kind][key(kind, item)]), index]));
      const rankOf = item => rank.get(this.state.ids[kind][key(kind, item)]) ?? Number.MAX_SAFE_INTEGER;
      result[kind].sort((a, b) => rankOf(a) - rankOf(b));
    }
    if (result.schedules) {
      // A preset deleted on one device while the other chose it leaves no preset.
      for (const schedule of result.schedules) if (schedule.preset && !result.presets.some(preset => preset.name === schedule.preset)) schedule.preset = '';
      // The baseline is what the records hold, so a local rewrite is captured next.
      this.state.baseline.automations = result.schedules.flatMap(({id}) => {
        const value = this.state.records[id]?.kind === 'automations' && this.state.records[id].value;
        return value ? [{id, value:sharedAutomation(value, 'android', value)}] : [];
      });
    }
    this.state.baseline = {...this.state.baseline, devices:structuredClone(result.devices), presets:structuredClone(result.presets)};
    return result;
  }
  // Records learn their hardware hint from discovery. A discovered light that
  // matches a light synced from the other platform pairs with it automatically.
  observe(discovered) {
    let changed = false;
    for (const device of discovered) {
      const hint = hardwareHint(device.name, device.identifier);
      if (!hint) continue;
      const id = this.state.ids.devices[device.identifier];
      const record = id && this.state.records[id];
      if (record?.value) {
        if (record.value.hint !== hint) { this.write(id, 'devices', {...record.value, hint}); changed = true; }
        continue;
      }
      const match = Object.entries(this.state.records).sort(([a],[b]) => a.localeCompare(b)).find(([, record]) =>
        record.kind === 'devices' && record.value && !record.value.addresses[this.platform] && hintOf(record.value) === hint);
      if (match) {
        this.write(match[0], 'devices', {...match[1].value, hint, addresses:{...match[1].value.addresses, [this.platform]:device.identifier}});
        changed = true;
      }
    }
    return this.combineDuplicates() || changed;
  }
  // The same light added separately on each platform becomes one record that
  // carries both addresses. Every device reaches the same result independently.
  combineDuplicates() {
    const groups = new Map();
    for (const [id, record] of Object.entries(this.state.records).sort(([a],[b]) => a.localeCompare(b))) {
      const hint = record.kind === 'devices' && record.value && hintOf(record.value);
      if (hint) groups.set(hint, [...(groups.get(hint) ?? []), id]);
    }
    let changed = false;
    for (const [hint, [survivorId, ...others]] of groups) {
      for (const id of others) {
        const survivor = this.state.records[survivorId].value, other = this.state.records[id].value;
        // Different addresses on one platform are two lights sharing a suffix.
        if (Object.entries(other.addresses).some(([platform, address]) => survivor.addresses[platform] && survivor.addresses[platform] !== address)) continue;
        const name = [survivor.name, other.name].find(name => !ADVERTISED.test(name)) ?? survivor.name;
        const addresses = Object.fromEntries(Object.entries({...other.addresses, ...survivor.addresses}).sort(([a],[b]) => a.localeCompare(b)));
        this.write(survivorId, 'devices', {...survivor, name, enabled:survivor.enabled || other.enabled, addresses, hint});
        this.write(id, 'devices', null, {mergedInto:survivorId});
        changed = true;
      }
    }
    return changed;
  }
  pair(settings, identifier, replacement) {
    const id = this.state.ids.devices[identifier];
    if (!id) throw Error('Sync this light first');
    const record = this.state.records[id];
    this.write(id, 'devices', {...record.value, addresses:{...record.value.addresses,[this.platform]:replacement}});
    return this.materialize(settings);
  }
}
