//! The mockup's states as view models (#895 mockup, 30 Nov 2026): 1 split and
//! streaming, 2 a permission waiting, 3 a tool call with its diff then a
//! daemon restart, 4 a remote chat reconnecting, 5 not installed. State 6
//! (Home and the sidebar) is drawn from marks alone, in the gallery.
use super::model::*;
use std::time::Duration;

pub(crate) const STATES: [&str; 6] = [
    "Split, streaming",
    "Permission waiting",
    "Tool call with diff",
    "Remote, reconnecting",
    "Not installed",
    "Home + sidebar",
];

const FIRST_PROMPT: &str = "The reconnect test flakes about one run in ten. Find out why and fix it. Screenshot of a failing run attached.";

fn user(text: &str, image: Option<&str>) -> Item {
    Item::User {
        text: text.into(),
        images: image
            .map(|name| ImageRef {
                name: name.into(),
                path: None,
            })
            .into_iter()
            .collect(),
    }
}

fn said(markdown: &str) -> Item {
    Item::Assistant {
        markdown: markdown.into(),
        streaming: false,
    }
}

fn step(kind: ToolKind, verb: &str, subject: &str, detail: Option<&str>) -> Step {
    Step {
        kind,
        verb: verb.into(),
        subject: subject.into(),
        detail: detail.map(Into::into),
        status: StepStatus::Done,
        diff: None,
    }
}

/// "3 steps · read 2 files, searched once".
fn fold(reads: usize, searches: usize, runs: usize) -> Item {
    let mut steps = Vec::new();
    for at in 0..reads {
        steps.push(step(
            ToolKind::Read,
            "Read",
            &format!("packages/daemon/src/chat/lane{at}.ts"),
            None,
        ));
    }
    for _ in 0..searches {
        steps.push(step(ToolKind::Search, "Search", "synchronized", None));
    }
    for _ in 0..runs {
        steps.push(step(ToolKind::Execute, "Run", "npm test -- lane", None));
    }
    Item::Steps { steps }
}

fn earlier() -> Vec<Item> {
    vec![
        user(
            "Run the chat lane tests and tell me which ones are slow.",
            None,
        ),
        Item::Tools {
            steps: vec![step(
                ToolKind::Execute,
                "Run",
                "cargo test chat",
                Some("24 passed · 41 s"),
            )],
        },
        said(
            "All 24 pass. `snapshot_over_cap` is the slow one at 9 s; it builds a 4 MiB chat on every run.",
        ),
    ]
}

fn local(turn: Turn, usage: u8, items: Vec<Item>) -> ViewModel {
    ViewModel {
        agent: Agent::claude_code(),
        title: Some("Fix flaky reconnect test".into()),
        machine: Machine::this_mac(),
        machines_connected: 2,
        login: Some("Claude Max subscription".into()),
        usage: Some(usage),
        mode: Some("Default".into()),
        link: Link::Live,
        unsaved: None,
        turn,
        items,
        permission: None,
        install: Install::Found,
    }
}

/// The streaming reply in state 1, before the words the gallery streams in.
pub(crate) const STREAMING: &str = "So far every run passes with the wait in place. I'll look at the snapshot branch next, since a";

pub(crate) fn state(n: usize) -> ViewModel {
    match n {
        1 => streaming(),
        2 => waiting(),
        3 => with_diff(),
        4 => reconnecting(),
        _ => not_installed(),
    }
}

fn streaming() -> ViewModel {
    let mut items = earlier();
    items.extend([
        user(FIRST_PROMPT, Some("flake.png")),
        fold(2, 1, 0),
        said(
            "The test drops the link and subscribes again, but it checks the transcript before the missed events arrive. When the daemon answers with a snapshot instead of events, the order changes and the check runs one frame early.\n\nI added a wait for `synchronized` before the check.",
        ),
        Item::Tools {
            steps: vec![Step {
                status: StepStatus::Running,
                ..step(
                    ToolKind::Execute,
                    "Run",
                    "npm test -- reconnect --repeat 20",
                    Some("12 of 20 runs"),
                )
            }],
        },
        Item::Assistant {
            markdown: STREAMING.into(),
            streaming: true,
        },
    ]);
    local(Turn::Running, 31, items)
}

fn waiting() -> ViewModel {
    let mut items = earlier();
    items.extend([
        user(FIRST_PROMPT, Some("flake.png")),
        fold(2, 1, 0),
        said(
            "The test checks the transcript before the missed events arrive. I added a wait for `synchronized`. Next I'll run it 20 times to be sure.",
        ),
    ]);
    ViewModel {
        permission: Some(Permission {
            key: Default::default(),
            title: "Claude Code wants to run a command".into(),
            body: "npm test -- reconnect --repeat 20".into(),
            context: Some("in ~/Developer/tmux-ide".into()),
            always: Some("Yes, and don't ask again for npm test commands".into()),
            more: vec![
                PermissionOption {
                    id: "allow_session".into(),
                    label: "Allow for this session".into(),
                    lasting: false,
                },
                PermissionOption {
                    id: "reject_always".into(),
                    label: "Always deny npm test".into(),
                    lasting: false,
                },
            ],
            waiting: Some("waiting · 2 min".into()),
        }),
        ..local(Turn::Running, 31, items)
    }
}

