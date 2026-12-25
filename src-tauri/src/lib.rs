mod browser_import;
mod env;
mod git;
mod git_signing;
mod github;
mod settings;
mod ssh;
mod tunnel;
mod vault;
mod wsl;

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            // 設定で有効なら、アプリ起動と同時にSSHトンネルを張る
            tunnel::reconcile_async(app.handle());
            Ok(())
        })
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
            ssh::ssh_list_wsl_keys,
            ssh::ssh_generate,
            github::github_list_keys,
            github::github_register_key,
            github::github_delete_key,
            ssh::server_list_keys,
            ssh::server_distribute,
            ssh::server_remove,
            vault::vault_status,
            vault::vault_set_api_key,
            vault::vault_get_api_key,
            vault::vault_reveal_password_status,
            vault::vault_set_reveal_password,
            vault::vault_connect,
            vault::vault_lock,
            vault::vault_find_duplicates,
            vault::vault_create_login,
            vault::vault_list_items,
            vault::vault_list_folders,
            vault::vault_create_folder,
            vault::vault_delete_folder,
            vault::vault_save_item,
            vault::vault_delete_item,
            vault::vault_restore_item,
            vault::vault_get_totp,
            vault::vault_sync,
            browser_import::browser_import_sources,
            browser_import::browser_import_load,
            browser_import::browser_import_load_csv,
            browser_import::browser_import_save,
            browser_import::browser_import_finish,
            tunnel::tunnel_status,
            tunnel::tunnel_start,
            tunnel::tunnel_stop,
            wsl::wsl_list_distros,
            wsl::wsl_convert_path,
            git_signing::git_signing_status,
            git_signing::git_signing_apply,
            git_signing::git_signing_remove,
            git_signing::git_signing_test,
        ])
        .build(tauri::generate_context!())
        .expect("error while building kagiya");
    app.run(|_app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            // アプリ終了時にSSHトンネルの子プロセスを確実に止める
            tunnel::shutdown();
        }
    });
}
