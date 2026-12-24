mod env;
mod git;
mod github;
mod settings;
mod ssh;
mod vault;
mod wsl;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            settings::get_settings,
            settings::save_settings,
            settings::set_github_token,
            settings::has_github_token,
            settings::detect_setup,
            env::env_scan_dir,
            env::env_load,
            env::env_save,
            env::env_create_pr,
            env::deploy_status,
            ssh::ssh_list_keys,
            ssh::ssh_generate,
            github::github_list_keys,
            github::github_register_key,
            github::github_delete_key,
            ssh::server_list_keys,
            ssh::server_distribute,
            ssh::server_remove,
            vault::vault_status,
            vault::vault_set_api_key,
            vault::vault_connect,
            vault::vault_lock,
            vault::vault_find_duplicates,
            vault::vault_create_login,
        ])
        .run(tauri::generate_context!())
        .expect("error while running kagiya");
}
