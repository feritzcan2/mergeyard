//! Block Kit blocks that an agent wrote. They may only show text. Buttons,
//! links, mentions and images stay with MergeYard, because the text of a
//! thread is untrusted and everyone in the channel sees the message.
use super::*;

/// Leaves room for the approval under a definition. Slack allows 50.
const MOST: usize = 40;
/// Characters of the text in all blocks together.
const TEXT: usize = 2500;

/// What the agent is told about the parameter.
pub(super) const GUIDE: &str = "Slack Block Kit blocks as JSON objects, 1 to 40, with 1 to 2500 characters of text together. \
Allowed types: header, section (text, fields), context, divider, rich_text (rich_text_section, rich_text_list, rich_text_quote and rich_text_preformatted with text and emoji elements) and table (raw_text or rich_text cells). \
Text objects are plain_text or mrkdwn. Links, mentions, images, buttons and block_id are not allowed.";

/// The blocks as they are sent, and the same message as plain text. People
/// approve what the blocks show, and later steps get the text, so the text is
/// always made from the blocks.
pub(super) fn check(mut blocks: Value) -> Result<(Value, String), String> {
    let list = blocks.as_array_mut().ok_or("blocks must be an array.")?;
    if list.is_empty() || list.len() > MOST {
        return Err(format!("Use 1 to {MOST} blocks."));
    }
    let mut parts = Vec::new();
    for (n, block) in list.iter_mut().enumerate() {
        let text = show(block).map_err(|e| format!("blocks[{n}]: {e}"))?;
        if !text.is_empty() {
            parts.push(text);
        }
    }
    let text = parts.join("\n\n");
    let length = text.chars().count();
    if text.trim().is_empty() || length > TEXT {
        return Err(format!(
            "The blocks have {length} characters of text. Use 1 to {TEXT}."
        ));
    }
    Ok((blocks, text))
}

