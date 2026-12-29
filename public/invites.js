/* Outbound Deck SPA — the admin invites screen (mockup F).
 *
 * Loaded after app.js and shares its globals. Admin-only: the router sends a
 * member to viewForbidden() before this file is ever reached, and §4.8
 * refuses every route below to them independently.
 *
 * ── THE ONE THING THIS SCREEN MUST NOT GET WRONG ────────────────────────────
 *
 * An invite is a URL; the email is only the convenient way to deliver it. The
 * POST answers 200 either way and carries `email_sent: true | false` plus the
 * link itself. When it is false the admin has to see the link, because handing
 * it over is now their job — a screen that just said "sent" during a Mailgun
 * outage would strand the recipient quietly, and one that said "failed" would
 * be wrong: the invite works.
 *
 * `inviteLink()` below is the only place that renders it, and it renders the
 * real URL from the response rather than reconstructing anything.
 */

"use strict";

/** Mockup F's role cards. The descriptions are the mockup's own wording. */
const ROLE_CARDS = [
  ["member", "Member", "Sees this client’s Status page only"],
  ["admin", "Admin", "All clients, and can invite"],
];

const INVITE_ICONS = {
  send: `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>`,
  tick: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17"><path d="M20 6 9 17l-5-5"/></svg>`,
  warn: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="17" height="17"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5M12 16.2h.01"/></svg>`,
  mail: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" width="100%" height="100%"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>`,
};

/** The panel's filter, and what each value asks GET /api/invites for.
 *
 *  The screen opens on `all`, not on the API's `pending` default. Mockup F
 *  draws norah@westpeak.example with a green "Accepted" pill sitting among the
 *  pending rows, and it is right to: the first question after inviting
 *  somebody is "did they accept yet", and a screen that can only show
 *  outstanding invitations answers it by omission -- the accepted person just
 *  is not there, which looks identical to never having invited them.
 *
 *  The API still defaults to `pending` so nothing that does not ask changes. */
const INVITE_FILTERS = [
  ["all", "All"],
  ["pending", "Outstanding"],
  ["consumed", "Accepted"],
  ["revoked", "Revoked"],
];

const invitesState = {
  rows: null,
  filter: "all",
  notice: null,
  busy: false,
};

function viewInvites() {
  if (state.mounted !== "invites") {
    state.mounted = "invites";
    invitesState.notice = null;
    renderShell(
      "invites",
      `<div class="page-head">
        <div>
          <h1 class="page-title">Invites</h1>
          <div class="page-sub">Access is invite-only. A link binds one person to one client.</div>
        </div>
        ${scopeChip(state.me)}
      </div>
      <div class="inv-grid">
        <div>${inviteForm()}</div>
        <div class="inv-right">
          <div id="inv-notice"></div>
          <section class="panel">
            <div class="panel-head">
              <span class="panel-label">Invitations</span>
              <div class="seg" id="inv-filter" role="group" aria-label="Filter invitations">
                ${INVITE_FILTERS.map(
                  ([value, label]) => `<button type="button" class="seg-btn" data-filter="${esc(value)}"
                    aria-pressed="${value === invitesState.filter}">${esc(label)}</button>`,
                ).join("")}
              </div>
              <span class="panel-note" id="inv-count"></span>
            </div>
            <div id="inv-table"></div>
          </section>
        </div>
      </div>`,
    );
    wireInviteForm();
  }
  loadInvites();
}

