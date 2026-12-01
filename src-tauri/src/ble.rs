use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

use btleplug::{
    api::{
        Central, CentralEvent, CentralState, Characteristic, Manager as _, Peripheral as _,
        ScanFilter, WriteType,
    },
    platform::{Adapter, Manager, Peripheral},
};
use futures::{Stream, StreamExt, future::join_all};
use uuid::Uuid;

use crate::{
    command::{ControlCommand, Lights},
    protocol::{
        CONTROL_CHARACTERISTIC, DeviceProfile, FrameMode, MULTI_PACKET_SPACING, brightness_frame,
        color_frame, diy_breathe_frames, experimental_mode_frame, frame_mode, is_multi_packet,
        keep_alive_frame, parse_hex_color, party_frames, power_frame, scene_frame, white_frame,
    },
    settings::{DeviceConfig, LightMode, Settings},
    spacing::{SEARCH_CEILING_MS, SearchStep, SpacingProbe, SpacingSearch, TrialKind},
};

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredDevice {
    pub name: String,
    pub identifier: String,
}

pub const BLUETOOTH_OFF_MESSAGE: &str = "Bluetooth is off; lights unchanged";
const MEASUREMENT_CONNECTIONS: usize = 3;
const RECONNECT_ATTEMPTS: u32 = 5;
const MAX_DISCONNECTS: u32 = 100;
// A light that was not found is skipped, without another scan, for this long
// while other targeted lights are reachable. Every scan for it costs the full
// scan window, which would otherwise slow every change to the lights that are.
const UNAVAILABLE_RETRY: Duration = Duration::from_secs(10);

// Targeted lights that could not be reached by one command.
#[derive(Debug, Default)]
struct Unreachable {
    // Normalized identifiers, so callers can leave these lights out.
    lights: HashSet<String>,
    not_found: Vec<String>,
    errors: Vec<String>,
}

impl Unreachable {
    fn is_empty(&self) -> bool {
        self.not_found.is_empty() && self.errors.is_empty()
    }

    fn describe(&self) -> String {
        let mut parts = Vec::new();
        if !self.not_found.is_empty() {
            parts.push(format!(
                "could not find {} over Bluetooth",
                self.not_found.join(", ")
            ));
        }
        parts.extend(self.errors.iter().cloned());
        parts.join("; ")
    }
}

pub struct BleController {
    #[cfg(test)]
    pub(crate) test_power_state: CentralState,
    adapter: Option<Adapter>,
    scan_active: bool,
    connections: HashMap<String, Peripheral>,
    light_states: HashMap<String, LightState>,
    control_characteristics: HashMap<String, Characteristic>,
    pacing: HashMap<String, Pacing>,
    // When each light last failed to turn up in a scan or to connect.
    unavailable: HashMap<String, Instant>,
}

impl Default for BleController {
    fn default() -> Self {
        Self::new()
    }
}

impl BleController {
    pub fn new() -> Self {
        Self {
            #[cfg(test)]
            test_power_state: CentralState::PoweredOn,
            adapter: None,
            scan_active: false,
            connections: HashMap::new(),
            light_states: HashMap::new(),
            control_characteristics: HashMap::new(),
            pacing: HashMap::new(),
            unavailable: HashMap::new(),
        }
    }

    pub async fn discover(&mut self) -> Result<Vec<DiscoveredDevice>, String> {
        if self.bluetooth_powered_off().await? {
            return Ok(Vec::new());
        }
        let adapter = self.adapter().await?;
        self.scan_active = true;
        adapter
            .start_scan(ScanFilter::default())
            .await
            .map_err(|error| error.to_string())?;
        tokio::time::sleep(Duration::from_secs(3)).await;
        let peripherals = adapter
            .peripherals()
            .await
            .map_err(|error| error.to_string())?;
        let _ = adapter.stop_scan().await;
        self.scan_active = false;

        let mut discovered = Vec::new();
        for peripheral in peripherals {
            let properties = peripheral.properties().await.ok().flatten();
            let name = properties
                .and_then(|properties| properties.local_name)
                .unwrap_or_else(|| "Bluetooth light".into());
            if is_light_name(&name) {
                discovered.push(DiscoveredDevice {
                    name,
                    identifier: crate::settings::canonical_identifier(&peripheral.id().to_string()),
                });
            }
        }
        discovered.sort_by(|left, right| left.name.cmp(&right.name));
        discovered.dedup_by(|left, right| left.identifier == right.identifier);
        Ok(discovered)
    }

    async fn adapter(&mut self) -> Result<Adapter, String> {
        if let Some(adapter) = &self.adapter {
            return Ok(adapter.clone());
        }

        let manager = Manager::new().await.map_err(|error| error.to_string())?;
        let adapter = manager
            .adapters()
            .await
            .map_err(|error| error.to_string())?
            .into_iter()
            .next()
            .ok_or("no Bluetooth adapter is available")?;
        self.adapter = Some(adapter.clone());
        Ok(adapter)
    }

    pub async fn bluetooth_powered_off(&mut self) -> Result<bool, String> {
        #[cfg(test)]
        {
            return Ok(self.test_power_state == CentralState::PoweredOff);
        }
        #[cfg(not(test))]
        {
            let adapter = self.adapter().await?;
            let state = adapter
                .adapter_state()
                .await
                .map_err(|error| error.to_string())?;
            Ok(state == CentralState::PoweredOff)
        }
    }

    pub async fn apply(
        &mut self,
        settings: &Settings,
        command: &ControlCommand,
    ) -> Result<String, String> {
        self.apply_with_retry(settings, command, Some(UNAVAILABLE_RETRY))
            .await
    }

    // Effect frames: lights that were missing are left out until the effect
    // ends, so a frame never waits out a scan for them.
    pub async fn apply_frame(
        &mut self,
        settings: &Settings,
        command: &ControlCommand,
    ) -> Result<String, String> {
        self.apply_with_retry(settings, command, None).await
    }

