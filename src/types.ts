export interface ServerConfig {
  name: string;
  host: string;
  user: string;
  port: number;
  identity_file: string;
}

export interface DetectedSetup {
  repo_path: string | null;
  age_key_path: string | null;
  ssh_dir: string | null;
  env_files: string[];
  servers: ServerConfig[];
  notes: string[];
}

export interface Settings {
  repo_path: string;
  env_file: string;
  env_files: string[];
  age_key_path: string;
  ssh_dir: string;
  servers: ServerConfig[];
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
