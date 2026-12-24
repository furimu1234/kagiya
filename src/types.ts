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
