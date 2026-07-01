use std::io::Write;

#[tauri::command]
fn print_raw_escpos(port_path: String, payload: Vec<u8>) -> Result<String, String> {
    // Resolve a path outside the project root to prevent Vite/Tauri hot-reload loops
    let sim_path = std::env::var("HOME")
        .map(|h| {
            let desktop = std::path::PathBuf::from(h).join("Desktop");
            if desktop.exists() {
                desktop.join("simulated_print.txt")
            } else {
                std::path::PathBuf::from("simulated_print.txt")
            }
        })
        .unwrap_or_else(|_| std::path::PathBuf::from("simulated_print.txt"));

    let uppercase_port = port_path.trim().to_uppercase();
    if uppercase_port == "SIMULATE" || uppercase_port == "MOCK" || uppercase_port == "CONSOLE" {
        std::fs::write(&sim_path, &payload)
            .map_err(|e| format!("Simulation print failed: {}", e))?;
        return Ok(format!("Simulated print written to {}", sim_path.display()));
    }

    #[cfg(target_os = "windows")]
    let target = if port_path.is_empty() { "LPT1" } else { &port_path };
    #[cfg(not(target_os = "windows"))]
    let target = if port_path.is_empty() { "/dev/usb/lp0" } else { &port_path };

    // Try to open the device
    match std::fs::OpenOptions::new().write(true).open(target) {
        Ok(mut file) => {
            file.write_all(&payload)
                .map_err(|e| format!("Print failed: {}", e))?;
            Ok("Printed successfully".into())
        }
        Err(e) => {
            // Fallback to simulation file outside watched directory if device doesn't exist
            std::fs::write(&sim_path, &payload)
                .map_err(|write_err| format!("Device open failed ({}) and simulation fallback failed: {}", e, write_err))?;
            Ok(format!("Printer offline ({}). Receipt written to {}", e, sim_path.display()))
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![print_raw_escpos])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
