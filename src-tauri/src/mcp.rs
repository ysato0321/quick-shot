use crate::endpoint_url::{check_endpoint_url, http_client};
use crate::settings::{McpServer, McpToolPermission};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::time::timeout;

const MCP_TIMEOUT: Duration = Duration::from_secs(30);

/// 改行や本文の終わりが来ない stdio 1 行 / HTTP 本文を、無制限に伸ばさないための最後の安全弁。
/// 既存の添付上限 10MB より十分大きく、通常のスキル結果は切らない想定。
/// 検証済みスキルの実測前の提案値であり、製品の小さな固定上限ではない。
const MCP_LAST_RESORT_BYTES: usize = 256 * 1024 * 1024;

/// JSON 解析は原文よりメモリを使う。保持中バイト数のこの倍数を空きメモリと比較する。
/// 実測前の提案値。
const MCP_HOLD_FACTOR: u64 = 4;

const MCP_TOO_LARGE: &str = "MCP の応答が上限を超えたため、この呼び出しを中止しました";
const MCP_NO_MEMORY: &str = "MCP の応答を保持するメモリが足りないため、この呼び出しを中止しました";

const _: () = assert!(MCP_LAST_RESORT_BYTES > 10 * 1024 * 1024);
const _: () = assert!(MCP_TIMEOUT.as_secs() == 30);

#[derive(Debug, Clone)]
pub struct McpTool {
    pub server_id: String,
    pub server_name: String,
    pub name: String,
    pub openai_name: String,
    pub description: String,
    pub parameters: Value,
}

pub enum McpClient {
    Stdio(Box<StdioClient>),
    Http(HttpClient),
}

pub struct StdioClient {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: i64,
}

pub struct HttpClient {
    url: String,
    bearer_token: Option<String>,
    session_id: Option<String>,
    next_id: i64,
    http: reqwest::Client,
}

impl McpClient {
    pub async fn connect(server: &McpServer) -> Result<Self, String> {
        match server.transport.as_str() {
            "http" => {
                if server.url.trim().is_empty() {
                    return Err(format!("MCP「{}」の URL が空です", server.name));
                }
                check_endpoint_url(&server.url)
                    .map_err(|err| format!("MCP「{}」: {err}", server.name))?;
                let bearer_token = crate::oauth::access_token(&server.id).await?;
                let mut client = Self::Http(HttpClient {
                    url: server.url.trim().to_string(),
                    bearer_token,
                    session_id: None,
                    next_id: 1,
                    http: http_client(MCP_TIMEOUT)?,
                });
                client.initialize().await?;
                Ok(client)
            }
            _ => {
                if server.command.trim().is_empty() {
                    return Err(format!("MCP「{}」のコマンドが空です", server.name));
                }
                let mut cmd = Command::new(server.command.trim());
                cmd.args(server.args.iter().filter(|a| !a.is_empty()))
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .kill_on_drop(true);
                for (k, v) in parse_env(&server.env) {
                    cmd.env(k, v);
                }
                let mut child = cmd
                    .spawn()
                    .map_err(|e| format!("MCP「{}」を起動できません: {e}", server.name))?;
                let stdin = child
                    .stdin
                    .take()
                    .ok_or_else(|| format!("MCP「{}」の stdin を開けません", server.name))?;
                let stdout = child
                    .stdout
                    .take()
                    .ok_or_else(|| format!("MCP「{}」の stdout を開けません", server.name))?;
                let mut client = Self::Stdio(Box::new(StdioClient {
                    child,
                    stdin,
                    stdout: BufReader::new(stdout),
                    next_id: 1,
                }));
                client.initialize().await?;
                Ok(client)
            }
        }
    }

