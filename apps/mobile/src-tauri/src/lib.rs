#[cfg(target_os = "linux")]
mod appimage_environment;

/// The same HTTP(S) URL boundary as opener:default, with a clean child
/// environment for the system browser when running from a Linux AppImage.
#[tauri::command]
async fn desktop_open_auth_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("unsupported authorization URL".into());
    }
    #[cfg(target_os = "linux")]
    if let Some(appdir) = std::env::var_os("APPDIR").filter(|value| !value.is_empty()) {
        use webkit2gtk::gio;
        use webkit2gtk::gio::prelude::*;
        let context = gio::AppLaunchContext::new();
        for (key, value) in appimage_environment::browser_environment(
            std::env::vars_os(),
            std::path::Path::new(&appdir),
        ) {
            match value {
                Some(value) => context.setenv(key, value),
                None => context.unsetenv(key),
            }
        }
        return gio::AppInfo::launch_default_for_uri(&url, Some(&context))
            .map_err(|error| error.to_string());
    }
    tauri_plugin_opener::open_url(url, None::<&str>).map_err(|error| error.to_string())
}

/// Tauri's desktop notification shim displays the banner without a click callback.
#[tauri::command]
async fn desktop_notify_message(
    window_handle: tauri::WebviewWindow,
    title: String,
    body: String,
) -> Result<Option<bool>, String> {
    #[cfg(target_os = "linux")]
    {
        use notify_rust::{Notification, NotificationResponse};

        let handle = Notification::new()
            .appname("Beeline")
            .summary(&title)
            .body(&body)
            .auto_icon()
            .action("default", "Open")
            .show_async()
            .await
            .map_err(|error| error.to_string())?;
        let mut opened = false;
        handle
            .wait_for_action_async(|response| {
                opened = matches!(response, NotificationResponse::Default);
            })
            .await;
        if opened {
            let _ = window_handle.unminimize();
            let _ = window_handle.show();
            let _ = window_handle.set_focus();
        }
        Ok(Some(opened))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (window_handle, title, body);
        Ok(None)
    }
}

/// A local sign-in check (`packages/scripts/desktop-google-signin-check.ts`)
/// points a test build (`--features loopback-check`) at a server on this
/// machine. Only `http://127.0.0.1:<port>` is accepted. Release builds never
/// enable the feature, so they contain neither the variable nor the override.
#[cfg(feature = "loopback-check")]
const LOOPBACK_SERVER_ENV: &str = "BEELINE_DESKTOP_LOOPBACK_SERVER";

#[cfg_attr(not(any(test, feature = "loopback-check")), allow(dead_code))]
fn loopback_server(value: Option<std::ffi::OsString>) -> Option<String> {
    let value = value?.into_string().ok()?;
    let port = value.strip_prefix("http://127.0.0.1:")?;
    let valid = !port.is_empty()
        && port.len() <= 5
        && !port.starts_with('0')
        && port.bytes().all(|byte| byte.is_ascii_digit())
        && port.parse::<u16>().is_ok();
    valid.then_some(value)
}

fn launch_loopback_server() -> Option<&'static str> {
    static SERVER: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    SERVER
        .get_or_init(|| {
            #[cfg(feature = "loopback-check")]
            return loopback_server(std::env::var_os(LOOPBACK_SERVER_ENV));
            #[cfg(not(feature = "loopback-check"))]
            None
        })
        .as_deref()
}

const SESSION_KEYS: [&str; 3] = [
    "buzzy.monolith.refresh.v1",
    "buzzy.monolith.identity.v1",
    "buzzy.monolith.access.v1",
];

fn credential(app: &tauri::AppHandle, key: &str) -> Result<keyring::Entry, String> {
    if !SESSION_KEYS.contains(&key) {
        return Err("unknown desktop credential key".to_string());
    }
    // A loopback check never reads or replaces the real signed-in session, and
    // each check server (a fresh port) starts from no saved session.
    let service = match launch_loopback_server() {
        Some(server) => format!(
            "{}.loopback-check.{}",
            app.config().identifier,
            server.trim_start_matches("http://127.0.0.1:")
        ),
        None => app.config().identifier.clone(),
    };
    keyring::Entry::new(&service, key).map_err(|error| error.to_string())
}

