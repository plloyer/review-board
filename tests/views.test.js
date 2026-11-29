"use strict";
// views.js calls the global `marked` (loaded by marked.min.js in the browser) —
// stub it here so the pure derive functions can run in Node.
global.marked = {
  parse: (s) => `<p>${String(s ?? "")}</p>`,
  parseInline: (s) => String(s ?? ""),
};

const test = require("node:test");
const assert = require("node:assert/strict");
const Views = require("../public/views");

test("compact cards show their exact escaped identifier beside the time in every state", () => {
  for (const state of ["backlog", "in_progress", "questions", "approbation", "closed"]) {
    for (const answered of [false, true]) {
      const card = { id: `u<123-${state}-${answered}`, state, title: "Card", direction: "human", thread: [],
        ...(answered ? { reply: { text: "Thanks", at: "2026-10-12T12:00:00Z" } } : {}) };
      const view = Views.deriveCompactView(card);
      assert.equal(view.cardIdentifier, `<span class="ccard-id">u&lt;123-${state}-${answered}</span>`);
    }
  }
});

test("an F7 player report is an ordinary backlog feedback card: priority, comment box, archive", () => {
  const card = { id: "u-f7-view", direction: "human", kind: "message", taskKind: "feedback", title: "F7 : Court empty",
    state: "backlog", priority: 2, thread: [] };
  const compact = Views.deriveCompactView(card);
  assert.doesNotMatch(compact.actionsHTML, /Approuver ce rapport|Refuser/);
  assert.notEqual(compact.priorityChip, "");
  const overlay = Views.deriveOverlayView(card);
  assert.doesNotMatch(overlay.footerHTML, /Motif du refus/);
  assert.match(overlay.footerHTML, /comment-text/);
  assert.match(overlay.headerHTML, /overlayArchive/);
});

test("formatStamp is compact: time today, 'hier' yesterday, day and short month before that", () => {
  const now = new Date(2026, 9, 2, 14, 0).getTime();
  assert.equal(Views.formatStamp(new Date(2026, 9, 2, 9, 5).toISOString(), now), "09:05");
  assert.equal(Views.formatStamp(new Date(2026, 9, 1, 22, 5).toISOString(), now), "hier 22:05");
  assert.equal(Views.formatStamp(new Date(2026, 8, 28, 14, 30).toISOString(), now), "28 sept 14:30");
  assert.equal(Views.formatStamp(undefined, now), "");
});

test("thread: every block carries its stamp, and a fold shows when its last note came in", () => {
  global.marked = global.marked || { parse: (s) => s, parseInline: (s) => s };
  const at1 = "2026-10-02T12:00:00.000Z", at2 = "2026-10-02T13:12:00.000Z", at3 = "2026-10-02T13:30:00.000Z";
  const thread = [
    { from: "agent", kind: "update", text: "a", at: at1 },
    { from: "agent", kind: "update", text: "b", at: at2 },
    { from: "agent", kind: "question", text: "Q?", at: at3 },
  ];
  const html = Views.threadHTML({ state: "in_progress", thread });
  assert.match(html, new RegExp(`<span class="ts" data-at="${at3}">`));
  assert.match(html, new RegExp(`<summary>2 notes de suivi<span class="ts" data-last="${at2}">`));
  assert.doesNotMatch(html, /data-watch/, "a fold followed by later entries is not where a stall shows");

  const tail = Views.threadHTML({ state: "in_progress", thread: thread.slice(0, 2) });
  assert.match(tail, /data-last="[^"]+" data-watch>/, "the thread's last fold on a running card is watched for a stall");
  assert.doesNotMatch(Views.threadHTML({ state: "approbation", thread: thread.slice(0, 2) }), /data-watch/);
});

test("lastNoteText says when the last note came in and how long ago", () => {
  const at = new Date(2026, 9, 2, 9, 12).toISOString();
  assert.equal(Views.lastNoteText(at, new Date(2026, 9, 2, 14, 20).getTime()), "dernière 09:12 · il y a 5h 8m");
});

test("thread: each run of consecutive agent updates folds under one closed 'notes de suivi' line, in place", () => {
  global.marked = global.marked || { parse: (s) => s, parseInline: (s) => s };
  const html = Views.threadHTML({
    thread: [
      { from: "agent", kind: "update", text: "a" },
      { from: "agent", kind: "update", text: "b" },
      { from: "agent", kind: "question", text: "Q?" },
      { from: "agent", kind: "update", text: "c" },
      { from: "agent", kind: "done", text: "Fini" },
    ],
  });
  const folds = html.match(/<details class="log-fold">/g) || [];
  assert.equal(folds.length, 2);
  assert.match(html, /<summary>2 notes de suivi<\/summary>/);
  assert.match(html, /<summary>1 note de suivi<\/summary>/);
  assert.ok(html.indexOf("2 notes") < html.indexOf("Q?") && html.indexOf("Q?") < html.indexOf("1 note") && html.indexOf("1 note") < html.indexOf("Fini"));
});

test("thread: an agent update is a dimmed log line, an agent question/done is the white box addressed to him", () => {
  global.marked = global.marked || { parse: (s) => s, parseInline: (s) => s };
  const html = Views.threadHTML({
    thread: [
      { from: "agent", kind: "update", text: "ronde 1 finie" },
      { from: "agent", kind: "done", text: "Ça marche, à toi d'approuver" },
      { from: "agent", kind: "question", text: "On garde ?" },
      { from: "human", text: "oui" },
    ],
  });
  assert.match(html, /class="thread-entry from-agent log">(<p>)?ronde 1 finie/);
  assert.match(html, /class="thread-entry from-agent for-you">(<p>)?Ça marche/);
  assert.match(html, /class="thread-entry from-agent for-you">(<p>)?On garde/);
  assert.match(html, /class="thread-entry from-human">(<p>)?oui/);
});

