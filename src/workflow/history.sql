-- Walk backwards using indexed lookups. A branch root sees the fork but
-- never a sibling. A join sees every completed tip and the common prefix.
-- UNION counts shared runs just once, including across nested retries.
WITH RECURSIVE history(id) AS (
    SELECT ?1
    UNION SELECT b.parent FROM history h JOIN bindings b ON b.run=h.id WHERE b.parent<b.run
    UNION SELECT p.fork FROM history h JOIN parallel_branches p ON p.root=h.id
    UNION SELECT p.tip FROM history h JOIN bindings b ON b.run=h.id
        JOIN parallel_branches p ON p.fork=b.parent WHERE p.tip<b.run
), chain(id) AS (SELECT id FROM history WHERE id<?1)
