import { invoke } from "@tauri-apps/api/core";
import type {
  Settings,
  DetectedSetup,
  EnvLoadResult,
  EnvVar,
  SshKeyInfo,
  GithubKey,
  DeployStatus,
  VaultStatus,
  VaultLoginItem,
  VaultDuplicate,
  VaultApiKey,
  TunnelStatus,
} from "./types";

export const api = {
  getSettings: () => invoke<Settings>("get_settings"),
  saveSettings: (settings: Settings) =>
    invoke<Settings>("save_settings", { settings }),
  setGithubToken: (token: string) =>
    invoke<void>("set_github_token", { token }),
  hasGithubToken: () => invoke<boolean>("has_github_token"),
  detectSetup: () => invoke<DetectedSetup>("detect_setup"),

  envScanDir: (dir: string) => invoke<string[]>("env_scan_dir", { dir }),
  envLoad: (file: string) => invoke<EnvLoadResult>("env_load", { file }),
  envSave: (file: string, vars: EnvVar[]) =>
    invoke<string[]>("env_save", { file, vars }),
  envCreatePr: (file: string, title: string, body: string) =>
    invoke<string>("env_create_pr", { file, title, body }),
  deployStatus: (file: string) =>
    invoke<DeployStatus>("deploy_status", { file }),

  sshListKeys: () => invoke<SshKeyInfo[]>("ssh_list_keys"),
  sshGenerate: (name: string, comment: string) =>
    invoke<SshKeyInfo>("ssh_generate", { name, comment }),
  githubListKeys: () => invoke<GithubKey[]>("github_list_keys"),
  githubRegisterKey: (title: string, publicKey: string) =>
    invoke<GithubKey>("github_register_key", { title, publicKey }),
  githubDeleteKey: (id: number) => invoke<void>("github_delete_key", { id }),
  serverListKeys: (serverName: string) =>
    invoke<SshKeyInfo[]>("server_list_keys", { serverName }),
  serverDistribute: (serverName: string, publicKey: string) =>
    invoke<string>("server_distribute", { serverName, publicKey }),
  serverRemove: (serverName: string, publicKey: string) =>
    invoke<string>("server_remove", { serverName, publicKey }),

  vaultStatus: () => invoke<VaultStatus>("vault_status"),
  vaultSetApiKey: (clientId: string, clientSecret: string) =>
    invoke<void>("vault_set_api_key", { clientId, clientSecret }),
  vaultGetApiKey: (revealPassword: string) =>
    invoke<VaultApiKey>("vault_get_api_key", { revealPassword }),
  vaultRevealPasswordStatus: () =>
    invoke<boolean>("vault_reveal_password_status"),
  vaultSetRevealPassword: (currentPassword: string | null, newPassword: string) =>
    invoke<void>("vault_set_reveal_password", { currentPassword, newPassword }),
  vaultConnect: (masterPassword: string) =>
    invoke<string>("vault_connect", { masterPassword }),
  vaultLock: () => invoke<void>("vault_lock"),
  vaultFindDuplicates: (name: string, url: string) =>
    invoke<VaultDuplicate[]>("vault_find_duplicates", { name, url }),
  vaultCreateLogin: (item: VaultLoginItem) =>
    invoke<string>("vault_create_login", { item }),

  tunnelStatus: () => invoke<TunnelStatus>("tunnel_status"),
  tunnelStart: () => invoke<TunnelStatus>("tunnel_start"),
  tunnelStop: () => invoke<TunnelStatus>("tunnel_stop"),
};
