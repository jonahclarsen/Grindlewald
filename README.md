# Grindlewald

Grindlewald is a small macOS menu-bar app for controlling Govee Bluetooth lights directly. It is built with Rust and Tauri, keeps connections warm while you adjust a color, and has both a visual controller and a scriptable CLI.

<p align="center">
  <img src="docs/screenshots/controller.png" width="400" alt="Grindlewald color controller">
</p>

## Highlights

- Native macOS menu-bar popover that anchors under its icon and hides when it loses focus
- One-click controls for the adjacent `shortcut_set_floodlights.py` automation
- A custom click-and-drag hue control for RGB mode and warm-to-cool slider for dedicated-white mode
- Dragging either control switches light mode immediately
- Configurable BLE connection hold time, making follow-up color changes fast
- Native H6005 white-temperature packets from 2000–9000 K
- A locally streamed rainbow party mode with instant H6005 transitions
- Breathing mode with 1–100 integer RGB color steps and a fixed 26–1,000 ms interval; defaults to step 1 and 350 ms
- Frames to each light are spaced by its measured minimums (26 ms, or 47 ms after switching between color and white on the H6005; 5 ms and 9 ms on the H6001), so quick follow-up changes are not silently dropped
- Built-in light scenes such as Breathe, Sunset, and Heartbeat, offered per model
- H6005 DIY breathing of the selected color, run by the light itself at a saved speed
- A constrained experimental panel for trying scene and music-mode payloads on one light at a time
- Named color presets shared by the UI, CLI, and automations
- Compact preset and light rows that expand for editing and collapse when you click elsewhere
- Bluetooth discovery plus add, edit, enable, and remove controls for individual lights; existing matches remain visible and are labeled as already added
- With two or more enabled lights, toggles at the top of the Control page choose which ones its controls change: press one to control only it (press it again for all), drag across others to add them, or shift-click to add or remove one
- Lights that cannot be found or connected are skipped while the rest change; a missing light is not searched for again for 10 seconds while others respond, and not at all during a running effect
- Bluetooth identifiers are displayed and stored in uppercase but matched case-insensitively for discovery and live connections
- Daily local-time automations targeting one, several, or all enabled lights
- Manual light controls cancel all pending automation light retries
- White breathing sweeps between warm and cool white at a saved pace of 5–120 seconds each way, keeping brightness steady
- With macOS Bluetooth off, light controls and discovery are no-ops; automations still run independent actions and do not start light retries
- Shell actions run in parallel with light changes, including when lights are unavailable
- Failed automation light actions retry every 15 minutes for up to six hours when no target succeeds; retries stop on success and never repeat shell or floodlight actions
- Optional trusted shell commands run normally or unattended through one root-owned helper after per-command macOS approval
- Local Unix-socket CLI, so terminal commands benefit from the menu app's warm BLE connections too
- A native macOS look that follows Light and Dark appearance and your accent color
- A Shortcuts page of one-click buttons for shell commands, including root commands approved once through the privileged helper
- Keyboard navigation with ⌘1 for Control, ⌘2 for Shortcuts, ⌘3 for Automations, ⌘4 for Settings, ⌘← and ⌘→ for the previous and next page, and Escape to dismiss

## Setup

