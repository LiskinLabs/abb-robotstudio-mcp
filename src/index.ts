#!/usr/bin/env node

/**
 * ABB RobotStudio MCP Server — Combined SDK + RWS
 * - SDK tools (rs_*): Control RobotStudio app via ClaudeBridge Add-In (TcpListener)
 * - RWS tools (rws_*): Control the robot controller via Robot Web Services
 *
 * v3.0.0 — Safety-first: RAPID validation, simulation guard, runtime URL switching
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { BRIDGE_URL, getRwsUrl, setRwsUrl, LARGE_MODULE_THRESHOLD, runWithRwsUrl, setControllerUrl, listControllerUrls, chooseRwsUrl } from "./config.js";
import { bridge, bridgeUrl, runWithController } from "./bridge-client.js";
import { type Instance, listInstances, resolveInstance, runWithInstance, instanceRwsUrl, selectInstance, selectedInstance, pendingSelection } from "./instances.js";
import {
  rws, rwsExtract, rwsExtractAll, rwsPostForm,
  resetRwsSession, withWriteAccess, withRapidWriteAccess, rwsPostAction, RwsError,
  rwInfo, rwsSymbolDataPath, rwsSetSymbol, rwsRestartController, rwsCfgCreateInstance,
  mastershipRequest, mastershipRelease,
  rwsControllerState, rwsExecutionState, rwsProgramPointer, rwsRecentEvents, rwsIsLocal,
} from "./rws-client.js";
import { validateRapidCode } from "./rapid-validator.js";
import { parseToolData, parseWobjData } from "./reach.js";
import { checkSimulationSafety, checkExecutionSafety } from "./safety-guard.js";

// ── Helpers ──────────────────────────────────────────────────

function ok(data: any) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function err(e: any, context?: string) {
  const message = e?.message ?? String(e ?? "Unknown error");
  const prefix = context ? `[${context}] ` : "";
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: prefix + message }, null, 2) }],
    isError: true,
  };
}

// The add-in decodes queries with Uri.UnescapeDataString, which does not turn "+" into a space.
// URLSearchParams encodes a literal "+" as %2B, so every remaining "+" is a space.
function toBridgeQuery(q: URLSearchParams): string {
  return q.toString().replace(/\+/g, "%20");
}

// ── RAPID Validation Helper ──────────────────────────────────

function validateOrReject(code: string, skipValidation?: boolean): { valid: true } | { valid: false; error: any } {
  if (skipValidation) return { valid: true };
  const v = validateRapidCode(code);
  if (!v.valid) {
    return {
      valid: false,
      error: {
        error: `RAPID syntax validation failed (${v.errors.length} error(s))`,
        validationErrors: v.errors,
        warnings: v.warnings,
        lineCount: v.lineCount,
        hint: "Set skipValidation=true to bypass this check",
      },
    };
  }
  return { valid: true };
}

// ── Large Module Upload via RWS File Service ─────────────────

async function uploadLargeModule(task: string, module: string, code: string): Promise<any> {
  // Validate module name to prevent path traversal
  if (module.includes("..") || !/^[a-zA-Z0-9_\-]+$/.test(module)) {
    throw new Error(`Invalid module name "${module}" — must contain only [a-zA-Z0-9_-] and no ".."`);
  }
  // Temporary file directly in $HOME (the file service does not create missing directories)
  const remoteFile = `$HOME/_claude_upload_${module}.modx`;
  const fileUrl = `/fileservice/${encodeURIComponent(remoteFile)}`;

  // Upload the module text to the controller filesystem
  await rws("PUT", fileUrl, code, "text/plain");
  try {
    // Load it in the task, replacing the module of the same name
    // (mastership on RobotWare 6 / 7, control station write access on RobotWare 8)
    const r = await withRapidWriteAccess(() => loadModule(task, remoteFile, true));
    return { success: true, message: `Module ${module} loaded via RWS file upload (${r.status})` };
  } finally {
    // Clean up the temp file
    await rws("DELETE", fileUrl).catch(() => {});
  }
}

// RAPID task actions, RWS 2 route on RobotWare 7 / 8, RWS 1 route on RobotWare 6.
// The caller holds the write access.
function loadModule(task: string, modulepath: string, replace: boolean) {
  return rwsPostAction(`/rw/rapid/tasks/${task}/loadmod`, `/rw/rapid/tasks/${task}?action=loadmod`,
    { modulepath, replace: replace ? "true" : "false" });
}

function unloadModule(task: string, module: string) {
  return rwsPostAction(`/rw/rapid/tasks/${task}/unloadmod`, `/rw/rapid/tasks/${task}?action=unloadmod`,
    { module });
}

function setSymbolValue(task: string, module: string, variable: string, value: string) {
  return rwsSetSymbol(task, variable, value, module);
}

// ═══════════════════════════════════════════════════════════════
// ██  MCP SERVER                                                ██
// ═══════════════════════════════════════════════════════════════

const server = new McpServer({
  name: "abb-robotstudio",
  version: "3.0.0",
});

// ── Several controllers (one per robot), several RobotStudio instances ──
// Every rs_* and rws_* tool gets an optional `controller` (the controller's name in the station)
// and an optional `instance` (the RobotStudio to work on, see instances.ts).
// rs_*: the call goes to the add-in of that RobotStudio, which works on that controller
//       instead of the first one.
// rws_*: the call goes to the RWS URL of that controller (chooseRwsUrl: URL set during the session,
//       else the port discovered in that RobotStudio, else ABB_RWS_URL / ABB_RWS_CONTROLLERS).
const CONTROLLER_PARAM = z.string().optional().describe(
  "Controller name (station with several controllers, one per robot). Absent: the first controller of the station.");
const INSTANCE_PARAM = z.string().optional().describe(
  "RobotStudio instance (several RobotStudio open): station name, or port / pid when two instances show the same station (see rs_list_instances). Absent: the instance chosen with rs_select_instance, or the only one open.");
const NO_WRAP = new Set(["rws_set_controller_url", "rs_list_instances", "rs_select_instance"]);
{
  const origTool = (server.tool as any).bind(server);
  (server as any).tool = (name: string, ...rest: any[]) => {
    if (!/^(rs|rws)_/.test(name) || NO_WRAP.has(name))
      return origTool(name, ...rest);
    const cb = rest[rest.length - 1];
    let shapeIdx = rest.findIndex((a, i) => i < rest.length - 1 && a && typeof a === "object" && !Array.isArray(a));
    if (shapeIdx < 0) { rest.splice(rest.length - 1, 0, {}); shapeIdx = rest.length - 2; }
    const shape = rest[shapeIdx];
    const added: Record<string, any> = { instance: INSTANCE_PARAM };
    if (!("controller" in shape) && name !== "rs_ping") added.controller = CONTROLLER_PARAM;
    rest[shapeIdx] = { ...shape, ...added };
    rest[rest.length - 1] = (args: any, extra: any) => {
      const target: string | undefined = args?.controller;
      // Instance resolution may fail (several RobotStudio, none chosen). rs_* need it; rws_* only
      // when their URL comes from discovery (not for a real controller or a URL set by hand).
      let inst: Instance | null = null;
      let instErr: any = null;
      try { inst = resolveInstance(args?.instance); } catch (e) { instErr = e; }
      if (name.startsWith("rs_") && instErr) return err(instErr);
      let url: string | undefined;
      try {
        url = chooseRwsUrl(target, () => {
          if (instErr) throw instErr;
          return inst ? instanceRwsUrl(inst, target) : undefined;
        });
      } catch (e: any) {
        if (name.startsWith("rws_")) return err(e);
        // rs_* tools only use RWS for side checks (simulation safety guard): leave the default URL
      }
      const run = () => runWithController(target, () => cb(args, extra));
      return runWithInstance(inst, () => url ? runWithRwsUrl(url, run) : run());
    };
    return origTool(name, ...rest);
  };
}

// ── RobotStudio instances ────────────────────────────────────

server.tool("rs_list_instances", "List the RobotStudio instances running the ClaudeBridge add-in on this PC: station name, add-in port, process id, controllers with their RWS URL, whether each answers, and which one is selected.",
  {},
  async () => { try {
    const all = listInstances();
    let sel: Instance | null = null;
    let selErr: string | undefined;
    try { sel = selectedInstance(all); } catch (e: any) { selErr = e.message; }
    const rows = await Promise.all(all.map(async (i) => {
      let responding = false;
      try {
        const r = await fetch(`${i.url}/ping`, { signal: AbortSignal.timeout(2000) });
        responding = ((await r.json()) as any)?.pid === i.pid;
      } catch { /* busy or gone */ }
      return {
        stationName: i.stationName, port: i.port, pid: i.pid, url: i.url, responding,
        selected: !!sel && sel.pid === i.pid && sel.port === i.port,
        controllers: i.controllers.map(c => ({ name: c.name, rwsUrl: c.rwsUrl ?? "(port not known yet)" })),
      };
    }));
    return ok({
      instances: rows,
      ...(selErr ? { selectionError: selErr } : {}),
      ...(pendingSelection() ? { pendingSelection: pendingSelection() } : {}),
      note: all.length > 1 && !sel ? "Several instances: choose one with rs_select_instance." : undefined,
    });
  } catch (e: any) { return err(e); } }
);

server.tool("rs_select_instance", "Choose the RobotStudio instance that rs_* and rws_* tools work on for the rest of this session (when several RobotStudio are open). Designate it by station name; when two instances show the same station, by port or pid (see rs_list_instances). clear=true forgets the choice.",
  {
    instance: z.string().optional().describe("Station name, or add-in port, or pid"),
    clear: z.boolean().optional().describe("Forget the current choice"),
  },
  async ({ instance, clear }) => { try {
    if (clear) { selectInstance(null); return ok({ selected: null }); }
    if (!instance) return ok({ selected: selectedInstance(), pendingSelection: pendingSelection() });
    const inst = selectInstance(instance)!;
    return ok({
      selected: { stationName: inst.stationName, port: inst.port, pid: inst.pid, url: inst.url },
      controllers: inst.controllers.map(c => ({ name: c.name, rwsUrl: c.rwsUrl ?? "(port not known yet)" })),
    });
  } catch (e: any) { return err(e); } }
);

// ═══════════════════════════════════════════════════════════════
// ██  SDK TOOLS (rs_*) — RobotStudio via Add-In                ██
// ═══════════════════════════════════════════════════════════════

server.tool("rs_ping", "Check if RobotStudio ClaudeBridge Add-In is running and connected", {},
  async () => { try {
    return ok(await bridge("/ping", "GET", undefined, 5000));
  } catch (e: any) {
    return err(new Error(`Cannot connect to ClaudeBridge at ${bridgeUrl()}. Is RobotStudio running?`));
  }}
);

// ── Station ──────────────────────────────────────────────────

server.tool("rs_get_station", "Get active RobotStudio station info (name, controllers)", {},
  async () => { try { return ok(await bridge("/station")); } catch (e: any) { return err(e); } }
);

