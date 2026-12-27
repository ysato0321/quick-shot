import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { filesToAttachments } from "./lib/attachments";
import { isTauri, loadSettings, runShot, saveSettings } from "./lib/backend";
import { parseSkillMarkdown } from "./lib/skill";
import {
  canCheckForUpdates,
  checkForAppUpdate,
  formatDownloadProgress,
  installAppUpdate,
  type AppUpdate,
} from "./lib/updater";
import {
  defaultSettings,
  MAX_FILES,
  newId,
  type AttachmentPayload,
  type McpServer,
  type ResultCard,
  type Settings,
  type Skill,
} from "./lib/types";

type SettingsTab = "skills" | "mcp" | "api" | "display";

export default function App() {
  const [settings, setSettings] = useState<Settings>(defaultSettings());
  const [ready, setReady] = useState(false);
  const [selectedSkillId, setSelectedSkillId] = useState<string>("");
  const [prompt, setPrompt] = useState("");
  const [attachments, setAttachments] = useState<AttachmentPayload[]>([]);
  const [attachError, setAttachError] = useState("");
  const [cards, setCards] = useState<ResultCard[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tab, setTab] = useState<SettingsTab>("skills");
  const [draft, setDraft] = useState<Settings>(defaultSettings());
  const [skillPaste, setSkillPaste] = useState("");
  const [appVersion, setAppVersion] = useState("");
  const [availableUpdate, setAvailableUpdate] = useState<AppUpdate | null>(null);
  const [updateBannerOpen, setUpdateBannerOpen] = useState(false);
  const [updateStatus, setUpdateStatus] = useState("");
  const [updateBusy, setUpdateBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const availableUpdateRef = useRef<AppUpdate | null>(null);

  useEffect(() => {
    void loadSettings()
      .then((loaded) => {
        setSettings(loaded);
        setSelectedSkillId(loaded.skills[0]?.id ?? "");
      })
      .catch((err: unknown) => {
        setAttachError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setReady(true));
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.darkMode ? "dark" : "light";
    document.documentElement.style.setProperty("--font-size", `${settings.fontSize}px`);
  }, [settings.darkMode, settings.fontSize]);

  useEffect(() => {
    availableUpdateRef.current = availableUpdate;
  }, [availableUpdate]);

  useEffect(() => {
    if (!canCheckForUpdates()) return;
    void import("@tauri-apps/api/app")
      .then(({ getVersion }) => getVersion())
      .then(setAppVersion)
      .catch(() => setAppVersion(""));
    void checkForAppUpdate()
      .then((update) => {
        if (!update) return;
        setAvailableUpdate(update);
        setUpdateBannerOpen(true);
        setUpdateStatus(`新しいバージョン ${update.version} があります`);
      })
      .catch(() => {
        // Startup checks stay quiet so a missing release does not block the app.
      });
  }, []);

  async function checkUpdates(manual: boolean) {
    if (!canCheckForUpdates()) {
      setUpdateStatus("ブラウザプレビューでは更新できません");
      return;
    }
    setUpdateBusy(true);
    setUpdateStatus("更新を確認しています…");
    try {
      const update = await checkForAppUpdate();
      const previous = availableUpdateRef.current;
      if (previous && previous !== update) {
        await previous.close();
      }
      setAvailableUpdate(update);
      if (update) {
        setUpdateBannerOpen(true);
        setUpdateStatus(`新しいバージョン ${update.version} があります`);
      } else {
        setUpdateBannerOpen(false);
        setUpdateStatus(manual ? "最新版です" : "");
      }
    } catch (err: unknown) {
      setUpdateStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdateBusy(false);
    }
  }

  async function installUpdate() {
    if (!availableUpdate) return;
    setUpdateBusy(true);
    setUpdateStatus("更新をダウンロードしています…");
    let downloaded = 0;
    let total: number | undefined;
    try {
      await installAppUpdate(availableUpdate, (event) => {
        if (event.event === "Started") {
          total = event.data.contentLength;
          downloaded = 0;
          setUpdateStatus(`更新をダウンロードしています… ${formatDownloadProgress(downloaded, total)}`);
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          setUpdateStatus(`更新をダウンロードしています… ${formatDownloadProgress(downloaded, total)}`);
        } else {
          setUpdateStatus("更新をインストールしています…");
        }
      });
    } catch (err: unknown) {
      setUpdateStatus(err instanceof Error ? err.message : String(err));
      setUpdateBusy(false);
    }
  }

  const selectedSkill = useMemo(
    () => settings.skills.find((skill) => skill.id === selectedSkillId) ?? settings.skills[0],
    [settings.skills, selectedSkillId],
  );

  async function persist(next: Settings) {
    setSettings(next);
    await saveSettings(next);
  }

  async function addFiles(list: FileList | File[]) {
    const files = Array.from(list);
    if (files.length === 0) return;
    const result = await filesToAttachments(files, attachments.length);
    if (result.error) {
      setAttachError(result.error);
      return;
    }
    setAttachError("");
    setAttachments((current) => [...current, ...result.attachments]);
  }

  async function send(nextPrompt = prompt, nextAttachments = attachments) {
    if (!selectedSkill) {
      setAttachError("先にスキルを登録してください");
      return;
    }
    if (!nextPrompt.trim() && nextAttachments.length === 0) {
      setAttachError("送信する内容がありません");
      return;
    }
    const request = {
      skillId: selectedSkill.id,
      prompt: nextPrompt,
      attachments: nextAttachments,
    };
    const card: ResultCard = {
      id: newId(),
      skillName: selectedSkill.name,
      prompt: nextPrompt,
      status: "running",
      content: "",
      error: "",
      model: selectedSkill.model || settings.defaultModel,
      toolRounds: 0,
      toolTrace: [],
      request,
    };
    setCards((current) => [card, ...current]);
    setPrompt("");
    setAttachments([]);
    setAttachError("");
    await executeCard(card.id, request, selectedSkill.name);
  }

  async function executeCard(id: string, request: ResultCard["request"], skillName: string) {
    setCards((current) =>
      current.map((card) =>
        card.id === id ? { ...card, status: "running", error: "", skillName } : card,
      ),
    );
    try {
      const result = await runShot(request, settings);
      setCards((current) =>
        current.map((card) =>
          card.id === id
            ? {
                ...card,
                status: "done",
                content: result.content,
                model: result.model,
                toolRounds: result.toolRounds,
                toolTrace: result.toolTrace,
                error: "",
              }
            : card,
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setCards((current) =>
        current.map((card) => (card.id === id ? { ...card, status: "error", error: message } : card)),
      );
    }
  }

  async function pasteAndSend() {
    try {
      const text = await navigator.clipboard.readText();
      setPrompt(text);
      await send(text, attachments);
    } catch {
      setAttachError("クリップボードを読めませんでした");
    }
  }

  function onPromptKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    const mod = event.metaKey || event.ctrlKey;
    if (settings.sendKey === "enter" && !event.shiftKey && !mod) {
      event.preventDefault();
      void send();
    }
    if (settings.sendKey === "mod-enter" && mod) {
      event.preventDefault();
      void send();
    }
  }

  function openSettings() {
    setDraft(structuredClone(settings));
    setSkillPaste("");
    setTab(settings.skills.length === 0 ? "skills" : "api");
    setSettingsOpen(true);
  }

  async function saveDraft() {
    const next = {
      ...draft,
      fontSize: Math.min(22, Math.max(12, Number(draft.fontSize) || 15)),
    };
    await persist(next);
    if (!next.skills.some((skill) => skill.id === selectedSkillId)) {
      setSelectedSkillId(next.skills[0]?.id ?? "");
    }
    setSettingsOpen(false);
  }

  function registerSkill() {
    if (!skillPaste.trim()) return;
    const parsed = parseSkillMarkdown(skillPaste);
    const skill: Skill = {
      id: newId(),
      name: parsed.name,
      description: parsed.description,
      model: parsed.model,
      content: parsed.content,
    };
    setDraft((current) => ({ ...current, skills: [...current.skills, skill] }));
    setSkillPaste("");
  }

  function updateSkill(id: string, patch: Partial<Skill>) {
    setDraft((current) => ({
      ...current,
      skills: current.skills.map((skill) => (skill.id === id ? { ...skill, ...patch } : skill)),
    }));
  }

  function moveSkill(id: string, direction: -1 | 1) {
    setDraft((current) => {
      const index = current.skills.findIndex((skill) => skill.id === id);
      const nextIndex = index + direction;
      if (index < 0 || nextIndex < 0 || nextIndex >= current.skills.length) return current;
      const skills = [...current.skills];
      const [item] = skills.splice(index, 1);
      skills.splice(nextIndex, 0, item);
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
    };
    setDraft((current) => ({ ...current, mcpServers: [...current.mcpServers, server] }));
  }

  function updateMcp(id: string, patch: Partial<McpServer>) {
    setDraft((current) => ({
      ...current,
      mcpServers: current.mcpServers.map((server) =>
        server.id === id ? { ...server, ...patch } : server,
      ),
    }));
  }

  if (!ready) {
    return <div className="boot">読み込み中…</div>;
  }

  return (
    <div className="app">
      <aside className="rail">
        <div className="brand">
          <span className="mark">qs</span>
          <div>
            <strong>quick-shot</strong>
            <p>ワンショット実行</p>
          </div>
        </div>
        <div className="rail-head">
          <span>スキル</span>
          <button type="button" className="ghost" onClick={openSettings}>
            管理
          </button>
        </div>
        <div className="skill-list">
          {settings.skills.length === 0 ? (
            <p className="empty">設定から SKILL.md を貼り付けて登録します。</p>
          ) : (
            settings.skills.map((skill) => (
              <button
                key={skill.id}
                type="button"
                className={skill.id === selectedSkill?.id ? "skill active" : "skill"}
                onClick={() => setSelectedSkillId(skill.id)}
              >
                <strong>{skill.name}</strong>
                <span>{skill.model || settings.defaultModel}</span>
              </button>
            ))
          )}
        </div>
        <button type="button" className="settings-btn" onClick={openSettings}>
          設定
        </button>
      </aside>

      <main className="stage">
        {!isTauri() && (
          <div className="banner">ブラウザプレビューです。MCP の自動実行はデスクトップ版で動きます。</div>
        )}
        {updateBannerOpen && availableUpdate && (
          <div className="banner update-banner">
            <div>
              <strong>アップデートがあります</strong>
              <p>
                {availableUpdate.currentVersion} から {availableUpdate.version} に更新できます。
              </p>
              {updateStatus && <p>{updateStatus}</p>}
            </div>
            <div className="composer-actions">
              <button type="button" className="ghost" onClick={() => setUpdateBannerOpen(false)} disabled={updateBusy}>
                あとで
              </button>
              <button type="button" className="primary" onClick={() => void installUpdate()} disabled={updateBusy}>
                今すぐ更新
              </button>
            </div>
          </div>
        )}
        <section
          className="composer"
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            void addFiles(event.dataTransfer.files);
          }}
        >
          <div className="composer-head">
            <div>
              <h1>{selectedSkill?.name ?? "スキル未選択"}</h1>
              <p>{selectedSkill?.description || "プロンプトを送ると、結果はカードで残ります。終了すると消えます。"}</p>
            </div>
            <div className="composer-actions">
              <button type="button" className="ghost" onClick={() => void pasteAndSend()}>
                ペーストして送信
              </button>
              <button type="button" className="primary" onClick={() => void send()}>
                送信
              </button>
            </div>
          </div>
          <textarea
            ref={promptRef}
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={onPromptKey}
            placeholder={
              settings.sendKey === "enter"
                ? "入力して Enter で送信。Shift+Enter で改行。"
                : "入力して Ctrl/⌘+Enter で送信。"
            }
          />
          <div className="attach-row">
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                if (event.target.files) void addFiles(event.target.files);
                event.target.value = "";
              }}
            />
            <button
              type="button"
              className="ghost"
              onClick={() => fileInput.current?.click()}
              disabled={attachments.length >= MAX_FILES}
            >
              ファイルを添付
            </button>
            <span className="hint">最大5ファイル、各10MB。テキストは本文へ、画像は base64 で送ります。</span>
          </div>
          {attachments.length > 0 && (
            <ul className="chips">
              {attachments.map((file, index) => (
                <li key={`${file.name}-${index}`}>
                  {file.name}
                  <button
                    type="button"
                    onClick={() => setAttachments((current) => current.filter((_, i) => i !== index))}
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          {attachError && <p className="error-line">{attachError}</p>}
        </section>

        <section className="cards">
          {cards.length === 0 ? (
            <div className="empty-cards">まだ実行結果はありません。同時に複数送れます。</div>
          ) : (
            cards.map((card) => (
              <article key={card.id} className={`card ${card.status}`}>
                <header>
                  <div className="card-title">
                    <strong>{card.skillName}</strong>
                    <span>
                      {card.status === "running"
                        ? "実行中"
                        : card.status === "error"
                          ? "エラー"
                          : card.model}
                    </span>
                  </div>
                  <div className="card-actions">
                    {card.status === "done" && (
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => void navigator.clipboard.writeText(card.content)}
                      >
                        コピー
                      </button>
                    )}
                    {card.status === "error" && (
                      <button
                        type="button"
                        className="primary"
                        onClick={() => void executeCard(card.id, card.request, card.skillName)}
                      >
                        再試行
                      </button>
                    )}
                  </div>
                </header>
                {card.prompt && <p className="card-prompt">{card.prompt}</p>}
                {card.status === "running" && <p className="muted">応答を待っています…</p>}
                {card.status === "error" && <pre className="error-box">{card.error}</pre>}
                {card.status === "done" && (
                  <div className="markdown">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{card.content || "（空の応答）"}</ReactMarkdown>
                  </div>
                )}
                {card.toolTrace.length > 0 && (
                  <details>
                    <summary>ツール実行 {card.toolRounds} ラウンド</summary>
                    <ul>
                      {card.toolTrace.map((line, index) => (
                        <li key={`${card.id}-trace-${index}`}>{line}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </article>
            ))
          )}
        </section>
      </main>

      {settingsOpen && (
        <div className="overlay" onClick={() => setSettingsOpen(false)}>
          <div className="sheet" onClick={(event) => event.stopPropagation()}>
            <header>
              <h2>設定</h2>
              <button type="button" className="ghost" onClick={() => setSettingsOpen(false)}>
                閉じる
              </button>
            </header>
            <nav>
              {(
                [
                  ["skills", "スキル"],
                  ["mcp", "MCP"],
                  ["api", "API"],
                  ["display", "表示"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={tab === id ? "active" : ""}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </nav>

            {tab === "skills" && (
              <div className="panel">
                <label>
                  SKILL.md を貼り付け
                  <textarea
                    value={skillPaste}
                    onChange={(event) => setSkillPaste(event.target.value)}
                    placeholder="---&#10;name: example&#10;---&#10;&#10;スキル本文"
                  />
                </label>
                <button type="button" className="primary" onClick={registerSkill}>
                  登録
                </button>
                <div className="stack">
                  {draft.skills.map((skill, index) => (
                    <div key={skill.id} className="edit-card">
                      <div className="row">
                        <input
                          value={skill.name}
                          onChange={(event) => updateSkill(skill.id, { name: event.target.value })}
                        />
                        <input
                          value={skill.model}
                          placeholder={`モデル（空なら ${draft.defaultModel}）`}
                          onChange={(event) => updateSkill(skill.id, { model: event.target.value })}
                        />
                      </div>
                      <textarea
                        value={skill.content}
                        onChange={(event) => updateSkill(skill.id, { content: event.target.value })}
                      />
                      <div className="row">
                        <button type="button" className="ghost" onClick={() => moveSkill(skill.id, -1)} disabled={index === 0}>
                          上へ
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          onClick={() => moveSkill(skill.id, 1)}
                          disabled={index === draft.skills.length - 1}
                        >
                          下へ
                        </button>
                        <button
                          type="button"
                          className="ghost danger"
                          onClick={() =>
                            setDraft((current) => ({
                              ...current,
                              skills: current.skills.filter((item) => item.id !== skill.id),
                            }))
                          }
                        >
                          削除
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {tab === "mcp" && (
              <div className="panel">
                <p className="hint">有効な MCP のツールは、送信時に最大5ラウンドまで自動で呼びます。</p>
                <button type="button" className="primary" onClick={addMcp}>
                  MCP を追加
                </button>
                <div className="stack">
                  {draft.mcpServers.map((server) => (
                    <div key={server.id} className="edit-card">
                      <div className="row">
                        <input
                          value={server.name}
                          onChange={(event) => updateMcp(server.id, { name: event.target.value })}
                        />
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={server.enabled}
                            onChange={(event) => updateMcp(server.id, { enabled: event.target.checked })}
                          />
                          有効
                        </label>
                      </div>
                      <select
                        value={server.transport}
                        onChange={(event) =>
                          updateMcp(server.id, { transport: event.target.value as McpServer["transport"] })
                        }
                      >
                        <option value="stdio">stdio</option>
                        <option value="http">HTTP</option>
                      </select>
                      {server.transport === "stdio" ? (
                        <>
                          <input
                            value={server.command}
                            placeholder="コマンド 例: npx"
                            onChange={(event) => updateMcp(server.id, { command: event.target.value })}
                          />
                          <input
                            value={server.args.join(" ")}
                            placeholder="引数を空白区切りで"
                            onChange={(event) =>
                              updateMcp(server.id, {
                                args: event.target.value.split(/\s+/).filter(Boolean),
                              })
                            }
                          />
                          <textarea
                            value={server.env}
                            placeholder="環境変数 KEY=VALUE を1行ずつ"
                            onChange={(event) => updateMcp(server.id, { env: event.target.value })}
                          />
                        </>
                      ) : (
                        <input
                          value={server.url}
                          placeholder="https://example.com/mcp"
                          onChange={(event) => updateMcp(server.id, { url: event.target.value })}
                        />
                      )}
                      <button
                        type="button"
                        className="ghost danger"
                        onClick={() =>
                          setDraft((current) => ({
                            ...current,
                            mcpServers: current.mcpServers.filter((item) => item.id !== server.id),
                          }))
                        }
                      >
                        削除
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {tab === "api" && (
              <div className="panel">
                <label>
                  API キー
                  <input
                    type="password"
                    value={draft.apiKey}
                    onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })}
                  />
                </label>
                <label>
                  Base URL
                  <input
                    value={draft.baseUrl}
                    onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })}
                  />
                </label>
                <label>
                  デフォルトモデル
                  <input
                    value={draft.defaultModel}
                    onChange={(event) => setDraft({ ...draft, defaultModel: event.target.value })}
                  />
                </label>
                <label>
                  送信キー
                  <select
                    value={draft.sendKey}
                    onChange={(event) =>
                      setDraft({ ...draft, sendKey: event.target.value as Settings["sendKey"] })
                    }
                  >
                    <option value="enter">Enter で送信</option>
                    <option value="mod-enter">Ctrl/⌘+Enter で送信</option>
                  </select>
                </label>
              </div>
            )}

            {tab === "display" && (
              <div className="panel">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={draft.darkMode}
                    onChange={(event) => setDraft({ ...draft, darkMode: event.target.checked })}
                  />
                  ダークモード
                </label>
                <label>
                  フォントサイズ {draft.fontSize}px
                  <input
                    type="range"
                    min={12}
                    max={22}
                    value={draft.fontSize}
                    onChange={(event) => setDraft({ ...draft, fontSize: Number(event.target.value) })}
                  />
                </label>
                <div className="update-settings">
                  <p className="hint">
                    {canCheckForUpdates()
                      ? `現在のバージョン ${appVersion || "確認中"}`
                      : "自動更新はデスクトップ版でのみ使えます"}
                  </p>
                  {updateStatus && <p className="hint">{updateStatus}</p>}
                  <div className="row">
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => void checkUpdates(true)}
                      disabled={updateBusy || !canCheckForUpdates()}
                    >
                      更新を確認
                    </button>
                    {availableUpdate && (
                      <button
                        type="button"
                        className="primary"
                        onClick={() => void installUpdate()}
                        disabled={updateBusy}
                      >
                        {availableUpdate.version} に更新
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            <footer>
              <button type="button" className="primary" onClick={() => void saveDraft()}>
                保存
              </button>
            </footer>
          </div>
        </div>
      )}
    </div>
  );
}
