//! A saved container choice must never run a job on the host instead.
use super::{Line, Op, Reply, place::Here, ways::Way};
pub(super) const ID: &str = "container";
const REASON: &str = "This Windows build cannot run container jobs. Connect a Linux computer or a Mac for this runtime.";

pub(super) async fn offer(_: &Here) -> Way {
    Way {
        id: ID.into(),
        name: "Container".into(),
        problem: REASON.into(),
        ..Way::default()
    }
}
pub(super) async fn run(_: &Here, _: Op, _: Line<'_>) -> Result<Reply, String> {
    Err(REASON.into())
}
pub(super) fn has(_: &str) -> bool {
    false
}
pub(super) fn stop() {}
pub(super) fn clear() {}
