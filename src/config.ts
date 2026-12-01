/**
 * ABB RobotStudio MCP Server — Configuration
 * v3.0.0 — Mutable RWS URL for runtime switching
 */

import { AsyncLocalStorage } from "node:async_hooks";

// SDK Bridge — immutable (ClaudeBridge Add-In inside RobotStudio)
export const BRIDGE_URL =
  process.env.ABB_BRIDGE_URL || "http://localhost:58080";

// RWS — mutable via setRwsUrl() for virtual ↔ real controller switching
let _rwsUrl = process.env.ABB_RWS_URL || "http://localhost:80";

// Allowed RWS hosts — prevents SSRF to arbitrary internal/external hosts
const ALLOWED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "192.168.125.1",   // Real ABB controller (known IP in .mcp.json)
]);

// Per-call override: a tool given `controller` runs with that controller's URL.
const _urlOverride = new AsyncLocalStorage<string>();

export function getRwsUrl(): string { return _urlOverride.getStore() ?? _rwsUrl; }

export function runWithRwsUrl<T>(url: string, fn: () => T): T {
  return _urlOverride.run(url, fn);
}

// Controller name -> RWS URL (several controllers, one per robot).
// Initial map from ABB_RWS_CONTROLLERS, a JSON object {"IRB460_110_240_1":"https://127.0.0.1:80"}.
const _controllerUrls = new Map<string, string>();

export function setControllerUrl(name: string, url: string): string {
  const u = validateRwsUrl(url);
  _controllerUrls.set(name.trim().toLowerCase(), u);
  return u;
}

export function getControllerUrl(name: string): string {
  const u = _controllerUrls.get(name.trim().toLowerCase());
  if (!u) {
    const known = [..._controllerUrls.keys()];
    throw new Error(`No RWS URL registered for controller "${name}". ` +
      (known.length ? `Known: ${known.join(", ")}. ` : "") +
      `Register it with rws_set_controller_url (name + url) or ABB_RWS_CONTROLLERS.`);
  }
  return u;
}

export function listControllerUrls(): Record<string, string> {
  return Object.fromEntries(_controllerUrls);
}

export function setRwsUrl(url: string): void {
  _rwsUrl = validateRwsUrl(url);
}

function validateRwsUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");

  let host: string;
  try {
    host = new URL(trimmed).hostname;
  } catch {
    throw new Error(`Invalid ABB_RWS_URL: "${url}" — not a valid URL`);
  }

  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
    throw new Error(`Invalid ABB_RWS_URL: "${url}" — must use http:// or https://`);
  }

  if (!ALLOWED_HOSTS.has(host)) {
    throw new Error(
      `RWS URL host "${host}" is not in the allowlist. ` +
      `Allowed hosts: ${[...ALLOWED_HOSTS].join(", ")}. ` +
      `Add new hosts via ABB_RWS_ALLOWED_HOSTS env var (comma-separated).`
    );
  }

  return trimmed;
}

// Allow runtime extension via env var
const extraHosts = (process.env.ABB_RWS_ALLOWED_HOSTS || "").split(",").map(h => h.trim()).filter(Boolean);
extraHosts.forEach(h => ALLOWED_HOSTS.add(h));

if (process.env.ABB_RWS_CONTROLLERS) {
  try {
    for (const [name, url] of Object.entries(JSON.parse(process.env.ABB_RWS_CONTROLLERS) as Record<string, string>))
      setControllerUrl(name, url);
  } catch (e: any) {
    console.error("ABB_RWS_CONTROLLERS ignored: " + e.message);
  }
}

// ABB factory default credentials for virtual controllers — NOT secrets.
// Override via ABB_RWS_USER / ABB_RWS_PASS env vars for real controllers.
// Documented: https://developercenter.robotstudio.com/api/rwsApi/
export const RWS_USER = process.env.ABB_RWS_USER || "Default User";
export const RWS_PASS = process.env.ABB_RWS_PASS || "robotics";

// Threshold for large-module fallback (RWS file upload instead of inline code)
export const LARGE_MODULE_THRESHOLD = 50_000; // 50 KB
