use crate::endpoint_url::{check_endpoint_url, http_client};
use crate::secrets::{mcp_oauth_account, write_secret, OsSecretStore, SecretStore};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::time::timeout;
use uuid::Uuid;

const OAUTH_TIMEOUT: Duration = Duration::from_secs(300);
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const EXPIRY_SKEW_SECONDS: u64 = 60;
const TOGGL_RESOURCE: &str = "https://focus.toggl.com/mcp";
const TOGGL_AUTHORIZATION_ENDPOINT: &str = "https://accounts.toggl.com/focus/login/";
const TOGGL_TOKEN_ENDPOINT: &str = "https://accounts.toggl.com/api/oauth/token";
const TOGGL_CLIENT_ID: &str = "000000";
const CALLBACK_PATH: &str = "/callback";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOAuthTokens {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    pub expires_at: u64,
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub token_endpoint: String,
    #[serde(default)]
    pub resource: String,
    #[serde(default)]
    pub scope: String,
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct ProtectedResourceMetadata {
    #[serde(default)]
    resource: Option<String>,
    #[serde(default)]
    authorization_servers: Vec<String>,
    #[serde(default)]
    scopes_supported: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct AuthorizationServerMetadata {
    authorization_endpoint: String,
    token_endpoint: String,
    #[serde(default)]
    registration_endpoint: Option<String>,
    #[serde(default)]
    scopes_supported: Vec<String>,
    #[serde(default)]
    code_challenge_methods_supported: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
struct ClientRegistration {
    client_id: String,
}

struct OAuthConfig {
    client_id: Option<String>,
    scope: String,
    authorization_endpoint: String,
    token_endpoint: String,
    registration_endpoint: Option<String>,
}

impl OAuthConfig {
    fn uses_callback_port_8716(&self) -> bool {
        self.client_id.as_deref() == Some(TOGGL_CLIENT_ID) && self.registration_endpoint.is_none()
    }
}

pub fn token_expiry(expires_in: Option<u64>, now: u64) -> u64 {
    let lifetime = expires_in.unwrap_or(3600).max(EXPIRY_SKEW_SECONDS + 1);
    now.saturating_add(lifetime)
}

pub fn access_token_is_usable(tokens: &McpOAuthTokens, now: u64) -> bool {
    !tokens.access_token.trim().is_empty()
        && tokens.expires_at.saturating_sub(now) > EXPIRY_SKEW_SECONDS
}

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn encode_pkce() -> (String, String) {
    // Two UUIDs provide 64 ASCII characters, within the PKCE verifier bounds.
    let verifier = format!("{}-{}", Uuid::new_v4(), Uuid::new_v4());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

fn random_state() -> String {
    URL_SAFE_NO_PAD.encode(Uuid::new_v4().as_bytes())
}

fn parse_callback_query(query: &str) -> Result<(String, String), String> {
    let mut code = None;
    let mut state = None;
    let mut error = None;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let decode = |value: &str| percent_decode(&value.replace('+', " "));
        match decode(key).as_str() {
            "code" => code = Some(decode(value)),
            "state" => state = Some(decode(value)),
            "error" => error = Some(decode(value)),
            _ => {}
        }
    }
    if let Some(error) = error {
        return Err(format!("OAuth 認証でエラーが発生しました: {error}"));
    }
    match (code, state) {
        (Some(code), Some(state)) if !code.is_empty() && !state.is_empty() => Ok((code, state)),
        _ => Err("OAuth コールバックに code / state がありません".into()),
    }
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(high), Some(low)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(high * 16 + low);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

async fn get_json(url: &str) -> Result<Value, String> {
    check_endpoint_url(url)?;
    let response = http_client(HTTP_TIMEOUT)?
        .get(url)
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("OAuth メタデータを取得できません: {e}"))?;
    check_endpoint_url(response.url().as_str())?;
    let status = response.status();
    let body = response.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("OAuth メタデータ {status}: {body}"));
    }
    serde_json::from_str(&body).map_err(|_| format!("OAuth メタデータの形式が不正です: {url}"))
}

fn protected_resource_metadata_urls(resource: &str) -> Vec<String> {
    let base = resource.trim_end_matches('/');
    let mut urls = vec![format!("{base}/.well-known/oauth-protected-resource")];
    if let Ok(parsed) = reqwest::Url::parse(base) {
        let path = parsed.path().trim_matches('/');
        if !path.is_empty() {
            if let Some(host) = parsed.host_str() {
                let authority = match parsed.port() {
                    Some(port) => format!("{host}:{port}"),
                    None => host.to_string(),
                };
                urls.push(format!(
                    "{}://{authority}/.well-known/oauth-protected-resource/{path}",
                    parsed.scheme()
                ));
            }
        }
    }
    urls
}

fn authorization_server_metadata_url(issuer: &str) -> String {
    format!(
        "{}/.well-known/oauth-authorization-server",
        issuer.trim_end_matches('/')
    )
}

fn join_scopes(scopes: &[String]) -> String {
    let mut joined = String::new();
    for scope in scopes {
        let scope = scope.trim();
        if scope.is_empty() || scope.split_whitespace().count() != 1 {
            continue;
        }
        if joined.split(' ').any(|existing| existing == scope) {
            continue;
        }
        if !joined.is_empty() {
            joined.push(' ');
        }
        joined.push_str(scope);
    }
    joined
}

fn is_toggl_resource(resource: &str) -> bool {
    resource.trim().trim_end_matches('/') == TOGGL_RESOURCE
}

fn toggl_config() -> OAuthConfig {
    OAuthConfig {
        client_id: Some(TOGGL_CLIENT_ID.into()),
        scope: "focus".into(),
        authorization_endpoint: TOGGL_AUTHORIZATION_ENDPOINT.into(),
        token_endpoint: TOGGL_TOKEN_ENDPOINT.into(),
        // The hosted Toggl server has no dynamic registration endpoint.
        // Dynamic registration is unavailable on the hosted Toggl server.
        registration_endpoint: None,
    }
}

async fn discover(resource: &str) -> Result<OAuthConfig, String> {
    let mut last_error = None;
    let mut metadata = None;
    for url in protected_resource_metadata_urls(resource) {
        match get_json(&url).await {
            Ok(value) => {
                metadata = Some(value);
                break;
            }
            Err(error) => last_error = Some(error),
        }
    }
    let Some(value) = metadata else {
        if is_toggl_resource(resource) {
            return Ok(toggl_config());
        }
        return Err(last_error.unwrap_or_else(|| "OAuth メタデータを取得できません".into()));
    };
    let metadata: ProtectedResourceMetadata = serde_json::from_value(value)
        .map_err(|_| "OAuth の保護リソース情報が不正です".to_string())?;
    if let Some(actual) = metadata.resource {
        if actual.trim_end_matches('/') != resource.trim().trim_end_matches('/') {
            return Err("OAuth メタデータの resource が一致しません".into());
        }
    }
    let issuer = metadata
        .authorization_servers
        .first()
        .ok_or_else(|| "OAuth の認可サーバーが指定されていません".to_string())?;
    check_endpoint_url(issuer)?;
    let server_url = authorization_server_metadata_url(issuer);
    let value = get_json(&server_url).await?;
    let server: AuthorizationServerMetadata = serde_json::from_value(value)
        .map_err(|_| "OAuth の認可サーバー情報が不正です".to_string())?;
    if let Some(methods) = server.code_challenge_methods_supported {
        if !methods.iter().any(|method| method == "S256") {
            return Err("OAuth 認可サーバーは PKCE S256 に対応していません".into());
        }
    }
    check_endpoint_url(&server.authorization_endpoint)?;
    check_endpoint_url(&server.token_endpoint)?;
    if let Some(registration) = &server.registration_endpoint {
        check_endpoint_url(registration)?;
    }
    let registration_endpoint = server.registration_endpoint;
    let uses_toggl_cli = is_toggl_resource(resource) && registration_endpoint.is_none();
    let client_id = if uses_toggl_cli {
        Some(TOGGL_CLIENT_ID.into())
    } else {
        None
    };
    if !uses_toggl_cli && registration_endpoint.is_none() {
        return Err("OAuth 動的クライアント登録に対応していません".into());
    }
    // Atlassian publishes the scopes required by an MCP resource on the
    // protected-resource document, while its authorization-server metadata
    // omits scopes_supported. Prefer that complete list instead of requesting
    // only its first entry (Trello currently starts with offline_access).
    let scope = join_scopes(&metadata.scopes_supported);
    let scope = if scope.is_empty() {
        join_scopes(&server.scopes_supported)
    } else {
        scope
    };
    Ok(OAuthConfig {
        client_id,
        scope,
        authorization_endpoint: server.authorization_endpoint,
        token_endpoint: server.token_endpoint,
        registration_endpoint,
    })
}

fn authorization_url(
    config: &OAuthConfig,
    client_id: &str,
    redirect_uri: &str,
    resource: &str,
    challenge: &str,
    state: &str,
) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(&config.authorization_endpoint)
        .map_err(|_| "OAuth 認可 URL の形式が不正です".to_string())?;
    let reserved = [
        "client_id",
        "code_challenge",
        "code_challenge_method",
        "redirect_uri",
        "response_type",
        "state",
        "resource",
        "scope",
        "audience",
        "prompt",
        "client_flow",
    ];
    let existing: Vec<(String, String)> = url
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .filter(|(key, _)| !reserved.contains(&key.as_str()))
        .collect();
    url.set_query(None);
    {
        let mut query = url.query_pairs_mut();
        for (key, value) in existing {
            query.append_pair(&key, &value);
        }
        query
            .append_pair("client_id", client_id)
            .append_pair("code_challenge", challenge)
            .append_pair("code_challenge_method", "S256")
            .append_pair("redirect_uri", redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("state", state)
            .append_pair("resource", resource);
        if !config.scope.is_empty() {
            query.append_pair("scope", &config.scope);
        }
        if config.uses_callback_port_8716() {
            query.append_pair("client_flow", "cli");
        }
    }
    Ok(url)
}

async fn register_client(
    registration_endpoint: &str,
    redirect_uri: &str,
    scope: &str,
) -> Result<String, String> {
    check_endpoint_url(registration_endpoint)?;
    let mut registration = serde_json::json!({
        "client_name": "QuickShot",
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none"
    });
    if !scope.is_empty() {
        registration["scope"] = scope.into();
    }
    let response = http_client(HTTP_TIMEOUT)?
        .post(registration_endpoint)
        .json(&registration)
        .send()
        .await
        .map_err(|e| format!("OAuth クライアントを登録できません: {e}"))?;
    let status = response.status();
    let body = response.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!(
            "OAuth クライアントを登録できません ({status}): {body}"
        ));
    }
    let registered: ClientRegistration = serde_json::from_str(&body)
        .map_err(|_| "OAuth クライアント登録の応答が不正です".to_string())?;
    if registered.client_id.trim().is_empty() {
        return Err("OAuth クライアント登録に client_id がありません".into());
    }
    Ok(registered.client_id)
}