server.tool("rs_get_station_logic", "Read-only view of the Station Logic: station-level I/O signals, I/O connections and property bindings; every SmartComponent with its properties, signals, internal connections/bindings and child components; the RAPID work objects (wobjdata) of every task, with user and object frames as placed in the station; and the station frames (Paths & Targets > Frames). Poses: global position (mm) and Euler ZYX (deg).",
  {
    component: z.string().optional().describe("Only SmartComponents whose name contains this (case-insensitive). Station Logic is always returned"),
    properties: z.boolean().optional().describe("Include SmartComponent properties (default: true)"),
    frames: z.boolean().optional().describe("Include work objects and station frames (default: true)"),
    frameFilter: z.string().optional().describe("Only work objects and frames whose name contains this, e.g. 'Frame_Place_'"),
  },
  async ({ component, properties, frames, frameFilter }) => { try {
    const q = new URLSearchParams();
    if (component) q.set("component", component);
    if (properties === false) q.set("properties", "false");
    if (frames === false) q.set("frames", "false");
    if (frameFilter) q.set("frameFilter", frameFilter);
    const qs = toBridgeQuery(q);
    return ok(await bridge(`/station/logic${qs ? "?" + qs : ""}`, "GET", undefined, 30000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_get_station_objects", "List objects in the station (robots, tools, parts, smart components) with their tree path. Use nameFilter to search by name and limit to cap the result size. Set bbox=true for global position and bounding box (mm). Response reports matchedCount and truncated.",
  {
    bbox: z.boolean().optional().describe("Include global position and bounding box in mm (default: false)"),
    nameFilter: z.string().optional().describe("Case-insensitive substring the object name must contain"),
    limit: z.number().int().min(1).max(2000).optional().describe("Max objects returned (default: 200)"),
    maxDepth: z.number().int().min(0).max(20).optional().describe("Max tree depth to search (default: 6)"),
  },
  async ({ bbox, nameFilter, limit, maxDepth }) => { try {
    const q = new URLSearchParams();
    if (bbox) q.set("bbox", "true");
    if (nameFilter) q.set("nameFilter", nameFilter);
    if (limit !== undefined) q.set("limit", String(limit));
    if (maxDepth !== undefined) q.set("maxDepth", String(maxDepth));
    const qs = toBridgeQuery(q);
    return ok(await bridge(`/station/objects${qs ? "?" + qs : ""}`, "GET", undefined, 30000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_get_object_parts", "Inspect the internal elements of one station object: child components, parts and their bodies, each with name, global position and bounding box (mm). Bodies also report face count, volume and surface area. Use it to tell sub-elements apart (e.g. several pallets inside one layout part). Read-only.",
  {
    name: z.string().describe("Object name: exact match (case-insensitive) is preferred, otherwise a unique substring. A path 'Parent/Child' selects one object when the name is not unique"),
    maxDepth: z.number().int().min(0).max(20).optional().describe("Max depth of children to describe (default: 3)"),
    limit: z.number().int().min(1).max(2000).optional().describe("Max elements described / items listed (default: 200)"),
    mode: z.enum(["tree", "bodies", "clusters"]).optional().describe(
      "tree (default): children and bodies. bodies: one global box per body of a Part. " +
      "clusters: bodies whose boxes touch (within clusterTolerance) are merged into one item — use it for flattened CAD imports"),
    offset: z.number().int().min(0).optional().describe("bodies/clusters: skip the first N items of the list (paging)"),
    region: z.array(z.number()).length(6).optional().describe("bodies/clusters: [minX,minY,minZ,maxX,maxY,maxZ] in mm; only bodies intersecting it are kept"),
    clusterTolerance: z.number().min(0).max(1000).optional().describe("clusters: max gap in mm between merged boxes (default: 1)"),
    footprints: z.array(z.string()).optional().describe("bodies/clusters: XY sizes to look for, e.g. ['812.8x863.6'] (mm, orientation-free). Returns best candidates per footprint instead of the full list"),
    sizeTolerance: z.number().min(0).optional().describe("Max per-side deviation in mm for a footprint match (default: 25)"),
    candidates: z.number().int().min(1).max(50).optional().describe("Candidates returned per footprint (default: 5)"),
    source: z.enum(["auto", "mesh", "faces"]).optional().describe(
      "bodies/clusters geometry: mesh = display tessellation (fast), faces = exact B-rep (slow, computed in slices: " +
      "if status is 'incomplete', call again to continue). auto (default) = mesh if available. Boxes are cached per Part"),
    timeBudget: z.number().int().min(1).max(240).optional().describe("faces source: seconds of work per call (default: 20)"),
  },
  async ({ name, maxDepth, limit, mode, offset, region, clusterTolerance, footprints, sizeTolerance, candidates, source, timeBudget }) => { try {
    const q = new URLSearchParams({ name });
    if (maxDepth !== undefined) q.set("maxDepth", String(maxDepth));
    if (limit !== undefined) q.set("limit", String(limit));
    if (mode) q.set("mode", mode);
    if (offset !== undefined) q.set("offset", String(offset));
    if (region) q.set("region", region.join(","));
    if (clusterTolerance !== undefined) q.set("clusterTolerance", String(clusterTolerance));
    if (footprints?.length) q.set("footprints", footprints.join(";"));
    if (sizeTolerance !== undefined) q.set("sizeTolerance", String(sizeTolerance));
    if (candidates !== undefined) q.set("candidates", String(candidates));
    if (source) q.set("source", source);
    if (timeBudget !== undefined) q.set("timeBudget", String(timeBudget));
    // Analysing every body of a large imported Part can take minutes (add-in allows 300 s)
    return ok(await bridge(`/station/object/parts?${toBridgeQuery(q)}`, "GET", undefined, 310000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_create_part_from_body", "MODIFIES THE STATION. Copy one body of a Part (index from rs_get_object_parts mode=bodies) into a new Part whose frame is on a lower corner of the body: X along the long side, Z up, body in +X/+Y. Geometry stays in place; the source body is not removed. One undo step (Ctrl+Z in RobotStudio). Does not save the station.",
  {
    sourcePart: z.string().describe("Exact name of the source Part, or its path 'Parent/Part'"),
    bodyIndex: z.number().int().min(0).describe("Body index as reported by rs_get_object_parts (firstBodyIndices, source=mesh)"),
    name: z.string().min(1).describe("Name of the new Part (must not already exist)"),
  },
  async ({ sourcePart, bodyIndex, name }) => { try {
    return ok(await bridge("/station/part/from-body", "POST", { sourcePart, bodyIndex, name }, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_remove_part_bodies", "MODIFIES THE STATION. Remove bodies from a Part (indices from rs_get_object_parts mode=bodies, source=mesh). All-or-nothing: with expectFootprints, every body must match one footprint or nothing is removed. One undo step (Ctrl+Z). Body indices change afterwards. Does not save the station.",
  {
    sourcePart: z.string().describe("Exact name of the Part, or its path 'Parent/Part'"),
    bodyIndices: z.array(z.number().int().min(0)).min(1).describe("Body indices to remove"),
    expectFootprints: z.array(z.string()).optional().describe("Safety check: XY sizes each body must match, e.g. ['965.2x965.2'] (mm, orientation-free)"),
    sizeTolerance: z.number().min(0).optional().describe("Tolerance in mm for expectFootprints (default: 1)"),
  },
  async ({ sourcePart, bodyIndices, expectFootprints, sizeTolerance }) => { try {
    return ok(await bridge("/station/part/remove-bodies", "POST", { sourcePart, bodyIndices, expectFootprints, sizeTolerance }, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_set_part_frame", "MODIFIES THE STATION. Move a Part's local frame to a new pose without moving its geometry (bodies keep their global pose). Pose in station coordinates: origin in mm, xAxis and zAxis as perpendicular direction vectors; Y = Z x X. One undo step (Ctrl+Z). Does not save the station.",
  {
    name: z.string().describe("Exact name of the Part, or its path 'Parent/Part'"),
    origin: z.array(z.number()).length(3).describe("New frame origin [x,y,z] in mm, station coordinates"),
    xAxis: z.array(z.number()).length(3).describe("New X axis direction [x,y,z], station coordinates"),
    zAxis: z.array(z.number()).length(3).describe("New Z axis direction [x,y,z], perpendicular to xAxis"),
  },
  async ({ name, origin, xAxis, zAxis }) => { try {
    return ok(await bridge("/station/part/set-frame", "POST", { name, origin, xAxis, zAxis }, 60000));
  } catch (e: any) { return err(e); } }
);

const solidShape = z.enum(["box", "cylinder", "cone", "sphere", "pyramid"]);
const solidDims = {
  shape: solidShape.describe("Solid type: box, cylinder, cone, sphere or pyramid"),
  size: z.array(z.number().positive()).length(3).optional().describe("box: [length (X), width (Y), height (Z)] in mm"),
  radius: z.number().positive().optional().describe("cylinder, cone (base radius) or sphere: radius in mm"),
  height: z.number().positive().optional().describe("cylinder, cone or pyramid: height in mm"),
  topRadius: z.number().min(0).optional().describe("cone: top radius in mm (frustum); omit for a pointed cone"),
  baseSize: z.number().positive().optional().describe("pyramid: distance from the base centre to a base corner in mm (a 4-sided pyramid of baseSize 80 has a square base of side 113.1)"),
  sides: z.number().int().min(3).optional().describe("pyramid: number of base sides (default 4)"),
};

server.tool("rs_create_solid_part", "MODIFIES THE STATION. Create a new Part holding one simple solid (box, cylinder, cone, sphere or pyramid), dimensions in mm. The Part frame is the given pose (default: station origin, axes aligned). The solid is built in that frame: box = corner at the origin, extending along +X/+Y/+Z; cylinder/cone/pyramid = base centre at the origin, height along +Z; sphere = centre at the origin. The result reports the real bounding box and whether the extents match. One undo step (Ctrl+Z). Does not save the station.",
  {
    name: z.string().min(1).describe("Name of the new Part (must not already exist)"),
    ...solidDims,
    origin: z.array(z.number()).length(3).optional().describe("Frame origin [x,y,z] in mm, station coordinates (default [0,0,0])"),
    xAxis: z.array(z.number()).length(3).optional().describe("Frame X axis direction (default [1,0,0])"),
    zAxis: z.array(z.number()).length(3).optional().describe("Frame Z axis direction, perpendicular to xAxis (default [0,0,1])"),
  },
  async (args) => { try {
    return ok(await bridge("/station/part/create-solid", "POST", args, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_modify_solid_part", "MODIFIES THE STATION. Replace the geometry of an existing Part by a new simple solid (box, cylinder, cone, sphere or pyramid, dimensions in mm), keeping its name, frame and references (SmartComponent properties, parents). The solid is built in the Part's current frame with the same conventions as rs_create_solid_part. Refuses a Part with several bodies (imported CAD) unless force=true. One undo step (Ctrl+Z). Does not save the station.",
  {
    name: z.string().min(1).describe("Exact name of the existing Part"),
    ...solidDims,
    force: z.boolean().optional().describe("Replace even when the Part has several bodies (default false)"),
    keepMesh: z.boolean().optional().describe("Keep the current display mesh and use the new solid only as the body (physics, collisions). E.g. give a mesh-only Part from rs_scale_part a collision box. RobotStudio may re-facet the body later (station reload) and show the solid instead (default false)"),
  },
  async (args) => { try {
    return ok(await bridge("/station/part/modify-solid", "POST", args, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_transform_part", "MODIFIES THE STATION. Move a whole Part rigidly (frame AND geometry together, unlike rs_set_part_frame): first rotate it by rotateZ degrees about the vertical axis through pivot (default: the Part frame origin), then translate it. Use it to turn a Part by 90 degrees. Read the exact result with rs_get_object_parts mode=bodies source=faces. One undo step (Ctrl+Z). Does not save the station.",
  {
    name: z.string().min(1).describe("Exact name of the Part"),
    rotateZ: z.number().optional().describe("Rotation in degrees about the vertical axis (counter-clockwise seen from above)"),
    pivot: z.array(z.number()).length(2).optional().describe("Rotation centre [x,y] in mm, station coordinates (default: the Part frame origin)"),
    translate: z.array(z.number()).length(3).optional().describe("Translation [dx,dy,dz] in mm applied after the rotation"),
  },
  async (args) => { try {
    return ok(await bridge("/station/part/transform", "POST", args, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_scale_part", "MODIFIES THE STATION. Scale a Part about its frame origin, along its own frame axes (the frame stays put). Give factors [sx,sy,sz] or a target size [x,y,z] in mm along the Part X, Y, Z axes (0 keeps an axis). Equal factors use the SDK scale and keep the CAD geometry. Different factors: the SDK cannot scale CAD bodies per axis, so the display mesh is scaled and the CAD bodies are REMOVED (the Part becomes mesh only, like an STL import). A mesh-only Part has NO physics collision (dynamic copies fall through everything): give it a collision box with rs_modify_solid_part keepMesh=true. This needs meshOnly=true, may not be undoable with Ctrl+Z, so try it on a copy first (rs_copy_object). Returns the factors and the extents before/after. Does not save the station.",
  {
    name: z.string().min(1).describe("Exact name of the Part"),
    factors: z.array(z.number().positive()).length(3).optional().describe("Scale factors along the Part X, Y, Z axes"),
    size: z.array(z.number().nonnegative()).length(3).optional().describe("Target extents in mm along the Part X, Y, Z axes (0 = keep that axis)"),
    meshOnly: z.boolean().optional().describe("Accept removing the CAD bodies for a per-axis scale (default false)"),
  },
  async (args) => { try {
    return ok(await bridge("/station/part/scale", "POST", args, 120000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_markups", "List the station markups (the text labels drawn in the 3D view, which RobotStudio cannot select or delete in its UI): name, text, visible, position in mm. Without action: read-only. With action delete, hide or show and names: MODIFIES THE STATION. A name matches the markup name, or else its text (case ignored); every name must match exactly one markup or nothing changes. One undo step (Ctrl+Z); does not save the station.",
  {
    action: z.enum(["delete", "hide", "show"]).optional().describe("Omit to list; delete, hide or show the markups in names"),
    names: z.array(z.string().min(1)).optional().describe("Markup names (or texts) to change; required with action"),
  },
  async (args) => { try {
    if (!args.action) return ok(await bridge("/station/markups"));
    if (!args.names?.length) throw new Error("names [..] required with action");
    return ok(await bridge("/station/markups/edit", "POST", args));
  } catch (e: any) { return err(e); } }
);

// ── Attachments, copy and move of station objects ───────────────────────────

server.tool("rs_get_attachments", "List the station attachments (what is attached to what: a tool to a robot flange, a Part to another Part...). For each one: parent and child paths and types, the offset of the child in the parent frame (mm, Euler ZYX degrees) and the child's global pose. Read-only.",
  { filter: z.string().optional().describe("Keep only attachments whose parent or child path contains this text (case-insensitive)") },
  async ({ filter }) => { try {
    return ok(await bridge(`/station/attachments${filter ? `?filter=${encodeURIComponent(filter)}` : ""}`));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_attach", "MODIFIES THE STATION. Attach an object (Part, mechanism, SmartComponent...) to a parent: a robot or mechanism (attached to its flange) or an object that accepts children (Part, SmartComponent). mount=false (default) keeps the child where it is; mount=true moves it onto the parent/flange with the given offset. An object already attached elsewhere is refused unless replace=true. Objects are given by unique name or path 'A/B/C'. One undo step (Ctrl+Z). Does not save the station.",
  {
    child: z.string().min(1).describe("Object to attach: unique name or path 'Parent/Child'"),
    parent: z.string().min(1).describe("Parent: robot/mechanism (flange), Part or SmartComponent; unique name or path"),
    mount: z.boolean().optional().describe("true = move the child onto the parent with offset; false (default) = keep its place"),
    offset: z.object({
      position: z.array(z.number()).length(3).optional().describe("[x,y,z] mm in the parent/flange frame"),
      eulerZYX_deg: z.array(z.number()).length(3).optional().describe("[rx,ry,rz] degrees"),
    }).optional().describe("Used with mount=true (default: identity). Expressed in the FLANGE frame for a robot/mechanism parent, which is NOT the frame of the offset reported by rs_get_attachments (that one is relative to the link, e.g. Link6). To copy another robot's attachment, try once and compare the reported offset, or derive the flange offset from it."),
    flange: z.number().int().min(0).optional().describe("Flange index when the parent is a mechanism (default 0)"),
    replace: z.boolean().optional().describe("Detach the child from its current parent first (default false)"),
  },
  async (args) => { try {
    return ok(await bridge("/station/attach", "POST", args, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_detach", "MODIFIES THE STATION. Detach an object from the parent it is attached to (robot flange, Part, SmartComponent). The object stays where it is. One undo step (Ctrl+Z). Does not save the station.",
  { child: z.string().min(1).describe("Attached object: unique name or path 'Parent/Child'") },
  async (args) => { try {
    return ok(await bridge("/station/detach", "POST", args, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_copy_object", "MODIFIES THE STATION. Copy a station object (Part, mechanism, SmartComponent, group) with its children under a new name, into the station root or another container, at the same global place (plus an optional translation). The copy is not attached to anything (use rs_attach). One undo step (Ctrl+Z). Does not save the station.",
  {
    source: z.string().min(1).describe("Object to copy: unique name or path 'Parent/Child'"),
    name: z.string().min(1).describe("Name of the copy (must not exist in the target container)"),
    parent: z.string().optional().describe("Target container path; empty or omitted = station root"),
    translate: z.array(z.number()).length(3).optional().describe("[dx,dy,dz] in mm applied to the copy"),
  },
  async (args) => { try {
    return ok(await bridge("/station/object/copy", "POST", args, 120000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_move_object_to", "MODIFIES THE STATION. Move a station object to another container in the station tree (for example out of a SmartComponent to the station root), keeping its global place. Reports whether its attachment survived the move. One undo step (Ctrl+Z). Does not save the station.",
  {
    name: z.string().min(1).describe("Object to move: unique name or path 'Parent/Child'"),
    parent: z.string().optional().describe("New container path; empty or omitted = station root"),
  },
  async (args) => { try {
    return ok(await bridge("/station/object/move-to", "POST", args, 60000));
  } catch (e: any) { return err(e); } }
);

// ── Physics & mechanisms ────────────────────────────────────────────────────

server.tool("rs_get_physics", "Read the physics properties of one station object (name, or path 'Parent/Child' when the name is not unique): motion control (None, Static, Kinematic, Dynamic), and for a Part its physics material and collision geometry setting. Also returns the station physics settings (gravity, floor). Read-only.",
  { name: z.string().min(1).describe("Object name, or path 'Parent/Child'") },
  async ({ name }) => { try {
    return ok(await bridge(`/physics/get?name=${encodeURIComponent(name)}`));
  } catch (e: any) { return err(e); } }
);

const physicsMaterial = z.object({
  SurfaceRoughness: z.number().optional().describe("Friction coefficient of the surface"),
  SurfaceViscosity: z.number().optional(),
  SurfaceAdhesion: z.number().optional(),
  SurfaceAdhesionOverlap: z.number().optional(),
  Density: z.number().optional().describe("kg/m3"),
  Damping: z.number().optional(),
  Restitution: z.number().optional().describe("Bounce, 0..1"),
  PoissonsRatio: z.number().optional(),
  YoungsModulus: z.number().optional(),
}).strict();

server.tool("rs_set_physics", "MODIFIES THE STATION. Set physics properties of station objects (names, or paths 'Parent/Child'): motionControl (None = no physics, Static = fixed obstacle, Kinematic = moved by the simulation and pushes dynamic objects, Dynamic = moved by gravity and contacts), and for Parts the physics material (fields not given keep their value) and useOriginalGeometry (exact geometry instead of the simplified collision shape). One undo step (Ctrl+Z). Does not save the station.",
  {
    objects: z.array(z.string().min(1)).min(1).describe("Object names or paths"),
    motionControl: z.enum(["None", "Static", "Kinematic", "Dynamic"]).optional(),
    material: physicsMaterial.optional(),
    useOriginalGeometry: z.boolean().optional(),
  },
  async (args) => { try {
    return ok(await bridge("/physics/set", "POST", args, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_physics_settings", "Read the station physics settings (gravity in m/s2, floor on/off and height in mm). With any argument given: MODIFIES THE STATION (one undo step, not saved).",
  {
    gravity: z.number().optional().describe("m/s2"),
    floor: z.boolean().optional(),
    floorHeight: z.number().optional().describe("mm"),
  },
  async (args) => { try {
    const set = Object.keys(args).length > 0;
    return ok(await bridge("/physics/settings", set ? "POST" : "GET", set ? args : undefined));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_create_mechanism", "MODIFIES THE STATION. Build a mechanism from existing Parts (each link = one Part, given by name or path) with prismatic or rotational joints, like RobotStudio's Create Mechanism. Joint axes are 2 points in mm, station coordinates, at the current pose of the parts. Limits and poses in mm (prismatic) or degrees (rotational). Optional named poses (for PoseMover), parent SmartComponent, and attachment to a robot flange (mount=false keeps the current position). Link parts still present after compilation are reported, not deleted. One undo step (Ctrl+Z). Does not save the station.",
  {
    name: z.string().min(1),
    type: z.enum(["Other", "Tool", "ExternalAxis"]).optional().describe("Default Other (device)"),
    parent: z.string().optional().describe("SmartComponent (name or path) that will hold the mechanism; default the station"),
    links: z.array(z.object({ name: z.string().min(1), part: z.string().min(1) })).min(2),
    baseLink: z.string().min(1),
    joints: z.array(z.object({
      name: z.string().min(1),
      parent: z.string().min(1).describe("Parent link name"),
      child: z.string().min(1).describe("Child link name"),
      type: z.enum(["Prismatic", "Rotational"]),
      axisStart: z.array(z.number()).length(3),
      axisEnd: z.array(z.number()).length(3),
      min: z.number().optional(),
      max: z.number().optional(),
    })).min(1),
    poses: z.record(z.string(), z.array(z.number())).optional().describe("Named poses, e.g. {\"Retracted\":[0],\"Extended\":[198.2]}"),
    attachToFlangeOf: z.string().optional().describe("Robot mechanism name (or path) to attach the new mechanism to"),
    mount: z.boolean().optional().describe("true = move the mechanism onto the flange; false (default) = keep its position"),
  },
  async (args) => { try {
    return ok(await bridge("/mechanism/create", "POST", args, 120000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_mechanism_joints", "Read the joint values, limits and named poses of a mechanism (name or path). With limits / poses: MODIFIES the mechanism (one undo step, station not saved): limits = one [min,max] per joint (mm / degrees), null keeps a joint; poses = named joint values added or replaced, null removes a pose. With values: MOVES the mechanism to these joint values (mm / degrees), like jogging; not an undo step.",
  {
    name: z.string().min(1),
    values: z.array(z.number()).optional(),
    limits: z.array(z.tuple([z.number(), z.number()]).nullable()).optional(),
    poses: z.record(z.string(), z.array(z.number()).nullable()).optional(),
  },
  async (args) => { try {
    return ok(await bridge("/mechanism/joints", "POST", args, 60000));
  } catch (e: any) { return err(e); } }
);

// ── Reachability (inverse kinematics in RobotStudio, no RAPID executed) ──

const FRAME = z.object({
  trans: z.tuple([z.number(), z.number(), z.number()]).describe("mm"),
  rot: z.tuple([z.number(), z.number(), z.number(), z.number()]).describe("quaternion q1..q4"),
});
const QUAT = z.tuple([z.number(), z.number(), z.number(), z.number()]);
const REACH_COMMON = {
  tool: z.union([z.string(), FRAME]).describe("tooldata: RAPID name read live on the controller (e.g. 'tool1'), or its tframe {trans, rot}. Robot-held tools only."),
  wobj: z.union([z.string(), z.object({ uframe: FRAME, oframe: FRAME.optional() })]).optional()
    .describe("wobjdata: RAPID name read live on the controller, or {uframe, oframe}. Default wobj0 (world). Fixed work objects only."),
  module: z.string().optional().describe("Module of the tooldata / wobjdata when they are LOCAL to a module"),
  task: z.string().optional().describe("RAPID task of the robot (default: first motion task, T_ROB1 for RWS)"),
  mechanism: z.string().optional().describe("Robot mechanism in the station, instead of the task's robot"),
};

async function readRapidValue(task: string, name: string, module?: string): Promise<string> {
  const r = await rws(await rwsSymbolDataPath(task, name, module));
  if (r.status >= 300) throw new Error(`RAPID data '${name}' not found in task ${task}${module ? ", module " + module : ""} (RWS ${r.status}). Give 'module' for LOCAL data, or the frame values.`);
  const v = rwsExtract(r.body, "value");
  if (!v) throw new Error(`RAPID data '${name}': no value in RWS answer`);
  return v;
}

async function reachFrames(args: { tool: any; wobj?: any; module?: string; task?: string }) {
  const task = args.task || "T_ROB1";
  const source: Record<string, string> = {};
  let tool = args.tool;
  if (typeof tool === "string") {
    const v = await readRapidValue(task, tool, args.module);
    source.tool = `${tool} = ${v}`;
    tool = parseToolData(v, args.tool);
  }
  let wobj = args.wobj;
  if (wobj === undefined || (typeof wobj === "string" && wobj.toLowerCase() === "wobj0")) wobj = undefined;
  else if (typeof wobj === "string") {
    const v = await readRapidValue(task, wobj, args.module);
    source.wobj = `${args.wobj} = ${v}`;
    wobj = parseWobjData(v, args.wobj);
  }
  return { tool, wobj, source };
}

server.tool("rs_check_reach", "Tell whether the robot can reach targets, without running RAPID: inverse kinematics of the robot in the RobotStudio station, then every axis checked against its limits (limits depending on other axes included, e.g. axis 2 / 3 of a palletizer). Points are RAPID robtargets: x, y, z in mm in the work object, orientation q1..q4. Per point: reachable, axis values (degrees), the axis closest to its limit and its margin, or the reason it is not reachable. Read-only: the robot does not move. The controller's own checks (e.g. 50050 'Position outside reach') may still differ slightly; confirm critical points in simulation.",
  {
    ...REACH_COMMON,
    points: z.array(z.object({
      name: z.string().optional(),
      x: z.number(), y: z.number(), z: z.number(),
      q: QUAT.optional().describe("Orientation; default: the 'q' parameter"),
    })).min(1).max(2000),
    q: QUAT.optional().describe("Orientation for points without their own q, e.g. [0,0,1,0] = tool Z pointing down"),
  },
  async (args) => { try {
    const { tool, wobj, source } = await reachFrames(args);
    const points = args.points.map((p, i) => {
      const q = p.q ?? args.q;
      if (!q) throw new Error(`point ${p.name ?? i + 1}: no orientation (give q on the point or the q parameter)`);
      return { ...p, q };
    });
    const r = await bridge("/robot/reach", "POST",
      { tool, wobj, task: args.task, mechanism: args.mechanism, points }, 130000);
    return ok({ ...source, ...r });
  } catch (e: any) { return err(e); } }
);

server.tool("rs_scan_reach", "Find the highest Z the robot can reach above given XY positions, without running RAPID (e.g. the maximum stacking height of a palletizer at a pallet position). For each {x, y} (mm, in the work object) Z goes from zMin to zMax by 'step', then each reachable / unreachable boundary is refined to 'tolerance'. Returns the reachable Z intervals, zMaxReachable, the axis values at zMax and the axis closest to its limit there, and why zMax + tolerance is not reachable. Same tool / work object / orientation rules as rs_check_reach. Read-only. Gaps narrower than 'step' can be missed.",
  {
    ...REACH_COMMON,
    positions: z.array(z.object({ x: z.number(), y: z.number() })).min(1).max(200),
    q: QUAT.describe("Orientation of the TCP, e.g. [0,0,1,0] = tool Z pointing down"),
    zMin: z.number().describe("mm"),
    zMax: z.number().describe("mm"),
    step: z.number().positive().optional().describe("Sampling step in mm (default 10)"),
    tolerance: z.number().positive().optional().describe("Precision of the boundaries in mm (default 1)"),
  },
  async (args) => { try {
    const { tool, wobj, source } = await reachFrames(args);
    const r = await bridge("/robot/reach", "POST", {
      tool, wobj, task: args.task, mechanism: args.mechanism,
      scan: { positions: args.positions, q: args.q, zMin: args.zMin, zMax: args.zMax, step: args.step, tolerance: args.tolerance },
    }, 130000);
    return ok({ ...source, ...r });
  } catch (e: any) { return err(e); } }
);

server.tool("rs_create_workobject","MODIFIES THE STATION. Create a work object (RAPID wobjdata) in the station, Paths & Targets: user frame at position (mm) and eulerZYX_deg [rx,ry,rz] in station coordinates, object frame identity, declared in the given RAPID module. With update=true, moves an existing work object instead. Station only (one undo step, not saved): RobotStudio 'Synchronize to RAPID' writes it to the controller. Read work objects with rs_get_station_logic (frames=true).",
  {
    name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/),
    position: z.tuple([z.number(), z.number(), z.number()]),
    eulerZYX_deg: z.tuple([z.number(), z.number(), z.number()]).optional(),
    module: z.string().optional().describe("RAPID module of a new work object, e.g. CalibData"),
    task: z.string().optional().describe("Task, needed when several tasks exist"),
    controller: z.string().optional(),
    update: z.boolean().optional().describe("Move an existing work object of that name instead of failing"),
  },
  async (args) => { try {
    return ok(await bridge("/workobjects/create", "POST", args, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_delete_workobjects", "MODIFIES THE STATION. Delete work objects (RAPID wobjdata) from the station, Paths & Targets. All names must exist, otherwise nothing is deleted. Refuses work objects used by station instructions unless force=true. Station only (one undo step, not saved); a work object still declared in a RAPID module comes back at the next 'Synchronize to station'.",
  {
    names: z.array(z.string().min(1)).min(1),
    task: z.string().optional(),
    controller: z.string().optional(),
    force: z.boolean().optional(),
  },
  async (args) => { try {
    return ok(await bridge("/workobjects/delete", "POST", args, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_get_smartcomponent_library", "List the built-in SmartComponents (Source, Sink, LinearMover2, Attacher, LogicGate, Timer...) that rs_edit_station_logic can create with op=create + library.", {},
  async () => { try { return ok(await bridge("/station/logic/library")); } catch (e: any) { return err(e); } }
);

const logicOp = z.object({
  op: z.enum(["create", "delete", "rename", "setVisible", "setProperty", "addProperty", "removeProperty", "addSignal", "removeSignal", "connect", "disconnect", "bind", "unbind"]),
}).passthrough();

server.tool("rs_edit_station_logic",
  "MODIFIES THE STATION. Edit the Station Logic with a list of operations executed in order, as ONE undo step (Ctrl+Z). If one operation fails the call stops, the components it created are removed, but changes already made to pre-existing components may remain (check with rs_get_station_logic). Does not save the station. " +
  "Paths are SmartComponent names separated by '/' (e.g. 'Box Manager/BoxCopy'); '' = the station itself. Operations: " +
  "{op:'create', parent?:path, name, library?:'Source'|... (see rs_get_smartcomponent_library) | copyOf?:path (copy of an existing component, keeps its properties) } (neither = empty SmartComponent); " +
  "{op:'delete', path}; {op:'rename', path, newName}; {op:'setVisible', name, visible}; " +
  "{op:'setProperty', path, property, value, unit?:'mm'|'deg'|'m'|'rad'|'s'} (unit converts to SI for Double/Vector3; value for object properties = name or path of the object; Vector3 = [x,y,z]); " +
  "{op:'addProperty', path, name, type:'Double'|'Boolean'|'Int32'|'String'|'Vector3'|'GraphicComponent'|'IHasTransform'|'IAttachableChild'|'ProjectObject'|'Part'|full type name, value?, description?}; {op:'removeProperty', path, name}; {op:'addSignal', path?, name, type:'DigitalInput'|'DigitalOutput'|'AnalogInput'|'AnalogOutput'|'DigitalGroupInput'|'DigitalGroupOutput', autoReset?}; {op:'removeSignal', path?, name}; " +
  "{op:'connect'|'disconnect', container?:path, source, sourceSignal, target, targetSignal, allowCycle?} (source/target = child name, '(self)' for the container, '(Station Logic)', or a controller name at station level); " +
  "{op:'bind'|'unbind', container?:path, source, sourceProperty, target, targetProperty}. Read the result with rs_get_station_logic.",
  { ops: z.array(logicOp).min(1).describe("Operations, executed in order") },
  async ({ ops }) => { try {
    return ok(await bridge("/station/logic/edit", "POST", { ops }, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_list_config_signals", "List the I/O signals defined in the live controller configuration (EIO_SIGNAL), with type, access and device.",
  { nameFilter: z.string().optional().describe("Case-insensitive substring of the signal name") },
  async ({ nameFilter }) => { try {
    const q = nameFilter ? `?nameFilter=${encodeURIComponent(nameFilter)}` : "";
    return ok(await bridge(`/controller/config/signals${q}`));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_create_config_signals",
  "MODIFIES THE CONTROLLER CONFIGURATION. Create I/O signals (EIO_SIGNAL) in the live configuration of the virtual controller. Only missing signals are created; existing ones are never changed. A controller restart is usually required afterwards.",
  {
    signals: z.array(z.object({
      name: z.string(),
      type: z.enum(["DI", "DO", "AI", "AO", "GI", "GO"]).optional().describe("Default DO"),
      access: z.string().optional().describe("Default 'All'"),
    })).min(1),
  },
  async ({ signals }) => { try {
    return ok(await bridge("/controller/config/signals", "POST", { signals }, 60000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_save_station", "Save the active station to disk", {},
  async () => { try { return ok(await bridge("/station/save", "POST")); } catch (e: any) { return err(e); } }
);

// ── RAPID via SDK ────────────────────────────────────────────

server.tool("rs_get_tasks", "List RAPID tasks with module counts (SDK)", {},
  async () => { try { return ok(await bridge("/rapid/tasks")); } catch (e: any) { return err(e); } }
);

server.tool("rs_get_modules", "List RAPID modules in a task (SDK)",
  { task: z.string().describe("Task name, e.g. 'T_ROB1'") },
  async ({ task }) => { try {
    return ok(await bridge(`/rapid/modules?task=${encodeURIComponent(task)}`));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_read_module", "Read full RAPID source code of a module (add-in). Tries RWS first (live text), then a PC SDK save into a scratch folder that is removed afterwards, then a read-only disk copy (the answer then names the file and its date). Never writes or deletes module files in HOME.",
  { task: z.string(), module: z.string().describe("e.g. 'module_MAIN', 'module_EGM', 'Wizard_Params'") },
  async ({ task, module }) => { try {
    return ok(await bridge(`/rapid/module/text?task=${encodeURIComponent(task)}&module=${encodeURIComponent(module)}`, "GET", undefined, 30000));
  } catch (e: any) { return err(e); } }
);

// ── rs_write_module (ENHANCED: RAPID validation + large-module fallback) ──

server.tool("rs_write_module", "Write RAPID module source code into running controller (SDK). Auto-validates RAPID syntax and uses file upload for large modules.",
  {
    task: z.string(),
    module: z.string(),
    code: z.string().describe("Full RAPID code (MODULE ... ENDMODULE)"),
    replace: z.boolean().optional().describe("Replace existing modules (default: true)"),
    skipValidation: z.boolean().optional().describe("Skip RAPID syntax validation (default: false)"),
    useFileUpload: z.boolean().optional().describe("Force file-based upload via RWS (for very large modules)"),
  },
  async ({ task, module, code, replace, skipValidation, useFileUpload }) => { try {
    // 1. Validate RAPID syntax
    const v = validateOrReject(code, skipValidation);
    if (!v.valid) return err(new Error(JSON.stringify(v.error, null, 2)), "RAPID Validation");

    // 2. Choose upload method
    const isLarge = code.length > LARGE_MODULE_THRESHOLD;
    if (useFileUpload || isLarge) {
      try {
        return ok(await uploadLargeModule(task, module, code));
      } catch (fileErr: any) {
        // Fallback: try SDK bridge if file upload fails
        if (!useFileUpload) {
          return ok(await bridge(
            `/rapid/module/text?task=${encodeURIComponent(task)}&module=${encodeURIComponent(module)}`,
            "POST", { code, replace }, 30000
          ));
        }
        throw fileErr;
      }
    }

    // 3. Standard SDK bridge upload
    return ok(await bridge(
      `/rapid/module/text?task=${encodeURIComponent(task)}&module=${encodeURIComponent(module)}`,
      "POST", { code, replace }, 30000
    ));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_read_variable", "Read a RAPID variable initial value (SDK)",
  { task: z.string(), name: z.string() },
  async ({ task, name }) => { try {
    return ok(await bridge(`/rapid/variable?task=${encodeURIComponent(task)}&name=${encodeURIComponent(name)}`));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_write_variable", "Set a RAPID variable initial value (SDK)",
  { task: z.string(), name: z.string(), value: z.string() },
  async ({ task, name, value }) => { try {
    return ok(await bridge(`/rapid/variable?task=${encodeURIComponent(task)}&name=${encodeURIComponent(name)}`, "POST", { value }));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_list_variables", "List RAPID variables with optional type/module filter (SDK)",
  { task: z.string().optional().describe("Task name (default: T_ROB1)"),
    typeFilter: z.string().optional().describe("Filter by data type e.g. 'robtarget', 'tooldata', 'wobjdata', 'num'"),
    module: z.string().optional().describe("Filter by module name") },
  async ({ task, typeFilter, module }) => { try {
    let p = `/rapid/variables?task=${encodeURIComponent(task || "T_ROB1")}`;
    if (typeFilter) p += `&typeFilter=${encodeURIComponent(typeFilter)}`;
    if (module) p += `&module=${encodeURIComponent(module)}`;
    return ok(await bridge(p));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_get_execution_errors", "Read controller event log for errors and warnings (SDK)",
  { count: z.number().optional().describe("Max messages to return (default: 10, max: 100)") },
  async ({ count }) => { try {
    return ok(await bridge(`/rapid/errors?count=${count || 10}`));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_get_screenshot", "Capture 3D view screenshot as base64 PNG (SDK)",
  { width: z.number().optional().describe("Width in pixels (default: 1280, max: 3840)"),
    height: z.number().optional().describe("Height in pixels (default: 720, max: 2160)") },
  async ({ width, height }) => { try {
    const result = await bridge("/screenshot", "POST", {
      width: width || 1280, height: height || 720,
    }, 20000) as any;
    return {
      content: [
        { type: "image" as const, data: result.imageBase64, mimeType: result.mimeType || "image/png" },
        { type: "text" as const, text: JSON.stringify({
          width: result.width, height: result.height, timestamp: result.timestamp
        }, null, 2) },
      ],
    };
  } catch (e: any) { return err(e); } }
);

// ── Simulation ───────────────────────────────────────────────

server.tool("rs_controller_status", "Get controller state via SDK (systemState, runMode, simulation)", {},
  async () => { try { return ok(await bridge("/controller/status")); } catch (e: any) { return err(e); } }
);

// ── rs_start_simulation (ENHANCED: safety guard) ──

server.tool("rs_start_simulation", "Start RobotStudio simulation (Play). Blocks if RAPID errors detected — use force=true to override.",
  {
    force: z.boolean().optional().describe("Skip safety check and force start even with errors (default: false)"),
  },
  async ({ force }) => { try {
    if (!force) {
      const safety = await checkSimulationSafety();
      if (!safety.safe) {
        return err(
          new Error(`Safety check blocked simulation: ${safety.reason}\nHint: Set force=true to override`),
          "SafetyGuard"
        );
      }
    }
    return ok(await bridge("/simulation/start", "POST"));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_stop_simulation", "Stop RobotStudio simulation", {},
  async () => { try { return ok(await bridge("/simulation/stop", "POST")); } catch (e: any) { return err(e); } }
);

server.tool("rs_pause_simulation", "Pause RobotStudio simulation", {},
  async () => { try { return ok(await bridge("/simulation/pause", "POST")); } catch (e: any) { return err(e); } }
);

server.tool("rs_reset_simulation", "Reset simulation to start position (stops simulation and resets PP)", {},
  async () => { try { return ok(await bridge("/simulation/reset", "POST")); } catch (e: any) { return err(e); } }
);

server.tool("rs_simulation_status",
  "Get simulation state, time, speed multiplier and fullSpeed (As fast as possible)", {},
  async () => { try { return ok(await bridge("/simulation/status")); } catch (e: any) { return err(e); } }
);

server.tool("rs_set_sim_speed",
  "Set the simulation speed: a multiplier, or 'As fast as possible' (fullSpeed). " +
  "Setting only 'speed' leaves 'As fast as possible'.",
  {
    speed: z.number().positive().optional()
      .describe("Speed multiplier (1.0 = real time)"),
    fullSpeed: z.boolean().optional()
      .describe("true = As fast as possible; false = use the multiplier"),
  },
  async ({ speed, fullSpeed }) => { try {
    if (speed === undefined && fullSpeed === undefined)
      throw new Error("Provide speed and/or fullSpeed");
    return ok(await bridge("/simulation/speed", "POST", { speed, fullSpeed }));
  } catch (e: any) { return err(e); } }
);

// ── Paths & Targets ─────────────────────────────────────────

server.tool("rs_get_paths", "List all robot paths in the station", {},
  async () => { try { return ok(await bridge("/paths")); } catch (e: any) { return err(e); } }
);

server.tool("rs_get_path_targets", "Get targets/waypoints in a path",
  { path: z.string() },
  async ({ path }) => { try {
    return ok(await bridge(`/paths/targets?path=${encodeURIComponent(path)}`));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_create_path", "Create a new robot path",
  { name: z.string() },
  async ({ name }) => { try {
    return ok(await bridge("/paths/create", "POST", { name }));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_create_target", "Create a new robot target at coordinates",
  { name: z.string(), x: z.number().describe("mm"), y: z.number().describe("mm"), z: z.number().describe("mm") },
  async ({ name, x, y, z: zp }) => { try {
    return ok(await bridge("/targets/create", "POST", { name, x, y, z: zp }));
  } catch (e: any) { return err(e); } }
);

// ── Config Files & Collision ─────────────────────────────────

server.tool("rs_read_config", "Read controller config file (SYS.cfg, EIO.cfg, SIO.cfg, MOC.cfg)",
  { name: z.string().describe("e.g. 'SIO.cfg'") },
  async ({ name }) => { try {
    return ok(await bridge(`/config/read?name=${encodeURIComponent(name)}`));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_write_config", "Write controller config file",
  { name: z.string(), content: z.string() },
  async ({ name, content }) => { try {
    return ok(await bridge(`/config/write?name=${encodeURIComponent(name)}`, "POST", { content }));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_check_collisions", "Run collision check on station objects", {},
  async () => { try { return ok(await bridge("/collision/check")); } catch (e: any) { return err(e); } }
);

server.tool("rs_create_collision_set", "MODIFIES THE STATION. Create an active RobotStudio collision set between two groups of existing graphic objects (names of Parts, Groups or Mechanisms, e.g. the robot against the cell). Colliding objects are highlighted in the graphics window. Objects created during the simulation cannot be put in a set. One undo step (Ctrl+Z). Does not save the station.",
  {
    name: z.string().min(1).describe("Name of the collision set"),
    first: z.array(z.string().min(1)).min(1).describe("Names of the objects of the first group"),
    second: z.array(z.string().min(1)).min(1).describe("Names of the objects of the second group"),
    color: z.array(z.number().int().min(0).max(255)).length(3).optional().describe("Highlight color [r,g,b] (default red)"),
    nearMiss: z.number().min(0).optional().describe("Near-miss distance in mm (default 0 = collisions only)"),
    replace: z.boolean().optional().describe("Replace an existing set of the same name (default false)"),
  },
  async (args) => { try {
    return ok(await bridge("/collision/set", "POST", args, 30000));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_get_position", "Get robot position via SDK", {},
  async () => { try { return ok(await bridge("/robot/position")); } catch (e: any) { return err(e); } }
);

server.tool("rs_get_io_signals", "List I/O signals via SDK", {},
  async () => { try { return ok(await bridge("/io/signals")); } catch (e: any) { return err(e); } }
);

server.tool("rs_read_io_signal", "Read individual IO signal state and value via SDK",
  { name: z.string().describe("Signal name, e.g. 'di1', 'do1'") },
  async ({ name }) => { try {
    return ok(await bridge(`/io/signal?name=${encodeURIComponent(name)}`));
  } catch (e: any) { return err(e); } }
);

server.tool("rs_write_io_signal", "Set individual IO signal value via SDK",
  {
    name: z.string().describe("Signal name, e.g. 'di1', 'do1'"),
    value: z.number().describe("Signal value (e.g. 1 or 0)"),
  },
  async ({ name, value }) => { try {
    return ok(await bridge(`/io/signal?name=${encodeURIComponent(name)}`, "POST", { value }));
  } catch (e: any) { return err(e); } }
);

// ── NEW: RAPID Validation ────────────────────────────────────

server.tool("rs_validate_rapid", "Validate RAPID source code syntax (block balance: IF/ENDIF, PROC/ENDPROC, etc.)",
  { code: z.string().describe("Full RAPID source code to validate") },
  async ({ code }) => { try {
    return ok(validateRapidCode(code));
  } catch (e: any) { return err(e); } }
);

// ── NEW: Safety Check ────────────────────────────────────────

server.tool("rs_check_safety", "Check if it is safe to start simulation (no RAPID errors, controller ready)",
  {},
  async () => { try {
    return ok(await checkSimulationSafety());
  } catch (e: any) { return err(e); } }
);

// ═══════════════════════════════════════════════════════════════
// ██  RWS TOOLS (rws_*) — Robot Controller via Web Services   ██
// ═══════════════════════════════════════════════════════════════

// ── NEW: Runtime URL Switching ───────────────────────────────

server.tool("rws_set_controller_url", "Switch the RWS target controller at runtime (virtual ↔ real, no restart needed). With name: registers the URL of one controller of the station (one per robot) without changing the default; rws_* tools then reach it with controller=<name>. Without url: lists the registered controllers.",
  {
    url: z.string().optional().describe("Controller URL, e.g. 'https://127.0.0.1:80' (virtual) or 'http://192.168.125.1:80' (real)"),
    name: z.string().optional().describe("Controller name to register this URL for (e.g. IRB460_110_240_2); absent = change the default URL"),
  },
  async ({ url, name }) => { try {
    if (!url) {
      let discovered: Record<string, string | null> | string | undefined;
      try {
        const inst = resolveInstance();
        if (inst) discovered = Object.fromEntries(inst.controllers.map(c => [c.name, c.rwsUrl]));
      } catch (e: any) { discovered = e.message; }
      return ok({ default: getRwsUrl(), controllers: listControllerUrls(), discoveredInSelectedRobotStudio: discovered });
    }
    if (name) {
      const u = setControllerUrl(name, url);
      return ok({ controller: name, url: u, controllers: listControllerUrls() });
    }
    const previous = getRwsUrl();
    setRwsUrl(url);
    resetRwsSession(); // force fresh auth for new controller
    const current = getRwsUrl();
    return ok({ previous, current, message: `Controller URL changed: ${previous} → ${current}` });
  } catch (e: any) { return err(e); } }
);

// ── Controller ───────────────────────────────────────────────

server.tool("rws_controller_status", "Get controller state via RWS (RobotWare version, opmode, motors, RAPID execution)", {},
  async () => { try {
    const rw = await rwInfo();
    const [ctrl, opmode, exec] = await Promise.all([
      rwsControllerState(),
      rws("/rw/panel/opmode"),
      rwsExecutionState(),
    ]);
    return ok({
      system: rw.name,
      robotWare: rw.version,
      rwsVersion: rw.api === 2 ? "2.0" : "1.0",
      controllerState: ctrl,
      operatingMode: rwsExtract(opmode.body, "opmode"),
      executionState: exec.state,
      cycle: exec.cycle,
    });
  } catch (e: any) { return err(e); } }
);

// ── Motors and RAPID execution (RWS) ─────────────────────────
// RobotWare 7 / 8 (RWS 2) take the actions in the path (/rw/rapid/execution/start); RobotWare 6
// (RWS 1) takes them as ?action=. Write access: mastership on RobotWare 6 and 7 (domain "edit"
// on 7), remote control station on RobotWare 8. rwsPostAction and withRapidWriteAccess choose
// from the RobotWare version read once per controller.

const DEFAULT_TASK = "T_ROB1";
// SYS_CTRL_E_PERMISSION_CONTROLLER_STATE_REJECT: "not allowed in current controller state"
const STATE_REJECT = "-1073445806";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function rwsErrorCode(e: any): string {
  if (!(e instanceof RwsError)) return "";
  return e.body.match(/class="code">\s*(-?\d+)/)?.[1] ?? e.body.match(/code=(-?\d+)/)?.[1] ?? "";
}

// Start, stop and motors are sent directly first, as ABB's own clients do. Only when the
// controller refuses for another reason than its state (403, e.g. missing write access) is the
// command sent again while holding write access, so a stop never waits for write access.
async function postWithAccessFallback(rws2Path: string, rws1Path: string, params: Record<string, string>) {
  try {
    return await rwsPostAction(rws2Path, rws1Path, params);
  } catch (e) {
    // Only a refusal with an error code other than the state refusal is sent again: a refused
    // request was not executed, and an unexplained 403 is not retried
    const code = rwsErrorCode(e);
    if (e instanceof RwsError && e.status === 403 && code && code !== STATE_REJECT) {
      return withRapidWriteAccess(() => rwsPostAction(rws2Path, rws1Path, params));
    }
    throw e;
  }
}

// Explains a refusal. The guard-stop text is given only for the state refusal of a start or
// motors-on request on a local controller, and never invites the model to retry on its own.
async function explainControllerRefusal(e: any, motorsHint = false): Promise<any> {
  if (!(e instanceof RwsError) || (e.status !== 403 && e.status !== 400)) return e;
  const code = rwsErrorCode(e);
  const text = e.body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  let hint = "";
  if (code === STATE_REJECT) {
    const state = await rwsControllerState().catch(() => "");
    hint = ` The controller state does not allow it${state ? ` (state "${state}")` : ""}.`;
    if (motorsHint && state === "guardstop") {
      hint += " On a real controller, guard stop means a safety circuit is open.";
      if (rwsIsLocal()) {
        hint += " If this is a RobotStudio virtual controller, it stays in guard stop while the station" +
          " simulation is stopped. Tell the user: they start the simulation themselves, or turn the" +
          " motors on from the Control Panel. Starting the simulation may also start RAPID (Simulation" +
          " Setup), so check rws_execution_state afterwards and start again only with the user's go-ahead.";
      }
    }
  }
  return new Error(`The controller refused the request (${e.status}${code ? `, code ${code}` : ""}).${hint} (${text})`);
}

server.tool("rws_set_motors", "MODIFIES THE CONTROLLER STATE: motors on enables robot motion, motors off de-energises the robot. Ask the user before turning motors on. Sent directly; sent again with write access (mastership on RobotWare 6 / 7, control station on RobotWare 8) only if the controller asks for it. A RobotStudio virtual controller in guard stop (station simulation stopped) refuses motors on.",
  { state: z.enum(["on", "off"]) },
  async ({ state }) => { try {
    await postWithAccessFallback("/rw/panel/ctrl-state", "/rw/panel/ctrlstate?action=setctrlstate",
      { "ctrl-state": `motor${state}` });
    // The state changes asynchronously: read it for up to 2 s
    let ctrl = "";
    for (let i = 0; i < 8; i++) {
      ctrl = await rwsControllerState().catch(() => "");
      if (ctrl === `motor${state}`) break;
      await sleep(250);
    }
    return ok({
      result: `Motors ${state} requested`,
      controllerState: ctrl || "unknown",
      ...(ctrl === `motor${state}` ? {} : { warning: `The controller did not report motor${state} within 2 s` }),
    });
  } catch (e: any) { return err(await explainControllerRefusal(e, state === "on")); } }
);

// ── rws_start_program (ENHANCED: safety guard) ──

server.tool("rws_start_program", "MOVES THE ROBOT. Start RAPID execution from the current program pointer via RWS: place it first with rws_set_pp_routine ('PP to Routine') or rws_reset_pp, or use mode=reset. The program keeps running after the tool returns: follow it with rws_execution_state, stop it with rws_stop_program. Use cycle=once for tests. The motors must be on (a RobotStudio virtual controller is in guard stop while the station simulation is stopped). The safety check blocks the start when the motors are not on, when a program is already running, or when one of the 10 newest event log entries is an error; do not set force=true without the user's approval. RobotWare 6, 7 and 8.",
  {
    mode: z.enum(["continue", "reset"]).optional().describe("reset = first reset the program pointer of ALL normal tasks to main (it stays reset if the start is then refused). Default: continue from the current program pointer"),
    cycle: z.enum(["asis", "once", "forever"]).optional().describe("Run mode: once, forever, or asis = keep the controller setting (default: asis)"),
    waitSeconds: z.number().min(0).max(50).optional().describe("Wait up to this many seconds (max 50) for execution to end, then report the final state, program pointer and newest events (default: 0, return at once)"),
    task: z.string().optional().describe("Task whose program pointer is reported (default: T_ROB1)"),
    force: z.boolean().optional().describe("Skip the safety check (needs the user's approval; default: false)"),
  },
  async ({ mode, cycle, waitSeconds, task, force }) => {
    const t = task ?? DEFAULT_TASK;
    let ppReset = false;
    let safetyNote = force ? "Safety check skipped (force=true)" : "";
    try {
      if (!force) {
        const safety = await checkExecutionSafety();
        if (!safety.safe) {
          return err(
            new Error(`Safety check blocked execution: ${safety.reason}\nHint: fix the cause; force=true only with the user's approval`),
            "SafetyGuard"
          );
        }
        safetyNote = safety.reason ?? "";
      }
      if (mode === "reset") {
        await withRapidWriteAccess(() => rwsPostAction(
          "/rw/rapid/execution/resetpp", "/rw/rapid/execution?action=resetpp", {}));
        ppReset = true;
      }
    } catch (e: any) {
      return err(await explainControllerRefusal(e));
    }
    try {
      await postWithAccessFallback("/rw/rapid/execution/start", "/rw/rapid/execution?action=start", {
        regain: "continue",
        execmode: "continue",
        cycle: cycle ?? "asis",
        condition: "none",
        stopatbp: "disabled",
        alltaskbytsp: "false",
      });
    } catch (e: any) {
      const reset = ppReset ? " The program pointer had already been reset to main." : "";
      if (!(e instanceof RwsError)) {
        // No answer (timeout, dropped connection): the controller may have accepted the start
        return err(new Error(`Start outcome unknown: ${e?.message ?? e}.${reset} Check rws_execution_state; do not send the start again before that.`));
      }
      const ex = await explainControllerRefusal(e, true);
      return err(reset ? new Error(`${ex?.message ?? ex}${reset}`) : ex);
    }

    // The start was accepted: from here on, a failed read is reported, not raised
    const result: Record<string, any> = { result: "Program started", safetyCheck: safetyNote };
    const waitMs = Math.min(waitSeconds ?? 0, 50) * 1000;
    try {
      const t0 = Date.now();
      let exec = await rwsExecutionState();
      let sawRunning = exec.state === "running";
      // The start is asynchronous: give the state up to 3 s to become "running"
      while (!sawRunning && Date.now() - t0 < 3000) {
        await sleep(250);
        exec = await rwsExecutionState();
        sawRunning = exec.state === "running";
      }
      while (exec.state === "running" && Date.now() - t0 < waitMs) {
        await sleep(500);
        exec = await rwsExecutionState();
      }
      result.sawRunning = sawRunning;
      result.executionState = exec.state;
      result.cycle = exec.cycle;
      if (waitMs > 0) {
        result.finished = sawRunning && exec.state === "stopped";
        result.waitedSeconds = Math.round((Date.now() - t0) / 100) / 10;
      }
      if (exec.state === "running") {
        result.note = "Running: follow it with rws_execution_state, stop it with rws_stop_program";
      } else if (!sawRunning) {
        result.note = "Execution was not seen running: it ended within a fraction of a second, or did" +
          " not start. Check recentEvents and rws_execution_state; do not start again without the user's go-ahead.";
      } else {
        result.note = "Execution stopped: normal end, Stop instruction, error or external stop (see recentEvents)";
      }
      if (exec.state !== "running") {
        result.recentEvents = (await rwsRecentEvents(5).catch(() => []))
          .map((ev) => ({ type: ev.type, timestamp: ev.timestamp, title: ev.title }));
      }
    } catch (e: any) {
      result.executionState = "unknown";
      result.warning = `Started, but the execution state could not be read: ${e?.message ?? e}`;
    }
    result.programPointer = await rwsProgramPointer(t).catch(() => null);
    return ok(result);
  }
);

server.tool("rws_stop_program", "MODIFIES THE EXECUTION STATE. Stop RAPID execution via RWS (normal program stop, not a safety stop). Sent directly; sent again with write access (mastership on RobotWare 6 / 7, control station on RobotWare 8) only if the controller asks for it.", {},
  async () => { try {
    await postWithAccessFallback("/rw/rapid/execution/stop", "/rw/rapid/execution?action=stop",
      { stopmode: "stop", usetsp: "normal" });
    let exec = await rwsExecutionState().catch(() => ({ state: "unknown", cycle: "" }));
    // The stop is asynchronous: read the state for up to 2 s
    for (let i = 0; i < 8 && exec.state === "running"; i++) {
      await sleep(250);
      exec = await rwsExecutionState().catch(() => ({ state: "unknown", cycle: "" }));
    }
    return ok({
      result: "Stop requested",
      executionState: exec.state,
      stopped: exec.state === "stopped",
      ...(exec.state === "stopped" ? {} : {
        warning: "Execution is not reported stopped after 2 s: check rws_execution_state; if the robot must stop now, use the FlexPendant or the emergency stop",
      }),
    });
  } catch (e: any) { return err(await explainControllerRefusal(e)); } }
);

server.tool("rws_reset_pp", "MODIFIES THE PROGRAM POINTER. Reset the program pointer of ALL normal tasks to main via RWS. Execution must be stopped. Leaving a routine that has an UNDO handler runs it. Write access: mastership (RobotWare 6 / 7) or remote control station (RobotWare 8).",
  { task: z.string().optional().describe("Task whose new program pointer is reported (default: T_ROB1)") },
  async ({ task }) => { try {
    await withRapidWriteAccess(() => rwsPostAction(
      "/rw/rapid/execution/resetpp", "/rw/rapid/execution?action=resetpp", {}));
    return ok({ result: "PP reset", programPointer: await rwsProgramPointer(task ?? DEFAULT_TASK).catch(() => null) });
  } catch (e: any) { return err(await explainControllerRefusal(e)); } }
);

server.tool("rws_set_pp_routine", "MODIFIES THE PROGRAM POINTER. Set the program pointer of a task to the start of a routine without parameters, like 'PP to Routine', via RWS. Does not start execution (use rws_start_program). Execution must be stopped. Leaving a routine that has an UNDO handler runs it. Write access: mastership (RobotWare 6 / 7) or remote control station (RobotWare 8).",
  {
    task: z.string().min(1).describe("Task, e.g. 'T_ROB1'"),
    module: z.string().min(1).describe("Module that contains the routine"),
    routine: z.string().min(1).describe("Routine name (PROC without parameters)"),
  },
  async ({ task, module, routine }) => { try {
    await withRapidWriteAccess(() => rwsPostAction(
      `/rw/rapid/tasks/${encodeURIComponent(task)}/pcp/routine`,
      `/rw/rapid/tasks/${encodeURIComponent(task)}/pcp?action=set-pp-routine`,
      { routine, module, userlevel: "false" }));
    let pp;
    try {
      pp = await rwsProgramPointer(task);
    } catch (e: any) {
      return ok({ result: "PP request accepted; the program pointer could not be read back", warning: e?.message ?? String(e) });
    }
    if (!pp || pp.routine.toLowerCase() !== routine.toLowerCase() || pp.module.toLowerCase() !== module.toLowerCase()) {
      throw new Error(`The controller accepted the request but the program pointer is ${pp ? `in ${pp.module}/${pp.routine}` : "not set"}`);
    }
    return ok({ result: `PP set to ${pp.module}/${pp.routine}`, programPointer: pp });
  } catch (e: any) { return err(await explainControllerRefusal(e)); } }
);

server.tool("rws_execution_state", "Get RAPID execution state, run mode and controller state via RWS, and the program pointer of a task (module, routine, line)",
  { task: z.string().optional().describe("Task whose program pointer is reported (default: T_ROB1)") },
  async ({ task }) => { try {
    const exec = await rwsExecutionState();
    return ok({
      state: exec.state,
      cycle: exec.cycle,
      controllerState: await rwsControllerState().catch(() => ""),
      programPointer: await rwsProgramPointer(task ?? DEFAULT_TASK).catch(() => null),
    });
  } catch (e: any) { return err(e); } }
);

// ── RAPID Tasks & Modules (RWS) ─────────────────────────────

server.tool("rws_get_tasks", "List RAPID tasks via RWS", {},
  async () => { try {
    const r = await rws("/rw/rapid/tasks");
    const names = rwsExtractAll(r.body, "name");
    const excstates = rwsExtractAll(r.body, "excstate");
    return ok(names.map((n, i) => ({ name: n, executionState: excstates[i] ?? "?" })));
  } catch (e: any) { return err(e); } }
);

server.tool("rws_get_modules", "List RAPID modules in a task via RWS",
  { task: z.string() },
  async ({ task }) => { try {
    const r = await rws(`/rw/rapid/tasks/${task}/modules`);
    const names = rwsExtractAll(r.body, "name");
    const types = rwsExtractAll(r.body, "type");
    return ok(names.map((n, i) => ({ name: n, type: types[i] ?? "?" })));
  } catch (e: any) { return err(e); } }
);

server.tool("rws_read_module", "Read RAPID module text via RWS",
  { task: z.string(), module: z.string() },
  async ({ task, module }) => { try {
    const r = await rws(`/rw/rapid/tasks/${task}/modules/${module}/text`);
    let text = rwsExtract(r.body, "module-text");
    if (!text) {
      // RobotWare 7 answers with metadata only: the module text sits in a temporary file
      // on the controller (e.g. /TEMP/pusres.123) that must be downloaded separately.
      const filePath = rwsExtract(r.body, "file-path");
      const m = /^\/?(TEMP|HOME|SYSTEM)\/(.+)$/i.exec(filePath);
      if (m) {
        const file = await rws(`/fileservice/${encodeURIComponent(`$${m[1]!.toUpperCase()}/${m[2]}`)}`);
        text = file.body;
      }
    }
    return ok({ task, module, text: text || r.body });
  } catch (e: any) { return err(e); } }
);

// ── rws_write_module (ENHANCED: RAPID validation) ──

server.tool("rws_write_module", "MODIFIES THE RAPID PROGRAM. Write RAPID module text via RWS: the text is uploaded to a temporary file in $HOME and loaded in the task, replacing the module of the same name. Write access: mastership (RobotWare 6 / 7) or remote control station (RobotWare 8; refused while another control station, e.g. the FlexPendant, holds write access). Validates RAPID syntax before upload. The module file the system loads at reset (SYS.cfg) is not changed.",
  {
    task: z.string(), module: z.string(), code: z.string(),
    skipValidation: z.boolean().optional().describe("Skip RAPID syntax validation (default: false)"),
  },
  async ({ task, module, code, skipValidation }) => { try {
    // Validate RAPID syntax first
    const v = validateOrReject(code, skipValidation);
    if (!v.valid) return err(new Error(JSON.stringify(v.error, null, 2)), "RAPID Validation");
    const declared = code.match(/^\s*MODULE\s+(\w+)/im)?.[1];
    if (declared && declared.toLowerCase() !== module.toLowerCase()) {
      return err(new Error(`The code declares MODULE ${declared}, not ${module}`), "RAPID Validation");
    }
    return ok(await uploadLargeModule(task, module, code));
  } catch (e: any) { return err(e); } }
);

// ── NEW: RWS Load/Unload Module from File ──────────────────

function validateControllerPath(filepath: string): string {
  // Block path traversal
  if (filepath.includes("..")) {
    throw new Error(`Path traversal blocked: ".." not allowed in "${filepath}"`);
  }
  // Must start with $HOME, $SYSTEM, or $TEMP followed by alphanumeric/underscore/hyphen path segments
  // Dot allowed only in filenames (not as segment), slash as separator
  if (!/^\$(?:HOME|SYSTEM|TEMP)(?:\/[a-zA-Z0-9_\-]+)*\/[a-zA-Z0-9_\-\.]+$/i.test(filepath)) {
    throw new Error(
      `Invalid controller path: "${filepath}". Must start with $HOME, $SYSTEM, or $TEMP.`
    );
  }
  return filepath;
}

server.tool("rws_load_module_from_file", "MODIFIES THE RAPID PROGRAM. Load a RAPID module from a file on the controller filesystem via RWS. Write access: mastership (RobotWare 6 / 7) or remote control station (RobotWare 8; refused while another control station, e.g. the FlexPendant, holds write access).",
  {
    task: z.string().describe("Task name, e.g. 'T_ROB1'"),
    filepath: z.string().describe("Path on controller, e.g. '$HOME/my_module.mod'"),
    replace: z.boolean().optional().describe("Replace existing module (default: true)"),
  },
  async ({ task, filepath, replace }) => { try {
    const safePath = validateControllerPath(filepath);
    const r = await withRapidWriteAccess(() => loadModule(task, safePath, replace !== false));
    return ok({ result: r.status < 300 ? `Module loaded from ${safePath}` : r.body });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_unload_module", "MODIFIES THE RAPID PROGRAM. Unload (delete) a RAPID module from a task via RWS. Write access: mastership (RobotWare 6 / 7) or remote control station (RobotWare 8; refused while another control station, e.g. the FlexPendant, holds write access).",
  {
    task: z.string().describe("Task name, e.g. 'T_ROB1'"),
    module: z.string().describe("Module name to unload"),
  },
  async ({ task, module }) => { try {
    const r = await withRapidWriteAccess(() => unloadModule(task, module));
    return ok({ result: r.status < 300 ? `Module ${module} unloaded` : r.body });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_save_program", "Save the RAPID program of a task to a directory on the controller via RWS (RobotWare 6, 7 and 8). Sent directly; sent again with write access only if the controller asks for it.",
  {
    task: z.string().describe("Task name, e.g. 'T_ROB1'"),
    path: z.string().describe("Directory path on controller, e.g. '$HOME/mybackup'"),
  },
  async ({ task, path: savePath }) => { try {
    const safePath = validateControllerPath(savePath + "/program");
    const t = encodeURIComponent(task);
    const r = await postWithAccessFallback(`/rw/rapid/tasks/${t}/program/save`, `/rw/rapid/tasks/${t}/program?action=save`,
      { path: safePath });
    return ok({ result: r.status === 204 ? `Program saved to ${safePath}` : r.body });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_load_program", "MODIFIES THE RAPID PROGRAM. Load a RAPID program (.pgf) from the controller filesystem via RWS, replacing the task's program by default. Write access: mastership (RobotWare 6 / 7) or remote control station (RobotWare 8).",
  {
    task: z.string().describe("Task name, e.g. 'T_ROB1'"),
    progpath: z.string().describe("Program file path, e.g. '$HOME/myprog.pgf'"),
    loadmode: z.enum(["add", "replace"]).optional().describe("Load mode (default: replace)"),
  },
  async ({ task, progpath, loadmode }) => { try {
    const safePath = validateControllerPath(progpath);
    const t = encodeURIComponent(task);
    const r = await withRapidWriteAccess(() => rwsPostAction(
      `/rw/rapid/tasks/${t}/program/load`, `/rw/rapid/tasks/${t}/program?action=loadprog`,
      { progpath: safePath, loadmode: loadmode || "replace" }));
    return ok({ result: r.status === 204 ? `Program loaded from ${safePath}` : r.body });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_restart_controller", "RESTARTS THE CONTROLLER: ask the user first. Execution stops and RWS is unavailable for a while (a virtual controller takes about 30 s to 1 min). warm = normal restart (saves the state, applies changed system parameters, e.g. new I/O signals); reset_rapid = restart and DISCARD the RAPID program and data (system parameters kept). RobotWare 6: POST /ctrl; RobotWare 7 / 8: POST /ctrl/restart with write access (mastership on 7, control station on 8).",
  {
    mode: z.enum(["warm", "reset_rapid"]).optional().describe("warm (default) or reset_rapid (loses the RAPID program and data)"),
  },
  async ({ mode }) => { try {
    const restartMode = mode ?? "warm";
    const r = await rwsRestartController(restartMode === "reset_rapid" ? "pstart" : "restart");
    return ok({ result: `Restart (${restartMode}) requested (${r.status})`, note: "Wait until RWS answers again (e.g. rws_controller_status) before the next request." +
      (rwsIsLocal() ? " A RobotStudio virtual controller may come back on ANOTHER port: if it does not answer, find its new URL (RobotStudio instance discovery, or rws_set_controller_url)." : "") });
  } catch (e: any) { return err(e); } }
);

// ── RAPID Variables (RWS) ────────────────────────────────────

server.tool("rws_read_variable", "Read a RAPID variable's live runtime value via RWS",
  { task: z.string(), module: z.string(), variable: z.string() },
  async ({ task, module, variable }) => { try {
    const r = await rws(await rwsSymbolDataPath(task, variable, module));
    return ok({ variable, value: rwsExtract(r.body, "value") || r.body });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_write_variable", "MODIFIES RAPID DATA. Write a RAPID variable's live value via RWS. Write access: mastership (RobotWare 6 / 7) or remote control station (RobotWare 8; refused while another control station, e.g. the FlexPendant, holds write access).",
  { task: z.string(), module: z.string(), variable: z.string(), value: z.string() },
  async ({ task, module, variable, value }) => { try {
    const r = await withRapidWriteAccess(() => setSymbolValue(task, module, variable, value));
    return ok({ result: r.status < 300 ? `${variable} = ${value}` : r.body });
  } catch (e: any) { return err(e); } }
);

// ── Robot Position (RWS) ────────────────────────────────────

server.tool("rws_get_position", "Get live robot TCP position via RWS",
  { mechUnit: z.string().optional().describe("Default: ROB_1") },
  async ({ mechUnit }) => { try {
    const mu = mechUnit || "ROB_1";
    const [tcp, jt] = await Promise.all([
      rws(`/rw/motionsystem/mechunits/${mu}/robtarget`),
      rws(`/rw/motionsystem/mechunits/${mu}/jointtarget`),
    ]);
    return ok({
      tcp: { x: rwsExtract(tcp.body, "x"), y: rwsExtract(tcp.body, "y"), z: rwsExtract(tcp.body, "z"),
             q1: rwsExtract(tcp.body, "q1"), q2: rwsExtract(tcp.body, "q2"),
             q3: rwsExtract(tcp.body, "q3"), q4: rwsExtract(tcp.body, "q4") },
      joints: { rax_1: rwsExtract(jt.body, "rax_1"), rax_2: rwsExtract(jt.body, "rax_2"),
                rax_3: rwsExtract(jt.body, "rax_3"), rax_4: rwsExtract(jt.body, "rax_4"),
                rax_5: rwsExtract(jt.body, "rax_5"), rax_6: rwsExtract(jt.body, "rax_6") },
    });
  } catch (e: any) { return err(e); } }
);

// ── I/O Signals (RWS) ───────────────────────────────────────

server.tool("rws_get_io_signals", "List all I/O signals via RWS", {},
  async () => { try {
    const r = await rws("/rw/iosystem/signals");
    const names = rwsExtractAll(r.body, "name");
    const types = rwsExtractAll(r.body, "type");
    const vals = rwsExtractAll(r.body, "lvalue");
    return ok(names.map((n, i) => ({ name: n, type: types[i], value: vals[i] })));
  } catch (e: any) { return err(e); } }
);

server.tool("rws_read_io", "Read a single I/O signal via RWS",
  { signal: z.string() },
  async ({ signal }) => { try {
    const r = await rws(`/rw/iosystem/signals/${signal}`);
    return ok({ signal, type: rwsExtract(r.body, "type"), value: rwsExtract(r.body, "lvalue") });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_write_io", "Set an I/O signal value via RWS (RobotWare 6, 7 and 8)",
  { signal: z.string(), value: z.number() },
  async ({ signal, value }) => { try {
    const r = await rwsPostAction(`/rw/iosystem/signals/${signal}/set-value`,
      `/rw/iosystem/signals/${signal}?action=set`, { lvalue: String(value) });
    return ok({ result: r.status === 204 ? `${signal} = ${value}` : r.body });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_create_signals", "MODIFIES THE CONTROLLER CONFIGURATION. Create I/O signals (EIO_SIGNAL instances) through RWS, with write access (mastership on RobotWare 6 / 7, remote control station on RobotWare 8). Only missing signals are created; existing ones are left unchanged. The controller must be restarted before the new signals can be used.",
  {
    signals: z.array(z.object({
      name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/).describe("Signal name"),
      type: z.enum(["DI", "DO", "AI", "AO", "GI", "GO"]).optional().describe("Signal type (default DO)"),
      access: z.string().optional().describe("Access level (default All)"),
      device: z.string().optional().describe("I/O device (default none: simulated signal)"),
    })).min(1),
  },
  async ({ signals }) => { try {
    const path = (n: string) => `/rw/cfg/EIO/EIO_SIGNAL/instances/${encodeURIComponent(n)}`;
    const exists = async (n: string) => {
      try { await rws(path(n)); return true; }
      catch (e) { if (e instanceof RwsError && e.status === 404) return false; throw e; }
    };
    const created: string[] = [], existing: string[] = [];
    await withWriteAccess(async () => {
      for (const s of signals) {
        if (await exists(s.name)) { existing.push(s.name); continue; }
        const attrs: Record<string, string> = { SignalType: s.type ?? "DO", Access: s.access ?? "All" };
        if (s.device) attrs.Device = s.device;
        await rwsCfgCreateInstance("EIO", "EIO_SIGNAL", s.name, attrs);
        created.push(s.name);
      }
    }, "cfg");
    return ok({ created, existing, note: created.length ? "Restart the controller to use the new signals." : "Nothing created." });
  } catch (e: any) { return err(e); } }
);

// ── Speed Override (RWS) ────────────────────────────────────

server.tool("rws_get_speed_override", "Get speed override percentage via RWS", {},
  async () => { try {
    const r = await rws("/rw/panel/speedratio");
    return ok({ speedRatio: rwsExtract(r.body, "speedratio") });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_set_speed_override", "Set speed override (0-100%) via RWS (RobotWare 6, 7 and 8). Sent directly; sent again with write access only if the controller asks for it.",
  { speed: z.number().min(0).max(100) },
  async ({ speed }) => { try {
    const r = await postWithAccessFallback("/rw/panel/speedratio", "/rw/panel/speedratio?action=setspeedratio",
      { "speed-ratio": String(speed) });
    return ok({ result: r.status === 204 ? `Speed ${speed}%` : r.body });
  } catch (e: any) { return err(e); } }
);

// ── Event Log (RWS) ─────────────────────────────────────────

server.tool("rws_event_log", "Get the newest entries of the controller event log (common domain) via RWS, newest first. type: 1 information, 2 warning, 3 error",
  { count: z.number().int().min(1).max(50).optional().describe("Number of entries, 1-50 (default: 10)") },
  async ({ count }) => { try {
    const entries = await rwsRecentEvents(count ?? 10);
    return ok(entries.map((e) => ({
      seq: e.seq, type: e.type, code: e.code, timestamp: e.timestamp, title: e.title, description: e.description,
    })));
  } catch (e: any) { return err(e); } }
);

// ── Controller Files (RWS) ──────────────────────────────────

server.tool("rws_list_files", "List files on controller filesystem via RWS",
  { path: z.string().optional().describe("Default: $HOME") },
  async ({ path }) => { try {
    const safePath = validateControllerPath(path || "$HOME");
    const r = await rws(`/fileservice/${encodeURIComponent(safePath)}`);
    return ok({ files: r.body });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_read_file", "Read a file from controller filesystem via RWS",
  { path: z.string() },
  async ({ path }) => { try {
    const safePath = validateControllerPath(path);
    const r = await rws(`/fileservice/${encodeURIComponent(safePath)}`);
    return ok({ content: r.body });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_write_file", "Write a file to controller filesystem via RWS",
  { path: z.string(), content: z.string() },
  async ({ path, content }) => { try {
    const safePath = validateControllerPath(path);
    const r = await rws("PUT", `/fileservice/${encodeURIComponent(safePath)}`, content, "text/plain");
    return ok({ result: r.status <= 204 ? `Written to ${safePath}` : r.body });
  } catch (e: any) { return err(e); } }
);

// ── Mastership (RWS) ────────────────────────────────────────

server.tool("rws_request_mastership", "Request mastership and KEEP it until rws_release_mastership (RobotWare 6 and 7 only; RobotWare 8 has no mastership). Not needed for the rws_* write tools, which take write access themselves. RobotWare 7 has two domains: rapid and cfg both map to 'edit', motion to 'motion'.",
  { domain: z.enum(["rapid", "cfg", "motion"]).optional() },
  async ({ domain }) => { try {
    await mastershipRequest(domain ?? "rapid");
    return ok({ result: `Mastership (${domain ?? "rapid"}) acquired: release it with rws_release_mastership` });
  } catch (e: any) { return err(e); } }
);

server.tool("rws_release_mastership", "Release mastership taken with rws_request_mastership (RobotWare 6 and 7)",
  { domain: z.enum(["rapid", "cfg", "motion"]).optional() },
  async ({ domain }) => { try {
    const rw = await rwInfo();
    if (rw.major >= 8) throw new Error(`RobotWare ${rw.version} has no mastership.`);
    await mastershipRelease(domain ?? "rapid");
    return ok({ result: `Mastership (${domain ?? "rapid"}) released` });
  } catch (e: any) { return err(e); } }
);

// ═══════════════════════════════════════════════════════════════
// ██  START SERVER                                              ██
// ═══════════════════════════════════════════════════════════════

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("ABB RobotStudio MCP Server v3.0.0 (Safety-First Edition)");
  console.error("  SDK Bridge: RobotStudio instances found in %LOCALAPPDATA%\\ClaudeBridge\\instances (fallback " + BRIDGE_URL + ")");
  console.error("  RWS:        " + getRwsUrl() + " (runtime-switchable via rws_set_controller_url)");
  console.error("  Safety:     RAPID validation + pre-simulation error guard");
  console.error("  Tools:      rs_* (55) + rws_* (32) = 87 total");
  console.error("  RULES:      NEVER run simulation if RAPID errors exist");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