fn diff() -> Diff {
    use DiffLine::*;
    let line = |n, text: &str| (n, text.to_owned());
    let (a, b, c) = (
        line(41, "    await link.drop();"),
        line(42, "    await link.restore();"),
        line(43, "    expect(viewer.items()).toEqual(expected);"),
    );
    Diff {
        open: true,
        lines: vec![
            Hunk("@@ -41,8 +41,11 @@ describe(\"resubscribe\")".into()),
            Context(a.0, a.1),
            Removed(b.0, b.1.clone()),
            Removed(c.0, c.1.clone()),
            Added(42, b.1),
            Added(
                43,
                "    // A snapshot or the missed events: wait for either.".into(),
            ),
            Added(44, "    await viewer.until(\"synchronized\");".into()),
            Added(
                45,
                "    expect(viewer.lastSeq()).toBe(daemon.seq());".into(),
            ),
            Added(46, c.1),
            Context(47, "  });".into()),
        ],
    }
}

fn with_diff() -> ViewModel {
    let items = vec![
        user(FIRST_PROMPT, Some("flake.png")),
        fold(3, 1, 0),
        said("The wait goes in the shared helper, so both lane tests use it."),
        Item::Tools {
            steps: vec![
                Step {
                    diff: Some(diff()),
                    ..step(
                        ToolKind::Edit,
                        "Edit",
                        "packages/daemon/src/chat/lane.test.ts",
                        None,
                    )
                },
                step(
                    ToolKind::Execute,
                    "Run",
                    "npm test -- reconnect --repeat 20",
                    Some("20 of 20 passed"),
                ),
            ],
        },
        said("Fixed. The test waited for the wrong moment, not the code. 20 runs out of 20 pass."),
        user(
            "Good. Now check the same test against a remote daemon.",
            Some("remote.png"),
        ),
        Item::Tools {
            steps: vec![Step {
                status: StepStatus::Stopped,
                ..step(
                    ToolKind::Execute,
                    "Run",
                    "npm test -- reconnect --remote",
                    Some("stopped"),
                )
            }],
        },
        Item::Notice(Notice::DaemonRestarted),
    ];
    local(Turn::Interrupted, 46, items)
}

fn reconnecting() -> ViewModel {
    let items = vec![
        user(
            "What does the upload client do when the bucket answers 403?",
            None,
        ),
        Item::Tools {
            steps: vec![step(
                ToolKind::Search,
                "Search",
                "status === 403",
                Some("3 matches"),
            )],
        },
        said(
            "It treats 403 like any other error: `retryWithBackoff` tries again with no limit, up to 30 s apart. Nothing tells the user why the upload stalls.",
        ),
        user(
            "Uploads retry forever when the bucket says 403. Make them give up after the first 403 and show why.",
            None,
        ),
        fold(3, 1, 1),
        said(
            "A 403 is not worth a retry: the credentials won't change between tries. I'll treat 401 and 403 as final and keep backoff for 429 and 5xx.",
        ),
        Item::Tools {
            steps: vec![Step {
                diff: Some(Diff {
                    open: false,
                    lines: (0..18)
                        .map(|n| DiffLine::Added(n, String::new()))
                        .chain((0..6).map(|n| DiffLine::Removed(n, String::new())))
                        .collect(),
                }),
                ..step(ToolKind::Edit, "Edit", "src/uploads/retry.ts", None)
            }],
        },
    ];
    ViewModel {
        agent: Agent::claude_code(),
        title: Some("Retry policy for uploads".into()),
        machine: Machine {
            name: "spark".into(),
            local: false,
        },
        machines_connected: 2,
        login: Some("Claude API key".into()),
        usage: Some(58),
        mode: Some("Default".into()),
        link: Link::Away {
            attempt: 3,
            next_in: Duration::from_secs(4),
        },
        unsaved: None,
        turn: Turn::Running,
        items,
        permission: Some(Permission {
            key: Default::default(),
            title: "Claude Code wants to run a command".into(),
            body: "pnpm test uploads".into(),
            context: None,
            always: Some("Yes, and don't ask again for pnpm test commands".into()),
            more: Vec::new(),
            waiting: None,
        }),
        install: Install::Found,
    }
}

fn not_installed() -> ViewModel {
    ViewModel {
        agent: Agent::codex(),
        title: None,
        machine: Machine {
            name: "spark".into(),
            local: false,
        },
        machines_connected: 2,
        login: None,
        usage: None,
        mode: None,
        link: Link::Live,
        unsaved: None,
        turn: Turn::Idle,
        items: Vec::new(),
        permission: None,
        install: Install::Missing(Missing {
            agents: vec![
                (Agent::claude_code(), Presence::Found),
                (
                    Agent::codex(),
                    Presence::NotFound("Not found on PATH or in ~/.tmux-ide/agents".into()),
                ),
            ],
            command: "tmux-ide doctor --agents".into(),
        }),
    }
}

/// State 1 while its history can't be saved.
#[cfg(any(test, feature = "visual-capture"))]
pub(crate) fn unsaved(reason: herdr_client::tmux_daemon::SavingReason) -> ViewModel {
    let folder = "/Users/dev/.tmux-ide/chats/chat_b3f1".to_owned();
    ViewModel {
        unsaved: Some(Unsaved {
            reason,
            folder: Some(folder),
        }),
        ..state(1)
    }
}
