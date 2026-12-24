import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api } from "./api";
import type {
  BrowserKind,
  BrowserPreview,
  BrowserSources,
  Settings,
  TunnelStatus,
  VaultFolder,
  VaultItem,
  VaultItemType,
  VaultStatus,
} from "./types";
import "./vault.css";

// 項目一覧と詳細の2ペイン。カテゴリー/タグ/フォルダの選択はApp側のサイドバーが持ち、
// vaultFilterで受け取る。サイドバーの表示に必要な情報はonVaultMetaで返す。
//
// Bitwardenにタグ概念が無いため、タグは非表示カスタムフィールド "kagiya:tags" に
// カンマ区切りで保持する。ブラウザ拡張やWeb画面では通常のカスタムフィールドとして
// 見えるだけで壊れない。

export interface VaultFilter {
  kind:
    | "all"
    | "favorite"
    | "login"
    | "note"
    | "card"
    | "identity"
    | "trash"
    | "tag"
    | "folder";
  /** tagはタグ名、folderはフォルダid */
  value?: string;
}

export interface VaultMeta {
  tags: string[];
  folders: { id: string; name: string }[];
  unlocked: boolean;
}

export interface VaultTabProps {
  settings: Settings | null;
  log: (m: string) => void;
  /** 省略時はすべての項目 */
  vaultFilter?: VaultFilter;
  /** unlock状態・タグ・フォルダの内容が変わったときだけ呼ぶ */
  onVaultMeta?: (meta: VaultMeta) => void;
}

type Log = (m: string) => void;
type Ask = (message: string, okLabel: string) => Promise<boolean>;

const ALL_FILTER: VaultFilter = { kind: "all" };
const TAG_FIELD = "kagiya:tags";
const ITEM_TYPES: VaultItemType[] = [1, 2, 3, 4];

const TYPE_LABEL: Record<VaultItemType, string> = {
  1: "ログイン",
  2: "セキュアノート",
  3: "カード",
  4: "ID情報",
};

const FILTER_TYPE: Partial<Record<VaultFilter["kind"], VaultItemType>> = {
  login: 1,
  note: 2,
  card: 3,
  identity: 4,
};

const ICONS = {
  key: "M8 15.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9ZM12.5 11H21v3.5M17 11v3",
  note: "M6 3.5h8.5L19 8v12.5H6zM14 3.5V8.5h5M9 12.5h7M9 16h5",
  card: "M3 6h18v12.5H3zM3 10h18M6.5 15h4",
  person:
    "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM4.5 20.5c.6-4 3.6-6 7.5-6s6.9 2 7.5 6",
  search: "M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13ZM15.3 15.3l5.2 5.2",
  star: "m12 3.6 2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z",
  plus: "M12 5v14M5 12h14",
  copy: "M9 9h11v11H9zM15 9V4H4v11h5",
  check: "m5 12.5 4.5 4.5L19 7.5",
  eye: "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12ZM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
  eyeOff:
    "M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12ZM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM4 4l16 16",
  open: "M13.5 4H20v6.5M20 4l-9 9M17 13.5V20H4V7h6.5",
  close: "M6 6l12 12M18 6 6 18",
  trash: "M4.5 6.5h15M9 6.5V4h6v2.5M6.5 6.5l1 14h9l1-14M10 10.5v6M14 10.5v6",
  folder: "M3 6h6.5l2 2.5H21V19H3z",
  sync: "M20 9.5A8.3 8.3 0 0 0 5 8L3.5 10M3.5 5v5h5M4 14.5A8.3 8.3 0 0 0 19 16l1.5-2M20.5 19v-5h-5",
  lock: "M5.5 11h13v9.5h-13zM8.5 11V7.5a3.5 3.5 0 0 1 7 0V11M12 14.5V17",
  back: "M14.5 5l-7 7 7 7",
  play: "M8 5.5v13l10-6.5z",
  stop: "M7 7h10v10H7z",
  download: "M12 4v11M7.5 11l4.5 4.5 4.5-4.5M4.5 19.5h15",
  dice: "M4.5 4.5h15v15h-15zM9 9h.01M15 9h.01M12 12h.01M9 15h.01M15 15h.01",
} as const;

type IconName = keyof typeof ICONS;

const TYPE_ICON: Record<VaultItemType, IconName> = {
  1: "key",
  2: "note",
  3: "card",
  4: "person",
};

function Icon({ name, filled = false }: { name: IconName; filled?: boolean }) {
  return (
    <svg
      className="vault-icon"
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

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

async function copySecret(label: string, value: string, log: Log): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
  } catch (e) {
    log(`コピー失敗: ${e}`);
    return false;
  }
  log(`${label}をコピーしました（30秒後に消去）`);
  setTimeout(async () => {
    try {
      if ((await navigator.clipboard.readText()) === value) {
        await navigator.clipboard.writeText("");
      }
    } catch {
      /* 消去できなくても致命的ではない */
    }
  }, 30_000);
  return true;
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
  compact = false,
}: {
  log: Log;
  onStart?: () => Promise<void>;
  /** 1行に収める。トンネルが無効なら何も出さない */
  compact?: boolean;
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
    if (compact) return null;
    return (
      <p
        className="vault-tunnel"
        title="設定で有効にすると、kagiyaの起動中だけ自動で接続します"
      >
        <span className="vault-tunnel-dot" />
        SSHトンネル: 無効
      </p>
    );
  }
  const text = `SSHトンネル: ${TUNNEL_STATE_LABEL[status.state]}`;
  const full = status.message ? `${text} — ${status.message}` : text;
  return (
    <div
      className={`vault-tunnel${compact ? " is-compact" : ""}`}
      data-state={status.state}
    >
      <span className="vault-tunnel-dot" />
      <span className="vault-tunnel-text" title={full}>
        {compact ? text : full}
      </span>
      <IconButton icon="play" label="トンネルを開始" onClick={start} disabled={busy} />
      <IconButton icon="stop" label="トンネルを停止" onClick={stop} disabled={busy} />
    </div>
  );
}

type ConnectResult = { kind: "running" | "success" | "error"; text: string };