function inviteForm() {
  return `<section class="panel">
    <div class="panel-head"><span class="panel-label">Send an invite</span></div>
    <form class="panel-body inv-form" id="inv-form" novalidate>
      <div class="fld">
        <label for="inv-email">Email address</label>
        <input id="inv-email" type="email" autocomplete="off" spellcheck="false"
               placeholder="dana@example.com" />
        <p class="fld-help">We email the invitation link here. If the mail service is
          down, the link appears on this page for you to send yourself.</p>
      </div>

      <div class="fld" id="inv-client-field">
        <label for="inv-client">Client</label>
        <div id="inv-client-slot">${clientField()}</div>
        <p class="fld-help">An invite binds this person to exactly one client.</p>
      </div>

      <div class="fld">
        <span class="fld-label">Role</span>
        <div class="role-cards">
          ${ROLE_CARDS.map(
            ([value, title, desc], i) => `<label class="role-card">
              <input type="radio" name="role" value="${esc(value)}"${i === 0 ? " checked" : ""} />
              <span class="role-body"><span class="role-title">${esc(title)}</span>
              <span class="role-desc">${esc(desc)}</span></span></label>`,
          ).join("")}
        </div>
        <p class="fld-help">Admins see every client and can invite others.</p>
      </div>

      <div id="inv-error" class="inv-error" hidden></div>

      <button class="btn-primary" id="inv-send" type="submit">
        ${INVITE_ICONS.send}<span>Send invitation</span></button>
      <p class="fld-foot">The link is single-use and expires in 7 days.</p>
    </form>
  </section>`;
}

/** THE CLIENT PICKER — mockup F's `<select>`, reading `Westpeak (583)`.
 *
 *  This was the hardest thing on the screen to build honestly, because §4
 *  defined no endpoint that enumerated clients. Task 9 hit the same wall on
 *  the header scope chip and task 10 shipped a workaround: the options were
 *  whichever clients happened to be NAMED ON EXISTING INVITES, learned from
 *  GET /api/invites as it arrived, upgraded in place from a bare number input,
 *  plus an "Another client…" escape hatch so the first invite to a new client
 *  was still possible. Three moving parts to approximate one list.
 *
 *  GET /api/clients replaces all of it. state.clients is loaded before the
 *  first screen is drawn, so the field is built right the first time — no
 *  upgrade-in-place, no half-typed value to preserve, no escape hatch, because
 *  every client_id the API would accept is now in the list (§4.8 refuses any
 *  other with `unknown_client`). */
function clientField() {
  if (state.clients.length === 0) {
    // 0001 seeds (583, 'Westpeak'), so this is a broken install, not a new
    // one. Say so instead of offering a picker with nothing in it: the API
    // would refuse every member invite with `unknown_client` anyway.
    return `<div class="select select-block">
        <select id="inv-client" disabled>
          <option>No clients configured</option>
        </select>
        ${ICONS.chevron}
      </div>`;
  }

  return `<div class="select select-block">
      <select id="inv-client">
        ${state.clients
          .map((c) => `<option value="${esc(String(c.id))}">${esc(`${c.name} (${c.id})`)}</option>`)
          .join("")}
      </select>
      ${ICONS.chevron}
    </div>`;
}

/** NaN when nothing usable is selected — the disabled-field case above. The
 *  API turns that into its own message rather than this screen guessing. */
function chosenClientId() {
  const sel = $("#inv-client");
  return sel && sel.value !== "" ? Number(sel.value) : Number.NaN;
}

function chosenRole() {
  const checked = document.querySelector('input[name="role"]:checked');
  return checked ? checked.value : "member";
}

function wireInviteForm() {
  $("#inv-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    sendInvite();
  });

  // An admin is scoped to no client at all (§4.8 drops a client_id on an
  // admin invite), so asking for one would be asking a question whose answer
  // is thrown away.
  $("#inv-form").addEventListener("change", (ev) => {
    if (ev.target.name === "role") {
      $("#inv-client-field").hidden = ev.target.value === "admin";
    }
  });

  $("#inv-filter").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-filter]");
    if (!btn || btn.dataset.filter === invitesState.filter) return;
    invitesState.filter = btn.dataset.filter;
    for (const b of $("#inv-filter").querySelectorAll("button[data-filter]")) {
      b.setAttribute("aria-pressed", String(b.dataset.filter === invitesState.filter));
    }
    // Cleared, not left standing: "the invitation to dana was revoked" above
    // a list that no longer contains dana reads as a second, failed action.
    setNotice(null);
    loadInvites();
  });

  // Delegated: the table is replaced on every load.
  $("#inv-table").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-act]");
    if (!btn || btn.disabled) return;
    if (btn.dataset.act === "revoke") revokeInvite(btn.dataset.id, btn.dataset.email);
    else if (btn.dataset.act === "resend") resendInvite(btn.dataset.id);
  });

  // The link block lives inside the notice, which is repainted on every
  // action, so its copy buttons are delegated to the notice slot the same way
  // the table's buttons are delegated to the table.
  $("#inv-notice").addEventListener("click", (ev) => {
    const btn = ev.target.closest("button[data-copy]");
    if (!btn) return;
    copyInviteLink(btn);
  });
}

