-- `problems` keeps the reason that a job, a request or a connection left behind.
-- `open_problems` decides from the current state which of them still matter, so
-- nothing has to remove a reason when the work goes on in another way.

-- A person's answer that a problem needs nothing. It counts for this occurrence.
CREATE TABLE IF NOT EXISTS dismissed_problems(repo TEXT NOT NULL,code TEXT NOT NULL,since INTEGER,PRIMARY KEY(repo,code));
-- Workflow steps whose notices about people without a Slack account stay hidden.
-- Nothing waits for them, unlike for a step that stopped.
CREATE TABLE IF NOT EXISTS muted_steps(repo TEXT NOT NULL,step TEXT NOT NULL,PRIMARY KEY(repo,step));
CREATE INDEX IF NOT EXISTS run_subject ON runs(repo,number);

-- Automatic runs that a person can start again. A change of the automation ends
-- the runs before it.
DROP VIEW IF EXISTS resumable_runs;
CREATE VIEW resumable_runs AS
SELECT r.id AS run FROM runs r JOIN automatic a ON a.run=r.id JOIN policies p ON p.repo=r.repo
WHERE r.state IN ('Blocked','Interrupted') AND p.enabled AND p.version=a.version
  AND NOT EXISTS(SELECT 1 FROM parallel_branches WHERE fork=r.id);

-- Keep the source on retired requests so they can never look like Slack.
-- Only work that actually started owns its occurrence permanently.
CREATE TRIGGER IF NOT EXISTS release_occurrence AFTER UPDATE OF state ON request_work
WHEN NEW.state='Ended' AND NOT EXISTS(SELECT 1 FROM runs WHERE number<0 AND number=-NEW.request) BEGIN
  UPDATE trigger_watch SET baseline=(
    SELECT json_group_array(value) FROM json_each(baseline)
    WHERE value<>(SELECT CAST(occurrence AS INTEGER) FROM request_sources WHERE request=NEW.request))
  WHERE baseline IS NOT NULL AND (repo,id) IN
    (SELECT repo,trigger_id FROM request_sources WHERE request=NEW.request AND kind='issue');
  UPDATE request_sources SET occurrence='retired:'||NEW.request WHERE request=NEW.request;
END;

-- A stopped issue keeps its original identity. Only the current trigger
-- can take it up, and no other branch may still be working on it.
DROP VIEW IF EXISTS restartable_issues;
CREATE VIEW restartable_issues AS
SELECT s.request,s.repo,w.config,r.id AS run,r.state,r.updated FROM request_sources s
JOIN request_work q USING(request) JOIN policies p USING(repo)
JOIN trigger_watch w ON w.repo=s.repo AND w.id=s.trigger_id
JOIN runs r ON r.id=(SELECT max(id) FROM runs WHERE repo=s.repo AND number=-s.request)
WHERE s.kind='issue' AND w.due IS NULL AND p.enabled AND q.state IN ('Started','Ended','Blocked','Skipped')
  AND NOT EXISTS(SELECT 1 FROM runs WHERE repo=s.repo AND number=-s.request AND state NOT IN ('Superseded','Cancelled','Done','Skipped'))
  AND NOT EXISTS(SELECT 1 FROM published WHERE repo=s.repo AND number=-s.request AND (tip IS NOT NULL OR remote IS NOT NULL OR open));

-- `standing` marks a condition that ends by itself once its cause is gone. It
-- cannot be dismissed, because work waits for it until then.
DROP VIEW IF EXISTS open_problems;
CREATE VIEW open_problems AS
SELECT m.*,m.muted OR EXISTS(SELECT 1 FROM dismissed_problems d
    WHERE d.repo=m.repo AND d.code=m.code AND d.since IS m.since) AS dismissed
