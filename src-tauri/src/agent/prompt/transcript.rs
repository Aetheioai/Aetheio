use regex::Regex;
use std::collections::HashMap;
use std::sync::OnceLock;

use super::super::guard::tool_call_fingerprint;
use super::super::types::{AgentMessage, ContentPart};

fn loaded_context_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?s)<(aetheio_loaded_context|project_context)>\n.*?\n</(?:aetheio_loaded_context|project_context)>")
            .expect("valid loaded context regex")
    })
}

pub fn deduplicate_loaded_context(messages: &[AgentMessage]) -> Vec<AgentMessage> {
    let re = loaded_context_regex();
    let mut previous: HashMap<String, String> = HashMap::new();
    let mut out = messages.to_vec();

    for msg in &mut out {
        if msg.role != "user" {
            continue;
        }
        for part in &mut msg.content {
            if let ContentPart::Text { text } = part {
                if !text.contains("<aetheio_loaded_context>") && !text.contains("<project_context>") {
                    continue;
                }
                let replaced = re.replace_all(text, |caps: &regex::Captures| {
                    let full = caps.get(0).map(|m| m.as_str()).unwrap_or("");
                    let kind = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                    if previous.get(kind).is_some_and(|prev| prev == full) {
                        if kind == "project_context" {
                            "[Project context unchanged; use the earlier copy.]".to_string()
                        } else {
                            "[Loaded context unchanged; use the earlier copy.]".to_string()
                        }
                    } else {
                        previous.insert(kind.to_string(), full.to_string());
                        full.to_string()
                    }
                });
                if replaced != *text {
                    *text = replaced.into_owned();
                }
            }
        }
    }
    out
}

