"use strict";
// Sets REVIEW_BOARD_DATA_DIR to a temp dir BEFORE requiring store, so the real
// data/messages.json is never touched by this suite.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Lifecycle = require("../shared/lifecycle");
const QUESTION = "Question : Valides-tu cet affichage ?\nA : Garder cet affichage.\nB : Garder le précédent.\nRecommandation : A pour sa lisibilité.\nConséquence : Le prochain écran utilise cet affichage.";
const AGENT = { vendor: "claude", model: "Fable 5.1", effort: "max" };

function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-test-"));
  process.env.REVIEW_BOARD_DATA_DIR = dir;
  delete require.cache[require.resolve("../server/store")];
  return { store: require("../server/store"), dir };
}

test("createTask requires an explicit work tag for every task kind before any mutation", () => {
  const { store, dir } = freshStore();
  for (const taskKind of [undefined, "projet", "feedback", "change-request"]) {
    for (const tags of [undefined, [], ["linux", "3c-unity"], [" ", "unknown"]]) {
      assert.throws(() => store.createTask({ title: "Unclassified", taskKind, tags }),
        /^Error: Work tag required: choose unity, unity-free or koh2$/);
      assert.deepEqual(store.list(), []);
      assert.equal(fs.existsSync(path.join(dir, "messages.json")), false);
    }
  }
  assert.equal(store.createTask({ title: "First accepted", tags: ["unity"] }).id, "u1");
});

test("createTask accepts each normalized work tag for every task kind and persists it", () => {
  const { store, dir } = freshStore();
  for (const taskKind of [undefined, "projet", "feedback", "change-request"]) {
    for (const tag of ["unity", "unity-free", "koh2"]) {
      const card = store.createTask({ title: "Classified", taskKind, tags: ["linux", ` ${tag.toUpperCase()} `, tag] });
      assert.equal(card.taskKind, taskKind ?? "projet");
      assert.deepEqual(card.tags, ["linux", tag]);
    }
  }
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "messages.json"), "utf8"));
  assert.deepEqual(saved.messages.map((card) => card.tags), store.list().map((card) => card.tags));
});

test("legacy unclassified cards load unchanged and can still replace or clear tags", () => {
  const { dir } = freshStore();
  const legacy = { id: "u1", direction: "human", kind: "message", taskKind: "projet",
    title: "Legacy", state: "backlog", status: "open", thread: [] };
  const archived = { ...legacy, id: "u2", state: "closed", tags: ["linux"] };
  fs.writeFileSync(path.join(dir, "messages.json"), JSON.stringify({
    nextHumanId: 3, nextAgentId: 1, messages: [legacy], history: [archived], pendingUnblockNotices: [],
  }));
  delete require.cache[require.resolve("../server/store")];
  const store = require("../server/store");
  assert.deepEqual(store.list(), [legacy]);
  assert.deepEqual(store.history(), [archived]);
  store.moveTask("u1", "backlog", null, { actor: "agent", tags: ["linux"] });
  assert.deepEqual(store.list()[0].tags, ["linux"]);
  store.moveTask("u1", "backlog", null, { actor: "agent", tags: [] });
  assert.equal(store.list()[0].tags, undefined);
  assert.deepEqual(store.history(), [archived]);
});

test("createTask feedback shares the human-feedback shape and is deliverable; invalid kinds create nothing", () => {
  const { store } = freshStore();
  const own = store.addHumanMessage("PL feedback", []);
  const context = "Player crash. [Save](/api/file?path=save.tc)";
  const task = store.createTask({ tags: ["unity-free"], title: "Player feedback", context, taskKind: "feedback", project: "Three Crowns" });
  for (const key of ["taskKind", "direction", "kind", "state", "status", "replyTo"]) assert.equal(task[key], own[key], key);
  assert.equal(task.context, context);
  assert.ok(store.peekDeliverable().some((m) => m.id === task.id));
  assert.throws(() => store.createTask({ tags: ["unity-free"], title: "Invalid", taskKind: "unknown" }), /Invalid taskKind/);
  assert.equal(store.list().length, 2);
});

test("addAgentMessage assigns r-ids, addHumanMessage assigns u-ids", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this" });
  const a2 = store.addAgentMessage({ title: "Review that" });
  const h1 = store.addHumanMessage("hello", []);
  assert.equal(a1.id, "r1");
  assert.equal(a2.id, "r2");
  assert.equal(h1.id, "u1");
});

test("addAgentMessage ingests a locally-reachable image/video into the data dir's uploads/", () => {
  const { store, dir } = freshStore();
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-src-"));
  const srcImg = path.join(srcDir, "shot.png");
  fs.writeFileSync(srcImg, "fake-png-bytes");
  const srcVid = path.join(srcDir, "clip.mp4");
  fs.writeFileSync(srcVid, "fake-mp4-bytes");

  const msg = store.addAgentMessage({ title: "Review this", images: [{ path: srcImg }], videos: [{ path: srcVid }] });

  const uploadsDir = path.join(dir, "uploads");
  assert.equal(path.dirname(msg.images[0].path), uploadsDir);
  assert.notEqual(msg.images[0].path, srcImg);
  assert.equal(fs.readFileSync(msg.images[0].path, "utf8"), "fake-png-bytes");
  assert.equal(path.dirname(msg.videos[0].path), uploadsDir);
  assert.equal(fs.readFileSync(msg.videos[0].path, "utf8"), "fake-mp4-bytes");
});

test("addAgentMessage keeps a non-existent (remote-machine) attachment path verbatim", () => {
  const { store } = freshStore();
  const missing = "Z:\\nonexistent\\scratch\\shot.png";
  const msg = store.addAgentMessage({ title: "Review this", images: [{ path: missing }] });
  assert.equal(msg.images[0].path, missing);
});

test("reply marks the message answered", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this" });
  const replied = store.reply(a1.id, { text: "looks good" });
  assert.equal(replied.status, "answered");
  assert.equal(replied.reply.text, "looks good");
});

test("reply throws when called on a human message (only an agent message can be replied to)", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("hi", []);
  assert.throws(() => store.reply(h1.id, { text: "x" }));
});

test("agentReply throws when called on an agent message (only a human message can be agent-replied to)", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this" });
  assert.throws(() => store.agentReply(a1.id, "x"));
});

test("save() is atomic — no .tmp file lingers after a write", () => {
  const { store, dir } = freshStore();
  store.addAgentMessage({ title: "Review this" });
  assert.ok(!fs.existsSync(path.join(dir, "messages.json.tmp")));
  assert.ok(fs.existsSync(path.join(dir, "messages.json")));
});

test("load() backs up a corrupt data file instead of silently discarding it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-test-"));
  fs.writeFileSync(path.join(dir, "messages.json"), "{not valid json");
  process.env.REVIEW_BOARD_DATA_DIR = dir;
  delete require.cache[require.resolve("../server/store")];
  const originalConsoleError = console.error;
  console.error = () => {};
  let store;
  try {
    store = require("../server/store");
  } finally {
    console.error = originalConsoleError;
  }
  assert.deepEqual(store.list(), []);
  assert.deepEqual(store.history(), []);
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith("messages.json.corrupt-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), "{not valid json");
});