function showError(html) {
  const box = $("#inv-error");
  box.hidden = html === null;
  box.innerHTML = html === null ? "" : html;
}

function setNotice(kind, html) {
  invitesState.notice = kind === null ? null : { kind, html };
  paintNotice();
}

function paintNotice() {
  const slot = $("#inv-notice");
  if (!slot) return;
  const n = invitesState.notice;
  slot.innerHTML = !n
    ? ""
    : `<div class="notice notice-${esc(n.kind)}" role="status">
         <span class="notice-ico">${n.kind === "ok" ? INVITE_ICONS.tick : INVITE_ICONS.warn}</span>
         <div>${n.html}</div>
       </div>`;
}

/** The send button and every row action move together. Two invite requests
 *  in flight at once against the same address is exactly the concurrent
 *  reissue src/invites.ts had to make `id <` safe for — no reason to let this
 *  screen generate it. */
function setBusy(busy) {
  invitesState.busy = busy;
  const btn = $("#inv-send");
  if (btn) btn.disabled = busy;
  const table = $("#inv-table");
  if (table) {
    table.querySelectorAll("button[data-act]").forEach((b) => {
      b.disabled = busy;
    });
  }
}

// ── The link, and what the admin reads afterwards ────────────────────────────

/** The URL the admin has to hand over, and the button that copies it.
 *
 *  Rendered from `invite.link` EXACTLY as the server sent it: the token is
 *  minted server-side and only its hash is stored, so a client that rebuilt
 *  the URL from parts would be inventing a token that never existed. No link
 *  on the wire (an older worker) means no block -- an empty field with a Copy
 *  button is worse than saying nothing. */
function inviteLink(link) {
  if (!link) return "";
  return `<div class="notice-linkrow">
      <input class="notice-link" type="text" readonly value="${esc(link)}"
             aria-label="Invitation link" spellcheck="false" />
      <button class="btn-ghost" type="button" data-copy>Copy link</button>
    </div>`;
}

/** Copy is best-effort: the clipboard API needs a secure context, and this
 *  must not throw in the one situation where the admin needs the link most.
 *  Falling back to selecting the text leaves them one keystroke from it. */
async function copyInviteLink(btn) {
  const field = btn.closest(".notice-linkrow")?.querySelector(".notice-link");
  if (!field) return;
  try {
    await navigator.clipboard.writeText(field.value);
  } catch {
    field.select();
  }
  const label = btn.textContent;
  btn.textContent = "Copied";
  setTimeout(() => { if (btn.isConnected) btn.textContent = label; }, 1400);
}

/** The notice after a POST that succeeded, which now has TWO shapes because
 *  the invite can outlive a broken mail service:
 *
 *    email_sent: true   the recipient has mail. The link is offered as a
 *                       spare, because handing it over in Slack is often
 *                       faster than waiting for them to check an inbox.
 *    email_sent: false  the mail did NOT go, and the invite still works. This
 *                       is the whole point of the change: it must read as a
 *                       job the admin finishes (copy, send) rather than a
 *                       failure, and it must not read as "sent" either or the
 *                       recipient waits for mail that is not coming.
 *
 *  `body.email_sent === undefined` is treated as sent: an older worker never
 *  said otherwise. */
