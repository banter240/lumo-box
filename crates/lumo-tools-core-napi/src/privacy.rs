//! napi seam for crates/lumo-privacy (the guard from lumo-code's privacy
//! module). One guard per conversation keeps placeholders stable across
//! requests; the stream helper restores placeholders that arrive split over
//! several chunks.

use std::sync::{Arc, Mutex};

use lumo_privacy::{Guard, Pending, PrivacyConfig};
use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi]
pub struct PrivacyGuard {
    inner: Arc<Guard>,
}

#[napi]
impl PrivacyGuard {
    /// `config` follows the guard's PrivacyConfig shape (serde-compatible):
    /// `{ entities?: string[], deny?: string[], allow?: string[] }`.
    #[napi(constructor)]
    pub fn new(config: Option<serde_json::Value>) -> Result<Self> {
        let cfg: PrivacyConfig = match config {
            Some(v) if !v.is_null() => serde_json::from_value(v)
                .map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?,
            _ => PrivacyConfig::default(),
        };
        cfg.check().map_err(|e| Error::new(Status::InvalidArg, e))?;
        Ok(Self {
            inner: Arc::new(Guard::new(&cfg, Vec::new())),
        })
    }

    #[napi]
    pub fn mask(&self, text: String) -> Result<String> {
        self.inner
            .mask(&text)
            .map_err(|e| Error::new(Status::GenericFailure, e))
    }

    #[napi]
    pub fn mask_json(&self, text: String) -> Result<String> {
        self.inner
            .mask_json(&text)
            .map_err(|e| Error::new(Status::GenericFailure, e))
    }

    /// Mask every string in a JSON value (object keys too when `keys`).
    #[napi]
    pub fn mask_value(
        &self,
        value: serde_json::Value,
        keys: Option<bool>,
    ) -> Result<serde_json::Value> {
        let mut out = value;
        self.inner
            .mask_value(&mut out, keys.unwrap_or(false))
            .map_err(|e| Error::new(Status::GenericFailure, e))?;
        Ok(out)
    }

    /// Put real values back; `json` escapes them for a JSON string context.
    #[napi]
    pub fn unmask(&self, text: String, json: Option<bool>) -> String {
        self.inner.unmask(&text, json.unwrap_or(false))
    }
}

#[napi]
pub struct PrivacyStream {
    guard: Arc<Guard>,
    pending: Mutex<Pending>,
}

#[napi]
impl PrivacyStream {
    #[napi(constructor)]
    pub fn new(guard: &PrivacyGuard) -> Self {
        Self {
            guard: guard.inner.clone(),
            pending: Mutex::new(Pending::default()),
        }
    }

    /// Feed one streamed chunk; returns the unmasked part that is ready.
    #[napi]
    pub fn push(&self, chunk: String) -> String {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.push(&self.guard, &chunk)
    }

    /// End of stream: flush whatever the buffer still holds.
    #[napi]
    pub fn flush(&self) -> String {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.flush(&self.guard)
    }
}
