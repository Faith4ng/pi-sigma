export type ParentPushKind = "result" | "failed" | "stalled" | "interrupted" | "cancelled";
export const PARENT_STOP_CUSTOM_TYPE = "pi-sigma-parent-stop";

/** In-memory Pi entries, never a synchronous read of the transcript on disk. */
export function parentStoppedFromSession(source: { getSessionId(): string; getEntries(): readonly unknown[] }): boolean {
  try {
    const owner = source.getSessionId();
    if (!owner) return true; // Cannot attribute state: do not wake unattended work.
    const entries = source.getEntries();
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index] as any;
      if (entry?.type === "custom" && entry.customType === PARENT_STOP_CUSTOM_TYPE) {
        const data = entry.data;
        if (typeof data?.ownerSessionId === "string" && data.ownerSessionId !== owner) continue;
        if (data?.version !== 1 || data.ownerSessionId !== owner || typeof data.stopped !== "boolean") return true;
        return data.stopped;
      }
      if (entry?.type !== "message") continue;
      if (entry.message?.role === "user") return false;
      if (entry.message?.role === "assistant" && entry.message.stopReason === "aborted") return true;
      // A background/custom result is not a new user turn and cannot rearm.
    }
    return false;
  } catch { return true; }
}

/** Background observations must not undo a user's decision to stop a turn. */
export class ParentPushPolicy {
  private readonly stoppedParents = new Set<string>();
  private readonly interruptedChildren = new Set<string>();

  stopParent(sessionPath: string): boolean {
    const changed = !this.stoppedParents.has(sessionPath);
    this.stoppedParents.add(sessionPath);
    return changed;
  }

  startUserTurn(sessionPath: string): boolean {
    return this.stoppedParents.delete(sessionPath);
  }

  interruptChild(taskId: string): void {
    this.interruptedChildren.add(taskId);
  }

  continueChild(taskId: string): void {
    this.interruptedChildren.delete(taskId);
  }

  deliveryOptions(sessionPath: string, taskId: string, kind: ParentPushKind): { triggerTurn: boolean; deliverAs: "steer" } {
    // With triggerTurn:false Pi appends the notice without starting a turn.
    // nextTurn would hide it in an unpersisted queue until another prompt.
    return { triggerTurn: this.canTriggerTurn(sessionPath, taskId, kind), deliverAs: "steer" };
  }

  canTriggerTurn(sessionPath: string, taskId: string, kind: ParentPushKind): boolean {
    if (this.stoppedParents.has(sessionPath)) return false;
    if (kind === "interrupted" || kind === "cancelled") return false;
    return (kind !== "stalled" && kind !== "failed") || !this.interruptedChildren.has(taskId);
  }
}
