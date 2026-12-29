//! Sign-in with the account of a company, through any OpenID Connect provider.
//! The provider says who somebody is. An administrator decides here what they
//! may do: whoever signs in for the first time waits under Members.
//!
//! A person is known by the subject that the provider gives them, never by a
//! name or an e-mail address, which others could take over.
use crate::{
    App,
    access::digest,
    changes::{Problem, Result, verify_admin},
    connections::{check, store, valid},
    github::app::{escape, page},
    named_cookie, platform, update,
};
use axum::{
    Extension, Json,
    extract::{Query, Request, State},
    http::{HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Url;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const KEY: &str = "MERGEYARD_SSO";
pub const RETURN: &str = "/sign-in/return";
/// Lax, unlike the session: the provider sends the browser back from its site.
const COOKIE: &str = "__Host-mergeyard-sign-in";
const LIFETIME: Duration = Duration::from_secs(10 * 60);
/// Anybody can start a sign-in. The oldest one gives way.
const STARTED: usize = 1000;
/// Nor can the accounts of a large company fill the list of who waits.
const WAITING: i64 = 200;
const SESSION: i64 = 12 * 60 * 60;
/// How far the clocks of the two servers may be apart.
const SKEW: u64 = 5 * 60;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Settings {
    issuer: String,
    client: String,
    secret: String,
}
impl Settings {
    /// Some providers give the same person another subject in each client.
    fn provider(&self) -> String {
        format!("{} {}", self.issuer, self.client)
    }
}
struct Started {
    settings: Settings,
    nonce: String,
    verifier: String,
    expires: Instant,
}
static PENDING: LazyLock<Mutex<HashMap<String, Started>>> = LazyLock::new(Default::default);
static EXCHANGES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);

#[derive(Clone)]
struct Provider {
    authorization: Url,
    token: Url,
    /// Otherwise the secret is sent in a header, as the standard assumes.
    in_form: bool,
}
static FOUND: LazyLock<Mutex<Option<(String, Instant, Provider)>>> =
    LazyLock::new(Default::default);

static CLIENT: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| {
    // The provider can have a certificate of the company's own authority.
    crate::computers::trusting()
        .user_agent("MergeYard")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .ok()
});

