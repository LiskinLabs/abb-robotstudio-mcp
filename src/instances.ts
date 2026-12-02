/**
 * Several RobotStudio instances on one PC.
 *
 * Each ClaudeBridge add-in takes the first free port from 58080 and describes itself in
 * %LOCALAPPDATA%\ClaudeBridge\instances\<pid>.json: port, station name, and every controller of
 * the station with its RWS port (read from the PC SDK, which changes at every start: the first
 * controller started on the PC, whatever RobotStudio it belongs to, gets port 80).
 *
 * An instance is designated by its station name; when two instances show the same station,
 * by port or process id.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface InstanceController {
  name: string;
  systemId: string;
  rwsPort: number | null;
  rwsUrl: string | null;
}

export interface Instance {
  pid: number;
  port: number;
  url: string;
  stationName: string | null;
  stationFile?: string | null;
  controllers: InstanceController[];
  startedAt: string;
  updatedAt: string;
}

// The add-in rewrites its file every 5 s; older than this = RobotStudio gone or hung.
const STALE_MS = 120_000;

export function instancesDir(): string {
  const base = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || "", "AppData", "Local");
  return join(base, "ClaudeBridge", "instances");
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (e: any) { return e.code === "EPERM"; }
}

/** Live instances (process running, heartbeat recent), sorted by port. */
export function listInstances(): Instance[] {
  let files: string[];
  try { files = readdirSync(instancesDir()).filter(f => /^\d+\.json$/.test(f)); }
  catch { return []; }
  const out: Instance[] = [];
  for (const f of files) {
    try {
      const inst = JSON.parse(readFileSync(join(instancesDir(), f), "utf8")) as Instance;
      if (!inst.pid || !inst.port) continue;
      if (!pidAlive(inst.pid)) continue;
      if (Date.now() - Date.parse(inst.updatedAt) > STALE_MS) continue;
      inst.controllers ??= [];
      out.push(inst);
    } catch { /* file being rewritten or corrupt: skip */ }
  }
  return out.sort((a, b) => a.port - b.port);
}

export function describe(i: Instance): string {
  return `"${i.stationName ?? "(no station)"}" (port ${i.port}, pid ${i.pid})`;
}

/** Finds the instance designated by station name, then port, then pid. Throws if none or ambiguous. */
export function findInstance(spec: string, all = listInstances()): Instance {
  const s = spec.trim();
  const byName = all.filter(i => (i.stationName ?? "").toLowerCase() === s.toLowerCase());
  if (byName.length === 1) return byName[0];
  if (byName.length > 1)
    throw new Error(`Several RobotStudio instances have the station "${s}": ${byName.map(describe).join(", ")}. ` +
      `Designate one by its port or pid.`);
  const m = /^(?:pid[:=\s]*)?(\d+)$/i.exec(s);
  if (m) {
    const n = Number(m[1]);
    const hit = /^pid/i.test(s) ? all.find(i => i.pid === n) : all.find(i => i.port === n) ?? all.find(i => i.pid === n);
    if (hit) return hit;
  }
  throw new Error(`No RobotStudio instance matches "${s}". ` +
    (all.length ? `Open instances: ${all.map(describe).join(", ")}.` : "No RobotStudio with the ClaudeBridge add-in is running."));
}

// ── Selection ────────────────────────────────────────────────

let _selected: { pid: number; port: number } | null = null;
// ABB_ROBOTSTUDIO_INSTANCE: applied as soon as a matching RobotStudio runs (it may start after the server).
let _pending: string | null = process.env.ABB_ROBOTSTUDIO_INSTANCE?.trim() || null;
const _callInstance = new AsyncLocalStorage<Instance | null>();

export function selectInstance(spec: string | null): Instance | null {
  _pending = null;
  if (spec === null) { _selected = null; return null; }
  const inst = findInstance(spec);
  _selected = { pid: inst.pid, port: inst.port };
  return inst;
}

export function selectedInstance(all = listInstances()): Instance | null {
  if (!_selected && _pending) {
    const inst = findInstance(_pending, all); // throws while no matching RobotStudio runs
    _selected = { pid: inst.pid, port: inst.port };
    _pending = null;
  }
  if (!_selected) return null;
  const inst = all.find(i => i.pid === _selected!.pid && i.port === _selected!.port);
  if (!inst) throw new Error(`The selected RobotStudio (port ${_selected.port}, pid ${_selected.pid}) is no longer running. ` +
    `Select another one with rs_select_instance.` +
    (all.length ? ` Open instances: ${all.map(describe).join(", ")}.` : ""));
  return inst;
}

/**
 * Instance a tool call works on:
 *  1. the `instance` argument of the call;
 *  2. the instance chosen with rs_select_instance (or ABB_ROBOTSTUDIO_INSTANCE at start-up);
 *  3. the only instance running.
 * Returns null when no instance file exists (old add-in, or RobotStudio closed): callers then fall
 * back to ABB_BRIDGE_URL / ABB_RWS_URL. Throws when several instances run and none is chosen.
 */
export function resolveInstance(spec?: string): Instance | null {
  const all = listInstances();
  if (spec) return findInstance(spec, all);
  const sel = selectedInstance(all);
  if (sel) return sel;
  if (all.length === 0) return null;
  if (all.length === 1) return all[0];
  throw new Error(`Several RobotStudio instances are open: ${all.map(describe).join(", ")}. ` +
    `Choose one with rs_select_instance (for the session) or the instance parameter (for one call).`);
}

export function runWithInstance<T>(inst: Instance | null, fn: () => T): T {
  return _callInstance.run(inst, fn);
}

/** Instance resolved for the current tool call (undefined outside a tool call). */
export function callInstance(): Instance | null | undefined {
  return _callInstance.getStore();
}

/** RWS URL of a controller of the instance; first controller when name is absent. */
export function instanceRwsUrl(inst: Instance, controller?: string): string {
  const c = controller
    ? inst.controllers.find(x => x.name.toLowerCase() === controller.trim().toLowerCase())
    : inst.controllers[0];
  if (!c) throw new Error(controller
    ? `Controller "${controller}" not found in ${describe(inst)}. Controllers: ${inst.controllers.map(x => x.name).join(", ") || "none"}.`
    : `${describe(inst)} has no controller in its station.`);
  if (!c.rwsUrl) throw new Error(`The RWS port of controller "${c.name}" in ${describe(inst)} is not known yet ` +
    `(a virtual controller can open it minutes after starting). Try again shortly.`);
  return c.rwsUrl;
}

export function pendingSelection(): string | null { return _pending; }
