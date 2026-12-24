import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "./api";
import type {
  Settings,
  TunnelStatus,
  VaultFolder,
  VaultItem,
  VaultItemType,
  VaultStatus,
} from "./types";

// 1Password風の3ペインUI（左: カテゴリー/タグ/フォルダ、中央: 項目一覧、右: 詳細・編集）。
// Bitwardenにタグ概念が無いため、タグは非表示カスタムフィールド "kagiya:tags" に
// カンマ区切りで保持する。複数タグが付けられ、ブラウザ拡張やWeb画面では通常の
// カスタムフィールドとして見えるだけで壊れない。フォルダはそのまま別軸で使う。

const TAG_FIELD = "kagiya:tags";

const TYPE_LABEL: Record<VaultItemType, string> = {
  1: "ログイン",
  2: "セキュアノート",
  3: "カード",
  4: "ID情報",
};

const TYPE_ICON: Record<VaultItemType, string> = {
  1: "🔑",
  2: "📝",
  3: "💳",
  4: "🪪",
};

type Filter =
  | { kind: "all" }
  | { kind: "favorite" }
  | { kind: "type"; type: VaultItemType }
  | { kind: "tag"; tag: string }
  | { kind: "folder"; id: string }
  | { kind: "trash" };

function itemTags(item: VaultItem): string[] {
  const f = (item.fields ?? []).find((x) => x.name === TAG_FIELD);
  if (!f?.value) return [];
  return f.value
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

function withTags(item: VaultItem, tags: string[]): VaultItem {
  const fields = (item.fields ?? []).filter((x) => x.name !== TAG_FIELD);
  if (tags.length > 0) {
    fields.push({ name: TAG_FIELD, value: tags.join(", "), type: 1 });
  }
  return { ...item, fields };
}

function emptyItem(type: VaultItemType): VaultItem {
  return {
    id: "",
    organizationId: null,
    collectionIds: null,
    folderId: null,
    type,
    name: "",
    notes: null,
    favorite: false,
    fields: [],
    login:
      type === 1
        ? { uris: [], username: "", password: "", totp: null }
        : null,
    card:
      type === 3
        ? {
            cardholderName: "",
            brand: "",
            number: "",
            expMonth: "",
            expYear: "",
            code: "",
          }
        : null,
    identity:
      type === 4
        ? {
            title: "",
            firstName: "",
            middleName: "",
            lastName: "",
            username: "",
            email: "",
            phone: "",
            address1: "",
            city: "",
            postalCode: "",
            country: "",
          }
        : null,
    secureNote: type === 2 ? { type: 0 } : null,
    reprompt: 0,
  };
}

function subtitle(item: VaultItem): string {
  if (item.type === 1) return item.login?.username ?? "";
  if (item.type === 3) {
    const n = item.card?.number ?? "";
    return n ? `•••• ${n.slice(-4)}` : (item.card?.cardholderName ?? "");
  }
  if (item.type === 4) return item.identity?.email ?? "";
  return (item.notes ?? "").split("\n")[0] ?? "";
}

export function generatePassword(
  length = 20,
  symbols = true,
  digits = true,
): string {
  let chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz";
  if (digits) chars += "23456789";
  if (symbols) chars += "!@#$%^&*()-_=+";
  const buf = new Uint32Array(length);
  crypto.getRandomValues(buf);
  return [...buf].map((n) => chars[n % chars.length]).join("");
}

async function copySecret(label: string, value: string, log: (m: string) => void) {
  try {
    await navigator.clipboard.writeText(value);
    log(`${label}をコピーしました（30秒後にクリップボードから消去します）`);
    setTimeout(async () => {
      try {
        if ((await navigator.clipboard.readText()) === value) {
          await navigator.clipboard.writeText("");
        }
      } catch {
        /* 消去できなくても致命的ではない */
      }
    }, 30_000);
  } catch (e) {
    log(`コピー失敗: ${e}`);
  }
}

const TUNNEL_STATE_LABEL: Record<TunnelStatus["state"], string> = {
  disabled: "無効",
  stopped: "停止中",
  connecting: "接続中…",
  connected: "接続中",
  external: "既に接続可能",
  error: "エラー",
};

export function TunnelStatusView({
  log,
  onStart,
}: {
  log: (m: string) => void;
  onStart?: () => Promise<void>;
}) {
  const [status, setStatus] = useState<TunnelStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const next = await api.tunnelStatus();
      setStatus((prev) =>
        prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next,
      );
    } catch {
      /* 状態取得の失敗は表示しない */
    }
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 5000);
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

