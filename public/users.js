/* User Management — roles + page permissions (2026-11-30).
 * Super Admins and Admins only; the API refuses everyone else too. */
"use strict";

const USER_ROLE_HINT = {
  super_admin: "Everything, including creating other Super Admins.",
  admin: "Everything except changing Super Admins.",
  manager: "Edit on the operating pages, no user management.",
  member: "Day-to-day work; actions on the Lead Dashboard.",
  viewer: "Read-only across the business pages.",
};

function usersToast(msg, isErr) {
  let t = document.getElementById("users-toast");
  if (!t) { t = document.createElement("div"); t.id = "users-toast"; document.body.appendChild(t); }
  t.textContent = msg;
  t.className = "ld-toast" + (isErr ? " ld-toast-err" : "");
  t.hidden = false;
  clearTimeout(usersToast._t);
  usersToast._t = setTimeout(() => { t.hidden = true; }, 6000);
}

function usersEsc(v) {
  return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function viewUsers() {
  if (!canView("users")) return viewForbidden("User Management", "Only a Super Admin or Admin can manage users.");
  renderShell("users", '<div id="users-root"><div class="panel"><div class="sk sk-line"></div></div></div>');
  const root = document.getElementById("users-root");
  let data;
  try {
    const res = await fetch("/api/users");
    if (res.status === 403) return viewForbidden("User Management", "Only a Super Admin or Admin can manage users.");
    data = await res.json();
  } catch (e) {
    root.innerHTML = '<div class="notice notice-warn">Could not load users.</div>';
    return;
  }
  const pages = data.pages || [];
  const roles = data.roles || [];
  const isSuper = data.me && data.me.role === "super_admin";
  const levelOpt = (cur) => ["none", "view", "edit", "action"].map((l) =>
    `<option value="${l}"${l === cur ? " selected" : ""}>${l === "none" ? "no access" : l}</option>`).join("");

  root.innerHTML = '<div class="panel"><div class="panel-head"><h2>User Management</h2>' +
    '<span class="ld-sub">Roles and page-level permissions. Changes are audited.</span></div>' +
    '<table class="ld-table users-table"><thead><tr><th>User</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead><tbody>' +
    (data.users || []).map((u) => {
      const isMe = data.me && u.id === data.me.id;
      const locked = isMe || (u.app_role === "super_admin" && !isSuper);
      return '<tr><td><b>' + usersEsc(u.email) + "</b>" + (isMe ? ' <span class="pill pill-ready">you</span>' : "") + "</td>" +
        '<td><select class="ld-typesel users-role" data-id="' + u.id + '"' + (locked ? " disabled" : "") + ">" +
        roles.map((r) => `<option value="${r.key}"${r.key === u.app_role ? " selected" : ""}>${usersEsc(r.label)}</option>`).join("") +
        "</select>" + (isMe ? '<div class="ld-none">You cannot change your own role.</div>' : "") + "</td>" +
        '<td><span class="pill ' + (u.status === "active" ? "pill-ready" : "pill-muted") + '">' + usersEsc(u.status) + "</span></td>" +
        '<td>' + (u.status === "active" && !isMe ? '<button type="button" class="btn btn-sm users-remove" data-id="' + u.id + '" data-email="' + usersEsc(u.email) + '">Remove</button>' : "—") + "</td></tr>";
    }).join("") + "</tbody></table>" +
    '<div class="panel-head" style="margin-top:18px"><h2>Page permissions</h2>' +
    '<span class="ld-sub">' + usersEsc(isSuper ? "Per-user overrides; “reset” falls back to the role default." : "You can grant at most the access you hold yourself.") + "</span></div>" +
    '<div class="users-permwrap">' + (data.users || []).map((u) => {
      if (u.status !== "active") return "";
      return '<div class="users-permcard"><div class="users-permhead">' + usersEsc(u.email) +
        ' <span class="ld-none">' + usersEsc(u.level) + "</span></div>" +
        pages.map((p) => {
          const cur = (u.perms && u.perms[p.key]) || "none";
          const ov = data.overrides && data.overrides[u.id] && data.overrides[u.id][p.key] ? " ov" : "";
          return '<div class="users-permrow' + ov + '"><span>' + usersEsc(p.label) + "</span>" +
            '<select class="ld-typesel users-perm" data-id="' + u.id + '" data-page="' + p.key + '">' +
            levelOpt(cur).replace(/^/, '<option value="reset">reset to role default</option>') + "</select></div>";
        }).join("") + "</div>";
    }).join("") + "</div></div>" +
    '<div class="panel" style="margin-top:14px"><div class="panel-head"><h2>Recent changes</h2></div>' +
    '<div id="users-audit"><span class="ld-none">Loading…</span></div></div>';

  root.querySelectorAll(".users-role").forEach((sel) => {
    sel.addEventListener("change", async () => {
      sel.disabled = true;
      try {
        const res = await fetch("/api/users/role", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: Number(sel.getAttribute("data-id")), role: sel.value }),
        });
        const j = await res.json();
        if (!res.ok || !j.ok) throw new Error(j.error || res.status);
        viewUsers();
      } catch (e) {
        sel.disabled = false;
        const msg = String(e.message || e);
        window.alert(msg === "self_role_change_blocked" ? "You cannot change your own role — ask another Super Admin."
          : msg === "super_admin_required" ? "Only a Super Admin can change a Super Admin."
          : "Could not change the role: " + msg);
      }
    });
  });
  root.querySelectorAll(".users-remove").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const email = btn.getAttribute("data-email");
      const id = Number(btn.getAttribute("data-id"));
      if (!window.confirm("Remove " + email + " from Outbound Deck?\n\nTheir access ends immediately and every session is signed out. Lead responses and activity records are kept.")) return;
      btn.disabled = true;
      btn.textContent = "Removing…";
      try {
        const res = await fetch("/api/users/remove", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }),
        });
        const j = await res.json();
        if (!res.ok || !j.ok) throw new Error(j.detail || j.error || res.status);
        usersToast(email + " removed — " + (j.sessions_revoked || 0) + " session(s) signed out.", false);
        viewUsers();
      } catch (e) {
        btn.disabled = false;
        btn.textContent = "Remove";
        const msg = String(e.message || e);
        usersToast(msg === "self_remove_blocked" ? "You cannot remove your own account."
          : msg === "last_super_admin" ? "This is the last active Super Admin — promote someone else first."
          : msg === "super_admin_required" ? "Only a Super Admin can remove a Super Admin."
          : "Could not remove: " + msg, true);
      }
    });
  });
  root.querySelectorAll(".users-perm").forEach((sel) => {
    sel.addEventListener("change", async () => {
      sel.disabled = true;
      try {
        const res = await fetch("/api/users/perms", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: Number(sel.getAttribute("data-id")), page: sel.getAttribute("data-page"), level: sel.value }),
        });
        const j = await res.json();
        if (!res.ok || !j.ok) throw new Error(j.error || res.status);
        viewUsers();
      } catch (e) {
        sel.disabled = false;
        window.alert("Could not save the permission: " + String(e.message || e));
      }
    });
  });

  try {
    const res = await fetch("/api/users/audit");
    const j = await res.json();
    const box = document.getElementById("users-audit");
    if (box) {
      box.innerHTML = (j.entries || []).length
        ? '<table class="ld-table"><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody>' +
          j.entries.map((e) => "<tr><td>" + usersEsc((e.created_at || "").slice(0, 16).replace("T", " ")) + "</td><td>" +
            usersEsc(e.actor_email) + "</td><td>" + usersEsc(e.action) + "</td><td>" + usersEsc(e.target_email) +
            '</td><td class="ld-none">' + usersEsc(e.detail) + "</td></tr>").join("") + "</tbody></table>"
        : '<span class="ld-none">No changes recorded yet.</span>';
    }
  } catch (e) { /* audit is informational */ }
}
