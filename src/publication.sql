BEGIN IMMEDIATE;
UPDATE runs SET state='Superseded',updated=unixepoch(),
    result='MergeYard was updated. Automation now also lets agents write to GitHub. Turn it on and start this work again.'
    WHERE id IN (SELECT run FROM automatic) AND repo IN (SELECT repo FROM projects WHERE NOT publish)
    AND state IN ('Queued','Preparing','Reviewing','Awaiting approval','Waiting','Trial ready','Blocked','Interrupted');
UPDATE policies SET enabled=0,seeded=0,version=version+1,
    error='Automation now also lets agents write to GitHub and sends Slack messages. Turn it on again.'
    WHERE enabled AND repo IN (SELECT repo FROM projects WHERE NOT publish);
ALTER TABLE projects DROP COLUMN publish;
COMMIT;
