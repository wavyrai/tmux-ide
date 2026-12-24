#![allow(clippy::unwrap_used)]
use super::line;

#[test]
fn credentials_go_and_the_rest_of_the_line_stays() {
    let token = "q7Zk-3f_0aBcDeFgHiJkLmNoPqRsTuVwXyZ01234567";
    for (text, shown) in [
        (
            format!("listening with {token} on 4111"),
            "listening with [redacted] on 4111",
        ),
        (
            "GET /api?ticket=abc&mode=x 200".into(),
            "GET /api?ticket=[redacted]&mode=x 200",
        ),
        (
            "Authorization: Bearer abc.def ok".into(),
            "Authorization: [redacted] ok",
        ),
        (
            "sent Bearer abc.def, retry".into(),
            "sent Bearer [redacted], retry",
        ),
        (
            r#"{"authToken":"short","port":4111}"#.into(),
            r#"{"authToken":"[redacted]","port":4111}"#,
        ),
        (
            r#"{"msg":"{\"token\":\"short\",\"a\":1}"}"#.into(),
            r#"{"msg":"{\"token\":\"[redacted]\",\"a\":1}"}"#,
        ),
        (
            "password = hunter2; next".into(),
            "password = [redacted]; next",
        ),
        (
            "run --password hunter2 now".into(),
            "run --password [redacted] now",
        ),
        (
            "clone https://me:pw@example.test/x".into(),
            "clone https://[redacted]@example.test/x",
        ),
        (
            "instance d9c81ebd-5785-45a3-9206-a2aa497d68fc".into(),
            "instance d9c81ebd-5785-45a3-9206-a2aa497d68fc",
        ),
        (
            "Error: listen EADDRINUSE: address already in use 127.0.0.1:4111".into(),
            "Error: listen EADDRINUSE: address already in use 127.0.0.1:4111",
        ),
    ] {
        assert_eq!(line(&text, &[]), shown);
    }
}
#[test]
fn a_known_token_goes_in_any_shape_and_escapes_cannot_hide_it() {
    assert_eq!(line("x short-one y", &["short-one"]), "x [redacted] y");
    assert_eq!(
        line("x sho\u{1b}[31mrt-one y", &["short-one"]),
        "x [redacted] y"
    );
    assert_eq!(
        line("a\u{7}b\u{202e}c\td\u{1b}]0;title\u{7}e", &[]),
        "abc de"
    );
    // Nothing here may panic or loop, whatever the bytes.
    for text in [
        "",
        "token",
        "token=",
        "--token",
        "Bearer ",
        "://",
        "é=ü://@",
        "\u{1b}",
        "\u{1b}[",
    ] {
        let _ = line(text, &["", "x"]);
    }
}
#[test]
fn the_rules_compile() {
    assert!(super::PATTERNS.is_some());
}