async fn token_request(
    token_endpoint: &str,
    form: &[(&str, &str)],
) -> Result<TokenResponse, String> {
    check_endpoint_url(token_endpoint)?;
    let response = http_client(HTTP_TIMEOUT)?
        .post(token_endpoint)
        .form(form)
        .send()
        .await
        .map_err(|e| format!("OAuth トークンを取得できません: {e}"))?;
    check_endpoint_url(response.url().as_str())?;
    let status = response.status();
    let body = response.text().await.map_err(|e| e.to_string())?;
    let token: TokenResponse = serde_json::from_str(&body)
        .map_err(|_| format!("OAuth トークンの応答が不正です ({status}): {body}"))?;
    if !status.is_success() || token.access_token.trim().is_empty() {
        return Err(format!("OAuth トークンを取得できません ({status}): {body}"));
    }
    Ok(token)
}

async fn exchange_code(
    config: &OAuthConfig,
    client_id: &str,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
    resource: &str,
) -> Result<McpOAuthTokens, String> {
    let mut form = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("code_verifier", verifier),
        ("client_id", client_id),
        ("redirect_uri", redirect_uri),
    ];
    if !resource.is_empty() {
        form.push(("resource", resource));
    }
    let token = token_request(&config.token_endpoint, &form).await?;
    Ok(McpOAuthTokens {
        access_token: token.access_token,
        refresh_token: token.refresh_token.unwrap_or_default(),
        expires_at: token_expiry(token.expires_in, now_seconds()),
        client_id: client_id.into(),
        token_endpoint: config.token_endpoint.clone(),
        resource: resource.into(),
        scope: config.scope.clone(),
    })
}

