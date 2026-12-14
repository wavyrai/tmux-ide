//! Dev-only: opens one port forward (#899) the way the app does, for
//! `apps/tmux-gpui/bridge/manual/native-port-forward-smoke.mjs`. Not run by CI.
//! Reads the daemon record from `TMUX_IDE_PORT_FORWARD_PROBE_RECORD` and the
//! remote port from `TMUX_IDE_PORT_FORWARD_PROBE_PORT`, prints one JSON line,
//! then answers each `state` line on stdin with the forward's state. It
//! closes the forward and exits when stdin closes.
#![allow(clippy::unwrap_used, clippy::expect_used)]
#[cfg(unix)]
fn main() {
    use herdr_client::tmux_daemon::{CatalogSource, ForwardPolicy, ForwardState, PortForward};
    use serde_json::json;
    use std::io::BufRead;
    let record = std::env::var_os("TMUX_IDE_PORT_FORWARD_PROBE_RECORD").expect("record");
    let port: u32 = std::env::var("TMUX_IDE_PORT_FORWARD_PROBE_PORT")
        .expect("port")
        .parse()
        .expect("port number");
    let source = CatalogSource::Local(record.into());
    let forward = match PortForward::open(source, port, ForwardPolicy::default()) {
        Ok(forward) => forward,
        Err(error) => {
            println!("{}", json!({"type":"error","error":format!("{error:?}")}));
            return;
        }
    };
    println!(
        "{}",
        json!({"type":"open","localPort":forward.local_port(),"remotePort":forward.remote_port()})
    );
    for line in std::io::stdin().lock().lines() {
        if line.map(|l| l.trim() == "state").unwrap_or(false) {
            let state = match forward.state() {
                ForwardState::Open { connections } => json!({"open":connections}),
                ForwardState::Unreachable => json!("unreachable"),
                ForwardState::Closed => json!("closed"),
            };
            println!("{}", json!({"type":"state","state":state}));
        }
    }
    forward.close();
}

#[cfg(not(unix))]
fn main() {}
