//! Lays out the text of a message. People and agents write simple Markdown,
//! and Slack shows blocks. Every text goes into a field that Slack does not
//! search for markup, so none of it can mention anybody. A link always shows
//! its whole address, because an agent can have written it.
use super::*;

/// Slack allows 50 blocks. Headings beyond this are only bold.
const MOST: usize = 30;

#[derive(Default)]
struct Page<'a> {
    blocks: Vec<Value>,
    /// The parts of the rich text block that is being filled.
    parts: Vec<Value>,
    lines: Vec<&'a str>,
    /// Slack allows one table for each message.
    table: bool,
}
impl Page<'_> {
    fn paragraph(&mut self) {
        let text = std::mem::take(&mut self.lines).join("\n");
        let text = text.trim_matches('\n');
        if !text.trim().is_empty() {
            self.parts.push(section(inline(text)));
        }
    }
    fn part(&mut self, part: Value) {
        self.paragraph();
        self.parts.push(part);
    }
    fn block(&mut self, block: Value) {
        self.end();
        self.blocks.push(block);
    }
    fn end(&mut self) {
        self.paragraph();
        if !self.parts.is_empty() {
            let parts = std::mem::take(&mut self.parts);
            self.blocks
                .push(json!({"type":"rich_text","elements":parts}));
        }
    }
}
fn section(elements: Vec<Value>) -> Value {
    json!({"type":"rich_text_section","elements":elements})
}
fn code(text: &str) -> Value {
    json!({"type":"rich_text_preformatted","elements":[{"type":"text","text":text}]})
}

pub(super) fn blocks(text: &str) -> Vec<Value> {
    let lines: Vec<&str> = text.trim().lines().collect();
    let mut page = Page::default();
    let mut at = 0;
    while let Some(&line) = lines.get(at) {
        at += 1;
        let trimmed = line.trim();
        if trimmed
            .strip_prefix("```")
            .is_some_and(|l| !l.contains('`'))
        {
            let start = at;
            while lines.get(at).is_some_and(|l| l.trim() != "```") {
                at += 1;
            }
            let body = lines[start..at].join("\n");
            at += 1;
            if !body.trim().is_empty() {
                page.part(code(&body));
            }
        } else if let Some((level, title)) = heading(trimmed) {
            let words = plain(title);
            if level <= 2 && words.chars().count() <= 150 && page.blocks.len() < MOST {
                page.block(json!({"type":"header","text":{"type":"plain_text","text":words,"emoji":false}}));
            } else {
                page.part(section(vec![
                    json!({"type":"text","text":words,"style":{"bold":true}}),
                ]));
            }
        } else if trimmed.contains('|') && lines.get(at).is_some_and(|l| ruler(l)) {
            let start = at - 1;
            at += 1;
            while lines
                .get(at)
                .is_some_and(|l| l.contains('|') && !l.trim().is_empty())
            {
                at += 1;
            }
            match table(&lines[start..at]).filter(|_| !page.table) {
                Some(table) => {
                    page.table = true;
                    page.block(table);
                }
                None => page.part(code(&lines[start..at].join("\n"))),
            }
        } else if item(line).is_some() {
            let start = at - 1;
            while lines.get(at).is_some_and(|l| {
                item(l).is_some() || (l.starts_with([' ', '\t']) && !l.trim().is_empty())
            }) {
                at += 1;
            }
            for list in lists(&lines[start..at]) {
                page.part(list);
            }
        } else if trimmed.starts_with('>') {
            let start = at - 1;
            while lines.get(at).is_some_and(|l| l.trim().starts_with('>')) {
                at += 1;
            }
            let quote: Vec<&str> = lines[start..at]
                .iter()
                .map(|l| l.trim().trim_start_matches('>').trim())
                .collect();
            let quote = quote.join("\n");
            if !quote.trim().is_empty() {
                page.part(json!({"type":"rich_text_quote","elements":inline(quote.trim())}));
            }
        } else if matches!(trimmed, "---" | "***" | "___") {
            if page.blocks.len() < MOST {
                page.block(json!({"type":"divider"}));
            }
        } else {
            page.lines.push(line);
        }
    }
    page.end();
    if page.blocks.is_empty() {
        page.blocks.push(words(text));
    }
    page.blocks
}
/// The blocks of a message that is found again by its marker.
pub(super) fn message(marker: &str, text: &str) -> Vec<Value> {
    let mut blocks = blocks(text);
    blocks[0]["block_id"] = json!(marker);
    blocks
}
/// Names a person at the beginning. Slack tells nobody about a message inside
/// a thread that they do not follow yet.
pub(super) fn mention(blocks: &mut [Value], member: &str) {
    if let Some(elements) = blocks[0]
        .pointer_mut("/elements/0/elements")
        .and_then(Value::as_array_mut)
    {
        elements.insert(0, json!({"type":"text","text":" "}));
        elements.insert(0, json!({"type":"user","user_id":member}));
    }
}

