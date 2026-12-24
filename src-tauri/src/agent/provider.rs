use futures_util::StreamExt;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE};
use serde_json::{json, Map, Value};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use super::types::{
    AgentMessage, ByokRoute, ByokSchema, ContentPart, ReasoningLevel, TokenUsage, ToolDefinition,
};

pub const STREAM_IDLE_TIMEOUT_MS: u64 = 300_000;
const DEFAULT_OUTPUT_RESERVE: usize = 32_768;
const DEFAULT_CONTEXT_WINDOW: u64 = 128_000;
const MAX_PROMPT_CACHE_KEY_LEN: usize = 64;

#[derive(Debug, Clone)]
pub enum ProviderStreamEvent {
    TextDelta(String),
    ThoughtDelta(String),
    ToolCallStart,
    Rollback,
}

#[derive(Debug, Clone)]
pub struct ProviderError {
    pub message: String,
    pub status: Option<u16>,
    pub retry_after_ms: Option<u64>,
    pub retryable: bool,
}

impl std::fmt::Display for ProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

pub fn default_chat_endpoint(provider: &str) -> &'static str {
    match provider {
        "openrouter" => "https://openrouter.ai/api/v1/chat/completions",
        "openai" => "https://api.openai.com/v1/chat/completions",
        "anthropic" => "https://api.anthropic.com/v1/messages",
        "deepseek" => "https://api.deepseek.com/v1/chat/completions",
        "gemini" => "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        _ => "",
    }
}

pub fn schema_for_route(route: &ByokRoute) -> ByokSchema {
    if let Some(s) = route.schema {
        return s;
    }
    if route.provider == "anthropic" {
        ByokSchema::Anthropic
    } else {
        ByokSchema::Openai
    }
}

pub fn resolve_chat_endpoint(route: &ByokRoute) -> Result<String, ProviderError> {
    let ep = route
        .chat_endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| default_chat_endpoint(&route.provider));
    if ep.is_empty() {
        return Err(ProviderError {
            message: format!("No chat endpoint configured for provider '{}'.", route.provider),
            status: None,
            retry_after_ms: None,
            retryable: false,
        });
    }
    Ok(ep.to_string())
}

pub fn is_anthropic_model_id(model: &str) -> bool {
    let id = model.to_lowercase();
    id.contains("anthropic/") || id.contains("claude")
}

fn is_openai_model_id(model: &str) -> bool {
    let id = model.to_lowercase();
    id.contains("openai/")
        || id.starts_with("gpt-")
        || id.starts_with("o1")
        || id.starts_with("o3")
        || id.starts_with("o4")
}

fn is_gemini_model_id(model: &str) -> bool {
    let id = model.to_lowercase();
    id.contains("google/") || id.contains("gemini")
}

pub fn clamp_anthropic_output_tokens(model: &str, requested: usize) -> usize {
    let lower = model.to_lowercase();
    if lower.contains("claude-3-5") || lower.contains("claude-3.5") {
        requested.min(8_192)
    } else if lower.contains("claude-3-") {
        requested.min(4_096)
    } else {
        requested
    }
}

pub fn max_output_tokens(route: &ByokRoute) -> usize {
    let window = route.context_window.unwrap_or(DEFAULT_CONTEXT_WINDOW) as usize;
    let window_bound = (window / 2).clamp(1_024, DEFAULT_OUTPUT_RESERVE);
    let input_guarded = if window > 1_024 {
        window_bound.min(window.saturating_sub(1_024))
    } else {
        window_bound
    };
    if schema_for_route(route) == ByokSchema::Anthropic {
        clamp_anthropic_output_tokens(&route.model, input_guarded)
    } else {
        input_guarded
    }
}

pub fn prompt_cache_key(session_id: &str) -> Option<String> {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return None;
    }
    let full = format!("aetheio:{trimmed}");
    Some(full.chars().take(MAX_PROMPT_CACHE_KEY_LEN).collect())
}

pub fn route_supports_prompt_cache_key(route: &ByokRoute, endpoint: &str) -> bool {
    let ep = endpoint.to_lowercase();
    if route.provider == "openai" || ep.contains("api.openai.com") {
        return true;
    }
    if route.provider == "openrouter" || ep.contains("openrouter.ai") {
        return is_openai_model_id(&route.model);
    }
    false
}

pub fn route_uses_anthropic_cache_control(route: &ByokRoute, endpoint: &str) -> bool {
    if schema_for_route(route) == ByokSchema::Anthropic {
        return true;
    }
    let via_openrouter =
        route.provider == "openrouter" || endpoint.to_lowercase().contains("openrouter.ai");
    via_openrouter && (is_anthropic_model_id(&route.model) || is_gemini_model_id(&route.model))
}

fn default_openrouter_routing(model: &str) -> Option<Value> {
    let lower = model.to_lowercase();
    if (lower.contains("meta/") || lower.contains("muse")) && !lower.contains("meta-llama") {
        return Some(json!({ "order": ["Meta"], "allow_fallbacks": true }));
    }
    if lower.contains("glm") || lower.contains("z-ai") {
        return Some(json!({ "order": ["baseten/fp8", "novita/fp8", "z-ai/fp8"], "allow_fallbacks": true }));
    }
    None
}

fn count_cache_control_in_content(content: &Value) -> usize {
    let Some(arr) = content.as_array() else {
        return 0;
    };
    arr.iter()
        .filter(|part| part.get("cache_control").is_some_and(|v| !v.is_null()))
        .count()
}

fn attach_cache_control_to_message(
    msg: &mut Value,
    cache_control: &Value,
    schema: ByokSchema,
) -> bool {
    let Some(obj) = msg.as_object_mut() else {
        return false;
    };
    if obj.get("role").and_then(|v| v.as_str()) == Some("assistant") {
        return false;
    }
    match obj.get_mut("content") {
        Some(Value::String(s)) => {
            if s.is_empty() {
                return false;
            }
            let text = s.clone();
            obj.insert(
                "content".to_string(),
                json!([{ "type": "text", "text": text, "cache_control": cache_control }]),
            );
            true
        }
        Some(Value::Array(arr)) => {
            for part in arr.iter_mut().rev() {
                let Some(part_obj) = part.as_object_mut() else {
                    continue;
                };
                let ptype = part_obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
                let has_non_empty_text = part_obj
                    .get("text")
                    .and_then(|v| v.as_str())
                    .is_some_and(|t| !t.is_empty());
                let matches = if schema == ByokSchema::Anthropic {
                    matches!(
                        ptype,
                        "text" | "image" | "document" | "tool_result" | "tool_addition" | "tool_removal"
                    ) && (ptype != "text" || has_non_empty_text)
                } else {
                    ptype == "text" && has_non_empty_text
                };
                if matches {
                    part_obj.insert("cache_control".to_string(), cache_control.clone());
                    return true;
                }
            }
            false
        }
        _ => false,
    }
}

pub fn ensure_message_cache_breakpoints(payload: &mut Map<String, Value>, schema: ByokSchema) {
    ensure_message_cache_breakpoints_inner(payload, schema, true);
}