test("feedback context is visible on compact, sent and overlay cards and its download link is rendered", () => {
  const context = 'Loading day 42 crashes. [Download save](/api/file?path=save.tc)';
  const card = { id: "u634-context", title: "Player bug", context, direction: "human", createdBy: "agent", taskKind: "feedback", state: "backlog", status: "open" };
  assert.match(Views.deriveCompactView(card).sub.text, /Loading day 42 crashes/);
  assert.match(Views.deriveSentView(card, false).sub, /Loading day 42 crashes/);
  const previousMarked = global.marked;
  // Use the browser's actual Markdown parser to verify a clickable save link.
  global.marked = require("../public/marked.min.js");
  try {
    for (const html of [Views.deriveSentView(card, true).contextHTML, Views.deriveOverlayView(card).bodyHTML]) {
      assert.match(html, /Loading day 42 crashes/);
      assert.match(html, /href="\/api\/file\?path=save.tc"/);
    }
    const changed = { ...card, context: "Another crash" };
    assert.match(Views.deriveOverlayView(changed).bodyHTML, /Another crash/);
  } finally {
    global.marked = previousMarked;
  }
});

test("an image card markdown embeds is a capped thumbnail on every surface: context, thread, retro, details (u798)", () => {
  const shot = "![Screenshot](/api/image?path=C%3A%2Fbugs%2Fscreenshot.png)";
  const previousMarked = global.marked;
  global.marked = require("../public/marked.min.js");
  try {
    const embedded = /<img class="embedded-image" src="\/api\/image\?path=C%3A%2Fbugs%2Fscreenshot.png" alt="Screenshot">/;
    // An F7 report: the screenshot lives in the context, nowhere else.
    const report = { id: "u798-f7", title: "F7 : army stuck", context: `Army stuck at the ford.\n\n${shot}`, direction: "human", createdBy: "agent", taskKind: "feedback", state: "backlog", status: "open" };
    for (const html of [Views.deriveSentView(report, true).contextHTML, Views.deriveOverlayView(report).bodyHTML]) assert.match(html, embedded);
    const agentCard = { ...report, id: "u798-agent", direction: "agent", status: "pending", details: [shot] };
    assert.match(Views.deriveCardView(agentCard).contextHTML, embedded);
    assert.match(Views.deriveCardView(agentCard).details, embedded);
    assert.match(Views.renderDetail(`## Proof\n\n${shot}`).html, embedded);
    assert.match(Views.threadHTML({ state: "in_progress", thread: [{ from: "agent", kind: "question", text: shot }] }), embedded);
    assert.match(Views.overlayAgentBody({ ...agentCard, retro: shot }).bodyHTML, embedded);
    // Every <img> markdown produced carries the class; nothing slips through at full size.
    const body = Views.deriveOverlayView({ ...report, id: "u798-all", thread: [{ from: "human", text: shot }] }).bodyHTML;
    assert.equal((body.match(/<img\b/g) || []).length, (body.match(/<img class="embedded-image"/g) || []).length);
  } finally {
    global.marked = previousMarked;
  }
});

test("projet context is shown on the sent card and in the overlay; its subline stays the creation note", () => {
  const card = { id: "u634-projet", title: "Do X", context: "Run the smoke first", direction: "human", createdBy: "agent", taskKind: "projet", state: "backlog", status: "open" };
  assert.match(Views.deriveSentView(card, false).contextHTML, /Run the smoke first/);
  assert.match(Views.deriveOverlayView(card).bodyHTML, /Run the smoke first/);
  assert.equal(Views.deriveSentView(card, false).sub, "Créée par l'IA");
  assert.equal(Views.deriveCompactView(card).sub.text, "Créée par l'IA");
});

test("formatRunTime is compact: minutes, then hours and minutes, then days and hours", () => {
  const since = "2026-09-24T10:00:00.000Z";
  const at = (ms) => Date.parse(since) + ms;
  const M = 60000, H = 60 * M, D = 24 * H;
  assert.equal(Views.formatRunTime(since, at(30 * 1000)), "0m");
  assert.equal(Views.formatRunTime(since, at(12 * M)), "12m");
  assert.equal(Views.formatRunTime(since, at(2 * H + 14 * M)), "2h 14m");
  assert.equal(Views.formatRunTime(since, at(D + 3 * H + 20 * M)), "1j 3h");
  assert.equal(Views.formatRunTime(undefined, at(0)), "");
});

test("a backlog card shows how long it has waited, since stateSince else since creation", () => {
  const base = { id: "u1", direction: "human", title: "T", state: "backlog", createdAt: "2026-09-24T10:00:00.000Z" };
  assert.match(Views.deriveCompactView(base).runTime, /class="ccard-run ccard-wait" data-since="2026-09-24T10:00:00.000Z"/);
  assert.match(Views.deriveCompactView({ ...base, stateSince: "2026-09-30T08:00:00.000Z" }).runTime, /data-since="2026-09-30T08:00:00.000Z"/);
  assert.equal(Views.deriveCompactView({ ...base, state: "closed" }).runTime, "");
});

test("the compact card shows the run time only while in progress", () => {
  const base = { id: "u1", direction: "human", title: "T", startedAt: "2026-09-24T10:00:00.000Z" };
  assert.match(Views.deriveCompactView({ ...base, state: "in_progress" }).runTime, /class="ccard-run" data-since="2026-09-24T10:00:00.000Z"/);
  assert.equal(Views.deriveCompactView({ ...base, id: "u2", state: "questions" }).runTime, "");
});