test("uniqueUploadName returns the plain path when free, and -1/-2 suffixes on collision", () => {
  const { store, dir } = freshStore();
  const uploads = path.join(dir, "uploads");
  fs.mkdirSync(uploads, { recursive: true });
  const first = store.uniqueUploadName(uploads, "shot.png");
  assert.equal(first, path.join(uploads, "shot.png"));
  fs.writeFileSync(first, "a");
  const second = store.uniqueUploadName(uploads, "shot.png");
  assert.equal(second, path.join(uploads, "shot-1.png"));
  fs.writeFileSync(second, "b");
  const third = store.uniqueUploadName(uploads, "shot.png");
  assert.equal(third, path.join(uploads, "shot-2.png"));
});

test("peekDeliverable returns answered-agent + open-human items and is at-least-once (non-destructive)", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this" });
  store.reply(a1.id, { text: "ok" });
  const h1 = store.addHumanMessage("a question", []);
  const a2 = store.addAgentMessage({ title: "Still open, not answered" });

  const first = store.peekDeliverable();
  const ids = first.map((m) => m.id).sort();
  assert.deepEqual(ids, [a1.id, h1.id].sort());
  assert.ok(!ids.includes(a2.id), "an open (unanswered) agent message must not be deliverable");
  for (const m of first) assert.ok(m.lastDeliveredAt, "peek stamps lastDeliveredAt");

  // THE regression: calling peekDeliverable again must return the same items —
  // it must never remove them from the live queue.
  const second = store.peekDeliverable();
  assert.deepEqual(second.map((m) => m.id).sort(), ids);
});

test("acknowledge keeps an active-state agent card (and a human message) in the live queue, stamped so redelivery stops", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this" });
  store.reply(a1.id, { text: "ok" }); // -> state in_progress: active, not closed
  const h1 = store.addHumanMessage("a question", []);

  const count = store.acknowledge([a1.id, h1.id]);
  assert.equal(count, 2);
  assert.deepEqual(store.peekDeliverable(), [], "acknowledged items must not be re-delivered");
  assert.equal(store.history().length, 0, "an active-state agent card must stay on the board, not retire to history");

  const stillAgent = store.list().find((m) => m.id === a1.id);
  assert.ok(stillAgent, "agent card stays in its column after ack");
  assert.equal(stillAgent.state, "in_progress");
  assert.ok(stillAgent.acknowledgedAt);
  assert.ok(stillAgent.readAt);

  const stillHuman = store.list().find((m) => m.id === h1.id);
  assert.ok(stillHuman, "human message stays in the live queue after ack");
  assert.equal(stillHuman.status, "open");
  assert.ok(stillHuman.acknowledgedAt);
  assert.ok(stillHuman.readAt);
});

test("acknowledge still retires a replyTo delivery-vehicle message regardless of state", () => {
  const { store } = freshStore();
  const vehicle = store.addHumanMessage("approved", [], "r1");
  const count = store.acknowledge([vehicle.id]);
  assert.equal(count, 1);
  assert.equal(store.list().find((m) => m.id === vehicle.id), undefined);
  assert.ok(store.history().find((m) => m.id === vehicle.id));
});

test("acknowledge of a non-deliverable id is a no-op", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Still open" }); // not answered -> not deliverable
  const count = store.acknowledge([a1.id]);
  assert.equal(count, 0);
  assert.equal(store.list().length, 1);
  assert.equal(store.history().length, 0);
});

test("withdraw removes a message entirely", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this" });
  const removed = store.withdraw([a1.id]);
  assert.equal(removed, 1);
  assert.equal(store.list().length, 0);
});

test("history() returns acknowledged agent replies once their card's state is closed", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this" });
  store.reply(a1.id, { text: "ok" });
  // moveTask(..., "closed") itself stamps acknowledgedAt (see its own test below), so
  // to exercise acknowledge()'s closed-state retirement rule in isolation, set state
  // directly here — simulating a card whose closed state predates that stamp (e.g.
  // pre-existing data written by an older version).
  store.list().find((m) => m.id === a1.id).state = "closed";
  store.acknowledge([a1.id]);
  assert.equal(store.history().length, 1);
  assert.equal(store.history()[0].id, a1.id);
});

test("agentReply appends a thread entry to a human message without moving it", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  const updated = store.agentReply(h1.id, "fixed in abc123");
  assert.equal(updated.thread.length, 1);
  assert.equal(updated.thread[0].from, "agent");
  assert.equal(updated.thread[0].text, "fixed in abc123");
  assert.ok(updated.thread[0].at);
  assert.equal(store.list().find((m) => m.id === h1.id).thread.length, 1);
});

test("agentReply defaults kind to 'update'", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  const updated = store.agentReply(h1.id, "still working on it");
  assert.equal(updated.thread[0].kind, "update");
});

test("agentReply stores an explicit kind", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  const updated = store.agentReply(h1.id, QUESTION, "question");
  assert.equal(updated.thread[0].kind, "question");
});

test("agentReply throws on an unknown id", () => {
  const { store } = freshStore();
  assert.throws(() => store.agentReply("u999", "x"));
});

test("agentReply applies stateAfterAgentReply itself: question -> questions, done -> landing, update -> unchanged", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []); // state: backlog
  store.agentReply(h1.id, "still on it", "update");
  assert.equal(store.list().find((m) => m.id === h1.id).state, "backlog", "kind update must not move the card");
  store.agentReply(h1.id, QUESTION, "question");
  assert.equal(store.list().find((m) => m.id === h1.id).state, "questions");
  store.agentReply(h1.id, "fixed, ready for review", "done");
  assert.equal(store.list().find((m) => m.id === h1.id).state, "landing");
});

test("agentReply kind 'done' with a retro opt stores it on the card; other kinds ignore it", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  store.agentReply(h1.id, "still on it", "update", { retro: "should be ignored" });
  assert.equal(store.list().find((m) => m.id === h1.id).retro, undefined);
  const updated = store.agentReply(h1.id, "fixed, ready for review", "done", { retro: "Friction: none. Gaps: none. Different: none." });
  assert.equal(updated.retro, "Friction: none. Gaps: none. Different: none.");
  assert.equal(store.list().find((m) => m.id === h1.id).retro, "Friction: none. Gaps: none. Different: none.");
});

test("setRetro attaches a retro to any live card, independent of agentReply", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this", kind: "review" });
  const updated = store.setRetro(a1.id, "late-attached retro");
  assert.equal(updated.retro, "late-attached retro");
  assert.equal(store.list().find((m) => m.id === a1.id).retro, "late-attached retro");
});

test("setRetro throws on an unknown id", () => {
  const { store } = freshStore();
  assert.throws(() => store.setRetro("u999", "x"));
});

test("a retro survives archive() untouched (archive copies the whole message)", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  store.agentReply(h1.id, "fixed, ready for review", "done", { retro: "friction: none" });
  store.archive(h1.id);
  const hist = store.history();
  assert.equal(hist.find((m) => m.id === h1.id).retro, "friction: none");
});

// --- retro append semantics (mergeRetro, shared by agentReply's done-path and setRetro) --

test("two 'done' rounds accumulate both retro texts in order, separated", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  store.agentReply(h1.id, "round 1", "done", { retro: "first retro" });
  store.agentReply(h1.id, "round 2", "done", { retro: "second retro" });
  assert.equal(store.list().find((m) => m.id === h1.id).retro, "first retro\n\n---\n\nsecond retro");
});

