-- Refuse a lossy rollback: restore references before reverting this migration.
DO $$
DECLARE
  column_name text;
  target_table text;
  constraint_name text;
BEGIN
  IF to_regclass('"AiSuggestion"') IS NULL THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM "AiSuggestion" WHERE "issueId" IS NULL OR "projectId" IS NULL) THEN
    RAISE EXCEPTION 'Cannot revert AI quota retention while orphaned suggestions exist; restore references first';
  END IF;
  FOREACH column_name IN ARRAY ARRAY['issueId', 'projectId'] LOOP
    target_table := CASE column_name WHEN 'issueId' THEN 'Issue' ELSE 'Project' END;
    constraint_name := 'AiSuggestion_' || column_name || '_fkey';
    IF EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = '"AiSuggestion"'::regclass AND conname = constraint_name AND confdeltype <> 'c') THEN
      EXECUTE format('ALTER TABLE "AiSuggestion" DROP CONSTRAINT %I', constraint_name);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = '"AiSuggestion"'::regclass AND conname = constraint_name) THEN
      EXECUTE format('ALTER TABLE "AiSuggestion" ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I(id) ON DELETE CASCADE ON UPDATE CASCADE',
        constraint_name, column_name, target_table);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_attribute
      WHERE attrelid = '"AiSuggestion"'::regclass AND attname = column_name AND NOT attnotnull) THEN
      EXECUTE format('ALTER TABLE "AiSuggestion" ALTER COLUMN %I SET NOT NULL', column_name);
    END IF;
  END LOOP;
END $$;
