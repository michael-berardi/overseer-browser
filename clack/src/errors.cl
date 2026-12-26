use serde_json::{json, Value};

pub struct CliError { pub code: String, pub message: String, pub details: Value }

pub fn fail(code: &str, message: &str) -> CliError { CliError { code: code.to_string(), message: message.to_string(), details: Value::Null } }
pub fn usage(message: &str) -> CliError { fail("usage", message) }

// The JSON error envelope; `details` appears only when there is something to add.
pub fn envelope(e: &CliError) -> Value {
    let mut error = json!({"code": e.code, "message": e.message});
    if !e.details.is_null() { crate::protocol::put(&mut error, "details", e.details.clone()); }
    json!({"ok": false, "error": error})
}
