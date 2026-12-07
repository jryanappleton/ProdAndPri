import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaClient } from "@prisma/client";

// Run against a disposable local database and a local Next server pointed at it.
const databaseUrl = new URL(process.env.FOCUS_ENGINE_TEST_DATABASE_URL ?? "");
const origin = new URL(process.env.FOCUS_ENGINE_TEST_ORIGIN ?? "");
assert.equal(databaseUrl.hostname, "127.0.0.1");
assert.equal(origin.hostname, "127.0.0.1");
const db = new PrismaClient({ datasourceUrl: databaseUrl.href });

const workspaceId = "focus-workspace";
const foreignWorkspace = "focus-other-workspace";
const taskId = "focus-a";
const subtaskId = "focus-linked";
const readToken = "dummy-focus-test-read";
const writeToken = "dummy-focus-test-write";
const api = "/api/integrations/focus-engine/v1/tasks";
const item = `${api}/${taskId}`;
const appItem = `/api/tasks/${taskId}`;
const due = new Date("2026-11-17T14:00:00.000Z");
const deferred = new Date("2099-11-17T14:00:00.000Z");
const completion = new Date("2026-11-16T17:00:00.000Z");

async function request(path: string, options: {
  token?: string;
  method?: string;
  body?: object;
  key?: string;
  expected?: number;
} = {}) {
  const { token, method, body, key, expected = 200 } = options;
  const headers = new Headers();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (body) headers.set("Content-Type", "application/json");
  if (key) headers.set("Idempotency-Key", key);
  const response = await fetch(new URL(path, origin), {
    method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000)
  });
  if (path.startsWith(api)) assert.match(response.headers.get("cache-control") ?? "", /private, no-store/);
  const payload = method === "HEAD" ? null : await response.json();
  assert.equal(response.status, expected, `${method ?? "GET"} ${path}: ${JSON.stringify(payload?.error)}`);
  return payload;
}

const read = (path: string, expected?: number) => request(path, { token: readToken, expected });
const write = (body: object, expected?: number, key: string = randomUUID(), path = item) =>
  request(path, { token: writeToken, method: "PATCH", body, key, expected });
const record = () => db.task.findUniqueOrThrow({
  where: { id: taskId },
  include: { activities: { orderBy: { id: "asc" } }, subtasks: true, taskTags: true }
});

