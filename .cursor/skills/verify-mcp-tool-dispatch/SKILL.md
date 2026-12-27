---
name: verify-mcp-tool-dispatch
description: Check that quick-shot MCP tools registered by run_shot keep unique OpenAI names. Use when changing src-tauri/src/mcp.rs openai_tool_name or tools_to_openai, src-tauri/src/shot.rs tool registration or the openai_name lookup, or src-tauri/src/settings.rs McpServer.
---

# Verify MCP tool dispatch

`run_shot` in `src-tauri/src/shot.rs` turns each enabled MCP tool into an OpenAI function name with `openai_tool_name` in `src-tauri/src/mcp.rs`. When the model calls that name, `run_shot` keeps the first `tools` entry whose `openai_name` matches and then calls that entry's original MCP tool.

**Property:** two distinct MCP tools that `run_shot` would register in one shot never share an `openai_name`.

**Harm:** if they share a name, the model cannot tell them apart, and `run_shot` can call the other server's tool or the other tool on the same server.

This check currently **fails on main**. That failure is a product finding. Do not weaken the property, drop colliding cases, or edit product code unless the user asks for a fix.

## When a change touches the verified code

Rerun this skill if the diff touches any of:

- `src-tauri/src/mcp.rs`: `openai_tool_name`, `tools_to_openai`, `McpTool`
- `src-tauri/src/shot.rs`: `run_shot` tool collection (`openai_tool_name(&server.id, &name)`), the lookup `tools.iter().find(|t| t.openai_name == fn_name)`, or `client.call_tool(&tool.name, args)`
- `src-tauri/src/settings.rs`: `McpServer` fields, especially `id`

Skip the rerun when none of those files or functions changed.

## Coverage

Last confirmed to describe the code at commit `d4a9e3d797ed6524f6e3745f9bab7227cb75807ea6ff722811459d7149b5a000`.

| Check | Files and functions |
| --- | --- |
| Name sanitizing and 64-character truncation | `src-tauri/src/mcp.rs` `openai_tool_name` |
| Name copied into the OpenAI tools payload | `src-tauri/src/mcp.rs` `tools_to_openai` |
| Registration and first-match dispatch | `src-tauri/src/shot.rs` `run_shot` |
| Server id that feeds the name | `src-tauri/src/settings.rs` `McpServer.id`; `src/App.tsx` `addMcp` uses `newId()` (`crypto.randomUUID()`) |

The harness compiles the real `src-tauri/src/mcp.rs`. `verification/mcp-tool-names/src/settings.rs` is a field-for-field stand-in for `McpServer` so the check can run without Tauri or WebKit.

Move the sync commit forward only after you confirm that the harness, the coverage anchors in `verification/mcp-tool-names/src/main.rs`, and this table still describe the code at the new commit.

## Run

From the repo root:

```sh
./scripts/verify-mcp-tool-dispatch.sh
```

The script runs `cargo run --locked` in `verification/mcp-tool-names`. That crate pins Rust `1.101.0` in `verification/mcp-tool-names/rust-toolchain.toml`. The first run may download that toolchain and crates.

Exit codes:

- `0`: no collision in the stated bounds
- `1`: at least one collision; read the printed counterexample
- `2`: modeling error; covered source no longer contains an expected snippet

A second run after a successful compile takes about a second.

## Bounds and assumptions

The check calls the real `openai_tool_name` and `tools_to_openai`. It then applies the same first-match lookup `run_shot` uses.

It covers:

- every tool name of length 1 through 5 over `{a, ., _, -}` on one server
- every pair of server ids of length 1 through 4 over `{a, -, _}` with tool name `echo`
- catalog cases: `read.file` / `read_file` / `read/file`, hyphen vs underscore server ids, two UUID-shaped ids that share the sanitized 12-character prefix, 64-character truncation, and a non-ASCII tool name
- 20,000 seeded random tools (seed `1`) with mixed punctuation and a few non-ASCII characters

Assumptions:

- `run_shot` still skips empty MCP tool names and still looks up by `openai_name`
- one indivisible step is one call to `openai_tool_name`, matching the loop in `run_shot`
- the stand-in `McpServer` still matches `src-tauri/src/settings.rs`

## Read the result

**Real bug.** Exit `1`, and the printed steps can happen in the current code. Replay them: pick the two `(server id, tool name)` pairs, confirm `openai_tool_name` returns the same string, and confirm `run_shot` would `find` the first match. Report that counterexample in those words. Do not change the bound or the catalog to make the command pass.

Current finding, in code terms:

1. `run_shot` registers server `abc123` tool `read.file` as `abc123__read_file`
2. `run_shot` registers server `abc123` tool `read_file` as the same name `abc123__read_file`
3. the model calls `abc123__read_file`
4. `run_shot` finds the first match and calls `read.file`
5. `read_file` is never called for that name

The same collision happens for two UUID server ids that share the first 8 hex digits and the next 3 hex digits after the first hyphen, because `openai_tool_name` keeps only 12 sanitized characters of the server id. `src/App.tsx` assigns those ids with `crypto.randomUUID()`.

**Modeling error.** Exit `2`, or a printed step that cannot happen in the code. Examples: `McpServer` gained a field the stand-in lacks; `run_shot` no longer uses `openai_tool_name` or first-match `find`; `mcp.rs` no longer compiles in the harness. Fix the harness or this skill so they describe the code again. Do not treat a modeling error as a product pass.

**Pass.** Exit `0` only means no collision inside the bounds above. It does not prove names stay unique for longer strings, every Unicode tool name, or a future dispatch rule.

## What this does not cover

- Whether `run_shot` stops after `MAX_TOOL_ROUNDS` (5)
- MCP stdio or HTTP transport, timeouts, or JSON-RPC ids
- Whether an OpenAI-compatible API rejects duplicate function names before any tool runs
- Settings file durability, attachment limits, or concurrent `addFiles`
- Browser preview (`src/lib/backend.ts`), which does not call MCP tools

A close second target is the 5-round tool loop in `run_shot`.

## Update the verification after an intended change

1. Read the new `openai_tool_name`, `tools_to_openai`, and `run_shot` lookup.
2. If a step split, a sanitizer rule changed, or dispatch changed, update `verification/mcp-tool-names` and the coverage table so each step still points at code a reviewer can open. Keep one call to `openai_tool_name` as one step.
3. Change the property only when the product promise changed on purpose, and cite the README, UI text, or commit that says so.
4. Rerun `./scripts/verify-mcp-tool-dispatch.sh`.
5. Break the new code in the way this property forbids, for example by forcing two tools onto one `openai_name`, rerun, and confirm the check fails. Drop that scratch break.
6. Set the sync commit to the commit you just confirmed.

If covered code changed and nobody reran this skill, use `/maintain-formal-verification-skill`.
