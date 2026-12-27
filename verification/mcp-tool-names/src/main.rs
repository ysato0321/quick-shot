//! Bounded uniqueness check for MCP tool names used by `run_shot`.
//!
//! Compiles the real `src-tauri/src/mcp.rs` and calls `allocate_openai_tool_name`
//! and `tools_to_openai`. Dispatch is the same first-match lookup as `run_shot`.

mod settings;

// oauth.rs is tested in the application crate. The dispatch harness needs only
// the access-token lookup used by mcp.rs, without the OAuth network flow.
#[allow(dead_code)]
mod oauth {
    pub async fn access_token(_server_id: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
}

#[allow(dead_code)]
#[path = "../../../src-tauri/src/endpoint_url.rs"]
mod endpoint_url;

#[allow(dead_code)]
#[path = "../../../src-tauri/src/mcp.rs"]
mod mcp;

use mcp::{allocate_openai_tool_name, tools_to_openai, McpTool};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

const TOOL_ALPHABET: &[char] = &['a', '.', '_', '-'];
const TOOL_MAX_LEN: usize = 5;
const SERVER_ALPHABET: &[char] = &['a', '-', '_'];
const SERVER_MAX_LEN: usize = 4;
const RANDOM_CASES: u32 = 20_000;
const RANDOM_SEED: u64 = 1;

#[derive(Clone, Debug)]
struct ToolId {
    server_id: String,
    tool_name: String,
}

#[derive(Debug)]
struct Collision {
    openai_name: String,
    first: ToolId,
    second: ToolId,
    dispatched: ToolId,
}

fn main() -> ExitCode {
    if let Err(err) = check_coverage_anchors() {
        eprintln!("MODELING ERROR: {err}");
        return ExitCode::from(2);
    }

    let mut collisions = Vec::new();
    collisions.extend(exhaustive_same_server_tools());
    collisions.extend(exhaustive_server_ids());
    collisions.extend(catalog_cases());
    collisions.extend(seeded_random_cases());

    collisions.sort_by(|a, b| {
        collision_rank(a)
            .cmp(&collision_rank(b))
            .then(a.openai_name.cmp(&b.openai_name))
            .then(a.first.server_id.cmp(&b.first.server_id))
            .then(a.first.tool_name.cmp(&b.first.tool_name))
            .then(a.second.tool_name.cmp(&b.second.tool_name))
    });
    collisions.dedup_by(|a, b| {
        a.openai_name == b.openai_name
            && a.first.server_id == b.first.server_id
            && a.first.tool_name == b.first.tool_name
            && a.second.server_id == b.second.server_id
            && a.second.tool_name == b.second.tool_name
    });

    if collisions.is_empty() {
        println!("PASS: every generated pair of distinct MCP tools kept a unique openai_name.");
        println!(
            "Bounds: tool names length 1..={TOOL_MAX_LEN} over {TOOL_ALPHABET:?}; server ids length 1..={SERVER_MAX_LEN} over {SERVER_ALPHABET:?}; catalog UUID/truncation/punctuation cases; {RANDOM_CASES} seeded random tools (seed {RANDOM_SEED})."
        );
        return ExitCode::SUCCESS;
    }

    println!("FAIL: distinct MCP tools share an openai_name, so run_shot can call the wrong tool.");
    println!(
        "Bounds: tool names length 1..={TOOL_MAX_LEN} over {TOOL_ALPHABET:?}; server ids length 1..={SERVER_MAX_LEN} over {SERVER_ALPHABET:?}; catalog UUID/truncation/punctuation cases; {RANDOM_CASES} seeded random tools (seed {RANDOM_SEED})."
    );
    println!("Collisions found: {}", collisions.len());
    if let Some(lead) = catalog_cases().into_iter().find(|collision| {
        collision.first.tool_name == "read.file" && collision.second.tool_name == "read_file"
    }) {
        println!("Lead counterexample (same server, punctuation rewritten to `_`):");
        print_collision(0, &lead);
        println!();
    }
    for (index, collision) in collisions.iter().take(8).enumerate() {
        print_collision(index + 1, collision);
    }
    if collisions.len() > 8 {
        println!("... {} more collisions omitted", collisions.len() - 8);
    }
    ExitCode::from(1)
}

fn check_coverage_anchors() -> Result<(), String> {
    let root = repo_root()?;
    let shot = fs::read_to_string(root.join("src-tauri/src/shot.rs"))
        .map_err(|e| format!("cannot read src-tauri/src/shot.rs: {e}"))?;
    let mcp = fs::read_to_string(root.join("src-tauri/src/mcp.rs"))
        .map_err(|e| format!("cannot read src-tauri/src/mcp.rs: {e}"))?;
    let settings = fs::read_to_string(root.join("src-tauri/src/settings.rs"))
        .map_err(|e| format!("cannot read src-tauri/src/settings.rs: {e}"))?;

    require(
        &mcp,
        "pub fn openai_tool_name(server_id: &str, tool_name: &str) -> String",
        "mcp.rs openai_tool_name signature",
    )?;
    require(
        &mcp,
        "pub fn allocate_openai_tool_name(",
        "mcp.rs allocate_openai_tool_name signature",
    )?;
    require(
        &mcp,
        "pub fn tools_to_openai(tools: &[McpTool]) -> Vec<Value>",
        "mcp.rs tools_to_openai signature",
    )?;
    require(
        &shot,
        "openai_name: allocate_openai_tool_name(",
        "run_shot stores allocate_openai_tool_name(...)",
    )?;
    require(
        &shot,
        "&mut used_openai_names",
        "run_shot allocates names against used_openai_names",
    )?;
    require(
        &shot,
        "tools.iter().find(|t| t.openai_name == fn_name)",
        "run_shot dispatches with tools.iter().find on openai_name",
    )?;
    require(
        &shot,
        "client.call_tool(&tool.name, args).await",
        "run_shot calls the matched tool's original name",
    )?;
    require(&settings, "pub struct McpServer {", "settings.rs McpServer")?;
    for field in [
        "pub id: String",
        "pub name: String",
        "pub enabled: bool",
        "pub transport: String",
        "pub command: String",
        "pub args: Vec<String>",
        "pub env: String",
        "pub url: String",
        "pub tools: Vec<McpToolPermission>",
    ] {
        require(
            &settings,
            field,
            &format!("settings.rs McpServer field {field}"),
        )?;
    }
    Ok(())
}

fn require(haystack: &str, needle: &str, label: &str) -> Result<(), String> {
    if haystack.contains(needle) {
        Ok(())
    } else {
        Err(format!(
            "covered code no longer contains `{needle}` ({label}). Update the verification to match the new code before treating a pass or fail as a product result."
        ))
    }
}

fn repo_root() -> Result<PathBuf, String> {
    let mut dir = env::current_dir().map_err(|e| e.to_string())?;
    loop {
        if dir.join("src-tauri/src/mcp.rs").is_file() {
            return Ok(dir);
        }
        if !dir.pop() {
            return Err("could not find repo root containing src-tauri/src/mcp.rs".into());
        }
    }
}

fn exhaustive_same_server_tools() -> Vec<Collision> {
    let server_id = "srvverify001";
    let names = all_strings(TOOL_ALPHABET, TOOL_MAX_LEN);
    collisions_in_list(
        names
            .into_iter()
            .filter(|name| !name.is_empty())
            .map(|tool_name| ToolId {
                server_id: server_id.to_string(),
                tool_name,
            })
            .collect(),
    )
}

fn exhaustive_server_ids() -> Vec<Collision> {
    let ids = all_strings(SERVER_ALPHABET, SERVER_MAX_LEN);
    collisions_in_list(
        ids.into_iter()
            .filter(|id| !id.is_empty())
            .map(|server_id| ToolId {
                server_id,
                tool_name: "echo".to_string(),
            })
            .collect(),
    )
}

fn catalog_cases() -> Vec<Collision> {
    let cases = vec![
        tool("abc123", "read.file"),
        tool("abc123", "read_file"),
        tool("abc123", "read/file"),
        tool("srv-aaaaaaa", "echo"),
        tool("srv_aaaaaaa", "echo"),
        tool("550e8400-e29b-41d4-a716-446655440000", "read_file"),
        tool("550e8400-e29b-9999-9999-999999999999", "read_file"),
        tool(
            "serverid1234",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ),
        tool(
            "serverid1234",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab",
        ),
        tool("abc123", "read_file"),
        tool("abc123", "café"),
        tool("abc123", "caf_"),
    ];
    collisions_in_list(cases)
}

fn seeded_random_cases() -> Vec<Collision> {
    let mut rng = RANDOM_SEED;
    let alphabet: Vec<char> =
        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-/ éあ"
            .chars()
            .collect();
    let mut tools = Vec::new();
    for _ in 0..RANDOM_CASES {
        let server_len = 1 + (next_u64(&mut rng) as usize % 36);
        let tool_len = 1 + (next_u64(&mut rng) as usize % 70);
        tools.push(ToolId {
            server_id: random_string(&mut rng, &alphabet, server_len),
            tool_name: random_string(&mut rng, &alphabet, tool_len),
        });
    }
    collisions_in_list(tools)
}

fn collisions_in_list(tools: Vec<ToolId>) -> Vec<Collision> {
    let mut used_openai_names = HashSet::new();
    let built: Vec<McpTool> = tools
        .iter()
        .filter(|tool| !tool.tool_name.is_empty())
        .map(|tool| McpTool {
            server_id: tool.server_id.clone(),
            server_name: tool.server_id.clone(),
            name: tool.tool_name.clone(),
            openai_name: allocate_openai_tool_name(
                &tool.server_id,
                &tool.tool_name,
                &mut used_openai_names,
            ),
            description: String::new(),
            parameters: json!({"type": "object", "properties": {}}),
        })
        .collect();

    let openai_tools = tools_to_openai(&built);
    for (tool, encoded) in built.iter().zip(openai_tools.iter()) {
        let encoded_name = encoded
            .pointer("/function/name")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        if encoded_name != tool.openai_name {
            panic!(
                "tools_to_openai changed the name run_shot registered: {} vs {}",
                tool.openai_name, encoded_name
            );
        }
    }

    let mut first_by_name: HashMap<String, ToolId> = HashMap::new();
    let mut collisions = Vec::new();
    for tool in &built {
        let id = ToolId {
            server_id: tool.server_id.clone(),
            tool_name: tool.name.clone(),
        };
        if let Some(first) = first_by_name.get(&tool.openai_name) {
            if first.server_id == id.server_id && first.tool_name == id.tool_name {
                continue;
            }
            let dispatched = dispatch(&built, &tool.openai_name);
            collisions.push(Collision {
                openai_name: tool.openai_name.clone(),
                first: first.clone(),
                second: id,
                dispatched,
            });
        } else {
            first_by_name.insert(tool.openai_name.clone(), id);
        }
    }
    collisions
}

fn collision_rank(collision: &Collision) -> u8 {
    let same_server = collision.first.server_id == collision.second.server_id;
    let uuid_shaped =
        looks_like_uuid(&collision.first.server_id) && looks_like_uuid(&collision.second.server_id);
    if same_server {
        0
    } else if uuid_shaped {
        1
    } else {
        2
    }
}

fn looks_like_uuid(value: &str) -> bool {
    value.len() == 36 && value.as_bytes().iter().filter(|b| **b == b'-').count() == 4
}

fn dispatch(tools: &[McpTool], fn_name: &str) -> ToolId {
    let tool = tools
        .iter()
        .find(|candidate| candidate.openai_name == fn_name)
        .expect("dispatch name came from the tool list");
    ToolId {
        server_id: tool.server_id.clone(),
        tool_name: tool.name.clone(),
    }
}

fn print_collision(index: usize, collision: &Collision) {
    println!();
    println!("Counterexample {index}:");
    println!(
        "  1. run_shot registers server `{}` tool `{}` as openai_name `{}`",
        collision.first.server_id, collision.first.tool_name, collision.openai_name
    );
    println!(
        "  2. run_shot registers server `{}` tool `{}` as the same openai_name `{}`",
        collision.second.server_id, collision.second.tool_name, collision.openai_name
    );
    println!("  3. the model calls `{}`", collision.openai_name);
    println!(
        "  4. run_shot finds the first match and calls server `{}` tool `{}`",
        collision.dispatched.server_id, collision.dispatched.tool_name
    );
    if collision.dispatched.server_id != collision.second.server_id
        || collision.dispatched.tool_name != collision.second.tool_name
    {
        println!(
            "  5. server `{}` tool `{}` is never called for that name",
            collision.second.server_id, collision.second.tool_name
        );
    }
}

fn tool(server_id: &str, tool_name: &str) -> ToolId {
    ToolId {
        server_id: server_id.to_string(),
        tool_name: tool_name.to_string(),
    }
}

fn all_strings(alphabet: &[char], max_len: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = Vec::new();
    fn rec(alphabet: &[char], max_len: usize, current: &mut Vec<char>, out: &mut Vec<String>) {
        if !current.is_empty() {
            out.push(current.iter().collect());
        }
        if current.len() == max_len {
            return;
        }
        for ch in alphabet {
            current.push(*ch);
            rec(alphabet, max_len, current, out);
            current.pop();
        }
    }
    rec(alphabet, max_len, &mut current, &mut out);
    out
}

fn next_u64(state: &mut u64) -> u64 {
    *state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
    *state
}

fn random_string(state: &mut u64, alphabet: &[char], len: usize) -> String {
    (0..len)
        .map(|_| alphabet[next_u64(state) as usize % alphabet.len()])
        .collect()
}
