//! The operator's Node receiver owns verified TLS and transport deadlines.
//! Only Sapflow handles the RTMP state machine, framing and flow control.
#![forbid(unsafe_code)]
use sapflow_rtmp::TrackSet;
use sapflow_rtmp::client::{ClientError, Publisher, PublisherConfig, PublisherState};
use wasm_bindgen::prelude::*;

fn failed(_: ClientError) -> JsValue {
    JsValue::from_str("Sapflow could not continue the RTMP publication.")
}

#[wasm_bindgen]
pub struct Output(Publisher);

#[wasm_bindgen]
impl Output {
    #[wasm_bindgen(constructor)]
    pub fn new(app: String, key: String, url: String, seed: u64) -> Result<Output, JsValue> {
        Self::create(app, key, url, seed, TrackSet::AudioVideo)
    }

    #[wasm_bindgen(js_name = audioOnly)]
    pub fn audio_only(app: String, key: String, url: String, seed: u64) -> Result<Output, JsValue> {
        Self::create(app, key, url, seed, TrackSet::AudioOnly)
    }

    fn create(
        app: String,
        key: String,
        url: String,
        seed: u64,
        tracks: TrackSet,
    ) -> Result<Output, JsValue> {
        let mut publisher =
            Publisher::new(PublisherConfig::new(app, key, url), seed, 0).map_err(failed)?;
        publisher.declare_tracks(tracks).map_err(failed)?;
        Ok(Output(publisher))
    }

    pub fn ready(&self) -> bool {
        self.0.state() == PublisherState::Publishing
    }

    pub fn receive(&mut self, bytes: &[u8], now: u64) -> Result<(), JsValue> {
        self.0.feed(bytes, now).map_err(failed)
    }

    pub fn tick(&mut self, now: u64) -> Result<(), JsValue> {
        self.0.tick(now).map_err(failed)
    }

    pub fn pending(&self) -> usize {
        self.0.queued_output_bytes()
    }

    pub fn take(&mut self) -> Vec<u8> {
        self.0.take_output()
    }

    pub fn media(&mut self, kind: u8, ms: u32, data: &[u8]) -> Result<(), JsValue> {
        match kind {
            0 => self.0.send_aac_config_at(ms, data),
            1 => self.0.send_aac(ms, data),
            2 => self.0.send_avc_config_at(ms, data),
            3 | 4 => self.0.send_avc(ms, 0, kind == 3, data),
            _ => return Err(JsValue::from_str("Invalid programme sample.")),
        }
        .map_err(failed)
    }

    pub fn finish(&mut self) -> Result<(), JsValue> {
        self.0.finish().map_err(failed)
    }
}
