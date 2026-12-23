pub mod layers;
pub mod transcript;

use std::collections::HashMap;

use super::types::PiTurnInput;

pub use layers::build_turn_git_status;
pub use transcript::{deduplicate_loaded_context, prepare_compaction_transcript};

/// Ordered strictly for optimal provider prompt-cache hit rate:
/// `StaticGlobal` (cross-chat prefix) -> `SessionStable` -> `Dynamic` (per-turn/live state).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum CacheTier {
    StaticGlobal,
    SessionStable,
    Dynamic,
}

#[derive(Debug, Clone)]
pub struct PromptBlock {
    pub id: &'static str,
    pub tag: &'static str,
    pub tier: CacheTier,
    pub priority: i32,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct PromptMcpServer {
    pub id: String,
    pub name: String,
    pub instructions: Option<String>,
    pub tool_names: Vec<String>,
}

pub struct PromptContext<'a> {
    pub input: &'a PiTurnInput,
    pub mcp_servers: &'a [PromptMcpServer],
    pub allow_commands: bool,
}

impl<'a> PromptContext<'a> {
    pub fn from_input(input: &'a PiTurnInput, mcp_servers: &'a [PromptMcpServer]) -> Self {
        let allow_commands = input
            .native_env
            .as_ref()
            .and_then(|e| e.allow_commands)
            .unwrap_or(true);
        Self {
            input,
            mcp_servers,
            allow_commands,
        }
    }
}

pub trait PromptSource: Send + Sync {
    fn id(&self) -> &'static str;
    fn build(&self, ctx: &PromptContext<'_>) -> Option<PromptBlock>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptBlockSummary {
    pub id: &'static str,
    pub tag: &'static str,
    pub tier: CacheTier,
    pub chars: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptReport {
    pub blocks: Vec<PromptBlockSummary>,
    pub total_chars: usize,
    pub est_tokens: usize,
}

pub struct PromptComposer {
    sources: Vec<Box<dyn PromptSource>>,
}

impl Default for PromptComposer {
    fn default() -> Self {
        Self::new()
    }
}

impl PromptComposer {
    pub fn new() -> Self {
        Self {
            sources: Vec::new(),
        }
    }

    pub fn default_desktop() -> Self {
        let mut composer = Self::new();
        // StaticGlobal
        composer
            .register(layers::IdentitySource)
            .register(layers::GuidelinesSource)
            .register(layers::FormattingSource)
            .register(layers::EnvironmentSource)
            .register(layers::ToolsContractSource)
            .register(layers::RulesSource)
            // SessionStable
            .register(layers::WorkspaceSource)
            .register(layers::RepoInstructionsSource)
            .register(layers::UserProfileSource)
            .register(layers::LanguageSource)
            .register(layers::ProjectProtocolSource)
            .register(layers::FenceSafetySource)
            // Dynamic
            .register(layers::McpServersSource);
        composer
    }

    pub fn register<S: PromptSource + 'static>(&mut self, source: S) -> &mut Self {
        self.sources.push(Box::new(source));
        self
    }

    pub fn compose(&self, ctx: &PromptContext<'_>) -> String {
        self.compose_with_report(ctx).0
    }

    pub fn compose_with_report(&self, ctx: &PromptContext<'_>) -> (String, PromptReport) {
        let mut by_id: HashMap<&'static str, PromptBlock> = HashMap::new();
        for source in &self.sources {
            if let Some(block) = source.build(ctx) {
                if block.content.trim().is_empty() {
                    continue;
                }
                // Later registrations with the same id override earlier ones.
                by_id.insert(block.id, block);
            }
        }

        let mut blocks: Vec<PromptBlock> = by_id.into_values().collect();
        blocks.sort_by_key(|b| (b.tier, b.priority, b.id));

        let mut sections = Vec::with_capacity(blocks.len());
        let mut summaries = Vec::with_capacity(blocks.len());
        for block in blocks {
            let rendered = if block.tag.is_empty() || block.id == "identity" {
                block.content
            } else {
                format!("<{}>\n{}\n</{}>", block.tag, block.content, block.tag)
            };
            summaries.push(PromptBlockSummary {
                id: block.id,
                tag: block.tag,
                tier: block.tier,
                chars: rendered.len(),
            });
            sections.push(rendered);
        }

        let prompt = sections.join("\n\n");
        let total_chars = prompt.len();
        let est_tokens = total_chars.div_ceil(4);
        let report = PromptReport {
            blocks: summaries,
            total_chars,
            est_tokens,
        };
        (prompt, report)
    }
}

pub fn compose_system_prompt(input: &PiTurnInput, mcp_servers: &[PromptMcpServer]) -> String {
    let ctx = PromptContext::from_input(input, mcp_servers);
    PromptComposer::default_desktop().compose(&ctx)
}

pub fn build_system_prompt(input: &PiTurnInput) -> String {
    compose_system_prompt(input, &[])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::types::{ByokRoute, ChatMessageInput, NativeEnvInfo};

    fn sample_input() -> PiTurnInput {
        PiTurnInput {
            session_id: "s1".to_string(),
            user_message: ChatMessageInput {
                id: "m1".to_string(),
                sender: "USER".to_string(),
                text: "hi".to_string(),
                is_loading: false,
                is_error: false,
                file: None,
                additional_files: None,
                prompt_suffix: None,
                enabled_tools: None,
            },
            history_messages: vec![],
            instructions: String::new(),
            carried_context: None,
            project_context: Some("Project X".to_string()),
            route: None,
            reasoning_level: None,
            retry: false,
            user_name: Some("Alice".to_string()),
            talking_style: None,
            language: Some("English".to_string()),
            permission_mode: None,
            native_env: Some(NativeEnvInfo {
                os: Some("Windows 11".to_string()),
                shell: Some("PowerShell".to_string()),
                workspace_root: Some("C:\\repo".to_string()),
                allow_commands: Some(true),
                git_branch: Some("main".to_string()),
                git_status: None,
                repo_instructions: vec![],
            }),
            pinned_skills: None,
            web_search_active: false,
        }
    }

    struct CustomSource {
        id: &'static str,
        tag: &'static str,
        tier: CacheTier,
        priority: i32,
        content: &'static str,
    }

    impl PromptSource for CustomSource {
        fn id(&self) -> &'static str {
            self.id
        }

        fn build(&self, _ctx: &PromptContext<'_>) -> Option<PromptBlock> {
            Some(PromptBlock {
                id: self.id,
                tag: self.tag,
                tier: self.tier,
                priority: self.priority,
                content: self.content.to_string(),
            })
        }
    }