pub fn prepare_compaction_transcript(messages: &[AgentMessage]) -> String {
    let deduped = deduplicate_loaded_context(messages);
    let mut reads: HashMap<String, String> = HashMap::new();
    let mut latest_read: HashMap<String, String> = HashMap::new();
    let mut write_paths: HashMap<String, String> = HashMap::new();
    let mut latest_write: HashMap<String, String> = HashMap::new();

    for msg in &deduped {
        if msg.role == "assistant" {
            for part in &msg.content {
                if let ContentPart::ToolCall { id, name, arguments, .. } = part {
                    if name == "read" || name == "read_file" {
                        reads.insert(id.clone(), tool_call_fingerprint(name, arguments));
                    }
                    if matches!(name.as_str(), "write" | "edit" | "write_file" | "edit_file") {
                        if let Some(p) = arguments.get("path").and_then(|v| v.as_str()) {
                            if !p.is_empty() {
                                write_paths.insert(id.clone(), p.to_string());
                                latest_write.insert(p.to_string(), id.clone());
                            }
                        }
                    }
                }
            }
        } else if msg.role == "toolResult" && !msg.is_error {
            if let Some(ref call_id) = msg.tool_call_id {
                if let Some(fp) = reads.get(call_id) {
                    latest_read.insert(fp.clone(), call_id.clone());
                }
            }
        }
    }

    let mut lines = Vec::with_capacity(deduped.len());
    for msg in &deduped {
        if msg.role == "toolResult" && !msg.is_error {
            if let Some(ref call_id) = msg.tool_call_id {
                if let Some(fp) = reads.get(call_id) {
                    if latest_read.get(fp) != Some(call_id) {
                        lines.push(format!(
                            "[toolResult {}]: [Earlier identical file read superseded by the later successful read below.]",
                            msg.tool_name.as_deref().unwrap_or("read_file")
                        ));
                        continue;
                    }
                }
            }
        }
        let mut parts_text = Vec::new();
        for part in &msg.content {
            match part {
                ContentPart::Thinking { .. } | ContentPart::RedactedThinking { .. } => {}
                ContentPart::Text { text } => parts_text.push(text.clone()),
                ContentPart::Image { mime_type, .. } => {
                    parts_text.push(format!("[image {mime_type}: bytes omitted; retain described findings]"));
                }
                ContentPart::ToolCall { id, name, arguments, .. } => {
                    if let Some(path) = write_paths.get(id) {
                        if latest_write.get(path) != Some(id) {
                            parts_text.push(format!(
                                "[toolCall {name} path={path}: Superseded by a later write/edit of this file]"
                            ));
                            continue;
                        }
                    }
                    parts_text.push(format!("[toolCall {name} args={arguments}]"));
                }
            }
        }
        lines.push(format!("{}: {}", msg.role, parts_text.join("\n")));
    }
    lines.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn text_msg(role: &str, text: &str) -> AgentMessage {
        AgentMessage {
            role: role.to_string(),
            content: vec![ContentPart::Text {
                text: text.to_string(),
            }],
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: None,
            usage: None,
        }
    }

    #[test]
    fn deduplicate_loaded_context_replaces_identical_second_block() {
        let block = "<aetheio_loaded_context>\nfile content\n</aetheio_loaded_context>";
        let msgs = vec![
            text_msg("user", &format!("{block}\nquestion 1")),
            text_msg("user", &format!("{block}\nquestion 2")),
        ];

        let deduped = deduplicate_loaded_context(&msgs);
        let ContentPart::Text { text: first } = &deduped[0].content[0] else {
            panic!("expected text");
        };
        let ContentPart::Text { text: second } = &deduped[1].content[0] else {
            panic!("expected text");
        };
        assert!(first.contains("<aetheio_loaded_context>"));
        assert!(second.contains("[Loaded context unchanged; use the earlier copy.]"));
    }

    #[test]
    fn deduplicate_loaded_context_replaces_identical_project_context() {
        let block = "<project_context>\nproject info\n</project_context>";
        let msgs = vec![
            text_msg("user", &format!("{block}\nfirst")),
            text_msg("user", &format!("{block}\nsecond")),
        ];

        let deduped = deduplicate_loaded_context(&msgs);
        let ContentPart::Text { text: second } = &deduped[1].content[0] else {
            panic!("expected text");
        };
        assert!(second.contains("[Project context unchanged; use the earlier copy.]"));
    }

    #[test]
    fn prepare_compaction_transcript_supersedes_older_reads_and_writes() {
        let msgs = vec![
            AgentMessage {
                role: "assistant".to_string(),
                content: vec![
                    ContentPart::Thinking {
                        thinking: "internal".to_string(),
                        signature: None,
                    },
                    ContentPart::ToolCall {
                        id: "r1".to_string(),
                        name: "read_file".to_string(),
                        arguments: json!({ "path": "a.rs" }),
                        raw_arguments: None,
                    },
                    ContentPart::ToolCall {
                        id: "w1".to_string(),
                        name: "write_file".to_string(),
                        arguments: json!({ "path": "b.rs", "content": "v1" }),
                        raw_arguments: None,
                    },
                ],
                tool_call_id: None,
                tool_name: None,
                is_error: false,
                stop_reason: None,
                usage: None,
            },
            AgentMessage {
                role: "toolResult".to_string(),
                content: vec![ContentPart::Text {
                    text: "old contents".to_string(),
                }],
                tool_call_id: Some("r1".to_string()),
                tool_name: Some("read_file".to_string()),
                is_error: false,
                stop_reason: None,
                usage: None,
            },
            AgentMessage {
                role: "assistant".to_string(),
                content: vec![
                    ContentPart::ToolCall {
                        id: "r2".to_string(),
                        name: "read_file".to_string(),
                        arguments: json!({ "path": "a.rs" }),
                        raw_arguments: None,
                    },
                    ContentPart::ToolCall {
                        id: "w2".to_string(),
                        name: "edit_file".to_string(),
                        arguments: json!({ "path": "b.rs", "old_text": "v1", "new_text": "v2" }),
                        raw_arguments: None,
                    },
                ],
                tool_call_id: None,
                tool_name: None,
                is_error: false,
                stop_reason: None,
                usage: None,
            },
            AgentMessage {
                role: "toolResult".to_string(),
                content: vec![ContentPart::Text {
                    text: "fresh contents".to_string(),
                }],
                tool_call_id: Some("r2".to_string()),
                tool_name: Some("read_file".to_string()),
                is_error: false,
                stop_reason: None,
                usage: None,
            },
        ];

        let transcript = prepare_compaction_transcript(&msgs);
        assert!(!transcript.contains("internal"));
        assert!(!transcript.contains("old contents"));
        assert!(transcript.contains("Earlier identical file read superseded"));
        assert!(transcript.contains("fresh contents"));
        assert!(transcript.contains("[toolCall write_file path=b.rs: Superseded by a later write/edit of this file]"));
        assert!(transcript.contains("[toolCall edit_file args="));
    }
}