export function VaultTab({
  settings,
  log,
}: {
  settings: Settings | null;
  log: (m: string) => void;
}) {
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [masterPassword, setMasterPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [connectResult, setConnectResult] = useState<
    { kind: "running" | "success" | "error"; text: string } | null
  >(null);

  const [items, setItems] = useState<VaultItem[]>([]);
  const [folders, setFolders] = useState<VaultFolder[]>([]);
  const [filter, setFilter] = useState<Filter>({ kind: "all" });
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<VaultItem | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [showSecrets, setShowSecrets] = useState<Record<string, boolean>>({});
  const [tagInput, setTagInput] = useState("");
  const [newFolderName, setNewFolderName] = useState("");
  const [totpCode, setTotpCode] = useState<string | null>(null);
  const [genLength, setGenLength] = useState(20);
  const [genSymbols, setGenSymbols] = useState(true);
  const [genDigits, setGenDigits] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const loadedRef = useRef(false);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await api.vaultStatus());
    } catch (e) {
      log(`vault状態の取得失敗: ${e}`);
    }
  }, [log]);

  const loadItems = useCallback(
    async (trash: boolean) => {
      const [list, folderList] = await Promise.all([
        api.vaultListItems(trash),
        api.vaultListFolders(),
      ]);
      setItems(list ?? []);
      setFolders(folderList ?? []);
    },
    [],
  );

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    if (status?.unlocked && !loadedRef.current) {
      loadedRef.current = true;
      loadItems(false).catch((e) => log(`項目一覧の取得失敗: ${e}`));
    }
    if (!status?.unlocked) loadedRef.current = false;
  }, [status?.unlocked, loadItems, log]);

  const connect = async () => {
    setBusy(true);
    setConnectResult({ kind: "running", text: "接続中…（ログイン・unlock・sync）" });
    try {
      const msg = await api.vaultConnect(masterPassword);
      setMasterPassword("");
      log(msg);
      await refreshStatus();
      await loadItems(false);
      setConnectResult({
        kind: "success",
        text: "接続できました（ログイン・unlock・sync完了）。",
      });
    } catch (e) {
      log(`vault接続失敗: ${e}`);
      setConnectResult({ kind: "error", text: `接続できませんでした: ${e}` });
      await refreshStatus();
    } finally {
      setBusy(false);
    }
  };

  const lock = async () => {
    try {
      await api.vaultLock();
      setItems([]);
      setDraft(null);
      setSelectedId(null);
      setConnectResult(null);
      log("vaultをロックしました");
      await refreshStatus();
    } catch (e) {
      log(`ロック失敗: ${e}`);
    }
  };

  const changeFilter = async (f: Filter) => {
    setFilter(f);
    setDraft(null);
    setSelectedId(null);
    setConfirmDelete(false);
    try {
      await loadItems(f.kind === "trash");
    } catch (e) {
      log(`項目一覧の取得失敗: ${e}`);
    }
  };

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const it of items) for (const t of itemTags(it)) set.add(t);
    return [...set].sort((a, b) => a.localeCompare(b, "ja"));
  }, [items]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items
      .filter((it) => {
        if (filter.kind === "favorite" && !it.favorite) return false;
        if (filter.kind === "type" && it.type !== filter.type) return false;
        if (filter.kind === "tag" && !itemTags(it).includes(filter.tag)) return false;
        if (filter.kind === "folder" && it.folderId !== filter.id) return false;
        if (!q) return true;
        const hay = [
          it.name,
          subtitle(it),
          it.login?.username ?? "",
          ...(it.login?.uris ?? []).map((u) => u.uri),
          ...itemTags(it),
        ]
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => a.name.localeCompare(b.name, "ja"));
  }, [items, filter, search]);

  const select = (item: VaultItem) => {
    setSelectedId(item.id);
    setDraft(structuredClone(item));
    setIsNew(false);
    setShowSecrets({});
    setTotpCode(null);
    setConfirmDelete(false);
    setTagInput("");
  };

  const startNew = (type: VaultItemType) => {
    const item = emptyItem(type);
    if (filter.kind === "folder") item.folderId = filter.id;
    const base = filter.kind === "tag" ? withTags(item, [filter.tag]) : item;
    setDraft(base);
    setSelectedId(null);
    setIsNew(true);
    setShowSecrets({});
    setTotpCode(null);
    setConfirmDelete(false);
  };

  const save = async (force = false) => {
    if (!draft) return;
    setBusy(true);
    try {
      if (isNew && draft.type === 1 && !force) {
        const uri = draft.login?.uris[0]?.uri ?? "";
        const dups = await api.vaultFindDuplicates(draft.name, uri);
        if (dups.length > 0) {
          const ok = window.confirm(
            `同名または同サイトの項目が既にあります:\n${dups
              .map((d) => `・${d.name}${d.uris.length ? `（${d.uris.join(", ")}）` : ""}`)
              .join("\n")}\nそれでも登録しますか？`,
          );
          if (!ok) return;
        }
      }
      const saved = await api.vaultSaveItem(draft);
      log(`「${saved.name}」を${isNew ? "登録" : "保存"}しました`);
      await loadItems(filter.kind === "trash");
      setDraft(structuredClone(saved));
      setSelectedId(saved.id);
      setIsNew(false);
    } catch (e) {
      log(`保存失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const toggleFavorite = async (item: VaultItem) => {
    try {
      const saved = await api.vaultSaveItem({ ...item, favorite: !item.favorite });
      setItems((prev) => prev.map((x) => (x.id === saved.id ? saved : x)));
      if (draft?.id === saved.id) setDraft(structuredClone(saved));
    } catch (e) {
      log(`お気に入り切替失敗: ${e}`);
    }
  };

  const remove = async (permanent: boolean) => {
    if (!draft?.id) return;
    setBusy(true);
    try {
      await api.vaultDeleteItem(draft.id, permanent);
      log(permanent ? "項目を完全削除しました" : "項目をゴミ箱へ移動しました");
      setDraft(null);
      setSelectedId(null);
      setConfirmDelete(false);
      await loadItems(filter.kind === "trash");
    } catch (e) {
      log(`削除失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    if (!draft?.id) return;
    setBusy(true);
    try {
      await api.vaultRestoreItem(draft.id);
      log("項目をゴミ箱から復元しました");
      setDraft(null);
      setSelectedId(null);
      await loadItems(true);
    } catch (e) {
      log(`復元失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const addTag = () => {
    if (!draft) return;
    const tag = tagInput.trim().replace(/,/g, "");
    if (!tag) return;
    const tags = itemTags(draft);
    if (!tags.includes(tag)) setDraft(withTags(draft, [...tags, tag]));
    setTagInput("");
  };

  const createFolder = async () => {
    const name = newFolderName.trim();
    if (!name) return;
    try {
      const folder = await api.vaultCreateFolder(name);
      setFolders((prev) => [...prev, folder]);
      setNewFolderName("");
      log(`フォルダ「${name}」を作成しました`);
    } catch (e) {
      log(`フォルダ作成失敗: ${e}`);
    }
  };

  const deleteFolder = async (folder: VaultFolder) => {
    if (!window.confirm(`フォルダ「${folder.name}」を削除しますか？（項目自体は残ります）`))
      return;
    try {
      await api.vaultDeleteFolder(folder.id);
      setFolders((prev) => prev.filter((f) => f.id !== folder.id));
      if (filter.kind === "folder" && filter.id === folder.id)
        await changeFilter({ kind: "all" });
      log(`フォルダ「${folder.name}」を削除しました`);
    } catch (e) {
      log(`フォルダ削除失敗: ${e}`);
    }
  };

  const fetchTotp = async () => {
    if (!draft?.id) return;
    try {
      setTotpCode(await api.vaultGetTotp(draft.id));
    } catch (e) {
      log(`TOTP取得失敗: ${e}`);
    }
  };

  const vaultUrl = status?.server_url || settings?.vault_url || "";
  if (!status) return <p className="hint">vaultの状態を確認中…</p>;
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

  if (!status.unlocked) {
    return (
      <section className="settings vault-unlock">
        <h2>vaultへ接続</h2>
        <p className="hint">
          サーバー: {vaultUrl}
          {status.user_email ? ` / ${status.user_email}` : ""} / ロック中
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
        <span className="row">
          <input
            type="password"
            value={masterPassword}
            onChange={(e) => setMasterPassword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && masterPassword && !busy) connect();
            }}
            placeholder="マスターパスワード（保存されません）"
            style={{ flex: 1 }}
            autoFocus
          />
          <button
            className="primary"
            onClick={connect}
            disabled={busy || !masterPassword}
          >
            {busy ? "接続中…" : "unlockして接続"}
          </button>
        </span>
      </section>
    );
  }

  const secretRow = (
    label: string,
    value: string,
    onChange: ((v: string) => void) | null,
    key: string,
  ) => (
    <label>
      {label}
      <span className="row">
        <input
          type={showSecrets[key] ? "text" : "password"}
          value={value}
          readOnly={!onChange}
          onChange={(e) => onChange?.(e.target.value)}
          style={{ flex: 1 }}
        />
        <button
          onClick={() => setShowSecrets((s) => ({ ...s, [key]: !s[key] }))}
        >
          {showSecrets[key] ? "隠す" : "表示"}
        </button>
        <button onClick={() => copySecret(label, value, log)} disabled={!value}>
          コピー
        </button>
      </span>
    </label>
  );

  const plainRow = (
    label: string,
    value: string,
    onChange: (v: string) => void,
    placeholder = "",
  ) => (
    <label>
      {label}
      <span className="row">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          style={{ flex: 1 }}
        />
        <button onClick={() => copySecret(label, value, log)} disabled={!value}>
          コピー
        </button>
      </span>
    </label>
  );

  const navButton = (f: Filter, label: string, count?: number) => {
    const active = JSON.stringify(filter) === JSON.stringify(f);
    return (
      <button
        key={label}
        className={`vault-nav-item${active ? " active" : ""}`}
        onClick={() => changeFilter(f)}
      >
        <span>{label}</span>
        {count !== undefined && <span className="vault-count">{count}</span>}
      </button>
    );
  };

  return (
    <div className="vault-layout">
      <aside className="vault-pane vault-categories">
        <input
          className="vault-search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="検索"
        />
        <div className="vault-nav">
          {navButton({ kind: "all" }, "すべての項目", items.length)}
          {navButton(
            { kind: "favorite" },
            "★ お気に入り",
            items.filter((i) => i.favorite).length,
          )}
          {([1, 2, 3, 4] as VaultItemType[]).map((t) =>
            navButton(
              { kind: "type", type: t },
              `${TYPE_ICON[t]} ${TYPE_LABEL[t]}`,
              items.filter((i) => i.type === t).length,
            ),
          )}
          {navButton({ kind: "trash" }, "🗑 ゴミ箱")}
        </div>
        <h3>タグ</h3>
        <div className="vault-nav">
          {allTags.length === 0 && <p className="hint">タグはまだありません</p>}
          {allTags.map((tag) =>
            navButton(
              { kind: "tag", tag },
              `# ${tag}`,
              items.filter((i) => itemTags(i).includes(tag)).length,
            ),
          )}
        </div>
        <h3>フォルダ</h3>
        <div className="vault-nav">
          {folders.map((folder) => (
            <span key={folder.id} className="vault-folder-row">
              {navButton(
                { kind: "folder", id: folder.id },
                `📁 ${folder.name}`,
                items.filter((i) => i.folderId === folder.id).length,
              )}
              <button
                className="vault-folder-delete"
                title="フォルダを削除"
                onClick={() => deleteFolder(folder)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
        <span className="row">
          <input
            value={newFolderName}
            onChange={(e) => setNewFolderName(e.target.value)}
            placeholder="新しいフォルダ"
            style={{ flex: 1, minWidth: 0 }}
          />
          <button onClick={createFolder} disabled={!newFolderName.trim()}>
            追加
          </button>
        </span>
        <div className="vault-side-footer">
          <TunnelStatusView log={log} />
          <div className="row">
            <button
              onClick={async () => {
                try {
                  await api.vaultSync();
                  await loadItems(filter.kind === "trash");
                  log("vaultを同期しました");
                } catch (e) {
                  log(`同期失敗: ${e}`);
                }
              }}
              disabled={busy}
            >
              同期
            </button>
            <button onClick={lock} disabled={busy}>
              ロックする
            </button>
          </div>
        </div>
      </aside>

      <section className="vault-pane vault-list">
        <div className="vault-list-head">
          <span className="hint">{visible.length}件</span>
          <select
            value=""
            onChange={(e) => {
              if (e.target.value) startNew(Number(e.target.value) as VaultItemType);
            }}
            disabled={filter.kind === "trash"}
          >
            <option value="">＋ 新規作成</option>
            {([1, 2, 3, 4] as VaultItemType[]).map((t) => (
              <option key={t} value={t}>
                {TYPE_ICON[t]} {TYPE_LABEL[t]}
              </option>
            ))}
          </select>
        </div>
        <div className="vault-items">
          {visible.length === 0 && <p className="hint">項目がありません</p>}
          {visible.map((item) => (
            <button
              key={item.id}
              className={`vault-item${item.id === selectedId ? " active" : ""}`}
              onClick={() => select(item)}
            >
              <span className="vault-item-icon">{TYPE_ICON[item.type]}</span>
              <span className="vault-item-main">
                <span className="vault-item-name">
                  {item.favorite ? "★ " : ""}
                  {item.name}
                </span>
                <span className="vault-item-sub">{subtitle(item)}</span>
                {itemTags(item).length > 0 && (
                  <span className="vault-item-tags">
                    {itemTags(item).map((t) => `#${t}`).join(" ")}
                  </span>
                )}
              </span>
            </button>
          ))}
        </div>
      </section>

      <section className="vault-pane vault-detail">
        {!draft ? (
          <p className="hint">左の一覧から項目を選ぶか、新規作成してください。</p>
        ) : (
          <>
            <div className="vault-detail-head">
              <span className="vault-item-icon big">{TYPE_ICON[draft.type]}</span>
              <input
                className="vault-name-input"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder={`${TYPE_LABEL[draft.type]}の名前`}
              />
              <button
                title="お気に入り"
                onClick={() =>
                  draft.id
                    ? toggleFavorite(draft)
                    : setDraft({ ...draft, favorite: !draft.favorite })
                }
              >
                {draft.favorite ? "★" : "☆"}
              </button>
            </div>
            <p className="hint">{TYPE_LABEL[draft.type]}{isNew ? "（新規）" : ""}</p>

            {draft.type === 1 && draft.login && (
              <>
                {plainRow("ユーザー名", draft.login.username ?? "", (v) =>
                  setDraft({ ...draft, login: { ...draft.login!, username: v } }),
                )}
                {secretRow(
                  "パスワード",
                  draft.login.password ?? "",
                  (v) =>
                    setDraft({ ...draft, login: { ...draft.login!, password: v } }),
                  "password",
                )}
                <div className="vault-generator">
                  <span className="hint">パスワード生成</span>
                  <label>
                    長さ
                    <input
                      type="number"
                      min={8}
                      max={64}
                      value={genLength}
                      onChange={(e) => setGenLength(Number(e.target.value) || 20)}
                      style={{ width: 64 }}
                    />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={genSymbols}
                      onChange={(e) => setGenSymbols(e.target.checked)}
                    />
                    記号
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={genDigits}
                      onChange={(e) => setGenDigits(e.target.checked)}
                    />
                    数字
                  </label>
                  <button
                    onClick={() => {
                      setDraft({
                        ...draft,
                        login: {
                          ...draft.login!,
                          password: generatePassword(genLength, genSymbols, genDigits),
                        },
                      });
                      setShowSecrets((s) => ({ ...s, password: true }));
                    }}
                  >
                    生成して入れる
                  </button>
                </div>
                <label>
                  URL
                  {(draft.login.uris.length ? draft.login.uris : [{ match: null, uri: "" }]).map(
                    (u, i) => (
                      <span className="row" key={i}>
                        <input
                          value={u.uri}
                          placeholder="例: https://example.com/login"
                          onChange={(e) => {
                            const uris = [...draft.login!.uris];
                            uris[i] = { match: u.match ?? null, uri: e.target.value };
                            setDraft({ ...draft, login: { ...draft.login!, uris } });
                          }}
                          style={{ flex: 1 }}
                        />
                        <button
                          disabled={!u.uri}
                          onClick={() => openUrl(u.uri).catch((e) => log(`URLを開けません: ${e}`))}
                        >
                          開く
                        </button>
                        <button
                          onClick={() => {
                            const uris = draft.login!.uris.filter((_, j) => j !== i);
                            setDraft({ ...draft, login: { ...draft.login!, uris } });
                          }}
                        >
                          ×
                        </button>
                      </span>
                    ),
                  )}
                  <button
                    onClick={() =>
                      setDraft({
                        ...draft,
                        login: {
                          ...draft.login!,
                          uris: [...draft.login!.uris, { match: null, uri: "" }],
                        },
                      })
                    }
                  >
                    URLを追加
                  </button>
                </label>
                {secretRow(
                  "TOTPシークレット",
                  draft.login.totp ?? "",
                  (v) =>
                    setDraft({
                      ...draft,
                      login: { ...draft.login!, totp: v || null },
                    }),
                  "totp-secret",
                )}
                {draft.id && draft.login.totp && (
                  <div className="row">
                    <button onClick={fetchTotp}>ワンタイムコードを表示</button>
                    {totpCode && (
                      <>
                        <strong className="vault-totp">{totpCode}</strong>
                        <button onClick={() => copySecret("TOTPコード", totpCode, log)}>
                          コピー
                        </button>
                      </>
                    )}
                  </div>
                )}
              </>
            )}

            {draft.type === 3 && draft.card && (
              <>
                {plainRow("カード名義人", draft.card.cardholderName ?? "", (v) =>
                  setDraft({ ...draft, card: { ...draft.card!, cardholderName: v } }),
                )}
                {plainRow("ブランド", draft.card.brand ?? "", (v) =>
                  setDraft({ ...draft, card: { ...draft.card!, brand: v } }),
                )}
                {secretRow("カード番号", draft.card.number ?? "", (v) =>
                  setDraft({ ...draft, card: { ...draft.card!, number: v } }),
                "card-number")}
                <span className="row">
                  <label style={{ flex: 1 }}>
                    有効期限（月）
                    <input
                      value={draft.card.expMonth ?? ""}
                      onChange={(e) =>
                        setDraft({ ...draft, card: { ...draft.card!, expMonth: e.target.value } })
                      }
                      style={{ width: "100%" }}
                    />
                  </label>
                  <label style={{ flex: 1 }}>
                    有効期限（年）
                    <input
                      value={draft.card.expYear ?? ""}
                      onChange={(e) =>
                        setDraft({ ...draft, card: { ...draft.card!, expYear: e.target.value } })
                      }
                      style={{ width: "100%" }}
                    />
                  </label>
                </span>
                {secretRow("セキュリティコード", draft.card.code ?? "", (v) =>
                  setDraft({ ...draft, card: { ...draft.card!, code: v } }),
                "card-code")}
              </>
            )}

            {draft.type === 4 && draft.identity && (
              <>
                {plainRow("姓", draft.identity.lastName ?? "", (v) =>
                  setDraft({ ...draft, identity: { ...draft.identity!, lastName: v } }),
                )}
                {plainRow("名", draft.identity.firstName ?? "", (v) =>
                  setDraft({ ...draft, identity: { ...draft.identity!, firstName: v } }),
                )}
                {plainRow("ユーザー名", draft.identity.username ?? "", (v) =>
                  setDraft({ ...draft, identity: { ...draft.identity!, username: v } }),
                )}
                {plainRow("メールアドレス", draft.identity.email ?? "", (v) =>
                  setDraft({ ...draft, identity: { ...draft.identity!, email: v } }),
                )}
                {plainRow("電話番号", draft.identity.phone ?? "", (v) =>
                  setDraft({ ...draft, identity: { ...draft.identity!, phone: v } }),
                )}
                {plainRow("住所", draft.identity.address1 ?? "", (v) =>
                  setDraft({ ...draft, identity: { ...draft.identity!, address1: v } }),
                )}
                {plainRow("市区町村", draft.identity.city ?? "", (v) =>
                  setDraft({ ...draft, identity: { ...draft.identity!, city: v } }),
                )}
                {plainRow("郵便番号", draft.identity.postalCode ?? "", (v) =>
                  setDraft({ ...draft, identity: { ...draft.identity!, postalCode: v } }),
                )}
                {plainRow("国", draft.identity.country ?? "", (v) =>
                  setDraft({ ...draft, identity: { ...draft.identity!, country: v } }),
                )}
              </>
            )}

            <label>
              メモ
              <textarea
                value={draft.notes ?? ""}
                onChange={(e) => setDraft({ ...draft, notes: e.target.value || null })}
                rows={draft.type === 2 ? 10 : 4}
                style={{ width: "100%" }}
              />
            </label>

            <h3>タグ</h3>
            <div className="row">
              {itemTags(draft).map((tag) => (
                <span key={tag} className="vault-tag-chip">
                  #{tag}
                  <button
                    title="タグを外す"
                    onClick={() =>
                      setDraft(withTags(draft, itemTags(draft).filter((t) => t !== tag)))
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
              <input
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") addTag();
                }}
                placeholder="タグを追加"
                list="vault-tag-candidates"
              />
              <datalist id="vault-tag-candidates">
                {allTags.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
              <button onClick={addTag} disabled={!tagInput.trim()}>
                追加
              </button>
            </div>

            <label>
              フォルダ
              <select
                value={draft.folderId ?? ""}
                onChange={(e) =>
                  setDraft({ ...draft, folderId: e.target.value || null })
                }
              >
                <option value="">（なし）</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </label>

            <h3>カスタムフィールド</h3>
            {(draft.fields ?? [])
              .filter((f) => f.name !== TAG_FIELD)
              .map((field, i) => (
                <span className="row" key={i}>
                  <input
                    value={field.name}
                    placeholder="名前"
                    onChange={(e) => {
                      const fields = [...draft.fields];
                      const idx = fields.indexOf(field);
                      fields[idx] = { ...field, name: e.target.value };
                      setDraft({ ...draft, fields });
                    }}
                  />
                  <input
                    type={field.type === 1 && !showSecrets[`field-${i}`] ? "password" : "text"}
                    value={field.value}
                    placeholder="値"
                    onChange={(e) => {
                      const fields = [...draft.fields];
                      const idx = fields.indexOf(field);
                      fields[idx] = { ...field, value: e.target.value };
                      setDraft({ ...draft, fields });
                    }}
                    style={{ flex: 1 }}
                  />
                  <button
                    onClick={() =>
                      setShowSecrets((s) => ({ ...s, [`field-${i}`]: !s[`field-${i}`] }))
                    }
                  >
                    {showSecrets[`field-${i}`] ? "隠す" : "表示"}
                  </button>
                  <button onClick={() => copySecret(field.name || "フィールド", field.value, log)}>
                    コピー
                  </button>
                  <button
                    onClick={() =>
                      setDraft({
                        ...draft,
                        fields: draft.fields.filter((f) => f !== field),
                      })
                    }
                  >
                    ×
                  </button>
                </span>
              ))}
            <button
              onClick={() =>
                setDraft({
                  ...draft,
                  fields: [...(draft.fields ?? []), { name: "", value: "", type: 0 }],
                })
              }
            >
              フィールドを追加
            </button>

            <div className="row vault-detail-actions">
              {filter.kind === "trash" ? (
                <>
                  <button className="primary" onClick={restore} disabled={busy}>
                    復元する
                  </button>
                  {!confirmDelete ? (
                    <button onClick={() => setConfirmDelete(true)} disabled={busy}>
                      完全に削除
                    </button>
                  ) : (
                    <button onClick={() => remove(true)} disabled={busy}>
                      本当に完全削除する
                    </button>
                  )}
                </>
              ) : (
                <>
                  <button
                    className="primary"
                    onClick={() => save()}
                    disabled={busy || !draft.name.trim()}
                  >
                    {isNew ? "登録する" : "保存する"}
                  </button>
                  {!isNew &&
                    (!confirmDelete ? (
                      <button onClick={() => setConfirmDelete(true)} disabled={busy}>
                        ゴミ箱へ移動
                      </button>
                    ) : (
                      <button onClick={() => remove(false)} disabled={busy}>
                        本当にゴミ箱へ移動する
                      </button>
                    ))}
                </>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
