-- Earlier versions kept one check script per project. An agent wrote it in a
-- run of its own, and command steps ran it as "@check". Such a step now holds
-- the script itself.
BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS preparations(run INTEGER PRIMARY KEY,note TEXT NOT NULL);
UPDATE workflows SET body=replace(body,'"instructions":"@check"',
        '"instructions":'||json_quote((SELECT test FROM environments e WHERE e.repo=workflows.repo)))
    WHERE EXISTS(SELECT 1 FROM environments e WHERE e.repo=workflows.repo AND e.test<>'');
UPDATE runs SET state='Superseded',result='Projects need no preparation any more. Agents find out by themselves how a project is built and tested.'
    WHERE id IN (SELECT run FROM preparations) AND state IN ('Queued','Preparing','Blocked','Interrupted');
DELETE FROM problems WHERE run IN (SELECT run FROM preparations);
-- These runs stay in the list as plain questions to an agent.
INSERT OR IGNORE INTO asks SELECT run FROM preparations;
DROP TABLE preparations;
DROP TABLE environments;
COMMIT;
