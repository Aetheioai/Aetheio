use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ByokSchema {
    #[default]
    Openai,
    Anthropic,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningLevel {
    #[default]
    Auto,
    Off,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    #[default]
    RequestReview,
    Auto,
    Turbo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionDecision {
    AllowOnce,
    AllowSession,
    Deny,
}

/// BYOK provider route. Kept in-memory only for the duration of a turn; never persisted.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ByokRoute {
    pub provider: String,
    #[serde(default)]
    pub api_key: String,
    pub model: String,
    #[serde(default)]
    pub open_router_tag: Option<String>,
    #[serde(default)]
    pub chat_endpoint: Option<String>,
    #[serde(default)]
    pub schema: Option<ByokSchema>,
    #[serde(default)]
    pub custom_headers: Option<HashMap<String, String>>,
    #[serde(default)]
    pub supports_reasoning: Option<bool>,
    #[serde(default)]
    pub supports_images: Option<bool>,
    #[serde(default)]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub fallback_routes: Vec<ByokRoute>,
}

impl fmt::Debug for ByokRoute {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ByokRoute")
            .field("provider", &self.provider)
            .field("api_key", &if self.api_key.is_empty() { "<empty>" } else { "[REDACTED]" })
            .field("model", &self.model)
            .field("open_router_tag", &self.open_router_tag)
            .field("chat_endpoint", &self.chat_endpoint)
            .field("schema", &self.schema)
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentFile {
    pub name: String,
    #[serde(default)]
    pub r#type: String,
    #[serde(default)]
    pub text_content: Option<String>,
    #[serde(default)]
    pub base64: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageInput {
    pub id: String,
    pub sender: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub is_loading: bool,
    #[serde(default)]
    pub is_error: bool,
    #[serde(default)]
    pub file: Option<AttachmentFile>,
    #[serde(default)]
    pub additional_files: Option<Vec<AttachmentFile>>,
    #[serde(default)]
    pub prompt_suffix: Option<String>,
    #[serde(default)]
    pub enabled_tools: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarriedFileRange {
    pub start: usize,
    pub end: usize,
    pub total: usize,
    pub complete: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarriedContextManifest {
    #[serde(default)]
    pub files: HashMap<String, CarriedFileRange>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoInstructionItem {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeEnvInfo {
    #[serde(default)]
    pub os: Option<String>,
    #[serde(default)]
    pub shell: Option<String>,
    #[serde(default)]
    pub workspace_root: Option<String>,
    #[serde(default)]
    pub allow_commands: Option<bool>,
    #[serde(default)]
    pub git_branch: Option<String>,
    #[serde(default)]
    pub git_status: Option<String>,
    #[serde(default)]
    pub repo_instructions: Vec<RepoInstructionItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiTurnInput {
    pub session_id: String,
    pub user_message: ChatMessageInput,
    #[serde(default)]
    pub history_messages: Vec<ChatMessageInput>,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub carried_context: Option<CarriedContextManifest>,
    #[serde(default)]
    pub project_context: Option<String>,
    #[serde(default)]
    pub route: Option<ByokRoute>,
    #[serde(default)]
    pub reasoning_level: Option<ReasoningLevel>,
    #[serde(default)]
    pub retry: bool,
    #[serde(default)]
    pub user_name: Option<String>,
    #[serde(default)]
    pub talking_style: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub permission_mode: Option<PermissionMode>,
    #[serde(default)]
    pub native_env: Option<NativeEnvInfo>,
    #[serde(default)]
    pub pinned_skills: Option<Vec<String>>,
    #[serde(default)]
    pub web_search_active: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubAgentKind {
    Explorer,
    General,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubAgentStatus {
    Running,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SubAgentTraceEvent {
    Thought {
        content: String,
    },
    Text {
        content: String,
    },
    Rollback {
        #[serde(rename = "textLength")]
        text_length: usize,
        #[serde(rename = "thoughtLength")]
        thought_length: usize,
    },
    Tool {
        #[serde(rename = "toolId")]
        tool_id: String,
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        args: Option<Value>,
        output: String,
        status: String,
        step: usize,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PiTurnChunk {
    Text {
        content: String,
    },
    Thought {
        content: String,
    },
    Tool {
        id: String,
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        args: Option<Value>,
        output: String,
        status: String,
        step: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        files: Option<Vec<Value>>,
    },
    ToolPending {
        step: usize,
    },
    SubAgent {
        #[serde(rename = "batchId")]
        batch_id: String,
        id: String,
        kind: SubAgentKind,
        label: String,
        task: String,
        status: SubAgentStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        activity: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        report: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        steps: usize,
        #[serde(rename = "toolCalls")]
        tool_calls: usize,
        #[serde(rename = "batchTotal")]
        batch_total: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(rename = "openRouterTag", skip_serializing_if = "Option::is_none")]
        open_router_tag: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reasoning: Option<ReasoningLevel>,
    },
    SubAgentEvent {
        #[serde(rename = "batchId")]
        batch_id: String,
        id: String,
        event: SubAgentTraceEvent,
    },
    PassEnd {
        #[serde(rename = "hasToolCalls")]
        has_tool_calls: bool,
    },
    Usage {
        #[serde(rename = "promptTokens")]
        prompt_tokens: u64,
        #[serde(rename = "contextTokens")]
        context_tokens: u64,
        #[serde(rename = "completionTokens")]
        completion_tokens: u64,
        #[serde(rename = "cachedTokens")]
        cached_tokens: u64,
        #[serde(rename = "exactCost", skip_serializing_if = "Option::is_none")]
        exact_cost: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cached: Option<bool>,
    },
    Sources {
        content: String,
    },
    Notice {
        content: String,
    },
    Rollback {
        #[serde(rename = "textLength")]
        text_length: usize,
        #[serde(rename = "thoughtLength")]
        thought_length: usize,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnChunkEvent {
    pub turn_id: String,
    pub session_id: String,
    pub chunk: PiTurnChunk,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnDoneEvent {
    pub turn_id: String,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequestEvent {
    pub request_id: String,
    pub session_id: String,
    pub tool_name: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub scope_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextUsageEvent {
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub mode: String,
    pub window_tokens: u64,
    pub compacting: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compacted_at: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total_tokens: u64,
    pub cost_total: f64,
}

impl TokenUsage {
    pub fn add(&mut self, other: &TokenUsage) {
        self.input += other.input;
        self.output += other.output;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.total_tokens += other.total_tokens;
        self.cost_total += other.cost_total;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentPart {
    Text {
        text: String,
    },
    Image {
        data: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
    Thinking {
        thinking: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signature: Option<String>,
    },
    RedactedThinking {
        data: String,
    },
    ToolCall {
        id: String,
        name: String,
        arguments: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        raw_arguments: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMessage {
    pub role: String, // "user" | "assistant" | "toolResult"
    pub content: Vec<ContentPart>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default)]
    pub is_error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<TokenUsage>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolExecutionResult {
    pub text: String,
    #[serde(default)]
    pub images: Vec<(String, String)>, // (base64, mimeType)
    pub is_error: bool,
    pub ui_summary: Option<String>,
    pub sources: Vec<(String, String)>, // (title, url)
    pub attachments: Vec<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn byok_route_debug_redacts_api_key() {
        let route = ByokRoute {
            provider: "openai".to_string(),
            api_key: "sk-proj-supersecret12345".to_string(),
            model: "test-model".to_string(),
            open_router_tag: None,
            chat_endpoint: None,
            schema: Some(ByokSchema::Openai),
            custom_headers: None,
            supports_reasoning: None,
            supports_images: None,
            context_window: None,
            fallback_routes: vec![],
        };
        let formatted = format!("{:?}", route);
        assert!(!formatted.contains("sk-proj-supersecret12345"));
        assert!(formatted.contains("[REDACTED]"));
    }
}
