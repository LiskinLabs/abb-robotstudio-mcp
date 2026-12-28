/**
 * ABB RobotStudio MCP Server — Safety Guard
 * v3.0.0 — Pre-flight safety checks before simulation or execution
 *
 * RULE: NEVER run simulation or start program if there are RAPID errors.
 */

import { bridge } from "./bridge-client.js";
import { rws, rwsExtract } from "./rws-client.js";
import {
  getRwsUrl,
  isRealControllerTarget,
  isRealRobotControlAllowed,
  isSafetyOverrideAllowed,
  getMaxRealSpeedOverride,
} from "./config.js";

export interface SafetyCheckResult {
  safe: boolean;
  reason?: string;
  details: {
    controllerState?: string;
    operatingMode?: string;
    executionState?: string;
    simulationState?: string;
    errorCount?: number;
    errors?: Array<{
      title: string;
      body: string;
      timestamp: string;
      type: string;
    }>;
  };
}

/**
 * Block mutating or motion commands on real physical controllers unless explicitly unlocked
 * by the engineer via ABB_ALLOW_REAL_ROBOT_CONTROL=true.
 */
export function assertRealControllerWriteAllowed(action: string, url: string = getRwsUrl()): void {
  if (isRealControllerTarget(url) && !isRealRobotControlAllowed()) {
    throw new Error(
      `SafetyGuard blocked "${action}" on real robot controller (${url}). ` +
      `Real-controller writes/motion are disabled by default. ` +
      `An engineer must explicitly set ABB_ALLOW_REAL_ROBOT_CONTROL=true to allow physical controller control.`
    );
  }
}

/**
 * Restrict safety override flags (force=true / skipValidation=true).
 * Strictly forbidden on real controllers; requires ABB_ALLOW_SAFETY_OVERRIDE=true even on virtual controllers.
 */
export function assertSafetyOverrideAllowed(
  flagName: "force" | "skipValidation",
  url: string = "http://localhost:80"
): void {
  if (isRealControllerTarget(url)) {
    throw new Error(
      `SafetyGuard: "${flagName}=true" is strictly forbidden on real robot controllers (${url}).`
    );
  }
  if (!isSafetyOverrideAllowed()) {
    throw new Error(
      `SafetyGuard: "${flagName}=true" is disabled by default. ` +
      `Fix the underlying errors instead, or have an engineer set ABB_ALLOW_SAFETY_OVERRIDE=true for virtual simulation.`
    );
  }
}

/**
 * Enforce speed override safety limits.
 * Real controllers are capped at ABB_MAX_REAL_SPEED_OVERRIDE (default 25%).
 */
export function validateSpeedOverride(speed: number, url: string = getRwsUrl()): number {
  if (!Number.isFinite(speed) || speed < 0 || speed > 100) {
    throw new Error(`Invalid speed override "${speed}" — must be between 0 and 100%.`);
  }
  if (isRealControllerTarget(url)) {
    const maxAllowed = getMaxRealSpeedOverride();
    if (speed > maxAllowed) {
      throw new Error(
        `SafetyGuard blocked speed override ${speed}% on real controller (${url}): ` +
        `exceeds commissioning limit of ${maxAllowed}% (ABB_MAX_REAL_SPEED_OVERRIDE).`
      );
    }
  }
  return speed;
}

/**
 * Check safety before starting RobotStudio simulation.
 * Blocks if RAPID errors exist in the controller event log.
 */
