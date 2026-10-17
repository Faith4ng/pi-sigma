export type ParentPushKind = "result" | "failed" | "stalled" | "interrupted" | "cancelled";

/** Background observations must not undo a user's decision to stop a turn. */
export class ParentPushPolicy {
  private readonly stoppedParents = new Set<string>();
  private readonly interruptedChildren = new Set<string>();

  stopParent(sessionPath: string): void {
    this.stoppedParents.add(sessionPath);
  }

  startUserTurn(sessionPath: string): void {
    this.stoppedParents.delete(sessionPath);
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
