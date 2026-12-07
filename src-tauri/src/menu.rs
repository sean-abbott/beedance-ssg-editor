//! Reads/writes the `[[extra.menu]]` array-of-tables in a site's config.toml -
//! plain text-level surgery (like frontmatter.rs, for the same reason: a real
//! TOML parser round-trip would drop every comment and could reformat/
//! reorder everything else in the file), not a real TOML parser. Field names
//! (`name`, `url`, `parent`) deliberately match the Abridge theme's own
//! [[extra.menu]] convention (see sample-site/themes/abridge/templates/
//! base.html) rather than inventing a different shape - one editor works
//! whether or not the site's actual theme happens to be Abridge. `url` is
//! either an absolute `http(s)://` link or a Zola content-relative
//! `@/path/_index.md` reference, resolved through `get_url()` in the site's
//! own base template. `parent`, when present, names the top-level entry this
//! one nests under as a dropdown child - one level of nesting only, the
//! template never looks for a child's own children.

use crate::site::site_dir;
use crate::zola;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct MenuEntry {
    pub name: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
}

fn config_path() -> std::path::PathBuf {
    site_dir().join(zola::SITE_CONFIG_FILE)
}

/// True if `line` (already trimmed) is a table header - `[extra.menu]`
/// entries run until the next one of these, or end of file.
fn is_table_header(line: &str) -> bool {
    line.starts_with('[')
}

/// Parses every `[[extra.menu]]` block in `content`, in file order.
fn parse_menu(content: &str) -> Vec<MenuEntry> {
    let lines: Vec<&str> = content.lines().collect();
    let mut entries = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        if lines[i].trim() == "[[extra.menu]]" {
            let mut name = String::new();
            let mut url = String::new();
            let mut parent: Option<String> = None;
            let mut j = i + 1;
            while j < lines.len() && !is_table_header(lines[j].trim_start()) {
                if let Some((key, value)) = lines[j].split_once('=') {
                    let value = value.trim().trim_matches('"').trim_matches('\'').to_string();
                    match key.trim() {
                        "name" => name = value,
                        "url" => url = value,
                        "parent" if !value.is_empty() => parent = Some(value),
                        _ => {}
                    }
                }
                j += 1;
            }
            entries.push(MenuEntry { name, url, parent });
            i = j;
        } else {
            i += 1;
        }
    }
    entries
}

/// True if `name` belongs to some entry in `entries` that is itself
/// top-level (no parent, or an empty one) - the set of valid nesting
/// targets a `parent` value can legitimately point at.
fn is_top_level_name(entries: &[MenuEntry], name: &str) -> bool {
    entries.iter().any(|e| e.name == name && e.parent.as_deref().unwrap_or("").is_empty())
}

/// Orders `entries` so each top-level entry is immediately followed by its
/// own children, in file order on both axes - the shape the template's
/// dropdown loop depends on (see base.html: a child is only ever reachable
/// by walking straight down from its named parent, never searched for).
/// A child whose `parent` doesn't match any real top-level entry is kept,
/// appended at the end in its original relative order, rather than silently
/// dropped - it just won't render nested, same as the template's own
/// behavior for an unmatched parent.
fn ordered_for_write(entries: &[MenuEntry]) -> Vec<&MenuEntry> {
    let mut ordered: Vec<&MenuEntry> = Vec::new();
    for entry in entries {
        if entry.parent.as_deref().unwrap_or("").is_empty() {
            ordered.push(entry);
            for child in entries {
                if child.parent.as_deref() == Some(entry.name.as_str()) {
                    ordered.push(child);
                }
            }
        }
    }
    for entry in entries {
        if let Some(parent) = entry.parent.as_deref().filter(|p| !p.is_empty()) {
            if !is_top_level_name(entries, parent) {
                ordered.push(entry);
            }
        }
    }
    ordered
}