    async fn initialize(&mut self) -> Result<(), String> {
        self.request(
            "initialize",
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "QuickShot", "version": "2.12.0" }
            }),
        )
        .await?;
        self.notify("notifications/initialized", json!({})).await?;
        Ok(())
    }

    pub async fn list_tools(&mut self) -> Result<Vec<Value>, String> {
        let result = self.request("tools/list", json!({})).await?;
        Ok(result
            .get("tools")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default())
    }

    pub async fn call_tool(&mut self, name: &str, arguments: Value) -> Result<String, String> {
        let result = self
            .request(
                "tools/call",
                json!({
                    "name": name,
                    "arguments": arguments
                }),
            )
            .await?;
        Ok(stringify_tool_result(&result))
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        match self {
            Self::Stdio(client) => client.request(method, params).await,
            Self::Http(client) => client.request(method, params).await,
        }
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        match self {
            Self::Stdio(client) => client.notify(method, params).await,
            Self::Http(client) => client.notify(method, params).await,
        }
    }
}

impl Drop for StdioClient {
    fn drop(&mut self) {
        let _ = self.child.start_kill();
    }
}

impl StdioClient {
    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        self.write_line(&msg).await?;
        timeout(MCP_TIMEOUT, self.read_response(id))
            .await
            .map_err(|_| format!("MCP 要求 {method} がタイムアウトしました"))?
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        let msg = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        });
        self.write_line(&msg).await
    }

    async fn write_line(&mut self, value: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(value).map_err(|e| e.to_string())?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("MCP へ書き込めません: {e}"))?;
        self.stdin
            .flush()
            .await
            .map_err(|e| format!("MCP へ書き込めません: {e}"))
    }

    async fn read_response(&mut self, id: i64) -> Result<Value, String> {
        loop {
            ensure_can_start_read(available_memory_bytes())?;
            let line = match read_limited_stdio_line(
                &mut self.stdout,
                MCP_LAST_RESORT_BYTES,
                available_memory_bytes,
            )
            .await?
            {
                None => return Err("MCP プロセスが終了しました".into()),
                Some(line) => line,
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            ensure_hold(
                trimmed.len(),
                MCP_LAST_RESORT_BYTES,
                available_memory_bytes(),
            )?;
            let value: Value = match serde_json::from_str(trimmed) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if value.get("id").and_then(|v| v.as_i64()) == Some(id) {
                if let Some(err) = value.get("error") {
                    return Err(format!("MCP エラー: {err}"));
                }
                return Ok(value.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    }
}

impl HttpClient {
    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let body = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let value = self.post(body).await?;
        if let Some(err) = value.get("error") {
            return Err(format!("MCP エラー: {err}"));
        }
        Ok(value.get("result").cloned().unwrap_or(value))
    }

    async fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        let body = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        });
        let _ = self.post(body).await?;
        Ok(())
    }

    async fn post(&mut self, body: Value) -> Result<Value, String> {
        let mut req = self
            .http
            .post(&self.url)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .json(&body);
        if let Some(token) = &self.bearer_token {
            req = req.bearer_auth(token);
        }
        if let Some(session) = &self.session_id {
            req = req.header("Mcp-Session-Id", session);
        }
        let response = req
            .send()
            .await
            .map_err(|e| format!("MCP HTTP に接続できません: {e}"))?;
        check_endpoint_url(response.url().as_str())?;
        if let Some(session) = response.headers().get("mcp-session-id") {
            if let Ok(value) = session.to_str() {
                self.session_id = Some(value.to_string());
            }
        }
        let status = response.status();
        let text =
            read_limited_http_body(response, MCP_LAST_RESORT_BYTES, available_memory_bytes).await?;
        if !status.is_success() {
            return Err(format!("MCP HTTP {status}: {text}"));
        }
        ensure_hold(text.len(), MCP_LAST_RESORT_BYTES, available_memory_bytes())?;
        parse_http_body(&text)
    }
}

fn ensure_can_start_read(available: Option<u64>) -> Result<(), String> {
    if let Some(avail) = available {
        if avail < MCP_HOLD_FACTOR {
            return Err(MCP_NO_MEMORY.into());
        }
    }
    Ok(())
}

fn ensure_hold(held: usize, cap: usize, available: Option<u64>) -> Result<(), String> {
    if held > cap {
        return Err(MCP_TOO_LARGE.into());
    }
    if let Some(avail) = available {
        let need = (held as u64).saturating_mul(MCP_HOLD_FACTOR);
        if need > avail {
            return Err(MCP_NO_MEMORY.into());
        }
    }
    Ok(())
}