test("mdToPlainText strips the stubbed markdown wrapper and collapses whitespace", () => {
  assert.equal(Views.mdToPlainText("hello   world"), "hello world");
});

test("deriveCompactView captures title/summary/state/thread-last/pending counts", () => {
  const msg = {
    id: "r1",
    direction: "agent",
    kind: "review",
    status: "open",
    state: "approbation",
    title: "Fix the login button",
    summary: "Login button fix",
    options: [],
    thread: [{ from: "agent", kind: "done", text: "shipped", at: "2026-01-01T00:00:00.000Z" }],
  };
  const view = Views.deriveCompactView(msg);
  assert.match(view.title, /Login button fix/); // splitSourceTag(summary||title) then esc'd
  assert.match(view.actionsHTML, /Approuver/); // approbation state -> approve/fix actions
  assert.ok(view.sub && /shipped/.test(view.sub.text)); // thread-last surfaces in the subline
});

test("two msgs differing in a rendered field (title) produce different JSON", () => {
  const base = { id: "r1", direction: "agent", kind: "review", status: "open", state: "backlog", title: "A", options: [] };
  const a = JSON.stringify(Views.deriveCompactView(base));
  const b = JSON.stringify(Views.deriveCompactView({ ...base, title: "B" }));
  assert.notEqual(a, b);
});

test("msgs differing only in a NON-rendered field (raw lastDeliveredAt timestamp vs boolean presence) produce identical JSON", () => {
  const base = {
    id: "u1",
    direction: "human",
    status: "open",
    state: "backlog",
    taskKind: "feedback",
    title: "Something broke",
    lastDeliveredAt: "2026-01-01T00:00:00.000Z",
  };
  const later = { ...base, lastDeliveredAt: "2026-01-01T00:05:00.000Z" }; // agent re-polled, restamped
  const a = JSON.stringify(Views.deriveCompactView(base));
  const b = JSON.stringify(Views.deriveCompactView(later));
  assert.equal(a, b, "only Boolean(lastDeliveredAt) may affect the view, never the raw timestamp (anti-churn)");
});

test("deriveCardView renders the answered block only when status is answered", () => {
  const open = { id: "r1", kind: "review", status: "open", title: "T", images: [], videos: [], options: [], details: [] };
  const answered = { ...open, status: "answered", reply: { decision: "approved", text: "ok" } };
  assert.equal(Views.deriveCardView(open).answeredHTML, "");
  assert.match(Views.deriveCardView(answered).answeredHTML, /approved/);
});

test("deriveSentView: cancelable only when neither delivered nor read, subline reflects thread state", () => {
  const fresh = { id: "u1", title: "T" };
  assert.equal(Views.deriveSentView(fresh, false).cancelable, true);
  assert.equal(Views.deriveSentView(fresh, true).cancelable, false);
  const acked = { id: "u1", title: "T", acknowledgedAt: "2026-01-01T00:00:00.000Z" };
  assert.equal(Views.deriveSentView(acked, false).cancelable, false);
  const withQuestion = { id: "u1", title: "T", thread: [{ from: "agent", kind: "question", text: "which one?" }] };
  assert.match(Views.deriveSentView(withQuestion, true).sub, /which one\?/);
});

test("deriveCardCore centralizes dot/title-split/thread-tail shared by every surface", () => {
  const msg = {
    id: "r1",
    direction: "agent",
    kind: "review",
    status: "answered",
    state: "approbation",
    title: "[Bot] Fix the login button",
    summary: "[Bot] Fix the login button",
    options: [],
    thread: [{ from: "agent", kind: "done", text: "shipped", at: "2026-01-01T00:00:00.000Z" }],
    reply: { decision: "approved", text: "ok" },
  };
  const core = Views.deriveCardCore(msg);
  assert.equal(core.sourceTag, "Bot");
  assert.match(core.sourceChip, /source-tag/);
  assert.match(core.shortTitle, /Fix the login button/);
  assert.ok(!core.shortTitle.includes("[Bot]"), "the source tag is stripped out of the short title");
  assert.equal(core.tail.kind, "done");
  assert.match(core.tail.snippet, /shipped/);
});

test("compact and sent views derive their subline from the same thread-tail classification (threadTail), one function instead of two", () => {
  const msg = {
    id: "u1",
    direction: "human",
    status: "open",
    state: "questions",
    title: "Something broke",
    thread: [{ from: "agent", kind: "question", text: "which environment?", at: "2026-01-01T00:00:00.000Z" }],
  };
  const tail = Views.threadTail(msg);
  assert.equal(tail.kind, "question");

  const compact = Views.deriveCompactView(msg);
  const sent = Views.deriveSentView(msg, true);
  // Same underlying snippet reaches both surfaces, even though each keeps its own
  // exact wording/markup (compact: terse "❓ X"; sent: "L'IA a besoin de toi : X").
  assert.match(compact.sub.text, /which environment\?/);
  assert.match(sent.sub, /which environment\?/);
  assert.equal(compact.sub.cls, "sub-question");
  assert.match(sent.sub, /ia-question/);
});

test("deriveCompactView: blocked badge + flag only when blockedBy is non-empty", () => {
  const base = { id: "u1", direction: "human", status: "open", state: "in_progress", title: "Do the thing" };
  const unblocked = Views.deriveCompactView(base, { blockedBy: [] });
  assert.equal(unblocked.blocked, false);
  assert.equal(unblocked.blockedBadge, "");

  const blocked = Views.deriveCompactView(base, { blockedBy: ["u167", "u171"] });
  assert.equal(blocked.blocked, true);
  // One independently clickable/navigable badge per blocker, not one badge
  // listing every id (finding: list/navigate ALL blockers).
  assert.match(blocked.blockedBadge, /data-blocker-id="u167"[^>]*>bloqu\S* par u167</);
  assert.match(blocked.blockedBadge, /data-blocker-id="u171"[^>]*>bloqu\S* par u171</);
});