fn heading(line: &str) -> Option<(usize, &str)> {
    let level = line.bytes().take_while(|b| *b == b'#').count();
    let title = line.get(level..)?.strip_prefix(' ')?.trim();
    let title = title.trim_end_matches('#').trim_end();
    ((1..=6).contains(&level) && !title.is_empty()).then_some((level, title))
}
/// The line below the names of the columns.
fn ruler(line: &str) -> bool {
    let line = line.trim();
    line.contains('-')
        && line.contains('|')
        && line.bytes().all(|b| matches!(b, b'-' | b'|' | b':' | b' '))
}
fn cells(line: &str) -> Vec<String> {
    let line = line.trim();
    let line = line.strip_prefix('|').unwrap_or(line);
    let line = line
        .strip_suffix('|')
        .filter(|l| !l.ends_with('\\'))
        .unwrap_or(line);
    let mut cells = vec![String::new()];
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' if chars.peek() == Some(&'|') => {
                chars.next();
                cells.last_mut().unwrap().push('|');
            }
            '|' => cells.push(String::new()),
            c => cells.last_mut().unwrap().push(c),
        }
    }
    cells
}
fn table(lines: &[&str]) -> Option<Value> {
    let columns = cells(lines[0]).len();
    if columns > 20 || lines.len() > 100 {
        return None;
    }
    let row = |line: &&str| {
        let mut row = cells(line);
        row.resize(columns, String::new());
        let row: Vec<Value> = row
            .iter()
            .map(|cell| {
                let text = plain(cell.trim());
                // Slack refuses an empty cell.
                json!({"type":"raw_text","text":if text.is_empty() { " " } else { &text }})
            })
            .collect();
        json!(row)
    };
    let mut rows = vec![row(&lines[0])];
    rows.extend(lines[2..].iter().map(row));
    let settings = vec![json!({"is_wrapped":true}); columns];
    Some(json!({"type":"table","rows":rows,"column_settings":settings}))
}

struct Item<'a> {
    indent: usize,
    /// The number of an ordered item.
    number: Option<u64>,
    text: &'a str,
}
fn item(line: &str) -> Option<Item<'_>> {
    let text = line.trim_start();
    let indent = line[..line.len() - text.len()]
        .chars()
        .map(|c| if c == '\t' { 4 } else { 1 })
        .sum();
    let (number, rest) = match text.strip_prefix(['-', '*', '+', '•']) {
        Some(rest) => (None, rest),
        None => {
            let digits = text.bytes().take_while(u8::is_ascii_digit).count();
            if !(1..=4).contains(&digits) {
                return None;
            }
            let rest = text[digits..].strip_prefix(['.', ')'])?;
            (text[..digits].parse().ok(), rest)
        }
    };
    let text = rest.strip_prefix([' ', '\t'])?.trim();
    (!text.is_empty()).then_some(Item {
        indent,
        number,
        text,
    })
}
/// One list for each change of depth or style, as Slack wants them.
fn lists(lines: &[&str]) -> Vec<Value> {
    let mut depths: Vec<usize> = Vec::new();
    let mut found: Vec<(usize, Option<u64>, String)> = Vec::new();
    for line in lines {
        let Some(item) = item(line) else {
            if let Some((_, _, text)) = found.last_mut() {
                text.push('\n');
                text.push_str(line.trim());
            }
            continue;
        };
        while depths.last().is_some_and(|d| *d > item.indent) {
            depths.pop();
        }
        if depths.last() != Some(&item.indent) {
            depths.push(item.indent);
        }
        found.push(((depths.len() - 1).min(8), item.number, item.text.into()));
    }
    let mut lists: Vec<Value> = Vec::new();
    let mut last = None;
    for (depth, number, text) in found {
        let style = (depth, number.is_some());
        let entry = section(inline(&text));
        if last == Some(style) {
            let list = lists.last_mut().unwrap();
            list["elements"].as_array_mut().unwrap().push(entry);
            continue;
        }
        last = Some(style);
        let mut list = json!({"type":"rich_text_list","indent":depth,"elements":[entry],
            "style":if number.is_some() { "ordered" } else { "bullet" }});
        if let Some(offset) = number.filter(|n| *n > 1) {
            list["offset"] = json!(offset - 1);
        }
        lists.push(list);
    }
    lists
}

