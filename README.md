# ABB RobotStudio MCP Server — LiskinLabs Edition

> **v3.1.0 (Safety-First & Hardened Edition)** — Advanced MCP server for ABB RobotStudio and ABB robot controllers with TcpListener transport, 96 MCP tools, AutoLoad, RAPID syntax validator, pre-simulation safety guards, and path-traversal protection.

Model Context Protocol (MCP) server for ABB RobotStudio (desktop application) and ABB robot controllers (OmniCore / IRC5 / Virtual Controllers).

Exposes **96 tools** across two transports:

- **`rs_*`** (64 tools) — RobotStudio SDK via TcpListener in-process Add-In. Inspect/edit stations, targets, paths, modules, variables, I/O signals, configs. Drive simulation with safety guards. Capture screenshots.
- **`rws_*`** (32 tools) — Robot Web Services REST API direct to controller. Motors, program execution and program pointer, I/O signals, filesystem, write access taken per tool (mastership on RobotWare 6 / 7, control station on RobotWare 8), event log, runtime target controller switching.

Tested with: **ABB RobotStudio 2026 (26.2) + Virtual Controllers (RobotWare 7 and 8)** on Windows 11 x64.

### RobotWare versions (`rws_*`)

The RobotWare version is read once per controller (`GET /rw/system`, field `rwversion`) and decides the RWS dialect:

| RobotWare | RWS | Actions | Write access | Restart |
|---|---|---|---|---|
| 6 (IRC5) | 1.0 | `?action=…` | mastership `/rw/mastership/{rapid\|cfg\|motion}?action=request` | `POST /ctrl` |
| 7 (OmniCore) | 2.0 | in the path (`…/loadmod`) | mastership `/rw/mastership/{edit\|motion}/request` | `POST /ctrl/restart` with mastership |
| 8 | 2.0 | in the path | remote control station (`/rw/controlstation/…`) | `POST /ctrl/restart` with write access |

Tested on virtual controllers: **RobotWare 7.21** (2026-12-11: module write/unload, variables, program pointer, I/O, signal creation, restart, speed override, mastership; motors and program start not tried). **RobotWare 8.0.1** (2026-12-11: the same, plus the refusal of rws_request_mastership; after a restart the virtual controller came back on another port). **RobotWare 6 (RWS 1): implemented from ABB's RWS 1.0 documentation, not tested.**

> **Installation guide (French): [INSTALLATION.md](INSTALLATION.md)** — prerequisites, build, add-in install, Claude Desktop / Claude Code configuration, troubleshooting.

---

## ✨ Features & Architecture Highlights

| Feature | Original | LiskinLabs v3.1.0 |
|---|---|---|
| HTTP Transport | `HttpListener` — requires `netsh urlacl` (Admin) | **`TcpListener`** — zero admin rights required |
| Tool Count | 50 | **63** (+13 new tools) |
| Add-In Installation | Manual per-session "Load Add-In" | **AutoLoad** (`Bin\Addins` of the RobotStudio install, administrator rights needed once) |
| RAPID Validation | None (silent syntax failures) | ✅ **`rs_validate_rapid`** (structural AST block check) |
| Safety Guard | None (sim starts blindly) | ✅ **`rs_check_safety`** + pre-simulation error block |
| Path Traversal Defense | None | ✅ **`validateControllerPath`** ($SYSTEM protection, `..` filter) |
| RWS Target Switching | Static env var | ✅ **`rws_set_controller_url`** (runtime virtual ↔ real switch) |
| 3D Screenshot | ❌ | ✅ `rs_get_screenshot` (base64 PNG) |
| Controller Event Log | ❌ | ✅ `rs_get_execution_errors` & `rws_event_log` |
| Variable Inspection | ❌ | ✅ `rs_list_variables` (type & module filters) |
| Individual I/O Control | Stubs | ✅ `rs_read_io_signal` & `rs_write_io_signal` |
| Automated Testing | None | ✅ **`npm test`** (`node:test` suite in CI) |

---

## 🚀 Quick Start

### 1. Build

```bash
git clone https://github.com/LiskinLabs/abb-robotstudio-mcp.git
cd abb-robotstudio-mcp

# 1. Build TypeScript MCP Server
npm install
npm run build
npm test

# 2. Build C# Add-In
dotnet build addin/ClaudeBridge.csproj -c Release
```

### 2. Install Add-In to RobotStudio