test("a retried 'done' with an identical retro does not duplicate it", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  store.agentReply(h1.id, "round 1", "done", { retro: "same retro" });
  store.agentReply(h1.id, "round 1, retried", "done", { retro: "same retro" });
  assert.equal(store.list().find((m) => m.id === h1.id).retro, "same retro");
});

test("setRetro at close time appends onto a retro the card already has, instead of replacing it", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  store.agentReply(h1.id, "done, proof attached", "done", { retro: "done-time retro" });
  const updated = store.setRetro(h1.id, "close-time retro");
  assert.equal(updated.retro, "done-time retro\n\n---\n\nclose-time retro");
});

test("markThreadSeen stamps threadSeenAt", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  const updated = store.markThreadSeen(h1.id);
  assert.ok(updated.threadSeenAt);
  assert.equal(store.list().find((m) => m.id === h1.id).threadSeenAt, updated.threadSeenAt);
});

test("markThreadSeen throws on an unknown id", () => {
  const { store } = freshStore();
  assert.throws(() => store.markThreadSeen("u999"));
});

test("archive moves a human message to history regardless of read state, stamping archivedAt not deliveredAt when it was never delivered", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  store.archive(h1.id);
  assert.equal(store.list().find((m) => m.id === h1.id), undefined);
  const hist = store.history();
  assert.equal(hist.length, 1);
  assert.equal(hist[0].id, h1.id);
  assert.ok(hist[0].archivedAt);
  assert.ok(!hist[0].deliveredAt, "never peeked/delivered, so deliveredAt must not be set");
});

test("archive stamps deliveredAt (in addition to archivedAt) when the message had been delivered", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  store.peekDeliverable(); // delivers it, stamping lastDeliveredAt
  store.archive(h1.id);
  const hist = store.history();
  assert.ok(hist[0].archivedAt);
  assert.ok(hist[0].deliveredAt);
});

test("archive works on any live card (agent included); only an unknown id throws", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this" });
  const archived = store.archive(a1.id);
  assert.equal(archived.id, a1.id);
  assert.equal(store.list().find((m) => m.id === a1.id), undefined);
  assert.ok(store.history().find((m) => m.id === a1.id).archivedAt);

  assert.throws(() => store.archive("u999"));
});

test("close_issue flow: a final agentReply note followed by archive lands the note in history with archivedAt", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  store.agentReply(h1.id, "fixed and delivered in abc123");
  store.archive(h1.id);
  assert.equal(store.list().find((m) => m.id === h1.id), undefined);
  const hist = store.history();
  assert.equal(hist.length, 1);
  assert.ok(hist[0].archivedAt);
  assert.equal(hist[0].thread.at(-1).text, "fixed and delivered in abc123");
});

test("state survives a save/reload round-trip", () => {
  const { store, dir } = freshStore();
  store.addAgentMessage({ title: "Review this" });
  store.addHumanMessage("hi", []);

  // Force a fresh require against the same data dir, as a new process would see it.
  delete require.cache[require.resolve("../server/store")];
  process.env.REVIEW_BOARD_DATA_DIR = dir;
  const reloaded = require("../server/store");
  assert.equal(reloaded.list().length, 2);
  const ids = reloaded.list().map((m) => m.id).sort();
  assert.deepEqual(ids, ["r1", "u1"]);
});

test("loading a state file without a history key does not crash (back-compat)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-test-"));
  fs.writeFileSync(
    path.join(dir, "messages.json"),
    JSON.stringify({ nextAgentId: 2, nextHumanId: 1, messages: [] })
  );
  process.env.REVIEW_BOARD_DATA_DIR = dir;
  delete require.cache[require.resolve("../server/store")];
  const store = require("../server/store");
  assert.deepEqual(store.history(), []);
});

// --- kanban state ---------------------------------------------------------

test("addHumanMessage assigns state backlog + taskKind feedback, but a replyTo vehicle gets neither", () => {
  const { store } = freshStore();
  const filed = store.addHumanMessage("bug report", []);
  assert.equal(filed.state, "backlog");
  assert.equal(filed.taskKind, "feedback");

  const vehicle = store.addHumanMessage("approved", [], "r1");
  assert.equal(vehicle.state, undefined);
  assert.equal(vehicle.taskKind, undefined);
});

test("createTask project priority defaults persist without changing explicit levels or feedback", () => {
  const { store } = freshStore();
  for (const priority of [undefined, 0, 1, 2, 3]) {
    const task = store.createTask({ tags: ["unity-free"], title: "Project priority", priority });
    assert.equal(task.priority, priority ?? 2);
  }
  const feedback = store.createTask({ tags: ["unity-free"], title: "Player report", taskKind: "feedback" });
  assert.equal(feedback.priority, undefined);
  delete require.cache[require.resolve("../server/store")];
  const reloaded = require("../server/store");
  assert.deepEqual(reloaded.list().map((m) => m.priority), [2, 0, 1, 2, 3, undefined]);
});

test("createTask files an agent-originated project task as a human-shaped card", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Refactor the thing", project: "review-board" });
  assert.ok(task.id.startsWith("u"));
  assert.equal(task.direction, "human");
  assert.equal(task.createdBy, "agent");
  assert.equal(task.taskKind, "projet");
  assert.equal(task.state, "backlog");
  assert.deepEqual(task.thread, []);
});

test("addAgentMessage maps kind to an initial state: question -> questions, note -> in_progress, review -> approbation", () => {
  const { store } = freshStore();
  assert.equal(store.addAgentMessage({ title: "Display choice", context: QUESTION, kind: "question" }).state, "questions");
  assert.equal(store.addAgentMessage({ title: "n", kind: "note" }).state, "in_progress");
  assert.equal(store.addAgentMessage({ title: "r", kind: "review" }).state, "approbation");
});

test("reply() moves the card per decision: approved -> landing, otherwise in_progress", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this", kind: "review" });
  assert.equal(store.reply(a1.id, { text: "ok", decision: "approved" }).state, "landing");
  const a2 = store.addAgentMessage({ title: "Another", kind: "review" });
  assert.equal(store.reply(a2.id, { text: "fix it", decision: "iteration" }).state, "in_progress");
});

test("moveTask validates the state, moves the card, and optionally drops a thread note", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" });
  const moved = store.moveTask(task.id, "in_progress", "started working on it");
  assert.equal(moved.state, "in_progress");
  assert.equal(moved.thread.length, 1);
  assert.equal(moved.thread[0].text, "started working on it");
  assert.equal(moved.thread[0].from, "agent");
});

test("moveTask stamps startedAt on entry into in_progress only, so the card shows how long it has run", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" });
  assert.equal(task.startedAt, undefined);
  const first = store.moveTask(task.id, "in_progress").startedAt;
  assert.ok(first);
  assert.equal(store.moveTask(task.id, "in_progress").startedAt, first, "a re-move within in_progress keeps the clock");
  store.moveTask(task.id, "questions", QUESTION);
  assert.equal(store.moveTask(task.id, "questions", QUESTION).startedAt, first, "leaving in_progress does not restamp");
});

test("moveTask stamps stateSince when the state changes, not on a re-move", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" });
  assert.equal(task.stateSince, undefined, "a new backlog card is timed from createdAt");
  const entered = store.moveTask(task.id, "in_progress").stateSince;
  assert.ok(entered);
  assert.equal(store.moveTask(task.id, "in_progress").stateSince, entered);
});