Requirements: macOS, Bluetooth, Rust, Node.js, and [pnpm](https://pnpm.io/).

```sh
pnpm install
pnpm tauri dev
```

Click the **G** menu-bar icon, open **Settings**, and choose **Discover**. Grindlewald chooses H6005 automatically when the advertised device name contains `H6005`; every other discovered light defaults to Classic. You can override the protocol at any time:

- **H6005** for H6005-series devices
- **Classic (H6001)** for the older Govee BLE packet mode

macOS will ask for Bluetooth permission the first time Grindlewald scans or connects. Device names and CoreBluetooth identifiers are saved to:

```text
~/Library/Application Support/com.jonahclarsen.grindlewald/settings.json
```

That file is local runtime data. It is ignored by Git and is never compiled into the app.

The Floodlights buttons run `shortcut_set_floodlights.py on` or `shortcut_set_floodlights.py off` from the parent Govee project. Grindlewald uses the `govee` Miniconda environment when it is available. Set `GRINDLEWALD_FLOODLIGHT_SCRIPT` or `GRINDLEWALD_FLOODLIGHT_PYTHON` in the app environment to override either path without storing machine-specific configuration in this repository.

Errors appear quietly in the bottom status bar on every page, without opening a panel or covering the controls. Retry progress and background saves leave a failure message steady until a later operation succeeds. Click **Details** to open the full explanation and scrollable error preview; **Show details** expands the preview and **Copy error** copies the complete original message, including the traceback. Closing the panel keeps the error available from **Details**. Repeated errors preserve the panel’s open or closed state and expanded preview.

If floodlight control reports `Bad file descriptor` while connecting to TP-Link, check whether a firewall such as Little Snitch is blocking Grindlewald or its Python subprocess from reaching `wap.tplinkcloud.com` over HTTPS. A successful connection from Terminal alone does not verify network access for the menu-bar app.

## Command-line control

The menu-bar app must be running because `grindlewaldctl` sends commands to its private local socket. Build or install the CLI once:

```sh
cargo install --path src-tauri --bin grindlewaldctl --force
```

Examples:

```sh
# Apply named presets to every enabled light or one light by name
grindlewaldctl preset nighttime
grindlewaldctl preset nighttime --light "Studio lamp"

# Direct RGB and dedicated-white colors
grindlewaldctl color '#ff4500' --brightness 0.35
grindlewaldctl white '#ffd5ad' --brightness 0.7 --light Bedroom
grindlewaldctl white '#ffa957' --kelvin 2700 --light Bedroom

# Stream or stop a rainbow party effect
grindlewaldctl party
grindlewaldctl party --light Bedroom
grindlewaldctl stop-party

# Slowly breathe between colors; 1 is the smallest RGB change
grindlewaldctl breathe --interval-ms 350 --color-step 1
grindlewaldctl breathe --interval-ms 100 --color-step 10 --light Bedroom
grindlewaldctl stop-effect

# Breathe between warm and cool white, taking 30 seconds each way
grindlewaldctl breathe-white --sweep-seconds 30

# Measure one light's minimum step interval and mode-switch spacing (about 20 minutes)
grindlewaldctl measure-step-interval --light Bedroom

# Built-in scenes; lights whose model lacks the scene are left unchanged
grindlewaldctl scene breathe
grindlewaldctl scene heartbeat --light Bedroom

# H6005 only: the light breathes through 1-8 colors by itself (speed 0-100)
grindlewaldctl diy-breathe '#ff4500' '#401000' --speed 50

# Experimental payload bytes after the fixed, safe 33 05 color/mode prefix
grindlewaldctl experiment '04 08' --light Bedroom

# Brightness and power
grindlewaldctl brightness 0.2
grindlewaldctl power off --light Bedroom
```

Brightness values range from `0.0` through `1.0`. Preset and light names are case-insensitive at execution time. You can add and edit presets in **Settings**.

## Automations

On **Automations**, automations sort by daily local time starting at 6 a.m., with midnight through 5:59 a.m. at the end. Choose a preset and individual lights, or check **All lights** to target all enabled lights. Selecting no lights leaves the lights unchanged. Choose **No preset** to run only the other actions. Existing automations retain their previous light targets. Each automation can also turn the floodlights on or off, or leave them unchanged. The scheduler runs inside the menu-bar process, so keep Grindlewald running. After the Mac wakes, missed automations run once if their scheduled time was within the last eight hours, including across midnight. Older occurrences are skipped. Catch-up checks both the current enabled state and whether the automation was paused at its scheduled time. App startup checks only the current minute and does not replay earlier automations.

Check **or once the computer is used after** below the daily time to run an automation earlier when you start using the Mac. Between that time and the daily time, the automation runs as soon as the screen is unlocked and receives keyboard, mouse, or trackpad input; it then skips the daily time. Without use it still runs at the daily time. Either way it runs at most once a day. The time must be earlier than the daily time on the same day. Grindlewald only reads macOS's time since the last input event and the screen-lock state, never what was typed or clicked, so it needs no Input Monitoring or Accessibility permission. It checks only while an automation is inside its window, on the scheduler's existing 10-second tick. Restarting the app inside a window can run the automation again that day.

Choose **System appearance → Light** or **Dark** to set macOS appearance when an automation runs. **Leave unchanged** is the default for new and existing automations. This action also works with **No preset** and no shell command, and runs once even if Bluetooth lights need retries. Use **Test automation now** once while at your Mac and allow Grindlewald to control **System Events** when macOS asks. If permission is denied, enable it in **System Settings → Privacy & Security → Automation** and test again.

Use **Disable for** at the top of an enabled automation to pause it for **1–8 days**. Each day is exactly 24 hours, including across daylight-saving changes. The saved resume time survives app restarts; afterward the automation resumes its daily schedule without replaying missed runs. Its checkbox turns it back on early. Manually disabled automations stay off and do not offer the dropdown.

Floodlights offer **Turn on if on home network**, **Turn on**, and **Turn off**. Click the home-network option to save the current Wi-Fi router; click it again to replace the saved network. The saved identity survives page visits and app restarts. Selecting another option clears it, and opening Automations refreshes the current-network preview without changing a saved selection. At execution time, floodlights turn on only when the router matches; a different or unavailable network leaves them unchanged. Timestamped home-network decisions and successful floodlight script completions are written to the app log, without router identifiers. These decisions are logged independently of Bluetooth commands, so a light connection failure does not hide the floodlight outcome.

This check works with Location Services off. It discovers the Wi-Fi interface, reads its own IPv4 default router and ARP entry, and stores a SHA-256 fingerprint of the router’s hardware address in local settings. An empty ARP cache triggers one short probe to the local router. It does not read the SSID, use a public-IP service, or request Location permission. Networks sharing the same router identity count as the same home network; replacing the router requires saving it again. IPv6-only networks are not currently supported. Old SSID-based selections require clicking the option once to save the router. Existing “Do nothing” automations remain unchanged until you choose an option.

An automation may also run a shell command through `/bin/zsh -lc`. For unattended root commands, open **Settings** and install the **Privileged automations** service. macOS asks for administrator authorization once to install a root-owned copy of the Grindlewald helper and its narrowly scoped policy. Grindlewald never receives or stores the password. If the installed service needs an update or repair, the menu bar icon becomes a large bright orange warning triangle and a notice stays pinned at the top of **Control** while scrolling, with an action button to address it immediately. The normal icon returns after the helper is updated, repaired, or removed.

Enable **Run unattended as administrator** on an automation and press **Approve root command**. macOS asks you to approve that exact command, then the helper stores a root-only copy under `/Library/Application Support/Grindlewald/PrivilegedJobs`. At execution time the app sends only the automation's validated ID; it cannot substitute new command text. Editing the command makes the approval stale and prevents it from running as root until you approve it again. Any number of jobs share the same helper, and approvals survive helper updates.

The helper runs approved commands through `/bin/zsh -lc` with a clean root environment and a fixed executable search path. Referenced scripts must not be writable by an untrusted account: approving a command that invokes a user-editable script also approves whatever that script contains later. Use **Revoke** to remove one job or **Remove privileged service** to delete the helper, its sudo policy, and every root-owned job definition. **Test automation now** runs the preset, floodlight action, system appearance, and script immediately using the same paths as the scheduler.

The unattended sudo policy is limited to the helper plus an argument expression equivalent to `run <letters-numbers-or-hyphens>`. Installation, approval, revocation, and removal are not covered by that policy and always go back through macOS authorization. Any process already running as your macOS account could request execution of a known approved job ID, but it cannot change that job or supply new root command text; revoke jobs whose fixed operation would be unsafe to trigger unexpectedly.

The installer verifies the copied executable against the app's SHA-256 digest, then applies and verifies a standalone ad-hoc signature before installing the root-owned helper. The app keeps its Developer ID signature. A root-owned receipt records both digests so update checks remain accurate after re-signing. Helpers installed before this receipt was introduced need a one-time repair through **Privileged automations**; existing job approvals are preserved.

## Shortcuts

**Shortcuts** (⌘2) is a page of one-click buttons, each running one shell command through `/bin/zsh -lc`, sorted into colored groups. Drag a button to reorder it, including into another group. Hover a button to see its command. Choose **Edit**, then click a button to open it in place and change its name, command, group, or root setting, or delete it. In Edit mode, each group heading can be renamed, recolored, or removed (its shortcuts become ungrouped), and **＋ Group** adds one.

Check **Run as root** for commands that need administrator rights, such as `pmset`. These run through the same root-owned helper as unattended automations, so after approval they keep working across restarts and macOS updates without asking for a password again. Unlike macOS Shortcuts, approval is not per run: **Approve** approves every pending root command with one macOS prompt and installs the helper first if needed. Clicking an unapproved button does the same and then runs it. A lock marks unapproved buttons. Editing a command requires approval again; **Revoke** removes one approval. Shortcuts are local to the Mac and never synced.

## Start automatically in live development mode

To install the included per-user LaunchAgent:

```sh
./scripts/install-launch-agent.sh
```

The installer creates a debug-mode `Grindlewald.app` container in `~/Applications` and registers a per-user LaunchAgent. The signed app acts as the development supervisor and keeps `pnpm tauri dev` running. Tauri watches the frontend and Rust sources; frontend edits reload automatically, while Rust edits rebuild and restart the executable inside the existing app container. You do not need to rerun the installer after source changes.

The development runner launches each build from inside the signed container, and the agent is associated with the Grindlewald bundle identifier. Bluetooth permission and the System Settings Background Items entry therefore use **Grindlewald** instead of a shell or generic development process. Logs are written under `~/Library/Logs/Grindlewald`. Re-run the installer only if the repository moves or the LaunchAgent scripts change.

Development builds use a **Developer ID Application** certificate from your login keychain, including every rebuild. The first successful signing saves the certificate fingerprint in `~/Library/Application Support/Grindlewald/dev-signing-identity`; subsequent builds require that certificate and never fall back to ad-hoc signing. If multiple certificates are available, set `GRINDLEWALD_SIGNING_IDENTITY` to the desired SHA-1 fingerprint reported by `security find-identity -v -p codesigning` when running the installer. The saved selection also applies to unattended rebuilds. Local development builds are not notarized.

Moving from ad-hoc signing to Developer ID signing changes the app identity once, so Little Snitch and macOS permissions may need one more approval. Later rebuilds keep the same signing identity and bundle identifier.

Remove it with:

```sh
./scripts/uninstall-launch-agent.sh
```

## How the light protocol works

Grindlewald follows the same direct-BLE packet logic as the scripts that preceded it. Commands are padded to 19 bytes and followed by an XOR checksum. Writes use the Govee control characteristic and are sent without a response.

The two profiles deliberately encode white differently:

- **Classic / H6001:** mode `0x02`, `FF FF FF`, a dedicated-white flag, then the selected white RGB value.
- **H6005:** mode `0x0D`, RGB, a big-endian Kelvin value, then the same RGB again. The slider covers the captured 2000–9000 K range. This is not interchangeable with the Classic packet: H6005 can acknowledge an old-style packet while ignoring it.

The H6005 ordinary `0x0D` mode fades between colors, so party mode enters its instant `0x05` music stream once and then sends rainbow frames locally. Breathing mode starts at a random color-wheel position and lets the bulb produce its native fade. Classic lights receive the same sequence but may transition more abruptly. Choosing a normal control stops the active effect and restores ordinary control.

**Color step** is an integer from 1 to 100, defaulting to 1. One step changes one RGB channel by exactly 1 on its 0–255 scale. The wheel contains 1,530 distinct positions in the order red → yellow → green → cyan → blue → magenta. Each update advances exactly the selected number of positions, wrapping around without shortening the step at the end of a lap.

**Step interval** is the time between updates: 26–1,000 whole milliseconds, defaulting to 350 ms. The floor is the measured minimum frame spacing described below. Every hue uses the same interval, independent of Color step. Brightness stays at the selected level. Slow Bluetooth writes can lengthen the interval; writes remain serialized without accumulating catch-up commands.

Older full-cycle settings migrate to their average interval (`cycleSeconds × 1000 / ceil(1530 / colorStep)`), rounded to the nearest 50 ms and clamped to the old 250–1,000 ms range. Older per-step settings are rounded and clamped too. New CLI commands use `--interval-ms` and `--color-step`; `--pace` still accepts seconds within the same bounds, in whole milliseconds. Legacy `--cycle-seconds` commands convert to a supported interval, and `--hue-step` converts degrees to integer RGB steps.

The normal Color hue slider and swatch show the last successfully sent breathing color. Dragging or using its arrow keys seeks within the running effect, applies the latest requested hue after any in-flight write, and continues the fixed-step sequence from there. The selected static color is retained for when breathing stops.

### Minimum frame spacing

Govee lights silently drop frames that arrive too close together. An H6005 that received the reconnect sync (selection and brightness) followed within a few milliseconds by the next queued slider change kept the white mode but lost the new brightness. Grindlewald therefore paces every frame to a light: at least the model's minimum spacing between frames, and its longer mode-switch spacing after a frame that switches between color and white (with twice that between two switches). The slowest model's minimum spacing is also the breathing Step interval floor.

`grindlewaldctl measure-step-interval` measures both values on one light. Each trial streams 18 dim red-orange frames at a fixed gap, waits, and reads the light's brightness and color back over its status characteristic; it passes only if the final color and brightness both landed. Same-mode trials stream color and brightness frames as breathing does; mode-switch trials alternate color and white. Even well-spaced frames are occasionally lost, so the diagnostic does not wait for a perfect run: starting at 1 ms, every gap gets 10 trials, and the answer is the first gap of ten consecutive gaps with at most two drops among their 100 trials. The limits vary between Bluetooth connections, so it repeats on three fresh connections and reports the worst of each, which takes about 20 minutes, then restores the saved selection. A light that disconnects is reconnected and the interrupted trial is retried, so a weak connection does not count as dropped frames. Set `GRINDLEWALD_TRACE_SPACING=1` on the app to print each trial's result.

On an H6005 (October 2026), drops fell from roughly 50% at 10 ms to the background rate at 26 ms for same-mode frames, while frames within 46 ms of a color/white switch were still dropped 5–15% of the time on some connections. An H6001 (December 2026) kept nearly every frame from 5 ms, and from 9 ms after a switch (connections ranged 1–5 ms and 6–9 ms). It also disconnected about once every hundred trials at every gap, even before the first frame, which looked like a weak link rather than crowding. The values are in `DeviceProfile::min_write_spacing_ms` and `mode_switch_spacing_ms` in `src-tauri/src/protocol.rs`. The breathing floor stays at the H6005's 26 ms because it is shared by every light.

White breathing is available in the White card and from `grindlewaldctl breathe-white --sweep-seconds 30`, but only for Classic (H6001) lights. It made an H6005 whine audibly while sweeping, so the button is hidden while any H6005 light is enabled and the backend refuses it for H6005 lights. Whether the H6001 whines too is still untested. Dragging the warmth picker moves the running sweep; changing its pace preserves the current warmth and direction without restarting. Stop restores the saved static white selection.

To measure color breathing without changing its timing, run `grindlewaldctl trace-breathing --seconds 60` while it is active. The command buffers timing samples in memory and returns the path to a JSON log in the app's Application Support diagnostics directory. It records per-light Bluetooth write duration, connection checks, controller lock waits, timer lateness, total update duration, and backend hue-publication/event-emission timestamps. Lights use numeric indices; device names and identifiers are not logged. Run `python3 scripts/summarize-breathing-trace.py <log-path>` for count, mean, median, p95, p99, minimum, maximum, and standard deviation, plus update-spacing statistics. These measure the app and Bluetooth API, not physical lamp response or browser paint timing. Captures last 5–300 seconds and are limited to 100,000 samples. Control-characteristic metadata is cached for each connection and invalidated when that connection is lost or released. Add `--uncached-characteristic` to compare the previous lookup path during a capture; the cached path resumes when the capture ends or is cancelled. Connection checks, Bluetooth write completion, packet contents, and breathing scheduling are unchanged.

Light connections are released automatically when the hold window expires. Using a light control again reconnects automatically; future scheduled automations still run. Reconnection scans start only when a command needs a disconnected light and stop as soon as all requested lights advertise, with a 1.4-second maximum discovery window instead of a fixed wait. There is no idle scanning or reconnect polling, and this does not extend the configured connection hold time.

While the configured connection window is active, Grindlewald sends the captured `AA 01 … AB` no-op every two seconds. This keeps H6005 links alive beyond their roughly 15-second idle timeout without changing light state.

Protocol references: [H6005 write-up](https://github.com/egold555/Govee-Reverse-Engineering/blob/master/Products/H6005.md), [captured H6004/H6005 command set](https://github.com/egold555/Govee-Reverse-Engineering/blob/master/Products/H6004.md), [H6001/H6127 command set and scenes](https://github.com/egold555/Govee-Reverse-Engineering/blob/master/Products/H6127.md), and [classic H6001 controller](https://github.com/chvolkmann/govee_btled).

### Scenes and DIY effects

Both models select a built-in scene with `33 05 04 <id>`. The IDs and each model's scene list come from the Govee Home 3.6.1 Android app, the last release before the app was packed with a protector, and were confirmed by reading each light's mode back over the status characteristic (`AA 05` replies `04 <id>`):

| Scene | ID | Model |
|---|---|---|
| Breathe, Reading, Romantic | `0A`, `0D`, `07` | both |
| Relax, Vivid, Colorful, Morning, Sunset | `0E`, `0C`, `0B`, `00`, `01` | H6001 |
| Candlelight, Fade, Energetic, Heartbeat, Blinking | `09`, `11`, `10`, `14`, `19` | H6005 |

The **Scenes** chips show every scene an enabled light offers; a chip some lights lack names the model that has it, and the other lights stay unchanged. Clicking the running scene again restores the saved selection. Brightness changes keep a scene running; other light controls replace it.

The H6005 (not the H6001) also runs uploaded DIY effects. **Breathe color** uploads a breathing effect through the selected Color and switches to it, so the bulb fades by itself without a Bluetooth stream. The upload is a multi-packet write under the `A1 02` header: a start packet with the packet count, numbered 16-byte data packets (`code, effect 05, sub-effect, speed 0-100, color byte count, RGB…, 0`), and an `FF` end packet, spaced 300 ms apart as the Govee app does, then `33 05 0A <code>` selects it. The light reports `0A FE` afterwards. **Speed** appears while it runs and re-uploads the effect when changed.

For the rest of the app's protocol, how to read it again, and ideas not yet built, see [Govee app research](docs/govee-app-research.md).

The collapsed **Experimental modes** panel provides known H6001 candidates, some newer-Govee music candidates, and an editable hexadecimal payload. It always fixes the outer command to `33 05`, writes only the normal light-control characteristic, targets one selected light, and cannot access firmware or OTA characteristics. Use **Restore color** if a trial leaves a bulb in an unexpected mode.

Helper updates are requested when the privileged helper implementation changes. UI and lighting rebuilds preserve the helper registration and approved administrator commands. The installed helper still has its signed binary digest verified against a root-owned receipt. Installations created before helper-specific fingerprints need one helper update to migrate the receipt. Changing an approved automation's command text still requires reapproval.

## Privacy and repository safety

No device identifier, credential, API key, user automation, or personal filesystem path is included in this repository. The screenshots use synthetic demo devices. Before publishing changes, inspect staged files and keep all real configuration in Application Support.

## License

[MIT](LICENSE)

## Android and sync

Install `grindlewald-arm64.apk` from [Releases](https://github.com/jonahclarsen/Grindlewald/releases).
Android has Control, Automations, and Settings. It uses the same Rust Bluetooth packet encoder,
connection pacing, presets, and effects as desktop. Allow **Nearby devices** when
Discover or a light control first requests it (Location permission on Android 11 and older).
Effects stream while the app is running; Android may suspend the process in the background.

In Settings, choose **Create code**, copy it, then paste it into Settings on the other
device and choose **Pair**. Lights and presets sync automatically after edits and on
launch/resume. Offline edits are retained and merged on reconnection; deletions have
tombstones so an offline device cannot restore them accidentally. Conflicting edits
to the same record resolve deterministically. Colors currently selected, connection
preferences, shell commands, and helper approvals remain local.

Automations sync too, but run only on the Mac. On a paired phone, **Automations**
turns them on or off, pauses them, and edits their time, preset, lights, floodlights,
and system appearance; changes reach the Mac the next time it syncs, every few seconds
while Grindlewald runs. Shell commands and root approvals never leave the Mac; the phone
only shows **Also runs a Mac command**, and such an automation can be removed only on the
Mac. **Turn on if on home network** uses the home network the Mac saved. Test automations
on the Mac.

Bluetooth addresses differ between macOS and Android. On the new device, choose
**Discover**: a light synced from the other device pairs automatically, matched by the
address suffix Govee lights advertise in their name (`…_1A2B`). **Pair [light name]** pairs
manually. A light added separately on each device merges into one, keeping its custom
name. Each platform's address stays associated with that shared light. Floodlights are TP-Link Kasa plugs
with "light" in their name. Sign in to TP-Link under Settings on Android and its
Floodlights buttons control them directly through TP-Link's cloud, with no Mac needed;
**On for 5m** sets the plug's own countdown, so it turns off even if Android suspends the
app. Paired phones sign in by themselves: the Mac shares the login its floodlight
script uses (from that script's `set_floodlight` module), and signing in on a phone
shares that login too. It is stored in the relay encrypted with a key derived from the
pairing code (so, like the rest of the relay, not hidden from whoever runs the relay
worker), and on the phone in the app's no-backup storage.
Without that sign-in, the buttons relay to the paired Mac, which must be running
Grindlewald and uses its floodlight script and credentials. Hidden-window relay polling
requires macOS 14 or newer; on older Macs keep the window open. Relayed requests expire
rather than running later when the Mac comes back online. **Cancel** in the status bar
stops waiting, and withdraws a relayed request the Mac hasn't taken yet.

The pairing code grants access to that room, including its configured Bluetooth
identifiers and floodlight controls. Transport uses HTTPS; the relay is not end-to-end
encrypted. Keep the code private. **Disconnect** stops syncing on that device without
removing its lights. Create a new code and re-pair devices to move to a new room.
No personal configuration, pairing code, or signing key is included in the repository.

Android checks for updates on launch/resume, at most once per six hours, and has a
**Check for updates** button. Android may ask to allow installs from Grindlewald and
confirm an update; eligible later updates use PackageInstaller without a confirmation.
Installation can close the app. Reopen it normally; settings are preserved.

CI runs JavaScript and native regression tests, a synthetic before/after CPU profile,
mobile/desktop browser journeys, and an Android emulator install/upgrade test. The
upgrade test downloads a newer APK through the app's installer, checks the installed
version and APK path changed, and verifies retained data. It cannot verify physical
Bluetooth radio behavior against real lights.

The daily workflow checks main at 11:43 UTC. It releases only a new, CI-verified commit,
retries an unpublished tag after failures, and uses a persistent GitHub Actions signing
identity. Builds and tests run on CI; no Android toolchain is required locally.