FROM (SELECT q.*,q.code GLOB 'unlinked-*' AND EXISTS(SELECT 1 FROM muted_steps s JOIN bindings b ON b.step=s.step
    WHERE s.repo=q.repo AND b.run=q.run) AS muted
FROM (
  SELECT s.repo,s.code,s.detail,s.run,NULL AS request,s.hits,r.updated AS since,s.code='computer' AS standing
  FROM (
    SELECT repo,code,detail,run,hits FROM problems WHERE run IS NOT NULL
    UNION ALL
    -- Lost work leaves no reason in `problems`, because nothing is wrong with it.
    -- A trial of a whole workflow is watched by the person who started it.
    SELECT repo,'interrupted-'||id,coalesce(result,'The work stopped before it was complete.'),id,1 FROM runs i
    WHERE state='Interrupted' AND NOT EXISTS(SELECT 1 FROM problems WHERE run=i.id AND code NOT GLOB 'advice-*')
      AND NOT EXISTS(SELECT 1 FROM manual_chains WHERE run=i.id)
  ) s JOIN runs r ON r.id=s.run
  WHERE CASE WHEN s.code GLOB 'advice-*' THEN
    -- A suggestion for a step is settled once the step changed.
    (SELECT j.value FROM bindings b JOIN workflows w ON w.repo=r.repo AND w.version=b.workflow,json_each(w.body,'$.steps') j
      WHERE b.run=r.id AND json_extract(j.value,'$.id')=b.step)
    =(SELECT j.value FROM bindings b JOIN workflows w ON w.repo=r.repo
        AND w.version=(SELECT max(version) FROM workflows WHERE repo=r.repo),json_each(w.body,'$.steps') j
      WHERE b.run=r.id AND json_extract(j.value,'$.id')=b.step)
    -- One about how the jobs run is settled once that changed.
    AND NOT EXISTS(SELECT 1 FROM advice_ways a WHERE a.run=r.id
      AND a.choice<>coalesce((SELECT choice FROM project_ways WHERE repo=r.repo),''))
  ELSE s.code='computer' OR s.code GLOB 'unlinked-*' OR (r.state NOT IN ('Done','Superseded','Cancelled') AND NOT (
    -- A message that may not have arrived and a task of its own stay open.
    -- Other work is settled once the same subject was started anew.
    r.state<>'Uncertain' AND r.number<>0 AND NOT EXISTS(SELECT 1 FROM assignments WHERE run=r.id)
    AND EXISTS(SELECT 1 FROM runs n WHERE n.repo=r.repo AND n.number=r.number AND n.id>r.id
      AND NOT EXISTS(SELECT 1 FROM bindings WHERE run=n.id AND parent IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM parallel_branches WHERE root=n.id)
      AND NOT EXISTS(SELECT 1 FROM manual_chains WHERE run=n.id)
      AND NOT EXISTS(SELECT 1 FROM assignments WHERE run=n.id)
      AND (EXISTS(SELECT 1 FROM automatic WHERE run=n.id) OR NOT EXISTS(SELECT 1 FROM automatic WHERE run=r.id))))) END
  UNION ALL
  SELECT q.repo,p.code,p.detail,NULL,q.id,p.hits,coalesce(a.touched,CAST(q.thread AS INTEGER)),q.state='Received'
  FROM problems p JOIN requests q ON q.id=CAST(substr(p.code,15) AS INTEGER) AND q.repo=p.repo
    LEFT JOIN request_activity a ON a.request=q.id
  WHERE p.run IS NULL AND p.code GLOB 'slack-request-*' AND q.id NOT IN (SELECT request FROM request_sources)
  UNION ALL
  -- The runs of a request ended without a result. It can be started again as
  -- long as automation is on and no draft PR carries the work.
  SELECT q.repo,'slack-request-'||q.id,'The work on this request stopped before it was complete.',NULL,q.id,1,r.updated,0
  FROM request_work w JOIN requests q ON q.id=w.request JOIN policies o ON o.repo=q.repo
    JOIN runs r ON r.id=(SELECT max(id) FROM runs WHERE number<0 AND number=-q.id)
  WHERE w.state='Started' AND q.id NOT IN (SELECT request FROM request_sources) AND o.enabled AND r.state='Superseded'
    AND NOT EXISTS(SELECT 1 FROM problems WHERE repo=q.repo AND code='slack-request-'||q.id)
    AND NOT EXISTS(SELECT 1 FROM runs WHERE number<0 AND number=-q.id AND state NOT IN ('Superseded','Cancelled','Done','Skipped'))
    AND NOT EXISTS(SELECT 1 FROM published WHERE number=-q.id AND tip IS NOT NULL)
  UNION ALL
  SELECT repo,'trigger-start-'||request,'Work on this issue stopped. Start again with the current issue text.',run,NULL,1,updated,0
  FROM restartable_issues WHERE state='Superseded'
    AND NOT EXISTS(SELECT 1 FROM problems WHERE code='trigger-start-'||request)
  UNION ALL
  SELECT repo,code,detail,NULL,NULL,hits,NULL,1 FROM problems WHERE run IS NULL AND code NOT GLOB 'slack-request-*'
) q) m;

