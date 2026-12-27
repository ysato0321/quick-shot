export type DownloadEvent =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

export type AppUpdate = {
  version: string;
  currentVersion: string;
  body?: string;
  downloadAndInstall: (onEvent?: (event: DownloadEvent) => void) => Promise<void>;
  close: () => Promise<void>;
};

export function canCheckForUpdates(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function checkForAppUpdate(): Promise<AppUpdate | null> {
  if (!canCheckForUpdates()) return null;
  const { check } = await import("@tauri-apps/plugin-updater");
  return check();
}

export async function installAppUpdate(
  update: AppUpdate,
  onEvent?: (event: DownloadEvent) => void,
): Promise<void> {
  const { relaunch } = await import("@tauri-apps/plugin-process");
  await update.downloadAndInstall(onEvent);
  await relaunch();
}

export function formatDownloadProgress(downloaded: number, total?: number): string {
  if (!total || total <= 0) {
    return `${downloaded} B`;
  }
  const percent = Math.min(100, Math.round((downloaded / total) * 100));
  return `${percent}%`;
}
