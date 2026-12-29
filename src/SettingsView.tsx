import { useEffect, useMemo, useState } from "react";
import {
  IconCheck,
  IconDoc,
  IconEye,
  IconGrip,
  IconInfo,
  IconKey,
  IconMonitor,
  IconPlus,
  IconPlug,
  IconSliders,
  IconTrash,
} from "./icons";
import { isTauri, listMcpTools, mcpOAuthLogin, mcpOAuthLogout, mcpOAuthStatus } from "./lib/backend";
import { formatMcpArgs, parseMcpArgs } from "./lib/mcp-args";
import { canFetchMcpTools, mergeListedTools, setToolAllowed } from "./lib/mcp-tools";
import { endpointUrlError } from "./lib/endpoint-url";
import { canFetchModels, isReasoningEffort, modelSelectOptions } from "./lib/settings";
import { parseSkillMarkdown } from "./lib/skill";
import {
  FONT_SIZES,
  newId,
  REASONING_EFFORTS,
  type McpServer,
  type ReasoningEffort,
  type Settings,
  type Skill,
  type ThemePreference,
} from "./lib/types";
import {
  canCheckForUpdates,
  type AppUpdate,
} from "./lib/updater";

export type SettingsTab = "skills" | "mcp" | "api";

type Props = {
  draft: Settings;
  setDraft: (next: Settings | ((current: Settings) => Settings)) => void;
  tab: SettingsTab;
  selectedSkillId: string;
  setSelectedSkillId: (id: string) => void;
  selectedMcpId: string;
  setSelectedMcpId: (id: string) => void;
  modelsBusy: boolean;
  modelsError: string;
  saveError: string;
  apiConnected: boolean;
  appVersion: string;
  availableUpdate: AppUpdate | null;
  updateStatus: string;
  updateBusy: boolean;
  onFetchModels: () => void;
  onSave: (next?: Settings) => void;
  onCheckUpdates: () => void;
  onInstallUpdate: () => void;
};