fn available_memory_bytes() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        linux_available_memory_bytes()
    }
    #[cfg(target_os = "macos")]
    {
        macos_available_memory_bytes()
    }
    #[cfg(target_os = "windows")]
    {
        windows_available_memory_bytes()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

#[cfg(target_os = "linux")]
fn linux_available_memory_bytes() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    for line in text.lines() {
        let Some(rest) = line.strip_prefix("MemAvailable:") else {
            continue;
        };
        let kb = rest
            .trim()
            .trim_end_matches("kB")
            .trim()
            .parse::<u64>()
            .ok()?;
        return Some(kb.saturating_mul(1024));
    }
    None
}

#[cfg(target_os = "macos")]
fn macos_available_memory_bytes() -> Option<u64> {
    unsafe {
        let mut stats: libc::vm_statistics64 = std::mem::zeroed();
        let mut count = libc::HOST_VM_INFO64_COUNT;
        let status = libc::host_statistics64(
            mach2::mach_init::mach_host_self(),
            libc::HOST_VM_INFO64,
            &mut stats as *mut libc::vm_statistics64 as *mut libc::integer_t,
            &mut count,
        );
        if status != libc::KERN_SUCCESS {
            return None;
        }
        let page = libc::sysconf(libc::_SC_PAGESIZE);
        if page <= 0 {
            return None;
        }
        let pages = (stats.free_count as u64).saturating_add(stats.inactive_count as u64);
        Some(pages.saturating_mul(page as u64))
    }
}

#[cfg(target_os = "windows")]
fn windows_available_memory_bytes() -> Option<u64> {
    #[repr(C)]
    struct MemoryStatusEx {
        dw_length: u32,
        dw_memory_load: u32,
        ull_total_phys: u64,
        ull_avail_phys: u64,
        ull_total_page_file: u64,
        ull_avail_page_file: u64,
        ull_total_virtual: u64,
        ull_avail_virtual: u64,
        ull_avail_extended_virtual: u64,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
    }

    let mut status = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        dw_memory_load: 0,
        ull_total_phys: 0,
        ull_avail_phys: 0,
        ull_total_page_file: 0,
        ull_avail_page_file: 0,
        ull_total_virtual: 0,
        ull_avail_virtual: 0,
        ull_avail_extended_virtual: 0,
    };
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok == 0 {
        None
    } else {
        Some(status.ull_avail_phys)
    }
}

async fn drain_stdio_line<R>(reader: &mut R) -> Result<(), String>
where
    R: AsyncBufRead + Unpin,
{
    loop {
        let buf = reader
            .fill_buf()
            .await
            .map_err(|e| format!("MCP から読めません: {e}"))?;
        if buf.is_empty() {
            return Ok(());
        }
        if let Some(pos) = buf.iter().position(|byte| *byte == b'\n') {
            reader.consume(pos + 1);
            return Ok(());
        }
        let n = buf.len();
        reader.consume(n);
    }
}

/// 1 行を上限と空きメモリの範囲で読む。超えたら途中結果は返さず、行の残りは捨てて同期を保つ。
async fn read_limited_stdio_line<R, F>(
    reader: &mut R,
    cap: usize,
    mut available: F,
) -> Result<Option<String>, String>
where
    R: AsyncBufRead + Unpin,
    F: FnMut() -> Option<u64>,
{
    let mut buf = Vec::new();
    loop {
        ensure_can_start_read(available())?;
        let chunk = reader
            .fill_buf()
            .await
            .map_err(|e| format!("MCP から読めません: {e}"))?;
        if chunk.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = chunk.iter().position(|byte| *byte == b'\n') {
            let next_len = buf.len().saturating_add(pos + 1);
            if next_len > cap {
                reader.consume(pos + 1);
                return Err(MCP_TOO_LARGE.into());
            }
            if let Err(err) = ensure_hold(next_len, cap, available()) {
                reader.consume(pos + 1);
                return Err(err);
            }
            buf.extend_from_slice(&chunk[..=pos]);
            reader.consume(pos + 1);
            break;
        }
        let n = chunk.len();
        let next_len = buf.len().saturating_add(n);
        if next_len > cap {
            reader.consume(n);
            drain_stdio_line(reader).await?;
            return Err(MCP_TOO_LARGE.into());
        }
        if let Err(err) = ensure_hold(next_len, cap, available()) {
            reader.consume(n);
            drain_stdio_line(reader).await?;
            return Err(err);
        }
        buf.extend_from_slice(chunk);
        reader.consume(n);
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|_| "MCP から読めません: 応答が UTF-8 ではありません".into())
}