function sentNotice(body) {
  const inv = body.invite || {};
  const when = inv.expires_at ? formatDate(inv.expires_at) : "";
  const expiry = when ? ` — expires ${esc(when)}` : "";
  const who = `<strong>${esc(inv.email)}</strong>`;
  const replaced = body.reissued
    ? " An earlier invitation to the same address was revoked, so that link no longer works."
    : "";
  const why = body.email_detail
    ? `<span class="notice-detail">Mail service: ${esc(body.email_detail)}</span>`
    : "";

  if (body.email_sent !== false) {
    return {
      kind: "ok",
      html: `Invitation sent to ${who}${expiry}.${replaced}${inviteLink(inv.link)}`,
    };
  }
  return {
    kind: "warn",
    html: `Invitation created for ${who}${expiry}, but <strong>the email was not sent</strong>.
      The invitation is live — copy the link below and send it to them yourself.
      ${replaced}${why}${inviteLink(inv.link)}`,
  };
}

// ── Sending ─────────────────────────────────────────────────────────────────

/** The POST that BOTH the form and Resend go through.
 *
 *  There is no resend endpoint, by design — src/index.ts is explicit about
 *  it. Reissuing IS `POST /api/invites` for the same address: it issues a
 *  fresh link and revokes the previous one only once the new one is confirmed
 *  sent (AUTH GAP-1). A dedicated resend route would be a second code path
 *  through the same lockout this whole feature exists to prevent. */
async function postInvite(payload) {
  const res = await api("/api/invites", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
  });
  return { res, body: await res.json() };
}

async function sendInvite() {
  if (invitesState.busy) return;
  const email = $("#inv-email").value.trim();
  const role = chosenRole();

  const payload = { email, role };
  // Never sent for an admin: §4.8 drops it, and sending one anyway would make
  // the request claim a scope the invite will not have.
  if (role === "member") payload.client_id = chosenClientId();

  showError(null);
  setBusy(true);
  let res;
  let body;
  try {
    ({ res, body } = await postInvite(payload));
  } catch (err) {
    setBusy(false);
    if (err.message === "unauthenticated") return;
    setNotice("bad", "Outbound Deck could not be reached. Nothing was sent.");
    return;
  }
  setBusy(false);

  if (!res.ok) {
    // A 400 is something to correct in the form, so it is shown AT the form.
    // A 409 or 502 is a decision, so it goes to the banner where it will be
    // read.
    if (res.status === 400) {
      showError(esc(fieldError(body && body.error)));
    } else {
      const f = sendFailure(res.status, body || {}, email);
      setNotice(f.kind, f.html);
    }
    // A failed send can still have changed the table — a first-time invite is
    // deleted on failure, and the row it replaced may or may not survive. Ask
    // rather than assume.
    loadInvites();
    return;
  }

  $("#inv-email").value = "";
  const n = sentNotice(body);
  setNotice(n.kind, n.html);
  loadInvites();
}

/** Mockup F's Resend, on an expired row. It is the same POST with the row's
 *  own address, role and client — reissuing, not a distinct operation. */
async function resendInvite(id) {
  if (invitesState.busy) return;
  const row = (invitesState.rows || []).find((r) => String(r.id) === String(id));
  if (!row) return;

  const payload = { email: row.email, role: row.role };
  if (row.role === "member") payload.client_id = row.client_id;

  showError(null);
  setBusy(true);
  let res;
  let body;
  try {
    ({ res, body } = await postInvite(payload));
  } catch (err) {
    setBusy(false);
    if (err.message === "unauthenticated") return;
    setNotice("bad", "Outbound Deck could not be reached. Nothing was sent.");
    return;
  }
  setBusy(false);

  if (!res.ok) {
    const f = sendFailure(res.status, body || {}, row.email);
    setNotice(f.kind, f.html);
    loadInvites();
    return;
  }

  const n = sentNotice(body);
  setNotice(n.kind, n.html);
  loadInvites();
}

/** THE held FLAG, AND THE ROLLBACK THAT NO LONGER HAPPENS.
 *
 *  A send failure used to answer 502 with `held: true | false`, and the two
 *  meant opposite things. It answers 200 now: the invite is never rolled back,
 *  so there is no stranding case to distinguish and `sentNotice()` covers it.
 *  The branch below is kept for a 502 from an older worker mid-deploy, and for
 *  any future 502 on this route -- it must never be reworded into "the invite
 *  failed", because a send failure has not failed the invite since this
 *  change. */