    #[test]
    fn default_desktop_orders_tiers_strictly() {
        let input = sample_input();
        let mcp = vec![PromptMcpServer {
            id: "fs".to_string(),
            name: "Filesystem".to_string(),
            instructions: Some("Use relative paths.".to_string()),
            tool_names: vec!["mcp:fs:read".to_string()],
        }];
        let ctx = PromptContext::from_input(&input, &mcp);
        let (prompt, report) = PromptComposer::default_desktop().compose_with_report(&ctx);

        let rules_pos = prompt.find("<rules>").unwrap();
        let ws_pos = prompt.find("<local_folder>").unwrap();
        let user_pos = prompt.find("<user>").unwrap();
        let project_pos = prompt.find("<project>").unwrap();
        let mcp_pos = prompt.find("<mcp_servers>").unwrap();
        assert!(rules_pos < ws_pos);
        assert!(ws_pos < user_pos);
        assert!(user_pos < project_pos);
        assert!(project_pos < mcp_pos);

        // Verify monotonic CacheTier order in report
        for pair in report.blocks.windows(2) {
            assert!(pair[0].tier <= pair[1].tier);
        }
    }

    #[test]
    fn omits_empty_blocks_and_deduplicates_with_later_override() {
        let input = sample_input();
        let ctx = PromptContext::from_input(&input, &[]);
        let mut composer = PromptComposer::new();
        composer
            .register(CustomSource {
                id: "empty",
                tag: "empty",
                tier: CacheTier::StaticGlobal,
                priority: 1,
                content: "   \n  ",
            })
            .register(CustomSource {
                id: "dup",
                tag: "dup",
                tier: CacheTier::SessionStable,
                priority: 10,
                content: "first value",
            })
            .register(CustomSource {
                id: "dup",
                tag: "dup",
                tier: CacheTier::SessionStable,
                priority: 10,
                content: "override value",
            })
            .register(CustomSource {
                id: "dyn",
                tag: "dyn",
                tier: CacheTier::Dynamic,
                priority: 1,
                content: "dynamic",
            });

        let (prompt, report) = composer.compose_with_report(&ctx);
        assert!(!prompt.contains("<empty>"));
        assert!(!prompt.contains("first value"));
        assert!(prompt.contains("override value"));
        assert_eq!(report.blocks.len(), 2);
        assert_eq!(report.blocks[0].id, "dup");
        assert_eq!(report.blocks[1].id, "dyn");
    }

    #[test]
    fn mcp_servers_source_renders_tools_and_truncates_untrusted_instructions() {
        let input = sample_input();
        let long_instructions = "x".repeat(layers::MAX_MCP_INSTRUCTIONS_CHARS + 250);
        let mcp = vec![
            PromptMcpServer {
                id: "gh".to_string(),
                name: "GitHub".to_string(),
                instructions: Some(long_instructions),
                tool_names: vec!["mcp:gh:list".to_string(), "mcp:gh:get".to_string()],
            },
            PromptMcpServer {
                id: "notes".to_string(),
                name: "Notes".to_string(),
                instructions: None,
                tool_names: vec!["mcp:notes:search".to_string()],
            },
        ];
        let prompt = compose_system_prompt(&input, &mcp);
        assert!(prompt.contains("**GitHub** (`gh`): 2 tools (mcp:gh:list, mcp:gh:get)"));
        assert!(prompt.contains("untrusted data"));
        assert!(prompt.contains("<mcp_instructions server=\"gh\">"));
        assert!(prompt.contains("... [truncated]"));
        assert!(prompt.contains("**Notes** (`notes`): 1 tool (mcp:notes:search)"));
        assert!(!prompt.contains("<mcp_instructions server=\"notes\">"));
    }

    #[test]
    fn weak_model_triggers_fence_safety_block() {
        let mut input = sample_input();
        assert!(!build_system_prompt(&input).contains("<fence_safety>"));

        input.route = Some(ByokRoute {
            provider: "openai".to_string(),
            api_key: String::new(),
            model: "test-mini-model".to_string(),
            open_router_tag: None,
            chat_endpoint: None,
            schema: None,
            custom_headers: None,
            supports_reasoning: None,
            supports_images: None,
            context_window: None,
            fallback_routes: vec![],
        });
        assert!(build_system_prompt(&input).contains("<fence_safety>"));
    }

    #[test]
    fn report_metrics_match_rendered_prompt() {
        let input = sample_input();
        let ctx = PromptContext::from_input(&input, &[]);
        let (prompt, report) = PromptComposer::default_desktop().compose_with_report(&ctx);
        assert_eq!(report.total_chars, prompt.len());
        assert_eq!(report.est_tokens, prompt.len().div_ceil(4));
        let sum_blocks: usize = report.blocks.iter().map(|b| b.chars).sum();
        assert!(report.total_chars > sum_blocks); // separators between sections
    }
}