/// Replaces every existing `[[extra.menu]]` block with freshly written ones
/// for `entries` (grouped parent-then-children, see `ordered_for_write`) -
/// everything else in the file (comments, base_url, taxonomies, etc.) is
/// left completely untouched, byte for byte. Appends the new blocks at the
/// end of the file if none existed yet (a brand-new site with no menu
/// configured at all).
fn write_menu(content: &str, entries: &[MenuEntry]) -> String {
    let lines: Vec<&str> = content.lines().collect();

    let mut first_idx = None;
    let mut end_idx = lines.len();
    let mut i = 0;
    while i < lines.len() {
        if lines[i].trim() == "[[extra.menu]]" {
            first_idx.get_or_insert(i);
            let mut j = i + 1;
            while j < lines.len() && !is_table_header(lines[j].trim_start()) {
                j += 1;
            }
            end_idx = j;
            i = j;
        } else {
            i += 1;
        }
    }

    let mut new_block: Vec<String> = Vec::new();
    for entry in ordered_for_write(entries) {
        new_block.push("[[extra.menu]]".to_string());
        new_block.push(format!("name = \"{}\"", entry.name.replace('"', "\\\"")));
        new_block.push(format!("url = \"{}\"", entry.url.replace('"', "\\\"")));
        if let Some(parent) = entry.parent.as_deref().filter(|p| !p.is_empty()) {
            new_block.push(format!("parent = \"{}\"", parent.replace('"', "\\\"")));
        }
        new_block.push(String::new());
    }
    // No trailing blank line needed after the very last entry when nothing
    // follows it in the file.
    if end_idx >= lines.len() && new_block.last().is_some_and(String::is_empty) {
        new_block.pop();
    }

    let mut result: Vec<String> = Vec::new();
    match first_idx {
        Some(start) => {
            result.extend(lines[..start].iter().map(|l| l.to_string()));
            result.extend(new_block);
            result.extend(lines[end_idx..].iter().map(|l| l.to_string()));
        }
        None => {
            result.extend(lines.iter().map(|l| l.to_string()));
            if result.last().is_some_and(|l| !l.is_empty()) {
                result.push(String::new());
            }
            result.extend(new_block);
        }
    }

    let newline = if content.contains("\r\n") { "\r\n" } else { "\n" };
    let mut joined = result.join(newline);
    if content.ends_with('\n') && !joined.ends_with('\n') {
        joined.push('\n');
    }
    joined
}

#[tauri::command]
pub fn get_site_menu() -> Result<Vec<MenuEntry>, String> {
    let content = std::fs::read_to_string(config_path())
        .map_err(|e| format!("Couldn't read {}: {e}", zola::SITE_CONFIG_FILE))?;
    Ok(parse_menu(&content))
}

