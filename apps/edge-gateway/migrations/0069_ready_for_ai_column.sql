-- Only issues in Ready for AI are built by a backlog run. A board's Ready column is renamed to Ready for AI when the
-- board has no column of that name yet; of two Ready columns, only the first. Running it again changes nothing.
UPDATE project_columns SET name = 'Ready for AI'
WHERE id IN (
  SELECT candidate.id FROM project_columns AS candidate
  WHERE lower(trim(candidate.name)) = 'ready'
    AND NOT EXISTS (
      SELECT 1 FROM project_columns AS marked
      WHERE marked.project_id = candidate.project_id AND lower(trim(marked.name)) = 'ready for ai'
    )
    AND NOT EXISTS (
      SELECT 1 FROM project_columns AS earlier
      WHERE earlier.project_id = candidate.project_id AND lower(trim(earlier.name)) = 'ready'
        AND (earlier.position < candidate.position OR (earlier.position = candidate.position AND earlier.id < candidate.id))
    )
);
