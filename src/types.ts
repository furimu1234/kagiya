export interface ServerConfig {
  name: string;
  host: string;
  user: string;
  port: number;
  identity_file: string;
}

export interface DetectedSetup {
  age_key_path: string | null;
  ssh_dir: string | null;
  env_file_paths: string[];
  servers: ServerConfig[];
  notes: string[];
}

export interface TunnelConfig {
  enabled: boolean;
  host: string;
  user: string;
  identity_file: string;
  local_port: number;
  remote_host: string;
  remote_port: number;
}

export interface TunnelStatus {
  state: "disabled" | "stopped" | "connecting" | "connected" | "external" | "error";
  message: string;
  enabled: boolean;
  local_port: number;
}

export const defaultTunnel: TunnelConfig = {
  enabled: false,
  host: "",
  user: "",
  identity_file: "",
  local_port: 443,
  remote_host: "127.0.0.1",
  remote_port: 8443,
};

export interface Settings {
  /** 旧形式（v0.2.x）。移行のためだけに保持する */
  repo_path: string;
  env_file: string;
  env_files: string[];
  /** 登録済みの暗号化envファイル（絶対パス） */
  env_file_paths: string[];
  age_key_path: string;
  ssh_dir: string;
  servers: ServerConfig[];
  vault_url: string;
  tunnel: TunnelConfig;
}

export interface EnvVar {
  name: string;
  value: string;
}

export interface EnvLoadResult {
  vars: EnvVar[];
  branch: string;
  dirty: boolean;
  remote: string;
  repo_path: string;
  repo_rel: string;
  pr_available: boolean;
  pr_reason: string;
}

export interface SshKeyInfo {
  name: string;
  public_key: string;
  fingerprint: string;
  comment: string;
  has_private: boolean;
  source: "windows" | "wsl";
  distro: string | null;
  /** git側から見える形式の秘密鍵パス（WindowsはWindowsパス、WSLはLinuxパス） */
  key_path: string;
}

export interface WslDistro {
  name: string;
  state: string;
  version: number;
  is_default: boolean;
}

export interface WslConvertedPath {
  windows_path: string;
  linux_path: string;
  distro: string | null;
}

export interface GitSigningStatus {
  target: string;
  git_available: boolean;
  user_name: string;
  user_email: string;
  format: string;
  signing_key: string;
  commit_gpgsign: boolean;
  tag_gpgsign: boolean;
  allowed_signers_file: string;
  allowed_signers_exists: boolean;
}

export interface GitSigningTest {
  ok: boolean;
  message: string;
}

export interface GithubKey {
  id: number;
  title: string;
  key: string;
  fingerprint: string;
}

export interface DeployStatus {
  state: string;
  conclusion: string;
  url: string;
  created_at: string;
}

export interface VaultStatus {
  configured: boolean;
  has_api_key: boolean;
  unlocked: boolean;
  server_url: string;
  user_email: string;
}

export interface VaultLoginItem {
  name: string;
  url: string;
  username: string;
  password: string;
  notes: string;
}

export interface VaultDuplicate {
  name: string;
  uris: string[];
}

export interface VaultApiKey {
  client_id: string;
  client_secret: string;
}

/** Bitwardenアイテム種別: 1=ログイン 2=セキュアノート 3=カード 4=ID情報 */
export type VaultItemType = 1 | 2 | 3 | 4;

export interface VaultField {
  name: string;
  value: string;
  /** 0=テキスト 1=非表示 2=真偽値 */
  type: number;
}

export interface VaultItem {
  id: string;
  organizationId: string | null;
  collectionIds: string[] | null;
  folderId: string | null;
  type: VaultItemType;
  name: string;
  notes: string | null;
  favorite: boolean;
  fields: VaultField[];
  login?: {
    uris: { match: number | null; uri: string }[];
    username: string | null;
    password: string | null;
    totp: string | null;
  } | null;
  card?: {
    cardholderName: string | null;
    brand: string | null;
    number: string | null;
    expMonth: string | null;
    expYear: string | null;
    code: string | null;
  } | null;
  identity?: {
    title: string | null;
    firstName: string | null;
    middleName: string | null;
    lastName: string | null;
    username: string | null;
    email: string | null;
    phone: string | null;
    address1: string | null;
    city: string | null;
    postalCode: string | null;
    country: string | null;
  } | null;
  secureNote?: { type: number } | null;
  reprompt: number;
  revisionDate?: string;
  deletedDate?: string | null;
  [key: string]: unknown;
}

export interface VaultFolder {
  id: string;
  name: string;
}

export type BrowserKind = "chrome" | "firefox";

export interface BrowserProfile {
  id: string;
  label: string;
}

export interface BrowserSources {
  /** 直接読み取りに対応した環境（Windows）かどうか */
  supported: boolean;
  chrome: BrowserProfile[];
  firefox: BrowserProfile[];
}

/** パスワードは画面へ渡らない */
export interface BrowserPreviewEntry {
  index: number;
  name: string;
  url: string;
  username: string;
  duplicate: boolean;
}

export interface BrowserPreview {
  token: number;
  source: BrowserKind;
  entries: BrowserPreviewEntry[];
  unreadable: number;
  /** ブラウザ側の追加保護で読み取れない件数 */
  protected: number;
}

export interface BrowserLoadResult {
  needs_master_password: boolean;
  preview: BrowserPreview | null;
}

export type BrowserSaveResult = "created" | "updated" | "skipped";
