BEGIN IMMEDIATE;
-- Setting up a machine has no meaning any more. Other waiting jobs go on.
UPDATE runs SET state='Superseded',result='Jobs now run on a connected computer. This setup is not needed any more.'
    WHERE id IN (SELECT run FROM commands WHERE setup) AND state IN ('Queued','Preparing','Waiting','Blocked','Interrupted');
UPDATE runs SET state='Queued',result=NULL
    WHERE state='Waiting' AND id IN (SELECT run FROM docker_jobs);
-- Reviews and questions move from the server to a computer as well.
CREATE TABLE IF NOT EXISTS asks(run INTEGER PRIMARY KEY REFERENCES runs);
INSERT INTO asks SELECT id FROM runs WHERE state IN ('Queued','Blocked','Interrupted') AND number>=0
    AND id NOT IN (SELECT run FROM bindings) AND id NOT IN (SELECT run FROM commands);
INSERT INTO commands SELECT run,0 FROM asks;
INSERT OR IGNORE INTO commands SELECT run_id,0 FROM step_info JOIN runs ON id=run_id
    WHERE agent='read' AND state IN ('Queued','Blocked','Interrupted');
DELETE FROM problems WHERE code IN ('runner-docker','runner-host','runner-capacity','runner-quarantine','subscription-claude','subscription-codex');
-- Reviews no longer use an account of this Mac. Its owner agreed to one
-- workflow and account only, so automation starts again by hand.
CREATE TABLE IF NOT EXISTS local_watches(repo TEXT PRIMARY KEY);
UPDATE projects SET publish=0
    WHERE repo IN (SELECT repo FROM policies JOIN local_watches USING(repo) WHERE enabled);
UPDATE policies SET enabled=0,seeded=0,version=version+1,error='Automation now uses the connected computer. Turn it on again.'
    WHERE enabled AND repo IN (SELECT repo FROM local_watches);
DROP TRIGGER IF EXISTS revoke_local_watch;
DROP TRIGGER IF EXISTS stop_local_watch;
DROP TABLE local_watches;
DROP TABLE IF EXISTS personal_runs;
DROP TABLE IF EXISTS slack_agents;
DROP TABLE runners;
DROP TABLE IF EXISTS retired;
DROP TABLE IF EXISTS limits;
DROP TABLE IF EXISTS limit_revisions;
DROP TABLE IF EXISTS runner_samples;
DROP TABLE IF EXISTS reservations;
DROP TABLE IF EXISTS exclusive_jobs;
DROP TABLE IF EXISTS docker_jobs;
-- Keep the saved checks. Installing tools is up to the owner of the computer.
CREATE TABLE IF NOT EXISTS environments(repo TEXT PRIMARY KEY REFERENCES projects,version INTEGER NOT NULL,
    setup TEXT NOT NULL,test TEXT NOT NULL,docker INTEGER NOT NULL,run INTEGER NOT NULL,updated INTEGER NOT NULL,
    vm TEXT NOT NULL,applied INTEGER NOT NULL);
ALTER TABLE environments DROP COLUMN setup;
ALTER TABLE environments DROP COLUMN docker;
ALTER TABLE environments DROP COLUMN vm;
ALTER TABLE environments DROP COLUMN applied;
COMMIT;