export function VaultTab({
  settings,
  log,
  vaultFilter = ALL_FILTER,
  onVaultMeta,
}: VaultTabProps) {
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [connectResult, setConnectResult] = useState<ConnectResult | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await api.vaultStatus());
    } catch (e) {
      log(`vault状態の取得失敗: ${e}`);
    }
  }, [log]);

  useEffect(() => {
    refreshStatus();
  }, [refreshStatus]);

  // App側が毎回新しい関数を渡しても再送しないよう、最新の関数と送信済みの内容をrefで持つ
  const metaCallback = useRef(onVaultMeta);
  const lastMeta = useRef("");
  useEffect(() => {
    metaCallback.current = onVaultMeta;
  });
  const emitMeta = useCallback((meta: VaultMeta) => {
    const key = JSON.stringify(meta);
    if (key === lastMeta.current) return;
    lastMeta.current = key;
    metaCallback.current?.(meta);
  }, []);

  const vaultUrl = status?.server_url || settings?.vault_url || "";
  const configured = Boolean(vaultUrl && status?.has_api_key);
  const ready = Boolean(configured && status?.unlocked);
  const known = status !== null;

  useEffect(() => {
    if (known && !ready) emitMeta({ tags: [], folders: [], unlocked: false });
  }, [known, ready, emitMeta]);

  // 接続成功の表示は数秒で消す
  useEffect(() => {
    if (connectResult?.kind !== "success") return;
    const id = setTimeout(() => setConnectResult(null), 4000);
    return () => clearTimeout(id);
  }, [connectResult]);

  const connect = async (masterPassword: string): Promise<boolean> => {
    setConnectResult({ kind: "running", text: "接続中…" });
    let ok = false;
    try {
      log(await api.vaultConnect(masterPassword));
      setConnectResult({ kind: "success", text: "接続できました" });
      ok = true;
    } catch (e) {
      log(`vault接続失敗: ${e}`);
      setConnectResult({ kind: "error", text: `接続できませんでした: ${e}` });
    }
    await refreshStatus();
    return ok;
  };

  const lock = async () => {
    try {
      await api.vaultLock();
      setConnectResult(null);
      log("vaultをロックしました");
      await refreshStatus();
    } catch (e) {
      log(`ロック失敗: ${e}`);
    }
  };

  if (!status) {
    return (
      <div className="vault-gate">
        <p className="vault-muted">確認中…</p>
      </div>
    );
  }
  if (!configured) {
    const missing = [
      !vaultUrl ? "URL" : null,
      !status.has_api_key ? "個人APIキー" : null,
    ].filter(Boolean);
    const help =
      "登録した項目は、サーバーURLをvaultに向けたBitwardenブラウザ拡張で自動入力できます";
    return (
      <div className="vault-gate">
        <section className="vault-gate-card">
          <span className="vault-gate-mark">
            <Icon name="key" />
          </span>
          <h2 className="vault-gate-title">vaultが未設定です</h2>
          <p className="vault-muted">
            設定で{missing.join("と")}を登録してください。
            <span
              className="vault-help"
              tabIndex={0}
              role="note"
              title={help}
              aria-label={help}
            >
              ?
            </span>
          </p>
        </section>
      </div>
    );
  }
  if (!status.unlocked) {
    return (
      <UnlockScreen
        server={vaultUrl}
        email={status.user_email}
        result={connectResult}
        onConnect={connect}
        log={log}
      />
    );
  }
  return (
    <VaultBrowser
      filter={vaultFilter}
      notice={connectResult?.kind === "success" ? connectResult.text : null}
      onMeta={emitMeta}
      onLock={lock}
      log={log}
    />
  );
}

function UnlockScreen({
  server,
  email,
  result,
  onConnect,
  log,
}: {
  server: string;
  email: string;
  result: ConnectResult | null;
  onConnect: (masterPassword: string) => Promise<boolean>;
  log: Log;
}) {
  const [password, setPassword] = useState("");
  const busy = result?.kind === "running";

  return (
    <div className="vault-gate">
      <form
        className="vault-gate-card"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!password || busy) return;
          if (await onConnect(password)) setPassword("");
        }}
      >
        <span className="vault-gate-mark">
          <Icon name="lock" />
        </span>
        <h2 className="vault-gate-title">ロックを解除</h2>
        <p className="vault-gate-account" title={server}>
          {email && <strong>{email}</strong>}
          <span>{server}</span>
        </p>
        <input
          type="password"
          className="vault-gate-input"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="マスターパスワード"
          aria-label="マスターパスワード"
          title="保存されません"
          autoComplete="off"
          autoFocus
        />
        <button
          type="submit"
          className="vault-btn is-primary vault-gate-submit"
          disabled={busy || !password}
        >
          {busy ? "接続中…" : "ロックを解除"}
        </button>
        {result && (
          <p className="vault-result" data-kind={result.kind} role="status">
            {result.text}
          </p>
        )}
        <TunnelStatusView log={log} />
      </form>
    </div>
  );
}

interface OpenItem {
  key: number;
  item: VaultItem;
  isNew: boolean;
  trash: boolean;
}

interface Question {
  message: string;
  okLabel: string;
  resolve: (ok: boolean) => void;
}

const collator = new Intl.Collator("ja");
const IS_MAC = /Mac/.test(navigator.platform);