    // Lights that cannot be reached are skipped; the command fails only when
    // no targeted light was updated.
    async fn apply_with_retry(
        &mut self,
        settings: &Settings,
        command: &ControlCommand,
        retry_unavailable_after: Option<Duration>,
    ) -> Result<String, String> {
        if self.bluetooth_powered_off().await? {
            return Ok(BLUETOOTH_OFF_MESSAGE.into());
        }
        let selected: Vec<DeviceConfig> = settings
            .devices
            .iter()
            .filter(|device| device.enabled)
            .filter(|device| {
                command
                    .device()
                    .is_none_or(|wanted| wanted.includes(&device.name))
            })
            .cloned()
            .collect();

        if selected.is_empty() {
            return Err(match command.device() {
                Some(lights) if lights.is_empty() => "No lights selected".into(),
                Some(lights) => format!("No enabled light named {lights}"),
                None => "No lights connected.".into(),
            });
        }
        // Scenes and DIY effects skip lights whose model does not offer them.
        let mut selected: Vec<DeviceConfig> = selected
            .into_iter()
            .filter(|device| supports(command, device.profile))
            .collect();
        if selected.is_empty() {
            return Err("No enabled light offers that mode".into());
        }

        let mut unreachable = Unreachable::default();
        let recently_missing = |device: &DeviceConfig| {
            self.unavailable
                .get(&normalize(&device.identifier))
                .is_some_and(|since| {
                    retry_unavailable_after.is_none_or(|retry| since.elapsed() < retry)
                })
        };
        // Still look for them when nothing else would be updated.
        if !selected.iter().all(recently_missing) {
            let (skipped, kept) = selected.into_iter().partition(recently_missing);
            selected = kept;
            unreachable.not_found = skipped.into_iter().map(|device| device.name).collect();
        }

        let breathing = matches!(command, ControlCommand::BreathingFrame { .. });
        let connection_started = std::time::Instant::now();
        let missed = self.ensure_connected(&selected).await?;
        selected.retain(|device| !missed.lights.contains(&normalize(&device.identifier)));
        unreachable.not_found.extend(missed.not_found);
        unreachable.errors.extend(missed.errors);
        if selected.is_empty() {
            return Err(unreachable.describe());
        }
        if breathing {
            crate::timing::record("connection_check", connection_started, None, true);
        }
        let characteristic_uuid = Uuid::parse_str(CONTROL_CHARACTERISTIC)
            .map_err(|error| format!("invalid control UUID: {error}"))?;

        let cached = crate::timing::CACHE_CHARACTERISTIC.load(std::sync::atomic::Ordering::Relaxed);
        let writes = selected.iter().enumerate().map(|(light, device)| {
            let peripheral = self.connections[&normalize(&device.identifier)].clone();
            let key = normalize(&device.identifier);
            let mut next_state = self.light_states.get(&key).cloned().unwrap_or_default();
            let preparation_started = std::time::Instant::now();
            let frames = next_state.frames(settings, command, device.profile);
            let profile = device.profile;
            let mut pacing = self.pacing.get(&key).copied().unwrap_or_default();
            let characteristic = if cached {
                self.control_characteristics.get(&key).cloned()
            } else {
                None
            }
            .or_else(|| {
                let characteristic = peripheral
                    .characteristics()
                    .into_iter()
                    .find(|characteristic| characteristic.uuid == characteristic_uuid);
                if cached {
                    if let Some(characteristic) = &characteristic {
                        self.control_characteristics
                            .insert(key.clone(), characteristic.clone());
                    }
                }
                characteristic
            });
            if breathing {
                crate::timing::record(
                    "prepare",
                    preparation_started,
                    Some(light + 1),
                    characteristic.is_some(),
                );
            }
            async move {
                let result = async {
                    let characteristic = characteristic.ok_or_else(|| {
                        format!(
                            "{} does not expose the Govee control characteristic",
                            device.name
                        )
                    })?;
                    for frame in frames? {
                        let mode = frame_mode(profile, &frame);
                        if let Some(ready) = pacing.ready_at(profile, mode) {
                            tokio::time::sleep_until(ready).await;
                        }
                        let started = std::time::Instant::now();
                        let written = tokio::time::Instant::now();
                        pacing.wrote(profile, mode, written);
                        if is_multi_packet(&frame) {
                            pacing.hold(written + MULTI_PACKET_SPACING);
                        }
                        let result = peripheral
                            .write(&characteristic, &frame, WriteType::WithoutResponse)
                            .await;
                        if breathing {
                            crate::timing::record(
                                "write",
                                started,
                                Some(light + 1),
                                result.is_ok(),
                            );
                        }
                        result.map_err(|error| format!("{}: {error}", device.name))?;
                    }
                    Ok::<_, String>((device.name.clone(), next_state))
                }
                .await;
                (key, pacing, result)
            }
        });

        let results = join_all(writes).await;
        let mut changed = Vec::new();
        for (key, pacing, result) in results {
            self.pacing.insert(key.clone(), pacing);
            match result {
                Ok((name, state)) => {
                    self.light_states.insert(key, state);
                    changed.push(name);
                }
                Err(error) => unreachable.errors.push(error),
            }
        }
        if changed.is_empty() {
            Err(unreachable.describe())
        } else if unreachable.is_empty() {
            Ok(format!("Updated {} light(s)", changed.len()))
        } else {
            Ok(format!(
                "Updated {} light(s); {}",
                changed.len(),
                unreachable.describe()
            ))
        }
    }

