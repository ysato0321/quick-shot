/// Field-for-field stand-in for `src-tauri/src/settings.rs` `McpServer`.
/// `mcp.rs` reads these fields; keep this struct aligned with that type.
#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct McpToolPermission {
    pub name: String,
    pub description: String,
    pub allowed: bool,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub transport: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: String,
    pub url: String,
    pub tools: Vec<McpToolPermission>,
}
