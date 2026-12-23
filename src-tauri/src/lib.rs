pub mod agent;
mod auth;
pub mod native_exec;
pub mod native_fs;
pub mod native_git;
pub mod native_preview;
pub mod native_state;
mod vault;

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WindowEvent};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct WindowState {
    x: Option<i32>,
    y: Option<i32>,
    width: u32,
    height: u32,
    maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            x: None,
            y: None,
            width: 1280,
            height: 820,
            maximized: false,
        }
    }
}

struct AppLifecycleState {
    is_quitting: Arc<AtomicBool>,
    save_state_tx: tokio::sync::mpsc::Sender<()>,
}

fn window_state_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("window-state.json"))
}

fn load_window_state(app: &AppHandle) -> WindowState {
    let Some(path) = window_state_path(app) else {
        return WindowState::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return WindowState::default();
    };
    let Ok(mut state) = serde_json::from_str::<WindowState>(&raw) else {
        return WindowState::default();
    };
    state.width = state.width.clamp(900, 3840);
    state.height = state.height.clamp(600, 2160);
    state
}

fn is_position_on_any_monitor(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    monitors: &[(i32, i32, u32, u32)],
) -> bool {
    if monitors.is_empty() {
        return true;
    }
    monitors.iter().any(|&(mx, my, mw, mh)| {
        let overlap_x = (x.saturating_add(width as i32)).min(mx.saturating_add(mw as i32)) - x.max(mx);
        let overlap_y =
            (y.saturating_add(height as i32)).min(my.saturating_add(mh as i32)) - y.max(my);
        overlap_x >= 100 && overlap_y >= 40 && y >= my.saturating_sub(16)
    })
}

fn save_window_state(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    if win.is_minimized().unwrap_or(false) || !win.is_visible().unwrap_or(true) {
        return;
    }
    let Some(path) = window_state_path(app) else {
        return;
    };

    let maximized = win.is_maximized().unwrap_or(false);
    let prev = load_window_state(app);
    let (x, y, width, height) = if maximized {
        (prev.x, prev.y, prev.width, prev.height)
    } else {
        let pos = win
            .outer_position()
            .ok()
            .filter(|p| p.x > -32000 && p.y > -32000);
        let size = win.inner_size().ok();
        (
            pos.map(|p| p.x).or(prev.x),
            pos.map(|p| p.y).or(prev.y),
            size.map(|s| s.width.clamp(900, 3840)).unwrap_or(prev.width),
            size.map(|s| s.height.clamp(600, 2160)).unwrap_or(prev.height),
        )
    };

    let next = WindowState {
        x,
        y,
        width,
        height,
        maximized,
    };
    if let Ok(json) = serde_json::to_string(&next) {
        let _ = native_fs::atomic_write_bytes_sync(&path, json.as_bytes());
    }
}

pub(crate) fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

#[tauri::command]
fn show_main_window(app: AppHandle) {
    focus_main_window(&app);
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let is_visible = win.is_visible().unwrap_or(false);
        let is_minimized = win.is_minimized().unwrap_or(false);
        if is_visible && !is_minimized {
            save_window_state(app);
            let _ = win.hide();
        } else {
            focus_main_window(app);
        }
    }
}

