//! Whether this server opens its own address. The jobs and Assistant on it come
//! back to it that way, and in many networks a machine does not reach the
//! public address that leads to it.
use crate::{computers, store::Store};
use std::{sync::Mutex, time::Duration};
use tokio::time::sleep;

const EVERY: Duration = Duration::from_secs(5 * 60);
/// A repaired network takes the warning away soon.
const AGAIN: Duration = Duration::from_secs(30);
static PROBLEM: Mutex<Option<String>> = Mutex::new(None);

/// Why it does not work, for the page.
pub fn problem() -> Option<String> {
    PROBLEM.lock().unwrap().clone()
}
pub async fn work(db: Store, origin: String) {
    let client = computers::http();
    loop {
        // The server itself has just started, or the proxy may restart.
        sleep(Duration::from_secs(5)).await;
        let mut found = look(&client, &origin).await;
        if found.is_some() {
            sleep(Duration::from_secs(5)).await;
            found = look(&client, &origin).await;
        }
        let failed = found.is_some();
        let before = std::mem::replace(&mut *PROBLEM.lock().unwrap(), found.clone());
        if before != found {
            if let Some(reason) = &found {
                eprintln!("This server cannot open its own address {origin}. {reason}");
            }
            crate::update::changed(&db);
        }
        sleep(if failed { AGAIN } else { EVERY }).await;
    }
}
/// Any answer is enough. What the proxy says is not about the network.
async fn look(client: &reqwest::Client, origin: &str) -> Option<String> {
    let asked = client.get(origin).timeout(Duration::from_secs(10));
    let error = asked.send().await.err()?;
    Some(if error.is_timeout() {
        "It does not answer in time.".into()
    } else {
        computers::reason(&error)
    })
}