export async function checkSimulationSafety(): Promise<SafetyCheckResult> {
  const details: SafetyCheckResult["details"] = {};

  try {
    // Check controller status
    const status = (await bridge("/controller/status", "GET", undefined, 10000)) as any;
    details.simulationState = status?.simulationState;
    details.controllerState = status?.systemState;

    // Check for RAPID errors
    const errors = (await bridge("/rapid/errors?count=20", "GET", undefined, 15000)) as any;
    if (errors?.errors && Array.isArray(errors.errors)) {
      const errorList = errors.errors.filter(
        (e: any) =>
          e.type === "Error" &&
          !e.title?.includes("Backup step ready") &&
          !e.title?.includes("Motors ON") &&
          !e.title?.includes("Motors OFF") &&
          !e.title?.includes("Automatic mode")
      );
      details.errorCount = errorList.length;
      details.errors = errorList.slice(0, 20);

      if (errorList.length > 0) {
        const titles = errorList.map((e: any) => e.title).join("; ");
        return {
          safe: false,
          reason: `${errorList.length} RAPID error(s) detected: ${titles}`,
          details,
        };
      }
    }

    return { safe: true, reason: "No RAPID errors — safe to start", details };
  } catch (e: any) {
    return {
      safe: false,
      reason: `Safety check unavailable: ${e.message}`,
      details,
    };
  }
}

/**
 * Check safety before starting program on a controller via RWS.
 * Checks controller state, operating mode, execution state, and event log.
 */
export async function checkExecutionSafety(): Promise<SafetyCheckResult> {
  const details: SafetyCheckResult["details"] = {};

  try {
    // Check controller state, operating mode, and execution state
    const [panel, opmode, exec] = await Promise.all([
      rws("/rw/panel/ctrlstate"),
      rws("/rw/panel/opmode"),
      rws("/rw/rapid/execution"),
    ]);
    details.controllerState = rwsExtract(panel.body, "ctrlstate");
    details.operatingMode = rwsExtract(opmode.body, "opmode");
    details.executionState = rwsExtract(exec.body, "ctrlexecstate");

    const unsafeStates = new Set(["emergencystop", "emergencystopreset", "guardstop", "sysfail", "init"]);
    if (details.controllerState && unsafeStates.has(details.controllerState.toLowerCase())) {
      return {
        safe: false,
        reason: `Controller is in unsafe state "${details.controllerState}"`,
        details,
      };
    }

    if (details.executionState === "running") {
      return {
        safe: false,
        reason: "Program is already running on the controller",
        details,
      };
    }

    // Check event log for recent errors
    const elog = await rws("/rw/elog/0?lang=en&count=10");
    const titles = elog.body.match(/class="title"[^>]*>([^<]*)</gi) || [];
    const errorTitles = titles.filter(
      (t) =>
        t.includes("Error") ||
        t.includes("error") ||
        t.includes("Syntax") ||
        t.includes("syntax")
    );
    details.errorCount = errorTitles.length;

    if (errorTitles.length > 0) {
      return {
        safe: false,
        reason: `${errorTitles.length} controller error(s) detected in event log`,
        details,
      };
    }

    return { safe: true, reason: "Controller ready for execution", details };
  } catch (e: any) {
    return {
      safe: false,
      reason: `Execution safety check unavailable: ${e.message}`,
      details,
    };
  }
}

/**
 * Validate and sanitize controller filesystem path to prevent path traversal and $SYSTEM access.
 * Allowed roots: $HOME or $TEMP (with optional clean forward-slash segments).
 */
export function validateControllerPath(path: string): string {
  if (!path || typeof path !== "string") {
    throw new Error("Controller path must be a non-empty string");
  }
  const trimmed = path.trim();
  if (trimmed.includes("..") || trimmed.includes("\\")) {
    throw new Error(`Invalid path "${path}" — directory traversal is strictly forbidden`);
  }
  // Strictly forbid $SYSTEM / /SYSTEM critical controller partitions
  const upper = trimmed.toUpperCase();
  if (upper.startsWith("$SYSTEM") || upper.startsWith("/SYSTEM")) {
    throw new Error(`Access to $SYSTEM root is forbidden for safety: "${path}"`);
  }
  if (!/^\$(?:HOME|TEMP)(?:\/[a-zA-Z0-9_\-\.]+)*$/i.test(trimmed)) {
    throw new Error(
      `Invalid controller path "${path}" — must start with $HOME or $TEMP and contain only safe path segments.`
    );
  }
  return trimmed;
}