Close RobotStudio completely first (it locks the DLL), then, in an **administrator** PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-addin.ps1 -RobotStudioVersion "2026"
```

The script copies `ClaudeBridge.dll` and `ClaudeBridge.rsaddin` to `C:\Program Files (x86)\ABB\RobotStudio 2026\Bin\Addins\ClaudeBridge` and `C:\Program Files (x86)\Common Files\ABB\RobotStudio\Addins\ClaudeBridge`.

### 3. Configure MCP Client

Add to your MCP client config (`.mcp.json` or `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "abb-robotstudio": {
      "command": "node",
      "args": ["C:/Projects/01_Robotics/abb-robotstudio-mcp/dist/index.js"],
      "env": {
        "ABB_BRIDGE_URL": "http://localhost:58080",
        "ABB_RWS_URL": "https://127.0.0.1:80",
        "ABB_RWS_USER": "Default User",
        "ABB_RWS_PASS": "robotics"
      }
    }
  }
}
```

The RobotStudio 2026 virtual controller serves Robot Web Services over **HTTPS** (self-signed certificate, Basic authentication). The self-signed certificate is accepted only for `127.0.0.1` / `localhost` / `::1`.

### 4. Launch & Verify

1. Start **RobotStudio** and open your station with a Virtual Controller.
2. The Add-In loads automatically on startup (`AutoLoad: true`).
3. Verify connection:
```bash
curl http://localhost:58080/ping
```

---

## 🛠️ Complete Tool Index (89 Tools)

### SDK Tools (`rs_*`) — 64 tools
- **Connection & Status:** `rs_ping`, `rs_list_instances`, `rs_select_instance`, `rs_controller_status`, `rs_check_safety`
- **Station Management:** `rs_get_station`, `rs_get_station_logic`, `rs_get_station_objects`, `rs_get_object_parts`, `rs_create_part_from_body`, `rs_remove_part_bodies`, `rs_set_part_frame`, `rs_create_solid_part`, `rs_modify_solid_part`, `rs_transform_part`, `rs_scale_part`, `rs_markups`, `rs_get_attachments`, `rs_attach`, `rs_detach`, `rs_copy_object`, `rs_move_object_to`, `rs_edit_station_logic`, `rs_get_smartcomponent_library`, `rs_list_config_signals`, `rs_create_config_signals`, `rs_save_station`, `rs_get_screenshot`
- **RAPID Management:** `rs_get_tasks`, `rs_get_modules`, `rs_read_module`, `rs_write_module`, `rs_validate_rapid`
- **Variables & Data:** `rs_read_variable`, `rs_write_variable`, `rs_list_variables`
- **I/O Signals:** `rs_get_io_signals`, `rs_read_io_signal`, `rs_write_io_signal`
- **Simulation Control:** `rs_start_simulation`, `rs_stop_simulation`, `rs_pause_simulation`, `rs_reset_simulation`, `rs_simulation_status`, `rs_set_sim_speed`, `rs_check_collisions`, `rs_create_collision_set`
- **Motion & Targets:** `rs_get_position`, `rs_get_paths`, `rs_get_path_targets`, `rs_create_path`, `rs_create_target`
- **Diagnostics & Config:** `rs_get_execution_errors`, `rs_read_config`, `rs_write_config`
- **Physics & Mechanisms:** `rs_get_physics`, `rs_set_physics`, `rs_physics_settings`, `rs_create_mechanism`, `rs_mechanism_joints`
- **Work Objects:** `rs_create_workobject`, `rs_delete_workobjects`
- **Reachability:** `rs_check_reach`, `rs_scan_reach` (see below)

### RWS Tools (`rws_*`) — 32 tools
- **Controller & Target:** `rws_set_controller_url`, `rws_controller_status`, `rws_restart_controller`
- **Execution & Safety:** `rws_set_motors`, `rws_start_program`, `rws_stop_program`, `rws_reset_pp`, `rws_set_pp_routine`, `rws_execution_state`, `rws_get_speed_override`, `rws_set_speed_override`
- **RAPID & Modules:** `rws_get_tasks`, `rws_get_modules`, `rws_read_module`, `rws_write_module`, `rws_load_module_from_file`, `rws_unload_module`, `rws_save_program`, `rws_load_program`
- **Variables & I/O:** `rws_read_variable`, `rws_write_variable`, `rws_get_position`, `rws_get_io_signals`, `rws_read_io`, `rws_write_io`, `rws_create_signals`
- **Filesystem & Logs:** `rws_list_files`, `rws_read_file`, `rws_write_file`, `rws_event_log`
- **Mastership:** `rws_request_mastership`, `rws_release_mastership`

---

## 📐 Reachability without running RAPID

`rs_check_reach` and `rs_scan_reach` answer "can the robot get there?" from the robot model loaded in the station: inverse kinematics of the mechanism, then every axis checked against its limits, including limits that depend on the other axes (axis 2 / axis 3 of a palletizer such as the IRB 460). Nothing moves and no RAPID runs.

- **Inputs:** RAPID robtarget positions (x, y, z in mm in the work object, orientation `q` = q1..q4). `tool` is a tooldata name read live on the controller by RWS (e.g. `"tool1"`, task-global data; give `module` for LOCAL data) or its tframe `{trans, rot}`; `wobj` likewise (default `wobj0`). Robot-held tools and fixed work objects only.
- **`rs_check_reach`:** per point, `reachable`, the axis values (degrees), `closestLimit` (axis, margin, limits) or the `reason` it is not reachable (no IK solution, axis outside its limit, ...).
- **`rs_scan_reach`:** for each `{x, y}`, Z from `zMin` to `zMax` by `step` (default 10 mm), boundaries refined to `tolerance` (default 1 mm). Returns `reachableIntervals`, `zMaxReachable`, the axis values and closest limit at zMax, why zMax + tolerance fails, and `limitedBy` when an axis sits on its limit at zMax (e.g. `axis 3 at its limit (-20)` on an IRB 460). Typical use: the highest layer a palletizer can stack at a pallet position, with the program's real tool and orientation. Gaps narrower than `step` can be missed; at most 20 000 IK evaluations per call.
- **Limits:** this is RobotStudio's kinematic model, not the controller's path planner: confirm critical points in simulation (error 50050 "Position outside reach"). Configuration data (`confdata`) is not imposed: any configuration that reaches the point counts. Right after a station opens, while the virtual controller starts, the IK solves nothing: the tools then refuse with "Inverse kinematics not ready" (checked on the robot's current pose) instead of reporting every point unreachable; retry a few seconds later. The response gives `kinematicsFrame` (frame the IK works in, found by comparing forward kinematics with the flange) and the static `jointLimits`.

Example: `rs_scan_reach` with `tool: "tool1"`, `q: [0,0,1,0]`, `positions: [{x: 1840, y: 0}, {x: 2080, y: 0}]`, `zMin: 0`, `zMax: 2000`.

---

## 🤖 Several controllers

Every `rs_*` and `rws_*` tool (except `rs_ping` and `rws_set_controller_url`) takes an optional `controller` (the controller's name in the station). `rs_*` tools then work on that controller instead of the first one; `rws_*` tools call the RWS URL registered for that name with `rws_set_controller_url` (`name` + `url`) or the `ABB_RWS_CONTROLLERS` JSON env var. Each controller keeps its own RWS session.

**Several RobotStudio open at once:** each add-in takes the first free port from 58080 (58080..58099; if Windows refuses them all, e.g. a WinNAT / Hyper-V reserved range, a free port chosen by Windows) and registers itself in `%LOCALAPPDATA%\ClaudeBridge\instances\<pid>.json` with its station and the real RWS port of each virtual controller (read from the PC SDK; the port changes at every start, and port 80 may belong to another RobotStudio). Every `rs_*` / `rws_*` tool takes an optional `instance` (station name, or port / pid when two instances show the same station); `rs_select_instance` sets it for the session, `rs_list_instances` lists them. With several instances and no choice, tools refuse instead of guessing. A URL set with `rws_set_controller_url` or a non-local `ABB_RWS_URL` still wins over the discovered port. See INSTALLATION.md.

---

## 🔒 Safety Guardrails

- **Zero-Accident Policy:** `rs_start_simulation` and `rws_start_program` automatically scan the controller event log for active RAPID and syntax errors before allowing execution.
- **Path Sanitization:** File operations via RWS enforce `validateControllerPath`, rejecting any `..` directory traversal and forbidding access to `$SYSTEM` critical controller partitions.
- **BOM-Free UTF-8:** Code writes enforce CRLF line-endings and strip UTF-8 Byte Order Marks to guarantee error-free RAPID compiler parsing.

---

## 📜 License & Credits

- **Original Foundation:** [Elias Bitsch](https://github.com/eliasbitsch) — [abb-robotstudio-mcp](https://github.com/eliasbitsch/abb-robotstudio-mcp) (MIT License).
- **Architecture & Hardening:** [LiskinLabs](https://github.com/LiskinLabs) — Silvestr Liskin.
- License: [ISC](LICENSE)
