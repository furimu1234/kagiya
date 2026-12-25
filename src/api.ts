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
  VaultItem,
  VaultFolder,
  TunnelStatus,
  BrowserKind,
  BrowserSources,
  BrowserLoadResult,
  BrowserPreview,
  BrowserSaveResult,
  WslDistro,
  WslConvertedPath,
  GitSigningStatus,
  GitSigningTest,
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

  wslListDistros: () => invoke<WslDistro[]>("wsl_list_distros"),
  wslConvertPath: (path: string, distro: string | null) =>
    invoke<WslConvertedPath>("wsl_convert_path", { path, distro }),
  sshListWslKeys: (distro: string) =>
    invoke<SshKeyInfo[]>("ssh_list_wsl_keys", { distro }),

  gitSigningStatus: (target: string) =>
    invoke<GitSigningStatus>("git_signing_status", { target }),
  gitSigningApply: (target: string, keyPath: string, publicKey: string, email: string) =>
    invoke<GitSigningStatus>("git_signing_apply", { target, keyPath, publicKey, email }),
  gitSigningRemove: (target: string) =>
    invoke<GitSigningStatus>("git_signing_remove", { target }),
  gitSigningTest: (target: string) =>
    invoke<GitSigningTest>("git_signing_test", { target }),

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
  vaultListItems: (trash: boolean) =>
    invoke<VaultItem[]>("vault_list_items", { trash }),
  vaultListFolders: () => invoke<VaultFolder[]>("vault_list_folders"),
  vaultCreateFolder: (name: string) =>
    invoke<VaultFolder>("vault_create_folder", { name }),
  vaultDeleteFolder: (id: string) => invoke<void>("vault_delete_folder", { id }),
  vaultSaveItem: (item: VaultItem) =>
    invoke<VaultItem>("vault_save_item", { item }),
  vaultDeleteItem: (id: string, permanent: boolean) =>
    invoke<void>("vault_delete_item", { id, permanent }),
  vaultRestoreItem: (id: string) => invoke<void>("vault_restore_item", { id }),
  vaultGetTotp: (id: string) => invoke<string>("vault_get_totp", { id }),
  vaultSync: () => invoke<void>("vault_sync"),

  browserImportSources: () => invoke<BrowserSources>("browser_import_sources"),
  browserImportLoad: (browser: BrowserKind, profile: string, masterPassword: string) =>
    invoke<BrowserLoadResult>("browser_import_load", {
      browser,
      profile,
      masterPassword,
    }),
  browserImportLoadCsv: (path: string) =>
    invoke<BrowserPreview>("browser_import_load_csv", { path }),
  browserImportSave: (token: number, index: number, overwrite: boolean, tag: boolean) =>
    invoke<BrowserSaveResult>("browser_import_save", { token, index, overwrite, tag }),
  browserImportFinish: (token: number) =>
    invoke<void>("browser_import_finish", { token }),

  tunnelStatus: () => invoke<TunnelStatus>("tunnel_status"),
  tunnelStart: () => invoke<TunnelStatus>("tunnel_start"),
  tunnelStop: () => invoke<TunnelStatus>("tunnel_stop"),
};