test("deriveCompactView: priority chip shown on every card (p0-p3), absent treated as p2", () => {
  const base = { id: "u1", direction: "human", status: "open", state: "backlog", taskKind: "feedback", title: "T" };
  assert.match(Views.deriveCompactView(base).priorityChip, /chip-p2/);
  assert.match(Views.deriveCompactView(base).priorityChip, />p2</);
  assert.match(Views.deriveCompactView({ ...base, priority: 2 }).priorityChip, /chip-p2/);
  assert.match(Views.deriveCompactView({ ...base, priority: 1 }).priorityChip, /chip-p1/);
  assert.match(Views.deriveCompactView({ ...base, priority: 3 }).priorityChip, /chip-p3/);
  assert.match(Views.deriveCompactView({ ...base, priority: 0 }).priorityChip, /chip-p0/);
  assert.match(Views.deriveCompactView({ ...base, priority: 0 }).priorityChip, />p0</);
});

test("deriveCompactView: a change-request card gets the MCR chip label", () => {
  const msg = { id: "u1", direction: "human", status: "open", state: "backlog", taskKind: "change-request", title: "Add a feature" };
  const view = Views.deriveCompactView(msg);
  assert.match(view.chip, /chip-change-request/);
  assert.match(view.chip, />MCR</);
});

// --- Répondu subsection (awaitingAgent) -------------------------------------