-- A reason that is written again is a new occurrence.
CREATE TRIGGER IF NOT EXISTS problem_again AFTER INSERT ON problems BEGIN
  DELETE FROM dismissed_problems WHERE repo=NEW.repo AND code=NEW.code;
END;
CREATE TRIGGER IF NOT EXISTS problem_repeated AFTER UPDATE ON problems BEGIN
  DELETE FROM dismissed_problems WHERE repo=NEW.repo AND code=NEW.code;
END;

-- Changes elsewhere that open or settle a problem.
CREATE TRIGGER IF NOT EXISTS problem_dismissed AFTER INSERT ON dismissed_problems BEGIN
  INSERT INTO events(run,topic) VALUES(NULL,'problems');
END;
CREATE TRIGGER IF NOT EXISTS problem_muted AFTER INSERT ON muted_steps BEGIN
  INSERT INTO events(run,topic) VALUES(NULL,'problems');
END;
CREATE TRIGGER IF NOT EXISTS problem_unmuted AFTER DELETE ON muted_steps BEGIN
  INSERT INTO events(run,topic) VALUES(NULL,'problems');
END;
CREATE TRIGGER IF NOT EXISTS problem_run_moved AFTER UPDATE OF state ON runs
WHEN NEW.state<>OLD.state AND ('Interrupted' IN (NEW.state,OLD.state) OR (NEW.number<0 AND NEW.state='Superseded')) BEGIN
  INSERT INTO events(run,topic) VALUES(NULL,'problems');
END;
CREATE TRIGGER IF NOT EXISTS problem_run_added AFTER INSERT ON runs
WHEN NEW.number<0 OR EXISTS(SELECT 1 FROM runs r WHERE r.repo=NEW.repo AND r.number=NEW.number AND r.id<>NEW.id
  AND (r.state='Interrupted' OR EXISTS(SELECT 1 FROM problems WHERE run=r.id))) BEGIN
  INSERT INTO events(run,topic) VALUES(NULL,'problems');
END;
CREATE TRIGGER IF NOT EXISTS problem_work_moved AFTER UPDATE OF state ON request_work WHEN NEW.state<>OLD.state BEGIN
  INSERT INTO events(run,topic) VALUES(NULL,'problems');
END;
CREATE TRIGGER IF NOT EXISTS problem_step_changed AFTER INSERT ON workflows
WHEN EXISTS(SELECT 1 FROM problems WHERE repo=NEW.repo AND code GLOB 'advice-*') BEGIN
  INSERT INTO events(run,topic) VALUES(NULL,'problems');
END;
CREATE TRIGGER IF NOT EXISTS problem_way_changed AFTER UPDATE OF choice ON project_ways
WHEN NEW.choice IS NOT OLD.choice AND EXISTS(SELECT 1 FROM problems WHERE repo=NEW.repo AND code GLOB 'advice-*') BEGIN
  INSERT INTO events(run,topic) VALUES(NULL,'problems');
END;
CREATE TRIGGER IF NOT EXISTS problem_automation AFTER UPDATE OF enabled ON policies WHEN NEW.enabled<>OLD.enabled BEGIN
  INSERT INTO events(run,topic) VALUES(NULL,'problems');
END;