function sendFailure(status, body, email) {
  const who = `<strong>${esc(email)}</strong>`;
  const why = body.detail ? `<span class="notice-detail">Mail service: ${esc(body.detail)}</span>` : "";

  if (status === 502) {
    if (body.held) {
      // AMBER, not red, and that is the whole distinction made visible. The
      // send failed, but nobody lost anything — an admin scanning the page
      // has to be able to tell this from the case below without reading to
      // the end of the sentence, because during an outage they will be
      // reading a lot of these.
      return {
        kind: "warn",
        html: `The invitation to ${who} could not be sent — the mail service refused it.
          <strong>Their existing invitation still works.</strong> It was left untouched, so
          nobody is locked out and there is nothing to fix; they can keep using the link
          they already have. Send again only once mail is working and they need a new one.${why}`,
      };
    }
    return {
      kind: "bad",
      html: `The invitation to ${who} could not be sent — the mail service refused it.
        <strong>No invitation was created.</strong> There is nothing in their inbox and
        nothing to revoke — they cannot get in until this is sent again.${why}`,
    };
  }

  if (status === 409 && body.error === "already_a_user") {
    return {
      kind: "warn",
      html: `${who} already has an Outbound Deck account, so there is nothing to invite them to.`,
    };
  }
  if (status === 409 && body.error === "user_disabled") {
    return {
      kind: "bad",
      html: `${who} has a disabled Outbound Deck account. An invitation would not let them back
        in — the account has to be re-enabled first.`,
    };
  }
  if (status === 409 && body.error === "invite_rebind_refused") {
    return {
      kind: "warn",
      html: `${who} already has an outstanding invitation to a different client or role.
        Revoke it below first — changing it here would quietly change what the link already
        in their inbox grants.`,
    };
  }
  if (status === 403) {
    return { kind: "bad", html: "Only an administrator can send invitations." };
  }
  return {
    kind: "bad",
    html: `The invitation to ${who} was refused (${esc(body.error || `HTTP ${status}`)}).`,
  };
}

/** §4.8's 400s, reworded for someone looking at a form. `client_id required`
 *  is the spec's own string and arrives with a space in it. */
function fieldError(code) {
  if (code === "invalid_email") return "That doesn’t look like an email address.";
  if (code === "admin_email_domain") {
    return "An admin invite can only go to an address on your company’s domain.";
  }
  if (code === "client_id required") return "Choose a client for this invitation.";
  if (code === "unknown_client") return "No client with that ID exists.";
  if (code === "invalid_role") return "Choose either Member or Admin.";
  return `The invitation was refused (${code || "unknown error"}).`;
}