test("moveTask throws on an unknown id or an unknown state", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" });
  assert.throws(() => store.moveTask("u999", "in_progress"));
  assert.throws(() => store.moveTask(task.id, "not-a-real-state"));
});

test("moveTask to closed stamps acknowledgedAt/readAt if absent (stopping redelivery) but does not overwrite existing stamps", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this" });
  store.reply(a1.id, { text: "ok", decision: "approved" }); // -> landing, status answered
  store.moveTask(a1.id, "closed");
  const closed = store.list().find((m) => m.id === a1.id);
  assert.ok(closed.acknowledgedAt);
  assert.ok(closed.readAt);
  assert.deepEqual(store.peekDeliverable(), [], "closing stops redelivery even without an explicit acknowledge");

  const before = closed.acknowledgedAt;
  store.moveTask(a1.id, "closed", "re-closed, no-op note");
  assert.equal(store.list().find((m) => m.id === a1.id).acknowledgedAt, before, "must not overwrite an existing acknowledgedAt");
});

test("reply() does not move state backward out of closed or landing, but still records the reply", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this", kind: "review" });
  store.moveTask(a1.id, "closed");
  const replied = store.reply(a1.id, { text: "still fine", decision: "iteration" });
  assert.equal(replied.state, "closed", "must not move backward to in_progress");
  assert.equal(replied.status, "answered");
  assert.equal(replied.reply.text, "still fine");

  const a2 = store.addAgentMessage({ title: "Another", kind: "review" });
  store.reply(a2.id, { text: "ok", decision: "approved" }); // -> landing
  const replied2 = store.reply(a2.id, { text: "re-approved", decision: "approved" });
  assert.equal(replied2.state, "landing", "must stay in landing, not bounce");
});

test("agentReply does not move a card OUT of closed/landing via its automatic kind->state transition, but still appends the thread entry", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  store.moveTask(h1.id, "closed");
  const updated = store.agentReply(h1.id, QUESTION, "question");
  assert.equal(updated.state, "closed", "must not move backward to questions");
  assert.equal(updated.thread.at(-1).kind, "question");

  const h2 = store.addHumanMessage("another bug", []);
  store.moveTask(h2.id, "landing");
  const updated2 = store.agentReply(h2.id, "done again", "done");
  assert.equal(updated2.state, "landing", "must not move backward to approbation");
  assert.equal(updated2.thread.at(-1).kind, "done");
});

test("moveTask re-asking an answered agent card into questions resets it to open (status/acknowledgedAt/readAt cleared) so it becomes actionable again", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this", kind: "review" });
  store.reply(a1.id, { text: "looks good", decision: "approved" }); // -> landing, status answered
  store.acknowledge([a1.id]); // agent drains it; acknowledgedAt/readAt stamped
  const before = store.list().find((m) => m.id === a1.id);
  assert.equal(before.status, "answered");
  assert.ok(before.acknowledgedAt);

  const reAsked = store.moveTask(a1.id, "questions", QUESTION);
  assert.equal(reAsked.status, "open", "re-ask must flip status back to open so the badge/notifier fires again");
  assert.ok(!reAsked.acknowledgedAt, "acknowledgedAt must be cleared");
  assert.ok(!reAsked.readAt, "readAt must be cleared");
  assert.equal(reAsked.state, "questions");
  assert.deepEqual(store.peekDeliverable().filter((m) => m.id === a1.id), [], "not deliverable to the agent again — nothing new for it to receive");
});

test("moveTask leaves status/acknowledgedAt alone when the target isn't questions, or the card was never answered", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this", kind: "review" });
  store.reply(a1.id, { text: "ok", decision: "approved" }); // -> landing
  store.acknowledge([a1.id]);
  const moved = store.moveTask(a1.id, "in_progress"); // not "questions"
  assert.equal(moved.status, "answered", "only a move into questions resets status");
  assert.ok(moved.acknowledgedAt);

  const a2 = store.addAgentMessage({ title: "Fresh question", context: QUESTION, kind: "question" }); // already status open
  const moved2 = store.moveTask(a2.id, "questions", QUESTION);
  assert.equal(moved2.status, "open");

  const human = store.createTask({ tags: ["unity-free"], title: "A human-shaped task" });
  const moved3 = store.moveTask(human.id, "questions", QUESTION); // direction human, guard must not apply
  assert.equal(moved3.direction, "human");
  assert.equal(moved3.status, "open");
});

test("setSummary sets msg.summary", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("the login button is broken on the settings page", []);
  const updated = store.setSummary(h1.id, "login button broken");
  assert.equal(updated.summary, "login button broken");
  assert.equal(store.list().find((m) => m.id === h1.id).summary, "login button broken");
});

test("migration assigns state to stateless data loaded from disk: human question->questions, human done->landing, human other->in_progress, agent kind mapping, replyTo skipped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-test-"));
  fs.writeFileSync(
    path.join(dir, "messages.json"),
    JSON.stringify({
      nextAgentId: 3,
      nextHumanId: 5,
      history: [],
      messages: [
        { id: "u1", direction: "human", title: "waiting on question", thread: [{ from: "agent", kind: "question", text: "?" }] },
        { id: "u2", direction: "human", title: "waiting on done", thread: [{ from: "agent", kind: "done", text: "done" }] },
        { id: "u3", direction: "human", title: "plain feedback, no thread" },
        { id: "u4", direction: "human", title: "reply vehicle", replyTo: "r1" },
        { id: "r1", direction: "agent", kind: "question", title: "a question card" },
        { id: "r2", direction: "agent", kind: "review", title: "a review card" },
      ],
    })
  );
  process.env.REVIEW_BOARD_DATA_DIR = dir;
  delete require.cache[require.resolve("../server/store")];
  const store = require("../server/store");
  const byId = (id) => store.list().find((m) => m.id === id);
  assert.equal(byId("u1").state, "questions");
  assert.equal(byId("u2").state, "landing");
  assert.equal(byId("u3").state, "in_progress");
  assert.equal(byId("u4").state, undefined);
  assert.equal(byId("r1").state, "questions");
  assert.equal(byId("r2").state, "approbation");
});

// --- blocked_by -------------------------------------------------------------

test("setBlockers rejects an unknown blocker id and self-reference", () => {
  const { store } = freshStore();
  const a = store.createTask({ tags: ["unity-free"], title: "A" });
  assert.throws(() => store.setBlockers(a.id, ["u999"]), /No message/);
  assert.throws(() => store.setBlockers(a.id, [a.id]), /cannot block itself/);
});

test("setBlockers rejects a direct cycle (A blocked by B, B blocked by A)", () => {
  const { store } = freshStore();
  const a = store.createTask({ tags: ["unity-free"], title: "A" });
  const b = store.createTask({ tags: ["unity-free"], title: "B" });
  store.setBlockers(a.id, [b.id]);
  assert.throws(() => store.setBlockers(b.id, [a.id]), /cycle/);
});

test("setBlockers rejects a chain cycle (A -> B -> C -> A)", () => {
  const { store } = freshStore();
  const a = store.createTask({ tags: ["unity-free"], title: "A" });
  const b = store.createTask({ tags: ["unity-free"], title: "B" });
  const c = store.createTask({ tags: ["unity-free"], title: "C" });
  store.setBlockers(b.id, [a.id]);
  store.setBlockers(c.id, [b.id]);
  assert.throws(() => store.setBlockers(a.id, [c.id]), /cycle/);
});