/// A text without its marks, where Slack shows no styles.
fn plain(text: &str) -> String {
    inline(text)
        .iter()
        .map(|e| match field(e, "type") {
            "link" => field(e, "url"),
            _ => field(e, "text"),
        })
        .collect()
}
fn inline(text: &str) -> Vec<Value> {
    let mut found = Vec::new();
    styled(text, &json!({}), &mut found);
    if found.is_empty() {
        found.push(json!({"type":"text","text":text}));
    }
    found
}
fn push(found: &mut Vec<Value>, text: &str, style: &Value) {
    if text.is_empty() {
        return;
    }
    let mut element = json!({"type":"text","text":text});
    if style.as_object().is_some_and(|s| !s.is_empty()) {
        element["style"] = style.clone();
    }
    found.push(element);
}
/// The end of a web address in a text, without the mark that ends a sentence.
fn address(text: &str) -> Option<usize> {
    if !text.starts_with("https://") && !text.starts_with("http://") {
        return None;
    }
    let end = text
        .find(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '"' | '`' | '|'))
        .unwrap_or(text.len());
    let url = text[..end].trim_end_matches(['.', ',', ';', ':', '!', '?', '*', '_', '\'', '~']);
    // A bracket belongs to the address only if it was opened there.
    let url = if url.matches(')').count() > url.matches('(').count() {
        url.trim_end_matches(')')
    } else {
        url
    };
    (url.split("://").nth(1).is_some_and(|host| !host.is_empty())).then_some(url.len())
}
fn styled(text: &str, style: &Value, found: &mut Vec<Value>) {
    let with = |name: &str| {
        let mut style = style.clone();
        style[name] = json!(true);
        style
    };
    let mut said = String::new();
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        let before = text[..at].chars().next_back();
        let alone = !before.is_some_and(char::is_alphanumeric);
        // The mark, what it means, and the text between it and its end.
        let marked = [
            ("**", "bold"),
            ("~~", "strike"),
            ("*", "italic"),
            ("_", "italic"),
        ]
        .into_iter()
        .find_map(|(mark, name)| {
            let inner = rest.strip_prefix(mark)?;
            if !inner.starts_with(|c: char| !c.is_whitespace() && !mark.contains(c)) {
                return None;
            }
            if mark.len() == 1 && !alone {
                return None;
            }
            let end = inner
                .match_indices(mark)
                .map(|(n, _)| {
                    // In `**a *b***` the inner mark ends first.
                    let inside = mark.len() == 2 && inner[n + 2..].starts_with(&mark[..1]);
                    n + usize::from(inside)
                })
                .find(|n| {
                    let after = inner[n + mark.len()..].chars().next();
                    !inner[..*n].ends_with(char::is_whitespace)
                        && !inner[..*n].contains("\n\n")
                        && (mark.len() == 2 || !after.is_some_and(char::is_alphanumeric))
                })?;
            Some((name, &inner[..end], end + 2 * mark.len()))
        });
        if let Some(escaped) = rest
            .strip_prefix('\\')
            .and_then(|r| r.chars().next())
            .filter(|c| "*_`~[]#|".contains(*c))
        {
            said.push(escaped);
            at += 1 + escaped.len_utf8();
        } else if let Some(inner) = rest.strip_prefix('`')
            && let Some(end) = inner.find('`').filter(|n| *n > 0)
        {
            push(found, &std::mem::take(&mut said), style);
            push(found, &inner[..end], &with("code"));
            at += end + 2;
        } else if let Some((name, inner, length)) = marked {
            push(found, &std::mem::take(&mut said), style);
            styled(inner, &with(name), found);
            at += length;
        } else if let Some((label, url, length)) = link(rest) {
            if label != url {
                said.push_str(label);
                said.push_str(" (");
            }
            push(found, &std::mem::take(&mut said), style);
            found.push(json!({"type":"link","url":url}));
            if label != url {
                said.push(')');
            }
            at += length;
        } else if let Some(end) = address(rest).filter(|_| alone) {
            push(found, &std::mem::take(&mut said), style);
            found.push(json!({"type":"link","url":&rest[..end]}));
            at += end;
        } else {
            let c = rest.chars().next().unwrap();
            said.push(c);
            at += c.len_utf8();
        }
    }
    push(found, &said, style);
}
/// `[words](address)`, and how long it is.
fn link(text: &str) -> Option<(&str, &str, usize)> {
    let (label, rest) = text.strip_prefix('[')?.split_once("](")?;
    if label.contains(['[', ']', '\n']) || label.is_empty() {
        return None;
    }
    let end = address(rest)?;
    rest[end..].strip_prefix(')')?;
    Some((label, &rest[..end], label.len() + end + 4))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(value: &str) -> Value {
        json!({"type":"text","text":value})
    }
    #[test]
    fn plain_words_stay_as_they_are() {
        let said = "org/a · PR #1\nThe value of MAX_ROWS is 3 * 4 * 5.\n\n<@U1> <!channel> #general snake_case_name";
        assert_eq!(blocks(said), [words(said)]);
        assert_eq!(blocks("a\n# \n**"), [words("a\n# \n**")]);
        assert_eq!(message("m", "Hi")[0]["block_id"], "m");
    }
    #[test]
    fn markdown_becomes_blocks() {
        let found = blocks(
            "org/a · PR #1\n## What **came** out\nIt is **very *good*** and `a_b`.\n- one\n  - deep\n- two\n  more\n3. three\n> said\n```rust\nlet a = 1;\n\nlet b = 2;\n```\n| Name | Count |\n|---|--:|\n| a\\|b | **1** |\n| c |\nEnd",
        );
        let kinds: Vec<&str> = found.iter().map(|b| field(b, "type")).collect();
        assert_eq!(
            kinds,
            ["rich_text", "header", "rich_text", "table", "rich_text"]
        );
        assert_eq!(found[1]["text"]["text"], "What came out");
        let parts = found[2]["elements"].as_array().unwrap();
        assert_eq!(
            parts[0]["elements"],
            json!([
                text("It is "),
                {"type":"text","text":"very ","style":{"bold":true}},
                {"type":"text","text":"good","style":{"bold":true,"italic":true}},
                text(" and "),
                {"type":"text","text":"a_b","style":{"code":true}},
                text(".")
            ])
        );
        let lists: Vec<_> = parts[1..5]
            .iter()
            .map(|l| {
                (
                    field(l, "style"),
                    l["indent"].as_u64().unwrap(),
                    l["elements"][0]["elements"][0]["text"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            lists,
            [
                ("bullet", 0, "one"),
                ("bullet", 1, "deep"),
                ("bullet", 0, "two\nmore"),
                ("ordered", 0, "three")
            ]
        );
        assert_eq!(parts[4]["offset"], 2);
        assert_eq!(parts[5]["type"], "rich_text_quote");
        assert_eq!(parts[6]["elements"][0]["text"], "let a = 1;\n\nlet b = 2;");
        assert_eq!(
            found[3]["rows"][1],
            json!([{"type":"raw_text","text":"a|b"},{"type":"raw_text","text":"1"}])
        );
        assert_eq!(found[3]["rows"][2][1]["text"], " ");
    }
    #[test]
    fn a_link_shows_where_it_leads() {
        let link = |url: &str| json!({"type":"link","url":url});
        assert_eq!(
            inline("See [the bank](https://evil.example/a) or https://a.example/b_(c)."),
            [
                text("See the bank ("),
                link("https://evil.example/a"),
                text(") or "),
                link("https://a.example/b_(c)"),
                text(".")
            ]
        );
        assert_eq!(
            inline("[x](javascript:alert) https://"),
            [text("[x](javascript:alert) https://")]
        );
    }
    #[test]
    fn a_second_table_and_an_open_fence_are_shown_as_code() {
        let table = "| a |\n|---|\n| 1 |";
        let found = blocks(&format!("{table}\n\n{table}\n```\nopen"));
        assert_eq!(found.len(), 2);
        assert_eq!(found[1]["elements"].as_array().unwrap().len(), 2);
        let many = blocks(&"# a\n".repeat(200));
        assert!(many.len() <= MOST + 1);
    }
    #[test]
    fn a_person_is_named_first() {
        let mut found = blocks("org/a · PR #1\nHi");
        mention(&mut found, "U1");
        assert_eq!(
            found[0]["elements"][0]["elements"][0],
            json!({"type":"user","user_id":"U1"})
        );
    }
}
