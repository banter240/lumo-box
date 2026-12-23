//! Privacy guard: masks personal data before a request leaves this machine.
//!
//! Everything sent out is scanned by [`Recognizer`]s, much like Presidio's, and each hit is
//! swapped for a stable placeholder such as `<EMAIL_ADDRESS_1>`. The same value always gets the
//! same placeholder within a session, so the model can still reason about "the same email".
//! Placeholders in what comes back (text, reasoning, and tool-call arguments) are swapped back,
//! so tools run on the real values and the user sees the real values.
//!
//! The built-in recognizers are rule-based (regex plus checksums), so they find structured data:
//! emails, phone numbers, payment cards, IBANs, US SSNs, IP addresses and common credentials,
//! plus the user's deny list (see [`PrivacyConfig`]). Images are not scanned.

mod recognize;

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use regex::Regex;
use serde::Deserialize;

pub use recognize::{Hit, Recognizer};


/// The kinds of structured data the guard looks for, named as Presidio names them where there's
/// an equivalent.
pub const ENTITIES: &[&str] = &[
    "EMAIL_ADDRESS",
    "PHONE_NUMBER",
    "CREDIT_CARD",
    "US_SSN",
    "IBAN_CODE",
    "IP_ADDRESS",
    "SECRET",
];

/// What the privacy guard masks. Mirrors lumo-code's `privacy.json` fields
/// that the box exposes (`ml` and the project-file merge are not synced:
/// patterns only, one config source).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct PrivacyConfig {
    /// Only look for these kinds. Empty means all of [`ENTITIES`].
    pub entities: Vec<String>,
    /// Exact terms (case-insensitive) to always mask, e.g. names, customers, internal hosts.
    pub deny: Vec<String>,
    /// Exact strings to never mask.
    pub allow: Vec<String>,
}

impl PrivacyConfig {
    /// Reject unknown entity names, so a typo fails loudly at startup
    /// instead of silently masking nothing.
    pub fn check(&self) -> Result<(), String> {
        for e in &self.entities {
            if !ENTITIES.contains(&e.to_uppercase().as_str()) {
                return Err(format!(
                    "unknown entity `{e}`; known: {}",
                    ENTITIES.join(", ")
                ));
            }
        }
        Ok(())
    }
}

static TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[A-Z_]+_\d+>").expect("pattern"));

