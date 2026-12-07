import { createHash, timingSafeEqual } from "node:crypto";
import { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { syncTaskNextActionLink, taskStatusActivity, taskStatusData } from "@/lib/server/task-mutations";

const taskSelect = {
  id: true,
  title: true,
  nextAction: true,
  status: true,
  dueDate: true,
  deferUntil: true,
  area: { select: { name: true } },
  list: { select: { name: true } },
  priorityOverride: true,
  completedAt: true,
  updatedAt: true,
  revision: true
} satisfies Prisma.TaskSelect;

type FocusTask = Prisma.TaskGetPayload<{ select: typeof taskSelect }>;

function taskResponse(task: FocusTask, origin: string) {
  return {
    id: task.id,
    title: task.title,
    nextAction: task.nextAction ?? "",
    status: task.status,
    dueDate: task.dueDate?.toISOString() ?? null,
    deferUntil: task.deferUntil?.toISOString() ?? null,
    area: task.area?.name ?? null,
    list: task.list?.name ?? null,
    priority: task.priorityOverride,
    updatedAt: task.updatedAt.toISOString(),
    completedAt: task.completedAt?.toISOString() ?? null,
    version: String(task.revision),
    url: new URL(`/tasks/${encodeURIComponent(task.id)}`, origin).href
  };
}

class FocusError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

type Scope = "read" | "write";

function sha256(value: string) {
  return createHash("sha256").update(value).digest();
}

function matchesToken(token: Buffer, verifier: string | undefined) {
  return Boolean(verifier && /^[a-f\d]{64}$/i.test(verifier) && timingSafeEqual(token, Buffer.from(verifier, "hex")));
}

function authorize(request: NextRequest, scope: Scope | null) {
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s,]+)$/i)?.[1];
  const digest = token ? sha256(token) : null;
  const read = process.env.FOCUS_ENGINE_READ_TOKEN_SHA256;
  const write = process.env.FOCUS_ENGINE_WRITE_TOKEN_SHA256;
  const canRead = digest && matchesToken(digest, read);
  const canWrite = digest && matchesToken(digest, write);
  if (!canRead && !canWrite) {
    throw new FocusError(401, "unauthorized", "A valid bearer credential is required.");
  }
  const workspaceId = process.env.FOCUS_ENGINE_WORKSPACE_ID?.trim();
  if (!workspaceId || (canRead && canWrite)) {
    throw new FocusError(503, "unavailable", "The integration is unavailable.");
  }
  if ((scope === "read" && !canRead) || (scope === "write" && !canWrite)) {
    throw new FocusError(403, "forbidden", "This credential does not grant the required permission.");
  }
  return workspaceId;
}

export async function focusResponse(
  request: NextRequest,
  scope: Scope | null,
  run: (workspaceId: string) => unknown,
  allow?: string
) {
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  try {
    return NextResponse.json(await run(authorize(request, scope)), { headers });
  } catch (error) {
    const failure = error instanceof FocusError
      ? error
      : new FocusError(500, "internal_error", "The request could not be completed.");
    if (failure.status === 401) headers.set("WWW-Authenticate", 'Bearer realm="focus-engine"');
    if (failure.status === 405 && allow) headers.set("Allow", allow);
    return NextResponse.json(
      { error: { code: failure.code, message: failure.message } },
      { status: failure.status, headers }
    );
  }
}

export function unsupportedMethod(allow: string) {
  return (request: NextRequest) => focusResponse(request, null, () => {
    throw new FocusError(405, "method_not_allowed", "This route does not support that method.");
  }, allow);
}

function invalid(message: string): never {
  throw new FocusError(400, "invalid_request", message);
}

function missingTask(): never {
  throw new FocusError(404, "task_not_found", "Task not found.");
}

function staleTask(): never {
  throw new FocusError(409, "stale_version", "The task changed. Fetch it again before proposing another edit.");
}

const taskIdSchema = z.string().min(1).max(200).refine((value) => !value.includes("\0"));
const instant = z.iso.datetime({ offset: true })
  .refine((value) => !/\.\d{4}/.test(value))
  .transform((value) => new Date(value));
const querySchema = z.strictObject({
  status: z.enum(["open", "waiting_on", "done"]).default("open"),
  completedFrom: instant.optional(),
  completedBefore: instant.optional(),
  limit: z.string().regex(/^(?:[1-9]\d?|100)$/).transform(Number).optional(),
  after: taskIdSchema.optional()
});

export async function listFocusTasks(request: NextRequest, workspaceId: string) {
  const params = request.nextUrl.searchParams;
  if (new Set(params.keys()).size !== params.size) {
    invalid("Query parameters may only be supplied once.");
  }
  const parsed = querySchema.safeParse(Object.fromEntries(params));
  if (!parsed.success) {
    invalid("Use a supported status, ISO timestamp with a time zone (up to milliseconds), cursor, and limit from 1 to 100.");
  }
  const { status, completedFrom, completedBefore, limit = 50, after } = parsed.data;
  if (status === "done") {
    if (!completedFrom || !completedBefore || !(completedFrom < completedBefore)) {
      invalid("Done tasks require completedFrom and a later completedBefore.");
    }
  } else if (completedFrom || completedBefore) {
    invalid("Completion bounds are only supported for done tasks.");
  }

  const rows = await prisma.task.findMany({
    where: {
      workspaceId,
      status,
      id: after === undefined ? undefined : { gt: after },
      completedAt: status === "done" ? { gte: completedFrom, lt: completedBefore } : undefined
    },
    orderBy: { id: "asc" },
    take: limit + 1,
    select: taskSelect
  });
  const page = rows.slice(0, limit);
  return {
    tasks: page.map((task) => taskResponse(task, request.nextUrl.origin)),
    nextCursor: rows.length > limit ? page[limit - 1].id : null
  };
}