/// A file that cannot be read allows nobody in.
fn saved() -> Option<Settings> {
    serde_json::from_str(&platform::private_value(KEY)?).ok()
}
pub fn secrets() -> Vec<String> {
    saved().map(|s| s.secret).into_iter().collect()
}
pub fn summary() -> Value {
    saved().map_or(
        Value::Null,
        |s| json!({"issuer":s.issuer,"client":s.client}),
    )
}
pub fn people(db: &Connection) -> rusqlite::Result<Value> {
    let mut statement = db.prepare(
        "SELECT id,name,account,role,(SELECT json_group_array(repo) FROM
            (SELECT repo FROM person_projects WHERE person=people.id ORDER BY repo)) FROM people
         ORDER BY role IS NOT NULL,name,id",
    )?;
    let people = statement
        .query_map([], |r| {
            Ok(json!({
                "id":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,"account":r.get::<_,String>(2)?,
                "role":r.get::<_,Option<String>>(3)?,
                "repos":serde_json::from_str::<Value>(&r.get::<_,String>(4)?).unwrap_or_default(),
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!(people))
}

/// The ID token is trusted because it comes straight from this address over
/// TLS (OpenID Connect Core 3.1.3.7). So nothing else than HTTPS will do.
fn address(text: &str) -> Option<Url> {
    let url = Url::parse(text).ok()?;
    let test = cfg!(debug_assertions) && text.starts_with("http://127.0.0.1:");
    ((url.scheme() == "https" || test)
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none())
    .then_some(url)
}
/// Returns the issuer as the provider writes it.
async fn discover(issuer: &str) -> std::result::Result<(String, Provider), String> {
    const DOWN: &str = "Could not read the settings of the sign-in service. Check the issuer address and that this server can reach it.";
    let base = issuer.trim_end_matches('/');
    let request = CLIENT
        .as_ref()
        .ok_or(DOWN)?
        .get(format!("{base}/.well-known/openid-configuration"));
    let (status, _, body) = check::reply("the sign-in service", request)
        .await
        .map_err(|_| DOWN)?;
    let name = body["issuer"].as_str().unwrap_or_default();
    if status != 200 || name.is_empty() {
        return Err(DOWN.into());
    }
    if name.trim_end_matches('/') != base {
        return Err("The sign-in service gives itself another issuer address. Enter the address of your own organization there.".into());
    }
    let endpoint = |key: &str| body[key].as_str().and_then(address);
    let (Some(authorization), Some(token)) = (
        endpoint("authorization_endpoint"),
        endpoint("token_endpoint"),
    ) else {
        return Err("The sign-in service has no HTTPS addresses for a sign-in.".into());
    };
    let methods = body["token_endpoint_auth_methods_supported"].as_array();
    let has = |method: &str| methods.is_some_and(|m| m.iter().any(|v| v == method));
    let in_form = has("client_secret_post");
    if methods.is_some() && !in_form && !has("client_secret_basic") {
        return Err("The sign-in service does not accept a client secret.".into());
    }
    Ok((
        name.to_owned(),
        Provider {
            authorization,
            token,
            in_form,
        },
    ))
}
async fn provider(issuer: &str) -> std::result::Result<Provider, String> {
    if let Some((of, at, found)) = &*FOUND.lock().unwrap()
        && of == issuer
        && at.elapsed() < Duration::from_secs(60 * 60)
    {
        return Ok(found.clone());
    }
    let (name, found) = discover(issuer).await?;
    if name != issuer {
        return Err("The sign-in service has changed its issuer address.".into());
    }
    *FOUND.lock().unwrap() = Some((name, Instant::now(), found.clone()));
    Ok(found)
}

/// Only a server with an address of its own has people to sign in.
fn team(app: &App) -> Result<()> {
    if app.team() {
        return Ok(());
    }
    Err(Problem::conflict(
        "Company sign-in needs a server with an HTTPS address of its own.",
    ))
}
/// Before anybody has signed in.
pub async fn available(State(app): State<App>) -> Json<Value> {
    Json(json!({"available":app.team() && saved().is_some()}))
}
fn random() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
fn cookie(value: &str, seconds: u64) -> HeaderValue {
    format!("{COOKIE}={value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age={seconds}")
        .parse()
        .unwrap()
}
pub async fn start(State(app): State<App>) -> Result<Response> {
    team(&app)?;
    let settings =
        saved().ok_or_else(|| Problem::conflict("Company sign-in is not set up any more."))?;
    let found = provider(&settings.issuer)
        .await
        .map_err(Problem::upstream)?;
    let (state, nonce, verifier) = (random(), random(), random() + &random());
    let mut url = found.authorization;
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &settings.client)
        .append_pair("redirect_uri", &format!("{}{RETURN}", app.origin))
        .append_pair("scope", "openid profile")
        .append_pair("state", &state)
        .append_pair("nonce", &nonce)
        .append_pair("code_challenge", &URL_SAFE_NO_PAD.encode(digest(&verifier)))
        .append_pair("code_challenge_method", "S256");
    let mut pending = PENDING.lock().unwrap();
    pending.retain(|_, p| p.expires > Instant::now());
    if pending.len() >= STARTED {
        let oldest = pending.iter().min_by_key(|(_, p)| p.expires);
        if let Some(oldest) = oldest.map(|(state, _)| state.clone()) {
            pending.remove(&oldest);
        }
    }
    pending.insert(
        state.clone(),
        Started {
            settings,
            nonce,
            verifier,
            expires: Instant::now() + LIFETIME,
        },
    );
    Ok((
        [("set-cookie", cookie(&state, LIFETIME.as_secs()))],
        Json(json!({"url":url.as_str()})),
    )
        .into_response())
}

struct Person {
    subject: String,
    name: String,
    account: String,
}
/// What the ID token says, if it is for this sign-in.
fn read(token: &str, settings: &Settings, nonce: &str, now: u64) -> Option<Person> {
    let mut parts = token.split('.');
    let (_, body, _, None) = (parts.next()?, parts.next()?, parts.next()?, parts.next()) else {
        return None;
    };
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(body).ok()?).ok()?;
    // A token for others as well could have been passed on by one of them.
    let audience = match &claims["aud"] {
        Value::Array(all) if all.len() == 1 => &all[0],
        one => one,
    };
    let client = settings.client.as_str();
    let subject = claims["sub"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 255)?;
    if claims["iss"] != settings.issuer.as_str()
        || audience != client
        || claims.get("azp").is_some_and(|azp| azp != client)
        || claims["nonce"] != nonce
        || (claims["exp"].as_f64()? as u64).saturating_add(SKEW) <= now
        || claims["iat"].as_f64()? as u64 > now + SKEW
    {
        return None;
    }
    let label = |key: &str| {
        let text: String = claims[key]
            .as_str()?
            .chars()
            .filter(|c| !c.is_control())
            .take(120)
            .collect();
        Some(text.trim().to_owned()).filter(|s| !s.is_empty())
    };
    let account = label("preferred_username").or_else(|| label("email"));
    let account = account.unwrap_or_else(|| subject.to_owned());
    Some(Person {
        name: label("name").unwrap_or_else(|| account.clone()),
        subject: subject.to_owned(),
        account,
    })
}
/// The standard wants both values encoded before they go into the header.
fn encoded(text: &str) -> String {
    text.bytes()
        .map(|c| match c {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                char::from(c).to_string()
            }
            _ => format!("%{c:02X}"),
        })
        .collect()
}
async fn exchange(
    origin: &str,
    started: &Started,
    code: &str,
) -> std::result::Result<Person, String> {
    const LOST: &str = "The sign-in service gave no usable answer. Try again.";
    let _slot = EXCHANGES
        .try_acquire()
        .map_err(|_| "Many people are signing in now. Try again in a moment.")?;
    let settings = &started.settings;
    let found = provider(&settings.issuer).await?;
    let back = format!("{origin}{RETURN}");
    let mut form = vec![
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", &back),
        ("code_verifier", &started.verifier),
    ];
    let mut request = CLIENT.as_ref().ok_or(LOST)?.post(found.token);
    if found.in_form {
        form.push(("client_id", &settings.client));
        form.push(("client_secret", &settings.secret));
    } else {
        request = request.basic_auth(encoded(&settings.client), Some(encoded(&settings.secret)));
    }
    let (status, _, body) = check::reply("the sign-in service", request.form(&form))
        .await
        .map_err(|_| LOST)?;
    if status != 200 {
        // The code of the error only. The text can hold details of the request.
        let error = body["error"].as_str().unwrap_or_default();
        eprintln!(
            "The sign-in service answered {status} {}",
            error.escape_debug()
        );
        return Err(if error == "invalid_client" {
            "The sign-in service does not accept the client secret of this server. An administrator has to enter a new one.".into()
        } else {
            "The sign-in service did not accept this sign-in. Try again.".into()
        });
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    body["id_token"]
        .as_str()
        .and_then(|token| read(token, settings, &started.nonce, now))
        .ok_or_else(|| LOST.into())
}
/// Returns the token of a new session, or nothing while the person waits.
fn admit(
    db: &mut Connection,
    provider: &str,
    person: &Person,
) -> std::result::Result<Option<String>, String> {
    let save = |db: &mut Connection| -> rusqlite::Result<Option<Option<String>>> {
        let tx = db.transaction()?;
        let known = tx
            .query_row(
                "SELECT id,role FROM people WHERE provider=? AND subject=?",
                params![provider, person.subject],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()?;
        let Some((id, role)) = known else {
            let waiting = "SELECT count(*) FROM people WHERE role IS NULL";
            if tx.query_row(waiting, [], |r| r.get::<_, i64>(0))? >= WAITING {
                return Ok(None);
            }
            tx.execute(
                "INSERT INTO people(provider,subject,name,account) VALUES(?,?,?,?)",
                params![provider, person.subject, person.name, person.account],
            )?;
            tx.commit()?;
            return Ok(Some(None));
        };
        tx.execute(
            "UPDATE people SET name=?2,account=?3 WHERE id=?1 AND (name<>?2 OR account<>?3)",
            params![id, person.name, person.account],
        )?;
        let token = role.map(|role| (role, random()));
        if let Some((role, token)) = &token {
            let device = uuid::Uuid::new_v4().to_string();
            tx.execute(
                "INSERT INTO devices(device,name,role,digest,pending,expires) VALUES(?,?,?,?,0,unixepoch()+?)",
                params![device, person.name, role, digest(token), SESSION],
            )?;
            tx.execute(
                "INSERT INTO person_devices(device,person) VALUES(?,?)",
                params![device, id],
            )?;
        }
        tx.commit()?;
        Ok(Some(token.map(|(_, token)| token)))
    };
    match save(db) {
        Ok(Some(result)) => Ok(result),
        Ok(None) => {
            Err("Too many people wait for access. Ask an administrator of MergeYard.".into())
        }
        Err(_) => Err("MergeYard could not save this sign-in. Try again.".into()),
    }
}

/// The provider sends the browser here.
pub async fn finish(
    State(app): State<App>,
    Query(query): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    let mut response = answer(&app, &query, named_cookie(&req, COOKIE)).await;
    let headers = response.headers_mut();
    headers.append("set-cookie", cookie("", 0));
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    response
}
async fn answer(app: &App, query: &HashMap<String, String>, browser: &str) -> Response {
    let text = |key: &str| query.get(key).map_or("", String::as_str);
    let failed = |status: StatusCode, reason: &str| {
        page(
            status,
            "You are not signed in",
            &format!(
                r#"<p>{}</p><p><a class="linkButton primary" href="/">Back to MergeYard</a></p>"#,
                escape(reason)
            ),
        )
    };
    // The cookie shows that this browser started it, and not somebody who
    // wants it to work with an account of theirs.
    let started = (!browser.is_empty() && browser == text("state"))
        .then(|| PENDING.lock().unwrap().remove(browser))
        .flatten()
        .filter(|p| p.expires > Instant::now());
    let Some(started) = started else {
        return failed(
            StatusCode::NOT_FOUND,
            "This sign-in has expired, or another one was started in this browser. Start it again.",
        );
    };
    let code = text("code");
    if code.is_empty() || code.len() > 8192 {
        return failed(
            StatusCode::FORBIDDEN,
            "The sign-in service did not confirm the sign-in. It was cancelled, or your account may not use MergeYard there.",
        );
    }
    let person = match exchange(&app.origin, &started, code).await {
        Ok(person) => person,
        Err(reason) => return failed(StatusCode::BAD_GATEWAY, &reason),
    };
    let Some(busy) = update::act() else {
        return failed(
            StatusCode::SERVICE_UNAVAILABLE,
            "MergeYard is being updated. Try again in a minute.",
        );
    };
    let admitted = {
        let mut db = app.db.0.lock().unwrap();
        // A change of the settings takes the same lock.
        if saved().as_ref() == Some(&started.settings) {
            admit(&mut db, &started.settings.provider(), &person)
        } else {
            Err("The settings for company sign-in have changed. Start it again.".into())
        }
    };
    update::acted();
    drop(busy);
    let token = match admitted {
        Ok(Some(token)) => token,
        Ok(None) => {
            return page(
                StatusCode::FORBIDDEN,
                "Waiting for access",
                &format!(
                    r#"<p>You signed in as <b>{}</b>. An administrator of MergeYard can now give you access under Members. Then sign in again.</p>
<p><a class="linkButton primary" href="/">Back to MergeYard</a></p>"#,
                    escape(&person.account)
                ),
            );
        }
        Err(reason) => return failed(StatusCode::CONFLICT, &reason),
    };
    // A redirect would still count as coming from the other site, which gets
    // neither the page nor its session. This page goes on by itself.
    let nonce = random();
    let mut response = page(
        StatusCode::OK,
        "You are signed in",
        &format!(
            r#"<p><a class="linkButton primary" href="/">Open MergeYard</a></p>
<script nonce="{nonce}">new BroadcastChannel("mergeyard-session").postMessage("session");location.replace("/")</script>"#
        ),
    );
    let policy = format!(
        "default-src 'self'; script-src 'nonce-{nonce}'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'"
    );
    let headers = response.headers_mut();
    headers.insert("content-security-policy", policy.parse().unwrap());
    headers.append(
        "set-cookie",
        app.session_cookie(&token, SESSION).parse().unwrap(),
    );
    response
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    issuer: String,
    client: String,
    /// Without it the saved one stays, for the same provider only.
    #[serde(default)]
    secret: String,
}
pub async fn change(
    State(app): State<App>,
    Extension(actor): Extension<crate::Access>,
    Json(input): Json<Change>,
) -> Result<StatusCode> {
    team(&app)?;
    // People copy the address of the document as well.
    let issuer = input.issuer.trim();
    let issuer = issuer
        .strip_suffix("/.well-known/openid-configuration")
        .unwrap_or(issuer);
    if issuer.len() > 1024 || address(issuer).is_none_or(|url| url.query().is_some()) {
        return Err(Problem::invalid(
            "Enter the issuer address of the sign-in service. It starts with https://.",
        ));
    }
    let client = input.client.trim().to_owned();
    if !valid(Some(&client)) {
        return Err(Problem::invalid("Enter the client ID without spaces."));
    }
    let (issuer, found) = discover(issuer).await.map_err(Problem::unprocessable)?;
    let mut next = Settings {
        issuer,
        client,
        secret: input.secret.trim().to_owned(),
    };
    let mut db = app.db.0.lock().unwrap();
    let before = saved();
    let same = before
        .as_ref()
        .is_some_and(|b| b.provider() == next.provider());
    if next.secret.is_empty() && same {
        next.secret = before.map(|b| b.secret).unwrap_or_default();
    }
    if !valid(Some(&next.secret)) {
        return Err(Problem::invalid("Enter the client secret."));
    }
    let text = serde_json::to_string(&next).map_err(|_| Problem::invalid("Check the settings."))?;
    let tx = db.transaction()?;
    verify_admin(&tx, &actor.device)?;
    // Sessions end before the file changes. If that fails, nobody keeps access
    // that the new settings would not give.
    if !same {
        end_sessions(&tx, None)?;
        tx.execute("DELETE FROM people WHERE provider<>?", [next.provider()])?;
    }
    tx.commit()?;
    PENDING.lock().unwrap().clear();
    let name = next.issuer.clone();
    store(&db, &actor.device, KEY, Some(&text))
        .map_err(|_| Problem::upstream("Could not save company sign-in. Try again."))?;
    *FOUND.lock().unwrap() = Some((name, Instant::now(), found));
    Ok(StatusCode::NO_CONTENT)
}
/// The people stay, for the case that the same provider comes back.
pub async fn remove(
    State(app): State<App>,
    Extension(actor): Extension<crate::Access>,
) -> Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    verify_admin(&tx, &actor.device)?;
    end_sessions(&tx, None)?;
    tx.commit()?;
    PENDING.lock().unwrap().clear();
    store(&db, &actor.device, KEY, None)
        .map_err(|_| Problem::upstream("Could not remove company sign-in. Try again."))?;
    Ok(StatusCode::NO_CONTENT)
}
/// Of one person or of everybody who signed in this way.
fn end_sessions(tx: &Connection, person: Option<i64>) -> rusqlite::Result<()> {
    tx.execute(
        "UPDATE devices SET revoked=unixepoch() WHERE revoked IS NULL
         AND device IN (SELECT device FROM person_devices WHERE ?1 IS NULL OR person=?1)",
        [person],
    )?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Role {
    id: i64,
    /// Nothing removes the person.
    role: Option<String>,
    #[serde(default)]
    repos: Vec<String>,
}
pub async fn allow(
    State(app): State<App>,
    Extension(actor): Extension<crate::Access>,
    Json(input): Json<Role>,
) -> Result<StatusCode> {
    let mut db = app.db.0.lock().unwrap();
    let tx = db.transaction()?;
    verify_admin(&tx, &actor.device)?;
    let gone = || Problem::conflict("This person was already removed.");
    let before: Option<String> = tx
        .query_row("SELECT role FROM people WHERE id=?", [input.id], |r| {
            r.get(0)
        })
        .optional()?
        .ok_or_else(gone)?;
    if input.role != before {
        let own = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM person_devices WHERE device=? AND person=?)",
            params![actor.device, input.id],
            |r| r.get::<_, bool>(0),
        )?;
        if own {
            return Err(Problem::conflict(
                "Another administrator has to change your own access.",
            ));
        }
        // A session keeps the role that it began with.
        end_sessions(&tx, Some(input.id))?;
    }
    tx.execute("DELETE FROM person_projects WHERE person=?", [input.id])?;
    match input.role.as_deref() {
        None => {
            tx.execute("DELETE FROM people WHERE id=?", [input.id])?;
        }
        Some(role @ ("admin" | "viewer")) => {
            tx.execute(
                "UPDATE people SET role=? WHERE id=?",
                params![role, input.id],
            )?;
            if role == "viewer" {
                if input.repos.is_empty() {
                    return Err(Problem::invalid("Choose at least one project."));
                }
                for repo in &input.repos {
                    if tx.execute(
                        "INSERT OR IGNORE INTO person_projects(person,repo) SELECT ?,repo FROM projects WHERE repo=?",
                        params![input.id, repo],
                    )? == 0
                    {
                        return Err(Problem::conflict(
                            "One of these projects is not there any more.",
                        ));
                    }
                }
            }
        }
        Some(_) => return Err(Problem::invalid("Choose administrator or viewer.")),
    }
    tx.commit()?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> Settings {
        Settings {
            issuer: "https://id.example/t".into(),
            client: "app".into(),
            secret: "s".into(),
        }
    }
    #[test]
    fn an_id_token_counts_only_for_this_client_sign_in_and_time() {
        let good = json!({"iss":"https://id.example/t","aud":"app","sub":"One","nonce":"n",
            "iat":1000,"exp":2000,"name":"Dana\n","preferred_username":"dana@example.com"});
        let token = |change: Value| {
            let mut claims = good.clone();
            for (key, value) in change.as_object().unwrap() {
                claims[key] = value.clone();
            }
            format!("e30.{}.x", URL_SAFE_NO_PAD.encode(claims.to_string()))
        };
        let check = |change| read(&token(change), &settings(), "n", 1500);
        let person = check(json!({})).unwrap();
        assert_eq!(
            (&*person.subject, &*person.name, &*person.account),
            ("One", "Dana", "dana@example.com")
        );
        assert!(check(json!({"aud":["app"],"azp":"app"})).is_some());
        let bare = check(json!({"name":null,"preferred_username":null})).unwrap();
        assert_eq!((&*bare.name, &*bare.account), ("One", "One"));
        for wrong in [
            json!({"iss":"https://id.example/t/"}),
            json!({"aud":"other"}),
            json!({"aud":["app","other"]}),
            json!({"aud":[]}),
            json!({"azp":"other"}),
            json!({"nonce":"other"}),
            json!({"nonce":null}),
            json!({"sub":""}),
            json!({"sub":7}),
            json!({"exp":1000}),
            json!({"exp":null}),
            json!({"iat":9000}),
        ] {
            assert!(check(wrong.clone()).is_none(), "{wrong}");
        }
        assert!(read("a.b", &settings(), "n", 1500).is_none());
    }
    #[test]
    fn an_issuer_needs_https_and_holds_no_credentials() {
        assert!(address("https://id.example/tenant/v2.0").is_some());
        for text in [
            "http://id.example",
            "https://user:x@id.example",
            "https://id.example/#x",
            "id.example",
        ] {
            assert!(address(text).is_none(), "{text}");
        }
    }
}
