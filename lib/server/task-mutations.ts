import { Prisma, TaskStatus } from "@prisma/client";

export async function syncTaskNextActionLink(
  tx: Prisma.TransactionClient,
  task: {
    id: string;
    nextAction: string | null;
    nextActionSubtaskId: string | null;
    subtasks: Array<{ id: string; title: string; isDone: boolean; position: number }>;
  },
  nextActionInput: string
) {
  const trimmedNextAction = nextActionInput.trim();
  const linkedSubtask =
    task.nextActionSubtaskId
      ? task.subtasks.find((subtask) => subtask.id === task.nextActionSubtaskId) ?? null
      : null;
  const activeLinkedSubtask =
    linkedSubtask && !linkedSubtask.isDone ? linkedSubtask : null;

  if (!trimmedNextAction) {
    return {
      nextAction: "",
      nextActionSubtaskId: null
    };
  }

  const reusableSubtask =
    activeLinkedSubtask ??
    task.subtasks.find((subtask) => !subtask.isDone && subtask.title === trimmedNextAction) ??
    null;

  if (reusableSubtask) {
    if (reusableSubtask.title !== trimmedNextAction) {
      await tx.subtask.update({
        where: {
          id: reusableSubtask.id
        },
        data: {
          title: trimmedNextAction
        }
      });
    }

    return {
      nextAction: trimmedNextAction,
      nextActionSubtaskId: reusableSubtask.id
    };
  }

  const createdSubtask = await tx.subtask.create({
    data: {
      taskId: task.id,
      title: trimmedNextAction,
      position: task.subtasks.length
    }
  });

  return {
    nextAction: trimmedNextAction,
    nextActionSubtaskId: createdSubtask.id
  };
}

export function taskStatusData(status: TaskStatus, now: Date): Prisma.TaskUpdateManyMutationInput {
  const data: Prisma.TaskUpdateManyMutationInput = {
    status,
    updatedAt: now,
    lastWorkedAt: now
  };

  if (status === TaskStatus.done) {
    data.completedAt = now;
    data.waitingReason = null;
    data.waitingSince = null;
  } else if (status === TaskStatus.waiting_on) {
    data.completedAt = null;
    data.waitingReason = null;
    data.waitingSince = now;
  } else {
    data.completedAt = null;
    data.waitingReason = null;
    data.waitingSince = null;
  }

  return data;
}

export function taskStatusActivity(status: TaskStatus) {
  return { eventType: "status_changed", payload: status.replaceAll("_", " ") };
}
