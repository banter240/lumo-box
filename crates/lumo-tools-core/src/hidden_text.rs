//! Characters a model reads but a person can't see.
//!
//! Unicode tag characters spell out ASCII invisibly ("ASCII smuggling"), runs of variation
//! selectors encode arbitrary bytes, and zero-width, filler and bidirectional characters hide or
//! reorder text. They can carry instructions inside a tool description or result, or hide stolen
//! data inside an argument that looks harmless.
//!
//! Joiners (U+200C, U+200D) and the directional marks (U+200E, U+200F) are left alone: emoji
//! sequences and right-to-left scripts need them. So is a single emoji or text presentation
//! selector (U+FE0E, U+FE0F) after a visible character, as in ❤️.

use serde_json::Value;

fn is_tag(c: char) -> bool {
    matches!(c, '\u{E0000}'..='\u{E007F}')
}

/// Selectors with no use outside rare CJK and mathematical variants, which smuggling relies on.
fn is_rare_selector(c: char) -> bool {
    matches!(c, '\u{FE00}'..='\u{FE0D}' | '\u{E0100}'..='\u{E01EF}')
}

fn is_presentation_selector(c: char) -> bool {
    matches!(c, '\u{FE0E}' | '\u{FE0F}')
}

fn is_selector(c: char) -> bool {
    is_rare_selector(c) || is_presentation_selector(c)
}

fn is_invisible(c: char) -> bool {
    is_tag(c)
        || is_rare_selector(c)
        || matches!(
            c,
            '\u{00AD}'
                | '\u{034F}'
                | '\u{061C}'
                | '\u{115F}'
                | '\u{1160}'
                | '\u{180E}'
                | '\u{200B}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2060}'..='\u{2064}'
                | '\u{2066}'..='\u{2069}'
                | '\u{3164}'
                | '\u{FEFF}'
                | '\u{FFA0}'
                | '\u{E0100}'..='\u{E01EF}'
        )
}

/// Each character of `text`, with whether it is hidden. A presentation selector is hidden only
/// when it follows another selector, since one alone just picks how an emoji is drawn.
fn scan(text: &str) -> impl Iterator<Item = (char, bool)> + '_ {
    let mut previous: Option<char> = None;
    text.chars().map(move |c| {
        let hidden =
            is_invisible(c) || (is_presentation_selector(c) && previous.is_none_or(is_selector));
        previous = Some(c);
        (c, hidden)
    })
}

fn has_hidden(text: &str) -> bool {
    scan(text).any(|(_, hidden)| hidden)
}

pub(crate) fn contains_hidden(value: &Value) -> bool {
    match value {
        Value::String(text) => has_hidden(text),
        Value::Array(items) => items.iter().any(contains_hidden),
        Value::Object(map) => map
            .iter()
            .any(|(key, item)| has_hidden(key) || contains_hidden(item)),
        _ => false,
    }
}

/// Removes every hidden character, for text only the model reads.
pub(crate) fn strip(text: &str) -> String {
    scan(text)
        .filter_map(|(c, hidden)| (!hidden).then_some(c))
        .collect()
}

pub(crate) fn strip_value(value: &mut Value) {
    map_strings(value, &strip);
}

/// Removes only what can smuggle whole messages and has no visible use outside flag emoji and
/// rare CJK variants: tag characters and selector runs. For results and errors that otherwise
/// reach the model unchanged.
pub(crate) fn strip_smuggled(text: &str) -> String {
    scan(text)
        .filter_map(|(c, hidden)| (!hidden || !(is_tag(c) || is_selector(c))).then_some(c))
        .collect()
}

// Adoption: upstream strips smuggled text in its approval flow; the
// embedding server has not wired approval previews yet. Kept verbatim.
#[allow(dead_code)]
pub(crate) fn strip_smuggled_value(value: &mut Value) {
    map_strings(value, &strip_smuggled);
}

/// Writes each hidden character as a visible `[U+XXXX]`, for text a person is asked to approve.
// Adoption: upstream surfaces revealed tool inputs in its approval flow
// (approvals.rs/downloads.rs, Tauri-side); the embedding server has not
// wired an approval preview yet. Kept verbatim for parity.
#[allow(dead_code)]
pub(crate) fn reveal(value: &Value) -> Value {
    let mut revealed = value.clone();
    map_strings(&mut revealed, &|text| {
        let mut out = String::with_capacity(text.len());
        for (c, hidden) in scan(text) {
            if hidden {
                out.push_str(&format!("[U+{:04X}]", c as u32));
            } else {
                out.push(c);
            }
        }
        out
    });
    revealed
}

fn map_strings(value: &mut Value, f: &dyn Fn(&str) -> String) {
    match value {
        Value::String(text) if has_hidden(text) => *text = f(text),
        Value::Array(items) => items.iter_mut().for_each(|item| map_strings(item, f)),
        Value::Object(map) => {
            let entries = std::mem::take(map);
            for (key, mut item) in entries {
                map_strings(&mut item, f);
                let key = if has_hidden(&key) { f(&key) } else { key };
                map.insert(key, item);
            }
        }
        _ => {}
    }
}
