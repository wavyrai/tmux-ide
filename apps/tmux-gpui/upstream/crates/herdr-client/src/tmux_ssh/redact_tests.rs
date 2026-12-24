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
            "GET /api?ticket=[redacted]&mode=[redacted] 200",
        ),
        (
            "Authorization: Bearer abc.def ok".into(),
            "Authorization: [redacted]",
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
        ("password = hunter2; next".into(), "password = [redacted]"),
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
/// The review of 9d30f1c16: a header's value is a secret to its end, a quoted
/// one to its closing quote, whatever stands between.
#[test]
fn headers_quoted_values_and_query_keys_go_whole() {
    for (text, shown) in [
        ("Cookie: a=b; sid=SECRET", "Cookie: [redacted]"),
        ("set-cookie: sid=SECRET; Path=/", "set-cookie: [redacted]"),
        ("Authorization: token SECRET", "Authorization: [redacted]"),
        (
            r#"> proxy-authorization: Digest username="me", response="SECRET""#,
            "> proxy-authorization: [redacted]",
        ),
        (
            "authorization = Negotiate SECRET==",
            "authorization = [redacted]",
        ),
        ("X-Api-Key: two SECRET", "X-Api-Key: [redacted]"),
        (
            r#"{"authorization":"Digest a, SECRET","port":4111}"#,
            r#"{"authorization":"[redacted]","port":4111}"#,
        ),
        (
            r#"{"msg":"{\"cookie\":\"a=b; SECRET\",\"a\":1}"}"#,
            r#"{"msg":"{\"cookie\":\"[redacted]\",\"a\":1}"}"#,
        ),
        (
            r#"password="two SECRET" next"#,
            r#"password="[redacted]" next"#,
        ),
        ("password='two SECRET' next", "password='[redacted]' next"),
        (r#"secret="a\"SECRET" next"#, r#"secret="[redacted]" next"#),
        (
            r#"password="never closed SECRET"#,
            r#"password="[redacted]"#,
        ),
        (
            "GET /x?key=SECRET&a=1",
            "GET /x?key=[redacted]&a=[redacted]",
        ),
        ("GET /x?oauth=SECRET#f", "GET /x?oauth=[redacted]"),
        (
            "GET /x?sig_signature=SEC,RET",
            "GET /x?sig_signature=[redacted]",
        ),
        ("bearer: SECRET", "bearer: [redacted]"),
        (
            "run --password 'two SECRET' now",
            "run --password '[redacted]' now",
        ),
        ("run --api-key=SECRET now", "run --api-key=[redacted] now"),
        ("sent Basic U0VDUkVUOg==", "sent Basic [redacted]"),
        ("sent Bearer S:E*C'", "sent Bearer [redacted]'"),
        // Words about a credential are not one.
        (
            "Host key verification failed.",
            "Host key verification failed.",
        ),
        ("the token expired", "the token expired"),
        ("key: enter", "key: enter"),
    ] {
        assert_eq!(line(text, &[]), shown, "{text}");
    }
}
/// Round 2 of the review: the forms that still leaked.
#[test]
fn a_secret_of_several_words_a_list_or_another_languages_syntax_goes_too() {
    for (text, shown) in [
        ("password: two more SECRET", "password: [redacted]"),
        ("Passphrase = two, more; SECRET", "Passphrase = [redacted]"),
        ("client_secret: two SECRET", "client_secret: [redacted]"),
        ("GET /cb?code=SECRET 302", "GET /cb?code=[redacted] 302"),
        (
            "GET /f?e=1&sig=SECRET",
            "GET /f?e=[redacted]&sig=[redacted]",
        ),
        ("X-Auth: two SECRET", "X-Auth: [redacted]"),
        ("x-auth-user: SECRET", "x-auth-user: [redacted]"),
        ("DB_PASS=SECRET", "DB_PASS=[redacted]"),
        ("db_pass_old=SECRET", "db_pass_old=[redacted]"),
        ("DBPASS=SECRET", "DBPASS=[redacted]"),
        ("pwd: SECRET", "pwd: [redacted]"),
        ("MYSQL_PWD=SECRET", "MYSQL_PWD=[redacted]"),
        (
            r#"{"tokens":["SECRET","b SECRET"]}"#,
            r#"{"tokens":[redacted]"#,
        ),
        (
            r#"{\"secrets\":[\"SECRET\"]}"#,
            r#"{\"secrets\":[redacted]"#,
        ),
        (r#"token: Some("SECRET")"#, "token: [redacted]"),
        ("api_key: Key(SECRET)", "api_key: [redacted]"),
        (r#"token = Token::new("a", "SECRET")"#, "token = [redacted]"),
        (
            "'token' => 'two SECRET', 'a' => 1",
            "'token' => '[redacted]', 'a' => 1",
        ),
        (r#""token" => "SECRET""#, r#""token" => "[redacted]""#),
        ("token := SECRET", "token := [redacted]"),
        (
            "curl -u me:SECRET https://x",
            "curl -u [redacted] https://x",
        ),
        ("curl -u 'me:two SECRET' x", "curl -u [redacted] x"),
        ("curl --user me:SECRET x", "curl --user [redacted] x"),
        (
            "curl --proxy-user=me:SECRET x",
            "curl --proxy-user=[redacted] x",
        ),
        ("sent xoxb-12-SECRET ok", "sent [redacted] ok"),
        ("push ghp_16SECRETab ok", "push [redacted] ok"),
        ("run --pass SECRET now", "run --pass [redacted] now"),
        // Words about a sign-in stay readable.
        (
            "me@spark: Permission denied (publickey,password).",
            "me@spark: Permission denied (publickey,password).",
        ),
        (
            "sign_and_send_pubkey: no such identity: sk-ssh-ed25519@openssh.com",
            "sign_and_send_pubkey: no such identity: sk-ssh-ed25519@openssh.com",
        ),
        ("3 tests passed, 1 bypass", "3 tests passed, 1 bypass"),
    ] {
        assert_eq!(line(text, &[]), shown, "{text}");
        assert!(!line(text, &[]).contains("SECRET"));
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