test("setBlockers replaces the list; empty list unblocks", () => {
  const { store } = freshStore();
  const a = store.createTask({ tags: ["unity-free"], title: "A" });
  const b = store.createTask({ tags: ["unity-free"], title: "B" });
  const c = store.createTask({ tags: ["unity-free"], title: "C" });
  store.setBlockers(a.id, [b.id, c.id]);
  assert.deepEqual(store.list().find((m) => m.id === a.id).blockedBy, [b.id, c.id]);
  store.setBlockers(a.id, []);
  assert.deepEqual(store.list().find((m) => m.id === a.id).blockedBy, []);
});

test("the journal records every blockedBy change with the new list, and only a change", () => {
  const { store } = freshStore();
  const b = store.createTask({ tags: ["unity-free"], title: "B" });
  const a = store.createTask({ tags: ["unity-free"], title: "A", blockedBy: [b.id] });
  store.setBlockers(a.id, [b.id]);
  store.setPriority(a.id, 1);
  store.moveTask(a.id, "in_progress", null, { blockedBy: [] });
  store.setBlockers(a.id, [b.id]);
  const lists = store.replayEvents(0).events.filter((event) => event.cardId === a.id)
    .map((event) => [event.kind, event.blockedBy]);
  assert.deepEqual(lists, [["created", [b.id]], ["priority", undefined], ["move", []], ["change", [b.id]]]);
});

test("createTask and moveTask accept blockedBy", () => {
  const { store } = freshStore();
  const b = store.createTask({ tags: ["unity-free"], title: "B" });
  const a = store.createTask({ tags: ["unity-free"], title: "A", blockedBy: [b.id] });
  assert.deepEqual(a.blockedBy, [b.id]);

  const c = store.createTask({ tags: ["unity-free"], title: "C" });
  const moved = store.moveTask(a.id, "in_progress", null, { blockedBy: [b.id, c.id] });
  assert.deepEqual(moved.blockedBy, [b.id, c.id]);
});

test("moveTask into landing/closed queues a one-shot unblock notice for a dependent that becomes fully unblocked", () => {
  const { store } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  // A fresh task is itself already deliverable (open, unacknowledged); ack it so the
  // synthetic notice below isn't masked by peekDeliverable's own-content-wins dedup.
  store.acknowledge([dependent.id]);
  assert.equal(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice), false);

  store.moveTask(blocker.id, "closed");
  const delivered = store.peekDeliverable();
  const notice = delivered.find((m) => m.id === dependent.id && m.unblockNotice);
  assert.ok(notice, "unblock notice must be queued once the sole blocker closes");

  // Still there on a second peek (non-destructive) until acknowledged.
  assert.ok(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice));

  store.acknowledge([dependent.id]);
  assert.equal(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice), false, "acknowledged notice must not redeliver");
});

test("unblock notice is not queued again on a no-op re-move once already resolved", () => {
  const { store } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.moveTask(blocker.id, "closed");
  store.acknowledge([dependent.id]);
  store.moveTask(blocker.id, "closed", "re-closed, no-op"); // same state again
  assert.equal(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice), false);
});

test("pendingUnblockNotices survives a save/reload round-trip", () => {
  const { store, dir } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.acknowledge([dependent.id]); // see comment above: avoid the own-content dedup masking the notice
  store.moveTask(blocker.id, "closed");

  delete require.cache[require.resolve("../server/store")];
  process.env.REVIEW_BOARD_DATA_DIR = dir;
  const reloaded = require("../server/store");
  const delivered = reloaded.peekDeliverable();
  assert.ok(delivered.some((m) => m.unblockNotice));
});

test("reply() approving a review card also queues unblock notices (landing reached without moveTask)", () => {
  const { store } = freshStore();
  const blocker = store.addAgentMessage({ title: "Review this", kind: "review" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.acknowledge([dependent.id]); // see comment above: avoid the own-content dedup masking the notice
  store.reply(blocker.id, { text: "ok", decision: "approved" }); // -> landing
  assert.ok(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice));
});

// --- unblock notice integrity (withdraw/archive/setBlockers/peekDeliverable) --

test("withdraw of an active blocker queues an unblock notice for its now-unblocked dependent", () => {
  const { store } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  // A fresh task is itself already deliverable (open, unacknowledged); ack it so the
  // synthetic notice below isn't masked by peekDeliverable's own-content-wins dedup.
  store.acknowledge([dependent.id]);
  store.withdraw([blocker.id]);
  assert.ok(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice));
});

test("archive of an active blocker queues an unblock notice for its now-unblocked dependent", () => {
  const { store } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.acknowledge([dependent.id]); // see comment above
  store.archive(blocker.id);
  assert.ok(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice));
});

test("withdraw of a dependent prunes its own now-moot pending unblock notice", () => {
  const { store } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.acknowledge([dependent.id]); // see comment above
  store.moveTask(blocker.id, "closed"); // queues a notice for dependent
  assert.ok(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice));
  store.withdraw([dependent.id]);
  assert.equal(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice), false);
});

test("archive of a dependent prunes its own now-moot pending unblock notice", () => {
  const { store } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.acknowledge([dependent.id]); // see comment above
  store.moveTask(blocker.id, "closed");
  assert.ok(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice));
  store.archive(dependent.id);
  assert.equal(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice), false);
});

test("setBlockers re-blocking a card prunes its stale pending unblock notice", () => {
  const { store } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.acknowledge([dependent.id]); // see comment above
  store.moveTask(blocker.id, "closed"); // queues a notice for dependent
  assert.ok(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice));
  const newBlocker = store.createTask({ tags: ["unity-free"], title: "New blocker" });
  store.setBlockers(dependent.id, [newBlocker.id]); // blocked again
  assert.equal(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice), false);
});

test("setBlockers unblocking (empty list) leaves an existing pending unblock notice alone — it's still accurate", () => {
  const { store } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.acknowledge([dependent.id]); // see comment above
  store.moveTask(blocker.id, "closed");
  assert.ok(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice));
  store.setBlockers(dependent.id, []); // still not blocked
  assert.ok(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice));
});

test("peekDeliverable drops a pending unblock notice when that same id is independently deliverable (no duplicate ids in one batch)", () => {
  const { store } = freshStore();
  const blocker = store.addAgentMessage({ title: "Review this", kind: "review" });
  const dependent = store.addHumanMessage("dependent feedback", []); // open/deliverable on its own
  store.setBlockers(dependent.id, [blocker.id]);
  store.reply(blocker.id, { text: "ok", decision: "approved" }); // -> landing, queues a notice for dependent

  const delivered = store.peekDeliverable();
  const dependentEntries = delivered.filter((m) => m.id === dependent.id);
  assert.equal(dependentEntries.length, 1, "must appear exactly once, not duplicated as content + notice");
  assert.equal(dependentEntries[0].unblockNotice, undefined, "the real deliverable content wins over the synthetic notice");
});

// --- priority ----------------------------------------------------------------

test("setPriority sets/validates priority", () => {
  const { store } = freshStore();
  const a = store.createTask({ tags: ["unity-free"], title: "A" });
  store.setPriority(a.id, 1);
  assert.equal(store.list().find((m) => m.id === a.id).priority, 1);
  assert.throws(() => store.setPriority(a.id, 4));
});

