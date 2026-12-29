use std::time::Duration;

const MAX_REDIRECTS: usize = 10;

pub fn check_endpoint_url(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL が空です".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "URL の形式が不正です".to_string())?;
    match parsed.scheme() {
        "https" => Ok(()),
        "http" if is_loopback_host(parsed.host_str()) => Ok(()),
        "http" => Err(
            "HTTP は localhost、127.0.0.1、::1 だけ使えます。それ以外は HTTPS にしてください"
                .into(),
        ),
        _ => Err("URL は HTTPS、またはループバックの HTTP だけ使えます".into()),
    }
}

fn is_loopback_host(host: Option<&str>) -> bool {
    let Some(host) = host else {
        return false;
    };
    let host = host
        .strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .unwrap_or(host);
    let host = host.strip_suffix('.').unwrap_or(host);
    host.eq_ignore_ascii_case("localhost") || host == "127.0.0.1" || host == "::1"
}

pub fn http_client(timeout: Duration) -> Result<reqwest::Client, String> {
    build_client(Some(timeout))
}

/// 合計時間の上限を設けないクライアント。ストリーミング応答のように、
/// データが流れ続けている限り完了まで待ってよいリクエスト向け。
/// 待機中の切断は呼び出し側のアイドルタイムアウトで止める。
pub fn http_client_no_total_timeout() -> Result<reqwest::Client, String> {
    build_client(None)
}

fn build_client(timeout: Option<Duration>) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder();
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    builder
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= MAX_REDIRECTS {
                return attempt.error("リダイレクトが多すぎます");
            }
            match check_endpoint_url(attempt.url().as_str()) {
                Ok(()) => attempt.follow(),
                Err(err) => attempt.error(err),
            }
        }))
        .build()
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::check_endpoint_url;

    #[test]
    fn allows_https_and_loopback_http() {
        assert!(check_endpoint_url("https://api.openai.com/v1").is_ok());
        assert!(check_endpoint_url("https://example.com/mcp").is_ok());
        assert!(check_endpoint_url("http://localhost:8787/v1").is_ok());
        assert!(check_endpoint_url("http://LOCALHOST/v1").is_ok());
        assert!(check_endpoint_url("http://127.0.0.1:8787/v1").is_ok());
        assert!(check_endpoint_url("http://[::1]:8787/mcp").is_ok());
        assert!(check_endpoint_url("https://localhost/v1").is_ok());
    }

    #[test]
    fn rejects_non_loopback_http_and_other_schemes() {
        assert!(check_endpoint_url("http://example.com/v1").is_err());
        assert!(check_endpoint_url("http://192.168.0.10/v1").is_err());
        assert!(check_endpoint_url("http://127.0.0.2/v1").is_err());
        assert!(check_endpoint_url("file:///tmp/api").is_err());
        assert!(check_endpoint_url("ftp://example.com/mcp").is_err());
        assert!(check_endpoint_url("api.openai.com/v1").is_err());
        assert!(check_endpoint_url("").is_err());
    }

    fn spawn_http_server(status_line: &str, extra_headers: &str, body: &str) -> String {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::thread;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let status_line = status_line.to_string();
        let extra_headers = extra_headers.to_string();
        let body = body.to_string();
        thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf);
                let response = format!(
                    "{status_line}\r\n{extra_headers}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes());
            }
        });
        format!("http://{addr}/start")
    }

    #[tokio::test]
    async fn follows_redirect_to_loopback_http() {
        let target = spawn_http_server("HTTP/1.1 200 OK", "", "ok");
        let start = spawn_http_server("HTTP/1.1 302 Found", &format!("Location: {target}\r\n"), "");
        let client = super::http_client(std::time::Duration::from_secs(5)).expect("client");
        let response = client.get(&start).send().await.expect("loopback redirect");
        assert!(check_endpoint_url(response.url().as_str()).is_ok());
        assert_eq!(response.text().await.expect("body"), "ok");
    }

    #[tokio::test]
    async fn rejects_redirect_to_non_loopback_http() {
        let start = spawn_http_server(
            "HTTP/1.1 302 Found",
            "Location: http://example.com/secret\r\n",
            "",
        );
        let client = super::http_client(std::time::Duration::from_secs(5)).expect("client");
        let err = client
            .get(&start)
            .send()
            .await
            .expect_err("public http redirect");
        assert!(err.is_redirect(), "unexpected redirect error: {err}");
    }
}
