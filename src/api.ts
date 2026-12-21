import { invoke } from "@tauri-apps/api/core";
import type {
  Settings,
  DetectedSetup,
  EnvLoadResult,
  EnvVar,
  SshKeyInfo,
  GithubKey,
  DeployStatus,
} from "./types";

export const api = {
  getSettings: () => invoke<Settings>("get_settings"),
  saveSettings: (settings: Settings) =>
    invoke<void>("save_settings", { settings }),
  setGithubToken: (token: string) =>
    invoke<void>("set_github_token", { token }),
  hasGithubToken: () => invoke<boolean>("has_github_token"),
  detectSetup: () => invoke<DetectedSetup>("detect_setup"),

  envListFiles: () => invoke<string[]>("env_list_files"),
  envLoad: (file: string) => invoke<EnvLoadResult>("env_load", { file }),
  envSave: (file: string, vars: EnvVar[]) =>
    invoke<string[]>("env_save", { file, vars }),
  envCreatePr: (file: string, title: string, body: string) =>
    invoke<string>("env_create_pr", { file, title, body }),
  deployStatus: () => invoke<DeployStatus>("deploy_status"),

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
};
