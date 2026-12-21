import { useCallback, useEffect, useRef, useState } from "react";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { getVersion } from "@tauri-apps/api/app";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "./api";
import type {
  Settings,
  DetectedSetup,
  EnvVar,
  SshKeyInfo,
  GithubKey,
  DeployStatus,
  ServerConfig,
} from "./types";

type Tab = "env" | "ssh" | "settings";

function mergeDetected(base: Settings, d: DetectedSetup): Settings {
  const servers = [...base.servers];
  for (const sv of d.servers) {
    if (!servers.some((s) => s.name === sv.name)) servers.push(sv);
  }
  const envFiles = [...(base.env_files ?? [])];
  for (const f of d.env_files ?? []) {
    if (!envFiles.includes(f)) envFiles.push(f);
  }
  return {
    ...base,
    repo_path: base.repo_path || d.repo_path || "",
    age_key_path: d.age_key_path || base.age_key_path,
    ssh_dir: d.ssh_dir || base.ssh_dir,
    env_files: envFiles,
    servers,
  };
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
  const [settings, setSettings] = useState<Settings | null>(null);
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
        if (!s.repo_path) {
          // 初回起動: WSL の中から設定候補を探して埋めておく
          try {
            const d = await api.detectSetup();
            const merged = mergeDetected(s, d);
            if (merged.repo_path) {
              await api.saveSettings(merged);
              setSettings(merged);
              for (const n of d.notes) log(n);
              log("設定を自動検出しました。設定タブで確認してください");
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

  return (
    <div className="app">
      <header>
        <h1>kagiya（鍵屋）</h1>
        <nav>
          <button className={tab === "env" ? "active" : ""} onClick={() => setTab("env")}>
            env編集
          </button>
          <button className={tab === "ssh" ? "active" : ""} onClick={() => setTab("ssh")}>
            SSH鍵
          </button>
          <button
            className={tab === "settings" ? "active" : ""}
            onClick={() => setTab("settings")}
          >
            設定
          </button>
        </nav>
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
      </header>

      <main>
        {tab === "env" && <EnvTab settings={settings} log={log} />}
        {tab === "ssh" && <SshTab settings={settings} log={log} />}
        {tab === "settings" && settings && (
          <SettingsTab
            settings={settings}
            setSettings={setSettings}
            log={log}
            appVersion={appVersion}
            updateState={updateState}
            onCheckUpdate={() => checkForUpdate(true)}
            onInstallUpdate={installUpdate}
          />
        )}
      </main>

      <footer className="log">
        {lines.map((l, i) => (
          <div key={i}>{l}</div>
        ))}
      </footer>
    </div>
  );
}

interface EnvFileSnapshot {
  vars: EnvVar[];
  original: Map<string, string>;
  shown: Set<string>;
  meta: string;
  prUrl: string;
}

function snapshotDirty(s: EnvFileSnapshot): boolean {
  if (s.vars.some((v) => s.original.get(v.name) !== v.value)) return true;
  return [...s.original.keys()].some((n) => !s.vars.some((v) => v.name === n));
}

function EnvTab({ settings, log }: { settings: Settings | null; log: (m: string) => void }) {
  const files =
    settings?.env_files && settings.env_files.length > 0
      ? settings.env_files
      : settings?.env_file
        ? [settings.env_file]
        : [];
  const [selected, setSelected] = useState<string>("");
  const [vars, setVars] = useState<EnvVar[]>([]);
  const [original, setOriginal] = useState<Map<string, string>>(new Map());
  const [shown, setShown] = useState<Set<string>>(new Set());
  const [meta, setMeta] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [prUrl, setPrUrl] = useState("");
  const [deploy, setDeploy] = useState<DeployStatus | null>(null);
  const newNameRef = useRef<HTMLInputElement>(null);
  const cacheRef = useRef<Map<string, EnvFileSnapshot>>(new Map());

  useEffect(() => {
    if (files.length > 0 && !files.includes(selected)) {
      setSelected(files[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files.join("\n")]);

  const takeSnapshot = (): EnvFileSnapshot => ({ vars, original, shown, meta, prUrl });
  const applySnapshot = (s: EnvFileSnapshot) => {
    setVars(s.vars);
    setOriginal(s.original);
    setShown(s.shown);
    setMeta(s.meta);
    setPrUrl(s.prUrl);
  };

  const loadFile = async (file: string) => {
    setBusy(true);
    try {
      const r = await api.envLoad(file);
      const snap: EnvFileSnapshot = {
        vars: r.vars,
        original: new Map(r.vars.map((v) => [v.name, v.value])),
        shown: new Set(),
        meta: `ブランチ: ${r.branch} / リモート: ${r.remote || "(なし)"}${r.dirty ? " / 未コミットの変更あり" : ""}`,
        prUrl: cacheRef.current.get(file)?.prUrl ?? "",
      };
      cacheRef.current.set(file, snap);
      applySnapshot(snap);
      log(`${file} を読み込みました（${r.vars.length}変数）`);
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
    const cached = cacheRef.current.get(file);
    if (cached) {
      applySnapshot(cached);
    } else {
      setVars([]);
      setOriginal(new Map());
      setShown(new Set());
      setMeta("");
      setPrUrl("");
      loadFile(file);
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
      log(`${selected} を再暗号化して保存しました（変更: ${changed.join(", ") || "なし"}）`);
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
      const url = await api.envCreatePr(
        selected,
        `chore(secrets): ${selected}を更新（kagiya）`,
        `kagiya（鍵屋）から暗号化env（${selected}）を更新しました。変更した変数名はPRの差分で確認できます（値は暗号化されています）。`,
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
      const d = await api.deployStatus();
      setDeploy(d);
      log(`デプロイ状態: ${d.state} ${d.conclusion}`);
    } catch (e) {
      log(`デプロイ確認失敗: ${e}`);
    }
  };

  if (!settings?.repo_path) {
    return <p className="hint">設定タブでリポジトリの場所とage鍵を指定してください。</p>;
  }
  if (files.length === 0) {
    return <p className="hint">設定タブで暗号化envファイルを登録してください。</p>;
  }

  const dirtyFiles = new Set<string>();
  for (const f of files) {
    const snap = f === selected ? takeSnapshot() : cacheRef.current.get(f);
    if (snap && snapshotDirty(snap)) dirtyFiles.add(f);
  }

  return (
    <section>
      <div className="row">
        <label className="file-select">
          envファイル
          <select value={selected} onChange={(e) => selectFile(e.target.value)} disabled={busy}>
            {files.map((f) => (
              <option key={f} value={f}>
                {dirtyFiles.has(f) ? "● " : ""}
                {f}
              </option>
            ))}
          </select>
        </label>
        <span className="hint">登録や追加は設定タブから（複数登録できます）</span>
      </div>
      <div className="row">
        <button onClick={load} disabled={busy}>
          envを読み込む
        </button>
        <button onClick={save} disabled={busy || !dirty}>
          保存（再暗号化）
        </button>
        <button onClick={createPr} disabled={busy}>
          PRを作成
        </button>
        <button onClick={checkDeploy} disabled={busy}>
          デプロイ確認
        </button>
        {dirty && (
          <span className="dirty">
            変更: {[...changedNames, ...deletedNames.map((n) => `${n}(削除)`)].join(", ")}
          </span>
        )}
      </div>
      {meta && <p className="meta">{meta}</p>}
      {prUrl && (
        <p className="meta">
          PR:{" "}
          <a href="#" onClick={(e) => { e.preventDefault(); openUrl(prUrl); }}>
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
        <p className="hint">設定タブでサーバーを追加してください。</p>
      )}
    </section>
  );
}

function SettingsTab({
  settings,
  setSettings,
  log,
  appVersion,
  updateState,
  onCheckUpdate,
  onInstallUpdate,
}: {
  settings: Settings;
  setSettings: (s: Settings) => void;
  log: (m: string) => void;
  appVersion: string;
  updateState: UpdateState;
  onCheckUpdate: () => void;
  onInstallUpdate: () => void;
}) {
  const [draft, setDraft] = useState<Settings>(settings);
  const [token, setToken] = useState("");
  const [hasToken, setHasToken] = useState(false);

  useEffect(() => {
    api.hasGithubToken().then(setHasToken).catch(() => setHasToken(false));
  }, []);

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
      const envFiles = draft.env_files.map((f) => f.trim()).filter(Boolean);
      const next: Settings = {
        ...draft,
        env_files: envFiles,
        env_file: envFiles[0] ?? draft.env_file,
      };
      await api.saveSettings(next);
      setSettings(next);
      setDraft(next);
      log("設定を保存しました");
    } catch (e) {
      log(`設定保存失敗: ${e}`);
    }
  };

  const scanEnvFiles = async () => {
    try {
      const found = await api.envListFiles();
      const merged = [...draft.env_files];
      for (const f of found) {
        if (!merged.includes(f)) merged.push(f);
      }
      setDraft({ ...draft, env_files: merged });
      log(
        found.length > 0
          ? `リポジトリから暗号化envファイルを${found.length}件見つけました。「設定を保存」で確定します`
          : "リポジトリ内に *.sops.env が見つかりませんでした",
      );
    } catch (e) {
      log(`envファイルの検索に失敗: ${e}`);
    }
  };

  const pickEnvFile = async () => {
    const p = await openDialog({ directory: false, multiple: false });
    if (typeof p !== "string") return;
    const norm = (x: string) => x.replace(/\\/g, "/").replace(/\/+$/, "");
    const repo = norm(draft.repo_path);
    const picked = norm(p);
    if (!repo || !picked.toLowerCase().startsWith(repo.toLowerCase() + "/")) {
      log("リポジトリの中のファイルを選んでください（相対パスで登録します）");
      return;
    }
    const rel = picked.slice(repo.length + 1);
    if (!draft.env_files.includes(rel)) {
      setDraft({ ...draft, env_files: [...draft.env_files, rel] });
    }
    log(`envファイルを追加しました: ${rel}（「設定を保存」で確定します）`);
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

  const updateServer = (i: number, patch: Partial<ServerConfig>) => {
    const servers = [...draft.servers];
    servers[i] = { ...servers[i], ...patch };
    setDraft({ ...draft, servers });
  };

  return (
    <section className="settings">
      <div className="row">
        <button onClick={detect}>WSLから自動検出</button>
        <span className="hint">
          WSL内のage鍵・リポジトリ・ssh configを探して入力欄へ入れます
        </span>
      </div>
      <label>
        リポジトリの場所
        <span className="row">
          <input
            value={draft.repo_path}
            onChange={(e) => setDraft({ ...draft, repo_path: e.target.value })}
            placeholder="\\wsl.localhost\Ubuntu\home\you\your-repo"
          />
          <button onClick={() => pickDir((p) => setDraft({ ...draft, repo_path: p }))}>
            選択
          </button>
        </span>
      </label>
      <h2>暗号化envファイル（複数登録できます）</h2>
      <p className="hint">
        リポジトリからの相対パスで登録します。env編集タブで切り替えて使えます。
      </p>
      {draft.env_files.map((f, i) => (
        <span key={i} className="row">
          <input
            value={f}
            placeholder="secrets/app.sops.env"
            onChange={(e) => {
              const env_files = [...draft.env_files];
              env_files[i] = e.target.value;
              setDraft({ ...draft, env_files });
            }}
          />
          <button
            onClick={() =>
              setDraft({ ...draft, env_files: draft.env_files.filter((_, j) => j !== i) })
            }
          >
            削除
          </button>
        </span>
      ))}
      <div className="row">
        <button onClick={() => setDraft({ ...draft, env_files: [...draft.env_files, ""] })}>
          ファイルパスを追加
        </button>
        <button onClick={pickEnvFile}>ファイルを選択して追加</button>
        <button onClick={scanEnvFiles}>リポジトリから探す</button>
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
        <button className="primary" onClick={save}>
          設定を保存
        </button>
      </div>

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
    </section>
  );
}
