import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChildProviderBridge } from "../types.ts";

/**
 * Only static provider registration data is bridged to a child. Function-valued
 * extension hooks cannot cross a process boundary and are intentionally not
 * copied into the child environment.
 */
const STATIC_PROVIDER_KEYS = [
  "name",
  "baseUrl",
  "apiKey",
  "api",
  "headers",
  "authHeader",
  "models",
] as const;

export function createProviderBridge(provider: string | undefined, source: unknown): ChildProviderBridge | undefined {
  if (!provider?.trim() || !source || typeof source !== "object" || Array.isArray(source)) return undefined;

  const config: Record<string, unknown> = {};
  const sourceRecord = source as Record<string, unknown>;
  for (const key of STATIC_PROVIDER_KEYS) {
    const value = sourceRecord[key];
    if (value !== undefined && typeof value !== "function") config[key] = value;
  }

  try {
    const encoded = JSON.stringify({ provider: provider.trim(), config });
    if (!encoded) return undefined;
    return JSON.parse(encoded) as ChildProviderBridge;
  } catch {
    // A provider extension may contain non-JSON data. Leave the child without
    // a bridge rather than writing secrets or executable code to disk.
    return undefined;
  }
}

export default function registerProviderBridge(pi: ExtensionAPI): void {
  const raw = process.env.PI_SIGMA_PROVIDER_BRIDGE?.trim();
  if (!raw) return;

  let bridge: ChildProviderBridge;
  try {
    bridge = JSON.parse(raw) as ChildProviderBridge;
  } catch (error) {
    throw new Error(`Pi Sigma provider bridge is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (
    !bridge ||
    typeof bridge.provider !== "string" ||
    !bridge.provider.trim() ||
    !bridge.config ||
    typeof bridge.config !== "object" ||
    Array.isArray(bridge.config)
  ) {
    throw new Error("Pi Sigma provider bridge must contain a provider name and static config");
  }

  pi.registerProvider(bridge.provider, bridge.config as any);
}
