//! Work that asks a Git server can be slow. Each project has at most one such
//! task, so it only holds up itself.
use std::{collections::HashMap, future::Future};
use tokio::task::{Id, JoinSet};

#[derive(Default)]
pub(super) struct PerProject {
    tasks: JoinSet<()>,
    repos: HashMap<Id, String>,
}
impl PerProject {
    /// Does nothing while the last task of this project still runs.
    pub fn start(&mut self, repo: &str, work: impl Future<Output = ()> + Send + 'static) {
        while let Some(done) = self.tasks.try_join_next_with_id() {
            self.repos
                .remove(&done.map_or_else(|e| e.id(), |(id, ())| id));
        }
        if !self.repos.values().any(|busy| busy == repo) {
            let task = self.tasks.spawn(work);
            self.repos.insert(task.id(), repo.into());
        }
    }
    pub async fn finish(mut self) {
        while self.tasks.join_next().await.is_some() {}
    }
}
