// Mailbox Health lane attribution (2026-11-02, Pedro).
//
// inlume and bryt are NOT Instantly workspaces: their mailboxes live in the
// westpeak workspace, and the inlu / bry agents send with workspace=westpeak.
// So inside westpeak the lane comes from the mailbox's domain:
//   domain contains "inlume" -> inlu; contains "bryt" -> bry; else westi.
// salescanyon_ws2 is not an MH workspace (2026-11-02): "unmapped" like any
// other unknown name. Every other workspace keeps its fixed lane. Pure; no imports, so any MH
// module (and replysla.ts, which writes spam events) can use it.

/** Lane of a mailbox / domain / event in workspace `ws`. `domain` may be a
 *  bare domain or a full address (the part after the last "@" is used). */
export function mhLaneFor(ws: string, domain?: string | null): string {
  switch (ws) {
    case "westpeak": {
      const raw = (domain ?? "").toLowerCase();
      const d = raw.slice(raw.lastIndexOf("@") + 1);
      if (d.includes("inlume")) return "inlu";
      if (d.includes("bryt")) return "bry";
      return "westi";
    }
    case "salescanyon":
      return "saleout";
    case "pelicaniq":
      return "plqi";
    default:
      return "unmapped";
  }
}
