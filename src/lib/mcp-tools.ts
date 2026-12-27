import { isAllowedEndpointUrl } from "./endpoint-url.ts";
import type { McpServer, McpToolPermission } from "./types.ts";

export function isToolAllowed(
  tools: McpToolPermission[] | undefined,
  toolName: string,
): boolean {
  if (!toolName) return false;
  return (tools ?? []).some((tool) => tool.name === toolName && tool.allowed);
}

export function normalizeToolPermissions(raw: unknown): McpToolPermission[] {
  if (!Array.isArray(raw)) return [];
  const tools: McpToolPermission[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    tools.push({
      name,
      description: typeof record.description === "string" ? record.description : "",
      allowed: record.allowed === true,
    });
  }
  return tools;
}

export function mergeListedTools(
  existing: McpToolPermission[],
  listed: Array<{ name: string; description?: string; allowed?: boolean }>,
): McpToolPermission[] {
  const previous = new Map(existing.map((tool) => [tool.name, tool]));
  const merged: McpToolPermission[] = [];
  const seen = new Set<string>();
  for (const item of listed) {
    const name = item.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const prior = previous.get(name);
    merged.push({
      name,
      description: item.description ?? prior?.description ?? "",
      allowed: prior ? prior.allowed : false,
    });
  }
  for (const tool of existing) {
    const name = tool.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    merged.push({
      name,
      description: tool.description,
      allowed: tool.allowed,
    });
  }
  return merged;
}

export function setToolAllowed(
  tools: McpToolPermission[],
  toolName: string,
  allowed: boolean,
): McpToolPermission[] {
  return tools.map((tool) => (tool.name === toolName ? { ...tool, allowed } : tool));
}

export function canFetchMcpTools(server: Pick<McpServer, "transport" | "command" | "url">): boolean {
  if (server.transport === "http") return isAllowedEndpointUrl(server.url);
  return server.command.trim().length > 0;
}