#[derive(Default)]
struct Vault {
    by_value: HashMap<(&'static str, String), String>,
    by_token: HashMap<String, String>,
    counts: HashMap<&'static str, usize>,
}

impl Vault {
    fn token(&mut self, kind: &'static str, value: &str) -> String {
        if let Some(t) = self.by_value.get(&(kind, value.to_string())) {
            return t.clone();
        }
        let n = self.counts.entry(kind).or_insert(0);
        *n += 1;
        let token = format!("<{kind}_{n}>");
        self.by_value
            .insert((kind, value.to_string()), token.clone());
        self.by_token.insert(token.clone(), value.to_string());
        token
    }
}

pub struct Guard {
    detector: recognize::Detector,
    vault: Mutex<Vault>,
}

impl Guard {
    pub fn new(cfg: &PrivacyConfig, extra: Vec<Box<dyn Recognizer>>) -> Self {
        Self {
            detector: recognize::Detector::new(cfg, extra),
            vault: Mutex::default(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vault> {
        self.vault.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// `text` with what the detector finds, and every value masked earlier in the session
    /// (wherever it appears, so a context the patterns don't recognise can't let it through),
    /// swapped for placeholders.
    pub fn mask(&self, text: &str) -> Result<String, String> {
        /// Vault values shorter than this are only re-masked where they stand as a whole word.
        const WHOLE_WORD_BELOW: usize = 8;
        let found = self.detector.detect(text)?;
        let mut vault = self.lock();
        // Values already in the vault, longest first (ties by placeholder, so it's stable).
        let mut known: Vec<(String, String)> = vault
            .by_token
            .iter()
            .filter(|(_, v)| !v.is_empty() && !self.detector.allowed(v))
            .map(|(t, v)| (v.clone(), t.clone()))
            .collect();
        known.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then_with(|| a.1.cmp(&b.1)));
        let mut hits: Vec<(usize, usize, String)> = found
            .iter()
            .map(|h| (h.start, h.end, vault.token(h.kind, &text[h.start..h.end])))
            .collect();
        for (value, token) in known {
            for (start, _) in text.match_indices(value.as_str()) {
                let end = start + value.len();
                // A short value (a name, a deny term) only as a whole word, so masking "Ada"
                // leaves "Adapter" alone. Long ones (keys, tokens) match anywhere.
                let glued = value.chars().count() < WHOLE_WORD_BELOW
                    && (text[..start]
                        .chars()
                        .next_back()
                        .is_some_and(char::is_alphanumeric)
                        || text[end..]
                            .chars()
                            .next()
                            .is_some_and(char::is_alphanumeric));
                if !glued && !hits.iter().any(|&(s, e, _)| start < e && s < end) {
                    hits.push((start, end, token.clone()));
                }
            }
        }
        if hits.is_empty() {
            return Ok(text.to_string());
        }
        hits.sort_by_key(|h| h.0);
        let mut out = String::with_capacity(text.len());
        let mut at = 0;
        for (start, end, token) in hits {
            out.push_str(&text[at..start]);
            out.push_str(&token);
            at = end;
        }
        out.push_str(&text[at..]);
        Ok(out)
    }

    /// Masks a JSON document (tool-call arguments) value by value: every string and object key
    /// is masked as text, so JSON escapes can't hide a value from the patterns. Text that isn't
    /// JSON is masked as it is.
    pub fn mask_json(&self, text: &str) -> Result<String, String> {
        let Ok(mut value) = serde_json::from_str::<serde_json::Value>(text) else {
            return self.mask(text);
        };
        if !self.mask_value(&mut value, true)? {
            return Ok(text.to_string());
        }
        serde_json::to_string(&value).map_err(|e| e.to_string())
    }

    /// Masks every string in `value`, and the object keys too when `keys`. Whether anything
    /// changed.
    pub fn mask_value(&self, value: &mut serde_json::Value, keys: bool) -> Result<bool, String> {
        use serde_json::Value;
        Ok(match value {
            Value::String(s) => {
                let masked = self.mask(s)?;
                let changed = masked != *s;
                *s = masked;
                changed
            }
            Value::Array(items) => {
                let mut changed = false;
                for v in items {
                    changed |= self.mask_value(v, keys)?;
                }
                changed
            }
            Value::Object(map) => {
                let mut changed = false;
                let mut out = serde_json::Map::new();
                for (k, mut v) in std::mem::take(map) {
                    changed |= self.mask_value(&mut v, keys)?;
                    let k2 = if keys { self.mask(&k)? } else { k.clone() };
                    changed |= k2 != k;
                    out.insert(k2, v);
                }
                *map = out;
                changed
            }
            _ => false,
        })
    }

    /// Put the real values back. In JSON (`json`), they're escaped to stay inside a string.
    pub fn unmask(&self, text: &str, json: bool) -> String {
        if !text.contains('<') {
            return text.to_string();
        }
        let vault = self.lock();
        TOKEN
            .replace_all(text, |c: &regex::Captures| {
                match vault.by_token.get(&c[0]) {
                    Some(v) if json => {
                        let s = serde_json::to_string(v).unwrap_or_default();
                        s[1..s.len().saturating_sub(1)].to_string()
                    }
                    Some(v) => v.clone(),
                    None => c[0].to_string(),
                }
            })
            .into_owned()
    }
}

/// Holds back the end of a streamed chunk that might be the start of a placeholder.
#[derive(Default)]
pub struct Pending(String);

impl Pending {
    pub fn push(&mut self, guard: &Guard, chunk: &str) -> String {
        self.0.push_str(chunk);
        let cut = match self.0.rfind('<') {
            Some(i) => {
                let tail = &self.0[i + 1..];
                let partial = tail.len() < 40
                    && tail
                        .chars()
                        .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
                if partial { i } else { self.0.len() }
            }
            None => self.0.len(),
        };
        let rest = self.0.split_off(cut);
        let ready = std::mem::replace(&mut self.0, rest);
        guard.unmask(&ready, false)
    }

    pub fn flush(&mut self, guard: &Guard) -> String {
        guard.unmask(&std::mem::take(&mut self.0), false)
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    fn guard(cfg: &PrivacyConfig) -> Guard {
        Guard::new(cfg, Vec::new())
    }

    fn mask(g: &Guard, text: &str) -> String {
        g.mask(text).unwrap()
    }

    #[test]
    fn masks_structured_pii_and_restores_it() {
        let g = guard(&PrivacyConfig::default());
        let text = "mail ada@lovelace.dev or +44 20 7946 0958, card 4111 1111 1111 1111, \
                    ssn 123-45-6789, iban GB82 WEST 1234 5698 7654 32, host 203.0.113.7, \
                    key AKIAIOSFODNN7EXAMPLE";
        let masked = mask(&g, text);
        for leaked in [
            "ada@lovelace.dev",
            "7946",
            "4111",
            "123-45-6789",
            "WEST",
            "203.0.113.7",
            "AKIAIOSFODNN7EXAMPLE",
        ] {
            assert!(!masked.contains(leaked), "{leaked} leaked: {masked}");
        }
        assert_eq!(g.unmask(&masked, false), text);
    }

    #[test]
    fn masks_national_numbers_tokens_and_keyed_secrets() {
        let g = guard(&PrivacyConfig::default());
        for (text, leaked) in [
            ("call 020 7946 0958", "7946"),
            ("mobile 079 123 45 67", "123 45"),
            ("tél. 01 23 45 67 89", "45 67"),
            ("host 2001:db8::8a2e:370:7334", "8a2e"),
            ("GITLAB_TOKEN=glpat-AbCdEfGhIjKlMnOpQrSt", "AbCdEf"),
            ("github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz", "11ABC"),
            ("sk_live_51Habcdefghijklmnopqrstuv", "51Hab"),
            ("key AIzaSyA-abcdefghijklmnopqrstuvwxyz12345", "SyA-"),
            ("HF_TOKEN=hf_abcdefghijklmnopqrstuvwxyzABCDEFGH", "abcdef"),
            (
                "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCY",
                "wJalr",
            ),
            (r#"password = "hunter2correcthorse""#, "hunter2"),
            (r#"{"api_key": "a1b2c3d4e5f6"}"#, "a1b2"),
            (
                "[default]\naws_secret_access_key = wJalrXUtnFEMI/K7MDENG\n",
                "wJalr",
            ),
            ("Authorization: Bearer abcdef0123456789abcdef01", "abcdef01"),
            ("postgres://admin:s3cretP4ss@db.internal:5432/x", "s3cret"),
        ] {
            let masked = mask(&g, text);
            assert!(!masked.contains(leaked), "{leaked} leaked: {masked}");
            assert_eq!(g.unmask(&masked, false), text);
        }
    }

    #[test]
    fn same_value_same_placeholder() {
        let g = guard(&PrivacyConfig::default());
        let a = mask(&g, "a@b.io, c@d.io, a@b.io");
        assert_eq!(a, "<EMAIL_ADDRESS_1>, <EMAIL_ADDRESS_2>, <EMAIL_ADDRESS_1>");
    }

    #[test]
    fn leaves_code_noise_alone() {
        let g = guard(&PrivacyConfig::default());
        for s in [
            "1700000000000",
            "version 1.2.3-beta",
            "127.0.0.1 and 0.0.0.0",
            "git@github.com:org/repo.git",
            "4111 1111 1111 1112",
            "2024-10-10",
            "user@example.com",
            "let x = 123456789;",
            "std::fs::read and Self::new and abc::def",
            "12:34:56 and 2024-01-02 and 0.5.20",
            r##"let token = url.split("#token=").nth(1).unwrap();"##,
            r#"write(".env", "SECRET=1").unwrap();"#,
            r#"vault_secret_path: "apple-signer/devex/lumo/macos""#,
            r#"tokenizer = "bert-base""#,
            "max_tokens = 4096",
        ] {
            assert_eq!(mask(&g, s), s);
        }
    }

    #[test]
    fn deny_allow_and_entity_filter() {
        let g = guard(&PrivacyConfig {
            entities: vec!["email_address".into()],
            deny: vec!["Jane".into(), "Jane Doe".into()],
            allow: vec!["help@acme.io".into()],
        });
        assert_eq!(
            mask(
                &g,
                "jane doe wrote help@acme.io from 203.0.113.7 (bob@acme.io)"
            ),
            "<DENYLIST_1> wrote help@acme.io from 203.0.113.7 (<EMAIL_ADDRESS_1>)"
        );
    }

    #[test]
    fn json_unmask_escapes() {
        let g = guard(&PrivacyConfig {
            deny: vec!["a\"b".into()],
            ..Default::default()
        });
        let t = mask(&g, "a\"b");
        assert_eq!(
            g.unmask(&format!(r#"{{"x":"{t}"}}"#), true),
            r#"{"x":"a\"b"}"#
        );
    }

    #[test]
    fn pending_holds_split_placeholders() {
        let g = guard(&PrivacyConfig::default());
        let t = mask(&g, "ada@lovelace.dev");
        let mut p = Pending::default();
        let mut out = String::new();
        for chunk in ["mail <EMA", "IL_ADDRESS", "_1> now <", "b"] {
            out.push_str(&p.push(&g, chunk));
        }
        out.push_str(&p.flush(&g));
        assert_eq!(t, "<EMAIL_ADDRESS_1>");
        assert_eq!(out, "mail ada@lovelace.dev now <b");
    }

    #[test]
    fn tool_call_arguments_are_masked_as_json() {
        // Finding #73: JSON escapes (\n, \t, \") hid values from the patterns.
        for (text, leaked) in [
            (
                "A=1\nAWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI7MDENGbPxRfiCY",
                "wJalrXUtnFEMI7MDENGbPxRfiCY",
            ),
            ("notes\nAKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"),
            ("x\tghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdef"),
            (r#"password = "hunter2correcthorse""#, "hunter2"),
            (r#"{"api_key": "a1b2c3d4e5f6"}"#, "a1b2"),
            ("to:\nada@lovelace.dev", "ada@lovelace.dev"),
        ] {
            let g = guard(&PrivacyConfig::default());
            let args = serde_json::json!({"path": "x", "content": text}).to_string();
            let result = mask(&g, text);
            let masked_args = g.mask_json(&args).unwrap();
            assert!(!result.contains(leaked), "{leaked} leaked: {result}");
            assert!(!masked_args.contains(leaked), "{leaked} leaked: {masked_args}");
            let parsed: serde_json::Value = serde_json::from_str(&masked_args).expect("still JSON");
            // The same placeholder as in the tool result.
            assert_eq!(parsed["content"], result, "{masked_args}");
            // Round trip: the tool runs on exactly what the model meant (finding #73).
            assert_eq!(g.unmask(&masked_args, true), args);
        }
        // Keys are masked too, and text that isn't JSON is masked as text.
        let g = guard(&PrivacyConfig::default());
        let masked = g.mask_json(r#"{"ada@lovelace.dev": 1}"#).unwrap();
        assert_eq!(masked, r#"{"<EMAIL_ADDRESS_1>":1}"#);
        assert_eq!(
            g.mask_json("{not json ada@lovelace.dev").unwrap(),
            "{not json <EMAIL_ADDRESS_1>"
        );
        // Nothing to mask: sent byte for byte as it came.
        assert_eq!(g.mask_json(r#"{ "a" : 1 }"#).unwrap(), r#"{ "a" : 1 }"#);
    }

    #[test]
    fn a_value_masked_once_is_masked_wherever_it_appears() {
        let g = guard(&PrivacyConfig {
            allow: vec!["help@acme.io".into()],
            ..Default::default()
        });
        assert_eq!(mask(&g, "key AKIAIOSFODNN7EXAMPLE"), "key <SECRET_1>");
        // Glued to other letters the pattern's \b anchors don't match; the vault still does.
        assert_eq!(mask(&g, "xAKIAIOSFODNN7EXAMPLEy"), "x<SECRET_1>y");
        // The allow list still wins.
        assert_eq!(mask(&g, "help@acme.io"), "help@acme.io");

        // A short value only as a whole word: masking "Ada" leaves "Adapter" alone.
        // (Deny-list terms match anywhere on purpose; this is a name the vault learned.)
        let g = guard(&PrivacyConfig::default());
        let token = g.lock().token("PERSON", "Ada");
        assert_eq!(
            mask(&g, "Adapter for Ada."),
            format!("Adapter for {token}.")
        );
    }

    #[test]
    fn tool_descriptions_and_schemas_are_masked_but_not_names() {
        let g = guard(&PrivacyConfig {
            deny: vec!["Acme".into()],
            ..Default::default()
        });
        assert_eq!(
            mask(&g, "Ask ada@lovelace.dev at Acme"),
            "Ask <EMAIL_ADDRESS_1> at <DENYLIST_1>"
        );
        let mut parameters = serde_json::json!({
            "type": "object",
            "properties": {"Acme": {"type": "string", "description": "an Acme id"}}
        });
        assert!(g.mask_value(&mut parameters, false).unwrap());
        // Schema property NAMES stay: the model calls tools by them.
        assert!(parameters["properties"].get("Acme").is_some());
        assert_eq!(
            parameters["properties"]["Acme"]["description"],
            "an <DENYLIST_1> id"
        );
    }

    #[test]
    fn config_check_rejects_unknown_entity() {
        let bad = PrivacyConfig {
            entities: vec!["CAT".into()],
            ..Default::default()
        };
        assert!(bad.check().unwrap_err().contains("unknown entity"));
        assert!(PrivacyConfig::default().check().is_ok());
    }
}
