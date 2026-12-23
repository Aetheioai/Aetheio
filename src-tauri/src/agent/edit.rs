use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditTier {
    Exact,
    Fuzzy,
    StrippedLineNumbers,
    IndentFlexible,
}

impl EditTier {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::Fuzzy => "fuzzy",
            Self::StrippedLineNumbers => "stripped-line-numbers",
            Self::IndentFlexible => "indent-flexible",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SingleEdit {
    pub old_text: String,
    pub new_text: String,
    pub replace_all: bool,
}

#[derive(Debug, Clone)]
struct MatchSpan {
    start: usize,
    end: usize,
    replacement: String,
    tier: EditTier,
}

#[derive(Debug, Clone)]
pub struct EditOutcome {
    pub new_content: String,
    pub diff: String,
    pub tiers: Vec<EditTier>,
    pub replacements: usize,
}

fn strip_bom(text: &str) -> (&str, &str) {
    if let Some(rest) = text.strip_prefix('\u{FEFF}') {
        ("\u{FEFF}", rest)
    } else {
        ("", text)
    }
}

fn detect_eol(text: &str) -> &'static str {
    let mut crlf_count = 0usize;
    let mut lf_count = 0usize;
    let bytes = text.as_bytes();
    let mut i = 0;
    let mut lines_seen = 0usize;
    while i < bytes.len() && lines_seen < 200 {
        if bytes[i] == b'\n' {
            if i > 0 && bytes[i - 1] == b'\r' {
                crlf_count += 1;
            } else {
                lf_count += 1;
            }
            lines_seen += 1;
        }
        i += 1;
    }
    if crlf_count > lf_count {
        "\r\n"
    } else {
        "\n"
    }
}

fn normalize_lf(text: &str) -> String {
    text.replace("\r\n", "\n")
}

fn normalize_fuzzy_char(c: char) -> char {
    match c {
        '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => '\'',
        '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' => '"',
        '\u{2010}' | '\u{2011}' | '\u{2012}' | '\u{2013}' | '\u{2014}' | '\u{2015}' | '\u{2212}' => '-',
        '\u{00A0}' | '\u{2002}'..='\u{200A}' | '\u{202F}' | '\u{205F}' | '\u{3000}' => ' ',
        other => other,
    }
}

/// Normalizes a single line (no `\n`) and returns `(normalized, byte_offsets_for_each_char_plus_end)`.
fn normalize_fuzzy_line_with_offsets(line: &str) -> (String, Vec<usize>) {
    let trimmed = line.trim_end();
    let mut norm = String::with_capacity(trimmed.len());
    let mut offsets = Vec::with_capacity(trimmed.chars().count() + 1);
    for (byte_idx, ch) in trimmed.char_indices() {
        offsets.push(byte_idx);
        norm.push(normalize_fuzzy_char(ch));
    }
    offsets.push(trimmed.len());
    (norm, offsets)
}