pub async fn login(resource: &str) -> Result<McpOAuthTokens, String> {
    let resource = resource.trim();
    check_endpoint_url(resource)?;
    let config = discover(resource).await?;
    let listener = if config.uses_callback_port_8716() {
        // Toggl's public CLI client only accepts its registered localhost:8716 URI.
        TcpListener::bind("127.0.0.1:8716")
            .await
            .map_err(|e| format!("OAuth コールバック 8716 番ポートを使えません: {e}"))?
    } else {
        TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("OAuth コールバックを待てません: {e}"))?
    };
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let redirect_uri = format!("http://localhost:{port}/callback");
    let client_id = match (
        config.client_id.clone(),
        config.registration_endpoint.clone(),
    ) {
        (Some(client_id), _) => client_id,
        (None, Some(registration)) => {
            register_client(&registration, &redirect_uri, &config.scope).await?
        }
        (None, None) => return Err("OAuth クライアント ID がありません".into()),
    };
    let (verifier, challenge) = encode_pkce();
    let state = random_state();
    let authorization = authorization_url(
        &config,
        &client_id,
        &redirect_uri,
        resource,
        &challenge,
        &state,
    )?;
    let (tx, rx) = oneshot::channel();
    let task = tokio::spawn(async move {
        let result = receive_callback(listener, &state).await;
        let _ = tx.send(result);
    });
    // Do not use tauri-plugin-opener here. Its Linux implementation pulls in
    // zbus, whose current release has an unresolved security advisory.
    let open_result = open::that_detached(authorization.to_string())
        .map_err(|e| format!("ブラウザで OAuth 認証を開けません: {e}"));
    if let Err(error) = open_result {
        task.abort();
        return Err(error);
    }
    let result = timeout(OAUTH_TIMEOUT, rx)
        .await
        .map_err(|_| "OAuth 認証がタイムアウトしました".to_string())?
        .map_err(|_| "OAuth コールバックを待てません".to_string());
    // The spawned task owns the listener. Abort it before exchanging the code so
    // a failed login or token exchange also releases the callback port.
    task.abort();
    let code = result??;
    exchange_code(
        &config,
        &client_id,
        &code,
        &verifier,
        &redirect_uri,
        resource,
    )
    .await
}