function checkTaskRequest(request: NextRequest, taskId: string) {
  if (!taskIdSchema.safeParse(taskId).success || request.nextUrl.searchParams.size) {
    invalid("Use a valid task ID and omit query parameters.");
  }
}

export async function getFocusTask(request: NextRequest, workspaceId: string, taskId: string) {
  checkTaskRequest(request, taskId);
  const task = await prisma.task.findUnique({ where: { id: taskId, workspaceId }, select: taskSelect });
  if (!task) missingTask();
  return { task: taskResponse(task, request.nextUrl.origin) };
}

const editText = (min: number) => z.string().trim().min(min).max(1000)
  .refine((value) => !value.includes("\0"));

const editSchema = z.strictObject({
  version: z.string().regex(/^(?:0|[1-9]\d{0,9})$/),
  status: z.enum(["done", "open"]).optional(),
  title: editText(1).optional(),
  nextAction: editText(0).optional(),
  note: z.string().trim().min(1).max(10000).refine((value) => !value.includes("\0")).optional()
}).refine(({ status, title, nextAction, note }) =>
  status !== undefined || title !== undefined || nextAction !== undefined || note !== undefined
);

export async function updateFocusTask(request: NextRequest, workspaceId: string, taskId: string) {
  checkTaskRequest(request, taskId);
  const key = request.headers.get("idempotency-key");
  if (!key || !/^[a-zA-Z0-9_-]{1,128}$/.test(key)) {
    invalid("Supply an Idempotency-Key of 1 to 128 letters, digits, hyphens, or underscores.");
  }
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    invalid("Use Content-Type: application/json.");
  }
  const parsed = editSchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) {
    invalid("Supply a version and at least one of status (done or open), title, nextAction, or note. Notes must contain 1 to 10,000 characters. Other fields are unsupported.");
  }
  const { version, status, title, nextAction, note } = parsed.data;
  // Preserve hashes for accepted requests from clients predating note support.
  const operation = [version, status, title, nextAction];
  if (note !== undefined) operation.push(note);
  const requestHash = sha256(JSON.stringify(operation)).toString("hex");

  return prisma.$transaction(async (tx) => {
    // Serialize retries for this task without locking the task before its linked subtask.
    const lockName = `focus-engine:${workspaceId}:${taskId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockName}, 0))`;
    const task = await tx.task.findUnique({
      where: { id: taskId, workspaceId },
      select: {
        ...taskSelect,
        nextActionSubtaskId: true,
        subtasks: { orderBy: { position: "asc" }, select: { id: true, title: true, isDone: true, position: true } }
      }
    });
    if (!task) missingTask();

    const receipt = await tx.focusEngineWrite.findUnique({ where: { taskId_key: { taskId, key } } });
    if (receipt) {
      if (receipt.requestHash !== requestHash) {
        throw new FocusError(409, "idempotency_key_reused", "That key already belongs to a different edit.");
      }
      const { addedNote, ...savedTask } = receipt.response as Prisma.JsonObject;
      return { task: savedTask, ...(addedNote ? { note: addedNote } : {}), replayed: true };
    }
    if (String(task.revision) !== version) staleTask();

    const editingDetails = title !== undefined || nextAction !== undefined;
    const changingStatus = status !== undefined && status !== task.status;
    const now = new Date();
    const nextActionData = nextAction === undefined ? {} : await syncTaskNextActionLink(tx, task, nextAction);
    const updated = await tx.task.updateMany({
      where: { id: taskId, workspaceId, revision: task.revision },
      data: {
        ...nextActionData,
        title,
        normalizedTitle: title?.toLowerCase(),
        ...(changingStatus ? taskStatusData(status, now) : {}),
        updatedAt: editingDetails || changingStatus || note !== undefined ? now : task.updatedAt
      }
    });
    if (updated.count !== 1) staleTask();
    const saved = await tx.task.findUniqueOrThrow({ where: { id: taskId, workspaceId }, select: taskSelect });
    if (saved.revision !== task.revision + 1) {
      throw new FocusError(503, "unavailable", "The integration is unavailable.");
    }
    const activities: Prisma.TaskActivityCreateManyInput[] = [];
    const addedNote = note === undefined ? undefined : await tx.taskComment.create({
      data: { taskId, body: note, commentType: "note" },
      select: { id: true, body: true, createdAt: true }
    });
    const savedNote = addedNote ? { ...addedNote, createdAt: addedNote.createdAt.toISOString() } : undefined;
    if (addedNote) activities.push({ taskId, eventType: "comment_added", source: "focus_engine" });
    if (editingDetails) activities.push({ taskId, eventType: "task_updated", source: "focus_engine" });
    if (changingStatus) activities.push({ taskId, ...taskStatusActivity(status), source: "focus_engine" });
    if (activities.length) await tx.taskActivity.createMany({ data: activities });
    const response = taskResponse(saved, request.nextUrl.origin);
    await tx.focusEngineWrite.create({
      data: { taskId, key, requestHash, response: { ...response, ...(savedNote ? { addedNote: savedNote } : {}) } }
    });
    return { task: response, ...(savedNote ? { note: savedNote } : {}), replayed: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}