async fn read_limited_http_body<F>(
    mut response: reqwest::Response,
    cap: usize,
    mut available: F,
) -> Result<String, String>
where
    F: FnMut() -> Option<u64>,
{
    ensure_can_start_read(available())?;
    if let Some(len) = response.content_length() {
        if len > cap as u64 {
            return Err(MCP_TOO_LARGE.into());
        }
        ensure_hold(len as usize, cap, available())?;
    }
    let mut body = Vec::new();
    loop {
        let chunk = response
            .chunk()
            .await
            .map_err(|e| format!("MCP HTTP の応答を読めません: {e}"))?;
        let Some(chunk) = chunk else {
            break;
        };
        let next_len = body.len().saturating_add(chunk.len());
        ensure_hold(next_len, cap, available())?;
        body.extend_from_slice(&chunk);
    }
    String::from_utf8(body)
        .map_err(|_| "MCP HTTP の応答を読めません: 応答が UTF-8 ではありません".into())
}

/// テスト用。HTTP と同じ保持判定で、終わりの無い本文を途中成功にしない。
#[cfg(test)]
fn append_limited_bytes(
    body: &mut Vec<u8>,
    chunk: &[u8],
    cap: usize,
    available: Option<u64>,
) -> Result<(), String> {
    let next_len = body.len().saturating_add(chunk.len());
    ensure_hold(next_len, cap, available)?;
    body.extend_from_slice(chunk);
    Ok(())
}

fn parse_http_body(text: &str) -> Result<Value, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(Value::Null);
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        return Ok(value);
    }
    for line in trimmed.lines() {
        let line = line.trim();
        if let Some(data) = line.strip_prefix("data:") {
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if let Ok(value) = serde_json::from_str::<Value>(data) {
                return Ok(value);
            }
        }
    }
    Err(format!("MCP HTTP の応答を解釈できません: {trimmed}"))
}

fn stringify_tool_result(result: &Value) -> String {
    if let Some(content) = result.get("content").and_then(|v| v.as_array()) {
        let parts: Vec<String> = content
            .iter()
            .map(|item| {
                if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                    text.to_string()
                } else {
                    item.to_string()
                }
            })
            .collect();
        if !parts.is_empty() {
            return parts.join("\n");
        }
    }
    result.to_string()
}

fn parse_env(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    map
}

const OPENAI_TOOL_NAME_MAX_LEN: usize = 64;

pub fn openai_tool_name(server_id: &str, tool_name: &str) -> String {
    let safe_server: String = server_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    let safe_tool: String = tool_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let mut name = format!("{safe_server}__{safe_tool}");
    truncate_openai_name(&mut name, OPENAI_TOOL_NAME_MAX_LEN);
    name
}

/// Assign an OpenAI function name that no earlier tool in this shot already uses.
///
/// `openai_tool_name` can map two distinct MCP tools onto one sanitized string.
/// Registration keeps the preferred name when it is free, and otherwise appends
/// `_2`, `_3`, ... so the later tool still gets a name the model can call.
pub fn allocate_openai_tool_name(
    server_id: &str,
    tool_name: &str,
    used: &mut HashSet<String>,
) -> String {
    let preferred = openai_tool_name(server_id, tool_name);
    let mut candidate = preferred.clone();
    let mut suffix_n = 2u32;
    while used.contains(&candidate) {
        candidate = openai_name_with_suffix(&preferred, suffix_n);
        suffix_n += 1;
    }
    used.insert(candidate.clone());
    candidate
}

fn truncate_openai_name(name: &mut String, max_len: usize) {
    if name.len() > max_len {
        name.truncate(max_len);
    }
}

