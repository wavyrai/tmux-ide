//! What the fake daemons of the tests share: they read a whole request, its
//! body too, and refuse what the real daemon's capabilities route refuses. A
//! fake that answered GET there hid that the route probe always failed (#1012).
#![allow(clippy::unwrap_used)]
use std::{io::Read, net::TcpStream};

pub(crate) struct Request {
    pub(crate) head: String,
    pub(crate) body: String,
}
impl Request {
    /// `None` once the client closed the connection.
    pub(crate) fn read(stream: &mut TcpStream) -> Option<Self> {
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            stream.read_exact(&mut byte).ok()?;
            head.push(byte[0]);
            assert!(head.len() < 8192);
        }
        let head = String::from_utf8(head).unwrap();
        let length = header(&head, "content-length").map_or(0, |length| length.parse().unwrap());
        let mut body = vec![0; length];
        stream.read_exact(&mut body).ok()?;
        Some(Self {
            head,
            body: String::from_utf8(body).unwrap(),
        })
    }
    pub(crate) fn method(&self) -> &str {
        self.head.split(' ').next().unwrap()
    }
    pub(crate) fn path(&self) -> &str {
        let target = self.head.split(' ').nth(1).unwrap();
        target.split('?').next().unwrap()
    }
    /// The status the real daemon refuses this request with, for the owner's
    /// `token`; `None` when it serves it. Knows the capabilities route only.
    pub(crate) fn refusal(&self, token: &str) -> Option<u16> {
        if self.path() != "/api/v2/capabilities" {
            return None;
        }
        if header(&self.head, "authorization") != Some(&format!("Bearer {token}")) {
            return Some(401);
        }
        if self.method() != "POST" {
            return Some(404);
        }
        (self.body != "{}").then_some(400)
    }
}
fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

/// The daemon's own test (`daemon-capabilities-auth.test.ts`) sends the same
/// requests to its real routes and expects the same statuses.
#[test]
fn the_fake_refuses_what_the_daemon_refuses() {
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../../../../../../packages/daemon/src/command-center/capability-request.cases.json"
    ))
    .unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let bearer = case["bearer"].as_str().map_or(String::new(), |token| {
            format!("Authorization: Bearer {token}\r\n")
        });
        let request = Request {
            head: format!(
                "{} /api/v2/capabilities HTTP/1.1\r\n{bearer}\r\n",
                case["method"].as_str().unwrap()
            ),
            body: case["body"].as_str().unwrap_or_default().into(),
        };
        assert_eq!(
            u64::from(request.refusal("owner").unwrap_or(200)),
            case["status"].as_u64().unwrap(),
            "{}",
            case["name"]
        );
    }
}
