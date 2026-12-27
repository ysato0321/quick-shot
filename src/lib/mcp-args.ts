/** Display saved stdio args as the space-separated text the settings field uses. */
export function formatMcpArgs(args: string[]): string {
  return args.join(" ");
}

/**
 * Split the settings field on whitespace.
 * Call this on the raw field text. Do not feed the result back through
 * `formatMcpArgs` on every keystroke, or a typed space disappears.
 */
export function parseMcpArgs(raw: string): string[] {
  return raw.split(/\s+/).filter(Boolean);
}
