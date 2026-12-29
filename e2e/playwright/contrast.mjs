// WCAG contrast audit from COMPUTED colours (visual fix batch, GG1 / A-002,
// B3, B4, C1, D1, D3, D4, M8, E2). Runs inside the page: no axe, no network.
//
//   text  -- every visible element with its own text: colour (times the
//            opacity of it and its ancestors) vs the background it sits on,
//            >= 4.5:1 (>= 3:1 for large text: 24px, or 18.66px bold).
//            Disabled controls and skeletons are exempt (WCAG 1.4.3).
//   bars  -- every level fill (.mh-hp / .md-bar / .mh-prog-bar > i) with a
//            width: solid (no background-image), opacity 1, >= 3:1 against
//            its own track (WCAG 1.4.11).
//   dots  -- level dots (.mh-dot) >= 3:1 against what they sit on.
//   unrated -- a hatched unrated bar never shows a fill (D1).
// The background is found by walking up the ancestors and compositing their
// colours; a gradient counts as each of its colour stops (the worst wins).

/** Runs in the browser: returns { counts, failures }. */
function auditInPage(rootSel) {
  const parse = (s) => {
    const m = /rgba?\(([^)]+)\)/.exec(String(s || ""));
    if (!m) return null;
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
  };
  const over = (fg, bg) => {
    const a = fg[3];
    return [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a)).concat(1);
  };
  const lum = (c) => {
    const f = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const hex = (c) => "#" + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  const stops = (img) => (String(img).match(/rgba?\([^)]+\)/g) || []).map(parse);

  /** Opaque background candidates under `el` (itself included). */
  const backs = (el) => {
    const layers = [];
    let base = [[255, 255, 255, 1]];
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const cs = getComputedStyle(n);
      const g = /gradient/.test(cs.backgroundImage) ? stops(cs.backgroundImage) : [];
      const c = parse(cs.backgroundColor);
      if (g.length) { base = g.map((s) => (s[3] < 1 && c ? over(s, over(c, [255, 255, 255, 1])) : over(s, [255, 255, 255, 1]))); break; }
      if (c && c[3] >= 1) { base = [c]; break; }
      if (c && c[3] > 0) layers.push(c);
    }
    return base.map((b) => layers.reduceRight((acc, l) => over(l, acc), b));
  };
  const opacityOf = (el) => {
    let o = 1;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
    return o;
  };
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && !(cs.clip && cs.clip !== "auto");
  };
  const who = (el) => {
    const cls = typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).join(".") : "";
    return el.tagName.toLowerCase() + cls + " \"" + (el.textContent || "").trim().slice(0, 40) + "\"";
  };
  const failures = [];
  const counts = { text: 0, bars: 0, dots: 0, unrated: 0 };
  const root = rootSel ? document : document.querySelector("#mh-root, #md-root");
  if (!root) return { counts, failures: ["no #mh-root / #md-root"] };
  // A caller's own roots (AI reply drafts: the badges, the bar, the page):
  // every element inside any of them, and each root itself.
  const inRoots = rootSel ? rootSel.split(",").map((r) => r.trim() + ", " + r.trim() + " *").join(", ") : "*";
  if (rootSel && !document.querySelector(rootSel)) return { counts, failures: ["no " + rootSel] };

  for (const el of root.querySelectorAll(inRoots)) {
    const own = [...el.childNodes].some((t) => t.nodeType === 3 && t.textContent.trim());
    if (!own || !shown(el) || el.closest(".sk, .mh-skel, :disabled, option, svg")) continue;
    const cs = getComputedStyle(el);
    const fg = parse(cs.color);
    if (!fg) continue;
    const size = parseFloat(cs.fontSize), weight = Number(cs.fontWeight) || 400;
    const need = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5;
    const op = opacityOf(el);
    counts.text++;
    for (const bg of backs(el)) {
      const r = ratio(over([fg[0], fg[1], fg[2], fg[3] * op], bg), bg);
      if (r < need) { failures.push("text " + who(el) + " " + hex(fg) + (op < 1 ? " @" + op.toFixed(2) : "") + " on " + hex(bg) + " = " + r.toFixed(2) + " < " + need); break; }
    }
  }
  for (const i of root.querySelectorAll(".mh-hp > i, .md-bar > i, .mh-prog-bar > i")) {
    const track = i.parentElement;
    if (track.classList.contains("mh-hp-unrated")) {
      counts.unrated++;
      if (shown(i)) failures.push("unrated bar shows a fill: " + who(track.parentElement));
      continue;
    }
    if (!shown(i)) continue;
    counts.bars++;
    const cs = getComputedStyle(i);
    const fill = parse(cs.backgroundColor);
    if (cs.backgroundImage !== "none") failures.push("bar fill is not solid: " + who(track.parentElement) + " " + cs.backgroundImage.slice(0, 60));
    if (cs.animationName !== "none" || opacityOf(i) < 1) failures.push("bar fill fades: " + who(track.parentElement));
    for (const bg of backs(track)) {
      const r = ratio(over(fill, bg), bg);
      if (r < 3) { failures.push("bar " + who(track.parentElement) + " " + hex(fill) + " on track " + hex(bg) + " = " + r.toFixed(2) + " < 3"); break; }
    }
  }
  for (const d of root.querySelectorAll(".mh-dot")) {
    if (!shown(d)) continue;
    counts.dots++;
    const fill = parse(getComputedStyle(d).backgroundColor);
    for (const bg of backs(d.parentElement)) {
      const r = ratio(fill, bg);
      if (r < 3) { failures.push("dot " + who(d.parentElement) + " " + hex(fill) + " on " + hex(bg) + " = " + r.toFixed(2) + " < 3"); break; }
    }
  }
  return { counts, failures };
}

/** { counts, failures } for the current page (failures empty = AA holds).
 *  `roots` (a selector list of plain selectors) audits the text inside those
 *  elements instead of the Mailboxes root; the bar and dot checks are
 *  Mailboxes-only and find nothing elsewhere. */
export function contrastAudit(page, roots = "") {
  return page.evaluate(auditInPage, roots);
}