/** `Sep 28, 2026` — the expiry format mockup F's banner and table both use. */
function formatDate(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return null;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

// ── The table ───────────────────────────────────────────────────────────────

const INVITE_TH = `<tr>
  <th>Email</th><th>Client</th><th>Role</th><th>Expires</th><th>Status</th><th></th>
</tr>`;

async function loadInvites() {
  // Captured before the request so a filter changed mid-flight cannot be
  // overwritten by the slower answer to the previous one.
  const asked = invitesState.filter;
  let body;
  try {
    const res = await api(`/api/invites?status=${encodeURIComponent(asked)}`);
    body = await res.json();
    if (!res.ok) throw new Error(body && body.error ? body.error : `http_${res.status}`);
  } catch (err) {
    if (err.message === "unauthenticated") return;
    invitesState.rows = null;
    $("#inv-count").textContent = "";
    $("#inv-table").innerHTML = `<div class="stub"><h3>Couldn’t load invitations</h3>
      <p>${esc(String(err.message))}</p></div>`;
    return;
  }

  if (asked !== invitesState.filter) return;
  invitesState.rows = body.invites || [];
  paintInvites();
}

/** The five states a row can be in, and the words for each. 'expired' is
 *  DERIVED by the API from expires_at and never stored (GAP-3), so this screen
 *  reads what it was handed rather than forming a second opinion off the same
 *  timestamp. */
/** `expires` is whether the Expires cell still means anything for that state.
 *
 *  FOUND BY RENDERING, not by reading. Both of the states this task added
 *  carried an expiry date that no longer governs anything, and on the revoked
 *  row it was actively false: "Expires Sep 26" next to a Revoked pill reads as
 *  "their link works until the 26th", when revoking killed it immediately. A
 *  consumed invite is spent and cannot expire either — and there the date is
 *  worse than meaningless, because Outbound Deck accounts do not expire and the
 *  cell implies this person's access does.
 *
 *  Pending and expired keep it: one is a live countdown, and for the other the
 *  date IS the reason for the state. */
const INVITE_STATES = {
  pending: { label: "Pending", pill: "pill-pending", noun: "pending", expires: true },
  expired: { label: "Expired", pill: "pill-muted", noun: "expired", expires: true },
  // Green, and the only state that is good news. This row was unrenderable
  // before `?status=` existed.
  consumed: { label: "Accepted", pill: "pill-ready", noun: "accepted", expires: false },
  // NOT the same grey as expired. An expired invite aged out on its own; a
  // revoked one was killed by an admin on purpose, and telling them apart at a
  // glance is the difference between "chase this" and "I did that".
  revoked: { label: "Revoked", pill: "pill-dead", noun: "revoked", expires: false },
};

function inviteState(r) {
  return (
    INVITE_STATES[r.status] || { label: r.status, pill: "pill-muted", noun: r.status, expires: true }
  );
}

/** The empty state has to name the FILTER, or it lies. "No invitations
 *  outstanding" under the Accepted tab tells the admin nobody has accepted,
 *  which is a different and much more alarming fact than the one that is
 *  actually true. */
const EMPTY_STATES = {
  all: ["No invitations yet", "Nobody has been invited to Outbound Deck. Send the first one from the form beside this."],
  pending: ["No invitations outstanding", "Everyone who was invited has either accepted or been revoked."],
  consumed: ["Nobody has accepted yet", "Invitations that are accepted appear here, with the date they were used."],
  revoked: ["No invitations have been revoked", "Revoking an invitation kills its link immediately; the record stays here."],
};

function paintInvites() {
  const rows = invitesState.rows || [];

  // Counts every state present rather than assuming two, so the note stays
  // truthful under whichever filter is active.
  const tally = {};
  for (const r of rows) tally[r.status] = (tally[r.status] || 0) + 1;
  $("#inv-count").textContent = Object.keys(INVITE_STATES)
    .filter((k) => tally[k])
    .map((k) => `${nfmt(tally[k])} ${INVITE_STATES[k].noun}`)
    .join(" · ");

  if (rows.length === 0) {
    // Not a failure, and not the same thing as a load error.
    const [head, body] = EMPTY_STATES[invitesState.filter] || EMPTY_STATES.all;
    $("#inv-table").innerHTML = `<table class="tbl"><thead>${INVITE_TH}</thead></table>
      <div class="empty empty-sm">
        <div class="empty-ico">${INVITE_ICONS.mail}</div>
        <h3>${esc(head)}</h3>
        <p>${esc(body)}</p>
      </div>`;
    return;
  }

  $("#inv-table").innerHTML =
    `<table class="tbl tbl-inv"><thead>${INVITE_TH}</thead><tbody>${rows
      .map(inviteRowHtml)
      .join("")}</tbody></table>`;
}

/** Mockup F's row. The ACTION follows the state, and each row carries at most
 *  one. Nothing here is a control that does nothing:
 *
 *    pending  -> Revoke.  The link is live; killing it is the only move.
 *    expired  -> Resend.  POST /api/invites for the same address IS the
 *                reissue path (§4.8); there is no resend route by design.
 *    revoked  -> Resend.  Same path, and the only way back — a revoked invite
 *                cannot be un-revoked, so re-inviting is the recovery.
 *    consumed -> NOTHING. Revoke answers 409 invite_already_consumed and a
 *                reissue answers 409 already_a_user, so both buttons would be
 *                controls that only ever produce an error. Removing that
 *                person's access means disabling the ACCOUNT, which this
 *                screen cannot do and must not pretend to.
 */
function inviteRowHtml(r) {
  const st = inviteState(r);
  const id = esc(String(r.id));
  const email = esc(r.email);

  let action = "";
  if (r.status === "pending") {
    action = `<button class="btn-link btn-danger" data-act="revoke" data-id="${id}"
         data-email="${email}">Revoke</button>`;
  } else if (r.status === "expired" || r.status === "revoked") {
    action = `<button class="btn-link" data-act="resend" data-id="${id}"
         data-email="${email}">Resend</button>`;
  }

  // An admin invite is scoped to no client at all (§4.8 stores NULL), so the
  // cell names that rather than rendering a blank that reads as missing data.
  const client =
    r.client_id === null
      ? '<span class="cell-muted">All clients</span>'
      : esc(r.client_name ? `${r.client_name} (${r.client_id})` : `Client ${r.client_id}`);

  // "did they accept yet" is immediately followed by "when". It goes on the
  // existing sub-line rather than into the Expires column: accepting does not
  // move expires_at, and putting two different dates under one heading is how
  // a column stops meaning anything.
  const acceptedOn = r.status === "consumed" && r.consumed_at ? formatDate(r.consumed_at) : null;
  const sub = acceptedOn
    ? `Invited by ${esc(r.invited_by)} · Accepted ${esc(acceptedOn)}`
    : `Invited by ${esc(r.invited_by)}`;

  const when = st.expires ? formatDate(r.expires_at) : null;

  return `<tr data-id="${id}">
    <td>
      <div class="lead-name">${email}</div>
      <div class="lead-sub">${sub}</div>
    </td>
    <td>${client}</td>
    <td><span class="role-tag">${esc(r.role === "admin" ? "Admin" : "Member")}</span></td>
    <td class="col-num">${when ? esc(when) : '<span class="cell-muted">—</span>'}</td>
    <td><span class="pill ${st.pill}">${esc(st.label)}</span></td>
    <td class="col-act">${action}</td>
  </tr>`;
}

/** Revoking is destructive to a link someone may be holding, and it cannot be
 *  undone from this screen — the row is marked revoked, never deleted, and
 *  the only way back is a fresh invitation. So it asks first. */
async function revokeInvite(id, email) {
  if (invitesState.busy) return;
  if (!window.confirm(`Revoke the invitation to ${email}?\n\nTheir link stops working immediately.`)) {
    return;
  }

  showError(null);
  setBusy(true);
  let res;
  let body;
  try {
    res = await api(`/api/invites/${encodeURIComponent(id)}`, { method: "DELETE" });
    body = await res.json();
  } catch (err) {
    setBusy(false);
    if (err.message === "unauthenticated") return;
    setNotice("bad", "Outbound Deck could not be reached. Nothing was revoked.");
    return;
  }
  setBusy(false);

  if (!res.ok) {
    setNotice("bad", revokeFailure(res.status, body || {}, email));
  } else if (body.revoked) {
    setNotice("ok", `The invitation to <strong>${esc(email)}</strong> was revoked —
      that link no longer works.`);
  } else {
    // §4.9 answers `revoked: false` for an invite that was already revoked,
    // and treats it as a success on purpose: two admins clicking Revoke is
    // not an error, and reporting one would make the screen look broken.
    setNotice("ok", `That invitation to <strong>${esc(email)}</strong> had already been
      revoked. Nothing changed.`);
  }
  loadInvites();
}

function revokeFailure(status, body, email) {
  const who = `<strong>${esc(email)}</strong>`;
  if (status === 409 && body.error === "invite_already_consumed") {
    return `${who} has already accepted that invitation, so there is no link left to
      revoke. Removing their access means disabling the account, which is not something
      this screen can do.`;
  }
  if (status === 404) return `That invitation no longer exists.`;
  if (status === 403) return "Only an administrator can revoke invitations.";
  return `That invitation could not be revoked (${esc(body.error || `HTTP ${status}`)}).`;
}
