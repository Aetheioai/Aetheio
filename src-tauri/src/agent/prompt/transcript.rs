use regex::Regex;
use std::collections::HashMap;
use std::sync::OnceLock;

use super::super::guard::tool_call_fingerprint;
use super::super::types::{AgentMessage, ContentPart};

fn loaded_context_regexes() -> &'static [(&'static str, &'static str, Regex)] {
    static RES: OnceLock<Vec<(&'static str, &'static str, Regex)>> = OnceLock::new();
    RES.get_or_init(|| {
        vec![
            (
                "aetheio_loaded_context",
                "[Loaded context unchanged; use the earlier copy.]",
                Regex::new(r"(?s)<aetheio_loaded_context>\r?\n.*?\r?\n</aetheio_loaded_context>")
                    .expect("valid aetheio_loaded_context regex"),
            ),
            (
                "project_context",
                "[Project context unchanged; use the earlier copy.]",
                Regex::new(r"(?s)<project_context>\r?\n.*?\r?\n</project_context>")
                    .expect("valid project_context regex"),
            ),
        ]
    })
}

pub fn deduplicate_loaded_context(messages: &[AgentMessage]) -> Vec<AgentMessage> {
    let regexes = loaded_context_regexes();
    let mut previous: HashMap<&str, String> = HashMap::new();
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
                for (kind, placeholder, re) in regexes {
                    let needle = format!("<{kind}>");
                    if !text.contains(&needle) {
                        continue;
                    }
                    let replaced = re.replace_all(text, |caps: &regex::Captures| {
                        let full = caps.get(0).map(|m| m.as_str()).unwrap_or("");
                        if previous.get(kind).is_some_and(|prev| prev == full) {
                            (*placeholder).to_string()
                        } else {
                            previous.insert(kind, full.to_string());
                            full.to_string()
                        }
                    });
                    if replaced != *text {
                        *text = replaced.into_owned();
                    }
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
    let mut write_paths: HashMap<String, (String, String, usize)> = HashMap::new();
    let mut latest_write: HashMap<String, (String, usize)> = HashMap::new();

    for (msg_idx, msg) in deduped.iter().enumerate() {
        if msg.role == "assistant" {
            for part in &msg.content {
                if let ContentPart::ToolCall { id, name, arguments, .. } = part {
                    if name == "read" || name == "read_file" {
                        reads.insert(id.clone(), tool_call_fingerprint(name, arguments));
                    }
                    if matches!(name.as_str(), "write" | "edit" | "write_file" | "edit_file") {
                        let is_append = arguments
                            .get("append")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        if !is_append {
                            if let Some(p) = arguments.get("path").and_then(|v| v.as_str()) {
                                let trimmed = p.trim();
                                if !trimmed.is_empty() {
                                    let key = trimmed.replace('\\', "/");
                                    write_paths.insert(id.clone(), (trimmed.to_string(), key, msg_idx));
                                }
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
                if let Some((_, key, call_idx)) = write_paths.get(call_id) {
                    latest_write.insert(key.clone(), (call_id.clone(), *call_idx));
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
                    if let Some((path, key, call_idx)) = write_paths.get(id) {
                        if let Some((latest_id, latest_idx)) = latest_write.get(key) {
                            if latest_id != id && *call_idx < *latest_idx {
                                parts_text.push(format!(
                                    "[toolCall {name} path={path}: Superseded by a later write/edit of this file]"
                                ));
                                continue;
                            }
                        }
                    }
                    parts_text.push(format!("[toolCall {name} args={arguments}]"));
                }
            }
        }
        if parts_text.is_empty() {
            continue;
        }
        if msg.role == "toolResult" {
            let name = msg.tool_name.as_deref().unwrap_or("tool");
            let tag = if msg.is_error {
                format!("[toolResult {name} ERROR]")
            } else {
                format!("[toolResult {name}]")
            };
            lines.push(format!("{tag}: {}", parts_text.join("\n")));
        } else {
            lines.push(format!("{}: {}", msg.role, parts_text.join("\n")));
        }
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
                role: "toolResult".to_string(),
                content: vec![ContentPart::Text {
                    text: "wrote b.rs".to_string(),
                }],
                tool_call_id: Some("w1".to_string()),
                tool_name: Some("write_file".to_string()),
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
            AgentMessage {
                role: "toolResult".to_string(),
                content: vec![ContentPart::Text {
                    text: "edited b.rs".to_string(),
                }],
                tool_call_id: Some("w2".to_string()),
                tool_name: Some("edit_file".to_string()),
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

    fn tool_call_part(id: &str, name: &str, arguments: serde_json::Value) -> ContentPart {
        ContentPart::ToolCall {
            id: id.to_string(),
            name: name.to_string(),
            arguments,
            raw_arguments: None,
        }
    }

    fn assistant_msg(content: Vec<ContentPart>) -> AgentMessage {
        AgentMessage {
            role: "assistant".to_string(),
            content,
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: None,
            usage: None,
        }
    }

    fn tool_result_msg(id: &str, name: &str, text: &str, is_error: bool) -> AgentMessage {
        AgentMessage {
            role: "toolResult".to_string(),
            content: vec![ContentPart::Text {
                text: text.to_string(),
            }],
            tool_call_id: Some(id.to_string()),
            tool_name: Some(name.to_string()),
            is_error,
            stop_reason: None,
            usage: None,
        }
    }

    #[test]
    fn failed_or_append_write_does_not_supersede_prior_successful_write() {
        let msgs = vec![
            assistant_msg(vec![tool_call_part(
                "w1",
                "write_file",
                json!({ "path": "dir\\b.rs", "content": "good v1" }),
            )]),
            tool_result_msg("w1", "write_file", "ok", false),
            assistant_msg(vec![
                tool_call_part(
                    "w2",
                    "edit_file",
                    json!({ "path": "dir/b.rs", "old_text": "nope", "new_text": "v2" }),
                ),
                tool_call_part(
                    "w3",
                    "write_file",
                    json!({ "path": "dir/b.rs", "content": "part2", "append": true }),
                ),
            ]),
            tool_result_msg("w2", "edit_file", "match not found", true),
            tool_result_msg("w3", "write_file", "appended", false),
            assistant_msg(vec![ContentPart::Thinking {
                thinking: "only thinking".to_string(),
                signature: None,
            }]),
        ];

        let transcript = prepare_compaction_transcript(&msgs);
        assert!(transcript.contains("good v1"));
        assert!(transcript.contains("part2"));
        assert!(transcript.contains("match not found"));
        assert!(transcript.contains("[toolResult edit_file ERROR]"));
        assert!(!transcript.contains("Superseded"));
        assert!(!transcript.contains("assistant: \n"));
        assert!(!transcript.ends_with("assistant: "));
    }

    #[test]
    fn deduplicate_loaded_context_does_not_cross_match_closing_tags() {
        let block = "<aetheio_loaded_context>\nliteral </project_context>\nrest of file\n</aetheio_loaded_context>";
        let msgs = vec![
            text_msg("user", &format!("{block}\nfirst")),
            text_msg("user", &format!("{block}\nsecond")),
        ];
        let deduped = deduplicate_loaded_context(&msgs);
        let ContentPart::Text { text: second } = &deduped[1].content[0] else {
            panic!("expected text");
        };
        assert_eq!(second, "[Loaded context unchanged; use the earlier copy.]\nsecond");
    }
}