    // Runs the spacing diagnostic on one light, then restores the UI's selection.
    pub async fn measure_write_spacing(
        &mut self,
        settings: &Settings,
        device: Option<&Lights>,
    ) -> Result<String, String> {
        if self.bluetooth_powered_off().await? {
            return Ok(BLUETOOTH_OFF_MESSAGE.into());
        }
        let selected: Vec<DeviceConfig> = settings
            .devices
            .iter()
            .filter(|candidate| candidate.enabled)
            .filter(|candidate| device.is_none_or(|wanted| wanted.includes(&candidate.name)))
            .cloned()
            .collect();
        let [device] = selected.as_slice() else {
            return Err(match device {
                Some(lights) if selected.is_empty() => format!("No enabled light named {lights}"),
                _ => "Choose one light to measure".into(),
            });
        };
        // The limits change from one Bluetooth connection to the next, so measure
        // on several fresh connections and keep the worst.
        let key = normalize(&device.identifier);
        let mut rounds = Vec::new();
        let mut measured = Ok(());
        for round in 0..MEASUREMENT_CONNECTIONS {
            if round > 0 {
                if let Some(peripheral) = self.connections.get(&key) {
                    let _ =
                        tokio::time::timeout(Duration::from_secs(3), peripheral.disconnect()).await;
                }
                self.forget_connection(&key);
                tokio::time::sleep(Duration::from_millis(1500)).await;
            }
            match self.measure_one_connection(device).await {
                Ok(result) => rounds.push(result),
                Err(error) => {
                    measured = Err(error);
                    break;
                }
            }
        }
        // The light's mode is unknown after the trials, so the restore below
        // counts as a mode switch.
        self.pacing.insert(
            key.clone(),
            Pacing::after_unknown_mode(
                tokio::time::Instant::now() + Duration::from_millis(SEARCH_CEILING_MS),
            ),
        );
        self.light_states.entry(key).or_default().needs_sync = true;
        let restored = self
            .apply(
                settings,
                &ControlCommand::Brightness {
                    value: settings.brightness,
                    device: Some(device.name.clone().into()),
                },
            )
            .await;
        measured.map_err(|error| format!("{}: {error}", device.name))?;
        restored?;
        let same_mode = rounds
            .iter()
            .map(|round| round.same_mode)
            .max()
            .unwrap_or(0);
        let mode_switch = rounds
            .iter()
            .map(|round| round.mode_switch)
            .max()
            .unwrap_or(0);
        let each = rounds
            .iter()
            .map(|round| format!("{}/{}", round.same_mode, round.mode_switch))
            .collect::<Vec<_>>()
            .join(", ");
        let disconnects = match rounds.iter().map(|round| round.disconnects).sum::<u32>() {
            0 => String::new(),
            count => format!(" It disconnected {count} times; those trials were retried."),
        };
        let profile = device.profile;
        let model = profile.model_name();
        Ok(format!(
            "{} ({model}): minimum step interval {same_mode} ms, and {mode_switch} ms after switching between color and white (worst of {} connections: {each} ms).{disconnects} {model} lights are currently set to {} ms and {} ms.",
            device.name,
            rounds.len(),
            profile.min_write_spacing_ms(),
            profile.mode_switch_spacing_ms()
        ))
    }

    // Returns the same-mode and mode-switch spacing measured on one connection,
    // and how often the light disconnected. A light that disconnects
    // mid-search is reconnected and the search resumes.
    async fn measure_one_connection(
        &mut self,
        device: &DeviceConfig,
    ) -> Result<MeasuredSpacing, String> {
        let mut sequence = 0;
        let mut found = Vec::new();
        let mut disconnects = 0;
        for kind in [TrialKind::SameMode, TrialKind::ModeSwitch] {
            let mut search = SpacingSearch::default();
            // A light can drop a fresh connection, so connecting gets a few tries.
            let mut failed_reconnects = 0;
            let gap = loop {
                match self
                    .search_on_connection(device, kind, &mut search, &mut sequence)
                    .await
                {
                    Ok(SearchStep::Found(gap)) => break gap,
                    Ok(SearchStep::Disconnected) if search.disconnects > MAX_DISCONNECTS => {
                        return Err(format!("disconnected {MAX_DISCONNECTS} times"));
                    }
                    Ok(SearchStep::Disconnected) => failed_reconnects = 0,
                    Err(error) if failed_reconnects >= RECONNECT_ATTEMPTS => return Err(error),
                    Err(error) => {
                        if std::env::var_os("GRINDLEWALD_TRACE_SPACING").is_some() {
                            eprintln!("reconnecting: {error}");
                        }
                        failed_reconnects += 1;
                    }
                }
                self.forget_connection(&normalize(&device.identifier));
                tokio::time::sleep(Duration::from_secs(3)).await;
            };
            disconnects += search.disconnects;
            found.push(gap);
        }
        Ok(MeasuredSpacing {
            same_mode: found[0],
            mode_switch: found[1],
            disconnects,
        })
    }

    async fn search_on_connection(
        &mut self,
        device: &DeviceConfig,
        kind: TrialKind,
        search: &mut SpacingSearch,
        sequence: &mut u32,
    ) -> Result<SearchStep, String> {
        let missed = self.ensure_connected(std::slice::from_ref(device)).await?;
        if !missed.is_empty() {
            return Err(missed.describe());
        }
        let key = normalize(&device.identifier);
        let peripheral = self.connections[&key].clone();
        let characteristic_uuid = Uuid::parse_str(CONTROL_CHARACTERISTIC)
            .map_err(|error| format!("invalid control UUID: {error}"))?;
        let control = peripheral
            .characteristics()
            .into_iter()
            .find(|characteristic| characteristic.uuid == characteristic_uuid)
            .ok_or_else(|| {
                format!(
                    "{} does not expose the Govee control characteristic",
                    device.name
                )
            })?;
        if let Some(ready) = self
            .pacing
            .get(&key)
            .and_then(|pacing| pacing.ready_at(device.profile, Some(FrameMode::Other(0))))
        {
            tokio::time::sleep_until(ready).await;
        }
        let mut probe =
            SpacingProbe::start(&peripheral, control, device.profile, kind, *sequence).await?;
        let step = search.run(&mut probe).await;
        *sequence = probe.trials_run();
        probe.finish().await;
        step
    }