test("setPriority accepts 0 (P0/critical, above 1) and still rejects out-of-range values", () => {
  const { store } = freshStore();
  const a = store.createTask({ tags: ["unity-free"], title: "A" });
  store.setPriority(a.id, 0);
  assert.equal(store.list().find((m) => m.id === a.id).priority, 0);
  assert.throws(() => store.setPriority(a.id, 4));
  assert.throws(() => store.setPriority(a.id, -1));
});

test("createTask/moveTask accept priority", () => {
  const { store } = freshStore();
  const a = store.createTask({ tags: ["unity-free"], title: "A", priority: 1 });
  assert.equal(a.priority, 1);
  const moved = store.moveTask(a.id, "in_progress", null, { priority: 3 });
  assert.equal(moved.priority, 3);
  assert.throws(() => store.createTask({ tags: ["unity-free"], title: "B", priority: 9 }));
});

test("createTask accepts priority 0 and it persists as a real (non-falsy) stored value", () => {
  const { store } = freshStore();
  const a = store.createTask({ tags: ["unity-free"], title: "A", priority: 0 });
  assert.equal(a.priority, 0);
  assert.equal(store.list().find((m) => m.id === a.id).priority, 0);
});

// --- request_change -----------------------------------------------------------

test("createChangeRequest files a backlog card with taskKind change-request and context = details", () => {
  const { store } = freshStore();
  const cr = store.createChangeRequest({ title: "Add a snooze button", details: "so I can defer a card" });
  assert.deepEqual(cr.tags, ["unity-free"]);
  assert.equal(cr.direction, "human");
  assert.equal(cr.taskKind, "change-request");
  assert.equal(cr.state, "backlog");
  assert.equal(cr.context, "so I can defer a card");
});

// --- no approval gate on landing/closed (PL 2026-11-03) ---------------------

test("moveTask(actor 'agent') moves a normal, never-approved card to landing: no approbation step", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" });
  store.moveTask(task.id, "in_progress");
  assert.equal(store.moveTask(task.id, "landing", null, { actor: "agent" }).state, "landing");
});

test("moveTask(actor 'agent') to a non-landing/closed state requires the agent declaration and a real owner question", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" });
  const moved = store.moveTask(task.id, "in_progress", null, { actor: "agent", agent: AGENT });
  assert.equal(moved.state, "in_progress");
  assert.equal(store.moveTask(task.id, "questions", QUESTION, { actor: "agent" }).state, "questions", QUESTION);
});

test("moveTask(actor 'agent') into in_progress needs an agent declaration unless the card already carries one", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" });
  assert.throws(() => store.moveTask(task.id, "in_progress", null, { actor: "agent" }), /agent: \{vendor: "claude"\|"codex"\|"antigravity"/);
  assert.equal(store.list().find((m) => m.id === task.id).state, "backlog", "refused move must leave state untouched");
  store.moveTask(task.id, "in_progress", null, { actor: "agent", agent: AGENT });
  store.agentReply(task.id, "done", "done");
  // Re-entry after the human refused: the declaration is already on the card.
  assert.equal(store.moveTask(task.id, "in_progress", null, { actor: "agent" }).state, "in_progress");
  // The human's own moves are never gated.
  const other = store.createTask({ tags: ["unity-free"], title: "Other" });
  assert.equal(store.moveTask(other.id, "in_progress").state, "in_progress");
});

test("moveTask default actor ('human', e.g. the web route) is never gated", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" });
  const moved = store.moveTask(task.id, "landing");
  assert.equal(moved.state, "landing");
});

test("moveTask(actor 'agent') succeeds once the card carries an approved reply", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this", kind: "review" }); // -> approbation
  store.reply(a1.id, { text: "ok", decision: "approved" }); // -> landing
  store.setRetro(a1.id, "friction: none"); // this test's subject is the approval gate, not the retro gate
  const closed = store.moveTask(a1.id, "closed", null, { actor: "agent" });
  assert.equal(closed.state, "closed");
});

// --- retrospective gate on close (store-level; closes the move_task bypass) --

test("moveTask(actor 'agent') to closed refuses with no retro, even once approved — this closes the move_task({state:'closed'}) bypass around close_issue's gate", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this", kind: "review" }); // -> approbation
  store.reply(a1.id, { text: "ok", decision: "approved" }); // -> landing, approved, still no retro
  assert.throws(() => store.moveTask(a1.id, "closed", null, { actor: "agent" }), /retrospective/);
  assert.equal(store.list().find((m) => m.id === a1.id).state, "landing", "refused move must leave state untouched");
});

test("moveTask(actor 'agent') to closed refuses with no retro even for a no_review task (the retro is about the work, not the review)", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Trivial task", noReview: true });
  store.moveTask(task.id, "in_progress");
  assert.throws(() => store.moveTask(task.id, "closed", null, { actor: "agent" }), /retrospective/);
});

test("moveTask(actor 'agent') to closed on an unapproved card with no retro reports only the retro", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" }); // unapproved, no retro
  store.moveTask(task.id, "in_progress");
  assert.throws(() => store.moveTask(task.id, "closed", null, { actor: "agent" }), /retrospective/);
});

test("moveTask(actor 'agent') succeeds for a task created no_review, with no reply at all", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Trivial task", noReview: true });
  store.moveTask(task.id, "in_progress");
  const moved = store.moveTask(task.id, "landing", null, { actor: "agent" });
  assert.equal(moved.state, "landing");
});

test("moveTask(actor 'agent') refused move fires no unblock notices for dependents", () => {
  const { store } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.acknowledge([dependent.id]);
  assert.throws(() => store.moveTask(blocker.id, "closed", null, { actor: "agent" }), /retrospective/);
  assert.equal(
    store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice),
    false,
    "a refused move must not unblock dependents"
  );
});

test("createTask accepts noReview and stores it on the card", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Trivial", noReview: true });
  assert.equal(task.noReview, true);
  const other = store.createTask({ tags: ["unity-free"], title: "Normal" });
  assert.equal(other.noReview, undefined);
});

test("humanThreadNote on a questions-state card moves it back to in_progress (his answer unblocks it)", () => {
  const { store } = freshStore();
  const h = store.addHumanMessage("issue", []);
  store.agentReply(h.id, QUESTION, "question");
  assert.equal(store.list().find((m) => m.id === h.id).state, "questions");
  store.humanThreadNote(h.id, "voila ma reponse");
  assert.equal(store.list().find((m) => m.id === h.id).state, "in_progress");
});

test("humanThreadNote on an answered agent card lands in that card's thread and shows in its overlay", () => {
  const { store } = freshStore();
  const a = store.addAgentMessage({ title: "Display choice", context: QUESTION, kind: "question" });
  store.reply(a.id, { optionChosen: "Oui" });
  store.humanThreadNote(a.id, "et retire l'interdiction");
  const card = store.list().find((m) => m.id === a.id);
  assert.deepEqual(card.thread.map((t) => [t.from, t.text]), [["human", "et retire l'interdiction"]]);
  global.marked = global.marked || { parse: (s) => s, parseInline: (s) => s };
  const Views = require("../public/views");
  assert.match(Views.deriveOverlayView(card).bodyHTML, /et retire l'interdiction/);
});

// --- reopen (human-only: sends a closed/landing card back to backlog) --------

test("reopen: a closed agent-direction card goes back to backlog, decision cleared, status reset to open, retro preserved, default note appended", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this", kind: "review" }); // -> approbation
  store.reply(a1.id, { text: "ok", decision: "approved" }); // -> landing, status answered
  store.setRetro(a1.id, "friction: none");
  store.moveTask(a1.id, "closed");

  const reopened = store.reopen(a1.id);
  assert.equal(reopened.state, "backlog");
  assert.equal(reopened.status, "open");
  assert.equal(reopened.reply.decision, undefined, "the recorded approval must be retracted");
  assert.equal(reopened.reply.text, "ok", "the rest of reply stays as history");
  assert.equal(reopened.retro, "friction: none", "retro must survive a reopen");
  const tail = reopened.thread.at(-1);
  assert.equal(tail.from, "human");
  assert.equal(tail.text, "Rouvert — le build livré a encore des problèmes");
  assert.ok(tail.at);
});

