use super::{Error, ServerClient};
use serde::Deserialize;
#[derive(Deserialize)]
struct Response {
    status: String,
    daemon: super::CatalogEventIdentity,
    capabilities: Capabilities,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Capabilities {
    #[serde(default)]
    native_surfaces: Option<Native>,
}
/// A later daemon may add a field here (#1245). Which daemon this is and the
/// version stay exact, and a change in meaning has a new version.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Native {
    supported: bool,
    #[serde(rename = "available")]
    _available: bool,
    protocol_version: u16,
}
/// What one capabilities answer grants an issue (#978).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Granted {
    pub(super) native_surfaces: bool,
    pub(super) many_pane: bool,
}
/// The one capabilities request an issue sends (#978): native surfaces and
/// many-pane in one query when both are wanted. Every daemon reads each query
/// key on its own and ignores the others, so the merged answer is the two
/// separate answers in one body.
pub(super) fn capabilities_path(native_surfaces: bool, many_pane: bool) -> Option<&'static str> {
    match (native_surfaces, many_pane) {
        (true, true) => Some("api/v2/capabilities?nativeSurfaces=1&manyPane=1"),
        (true, false) => Some("api/v2/capabilities?nativeSurfaces=1"),
        (false, true) => Some(super::capability::MANY_PANE_CAPABILITY_PATH),
        (false, false) => None,
    }
}
impl ServerClient {
    /// #978: what this daemon grants an issue, from one capabilities request
    /// at most, answered from the cache for the same daemon instance and
    /// product version. Native surfaces are an optional local optimization:
    /// unsupported or failed negotiation keeps the graphics fallback, and a
    /// positive answer must match the authenticated daemon identity. A failed
    /// request grants nothing and is asked again by the next issue.
    pub(super) fn granted_capabilities(
        &self,
        graphics: bool,
        many_pane: bool,
    ) -> Result<Granted, Error> {
        let local = (graphics && cfg!(target_os = "macos"))
            .then(|| self.daemon.local().ok())
            .flatten()
            .filter(|local| self.scope().generation == local.record.instance_id);
        let Some(path) = capabilities_path(local.is_some(), many_pane) else {
            return Ok(Granted::default());
        };
        let key = cache::Key {
            instance: self.scope().generation.clone(),
            version: self.product_version().unwrap_or_default(),
            path,
        };
        let answer = match cache::get(&key) {
            Some(answer) => Some(answer),
            None => {
                let answer = self.daemon.post_resource(path, b"{}").ok();
                self.assert_current()?;
                if let Some(answer) = answer.as_ref().filter(|answer| answered(answer)) {
                    cache::put(key, answer.clone());
                }
                answer
            }
        };
        let native_surfaces = match local {
            Some(local) => {
                local.check_record()?;
                (answer.as_deref()).is_some_and(|bytes| available(bytes, &local.record))
            }
            None => false,
        };
        let many_pane =
            many_pane && (answer.as_deref()).is_some_and(super::capability::advertises_many_pane);
        Ok(Granted {
            native_surfaces,
            many_pane,
        })
    }
}
/// Whether a capabilities answer may be kept: the daemon said `ok`.
fn answered(bytes: &[u8]) -> bool {
    #[derive(Deserialize)]
    struct Status {
        status: String,
    }
    serde_json::from_slice::<Status>(bytes).is_ok_and(|answer| answer.status == "ok")
}
/// #978: capabilities answers by daemon instance, product version and query.
/// They outlive `forget_known_servers` and a worker reset: a daemon instance
/// answers the same for as long as it runs, and a restarted daemon is a new
/// instance. At most `CACHED` answers are kept.
mod cache {
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub(super) struct Key {
        pub(super) instance: String,
        pub(super) version: String,
        pub(super) path: &'static str,
    }
    type Answers = Vec<(Key, Vec<u8>)>;
    const CACHED: usize = 8;
    #[cfg(not(test))]
    static ANSWERS: std::sync::Mutex<Answers> = std::sync::Mutex::new(Vec::new());
    #[cfg(not(test))]
    fn with<T>(f: impl FnOnce(&mut Answers) -> T) -> Option<T> {
        ANSWERS.lock().ok().map(|mut answers| f(&mut answers))
    }
    // Each test thread has its own cache: fixtures share instance ids.
    #[cfg(test)]
    thread_local!(static ANSWERS: std::cell::RefCell<Answers> = const { std::cell::RefCell::new(Vec::new()) });
    #[cfg(test)]
    fn with<T>(f: impl FnOnce(&mut Answers) -> T) -> Option<T> {
        Some(ANSWERS.with(|answers| f(&mut answers.borrow_mut())))
    }
    pub(super) fn get(key: &Key) -> Option<Vec<u8>> {
        with(|answers| {
            (answers.iter())
                .find(|(cached, _)| cached == key)
                .map(|(_, answer)| answer.clone())
        })
        .flatten()
    }
    pub(super) fn put(key: Key, answer: Vec<u8>) {
        with(|answers| {
            answers.retain(|(cached, _)| *cached != key);
            if answers.len() >= CACHED {
                answers.remove(0);
            }
            answers.push((key, answer));
        });
    }
    /// Forgets every answer this test thread cached.
    #[cfg(test)]
    pub(in crate::tmux_daemon) fn forget() {
        with(Vec::clear);
    }
}
#[cfg(test)]
pub(super) use cache::forget as forget_capabilities;
fn available(bytes: &[u8], record: &super::record::Record) -> bool {
    let Ok(value) = serde_json::from_slice::<Response>(bytes) else {
        return false;
    };
    value.status == "ok"
        && value.daemon.instance_id == record.instance_id
        && value.daemon.protocol_version == record.protocol_version
        && value.daemon.product_version == record.product_version
        && value.daemon.started_at == record.started_at
        && value.daemon.environment_id == record.environment_id
        && value
            .capabilities
            .native_surfaces
            .is_some_and(|v| v.supported && v.protocol_version == 116)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn positive_support_requires_exact_current_identity_and_version()
    -> Result<(), serde_json::Error> {
        let daemon = json!({"instanceId":"e01ce8ee-74d8-40d0-9a59-a096050a6ade","protocolVersion":4,
            "productVersion":"2.9.12","startedAt":"2026-10-25T00:00:00Z"});
        let mut raw = daemon.clone();
        raw["pid"] = json!(123);
        raw["port"] = json!(1234);
        raw["bindHostname"] = json!("127.0.0.1");
        raw["authToken"] = json!("fixture");
        let record = serde_json::from_value(raw)?;
        let response = json!({"status":"ok","daemon":daemon,"capabilities":{"nativeSurfaces":{"supported":true,"available":true,"protocolVersion":116}}});
        assert!(available(response.to_string().as_bytes(), &record));
        let mut waiting = response.clone();
        waiting["capabilities"]["nativeSurfaces"]["available"] = json!(false);
        assert!(available(waiting.to_string().as_bytes(), &record));
        for (key, value) in [
            ("instanceId", json!("e01ce8ee-74d8-40d0-9a59-a096050a6adf")),
            ("protocolVersion", json!(5)),
            ("productVersion", json!("different")),
            ("startedAt", json!("different")),
            (
                "environmentId",
                json!("e01ce8ee-74d8-40d0-9a59-a096050a6adf"),
            ),
        ] {
            let mut changed = response.clone();
            changed["daemon"][key] = value;
            assert!(!available(changed.to_string().as_bytes(), &record));
        }
        for support in [
            json!({"supported":false,"available":false,"protocolVersion":116}),
            json!({"supported":true,"available":true,"protocolVersion":115}),
            json!({"supported":true,"available":true,"protocolVersion":117}),
            json!(null),
        ] {
            let mut changed = response.clone();
            changed["capabilities"]["nativeSurfaces"] = support;
            assert!(!available(changed.to_string().as_bytes(), &record));
        }
        assert!(!available(b"{}", &record));
        Ok(())
    }
    /// #1197: the offer from the example the daemon's own tests read too.
    #[test]
    fn a_later_daemon_offers_native_surfaces_as_the_example_says() -> Result<(), serde_json::Error>
    {
        let offers = ("capabilities", "every offer");
        let mut raw = crate::from_the_future::message(offers.0, offers.1)["daemon"].clone();
        raw["pid"] = json!(123);
        raw["port"] = json!(1234);
        raw["bindHostname"] = json!("127.0.0.1");
        raw["authToken"] = json!("fixture");
        let record = serde_json::from_value(raw)?;
        crate::from_the_future::check_reader(offers, "nativeSurfaces", |answer| {
            available(answer.to_string().as_bytes(), &record).then_some(())
        });
        Ok(())
    }
}
