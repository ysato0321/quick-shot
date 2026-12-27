const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export function endpointUrlError(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "URL が空です";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "URL の形式が不正です";
  }
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (scheme === "https") return null;
  if (scheme === "http") {
    if (isLoopbackHost(parsed.hostname)) return null;
    return "HTTP は localhost、127.0.0.1、::1 だけ使えます。それ以外は HTTPS にしてください";
  }
  return "URL は HTTPS、またはループバックの HTTP だけ使えます";
}

export function isAllowedEndpointUrl(raw: string): boolean {
  return endpointUrlError(raw) === null;
}

export function settingsEndpointError(settings: {
  baseUrl: string;
  mcpServers: Array<{ name: string; transport: string; url: string }>;
}): string | null {
  if (settings.baseUrl.trim()) {
    const error = endpointUrlError(settings.baseUrl);
    if (error) return `Base URL: ${error}`;
  }
  for (const server of settings.mcpServers) {
    if (server.transport !== "http" || !server.url.trim()) continue;
    const error = endpointUrlError(server.url);
    if (error) {
      const name = server.name.trim() || "MCP";
      return `MCP「${name}」: ${error}`;
    }
  }
  return null;
}

function isLoopbackHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  return LOOPBACK_HOSTS.has(host);
}