test("reopen: a given note is appended verbatim instead of the default", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this", kind: "review" });
  store.reply(a1.id, { text: "ok", decision: "approved" });
  store.moveTask(a1.id, "closed");
  const reopened = store.reopen(a1.id, "still broken on the settings page");
  assert.equal(reopened.thread.at(-1).text, "still broken on the settings page");
});

test("reopen: a closed, previously-approved human-direction card goes back to backlog with the reopen note as its tail", () => {
  const { store } = freshStore();
  const h1 = store.addHumanMessage("bug report", []);
  store.humanThreadNote(h1.id, "Approuvé ✅");
  store.moveTask(h1.id, "closed");

  const reopened = store.reopen(h1.id);
  assert.equal(reopened.state, "backlog");
  assert.notEqual(reopened.thread.at(-1).text, "Approuvé ✅", "the reopen note is now the tail, not an approval");
});

test("reopen also accepts a card currently in landing (not just closed)", () => {
  const { store } = freshStore();
  const a1 = store.addAgentMessage({ title: "Review this", kind: "review" });
  store.reply(a1.id, { text: "ok", decision: "approved" }); // -> landing, never closed
  const reopened = store.reopen(a1.id);
  assert.equal(reopened.state, "backlog");
});

test("reopen throws on a card that isn't closed or landing (e.g. backlog/in_progress), leaving it untouched", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" }); // state backlog
  assert.throws(() => store.reopen(task.id), /closed|landing/);
  store.moveTask(task.id, "in_progress");
  assert.throws(() => store.reopen(task.id), /closed|landing/);
  assert.equal(store.list().find((m) => m.id === task.id).state, "in_progress");
});

test("reopen throws on an unknown id", () => {
  const { store } = freshStore();
  assert.throws(() => store.reopen("u999"));
});

test("moveTask and agentReply record the declared agent on the card", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "T" });
  store.moveTask(task.id, "in_progress", undefined, { agent: { vendor: "claude", model: "Fable 5.1", effort: "max" } });
  assert.deepEqual(store.list().find((m) => m.id === task.id).agent, { vendor: "claude", model: "Fable 5.1", effort: "max" });
  store.agentReply(task.id, "handing over", "update", { agent: { vendor: "codex", model: "GPT-5.4", effort: "high" } });
  assert.deepEqual(store.list().find((m) => m.id === task.id).agent, { vendor: "codex", model: "GPT-5.4", effort: "high" });
  // A reply without an agent keeps the one already declared.
  store.agentReply(task.id, "still on it", "update");
  assert.equal(store.list().find((m) => m.id === task.id).agent.vendor, "codex");
});

test("moveTask with a bad blocked_by leaves the card untouched: no state, thread or agent change", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "T" });
  assert.throws(() => store.moveTask(task.id, "in_progress", "starting", { actor: "agent", agent: AGENT, blockedBy: ["nope"] }), /No message nope/);
  const after = store.list().find((m) => m.id === task.id);
  assert.equal(after.state, "backlog");
  assert.equal((after.thread || []).length, 0);
  assert.equal(after.agent, undefined);
});

test("a card sent back to backlog (reopen or move) drops its agent: nobody works it any more", () => {
  const { store } = freshStore();
  const task = store.createTask({ tags: ["unity-free"], title: "T", noReview: true });
  store.moveTask(task.id, "in_progress", null, { actor: "agent", agent: AGENT });
  store.moveTask(task.id, "backlog");
  assert.equal(store.list().find((m) => m.id === task.id).agent, undefined);

  store.moveTask(task.id, "in_progress", null, { actor: "agent", agent: AGENT });
  store.setRetro(task.id, "retro");
  store.moveTask(task.id, "closed", null, { actor: "agent" });
  assert.deepEqual(store.list().find((m) => m.id === task.id).agent, AGENT, "a closed card keeps who did the work");
  store.reopen(task.id);
  assert.equal(store.list().find((m) => m.id === task.id).agent, undefined);
});

test("tags: createTask and moveTask store them normalized; a human message derives them from #words in its text", () => {
  const { store } = freshStore();
  const task = store.createTask({ title: "T", tags: [" Linux", "3C-Unity", "linux", "", " UNITY "] });
  assert.deepEqual(store.list().find((m) => m.id === task.id).tags, ["linux", "3c-unity", "unity"]);
  store.moveTask(task.id, "in_progress", null, { actor: "agent", agent: AGENT, tags: ["windows"] });
  assert.deepEqual(store.list().find((m) => m.id === task.id).tags, ["windows"]);
  store.moveTask(task.id, "questions", QUESTION, { actor: "agent", tags: [] });
  assert.equal(store.list().find((m) => m.id === task.id).tags, undefined, "an empty list clears the tags");

  const human = store.addHumanMessage("Le menu #Linux plante au boot #3c-unity\n# pas un tag", []);
  assert.deepEqual(store.list().find((m) => m.id === human.id).tags, ["linux", "3c-unity"]);
  assert.equal(human.title, "Le menu #Linux plante au boot #3c-unity\n# pas un tag", "the text itself is left alone");
  const plain = store.addHumanMessage("no tags here", []);
  assert.equal(plain.tags, undefined);
});

test("F7 reports go straight to backlog; cards left in the old report_review intake migrate to backlog", () => {
  const { store } = freshStore();
  const filed = store.createTask({ tags: ["unity-free"], title: "F7 : Court empty", taskKind: "feedback", priority: 1 });
  assert.equal(filed.state, "backlog");
  assert.equal(filed.priority, 1);
  assert.ok(store.peekDeliverable().some((m) => m.id === filed.id));
  assert.equal(store.addHumanMessage("(player-filed) Old title", [], null).state, "backlog");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-test-"));
  fs.writeFileSync(path.join(dir, "messages.json"), JSON.stringify({ nextAgentId: 1, nextHumanId: 3, history: [], messages: [
    { id: "u1", direction: "human", status: "open", title: "F7 : Pending", state: "report_review", reportApproval: { status: "pending" } },
    { id: "u2", direction: "human", status: "open", title: "F7 : Refused", state: "closed", reportApproval: { status: "refused", by: "PL", at: "2026-10-05", reason: "x" } },
  ] }));
  process.env.REVIEW_BOARD_DATA_DIR = dir;
  delete require.cache[require.resolve("../server/store")];
  const migrated = require("../server/store").list();
  assert.equal(migrated.find((m) => m.id === "u1").state, "backlog");
  assert.equal(migrated.find((m) => m.id === "u2").state, "closed");
  for (const card of migrated) assert.equal(card.reportApproval, undefined);
  assert.equal(migrated.find((m) => m.id === "u1").title, "[F7] Pending", "an old F7 card shows the [F7] prefix");
  assert.ok(require("../server/store").peekDeliverable().some((m) => m.id === "u1"));
});