fn ensure_message_cache_breakpoints_inner(
    payload: &mut Map<String, Value>,
    schema: ByokSchema,
    anthropic_tool_breakpoints: bool,
) {
    let mut tool_breakpoints = payload
        .get("tools")
        .and_then(|v| v.as_array())
        .map(|tools| {
            tools
                .iter()
                .filter(|t| t.get("cache_control").is_some_and(|v| !v.is_null()))
                .count()
        })
        .unwrap_or(0);

    let mut system_breakpoints = 0usize;
    let mut template_cc: Option<Value> = None;
    if schema == ByokSchema::Anthropic {
        if let Some(sys) = payload.get("system").and_then(|v| v.as_array()) {
            for block in sys {
                if let Some(cc) = block.get("cache_control").filter(|v| !v.is_null()) {
                    system_breakpoints += 1;
                    if template_cc.is_none() {
                        template_cc = Some(cc.clone());
                    }
                }
            }
        }
    } else if let Some(msgs) = payload.get("messages").and_then(|v| v.as_array()) {
        for m in msgs {
            let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
            if role == "system" || role == "developer" {
                if let Some(parts) = m.get("content").and_then(|v| v.as_array()) {
                    for part in parts {
                        if let Some(cc) = part.get("cache_control").filter(|v| !v.is_null()) {
                            system_breakpoints += 1;
                            if template_cc.is_none() {
                                template_cc = Some(cc.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    if schema == ByokSchema::Openai {
        let default_cc = template_cc
            .clone()
            .unwrap_or_else(|| json!({ "type": "ephemeral" }));
        if system_breakpoints == 0 {
            if let Some(msgs) = payload.get_mut("messages").and_then(|v| v.as_array_mut()) {
                if let Some(sys_msg) = msgs.iter_mut().find(|m| {
                    matches!(
                        m.get("role").and_then(|v| v.as_str()),
                        Some("system" | "developer")
                    )
                }) {
                    if attach_cache_control_to_message(sys_msg, &default_cc, schema) {
                        system_breakpoints += 1;
                    }
                }
            }
        }
        if tool_breakpoints == 0 && anthropic_tool_breakpoints {
            if let Some(last_tool) = payload
                .get_mut("tools")
                .and_then(|v| v.as_array_mut())
                .and_then(|arr| arr.last_mut())
                .and_then(|t| t.as_object_mut())
            {
                last_tool.insert("cache_control".to_string(), default_cc);
                tool_breakpoints += 1;
            }
        }
    }

    let max_msg_breakpoints = 4usize.saturating_sub(system_breakpoints + tool_breakpoints);
    let Some(messages) = payload.get_mut("messages").and_then(|v| v.as_array_mut()) else {
        return;
    };

    let mut existing_msg_breakpoints = 0usize;
    for m in messages.iter_mut() {
        let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
        if role == "system" || role == "developer" {
            continue;
        }
        if role == "assistant" {
            if let Some(arr) = m.get_mut("content").and_then(|v| v.as_array_mut()) {
                for b in arr.iter_mut() {
                    if let Some(b_obj) = b.as_object_mut() {
                        if let Some(removed) = b_obj.remove("cache_control") {
                            if template_cc.is_none() && !removed.is_null() {
                                template_cc = Some(removed);
                            }
                        }
                    }
                }
            }
            continue;
        }
        if let Some(content) = m.get("content") {
            let count = count_cache_control_in_content(content);
            if count > 0 {
                existing_msg_breakpoints += count;
                if template_cc.is_none() {
                    if let Some(arr) = content.as_array() {
                        for p in arr {
                            if let Some(cc) = p.get("cache_control").filter(|v| !v.is_null()) {
                                template_cc = Some(cc.clone());
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    if existing_msg_breakpoints < max_msg_breakpoints {
        let cache_control = template_cc.unwrap_or_else(|| json!({ "type": "ephemeral" }));
        for m in messages.iter_mut().rev() {
            if existing_msg_breakpoints >= max_msg_breakpoints {
                break;
            }
            let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if role == "system" || role == "developer" || role == "assistant" {
                continue;
            }
            if m.get("content")
                .is_some_and(|c| count_cache_control_in_content(c) > 0)
            {
                continue;
            }
            let eligible = if schema == ByokSchema::Anthropic || !anthropic_tool_breakpoints {
                role == "user"
            } else {
                role == "user" || role == "tool"
            };
            if eligible && attach_cache_control_to_message(m, &cache_control, schema) {
                existing_msg_breakpoints += 1;
            }
        }
    }
}

fn apply_reasoning_off(payload: &mut Map<String, Value>, route: &ByokRoute, endpoint: &str) {
    let ep_lower = endpoint.to_lowercase();
    let schema = schema_for_route(route);
    if schema == ByokSchema::Anthropic {
        payload.insert("thinking".to_string(), json!({ "type": "disabled" }));
    } else if route.provider == "openrouter" || ep_lower.contains("openrouter.ai") {
        payload.insert("reasoning".to_string(), json!({ "enabled": false }));
    } else if route.provider == "deepseek" || ep_lower.contains("deepseek.com") {
        payload.insert("thinking".to_string(), json!({ "type": "disabled" }));
    } else {
        payload.insert(
            "reasoning_effort".to_string(),
            Value::String("none".to_string()),
        );
    }
}

pub fn sanitize_payload(
    payload: &mut Map<String, Value>,
    route: &ByokRoute,
    endpoint: &str,
    session_id: Option<&str>,
    enable_cache: bool,
) {
    let ep_lower = endpoint.to_lowercase();
    let is_direct_openai = route.provider == "openai" || ep_lower.contains("api.openai.com");
    let is_openrouter = route.provider == "openrouter" || ep_lower.contains("openrouter.ai");

    if !is_direct_openai {
        payload.remove("prompt_cache_retention");
        payload.remove("store");
    }

    if is_openrouter && !payload.contains_key("provider") {
        if let Some(ref tag) = route.open_router_tag {
            let trimmed = tag.trim();
            if !trimmed.is_empty() {
                payload.insert(
                    "provider".to_string(),
                    json!({ "order": [trimmed], "allow_fallbacks": false }),
                );
            }
        } else if let Some(routing) = default_openrouter_routing(&route.model) {
            payload.insert("provider".to_string(), routing);
        }
    }

    if enable_cache {
        if let Some(sid) = session_id {
            if route_supports_prompt_cache_key(route, endpoint) {
                if let Some(key) = prompt_cache_key(sid) {
                    payload.insert("prompt_cache_key".to_string(), Value::String(key));
                }
            } else {
                payload.remove("prompt_cache_key");
            }
            if is_openrouter {
                payload.insert("session_id".to_string(), Value::String(sid.to_string()));
            }
        }
        let schema = schema_for_route(route);
        if route_uses_anthropic_cache_control(route, endpoint) {
            let anthropic_model =
                schema == ByokSchema::Anthropic || is_anthropic_model_id(&route.model);
            ensure_message_cache_breakpoints_inner(payload, schema, anthropic_model);
        }
    } else {
        payload.remove("prompt_cache_key");
    }
}

fn build_headers(route: &ByokRoute, endpoint: &str, session_id: Option<&str>, enable_cache: bool) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

    let key = if route.api_key.trim().is_empty() {
        "not-needed"
    } else {
        route.api_key.trim()
    };

    let schema = schema_for_route(route);
    if schema == ByokSchema::Anthropic {
        if let Ok(v) = HeaderValue::from_str(key) {
            headers.insert(HeaderName::from_static("x-api-key"), v);
        }
        headers.insert(
            HeaderName::from_static("anthropic-version"),
            HeaderValue::from_static("2023-06-01"),
        );
    } else if let Ok(v) = HeaderValue::from_str(&format!("Bearer {key}")) {
        headers.insert(reqwest::header::AUTHORIZATION, v);
    }

    if route.provider == "openrouter" || endpoint.to_lowercase().contains("openrouter.ai") {
        headers.insert(
            HeaderName::from_static("http-referer"),
            HeaderValue::from_static("https://aetheio.com"),
        );
        headers.insert(
            HeaderName::from_static("x-title"),
            HeaderValue::from_static("Aetheio AI"),
        );
    }

    if enable_cache && endpoint.to_lowercase().contains("api.x.ai") {
        if let Some(sid) = session_id {
            if let Ok(v) = HeaderValue::from_str(sid) {
                headers.insert(HeaderName::from_static("x-grok-conv-id"), v);
            }
        }
    }

    if let Some(ref custom) = route.custom_headers {
        for (k, v) in custom {
            if let (Ok(hn), Ok(hv)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(v),
            ) {
                headers.insert(hn, hv);
            }
        }
    }

    headers
}

fn build_openai_payload(
    route: &ByokRoute,
    system_prompt: &str,
    messages: &[AgentMessage],
    tools: &[ToolDefinition],
    reasoning: ReasoningLevel,
    max_tokens: usize,
    include_stream_options: bool,
) -> Map<String, Value> {
    let mut api_messages: Vec<Value> = Vec::new();
    if !system_prompt.trim().is_empty() {
        api_messages.push(json!({
            "role": "system",
            "content": system_prompt,
        }));
    }

    let mut pending_tool_images: Vec<Value> = Vec::new();
    let flush_tool_images = |api_messages: &mut Vec<Value>, pending: &mut Vec<Value>| {
        if !pending.is_empty() {
            let mut content = vec![json!({ "type": "text", "text": "Images returned by tool:" })];
            content.append(pending);
            api_messages.push(json!({ "role": "user", "content": content }));
        }
    };

    for msg in messages {
        if msg.role.as_str() != "toolResult" {
            flush_tool_images(&mut api_messages, &mut pending_tool_images);
        }
        match msg.role.as_str() {
            "user" => {
                let mut parts: Vec<Value> = Vec::new();
                for part in &msg.content {
                    match part {
                        ContentPart::Text { text } if !text.is_empty() => {
                            parts.push(json!({ "type": "text", "text": text }));
                        }
                        ContentPart::Image { data, mime_type }
                            if route.supports_images.unwrap_or(true) =>
                        {
                            parts.push(json!({
                                "type": "image_url",
                                "image_url": { "url": format!("data:{mime_type};base64,{data}") }
                            }));
                        }
                        _ => {}
                    }
                }
                if parts.len() == 1 && parts[0].get("type").and_then(|v| v.as_str()) == Some("text") {
                    api_messages.push(json!({
                        "role": "user",
                        "content": parts[0]["text"],
                    }));
                } else if !parts.is_empty() {
                    api_messages.push(json!({
                        "role": "user",
                        "content": parts,
                    }));
                }
            }
            "assistant" => {
                let mut text_buf = String::new();
                let mut tool_calls: Vec<Value> = Vec::new();
                for part in &msg.content {
                    match part {
                        ContentPart::Text { text } => text_buf.push_str(text),
                        ContentPart::ToolCall { id, name, arguments, raw_arguments } => {
                            let args_str = raw_arguments
                                .clone()
                                .unwrap_or_else(|| serde_json::to_string(arguments).unwrap_or_else(|_| "{}".to_string()));
                            tool_calls.push(json!({
                                "id": id,
                                "type": "function",
                                "function": {
                                    "name": name,
                                    "arguments": args_str,
                                }
                            }));
                        }
                        _ => {}
                    }
                }
                let mut obj = Map::new();
                obj.insert("role".to_string(), Value::String("assistant".to_string()));
                if !text_buf.is_empty() {
                    obj.insert("content".to_string(), Value::String(text_buf));
                } else {
                    obj.insert("content".to_string(), Value::Null);
                }
                if !tool_calls.is_empty() {
                    obj.insert("tool_calls".to_string(), Value::Array(tool_calls));
                }
                api_messages.push(Value::Object(obj));
            }
            "toolResult" => {
                let mut text_parts = Vec::new();
                for part in &msg.content {
                    match part {
                        ContentPart::Text { text } => text_parts.push(text.as_str()),
                        ContentPart::Image { data, mime_type }
                            if route.supports_images.unwrap_or(true) =>
                        {
                            pending_tool_images.push(json!({
                                "type": "image_url",
                                "image_url": { "url": format!("data:{mime_type};base64,{data}") }
                            }));
                        }
                        _ => {}
                    }
                }
                let content = if text_parts.is_empty() && !pending_tool_images.is_empty() {
                    "[Image attached]".to_string()
                } else {
                    text_parts.join("\n")
                };
                api_messages.push(json!({
                    "role": "tool",
                    "tool_call_id": msg.tool_call_id.as_deref().unwrap_or(""),
                    "content": content,
                }));
            }
            _ => {}
        }
    }
    flush_tool_images(&mut api_messages, &mut pending_tool_images);

    let mut payload = Map::new();
    payload.insert("model".to_string(), Value::String(route.model.trim().to_string()));
    payload.insert("messages".to_string(), Value::Array(api_messages));
    payload.insert("stream".to_string(), Value::Bool(true));
    if include_stream_options {
        payload.insert("stream_options".to_string(), json!({ "include_usage": true }));
    }
    payload.insert("max_tokens".to_string(), json!(max_tokens));

    if !tools.is_empty() {
        let tool_defs: Vec<Value> = tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.parameters,
                    }
                })
            })
            .collect();
        payload.insert("tools".to_string(), Value::Array(tool_defs));
    }

    if route.supports_reasoning.unwrap_or(false)
        && !matches!(reasoning, ReasoningLevel::Auto | ReasoningLevel::Off)
    {
        let effort = match reasoning {
            ReasoningLevel::Minimal | ReasoningLevel::Low => "low",
            ReasoningLevel::Medium => "medium",
            ReasoningLevel::High | ReasoningLevel::Xhigh => "high",
            _ => "medium",
        };
        payload.insert("reasoning_effort".to_string(), Value::String(effort.to_string()));
    }

    payload
}

fn build_anthropic_payload(
    route: &ByokRoute,
    system_prompt: &str,
    messages: &[AgentMessage],
    tools: &[ToolDefinition],
    reasoning: ReasoningLevel,
    max_tokens: usize,
) -> Map<String, Value> {
    let mut api_messages: Vec<Value> = Vec::new();

    for msg in messages {
        match msg.role.as_str() {
            "user" => {
                let mut blocks = Vec::new();
                for part in &msg.content {
                    match part {
                        ContentPart::Text { text } if !text.is_empty() => {
                            blocks.push(json!({ "type": "text", "text": text }));
                        }
                        ContentPart::Image { data, mime_type }
                            if route.supports_images.unwrap_or(true) =>
                        {
                            blocks.push(json!({
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": mime_type,
                                    "data": data,
                                }
                            }));
                        }
                        _ => {}
                    }
                }
                if !blocks.is_empty() {
                    api_messages.push(json!({ "role": "user", "content": blocks }));
                }
            }
            "assistant" => {
                let mut blocks = Vec::new();
                for part in &msg.content {
                    match part {
                        ContentPart::Thinking {
                            thinking,
                            signature: Some(sig),
                        } if !sig.is_empty() => {
                            blocks.push(json!({
                                "type": "thinking",
                                "thinking": thinking,
                                "signature": sig,
                            }));
                        }
                        ContentPart::RedactedThinking { data } if !data.is_empty() => {
                            blocks.push(json!({
                                "type": "redacted_thinking",
                                "data": data,
                            }));
                        }
                        ContentPart::Text { text } if !text.is_empty() => {
                            blocks.push(json!({ "type": "text", "text": text }));
                        }
                        ContentPart::ToolCall { id, name, arguments, .. } => {
                            blocks.push(json!({
                                "type": "tool_use",
                                "id": id,
                                "name": name,
                                "input": arguments,
                            }));
                        }
                        _ => {}
                    }
                }
                if !blocks.is_empty() {
                    api_messages.push(json!({ "role": "assistant", "content": blocks }));
                }
            }
            "toolResult" => {
                let mut text_parts = Vec::new();
                let mut content_blocks: Vec<Value> = Vec::new();
                let mut has_images = false;
                for part in &msg.content {
                    match part {
                        ContentPart::Text { text } => {
                            if !text.is_empty() {
                                text_parts.push(text.as_str());
                                content_blocks.push(json!({ "type": "text", "text": text }));
                            }
                        }
                        ContentPart::Image { data, mime_type }
                            if route.supports_images.unwrap_or(true) =>
                        {
                            has_images = true;
                            content_blocks.push(json!({
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": mime_type,
                                    "data": data,
                                }
                            }));
                        }
                        _ => {}
                    }
                }
                let result_content = if has_images {
                    Value::Array(content_blocks)
                } else {
                    Value::String(text_parts.join("\n"))
                };
                let result_block = json!({
                    "type": "tool_result",
                    "tool_use_id": msg.tool_call_id.as_deref().unwrap_or(""),
                    "content": result_content,
                    "is_error": msg.is_error,
                });
                // Merge consecutive toolResult messages into one Anthropic user turn,
                // but only if the preceding user message already holds tool_result blocks.
                let merged = if let Some(last) = api_messages.last_mut() {
                    if last.get("role").and_then(|v| v.as_str()) == Some("user") {
                        if let Some(arr) = last.get_mut("content").and_then(|v| v.as_array_mut()) {
                            let is_tool_result_turn = arr.iter().any(|b| {
                                b.get("type").and_then(|v| v.as_str()) == Some("tool_result")
                            });
                            if is_tool_result_turn {
                                arr.push(result_block.clone());
                                true
                            } else {
                                false
                            }
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                } else {
                    false
                };
                if !merged {
                    api_messages.push(json!({ "role": "user", "content": [result_block] }));
                }
            }
            _ => {}
        }
    }

    let mut payload = Map::new();
    payload.insert("model".to_string(), Value::String(route.model.trim().to_string()));
    payload.insert("max_tokens".to_string(), json!(max_tokens));
    payload.insert("stream".to_string(), Value::Bool(true));
    if !system_prompt.trim().is_empty() {
        payload.insert(
            "system".to_string(),
            json!([{ "type": "text", "text": system_prompt, "cache_control": { "type": "ephemeral" } }]),
        );
    }
    payload.insert("messages".to_string(), Value::Array(api_messages));

    if !tools.is_empty() {
        let mut tool_defs: Vec<Value> = tools
            .iter()
            .map(|t| {
                json!({
                    "name": t.name,
                    "description": t.description,
                    "input_schema": t.parameters,
                })
            })
            .collect();
        if let Some(last_obj) = tool_defs.last_mut().and_then(|v| v.as_object_mut()) {
            last_obj.insert("cache_control".to_string(), json!({ "type": "ephemeral" }));
        }
        payload.insert("tools".to_string(), Value::Array(tool_defs));
    }

    if route.supports_reasoning.unwrap_or(false)
        && !matches!(reasoning, ReasoningLevel::Auto | ReasoningLevel::Off)
    {
        let budget = match reasoning {
            ReasoningLevel::Minimal => 1_024,
            ReasoningLevel::Low => 2_048,
            ReasoningLevel::Medium => 8_192,
            ReasoningLevel::High => 16_384,
            ReasoningLevel::Xhigh => 32_768,
            _ => 8_192,
        };
        if max_tokens > 2_048 {
            let clamped = budget.min(max_tokens.saturating_sub(1_024));
            payload.insert(
                "thinking".to_string(),
                json!({ "type": "enabled", "budget_tokens": clamped }),
            );
        }
    }

    payload
}

const MAX_TOOL_CALL_INDEX: usize = 256;

struct OpenAiToolCallAcc {
    id: String,
    name: String,
    arguments_raw: String,
    started: bool,
}

#[derive(Default)]
pub struct OpenAiSseParser {
    text: String,
    thought: String,
    tool_calls: Vec<OpenAiToolCallAcc>,
    stop_reason: Option<String>,
    usage: TokenUsage,
    emitted: bool,
}

impl OpenAiSseParser {
    pub fn feed_data_line(
        &mut self,
        data: &str,
        tx: Option<&mpsc::UnboundedSender<ProviderStreamEvent>>,
    ) -> Result<bool, ProviderError> {
        let trimmed = data.trim();
        if trimmed == "[DONE]" {
            return Ok(true);
        }
        if trimmed.is_empty() {
            return Ok(false);
        }
        let val: Value = serde_json::from_str(trimmed).map_err(|e| ProviderError {
            message: format!("Invalid SSE JSON from provider: {e}"),
            status: None,
            retry_after_ms: None,
            retryable: false,
        })?;

        if let Some(err) = val.get("error") {
            let msg = err
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("Provider stream error")
                .to_string();
            return Err(ProviderError {
                message: msg,
                status: None,
                retry_after_ms: None,
                retryable: is_retryable_stream_error(err),
            });
        }

        if let Some(u) = val.get("usage").filter(|v| v.is_object()) {
            let prompt_opt = u.get("prompt_tokens").and_then(|v| v.as_u64());
            let completion_opt = u.get("completion_tokens").and_then(|v| v.as_u64());
            let cached_opt = u
                .get("prompt_tokens_details")
                .and_then(|d| d.get("cached_tokens"))
                .and_then(|v| v.as_u64());
            if let Some(prompt) = prompt_opt {
                let cached = cached_opt.unwrap_or(self.usage.cache_read);
                self.usage.input = prompt.saturating_sub(cached);
                self.usage.cache_read = cached;
            } else if let Some(cached) = cached_opt {
                self.usage.cache_read = cached;
            }
            if let Some(completion) = completion_opt {
                self.usage.output = completion;
            }
            if let Some(total) = u.get("total_tokens").and_then(|v| v.as_u64()) {
                self.usage.total_tokens = total;
            } else {
                self.usage.total_tokens =
                    self.usage.input + self.usage.cache_read + self.usage.output;
            }
            if let Some(cost) = u.get("cost").and_then(|v| v.as_f64()) {
                self.usage.cost_total = cost;
            }
        }

        if let Some(choices) = val.get("choices").and_then(|v| v.as_array()) {
            if let Some(choice) = choices.first() {
                if let Some(reason) = choice.get("finish_reason").and_then(|v| v.as_str()) {
                    self.stop_reason = Some(match reason {
                        "tool_calls" => "toolUse".to_string(),
                        "length" => "length".to_string(),
                        other => other.to_string(),
                    });
                }
                if let Some(delta) = choice.get("delta") {
                    if let Some(reasoning) = delta
                        .get("reasoning_content")
                        .or_else(|| delta.get("reasoning"))
                        .and_then(|v| v.as_str())
                    {
                        if !reasoning.is_empty() {
                            self.thought.push_str(reasoning);
                            self.emitted = true;
                            if let Some(sender) = tx {
                                let _ = sender.send(ProviderStreamEvent::ThoughtDelta(
                                    reasoning.to_string(),
                                ));
                            }
                        }
                    }
                    match delta.get("content") {
                        Some(Value::String(content)) if !content.is_empty() => {
                            self.text.push_str(content);
                            self.emitted = true;
                            if let Some(sender) = tx {
                                let _ = sender
                                    .send(ProviderStreamEvent::TextDelta(content.to_string()));
                            }
                        }
                        Some(Value::Array(parts)) => {
                            for part in parts {
                                if let Some(text) = part.get("text").and_then(|v| v.as_str()) {
                                    if !text.is_empty() {
                                        self.text.push_str(text);
                                        self.emitted = true;
                                        if let Some(sender) = tx {
                                            let _ = sender
                                                .send(ProviderStreamEvent::TextDelta(text.to_string()));
                                        }
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                    if let Some(tcs) = delta.get("tool_calls").and_then(|v| v.as_array()) {
                        for tc in tcs {
                            let idx = tc.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                            if idx >= MAX_TOOL_CALL_INDEX {
                                continue;
                            }
                            while self.tool_calls.len() <= idx {
                                self.tool_calls.push(OpenAiToolCallAcc {
                                    id: String::new(),
                                    name: String::new(),
                                    arguments_raw: String::new(),
                                    started: false,
                                });
                            }
                            if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
                                if !id.is_empty() && self.tool_calls[idx].id.is_empty() {
                                    self.tool_calls[idx].id = id.to_string();
                                }
                            }
                            if let Some(func) = tc.get("function") {
                                if let Some(name) = func.get("name").and_then(|v| v.as_str()) {
                                    if !name.is_empty() && self.tool_calls[idx].name.is_empty() {
                                        self.tool_calls[idx].name = name.to_string();
                                    }
                                }
                                if let Some(args) = func.get("arguments").and_then(|v| v.as_str()) {
                                    self.tool_calls[idx].arguments_raw.push_str(args);
                                }
                            }
                            if !self.tool_calls[idx].started
                                && (!self.tool_calls[idx].id.is_empty()
                                    || !self.tool_calls[idx].name.is_empty()
                                    || !self.tool_calls[idx].arguments_raw.is_empty())
                            {
                                self.tool_calls[idx].started = true;
                                self.emitted = true;
                                if let Some(sender) = tx {
                                    let _ = sender.send(ProviderStreamEvent::ToolCallStart);
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(false)
    }

    pub fn into_assistant_message(self) -> AgentMessage {
        let mut content = Vec::new();
        if !self.thought.is_empty() {
            content.push(ContentPart::Thinking {
                thinking: self.thought,
                signature: None,
            });
        }
        if !self.text.is_empty() {
            content.push(ContentPart::Text { text: self.text });
        }
        for (idx, tc) in self.tool_calls.into_iter().enumerate() {
            if tc.name.is_empty() && tc.arguments_raw.is_empty() {
                continue;
            }
            let id = if tc.id.is_empty() {
                format!("call_{idx}")
            } else {
                tc.id
            };
            let parsed_args = serde_json::from_str::<Value>(&tc.arguments_raw)
                .unwrap_or_else(|_| json!({}));
            content.push(ContentPart::ToolCall {
                id,
                name: tc.name,
                arguments: parsed_args,
                raw_arguments: if tc.arguments_raw.is_empty() {
                    None
                } else {
                    Some(tc.arguments_raw)
                },
            });
        }
        AgentMessage {
            role: "assistant".to_string(),
            content,
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: self.stop_reason.or_else(|| Some("stop".to_string())),
            usage: Some(self.usage),
        }
    }
}

enum AnthropicBlock {
    Text(String),
    Thinking {
        thinking: String,
        signature: String,
    },
    RedactedThinking(String),
    ToolUse {
        id: String,
        name: String,
        input_json: String,
    },
}

#[derive(Default)]
pub struct AnthropicSseParser {
    blocks: Vec<AnthropicBlock>,
    stop_reason: Option<String>,
    usage: TokenUsage,
    emitted: bool,
}

impl AnthropicSseParser {
    pub fn feed_data_line(
        &mut self,
        data: &str,
        tx: Option<&mpsc::UnboundedSender<ProviderStreamEvent>>,
    ) -> Result<bool, ProviderError> {
        let trimmed = data.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let val: Value = serde_json::from_str(trimmed).map_err(|e| ProviderError {
            message: format!("Invalid Anthropic SSE JSON: {e}"),
            status: None,
            retry_after_ms: None,
            retryable: false,
        })?;

        let evt_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match evt_type {
            "error" => {
                let err_val = val.get("error").unwrap_or(&Value::Null);
                let msg = err_val
                    .get("message")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Anthropic stream error")
                    .to_string();
                return Err(ProviderError {
                    message: msg,
                    status: None,
                    retry_after_ms: None,
                    retryable: is_retryable_stream_error(err_val),
                });
            }
            "message_start" => {
                if let Some(u) = val
                    .get("message")
                    .and_then(|m| m.get("usage"))
                    .filter(|v| v.is_object())
                {
                    self.usage.input = u.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    self.usage.cache_read = u
                        .get("cache_read_input_tokens")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                    self.usage.cache_write = u
                        .get("cache_creation_input_tokens")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0);
                }
            }
            "content_block_start" => {
                let idx = val.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if idx >= MAX_TOOL_CALL_INDEX {
                    return Ok(false);
                }
                let block = val.get("content_block").cloned().unwrap_or(Value::Null);
                let btype = block.get("type").and_then(|v| v.as_str()).unwrap_or("");
                while self.blocks.len() < idx {
                    self.blocks.push(AnthropicBlock::Text(String::new()));
                }
                let new_block = match btype {
                    "thinking" => AnthropicBlock::Thinking {
                        thinking: block
                            .get("thinking")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        signature: block
                            .get("signature")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                    },
                    "redacted_thinking" => AnthropicBlock::RedactedThinking(
                        block
                            .get("data")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                    ),
                    "tool_use" => {
                        self.emitted = true;
                        if let Some(sender) = tx {
                            let _ = sender.send(ProviderStreamEvent::ToolCallStart);
                        }
                        AnthropicBlock::ToolUse {
                            id: block
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            name: block
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            input_json: String::new(),
                        }
                    }
                    _ => AnthropicBlock::Text(
                        block
                            .get("text")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                    ),
                };
                if idx < self.blocks.len() {
                    self.blocks[idx] = new_block;
                } else {
                    self.blocks.push(new_block);
                }
            }
            "content_block_delta" => {
                let idx = val.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                if let (Some(block), Some(delta)) = (self.blocks.get_mut(idx), val.get("delta")) {
                    let dtype = delta.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    match (block, dtype) {
                        (AnthropicBlock::Text(s), "text_delta") => {
                            if let Some(t) = delta.get("text").and_then(|v| v.as_str()) {
                                if !t.is_empty() {
                                    s.push_str(t);
                                    self.emitted = true;
                                    if let Some(sender) = tx {
                                        let _ = sender
                                            .send(ProviderStreamEvent::TextDelta(t.to_string()));
                                    }
                                }
                            }
                        }
                        (AnthropicBlock::Thinking { thinking, .. }, "thinking_delta") => {
                            if let Some(t) = delta.get("thinking").and_then(|v| v.as_str()) {
                                if !t.is_empty() {
                                    thinking.push_str(t);
                                    self.emitted = true;
                                    if let Some(sender) = tx {
                                        let _ = sender
                                            .send(ProviderStreamEvent::ThoughtDelta(t.to_string()));
                                    }
                                }
                            }
                        }
                        (AnthropicBlock::Thinking { signature, .. }, "signature_delta") => {
                            if let Some(sig) = delta.get("signature").and_then(|v| v.as_str()) {
                                signature.push_str(sig);
                            }
                        }
                        (AnthropicBlock::ToolUse { input_json, .. }, "input_json_delta") => {
                            if let Some(partial) =
                                delta.get("partial_json").and_then(|v| v.as_str())
                            {
                                input_json.push_str(partial);
                            }
                        }
                        _ => {}
                    }
                }
            }
            "message_delta" => {
                if let Some(reason) = val
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(|v| v.as_str())
                {
                    self.stop_reason = Some(match reason {
                        "tool_use" => "toolUse".to_string(),
                        "max_tokens" => "length".to_string(),
                        "end_turn" => "stop".to_string(),
                        other => other.to_string(),
                    });
                }
                if let Some(u) = val.get("usage").filter(|v| v.is_object()) {
                    if let Some(out) = u.get("output_tokens").and_then(|v| v.as_u64()) {
                        self.usage.output = out;
                    }
                }
            }
            "message_stop" => {
                self.usage.total_tokens = self.usage.input
                    + self.usage.cache_read
                    + self.usage.cache_write
                    + self.usage.output;
                return Ok(true);
            }
            _ => {}
        }
        Ok(false)
    }

    pub fn into_assistant_message(mut self) -> AgentMessage {
        self.usage.total_tokens =
            self.usage.input + self.usage.cache_read + self.usage.cache_write + self.usage.output;
        let mut content = Vec::new();
        for b in self.blocks {
            match b {
                AnthropicBlock::Thinking { thinking, signature }
                    if !thinking.is_empty() || !signature.is_empty() =>
                {
                    content.push(ContentPart::Thinking {
                        thinking,
                        signature: if signature.is_empty() {
                            None
                        } else {
                            Some(signature)
                        },
                    });
                }
                AnthropicBlock::RedactedThinking(data) if !data.is_empty() => {
                    content.push(ContentPart::RedactedThinking { data });
                }
                AnthropicBlock::Text(t) if !t.is_empty() => {
                    content.push(ContentPart::Text { text: t });
                }
                AnthropicBlock::ToolUse {
                    id,
                    name,
                    input_json,
                } => {
                    let parsed = serde_json::from_str::<Value>(&input_json)
                        .unwrap_or_else(|_| json!({}));
                    content.push(ContentPart::ToolCall {
                        id,
                        name,
                        arguments: parsed,
                        raw_arguments: if input_json.is_empty() {
                            None
                        } else {
                            Some(input_json)
                        },
                    });
                }
                _ => {}
            }
        }
        AgentMessage {
            role: "assistant".to_string(),
            content,
            tool_call_id: None,
            tool_name: None,
            is_error: false,
            stop_reason: self.stop_reason.or_else(|| Some("stop".to_string())),
            usage: Some(self.usage),
        }
    }
}

fn parse_retry_after_ms(header: Option<&HeaderValue>) -> Option<u64> {
    let raw = header?.to_str().ok()?.trim();
    raw.parse::<u64>().ok().map(|secs| secs.saturating_mul(1_000))
}

fn is_retryable_status(status: u16) -> bool {
    status == 429 || (500..600).contains(&status)
}

fn is_retryable_stream_error(err: &Value) -> bool {
    if let Some(code) = err.get("code") {
        if let Some(status) = code.as_u64() {
            if status <= u16::MAX as u64 && is_retryable_status(status as u16) {
                return true;
            }
        } else if let Some(s) = code.as_str() {
            if s.parse::<u16>().ok().is_some_and(is_retryable_status) {
                return true;
            }
        }
    }
    matches!(
        err.get("type").and_then(|v| v.as_str()),
        Some("overloaded_error" | "api_error" | "rate_limit_error" | "server_error")
    )
}

pub(crate) fn redact_url_query(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(q_idx) = rest.find('?') {
        let prefix = &rest[..q_idx];
        let has_scheme = prefix.rfind("http://").is_some() || prefix.rfind("https://").is_some();
        if has_scheme {
            out.push_str(prefix);
            out.push_str("?[REDACTED]");
            let after_q = &rest[q_idx + 1..];
            let end_idx = after_q
                .find(|c: char| c.is_whitespace() || c == ')' || c == '"' || c == '\'')
                .unwrap_or(after_q.len());
            rest = &after_q[end_idx..];
        } else {
            out.push_str(&rest[..q_idx + 1]);
            rest = &rest[q_idx + 1..];
        }
    }
    out.push_str(rest);
    out
}

fn format_reqwest_error(err: &reqwest::Error, fallback_prefix: &str) -> String {
    if err.is_timeout() {
        "Request timed out. The model provider took too long to respond—please retry.".to_string()
    } else if err.is_connect() {
        "Could not connect to the model provider. Check your internet connection or provider endpoint URL.".to_string()
    } else {
        format!("{fallback_prefix}: {}", redact_url_query(&err.to_string()))
    }
}

const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
const MAX_SSE_LINE_BYTES: usize = 16 * 1024 * 1024;

async fn read_capped_error_body(response: reqwest::Response, cancel: &CancellationToken) -> String {
    let mut stream = response.bytes_stream();
    let mut buf = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let remaining_time = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining_time.is_zero() {
            break;
        }
        let next = tokio::select! {
            _ = cancel.cancelled() => break,
            chunk = tokio::time::timeout(remaining_time, stream.next()) => {
                match chunk {
                    Ok(Some(c)) => c,
                    _ => break,
                }
            }
        };
        let Ok(bytes) = next else {
            break;
        };
        let remaining = MAX_ERROR_BODY_BYTES.saturating_sub(buf.len());
        if remaining == 0 {
            break;
        }
        buf.extend_from_slice(&bytes[..bytes.len().min(remaining)]);
        if buf.len() >= MAX_ERROR_BODY_BYTES {
            break;
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

fn format_http_error(status: u16, body_text: &str) -> String {
    let extracted = serde_json::from_str::<Value>(body_text)
        .ok()
        .and_then(|v| {
            v.get("error")
                .and_then(|e| e.get("message").or(Some(e)))
                .and_then(|m| m.as_str())
                .map(|s| s.trim().to_string())
        })
        .filter(|s| !s.is_empty());

    let detail = extracted.or_else(|| {
        let trimmed = body_text.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.chars().take(300).collect::<String>())
        }
    });
    let suffix = detail
        .as_ref()
        .map(|d| format!(" ({d})"))
        .unwrap_or_default();

    match status {
        401 => format!("Authentication failed (401). Check your API key in Settings.{suffix}"),
        403 => format!(
            "Access denied (403). Your API key may lack permission for this model or endpoint.{suffix}"
        ),
        404 => format!(
            "Model or endpoint not found (404). Verify the model name and endpoint URL.{suffix}"
        ),
        429 => format!(
            "Rate limit exceeded (429). Wait a moment or switch to another model/provider.{suffix}"
        ),
        _ => match detail {
            Some(d) => format!("Provider returned HTTP {status}: {d}"),
            None => format!("Provider returned HTTP {status}"),
        },
    }
}

pub struct StreamCompletionParams<'a> {
    pub client: &'a reqwest::Client,
    pub primary_route: &'a ByokRoute,
    pub system_prompt: &'a str,
    pub messages: &'a [AgentMessage],
    pub tools: &'a [ToolDefinition],
    pub reasoning: ReasoningLevel,
    pub session_id: Option<&'a str>,
    pub enable_cache: bool,
    pub tx: Option<&'a mpsc::UnboundedSender<ProviderStreamEvent>>,
    pub cancel: &'a CancellationToken,
}

async fn stream_once(
    params: &StreamCompletionParams<'_>,
    route: &ByokRoute,
    emitted: &mut bool,
) -> Result<AgentMessage, ProviderError> {
    let StreamCompletionParams {
        client,
        system_prompt,
        messages,
        tools,
        reasoning,
        session_id,
        enable_cache,
        tx,
        cancel,
        ..
    } = *params;
    let endpoint = resolve_chat_endpoint(route)?;
    let schema = schema_for_route(route);
    let max_tokens = max_output_tokens(route);

    let mut include_stream_options = true;
    let mut send_reasoning_off = true;
    let response = loop {
        let mut payload = if schema == ByokSchema::Anthropic {
            build_anthropic_payload(route, system_prompt, messages, tools, reasoning, max_tokens)
        } else {
            build_openai_payload(
                route,
                system_prompt,
                messages,
                tools,
                reasoning,
                max_tokens,
                include_stream_options,
            )
        };
        if matches!(reasoning, ReasoningLevel::Off)
            && send_reasoning_off
            && route.supports_reasoning.unwrap_or(false)
        {
            apply_reasoning_off(&mut payload, route, &endpoint);
        }
        sanitize_payload(&mut payload, route, &endpoint, session_id, enable_cache);

        let headers = build_headers(route, &endpoint, session_id, enable_cache);
        let resp = tokio::select! {
            _ = cancel.cancelled() => {
                return Err(ProviderError {
                    message: "The agent run was stopped.".to_string(),
                    status: None,
                    retry_after_ms: None,
                    retryable: false,
                });
            }
            res = tokio::time::timeout(
                Duration::from_millis(STREAM_IDLE_TIMEOUT_MS),
                client.post(&endpoint).headers(headers).json(&Value::Object(payload)).send(),
            ) => {
                match res {
                    Ok(Ok(r)) => r,
                    Ok(Err(e)) => {
                        return Err(ProviderError {
                            message: format_reqwest_error(&e, "Provider request failed"),
                            status: None,
                            retry_after_ms: None,
                            retryable: true,
                        });
                    }
                    Err(_) => {
                        return Err(ProviderError {
                            message: "Provider response timed out before headers were received.".to_string(),
                            status: None,
                            retry_after_ms: None,
                            retryable: true,
                        });
                    }
                }
            }
        };

        let status = resp.status().as_u16();
        if status >= 400 {
            let retry_after_ms = parse_retry_after_ms(resp.headers().get("retry-after"));
            let body_text = read_capped_error_body(resp, cancel).await;
            if status == 400
                && schema != ByokSchema::Anthropic
                && include_stream_options
                && body_text.to_lowercase().contains("stream_options")
            {
                include_stream_options = false;
                continue;
            }
            if status == 400
                && matches!(reasoning, ReasoningLevel::Off)
                && send_reasoning_off
                && {
                    let lower = body_text.to_lowercase();
                    lower.contains("reasoning") || lower.contains("thinking")
                }
            {
                send_reasoning_off = false;
                continue;
            }
            return Err(ProviderError {
                message: format_http_error(status, &body_text),
                status: Some(status),
                retry_after_ms,
                retryable: is_retryable_status(status),
            });
        }
        break resp;
    };

    let mut byte_stream = response.bytes_stream();
    let mut line_buf: Vec<u8> = Vec::new();
    let mut openai_parser = OpenAiSseParser::default();
    let mut anthropic_parser = AnthropicSseParser::default();
    let mut done = false;
    let mut last_data_at = tokio::time::Instant::now();

    while !done {
        let remaining_idle =
            Duration::from_millis(STREAM_IDLE_TIMEOUT_MS).saturating_sub(last_data_at.elapsed());
        let next_chunk = tokio::select! {
            _ = cancel.cancelled() => {
                *emitted = openai_parser.emitted || anthropic_parser.emitted;
                return Err(ProviderError {
                    message: "The agent run was stopped.".to_string(),
                    status: None,
                    retry_after_ms: None,
                    retryable: false,
                });
            }
            chunk = tokio::time::timeout(remaining_idle, byte_stream.next()) => {
                match chunk {
                    Ok(opt) => opt,
                    Err(_) => {
                        *emitted = openai_parser.emitted || anthropic_parser.emitted;
                        return Err(ProviderError {
                            message: "Provider stream timed out".to_string(),
                            status: None,
                            retry_after_ms: None,
                            retryable: true,
                        });
                    }
                }
            }
        };

        let Some(chunk_res) = next_chunk else {
            break;
        };
        let bytes = match chunk_res {
            Ok(b) => b,
            Err(e) => {
                *emitted = openai_parser.emitted || anthropic_parser.emitted;
                return Err(ProviderError {
                    message: format_reqwest_error(&e, "Stream read error"),
                    status: None,
                    retry_after_ms: None,
                    retryable: true,
                });
            }
        };
        line_buf.extend_from_slice(&bytes);

        let mut cursor = 0usize;
        while let Some(rel_nl) = line_buf[cursor..].iter().position(|&b| b == b'\n') {
            let nl = cursor + rel_nl;
            let raw_line = &line_buf[cursor..nl];
            cursor = nl + 1;
            let line = String::from_utf8_lossy(raw_line)
                .trim_end_matches('\r')
                .to_string();
            if let Some(data) = line.strip_prefix("data:") {
                if !data.trim().is_empty() {
                    last_data_at = tokio::time::Instant::now();
                }
                let res = if schema == ByokSchema::Anthropic {
                    anthropic_parser.feed_data_line(data, tx)
                } else {
                    openai_parser.feed_data_line(data, tx)
                };
                match res {
                    Ok(true) => {
                        done = true;
                        break;
                    }
                    Ok(false) => {}
                    Err(e) => {
                        *emitted = openai_parser.emitted || anthropic_parser.emitted;
                        return Err(e);
                    }
                }
            }
        }
        if cursor > 0 {
            line_buf.drain(..cursor);
        }
        if line_buf.len() > MAX_SSE_LINE_BYTES {
            *emitted = openai_parser.emitted || anthropic_parser.emitted;
            return Err(ProviderError {
                message: "Provider SSE line exceeded maximum allowed size.".to_string(),
                status: None,
                retry_after_ms: None,
                retryable: false,
            });
        }
    }

    if !done && !line_buf.is_empty() {
        let line = String::from_utf8_lossy(&line_buf)
            .trim_end_matches('\r')
            .to_string();
        if let Some(data) = line.strip_prefix("data:") {
            let res = if schema == ByokSchema::Anthropic {
                anthropic_parser.feed_data_line(data, tx)
            } else {
                openai_parser.feed_data_line(data, tx)
            };
            match res {
                Ok(true) => done = true,
                Ok(false) => {}
                Err(e) => {
                    *emitted = openai_parser.emitted || anthropic_parser.emitted;
                    if e.message.starts_with("Invalid ") {
                        return Err(ProviderError {
                            message: "Provider stream ended prematurely before completion."
                                .to_string(),
                            status: None,
                            retry_after_ms: None,
                            retryable: true,
                        });
                    }
                    return Err(e);
                }
            }
        }
    }

    let has_stop_reason = if schema == ByokSchema::Anthropic {
        anthropic_parser.stop_reason.is_some()
    } else {
        openai_parser.stop_reason.is_some()
    };
    if !done && !has_stop_reason {
        let any_emitted = openai_parser.emitted || anthropic_parser.emitted;
        *emitted = any_emitted;
        if !any_emitted && !line_buf.is_empty() {
            if let Ok(val) = serde_json::from_slice::<Value>(&line_buf) {
                if let Some(err_val) = val.get("error") {
                    let msg = err_val
                        .get("message")
                        .and_then(|v| v.as_str())
                        .or_else(|| err_val.as_str())
                        .unwrap_or("Provider stream error")
                        .to_string();
                    return Err(ProviderError {
                        message: msg,
                        status: None,
                        retry_after_ms: None,
                        retryable: is_retryable_stream_error(err_val),
                    });
                }
            }
        }
        return Err(ProviderError {
            message: "Provider stream ended prematurely before completion.".to_string(),
            status: None,
            retry_after_ms: None,
            retryable: true,
        });
    }

    *emitted = openai_parser.emitted || anthropic_parser.emitted;
    Ok(if schema == ByokSchema::Anthropic {
        anthropic_parser.into_assistant_message()
    } else {
        openai_parser.into_assistant_message()
    })
}

pub async fn stream_completion(
    params: StreamCompletionParams<'_>,
) -> Result<AgentMessage, ProviderError> {
    let mut routes = Vec::with_capacity(1 + params.primary_route.fallback_routes.len());
    routes.push(params.primary_route);
    for fb in &params.primary_route.fallback_routes {
        routes.push(fb);
    }

    const MAX_PRIMARY_ATTEMPTS: usize = 2;
    for (idx, route) in routes.iter().enumerate() {
        let max_attempts = if idx == 0 { MAX_PRIMARY_ATTEMPTS } else { 1 };
        for attempt in 0..max_attempts {
            let mut emitted = false;
            match stream_once(&params, route, &mut emitted).await {
                Ok(msg) => return Ok(msg),
                Err(err) => {
                    let retry_same_route = err.retryable
                        && attempt + 1 < max_attempts
                        && !params.cancel.is_cancelled();
                    let switch_fallback = !retry_same_route
                        && err.retryable
                        && idx + 1 < routes.len()
                        && !params.cancel.is_cancelled();
                    if !retry_same_route && !switch_fallback {
                        return Err(err);
                    }
                    if emitted {
                        if let Some(sender) = params.tx {
                            let _ = sender.send(ProviderStreamEvent::Rollback);
                        }
                    }
                    if retry_same_route {
                        let delay_ms = err
                            .retry_after_ms
                            .map(|ms| ms.min(30_000))
                            .unwrap_or_else(|| {
                                (500u64.saturating_mul(1u64 << attempt.min(3))).min(8_000)
                            });
                        tokio::select! {
                            _ = params.cancel.cancelled() => return Err(err),
                            _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
                        }
                    }
                }
            }
        }
    }

    unreachable!("routes always contains primary_route")
}

pub async fn complete_simple_text(
    client: &reqwest::Client,
    route: &ByokRoute,
    system_prompt: &str,
    user_prompt: &str,
    cancel: &CancellationToken,
) -> Result<String, ProviderError> {
    let msg = AgentMessage {
        role: "user".to_string(),
        content: vec![ContentPart::Text {
            text: user_prompt.to_string(),
        }],
        tool_call_id: None,
        tool_name: None,
        is_error: false,
        stop_reason: None,
        usage: None,
    };
    let reply = stream_completion(StreamCompletionParams {
        client,
        primary_route: route,
        system_prompt,
        messages: &[msg],
        tools: &[],
        reasoning: ReasoningLevel::Off,
        session_id: None,
        enable_cache: false,
        tx: None,
        cancel,
    })
    .await?;

    let text = reply
        .content
        .into_iter()
        .filter_map(|p| match p {
            ContentPart::Text { text } => Some(text),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("");
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_route(provider: &str, model: &str, schema: ByokSchema) -> ByokRoute {
        ByokRoute {
            provider: provider.to_string(),
            api_key: "sk-test-secret".to_string(),
            model: model.to_string(),
            open_router_tag: None,
            chat_endpoint: None,
            schema: Some(schema),
            custom_headers: None,
            supports_reasoning: Some(false),
            supports_images: Some(true),
            context_window: Some(200_000),
            fallback_routes: vec![],
        }
    }

    #[test]
    fn sanitize_payload_strips_openai_only_fields_and_adds_cache_breakpoints() {
        let route = test_route("openrouter", "anthropic/claude-3.7-sonnet", ByokSchema::Openai);
        let mut payload = json!({
            "model": "anthropic/claude-3.7-sonnet",
            "prompt_cache_retention": "24h",
            "store": false,
            "messages": [
                { "role": "system", "content": [{ "type": "text", "text": "sys", "cache_control": { "type": "ephemeral" } }] },
                { "role": "user", "content": "hello" }
            ]
        })
        .as_object()
        .unwrap()
        .clone();

        sanitize_payload(
            &mut payload,
            &route,
            "https://openrouter.ai/api/v1/chat/completions",
            Some("sess-123"),
            true,
        );
        assert!(!payload.contains_key("prompt_cache_retention"));
        assert!(!payload.contains_key("store"));
        assert_eq!(payload.get("session_id").and_then(|v| v.as_str()), Some("sess-123"));
        let user_content = &payload["messages"][1]["content"];
        assert!(user_content.is_array());
        assert!(user_content[0].get("cache_control").is_some());
    }

    #[test]
    fn apply_reasoning_off_matches_provider_wire_format() {
        let make_route = |provider: &str, schema: ByokSchema| ByokRoute {
            provider: provider.to_string(),
            api_key: "sk-test".to_string(),
            model: "test-model".to_string(),
            open_router_tag: None,
            chat_endpoint: None,
            schema: Some(schema),
            custom_headers: None,
            supports_reasoning: Some(true),
            supports_images: Some(false),
            context_window: Some(128_000),
            fallback_routes: vec![],
        };

        let mut or_payload = Map::new();
        apply_reasoning_off(
            &mut or_payload,
            &make_route("openrouter", ByokSchema::Openai),
            "https://openrouter.ai/api/v1/chat/completions",
        );
        assert_eq!(or_payload.get("reasoning"), Some(&json!({ "enabled": false })));

        let mut ds_payload = Map::new();
        apply_reasoning_off(
            &mut ds_payload,
            &make_route("deepseek", ByokSchema::Openai),
            "https://api.deepseek.com/chat/completions",
        );
        assert_eq!(ds_payload.get("thinking"), Some(&json!({ "type": "disabled" })));

        let mut oa_payload = Map::new();
        apply_reasoning_off(
            &mut oa_payload,
            &make_route("openai", ByokSchema::Openai),
            "https://api.openai.com/v1/chat/completions",
        );
        assert_eq!(oa_payload.get("reasoning_effort"), Some(&json!("none")));

        let mut an_payload = Map::new();
        apply_reasoning_off(
            &mut an_payload,
            &make_route("anthropic", ByokSchema::Anthropic),
            "https://api.anthropic.com/v1/messages",
        );
        assert_eq!(an_payload.get("thinking"), Some(&json!({ "type": "disabled" })));
    }

    #[test]
    fn openai_sse_parser_handles_text_reasoning_and_tool_calls() {
        let mut parser = OpenAiSseParser::default();
        parser
            .feed_data_line(
                r#"{"choices":[{"delta":{"reasoning_content":"think ","content":"hi "}}]}"#,
                None,
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc1","function":{"name":"read_file","arguments":"{\"path\":\"a.txt\"}"}}]},"finish_reason":"tool_calls"}]}"#,
                None,
            )
            .unwrap();
        let done = parser.feed_data_line("[DONE]", None).unwrap();
        assert!(done);
        let msg = parser.into_assistant_message();
        assert_eq!(msg.stop_reason.as_deref(), Some("toolUse"));
        assert_eq!(msg.content.len(), 3);
    }

    #[test]
    fn anthropic_sse_parser_handles_blocks_and_usage() {
        let mut parser = AnthropicSseParser::default();
        parser
            .feed_data_line(
                r#"{"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":50}}}"#,
                None,
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}"#,
                None,
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}"#,
                None,
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}"#,
                None,
            )
            .unwrap();
        assert!(parser.feed_data_line(r#"{"type":"message_stop"}"#, None).unwrap());
        let msg = parser.into_assistant_message();
        assert_eq!(msg.stop_reason.as_deref(), Some("stop"));
        let usage = msg.usage.unwrap();
        assert_eq!(usage.input, 100);
        assert_eq!(usage.cache_read, 50);
        assert_eq!(usage.output, 12);
    }

    #[test]
    fn openai_sse_parser_ignores_null_usage_and_dedups_tool_start() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut parser = OpenAiSseParser::default();
        parser
            .feed_data_line(
                r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"a\":"}}]}}],"usage":null}"#,
                Some(&tx),
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"1}"}}]}}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}"#,
                Some(&tx),
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"choices":[{"delta":{"tool_calls":[{"index":999999,"id":"bad"}]}}],"usage":null}"#,
                Some(&tx),
            )
            .unwrap();
        let mut starts = 0;
        while let Ok(evt) = rx.try_recv() {
            if matches!(evt, ProviderStreamEvent::ToolCallStart) {
                starts += 1;
            }
        }
        assert_eq!(starts, 1);
        let msg = parser.into_assistant_message();
        let usage = msg.usage.unwrap();
        assert_eq!(usage.input, 10);
        assert_eq!(usage.output, 5);
    }

    #[test]
    fn anthropic_payload_does_not_merge_tool_result_into_user_message() {
        let route = ByokRoute {
            provider: "anthropic".to_string(),
            api_key: "test".to_string(),
            model: "claude-test".to_string(),
            open_router_tag: None,
            chat_endpoint: None,
            schema: Some(ByokSchema::Anthropic),
            custom_headers: None,
            supports_reasoning: None,
            supports_images: Some(true),
            context_window: None,
            fallback_routes: Vec::new(),
        };
        let messages = vec![
            AgentMessage {
                role: "user".to_string(),
                content: vec![ContentPart::Text { text: "hi".to_string() }],
                tool_call_id: None,
                tool_name: None,
                is_error: false,
                stop_reason: None,
                usage: None,
            },
            AgentMessage {
                role: "assistant".to_string(),
                content: vec![ContentPart::Thinking {
                    thinking: "hmm".to_string(),
                    signature: None,
                }],
                tool_call_id: None,
                tool_name: None,
                is_error: false,
                stop_reason: None,
                usage: None,
            },
            AgentMessage {
                role: "toolResult".to_string(),
                content: vec![
                    ContentPart::Text { text: "ok".to_string() },
                    ContentPart::Image {
                        data: "AAAA".to_string(),
                        mime_type: "image/png".to_string(),
                    },
                ],
                tool_call_id: Some("call_1".to_string()),
                tool_name: Some("read_file".to_string()),
                is_error: false,
                stop_reason: None,
                usage: None,
            },
        ];
        let payload = build_anthropic_payload(&route, "", &messages, &[], ReasoningLevel::Off, 1024);
        let api_msgs = payload.get("messages").unwrap().as_array().unwrap();
        assert_eq!(api_msgs.len(), 2);
        assert_eq!(api_msgs[0]["content"].as_array().unwrap().len(), 1);
        assert_eq!(api_msgs[1]["content"][0]["type"], "tool_result");
        assert_eq!(api_msgs[1]["content"][0]["content"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn parse_retry_after_saturates_and_url_query_redacted() {
        let big = HeaderValue::from_static("18446744073709551615");
        assert_eq!(parse_retry_after_ms(Some(&big)), Some(u64::MAX));
        let redacted = redact_url_query("error sending request for url (https://example.com/v1?key=secret123&foo=bar)");
        assert!(!redacted.contains("secret123"));
        assert!(redacted.contains("https://example.com/v1?[REDACTED]"));
    }

    #[tokio::test]
    async fn stream_once_rejects_premature_eof_as_retryable() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let body = "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        });

        let mut route = test_route("openai", "test-model", ByokSchema::Openai);
        route.chat_endpoint = Some(format!("http://{addr}/v1/chat/completions"));
        let client = reqwest::Client::new();
        let cancel = CancellationToken::new();
        let mut emitted = false;
        let params = StreamCompletionParams {
            client: &client,
            primary_route: &route,
            system_prompt: "",
            messages: &[],
            tools: &[],
            reasoning: ReasoningLevel::Off,
            session_id: None,
            enable_cache: false,
            tx: None,
            cancel: &cancel,
        };
        let err = stream_once(&params, &route, &mut emitted).await.unwrap_err();
        assert!(err.retryable);
        assert!(err.message.contains("prematurely"));
        assert!(emitted);
        let _ = server.await;
    }

    #[tokio::test]
    async fn stream_completion_retries_primary_route_on_retryable_status() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for attempt in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let resp = if attempt == 0 {
                    "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                } else {
                    let body = "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                };
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });

        let mut route = test_route("openai", "test-model", ByokSchema::Openai);
        route.chat_endpoint = Some(format!("http://{addr}/v1/chat/completions"));
        let client = reqwest::Client::new();
        let cancel = CancellationToken::new();
        let msg = stream_completion(StreamCompletionParams {
            client: &client,
            primary_route: &route,
            system_prompt: "",
            messages: &[],
            tools: &[],
            reasoning: ReasoningLevel::Off,
            session_id: None,
            enable_cache: false,
            tx: None,
            cancel: &cancel,
        })
        .await
        .unwrap();
        assert_eq!(msg.stop_reason.as_deref(), Some("stop"));
        let _ = server.await;
    }

    #[test]
    fn anthropic_payload_clamps_xhigh_thinking_budget_and_skips_sparse_openai_tool_slots() {
        let mut route = test_route("anthropic", "claude-test", ByokSchema::Anthropic);
        route.supports_reasoning = Some(true);
        let payload = build_anthropic_payload(&route, "sys", &[], &[], ReasoningLevel::Xhigh, 32_768);
        assert_eq!(payload["thinking"]["budget_tokens"], 31_744);

        let mut parser = OpenAiSseParser::default();
        parser
            .feed_data_line(
                r#"{"choices":[{"delta":{"tool_calls":[{"index":1,"id":"tc1","function":{"name":"read_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#,
                None,
            )
            .unwrap();
        let msg = parser.into_assistant_message();
        assert_eq!(msg.content.len(), 1);
        assert!(matches!(&msg.content[0], ContentPart::ToolCall { name, .. } if name == "read_file"));
    }

    #[test]
    fn ensure_message_cache_breakpoints_marks_system_and_last_tool_on_openai_schema() {
        let mut payload = json!({
            "messages": [
                { "role": "system", "content": "sys" },
                { "role": "user", "content": "u1" },
                { "role": "tool", "tool_call_id": "1", "content": "t1" },
                { "role": "tool", "tool_call_id": "2", "content": "t2" },
                { "role": "tool", "tool_call_id": "3", "content": "t3" }
            ],
            "tools": [
                { "type": "function", "function": { "name": "a" } },
                { "type": "function", "function": { "name": "b" } }
            ]
        })
        .as_object()
        .unwrap()
        .clone();

        ensure_message_cache_breakpoints(&mut payload, ByokSchema::Openai);
        assert!(payload["messages"][0]["content"][0].get("cache_control").is_some());
        assert!(payload["tools"][1].get("cache_control").is_some());
        assert!(payload["messages"][4]["content"][0].get("cache_control").is_some());
        assert!(payload["messages"][3]["content"][0].get("cache_control").is_some());
        assert!(payload["messages"][2]["content"].is_string());
    }

    #[test]
    fn sse_parsers_mark_transient_stream_errors_retryable() {
        let mut oa = OpenAiSseParser::default();
        let err = oa
            .feed_data_line(r#"{"error":{"code":503,"message":"overloaded"}}"#, None)
            .unwrap_err();
        assert!(err.retryable);

        let mut an = AnthropicSseParser::default();
        let err = an
            .feed_data_line(
                r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
                None,
            )
            .unwrap_err();
        assert!(err.retryable);
    }

    #[test]
    fn anthropic_parser_preserves_signature_and_redacted_thinking_for_replay() {
        let mut parser = AnthropicSseParser::default();
        parser
            .feed_data_line(
                r#"{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}"#,
                None,
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}"#,
                None,
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_123"}}"#,
                None,
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"enc_456"}}"#,
                None,
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"read_file"}}"#,
                None,
            )
            .unwrap();
        parser
            .feed_data_line(r#"{"type":"message_stop"}"#, None)
            .unwrap();
        let msg = parser.into_assistant_message();
        let route = test_route("anthropic", "claude-test", ByokSchema::Anthropic);
        let payload = build_anthropic_payload(&route, "", &[msg], &[], ReasoningLevel::Off, 4_096);
        let blocks = payload["messages"][0]["content"].as_array().unwrap();
        assert_eq!(blocks[0]["type"], "thinking");
        assert_eq!(blocks[0]["signature"], "sig_123");
        assert_eq!(blocks[1]["type"], "redacted_thinking");
        assert_eq!(blocks[1]["data"], "enc_456");
        assert_eq!(blocks[2]["type"], "tool_use");
    }

    #[test]
    fn openai_sse_parser_merges_split_usage_and_array_content() {
        let mut parser = OpenAiSseParser::default();
        parser
            .feed_data_line(
                r#"{"choices":[{"delta":{"content":[{"type":"text","text":"hi"}]}}],"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":40}}}"#,
                None,
            )
            .unwrap();
        parser
            .feed_data_line(
                r#"{"choices":[],"usage":{"completion_tokens":12}}"#,
                None,
            )
            .unwrap();
        let msg = parser.into_assistant_message();
        let usage = msg.usage.unwrap();
        assert_eq!(usage.input, 60);
        assert_eq!(usage.cache_read, 40);
        assert_eq!(usage.output, 12);
        assert_eq!(usage.total_tokens, 112);
        assert!(matches!(&msg.content[0], ContentPart::Text { text } if text == "hi"));
    }

    #[tokio::test]
    async fn stream_once_treats_truncated_eof_tail_as_retryable_and_surfaces_http200_json_error() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let serve_body = |body: &'static str| async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 1024];
                let _ = sock.read(&mut buf).await;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
            (addr, server)
        };

        let client = reqwest::Client::new();
        let cancel = CancellationToken::new();

        // Case 1: truncated SSE JSON without trailing newline -> retryable premature EOF
        let (addr1, srv1) = serve_body("data: {\"choices\":[{\"delta\":{\"content\":\"cut").await;
        let mut route1 = test_route("openai", "test-model", ByokSchema::Openai);
        route1.chat_endpoint = Some(format!("http://{addr1}/v1/chat/completions"));
        let mut emitted = false;
        let err1 = stream_once(
            &StreamCompletionParams {
                client: &client,
                primary_route: &route1,
                system_prompt: "",
                messages: &[],
                tools: &[],
                reasoning: ReasoningLevel::Off,
                session_id: None,
                enable_cache: false,
                tx: None,
                cancel: &cancel,
            },
            &route1,
            &mut emitted,
        )
        .await
        .unwrap_err();
        assert!(err1.retryable);
        assert!(err1.message.contains("prematurely"));
        let _ = srv1.await;

        // Case 2: HTTP 200 plain JSON error -> surfaced with retryability from error object
        let (addr2, srv2) = serve_body(r#"{"error":{"message":"bad key","code":401}}"#).await;
        let mut route2 = test_route("openai", "test-model", ByokSchema::Openai);
        route2.chat_endpoint = Some(format!("http://{addr2}/v1/chat/completions"));
        let mut emitted2 = false;
        let err2 = stream_once(
            &StreamCompletionParams {
                client: &client,
                primary_route: &route2,
                system_prompt: "",
                messages: &[],
                tools: &[],
                reasoning: ReasoningLevel::Off,
                session_id: None,
                enable_cache: false,
                tx: None,
                cancel: &cancel,
            },
            &route2,
            &mut emitted2,
        )
        .await
        .unwrap_err();
        assert!(!err2.retryable);
        assert_eq!(err2.message, "bad key");
        let _ = srv2.await;
    }
}