/// Only known fields pass. Anything else could show what the text does not say.
fn only(value: &Value, keys: &[&str]) -> Result<(), String> {
    let object = value.as_object().ok_or("expected an object.")?;
    match object
        .keys()
        .find(|k| *k != "type" && !keys.contains(&k.as_str()))
    {
        Some(key) => Err(format!(
            "“{key}” is not allowed in {}.",
            field(value, "type")
        )),
        None => Ok(()),
    }
}
fn list<'a>(value: &'a mut Value, key: &str, most: usize) -> Result<&'a mut Vec<Value>, String> {
    value
        .get_mut(key)
        .and_then(Value::as_array_mut)
        .filter(|list| (1..=most).contains(&list.len()))
        .ok_or_else(|| format!("{key} must be an array of 1 to {most} items."))
}
/// Takes the characters away that make a link or a mention.
fn clean(value: &mut Value, key: &str, most: usize) -> Result<String, String> {
    let text = field(value, key)
        .replace('<', "‹")
        .replace('>', "›")
        .replace('@', "＠");
    if text.is_empty() || text.chars().count() > most {
        return Err(format!("{key} must have 1 to {most} characters."));
    }
    value[key] = json!(text);
    Ok(text)
}
fn object(value: &mut Value, most: usize, markup: bool) -> Result<String, String> {
    match field(value, "type") {
        "plain_text" => only(value, &["text", "emoji"])?,
        "mrkdwn" if markup => {
            only(value, &["text", "verbatim"])?;
            // Otherwise Slack looks for addresses and names in the text.
            value["verbatim"] = json!(true);
        }
        _ if markup => return Err("text objects are plain_text or mrkdwn.".into()),
        _ => return Err("this text must be plain_text.".into()),
    }
    clean(value, "text", most)
}
fn show(block: &mut Value) -> Result<String, String> {
    if let Some(block) = block.as_object_mut() {
        block.remove("block_id");
    }
    match field(block, "type") {
        "header" => {
            only(block, &["text"])?;
            object(&mut block["text"], 150, false)
        }
        "section" => {
            only(block, &["text", "fields", "expand"])?;
            let mut parts = Vec::new();
            if block.get("text").is_some() {
                parts.push(object(&mut block["text"], 3000, true)?);
            }
            if block.get("fields").is_some() {
                for item in list(block, "fields", 10)? {
                    parts.push(object(item, 2000, true)?);
                }
            }
            if parts.is_empty() {
                return Err("a section needs text or fields.".into());
            }
            Ok(parts.join("\n"))
        }
        "context" => {
            only(block, &["elements"])?;
            let parts = list(block, "elements", 10)?
                .iter_mut()
                .map(|item| object(item, 3000, true))
                .collect::<Result<Vec<_>, _>>()?;
            Ok(parts.join(" "))
        }
        "divider" => only(block, &[]).map(|()| String::new()),
        "rich_text" => rich(block),
        "table" => {
            only(block, &["rows", "column_settings"])?;
            if let Some(columns) = block.get("column_settings") {
                for column in columns
                    .as_array()
                    .ok_or("column_settings must be an array.")?
                {
                    // Slack accepts null for a column without settings.
                    if !column.is_null() {
                        only(column, &["align", "is_wrapped"])?;
                    }
                }
            }
            let mut rows = Vec::new();
            for row in list(block, "rows", 100)? {
                let cells = row
                    .as_array_mut()
                    .filter(|cells| (1..=20).contains(&cells.len()))
                    .ok_or("a table row is an array of 1 to 20 cells.")?;
                let cells = cells
                    .iter_mut()
                    .map(|cell| match field(cell, "type") {
                        "raw_text" => {
                            only(cell, &["text"])?;
                            clean(cell, "text", TEXT)
                        }
                        "rich_text" => rich(cell),
                        _ => Err("table cells are raw_text or rich_text.".into()),
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                rows.push(cells.join(" | "));
            }
            Ok(rows.join("\n"))
        }
        other => Err(format!("the block type “{other}” is not allowed.")),
    }
}
fn rich(block: &mut Value) -> Result<String, String> {
    only(block, &["elements"])?;
    let mut parts = Vec::new();
    for part in list(block, "elements", 100)? {
        parts.push(match field(part, "type") {
            "rich_text_section" => {
                only(part, &["elements"])?;
                inline(part)?
            }
            "rich_text_quote" | "rich_text_preformatted" => {
                only(part, &["elements", "border", "language"])?;
                inline(part)?
            }
            "rich_text_list" => {
                only(part, &["elements", "style", "indent", "offset", "border"])?;
                let ordered = part["style"] == "ordered";
                let offset = part["offset"].as_u64().unwrap_or(0).min(10_000);
                let indent = "  ".repeat(part["indent"].as_u64().unwrap_or(0).min(8) as usize);
                let mut lines = Vec::new();
                for (item, n) in list(part, "elements", 100)?.iter_mut().zip(offset + 1..) {
                    if item["type"] != "rich_text_section" {
                        return Err("list items must be rich_text_section.".into());
                    }
                    only(item, &["elements"])?;
                    let text = inline(item)?;
                    lines.push(match ordered {
                        true => format!("{indent}{n}. {text}"),
                        false => format!("{indent}• {text}"),
                    });
                }
                lines.join("\n")
            }
            other => return Err(format!("“{other}” is not allowed in rich_text.")),
        });
    }
    // A section often ends with the line break before the next part.
    Ok(parts
        .iter()
        .map(|part| part.trim_end_matches('\n'))
        .collect::<Vec<_>>()
        .join("\n"))
}
fn inline(part: &mut Value) -> Result<String, String> {
    let mut text = String::new();
    for item in list(part, "elements", 200)? {
        match field(item, "type") {
            "text" => {
                only(item, &["text", "style"])?;
                if item.get("style").is_some() {
                    only(
                        &item["style"],
                        &["bold", "italic", "strike", "code", "underline"],
                    )?;
                }
                text.push_str(&clean(item, "text", TEXT)?);
            }
            "emoji" => {
                only(item, &["name"])?;
                text.push_str(&format!(":{}:", clean(item, "name", 100)?));
            }
            other => return Err(format!("the element “{other}” is not allowed.")),
        }
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn section(text: &str) -> Value {
        json!({"type":"rich_text_section","elements":[{"type":"text","text":text}]})
    }

    #[test]
    fn the_text_says_everything_that_the_blocks_show() {
        let (blocks, text) = check(json!([
            {"type":"header","block_id":"mine","text":{"type":"plain_text","text":"Export"}},
            {"type":"section","text":{"type":"mrkdwn","text":"*Why* <!channel> @here"}},
            {"type":"divider"},
            {"type":"rich_text","elements":[
                section("Done when\n"),
                {"type":"rich_text_list","style":"ordered","elements":[section("A file"),section("No gaps")]},
                {"type":"rich_text_list","style":"bullet","indent":1,"elements":[section("Really")]}]},
            {"type":"table","rows":[[{"type":"raw_text","text":"a"},{"type":"raw_text","text":"b"}]]}
        ]))
        .unwrap();
        assert_eq!(
            text,
            "Export\n\n*Why* ‹!channel› ＠here\n\nDone when\n1. A file\n2. No gaps\n  • Really\n\na | b"
        );
        assert!(blocks[0].get("block_id").is_none());
        assert_eq!(blocks[1]["text"]["text"], "*Why* ‹!channel› ＠here");
        assert_eq!(blocks[1]["text"]["verbatim"], true);
    }

    #[test]
    fn blocks_that_do_more_than_show_text_are_refused() {
        let text = json!({"type":"mrkdwn","text":"x"});
        let rich = |item: Value| json!({"type":"rich_text","elements":[{"type":"rich_text_section","elements":[item]}]});
        for block in [
            json!({"type":"actions","elements":[]}),
            json!({"type":"image","image_url":"https://x.test/a","alt_text":"x"}),
            json!({"type":"markdown","text":"[x](https://x.test)"}),
            json!({"type":"section","text":text,"accessory":{"type":"button"}}),
            json!({"type":"context","elements":[{"type":"image","image_url":"https://x.test"}]}),
            json!({"type":"header","text":text}),
            json!({"type":"section"}),
            rich(json!({"type":"link","url":"https://x.test"})),
            rich(json!({"type":"broadcast","range":"channel"})),
            rich(json!({"type":"user","user_id":"U1"})),
            json!("x"),
        ] {
            assert!(check(json!([block])).is_err(), "{block}");
        }
        for blocks in [
            json!([]),
            json!("x"),
            json!([{"type":"divider"}]),
            json!([{"type":"section","text":{"type":"mrkdwn","text":"x".repeat(2501)}}]),
        ] {
            assert!(check(blocks).is_err());
        }
    }
}
