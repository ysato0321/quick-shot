import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  IconAlert,
  IconCheck,
  IconClock,
  IconCopy,
  IconDoc,
  IconPaperclip,
  IconPlus,
  IconSend,
  IconSettings,
} from "./icons";
import { filesToAttachments } from "./lib/attachments";
import { cancelShot, isTauri, listMcpTools, listModels, loadSettings, runShot, saveSettings } from "./lib/backend";
import { validateAttachments } from "./lib/attachmentLimits";
import { droppedPathAttachments, droppedPaths } from "./lib/drag-drop-paths";
import { canFetchMcpTools, mergeListedTools } from "./lib/mcp-tools";
import { settingsEndpointError } from "./lib/endpoint-url";
import { modelSelectOptions, resolveReasoningEffort, resolveTheme } from "./lib/settings";
import { isSkillOnly, shotInputError } from "./lib/shot-messages";
import {
  defaultSettings,
  MAX_FILES,
  newId,
  type AttachmentPayload,
  type ResultCard,
  type Settings,
} from "./lib/types";
import {
  canCheckForUpdates,
  checkForAppUpdate,
  formatDownloadProgress,
  installAppUpdate,
  type AppUpdate,
} from "./lib/updater";
import SettingsView, { SettingsNav, type SettingsTab } from "./SettingsView";

const NO_SKILL_ERROR = "先にスキルを登録してください";

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
}

function cardTitle(card: ResultCard): string {
  const line = card.prompt.trim().split("\n")[0] || card.skillName;
  return line.length > 42 ? `${line.slice(0, 42)}…` : line;
}

