import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { getVersion } from "@tauri-apps/api/app";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "./api";
import { TunnelStatusView, VaultTab, type VaultFilter, type VaultMeta } from "./VaultTab";
import {
  defaultTunnel,
  type Settings,
  type DetectedSetup,
  type EnvVar,
  type SshKeyInfo,
  type GithubKey,
  type DeployStatus,
  type ServerConfig,
  type TunnelConfig,
  type TunnelStatus,
  type WslDistro,
  type GitSigningStatus,
  type GitSigningTest,
} from "./types";

type Tab = "env" | "password" | "ssh";
type SettingsCategory =
  | "general"
  | "github"
  | "vault"
  | "tunnel"
  | "servers"
  | "update";

const VaultView = VaultTab;

const ICONS = {
  env: "M14 3H6v18h12V7l-4-4zM14 3v4h4M9 12h6M9 16h6",
  ssh: "M4 5h16v14H4zM7 9l3 3-3 3M13 15h4",
  key: "M14 10a4 4 0 1 0-3.5 4L9 15.5H7v2H5v2H3v-3l7.1-7.1M15 8h.01",
  all: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  favorite: "M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6-5.4-3-5.4 3 1.1-6-4.5-4.2 6.1-.8z",
  note: "M5 3h14v18H5zM9 8h6M9 12h6M9 16h3",
  card: "M3 6h18v12H3zM3 10h18M7 15h3",
  identity: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5",
  tag: "M3 12V3h9l9 9-9 9zM8 8h.01",
  folder: "M3 6h6l2 2h10v11H3z",
  settings: "M4 6h10M18 6h2M4 12h2M10 12h10M4 18h12M16 4v4M8 10v4M18 16v4",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  eyeOff: "M3 3l18 18M10 5.2A10 10 0 0 1 12 5c6.5 0 10 7 10 7a18 18 0 0 1-3 3.8M6.2 6.5C3.5 8.4 2 12 2 12s3.5 7 10 7a10 10 0 0 0 4-.8",
  copy: "M9 9h11v11H9zM5 15H4V4h11v1",
  close: "M6 6l12 12M18 6L6 18",
  plus: "M12 5v14M5 12h14",
  refresh: "M20 11a8 8 0 1 0-2 5.5M20 4v7h-7",
} as const;

function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

function Help({ children }: { children: ReactNode }) {
  return (
    <details className="help">
      <summary aria-label="ヘルプ" title="ヘルプ">?</summary>
      <div>{children}</div>
    </details>
  );
}

function LogPanel({ lines }: { lines: string[] }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [lines]);
  return (
    <footer className="log" ref={ref} aria-label="ログ">
      {lines.map((l, i) => (
        <div key={i}>{l}</div>
      ))}
    </footer>
  );
}

function isEditing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLInputElement) {
    return !["checkbox", "radio", "button"].includes(target.type);
  }
  return target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
}

const VAULT_CATEGORIES: {
  kind: VaultFilter["kind"];
  label: string;
  icon: keyof typeof ICONS;
}[] = [
  { kind: "all", label: "すべての項目", icon: "all" },
  { kind: "favorite", label: "お気に入り", icon: "favorite" },
  { kind: "login", label: "ログイン", icon: "key" },
  { kind: "note", label: "セキュアノート", icon: "note" },
  { kind: "card", label: "カード", icon: "card" },
  { kind: "identity", label: "ID情報", icon: "identity" },
  { kind: "trash", label: "ゴミ箱", icon: "trash" },
];

function NavItem({
  icon,
  label,
  active,
  shortcut,
  onClick,
}: {
  icon: keyof typeof ICONS;
  label: string;
  active?: boolean;
  shortcut?: string;
  onClick: () => void;
}) {
  return (
    <button
      className={`nav-item${active ? " selected" : ""}`}
      aria-current={active ? "page" : undefined}
      title={shortcut ? `${label}（${shortcut}）` : label}
      onClick={onClick}
    >
      <Icon name={icon} />
      <span>{label}</span>
    </button>
  );
}

function mergeDetected(base: Settings, d: DetectedSetup): Settings {
  const servers = [...base.servers];
  for (const sv of d.servers) {
    if (!servers.some((s) => s.name === sv.name)) servers.push(sv);
  }
  const envFilePaths = [...(base.env_file_paths ?? [])];
  for (const f of d.env_file_paths ?? []) {
    if (!envFilePaths.includes(f)) envFilePaths.push(f);
  }
  return {
    ...base,
    age_key_path: d.age_key_path || base.age_key_path,
    ssh_dir: d.ssh_dir || base.ssh_dir,
    env_file_paths: envFilePaths,
    servers,
  };
}

function fileLabel(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.slice(-2).join("/");
}

type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "latest" }
  | { kind: "available"; update: Update }
  | { kind: "downloading"; version: string; percent: number | null }
  | { kind: "installing"; version: string }
  | { kind: "error"; message: string };

function useLog() {
  const [lines, setLines] = useState<string[]>([]);
  const log = useCallback((msg: string) => {
    const t = new Date().toLocaleTimeString("ja-JP");
    setLines((prev) => [...prev.slice(-99), `[${t}] ${msg}`]);
  }, []);
  return { lines, log };
}