    // Connects what it can; Err only when Bluetooth itself fails.
    async fn ensure_connected(&mut self, devices: &[DeviceConfig]) -> Result<Unreachable, String> {
        let mut missing = Vec::new();
        for device in devices {
            let connection_key = normalize(&device.identifier);
            let connected = if let Some(peripheral) = self.connections.get(&connection_key) {
                peripheral.is_connected().await.unwrap_or(false)
            } else {
                false
            };
            if !connected {
                self.forget_connection(&connection_key);
                missing.push(device.clone());
            }
        }
        if missing.is_empty() {
            return Ok(Unreachable::default());
        }

        let adapter = self.adapter().await?;
        // Subscribe before scanning so even the first advertisement is observed.
        // btleplug's macOS backend discards its native peripheral on disconnect;
        // a cached adapter.peripherals() entry alone is not safe to reconnect.
        let events = adapter.events().await.map_err(|error| error.to_string())?;
        self.scan_active = true;
        adapter
            .start_scan(ScanFilter::default())
            .await
            .map_err(|error| error.to_string())?;
        let observations = events.filter_map(|event| async {
            let id = match event {
                CentralEvent::DeviceDiscovered(id) | CentralEvent::DeviceUpdated(id) => id,
                _ => return None,
            };
            let peripheral = match adapter.peripheral(&id).await {
                Ok(peripheral) => peripheral,
                Err(error) => return Some(Err(error.to_string())),
            };
            let name = peripheral
                .properties()
                .await
                .ok()
                .flatten()
                .and_then(|properties| properties.local_name);
            Some(Ok(ScanObservation {
                peripheral,
                identifier: id.to_string(),
                name,
            }))
        });
        let targets = scan_targets(&missing, observations, Duration::from_millis(1400)).await;
        // Stop on success, timeout, or error. Explicit cancellation stops scanning
        // through disconnect_all, including while scan_targets is awaiting an event.
        let stop_result = adapter.stop_scan().await.map_err(|error| error.to_string());
        self.scan_active = false;
        let (targets, not_found) = targets?;
        stop_result?;
        let mut unreachable = Unreachable::default();
        for device in not_found {
            let key = normalize(&device.identifier);
            self.unavailable.insert(key.clone(), Instant::now());
            unreachable.lights.insert(key);
            unreachable.not_found.push(device.name);
        }
        // Track attempts before awaiting connect so cancellation can release every link.
        for (device, peripheral) in &targets {
            self.connections
                .insert(normalize(&device.identifier), peripheral.clone());
        }
        let jobs = targets.into_iter().map(|(device, peripheral)| async move {
            let result = async {
                if !peripheral.is_connected().await? {
                    peripheral.connect().await?;
                }
                peripheral.discover_services().await
            }
            .await
            .map_err(|error| format!("{}: {error}", device.name));
            (device, result)
        });

        for (device, result) in join_all(jobs).await {
            let key = normalize(&device.identifier);
            match result {
                Ok(()) => {
                    self.unavailable.remove(&key);
                }
                Err(error) => {
                    self.unavailable.insert(key.clone(), Instant::now());
                    unreachable.lights.insert(key);
                    unreachable.errors.push(error);
                }
            }
        }
        Ok(unreachable)
    }

    // A dropped automation future may have been scanning. Release that scan
    // before a manual command begins, without disconnecting existing lights.
    pub async fn cancel_pending_scan(&mut self) {
        if !self.scan_active {
            return;
        }
        if !self.bluetooth_powered_off().await.unwrap_or(true) {
            if let Some(adapter) = &self.adapter {
                let _ = adapter.stop_scan().await;
            }
        }
        self.scan_active = false;
    }

    pub async fn connected_count(&self) -> Result<usize, String> {
        if let Some(adapter) = &self.adapter {
            if adapter
                .adapter_state()
                .await
                .map_err(|error| error.to_string())?
                == CentralState::PoweredOff
            {
                return Ok(0);
            }
        }
        let results = join_all(
            self.connections
                .values()
                .map(|peripheral| peripheral.is_connected()),
        )
        .await;
        let mut count = 0;
        for result in results {
            if result.map_err(|_| "Could not read Bluetooth connection status")? {
                count += 1;
            }
        }
        Ok(count)
    }

    pub async fn disconnect_all(&mut self) -> Result<(), String> {
        self.unavailable.clear();
        if self.adapter.is_some() && self.bluetooth_powered_off().await? {
            self.scan_active = false;
            let identifiers: Vec<_> = self.connections.keys().cloned().collect();
            for identifier in identifiers {
                self.forget_connection(&identifier);
            }
            return Ok(());
        }
        if let Some(adapter) = &self.adapter {
            let _ = adapter.stop_scan().await;
            self.scan_active = false;
        }
        let results = join_all(self.connections.iter().map(
            |(identifier, peripheral)| async move {
                // Also cancel connections that are still being established.
                let result =
                    tokio::time::timeout(Duration::from_secs(3), peripheral.disconnect()).await;
                let released = matches!(result, Ok(Ok(())))
                    || matches!(peripheral.is_connected().await, Ok(false));
                (identifier.clone(), released)
            },
        ))
        .await;
        for (identifier, released) in results {
            if released {
                self.forget_connection(&identifier);
            }
        }
        if self.connections.is_empty() {
            Ok(())
        } else {
            Err("Could not disconnect every light. Try Disconnect again.".into())
        }
    }

    fn forget_connection(&mut self, identifier: &str) {
        self.connections.remove(identifier);
        self.control_characteristics.remove(identifier);
        self.pacing.remove(identifier);
        self.light_states
            .entry(identifier.to_owned())
            .or_default()
            .needs_sync = true;
    }

