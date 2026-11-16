BEGIN;

ALTER TABLE "Task" ADD COLUMN IF NOT EXISTS "revision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "TaskActivity" ADD COLUMN IF NOT EXISTS "source" TEXT;

CREATE INDEX IF NOT EXISTS "Task_workspaceId_status_id_idx" ON "Task" ("workspaceId", "status", "id");

CREATE TABLE IF NOT EXISTS "FocusEngineWrite" (
  "taskId" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "response" JSONB NOT NULL,
  CONSTRAINT "FocusEngineWrite_pkey" PRIMARY KEY ("taskId", "key"),
  CONSTRAINT "FocusEngineWrite_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE OR REPLACE FUNCTION bump_task_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."revision" := OLD."revision" + 1;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS task_revision_on_update ON "Task";
CREATE TRIGGER task_revision_on_update BEFORE UPDATE ON "Task"
FOR EACH ROW EXECUTE FUNCTION bump_task_revision();

COMMIT;
