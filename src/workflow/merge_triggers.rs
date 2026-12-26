//! Preserve the existing one-branch wire format and allow a list for multiple targets.
use super::Merge;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

pub(crate) fn serialize<S: Serializer>(items: &[Merge], serializer: S) -> Result<S::Ok, S::Error> {
    match items {
        [one] => one.serialize(serializer),
        items => items.serialize(serializer),
    }
}
pub(crate) fn deserialize<'de, D: Deserializer<'de>>(input: D) -> Result<Vec<Merge>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Triggers {
        One(Merge),
        Many(Vec<Merge>),
    }
    Ok(match Option::<Triggers>::deserialize(input)? {
        None => vec![],
        Some(Triggers::One(m)) => vec![m],
        Some(Triggers::Many(items)) => items,
    })
}

#[test]
fn existing_branch_retains_its_watermark() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch("CREATE TABLE merge_watch(repo TEXT PRIMARY KEY,branch TEXT NOT NULL,since INTEGER NOT NULL);
 INSERT INTO merge_watch VALUES('org/shop','dev',123456);").unwrap();
    let store = crate::store::Store::init(conn).unwrap();
    let conn = store.0.lock().unwrap();
    conn.execute(
        "INSERT INTO merge_watch VALUES('org/shop','main',234567)",
        [],
    )
    .unwrap();
    let prior = conn
        .query_row(
            "SELECT since FROM merge_watch WHERE repo='org/shop' AND branch='dev'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap();
    assert_eq!(prior, 123456);
}