export default function SettingsView({
  draft,
  setDraft,
  tab,
  selectedSkillId,
  setSelectedSkillId,
  selectedMcpId,
  setSelectedMcpId,
  modelsBusy,
  modelsError,
  saveError,
  apiConnected,
  appVersion,
  availableUpdate,
  updateStatus,
  updateBusy,
  onFetchModels,
  onSave,
  onCheckUpdates,
  onInstallUpdate,
}: Props) {
  const selectedSkill = draft.skills.find((skill) => skill.id === selectedSkillId) ?? draft.skills[0];
  const selectedMcp = draft.mcpServers.find((server) => server.id === selectedMcpId) ?? draft.mcpServers[0];
  const modelOptions = useMemo(
    () => modelSelectOptions(draft.availableModels, draft.defaultModel),
    [draft.availableModels, draft.defaultModel],
  );
  const fetchEnabled = canFetchModels(draft.baseUrl, draft.apiKey) && !modelsBusy;
  const baseUrlError = draft.baseUrl.trim() ? endpointUrlError(draft.baseUrl) : null;
  const mcpUrlError =
    selectedMcp?.transport === "http" && selectedMcp.url.trim()
      ? endpointUrlError(selectedMcp.url)
      : null;
  const [showKey, setShowKey] = useState(false);
  const [skillSnapshot, setSkillSnapshot] = useState<Skill | null>(null);
  const [mcpSnapshot, setMcpSnapshot] = useState<McpServer | null>(null);
  const [mcpToolsBusy, setMcpToolsBusy] = useState(false);
  const [mcpToolsError, setMcpToolsError] = useState("");
  const [mcpToolsStatus, setMcpToolsStatus] = useState("");
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthStatus, setOauthStatus] = useState("");
  const [oauthError, setOauthError] = useState("");
  const [oauthConnected, setOauthConnected] = useState(false);
  const selectedMcpKey = selectedMcp?.id ?? "";
  const [mcpArgsText, setMcpArgsText] = useState(() => formatMcpArgs(selectedMcp?.args ?? []));

  useEffect(() => {
    setOauthStatus("");
    setOauthError("");
    setOauthConnected(false);
    if (!selectedMcp || selectedMcp.transport !== "http" || !isTauri()) return;
    void mcpOAuthStatus(selectedMcp.id)
      .then(setOauthConnected)
      .catch((error: unknown) => setOauthError(error instanceof Error ? error.message : String(error)));
  }, [selectedMcpKey]);

  useEffect(() => {
    // Reload the field only when the selected server changes. Depending on
    // `args` would rejoin on every keystroke and drop a typed space.
    const server = draft.mcpServers.find((item) => item.id === selectedMcpKey) ?? draft.mcpServers[0];
    setMcpArgsText(formatMcpArgs(server?.args ?? []));
  }, [selectedMcpKey]);

  function updateSkill(id: string, patch: Partial<Skill>) {
    setDraft((current) => ({
      ...current,
      skills: current.skills.map((skill) => (skill.id === id ? { ...skill, ...patch } : skill)),
    }));
  }

  function addSkill() {
    const skill: Skill = {
      id: newId(),
      name: "新しいスキル",
      description: "",
      model: "",
      reasoningEffort: "",
      content: "",
    };
    setDraft((current) => ({ ...current, skills: [...current.skills, skill] }));
    setSelectedSkillId(skill.id);
    setSkillSnapshot(skill);
  }

  function applySkillMarkdown(id: string, raw: string) {
    const parsed = parseSkillMarkdown(raw);
    const patch: Partial<Skill> = { content: raw };
    if (raw.trim().startsWith("---") || /^#\s+/m.test(raw)) {
      patch.name = parsed.name;
      patch.description = parsed.description;
      if (parsed.model) patch.model = parsed.model;
      if (isReasoningEffort(parsed.reasoningEffort)) patch.reasoningEffort = parsed.reasoningEffort;
    }
    updateSkill(id, patch);
  }

  function moveSkill(fromId: string, toId: string) {
    if (fromId === toId) return;
    setDraft((current) => {
      const skills = [...current.skills];
      const from = skills.findIndex((skill) => skill.id === fromId);
      const to = skills.findIndex((skill) => skill.id === toId);
      if (from < 0 || to < 0) return current;
      const [item] = skills.splice(from, 1);
      skills.splice(to, 0, item);
      return { ...current, skills };
    });
  }

  function addMcp() {
    const server: McpServer = {
      id: newId(),
      name: "新しい MCP",
      enabled: true,
      transport: "stdio",
      command: "",
      args: [],
      env: "",
      url: "",
      tools: [],
    };
    setDraft((current) => ({ ...current, mcpServers: [...current.mcpServers, server] }));
    setSelectedMcpId(server.id);
    setMcpSnapshot(server);
    setMcpArgsText("");
    setMcpToolsError("");
    setMcpToolsStatus("");
  }

  async function fetchSelectedMcpTools(server: McpServer): Promise<McpServer> {
    if (!canFetchMcpTools(server)) {
      throw new Error(
        server.transport === "http" ? "URL を入れてからツール一覧を取得してください" : "コマンドを入れてからツール一覧を取得してください",
      );
    }
    const listed = await listMcpTools(server);
    const tools = mergeListedTools(server.tools, listed);
    const next = { ...server, tools };
    updateMcp(server.id, { tools });
    return next;
  }

  async function refreshMcpTools() {
    if (!selectedMcp) return;
    setMcpToolsBusy(true);
    setMcpToolsError("");
    setMcpToolsStatus("");
    try {
      const next = await fetchSelectedMcpTools(selectedMcp);
      setMcpToolsStatus(
        next.tools.length === 0
          ? "ツールは見つかりませんでした。新しく見つかったツールは不許可のままです。"
          : `${next.tools.length} 件のツールを読み込みました。新しく見つかったツールは不許可です。`,
      );
    } catch (err: unknown) {
      setMcpToolsError(err instanceof Error ? err.message : String(err));
    } finally {
      setMcpToolsBusy(false);
    }
  }

  async function saveMcp() {
    if (!selectedMcp) {
      onSave();
      return;
    }
    setMcpToolsBusy(true);
    setMcpToolsError("");
    setMcpToolsStatus("");
    let nextDraft = draft;
    try {
      if (canFetchMcpTools(selectedMcp)) {
        const listed = await listMcpTools(selectedMcp);
        const tools = mergeListedTools(selectedMcp.tools, listed);
        nextDraft = {
          ...draft,
          mcpServers: draft.mcpServers.map((server) =>
            server.id === selectedMcp.id ? { ...server, tools } : server,
          ),
        };
        setDraft(nextDraft);
      }
      onSave(nextDraft);
    } catch (err: unknown) {
      setMcpToolsError(
        `${err instanceof Error ? err.message : String(err)}\nサーバー設定は保存します。一覧を取得できるまで、このサーバーのツールは実行しません。`,
      );
      onSave(nextDraft);
    } finally {
      setMcpToolsBusy(false);
    }
  }

  async function loginMcpOAuth() {
    if (!selectedMcp || selectedMcp.transport !== "http") return;
    setOauthBusy(true);
    setOauthError("");
    setOauthStatus("ブラウザで認証してください…");
    try {
      await mcpOAuthLogin(selectedMcp.id, selectedMcp.url);
      setOauthConnected(true);
      setOauthStatus("OAuth ログインしました。トークンは OS の資格情報ストアに保存されています。");
    } catch (error: unknown) {
      setOauthError(error instanceof Error ? error.message : String(error));
      setOauthStatus("");
    } finally {
      setOauthBusy(false);
    }
  }

  async function logoutMcpOAuth() {
    if (!selectedMcp) return;
    setOauthBusy(true);
    setOauthError("");
    try {
      await mcpOAuthLogout(selectedMcp.id);
      setOauthConnected(false);
      setOauthStatus("ログアウトしました。");
    } catch (error: unknown) {
      setOauthError(error instanceof Error ? error.message : String(error));
    } finally {
      setOauthBusy(false);
    }
  }

  function updateMcp(id: string, patch: Partial<McpServer>) {
    setDraft((current) => ({
      ...current,
      mcpServers: current.mcpServers.map((server) => (server.id === id ? { ...server, ...patch } : server)),
    }));
  }

  return (
    <div className="settings-page">
      {saveError && tab !== "api" && <p className="error-line">{saveError}</p>}
      {tab === "skills" && (
        <>
          <header className="page-head">
            <div>
              <h1>スキル</h1>
            </div>
          </header>
          <div className="split">
            <aside className="list-card">
              <div className="list-card-head">
                <strong>登録済みスキル</strong>
                <button type="button" className="primary compact" onClick={addSkill}>
                  <IconPlus size={14} /> 追加
                </button>
              </div>
              <div className="stack tight">
                {draft.skills.map((skill) => (
                  <button
                    key={skill.id}
                    type="button"
                    draggable
                    className={skill.id === selectedSkill?.id ? "pick active" : "pick"}
                    onClick={() => {
                      setSelectedSkillId(skill.id);
                      setSkillSnapshot(skill);
                    }}
                    onDragStart={(event) => event.dataTransfer.setData("text/plain", skill.id)}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                      event.preventDefault();
                      moveSkill(event.dataTransfer.getData("text/plain"), skill.id);
                    }}
                  >
                    <IconGrip size={14} />
                    <IconDoc size={16} />
                    <span>
                      <strong>{skill.name}</strong>
                      <small>
                        {skill.model || "default-model"}
                        {skill.reasoningEffort ? ` / ${skill.reasoningEffort}` : ""}
                      </small>
                    </span>
                    {skill.id === selectedSkill?.id && <i className="dot" />}
                  </button>
                ))}
              </div>
              <p className="note">
                <IconInfo size={14} />
                ドラッグで並び替え。起動時は先頭のスキルが選択されます。
              </p>
            </aside>
            {selectedSkill ? (
              <section className="editor-card">
                <header className="editor-head">
                  <IconDoc size={18} />
                  <div>
                    <strong>{selectedSkill.name}</strong>
                    <p>登録済みスキルを編集</p>
                  </div>
                </header>
                <label>
                  SKILL.md
                  <textarea
                    className="code"
                    value={selectedSkill.content}
                    onChange={(event) => applySkillMarkdown(selectedSkill.id, event.target.value)}
                    placeholder={"---\nname: summarize-ja\n---\n\nスキル本文"}
                  />
                </label>
                <p className="ok-line">
                  <IconCheck size={14} /> name: {selectedSkill.name}
                </p>
                <label>
                  使用モデル（任意）
                  <select
                    value={selectedSkill.model}
                    onChange={(event) => updateSkill(selectedSkill.id, { model: event.target.value })}
                  >
                    <option value="">デフォルトモデルを使う（{draft.defaultModel}）</option>
                    {modelSelectOptions(draft.availableModels, selectedSkill.model).map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="hint">空欄にすると、デフォルトモデルを使用します。</p>
                <label>
                  思考 effort（任意）
                  <select
                    data-testid="skill-reasoning-effort"
                    value={selectedSkill.reasoningEffort}
                    onChange={(event) =>
                      updateSkill(selectedSkill.id, { reasoningEffort: event.target.value })
                    }
                  >
                    <option value="">
                      デフォルトの思考 effort を使う（{draft.defaultReasoningEffort}）
                    </option>
                    {REASONING_EFFORTS.map((effort) => (
                      <option key={effort} value={effort}>
                        {effort}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="hint">空欄にすると、デフォルトの思考 effort を使用します。</p>
                <footer className="editor-foot">
                  <button
                    type="button"
                    className="danger-btn"
                    onClick={() => {
                      setDraft((current) => ({
                        ...current,
                        skills: current.skills.filter((item) => item.id !== selectedSkill.id),
                      }));
                      setSelectedSkillId("");
                    }}
                  >
                    <IconTrash size={14} /> スキルを削除
                  </button>
                  <div className="row">
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => {
                        if (!skillSnapshot) return;
                        if (!draft.skills.some((skill) => skill.id === skillSnapshot.id)) {
                          setDraft((current) => ({ ...current, skills: [...current.skills, skillSnapshot] }));
                        } else {
                          updateSkill(skillSnapshot.id, skillSnapshot);
                        }
                        setSelectedSkillId(skillSnapshot.id);
                      }}
                    >
                      キャンセル
                    </button>
                    <button type="button" className="primary" onClick={() => onSave()}>
                      <IconCheck size={14} /> 保存
                    </button>
                  </div>
                </footer>
              </section>
            ) : (
              <section className="editor-card empty-editor">スキルを追加するか、左の一覧から選んでください。</section>
            )}
          </div>
        </>
      )}

      {tab === "mcp" && (
        <>
          <header className="page-head">
            <div>
              <h1>MCP</h1>
            </div>
          </header>
          <div className="split">
            <aside className="list-card">
              <div className="list-card-head">
                <strong>登録済みサーバー</strong>
                <button type="button" className="primary compact" onClick={addMcp}>
                  <IconPlus size={14} /> 追加
                </button>
              </div>
              <div className="stack tight">
                {draft.mcpServers.map((server) => (
                  <button
                    key={server.id}
                    type="button"
                    className={server.id === selectedMcp?.id ? "pick active" : "pick"}
                    onClick={() => {
                      setSelectedMcpId(server.id);
                      setMcpSnapshot(server);
                      setMcpArgsText(formatMcpArgs(server.args));
                      setMcpToolsError("");
                      setMcpToolsStatus("");
                    }}
                  >
                    <IconPlug size={16} />
                    <span>
                      <strong>{server.name}</strong>
                    </span>
                    {server.id === selectedMcp?.id && <i className="dot" />}
                  </button>
                ))}
              </div>
            </aside>
            {selectedMcp ? (
              <section className="editor-card">
                <header className="editor-head">
                  <IconPlug size={18} />
                  <div>
                    <strong>{selectedMcp.name}</strong>
                    <p>登録済みサーバーを編集</p>
                  </div>
                </header>
                <label>
                  名前
                  <input
                    value={selectedMcp.name}
                    onChange={(event) => updateMcp(selectedMcp.id, { name: event.target.value })}
                  />
                </label>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={selectedMcp.enabled}
                    onChange={(event) => updateMcp(selectedMcp.id, { enabled: event.target.checked })}
                  />
                  有効
                </label>
                <label>
                  接続方式
                  <select
                    value={selectedMcp.transport}
                    onChange={(event) =>
                      updateMcp(selectedMcp.id, { transport: event.target.value as McpServer["transport"] })
                    }
                  >
                    <option value="stdio">stdio</option>
                    <option value="http">HTTP</option>
                  </select>
                </label>
                {selectedMcp.transport === "stdio" ? (
                  <>
                    <label>
                      コマンド
                      <input
                        value={selectedMcp.command}
                        onChange={(event) => updateMcp(selectedMcp.id, { command: event.target.value })}
                      />
                    </label>
                    <p className="hint">起動するローカルコマンドを指定します。</p>
                    <label>
                      引数（args）
                      <textarea
                        className="code short"
                        value={mcpArgsText}
                        onChange={(event) => {
                          const next = event.target.value;
                          setMcpArgsText(next);
                          updateMcp(selectedMcp.id, { args: parseMcpArgs(next) });
                        }}
                      />
                    </label>
                    <p className="hint">引数は空白区切りで入力します。</p>
                    <label>
                      環境変数
                      <textarea
                        value={selectedMcp.env}
                        placeholder="KEY=VALUE を1行ずつ"
                        onChange={(event) => updateMcp(selectedMcp.id, { env: event.target.value })}
                      />
                    </label>
                  </>
                ) : (
                  <label>
                    URL
                    <input
                      value={selectedMcp.url}
                      placeholder="https://example.com/mcp"
                      onChange={(event) => updateMcp(selectedMcp.id, { url: event.target.value })}
                    />
                  </label>
                )}
                {mcpUrlError && <p className="error-line">{mcpUrlError}</p>}
                {!mcpUrlError && selectedMcp.transport === "http" && (
                  <>
                    <p className="hint">HTTPS、または localhost / 127.0.0.1 / ::1 の HTTP だけ使えます。</p>
                    <div className="tool-permissions">
                      <div className="model-fetch-row row">
                        <strong>OAuth 認証</strong>
                        <div className="row">
                          <button type="button" className="ghost" onClick={() => void loginMcpOAuth()} disabled={oauthBusy || !selectedMcp.url.trim()}>
                            {oauthBusy ? "処理中…" : oauthConnected ? "再ログイン" : "ログイン"}
                          </button>
                          {oauthConnected && (
                            <button type="button" className="ghost" onClick={() => void logoutMcpOAuth()} disabled={oauthBusy}>
                              ログアウト
                            </button>
                          )}
                        </div>
                      </div>
                      <p className="hint">ブラウザでサーバーにログインし、Bearer トークンを OS の資格情報ストアに保存します。</p>
                      {oauthStatus && <p className="ok-line">{oauthStatus}</p>}
                      {oauthError && <p className="error-line">{oauthError}</p>}
                    </div>
                  </>
                )}
                <div className="tool-permissions">
                  <div className="model-fetch-row row">
                    <strong>ツールの許可</strong>
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => void refreshMcpTools()}
                      disabled={mcpToolsBusy || !canFetchMcpTools(selectedMcp)}
                    >
                      {mcpToolsBusy ? "取得中…" : "ツール一覧を取得"}
                    </button>
                  </div>
                  <p className="hint">
                    登録時と再取得時に一覧を読み込みます。新しく見つかったツールは不許可です。許可したものだけモデルに渡し、不許可の呼び出しは実行しません。
                  </p>
                  {mcpToolsError && <p className="error-line">{mcpToolsError}</p>}
                  {mcpToolsStatus && <p className="ok-line">{mcpToolsStatus}</p>}
                  {selectedMcp.tools.length === 0 ? (
                    <p className="hint">まだツール一覧がありません。取得できるまで、このサーバーのツールは実行しません。</p>
                  ) : (
                    <ul className="tool-permission-list">
                      {selectedMcp.tools.map((tool) => (
                        <li key={tool.name} className="tool-permission">
                          <label className="check">
                            <input
                              type="checkbox"
                              checked={tool.allowed}
                              onChange={(event) =>
                                updateMcp(selectedMcp.id, {
                                  tools: setToolAllowed(selectedMcp.tools, tool.name, event.target.checked),
                                })
                              }
                            />
                            <span>
                              <strong>{tool.name}</strong>
                              <small>{tool.allowed ? "許可" : "不許可"}</small>
                            </span>
                          </label>
                          {tool.description && <p className="hint">{tool.description}</p>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <footer className="editor-foot">
                  <button
                    type="button"
                    className="danger-btn"
                    onClick={() => {
                      setDraft((current) => ({
                        ...current,
                        mcpServers: current.mcpServers.filter((item) => item.id !== selectedMcp.id),
                      }));
                      setSelectedMcpId("");
                    }}
                  >
                    <IconTrash size={14} /> サーバーを削除
                  </button>
                  <div className="row">
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => {
                        if (!mcpSnapshot) return;
                        if (!draft.mcpServers.some((server) => server.id === mcpSnapshot.id)) {
                          setDraft((current) => ({
                            ...current,
                            mcpServers: [...current.mcpServers, mcpSnapshot],
                          }));
                        } else {
                          updateMcp(mcpSnapshot.id, mcpSnapshot);
                        }
                        setSelectedMcpId(mcpSnapshot.id);
                        setMcpArgsText(formatMcpArgs(mcpSnapshot.args));
                      }}
                    >
                      キャンセル
                    </button>
                    <button type="button" className="primary" onClick={() => void saveMcp()} disabled={mcpToolsBusy}>
                      <IconCheck size={14} /> 保存
                    </button>
                  </div>
                </footer>
              </section>
            ) : (
              <section className="editor-card empty-editor">MCP サーバーを追加するか、左の一覧から選んでください。</section>
            )}
          </div>
        </>
      )}

      {tab === "api" && (
        <>
          <header className="page-head">
            <div>
              <h1>API と一般</h1>
            </div>
            <button type="button" className="primary" onClick={() => onSave()}>
              <IconCheck size={14} /> 変更を保存
            </button>
          </header>
          <div className="api-grid">
            <section className="editor-card">
              <header className="editor-head">
                <span className="round-icon">
                  <IconKey size={16} />
                </span>
                <div>
                  <strong>API 接続</strong>
                  <p>OpenAI 互換エンドポイント</p>
                </div>
                {apiConnected && (
                  <span className="pill ok">
                    <IconCheck size={12} /> 接続済み
                  </span>
                )}
              </header>
              <label>
                Base URL
                <input
                  value={draft.baseUrl}
                  onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
                />
              </label>
              <p className="hint">HTTPS、または localhost / 127.0.0.1 / ::1 の HTTP を入力します。</p>
              {baseUrlError && <p className="error-line">{baseUrlError}</p>}
              {saveError && !baseUrlError && <p className="error-line">{saveError}</p>}
              <label>
                API キー
                <span className="password-row">
                  <input
                    type={showKey ? "text" : "password"}
                    value={draft.apiKey}
                    onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
                  />
                  <button type="button" className="icon-btn" onClick={() => setShowKey((value) => !value)} aria-label="API キーの表示切替">
                    <IconEye size={16} />
                  </button>
                </span>
              </label>
              <p className="hint">キーはこの端末に保存されます。</p>
              <div className="model-fetch-row">
                <button
                  type="button"
                  className="ghost"
                  data-testid="fetch-models"
                  disabled={!fetchEnabled}
                  onClick={onFetchModels}
                >
                  {modelsBusy ? "取得中…" : "モデル一覧を取得"}
                </button>
                <span className="hint">Base URL と API キーの両方を入れると有効になります。</span>
              </div>
              {modelsError && <p className="error-line">{modelsError}</p>}
              <label>
                デフォルトモデル
                <select
                  data-testid="default-model"
                  value={draft.defaultModel}
                  onChange={(event) => setDraft({ ...draft, defaultModel: event.target.value })}
                >
                  {modelOptions.map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </label>
              <p className="hint">個別指定がないスキルに使用します。</p>
              <label>
                デフォルトの思考 effort
                <select
                  data-testid="default-reasoning-effort"
                  value={draft.defaultReasoningEffort}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      defaultReasoningEffort: event.target.value as ReasoningEffort,
                    })
                  }
                >
                  {REASONING_EFFORTS.map((effort) => (
                    <option key={effort} value={effort}>
                      {effort}
                    </option>
                  ))}
                </select>
              </label>
              <p className="hint">
                個別指定がないスキルに使います。対応していないモデルでは、API が拒否したときに effort なしで送り直します。
              </p>
            </section>

            <section className="editor-card">
              <header className="editor-head">
                <span className="round-icon">
                  <IconMonitor size={16} />
                </span>
                <div>
                  <strong>表示と操作</strong>
                  <p>使いやすい表示と送信方法を選択</p>
                </div>
              </header>
              <div>
                <p className="field-label">テーマ</p>
                <div className="segmented">
                  {(
                    [
                      ["light", "ライト"],
                      ["dark", "ダーク"],
                      ["system", "システム"],
                    ] as Array<[ThemePreference, string]>
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className={draft.theme === id ? "active" : ""}
                      onClick={() => setDraft({ ...draft, theme: id })}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <label>
                フォントサイズ
                <select
                  value={draft.fontSize}
                  onChange={(event) => setDraft({ ...draft, fontSize: Number(event.target.value) })}
                >
                  {FONT_SIZES.map((size) => (
                    <option key={size} value={size}>
                      {size} px
                    </option>
                  ))}
                </select>
              </label>
              <p className="hint">入力欄と結果の文字サイズ。</p>
              <div>
                <p className="field-label">送信ショートカット</p>
                <div className="segmented">
                  <button
                    type="button"
                    className={draft.sendKey === "enter" ? "active" : ""}
                    onClick={() => setDraft({ ...draft, sendKey: "enter" })}
                  >
                    Enter
                  </button>
                  <button
                    type="button"
                    className={draft.sendKey === "mod-enter" ? "active" : ""}
                    onClick={() => setDraft({ ...draft, sendKey: "mod-enter" })}
                  >
                    Ctrl+Enter
                  </button>
                </div>
                <p className="hint">macOS では ⌘+Enter で送信します。</p>
              </div>
              <div className="update-settings">
                <p className="hint">
                  {canCheckForUpdates()
                    ? `現在のバージョン ${appVersion || "確認中"}`
                    : "自動更新はデスクトップ版でのみ使えます"}
                </p>
                {updateStatus && <p className="hint">{updateStatus}</p>}
                <div className="row">
                  <button type="button" className="ghost" onClick={onCheckUpdates} disabled={updateBusy || !canCheckForUpdates()}>
                    更新を確認
                  </button>
                  {availableUpdate && (
                    <button type="button" className="primary" onClick={onInstallUpdate} disabled={updateBusy}>
                      {availableUpdate.version} に更新
                    </button>
                  )}
                </div>
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
}

export function SettingsNav({
  tab,
  setTab,
  onBack,
}: {
  tab: SettingsTab;
  setTab: (tab: SettingsTab) => void;
  onBack: () => void;
}) {
  return (
    <>
      <button type="button" className="back-link" onClick={onBack}>
        ← ワークスペースに戻る
      </button>
      <nav className="side-nav">
        <button type="button" className={tab === "skills" ? "active" : ""} onClick={() => setTab("skills")}>
          <IconDoc size={16} /> スキル
          {tab === "skills" && <i className="dot" />}
        </button>
        <button type="button" className={tab === "mcp" ? "active" : ""} onClick={() => setTab("mcp")}>
          <IconPlug size={16} /> MCP
          {tab === "mcp" && <i className="dot" />}
        </button>
        <button type="button" className={tab === "api" ? "active" : ""} onClick={() => setTab("api")}>
          <IconSliders size={16} /> API と一般
          {tab === "api" && <i className="dot" />}
        </button>
      </nav>
    </>
  );
}
