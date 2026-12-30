-- Only the new, unpublished copy is opened for recovery. Keep the trail of
-- previous results and remote identifiers. Never resume from stale evidence.
-- Work in the old installation ended with its last recorded event. Close it
-- first: the statements below record events and stop runs.
UPDATE run_work SET worked=worked+max(0,coalesce((SELECT created FROM events ORDER BY seq DESC LIMIT 1),since)-since),since=NULL WHERE since IS NOT NULL;
-- Conversations belong to a device and to a sign-in of the old installation.
DROP TRIGGER IF EXISTS forget_chats;
DROP TABLE IF EXISTS assistant_images;
DROP TABLE IF EXISTS assistant_messages;
DROP TABLE IF EXISTS assistant_chats;
DROP TABLE IF EXISTS slack_code;
DROP TABLE IF EXISTS desktop;
UPDATE devices SET revoked=unixepoch() WHERE revoked IS NULL;
UPDATE policies SET enabled=0, seeded=0, version=version+1;
-- Re-enabling a policy recreates the window at that moment.
DELETE FROM merge_watch;
DELETE FROM trigger_watch;
DELETE FROM problems WHERE code IN ('issues','jira','jira-comments') OR code GLOB 'trigger-start-*' OR code GLOB 'schedule-*';
UPDATE slack_links SET enabled=0, oldest=unixepoch();
DELETE FROM responders;
DELETE FROM slack_status;
-- Nobody looks for people by itself. The next message starts it again.
DROP TABLE IF EXISTS searches;
-- A project counts what is open as seen when it is watched again.
DROP TABLE IF EXISTS skipped_pulls;
UPDATE replies SET refresh=-1;
UPDATE requests SET state='Uncertain' WHERE state IN ('Sending','Resend');
-- Nothing continues by itself.
UPDATE request_work SET state='Ended' WHERE state IN ('Pending','Blocked') AND request IN (SELECT request FROM request_sources);
UPDATE request_work SET state='Blocked' WHERE state='Pending';
DROP TABLE IF EXISTS request_notes;
DROP TABLE IF EXISTS questions;

-- A computer belongs to the old installation until it is connected again.
DROP TABLE IF EXISTS leases;
DROP TABLE IF EXISTS project_computers;
DROP TABLE IF EXISTS computers;
-- Secret values stay with the old installation, like the other credentials.
DROP TABLE IF EXISTS project_values;
DROP TABLE IF EXISTS project_feeds;
DELETE FROM problems WHERE code='computer';
UPDATE first_trials SET digest='archived-' || digest WHERE accepted IS NOT NULL AND digest NOT LIKE 'archived-%';
-- Keep the Assistant audit trail, but do not transfer review grants to a new installation.
DROP TABLE IF EXISTS reviewed_flows;
DROP TABLE IF EXISTS always_accept;
DROP TABLE IF EXISTS always_approve;
UPDATE runs SET state='Superseded', updated=unixepoch(),
    result=coalesce(result || char(10), '') || 'Stopped during database restore. Check the original installation before starting a new run.'
    WHERE state IN ('Queued','Preparing','Reviewing','Waiting','Trial ready','Awaiting approval');
-- Their automation belongs to the old installation, so nothing can resume them.
UPDATE runs SET state='Superseded' WHERE state IN ('Blocked','Interrupted') AND id IN (SELECT run FROM automatic);
INSERT INTO events(run) VALUES(NULL);