export default function App() {
  const [tab, setTab] = useState<Tab>("env");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [tunnelState, setTunnelState] = useState<string>("");
  const [vaultReady, setVaultReady] = useState<boolean | null>(null);
  const [tunnelKind, setTunnelKind] = useState<TunnelStatus["state"] | "">("");
  const [vaultFilter, setVaultFilter] = useState<VaultFilter>({ kind: "all" });
  const [vaultMeta, setVaultMeta] = useState<VaultMeta | null>(null);

  useEffect(() => {
    const refreshStatus = async () => {
      try {
        const t = await api.tunnelStatus();
        setTunnelState((prev) => (prev === t.message ? prev : t.message));
        setTunnelKind((prev) => (prev === t.state ? prev : t.state));
      } catch {
        /* 状態取得の失敗は表示しない */
      }
      try {
        const v = await api.vaultStatus();
        const ready = Boolean(v.server_url) && v.has_api_key;
        setVaultReady((prev) => (prev === ready ? prev : ready));
      } catch {
        setVaultReady(null);
      }
    };
    refreshStatus();
    const id = setInterval(refreshStatus, 10000);
    return () => clearInterval(id);
  }, [tab]);
  useEffect(() => {
    if (!settingsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSettingsOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen]);
  const [appVersion, setAppVersion] = useState<string>("");
  const [updateState, setUpdateState] = useState<UpdateState>({ kind: "idle" });
  const { lines, log } = useLog();

  const checkForUpdate = useCallback(
    async (manual: boolean) => {
      setUpdateState({ kind: "checking" });
      try {
        const update = await check();
        if (update) {
          setUpdateState({ kind: "available", update });
          log(`新しいバージョン ${update.version} があります`);
        } else {
          setUpdateState({ kind: "latest" });
          if (manual) log("最新版です");
        }
      } catch (e) {
        setUpdateState({ kind: "error", message: String(e) });
        if (manual) log(`アップデート確認に失敗: ${e}`);
      }
    },
    [log],
  );

  const installUpdate = useCallback(async () => {
    if (updateState.kind !== "available") return;
    const update = updateState.update;
    let downloaded = 0;
    let total: number | null = null;
    try {
      setUpdateState({ kind: "downloading", version: update.version, percent: null });
      log(`バージョン ${update.version} をダウンロード中…`);
      await update.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? null;
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          setUpdateState({
            kind: "downloading",
            version: update.version,
            percent: total ? Math.min(100, Math.round((downloaded / total) * 100)) : null,
          });
        } else if (event.event === "Finished") {
          setUpdateState({ kind: "installing", version: update.version });
        }
      });
      log("更新を適用しました。再起動します");
      await relaunch();
    } catch (e) {
      setUpdateState({ kind: "error", message: String(e) });
      log(`更新に失敗: ${e}`);
    }
  }, [updateState, log]);

  useEffect(() => {
    (async () => {
      try {
        const s = await api.getSettings();
        if ((s.env_file_paths ?? []).length === 0) {
          // 初回起動: WSL の中から設定候補を探して埋めておく
          try {
            const d = await api.detectSetup();
            const merged = mergeDetected(s, d);
            if (merged.env_file_paths.length > 0) {
              setSettings(await api.saveSettings(merged));
              for (const n of d.notes) log(n);
              log("設定を自動検出しました。env編集で確認してください");
              return;
            }
          } catch {
            /* 検出できなければ手動設定へ */
          }
        }
        setSettings(s);
      } catch (e) {
        log(`設定の読み込みに失敗: ${e}`);
      }
    })();
    getVersion().then(setAppVersion).catch(() => {});
    checkForUpdate(false);
  }, [log, checkForUpdate]);

  const showVault = useCallback((filter: VaultFilter) => {
    setVaultFilter(filter);
    setTab("password");
  }, []);

  const handleVaultMeta = useCallback((meta: VaultMeta) => {
    setVaultMeta((prev) => (JSON.stringify(prev) === JSON.stringify(meta) ? prev : meta));
  }, []);

  // 選択中のフォルダが削除されたら「すべての項目」へ戻す
  const prevFolders = useRef<VaultMeta["folders"]>([]);
  useEffect(() => {
    const prev = prevFolders.current;
    const next = vaultMeta?.folders ?? [];
    prevFolders.current = next;
    if (!vaultMeta?.unlocked || next.length === 0) return;
    setVaultFilter((f) =>
      f.kind === "folder" &&
      prev.some((x) => x.id === f.value) &&
      !next.some((x) => x.id === f.value)
        ? { kind: "all" }
        : f,
    );
  }, [vaultMeta]);

  // Ctrl+1〜4 でメニュー切替（入力中とモーダル表示中は何もしない）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (!["1", "2", "3", "4"].includes(e.key)) return;
      if (isEditing(e.target) || document.querySelector(".modal-overlay")) return;
      e.preventDefault();
      if (e.key === "4") {
        setSettingsOpen(true);
        return;
      }
      setSettingsOpen(false);
      setTab(e.key === "1" ? "env" : e.key === "2" ? "password" : "ssh");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (settingsOpen && settings) {
    return (
      <div className="app">
        <SettingsScreen
          settings={settings}
          setSettings={setSettings}
          log={log}
          appVersion={appVersion}
          updateState={updateState}
          onCheckUpdate={() => checkForUpdate(true)}
          onInstallUpdate={installUpdate}
          onClose={() => setSettingsOpen(false)}
          tunnelState={tunnelState}
          vaultReady={vaultReady}
          logLines={lines}
        />
      </div>
    );
  }

  const vaultActive = (kind: VaultFilter["kind"], value?: string) =>
    tab === "password" && vaultFilter.kind === kind && vaultFilter.value === value;

  return (
    <div className="app">
      <aside className="sidebar">
        <h1 className="brand">
          <span className="brand-mark">
            <Icon name="key" />
          </span>
          <span>
            kagiya<small>鍵屋</small>
          </span>
        </h1>

        <nav className="side-scroll">
          <h2>メニュー</h2>
          <NavItem icon="env" label="env編集" shortcut="Ctrl+1" active={tab === "env"} onClick={() => setTab("env")} />
          <NavItem icon="ssh" label="SSH鍵" shortcut="Ctrl+3" active={tab === "ssh"} onClick={() => setTab("ssh")} />

          <h2>パスワード</h2>
          {VAULT_CATEGORIES.map((c) => (
            <NavItem
              key={c.kind}
              icon={c.icon}
              label={c.label}
              shortcut={c.kind === "all" ? "Ctrl+2" : undefined}
              active={vaultActive(c.kind)}
              onClick={() => showVault({ kind: c.kind })}
            />
          ))}

          {!vaultMeta?.unlocked ? (
            <p className="side-note">
              {vaultMeta ? "タグ・フォルダ: ロック中" : "タグ・フォルダは接続後に表示"}
            </p>
          ) : (
            <>
              <h3>タグ</h3>
              {vaultMeta.tags.length === 0 && <p className="side-note">なし</p>}
              {vaultMeta.tags.map((tag) => (
                <NavItem
                  key={tag}
                  icon="tag"
                  label={tag}
                  active={vaultActive("tag", tag)}
                  onClick={() => showVault({ kind: "tag", value: tag })}
                />
              ))}
              <h3>フォルダ</h3>
              {vaultMeta.folders.length === 0 && <p className="side-note">なし</p>}
              {vaultMeta.folders.map((folder) => (
                <NavItem
                  key={folder.id}
                  icon="folder"
                  label={folder.name}
                  active={vaultActive("folder", folder.id)}
                  onClick={() => showVault({ kind: "folder", value: folder.id })}
                />
              ))}
            </>
          )}
        </nav>

        <div className="side-bottom">
          <NavItem icon="settings" label="設定" shortcut="Ctrl+4" onClick={() => setSettingsOpen(true)} />
          <div className="side-status">
            {tunnelState && (
              <div className="status-line" title={`SSHトンネル: ${tunnelState}`}>
                <span className={`dot ${tunnelKind}`} />
                <span>トンネル: {tunnelState}</span>
              </div>
            )}
            {vaultReady !== null && (
              <div className="status-line">
                <span className={`dot ${vaultReady ? "connected" : ""}`} />
                <span>vault: {vaultReady ? "登録済み" : "未登録（設定）"}</span>
              </div>
            )}
            {appVersion && <div>バージョン {appVersion}</div>}
          </div>
          {updateState.kind === "available" && (
            <div className="update">
              <span>新しいバージョン {updateState.update.version}</span>
              <button className="primary" onClick={installUpdate}>今すぐ更新</button>
            </div>
          )}
          {updateState.kind === "downloading" && (
            <div className="update">
              {updateState.version} をダウンロード中…
              {updateState.percent !== null ? ` ${updateState.percent}%` : ""}
            </div>
          )}
          {updateState.kind === "installing" && (
            <div className="update">{updateState.version} をインストール中…</div>
          )}
        </div>
      </aside>

      <div className="content">
        <main className={tab === "password" ? "main-vault" : ""}>
          {tab === "env" && settings && (
            <EnvTab settings={settings} setSettings={setSettings} log={log} />
          )}
          {tab === "password" && (
            <VaultView
              settings={settings}
              log={log}
              vaultFilter={vaultFilter}
              onVaultMeta={handleVaultMeta}
            />
          )}
          {tab === "ssh" && <SshTab settings={settings} log={log} />}
        </main>
        <LogPanel lines={lines} />
      </div>
    </div>
  );
}

interface EnvFileSnapshot {
  vars: EnvVar[];
  original: Map<string, string>;
  shown: Set<string>;
  meta: string;
  prUrl: string;
  prAvailable: boolean;
  prReason: string;
  repoRel: string;
}

function snapshotDirty(s: EnvFileSnapshot): boolean {
  if (s.vars.some((v) => s.original.get(v.name) !== v.value)) return true;
  return [...s.original.keys()].some((n) => !s.vars.some((v) => v.name === n));
}

