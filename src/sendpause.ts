// Workspace send pause (2026-11-24, Pedro): a hard stop on AI SDR replies for
// whole Instantly workspaces while the lanes are being fixed. SEND_PAUSED_WORKSPACES
// is a comma list of workspace names (e.g. "westpeak,pelicaniq"). For a paused
// workspace, send-reply refuses every draft (guard_action workspace_paused, sent 0)
// and the reply-SLA hop records the deadline but does not ping the lane.
// Deal creation is untouched: the SDR Webhook listener owns it. Unset or empty
// means nothing is paused.
import type { Env } from "./types";

export function pausedWorkspaces(env: Env): Set<string> {
  const raw = env.SEND_PAUSED_WORKSPACES ?? "";
  return new Set(raw.split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0));
}

export function isWorkspacePaused(env: Env, ws: string): boolean {
  return pausedWorkspaces(env).has(ws.toLowerCase());
}

export const PAUSED_REFUSAL = {
  action: "workspace_paused",
  reason: "workspace_paused",
  instruction:
    "AI replies for this workspace are paused by Pedro until further notice. Do not retry and do not send this any other way. Leave the thread for a human.",
} as const;