#[tauri::command]
pub fn set_site_menu(entries: Vec<MenuEntry>) -> Result<(), String> {
    let path = config_path();
    let content = std::fs::read_to_string(&path).map_err(|e| format!("Couldn't read {}: {e}", zola::SITE_CONFIG_FILE))?;
    std::fs::write(&path, write_menu(&content, &entries)).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, url: &str) -> MenuEntry {
        MenuEntry { name: name.to_string(), url: url.to_string(), parent: None }
    }

    fn child(name: &str, url: &str, parent: &str) -> MenuEntry {
        MenuEntry { name: name.to_string(), url: url.to_string(), parent: Some(parent.to_string()) }
    }

    #[test]
    fn parses_the_real_site_shape() {
        let content = "base_url = \"https://example.com\"\n\
             title = \"Example\"\n\
             \n\
             taxonomies = [\n    { name = \"tags\", render = false },\n]\n\
             \n\
             # a comment above the menu\n\
             [[extra.menu]]\n\
             name = \"Home\"\n\
             url = \"@/_index.md\"\n\
             \n\
             [[extra.menu]]\n\
             name = \"About\"\n\
             url = \"@/about/_index.md\"\n";
        let entries = parse_menu(content);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].name, "Home");
        assert_eq!(entries[0].url, "@/_index.md");
        assert_eq!(entries[1].name, "About");
        assert_eq!(entries[1].url, "@/about/_index.md");
    }

    #[test]
    fn write_then_parse_round_trips_and_preserves_everything_else() {
        let content = "base_url = \"https://example.com\"\n\
             \n\
             [[extra.menu]]\n\
             name = \"Home\"\n\
             url = \"@/_index.md\"\n\
             \n\
             [[extra.menu]]\n\
             name = \"About\"\n\
             url = \"@/about/_index.md\"\n";
        let updated = write_menu(content, &[entry("About", "@/about/_index.md"), entry("Home", "@/_index.md")]);
        assert!(updated.starts_with("base_url = \"https://example.com\"\n"));
        let reparsed = parse_menu(&updated);
        assert_eq!(reparsed.len(), 2);
        assert_eq!(reparsed[0].name, "About");
        assert_eq!(reparsed[1].name, "Home");
    }

    #[test]
    fn write_menu_preserves_a_table_that_follows_it() {
        let content = "[[extra.menu]]\nname = \"Home\"\nurl = \"@/_index.md\"\n\n[extra.other]\nkeep = true\n";
        let updated = write_menu(content, &[entry("Home", "@/_index.md"), entry("About", "@/about/_index.md")]);
        assert!(updated.contains("[extra.other]\nkeep = true"));
        let reparsed = parse_menu(&updated);
        assert_eq!(reparsed.len(), 2);
        assert_eq!(reparsed[1].name, "About");
    }

    #[test]
    fn write_menu_appends_when_none_exists_yet() {
        let content = "base_url = \"https://example.com\"\ntitle = \"Example\"\n";
        let updated = write_menu(content, &[entry("Home", "@/_index.md")]);
        assert!(updated.starts_with("base_url = \"https://example.com\"\ntitle = \"Example\"\n\n[[extra.menu]]"));
        assert_eq!(parse_menu(&updated), vec![entry("Home", "@/_index.md")].into_iter().collect::<Vec<_>>());
    }

    #[test]
    fn escapes_quotes_in_written_values() {
        let updated = write_menu("", &[entry("Sean\"s Page", "@/x/_index.md")]);
        assert!(updated.contains("name = \"Sean\\\"s Page\""));
    }

    #[test]
    fn parses_and_round_trips_a_child_entry() {
        let content = "[[extra.menu]]\nname = \"Biodiversity\"\nurl = \"@/biodiversity/_index.md\"\n\n\
             [[extra.menu]]\nname = \"Native Plants\"\nurl = \"@/biodiversity/native-plants.md\"\nparent = \"Biodiversity\"\n";
        let entries = parse_menu(content);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].parent, None);
        assert_eq!(entries[1].parent, Some("Biodiversity".to_string()));

        let updated = write_menu(content, &entries);
        assert!(updated.contains("parent = \"Biodiversity\""));
        assert_eq!(parse_menu(&updated), entries);
    }

    #[test]
    fn write_menu_omits_the_parent_key_for_a_top_level_entry() {
        let updated = write_menu("", &[entry("Home", "@/_index.md")]);
        assert!(!updated.contains("parent"));
    }

    #[test]
    fn write_menu_groups_a_child_directly_after_its_parent_regardless_of_input_order() {
        // The child comes BEFORE its parent in the input list here - the
        // write must still place it immediately after, since that's the
        // order the template's dropdown loop depends on.
        let updated = write_menu(
            "",
            &[
                child("Native Plants", "@/biodiversity/native-plants.md", "Biodiversity"),
                entry("Home", "@/_index.md"),
                entry("Biodiversity", "@/biodiversity/_index.md"),
            ],
        );
        let names: Vec<&str> = updated.lines().filter_map(|l| l.strip_prefix("name = \"")).map(|s| s.trim_end_matches('"')).collect();
        assert_eq!(names, vec!["Home", "Biodiversity", "Native Plants"]);
    }

    #[test]
    fn write_menu_keeps_an_orphaned_child_instead_of_dropping_it() {
        // parent references a name that isn't (or is no longer) any
        // top-level entry's name - kept, just not grouped under anything.
        let updated = write_menu("", &[child("Stray", "@/stray.md", "Nonexistent")]);
        let reparsed = parse_menu(&updated);
        assert_eq!(reparsed.len(), 1);
        assert_eq!(reparsed[0].name, "Stray");
        assert_eq!(reparsed[0].parent, Some("Nonexistent".to_string()));
    }

    impl std::fmt::Debug for MenuEntry {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "MenuEntry {{ name: {:?}, url: {:?}, parent: {:?} }}", self.name, self.url, self.parent)
        }
    }
    impl PartialEq for MenuEntry {
        fn eq(&self, other: &Self) -> bool {
            self.name == other.name && self.url == other.url && self.parent == other.parent
        }
    }
}
