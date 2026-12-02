/**
 * ABB RobotStudio MCP Server — SDK Bridge Client
 * v3.0.0 — HTTP client to ClaudeBridge Add-In (port 58080)
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { BRIDGE_URL } from "./config.js";
import { callInstance } from "./instances.js";

// Add-in of the RobotStudio instance chosen for this call; ABB_BRIDGE_URL when no instance file exists.
export function bridgeUrl(): string {
  return callInstance()?.url ?? BRIDGE_URL;
}

// Controller targeted by the current tool call (station with several controllers).
// The add-in reads it from the `controller` query parameter; absent = first controller.
const _controller = new AsyncLocalStorage<string | undefined>();

export function runWithController<T>(name: string | undefined, fn: () => T): T {
  return _controller.run(name, fn);
}

export class BridgeError extends Error {
  statusCode: number;
  context: string;
  constructor(message: string, statusCode: number, context: string) {
    super(message);
    this.name = "BridgeError";
    this.statusCode = statusCode;
    this.context = context;
  }
}

export async function bridge<T = any>(
  path: string,
  method: "GET" | "POST" = "GET",
  body?: object,
  timeoutMs: number = 15000,
  retries: number = 0
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      // 1-second backoff for retries
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const target = _controller.getStore();
      const fullPath = target
        ? path + (path.includes("?") ? "&" : "?") + "controller=" + encodeURIComponent(target)
        : path;
      const res = await fetch(`${bridgeUrl()}${fullPath}`, {
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : null,
        signal: controller.signal,
      });
      const json = (await res.json()) as Record<string, unknown>;
      if (json.error) throw new BridgeError(String(json.error), res.status, path);
      return json as T;
    } catch (e: any) {
      lastError = e;
      if (e instanceof BridgeError) throw e; // don't retry bridge errors
      if (e.name === "AbortError") {
        throw new Error(
          `Request to ClaudeBridge timed out after ${timeoutMs}ms. The RobotStudio UI thread may be busy.`
        );
      }
      if (e.cause?.code === "ECONNREFUSED" || e.message?.includes("ECONNREFUSED")) {
        throw new Error(
          `Cannot connect to ClaudeBridge at ${bridgeUrl()}. Is RobotStudio running with the Add-In loaded?`
        );
      }
      // Only retry on transient fetch errors (not timeout, not connection refused)
      if (attempt >= retries) throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error("Bridge request failed");
}
