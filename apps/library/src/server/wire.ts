/**
 * Types and pure helpers shared by the server and the client bundle. Imports from Node-using modules must
 * stay `import type`, or Node code reaches the browser.
 */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type ServerEvent = { type: "hello"; blocked: boolean } | { type: "manifest"; blocked: boolean };

export function isServerEvent(value: unknown): value is ServerEvent {
  if (!isRecord(value)) return false;
  switch (value["type"]) {
    case "hello":
    case "manifest":
      return typeof value["blocked"] === "boolean";
    default:
      return false;
  }
}
