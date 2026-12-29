use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDescriptor {
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutePlan {
    pub intents: Vec<String>,
    /// Stable prefix (core) + monotonically growing sorted suffix (KV Cache friendly).
    pub allow_tools: Vec<String>,
    /// Long-tail tools hidden from main schema and reachable via `stride_dispatch`.
    pub hidden_tools: Vec<String>,
    /// Compact 1-line-per-tool index for hidden tools (appended after stable system prefix).
    pub compact_index: String,
}

const CORE_TOOLS: &[&str] = &[
    // DSH control-plane, subagent, job, skill & multimodal inspection tools must never be hidden.
    "run_code",
    "exit_plan_mode",
    "ask_user_question",
    "subagent",
    "subagent_fork",
    "wait_agent",
    "list_agents",
    "list_subagent_models",
    "team_task_create",
    "team_task_list",
    "team_task_get",
    "team_task_update",
    "send_message",
    "workflow",
    "skill",
    "read_image",
    "job_list",
    "job_output",
    "job_kill",
    "todo_write",
    "create_goal",
    "get_goal",
    "update_goal",
    "present",
    // Core read/search/edit/shell + stride tools
    "read",
    "glob",
    "grep",
    "write",
    "edit",
    "apply_patch",
    "bash",
    "pwsh",
    "shell",
    "run_command",
    "ops_inspect_local_file",
    "ops_glob",
    "ops_grep",
    "stride_outline",
    "stride_read_symbol",
    "stride_context_pack",
    "stride_batch_read",
    "stride_read_ref",
    "stride_telemetry",
    "stride_dispatch",
];

const WRITE_TOOLS: &[&str] = &[
    "write",
    "edit",
    "apply_patch",
    "ops_write_file",
    "ops_edit_file",
    "ops_replace",
    "ops_copy",
    "ops_move",
    "ops_remove",
    "stride_batch_edit",
];

const SHELL_TOOLS: &[&str] = &["bash", "pwsh", "ops_bash", "shell", "run_command"];
const DOC_TOOLS: &[&str] = &[
    "ops_read_pdf",
    "ops_read_docx",
    "ops_read_table",
    "document_render",
    "document_convert",
    "document_recalculate",
];

fn contains_any(haystack: &str, needles: &[&str]) -> bool {
    needles.iter().any(|n| haystack.contains(n))
}

pub fn slim_description(raw: &str, max_chars: usize) -> String {
    let first_line = raw.lines().next().unwrap_or("").trim();
    let collapsed: String = first_line.split_whitespace().collect::<Vec<_>>().join(" ");
    let limit = max_chars.max(24);
    if collapsed.chars().count() <= limit {
        return collapsed;
    }
    let truncated: String = collapsed.chars().take(limit.saturating_sub(1)).collect();
    format!("{truncated}…")
}

pub fn route_tools(
    user_message: &str,
    available: &[ToolDescriptor],
    already_unlocked: &[String],
) -> RoutePlan {
    let lower = user_message.to_ascii_lowercase();
    let mut intents = Vec::new();
    let mut target_names: HashSet<String> = HashSet::new();

    for &core in CORE_TOOLS {
        target_names.insert(core.to_owned());
    }

    if contains_any(
        &lower,
        &[
            "edit",
            "fix",
            "refactor",
            "implement",
            "write",
            "patch",
            "create",
            "delete",
            "rename",
            "修改",
            "修复",
            "实现",
            "重构",
            "编写",
            "新增",
            "删除",
            "改一下",
        ],
    ) {
        intents.push("code_write".to_owned());
        for &t in WRITE_TOOLS {
            target_names.insert(t.to_owned());
        }
    }

    if contains_any(
        &lower,
        &[
            "test", "build", "cargo", "npm", "pnpm", "vitest", "pytest", "git", "commit", "push",
            "run", "bench", "clippy", "lint", "loop", "cnb", "deploy", "测试", "复测", "验收",
            "构建", "编译", "运行", "提交", "发布", "脚本", "命令", "部署",
        ],
    ) {
        intents.push("shell_test".to_owned());
        for &t in SHELL_TOOLS {
            target_names.insert(t.to_owned());
        }
    }

    if contains_any(
        &lower,
        &[
            ".pdf",
            ".docx",
            ".csv",
            ".tsv",
            ".xlsx",
            "pdf",
            "docx",
            "word",
            "spreadsheet",
            "表格",
            "文档",
        ],
    ) {
        intents.push("docs".to_owned());
        for &t in DOC_TOOLS {
            target_names.insert(t.to_owned());
        }
    }

    let wants_web = contains_any(
        &lower,
        &[
            "http://", "https://", "url", "search", "web", "github", "cnb", "api", "搜索", "网页",
            "接口",
        ],
    );
    if wants_web {
        intents.push("web".to_owned());
    }

    // Match long-tail/MCP tools directly by name token in the user message for zero-turn activation.
    for desc in available {
        let name_lower = desc.name.to_ascii_lowercase();
        if wants_web
            && (name_lower.starts_with("web_")
                || name_lower.starts_with("anysearch")
                || name_lower.contains("search")
                || name_lower.contains("fetch"))
        {
            target_names.insert(desc.name.clone());
            continue;
        }
        // Match explicit prefix/namespace tokens (len >= 4) mentioned in user prompt.
        let tokens: Vec<&str> = name_lower
            .split(['_', '-', '.'])
            .filter(|tok| {
                tok.len() >= 4
                    && !matches!(
                        *tok,
                        "tool"
                            | "list"
                            | "read"
                            | "get"
                            | "set"
                            | "open"
                            | "close"
                            | "edit"
                            | "view"
                            | "create"
                            | "update"
                            | "delete"
                            | "remove"
                            | "enter"
                            | "exit"
                            | "send"
                            | "status"
                            | "tree"
                            | "pull"
                            | "reply"
                            | "tasks"
                            | "event"
                            | "code"
                    )
            })
            .collect();
        if tokens.iter().any(|tok| lower.contains(tok)) {
            target_names.insert(desc.name.clone());
        }
    }

    // Monotonic union: never drop already-unlocked tools inside the same session (preserves KV Cache).
    let unlocked_set: HashSet<&str> = already_unlocked.iter().map(String::as_str).collect();
    let core_set: HashSet<&str> = CORE_TOOLS.iter().copied().collect();

    let mut core_present: BTreeSet<String> = BTreeSet::new();
    let mut suffix_present: BTreeSet<String> = BTreeSet::new();
    let mut hidden_entries: Vec<(&str, String)> = Vec::new();

    for desc in available {
        if core_set.contains(desc.name.as_str()) {
            core_present.insert(desc.name.clone());
        } else if target_names.contains(&desc.name) || unlocked_set.contains(desc.name.as_str()) {
            suffix_present.insert(desc.name.clone());
        } else {
            hidden_entries.push((desc.name.as_str(), slim_description(&desc.description, 88)));
        }
    }

    hidden_entries.sort_by(|a, b| a.0.cmp(b.0));

    let mut allow_tools: Vec<String> = core_present.into_iter().collect();
    allow_tools.extend(suffix_present);

    let hidden_tools: Vec<String> = hidden_entries
        .iter()
        .map(|(n, _)| (*n).to_owned())
        .collect();
    let compact_index = if hidden_entries.is_empty() {
        String::new()
    } else {
        let mut lines = Vec::with_capacity(hidden_entries.len() + 1);
        lines.push(
            "Long-tail tools (invoke directly in this turn via stride_dispatch({ name, args })):"
                .to_owned(),
        );
        for (tool_name, desc) in hidden_entries {
            lines.push(format!("- {tool_name}: {desc}"));
        }
        lines.join("\n")
    };

    if intents.is_empty() {
        intents.push("code_read".to_owned());
    }

    RoutePlan {
        intents,
        allow_tools,
        hidden_tools,
        compact_index,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_zero_turn_and_preserves_monotonic_unlock() {
        let tools = vec![
            ToolDescriptor {
                name: "read".into(),
                description: "Read file".into(),
            },
            ToolDescriptor {
                name: "ops_bash".into(),
                description: "Run shell".into(),
            },
            ToolDescriptor {
                name: "ops_read_pdf".into(),
                description: "Read PDF".into(),
            },
            ToolDescriptor {
                name: "jira_create_ticket".into(),
                description: "Create Jira ticket".into(),
            },
            ToolDescriptor {
                name: "slack_post_message".into(),
                description: "Post to Slack".into(),
            },
        ];

        let r1 = route_tools("帮我运行 cargo test 看看报错", &tools, &[]);
        assert!(r1.allow_tools.contains(&"read".to_owned()));
        assert!(r1.allow_tools.contains(&"ops_bash".to_owned()));
        assert!(!r1.allow_tools.contains(&"jira_create_ticket".to_owned()));
        assert!(r1.hidden_tools.contains(&"jira_create_ticket".to_owned()));
        assert!(
            r1.compact_index
                .contains("- jira_create_ticket: Create Jira ticket")
        );

        // Turn 2 mentions Jira: ops_bash stays unlocked monotonically, jira unlocks immediately
        let r2 = route_tools(
            "Create a jira ticket for this failure",
            &tools,
            &r1.allow_tools,
        );
        assert!(r2.allow_tools.contains(&"ops_bash".to_owned()));
        assert!(r2.allow_tools.contains(&"jira_create_ticket".to_owned()));
        assert!(r2.hidden_tools.contains(&"slack_post_message".to_owned()));
    }

    #[test]
    fn pins_builtin_execution_and_editing_tools_on_report_prompt() {
        let tools = vec![
            ToolDescriptor {
                name: "pwsh".into(),
                description: "Run PowerShell".into(),
            },
            ToolDescriptor {
                name: "bash".into(),
                description: "Run bash".into(),
            },
            ToolDescriptor {
                name: "write".into(),
                description: "Write file".into(),
            },
            ToolDescriptor {
                name: "edit".into(),
                description: "Edit file".into(),
            },
            ToolDescriptor {
                name: "apply_patch".into(),
                description: "Patch file".into(),
            },
            ToolDescriptor {
                name: "jira_create_ticket".into(),
                description: "Create Jira ticket".into(),
            },
        ];
        let plan = route_tools("写一份报告给用户", &tools, &[]);
        for core in ["pwsh", "bash", "write", "edit", "apply_patch"] {
            assert!(
                plan.allow_tools.contains(&core.to_owned()),
                "core tool {core} should stay visible"
            );
            assert!(!plan.hidden_tools.contains(&core.to_owned()));
        }
        assert!(plan.hidden_tools.contains(&"jira_create_ticket".to_owned()));
    }

    #[test]
    fn ignores_generic_action_verbs_so_edit_or_open_prompts_keep_schedule_and_terminal_hidden() {
        let tools = vec![
            ToolDescriptor {
                name: "read".into(),
                description: "Read file".into(),
            },
            ToolDescriptor {
                name: "edit".into(),
                description: "Edit file".into(),
            },
            ToolDescriptor {
                name: "schedule_edit".into(),
                description: "Edit scheduled reminder".into(),
            },
            ToolDescriptor {
                name: "terminal_open".into(),
                description: "Open persistent terminal".into(),
            },
        ];
        let plan = route_tools(
            "This session opened in workspace: please edit src/sample.ts and update code",
            &tools,
            &[],
        );
        assert!(plan.hidden_tools.contains(&"schedule_edit".to_owned()));
        assert!(plan.hidden_tools.contains(&"terminal_open".to_owned()));

        let unlocked = route_tools(
            "Open a persistent terminal and check schedule reminders",
            &tools,
            &[],
        );
        assert!(unlocked.allow_tools.contains(&"schedule_edit".to_owned()));
        assert!(unlocked.allow_tools.contains(&"terminal_open".to_owned()));
    }
}