function EnvTab({
  settings,
  setSettings,
  log,
}: {
  settings: Settings;
  setSettings: (s: Settings) => void;
  log: (m: string) => void;
}) {
  const files = settings.env_file_paths ?? [];
  const [selected, setSelected] = useState<string>("");
  const [vars, setVars] = useState<EnvVar[]>([]);
  const [original, setOriginal] = useState<Map<string, string>>(new Map());
  const [shown, setShown] = useState<Set<string>>(new Set());
  const [meta, setMeta] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [prUrl, setPrUrl] = useState("");
  const [prAvailable, setPrAvailable] = useState(false);
  const [prReason, setPrReason] = useState("");
  const [repoRel, setRepoRel] = useState("");
  const [deploy, setDeploy] = useState<DeployStatus | null>(null);
  const newNameRef = useRef<HTMLInputElement>(null);
  const newPathRef = useRef<HTMLInputElement>(null);
  const cacheRef = useRef<Map<string, EnvFileSnapshot>>(new Map());
  const distroRef = useRef<HTMLSelectElement>(null);
  const [distros, setDistros] = useState<WslDistro[]>([]);

  useEffect(() => {
    api.wslListDistros().then(setDistros).catch(() => {});
  }, []);

  useEffect(() => {
    if (files.length > 0 && !files.includes(selected)) {
      setSelected(files[0]);
    }
    if (files.length === 0 && selected) {
      setSelected("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files.join("\n")]);

  const takeSnapshot = (): EnvFileSnapshot => ({
    vars,
    original,
    shown,
    meta,
    prUrl,
    prAvailable,
    prReason,
    repoRel,
  });
  const applySnapshot = (s: EnvFileSnapshot) => {
    setVars(s.vars);
    setOriginal(s.original);
    setShown(s.shown);
    setMeta(s.meta);
    setPrUrl(s.prUrl);
    setPrAvailable(s.prAvailable);
    setPrReason(s.prReason);
    setRepoRel(s.repoRel);
  };

  const loadFile = async (file: string) => {
    setBusy(true);
    try {
      const r = await api.envLoad(file);
      const snap: EnvFileSnapshot = {
        vars: r.vars,
        original: new Map(r.vars.map((v) => [v.name, v.value])),
        shown: new Set(),
        meta: r.repo_path
          ? `リポジトリ: ${r.repo_path} / ${r.repo_rel} / ブランチ: ${r.branch} / リモート: ${r.remote || "(なし)"}${r.dirty ? " / 未コミットの変更あり" : ""}`
          : "gitリポジトリの外のファイルです（編集と保存のみできます）",
        prUrl: cacheRef.current.get(file)?.prUrl ?? "",
        prAvailable: r.pr_available,
        prReason: r.pr_reason,
        repoRel: r.repo_rel,
      };
      cacheRef.current.set(file, snap);
      applySnapshot(snap);
      log(`${fileLabel(file)} を読み込みました（${r.vars.length}変数）`);
    } catch (e) {
      log(`読み込み失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const selectFile = (file: string) => {
    if (file === selected) return;
    if (selected) cacheRef.current.set(selected, takeSnapshot());
    setSelected(file);
    setDeploy(null);
    const cached = cacheRef.current.get(file);
    if (cached) {
      applySnapshot(cached);
    } else {
      setVars([]);
      setOriginal(new Map());
      setShown(new Set());
      setMeta("");
      setPrUrl("");
      setPrAvailable(false);
      setPrReason("");
      setRepoRel("");
      loadFile(file);
    }
  };

  const persistFiles = async (nextFiles: string[]) => {
    const latest = await api.getSettings().catch(() => settings);
    const next: Settings = { ...latest, env_file_paths: nextFiles };
    setSettings(await api.saveSettings(next));
  };

  const addFile = async (path: string) => {
    const p = path.trim();
    if (!p) return;
    if (files.includes(p)) {
      log("そのファイルは既に登録されています");
      selectFile(p);
      return;
    }
    try {
      await persistFiles([...files, p]);
      log(`envファイルを追加しました: ${p}`);
      setSelected(p);
      loadFile(p);
    } catch (e) {
      log(`envファイルの追加に失敗: ${e}`);
    }
  };

  const addTypedPath = async () => {
    const input = newPathRef.current;
    if (!input) return;
    let path = input.value.trim();
    // 先頭の「/」が1個ならWSLのLinuxパス（「//」はUNCとして扱う）
    if (/^\/(?!\/)/.test(path)) {
      setBusy(true);
      try {
        const distro = distroRef.current?.value || null;
        path = (await api.wslConvertPath(path, distro)).windows_path;
      } catch (e) {
        log(`パスの変換に失敗: ${e}`);
        return;
      } finally {
        setBusy(false);
      }
    }
    input.value = "";
    await addFile(path);
  };

  const pickFile = async () => {
    const p = await openDialog({
      directory: false,
      multiple: false,
      filters: [{ name: "暗号化env", extensions: ["env"] }],
    });
    if (typeof p === "string") await addFile(p);
  };

  const scanDir = async () => {
    const dir = await openDialog({ directory: true, multiple: false });
    if (typeof dir !== "string") return;
    try {
      const found = await api.envScanDir(dir);
      const merged = [...files];
      for (const f of found) {
        if (!merged.includes(f)) merged.push(f);
      }
      if (merged.length === files.length) {
        log("そのフォルダに *.sops.env が見つかりませんでした");
        return;
      }
      await persistFiles(merged);
      log(`暗号化envファイルを${merged.length - files.length}件追加しました`);
    } catch (e) {
      log(`envファイルの検索に失敗: ${e}`);
    }
  };

  const removeFile = async (file: string) => {
    try {
      await persistFiles(files.filter((f) => f !== file));
      cacheRef.current.delete(file);
      log(`登録を解除しました: ${file}（ファイル自体は消えません）`);
      if (selected === file) {
        setVars([]);
        setOriginal(new Map());
        setMeta("");
        setPrUrl("");
      }
    } catch (e) {
      log(`登録解除に失敗: ${e}`);
    }
  };

  const detect = async () => {
    try {
      const d = await api.detectSetup();
      const latest = await api.getSettings().catch(() => settings);
      const merged = mergeDetected(latest, d);
      setSettings(await api.saveSettings(merged));
      for (const n of d.notes) log(n);
    } catch (e) {
      log(`自動検出に失敗: ${e}`);
    }
  };

  const load = async () => {
    if (selected) await loadFile(selected);
  };

  const changedNames = vars
    .filter((v) => original.get(v.name) !== v.value)
    .map((v) => v.name);
  const deletedNames = [...original.keys()].filter(
    (n) => !vars.some((v) => v.name === n),
  );
  const dirty = changedNames.length > 0 || deletedNames.length > 0;

  const save = async () => {
    setBusy(true);
    try {
      const changed = await api.envSave(selected, vars);
      log(
        `${fileLabel(selected)} を再暗号化して保存しました（変更: ${changed.join(", ") || "なし"}）`,
      );
      await loadFile(selected);
    } catch (e) {
      log(`保存失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const createPr = async () => {
    setBusy(true);
    try {
      const label = repoRel || fileLabel(selected);
      const url = await api.envCreatePr(
        selected,
        `chore(secrets): ${label}を更新（kagiya）`,
        `kagiya（鍵屋）から暗号化env（${label}）を更新しました。変更した変数名はPRの差分で確認できます（値は暗号化されています）。`,
      );
      setPrUrl(url);
      log(`PRを作成しました: ${url}`);
    } catch (e) {
      log(`PR作成失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const checkDeploy = async () => {
    try {
      const d = await api.deployStatus(selected);
      setDeploy(d);
      log(`デプロイ状態: ${d.state} ${d.conclusion}`);
    } catch (e) {
      log(`デプロイ確認失敗: ${e}`);
    }
  };

  const dirtyFiles = new Set<string>();
  for (const f of files) {
    const snap = f === selected ? takeSnapshot() : cacheRef.current.get(f);
    if (snap && snapshotDirty(snap)) dirtyFiles.add(f);
  }

  return (
    <section className="page env-page">
      <header className="page-head">
        <h2>env編集</h2>
        <div className="row">
          <button onClick={pickFile} disabled={busy}>
            <Icon name="plus" />ファイルを追加
          </button>
          <button onClick={scanDir} disabled={busy}>フォルダから追加</button>
          <button onClick={detect} disabled={busy} title="WSL内の設定と暗号化envを探します">
            WSLから自動検出
          </button>
        </div>
      </header>

      <details className="path-add">
        <summary>パスを入力して追加</summary>
        <div className="row">
          <input
            ref={newPathRef}
            className="grow"
            aria-label="暗号化envファイルのパス"
            placeholder="例: /home/you/my-app/app.sops.env（UNC・Windowsパスも可）"
          />
          <select
            ref={distroRef}
            aria-label="Linuxパスのディストリビューション"
            title="/ で始まるパスに使うWSLディストリビューション"
            disabled={distros.length === 0}
          >
            <option value="">{distros.length === 0 ? "WSLなし" : "既定のWSL"}</option>
            {distros.map((d) => (
              <option key={d.name} value={d.name}>{d.name}</option>
            ))}
          </select>
          <button onClick={addTypedPath} disabled={busy}>
            追加
          </button>
        </div>
      </details>

      <div className="env-layout">
        <div className="file-list">
          {files.length === 0 && <p className="hint">ファイルを追加してください。</p>}
          {files.map((f) => (
            <div key={f} className={`file-item${f === selected ? " selected" : ""}`}>
              <button className="file-main" onClick={() => selectFile(f)} disabled={busy} title={f}>
                <span className="file-label">
                  <span className="truncate">{fileLabel(f)}</span>
                  {dirtyFiles.has(f) && <span className="unsaved-dot" title="未保存" />}
                </span>
                <span className="file-path truncate">{f}</span>
              </button>
              <button
                className="icon-button"
                onClick={() => removeFile(f)}
                disabled={busy}
                title="登録解除（ファイルは消えません）"
                aria-label={`${fileLabel(f)} の登録解除`}
              >
                <Icon name="close" />
              </button>
            </div>
          ))}
        </div>

        {selected && (
          <div className="env-editor">
            <div className="editor-head">
              <div className="editor-title">
                <strong className="truncate" title={selected}>{fileLabel(selected)}</strong>
                {dirty && <span className="badge">未保存</span>}
              </div>
              <div className="row">
                <button className="primary" onClick={save} disabled={busy || !dirty} title="再暗号化して保存">
                  保存
                </button>
                <button onClick={load} disabled={busy}>読み込む</button>
                <button
                  onClick={createPr}
                  disabled={busy || !prAvailable}
                  title={prAvailable ? "" : prReason}
                >
                  PRを作成
                </button>
                <button onClick={checkDeploy} disabled={busy || !prAvailable}>
                  デプロイ確認
                </button>
              </div>
            </div>

            {dirty && (
              <p className="dirty wrap">
                変更: {[...changedNames, ...deletedNames.map((n) => `${n}(削除)`)].join(", ")}
              </p>
            )}
            {!prAvailable && prReason && <p className="hint wrap">{prReason}</p>}
            {meta && <p className="meta wrap">{meta}</p>}
            {prUrl && (
              <p className="meta wrap">
                PR:{" "}
                <a
                  href="#"
                  onClick={(e) => {
                    e.preventDefault();
                    openUrl(prUrl);
                  }}
                >
                  {prUrl}
                </a>
              </p>
            )}
            {deploy && (
              <p className="meta wrap">
                最新デプロイ: {deploy.state} / {deploy.conclusion}（{deploy.created_at}）
              </p>
            )}

            {vars.length > 0 && (
              <div className="var-list">
                {vars.map((v, i) => {
                  const isChanged = original.get(v.name) !== v.value;
                  const isShown = shown.has(v.name);
                  return (
                    <div key={v.name} className={`var-row${isChanged ? " changed" : ""}`}>
                      <span className="var-name" title={v.name}>{v.name}</span>
                      <input
                        aria-label={v.name}
                        type={isShown ? "text" : "password"}
                        value={v.value}
                        onChange={(e) => {
                          const next = [...vars];
                          next[i] = { ...v, value: e.target.value };
                          setVars(next);
                        }}
                      />
                      <span className="var-actions">
                        <button
                          className="icon-button"
                          title={isShown ? "隠す" : "表示"}
                          aria-label={`${v.name} を${isShown ? "隠す" : "表示"}`}
                          onClick={() => {
                            const next = new Set(shown);
                            if (isShown) next.delete(v.name);
                            else next.add(v.name);
                            setShown(next);
                          }}
                        >
                          <Icon name={isShown ? "eyeOff" : "eye"} />
                        </button>
                        <button
                          className="icon-button danger"
                          title="削除"
                          aria-label={`${v.name} を削除`}
                          onClick={() => setVars(vars.filter((x) => x.name !== v.name))}
                        >
                          <Icon name="trash" />
                        </button>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="row">
              <input ref={newNameRef} className="grow" placeholder="新しい変数名（例: NEW_API_KEY）" />
              <button
                onClick={() => {
                  const name = newNameRef.current?.value.trim() ?? "";
                  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
                    log("変数名の形式が正しくありません");
                    return;
                  }
                  if (vars.some((v) => v.name === name)) {
                    log("その変数名は既にあります");
                    return;
                  }
                  setVars([...vars, { name, value: "" }]);
                  if (newNameRef.current) newNameRef.current.value = "";
                }}
              >
                変数を追加
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function GitSigningPanel({
  distros,
  windowsKeys,
  wslKeys,
  log,
}: {
  distros: WslDistro[];
  windowsKeys: SshKeyInfo[];
  wslKeys: Record<string, SshKeyInfo[]>;
  log: (m: string) => void;
}) {
  const [target, setTarget] = useState("windows");
  const [status, setStatus] = useState<GitSigningStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const [keyId, setKeyId] = useState("");
  const [result, setResult] = useState<GitSigningTest | null>(null);
  const [busy, setBusy] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  // 対象を切り替えた後に届いた古い応答は捨てる
  const targetRef = useRef(target);

  const loadStatus = async (t: string) => {
    setStatusError("");
    try {
      const s = await api.gitSigningStatus(t);
      if (targetRef.current !== t) return;
      setStatus(s);
      if (emailRef.current && !emailRef.current.value) emailRef.current.value = s.user_email;
    } catch (e) {
      if (targetRef.current !== t) return;
      setStatus(null);
      setStatusError(String(e));
      log(`署名設定の取得失敗: ${e}`);
    }
  };

  useEffect(() => {
    loadStatus(targetRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const changeTarget = (t: string) => {
    targetRef.current = t;
    setTarget(t);
    setStatus(null);
    setKeyId("");
    setResult(null);
    if (emailRef.current) emailRef.current.value = "";
    loadStatus(t);
  };

  const distro = target.startsWith("wsl:") ? target.slice(4) : null;
  const ownKeys = distro ? (wslKeys[distro] ?? []) : windowsKeys;
  const otherKeys = distro ? windowsKeys : [];
  const idOf = (k: SshKeyInfo) => `${k.source}:${k.key_path}`;
  const usable = [...ownKeys, ...otherKeys].filter((k) => k.has_private);
  const selected =
    usable.find((k) => idOf(k) === keyId) ??
    usable.find((k) => k.key_path === status?.signing_key) ??
    usable[0];

  const run = async (label: string, action: (t: string) => Promise<void>) => {
    setBusy(true);
    setResult(null);
    try {
      await action(target);
    } catch (e) {
      setResult({ ok: false, message: `${label}に失敗: ${e}` });
      log(`${label}に失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const apply = () => {
    const email = emailRef.current?.value.trim() ?? "";
    if (!selected) return;
    if (!email.includes("@")) {
      setResult({ ok: false, message: "メールアドレスを入力してください" });
      return;
    }
    run("署名の設定", async (t) => {
      let keyPath = selected.key_path;
      if (distro && selected.source === "windows") {
        keyPath = (await api.wslConvertPath(keyPath, distro)).linux_path;
      }
      setStatus(await api.gitSigningApply(t, keyPath, selected.public_key, email));
      setResult({ ok: true, message: "署名を設定しました" });
      log(`Git署名を設定しました（${t}）`);
    });
  };

  const remove = () =>
    run("署名の解除", async (t) => {
      setStatus(await api.gitSigningRemove(t));
      setResult({ ok: true, message: "署名を解除しました" });
      log(`Git署名を解除しました（${t}）`);
    });

  const test = () =>
    run("テスト署名", async (t) => {
      const r = await api.gitSigningTest(t);
      setResult(r);
      log(`テスト署名${r.ok ? "成功" : "失敗"}（${t}）: ${r.message}`);
    });

  const openSigningKeyPage = async () => {
    if (!selected) return;
    try {
      await navigator.clipboard.writeText(selected.public_key);
      log("公開鍵をコピーしました。Key type は Signing Key を選んでください");
      await openUrl("https://github.com/settings/ssh/new");
    } catch (e) {
      log(`GitHubの登録画面を開けません: ${e}`);
    }
  };

  const keyOption = (k: SshKeyInfo) => (
    <option key={idOf(k)} value={idOf(k)} disabled={!k.has_private}>
      {k.name}
      {k.has_private ? "" : "（秘密鍵なし）"}
    </option>
  );

  const ready = Boolean(status?.git_available) && !busy;
  const sshFormat = status?.format === "ssh";

  return (
    <>
      <div className="section-head">
        <h3>Gitコミット署名</h3>
        <button
          className="icon-button"
          onClick={() => loadStatus(target)}
          disabled={busy}
          title="再読込"
          aria-label="署名設定を再読込"
        >
          <Icon name="refresh" />
        </button>
      </div>
      <div className="sign-panel">
        <div className="sign-fields">
          <label>
            対象
            <select value={target} onChange={(e) => changeTarget(e.target.value)} disabled={busy}>
              <option value="windows">Windows</option>
              {distros.map((d) => (
                <option key={d.name} value={`wsl:${d.name}`}>WSL（{d.name}）</option>
              ))}
            </select>
          </label>
          <label>
            鍵
            <select
              value={selected ? idOf(selected) : ""}
              onChange={(e) => setKeyId(e.target.value)}
              disabled={busy || !selected}
            >
              {!selected && <option value="">使える鍵がありません</option>}
              {distro ? (
                <>
                  <optgroup label={`WSL（${distro}）`}>{ownKeys.map(keyOption)}</optgroup>
                  <optgroup label="Windows">{otherKeys.map(keyOption)}</optgroup>
                </>
              ) : (
                ownKeys.map(keyOption)
              )}
            </select>
          </label>
          <label>
            メールアドレス
            <input ref={emailRef} type="email" placeholder="you@example.com" />
          </label>
        </div>
        {distro && selected?.source === "windows" && (
          <p className="hint">WSLからWindowsの鍵を使うと、権限エラーになる場合があります。</p>
        )}

        {!status ? (
          <p className="hint wrap">{statusError || "確認中…"}</p>
        ) : !status.git_available ? (
          <p className="hint">この対象ではgitが使えません。</p>
        ) : (
          <dl className="sign-status">
            <dt>署名</dt>
            <dd>
              {status.commit_gpgsign ? (sshFormat ? "有効（SSH）" : "有効（SSH以外）") : "無効"}
            </dd>
            <dt>鍵</dt>
            <dd>{status.signing_key || "未設定"}</dd>
            <dt>allowed_signers</dt>
            <dd title={status.allowed_signers_file}>
              {status.allowed_signers_exists ? "あり" : "なし"}
            </dd>
          </dl>
        )}

        <div className="row">
          <button className="primary" onClick={apply} disabled={!ready || !selected}>
            署名を設定
          </button>
          <button onClick={remove} disabled={!ready || !sshFormat}>解除</button>
          <button onClick={test} disabled={!ready}>テスト署名</button>
          <button onClick={openSigningKeyPage} disabled={!selected} title="公開鍵をコピーして登録画面を開きます">
            GitHubへ署名鍵を登録
          </button>
        </div>
        {result && (
          <div className={`connect-result ${result.ok ? "success" : "error"}`} role="status">
            {result.message}
          </div>
        )}
      </div>
    </>
  );
}

function SshTab({ settings, log }: { settings: Settings | null; log: (m: string) => void }) {
  const [localKeys, setLocalKeys] = useState<SshKeyInfo[]>([]);
  const [ghKeys, setGhKeys] = useState<GithubKey[]>([]);
  const [serverKeys, setServerKeys] = useState<Record<string, SshKeyInfo[]>>({});
  const [busy, setBusy] = useState(false);
  // null は取得中
  const [distros, setDistros] = useState<WslDistro[] | null>(null);
  const [wslKeys, setWslKeys] = useState<Record<string, SshKeyInfo[]>>({});
  const nameRef = useRef<HTMLInputElement>(null);
  const commentRef = useRef<HTMLInputElement>(null);

  const refreshLocal = async () => {
    try {
      setLocalKeys(await api.sshListKeys());
    } catch (e) {
      log(`鍵一覧の取得失敗: ${e}`);
    }
  };
  const refreshWsl = async () => {
    let list: WslDistro[] = [];
    try {
      list = await api.wslListDistros();
    } catch (e) {
      log(`WSLの確認に失敗: ${e}`);
    }
    setDistros(list);
    await Promise.all(
      list.map(async (d) => {
        try {
          const keys = await api.sshListWslKeys(d.name);
          setWslKeys((prev) => ({ ...prev, [d.name]: keys }));
        } catch (e) {
          log(`${d.name}の鍵一覧の取得失敗: ${e}`);
        }
      }),
    );
  };
  const refreshGh = async () => {
    try {
      setGhKeys(await api.githubListKeys());
    } catch (e) {
      log(`GitHub鍵一覧の取得失敗: ${e}`);
    }
  };

  useEffect(() => {
    refreshLocal();
    refreshWsl();
    refreshGh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const generate = async () => {
    const name = nameRef.current?.value.trim() ?? "";
    const comment = commentRef.current?.value.trim() ?? "";
    if (!name) {
      log("鍵の名前を入れてください");
      return;
    }
    setBusy(true);
    try {
      const k = await api.sshGenerate(name, comment);
      log(`鍵を生成しました: ${k.name}（${k.fingerprint}）`);
      await refreshLocal();
    } catch (e) {
      log(`生成失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const registerGh = async (k: SshKeyInfo) => {
    setBusy(true);
    try {
      await api.githubRegisterKey(k.name, k.public_key);
      log(`GitHubへ登録しました: ${k.name}`);
      await refreshGh();
    } catch (e) {
      log(`GitHub登録失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const distribute = async (server: ServerConfig, k: SshKeyInfo) => {
    setBusy(true);
    try {
      const msg = await api.serverDistribute(server.name, k.public_key);
      log(`${server.name}: ${msg}`);
      await loadServer(server);
    } catch (e) {
      log(`${server.name}への配布失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const loadServer = async (server: ServerConfig) => {
    try {
      const keys = await api.serverListKeys(server.name);
      setServerKeys((prev) => ({ ...prev, [server.name]: keys }));
    } catch (e) {
      log(`${server.name}の鍵一覧取得失敗: ${e}`);
    }
  };

  const removeFromServer = async (server: ServerConfig, k: SshKeyInfo) => {
    setBusy(true);
    try {
      const msg = await api.serverRemove(server.name, k.public_key);
      log(`${server.name}: ${msg}`);
      await loadServer(server);
    } catch (e) {
      log(`${server.name}からの削除失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      log(`${label}をコピーしました`);
    } catch (e) {
      log(`コピー失敗: ${e}`);
    }
  };

  const fingerprint = (value: string) => (
    <div className="fingerprint">
      <code className="truncate" title={value}>{value}</code>
      <button
        className="icon-button"
        title="フィンガープリントをコピー"
        aria-label="フィンガープリントをコピー"
        onClick={() => copyText("フィンガープリント", value)}
      >
        <Icon name="copy" />
      </button>
    </div>
  );

  const servers = settings?.servers ?? [];

  const keyList = (keys: SshKeyInfo[]) => (
    <ul className="key-list">
      {keys.map((k) => (
        <li key={k.key_path || k.name}>
          <div className="key-info">
            <div className="key-title">
              <strong className="truncate" title={k.name}>{k.name}</strong>
              <span className="hint truncate" title={k.comment}>{k.comment}</span>
            </div>
            {fingerprint(k.fingerprint)}
          </div>
          <div className="key-actions">
            <button onClick={() => registerGh(k)} disabled={busy}>GitHubに登録</button>
            {servers.map((s) => (
              <button key={s.name} onClick={() => distribute(s, k)} disabled={busy}>
                {s.name}へ配布
              </button>
            ))}
          </div>
        </li>
      ))}
    </ul>
  );

  return (
    <section className="page ssh-page">
      <header className="page-head">
        <h2>SSH鍵</h2>
      </header>

      <div className="section-head">
        <h3>Windows</h3>
        <span className="hint truncate" title={settings?.ssh_dir || "~/.ssh"}>
          {settings?.ssh_dir || "~/.ssh"}
        </span>
        <button className="icon-button" onClick={refreshLocal} disabled={busy} title="再読込" aria-label="Windowsの鍵を再読込">
          <Icon name="refresh" />
        </button>
      </div>
      <div className="row">
        <input ref={nameRef} className="grow" placeholder="鍵の名前（例: id_ed25519_server）" />
        <input ref={commentRef} className="grow" placeholder="コメント（例: you@windows）" />
        <button className="primary" onClick={generate} disabled={busy}>
          ed25519鍵を生成
        </button>
      </div>
      {keyList(localKeys)}

      <div className="section-head">
        <h3>WSL</h3>
        <button className="icon-button" onClick={refreshWsl} disabled={busy} title="再読込" aria-label="WSLを再読込">
          <Icon name="refresh" />
        </button>
      </div>
      {distros === null && <p className="hint">確認中…</p>}
      {distros?.length === 0 && <p className="hint">WSLが見つかりません。</p>}
      {distros && distros.length > 0 && (
        <ul className="distro-list">
          {distros.map((d) => (
            <li key={d.name}>
              <strong className="wrap">{d.name}</strong>
              <span className="hint">{d.state}・WSL{d.version}</span>
              {d.is_default && <span className="badge">既定</span>}
            </li>
          ))}
        </ul>
      )}
      {distros?.map((d) => (
        <div key={d.name}>
          <h4 className="key-group wrap">WSL（{d.name}）の鍵</h4>
          {wslKeys[d.name]?.length === 0 && <p className="hint">鍵がありません。</p>}
          {keyList(wslKeys[d.name] ?? [])}
        </div>
      ))}

      <GitSigningPanel
        distros={distros ?? []}
        windowsKeys={localKeys}
        wslKeys={wslKeys}
        log={log}
      />

      <div className="section-head">
        <h3>GitHubに登録済み</h3>
        <button className="icon-button" onClick={refreshGh} disabled={busy} title="再読込" aria-label="GitHubの鍵を再読込">
          <Icon name="refresh" />
        </button>
      </div>
      <ul className="key-list">
        {ghKeys.map((k) => (
          <li key={k.id}>
            <div className="key-info">
              <div className="key-title">
                <strong className="truncate" title={k.title}>{k.title}</strong>
              </div>
              {fingerprint(k.fingerprint)}
            </div>
            <div className="key-actions">
              <button
                className="danger"
                disabled={busy}
                onClick={async () => {
                  try {
                    await api.githubDeleteKey(k.id);
                    log(`GitHubから削除しました: ${k.title}`);
                    await refreshGh();
                  } catch (e) {
                    log(`削除失敗: ${e}`);
                  }
                }}
              >
                削除
              </button>
            </div>
          </li>
        ))}
      </ul>

      <div className="section-head">
        <h3 title="authorized_keys">サーバーの鍵</h3>
      </div>
      {servers.map((s) => (
        <div key={s.name} className="server-block">
          <div className="section-head">
            <strong>{s.name}</strong>
            <span className="meta truncate">
              {s.user}@{s.host}:{s.port}
            </span>
            <button onClick={() => loadServer(s)} disabled={busy}>鍵一覧を取得</button>
          </div>
          <ul className="key-list plain">
            {(serverKeys[s.name] ?? []).map((k, i) => (
              <li key={i}>
                <div className="key-info">
                  {k.comment && <span className="truncate" title={k.comment}>{k.comment}</span>}
                  {fingerprint(k.fingerprint)}
                </div>
                <div className="key-actions">
                  <button className="danger" onClick={() => removeFromServer(s, k)} disabled={busy}>
                    削除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {servers.length === 0 && <p className="hint">設定でサーバーを追加してください。</p>}
    </section>
  );
}

function SettingsScreen({
  settings,
  setSettings,
  log,
  appVersion,
  updateState,
  onCheckUpdate,
  onInstallUpdate,
  onClose,
  tunnelState,
  vaultReady,
  logLines,
}: {
  settings: Settings;
  setSettings: (s: Settings) => void;
  log: (m: string) => void;
  appVersion: string;
  updateState: UpdateState;
  onCheckUpdate: () => void;
  onInstallUpdate: () => void;
  onClose: () => void;
  tunnelState: string;
  vaultReady: boolean | null;
  logLines: string[];
}) {
  const [category, setCategory] = useState<SettingsCategory>("general");
  const [draft, setDraft] = useState<Settings>(settings);
  const [token, setToken] = useState("");
  const [hasToken, setHasToken] = useState(false);
  const [vaultClientId, setVaultClientId] = useState("");
  const [vaultClientSecret, setVaultClientSecret] = useState("");
  const [hasVaultApiKey, setHasVaultApiKey] = useState(false);
  const [hasRevealPassword, setHasRevealPassword] = useState(false);
  const [revealCurrent, setRevealCurrent] = useState("");
  const [revealNew, setRevealNew] = useState("");
  const [revealConfirm, setRevealConfirm] = useState("");
  const [revealInput, setRevealInput] = useState("");
  const [showClientSecret, setShowClientSecret] = useState(false);
  const [filledFromVault, setFilledFromVault] = useState(false);
  const [revealModalOpen, setRevealModalOpen] = useState(false);
  const [revealError, setRevealError] = useState("");
  const draftTouched = useRef(false);

  useEffect(() => {
    api.hasGithubToken().then(setHasToken).catch(() => setHasToken(false));
    api
      .vaultStatus()
      .then((s) => setHasVaultApiKey(s.has_api_key))
      .catch(() => setHasVaultApiKey(false));
    api.vaultRevealPasswordStatus().then(setHasRevealPassword).catch(() => {});
    // 保存済みの最新設定を読み直す（URL等が欄に表示されるように）
    api
      .getSettings()
      .then((s) => {
        setSettings(s);
        if (!draftTouched.current) setDraft(s);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // カテゴリーを離れたら表示中の秘密を伏せ字に戻す
  useEffect(() => {
    if (category !== "vault") {
      setRevealInput("");
      setRevealModalOpen(false);
      setRevealError("");
    }
  }, [category]);

  const copySecret = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      log(`${label}をコピーしました（30秒後にクリップボードから消します）`);
      setTimeout(async () => {
        try {
          const cur = await navigator.clipboard.readText();
          if (cur === value) await navigator.clipboard.writeText("");
        } catch {
          /* 読み取り不可の場合はそのまま */
        }
      }, 30 * 1000);
    } catch (e) {
      log(`コピー失敗: ${e}`);
    }
  };

  const saveRevealPassword = async () => {
    if (revealNew !== revealConfirm) {
      setRevealError("確認入力が一致しません");
      return;
    }
    try {
      await api.vaultSetRevealPassword(
        hasRevealPassword ? revealCurrent : null,
        revealNew,
      );
      setHasRevealPassword(true);
      setRevealCurrent("");
      setRevealNew("");
      setRevealConfirm("");
      setRevealError("");
      log("呼び出し用パスワードを登録しました");
    } catch (e) {
      setRevealError(String(e));
    }
  };

  const closeRevealModal = () => {
    setRevealModalOpen(false);
    setRevealInput("");
    setRevealCurrent("");
    setRevealNew("");
    setRevealConfirm("");
    setRevealError("");
  };

  const revealApiKey = async () => {
    try {
      const key = await api.vaultGetApiKey(revealInput);
      // 別表示ではなく、入力欄へそのまま入れる。保存するまでは未保存状態
      setVaultClientId(key.client_id);
      setVaultClientSecret(key.client_secret);
      setShowClientSecret(false);
      setFilledFromVault(true);
      draftTouched.current = true;
      setRevealInput("");
      setRevealError("");
      setRevealModalOpen(false);
      log("保存済みの接続情報を入力欄へ入れました。「個人APIキーを保存」で上書き保存できます");
    } catch (e) {
      setRevealError(String(e));
    }
  };

  const pickDir = async (apply: (p: string) => void) => {
    const p = await openDialog({ directory: true, multiple: false });
    if (typeof p === "string") apply(p);
  };
  const pickFile = async (apply: (p: string) => void) => {
    const p = await openDialog({ directory: false, multiple: false });
    if (typeof p === "string") apply(p);
  };

  const save = async () => {
    try {
      const saved = await api.saveSettings(draft);
      setSettings(saved);
      setDraft(saved);
      log("設定を保存しました");
    } catch (e) {
      log(`設定保存失敗: ${e}`);
    }
  };

  const detect = async () => {
    try {
      const d = await api.detectSetup();
      setDraft(mergeDetected(draft, d));
      for (const n of d.notes) log(n);
      log("検出結果を入力欄へ入れました。「設定を保存」で確定します");
    } catch (e) {
      log(`自動検出に失敗: ${e}`);
    }
  };

  const saveToken = async () => {
    try {
      await api.setGithubToken(token);
      setToken("");
      setHasToken(true);
      log("GitHubトークンをOSの資格情報ストアへ保存しました");
    } catch (e) {
      log(`トークン保存失敗: ${e}`);
    }
  };

  const saveVaultApiKey = async () => {
    try {
      const saved = await api.saveSettings(draft);
      setSettings(saved);
      setDraft(saved);
      await api.vaultSetApiKey(vaultClientId, vaultClientSecret);
      setVaultClientId("");
      setVaultClientSecret("");
      setFilledFromVault(false);
      setShowClientSecret(false);
      setHasVaultApiKey(true);
      log("vaultの個人APIキーをOSの資格情報ストアへ保存しました");
    } catch (e) {
      log(`個人APIキー保存失敗: ${e}`);
    }
  };

  const updateServer = (i: number, patch: Partial<ServerConfig>) => {
    const servers = [...draft.servers];
    servers[i] = { ...servers[i], ...patch };
    setDraft({ ...draft, servers });
  };

  const tunnel: TunnelConfig = draft.tunnel ?? defaultTunnel;
  const updateTunnel = (patch: Partial<TunnelConfig>) => {
    setDraft({ ...draft, tunnel: { ...tunnel, ...patch } });
  };

  const categories: { id: SettingsCategory; label: string }[] = [
    { id: "general", label: "一般" },
    { id: "github", label: "GitHub" },
    { id: "vault", label: "vault" },
    { id: "tunnel", label: "SSHトンネル" },
    { id: "servers", label: "サーバー" },
    { id: "update", label: "アップデート" },
  ];
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings);

  return (
    <>
      <aside className="sidebar settings-sidebar">
        <div className="settings-head">
          <button
            className="settings-close"
            onClick={onClose}
            aria-label="設定を閉じる"
            title="設定を閉じる（Esc）"
          >
            <Icon name="close" />
          </button>
          <h1>設定</h1>
        </div>
        <nav className="side-scroll">
          {categories.map((c) => (
            <button
              key={c.id}
              className={`nav-item${category === c.id ? " selected" : ""}`}
              aria-current={category === c.id ? "page" : undefined}
              onClick={() => setCategory(c.id)}
            >
              <span>{c.label}</span>
            </button>
          ))}
        </nav>
        <div className="side-bottom">
          <div className="side-status">
            {tunnelState && (
              <div className="status-line" title={`SSHトンネル: ${tunnelState}`}>
                <span>トンネル: {tunnelState}</span>
              </div>
            )}
            {vaultReady !== null && (
              <div>vault: {vaultReady ? "登録済み" : "未登録"}</div>
            )}
            {appVersion && <div>バージョン {appVersion}</div>}
          </div>
          {updateState.kind === "available" && (
            <div className="update">新しいバージョン {updateState.update.version}</div>
          )}
          {dirty && <div className="dirty">● 未保存の変更</div>}
          <button className="primary" onClick={save}>
            設定を保存
          </button>
        </div>
      </aside>
      <div className="content">
        <main>
          <section className="settings" onChange={() => { draftTouched.current = true; }}>
            {category === "general" && (
              <>
            <h2>一般</h2>
            <div className="row">
              <button onClick={detect} title="age鍵・暗号化env・ssh configを探して入力欄へ入れます">
                WSLから自動検出
              </button>
              <span className="hint">
                envファイル {(draft.env_file_paths ?? []).length}件（管理は「env編集」）
              </span>
            </div>
            <label>
              age鍵ファイル（keys.txt）
              <span className="row">
                <input
                  value={draft.age_key_path}
                  onChange={(e) => setDraft({ ...draft, age_key_path: e.target.value })}
                  placeholder="C:\\Users\\you\\.config\\sops\\age\\keys.txt"
                />
                <button onClick={() => pickFile((p) => setDraft({ ...draft, age_key_path: p }))}>
                  選択
                </button>
              </span>
            </label>
            <label>
              SSH鍵フォルダ
              <span className="row">
                <input
                  value={draft.ssh_dir}
                  onChange={(e) => setDraft({ ...draft, ssh_dir: e.target.value })}
                  placeholder="C:\\Users\\you\\.ssh"
                />
                <button onClick={() => pickDir((p) => setDraft({ ...draft, ssh_dir: p }))}>
                  選択
                </button>
              </span>
            </label>

              </>
            )}
            {category === "github" && (
              <>
            <h2>GitHubトークン</h2>
            <p className="hint">
              PR作成とSSH鍵登録に使用（権限: repo、admin:public_key）・
              {hasToken ? "保存済み" : "未保存"}{" "}
              <a
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  openUrl(
                    "https://github.com/settings/tokens/new?scopes=repo,admin:public_key&description=kagiya",
                  );
                }}
              >
                権限入りの作成ページを開く
              </a>
            </p>
            <span className="row">
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="ghp_…"
              />
              <button onClick={saveToken} disabled={!token}>
                トークンを保存
              </button>
            </span>

              </>
            )}
            {category === "vault" && (
              <>
            <h2>vault（パスワード保管庫）</h2>
            <p className="hint">
              Vaultwarden / Bitwarden互換サーバーに接続・APIキー{hasVaultApiKey ? "保存済み" : "未保存"}
            </p>
            <Help>
              個人APIキーはvaultのWeb画面「アカウント設定 → セキュリティ → キー」で確認できます。
              client_idは「user.」で始まります。
            </Help>
            <label>
              vaultのURL
              <input
                value={draft.vault_url}
                onChange={(e) => setDraft({ ...draft, vault_url: e.target.value })}
                placeholder="例: https://vault.example.com"
              />
            </label>
            <label>
              個人APIキー client_id
              <span className="row">
                <input
                  value={vaultClientId}
                  onChange={(e) => setVaultClientId(e.target.value)}
                  placeholder={
                    hasVaultApiKey
                      ? "保存済み（変更する場合のみ再入力）"
                      : "user.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                  }
                  style={{ flex: 1 }}
                />
                <button
                  onClick={() => copySecret("client_id", vaultClientId)}
                  disabled={!vaultClientId}
                >
                  コピー
                </button>
              </span>
            </label>
            <label>
              個人APIキー client_secret
              <span className="row">
                <input
                  type={showClientSecret ? "text" : "password"}
                  value={vaultClientSecret}
                  onChange={(e) => setVaultClientSecret(e.target.value)}
                  placeholder={
                    hasVaultApiKey
                      ? "保存済み（変更する場合のみ再入力）"
                      : "OSの資格情報ストアへ保存します"
                  }
                  style={{ flex: 1 }}
                />
                <button
                  onClick={() => setShowClientSecret(!showClientSecret)}
                  disabled={!vaultClientSecret}
                >
                  {showClientSecret ? "隠す" : "表示"}
                </button>
                <button
                  onClick={() => copySecret("client_secret", vaultClientSecret)}
                  disabled={!vaultClientSecret}
                >
                  コピー
                </button>
                <button
                  onClick={saveVaultApiKey}
                  disabled={!vaultClientId || !vaultClientSecret}
                >
                  個人APIキーを保存
                </button>
              </span>
            </label>

            {filledFromVault && (
              <p className="dirty">
                ● 呼び出した値は未保存です（保存すると上書き）
              </p>
            )}
            <h2>保存済みの接続先を確認</h2>
            <p className="hint">
              呼び出し用パスワード: {hasRevealPassword ? "登録済み" : "未登録"}
            </p>
            <Help>
              このパスワードを入力したときだけ、保存済みの接続情報を入力欄へ呼び出せます。
              パスワードは平文保存されません。忘れた場合はAPIキーを再入力して保存してください。
            </Help>
            <div className="row">
              <button
                className="primary"
                onClick={() => {
                  setRevealError("");
                  setRevealModalOpen(true);
                }}
              >
                保存済みの接続情報を呼び出す
              </button>
            </div>
            {revealModalOpen && (
              <div className="modal-overlay" onClick={closeRevealModal}>
                <div className="modal" onClick={(e) => e.stopPropagation()}>
                  <div className="settings-head">
                    <h2>保存済みの接続情報</h2>
                    <button
                      className="settings-close"
                      onClick={closeRevealModal}
                      aria-label="閉じる"
                      title="閉じる"
                    >
                      ×
                    </button>
                  </div>
                  {revealError && <p className="dirty">{revealError}</p>}
                  {!hasRevealPassword && (
                    <>
                      <p className="hint">
                        呼び出し用パスワードを登録してください（8文字以上）。
                      </p>
                      <label>
                        呼び出し用パスワード
                        <input
                          type="password"
                          value={revealNew}
                          onChange={(e) => setRevealNew(e.target.value)}
                          placeholder="新しいパスワード"
                          autoFocus
                        />
                      </label>
                      <label>
                        確認入力
                        <input
                          type="password"
                          value={revealConfirm}
                          onChange={(e) => setRevealConfirm(e.target.value)}
                          placeholder="もう一度入力"
                        />
                      </label>
                      <div className="row">
                        <button
                          className="primary"
                          onClick={saveRevealPassword}
                          disabled={!revealNew || !revealConfirm}
                        >
                          登録する
                        </button>
                        <button onClick={closeRevealModal}>やめる</button>
                      </div>
                    </>
                  )}
                  {hasRevealPassword && (
                    <>
                      <p className="hint">
                        保存済みのclient_id・client_secretを入力欄へ入れます。
                      </p>
                      <label>
                        呼び出し用パスワード
                        <input
                          type="password"
                          value={revealInput}
                          onChange={(e) => setRevealInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && revealInput) revealApiKey();
                          }}
                          placeholder="呼び出し用パスワード"
                          autoFocus
                        />
                      </label>
                      <div className="row">
                        <button
                          className="primary"
                          onClick={revealApiKey}
                          disabled={!revealInput}
                        >
                          入力欄へ入れる
                        </button>
                        <button onClick={closeRevealModal}>やめる</button>
                      </div>
                      <details>
                        <summary>呼び出し用パスワードを変更する</summary>
                        <label>
                          現在のパスワード
                          <input
                            type="password"
                            value={revealCurrent}
                            onChange={(e) => setRevealCurrent(e.target.value)}
                            placeholder="現在のパスワード"
                          />
                        </label>
                        <label>
                          新しいパスワード（8文字以上）
                          <input
                            type="password"
                            value={revealNew}
                            onChange={(e) => setRevealNew(e.target.value)}
                            placeholder="新しいパスワード"
                          />
                        </label>
                        <label>
                          確認入力
                          <input
                            type="password"
                            value={revealConfirm}
                            onChange={(e) => setRevealConfirm(e.target.value)}
                            placeholder="もう一度入力"
                          />
                        </label>
                        <div className="row">
                          <button
                            onClick={saveRevealPassword}
                            disabled={!revealCurrent || !revealNew || !revealConfirm}
                          >
                            変更する
                          </button>
                        </div>
                      </details>
                    </>
                  )}
                </div>
              </div>
            )}

              </>
            )}
            {category === "tunnel" && (
              <>
            <h2>SSHトンネル（vaultへの自動接続）</h2>
            <p className="hint">アプリ起動中だけ、SSH経由でvaultへ接続します。</p>
            <Help>
              ssh configのHost名を使う場合はユーザー名を空欄にします。パスフレーズ付きの鍵は
              ssh-agentへの登録が必要です。変更は「設定を保存」で反映されます。
            </Help>
            <label className="check">
              <input
                type="checkbox"
                checked={tunnel.enabled}
                onChange={(e) => updateTunnel({ enabled: e.target.checked })}
              />
              アプリ起動中にSSHトンネルを自動接続する
            </label>
            <label>
              SSH接続先（ホスト名／Host名）
              <input
                value={tunnel.host}
                onChange={(e) => updateTunnel({ host: e.target.value })}
                placeholder="例: server.example.com（またはssh configの名前）"
              />
            </label>
            <label>
              ユーザー名（任意）
              <input
                value={tunnel.user}
                onChange={(e) => updateTunnel({ user: e.target.value })}
                placeholder="例: you"
              />
            </label>
            <label>
              秘密鍵ファイル（任意）
              <span className="row">
                <input
                  value={tunnel.identity_file}
                  onChange={(e) => updateTunnel({ identity_file: e.target.value })}
                  placeholder="例: C:\\Users\\you\\.ssh\\id_ed25519_server"
                />
                <button
                  onClick={() => pickFile((p) => updateTunnel({ identity_file: p }))}
                >
                  選択
                </button>
              </span>
            </label>
            <div className="field-grid">
              <label>
                ローカルポート
                <input
                  type="number"
                  value={tunnel.local_port}
                  onChange={(e) =>
                    updateTunnel({ local_port: Number(e.target.value) || 443 })
                  }
                />
              </label>
              <label>
                転送先ホスト
                <input
                  value={tunnel.remote_host}
                  onChange={(e) => updateTunnel({ remote_host: e.target.value })}
                  placeholder="例: 127.0.0.1"
                />
              </label>
              <label>
                転送先ポート
                <input
                  type="number"
                  value={tunnel.remote_port}
                  onChange={(e) =>
                    updateTunnel({ remote_port: Number(e.target.value) || 8443 })
                  }
                />
              </label>
            </div>
            <Help>
              ポート443を開けない場合は、管理者として実行するか別の番号（例: 8443）に変えて
              vaultのURLも合わせてください。転送先はSSHサーバーから見た宛先です。
            </Help>
            <TunnelStatusView
              log={log}
              onStart={async () => {
                const saved = await api.saveSettings(draft);
                setSettings(saved);
                setDraft(saved);
              }}
            />

              </>
            )}
            {category === "servers" && (
              <>
            <h2>サーバー</h2>
            {draft.servers.map((s, i) => (
              <div key={i} className="server-edit">
                <div className="field-grid">
                  <label>
                    名前
                    <input
                      value={s.name}
                      placeholder="例: server1"
                      onChange={(e) => updateServer(i, { name: e.target.value })}
                    />
                  </label>
                  <label>
                    ホスト
                    <input
                      value={s.host}
                      placeholder="例: 192.168.1.10"
                      onChange={(e) => updateServer(i, { host: e.target.value })}
                    />
                  </label>
                  <label>
                    ユーザー（任意）
                    <input
                      value={s.user}
                      placeholder="例: you"
                      onChange={(e) => updateServer(i, { user: e.target.value })}
                    />
                  </label>
                  <label>
                    ポート
                    <input
                      type="number"
                      value={s.port}
                      onChange={(e) => updateServer(i, { port: Number(e.target.value) || 22 })}
                    />
                  </label>
                </div>
                <label>
                  秘密鍵
                  <span className="row">
                    <input
                      value={s.identity_file}
                      onChange={(e) => updateServer(i, { identity_file: e.target.value })}
                    />
                    <button onClick={() => pickFile((p) => updateServer(i, { identity_file: p }))}>
                      選択
                    </button>
                  </span>
                </label>
                <button
                  className="danger"
                  onClick={() =>
                    setDraft({ ...draft, servers: draft.servers.filter((_, j) => j !== i) })
                  }
                >
                  削除
                </button>
              </div>
            ))}
            <div className="row">
              <button
                onClick={() =>
                  setDraft({
                    ...draft,
                    servers: [
                      ...draft.servers,
                      { name: "", host: "", user: "", port: 22, identity_file: "" },
                    ],
                  })
                }
              >
                サーバーを追加
              </button>
            </div>

              </>
            )}
            {category === "update" && (
              <>
            <h2>アップデート</h2>
            <p className="hint">現在のバージョン: {appVersion || "…"}</p>
            <div className="row">
              <button
                onClick={onCheckUpdate}
                disabled={
                  updateState.kind === "checking" ||
                  updateState.kind === "downloading" ||
                  updateState.kind === "installing"
                }
              >
                アップデートを確認
              </button>
              {updateState.kind === "checking" && <span className="hint">確認中…</span>}
              {updateState.kind === "latest" && <span className="hint">最新版です</span>}
              {updateState.kind === "error" && (
                <span className="dirty">確認に失敗しました: {updateState.message}</span>
              )}
            </div>
            {updateState.kind === "available" && (
              <div>
                <p>
                  新しいバージョン <strong>{updateState.update.version}</strong> があります
                  （現在: {updateState.update.currentVersion}）
                </p>
                {updateState.update.body && (
                  <pre className="release-notes">{updateState.update.body}</pre>
                )}
                <button className="primary" onClick={onInstallUpdate}>
                  ダウンロードして更新
                </button>
              </div>
            )}
            {updateState.kind === "downloading" && (
              <div>
                <p className="hint">
                  {updateState.version} をダウンロード中…
                  {updateState.percent !== null ? ` ${updateState.percent}%` : ""}
                </p>
                <div className="progress">
                  <div
                    className="progress-bar"
                    style={{ width: `${updateState.percent ?? 0}%` }}
                  />
                </div>
              </div>
            )}
            {updateState.kind === "installing" && (
              <p className="hint">{updateState.version} をインストール中…完了後に再起動します</p>
            )}
              </>
            )}
          </section>
        </main>
        <LogPanel lines={logLines} />
      </div>
    </>
  );
}