#[tauri::command]
async fn desktop_secure_get(app: tauri::AppHandle, key: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || match credential(&app, &key)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error.to_string()),
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn desktop_secure_set(
    app: tauri::AppHandle,
    key: String,
    value: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        credential(&app, &key)?
            .set_password(&value)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn desktop_secure_remove(app: tauri::AppHandle, key: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        match credential(&app, &key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(target_os = "linux")]
fn register_linux_deep_links(app: &tauri::AppHandle) -> Result<(), String> {
    use std::process::Command;
    use tauri::Manager;
    use tauri_plugin_deep_link::DeepLinkExt;

    if app.deep_link().register_all().is_ok() {
        return Ok(());
    }

    // The plugin writes the handler before refreshing the desktop database.
    // Minimal AppImage hosts often omit `update-desktop-database`, but
    // `xdg-mime` can still install that already-written handler directly.
    let bin = std::env::current_exe().map_err(|error| error.to_string())?;
    let file_name = format!(
        "{}-handler.desktop",
        bin.file_name()
            .ok_or_else(|| "desktop executable has no file name".to_string())?
            .to_string_lossy()
    );
    let handler = app
        .path()
        .data_dir()
        .map_err(|error| error.to_string())?
        .join("applications")
        .join(&file_name);
    if !handler.is_file() {
        return Err("the desktop deep-link handler could not be written".to_string());
    }
    let status = Command::new("xdg-mime")
        .args(["default", &file_name, "x-scheme-handler/beeline"])
        .status()
        .map_err(|error| format!("could not run xdg-mime: {error}"))?;
    if !status.success() {
        return Err(format!("xdg-mime exited with {status}"));
    }
    Ok(())
}

/// A process that inherits a revoked or expired session keyring (a stale login
/// shell) can neither read nor write the kernel keyring, and keyring reports
/// that as NoEntry. Join a fresh session; keyring links the user's persistent
/// keyring into it, so saved sessions are found again.
#[cfg(target_os = "linux")]
fn renew_dead_session_keyring() {
    const KEYCTL_GET_KEYRING_ID: libc::c_long = 0;
    const KEYCTL_JOIN_SESSION_KEYRING: libc::c_long = 1;
    const KEY_SPEC_SESSION_KEYRING: libc::c_long = -3;
    // SAFETY: keyctl takes integer arguments here and a null name for an anonymous session.
    unsafe {
        if libc::syscall(libc::SYS_keyctl, KEYCTL_GET_KEYRING_ID, KEY_SPEC_SESSION_KEYRING, 0) >= 0 {
            return;
        }
        let error = std::io::Error::last_os_error().raw_os_error();
        if error == Some(libc::EKEYREVOKED) || error == Some(libc::EKEYEXPIRED) {
            libc::syscall(libc::SYS_keyctl, KEYCTL_JOIN_SESSION_KEYRING, std::ptr::null::<libc::c_char>());
        }
    }
}

// The shell hosts the Expo web bundle but owns the few native boundaries that
// cannot safely degrade to browser APIs, including session credential custody.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    renew_dead_session_keyring();
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        // The deep-link feature forwards a matching URL before this callback.
        // Bring the existing window forward too: delivery is not useful when
        // its visible result stays hidden behind the invoking application.
        use tauri::Manager;
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
    }));

    let builder = match launch_loopback_server() {
        Some(server) => builder.plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("loopback-server")
                .js_init_script(format!("window.__BEELINE_LOOPBACK_SERVER__ = {server:?};"))
                .build(),
        ),
        None => builder,
    };

    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|_app| {
            // CI's safe fixture checks that the installed shell can ask the OS
            // to display a notification. No network request or real user push.
            #[cfg(desktop)]
            if std::env::var_os("BEELINE_DESKTOP_NOTIFICATION_PROOF").is_some() {
                use tauri_plugin_notification::NotificationExt;
                let handle = _app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(5));
                    if let Err(error) = handle
                        .notification()
                        .builder()
                        .title("Beeline desktop proof")
                        .body("Safe test fixture: native OS notification")
                        .show()
                    {
                        eprintln!("desktop notification proof failed: {error}");
                    } else {
                        eprintln!("desktop notification proof send succeeded");
                    }
                });
            }
            // Preview/dev bundles have no updater endpoint. Registering the
            // plugin against a null config panics before the window opens.
            #[cfg(desktop)]
            if _app
                .config()
                .plugins
                .0
                .get("updater")
                .is_some_and(|config| !config.is_null())
            {
                _app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            #[cfg(target_os = "linux")]
            {
                use tauri::Manager;
                use webkit2gtk::{
                    glib::ObjectExt, PermissionRequestExt, UserMediaPermissionRequest, WebViewExt,
                };
                if let Some(window) = _app.get_webview_window("main") {
                    window.with_webview(|webview| {
                        webview.inner().connect_permission_request(|_, request| {
                            if request.is::<UserMediaPermissionRequest>() {
                                request.allow();
                                true
                            } else {
                                false
                            }
                        });
                    })?;
                }
                // AppImages have no installer to register their desktop file.
                // Installed packages already carry their association; direct
                // AppImages register on launch, including minimal hosts that
                // have xdg-mime but omit update-desktop-database.
                if let Err(error) = register_linux_deep_links(_app.handle()) {
                    eprintln!("could not register desktop deep links: {error}");
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            desktop_secure_get,
            desktop_secure_set,
            desktop_secure_remove,
            desktop_open_auth_url,
            desktop_notify_message
        ])
        .run(tauri::generate_context!())
        .expect("error while running Beeline desktop");
}

#[cfg(test)]
mod tests {
    use super::loopback_server;

    #[cfg(not(feature = "loopback-check"))]
    #[test]
    fn release_builds_ignore_the_loopback_server() {
        std::env::set_var("BEELINE_DESKTOP_LOOPBACK_SERVER", "http://127.0.0.1:43123");
        assert_eq!(super::launch_loopback_server(), None);
    }

    #[test]
    fn accepts_only_a_loopback_server() {
        let parse = |value: &str| loopback_server(Some(value.into()));
        assert_eq!(
            parse("http://127.0.0.1:43123").as_deref(),
            Some("http://127.0.0.1:43123")
        );
        for refused in [
            "https://server.usebeeline.app",
            "http://localhost:43123",
            "http://127.0.0.1:43123/",
            "http://127.0.0.1:43123@evil.example",
            "http://127.0.0.1.evil.example:43123",
            "http://127.0.0.1:",
            "http://127.0.0.1:080",
            "http://127.0.0.1:70000",
        ] {
            assert_eq!(parse(refused), None, "{refused}");
        }
        assert_eq!(loopback_server(None), None);
    }
}
