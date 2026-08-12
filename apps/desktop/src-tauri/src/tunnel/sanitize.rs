//! Sensitive-value sanitisation for the tunnel client's captured output
//! (plan §42 "Sanitise sensitive values before logging", §53 "credentials
//! never in ... logs").
//!
//! `sanitize` masks two classes of secrets before a line reaches the log tail
//! or the UI:
//!
//! 1. OpenAI-style API keys: `sk-` followed by base62-ish characters.
//! 2. `name=value` / `name: value` assignments where `name` ends in
//!    `token|key|secret|password|authorization` (case-insensitive, tolerant of
//!    the `_`/`-`/`.` connectors in names like `api_key` / `api-key`).
//!
//! Rule 1 alone neutralises OpenAI keys (they all start with `sk-`); rule 2 is
//! a second line of defence for non-`sk-` secret values that appear in
//! `name=value` form. The exact rules can be tightened during manual
//! validation without touching any caller.

use regex::Regex;
use std::sync::OnceLock;

/// `sk-<base62-ish>` OpenAI-style API keys.
fn sk_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\bsk-[A-Za-z0-9_-]+").expect("sk-key regex is valid"))
}

/// `name=value` / `name: value` where `name` ends in a secret keyword.
///
/// Group 1 captures the connector character (or string start) immediately
/// before the keyword so names like `api_key` / `api-key` / `OPENAI_API_KEY`
/// are masked without matching inside unrelated words (`monkey=x` stays
/// untouched). Group 2 is the keyword, group 3 the separator.
fn secret_assignment_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)(^|[^a-z0-9])(token|key|secret|password|authorization)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+(?:\s+\S+)*)"#,
        )
        .expect("secret-assignment regex is valid")
    })
}

/// Masks API keys and secret assignments in `line`, returning a safe string.
pub fn sanitize(line: &str) -> String {
    let masked_keys = sk_key_re().replace_all(line, "sk-***");
    secret_assignment_re()
        .replace_all(&masked_keys, |caps: &regex::Captures<'_>| {
            let connector = caps.get(1).expect("connector group present").as_str();
            let keyword = caps.get(2).expect("keyword group present").as_str();
            let separator = caps.get(3).expect("separator group present").as_str();
            format!("{connector}{keyword}{separator}***")
        })
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::sanitize;

    #[test]
    fn masks_sk_api_keys() {
        assert_eq!(sanitize("key sk-abc123DEF456xyz"), "key sk-***");
        assert_eq!(sanitize("sk-123"), "sk-***");
    }

    #[test]
    fn masks_secret_assignments() {
        assert_eq!(sanitize("OPENAI_API_KEY=sk-abc123"), "OPENAI_API_KEY=***");
        assert_eq!(sanitize("api_key: sk-abc123"), "api_key: ***");
        assert_eq!(sanitize("api-key=sk-abc123"), "api-key=***");
        assert_eq!(
            sanitize("Authorization: Bearer abc.def.ghi"),
            "Authorization: ***"
        );
        assert_eq!(sanitize("password=hunter2"), "password=***");
    }

    #[test]
    fn masks_nested_key_in_assignment_value() {
        // The sk-key rule masks the value first; the assignment rule then
        // collapses it fully — either way the raw secret never appears.
        assert_eq!(sanitize("api_key=sk-abc123"), "api_key=***");
        assert_eq!(sanitize("secret:sk-abc123"), "secret:***");
    }

    #[test]
    fn does_not_match_keywords_inside_plain_words() {
        assert_eq!(sanitize("monkey=banana"), "monkey=banana");
        assert_eq!(sanitize("valet parking"), "valet parking");
    }

    #[test]
    fn leaves_plain_output_untouched() {
        assert_eq!(
            sanitize("Secure MCP Tunnel connected to tunnel t-1"),
            "Secure MCP Tunnel connected to tunnel t-1"
        );
    }
}
