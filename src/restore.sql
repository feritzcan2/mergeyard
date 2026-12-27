-- Only the new, unpublished copy is opened for recovery. Keep the trail of
-- previous results and remote identifiers. Never resume from stale evidence.
-- Work in the old installation ended with its last recorded event. Close it
-- first: the statements below record events and stop runs. Older backups do
-- not have this table.
CREATE TABLE IF NOT EXISTS run_work(run INTEGER PRIMARY KEY,worked INTEGER NOT NULL DEFAULT 0,since INTEGER);
UPDATE run_work SET worked=worked+max(0,coalesce((SELECT created FROM events ORDER BY seq DESC LIMIT 1),since)-since),since=NULL WHERE since IS NOT NULL;
DROP TRIGGER IF EXISTS revoke_local_watch;
DROP TRIGGER IF EXISTS stop_local_watch;
DROP TABLE IF EXISTS local_watches;
-- Conversations belong to a device and to a sign-in of the old installation.
DROP TRIGGER IF EXISTS forget_chats;
DROP TABLE IF EXISTS assistant_messages;
DROP TABLE IF EXISTS assistant_chats;
DROP TABLE IF EXISTS slack_agents;
DROP TABLE IF EXISTS slack_code;
DROP TABLE IF EXISTS desktop;
-- A manual PR trial is scoped to the initiating device and account selection.
DROP TRIGGER IF EXISTS cancel_manual_chains;
CREATE TABLE IF NOT EXISTS manual_chains(run INTEGER PRIMARY KEY);
UPDATE runs SET state='Superseded',updated=unixepoch(),
    result='Workflow trial not restored. Start a new trial on this device.'
    WHERE id IN (SELECT run FROM manual_chains)
      AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Interrupted','Blocked');
DROP TABLE manual_chains;
-- Older backups have no subscription records. Retire manual requests
-- before removing account bindings so no retry could use the server API.
CREATE TABLE IF NOT EXISTS personal_runs(run INTEGER PRIMARY KEY);
UPDATE runs SET state='Superseded',updated=unixepoch(),
    result=coalesce(result||char(10),'')||'Personal account not restored. Start a new request on this Mac.'
    WHERE id IN (SELECT run FROM personal_runs) AND state IN ('Blocked','Interrupted','Preparing','Reviewing','Queued');
DELETE FROM problems WHERE code IN ('subscription-claude','subscription-codex');
DROP TABLE personal_runs;
UPDATE devices SET revoked=unixepoch() WHERE revoked IS NULL;
UPDATE projects SET publish=0;
-- Older backups do not have this table.
CREATE TABLE IF NOT EXISTS code_policy(repo TEXT PRIMARY KEY REFERENCES projects,auto_publish INTEGER NOT NULL DEFAULT 0,automation INTEGER NOT NULL DEFAULT 0);
UPDATE code_policy SET auto_publish=0;
CREATE TABLE IF NOT EXISTS push_policy(repo TEXT PRIMARY KEY REFERENCES projects,mode INTEGER NOT NULL);
DELETE FROM push_policy;
UPDATE policies SET enabled=0, seeded=0, version=version+1;
-- Re-enabling a policy recreates the window at that moment.
DELETE FROM merge_watch;
UPDATE slack_links SET enabled=0, oldest=unixepoch();
DELETE FROM responders;
DELETE FROM slack_status;
UPDATE replies SET refresh=-1;
UPDATE requests SET state='Uncertain' WHERE state IN ('Sending','Resend');
-- Older backups have no work of Slack requests. Nothing continues by itself.
CREATE TABLE IF NOT EXISTS request_work(request INTEGER PRIMARY KEY REFERENCES requests,answer INTEGER NOT NULL,state TEXT NOT NULL);
UPDATE request_work SET state='Blocked' WHERE state='Pending';
DROP TABLE IF EXISTS request_notes;

-- A computer belongs to the old installation until it is connected again.
DROP TABLE IF EXISTS leases;
DROP TABLE IF EXISTS project_computers;
DROP TABLE IF EXISTS computers;
DELETE FROM problems WHERE code='computer';
UPDATE first_trials SET digest='archived-' || digest WHERE accepted IS NOT NULL AND digest NOT LIKE 'archived-%';
-- Keep the Assistant audit trail, but do not transfer review grants to a new installation.
DROP TABLE IF EXISTS reviewed_flows;
UPDATE runs SET state='Superseded', updated=unixepoch(),
    result=coalesce(result || char(10), '') || 'Stopped during database restore. Check the original installation before starting a new run.'
    WHERE state IN ('Queued','Preparing','Reviewing','Waiting','Trial ready','Awaiting approval');
UPDATE effects SET state='Uncertain' WHERE state IN ('Pending','Sending','Recheck');
INSERT OR IGNORE INTO problems(repo,code,run,detail)
    SELECT repo,'publication-' || id,id,'Restored a pending publication. Check the original PR before any retry.'
    FROM effects JOIN runs ON runs.id=effects.run WHERE effects.state='Uncertain';
UPDATE proposals SET stage='Check' WHERE stage IN ('Pending','Commit','Ref','Pull','Lookup','Retry');
UPDATE runs SET state='Blocked',result='Restored a pending draft. Look up the remote PR before taking action.'
    WHERE state='Publishing' AND id IN (SELECT run FROM proposals WHERE stage='Check');
INSERT OR IGNORE INTO problems(repo,code,run,detail)
    SELECT repo,'proposal-' || id,id,result FROM runs WHERE state='Blocked'
    AND id IN (SELECT run FROM proposals WHERE stage='Check');
INSERT INTO events(run) VALUES(NULL);
