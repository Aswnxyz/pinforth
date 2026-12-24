-- Preserve usage reservations when their issue or project is deleted.
DO $$
DECLARE
  column_name text;
  target_table text;
  constraint_name text;
BEGIN
  IF to_regclass('"AiSuggestion"') IS NULL THEN RETURN; END IF;
  FOREACH column_name IN ARRAY ARRAY['issueId', 'projectId'] LOOP
    target_table := CASE column_name WHEN 'issueId' THEN 'Issue' ELSE 'Project' END;
    constraint_name := 'AiSuggestion_' || column_name || '_fkey';
    IF EXISTS (SELECT 1 FROM pg_attribute
      WHERE attrelid = '"AiSuggestion"'::regclass AND attname = column_name AND attnotnull) THEN
      EXECUTE format('ALTER TABLE "AiSuggestion" ALTER COLUMN %I DROP NOT NULL', column_name);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = '"AiSuggestion"'::regclass AND conname = constraint_name AND confdeltype <> 'n') THEN
      EXECUTE format('ALTER TABLE "AiSuggestion" DROP CONSTRAINT %I', constraint_name);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid = '"AiSuggestion"'::regclass AND conname = constraint_name) THEN
      EXECUTE format('ALTER TABLE "AiSuggestion" ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I(id) ON DELETE SET NULL ON UPDATE CASCADE',
        constraint_name, column_name, target_table);
    END IF;
  END LOOP;
END $$;