async fn write_callback_response(
    socket: &mut tokio::net::TcpStream,
    status: &str,
    body: &str,
) -> Result<(), String> {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    socket
        .write_all(response.as_bytes())
        .await
        .map_err(|e| e.to_string())
}

async fn receive_callback(listener: TcpListener, expected_state: &str) -> Result<String, String> {
    loop {
        let (mut socket, _) = listener
            .accept()
            .await
            .map_err(|e| format!("OAuth コールバックを受け取れません: {e}"))?;
        let mut buffer = vec![0u8; 8192];
        let length = socket
            .read(&mut buffer)
            .await
            .map_err(|e| format!("OAuth コールバックを読めません: {e}"))?;
        let request = String::from_utf8_lossy(&buffer[..length]);
        let first_line = request.lines().next().unwrap_or_default();
        let mut parts = first_line.split_whitespace();
        let method = parts.next().unwrap_or_default();
        let target = parts.next().unwrap_or_default();
        let parsed = reqwest::Url::parse(&format!("http://localhost{target}"))
            .map_err(|_| "OAuth コールバック URL が不正です".to_string())?;
        if parsed.path() != CALLBACK_PATH {
            write_callback_response(&mut socket, "404 Not Found", "Not found").await?;
            continue;
        }
        if method != "GET" {
            write_callback_response(&mut socket, "405 Method Not Allowed", "Method not allowed")
                .await?;
            return Err("OAuth コールバックは GET で受信してください".into());
        }
        let result =
            parse_callback_query(parsed.query().unwrap_or_default()).and_then(|(code, state)| {
                if state != expected_state {
                    Err("OAuth の state が一致しません".into())
                } else {
                    Ok(code)
                }
            });
        match &result {
            Ok(_) => write_callback_response(
                &mut socket,
                "200 OK",
                "<html><body><h1>QuickShot</h1><p>OAuth 認証が完了しました。このタブを閉じてください。</p></body></html>",
            )
            .await?,
            Err(error) => {
                write_callback_response(&mut socket, "400 Bad Request", error).await?;
            }
        }
        return result;
    }
}