fn openai_name_with_suffix(preferred: &str, n: u32) -> String {
    let suffix = format!("_{n}");
    if suffix.len() >= OPENAI_TOOL_NAME_MAX_LEN {
        let mut trimmed = suffix;
        truncate_openai_name(&mut trimmed, OPENAI_TOOL_NAME_MAX_LEN);
        return trimmed;
    }
    let keep = OPENAI_TOOL_NAME_MAX_LEN - suffix.len();
    let mut candidate: String = preferred.chars().take(keep).collect();
    candidate.push_str(&suffix);
    candidate
}

pub fn tools_to_openai(tools: &[McpTool]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "type": "function",
                "function": {
                    "name": tool.openai_name,
                    "description": openai_tool_description(tool),
                    "parameters": tool.parameters
                }
            })
        })
        .collect()
}

fn openai_tool_description(tool: &McpTool) -> String {
    let detail = tool.description.trim();
    if detail.is_empty() {
        format!("[{} / {}]", tool.server_name, tool.name)
    } else {
        format!("[{} / {}] {}", tool.server_name, tool.name, detail)
    }
}

/// A tool is callable only when the saved list marks that exact name allowed.
/// Missing, unknown, or newly discovered names are denied.
pub fn tool_is_allowed(server: &McpServer, tool_name: &str) -> bool {
    if tool_name.is_empty() {
        return false;
    }
    server
        .tools
        .iter()
        .any(|tool| tool.name == tool_name && tool.allowed)
}

pub fn listed_tool_summaries(listed: &[Value]) -> Vec<(String, String)> {
    let mut tools = Vec::new();
    let mut seen = HashSet::new();
    for item in listed {
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        let description = item
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        tools.push((name, description));
    }
    tools
}

/// Keep prior allow/deny choices, add newly listed tools as denied, and retain
/// saved tools that disappeared so a later reappearance keeps the old choice.
pub fn merge_tool_permissions(
    existing: &[McpToolPermission],
    listed: &[(String, String)],
) -> Vec<McpToolPermission> {
    let previous: HashMap<&str, &McpToolPermission> = existing
        .iter()
        .map(|tool| (tool.name.as_str(), tool))
        .collect();
    let mut merged = Vec::new();
    let mut seen = HashSet::new();
    for (name, description) in listed {
        let name = name.trim();
        if name.is_empty() || !seen.insert(name.to_string()) {
            continue;
        }
        let allowed = previous.get(name).map(|tool| tool.allowed).unwrap_or(false);
        merged.push(McpToolPermission {
            name: name.to_string(),
            description: description.clone(),
            allowed,
        });
    }
    for tool in existing {
        let name = tool.name.trim();
        if name.is_empty() || !seen.insert(name.to_string()) {
            continue;
        }
        merged.push(McpToolPermission {
            name: name.to_string(),
            description: tool.description.clone(),
            allowed: tool.allowed,
        });
    }
    merged
}

