use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::guard::{GuardPreCheck, ToolGuard};
use super::permission::evaluate_tool_permission;
use super::tools::{execute_native_tool, ExecuteToolRequest, ProcessManager, ToolBridge};
use super::types::PermissionMode;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheck {
    pub name: String,
    pub passed: bool,
    pub message: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub ok: bool,
    pub checks: Vec<DoctorCheck>,
}

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new() -> Result<Self, String> {
        let path = std::env::temp_dir().join(format!("aetheio-doctor-{}", Uuid::new_v4()));
        fs::create_dir_all(&path)
            .map_err(|e| format!("Failed to create doctor temp directory: {e}"))?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn encode_utf16le_bom(text: &str) -> Vec<u8> {
    let mut bytes = vec![0xFF, 0xFE];
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

fn encode_utf16be_bom(text: &str) -> Vec<u8> {
    let mut bytes = vec![0xFE, 0xFF];
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_be_bytes());
    }
    bytes
}

async fn run_check<F, Fut>(name: &'static str, f: F) -> DoctorCheck
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<String, String>>,
{
    let started = Instant::now();
    let (passed, message) = match f().await {
        Ok(msg) => (true, msg),
        Err(msg) => (false, msg),
    };
    DoctorCheck {
        name: name.to_string(),
        passed,
        message,
        duration_ms: started.elapsed().as_millis() as u64,
    }
}

async fn run_tool(
    tool_bridge: &ToolBridge,
    process_mgr: &ProcessManager,
    workspace_root: &str,
    tool_name: &str,
    args: serde_json::Value,
    cancel: &CancellationToken,
) -> super::types::ToolExecutionResult {
    execute_native_tool(ExecuteToolRequest {
        app: None,
        tool_bridge,
        process_mgr,
        session_id: "doctor",
        tool_name,
        args: &args,
        workspace_root: Some(workspace_root),
        allow_commands: true,
        allow_external: false,
        carried_files: None,
        cancel,
    })
    .await
}

pub async fn run_doctor_checks() -> DoctorReport {
    let temp = match TempDirGuard::new() {
        Ok(t) => t,
        Err(e) => {
            return DoctorReport {
                ok: false,
                checks: vec![DoctorCheck {
                    name: "temp_workspace".to_string(),
                    passed: false,
                    message: e,
                    duration_ms: 0,
                }],
            };
        }
    };

    let root = temp.path().to_string_lossy().into_owned();
    let tool_bridge = ToolBridge::new();
    let process_mgr = ProcessManager::new();
    let cancel = CancellationToken::new();

    let mut checks = Vec::with_capacity(7);

    checks.push(
        run_check("crlf_lf_cr_stdout_roundtrip", || async {
            let cmd = if cfg!(windows) {
                "[Console]::Out.Write(\"alpha`r`nbeta`ngamma`rdelta`r`nepsilon`r\")"
            } else {
                "printf 'alpha\\r\\nbeta\\ngamma\\rdelta\\r\\nepsilon\\r'"
            };
            let res = run_tool(
                &tool_bridge,
                &process_mgr,
                &root,
                "run_command",
                json!({ "command": cmd, "cwd": root }),
                &cancel,
            )
            .await;
            if res.is_error {
                return Err(format!("run_command failed: {}", res.text));
            }
            let missing: Vec<&str> = ["alpha", "beta", "delta", "epsilon"]
                .into_iter()
                .filter(|token| !res.text.contains(token))
                .collect();
            if !missing.is_empty() {
                return Err(format!(
                    "Missing expected stdout tokens ({:?}) in output: {:?}",
                    missing, res.text
                ));
            }
            if res.text.contains("gamma") {
                return Err(format!(
                    "Expected progress-bar CR overwrite (gamma\\rdelta -> delta), got: {:?}",
                    res.text
                ));
            }
            Ok("CRLF, LF, trailing CR, and progress-bar CR overwrite handled cleanly.".to_string())
        })
        .await,
    );

    checks.push(
        run_check("utf16_bom_decode", || async {
            let le_path = temp.path().join("utf16le.txt");
            let be_path = temp.path().join("utf16be.txt");
            fs::write(&le_path, encode_utf16le_bom("hello utf16le\n"))
                .map_err(|e| format!("Failed to write utf16le fixture: {e}"))?;
            fs::write(&be_path, encode_utf16be_bom("hello utf16be\n"))
                .map_err(|e| format!("Failed to write utf16be fixture: {e}"))?;

            let le_res = run_tool(
                &tool_bridge,
                &process_mgr,
                &root,
                "read_file",
                json!({ "path": "utf16le.txt" }),
                &cancel,
            )
            .await;
            if le_res.is_error || !le_res.text.contains("hello utf16le") {
                return Err(format!("UTF-16LE read failed: {}", le_res.text));
            }

            let be_res = run_tool(
                &tool_bridge,
                &process_mgr,
                &root,
                "read_file",
                json!({ "path": "utf16be.txt" }),
                &cancel,
            )
            .await;
            if be_res.is_error || !be_res.text.contains("hello utf16be") {
                return Err(format!("UTF-16BE read failed: {}", be_res.text));
            }

            Ok("UTF-16LE and UTF-16BE BOM files decoded cleanly.".to_string())
        })
        .await,
    );

    checks.push(
        run_check("utf8_bom_strip_on_read", || async {
            let bom_path = temp.path().join("utf8bom.txt");
            let mut bytes = vec![0xEF, 0xBB, 0xBF];
            bytes.extend_from_slice(b"first line\nsecond line\n");
            fs::write(&bom_path, bytes)
                .map_err(|e| format!("Failed to write utf8bom fixture: {e}"))?;

            let res = run_tool(
                &tool_bridge,
                &process_mgr,
                &root,
                "read_file",
                json!({ "path": "utf8bom.txt" }),
                &cancel,
            )
            .await;
            if res.is_error {
                return Err(format!("read_file failed: {}", res.text));
            }
            if res.text.contains('\u{FEFF}') {
                return Err("UTF-8 BOM (U+FEFF) leaked into read_file output.".to_string());
            }
            if !res.text.contains("first line") || !res.text.contains("second line") {
                return Err(format!("Unexpected read_file content: {}", res.text));
            }
            Ok("UTF-8 BOM stripped on read.".to_string())
        })
        .await,
    );

    checks.push(
        run_check("run_command_timeout_partial_output", || async {
            let cmd = if cfg!(windows) {
                "[Console]::Out.WriteLine('partial-before-timeout'); [Console]::Out.Flush(); Start-Sleep -Seconds 10"
            } else {
                "printf 'partial-before-timeout\\n'; sleep 10"
            };
            let res = run_tool(
                &tool_bridge,
                &process_mgr,
                &root,
                "run_command",
                json!({ "command": cmd, "cwd": root, "timeout_ms": 1_500 }),
                &cancel,
            )
            .await;
            if !res.text.contains("partial-before-timeout") {
                return Err(format!(
                    "Timed-out run_command did not preserve partial output: {:?}",
                    res.text
                ));
            }
            let lower = res.text.to_lowercase();
            if !lower.contains("timed out") && !lower.contains("timeout") {
                return Err(format!(
                    "Timed-out run_command output missing timeout marker: {:?}",
                    res.text
                ));
            }
            Ok("Timed-out command preserved partial output with timeout marker.".to_string())
        })
        .await,
    );

    checks.push(
        run_check("stderr_stdout_separation", || async {
            let cmd = if cfg!(windows) {
                "[Console]::Out.WriteLine('doctor-out-line'); [Console]::Error.WriteLine('doctor-err-line')"
            } else {
                "printf 'doctor-out-line\\n'; printf 'doctor-err-line\\n' >&2"
            };
            let res = run_tool(
                &tool_bridge,
                &process_mgr,
                &root,
                "run_command",
                json!({ "command": cmd, "cwd": root }),
                &cancel,
            )
            .await;
            if !res.text.contains("doctor-out-line") {
                return Err(format!("Missing stdout marker in output: {:?}", res.text));
            }
            if !res.text.contains("doctor-err-line") {
                return Err(format!("Missing stderr marker in output: {:?}", res.text));
            }
            if !res.text.to_lowercase().contains("stderr") {
                return Err(format!(
                    "stderr is not distinctly labeled in output: {:?}",
                    res.text
                ));
            }
            Ok("stdout and stderr captured and separated cleanly.".to_string())
        })
        .await,
    );

    checks.push(
        run_check("manage_process_output_repeat_polling", || async {
            let guard = ToolGuard::new();
            let args = json!({ "action": "output", "process_id": "doctor_proc_1" });
            for attempt in 1..=3 {
                match guard.pre_check("manage_process", &args).await {
                    GuardPreCheck::Proceed {
                        fingerprint,
                        is_mutating_cmd,
                        ..
                    } => {
                        if is_mutating_cmd {
                            return Err(format!(
                                "Attempt {attempt}: manage_process(output) marked mutating."
                            ));
                        }
                        guard
                            .post_record("manage_process", &fingerprint, is_mutating_cmd, false, None)
                            .await;
                    }
                    GuardPreCheck::SkipDuplicate { message, .. } => {
                        return Err(format!(
                            "Attempt {attempt}: manage_process(output) blocked as duplicate: {message}"
                        ));
                    }
                    GuardPreCheck::Block(reason) => {
                        return Err(format!(
                            "Attempt {attempt}: manage_process(output) blocked: {reason}"
                        ));
                    }
                }
            }
            Ok("Repeated manage_process(action=\"output\") polling allowed by ToolGuard.".to_string())
        })
        .await,
    );

    checks.push(
        run_check("external_path_containment", || async {
            let read_eval = evaluate_tool_permission(
                PermissionMode::Auto,
                "read_file",
                &json!({ "path": "C:\\Windows\\win.ini" }),
                Some(&root),
            );
            if !read_eval.is_external || !read_eval.requires_approval {
                return Err(format!(
                    "read_file external path not gated: is_external={}, requires_approval={}",
                    read_eval.is_external, read_eval.requires_approval
                ));
            }

            let cmd_eval = evaluate_tool_permission(
                PermissionMode::Auto,
                "run_command",
                &json!({ "command": "echo hi", "cwd": "C:\\Windows" }),
                Some(&root),
            );
            if !cmd_eval.is_external || !cmd_eval.requires_approval {
                return Err(format!(
                    "run_command external cwd not gated: is_external={}, requires_approval={}",
                    cmd_eval.is_external, cmd_eval.requires_approval
                ));
            }

            Ok("External read_file path and run_command cwd require approval.".to_string())
        })
        .await,
    );

    process_mgr.stop_session("doctor").await;

    let ok = checks.iter().all(|c| c.passed);
    DoctorReport { ok, checks }
}

#[tauri::command]
pub async fn agent_doctor() -> Result<DoctorReport, String> {
    Ok(run_doctor_checks().await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn doctor_checks_pass() {
        let report = run_doctor_checks().await;
        assert_eq!(report.checks.len(), 7);
        assert!(
            report.ok,
            "doctor checks failed: {:#?}",
            report
                .checks
                .iter()
                .filter(|c| !c.passed)
                .collect::<Vec<_>>()
        );
    }
}