function VaultBrowser({
  filter,
  notice,
  onMeta,
  onLock,
  log,
}: {
  filter: VaultFilter;
  notice: string | null;
  onMeta: (meta: VaultMeta) => void;
  onLock: () => Promise<void>;
  log: Log;
}) {
  // ゴミ箱を別に持つので、ゴミ箱の表示中もサイドバーのタグ一覧は変わらない
  const [items, setItems] = useState<VaultItem[]>([]);
  const [trashItems, setTrashItems] = useState<VaultItem[]>([]);
  const [folders, setFolders] = useState<VaultFolder[]>([]);
  const [loaded, setLoaded] = useState({ live: false, trash: false });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<OpenItem | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [question, setQuestion] = useState<Question | null>(null);
  const [importing, setImporting] = useState(false);

  const shellRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLElement>(null);
  const seq = useRef({ live: 0, trash: 0 });
  const openKey = useRef(0);
  const dirtyRef = useRef(false);
  const focusDetail = useRef(false);

  const ask = useCallback<Ask>(
    (message, okLabel) =>
      new Promise((resolve) => setQuestion({ message, okLabel, resolve })),
    [],
  );
  const canLeave = useCallback(
    async () =>
      !dirtyRef.current ||
      (await ask("保存していない変更を破棄しますか？", "破棄する")),
    [ask],
  );

  const reload = useCallback(
    async (trash: boolean) => {
      const kind = trash ? "trash" : "live";
      const n = ++seq.current[kind];
      try {
        const [list, folderList] = await Promise.all([
          api.vaultListItems(trash),
          api.vaultListFolders(),
        ]);
        if (n !== seq.current[kind]) return;
        if (trash) setTrashItems(list ?? []);
        else setItems(list ?? []);
        setFolders(folderList ?? []);
        setLoaded((prev) => (prev[kind] ? prev : { ...prev, [kind]: true }));
        setLoadError(null);
      } catch (e) {
        if (n !== seq.current[kind]) return;
        log(`項目一覧の取得失敗: ${e}`);
        setLoadError(String(e));
      }
    },
    [log],
  );

  const tags = useMemo(() => {
    const set = new Set<string>();
    for (const it of items) for (const t of itemTags(it)) set.add(t);
    return [...set].sort(collator.compare);
  }, [items]);

  const metaReady = loaded.live || loadError !== null;
  useEffect(() => {
    if (!metaReady) return;
    onMeta({
      tags,
      folders: folders.map(({ id, name }) => ({ id, name })),
      unlocked: true,
    });
  }, [metaReady, tags, folders, onMeta]);

  // 選択中のフォルダが削除されたら、すべての項目として扱う
  const filterValue = filter.value;
  const folder =
    filter.kind === "folder" ? folders.find((f) => f.id === filterValue) : undefined;
  const filterKind =
    filter.kind === "folder" && loaded.live && !folder ? "all" : filter.kind;
  const isTrash = filterKind === "trash";

  useEffect(() => {
    // 編集中の内容はサイドバーの切り替えでは捨てない
    if (!dirtyRef.current) setOpen(null);
    reload(false);
    if (filter.kind === "trash") reload(true);
  }, [filter.kind, filterValue, reload]);

  // 検索用の文字列と並び順は、一覧が変わったときだけ作る
  const source = isTrash ? trashItems : items;
  const indexed = useMemo(
    () =>
      source
        .map((item) => {
          const tagList = itemTags(item);
          return {
            item,
            tagList,
            hay: [
              item.name,
              subtitle(item),
              item.login?.username ?? "",
              ...(item.login?.uris ?? []).map((u) => u.uri),
              ...tagList,
            ]
              .join(" ")
              .toLowerCase(),
          };
        })
        .sort((a, b) => collator.compare(a.item.name, b.item.name)),
    [source],
  );
  const query = useDeferredValue(search).trim().toLowerCase();
  const visible = useMemo(() => {
    const type = FILTER_TYPE[filterKind];
    return indexed.filter(({ item, tagList, hay }) => {
      if (type && item.type !== type) return false;
      if (filterKind === "favorite" && !item.favorite) return false;
      if (filterKind === "tag" && !tagList.includes(filterValue ?? "")) return false;
      if (filterKind === "folder" && item.folderId !== filterValue) return false;
      return !query || hay.includes(query);
    });
  }, [indexed, filterKind, filterValue, query]);

  const show = useCallback((item: VaultItem, isNew: boolean, trash: boolean) => {
    setOpen({ key: ++openKey.current, item, isNew, trash });
  }, []);

  const selectedId = open && !open.isNew ? open.item.id : null;
  const selectedRef = useRef(selectedId);
  useEffect(() => {
    selectedRef.current = selectedId;
  });

  const select = useCallback(
    async (item: VaultItem): Promise<boolean> => {
      if (item.id === selectedRef.current) return true;
      if (dirtyRef.current && !(await canLeave())) return false;
      show(item, false, isTrash);
      return true;
    },
    [canLeave, show, isTrash],
  );

  const startNew = async (type: VaultItemType) => {
    if (!(await canLeave())) return;
    let item = emptyItem(type);
    if (filterKind === "folder") item.folderId = filterValue ?? null;
    if (filterKind === "tag" && filterValue) item = withTags(item, [filterValue]);
    focusDetail.current = true;
    show(item, true, false);
  };

  const close = useCallback(async () => {
    if (await canLeave()) setOpen(null);
  }, [canLeave]);

  const focusFirstField = () =>
    detailRef.current?.querySelector<HTMLElement>("[data-vault-first]")?.focus();
  useEffect(() => {
    if (!open || !focusDetail.current) return;
    focusDetail.current = false;
    focusFirstField();
  }, [open]);

  const onDirty = useCallback((dirty: boolean) => {
    dirtyRef.current = dirty;
  }, []);

  const onChanged = useCallback(
    (key: number, saved: VaultItem, refetch: boolean) => {
      setItems((prev) =>
        prev.some((x) => x.id === saved.id)
          ? prev.map((x) => (x.id === saved.id ? saved : x))
          : [...prev, saved],
      );
      setOpen((prev) =>
        prev?.key === key ? { ...prev, item: saved, isNew: false } : prev,
      );
      if (refetch) reload(false);
    },
    [reload],
  );

  const onGone = useCallback(
    (key: number, wasTrash: boolean) => {
      setOpen((prev) => (prev?.key === key ? null : prev));
      reload(false);
      if (wasTrash) reload(true);
    },
    [reload],
  );

  const sync = async () => {
    setSyncing(true);
    try {
      await api.vaultSync();
      await Promise.all([reload(false), isTrash ? reload(true) : null]);
      log("vaultを同期しました");
    } catch (e) {
      log(`同期失敗: ${e}`);
    } finally {
      setSyncing(false);
    }
  };

  const createFolder = async (name: string): Promise<boolean> => {
    try {
      const created = await api.vaultCreateFolder(name);
      setFolders((prev) => [...prev.filter((f) => f.id !== created.id), created]);
      log(`フォルダ「${name}」を作成しました`);
      return true;
    } catch (e) {
      log(`フォルダ作成失敗: ${e}`);
      return false;
    }
  };

  const deleteFolder = async (target: VaultFolder) => {
    const ok = await ask(
      `フォルダ「${target.name}」を削除しますか？\n中の項目は残ります。`,
      "削除する",
    );
    if (!ok) return;
    try {
      await api.vaultDeleteFolder(target.id);
      setFolders((prev) => prev.filter((f) => f.id !== target.id));
      log(`フォルダ「${target.name}」を削除しました`);
      reload(false);
    } catch (e) {
      log(`フォルダ削除失敗: ${e}`);
    }
  };

  const onKey = async (e: KeyboardEvent) => {
    if (e.isComposing || e.defaultPrevented) return;
    // 画面が隠れているときは反応しない
    if (!shellRef.current?.offsetParent) return;
    const box = searchRef.current;
    const mod = IS_MAC ? e.metaKey : e.ctrlKey;
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (box && !box.offsetParent) {
        // 狭い幅では詳細が一覧を隠しているので、先に一覧へ戻す
        if (!(await canLeave())) return;
        setOpen(null);
        requestAnimationFrame(() => searchRef.current?.focus());
        return;
      }
      box?.focus();
      box?.select();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;

    // 検索欄・一覧の行・どこにもフォーカスが無いときだけ扱い、詳細の入力欄には触れない
    const target = e.target as HTMLElement;
    const inSearch = target === box;
    const rowId = target.closest<HTMLElement>("[data-vault-id]")?.dataset.vaultId;
    if (!inSearch && rowId === undefined && target !== document.body) return;

    if (e.key === "Escape" && inSearch && search) {
      e.preventDefault();
      setSearch("");
      return;
    }
    const current = visible.findIndex(({ item }) => item.id === (rowId ?? selectedId));
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (visible.length === 0) return;
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      const next =
        current < 0 ? 0 : Math.min(visible.length - 1, Math.max(0, current + step));
      const item = visible[next].item;
      if (!(await select(item))) return;
      const row = rowsRef.current?.querySelector<HTMLElement>(
        `[data-vault-id="${CSS.escape(item.id)}"]`,
      );
      row?.scrollIntoView({ block: "nearest" });
      if (!inSearch) row?.focus({ preventScroll: true });
    } else if (e.key === "Enter") {
      if (target === document.body && !selectedId) return;
      const item = visible[Math.max(0, current)]?.item;
      if (!item) return;
      e.preventDefault();
      if (item.id === selectedId) {
        focusFirstField();
        return;
      }
      focusDetail.current = true;
      if (!(await select(item))) focusDetail.current = false;
    }
  };
  const keyRef = useRef(onKey);
  useEffect(() => {
    keyRef.current = onKey;
  });
  useEffect(() => {
    const handler = (e: KeyboardEvent) => void keyRef.current(e);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const filterTitle = (): string => {
    const type = FILTER_TYPE[filterKind];
    if (type) return TYPE_LABEL[type];
    if (filterKind === "favorite") return "お気に入り";
    if (filterKind === "trash") return "ゴミ箱";
    if (filterKind === "tag") return `#${filterValue ?? ""}`;
    if (filterKind === "folder") return folder?.name ?? "フォルダ";
    return "すべての項目";
  };
  const emptyText = (): string => {
    if (!(isTrash ? loaded.trash : loaded.live)) return "読み込み中…";
    return query ? "一致する項目がありません" : "項目がありません";
  };

  return (
    <div className="vault-shell" ref={shellRef}>
      <div className="vault-frame" data-open={open ? "true" : "false"}>
        <section className="vault-listpane" aria-label="項目一覧">
          <div className="vault-searchbox">
            <Icon name="search" />
            <input
              ref={searchRef}
              className="vault-input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="検索"
              aria-label="項目を検索"
              autoComplete="off"
              spellCheck={false}
            />
            {search ? (
              <IconButton
                icon="close"
                label="検索をクリア"
                onClick={() => {
                  setSearch("");
                  searchRef.current?.focus();
                }}
              />
            ) : (
              <kbd className="vault-kbd">{IS_MAC ? "⌘K" : "Ctrl K"}</kbd>
            )}
          </div>

          <ListHeader
            title={filterTitle()}
            count={visible.length}
            canCreateItem={!isTrash}
            onNew={startNew}
            onCreateFolder={createFolder}
            onImport={async () => {
              // 開いている項目が上書きされても、古い内容が詳細に残らないよう閉じておく
              if (!(await canLeave())) return;
              setOpen(null);
              setImporting(true);
            }}
            onDeleteFolder={
              filterKind === "folder" && folder ? () => deleteFolder(folder) : null
            }
          />

          {notice && (
            <p className="vault-result" data-kind="success" role="status">
              {notice}
            </p>
          )}
          {loadError && (
            <div className="vault-result" data-kind="error" role="alert">
              一覧を取得できませんでした: {loadError}
              <button
                type="button"
                className="vault-btn"
                onClick={() => {
                  reload(false);
                  if (isTrash) reload(true);
                }}
              >
                再試行
              </button>
            </div>
          )}

          <div className="vault-rows" ref={rowsRef}>
            {visible.length === 0 && !loadError && (
              <p className="vault-empty">{emptyText()}</p>
            )}
            {visible.map(({ item, tagList }) => (
              <ItemRow
                key={item.id}
                item={item}
                tags={tagList}
                active={item.id === selectedId}
                onSelect={select}
              />
            ))}
          </div>

          <div className="vault-listfoot">
            <TunnelStatusView log={log} compact />
            <span className="vault-spacer" />
            <IconButton
              icon="sync"
              label={syncing ? "同期中…" : "同期"}
              onClick={sync}
              disabled={syncing}
            />
            <IconButton
              icon="lock"
              label="ロック"
              onClick={async () => {
                if (await canLeave()) await onLock();
              }}
            />
          </div>
        </section>

        <section className="vault-detailpane" aria-label="項目の詳細" ref={detailRef}>
          {open ? (
            <ItemDetail
              key={open.key}
              openKey={open.key}
              item={open.item}
              isNew={open.isNew}
              trash={open.trash}
              folders={folders}
              allTags={tags}
              onDirty={onDirty}
              onChanged={onChanged}
              onGone={onGone}
              onClose={close}
              ask={ask}
              log={log}
            />
          ) : (
            <div className="vault-placeholder">
              <Icon name="key" />
              <p>項目を選択</p>
            </div>
          )}
        </section>
      </div>
      {importing && (
        <ImportDialog
          onClose={(changed) => {
            setImporting(false);
            if (changed) reload(false);
          }}
          log={log}
        />
      )}
      {question && (
        <ConfirmDialog
          question={question}
          onAnswer={(ok) => {
            question.resolve(ok);
            setQuestion(null);
          }}
        />
      )}
    </div>
  );
}

function ConfirmDialog({
  question,
  onAnswer,
}: {
  question: Question;
  onAnswer: (ok: boolean) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="vault-dialog"
      onCancel={(e) => {
        e.preventDefault();
        onAnswer(false);
      }}
    >
      <p>{question.message}</p>
      <div className="vault-dialog-actions">
        <button type="button" className="vault-btn" onClick={() => onAnswer(false)}>
          キャンセル
        </button>
        <button
          type="button"
          className="vault-btn is-primary"
          onClick={() => onAnswer(true)}
        >
          {question.okLabel}
        </button>
      </div>
    </dialog>
  );
}

const BROWSER_LABEL: Record<BrowserKind, string> = {
  chrome: "Chrome",
  firefox: "Firefox",
};
const BROWSERS: BrowserKind[] = ["chrome", "firefox"];
/** 連続してこの件数だけ失敗したら、接続切れなどとみなして止める */
const IMPORT_MAX_FAILURES = 3;

type ImportStep = "select" | "preview" | "done";

// パスワードはRust側だけが持ち、ここへは届かない。閉じたときに必ず破棄を依頼する
function ImportDialog({
  onClose,
  log,
}: {
  onClose: (changed: boolean) => void;
  log: Log;
}) {
  const [step, setStep] = useState<ImportStep>("select");
  const [sources, setSources] = useState<BrowserSources | null>(null);
  const [browser, setBrowser] = useState<BrowserKind>("chrome");
  const [profile, setProfile] = useState("");
  const [askMaster, setAskMaster] = useState(false);
  const [master, setMaster] = useState("");
  const [fromCsv, setFromCsv] = useState(false);
  const [preview, setPreview] = useState<BrowserPreview | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<number>>(new Set());
  const [overwrite, setOverwrite] = useState(false);
  const [tag, setTag] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [totals, setTotals] = useState({ created: 0, updated: 0, skipped: 0 });

  const dialogRef = useRef<HTMLDialogElement>(null);
  const alive = useRef(true);
  const stop = useRef(false);
  const token = useRef<number | null>(null);
  const changed = useRef(false);
  const titleId = useId();
  const profileId = useId();

  const discard = useCallback(async () => {
    const current = token.current;
    token.current = null;
    if (current !== null) await api.browserImportFinish(current);
  }, []);

  useEffect(() => {
    alive.current = true;
    const el = dialogRef.current;
    if (el && !el.open) el.showModal();
    return () => {
      alive.current = false;
      discard().catch(() => {});
    };
  }, [discard]);

  useEffect(() => {
    api
      .browserImportSources()
      .then((found) => {
        if (!alive.current) return;
        setSources(found);
        const first = BROWSERS.find((b) => found[b].length > 0) ?? "chrome";
        setBrowser(first);
        setProfile(found[first][0]?.id ?? "");
      })
      .catch((e) => {
        if (alive.current) setError(`ブラウザを探せませんでした: ${e}`);
      });
  }, []);

  const close = () => {
    if (!busy) onClose(changed.current);
  };

  const chooseProfile = (nextBrowser: BrowserKind, id: string) => {
    setBrowser(nextBrowser);
    setProfile(id);
    setAskMaster(false);
    setMaster("");
    setError(null);
  };

  const showPreview = (next: BrowserPreview, csv: boolean) => {
    token.current = next.token;
    if (!alive.current) {
      // 読み取り中に画面が閉じられた
      discard().catch(() => {});
      return;
    }
    setPreview(next);
    setFromCsv(csv);
    setExcluded(new Set());
    setTotals({ created: 0, updated: 0, skipped: 0 });
    setStep("preview");
  };

  const load = async () => {
    setBusy("読み取り中…");
    setError(null);
    try {
      const result = await api.browserImportLoad(browser, profile, master);
      if (result.preview) {
        showPreview(result.preview, false);
        setAskMaster(false);
      } else if (result.needs_master_password) {
        if (askMaster) setError("マスターパスワードが違います");
        setAskMaster(true);
      }
      setMaster("");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const loadCsv = async () => {
    setError(null);
    try {
      const path = await openDialog({
        directory: false,
        multiple: false,
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (typeof path !== "string") return;
      setBusy("読み取り中…");
      showPreview(await api.browserImportLoadCsv(path), true);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(null);
    }
  };

  const back = async () => {
    await discard().catch((e) => log(`同期失敗: ${e}`));
    setPreview(null);
    setError(null);
    setStep("select");
  };

  const entries = preview?.entries ?? [];
  const targets = entries.filter((e) => !excluded.has(e.index));
  const duplicates = entries.filter((e) => e.duplicate).length;

  const run = async () => {
    if (!preview || targets.length === 0) return;
    stop.current = false;
    setRunning(true);
    setError(null);
    const count = { ...totals };
    const done = new Set<number>();
    let failed = 0;
    let streak = 0;
    let lastError = "";
    for (const entry of targets) {
      if (stop.current || !alive.current || streak >= IMPORT_MAX_FAILURES) break;
      setBusy(`登録中… ${done.size + failed + 1} / ${targets.length}`);
      try {
        const result = await api.browserImportSave(
          preview.token,
          entry.index,
          overwrite,
          tag,
        );
        count[result] += 1;
        if (result !== "skipped") changed.current = true;
        done.add(entry.index);
        streak = 0;
      } catch (e) {
        failed += 1;
        streak += 1;
        lastError = String(e);
      }
    }
    // 途中で画面が消えたときの破棄は、アンマウント時の処理が済ませている
    if (!alive.current) return;

    setTotals(count);
    log(
      `${BROWSER_LABEL[preview.source]}からインポート: 新規${count.created}件、上書き${count.updated}件、スキップ${count.skipped}件` +
        (failed > 0 ? `、失敗${failed}件` : ""),
    );
    if (done.size === targets.length) {
      setBusy("同期中…");
      await discard().catch((e) => log(`同期失敗: ${e}`));
      setPreview(null);
      setStep("done");
    } else {
      setPreview({ ...preview, entries: entries.filter((e) => !done.has(e.index)) });
      setError(
        failed > 0
          ? `${failed}件を登録できませんでした。残りは再試行できます: ${lastError}`
          : "中止しました。残りは続けて登録できます",
      );
    }
    setBusy(null);
    setRunning(false);
  };

  const profiles = sources?.[browser] ?? [];
  const tagLabel = `imported, ${preview?.source ?? browser}`;

  return (
    <dialog
      ref={dialogRef}
      className="vault-dialog vault-import"
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <h2 id={titleId} className="vault-import-title">
        ブラウザからインポート
      </h2>

      {step === "select" && (
        <form
          className="vault-import-body"
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && profile) load();
          }}
        >
          <div className="vault-import-browsers">
            {BROWSERS.map((b) => (
              <button
                key={b}
                type="button"
                className="vault-btn"
                aria-pressed={sources?.supported ? browser === b : undefined}
                disabled={!sources?.supported || busy !== null}
                onClick={() => chooseProfile(b, sources?.[b][0]?.id ?? "")}
              >
                {BROWSER_LABEL[b]}
              </button>
            ))}
          </div>
          {!sources && !error && <p className="vault-muted">確認中…</p>}
          {sources && !sources.supported && (
            <p className="vault-muted">ブラウザからの直接読み取りはWindowsでのみ対応</p>
          )}
          {sources?.supported && profiles.length === 0 && (
            <p className="vault-muted">保存済みログインが見つかりません</p>
          )}
          {profiles.length > 0 && (
            <label className="vault-import-field" htmlFor={profileId}>
              プロファイル
              <select
                id={profileId}
                value={profile}
                disabled={busy !== null}
                onChange={(e) => chooseProfile(browser, e.target.value)}
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {askMaster && (
            <label className="vault-import-field">
              Firefoxのマスターパスワード
              <input
                type="password"
                value={master}
                onChange={(e) => setMaster(e.target.value)}
                autoComplete="off"
                autoFocus
              />
            </label>
          )}
          {error && (
            <p className="vault-result" data-kind="error" role="alert">
              {error}
            </p>
          )}
          <div className="vault-import-csv">
            <span className="vault-muted">
              読み取れないときは、ブラウザで書き出したCSVを使えます
            </span>
            <button
              type="button"
              className="vault-btn"
              onClick={loadCsv}
              disabled={busy !== null}
            >
              CSVを選ぶ
            </button>
          </div>
          <div className="vault-dialog-actions">
            <button
              type="button"
              className="vault-btn"
              onClick={close}
              disabled={busy !== null}
            >
              キャンセル
            </button>
            <button
              type="submit"
              className="vault-btn is-primary"
              disabled={busy !== null || !profile || (askMaster && !master)}
            >
              {busy ?? "読み取る"}
            </button>
          </div>
        </form>
      )}

      {step === "preview" && preview && (
        <div className="vault-import-body">
          <p className="vault-import-summary">
            {BROWSER_LABEL[preview.source]}: {entries.length}件
            {duplicates > 0 && `（重複${duplicates}件）`}
          </p>
          {preview.protected > 0 && (
            <p className="vault-result">
              {preview.protected}
              件はChromeの保護により読み取れません。ChromeからCSVを書き出して取り込んでください
            </p>
          )}
          {preview.unreadable > 0 && (
            <p className="vault-result">
              {preview.unreadable}件は読み取れないため除外しました
            </p>
          )}
          {entries.length > 0 && (
            <>
              <label className="vault-import-check">
                <input
                  type="checkbox"
                  checked={targets.length === entries.length}
                  disabled={running}
                  onChange={(e) =>
                    setExcluded(
                      new Set(e.target.checked ? [] : entries.map((x) => x.index)),
                    )
                  }
                />
                すべて選択
              </label>
              <ul className="vault-import-list">
                {entries.map((entry) => (
                  <li key={entry.index}>
                    <label className="vault-import-row">
                      <input
                        type="checkbox"
                        checked={!excluded.has(entry.index)}
                        disabled={running}
                        onChange={() =>
                          setExcluded((prev) => {
                            const next = new Set(prev);
                            if (!next.delete(entry.index)) next.add(entry.index);
                            return next;
                          })
                        }
                      />
                      <span className="vault-row-main">
                        <span className="vault-row-name" title={entry.url}>
                          {entry.url}
                        </span>
                        <span className="vault-row-sub" title={entry.username}>
                          {entry.username || "ユーザー名なし"}
                        </span>
                      </span>
                      {entry.duplicate && <span className="vault-chip">重複</span>}
                      <span className="vault-import-secret" aria-label="パスワード（非表示）">
                        ••••••
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
              <div className="vault-import-options">
                {duplicates > 0 && (
                  <label className="vault-import-check">
                    重複
                    <select
                      value={overwrite ? "overwrite" : "skip"}
                      disabled={running}
                      onChange={(e) => setOverwrite(e.target.value === "overwrite")}
                    >
                      <option value="skip">スキップ</option>
                      <option value="overwrite">パスワードを上書き</option>
                    </select>
                  </label>
                )}
                <label className="vault-import-check">
                  <input
                    type="checkbox"
                    checked={tag}
                    disabled={running}
                    onChange={(e) => setTag(e.target.checked)}
                  />
                  タグを付ける（{tagLabel}）
                </label>
              </div>
            </>
          )}
          {error && (
            <p className="vault-result" data-kind="error" role="alert">
              {error}
            </p>
          )}
          <div className="vault-dialog-actions">
            {running ? (
              <button
                type="button"
                className="vault-btn"
                onClick={() => {
                  stop.current = true;
                }}
              >
                中止
              </button>
            ) : (
              <>
                <button type="button" className="vault-btn" onClick={back}>
                  戻る
                </button>
                <button type="button" className="vault-btn" onClick={close}>
                  閉じる
                </button>
              </>
            )}
            <button
              type="button"
              className="vault-btn is-primary"
              onClick={run}
              disabled={running || targets.length === 0}
            >
              {busy ?? `${targets.length}件を登録`}
            </button>
          </div>
        </div>
      )}

      {step === "done" && (
        <div className="vault-import-body">
          <p className="vault-result" data-kind="success" role="status">
            新規{totals.created}件、上書き{totals.updated}件、スキップ{totals.skipped}件
          </p>
          {fromCsv && (
            <p className="vault-result">
              CSVにはパスワードがそのまま入っています。不要になったら削除してください
            </p>
          )}
          <div className="vault-dialog-actions">
            <button type="button" className="vault-btn is-primary" onClick={close}>
              閉じる
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}

function IconButton({
  icon,
  label,
  onClick,
  disabled,
  pressed,
  filled,
  className,
}: {
  icon: IconName;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  filled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={className ? `vault-iconbtn ${className}` : "vault-iconbtn"}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      onClick={onClick}
      disabled={disabled}
    >
      <Icon name={icon} filled={filled} />
    </button>
  );
}

function CopyButton({ label, value, log }: { label: string; value: string; log: Log }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  return (
    <IconButton
      icon={copied ? "check" : "copy"}
      label={copied ? "コピーしました" : `${label}をコピー`}
      className={copied ? "is-done" : undefined}
      disabled={!value}
      onClick={async () => setCopied(await copySecret(label, value, log))}
    />
  );
}

function ListHeader({
  title,
  count,
  canCreateItem,
  onNew,
  onCreateFolder,
  onImport,
  onDeleteFolder,
}: {
  title: string;
  count: number;
  canCreateItem: boolean;
  onNew: (type: VaultItemType) => void;
  onCreateFolder: (name: string) => Promise<boolean>;
  onImport: () => void;
  onDeleteFolder: (() => void) | null;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [folderName, setFolderName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onEsc);
    };
  }, [menuOpen]);

  const submitFolder = async () => {
    const name = folderName?.trim();
    if (!name || busy) return;
    setBusy(true);
    if (await onCreateFolder(name)) setFolderName(null);
    setBusy(false);
  };

  return (
    <>
      <div className="vault-listhead">
        <h2 className="vault-listtitle" title={title}>
          {title}
        </h2>
        <span className="vault-listcount">{count}</span>
        <span className="vault-spacer" />
        {onDeleteFolder && (
          <IconButton icon="trash" label="このフォルダを削除" onClick={onDeleteFolder} />
        )}
        <div className="vault-menuwrap" ref={menuRef}>
          <button
            type="button"
            className="vault-btn is-primary vault-newbtn"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <Icon name="plus" />
            新規
          </button>
          {menuOpen && (
            <div className="vault-menu">
              {ITEM_TYPES.map((t) => (
                <button
                  key={t}
                  type="button"
                  className="vault-menuitem"
                  disabled={!canCreateItem}
                  onClick={() => {
                    setMenuOpen(false);
                    onNew(t);
                  }}
                >
                  <Icon name={TYPE_ICON[t]} />
                  {TYPE_LABEL[t]}
                </button>
              ))}
              <hr />
              <button
                type="button"
                className="vault-menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setFolderName("");
                }}
              >
                <Icon name="folder" />
                フォルダ
              </button>
              <hr />
              <button
                type="button"
                className="vault-menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onImport();
                }}
              >
                <Icon name="download" />
                ブラウザからインポート
              </button>
            </div>
          )}
        </div>
      </div>
      {folderName !== null && (
        <div className="vault-folderform">
          <input
            className="vault-input"
            value={folderName}
            onChange={(e) => setFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") submitFolder();
              if (e.key === "Escape") setFolderName(null);
            }}
            placeholder="フォルダ名"
            aria-label="フォルダ名"
            autoFocus
          />
          <IconButton
            icon="check"
            label="フォルダを作成"
            onClick={submitFolder}
            disabled={busy || !folderName.trim()}
          />
          <IconButton icon="close" label="やめる" onClick={() => setFolderName(null)} />
        </div>
      )}
    </>
  );
}

function Avatar({
  type,
  name,
  large,
}: {
  type: VaultItemType;
  name: string;
  large?: boolean;
}) {
  const initial = type === 1 ? [...name.trim()][0]?.toUpperCase() : undefined;
  let hue = 0;
  for (const c of name) hue = (hue * 31 + (c.codePointAt(0) ?? 0)) % 360;
  return (
    <span
      className={`vault-avatar${large ? " is-large" : ""}`}
      data-type={initial ? "initial" : type}
      style={initial ? ({ "--vault-hue": hue } as CSSProperties) : undefined}
      aria-hidden="true"
    >
      {initial ?? <Icon name={TYPE_ICON[type]} />}
    </span>
  );
}

const ItemRow = memo(function ItemRow({
  item,
  tags,
  active,
  onSelect,
}: {
  item: VaultItem;
  tags: string[];
  active: boolean;
  onSelect: (item: VaultItem) => void;
}) {
  return (
    <button
      type="button"
      className={`vault-row${active ? " is-active" : ""}`}
      data-vault-id={item.id}
      aria-current={active || undefined}
      onClick={() => onSelect(item)}
    >
      <Avatar type={item.type} name={item.name} />
      <span className="vault-row-main">
        <span className="vault-row-top">
          <span className="vault-row-name" title={item.name}>
            {item.name}
          </span>
          {item.favorite && (
            <span className="vault-row-star" role="img" aria-label="お気に入り">
              <Icon name="star" filled />
            </span>
          )}
        </span>
        <span className="vault-row-sub">{subtitle(item) || TYPE_LABEL[item.type]}</span>
        {tags.length > 0 && (
          <span className="vault-row-tags" title={tags.join("、")}>
            {tags.slice(0, 2).map((t) => (
              <span key={t} className="vault-chip">
                {t}
              </span>
            ))}
            {tags.length > 2 && (
              <span className="vault-chip-more">+{tags.length - 2}</span>
            )}
          </span>
        )}
      </span>
    </button>
  );
});

function Section({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="vault-section">
      {title && <h3 className="vault-section-title">{title}</h3>}
      <div className="vault-card">{children}</div>
    </section>
  );
}

function Field({
  label,
  value,
  onChange,
  log,
  readOnly,
  placeholder = "未入力",
  secret,
  shown,
  onToggle,
  children,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  log: Log;
  readOnly?: boolean;
  placeholder?: string;
  secret?: boolean;
  shown?: boolean;
  onToggle?: () => void;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="vault-field">
      <div className="vault-field-body">
        <label className="vault-field-label" htmlFor={id}>
          {label}
        </label>
        <input
          id={id}
          className={`vault-input${secret ? " is-mono" : ""}`}
          type={secret && !shown ? "password" : "text"}
          value={value}
          readOnly={readOnly}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <div className="vault-field-actions">
        {children}
        {secret && onToggle && (
          <IconButton
            icon={shown ? "eyeOff" : "eye"}
            label={shown ? `${label}を隠す` : `${label}を表示`}
            onClick={onToggle}
          />
        )}
        <CopyButton label={label} value={value} log={log} />
      </div>
    </div>
  );
}

function PasswordGenerator({ onGenerate }: { onGenerate: (password: string) => void }) {
  const [length, setLength] = useState(20);
  const [symbols, setSymbols] = useState(true);
  const [digits, setDigits] = useState(true);
  return (
    <div className="vault-genpanel">
      <label className="vault-genlength">
        長さ
        <input
          type="range"
          min={8}
          max={64}
          value={length}
          onChange={(e) => setLength(Number(e.target.value))}
        />
        <output>{length}</output>
      </label>
      <label>
        <input
          type="checkbox"
          checked={symbols}
          onChange={(e) => setSymbols(e.target.checked)}
        />
        記号
      </label>
      <label>
        <input
          type="checkbox"
          checked={digits}
          onChange={(e) => setDigits(e.target.checked)}
        />
        数字
      </label>
      <button
        type="button"
        className="vault-btn"
        onClick={() => onGenerate(generatePassword(length, symbols, digits))}
      >
        生成
      </button>
    </div>
  );
}

type Login = NonNullable<VaultItem["login"]>;
type Card = NonNullable<VaultItem["card"]>;
type Identity = NonNullable<VaultItem["identity"]>;

const IDENTITY_SECTIONS: { title: string; fields: [keyof Identity, string][] }[] = [
  {
    title: "基本情報",
    fields: [
      ["lastName", "姓"],
      ["firstName", "名"],
      ["username", "ユーザー名"],
    ],
  },
  {
    title: "連絡先",
    fields: [
      ["email", "メールアドレス"],
      ["phone", "電話番号"],
    ],
  },
  {
    title: "住所",
    fields: [
      ["postalCode", "郵便番号"],
      ["address1", "住所"],
      ["city", "市区町村"],
      ["country", "国"],
    ],
  },
];

// 入力中の値はこの中だけで持ち、キー入力で一覧を再レンダリングしない。
// 項目を切り替えるとkeyが変わり、伏せ字の解除やTOTPも含めて初期化される
const ItemDetail = memo(function ItemDetail({
  openKey,
  item,
  isNew,
  trash,
  folders,
  allTags,
  onDirty,
  onChanged,
  onGone,
  onClose,
  ask,
  log,
}: {
  openKey: number;
  item: VaultItem;
  isNew: boolean;
  trash: boolean;
  folders: VaultFolder[];
  allTags: string[];
  onDirty: (dirty: boolean) => void;
  onChanged: (key: number, saved: VaultItem, refetch: boolean) => void;
  onGone: (key: number, wasTrash: boolean) => void;
  onClose: () => void;
  ask: Ask;
  log: Log;
}) {
  const [base, setBase] = useState(item);
  const [draft, setDraft] = useState(item);
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [genOpen, setGenOpen] = useState(isNew);
  const [tagInput, setTagInput] = useState("");
  const [totpCode, setTotpCode] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const notesId = useId();
  const folderSelectId = useId();
  const tagListId = useId();

  const dirty = useMemo(
    () => draft !== base && JSON.stringify(draft) !== JSON.stringify(base),
    [draft, base],
  );
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty, onDirty]);

  const patch = (p: Partial<VaultItem>) => setDraft((d) => ({ ...d, ...p }));
  const patchLogin = (p: Partial<Login>) =>
    setDraft((d) => ({ ...d, login: { ...d.login!, ...p } }));
  const patchCard = (p: Partial<Card>) =>
    setDraft((d) => ({ ...d, card: { ...d.card!, ...p } }));
  const patchIdentity = (p: Partial<Identity>) =>
    setDraft((d) => ({ ...d, identity: { ...d.identity!, ...p } }));
  const toggleShown = (key: string) => setShown((s) => ({ ...s, [key]: !s[key] }));

  const save = async () => {
    const sent = draft;
    setBusy(true);
    try {
      if (isNew && sent.type === 1) {
        const uri = sent.login?.uris?.[0]?.uri ?? "";
        const dups = await api.vaultFindDuplicates(sent.name, uri);
        if (dups.length > 0) {
          const list = dups
            .map((d) => `・${d.name}${d.uris.length ? `（${d.uris.join(", ")}）` : ""}`)
            .join("\n");
          const ok = await ask(
            `同名または同サイトの項目があります。\n${list}`,
            "それでも登録",
          );
          if (!ok) return;
        }
      }
      const saved = await api.vaultSaveItem(sent);
      setBase(saved);
      // 保存中に続けて入力された分は残す
      setDraft((d) => (d === sent ? saved : { ...d, id: saved.id }));
      log(`「${saved.name}」を${isNew ? "登録" : "保存"}しました`);
      onChanged(openKey, saved, true);
    } catch (e) {
      log(`保存失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const toggleFavorite = async () => {
    if (isNew) {
      patch({ favorite: !draft.favorite });
      return;
    }
    const before = draft;
    setBusy(true);
    try {
      // 編集途中の内容は保存せず、お気に入りだけ切り替える
      const saved = await api.vaultSaveItem({ ...base, favorite: !base.favorite });
      setBase(saved);
      setDraft((d) =>
        d === before && !dirty
          ? saved
          : { ...d, favorite: saved.favorite, revisionDate: saved.revisionDate },
      );
      onChanged(openKey, saved, false);
    } catch (e) {
      log(`お気に入り切替失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await api.vaultDeleteItem(base.id, trash);
      log(trash ? "項目を完全削除しました" : "項目をゴミ箱へ移動しました");
      onGone(openKey, trash);
    } catch (e) {
      log(`削除失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const restore = async () => {
    setBusy(true);
    try {
      await api.vaultRestoreItem(base.id);
      log("項目をゴミ箱から復元しました");
      onGone(openKey, true);
    } catch (e) {
      log(`復元失敗: ${e}`);
    } finally {
      setBusy(false);
    }
  };

  const fetchTotp = async () => {
    try {
      setTotpCode(await api.vaultGetTotp(base.id));
    } catch (e) {
      log(`TOTP取得失敗: ${e}`);
    }
  };

  const tags = itemTags(draft);
  const addTag = () => {
    const tag = tagInput.trim().replace(/,/g, "");
    if (!tag) return;
    if (!tags.includes(tag)) setDraft(withTags(draft, [...tags, tag]));
    setTagInput("");
  };

  const fields = draft.fields ?? [];
  const setField = (index: number, p: { name?: string; value?: string }) =>
    patch({ fields: fields.map((f, i) => (i === index ? { ...f, ...p } : f)) });
  const removeField = (index: number) => {
    patch({ fields: fields.filter((_, i) => i !== index) });
    // 番号がずれて別の秘密値が表示状態にならないよう、伏せ字へ戻す
    setShown((s) =>
      Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith("field-"))),
    );
  };

  const login = draft.type === 1 ? draft.login : null;
  const card = draft.type === 3 ? draft.card : null;
  const identity = draft.type === 4 ? draft.identity : null;
  const uris: Login["uris"] = login?.uris?.length
    ? login.uris
    : [{ match: null, uri: "" }];
  const common = { log, readOnly: trash };
  const secret = (key: string) => ({
    secret: true,
    shown: Boolean(shown[key]),
    onToggle: () => toggleShown(key),
  });

  return (
    <>
      <header className="vault-detailhead">
        <IconButton
          icon="back"
          label="一覧へ戻る"
          onClick={onClose}
          className="vault-backbtn"
        />
        <Avatar type={draft.type} name={draft.name} large />
        <div className="vault-detailtitle">
          <input
            className="vault-input vault-title-input"
            data-vault-first
            value={draft.name}
            readOnly={trash}
            onChange={(e) => patch({ name: e.target.value })}
            placeholder="名前"
            aria-label="名前"
            autoComplete="off"
          />
          <p className="vault-muted">
            {TYPE_LABEL[draft.type]}
            {isNew ? "・新規" : trash ? "・ゴミ箱" : ""}
          </p>
        </div>
        {!trash && (
          <IconButton
            icon="star"
            filled={draft.favorite}
            pressed={draft.favorite}
            label={draft.favorite ? "お気に入りから外す" : "お気に入りに追加"}
            className="vault-starbtn"
            onClick={toggleFavorite}
            disabled={busy}
          />
        )}
      </header>

      <div className="vault-detailbody">
        {login && (
          <>
            <Section>
              <Field
                {...common}
                label="ユーザー名"
                value={login.username ?? ""}
                onChange={(v) => patchLogin({ username: v })}
              />
              <Field
                {...common}
                {...secret("password")}
                label="パスワード"
                value={login.password ?? ""}
                onChange={(v) => patchLogin({ password: v })}
              >
                {!trash && (
                  <IconButton
                    icon="dice"
                    label="パスワードを生成"
                    pressed={genOpen}
                    onClick={() => setGenOpen((v) => !v)}
                  />
                )}
              </Field>
              {genOpen && !trash && (
                <PasswordGenerator
                  onGenerate={(password) => {
                    patchLogin({ password });
                    setShown((s) => ({ ...s, password: true }));
                  }}
                />
              )}
              <Field
                {...common}
                {...secret("totp")}
                label="TOTPシークレット"
                value={login.totp ?? ""}
                onChange={(v) => patchLogin({ totp: v || null })}
              />
              {!isNew && login.totp && (
                <div className="vault-field">
                  <div className="vault-field-body">
                    <span className="vault-field-label">ワンタイムコード</span>
                    {totpCode ? (
                      <strong className="vault-otp">{totpCode}</strong>
                    ) : (
                      <span className="vault-muted">未取得</span>
                    )}
                  </div>
                  <div className="vault-field-actions">
                    <IconButton
                      icon={totpCode ? "sync" : "eye"}
                      label={totpCode ? "コードを更新" : "ワンタイムコードを表示"}
                      onClick={fetchTotp}
                    />
                    {totpCode && (
                      <CopyButton label="TOTPコード" value={totpCode} log={log} />
                    )}
                  </div>
                </div>
              )}
            </Section>

            <Section title="ウェブサイト">
              {uris.map((u, i) => (
                <Field
                  key={i}
                  {...common}
                  label={uris.length > 1 ? `URL ${i + 1}` : "URL"}
                  value={u.uri ?? ""}
                  placeholder="https://example.com/login"
                  onChange={(v) =>
                    patchLogin({
                      uris: uris.map((x, j) => (j === i ? { ...x, uri: v } : x)),
                    })
                  }
                >
                  <IconButton
                    icon="open"
                    label="URLを開く"
                    disabled={!u.uri}
                    onClick={() =>
                      openUrl(u.uri).catch((e) => log(`URLを開けません: ${e}`))
                    }
                  />
                  {!trash && (
                    <IconButton
                      icon="close"
                      label="URLを削除"
                      disabled={!login.uris?.length}
                      onClick={() => patchLogin({ uris: uris.filter((_, j) => j !== i) })}
                    />
                  )}
                </Field>
              ))}
              {!trash && (
                <button
                  type="button"
                  className="vault-addrow"
                  onClick={() => patchLogin({ uris: [...uris, { match: null, uri: "" }] })}
                >
                  <Icon name="plus" />
                  URLを追加
                </button>
              )}
            </Section>
          </>
        )}

        {card && (
          <Section>
            <Field
              {...common}
              label="カード名義人"
              value={card.cardholderName ?? ""}
              onChange={(v) => patchCard({ cardholderName: v })}
            />
            <Field
              {...common}
              label="ブランド"
              value={card.brand ?? ""}
              onChange={(v) => patchCard({ brand: v })}
            />
            <Field
              {...common}
              {...secret("card-number")}
              label="カード番号"
              value={card.number ?? ""}
              onChange={(v) => patchCard({ number: v })}
            />
            <div className="vault-split">
              <Field
                {...common}
                label="有効期限（月）"
                placeholder="MM"
                value={card.expMonth ?? ""}
                onChange={(v) => patchCard({ expMonth: v })}
              />
              <Field
                {...common}
                label="有効期限（年）"
                placeholder="YYYY"
                value={card.expYear ?? ""}
                onChange={(v) => patchCard({ expYear: v })}
              />
            </div>
            <Field
              {...common}
              {...secret("card-code")}
              label="セキュリティコード"
              value={card.code ?? ""}
              onChange={(v) => patchCard({ code: v })}
            />
          </Section>
        )}

        {identity &&
          IDENTITY_SECTIONS.map((section) => (
            <Section key={section.title} title={section.title}>
              {section.fields.map(([key, label]) => (
                <Field
                  key={key}
                  {...common}
                  label={label}
                  value={identity[key] ?? ""}
                  onChange={(v) => patchIdentity({ [key]: v })}
                />
              ))}
            </Section>
          ))}

        <Section>
          <div className="vault-field">
            <div className="vault-field-body">
              <label className="vault-field-label" htmlFor={notesId}>
                メモ
              </label>
              <textarea
                id={notesId}
                className="vault-input vault-notes"
                value={draft.notes ?? ""}
                readOnly={trash}
                onChange={(e) => patch({ notes: e.target.value || null })}
                rows={draft.type === 2 ? 10 : 3}
                placeholder="未入力"
              />
            </div>
          </div>
        </Section>

        <Section title="整理">
          <div className="vault-field">
            <div className="vault-field-body">
              <span className="vault-field-label">タグ</span>
              <div className="vault-tagedit">
                {tags.map((tag) => (
                  <span key={tag} className="vault-chip">
                    <span className="vault-chip-text">{tag}</span>
                    {!trash && (
                      <IconButton
                        icon="close"
                        label={`タグ「${tag}」を外す`}
                        onClick={() =>
                          setDraft(withTags(draft, tags.filter((t) => t !== tag)))
                        }
                      />
                    )}
                  </span>
                ))}
                {trash && tags.length === 0 && <span className="vault-muted">なし</span>}
                {!trash && (
                  <input
                    className="vault-input"
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) addTag();
                    }}
                    placeholder="タグを追加"
                    aria-label="タグを追加"
                    title="Enterで追加"
                    list={tagListId}
                  />
                )}
                <datalist id={tagListId}>
                  {allTags.map((t) => (
                    <option key={t} value={t} />
                  ))}
                </datalist>
              </div>
            </div>
            {!trash && (
              <div className="vault-field-actions">
                <IconButton
                  icon="plus"
                  label="タグを追加"
                  onClick={addTag}
                  disabled={!tagInput.trim()}
                />
              </div>
            )}
          </div>
          <div className="vault-field">
            <div className="vault-field-body">
              <label className="vault-field-label" htmlFor={folderSelectId}>
                フォルダ
              </label>
              <select
                id={folderSelectId}
                className="vault-input"
                value={draft.folderId ?? ""}
                disabled={trash}
                onChange={(e) => patch({ folderId: e.target.value || null })}
              >
                <option value="">なし</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </Section>

        {(!trash || fields.some((f) => f.name !== TAG_FIELD)) && (
          <Section title="カスタムフィールド">
            {fields.map((field, i) => {
              if (field.name === TAG_FIELD) return null;
              const hidden = field.type === 1;
              const key = `field-${i}`;
              return (
                <div className="vault-field" key={key}>
                  <div className="vault-field-body">
                    <input
                      className="vault-input vault-field-label"
                      value={field.name ?? ""}
                      readOnly={trash}
                      placeholder="フィールド名"
                      aria-label="フィールド名"
                      autoComplete="off"
                      onChange={(e) => setField(i, { name: e.target.value })}
                    />
                    <input
                      className={`vault-input${hidden ? " is-mono" : ""}`}
                      type={hidden && !shown[key] ? "password" : "text"}
                      value={field.value ?? ""}
                      readOnly={trash}
                      placeholder="値"
                      aria-label={`${field.name || "フィールド"}の値`}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => setField(i, { value: e.target.value })}
                    />
                  </div>
                  <div className="vault-field-actions">
                    {hidden && (
                      <IconButton
                        icon={shown[key] ? "eyeOff" : "eye"}
                        label={shown[key] ? "値を隠す" : "値を表示"}
                        onClick={() => toggleShown(key)}
                      />
                    )}
                    <CopyButton
                      label={field.name || "フィールド"}
                      value={field.value ?? ""}
                      log={log}
                    />
                    {!trash && (
                      <IconButton
                        icon="close"
                        label="フィールドを削除"
                        onClick={() => removeField(i)}
                      />
                    )}
                  </div>
                </div>
              );
            })}
            {!trash && (
              <button
                type="button"
                className="vault-addrow"
                onClick={() =>
                  patch({ fields: [...fields, { name: "", value: "", type: 0 }] })
                }
              >
                <Icon name="plus" />
                フィールドを追加
              </button>
            )}
          </Section>
        )}
      </div>

      <footer className="vault-detailfoot">
        {!isNew && !confirmDelete && (
          <button
            type="button"
            className="vault-btn is-quiet"
            onClick={() => setConfirmDelete(true)}
            disabled={busy}
          >
            <Icon name="trash" />
            {trash ? "完全に削除" : "ゴミ箱へ"}
          </button>
        )}
        {!isNew && confirmDelete && (
          <>
            <button
              type="button"
              className="vault-btn is-danger"
              onClick={remove}
              disabled={busy}
            >
              {trash ? "本当に完全削除" : "本当に移動"}
            </button>
            <button
              type="button"
              className="vault-btn"
              onClick={() => setConfirmDelete(false)}
              disabled={busy}
            >
              やめる
            </button>
          </>
        )}
        <span className="vault-spacer" />
        {trash && (
          <button
            type="button"
            className="vault-btn is-primary"
            onClick={restore}
            disabled={busy}
          >
            復元
          </button>
        )}
        {isNew && (
          <button type="button" className="vault-btn" onClick={onClose} disabled={busy}>
            キャンセル
          </button>
        )}
        {!isNew && !trash && dirty && (
          <button
            type="button"
            className="vault-btn"
            onClick={() => setDraft(base)}
            disabled={busy}
          >
            元に戻す
          </button>
        )}
        {!trash && (
          <button
            type="button"
            className="vault-btn is-primary"
            onClick={save}
            disabled={busy || !draft.name.trim() || (!isNew && !dirty)}
          >
            {isNew ? "登録" : "保存"}
          </button>
        )}
      </footer>
    </>
  );
});
