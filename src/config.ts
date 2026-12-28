/**
 * ABB RobotStudio MCP Server — Configuration
 * v3.0.0 — Mutable RWS URL for runtime switching
 */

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

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function getRwsUrl(): string { return _rwsUrl; }

/**
 * Returns true if the target RWS URL points to a local virtual controller (localhost / loopback).
 */
export function isLocalControllerUrl(url: string = _rwsUrl): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return LOCAL_HOSTS.has(host);
  } catch {
    return false;
  }
}

/**
 * Returns true if the target RWS URL points to a non-local (real physical) controller.
 */
export function isRealControllerTarget(url: string = _rwsUrl): boolean {
  return !isLocalControllerUrl(url);
}

/**
 * Real-controller write/motion commands are blocked by default.
 * Engineer must explicitly set ABB_ALLOW_REAL_ROBOT_CONTROL=true to unlock.
 */
export function isRealRobotControlAllowed(): boolean {
  return process.env.ABB_ALLOW_REAL_ROBOT_CONTROL === "true";
}

/**
 * Safety bypass flags (force=true / skipValidation=true) are disabled by default.
 * Engineer must explicitly set ABB_ALLOW_SAFETY_OVERRIDE=true (virtual controllers only).
 */
export function isSafetyOverrideAllowed(): boolean {
  return process.env.ABB_ALLOW_SAFETY_OVERRIDE === "true";
}

/**
 * Maximum permitted speed override (%) on real physical controllers.
 * Defaults to 25% for safe commissioning; configurable via ABB_MAX_REAL_SPEED_OVERRIDE (1..100).
 */
export function getMaxRealSpeedOverride(): number {
  const raw = process.env.ABB_MAX_REAL_SPEED_OVERRIDE;
  if (!raw) return 25;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 25;
  return Math.max(1, Math.min(100, Math.round(parsed)));
}

export function setRwsUrl(url: string): void {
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

  _rwsUrl = trimmed;
}

// Allow runtime extension via env var
const extraHosts = (process.env.ABB_RWS_ALLOWED_HOSTS || "").split(",").map(h => h.trim()).filter(Boolean);
extraHosts.forEach(h => ALLOWED_HOSTS.add(h));

// ABB factory default credentials for virtual controllers — NOT secrets.
// Override via ABB_RWS_USER / ABB_RWS_PASS env vars for real controllers.
// Documented: https://developercenter.robotstudio.com/api/rwsApi/
export const RWS_USER = process.env.ABB_RWS_USER || "Default User";
export const RWS_PASS = process.env.ABB_RWS_PASS || "robotics";

// Threshold for large-module fallback (RWS file upload instead of inline code)
export const LARGE_MODULE_THRESHOLD = 50_000; // 50 KB