pub async fn fetch_server_tools(server: &McpServer) -> Result<Vec<(String, String)>, String> {
    let mut client = McpClient::connect(server).await?;
    let listed = client.list_tools().await?;
    Ok(listed_tool_summaries(&listed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::McpToolPermission;
    use serde_json::json;

    fn allocate_pair(
        first_server: &str,
        first_tool: &str,
        second_server: &str,
        second_tool: &str,
    ) -> (String, String) {
        let mut used = HashSet::new();
        let first = allocate_openai_tool_name(first_server, first_tool, &mut used);
        let second = allocate_openai_tool_name(second_server, second_tool, &mut used);
        (first, second)
    }

    #[test]
    fn punctuation_twins_on_one_server_get_distinct_names() {
        let (dotted, underscored) = allocate_pair("abc123", "read.file", "abc123", "read_file");
        assert_ne!(dotted, underscored);
        assert_eq!(dotted, "abc123__read_file");
        assert_eq!(underscored, "abc123__read_file_2");
    }

    #[test]
    fn uuid_servers_that_share_a_short_prefix_keep_distinct_names() {
        let (first, second) = allocate_pair(
            "550e8400-e29b-41d4-a716-446655440000",
            "read_file",
            "550e8400-e29b-9999-9999-999999999999",
            "read_file",
        );
        assert_ne!(first, second);
        assert!(first.contains("550e8400_e29b_41d4"));
        assert!(second.contains("550e8400_e29b_9999"));
    }

    #[test]
    fn truncated_long_names_stay_unique_and_within_openai_limit() {
        let (first, second) = allocate_pair(
            "serverid1234",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "serverid1234",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab",
        );
        assert_ne!(first, second);
        assert!(first.len() <= OPENAI_TOOL_NAME_MAX_LEN);
        assert!(second.len() <= OPENAI_TOOL_NAME_MAX_LEN);
    }

    #[test]
    fn later_tool_skips_a_preferred_name_that_looks_like_a_suffix() {
        let mut used = HashSet::new();
        let first = allocate_openai_tool_name("abc123", "read.file", &mut used);
        let second = allocate_openai_tool_name("abc123", "read_file", &mut used);
        let third = allocate_openai_tool_name("abc123", "read_file_2", &mut used);
        assert_eq!(first, "abc123__read_file");
        assert_eq!(second, "abc123__read_file_2");
        assert_eq!(third, "abc123__read_file_2_2");
        assert_eq!(used.len(), 3);
    }

    #[test]
    fn openai_payload_keeps_the_allocated_name_and_original_tool_name() {
        let mut used = HashSet::new();
        let tools = vec![
            McpTool {
                server_id: "abc123".into(),
                server_name: "files".into(),
                name: "read.file".into(),
                openai_name: allocate_openai_tool_name("abc123", "read.file", &mut used),
                description: "Read a path".into(),
                parameters: json!({"type": "object", "properties": {}}),
            },
            McpTool {
                server_id: "abc123".into(),
                server_name: "files".into(),
                name: "read_file".into(),
                openai_name: allocate_openai_tool_name("abc123", "read_file", &mut used),
                description: "Read a file".into(),
                parameters: json!({"type": "object", "properties": {}}),
            },
        ];
        let encoded = tools_to_openai(&tools);
        assert_eq!(
            encoded[0]
                .pointer("/function/name")
                .and_then(|v| v.as_str()),
            Some("abc123__read_file")
        );
        assert_eq!(
            encoded[1]
                .pointer("/function/name")
                .and_then(|v| v.as_str()),
            Some("abc123__read_file_2")
        );
        assert_eq!(
            encoded[0]
                .pointer("/function/description")
                .and_then(|v| v.as_str()),
            Some("[files / read.file] Read a path")
        );
        assert_eq!(
            encoded[1]
                .pointer("/function/description")
                .and_then(|v| v.as_str()),
            Some("[files / read_file] Read a file")
        );
    }

    fn sample_server(tools: Vec<McpToolPermission>) -> McpServer {
        McpServer {
            id: "s1".into(),
            name: "files".into(),
            enabled: true,
            transport: "stdio".into(),
            command: "mcp-files".into(),
            args: Vec::new(),
            env: String::new(),
            url: String::new(),
            tools,
        }
    }

    #[test]
    fn newly_listed_tools_default_to_denied_and_keep_prior_choices() {
        let existing = vec![
            McpToolPermission {
                name: "read_file".into(),
                description: "old".into(),
                allowed: true,
            },
            McpToolPermission {
                name: "gone".into(),
                description: "kept".into(),
                allowed: true,
            },
        ];
        let listed = vec![
            ("read_file".into(), "Read a file".into()),
            ("write_file".into(), "Write a file".into()),
        ];
        let merged = merge_tool_permissions(&existing, &listed);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0].name, "read_file");
        assert!(merged[0].allowed);
        assert_eq!(merged[0].description, "Read a file");
        assert_eq!(merged[1].name, "write_file");
        assert!(!merged[1].allowed);
        assert_eq!(merged[2].name, "gone");
        assert!(merged[2].allowed);
    }

    #[test]
    fn unknown_or_unlisted_tools_are_not_allowed() {
        let server = sample_server(vec![McpToolPermission {
            name: "read_file".into(),
            description: String::new(),
            allowed: true,
        }]);
        assert!(tool_is_allowed(&server, "read_file"));
        assert!(!tool_is_allowed(&server, "write_file"));
        assert!(!tool_is_allowed(&server, ""));
        assert!(!tool_is_allowed(&sample_server(Vec::new()), "read_file"));
        let denied = sample_server(vec![McpToolPermission {
            name: "read_file".into(),
            description: String::new(),
            allowed: false,
        }]);
        assert!(!tool_is_allowed(&denied, "read_file"));
    }

    #[test]
    fn listed_summaries_skip_empty_and_duplicate_names() {
        let listed = vec![
            json!({"name": "read_file", "description": "Read"}),
            json!({"name": "", "description": "skip"}),
            json!({"name": "read_file", "description": "dup"}),
            json!({"description": "no name"}),
            json!({"name": "write_file"}),
        ];
        assert_eq!(
            listed_tool_summaries(&listed),
            vec![
                ("read_file".into(), "Read".into()),
                ("write_file".into(), String::new()),
            ]
        );
    }

    #[test]
    fn hold_check_fails_closed_without_returning_success() {
        assert!(ensure_hold(100, 1024, None).is_ok());
        assert_eq!(ensure_hold(2000, 1024, None).unwrap_err(), MCP_TOO_LARGE);
        assert_eq!(ensure_hold(10, 1024, Some(8)).unwrap_err(), MCP_NO_MEMORY);
        assert!(ensure_can_start_read(None).is_ok());
        assert_eq!(ensure_can_start_read(Some(0)).unwrap_err(), MCP_NO_MEMORY);
    }

    #[test]
    fn http_chunks_are_rejected_instead_of_kept_partially() {
        let mut body = Vec::new();
        append_limited_bytes(&mut body, b"hello", 8, Some(u64::MAX)).unwrap();
        let err = append_limited_bytes(&mut body, b"world!", 8, Some(u64::MAX)).unwrap_err();
        assert_eq!(err, MCP_TOO_LARGE);
        assert_eq!(body, b"hello");
    }

    #[test]
    fn stringify_keeps_the_full_tool_text() {
        let result = json!({"content":[{"type":"text","text":"full skill output"}]});
        assert_eq!(stringify_tool_result(&result), "full skill output");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_reports_available_memory() {
        let avail = available_memory_bytes().expect("MemAvailable");
        assert!(avail > 0);
    }

    #[tokio::test]
    async fn stdio_line_within_limit_is_returned_in_full() {
        let data = b"{\"id\":1,\"result\":{\"text\":\"full skill output\"}}\nnext\n";
        let mut reader = BufReader::new(&data[..]);
        let line = read_limited_stdio_line(&mut reader, 1024, || Some(u64::MAX))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            line,
            "{\"id\":1,\"result\":{\"text\":\"full skill output\"}}\n"
        );
    }

    #[tokio::test]
    async fn oversized_stdio_line_fails_and_does_not_yield_partial_success() {
        let mut payload = vec![b'a'; 64];
        payload.push(b'\n');
        payload.extend_from_slice(b"{\"id\":2}\n");
        let mut reader = BufReader::new(payload.as_slice());
        let err = read_limited_stdio_line(&mut reader, 16, || Some(u64::MAX))
            .await
            .unwrap_err();
        assert_eq!(err, MCP_TOO_LARGE);
        let next = read_limited_stdio_line(&mut reader, 1024, || Some(u64::MAX))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(next, "{\"id\":2}\n");
    }

    #[tokio::test]
    async fn unterminated_stdio_line_over_cap_fails() {
        let data = vec![b'x'; 32];
        let mut reader = BufReader::new(data.as_slice());
        let err = read_limited_stdio_line(&mut reader, 16, || Some(u64::MAX))
            .await
            .unwrap_err();
        assert_eq!(err, MCP_TOO_LARGE);
    }

    #[tokio::test]
    async fn stdio_line_fails_when_available_memory_cannot_hold_it() {
        let data = b"abcdefghij\n";
        let mut reader = BufReader::new(&data[..]);
        let err = read_limited_stdio_line(&mut reader, 1024, || Some(8))
            .await
            .unwrap_err();
        assert_eq!(err, MCP_NO_MEMORY);
    }
}