fn setup_tray(app: &AppHandle, is_quitting: Arc<AtomicBool>) -> tauri::Result<()> {
    let toggle_item = MenuItemBuilder::with_id("toggle", "Show / Hide Aetheio").build(app)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItemBuilder::with_id("quit", "Quit").build(app)?;

    let menu = MenuBuilder::new(app)
        .items(&[&toggle_item, &sep, &quit_item])
        .build()?;

    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .tooltip("Aetheio")
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "toggle" => toggle_main_window(app),
            "quit" => {
                is_quitting.store(true, Ordering::SeqCst);
                save_window_state(app);
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
                app.state::<native_fs::FsWatcherManager>().stop_all();
                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let processes = app_handle.state::<native_exec::NativeProcessManager>();
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(3),
                        processes.kill_all(),
                    )
                    .await;
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(2),
                        app_handle.state::<agent::AgentManager>().abort_all(),
                    )
                    .await;
                    app_handle.exit(0);
                });
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let is_quitting = Arc::new(AtomicBool::new(false));
    let tray_quit_flag = Arc::clone(&is_quitting);
    let (save_state_tx, mut save_state_rx) = tokio::sync::mpsc::channel::<()>(32);

    let mut builder = tauri::Builder::default();
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main_window(app);
        }));
    }
    builder
        .plugin(tauri_plugin_opener::init())
        .manage(AppLifecycleState {
            is_quitting: Arc::clone(&is_quitting),
            save_state_tx,
        })
        .manage(native_state::NativeStateManager::new())
        .manage(native_fs::FsWatcherManager::new())
        .manage(native_exec::NativeProcessManager::new())
        .manage(agent::AgentManager::new())
        .setup(move |app| {
            let handle = app.handle();
            let save_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                while save_state_rx.recv().await.is_some() {
                    loop {
                        tokio::select! {
                            msg = save_state_rx.recv() => {
                                if msg.is_none() {
                                    return;
                                }
                            }
                            _ = tokio::time::sleep(std::time::Duration::from_millis(400)) => {
                                save_window_state(&save_handle);
                                break;
                            }
                        }
                    }
                }
            });
            tauri::async_runtime::spawn(async {
                let _ = native_exec::detect_shell_async().await;
            });
            let mcp_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                if let Ok(app_data_dir) = mcp_handle.path().app_data_dir() {
                    let mcp_mgr = Arc::clone(&mcp_handle.state::<agent::AgentManager>().mcp_mgr);
                    mcp_mgr.auto_connect_enabled(&app_data_dir).await;
                }
            });
            if let Some(win) = handle.get_webview_window("main") {
                let state = load_window_state(handle);
                let _ = win.set_size(PhysicalSize::new(state.width, state.height));
                if let (Some(x), Some(y)) = (state.x, state.y) {
                    let monitors: Vec<(i32, i32, u32, u32)> = win
                        .available_monitors()
                        .unwrap_or_default()
                        .into_iter()
                        .map(|m| {
                            let pos = m.position();
                            let size = m.size();
                            (pos.x, pos.y, size.width, size.height)
                        })
                        .collect();
                    if is_position_on_any_monitor(x, y, state.width, state.height, &monitors) {
                        let _ = win.set_position(PhysicalPosition::new(x, y));
                    }
                }
                if state.maximized {
                    let _ = win.maximize();
                }
            }

            let fallback_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                if let Some(win) = fallback_handle.get_webview_window("main") {
                    if !win.is_visible().unwrap_or(true) {
                        let _ = win.show();
                    }
                }
            });

            setup_tray(handle, tray_quit_flag)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            let app = window.app_handle();
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    let state = app.state::<AppLifecycleState>();
                    if !state.is_quitting.load(Ordering::SeqCst) {
                        api.prevent_close();
                        save_window_state(app);
                        let _ = window.hide();
                    }
                }
                WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                    let state = app.state::<AppLifecycleState>();
                    let _ = state.save_state_tx.try_send(());
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            show_main_window,
            auth::open_external,
            auth::auth_google,
            vault::vault_encrypt,
            vault::vault_decrypt,
            native_state::native_state,
            native_state::native_env_context,
            native_state::native_add_folder,
            native_state::native_choose,
            native_state::native_link,
            native_state::native_unlink,
            native_state::native_remove_workspace,
            native_state::native_allow_commands,
            native_state::native_reveal,
            native_state::native_reveal_path,
            native_git::native_git_info,
            native_git::native_git_diff,
            native_git::native_git_checkout,
            native_git::native_git_revert_file,
            native_fs::native_fs_list,
            native_fs::native_fs_stat,
            native_fs::native_fs_read,
            native_fs::native_fs_write,
            native_fs::native_fs_remove,
            native_fs::native_fs_watch,
            native_fs::native_fs_unwatch,
            native_fs::native_fs_delete_workspace,
            native_exec::native_process_open_terminal,
            native_exec::native_process_list,
            native_exec::native_process_read,
            native_exec::native_process_input,
            native_exec::native_process_stop,
            native_preview::native_preview_capture,
            agent::agent_run_turn,
            agent::agent_steer_turn,
            agent::agent_abort_turn,
            agent::agent_compact,
            agent::agent_delete_session,
            agent::agent_delete_all_sessions,
            agent::agent_permission_respond,
            agent::agent_set_permission_mode,
            agent::agent_tool_bridge_respond,
            agent::doctor::agent_doctor,
            agent::mcp::mcp_list_servers,
            agent::mcp::mcp_save_server,
            agent::mcp::mcp_delete_server,
            agent::mcp::mcp_connect_server,
            agent::mcp::mcp_reconnect_all,
            agent::mcp::mcp_disconnect_server,
            agent::mcp::mcp_list_tools,
            agent::memory::memory_search,
            agent::memory::memory_list_notes,
            agent::memory::memory_save_note,
            agent::memory::memory_delete_note,
            agent::memory::memory_index_messages,
            agent::checkpoints::checkpoint_list,
            agent::checkpoints::checkpoint_diff,
            agent::checkpoints::checkpoint_restore,
            agent::native_http_fetch,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::is_position_on_any_monitor;

    #[test]
    fn rejects_minimized_and_offscreen_window_positions() {
        let monitors = vec![(0, 0, 1920, 1080)];
        assert!(is_position_on_any_monitor(100, 100, 1280, 820, &monitors));
        assert!(!is_position_on_any_monitor(-32000, -32000, 1280, 820, &monitors));
        assert!(!is_position_on_any_monitor(5000, 5000, 1280, 820, &monitors));
    }
}