pub async fn refresh(tokens: &McpOAuthTokens) -> Result<McpOAuthTokens, String> {
    if tokens.refresh_token.trim().is_empty() {
        return Err("更新トークンがありません。再度ログインしてください。".into());
    }
    let mut form = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", tokens.refresh_token.as_str()),
        ("client_id", tokens.client_id.as_str()),
    ];
    if !tokens.resource.is_empty() {
        form.push(("resource", tokens.resource.as_str()));
    }
    if !tokens.scope.is_empty() {
        form.push(("scope", tokens.scope.as_str()));
    }
    let refreshed = token_request(&tokens.token_endpoint, &form).await?;
    Ok(McpOAuthTokens {
        access_token: refreshed.access_token,
        refresh_token: refreshed
            .refresh_token
            .unwrap_or_else(|| tokens.refresh_token.clone()),
        expires_at: token_expiry(refreshed.expires_in, now_seconds()),
        client_id: tokens.client_id.clone(),
        token_endpoint: tokens.token_endpoint.clone(),
        resource: tokens.resource.clone(),
        scope: tokens.scope.clone(),
    })
}

pub fn save_tokens_with(
    store: &dyn SecretStore,
    server_id: &str,
    tokens: &McpOAuthTokens,
) -> Result<(), String> {
    let raw = serde_json::to_string(tokens).map_err(|e| e.to_string())?;
    write_secret(store, &mcp_oauth_account(server_id), &raw)
}

pub fn load_tokens_with(
    store: &dyn SecretStore,
    server_id: &str,
) -> Result<Option<McpOAuthTokens>, String> {
    let raw = store.get(&mcp_oauth_account(server_id))?;
    raw.map(|value| {
        serde_json::from_str(&value)
            .map_err(|_| "保存された OAuth トークンの形式が不正です".to_string())
    })
    .transpose()
}

pub fn clear_tokens_with(store: &dyn SecretStore, server_id: &str) -> Result<(), String> {
    store.delete(&mcp_oauth_account(server_id))
}

pub fn save_tokens(server_id: &str, tokens: &McpOAuthTokens) -> Result<(), String> {
    save_tokens_with(&OsSecretStore, server_id, tokens)
}

pub fn clear_tokens(server_id: &str) -> Result<(), String> {
    clear_tokens_with(&OsSecretStore, server_id)
}

pub fn load_tokens(server_id: &str) -> Result<Option<McpOAuthTokens>, String> {
    load_tokens_with(&OsSecretStore, server_id)
}

pub async fn access_token(server_id: &str) -> Result<Option<String>, String> {
    let Some(tokens) = load_tokens(server_id)? else {
        return Ok(None);
    };
    if access_token_is_usable(&tokens, now_seconds()) {
        return Ok(Some(tokens.access_token));
    }
    let refreshed = refresh(&tokens).await?;
    save_tokens(server_id, &refreshed)?;
    Ok(Some(refreshed.access_token))
}

#[cfg(test)]
mod tests {
    use super::{
        access_token_is_usable, authorization_url, join_scopes, parse_callback_query, token_expiry,
        McpOAuthTokens, OAuthConfig,
    };
    use crate::secrets::MemorySecretStore;

    fn tokens(expires_at: u64) -> McpOAuthTokens {
        McpOAuthTokens {
            access_token: "token".into(),
            refresh_token: "refresh".into(),
            expires_at,
            client_id: "000000".into(),
            token_endpoint: "https://accounts.toggl.com/api/oauth/token".into(),
            resource: "https://focus.toggl.com/mcp".into(),
            scope: "focus".into(),
        }
    }

    #[test]
    fn parses_callback_code_and_state() {
        let (code, state) = parse_callback_query("code=a%2Bb&state=s%2F1").unwrap();
        assert_eq!(code, "a+b");
        assert_eq!(state, "s/1");
    }

    #[test]
    fn reports_oauth_callback_errors() {
        assert!(parse_callback_query("error=access_denied").is_err());
        assert!(parse_callback_query("code=only").is_err());
    }

    #[test]
    fn expiry_has_a_refresh_margin() {
        assert_eq!(token_expiry(Some(3600), 100), 3700);
        assert_eq!(token_expiry(None, 100), 3700);
        assert!(!access_token_is_usable(&tokens(150), 100));
        assert!(access_token_is_usable(&tokens(200), 100));
    }