async function verify() {
  const existing = await db.workspace.findMany({ select: { id: true, name: true } });
  assert.ok(existing.length === 0 || (
    existing.length === 1 && existing[0].id === workspaceId && existing[0].name === "Disposable Focus Workspace"
  ), "Use an empty disposable test database.");
  assert.equal(await db.task.count({ where: { id: { not: "focus-legacy" } } }), 0);
  await db.workspace.upsert({
    where: { id: workspaceId }, update: {},
    create: { id: workspaceId, name: "Disposable Focus Workspace" }
  });
  await db.workspace.create({ data: { id: foreignWorkspace, name: "Other workspace" } });
  const area = await db.area.create({ data: { workspaceId, name: "Work", slug: "work" } });
  const list = await db.taskList.create({
    data: { workspaceId, areaId: area.id, name: "Staffing", slug: "staffing" }
  });
  const tag = await db.tag.create({ data: { workspaceId, name: "Fixture tag", slug: "fixture" } });
  const common = { workspaceId, title: "Staffing", normalizedTitle: "staffing", sourceType: "manual" } as const;
  await db.task.create({
    data: {
      ...common, id: taskId, status: "open", dueDate: due, priorityOverride: 2,
      areaId: area.id, listId: list.id, description: "Private description",
      nextAction: "Draft interview plan", nextActionSubtaskId: subtaskId,
      subtasks: { create: { id: subtaskId, title: "Draft interview plan" } },
      taskTags: { create: { tagId: tag.id } },
      comments: { create: { body: "Private comment", commentType: "note" } }
    }
  });
  await db.task.createMany({
    data: [
      { ...common, id: "focus-b", status: "open", deferUntil: deferred },
      { ...common, id: "focus-c", status: "waiting_on", waitingReason: "Waiting for approval", waitingSince: due },
      { ...common, id: "focus-at-end", status: "done", completedAt: new Date("2026-11-16T18:00:00.000Z") },
      { ...common, id: "focus-outside", workspaceId: foreignWorkspace, status: "open" }
    ]
  });
  await db.task.upsert({
    where: { id: "focus-legacy" }, update: {},
    create: { ...common, id: "focus-legacy", status: "done", completedAt: completion }
  });

  const tasksBefore = await db.task.findMany({ orderBy: { id: "asc" } });
  const recordBefore = await record();
  assert.deepEqual((await request(api, { expected: 401 })).error.code, "unauthorized");
  await request(item, { method: "HEAD", expected: 401 });
  await request(item, { method: "OPTIONS", expected: 401 });
  await request(item, { method: "DELETE", token: writeToken, expected: 405 });
  await request(api, { token: writeToken, expected: 403 });
  await request(item, { method: "PATCH", token: readToken, body: { status: "done", version: "0" }, expected: 403 });
  await read(`${api}/focus-outside`, 404);
  await write({ status: "done", version: "0" }, 404, undefined, `${api}/focus-outside`);
  await read(`${api}?workspaceId=${foreignWorkspace}`, 400);
  await read(`${api}?status=done`, 400);
  await read(`${api}?status=done&completedFrom=2026-11-16&completedBefore=2026-11-17`, 400);
  await read(`${api}?status=done&completedFrom=2026-11-16T17:00:00.0001Z&completedBefore=2026-11-17T00:00:00Z`, 400);
  const page1 = await read(`${api}?limit=1`);
  assert.deepEqual(page1.tasks.map((task: { id: string }) => task.id), [taskId]);
  const page2 = await read(`${api}?limit=1&after=${page1.nextCursor}`);
  assert.equal(page2.nextCursor, null);
  assert.equal(page2.tasks[0].status, "open");
  assert.equal(page2.tasks[0].deferUntil, deferred.toISOString());
  const waiting = await read(`${api}?status=waiting_on`);
  assert.deepEqual(waiting.tasks.map((task: { id: string }) => task.id), ["focus-c"]);
  assert.equal(waiting.tasks[0].status, "waiting_on");
  const done = await read(`${api}?status=done&completedFrom=2026-11-16T12:00:00-05:00&completedBefore=2026-11-16T18:00:00Z`);
  assert.deepEqual(done.tasks.map((task: { id: string }) => task.id), ["focus-legacy"]);
  assert.equal(done.tasks[0].completedAt, completion.toISOString());
  assert.equal(done.tasks[0].version, "0");
  const { task } = await read(item);
  assert.deepEqual(task, page1.tasks[0]);
  assert.deepEqual(Object.keys(task).sort(), [
    "area", "completedAt", "deferUntil", "dueDate", "id", "list", "nextAction", "priority",
    "status", "title", "updatedAt", "url", "version"
  ]);
  assert.equal(task.area, "Work");
  assert.equal(task.list, "Staffing");
  assert.equal(task.priority, 2);
  assert.equal(task.dueDate, due.toISOString());
  assert.equal(new URL(task.url).pathname, `/tasks/${taskId}`);
  assert.deepEqual(await db.task.findMany({ orderBy: { id: "asc" } }), tasksBefore);
  assert.deepEqual(await record(), recordBefore);
  assert.equal(await db.todayPlan.count(), 0);
  console.log("Verified private, side-effect-free reads, pagination, workspace scope, and date boundaries.");

  await write({ version: task.version, title: "" }, 400);
  await write({ version: task.version, status: "waiting_on" }, 400);
  await write({ version: task.version, title: "Staffing", dueDate: null }, 400);
  const completionBody = { version: task.version, status: "done" };
  const key = "completion-key";
  const concurrent = await Promise.all([write(completionBody, 200, key), write(completionBody, 200, key)]);
  assert.deepEqual(concurrent.map((response) => response.replayed).sort(), [false, true]);
  const completed = concurrent[0].task;
  assert.deepEqual(completed, concurrent[1].task);
  const completedRecord = await record();
  assert.equal(completed.status, "done");
  assert.equal(completed.completedAt, completedRecord.completedAt?.toISOString());
  assert.equal(completedRecord.lastWorkedAt?.toISOString(), completed.completedAt);
  assert.deepEqual(completedRecord.activities.map(({ eventType, payload, source }) => [eventType, payload, source]),
    [["status_changed", "done", "focus_engine"]]);
  assert.equal((await write({ ...completionBody, status: "open" }, 409, key)).error.code, "idempotency_key_reused");
  const stillCompleted = (await write({ version: completed.version, status: "done" })).task;
  assert.equal(stillCompleted.completedAt, completed.completedAt);
  assert.equal((await record()).activities.length, 1);
  const reopened = (await write({ version: stillCompleted.version, status: "open" })).task;
  assert.equal(reopened.status, "open");
  assert.equal(reopened.completedAt, null);
  assert.deepEqual((await write(completionBody, 200, key)).task, completed);
  assert.equal((await record()).activities.length, 2);

  const waitingDone = (await write({ version: waiting.tasks[0].version, status: "done" },
    200, undefined, `${api}/focus-c`)).task;
  assert.equal(waitingDone.status, "done");
  const waitingTask = await db.task.findUniqueOrThrow({ where: { id: "focus-c" } });
  assert.equal(waitingTask.waitingReason, null);
  assert.equal(waitingTask.waitingSince, null);

  const titled = (await write({ version: reopened.version, title: "  Staffing for winter  " })).task;
  assert.equal(titled.nextAction, reopened.nextAction);
  const edited = (await write({
    version: titled.version, title: "Staffing for spring", nextAction: "Schedule interviews"
  })).task;
  const editedRecord = await record();
  assert.equal(edited.title, "Staffing for spring");
  assert.equal(editedRecord.normalizedTitle, "staffing for spring");
  assert.equal(editedRecord.description, recordBefore.description);
  assert.deepEqual(editedRecord.taskTags, recordBefore.taskTags);
  assert.equal(editedRecord.areaId, area.id);
  assert.equal(editedRecord.listId, list.id);
  assert.equal(editedRecord.nextActionSubtaskId, subtaskId);
  assert.deepEqual(editedRecord.subtasks.map(({ id, title }) => [id, title]), [[subtaskId, edited.nextAction]]);
  console.log("Verified completing, reopening, retries, activity attribution, and linked task edits.");

  // Block the next-action SQL after the integration has read the revision. The UI edit
  // can still change the parent because its next action already matches the subtask.
  let racingWrite: Promise<unknown> | undefined;
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Subtask" WHERE id = ${subtaskId} FOR UPDATE`;
    racingWrite = write({ version: edited.version, nextAction: "Stale replacement" }, 409);
    for (let attempt = 0; ; attempt++) {
      const [blocked] = await db.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE 'UPDATE %"Subtask"%'
        ) AS waiting
      `;
      if (blocked.waiting) break;
      assert.ok(attempt < 80, "The integration did not reach the subtask write.");
      await delay(50);
    }
    const ui = await request(appItem, {
      method: "PATCH", body: {
        title: "Newer edit from ProdAndPri", description: "Newer description",
        nextAction: edited.nextAction, areaId: area.id, listId: list.id, tagIds: [tag.id]
      }
    });
    const uiTask = ui.state.tasks.find((row: { id: string }) => row.id === taskId);
    assert.equal(uiTask.title, "Newer edit from ProdAndPri");
    assert.ok(uiTask.activity.some(({ body }: { body: string }) => body === "Marked done via Focus Engine"));
  }, { timeout: 20000 });
  const conflict = await racingWrite as { error: { code: string } };
  assert.equal(conflict.error.code, "stale_version");
  assert.equal((await write({ version: edited.version, title: "Stale title" }, 409)).error.code, "stale_version");
  const afterRace = await record();
  assert.equal(afterRace.title, "Newer edit from ProdAndPri");
  assert.equal(afterRace.subtasks[0].title, edited.nextAction);
  assert.equal(afterRace.activities.length, editedRecord.activities.length + 1);
  assert.equal(afterRace.activities.filter((activity) => !activity.source).length, 1);

  const cleared = (await write({ version: String(afterRace.revision), nextAction: "" })).task;
  assert.equal(cleared.nextAction, "");
  assert.equal((await record()).nextActionSubtaskId, null);
  const uiStatus = await request(`${appItem}/status`, { method: "PATCH", body: { status: "waiting_on" } });
  assert.equal(uiStatus.state.tasks.find((row: { id: string }) => row.id === taskId).status, "waiting_on");
  assert.ok((await record()).waitingSince);
  const beforeNote = await record();
  const notesBefore = await db.taskComment.findMany({ where: { taskId }, orderBy: { id: "asc" } });
  for (const note of [" ", "x".repeat(10001), "\0", null, 42]) {
    await write({ version: String(beforeNote.revision), note }, 400);
  }
  await request(item, { method: "PATCH", body: { version: String(beforeNote.revision), note: "Denied" }, expected: 401 });
  await request(item, {
    token: readToken, method: "PATCH", key: randomUUID(),
    body: { version: String(beforeNote.revision), note: "Denied" }, expected: 403
  });
  await write({ version: "0", note: "Outside workspace" }, 404, undefined, `${api}/focus-outside`);
  await write({ version: "0", note: "Stale note" }, 409);
  const noteKey = randomUUID();
  const noteBody = { version: String(beforeNote.revision), note: "  Background update\nDetails to keep for later.  " };
  const noteResults = await Promise.all([write(noteBody, 200, noteKey), write(noteBody, 200, noteKey)]);
  assert.deepEqual(noteResults.map(({ replayed }) => replayed).sort(), [false, true]);
  assert.deepEqual(noteResults[0].note, noteResults[1].note);
  assert.equal(noteResults[0].note.body, noteBody.note.trim());
  const afterNote = await record();
  assert.equal(afterNote.nextAction, beforeNote.nextAction);
  assert.equal(afterNote.nextActionSubtaskId, beforeNote.nextActionSubtaskId);
  assert.deepEqual(afterNote.subtasks, beforeNote.subtasks);
  assert.equal(afterNote.description, beforeNote.description);
  assert.equal(afterNote.title, beforeNote.title);
  assert.equal(afterNote.status, beforeNote.status);
  assert.equal(afterNote.revision, beforeNote.revision + 1);
  assert.deepEqual(afterNote.taskTags, beforeNote.taskTags);
  assert.equal(afterNote.activities.length, beforeNote.activities.length + 1);
  assert.ok(afterNote.activities.some(({ eventType, source }) => eventType === "comment_added" && source === "focus_engine"));
  const notesAfter = await db.taskComment.findMany({ where: { taskId }, orderBy: { id: "asc" } });
  assert.equal(notesAfter.length, notesBefore.length + 1);
  assert.deepEqual(notesAfter.filter(({ id }) => id !== noteResults[0].note.id), notesBefore);
  assert.ok(notesAfter.some(({ id, body, createdAt }) => id === noteResults[0].note.id &&
    body === noteResults[0].note.body && createdAt.toISOString() === noteResults[0].note.createdAt));
  await write({ ...noteBody, note: "Different note" }, 409, noteKey);
  const combined = await write({
    version: String(afterNote.revision), title: "Task with context", nextAction: "Review the plan", note: "A second note"
  });
  assert.equal(combined.note.body, "A second note");
  assert.equal(combined.task.title, "Task with context");
  assert.equal(combined.task.nextAction, "Review the plan");
  assert.deepEqual((await write(noteBody, 200, noteKey)).note, noteResults[0].note);
  assert.equal(await db.taskComment.count({ where: { taskId } }), notesBefore.length + 2);
  const uiNotes = await request(`${appItem}/comments`, { method: "POST", body: { body: "Existing app note" } });
  const uiNoteTask = uiNotes.state.tasks.find((row: { id: string }) => row.id === taskId);
  assert.ok(uiNoteTask.comments.some(({ id }: { id: string }) => id === combined.note.id));
  assert.ok(uiNoteTask.activity.some(({ body }: { body: string }) => body === "Added a note via Focus Engine"));
  assert.equal(uiNoteTask.nextAction, "Review the plan");
  assert.equal((await read(item)).note, undefined);
  assert.equal((await read(item)).task.comments, undefined);
  console.log("Verified appended notes, concurrent retries, preserved details, conflicts, and existing app comments.");
  console.log("Verified an overlapping app edit survives, stale subtask changes roll back, and existing app routes work.");
}

verify().finally(() => db.$disconnect()).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
