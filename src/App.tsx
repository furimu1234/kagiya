import { useCallback, useEffect, useRef, useState } from "react";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { getVersion } from "@tauri-apps/api/app";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "./api";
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
  type VaultStatus,
  type VaultDuplicate,
} from "./types";

type Tab = "env" | "password" | "ssh";
type SettingsCategory =
  | "general"
  | "github"
  | "vault"
  | "tunnel"
  | "servers"
  | "update";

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

  useEffect(() => {
    const refreshStatus = async () => {
      try {
        const t = await api.tunnelStatus();
        setTunnelState(t.message);
      } catch {
        /* 状態取得の失敗は表示しない */
      }
      try {
        const v = await api.vaultStatus();
        setVaultReady(Boolean(v.server_url) && v.has_api_key);
      } catch {
        setVaultReady(null);
      }
    };
    refreshStatus();
    const id = setInterval(refreshStatus, 5000);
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

  const menu: { id: Tab; label: string }[] = [
    { id: "env", label: "env編集" },
    { id: "password", label: "パスワード" },
    { id: "ssh", label: "SSH鍵" },
  ];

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

  return (
    <div className="app">
      <aside className="sidebar">
        <h1>kagiya（鍵屋）</h1>
        <nav className="side-nav">
          {menu.map((m) => (
            <button
              key={m.id}
              className={tab === m.id ? "active" : ""}
              onClick={() => setTab(m.id)}
            >
              {m.label}
            </button>
          ))}
          <button onClick={() => setSettingsOpen(true)}>設定</button>
        </nav>
        <div className="side-status">
          {tunnelState && <div>SSHトンネル: {tunnelState}</div>}
          {vaultReady !== null && (
            <div>vault: {vaultReady ? "登録済み" : "未登録（設定）"}</div>
          )}
          {appVersion && <div>バージョン {appVersion}</div>}
        </div>
        {updateState.kind === "available" && (
          <span className="update">
            新しいバージョン {updateState.update.version} があります
            <button onClick={installUpdate}>今すぐ更新</button>
          </span>
        )}
        {updateState.kind === "downloading" && (
          <span className="update">
            {updateState.version} をダウンロード中…
            {updateState.percent !== null ? ` ${updateState.percent}%` : ""}
          </span>
        )}
        {updateState.kind === "installing" && (
          <span className="update">{updateState.version} をインストール中…</span>
        )}
      </aside>

      <div className="content">
        <main>
          {tab === "env" && settings && (
            <EnvTab settings={settings} setSettings={setSettings} log={log} />
          )}
          {tab === "password" && <VaultTab settings={settings} log={log} />}
          {tab === "ssh" && <SshTab settings={settings} log={log} />}
        </main>

        <footer className="log">
          {lines.map((l, i) => (
            <div key={i}>{l}</div>
          ))}
        </footer>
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
    <section>
      <h2>暗号化envファイル</h2>
      {files.length === 0 && (
        <p className="hint">
          まだ登録がありません。ファイルを選ぶか、パスを入れて追加してください。
          WSLの中にある場合は「WSLから自動検出」でも見つけられます。
        </p>
      )}
      <div className="file-list">
        {files.map((f) => (
          <div key={f} className={`file-item${f === selected ? " selected" : ""}`}>
            <button className="file-main" onClick={() => selectFile(f)} disabled={busy}>
              <span className="file-label">
                {dirtyFiles.has(f) ? "● " : ""}
                {fileLabel(f)}
              </span>
              <span className="file-path">{f}</span>
            </button>
            <button onClick={() => removeFile(f)} disabled={busy}>
              登録解除
            </button>
          </div>
        ))}
      </div>
      <div className="row">
        <button onClick={pickFile} disabled={busy}>
          ファイルを選んで追加
        </button>
        <button onClick={scanDir} disabled={busy}>
          フォルダから探して追加
        </button>
        <button onClick={detect} disabled={busy}>
          WSLから自動検出
        </button>
      </div>
      <div className="row">
        <input
          ref={newPathRef}
          placeholder="パスを直接入力（例: \\\\wsl.localhost\\Ubuntu\\home\\you\\projects\\my-app\\secrets\\app.sops.env）"
          style={{ flex: 1 }}
        />
        <button
          onClick={() => {
            const p = newPathRef.current?.value ?? "";
            if (newPathRef.current) newPathRef.current.value = "";
            addFile(p);
          }}
          disabled={busy}
        >
          パスを追加
        </button>
      </div>

      {selected && (
        <>
          <div className="row">
            <button onClick={load} disabled={busy}>
              envを読み込む
            </button>
            <button onClick={save} disabled={busy || !dirty}>
              保存（再暗号化）
            </button>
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
            {dirty && (
              <span className="dirty">
                変更: {[...changedNames, ...deletedNames.map((n) => `${n}(削除)`)].join(", ")}
              </span>
            )}
            {!prAvailable && prReason && <span className="hint">{prReason}</span>}
          </div>
          {meta && <p className="meta">{meta}</p>}
          {prUrl && (
            <p className="meta">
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
            <p className="meta">
              最新デプロイ: {deploy.state} / {deploy.conclusion}（{deploy.created_at}）
            </p>
          )}

          <table className="vars">
            <thead>
              <tr>
                <th>変数名</th>
                <th>値</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {vars.map((v, i) => {
                const isChanged = original.get(v.name) !== v.value;
                const isShown = shown.has(v.name);
                return (
                  <tr key={v.name} className={isChanged ? "changed" : ""}>
                    <td className="name">{v.name}</td>
                    <td>
                      <input
                        type={isShown ? "text" : "password"}
                        value={v.value}
                        onChange={(e) => {
                          const next = [...vars];
                          next[i] = { ...v, value: e.target.value };
                          setVars(next);
                        }}
                      />
                    </td>
                    <td className="actions">
                      <button
                        onClick={() => {
                          const next = new Set(shown);
                          if (isShown) next.delete(v.name);
                          else next.add(v.name);
                          setShown(next);
                        }}
                      >
                        {isShown ? "隠す" : "表示"}
                      </button>
                      <button onClick={() => setVars(vars.filter((x) => x.name !== v.name))}>
                        削除
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          <div className="row">
            <input ref={newNameRef} placeholder="新しい変数名（例: NEW_API_KEY）" />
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
        </>
      )}
    </section>
  );
}

function generatePassword(): string {
  const chars =
    "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%^&*()-_=+";
  const buf = new Uint32Array(20);
  crypto.getRandomValues(buf);
  return [...buf].map((n) => chars[n % chars.length]).join("");
}

const TUNNEL_STATE_LABEL: Record<TunnelStatus["state"], string> = {
  disabled: "無効",
  stopped: "停止中",
  connecting: "接続中…",
  connected: "接続中",
  external: "既に接続可能",
  error: "エラー",
};

function TunnelStatusView({
  log,
  onStart,
}: {
  log: (m: string) => void;
  /** 開始前に設定を保存したい場合（設定画面用） */
  onStart?: () => Promise<void>;
}) {
  const [status, setStatus] = useState<TunnelStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setStatus(await api.tunnelStatus());
    } catch {
      /* 状態取得の失敗は表示しない */
    }
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 3000);
    return () => clearInterval(id);
  }, [refresh]);

  const start = async () => {
    setBusy(true);
    try {
      if (onStart) await onStart();
      const st = await api.tunnelStart();
      setStatus(st);
      log(`SSHトンネル: ${st.message}`);
    } catch (e) {
      log(`SSHトンネルの開始に失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };
  const stop = async () => {
    setBusy(true);
    try {
      const st = await api.tunnelStop();
      setStatus(st);
      log(`SSHトンネル: ${st.message}`);
    } catch (e) {
      log(`SSHトンネルの停止に失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  if (!status || status.state === "disabled") {
    return (
      <p className="hint">
        SSHトンネル: 無効（設定で有効にすると、kagiyaを開いている間だけ自動で接続します）
      </p>
    );
  }
  return (
    <div className="row">
      <span className={status.state === "error" ? "dirty" : "hint"}>
        SSHトンネル: {TUNNEL_STATE_LABEL[status.state]}
        {status.message ? ` — ${status.message}` : ""}
      </span>
      <button onClick={start} disabled={busy}>
        開始
      </button>
      <button onClick={stop} disabled={busy}>
        停止
      </button>
    </div>
  );
}

function VaultTab({
  settings,
  log,
}: {
  settings: Settings | null;
  log: (m: string) => void;
}) {
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [masterPassword, setMasterPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [notes, setNotes] = useState("");
  const [duplicates, setDuplicates] = useState<VaultDuplicate[] | null>(null);
  const [connectResult, setConnectResult] = useState<
    { kind: "running" | "success" | "error"; text: string } | null
  >(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await api.vaultStatus());
    } catch (e) {
      log(`vault状態の取得失敗: ${e}`);
    }
  }, [log]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const connect = async () => {
    setBusy(true);
    setConnectResult({
      kind: "running",
      text: "接続テスト実行中…（ログイン・unlock・sync）",
    });
    try {
      const msg = await api.vaultConnect(masterPassword);
      setMasterPassword("");
      log(msg);
      await refresh();
      setConnectResult({
        kind: "success",
        text: "接続できました（ログイン・unlock・sync完了）。unlock済みです。ログイン項目を登録できます。",
      });
    } catch (e) {
      log(`vault接続失敗: ${e}`);
      setConnectResult({ kind: "error", text: `接続できませんでした: ${e}` });
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const lock = async () => {
    try {
      await api.vaultLock();
      setConnectResult(null);
      log("vaultをロックしました");
      await refresh();
    } catch (e) {
      log(`ロック失敗: ${e}`);
    }
  };

  const register = async (force: boolean) => {
    setBusy(true);
    try {
      if (!force) {
        const dups = await api.vaultFindDuplicates(name, url);
        if (dups.length > 0) {
          setDuplicates(dups);
          log("同名または同サイトの項目が既にあります。内容を確認してください");
          return;
        }
      }
      const msg = await api.vaultCreateLogin({ name, url, username, password, notes });
      log(`${msg}。ブラウザ拡張で自動入力できます`);
      setDuplicates(null);
      setName("");
      setUrl("");
      setUsername("");
      setPassword("");
      setNotes("");
    } catch (e) {
      log(`vault登録失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const vaultUrl = status?.server_url || settings?.vault_url || "";
  if (!status) {
    return <p className="hint">vaultの状態を確認中…</p>;
  }
  if (!vaultUrl || !status.has_api_key) {
    const missing = [
      !vaultUrl ? "vaultのURLが未保存です" : null,
      !status.has_api_key ? "個人APIキーが未保存です" : null,
    ].filter(Boolean);
    return (
      <p className="hint">
        設定でvaultのURLと個人APIキーを登録してください（{missing.join("、")}）。
        登録したログイン項目は、Bitwardenブラウザ拡張（サーバーURLをvaultに向ける）で
        自動入力できます。
      </p>
    );
  }

  return (
    <section className="settings">
      <h2>vaultへの接続</h2>
      <p className="hint">
        サーバー: {vaultUrl}
        {status?.user_email ? ` / ${status.user_email}` : ""}
        {status?.has_api_key ? " / 個人APIキー保存済み" : " / 個人APIキー未保存（設定）"}
        {status?.unlocked ? " / unlock済み" : " / ロック中"}
      </p>
      <TunnelStatusView log={log} />
      {connectResult && (
        <p className={`connect-result ${connectResult.kind}`} role="status">
          {connectResult.kind === "success"
            ? "✓ "
            : connectResult.kind === "error"
              ? "✕ "
              : "… "}
          {connectResult.text}
        </p>
      )}
      {!status?.unlocked ? (
        <span className="row">
          <input
            type="password"
            value={masterPassword}
            onChange={(e) => setMasterPassword(e.target.value)}
            placeholder="マスターパスワード（保存されません）"
            style={{ flex: 1 }}
          />
          <button className="primary" onClick={connect} disabled={busy || !masterPassword}>
            {busy ? "接続テスト実行中…" : "接続テスト（ログイン・unlock・sync）"}
          </button>
        </span>
      ) : (
        <div className="row">
          <span className="hint">接続済みです。ログイン項目を登録できます。</span>
          <button onClick={lock} disabled={busy}>
            ロックする
          </button>
        </div>
      )}

      <h2>ログイン項目を登録</h2>
      <label>
        名前
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="例: Exampleサイト"
        />
      </label>
      <label>
        URL
        <input
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="例: https://example.com/login"
        />
      </label>
      <label>
        ユーザー名
        <input
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="例: you@example.com"
        />
      </label>
      <label>
        パスワード
        <span className="row">
          <input
            type={showPassword ? "text" : "password"}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            style={{ flex: 1 }}
          />
          <button onClick={() => setShowPassword(!showPassword)}>
            {showPassword ? "隠す" : "表示"}
          </button>
          <button
            onClick={() => {
              setPassword(generatePassword());
              setShowPassword(true);
            }}
          >
            生成
          </button>
        </span>
      </label>
      <label>
        メモ
        <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="任意" />
      </label>

      {duplicates && duplicates.length > 0 && (
        <div className="server-block">
          <p className="dirty">同名または同サイトの項目が既にあります:</p>
          {duplicates.map((d, i) => (
            <p key={i} className="meta">
              {d.name}
              {d.uris.length > 0 ? `（${d.uris.join(", ")}）` : ""}
            </p>
          ))}
          <div className="row">
            <button onClick={() => register(true)} disabled={busy}>
              それでも登録する
            </button>
            <button onClick={() => setDuplicates(null)} disabled={busy}>
              やめる
            </button>
          </div>
        </div>
      )}

      <div className="row">
        <button
          className="primary"
          onClick={() => register(false)}
          disabled={busy || !status?.unlocked || !name || !username || !password}
        >
          vaultへ登録
        </button>
        {!status?.unlocked && (
          <span className="hint">先に接続テストでunlockしてください</span>
        )}
      </div>
    </section>
  );
}
function SshTab({ settings, log }: { settings: Settings | null; log: (m: string) => void }) {
  const [localKeys, setLocalKeys] = useState<SshKeyInfo[]>([]);
  const [ghKeys, setGhKeys] = useState<GithubKey[]>([]);
  const [serverKeys, setServerKeys] = useState<Record<string, SshKeyInfo[]>>({});
  const [busy, setBusy] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const commentRef = useRef<HTMLInputElement>(null);

  const refreshLocal = async () => {
    try {
      setLocalKeys(await api.sshListKeys());
    } catch (e) {
      log(`鍵一覧の取得失敗: ${e}`);
    }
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

  return (
    <section>
      <h2>手元の鍵（{settings?.ssh_dir || "~/.ssh"}）</h2>
      <div className="row">
        <input ref={nameRef} placeholder="鍵の名前（例: id_ed25519_server）" />
        <input ref={commentRef} placeholder="コメント（例: you@windows）" />
        <button onClick={generate} disabled={busy}>
          ed25519鍵を生成
        </button>
        <button onClick={refreshLocal} disabled={busy}>
          再読込
        </button>
      </div>
      <table className="keys">
        <thead>
          <tr>
            <th>名前</th>
            <th>フィンガープリント</th>
            <th>コメント</th>
            <th>登録先</th>
          </tr>
        </thead>
        <tbody>
          {localKeys.map((k) => (
            <tr key={k.name}>
              <td className="name">{k.name}</td>
              <td className="mono">{k.fingerprint}</td>
              <td>{k.comment}</td>
              <td className="actions">
                <button onClick={() => registerGh(k)} disabled={busy}>
                  GitHubへ
                </button>
                {(settings?.servers ?? []).map((s) => (
                  <button key={s.name} onClick={() => distribute(s, k)} disabled={busy}>
                    {s.name}へ
                  </button>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>GitHubに登録済みの鍵</h2>
      <div className="row">
        <button onClick={refreshGh} disabled={busy}>
          再読込
        </button>
      </div>
      <table className="keys">
        <thead>
          <tr>
            <th>タイトル</th>
            <th>フィンガープリント</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {ghKeys.map((k) => (
            <tr key={k.id}>
              <td className="name">{k.title}</td>
              <td className="mono">{k.fingerprint}</td>
              <td className="actions">
                <button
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
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>サーバーの鍵（authorized_keys）</h2>
      {(settings?.servers ?? []).map((s) => (
        <div key={s.name} className="server-block">
          <div className="row">
            <strong>{s.name}</strong>
            <span className="meta">
              {s.user}@{s.host}:{s.port}
            </span>
            <button onClick={() => loadServer(s)} disabled={busy}>
              鍵一覧を取得
            </button>
          </div>
          <table className="keys">
            <tbody>
              {(serverKeys[s.name] ?? []).map((k, i) => (
                <tr key={i}>
                  <td className="mono">{k.fingerprint}</td>
                  <td>{k.comment}</td>
                  <td className="actions">
                    <button onClick={() => removeFromServer(s, k)} disabled={busy}>
                      削除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      {(settings?.servers ?? []).length === 0 && (
        <p className="hint">設定でサーバーを追加してください。</p>
      )}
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
            ×
          </button>
          <h1>設定</h1>
        </div>
        <nav className="side-nav">
          {categories.map((c) => (
            <button
              key={c.id}
              className={category === c.id ? "active" : ""}
              onClick={() => setCategory(c.id)}
            >
              {c.label}
            </button>
          ))}
        </nav>
        <div className="side-status">
          {tunnelState && <div>SSHトンネル: {tunnelState}</div>}
          {vaultReady !== null && (
            <div>vault: {vaultReady ? "登録済み" : "未登録"}</div>
          )}
          {appVersion && <div>バージョン {appVersion}</div>}
          {updateState.kind === "available" && (
            <div className="update">
              新しいバージョン {updateState.update.version} があります
            </div>
          )}
          {dirty && <div className="dirty">● 未保存の変更があります</div>}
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
            <div className="row">
              <button onClick={detect}>WSLから自動検出</button>
              <span className="hint">
                WSL内のage鍵・暗号化envファイル・ssh configを探して入力欄へ入れます
              </span>
            </div>
            <p className="hint">
              暗号化envファイルの登録・追加・解除は「env編集」で行います（
              {(draft.env_file_paths ?? []).length}件登録中）。
            </p>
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
              PR作成とSSH鍵登録に使います。必要な権限: repo、admin:public_key。
              {hasToken ? "（保存済み）" : "（未保存）"}{" "}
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
              Vaultwarden / Bitwarden互換サーバーへ、ログイン項目を登録するために使います。
              個人APIキーはvaultのWeb画面「アカウント設定 → セキュリティ → キー →
              個人APIキー」から確認できます（client_idは「user.」で始まります）。
              {hasVaultApiKey ? "（保存済み）" : "（未保存）"}
            </p>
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
              {hasVaultApiKey && (
                <span className="hint">（保存済み。再入力して保存すると上書きします）</span>
              )}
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
                ● 呼び出した接続情報が入力欄に入っています（未保存）。
                「個人APIキーを保存」を押すと保存済みの値を上書きします。
              </p>
            )}
            <h2>保存済みの接続先を確認</h2>
            <p className="hint">
              呼び出し用パスワードを登録すると、そのパスワードを入力したときだけ
              保存済みのclient_id／client_secretを入力欄へ呼び出せます。
              パスワード自体は平文保存されません。
              忘れた場合は、client_id／client_secretを再入力して上書き登録してください。
              {hasRevealPassword ? "（呼び出し用パスワード登録済み）" : "（未登録）"}
            </p>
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
                        まず呼び出し用パスワードを登録してください（8文字以上）。
                        次回からはこのパスワードで接続情報を呼び出せます。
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
                        呼び出し用パスワードを入力すると、保存済みのclient_id・client_secretを
                        入力欄へ入れます。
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
            <p className="hint">
              有効にすると、kagiyaを開いている間だけSSHトンネル（LocalForward）を自動で張り、
              閉じると切ります。vaultへ直接届かない環境（VPNの代わりにSSH経由で届く場合など）で使います。
              接続先にssh configのHost名を入れてユーザー名を空欄にすると、configの設定がそのまま使えます。
              鍵にパスフレーズが付いている場合は対話入力をしないため、ssh-agentへの登録か
              パスフレーズなしの鍵が必要です。変更は「設定を保存」で反映されます。
            </p>
            <label className="row">
              <input
                type="checkbox"
                checked={tunnel.enabled}
                onChange={(e) => updateTunnel({ enabled: e.target.checked })}
              />
              アプリ起動中にSSHトンネルを自動接続する
            </label>
            <label>
              SSH接続先（ホスト名、またはssh configのHost名）
              <input
                value={tunnel.host}
                onChange={(e) => updateTunnel({ host: e.target.value })}
                placeholder="例: server.example.com（またはssh configの名前）"
              />
            </label>
            <label>
              ユーザー名（任意。空欄ならssh configの名前として接続）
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
            <div className="row">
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
                転送先ホスト（SSHサーバーから見た宛先）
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
            <p className="hint">
              ローカルポート443はWindowsでは管理者権限が必要な場合があります。
              開けない場合はkagiyaを管理者として実行するか、ローカルポートを別の番号（例:
              8443）に変えてvaultのURLも合わせてください。既に手動トンネル等で接続できる場合は、
              エラーにせずそのまま使います。
            </p>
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
                <input
                  value={s.name}
                  placeholder="名前（例: server1）"
                  onChange={(e) => updateServer(i, { name: e.target.value })}
                />
                <input
                  value={s.host}
                  placeholder="ホスト（例: 192.168.1.10、またはssh configの名前）"
                  onChange={(e) => updateServer(i, { host: e.target.value })}
                />
                <input
                  value={s.user}
                  placeholder="ユーザー（空欄ならssh configの名前として接続）"
                  onChange={(e) => updateServer(i, { user: e.target.value })}
                />
                <input
                  type="number"
                  value={s.port}
                  onChange={(e) => updateServer(i, { port: Number(e.target.value) || 22 })}
                />
                <span className="row">
                  <input
                    value={s.identity_file}
                    placeholder="接続に使う秘密鍵"
                    onChange={(e) => updateServer(i, { identity_file: e.target.value })}
                  />
                  <button onClick={() => pickFile((p) => updateServer(i, { identity_file: p }))}>
                    選択
                  </button>
                </span>
                <button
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
        <footer className="log">
          {logLines.map((l, i) => (
            <div key={i}>{l}</div>
          ))}
        </footer>
      </div>
    </>
  );
}