fn normalize_fuzzy_text(text: &str) -> String {
    text.split('\n')
        .map(|line| {
            let trimmed = line.trim_end();
            trimmed.chars().map(normalize_fuzzy_char).collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn line_of_offset(content: &str, byte_index: usize) -> usize {
    let limit = byte_index.min(content.len());
    content[..limit].bytes().filter(|&b| b == b'\n').count() + 1
}

fn find_all_exact(haystack: &str, needle: &str) -> Vec<usize> {
    if needle.is_empty() {
        return Vec::new();
    }
    let mut hits = Vec::new();
    let mut pos = 0;
    while pos <= haystack.len().saturating_sub(needle.len()) {
        match haystack[pos..].find(needle) {
            Some(rel) => {
                let abs = pos + rel;
                hits.push(abs);
                pos = abs + needle.len().max(1);
            }
            None => break,
        }
    }
    hits
}

fn compute_line_starts(file_lines: &[&str]) -> Vec<usize> {
    let mut starts = Vec::with_capacity(file_lines.len());
    let mut cursor = 0;
    for line in file_lines {
        starts.push(cursor);
        cursor += line.len() + 1;
    }
    starts
}

fn find_fuzzy_spans(content: &str, old_text: &str) -> Vec<(usize, usize)> {
    let norm_needle = normalize_fuzzy_text(old_text);
    if norm_needle.is_empty() {
        return Vec::new();
    }
    let file_lines: Vec<&str> = content.split('\n').collect();
    let norm_lines: Vec<(String, Vec<usize>)> = file_lines
        .iter()
        .map(|l| normalize_fuzzy_line_with_offsets(l))
        .collect();
    let needle_lines: Vec<&str> = norm_needle.split('\n').collect();
    let line_starts = compute_line_starts(&file_lines);

    let mut spans = Vec::new();
    let raw_needle_single = (needle_lines.len() == 1).then(|| old_text.trim_end());
    if needle_lines.len() == 1 {
        let target = needle_lines[0];
        if target.is_empty() {
            return spans;
        }
        let target_chars = target.chars().count();
        let raw_cmp = raw_needle_single.unwrap_or(target);
        for (i, (norm_line, offsets)) in norm_lines.iter().enumerate() {
            let raw_line = file_lines[i];
            let mut search_byte = 0;
            while search_byte <= norm_line.len().saturating_sub(target.len()) {
                let Some(rel) = norm_line[search_byte..].find(target) else {
                    break;
                };
                let match_byte_start = search_byte + rel;
                let char_start = norm_line[..match_byte_start].chars().count();
                let char_end = char_start + target_chars;
                if char_end < offsets.len() {
                    let start = line_starts[i] + offsets[char_start];
                    let end = line_starts[i] + offsets[char_end];
                    let raw_slice = &raw_line[offsets[char_start]..offsets[char_end]];
                    // Guard against short fuzzy substitutions (e.g. a lone smart dash/quote).
                    let is_whole_line = target == norm_line.as_str();
                    if raw_slice == raw_cmp || is_whole_line || target_chars >= 4 {
                        spans.push((start, end));
                    }
                }
                search_byte = match_byte_start + target.len().max(1);
            }
        }
        return spans;
    }

    let m = needle_lines.len();
    if file_lines.len() < m {
        return spans;
    }
    for i in 0..=(file_lines.len() - m) {
        if !norm_lines[i].0.ends_with(needle_lines[0]) {
            continue;
        }
        let mut middle_ok = true;
        for k in 1..(m - 1) {
            if norm_lines[i + k].0 != needle_lines[k] {
                middle_ok = false;
                break;
            }
        }
        if !middle_ok {
            continue;
        }
        if !norm_lines[i + m - 1].0.starts_with(needle_lines[m - 1]) {
            continue;
        }
        let first_char_start = norm_lines[i].0.chars().count() - needle_lines[0].chars().count();
        let last_char_end = needle_lines[m - 1].chars().count();
        let start = if needle_lines[0].is_empty() {
            line_starts[i] + file_lines[i].len()
        } else {
            line_starts[i] + norm_lines[i].1[first_char_start]
        };
        let end = line_starts[i + m - 1] + norm_lines[i + m - 1].1[last_char_end];
        spans.push((start, end));
    }
    spans
}

fn strip_line_prefix(line: &str) -> Option<&str> {
    let trimmed_start = line.trim_start_matches([' ', '\t']);
    let digits_len = trimmed_start
        .bytes()
        .take_while(|b| b.is_ascii_digit())
        .count();
    if digits_len == 0 {
        return None;
    }
    let after_digits = &trimmed_start[digits_len..];
    let after_ws = after_digits.trim_start_matches([' ', '\t']);
    let rest = if let Some(r) = after_ws.strip_prefix("->") {
        r
    } else if let Some(r) = after_ws.strip_prefix(':') {
        r
    } else if let Some(r) = after_ws.strip_prefix('|') {
        r
    } else {
        after_ws.strip_prefix('→')?
    };
    Some(rest.strip_prefix(' ').or_else(|| rest.strip_prefix('\t')).unwrap_or(rest))
}

fn maybe_strip_line_prefixes(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.split('\n').collect();
    let non_empty: Vec<&&str> = lines.iter().filter(|l| !l.trim().is_empty()).collect();
    if non_empty.is_empty() {
        return None;
    }
    if !non_empty.iter().all(|l| strip_line_prefix(l).is_some()) {
        return None;
    }
    Some(
        lines
            .iter()
            .map(|l| {
                if l.trim().is_empty() {
                    ""
                } else {
                    strip_line_prefix(l).unwrap_or(l)
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

fn leading_indent(line: &str) -> &str {
    let len = line.bytes().take_while(|&b| b == b' ' || b == b'\t').count();
    &line[..len]
}

fn reindent_replacement(old_text: &str, new_text: &str, matched_block: &str) -> String {
    let old_first = old_text.split('\n').find(|l| !l.trim().is_empty()).unwrap_or("");
    let file_first = matched_block
        .split('\n')
        .find(|l| !l.trim().is_empty())
        .unwrap_or("");
    let old_indent = leading_indent(old_first);
    let file_indent = leading_indent(file_first);
    if old_indent == file_indent {
        return new_text.to_string();
    }
    let old_uses_tabs = old_indent.contains('\t');
    let file_uses_tabs = file_indent.contains('\t');
    let remap_inner_unit = |rest: &str| -> String {
        if old_uses_tabs == file_uses_tabs {
            return rest.to_string();
        }
        let unit = leading_indent(rest);
        let tail = &rest[unit.len()..];
        if old_uses_tabs && !file_uses_tabs {
            format!("{}{tail}", unit.replace('\t', "    "))
        } else {
            format!("{}{tail}", unit.replace("    ", "\t"))
        }
    };
    new_text
        .split('\n')
        .map(|line| {
            if line.trim().is_empty() {
                String::new()
            } else if !old_indent.is_empty() && line.starts_with(old_indent) {
                let inner = remap_inner_unit(&line[old_indent.len()..]);
                format!("{file_indent}{inner}")
            } else if old_indent.is_empty() && !file_indent.is_empty() {
                format!("{file_indent}{line}")
            } else {
                let line_indent = leading_indent(line);
                if line_indent.len() < old_indent.len() && old_indent.starts_with(line_indent) {
                    let dedent = old_indent.len() - line_indent.len();
                    let next_len = file_indent.len().saturating_sub(dedent);
                    let mut cut = next_len;
                    while cut > 0 && !file_indent.is_char_boundary(cut) {
                        cut -= 1;
                    }
                    format!("{}{}", &file_indent[..cut], &line[line_indent.len()..])
                } else {
                    line.to_string()
                }
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn find_indent_flexible_spans(content: &str, old_text: &str, new_text: &str) -> Vec<MatchSpan> {
    let file_lines: Vec<&str> = content.split('\n').collect();
    let needle_lines: Vec<&str> = old_text.split('\n').collect();
    let meaningful_chars: usize = needle_lines.iter().map(|l| l.trim().chars().count()).sum();
    if (needle_lines.len() == 1 && meaningful_chars < 12) || meaningful_chars == 0 {
        return Vec::new();
    }
    if file_lines.len() < needle_lines.len() {
        return Vec::new();
    }

    let trimmed_file: Vec<String> = file_lines
        .iter()
        .map(|l| normalize_fuzzy_text(l).trim().to_string())
        .collect();
    let trimmed_needle: Vec<String> = needle_lines
        .iter()
        .map(|l| normalize_fuzzy_text(l).trim().to_string())
        .collect();
    let line_starts = compute_line_starts(&file_lines);

    let mut spans = Vec::new();
    let m = trimmed_needle.len();
    for i in 0..=(trimmed_file.len() - m) {
        let mut ok = true;
        for k in 0..m {
            if trimmed_file[i + k] != trimmed_needle[k] {
                ok = false;
                break;
            }
        }
        if !ok {
            continue;
        }
        let start = line_starts[i];
        let end = line_starts[i + m - 1] + file_lines[i + m - 1].len();
        let matched_block = &content[start..end];
        spans.push(MatchSpan {
            start,
            end,
            replacement: reindent_replacement(old_text, new_text, matched_block),
            tier: EditTier::IndentFlexible,
        });
    }
    spans
}

fn tokenize_lower(text: &str) -> HashSet<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|tok| tok.len() >= 2)
        .map(|s| s.to_string())
        .collect()
}

pub fn closest_excerpt(content: &str, old_text: &str) -> String {
    let file_lines: Vec<&str> = content.split('\n').collect();
    if file_lines.is_empty() {
        return String::new();
    }
    let query_lines: Vec<String> = old_text
        .split('\n')
        .map(|l| l.trim().to_string())
        .filter(|l| l.chars().count() >= 3)
        .collect();
    if query_lines.is_empty() {
        return String::new();
    }

    let query_tokens = tokenize_lower(&query_lines.join(" "));
    let anchor = query_lines
        .iter()
        .max_by_key(|l| l.len())
        .map(|l| l.to_lowercase())
        .unwrap_or_default();

    let mut best_line: Option<usize> = None;
    let mut best_score = 0.0_f64;

    for (i, line) in file_lines.iter().enumerate() {
        let trimmed = line.trim().to_lowercase();
        if trimmed.is_empty() {
            continue;
        }
        let mut score = 0.0_f64;
        if !anchor.is_empty() && (trimmed.contains(&anchor) || anchor.contains(&trimmed)) {
            let min_len = trimmed.len().min(anchor.len()) as f64;
            let max_len = trimmed.len().max(anchor.len()).max(1) as f64;
            score += 10.0 + (min_len / max_len);
        }
        let line_tokens = tokenize_lower(&trimmed);
        let shared = line_tokens.iter().filter(|t| query_tokens.contains(*t)).count();
        if !query_tokens.is_empty() && shared > 0 {
            let denom = query_tokens.len().max(line_tokens.len()) as f64;
            score += (shared as f64 / denom) * 5.0;
        }
        if score > best_score {
            best_score = score;
            best_line = Some(i);
        }
    }

    let Some(best_idx) = best_line else {
        return String::new();
    };
    if best_score < 1.2 {
        return String::new();
    }

    let radius = (query_lines.len().div_ceil(2) + 1).clamp(2, 6);
    let from = best_idx.saturating_sub(radius);
    let to = (file_lines.len() - 1).min(best_idx + radius + query_lines.len().min(4));
    let snippet = (from..=to)
        .map(|idx| format!("{}: {}", idx + 1, file_lines[idx]))
        .collect::<Vec<_>>()
        .join("\n");
    format!("\nClosest lines in file (lines {}-{}):\n{snippet}", from + 1, to + 1)
}

fn resolve_matches_for_edit(
    content: &str,
    edit: &SingleEdit,
    display_path: &str,
    label: &str,
) -> Result<Vec<MatchSpan>, String> {
    let old_text = normalize_lf(&edit.old_text);
    let new_text = normalize_lf(&edit.new_text);

    if old_text.is_empty() {
        return Err(format!(
            "{label} has an empty old_text for {display_path}. Provide the exact existing text to replace, or use write_file."
        ));
    }

    let exact_hits = find_all_exact(content, &old_text);
    if !exact_hits.is_empty() {
        if !edit.replace_all && exact_hits.len() > 1 {
            let lines = exact_hits
                .iter()
                .take(8)
                .map(|&pos| line_of_offset(content, pos).to_string())
                .collect::<Vec<_>>()
                .join(", ");
            let suffix = if exact_hits.len() > 8 { ", …" } else { "" };
            return Err(format!(
                "Found {} occurrences of old_text in {display_path} (lines {lines}{suffix}). Include more surrounding context to make the match unique, or pass \"replace_all\": true to replace all occurrences.",
                exact_hits.len()
            ));
        }
        return Ok(exact_hits
            .into_iter()
            .map(|start| MatchSpan {
                start,
                end: start + old_text.len(),
                replacement: new_text.clone(),
                tier: EditTier::Exact,
            })
            .collect());
    }

    let fuzzy_hits = find_fuzzy_spans(content, &old_text);
    if !fuzzy_hits.is_empty() {
        if !edit.replace_all && fuzzy_hits.len() > 1 {
            let lines = fuzzy_hits
                .iter()
                .take(8)
                .map(|&(start, _)| line_of_offset(content, start).to_string())
                .collect::<Vec<_>>()
                .join(", ");
            let suffix = if fuzzy_hits.len() > 8 { ", …" } else { "" };
            return Err(format!(
                "Found {} occurrences of old_text in {display_path} (lines {lines}{suffix}). Include more surrounding context to make the match unique, or pass \"replace_all\": true to replace all occurrences.",
                fuzzy_hits.len()
            ));
        }
        return Ok(fuzzy_hits
            .into_iter()
            .map(|(start, end)| MatchSpan {
                start,
                end,
                replacement: new_text.clone(),
                tier: EditTier::Fuzzy,
            })
            .collect());
    }

    if let Some(stripped_old) = maybe_strip_line_prefixes(&old_text) {
        if stripped_old != old_text {
            let stripped_new = maybe_strip_line_prefixes(&new_text).unwrap_or_else(|| new_text.clone());
            let stripped_hits = find_all_exact(content, &stripped_old);
            if stripped_hits.len() == 1 || (edit.replace_all && !stripped_hits.is_empty()) {
                return Ok(stripped_hits
                    .into_iter()
                    .map(|start| MatchSpan {
                        start,
                        end: start + stripped_old.len(),
                        replacement: stripped_new.clone(),
                        tier: EditTier::StrippedLineNumbers,
                    })
                    .collect());
            }
        }
    }

    let indent_hits = find_indent_flexible_spans(content, &old_text, &new_text);
    if indent_hits.len() == 1 || (edit.replace_all && !indent_hits.is_empty()) {
        return Ok(indent_hits);
    }
    if indent_hits.len() > 1 {
        let lines = indent_hits
            .iter()
            .take(8)
            .map(|span| line_of_offset(content, span.start).to_string())
            .collect::<Vec<_>>()
            .join(", ");
        return Err(format!(
            "Found {} indentation-similar matches for old_text in {display_path} (lines {lines}). Include more surrounding context with exact indentation, or pass \"replace_all\": true.",
            indent_hits.len()
        ));
    }

    let excerpt = closest_excerpt(content, &old_text);
    Err(format!(
        "Could not find old_text in {display_path}. Verify whitespace and current file contents before retrying.{excerpt}"
    ))
}

pub fn build_compact_diff(before: &str, after: &str) -> String {
    let a: Vec<&str> = before.split('\n').collect();
    let b: Vec<&str> = after.split('\n').collect();
    let mut start = 0;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }
    let mut end_a = a.len() as isize - 1;
    let mut end_b = b.len() as isize - 1;
    while end_a >= start as isize
        && end_b >= start as isize
        && a[end_a as usize] == b[end_b as usize]
    {
        end_a -= 1;
        end_b -= 1;
    }

    let mut lines = Vec::new();
    let ctx_start = start.saturating_sub(1);
    for (i, line) in a.iter().enumerate().take(start).skip(ctx_start) {
        lines.push(format!("  {}: {}", i + 1, line));
    }
    let max_shown = 20;
    let mut i = start as isize;
    let mut shown_del = 0usize;
    while i <= end_a && lines.len() < max_shown {
        lines.push(format!("- {}: {}", i + 1, a[i as usize]));
        shown_del += 1;
        i += 1;
    }
    let mut j = start as isize;
    let mut shown_add = 0usize;
    while j <= end_b && lines.len() < max_shown + 16 {
        lines.push(format!("+ {}: {}", j + 1, b[j as usize]));
        shown_add += 1;
        j += 1;
    }
    let total_del = (end_a - start as isize + 1).max(0) as usize;
    let total_add = (end_b - start as isize + 1).max(0) as usize;
    let omitted_del = total_del.saturating_sub(shown_del);
    let omitted_add = total_add.saturating_sub(shown_add);
    if omitted_del > 0 || omitted_add > 0 {
        let last_line = (end_a.max(end_b) + 1).max(start as isize + 1);
        lines.push(format!(
            "  ... ({omitted_del} deleted, {omitted_add} added/intermediate lines omitted; changes span lines {}-{last_line})",
            start + 1
        ));
    }
    let ctx_end = ((b.len() as isize) - 1).min(end_b + 1);
    let mut k = end_b + 1;
    while k <= ctx_end {
        lines.push(format!("  {}: {}", k + 1, b[k as usize]));
        k += 1;
    }
    lines.join("\n")
}

pub fn count_line_diff(before: &str, after: &str) -> (usize, usize) {
    let a: Vec<&str> = if before.is_empty() {
        Vec::new()
    } else {
        before.split('\n').collect()
    };
    let b: Vec<&str> = if after.is_empty() {
        Vec::new()
    } else {
        after.split('\n').collect()
    };
    let mut start = 0;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }
    let mut end_a = a.len();
    let mut end_b = b.len();
    while end_a > start && end_b > start && a[end_a - 1] == b[end_b - 1] {
        end_a -= 1;
        end_b -= 1;
    }
    (end_b - start, end_a - start)
}

pub fn resilient_edit(
    raw_content: &str,
    edits: &[SingleEdit],
    display_path: &str,
) -> Result<EditOutcome, String> {
    if edits.is_empty() {
        return Err("edit_file requires old_text and new_text (or a non-empty edits array).".to_string());
    }
    let (bom, body) = strip_bom(raw_content);
    let eol = detect_eol(body);
    let original_lf = normalize_lf(body);
    let mut working = original_lf.clone();
    let mut tiers = Vec::new();
    let mut replacements = 0usize;

    for (idx, edit) in edits.iter().enumerate() {
        let label = if edits.len() > 1 {
            format!("Edit #{}", idx + 1)
        } else {
            "edit_file".to_string()
        };
        let effective_edit = if !bom.is_empty() {
            SingleEdit {
                old_text: edit.old_text.strip_prefix('\u{FEFF}').unwrap_or(&edit.old_text).to_string(),
                new_text: edit.new_text.strip_prefix('\u{FEFF}').unwrap_or(&edit.new_text).to_string(),
                replace_all: edit.replace_all,
            }
        } else {
            edit.clone()
        };
        let mut spans = resolve_matches_for_edit(&working, &effective_edit, display_path, &label)?;
        spans.sort_by_key(|s| s.start);
        for pair in spans.windows(2) {
            if pair[1].start < pair[0].end {
                return Err(format!(
                    "{label} matched overlapping regions in {display_path}. Narrow the old_text."
                ));
            }
        }
        // Apply from back to front so earlier byte offsets stay valid.
        for span in spans.iter().rev() {
            working.replace_range(span.start..span.end, &span.replacement);
            replacements += 1;
            if !tiers.contains(&span.tier) {
                tiers.push(span.tier);
            }
        }
    }

    if working == original_lf {
        return Err(format!(
            "No changes made to {display_path}: replacement text is identical to existing text."
        ));
    }

    let final_body = if eol == "\r\n" {
        working.replace('\n', "\r\n")
    } else {
        working.clone()
    };
    let diff = build_compact_diff(&original_lf, &working);
    Ok(EditOutcome {
        new_content: format!("{bom}{final_body}"),
        diff,
        tiers,
        replacements,
    })
}

// ── apply_patch ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PatchLineOp {
    Context,
    Remove,
    Add,
}

#[derive(Debug, Clone)]
pub struct PatchLine {
    pub op: PatchLineOp,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct PatchHunk {
    pub context_header: Option<String>,
    pub lines: Vec<PatchLine>,
}

#[derive(Debug, Clone)]
pub enum PatchOperation {
    Add {
        path: String,
        content: String,
    },
    Delete {
        path: String,
    },
    Update {
        path: String,
        move_to: Option<String>,
        hunks: Vec<PatchHunk>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedPatchFile {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub kind: String,
    pub additions: usize,
    pub deletions: usize,
}

fn is_patch_header(line: &str) -> bool {
    line.starts_with("*** Add File: ")
        || line.starts_with("*** Delete File: ")
        || line.starts_with("*** Update File: ")
        || line.starts_with("*** Move to: ")
        || line.trim() == "*** End Patch"
        || line.trim() == "*** Begin Patch"
}

pub fn parse_patch(raw_patch: &str) -> Result<Vec<PatchOperation>, String> {
    let text = normalize_lf(raw_patch).trim().to_string();
    let raw_lines: Vec<&str> = text.split('\n').collect();
    let Some(start_idx) = raw_lines.iter().position(|l| l.trim() == "*** Begin Patch") else {
        return Err("Invalid patch: missing \"*** Begin Patch\" header.".to_string());
    };
    let Some(end_idx) = raw_lines
        .iter()
        .enumerate()
        .skip(start_idx + 1)
        .find(|(_, l)| l.trim() == "*** End Patch")
        .map(|(i, _)| i)
    else {
        return Err("Invalid patch: missing \"*** End Patch\" footer.".to_string());
    };

    let lines = &raw_lines[(start_idx + 1)..end_idx];
    let mut ops = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];
        if line.trim().is_empty() {
            i += 1;
            continue;
        }
        if let Some(rest) = line.strip_prefix("*** Add File: ") {
            let target_path = rest.trim().to_string();
            if target_path.is_empty() {
                return Err("Invalid patch: empty path in \"*** Add File:\".".to_string());
            }
            i += 1;
            let mut body_lines = Vec::new();
            while i < lines.len() && !is_patch_header(lines[i]) {
                let cur = lines[i];
                body_lines.push(cur.strip_prefix('+').unwrap_or(cur));
                i += 1;
            }
            ops.push(PatchOperation::Add {
                path: target_path,
                content: body_lines.join("\n"),
            });
            continue;
        }
        if let Some(rest) = line.strip_prefix("*** Delete File: ") {
            let target_path = rest.trim().to_string();
            if target_path.is_empty() {
                return Err("Invalid patch: empty path in \"*** Delete File:\".".to_string());
            }
            ops.push(PatchOperation::Delete { path: target_path });
            i += 1;
            continue;
        }
        if let Some(rest) = line.strip_prefix("*** Update File: ") {
            let target_path = rest.trim().to_string();
            if target_path.is_empty() {
                return Err("Invalid patch: empty path in \"*** Update File:\".".to_string());
            }
            i += 1;
            let mut move_to = None;
            if i < lines.len() {
                if let Some(dest) = lines[i].strip_prefix("*** Move to: ") {
                    move_to = Some(dest.trim().to_string());
                    i += 1;
                }
            }
            let mut hunks: Vec<PatchHunk> = Vec::new();
            while i < lines.len() && !is_patch_header(lines[i]) {
                let cur = lines[i];
                if let Some(header) = cur.strip_prefix("@@") {
                    let trimmed_h = header.trim();
                    hunks.push(PatchHunk {
                        context_header: if trimmed_h.is_empty() {
                            None
                        } else {
                            Some(trimmed_h.to_string())
                        },
                        lines: Vec::new(),
                    });
                    i += 1;
                    continue;
                }
                if cur == "\\ No newline at end of file" {
                    i += 1;
                    continue;
                }
                if hunks.is_empty() {
                    hunks.push(PatchHunk {
                        context_header: None,
                        lines: Vec::new(),
                    });
                }
                let Some(current_hunk) = hunks.last_mut() else {
                    return Err("Internal error: missing patch hunk".to_string());
                };
                if let Some(added) = cur.strip_prefix('+') {
                    current_hunk.lines.push(PatchLine {
                        op: PatchLineOp::Add,
                        text: added.to_string(),
                    });
                } else if let Some(removed) = cur.strip_prefix('-') {
                    current_hunk.lines.push(PatchLine {
                        op: PatchLineOp::Remove,
                        text: removed.to_string(),
                    });
                } else if let Some(ctx) = cur.strip_prefix(' ') {
                    current_hunk.lines.push(PatchLine {
                        op: PatchLineOp::Context,
                        text: ctx.to_string(),
                    });
                } else {
                    current_hunk.lines.push(PatchLine {
                        op: PatchLineOp::Context,
                        text: cur.to_string(),
                    });
                }
                i += 1;
            }
            if hunks.is_empty() && move_to.is_none() {
                return Err(format!(
                    "Invalid patch: \"*** Update File: {target_path}\" has no hunks."
                ));
            }
            ops.push(PatchOperation::Update {
                path: target_path,
                move_to,
                hunks,
            });
            continue;
        }
        return Err(format!(
            "Unexpected patch directive at line {}: {line}",
            i + 1
        ));
    }

    if ops.is_empty() {
        return Err("Patch contains no file operations.".to_string());
    }
    Ok(ops)
}

#[derive(Clone, Copy)]
enum SeqMode {
    Exact,
    Loose,
    Trimmed,
}

fn normalize_loose(line: &str) -> String {
    line.trim_end()
        .chars()
        .map(normalize_fuzzy_char)
        .collect()
}

fn find_sequence(
    file_lines: &[String],
    needle: &[String],
    search_from: usize,
    mode: SeqMode,
) -> Option<usize> {
    if needle.is_empty() {
        return Some(search_from.min(file_lines.len()));
    }
    if file_lines.len() < needle.len() {
        return None;
    }
    let cmp = |a: &str, b: &str| match mode {
        SeqMode::Exact => a == b,
        SeqMode::Loose => normalize_loose(a) == normalize_loose(b),
        SeqMode::Trimmed => normalize_loose(a).trim() == normalize_loose(b).trim(),
    };
    let matches_at = |start: usize| -> bool {
        (0..needle.len()).all(|k| cmp(&file_lines[start + k], &needle[k]))
    };

    let max_start = file_lines.len() - needle.len();
    for start in search_from.min(max_start + 1)..=max_start {
        if matches_at(start) {
            return Some(start);
        }
    }
    if search_from > 0 {
        for start in 0..search_from.min(max_start + 1) {
            if matches_at(start) {
                return Some(start);
            }
        }
    }
    None
}

pub fn apply_hunks_to_content(
    original_lf: &str,
    hunks: &[PatchHunk],
    file_path: &str,
) -> Result<String, String> {
    let trailing_newline = original_lf.ends_with('\n');
    let mut file_lines: Vec<String> = if original_lf.is_empty() {
        Vec::new()
    } else {
        let mut lines: Vec<String> = original_lf.split('\n').map(|s| s.to_string()).collect();
        if trailing_newline && lines.last().is_some_and(|l| l.is_empty()) {
            lines.pop();
        }
        lines
    };

    let mut cursor = 0usize;
    for (h_idx, hunk) in hunks.iter().enumerate() {
        let mut search_from = cursor;
        let mut anchor_found = true;
        if let Some(ref header) = hunk.context_header {
            let anchor = header.split("@@").next().unwrap_or("").trim();
            if !anchor.is_empty() {
                if let Some(pos) = file_lines
                    .iter()
                    .enumerate()
                    .skip(cursor)
                    .find(|(_, line)| line.contains(anchor))
                    .map(|(idx, _)| idx)
                {
                    search_from = pos;
                } else {
                    anchor_found = false;
                }
            }
        }

        let expected: Vec<String> = hunk
            .lines
            .iter()
            .filter(|e| matches!(e.op, PatchLineOp::Context | PatchLineOp::Remove))
            .map(|e| e.text.clone())
            .collect();

        if expected.is_empty() && !anchor_found {
            let anchor = hunk.context_header.as_deref().unwrap_or("");
            let excerpt = closest_excerpt(&file_lines.join("\n"), anchor);
            return Err(format!(
                "Patch failed for {file_path} (hunk {}): anchor \"{anchor}\" was not found for pure insertion.{excerpt}",
                h_idx + 1
            ));
        }

        let match_at = find_sequence(&file_lines, &expected, search_from, SeqMode::Exact)
            .or_else(|| find_sequence(&file_lines, &expected, search_from, SeqMode::Loose))
            .or_else(|| {
                if expected.is_empty() {
                    return None;
                }
                let first = find_sequence(&file_lines, &expected, search_from, SeqMode::Trimmed)?;
                let second = (0..=file_lines.len().saturating_sub(expected.len()))
                    .filter(|&start| start != first)
                    .find(|&start| {
                        (0..expected.len()).all(|k| {
                            normalize_loose(&file_lines[start + k]).trim()
                                == normalize_loose(&expected[k]).trim()
                        })
                    });
                if second.is_some() {
                    return None;
                }
                Some(first)
            });

        let Some(idx) = match_at else {
            let sample = expected.iter().take(4).cloned().collect::<Vec<_>>().join("\n");
            let current_text = file_lines.join("\n");
            let excerpt = closest_excerpt(&current_text, &expected.join("\n"));
            return Err(format!(
                "Patch failed for {file_path} (hunk {}): could not uniquely locate target lines:\n{sample}\nRe-read the file with read_file and verify the current lines before retrying.{excerpt}",
                h_idx + 1
            ));
        };

        let mut replacement = Vec::new();
        let mut expected_offset = 0usize;
        for entry in &hunk.lines {
            match entry.op {
                PatchLineOp::Context => {
                    replacement.push(file_lines[idx + expected_offset].clone());
                    expected_offset += 1;
                }
                PatchLineOp::Remove => {
                    expected_offset += 1;
                }
                PatchLineOp::Add => {
                    replacement.push(entry.text.clone());
                }
            }
        }

        let end = idx + expected.len();
        file_lines.splice(idx..end, replacement.iter().cloned());
        cursor = idx + replacement.len();
    }

    if file_lines.is_empty() {
        return Ok(String::new());
    }
    let joined = file_lines.join("\n");
    if trailing_newline {
        Ok(format!("{joined}\n"))
    } else {
        Ok(joined)
    }
}

pub fn prepare_patch_update(raw_content: &str, hunks: &[PatchHunk], path: &str) -> Result<(String, String, String), String> {
    let (bom, body) = strip_bom(raw_content);
    let eol = detect_eol(body);
    let original_lf = normalize_lf(body);
    let next_lf = if hunks.is_empty() {
        original_lf.clone()
    } else {
        apply_hunks_to_content(&original_lf, hunks, path)?
    };
    let final_body = if eol == "\r\n" {
        next_lf.replace('\n', "\r\n")
    } else {
        next_lf.clone()
    };
    Ok((original_lf, next_lf, format!("{bom}{final_body}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resilient_edit_all_four_tiers_and_bom_crlf() {
        // Tier 1: exact + BOM + CRLF preservation
        let src = "\u{FEFF}line1\r\nline2\r\nline3\r\n";
        let out = resilient_edit(
            src,
            &[SingleEdit {
                old_text: "line2".to_string(),
                new_text: "LINE_TWO".to_string(),
                replace_all: false,
            }],
            "test.txt",
        )
        .unwrap();
        assert_eq!(out.new_content, "\u{FEFF}line1\r\nLINE_TWO\r\nline3\r\n");
        assert_eq!(out.tiers, vec![EditTier::Exact]);

        // Tier 2: fuzzy (smart quotes + trailing spaces)
        let src_fuzzy = "const msg = \u{201C}hello\u{201D};   \n";
        let out_fuzzy = resilient_edit(
            src_fuzzy,
            &[SingleEdit {
                old_text: "const msg = \"hello\";".to_string(),
                new_text: "const msg = \"world\";".to_string(),
                replace_all: false,
            }],
            "fuzzy.ts",
        )
        .unwrap();
        assert!(out_fuzzy.new_content.contains("\"world\""));
        assert_eq!(out_fuzzy.tiers, vec![EditTier::Fuzzy]);

        // Tier 3: stripped line numbers
        let src_num = "fn alpha() {\n    return 1;\n}\n";
        let out_num = resilient_edit(
            src_num,
            &[SingleEdit {
                old_text: "1: fn alpha() {\n2:     return 1;\n3: }".to_string(),
                new_text: "fn alpha() {\n    return 2;\n}".to_string(),
                replace_all: false,
            }],
            "num.rs",
        )
        .unwrap();
        assert!(out_num.new_content.contains("return 2;"));
        assert_eq!(out_num.tiers, vec![EditTier::StrippedLineNumbers]);

        // Tier 4: indent-flexible
        let src_indent = "    if ready {\n        run();\n    }\n";
        let out_indent = resilient_edit(
            src_indent,
            &[SingleEdit {
                old_text: "if ready {\n    run();\n}".to_string(),
                new_text: "if ready {\n    execute();\n}".to_string(),
                replace_all: false,
            }],
            "indent.rs",
        )
        .unwrap();
        assert!(out_indent.new_content.contains("    if ready {\n        execute();\n    }"));
        assert_eq!(out_indent.tiers, vec![EditTier::IndentFlexible]);
    }

    #[test]
    fn resilient_edit_rejects_ambiguous_match() {
        let err = resilient_edit(
            "foo\nbar\nfoo\n",
            &[SingleEdit {
                old_text: "foo".to_string(),
                new_text: "baz".to_string(),
                replace_all: false,
            }],
            "dup.txt",
        )
        .unwrap_err();
        assert!(err.contains("Found 2 occurrences"));
    }

    #[test]
    fn parse_and_apply_patch_add_update_move_delete() {
        let patch = "*** Begin Patch\n*** Add File: new.txt\n+hello\n+world\n*** Update File: old.txt\n*** Move to: moved.txt\n@@ fn main\n-let x = 1;\n+let x = 2;\n*** Delete File: gone.txt\n*** End Patch";
        let ops = parse_patch(patch).unwrap();
        assert_eq!(ops.len(), 3);
        match &ops[1] {
            PatchOperation::Update { path, move_to, hunks } => {
                assert_eq!(path, "old.txt");
                assert_eq!(move_to.as_deref(), Some("moved.txt"));
                let updated = apply_hunks_to_content("fn main() {\nlet x = 1;\n}\n", hunks, path).unwrap();
                assert_eq!(updated, "fn main() {\nlet x = 2;\n}\n");
            }
            _ => panic!("expected update op"),
        }
    }

    #[test]
    fn apply_hunks_on_empty_file_has_no_spurious_newline_and_markdown_add_works() {
        let patch = "*** Begin Patch\n*** Add File: doc.md\n+*** bold ***\n+text\n*** End Patch";
        let ops = parse_patch(patch).unwrap();
        match &ops[0] {
            PatchOperation::Add { content, .. } => assert_eq!(content, "*** bold ***\ntext"),
            _ => panic!("expected add op"),
        }
        let hunk = PatchHunk {
            context_header: None,
            lines: vec![PatchLine {
                op: PatchLineOp::Add,
                text: "first".to_string(),
            }],
        };
        assert_eq!(apply_hunks_to_content("", &[hunk], "empty.txt").unwrap(), "first");
    }

    #[test]
    fn parse_patch_requires_end_patch_and_preserves_fuzzy_context_and_cr() {
        let missing_end = "*** Begin Patch\n*** Add File: a.txt\n+hi";
        assert!(parse_patch(missing_end).is_err());

        // Fuzzy/trimmed match preserves original file indentation/quotes on context lines.
        let patch = "*** Begin Patch\n*** Update File: a.rs\n@@\n if ready {\n-old();\n+new();\n }\n*** End Patch";
        let ops = parse_patch(patch).unwrap();
        let PatchOperation::Update { hunks, .. } = &ops[0] else {
            panic!("expected update");
        };
        let original = "    if ready {\n        old();\n    }\n";
        let updated = apply_hunks_to_content(original, hunks, "a.rs").unwrap();
        assert_eq!(updated, "    if ready {\nnew();\n    }\n");

        // Standalone \r is preserved.
        let cr_src = "alpha\rprogress\nbeta\n";
        let out = resilient_edit(
            cr_src,
            &[SingleEdit {
                old_text: "beta".to_string(),
                new_text: "BETA".to_string(),
                replace_all: false,
            }],
            "cr.txt",
        )
        .unwrap();
        assert_eq!(out.new_content, "alpha\rprogress\nBETA\n");
    }

    #[test]
    fn find_fuzzy_spans_preserves_boundary_whitespace_on_empty_edge_lines() {
        // Leading newline must not eat trailing spaces on the preceding line.
        let src_lead = "prev();   \nfoo();\n";
        let spans_lead = find_fuzzy_spans(src_lead, "\nfoo();");
        assert_eq!(spans_lead, vec![(10, 17)]);

        // Trailing newline matches through the line break without leaving a double newline.
        let src_trail = "foo();   \nbar();\n";
        let out = resilient_edit(
            src_trail,
            &[SingleEdit {
                old_text: "foo();\n".to_string(),
                new_text: "baz();\n".to_string(),
                replace_all: false,
            }],
            "trail.js",
        )
        .unwrap();
        assert_eq!(out.new_content, "baz();\nbar();\n");
    }

    #[test]
    fn majority_eol_bom_strip_fuzzy_min_len_and_patch_guards() {
        // Majority LF file with one stray CRLF stays LF.
        let mixed = "a\r\nb\nc\nd\ne\n";
        assert_eq!(detect_eol(mixed), "\n");

        // BOM copied verbatim in old_text still matches.
        let bom_src = "\u{FEFF}first\nsecond\n";
        let out = resilient_edit(
            bom_src,
            &[SingleEdit {
                old_text: "\u{FEFF}first".to_string(),
                new_text: "FIRST".to_string(),
                replace_all: false,
            }],
            "bom.txt",
        )
        .unwrap();
        assert_eq!(out.new_content, "\u{FEFF}FIRST\nsecond\n");

        // Short 1-char smart dash must not silently replace ASCII minus.
        assert!(find_fuzzy_spans("let x = a - b;", "\u{2014}").is_empty());

        // Pure-add patch with missing anchor must fail instead of inserting at line 0.
        let missing_anchor = parse_patch("*** Begin Patch\n*** Update File: a.rs\n@@ nonexistent_fn\n+added();\n*** End Patch").unwrap();
        let PatchOperation::Update { hunks, .. } = &missing_anchor[0] else { panic!() };
        assert!(apply_hunks_to_content("fn main() {}\n", hunks, "a.rs").is_err());

        // Ambiguous Trimmed patch hunk must fail instead of editing the first match.
        let ambig = parse_patch("*** Begin Patch\n*** Update File: b.rs\n@@\n-old();\n+new();\n*** End Patch").unwrap();
        let PatchOperation::Update { hunks: ah, .. } = &ambig[0] else { panic!() };
        assert!(apply_hunks_to_content("    old();\nother();\n    old();\n", ah, "b.rs").is_err());

        // Deleting all lines leaves empty string, not stray "\n".
        let del_all = parse_patch("*** Begin Patch\n*** Update File: c.txt\n@@\n-only\n*** End Patch").unwrap();
        let PatchOperation::Update { hunks: dh, .. } = &del_all[0] else { panic!() };
        assert_eq!(apply_hunks_to_content("only\n", dh, "c.txt").unwrap(), "");
    }
}