test("Questions writes reject missing, multiple and progress-only decisions atomically", () => {
  const { store } = freshStore();
  const card = store.addHumanMessage("Technical investigation", []);
  const before = JSON.stringify(store.list());
  for (const text of ["Je compare les erreurs.", QUESTION.replace("Valides-tu cet affichage ?", "Valides-tu cet affichage ? Autorises-tu cette dépense ?"), QUESTION.replace("Valides-tu cet affichage ?", "Le traitement est-il en cours ?")]) {
    assert.throws(() => store.agentReply(card.id, text, "question"), /OWNER DECISION REQUIRED/);
    assert.throws(() => store.moveTask(card.id, "questions", text), /OWNER DECISION REQUIRED/);
    assert.throws(() => store.addAgentMessage({ title: "Investigation", context: text, kind: "question" }), /OWNER DECISION REQUIRED/);
    assert.equal(JSON.stringify(store.list()), before);
  }
  store.agentReply(card.id, "Investigation continues; no owner decision.", "update");
  assert.equal(store.list()[0].state, "backlog");
});

test("an agent never parks a started card in backlog to wait for a machine; another named reason may", () => {
  const { store } = freshStore();
  const card = store.createTask({ title: "Started", tags: ["unity"] });
  const other = store.createTask({ title: "Blocker", tags: ["unity"] });
  const start = () => store.moveTask(card.id, "in_progress", null, { actor: "agent", agent: AGENT });
  start();
  for (const [note, opts] of [[undefined, {}], ["", {}],
                              ["Waits for a machine (3c-unity: slots full): back in the backlog until one is free", {}],
                              ["no host has a free slot", {}],
                              ["", { mover: "board_invariants" }]]) {  // the tools' parks name a reason too
    assert.throws(() => store.moveTask(card.id, "backlog", note, { actor: "agent", ...opts }),
      /stays in in_progress: a started card never goes back to backlog to wait for a machine/);
    assert.equal(store.list().find((m) => m.id === card.id).state, "in_progress");
  }
  for (const [note, opts] of [
    ["Its agent did not come back after 3 relaunches: back in the backlog with its worktree and round kept.", {}],
    ["Waits for u2 to land before any machine retries it", {}],
    ["Split into two cards", {}],
    [null, { blockedBy: [other.id] }],
    ["Waits for a machine", { mover: "board_invariants" }],
  ]) {
    store.moveTask(card.id, "backlog", note, { actor: "agent", ...opts });
    assert.equal(store.list().find((m) => m.id === card.id).state, "backlog");
    store.moveTask(card.id, "in_progress", null, { actor: "agent", agent: AGENT, blockedBy: [] });
  }
  store.moveTask(card.id, "backlog", null);  // PL dragging the card stays unrestricted
  assert.equal(store.list().find((m) => m.id === card.id).state, "backlog");
});

// --- the board's × is a recoverable delete (deleteCard / restoreCard, 2026-11-29) ---

test("deleteCard takes a card off the board whole, survives a restart, and restoreCard puts it back under its id", () => {
  const { store, dir } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const card = store.createTask({ tags: ["unity", "windows"], title: "Seven of these", priority: 1, blockedBy: [blocker.id] });
  store.agentReply(card.id, "a note in its thread");
  const before = JSON.parse(JSON.stringify(store.list().find((m) => m.id === card.id)));

  assert.ok(store.deleteCard(card.id).deleted.deletedAt);
  assert.equal(store.list().some((m) => m.id === card.id), false, "gone from the board and /api/reviews");
  const removed = store.replayEvents(0).events.filter((event) => event.cardId === card.id).at(-1);
  assert.deepEqual([removed.kind, removed.reason, removed.author], ["removed", "deleted", "human"]);

  delete require.cache[require.resolve("../server/store")];
  process.env.REVIEW_BOARD_DATA_DIR = dir;
  const restarted = require("../server/store");
  assert.deepEqual(restarted.listDeleted().map((m) => m.id), [card.id], "kept in the store across a restart");

  const restored = restarted.restoreCard(card.id);
  assert.deepEqual(restored, before, "same id, column, thread, tags, priority and blockers");
  assert.deepEqual(restarted.listDeleted(), []);
  assert.ok(restarted.list().some((m) => m.id === card.id));
  assert.equal(restarted.replayEvents(0).events.filter((event) => event.cardId === card.id).at(-1).kind, "restored");
});

test("deleteCard asks one French confirmation only for an unfinished card open work waits on or an agent works", () => {
  const { store } = freshStore();
  const plain = store.createTask({ tags: ["unity-free"], title: "Plain backlog" });
  assert.ok(store.deleteCard(plain.id).deleted, "a card nothing waits on deletes in one call");

  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  const closedDependent = store.createTask({ tags: ["unity-free"], title: "Closed dependent", blockedBy: [blocker.id] });
  store.moveTask(closedDependent.id, "closed");
  const asked = store.deleteCard(blocker.id);
  assert.equal(asked.needsConfirmation, true);
  assert.deepEqual(asked.reasons, [`la carte ${dependent.id} attend qu'elle soit faite`], "a closed dependent does not count");
  assert.match(asked.question, /^Cette carte n'est pas finie : .* La supprimer quand même \?/);
  assert.ok(store.list().some((m) => m.id === blocker.id), "nothing moves before the confirmation");

  const worked = store.createTask({ tags: ["unity-free"], title: "Being worked" });
  store.moveTask(worked.id, "in_progress", null, { agent: AGENT });
  assert.deepEqual(store.deleteCard(worked.id).reasons, ["un agent travaille encore dessus"]);
  assert.ok(store.deleteCard(worked.id, { confirmed: true }).deleted);

  const landed = store.createTask({ tags: ["unity-free"], title: "Landed blocker" });
  store.createTask({ tags: ["unity-free"], title: "Waits on landed", blockedBy: [landed.id] });
  store.moveTask(landed.id, "landing", null, { agent: AGENT });
  assert.ok(store.deleteCard(landed.id).deleted, "a finished card deletes in one call");
});

test("deleting a blocker frees its dependent and restoring it blocks the dependent again", () => {
  const { store } = freshStore();
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.acknowledge([dependent.id]); // its own delivery would mask the notice
  store.deleteCard(blocker.id, { confirmed: true });
  assert.equal(Lifecycle.isBlocked(store.list().find((m) => m.id === dependent.id), store.list()), false);
  assert.ok(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice));
  store.restoreCard(blocker.id);
  assert.equal(Lifecycle.isBlocked(store.list().find((m) => m.id === dependent.id), store.list()), true);
  assert.equal(store.peekDeliverable().some((m) => m.id === dependent.id && m.unblockNotice), false, "the false notice is dropped");
});

test("restoreCard refuses an id that was never deleted", () => {
  const { store } = freshStore();
  const live = store.createTask({ tags: ["unity-free"], title: "Live" });
  assert.throws(() => store.restoreCard(live.id), /No deleted card/);
  assert.throws(() => store.restoreCard("u999"), /No deleted card u999/);
  assert.throws(() => store.deleteCard("u999"), /No message u999/);
});
