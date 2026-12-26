export const activeStatuses = ["preparing", "submitting", "running", "attention", "unknown"];
export const terminalStatuses = ["succeeded", "failed", "cancelled"];
export const waitingStatuses = ["queued", "preparing"];

export function matchesOrigin(origin, clientId, instanceId, scope) {
  return (
    origin != null &&
    origin.clientId === clientId &&
    origin.instanceId === instanceId &&
    (scope == null || origin.scope === scope)
  );
}