    #[test]
    fn tokens_round_trip_through_the_secret_store() {
        let store = MemorySecretStore::default();
        let expected = tokens(4_000_000_000);
        super::save_tokens_with(&store, "server", &expected).unwrap();
        let loaded = super::load_tokens_with(&store, "server").unwrap().unwrap();
        assert_eq!(loaded.access_token, expected.access_token);
        assert_eq!(loaded.refresh_token, expected.refresh_token);
        super::clear_tokens_with(&store, "server").unwrap();
        assert!(super::load_tokens_with(&store, "server").unwrap().is_none());
    }

    #[test]
    fn joins_all_resource_scopes_without_duplicates_or_empty_values() {
        let scopes = vec![
            "offline_access".into(),
            "read:board:trello".into(),
            " write:board:trello ".into(),
            "offline_access".into(),
            "not-a-valid-scope with-spaces".into(),
            "".into(),
        ];
        assert_eq!(
            join_scopes(&scopes),
            "offline_access read:board:trello write:board:trello"
        );
    }

    #[test]
    fn trello_authorization_request_contains_the_complete_scope_list() {
        let config = OAuthConfig {
            client_id: None,
            scope: join_scopes(&[
                "offline_access".into(),
                "read:me".into(),
                "read:account".into(),
                "read:board:trello".into(),
                "write:board:trello".into(),
                "read:organization:trello".into(),
                "write:organization:trello".into(),
                "read:member:trello".into(),
                "read:member.inbox:trello".into(),
                "write:member.inbox:trello".into(),
                "read:member.planner:trello".into(),
                "write:member.planner:trello".into(),
            ]),
            authorization_endpoint: "https://auth.atlassian.com/authorize".into(),
            token_endpoint: "https://auth.atlassian.com/oauth/token".into(),
            registration_endpoint: Some("https://auth.atlassian.com/server/dcr/register".into()),
        };
        let url = authorization_url(
            &config,
            "registered-client",
            "http://localhost:49152/callback",
            "https://mcp.trello.com/v1",
            "challenge",
            "state",
        )
        .unwrap();
        assert_eq!(
            url.query_pairs()
                .find(|(key, _)| key == "scope")
                .map(|(_, value)| value.into_owned())
                .as_deref(),
            Some(
                "offline_access read:me read:account read:board:trello write:board:trello read:organization:trello write:organization:trello read:member:trello read:member.inbox:trello write:member.inbox:trello read:member.planner:trello write:member.planner:trello"
            )
        );
        assert_eq!(
            url.query_pairs()
                .find(|(key, _)| key == "resource")
                .map(|(_, value)| value.into_owned())
                .as_deref(),
            Some("https://mcp.trello.com/v1")
        );
    }

    #[test]
    fn toggl_authorization_keeps_its_existing_scope_and_parameters() {
        let config = super::toggl_config();
        let url = authorization_url(
            &config,
            "000000",
            "http://localhost:8716/callback",
            "https://focus.toggl.com/mcp",
            "challenge",
            "state",
        )
        .unwrap();
        let pairs: Vec<(String, String)> = url
            .query_pairs()
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        assert!(pairs.contains(&("scope".into(), "focus".into())));
        assert!(pairs.contains(&("client_flow".into(), "cli".into())));
        assert!(!pairs.iter().any(|(key, _)| key == "audience"));
    }

    #[test]
    fn deserializes_toggl_authorization_server_metadata() {
        let raw = r#"{
          "issuer": "https://accounts.toggl.com",
          "authorization_endpoint": "https://accounts.toggl.com/focus/login/?scope=focus",
          "token_endpoint": "https://accounts.toggl.com/api/oauth/token",
          "scopes_supported": ["track", "plan", "work", "focus"],
          "response_types_supported": ["code"],
          "grant_types_supported": ["authorization_code", "refresh_token"],
          "code_challenge_methods_supported": ["S256"],
          "token_endpoint_auth_methods_supported": ["none"],
          "client_id_metadata_document_supported": true
        }"#;
        let server: super::AuthorizationServerMetadata = serde_json::from_str(raw).unwrap();
        assert_eq!(
            server.authorization_endpoint,
            "https://accounts.toggl.com/focus/login/?scope=focus"
        );
        assert_eq!(
            server.token_endpoint,
            "https://accounts.toggl.com/api/oauth/token"
        );
        assert!(server.registration_endpoint.is_none());
        assert_eq!(
            server.code_challenge_methods_supported,
            Some(vec!["S256".into()])
        );
    }
}