export default function App() {
  const [settings, setSettings] = useState<Settings>(defaultSettings());
  const [ready, setReady] = useState(false);
  const [selectedSkillId, setSelectedSkillId] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [attachments, setAttachments] = useState<AttachmentPayload[]>([]);
  const [attachError, setAttachError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [cards, setCards] = useState<ResultCard[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tab, setTab] = useState<SettingsTab>("skills");
  const [draft, setDraft] = useState<Settings>(defaultSettings());
  const [editSkillId, setEditSkillId] = useState("");
  const [editMcpId, setEditMcpId] = useState("");
  const [modelsBusy, setModelsBusy] = useState(false);
  const [modelsError, setModelsError] = useState("");
  const [settingsSaveError, setSettingsSaveError] = useState("");
  const [apiConnected, setApiConnected] = useState(false);
  const [appVersion, setAppVersion] = useState("");
  const [availableUpdate, setAvailableUpdate] = useState<AppUpdate | null>(null);
  const [updateBannerOpen, setUpdateBannerOpen] = useState(false);
  const [updateStatus, setUpdateStatus] = useState("");
  const [updateBusy, setUpdateBusy] = useState(false);
  const [prefersDark, setPrefersDark] = useState(
    () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false,
  );
  const fileInput = useRef<HTMLInputElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const availableUpdateRef = useRef<AppUpdate | null>(null);
  const attachmentsRef = useRef<AttachmentPayload[]>([]);

  useEffect(() => {
    attachmentsRef.current = attachments;
  }, [attachments]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    // macOS の WKWebView は Finder からのファイルドロップを DOM に渡さない。
    // Tauri のネイティブイベントでパスを受け取り、既存の添付制限を通す。
    // ブラウザプレビューでは DOM のドロップイベントを使う。
    void import("@tauri-apps/api/webview")
      .then(({ getCurrentWebview }) =>
        getCurrentWebview().onDragDropEvent(({ payload }) => {
          if (payload.type === "drop") {
            setDragging(false);
            const paths = droppedPaths(payload);
            if (!paths) return;
            void addDroppedPaths(paths);
          } else if (payload.type === "enter" || payload.type === "over") {
            setDragging(true);
          } else if (payload.type === "leave") {
            setDragging(false);
          }
        }),
      )
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch((error: unknown) => {
        setAttachError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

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
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setPrefersDark(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const activeTheme = settingsOpen ? draft.theme : settings.theme;
  const activeFontSize = settingsOpen ? draft.fontSize : settings.fontSize;

  useEffect(() => {
    const resolved = resolveTheme(activeTheme, prefersDark);
    document.documentElement.dataset.theme = resolved;
    document.documentElement.dataset.themePref = activeTheme;
    document.documentElement.style.colorScheme = activeTheme === "system" ? "light dark" : activeTheme;
    document.documentElement.style.setProperty("--font-size", `${activeFontSize}px`);
  }, [activeTheme, activeFontSize, prefersDark]);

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

  useEffect(() => {
    if (settingsSaveError && !settingsEndpointError(draft)) {
      setSettingsSaveError("");
    }
  }, [draft, settingsSaveError]);

  const selectedSkill = useMemo(
    () => settings.skills.find((skill) => skill.id === selectedSkillId) ?? settings.skills[0],
    [settings.skills, selectedSkillId],
  );

  const runningCount = cards.filter((card) => card.status === "running").length;
  const model = selectedModel ?? (selectedSkill?.model || settings.defaultModel);
  const modelOptions = modelSelectOptions(settings.availableModels, model);
  const reasoningEffort = resolveReasoningEffort(settings, selectedSkill);

  async function persist(next: Settings): Promise<boolean> {
    const urlError = settingsEndpointError(next);
    if (urlError) {
      setSettingsSaveError(urlError);
      return false;
    }
    setSettingsSaveError("");
    const normalized = {
      ...next,
      fontSize: Math.min(22, Math.max(12, Number(next.fontSize) || 15)),
    };
    setSettings(normalized);
    setDraft(normalized);
    setSelectedModel(null);
    if (normalized.skills.length > 0) {
      setAttachError((current) => (current === NO_SKILL_ERROR ? "" : current));
    }
    await saveSettings(normalized);
    return true;
  }

  async function addFiles(list: FileList | File[]) {
    const files = Array.from(list);
    if (files.length === 0) return;
    const result = await filesToAttachments(files, attachmentsRef.current);
    if (result.error) {
      setAttachError(result.error);
      return;
    }
    setAttachError("");
    setAttachments((current) => [...current, ...result.attachments]);
  }

  async function addDroppedPaths(paths: string[]) {
    const result = await droppedPathAttachments(paths, attachmentsRef.current);
    if (result.error) {
      setAttachError(result.error);
      return;
    }
    setAttachError("");
    setAttachments((current) => [...current, ...result.attachments]);
  }

  async function send(nextPrompt = prompt, nextAttachments = attachments) {
    if (!selectedSkill) {
      setAttachError(NO_SKILL_ERROR);
      return;
    }
    const nextSettings: Settings = {
      ...settings,
      skills: settings.skills.map((skill) =>
        skill.id === selectedSkill.id ? { ...skill, model } : skill,
      ),
    };
    const shotId = newId();
    const request = {
      skillId: selectedSkill.id,
      prompt: nextPrompt,
      attachments: nextAttachments,
      model,
      reasoningEffort,
      shotId,
    };
    const inputError = shotInputError(selectedSkill.content, request);
    if (inputError) {
      setAttachError(inputError);
      return;
    }
    const attachmentError = validateAttachments(nextAttachments);
    if (attachmentError) {
      setAttachError(attachmentError);
      return;
    }
    void persist(nextSettings);
    const card: ResultCard = {
      id: newId(),
      skillName: selectedSkill.name,
      prompt: nextPrompt,
      status: "running",
      content: "",
      thinking: "",
      error: "",
      model,
      toolRounds: 0,
      toolTrace: [],
      request,
      createdAt: new Date().toISOString(),
      shotId,
    };
    setCards((current) => [card, ...current]);
    setPrompt("");
    setAttachments([]);
    setAttachError("");
    await executeCard(card.id, request, selectedSkill.name, nextSettings, shotId);
  }

  function cancelCard(shotId: string) {
    void cancelShot(shotId);
  }

  async function executeCard(
    id: string,
    request: ResultCard["request"],
    skillName: string,
    requestSettings: Settings = settings,
    shotId = newId(),
  ) {
    const runRequest = { ...request, shotId };
    setCards((current) =>
      current.map((card) =>
        card.id === id
          ? { ...card, status: "running", error: "", skillName, thinking: "", shotId, request: runRequest }
          : card,
      ),
    );
    try {
      const result = await runShot(runRequest, requestSettings, (event) => {
        if (event.type !== "reasoning" || !event.text) return;
        const text = event.text;
        setCards((current) =>
          current.map((card) =>
            card.id === id && card.status === "running" ? { ...card, thinking: card.thinking + text } : card,
          ),
        );
      });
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
      if (selectedSkill && isSkillOnly({ prompt: text, attachments })) {
        setAttachError("クリップボードに送信する内容がありません");
        return;
      }
      setPrompt(text);
      await send(text, attachments);
    } catch {
      setAttachError("クリップボードを読めませんでした");
    }
  }

  function onPromptKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    const mod = event.metaKey || event.ctrlKey;
    const sendPressed =
      (settings.sendKey === "enter" && !event.shiftKey && !mod) || (settings.sendKey === "mod-enter" && mod);
    if (!sendPressed) return;
    event.preventDefault();
    // 長押しのキーリピートで、空になった入力欄から続けて送らない
    if (event.repeat) return;
    void send();
  }

  function openSettings(nextTab?: SettingsTab) {
    const next = structuredClone(settings);
    setDraft(next);
    setEditSkillId(next.skills[0]?.id ?? "");
    setEditMcpId(next.mcpServers[0]?.id ?? "");
    setModelsError("");
    setSettingsSaveError("");
    setTab(nextTab ?? (next.skills.length === 0 ? "skills" : "api"));
    setSettingsOpen(true);
  }

  async function withRegisteredMcpTools(settings: Settings): Promise<Settings> {
    const mcpServers = [];
    for (const server of settings.mcpServers) {
      if (!canFetchMcpTools(server) || server.tools.length > 0) {
        mcpServers.push(server);
        continue;
      }
      try {
        const listed = await listMcpTools(server);
        mcpServers.push({ ...server, tools: mergeListedTools(server.tools, listed) });
      } catch {
        mcpServers.push(server);
      }
    }
    return { ...settings, mcpServers };
  }

  async function saveDraft(next: Settings = draft) {
    if (!(await persist(next))) return;
    if (!next.skills.some((skill) => skill.id === selectedSkillId)) {
      setSelectedSkillId(next.skills[0]?.id ?? "");
    }
  }

  async function closeSettings() {
    const next = await withRegisteredMcpTools(draft);
    if (!(await persist(next))) return;
    if (!next.skills.some((skill) => skill.id === selectedSkillId)) {
      setSelectedSkillId(next.skills[0]?.id ?? "");
    }
    setSettingsOpen(false);
  }

  async function fetchModels() {
    setModelsBusy(true);
    setModelsError("");
    try {
      const models = await listModels(draft.baseUrl, draft.apiKey);
      setDraft((current) => ({ ...current, availableModels: models }));
      setApiConnected(true);
    } catch (err: unknown) {
      setApiConnected(false);
      setModelsError(err instanceof Error ? err.message : String(err));
    } finally {
      setModelsBusy(false);
    }
  }

  if (!ready) {
    return <div className="boot">読み込み中…</div>;
  }

  const doneCards = cards.filter((card) => card.status === "done");
  const otherCards = cards.filter((card) => card.status !== "done");

  return (
    <div className="app">
      <div className="shell">
        <aside className="rail">
          {settingsOpen ? (
            <SettingsNav tab={tab} setTab={setTab} onBack={() => void closeSettings()} />
          ) : (
            <>
              <div className="rail-head">
                <span>SKILLS</span>
                <button type="button" className="icon-btn" onClick={() => openSettings("skills")} aria-label="スキルを管理">
                  <IconPlus size={16} />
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
                      onClick={() => {
                        setSelectedSkillId(skill.id);
                        setSelectedModel(null);
                      }}
                    >
                      <IconDoc size={16} />
                      <span>
                        <strong>{skill.name}</strong>
                      </span>
                      {skill.id === selectedSkill?.id && <i className="dot" />}
                    </button>
                  ))
                )}
              </div>
              <button type="button" className="settings-btn" onClick={() => openSettings()}>
                <IconSettings size={16} /> 設定
              </button>
            </>
          )}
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

          {settingsOpen ? (
            <SettingsView
              draft={draft}
              setDraft={setDraft}
              tab={tab}
              selectedSkillId={editSkillId}
              setSelectedSkillId={setEditSkillId}
              selectedMcpId={editMcpId}
              setSelectedMcpId={setEditMcpId}
              modelsBusy={modelsBusy}
              modelsError={modelsError}
              saveError={settingsSaveError}
              apiConnected={apiConnected}
              appVersion={appVersion}
              availableUpdate={availableUpdate}
              updateStatus={updateStatus}
              updateBusy={updateBusy}
              onFetchModels={() => void fetchModels()}
              onSave={(next) => void saveDraft(next)}
              onCheckUpdates={() => void checkUpdates(true)}
              onInstallUpdate={() => void installUpdate()}
            />
          ) : (
            <>
              <section
                className={`composer${dragging ? " dragging" : ""}`}
                onDragEnter={(event) => {
                  event.preventDefault();
                  setDragging(true);
                }}
                onDragOver={(event) => event.preventDefault()}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  if (!isTauri()) void addFiles(event.dataTransfer.files);
                }}
              >
                <div className="composer-card">
                  <div className="composer-toolbar">
                    <label className="skill-picker">
                      スキル
                      <span className="picker-control">
                        <IconDoc size={14} />
                        <select
                          value={selectedSkill?.id ?? ""}
                          onChange={(event) => {
                            setSelectedSkillId(event.target.value);
                            setSelectedModel(null);
                          }}
                          disabled={settings.skills.length === 0}
                        >
                          {settings.skills.length === 0 && <option value="">未登録</option>}
                          {settings.skills.map((skill) => (
                            <option key={skill.id} value={skill.id}>
                              {skill.name}
                            </option>
                          ))}
                        </select>
                      </span>
                    </label>
                    <label className="model-picker">
                      モデル
                      <span className="picker-control">
                        <select
                          aria-label="使用モデル"
                          value={model}
                          onChange={(event) => setSelectedModel(event.target.value)}
                          disabled={!selectedSkill}
                        >
                          {modelOptions.map((option) => (
                            <option key={option} value={option}>
                              {option}
                            </option>
                          ))}
                        </select>
                      </span>
                    </label>
                  </div>
                  <textarea
                    ref={promptRef}
                    value={prompt}
                    onChange={(event) => setPrompt(event.target.value)}
                    onKeyDown={onPromptKey}
                    placeholder={
                      settings.sendKey === "enter"
                        ? "入力して Enter で送信。Shift+Enter で改行。空のまま送るとスキルだけを実行します。"
                        : "入力して Ctrl/⌘+Enter で送信。空のまま送るとスキルだけを実行します。"
                    }
                  />
                  {attachments.length > 0 && (
                    <ul className="chips">
                      {attachments.map((file, index) => (
                        <li key={`${file.name}-${index}`}>
                          <IconDoc size={14} />
                          {file.name}
                          <small>{Math.max(1, Math.round(file.size / 1024))} KB</small>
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
                      className="ghost attach-btn"
                      onClick={() => fileInput.current?.click()}
                      disabled={attachments.length >= MAX_FILES}
                    >
                      <IconPaperclip size={14} /> 添付
                    </button>
                    <span className="hint">ファイルをドロップ / テキスト・画像・最大10ファイル・合計100 MBまで</span>
                    <div className="composer-actions">
                      <button type="button" className="ghost" onClick={() => void pasteAndSend()}>
                        <IconCopy size={14} /> ペーストして送信
                      </button>
                      <button type="button" className="primary" onClick={() => void send()}>
                        <IconSend size={14} /> 送信
                        <kbd>{settings.sendKey === "enter" ? "Enter" : "Ctrl+Enter"}</kbd>
                      </button>
                    </div>
                  </div>
                  {attachError && <p className="error-line">{attachError}</p>}
                </div>
              </section>

              <section className="results">
                <div className="results-head">
                  <h2>
                    結果 <span>{cards.length} 件</span>
                  </h2>
                  {runningCount > 0 && (
                    <span className="running-label">
                      <IconClock size={14} /> {runningCount} 件実行中
                    </span>
                  )}
                </div>
                {cards.length === 0 ? (
                  <div className="empty-cards">まだ実行結果はありません。同時に複数送れます。</div>
                ) : (
                  <div className="cards">
                    {doneCards[0] && (
                      <ResultCardView card={doneCards[0]} featured onRetry={executeCard} onCancel={cancelCard} />
                    )}
                    <div className="card-grid">
                      {otherCards.map((card) => (
                        <ResultCardView key={card.id} card={card} onRetry={executeCard} onCancel={cancelCard} />
                      ))}
                      {doneCards.slice(1).map((card) => (
                        <ResultCardView key={card.id} card={card} onRetry={executeCard} onCancel={cancelCard} />
                      ))}
                    </div>
                  </div>
                )}
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  );
}

function ResultCardView({
  card,
  featured,
  onRetry,
  onCancel,
}: {
  card: ResultCard;
  featured?: boolean;
  onRetry: (
    id: string,
    request: ResultCard["request"],
    skillName: string,
    settings?: Settings,
  ) => Promise<void>;
  onCancel: (shotId: string) => void;
}) {
  return (
    <article className={`card ${card.status}${featured ? " featured" : ""}`}>
      <header>
        <div className="card-title">
          <strong>{cardTitle(card)}</strong>
          <span>
            {card.skillName} / {card.model} / {formatTime(card.createdAt)}
          </span>
        </div>
        <div className="card-actions">
          {card.status === "done" && (
            <>
              <span className="pill ok">
                <IconCheck size={12} /> 完了
              </span>
              <button
                type="button"
                className="ghost"
                onClick={() => void navigator.clipboard.writeText(card.content)}
              >
                <IconCopy size={14} /> コピー
              </button>
            </>
          )}
          {card.status === "running" && (
            <>
              <span className="pill run">
                <IconClock size={12} /> 実行中
              </span>
              <button type="button" className="ghost" onClick={() => onCancel(card.shotId)}>
                キャンセル
              </button>
            </>
          )}
          {card.status === "error" && (
            <>
              <span className="pill bad">
                <IconAlert size={12} /> エラー
              </span>
              <button
                type="button"
                className="ghost"
                onClick={() => void onRetry(card.id, card.request, card.skillName)}
              >
                再試行
              </button>
            </>
          )}
        </div>
      </header>
      {card.status === "running" &&
        (card.thinking ? (
          <div className="thinking">
            <p className="muted">モデルが思考中に返した内容です（最終応答には含めず、コピーされません）</p>
            <p className="thinking-text">{card.thinking}</p>
          </div>
        ) : (
          <p className="muted">応答を待っています…</p>
        ))}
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
  );
}