test("deriveCompactView: an agent-direction awaiting card is grayed, has no action HTML, and carries a marker", () => {
  const msg = {
    id: "r1",
    direction: "agent",
    kind: "review",
    status: "answered",
    state: "landing",
    title: "Fix the login button",
    options: [],
    reply: { decision: "approved", text: "ok", optionChosen: null },
  };
  const view = Views.deriveCompactView(msg);
  assert.equal(view.awaitingAgent, true);
  assert.equal(view.actionsHTML, "");
  assert.match(view.marker, /Approuvé/);
  assert.match(view.sub.text, /ok/);
  assert.match(view.sub.text, /en attente de l'IA/);
});

test("deriveCompactView: a human-direction awaiting card marks a non-approval tail as '✓ toi'", () => {
  const msg = {
    id: "u1",
    direction: "human",
    status: "open",
    state: "in_progress",
    title: "Consignes",
    thread: [{ from: "human", text: "les royaumes favorisés gardent leur aide", at: "2026-01-01T00:00:00.000Z" }],
  };
  const view = Views.deriveCompactView(msg);
  assert.equal(view.awaitingAgent, true);
  assert.equal(view.actionsHTML, "");
  assert.match(view.marker, /✓ toi/);
  assert.doesNotMatch(view.marker, /Approuvé/);
  assert.match(view.sub.text, /royaumes favorisés/);
  assert.match(view.sub.text, /en attente de l'IA/);
});

test("deriveCompactView: a human-direction awaiting card marks '✓ Approuvé' only for an EXACT approval, never a longer comment that merely starts with it", () => {
  const exact = {
    id: "u8",
    direction: "human",
    status: "open",
    state: "in_progress",
    title: "T",
    thread: [{ from: "human", text: "Approuvé ✅", at: "2026-01-01T00:00:00.000Z" }],
  };
  assert.match(Views.deriveCompactView(exact).marker, /✓ Approuvé/);

  const bare = {
    ...exact,
    id: "u9",
    thread: [{ from: "human", text: "approuve", at: "2026-01-01T00:00:00.000Z" }],
  };
  assert.match(Views.deriveCompactView(bare).marker, /✓ Approuvé/);

  const longer = {
    ...exact,
    id: "u10",
    thread: [{ from: "human", text: "Approuvé, mais attention à la régression", at: "2026-01-01T00:00:00.000Z" }],
  };
  const view = Views.deriveCompactView(longer);
  assert.match(view.marker, /✓ toi/);
  assert.doesNotMatch(view.marker, /Approuvé/);
});

test("deriveCompactView: an awaiting card never gets a cancel button, even when it would otherwise read as undelivered", () => {
  // in_progress, not backlog: a backlog card is never awaitingAgent by rule.
  const msg = {
    id: "u2",
    direction: "human",
    status: "open",
    state: "in_progress",
    title: "T",
    thread: [{ from: "human", text: "hi", at: "2026-01-01T00:00:00.000Z" }],
  };
  const view = Views.deriveCompactView(msg);
  assert.equal(view.awaitingAgent, true);
  assert.equal(view.cancelBtn, "");
});

test("deriveCompactView: the cancel x shows only on backlog cards, never once a card left backlog", () => {
  const base = { id: "u20", direction: "human", status: "open", title: "T", thread: [] };
  assert.match(Views.deriveCompactView({ ...base, state: "backlog" }).cancelBtn, /cancel-sent/);
  for (const state of ["in_progress", "questions", "approbation", "landing", "closed"]) {
    assert.equal(Views.deriveCompactView({ ...base, id: `u20-${state}`, state }).cancelBtn, "", state);
  }
});

test("deriveCompactView: a closed card with a human tail is an ordinary closed card and keeps Testé ✓ Archiver; awaiting states keep no action at all", () => {
  // A closed card is never awaitingAgent (the agent's reaction to the approval
  // WAS the close) — but the human's archive action must survive regardless.
  const closedHumanTail = {
    id: "u11",
    direction: "human",
    status: "open",
    state: "closed",
    title: "T",
    thread: [{ from: "human", text: "ok", at: "2026-01-01T00:00:00.000Z" }],
  };
  const view = Views.deriveCompactView(closedHumanTail);
  assert.equal(view.awaitingAgent, false);
  assert.match(view.actionsHTML, /archive-link-btn/);
  assert.match(view.actionsHTML, /Testé ✓ Archiver/);

  const inProgressAwaiting = { ...closedHumanTail, id: "u12", state: "in_progress" };
  assert.equal(Views.deriveCompactView(inProgressAwaiting).awaitingAgent, true);
  assert.equal(Views.deriveCompactView(inProgressAwaiting).actionsHTML, "");
});

test("deriveCompactView: a card that isn't awaitingAgent keeps its normal action row", () => {
  const msg = { id: "r1", direction: "agent", kind: "review", status: "open", state: "approbation", title: "T", options: [] };
  const view = Views.deriveCompactView(msg);
  assert.equal(view.awaitingAgent, false);
  assert.equal(view.marker, "");
  assert.match(view.actionsHTML, /Approuver/);
});

test("deriveOverlayView switches body by direction and includes the state label", () => {
  const agentMsg = { id: "r1", direction: "agent", kind: "review", status: "open", state: "questions", title: "T", options: [], details: [], images: [], videos: [] };
  const view = Views.deriveOverlayView(agentMsg);
  assert.match(view.headerHTML, />questions</);
  assert.match(view.footerHTML, /reply-text/);

  const humanMsg = { id: "u1", direction: "human", state: "backlog", title: "T", images: [] };
  const humanView = Views.deriveOverlayView(humanMsg);
  assert.match(humanView.footerHTML, /comment-text/);
});

test("deriveOverlayView: header shows the blocked badge (all active blockers) and the priority chip, like the compact card", () => {
  const msg = { id: "u15", direction: "human", state: "in_progress", status: "open", title: "T", priority: 1, images: [] };
  const view = Views.deriveOverlayView(msg, { blockedBy: ["b1", "b2"] });
  assert.match(view.headerHTML, /data-blocker-id="b1"/);
  assert.match(view.headerHTML, /data-blocker-id="b2"/);
  assert.match(view.headerHTML, /chip-p1/);

  const unblocked = Views.deriveOverlayView({ ...msg, id: "u16" }, { blockedBy: [] });
  assert.doesNotMatch(unblocked.headerHTML, /blocked-badge/);
});

test("deriveOverlayView: a BACKLOG card shows the four-button priority selector instead of the pill, current level active (absent -> P2)", () => {
  const backlog = { id: "u30", direction: "human", state: "backlog", title: "T", images: [] };
  const view = Views.deriveOverlayView(backlog);
  assert.match(view.headerHTML, /id="overlayPrio"/);
  assert.match(view.headerHTML, /data-priority="2"[^>]*>P2</); // rendered as active below
  assert.match(view.headerHTML, /class="prio-set active chip-p2" data-priority="2"/);
  assert.doesNotMatch(view.headerHTML, /class="chip chip-prio chip-p2">p2</); // pill absent
  for (const n of [0, 1, 3]) assert.doesNotMatch(view.headerHTML, new RegExp(`prio-set active chip-p${n}`));

  const p0 = Views.deriveOverlayView({ ...backlog, id: "u31", priority: 0 });
  assert.match(p0.headerHTML, /class="prio-set active chip-p0" data-priority="0"/);
  assert.doesNotMatch(p0.headerHTML, /prio-set active chip-p2/);
});

test("deriveOverlayView: a non-backlog card keeps the plain priority pill, no selector", () => {
  const inProgress = { id: "u32", direction: "human", state: "in_progress", title: "T", images: [], priority: 1 };
  const view = Views.deriveOverlayView(inProgress);
  assert.match(view.headerHTML, /chip chip-prio chip-p1">p1</);
  assert.doesNotMatch(view.headerHTML, /overlayPrio/);
  assert.doesNotMatch(view.headerHTML, /prio-set/);
});

test("deriveOverlayView: header shows a Reopen affordance for a closed card (either direction), never for a live one", () => {
  const closedHuman = { id: "u20", direction: "human", state: "closed", title: "T", images: [] };
  assert.match(Views.deriveOverlayView(closedHuman).headerHTML, /id="overlayReopen"/);

  const closedAgent = { id: "r9", direction: "agent", kind: "review", status: "answered", state: "closed", title: "T", options: [], details: [], images: [], videos: [], reply: { decision: "approved" } };
  assert.match(Views.deriveOverlayView(closedAgent).headerHTML, /id="overlayReopen"/);

  const inProgress = { id: "u21", direction: "human", state: "in_progress", title: "T", images: [] };
  assert.doesNotMatch(Views.deriveOverlayView(inProgress).headerHTML, /overlayReopen/);
});

test("deriveOverlayView shows a Rétro block (rendered as markdown) when msg.retro exists, for both directions; omitted when absent", () => {
  const agentMsg = { id: "r2", direction: "agent", kind: "review", status: "answered", state: "landing", title: "T", options: [], details: [], images: [], videos: [], reply: { decision: "approved" }, retro: "friction: none" };
  const withRetro = Views.deriveOverlayView(agentMsg);
  assert.match(withRetro.bodyHTML, /Rétro/);
  assert.match(withRetro.bodyHTML, /friction: none/);

  const humanMsg = { id: "u17", direction: "human", state: "closed", title: "T", images: [], retro: "friction: none" };
  const humanWithRetro = Views.deriveOverlayView(humanMsg);
  assert.match(humanWithRetro.bodyHTML, /Rétro/);

  const noRetro = Views.deriveOverlayView({ ...humanMsg, id: "u18", retro: undefined });
  assert.doesNotMatch(noRetro.bodyHTML, /Rétro/);
});

// --- Agent-created cards: "Créée par l'IA" subline -------------------------

test("an agent-created card with no thread shows 'Créée par l'IA' in both compact and sent views", () => {
  const msg = { id: "u40", direction: "human", status: "open", state: "backlog", taskKind: "projet", createdBy: "agent", title: "Do X" };
  assert.equal(Views.deriveCompactView(msg).sub.text, "Créée par l'IA");
  assert.equal(Views.deriveSentView(msg, false).sub, "Créée par l'IA");
});

test("a human-created card (no createdBy) with no thread keeps the old delivery-state subline", () => {
  const acked = { id: "u41", direction: "human", status: "open", state: "backlog", taskKind: "feedback", title: "T", acknowledgedAt: "2026-01-01T00:00:00.000Z" };
  assert.match(Views.deriveCompactView(acked).sub.text, /Lu par l'IA/);
  assert.match(Views.deriveSentView(acked, false).sub, /Lu par l'IA/);

  const delivered = { id: "u42", direction: "human", status: "open", state: "backlog", taskKind: "feedback", title: "T", lastDeliveredAt: "2026-01-01T00:00:00.000Z" };
  assert.match(Views.deriveCompactView(delivered).sub.text, /Livré/);
  assert.match(Views.deriveSentView(delivered, false).sub, /Livré/);
});

test("a card WITH a thread tail shows the tail, never 'Créée par l'IA', regardless of createdBy", () => {
  const thread = [{ from: "human", text: "un commentaire", at: "2026-01-01T00:00:00.000Z" }];
  const agentMade = { id: "u43", direction: "human", status: "open", state: "backlog", taskKind: "projet", createdBy: "agent", title: "T", thread };
  assert.match(Views.deriveCompactView(agentMade).sub.text, /un commentaire/);
  assert.doesNotMatch(Views.deriveCompactView(agentMade).sub.text, /Créée par l'IA/);
  assert.match(Views.deriveSentView(agentMade, true).sub, /un commentaire/);
  assert.doesNotMatch(Views.deriveSentView(agentMade, true).sub, /Créée par l'IA/);
});

// --- Per-message memoization (inputsKey / caching) --------------------------

test("messageFingerprint changes for every field any surface renders — the staleness guard for the derive*View memoization caches", () => {
  const base = {
    id: "f1",
    direction: "agent",
    kind: "review",
    status: "open",
    state: "questions",
    priority: 2,
    taskKind: "feedback",
    title: "T",
    summary: "S",
    context: "ctx",
    project: "P",
    replyTo: null,
    options: ["a"],
    details: ["d"],
    blockedBy: ["x"],
    thread: [{ from: "agent", kind: "question", text: "q1", at: "2026-01-01T00:00:00.000Z" }],
    reply: { at: "2026-01-01T00:00:00.000Z" },
    lastDeliveredAt: "2026-01-01T00:00:00.000Z",
    acknowledgedAt: "2026-01-01T00:00:00.000Z",
    threadSeenAt: "2026-01-01T00:00:00.000Z",
    images: [{ path: "a.png" }],
    videos: [{ path: "b.mp4" }],
    retro: null,
  };
  const baseKey = Views.messageFingerprint(base);

  const mutations = {
    direction: "human",
    kind: "note",
    state: "approbation",
    status: "answered",
    priority: 1,
    taskKind: "change-request",
    agent: { vendor: "codex", model: "GPT-5.4" },
    title: "T2",
    summary: "S2",
    context: "ctx2",
    project: "P2",
    replyTo: "other",
    options: ["b"],
    details: ["d2"],
    blockedBy: ["y"],
    acknowledgedAt: "2026-02-01T00:00:00.000Z",
    threadSeenAt: "2026-02-01T00:00:00.000Z",
    images: [{ path: "c.png" }],
    videos: [{ path: "d.mp4" }],
    retro: "some retro text",
  };
  for (const [field, value] of Object.entries(mutations)) {
    const key = Views.messageFingerprint({ ...base, [field]: value });
    assert.notEqual(key, baseKey, `mutating "${field}" must change inputsKey`);
  }

  // A new thread entry, or the last entry's own at/from/kind, must change it.
  assert.notEqual(
    Views.messageFingerprint({ ...base, thread: [...base.thread, { from: "human", text: "r", at: "2026-01-02T00:00:00.000Z" }] }),
    baseKey,
    "a new thread entry must change inputsKey"
  );
  assert.notEqual(
    Views.messageFingerprint({ ...base, thread: [{ ...base.thread[0], kind: "done" }] }),
    baseKey,
    "the last thread entry's own kind must change inputsKey"
  );

  assert.notEqual(
    Views.messageFingerprint({ ...base, reply: { at: "2026-03-01T00:00:00.000Z" } }),
    baseKey,
    "reply.at must change inputsKey"
  );

  // Anti-churn: server/store.js's peekDeliverable() restamps the RAW
  // lastDeliveredAt on every single agent poll — only Boolean(lastDeliveredAt)
  // may affect inputsKey, never the raw timestamp, or the memoization below
  // would recompute on every poll (the exact perf problem it exists to fix).
  assert.equal(
    Views.messageFingerprint({ ...base, lastDeliveredAt: "2026-05-01T00:00:00.000Z" }),
    baseKey,
    "raw lastDeliveredAt timestamp churn must not affect inputsKey"
  );
  assert.notEqual(
    Views.messageFingerprint({ ...base, lastDeliveredAt: null }),
    baseKey,
    "lastDeliveredAt presence flipping must change inputsKey"
  );

  // `extra`: caller-supplied bits no derive function can read off msg itself.
  assert.notEqual(Views.messageFingerprint(base, { blockedNow: ["z"] }), baseKey, "blockedNow must change inputsKey");
  assert.notEqual(Views.messageFingerprint(base, { pendingCounts: [1, 0, 0] }), baseKey, "pendingCounts must change inputsKey");
  assert.notEqual(Views.messageFingerprint(base, { delivered: true }), baseKey, "delivered must change inputsKey");
});

test("deriveCompactView memoizes: an unchanged msg reuses the cached view without re-parsing markdown; a changed rendered field forces a fresh parse", () => {
  let parseCalls = 0;
  const realParse = global.marked.parse;
  global.marked.parse = (...args) => {
    parseCalls++;
    return realParse(...args);
  };
  try {
    const msg = {
      id: "memo1",
      direction: "agent",
      kind: "review",
      status: "open",
      state: "in_progress",
      title: "T",
      options: [],
      context: "hello world",
    };
    const v1 = Views.deriveCompactView(msg);
    const callsAfterFirst = parseCalls;
    assert.ok(callsAfterFirst > 0, "the first call must render the context markdown");

    const v2 = Views.deriveCompactView({ ...msg });
    assert.equal(parseCalls, callsAfterFirst, "an unchanged msg (same id, same fingerprint) must not re-parse markdown");
    assert.equal(v2, v1, "an unchanged msg returns the exact cached view object");

    Views.deriveCompactView({ ...msg, context: "different" });
    assert.ok(parseCalls > callsAfterFirst, "a changed rendered field must force a fresh parse");
  } finally {
    global.marked.parse = realParse;
  }
});

test("deriveCompactView: a blocked card that awaits the human's input keeps the badge but is not dimmed", () => {
  const question = { id: "u1", direction: "human", status: "open", state: "questions", title: "Q", thread: [{ from: "agent", kind: "question", text: "which one?" }] };
  const view = Views.deriveCompactView(question, { blockedBy: ["u9"] });
  assert.equal(view.blocked, true);
  assert.equal(view.dimmed, false);
  assert.match(view.blockedBadge, /u9/);

  // Approval round-trip as the store produces it: the agent's "done" lands the card in
  // approbation (awaits the human), the human's "Approuvé" leaves state untouched but
  // hands the card back to the agent, so dimming resumes.
  const awaitingApproval = { ...question, id: "u2", state: "approbation", thread: [{ from: "agent", kind: "done", text: "shipped" }] };
  assert.equal(Views.deriveCompactView(awaitingApproval, { blockedBy: ["u9"] }).dimmed, false);
  const approved = { ...awaitingApproval, id: "u3", thread: [...awaitingApproval.thread, { from: "human", text: "Approuvé" }] };
  assert.equal(Views.deriveCompactView(approved, { blockedBy: ["u9"] }).dimmed, true);

  const working = { ...question, id: "u4", state: "in_progress" };
  assert.equal(Views.deriveCompactView(working, { blockedBy: ["u9"] }).dimmed, true);
  assert.equal(Views.deriveCompactView(working, { blockedBy: [] }).dimmed, false);
});

test("deriveCompactView: agent mark with vendor icon and model/effort tooltip; none without a declared agent", () => {
  const base = { id: "u1", direction: "human", status: "open", state: "in_progress", title: "T" };
  assert.equal(Views.deriveCompactView(base).agentMark, "");
  const view = Views.deriveCompactView({ ...base, agent: { vendor: "claude", model: "Fable 5.1", effort: "max" } });
  assert.match(view.agentMark, /class="agent-mark"/);
  assert.match(view.agentMark, /src="agents\/claude\.svg"/);
  assert.match(view.agentMark, /data-tip="Claude · Fable 5\.1&#10;Effort : max"/);
  assert.doesNotMatch(view.agentMark, /title=/, "the native tooltip is not shown by Electron; a CSS one replaces it");
  const noEffort = Views.deriveCompactView({ ...base, id: "u2", agent: { vendor: "codex", model: "GPT-5.4" } });
  assert.match(noEffort.agentMark, /src="agents\/codex\.png"/);
  assert.match(noEffort.agentMark, /data-tip="Codex · GPT-5\.4"/);
  // Changing the agent must not be hidden by the memo cache.
  const changed = Views.deriveCompactView({ ...base, agent: { vendor: "antigravity", model: "Gemini 3.1 Pro", effort: "medium" } });
  assert.match(changed.agentMark, /antigravity\.png/);
  // Unknown vendors draw nothing, prototype names included (hand-edited data).
  assert.equal(Views.deriveCompactView({ ...base, id: "u3", agent: { vendor: "constructor", model: "x" } }).agentMark, "");
});

test("priorityChipHTML: the pill carries the chip-prio class the 22px gutter is styled on", () => {
  const base = { id: "u1", direction: "human", status: "open", state: "backlog", title: "T" };
  assert.match(Views.deriveCompactView(base).priorityChip, /class="chip chip-prio chip-p2"/);
});

test("deriveCompactView: compact cards no longer carry the colored dot", () => {
  const base = { id: "u1", direction: "human", status: "open", state: "in_progress", title: "T", taskKind: "feedback" };
  assert.equal(Views.deriveCompactView(base).dot, undefined);
});

test("imagesHTML: label and caption ride on the thumb as alt and title, escaped; absent ones leave no attribute", () => {
  const html = Views.imagesHTML([{ path: "C:/a.png", label: 'Avant "v1"', caption: "Notre <village>" }, { path: "C:/b.png" }], "r1");
  assert.match(html, /alt="Avant &quot;v1&quot;"/);
  assert.match(html, /title="Notre &lt;village&gt;"/);
  assert.equal((html.match(/alt=/g) || []).length, 1);
  assert.equal((html.match(/title=/g) || []).length, 1);
});

test("deriveCompactView: tags render as a dim word list for the grey line, never on the title line; none without tags", () => {
  const base = { id: "u1", direction: "human", status: "open", state: "backlog", title: "T" };
  assert.equal(Views.deriveCompactView(base).tagNote, "");
  const view = Views.deriveCompactView({ ...base, tags: ["linux", "3c-unity"] });
  assert.equal(view.tagNote, '<span class="ccard-tags">linux · 3c-unity</span>');
  assert.equal(view.tagChips, undefined);
  // Tags are part of the memo key: same id, new tags, new note.
  assert.match(Views.deriveCompactView({ ...base, tags: ["mac"] }).tagNote, />mac</);
  // The overlay header keeps one chip per tag.
  const overlay = Views.deriveOverlayView({ ...base, state: "in_progress", tags: ["mac"] });
  assert.match(overlay.headerHTML, /<span class="chip chip-tag">mac<\/span>/);
});

test("imagesHTML: a video attachment renders as a player, not a broken <img>; the mini thumb skips it", () => {
  const html = Views.imagesHTML([{ path: "C:/u/clip.mp4" }, { path: "C:/u/shot.png" }], "u1");
  assert.match(html, /<video class="thumb-video" src="\/api\/image\?path=C%3A%2Fu%2Fclip\.mp4" controls preload="metadata"><\/video>/);
  assert.match(html, /<img src="\/api\/image\?path=C%3A%2Fu%2Fshot\.png" class="thumb"/);
  const view = Views.deriveCompactView({ id: "u1", direction: "human", status: "open", state: "backlog", title: "T", images: [{ path: "C:/u/clip.mp4" }] });
  assert.equal(view.miniThumb, "");
});

test("overlay header shows the card id", () => {
  const view = Views.deriveOverlayView({ id: "u119", direction: "human", status: "open", state: "in_progress", title: "T" });
  assert.match(view.headerHTML, /<span class="overlay-id">u119<\/span>/);
});

test("columnCountTexts: badge is active + Répondu, empty when zero, Répondu count scoped", () => {
  assert.deepEqual(Views.columnCountTexts(50, 0), { total: "50", answered: "" });
  assert.deepEqual(Views.columnCountTexts(48, 2), { total: "50", answered: "2" });
  assert.deepEqual(Views.columnCountTexts(0, 0), { total: "", answered: "" });
});

const OWNER_QUESTION = "Question : Valides-tu cet affichage ?\nA : Garder cet affichage.\nB : Garder le précédent.\nRecommandation : A pour sa lisibilité.\nConséquence : Le prochain écran utilise cet affichage.";

test("Questions puts one decision and choices before all twenty retained technical replies", () => {
  const thread = Array.from({ length: 20 }, (_, i) => ({ from: "agent", kind: "update", text: `Technical note ${i + 1}`, at: `2026-10-10T12:${String(i).padStart(2, "0")}:00Z` }));
  thread.push({ from: "agent", kind: "question", text: OWNER_QUESTION, at: "2026-10-10T13:00:00Z" });
  const card = { id: "owner-decision-fixture", direction: "human", state: "questions", status: "open", title: "Technical title", context: "Technical description", thread };
  const view = Views.deriveOverlayView(card);
  assert.match(view.headerHTML, /Valides-tu cet affichage/);
  assert.ok(view.bodyHTML.indexOf('class="owner-decision"') < view.bodyHTML.indexOf('class="question-details"'));
  assert.match(view.bodyHTML, /question-option/);
  assert.match(view.bodyHTML, /Recommandation/);
  assert.match(view.bodyHTML, /Conséquence/);
  assert.doesNotMatch(view.bodyHTML, /<details class="question-details" open/);
  for (let i = 1; i <= 20; i++) assert.ok(view.bodyHTML.includes(`Technical note ${i}`));
  assert.match(view.bodyHTML, /Technical description/);
  assert.match(Views.deriveCompactView(card).title, /Valides-tu cet affichage/);
});
test("malformed historical Questions displays missing decision without inventing answers", () => {
  const view = Views.deriveOverlayView({ id: "legacy-progress", direction: "human", state: "questions", title: "Investigating", thread: [{ from: "agent", kind: "question", text: "Je compare les erreurs." }] });
  assert.match(view.bodyHTML, /Aucune décision précise/);
  assert.doesNotMatch(view.bodyHTML, /question-option/);
  assert.match(view.bodyHTML, /Je compare les erreurs/);
});

test("« Cartes supprimées » lists the last 30 days of deleted cards, newest first, escaped, each with Restaurer", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const day = 86400000;
  const rows = Views.deletedRowsHTML([
    { id: "u1", title: "Old", deletedAt: new Date(now - 31 * day).toISOString() },
    { id: "u2", title: "<b>Older</b>", deletedAt: new Date(now - 29 * day).toISOString() },
    { id: "u3", title: "Newest", deletedAt: new Date(now - 60000).toISOString() },
  ], now);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /data-deleted-id="u3".*Newest.*<button class="restore-btn">Restaurer<\/button>/);
  assert.match(rows[1], /data-deleted-id="u2".*&lt;b&gt;Older&lt;\/b&gt;/);
});