    pub async fn keep_alive(&mut self) {
        if self.connections.is_empty() || self.bluetooth_powered_off().await.unwrap_or(true) {
            return;
        }
        let Ok(characteristic_uuid) = Uuid::parse_str(CONTROL_CHARACTERISTIC) else {
            return;
        };
        let frame = keep_alive_frame();
        for (identifier, peripheral) in &self.connections {
            if !peripheral.is_connected().await.unwrap_or(false) {
                continue;
            }
            if let Some(characteristic) = peripheral
                .characteristics()
                .into_iter()
                .find(|characteristic| characteristic.uuid == characteristic_uuid)
            {
                let pacing = self.pacing.entry(identifier.clone()).or_default();
                if let Some(ready) = pacing.ready_at(DeviceProfile::H6005, None) {
                    tokio::time::sleep_until(ready).await;
                }
                pacing.keep_alive_written(tokio::time::Instant::now());
                let _ = peripheral
                    .write(&characteristic, &frame, WriteType::WithoutResponse)
                    .await;
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct MeasuredSpacing {
    same_mode: u64,
    mode_switch: u64,
    disconnects: u32,
}

// Lights drop frames that follow each other too closely, and drop more for a
// while after switching between color and white (see DeviceProfile spacing).
// An unknown mode, such as right after connecting, counts as a switch.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
struct Pacing {
    next_write: Option<tokio::time::Instant>,
    mode: Option<FrameMode>,
    last_switch: Option<tokio::time::Instant>,
}

impl Pacing {
    fn after_unknown_mode(next_write: tokio::time::Instant) -> Self {
        Self {
            next_write: Some(next_write),
            ..Self::default()
        }
    }

    fn switches(&self, mode: Option<FrameMode>) -> bool {
        mode.is_some() && mode != self.mode
    }

    fn ready_at(
        &self,
        profile: crate::protocol::DeviceProfile,
        mode: Option<FrameMode>,
    ) -> Option<tokio::time::Instant> {
        let after_switch = self
            .last_switch
            .filter(|_| self.switches(mode))
            .map(|switched| switched + profile.mode_switch_spacing() * 2);
        self.next_write.max(after_switch)
    }

    fn wrote(
        &mut self,
        profile: crate::protocol::DeviceProfile,
        mode: Option<FrameMode>,
        at: tokio::time::Instant,
    ) {
        let switched = self.switches(mode);
        self.next_write = Some(
            at + if switched {
                profile.mode_switch_spacing()
            } else {
                profile.min_write_spacing()
            },
        );
        if switched {
            self.mode = mode;
            self.last_switch = Some(at);
        }
    }

    fn hold(&mut self, until: tokio::time::Instant) {
        self.next_write = self.next_write.max(Some(until));
    }

    // Keep-alive frames carry no mode, so the strictest spacing is assumed.
    fn keep_alive_written(&mut self, at: tokio::time::Instant) {
        let spacing = crate::protocol::DeviceProfile::slowest_write_spacing();
        self.next_write = Some(
            self.next_write
                .map_or(at + spacing, |next| next.max(at + spacing)),
        );
    }
}

// Desired values survive disconnects; synchronization is scoped to each BLE link.
#[derive(Clone)]
struct LightState {
    brightness: Option<f32>,
    needs_sync: bool,
}

impl Default for LightState {
    fn default() -> Self {
        Self {
            brightness: None,
            needs_sync: true,
        }
    }
}

impl LightState {
    fn frames(
        &mut self,
        settings: &Settings,
        command: &ControlCommand,
        profile: crate::protocol::DeviceProfile,
    ) -> Result<Vec<[u8; 20]>, String> {
        let mut frames = frames_for(command, profile)?;
        match command {
            ControlCommand::Color { brightness, .. } | ControlCommand::White { brightness, .. } => {
                let desired = brightness
                    .or(self.brightness)
                    .unwrap_or(settings.brightness);
                frames.truncate(1);
                if self.needs_sync || brightness.is_some_and(|value| Some(value) != self.brightness)
                {
                    frames.push(brightness_frame(desired)?);
                }
                self.brightness = Some(desired);
                self.needs_sync = false;
            }
            ControlCommand::Brightness { value, .. } => {
                // Another controller (such as the phone app) may have changed the
                // light since this link was lost, so restore the UI's selection.
                if self.needs_sync {
                    let color = match settings.mode {
                        LightMode::Color => color_frame(profile, parse_hex_color(&settings.color)?),
                        LightMode::White => white_frame(
                            profile,
                            parse_hex_color(&settings.white)?,
                            settings.white_kelvin,
                        ),
                    };
                    frames.insert(0, color);
                }
                self.brightness = Some(*value);
                self.needs_sync = false;
            }
            ControlCommand::BreathingFrame { .. } => {
                if self.needs_sync || self.brightness != Some(settings.brightness) {
                    frames.push(brightness_frame(settings.brightness)?);
                }
                self.brightness = Some(settings.brightness);
                self.needs_sync = false;
            }
            _ => {}
        }
        Ok(frames)
    }
}

// Govee sells the same lights under several brands (Govee_H6001_1A2B,
// ihoment_H6005_5E6F, Minger_H6001_3C4D), so the model tag matters, not the brand.
fn is_light_name(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    ["govee", "ihoment", "minger"]
        .iter()
        .any(|brand| name.contains(brand))
        || name.starts_with('h')
        || name.split('_').any(|part| {
            part.len() == 5
                && part.starts_with('h')
                && part[1..].bytes().all(|byte| byte.is_ascii_digit())
        })
}

struct ScanObservation<P> {
    peripheral: P,
    identifier: String,
    name: Option<String>,
}

// Only fresh scan events feed this collector, never stale cached peripherals.
// Returns the lights found and those still missing when the window closed.
async fn scan_targets<P: Clone>(
    devices: &[DeviceConfig],
    observations: impl Stream<Item = Result<ScanObservation<P>, String>>,
    scan_window: Duration,
) -> Result<ScanResult<P>, String> {
    futures::pin_mut!(observations);
    let deadline = tokio::time::Instant::now() + scan_window;
    let mut targets = Vec::new();
    let mut missing = devices.to_vec();
    while !missing.is_empty() {
        let observation = match tokio::time::timeout_at(deadline, observations.next()).await {
            Ok(Some(observation)) => observation?,
            Ok(None) | Err(_) => break,
        };
        missing.retain(|device| {
            let matches = normalize(&observation.identifier) == normalize(&device.identifier)
                || observation
                    .name
                    .as_deref()
                    .is_some_and(|name| name.eq_ignore_ascii_case(&device.identifier));
            if matches {
                targets.push((device.clone(), observation.peripheral.clone()));
            }
            !matches
        });
    }
    Ok((targets, missing))
}

type ScanResult<P> = (Vec<(DeviceConfig, P)>, Vec<DeviceConfig>);

fn normalize(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn frames_for(
    command: &ControlCommand,
    profile: crate::protocol::DeviceProfile,
) -> Result<Vec<[u8; 20]>, String> {
    match command {
        ControlCommand::Color {
            value, brightness, ..
        } => {
            let mut frames = vec![color_frame(profile, parse_hex_color(value)?)];
            if let Some(brightness) = brightness {
                frames.push(brightness_frame(*brightness)?);
            }
            Ok(frames)
        }
        ControlCommand::White {
            value,
            kelvin,
            brightness,
            ..
        } => {
            let mut frames = vec![white_frame(profile, parse_hex_color(value)?, *kelvin)];
            if let Some(brightness) = brightness {
                frames.push(brightness_frame(*brightness)?);
            }
            Ok(frames)
        }
        ControlCommand::Brightness { value, .. } => Ok(vec![brightness_frame(*value)?]),
        ControlCommand::Power { on, .. } => Ok(vec![power_frame(*on)]),
        ControlCommand::Preset { .. } => {
            Err("preset commands must be resolved before reaching Bluetooth".into())
        }
        ControlCommand::Party { .. }
        | ControlCommand::Breathe { .. }
        | ControlCommand::BreatheWhite { .. }
        | ControlCommand::SetWhiteBreathingPace { .. }
        | ControlCommand::SeekBreathing { .. }
        | ControlCommand::TraceBreathing { .. }
        | ControlCommand::StopParty
        | ControlCommand::StopEffect
        | ControlCommand::MeasureStepInterval { .. } => {
            Err("effect commands must be resolved before reaching Bluetooth".into())
        }
        ControlCommand::PartyFrame { value, enter, .. } => {
            Ok(party_frames(profile, parse_hex_color(value)?, *enter))
        }
        ControlCommand::BreathingFrame { value, .. } => {
            Ok(vec![color_frame(profile, parse_hex_color(value)?)])
        }
        ControlCommand::Experiment { payload, .. } => Ok(vec![experimental_mode_frame(payload)?]),
        ControlCommand::Scene { scene, .. } => {
            Ok(scene_frame(profile, *scene).into_iter().collect())
        }
        ControlCommand::DiyBreathe { colors, speed, .. } => match profile {
            DeviceProfile::H6005 => diy_breathe_frames(
                &colors
                    .iter()
                    .map(|color| parse_hex_color(color))
                    .collect::<Result<Vec<_>, _>>()?,
                *speed,
            ),
            DeviceProfile::Classic => Ok(Vec::new()),
        },
    }
}

fn supports(command: &ControlCommand, profile: DeviceProfile) -> bool {
    match command {
        ControlCommand::Scene { scene, .. } => scene.code(profile).is_some(),
        ControlCommand::DiyBreathe { .. } => profile == DeviceProfile::H6005,
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::DeviceProfile;

    #[tokio::test]
    async fn powered_off_bluetooth_skips_discovery_connections_and_writes() {
        let mut controller = BleController::new();
        controller.test_power_state = CentralState::PoweredOff;
        let settings = Settings {
            devices: vec![scan_device("Test light", "test-light")],
            ..Settings::default()
        };
        assert!(controller.discover().await.unwrap().is_empty());
        controller.scan_active = true;
        controller.cancel_pending_scan().await;
        assert!(!controller.scan_active);
        assert_eq!(
            controller
                .apply(
                    &settings,
                    &ControlCommand::Power {
                        on: true,
                        device: None,
                    }
                )
                .await
                .unwrap(),
            BLUETOOTH_OFF_MESSAGE
        );
        controller.keep_alive().await;
        assert!(controller.adapter.is_none());
        assert!(controller.connections.is_empty());
        assert!(controller.light_states.is_empty());
        controller.test_power_state = CentralState::PoweredOn;
        assert!(
            controller
                .apply(
                    &Settings::default(),
                    &ControlCommand::Power {
                        on: true,
                        device: None,
                    }
                )
                .await
                .unwrap_err()
                .contains("No lights connected")
        );
    }

    #[test]
    fn discovery_accepts_every_govee_brand_and_skips_other_devices() {
        for name in [
            "Minger_H6001_3C4D",
            "ihoment_H6005_5E6F",
            "Govee_H6001_1A2B",
            "Other_H6001_7A8B",
            "H6001",
        ] {
            assert!(is_light_name(name), "{name}");
        }
        for name in ["LE-Sandos", "bhyve_0F0F0F", "Bluetooth light", "TY"] {
            assert!(!is_light_name(name), "{name}");
        }
    }

    fn scan_device(name: &str, identifier: &str) -> DeviceConfig {
        DeviceConfig {
            name: name.into(),
            identifier: identifier.into(),
            profile: DeviceProfile::H6005,
            enabled: true,
        }
    }

    fn observation(identifier: &str, name: Option<&str>) -> Result<ScanObservation<usize>, String> {
        Ok(ScanObservation {
            peripheral: 1,
            identifier: identifier.into(),
            name: name.map(str::to_owned),
        })
    }

    #[tokio::test]
    async fn reconnect_discovery_returns_immediately_after_requested_advertisement() {
        // A stream that stays open catches regressions that wait out the scan
        // window or wait for a second event after finding the light.
        let observations = futures::stream::iter([observation("aa11-bb22", None)])
            .chain(futures::stream::pending());
        let devices = [scan_device("Desk", "AA11-BB22")];
        let targets = tokio::time::timeout(
            Duration::from_millis(100),
            scan_targets(&devices, observations, Duration::from_millis(1400)),
        )
        .await
        .expect("discovery must not wait out the 1.4-second window")
        .unwrap()
        .0;
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].0, devices[0]);
    }

    #[tokio::test]
    async fn reconnect_discovery_waits_for_all_targets_and_ignores_unrelated_or_repeated_events() {
        let observations = futures::stream::iter([
            observation("other", None),
            observation("aa11", None),
            observation("AA11", None),
            observation("bb22", Some("named-light")),
        ])
        .chain(futures::stream::pending());
        let devices = [
            scan_device("Desk", "AA11"),
            scan_device("Shelf", "Named-Light"),
        ];
        let targets = tokio::time::timeout(
            Duration::from_millis(100),
            scan_targets(&devices, observations, Duration::from_millis(1400)),
        )
        .await
        .unwrap()
        .unwrap()
        .0;
        assert_eq!(targets.len(), 2);
        assert_eq!(targets[0].0, devices[0]);
        assert_eq!(targets[1].0, devices[1]);
    }

    #[tokio::test]
    async fn reconnect_discovery_times_out_and_reports_only_missing_lights() {
        let observations =
            futures::stream::iter([observation("aa11", None)]).chain(futures::stream::pending());
        let (found, missing) = tokio::time::timeout(
            Duration::from_millis(200),
            scan_targets(
                &[scan_device("Desk", "AA11"), scan_device("Shelf", "BB22")],
                observations,
                Duration::from_millis(20),
            ),
        )
        .await
        .expect("missing lights must not leave discovery running indefinitely")
        .unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].0.name, "Desk");
        assert_eq!(missing, [scan_device("Shelf", "BB22")]);
    }

    #[tokio::test]
    async fn reconnect_discovery_propagates_errors_and_handles_a_closed_stream() {
        let devices = [scan_device("Desk", "AA11")];
        let observations = futures::stream::iter([Err::<ScanObservation<usize>, _>(
            "Bluetooth unavailable".to_owned(),
        )]);
        assert_eq!(
            scan_targets(&devices, observations, Duration::from_millis(1400))
                .await
                .unwrap_err(),
            "Bluetooth unavailable"
        );
        let (found, missing) = scan_targets::<usize>(
            &devices,
            futures::stream::empty(),
            Duration::from_millis(1400),
        )
        .await
        .unwrap();
        assert!(found.is_empty());
        assert_eq!(missing, devices);
    }

    #[test]
    fn reconnect_syncs_both_once_for_color_and_white_on_each_profile() {
        for profile in [DeviceProfile::Classic, DeviceProfile::H6005] {
            for (command, settings) in [
                (
                    ControlCommand::Color {
                        value: "#123456".into(),
                        brightness: Some(0.0),
                        device: None,
                    },
                    Settings {
                        color: "#123456".into(),
                        ..Settings::default()
                    },
                ),
                (
                    ControlCommand::White {
                        value: "#ffccaa".into(),
                        kelvin: Some(2700),
                        brightness: Some(0.0),
                        device: None,
                    },
                    Settings {
                        mode: LightMode::White,
                        white: "#ffccaa".into(),
                        white_kelvin: Some(2700),
                        ..Settings::default()
                    },
                ),
            ] {
                let mut state = LightState::default();
                let expected = frames_for(&command, profile).unwrap();
                assert_eq!(
                    state.frames(&settings, &command, profile).unwrap(),
                    expected
                );
                assert_eq!(
                    state.frames(&settings, &command, profile).unwrap(),
                    expected[..1]
                );
                state.needs_sync = true;
                let brightness = ControlCommand::Brightness {
                    value: 0.7,
                    device: None,
                };
                assert_eq!(
                    state.frames(&settings, &brightness, profile).unwrap(),
                    vec![expected[0], brightness_frame(0.7).unwrap()]
                );
                assert_eq!(
                    state.frames(&settings, &brightness, profile).unwrap(),
                    vec![brightness_frame(0.7).unwrap()]
                );
                // An explicitly changed brightness (including presets/queued edits) must still apply.
                assert_eq!(
                    state.frames(&settings, &command, profile).unwrap(),
                    expected
                );
                state.needs_sync = true;
                assert_eq!(
                    state.frames(&settings, &command, profile).unwrap(),
                    expected
                );
            }
        }
    }

    #[test]
    fn reconnect_brightness_restores_the_ui_selection_instead_of_the_last_frame() {
        let profile = DeviceProfile::H6005;
        let settings = Settings {
            mode: LightMode::White,
            white: "#ffa957".into(),
            white_kelvin: Some(2700),
            ..Settings::default()
        };
        let mut state = LightState::default();
        state
            .frames(
                &settings,
                &ControlCommand::White {
                    value: "#ff8912".into(),
                    kelvin: None,
                    brightness: Some(0.35),
                    device: None,
                },
                profile,
            )
            .unwrap();
        state.needs_sync = true;
        let command = ControlCommand::Brightness {
            value: 0.5,
            device: None,
        };
        assert_eq!(
            state.frames(&settings, &command, profile).unwrap(),
            vec![
                white_frame(profile, [0xff, 0xa9, 0x57], Some(2700)),
                brightness_frame(0.5).unwrap()
            ]
        );
        assert_eq!(
            state.frames(&settings, &command, profile).unwrap(),
            vec![brightness_frame(0.5).unwrap()]
        );
    }

    #[test]
    fn first_brightness_uses_saved_color_and_power_does_not_consume_sync() {
        let settings = Settings::default();
        let profile = DeviceProfile::Classic;
        let mut state = LightState::default();
        state
            .frames(
                &settings,
                &ControlCommand::Power {
                    on: true,
                    device: None,
                },
                profile,
            )
            .unwrap();
        let command = ControlCommand::Brightness {
            value: 0.2,
            device: None,
        };
        assert_eq!(
            state.frames(&settings, &command, profile).unwrap(),
            vec![
                color_frame(profile, parse_hex_color(&settings.color).unwrap()),
                brightness_frame(0.2).unwrap()
            ]
        );
        let mut other_light = LightState::default();
        assert_eq!(
            other_light
                .frames(&settings, &command, profile)
                .unwrap()
                .len(),
            2
        );
        assert_eq!(state.frames(&settings, &command, profile).unwrap().len(), 1);
    }

    #[test]
    fn color_without_brightness_restores_last_brightness_after_reconnect() {
        let settings = Settings::default();
        let profile = DeviceProfile::Classic;
        let mut state = LightState::default();
        let command = ControlCommand::Color {
            value: "#abcdef".into(),
            brightness: None,
            device: None,
        };
        assert_eq!(
            state.frames(&settings, &command, profile).unwrap()[1],
            brightness_frame(settings.brightness).unwrap()
        );
        state
            .frames(
                &settings,
                &ControlCommand::Brightness {
                    value: 0.1,
                    device: None,
                },
                profile,
            )
            .unwrap();
        assert_eq!(state.frames(&settings, &command, profile).unwrap().len(), 1);
        state.needs_sync = true;
        assert_eq!(
            state.frames(&settings, &command, profile).unwrap()[1],
            brightness_frame(0.1).unwrap()
        );
    }

    #[test]
    fn breathing_keeps_selected_brightness_and_sends_only_color_after_sync() {
        for profile in [DeviceProfile::Classic, DeviceProfile::H6005] {
            let settings = Settings::default();
            let mut state = LightState::default();
            for (index, color) in ["#ff0000", "#ffff00", "#00ff00", "#0000ff"]
                .iter()
                .enumerate()
            {
                let command = ControlCommand::BreathingFrame {
                    value: (*color).into(),
                    device: None,
                };
                let mut expected = vec![color_frame(profile, parse_hex_color(color).unwrap())];
                if index == 0 {
                    expected.push(brightness_frame(settings.brightness).unwrap());
                }
                assert_eq!(
                    state.frames(&settings, &command, profile).unwrap(),
                    expected
                );
                assert_eq!(state.brightness, Some(settings.brightness));
            }
            state.needs_sync = true;
            let command = ControlCommand::BreathingFrame {
                value: "#00ffff".into(),
                device: None,
            };
            assert_eq!(
                state.frames(&settings, &command, profile).unwrap()[1],
                brightness_frame(settings.brightness).unwrap()
            );
        }
    }

    #[test]
    fn losing_a_connection_invalidates_its_characteristic_and_requires_resync() {
        use btleplug::api::CharPropFlags;
        let characteristic = Characteristic {
            uuid: Uuid::parse_str(CONTROL_CHARACTERISTIC).unwrap(),
            service_uuid: Uuid::nil(),
            properties: CharPropFlags::WRITE_WITHOUT_RESPONSE,
            descriptors: Default::default(),
        };
        let mut controller = BleController::new();
        for key in ["TEST-LIGHT-1", "TEST-LIGHT-2"] {
            controller
                .control_characteristics
                .insert(key.into(), characteristic.clone());
            controller.light_states.insert(
                key.into(),
                LightState {
                    needs_sync: false,
                    ..Default::default()
                },
            );
        }
        controller.forget_connection("TEST-LIGHT-1");
        assert!(
            !controller
                .control_characteristics
                .contains_key("TEST-LIGHT-1")
        );
        assert!(controller.light_states["TEST-LIGHT-1"].needs_sync);
        assert!(
            controller
                .control_characteristics
                .contains_key("TEST-LIGHT-2")
        );
        assert!(!controller.light_states["TEST-LIGHT-2"].needs_sync);
    }

    #[test]
    fn pacing_waits_longer_after_switching_between_color_and_white() {
        let profile = DeviceProfile::H6005;
        let base = profile.min_write_spacing();
        let switch = profile.mode_switch_spacing();
        let start = tokio::time::Instant::now();
        let mut pacing = Pacing::default();
        let color = Some(FrameMode::Color);
        let white = Some(FrameMode::White);

        // The mode is unknown after connecting, so the first color frame is a switch.
        assert_eq!(pacing.ready_at(profile, color), None);
        pacing.wrote(profile, color, start);
        assert_eq!(pacing.ready_at(profile, None), Some(start + switch));
        // Switching straight back waits twice the switch spacing after the last switch.
        assert_eq!(pacing.ready_at(profile, white), Some(start + switch * 2));

        // Frames in the same mode, and brightness, only need the base spacing.
        let at = start + switch;
        pacing.wrote(profile, None, at);
        assert_eq!(pacing.ready_at(profile, color), Some(at + base));
        pacing.wrote(profile, color, at + base);
        assert_eq!(pacing.ready_at(profile, None), Some(at + base * 2));

        // Later, a switch only needs the switch spacing to have passed since the last one.
        let later = start + Duration::from_secs(1);
        pacing.wrote(profile, None, later);
        assert_eq!(pacing.ready_at(profile, white), Some(later + base));
        pacing.wrote(profile, white, later + base);
        assert_eq!(pacing.mode, white);
        assert_eq!(pacing.ready_at(profile, None), Some(later + base + switch));
    }

    #[test]
    fn keep_alive_never_shortens_pending_spacing() {
        let start = tokio::time::Instant::now();
        let mut pacing = Pacing::after_unknown_mode(start + Duration::from_secs(1));
        pacing.keep_alive_written(start);
        assert_eq!(pacing.next_write, Some(start + Duration::from_secs(1)));
        pacing.keep_alive_written(start + Duration::from_secs(2));
        assert_eq!(
            pacing.next_write,
            Some(start + Duration::from_secs(2) + DeviceProfile::slowest_write_spacing())
        );
    }

    #[test]
    fn bluetooth_identifiers_are_matched_case_insensitively() {
        assert_eq!(normalize("AA11-BB22-CC33"), normalize("aa11-bb22-cc33"));
    }
}
