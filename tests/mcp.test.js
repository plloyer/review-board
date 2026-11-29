"use strict";
// Exercises the MCP tool surface end-to-end (real JSON-RPC over an in-memory
// transport) so kind->state side effects are proven at the tool boundary, not
// just in the store functions the tools call.
const test = require("node:test");
// The card-scope line every agent-filed card carries (server/mcp.js cardScopeRefusal).
const SCOPE = "Estimate: 1 h";
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = require("@modelcontextprotocol/sdk/inMemory.js");

const AGENT = { vendor: "claude", model: "Fable 5.1", effort: "max" };

function freshServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-mcp-test-"));
  process.env.REVIEW_BOARD_DATA_DIR = dir;
  delete require.cache[require.resolve("../server/store")];
  delete require.cache[require.resolve("../server/mcp")];
  return { store: require("../server/store"), mcp: require("../server/mcp") };
}

async function connectedClient(mcp) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = mcp.buildServer();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

test("create_task requires a work tag through MCP for every kind and accepts each choice", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  try {
    for (const taskKind of [undefined, "projet", "feedback", "change-request"]) {
      for (const tags of [undefined, [], ["mac", "3c-unity"]]) {
        const count = store.list().length;
        const result = await client.callTool({ name: "create_task", arguments: { context: SCOPE, title: "Unclassified", taskKind, tags } });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, /Work tag required: choose unity, unity-free or koh2/);
        assert.equal(store.list().length, count);
      }
      for (const tag of ["unity", "unity-free", "koh2"]) {
        const result = await client.callTool({ name: "create_task", arguments: { context: SCOPE, title: "Classified", taskKind, tags: [` ${tag.toUpperCase()} `] } });
        assert.equal(result.isError, undefined);
        const card = store.list().find((card) => card.id === result.content[0].text);
        assert.equal(card.taskKind, taskKind ?? "projet");
        assert.deepEqual(card.tags, [tag]);
      }
    }
    const tools = (await client.listTools()).tools;
    const create = tools.find((tool) => tool.name === "create_task");
    for (const tag of ["unity", "unity-free", "koh2"]) {
      assert.ok(create.description.includes(tag));
      assert.ok(create.inputSchema.properties.tags.description.includes(tag));
    }
    assert.match(tools.find((tool) => tool.name === "request_change").description, /unity-free/);
    assert.match(client.getInstructions(), /create_task requires at least one work tag for every taskKind/);
  } finally {
    await client.close();
  }
});

test("create_task files a backlog project task", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const res = await client.callTool({ name: "create_task", arguments: { context: SCOPE, tags: ["unity-free"], title: "Refactor the thing" } });
  const id = res.content[0].text;
  const task = store.list().find((m) => m.id === id);
  assert.equal(task.state, "backlog");
  assert.equal(task.taskKind, "projet");
  assert.equal(task.priority, 2);
});

test("card scope: an agent card needs one Estimate line of at most 3 h and at most 5 list items; F7 and PL's cards are exempt", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  try {
    const six = "- a\n- b\n- c\n- d\n- e\n- f\nEstimate: 1 h";
    for (const context of [undefined, "", "Estimate: 4 h", "Estimate: 1 h\nEstimate: 2 h", six]) {
      for (const taskKind of [undefined, "feedback", "change-request"]) {
        const refused = await client.callTool({ name: "create_task", arguments: { title: "Unscoped", taskKind, context, tags: ["unity-free"] } });
        assert.equal(refused.isError, true, String(context));
        assert.match(refused.content[0].text, /^CARD SCOPE: .*--estimate.*--blocked-by/);
      }
      const sent = await client.callTool({ name: "send_message", arguments: { messages: [{ title: "FYI", kind: "note", context }] } });
      assert.equal(sent.isError, true, String(context));
      assert.match(sent.content[0].text, /^CARD SCOPE: /);
    }
    const details = ["a", "b", "c", "d", "e", "f"];
    const tooMany = await client.callTool({ name: "send_message", arguments: { messages: [{ title: "FYI", kind: "note", context: SCOPE, details }] } });
    assert.equal(tooMany.isError, true);
    assert.deepEqual(store.list(), []);
    for (const context of ["Estimate: 3 h", "Fix it.\n\nEstimate: 0,5 h", "- a\n- b\n- c\n- d\n- e\nEstimate: 2.5 h"]) {
      const created = await client.callTool({ name: "create_task", arguments: { title: "Scoped", context, tags: ["unity-free"] } });
      assert.equal(created.isError, undefined, created.content[0].text);
    }
    // A player's F7 report filed on this endpoint (not the intake) carries its marker, never an estimate.
    const report = await client.callTool({ name: "create_task", arguments: { title: "[F7] Crash", taskKind: "feedback", tags: ["unity"], context: "Crash on load\n[three-crowns-report:abc-123]" } });
    assert.equal(report.isError, undefined, report.content[0].text);
    // PL's own board-UI card (web.js POST /api/messages) never passes through the MCP tools.
    assert.equal(store.addHumanMessage("Refais le menu principal", [], null).state, "backlog");
  } finally {
    await client.close();
  }
});

test("create_task priority defaults apply through MCP without changing explicit levels or feedback", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  try {
    for (const priority of [undefined, 0, 1, 2, 3]) {
      const arguments_ = { context: SCOPE, tags: ["unity-free"], title: "Project priority", taskKind: "projet" };
      if (priority !== undefined) arguments_.priority = priority;
      const result = await client.callTool({ name: "create_task", arguments: arguments_ });
      assert.equal(result.isError, undefined);
      assert.equal(store.list().find((m) => m.id === result.content[0].text).priority, priority ?? 2);
    }
    const feedback = await client.callTool({ name: "create_task", arguments: { context: SCOPE, tags: ["unity-free"], title: "Player report", taskKind: "feedback" } });
    assert.equal(store.list().find((m) => m.id === feedback.content[0].text).priority, undefined);
    const count = store.list().length;
    for (const priority of [null, -1, 4, 1.5, "2", true]) {
      const result = await client.callTool({ name: "create_task", arguments: { context: SCOPE, tags: ["unity-free"], title: "Invalid priority", priority } });
      assert.equal(result.isError, true);
      assert.equal(store.list().length, count);
    }
  } finally {
    await client.close();
  }
});

test("create_task accepts feedback, advertises its enum, and rejects unknown kinds", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  try {
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.find((t) => t.name === "create_task").inputSchema.properties.taskKind.enum, ["projet", "feedback", "change-request"]);
    const context = "Player crash after loading. [Save](/api/file?path=save.tc)\nEstimate: 1 h";
    const result = await client.callTool({ name: "create_task", arguments: { tags: ["unity-free"], title: "Player bug", taskKind: "feedback", context } });
    assert.equal(result.content.length, 2);
    const card = store.list().find((m) => m.id === result.content[0].text);
    assert.equal(card.taskKind, "feedback");
    assert.equal(card.state, "backlog");
    assert.equal(card.context, context);
    const invalid = await client.callTool({ name: "create_task", arguments: { context: SCOPE, tags: ["unity-free"], title: "Bad", taskKind: "unknown" } });
    assert.equal(invalid.isError, true);
    assert.equal(store.list().length, 1);
    const delivery = await client.callTool({ name: "await_replies", arguments: { timeoutSeconds: 1 } });
    assert.ok(delivery.content.some((block) => block.text === context), "feedback context/save link must also reach the worker");
  } finally {
    await client.close();
  }
});

test("create_task returns the bare id as its first block, unchanged, plus a dependency reminder block", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const res = await client.callTool({ name: "create_task", arguments: { context: SCOPE, tags: ["unity-free"], title: "T" } });
  // First block stays EXACTLY the id — a caller parsing content[0].text as the id must keep working.
  const first = res.content[0].text;
  assert.match(first, /^u?t?\d+$/); // an id like "t1" — no label, no extra text
  assert.ok(store.list().some((m) => m.id === first));
  // A second block reminds how to wire dependencies/priority (the friction that prompted this).
  assert.equal(res.content.length, 2);
  assert.match(res.content[1].text, /blocked_by/);
  assert.match(res.content[1].text, /set_blockers/);
});

test("move_task moves a card and rejects an unknown state", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" });
  await client.callTool({ name: "move_task", arguments: { id: task.id, state: "in_progress", agent: AGENT } });
  assert.equal(store.list().find((m) => m.id === task.id).state, "in_progress");

  const bad = await client.callTool({ name: "move_task", arguments: { id: task.id, state: "bogus" } });
  assert.equal(bad.isError, true);

  const parked = await client.callTool({ name: "move_task", arguments: { id: task.id, state: "backlog", note: "Waits for a machine" } });
  assert.equal(parked.isError, true);
  assert.match(parked.content[0].text, /BLOCKER: attend une machine/);
  await client.callTool({ name: "move_task", arguments: { id: task.id, state: "backlog", note: "Waits for a machine", mover: "board_invariants" } });
  assert.equal(store.list().find((m) => m.id === task.id).state, "backlog");
});

test("reply_to_message kind question/done move the card; kind update does not", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report", []);

  await client.callTool({ name: "reply_to_message", arguments: { id: h1.id, text: "Question : Valides-tu cet affichage ?\nA : Garder cet affichage.\nB : Garder le précédent.\nRecommandation : A pour sa lisibilité.\nConséquence : Le prochain écran utilise cet affichage.", kind: "question" } });
  assert.equal(store.list().find((m) => m.id === h1.id).state, "questions");

  await client.callTool({ name: "reply_to_message", arguments: { id: h1.id, text: "fixed, ready for review", kind: "done" } });
  assert.equal(store.list().find((m) => m.id === h1.id).state, "landing", "a done skips approbation (PL 2026-11-03)");

  await client.callTool({ name: "reply_to_message", arguments: { id: h1.id, text: "still on it" } });
  assert.equal(store.list().find((m) => m.id === h1.id).state, "landing", "kind update must not move the card");
});

test("close_issue moves an APPROVED card to closed without archiving it off the board", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report", []);
  store.humanThreadNote(h1.id, "Approuvé ✅");
  await client.callTool({ name: "close_issue", arguments: { id: h1.id, note: "shipped in build 42", retro: "friction: none" } });
  const still = store.list().find((m) => m.id === h1.id);
  assert.ok(still, "close_issue must not remove the card — the human archives it himself");
  assert.equal(still.state, "closed");
  assert.equal(still.thread.at(-1).text, "shipped in build 42");
});

test("close_issue closes a card PL never approved: no approbation step (PL 2026-11-03)", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report", []);
  store.setRetro(h1.id, "friction: none");
  const res = await client.callTool({ name: "close_issue", arguments: { id: h1.id } });
  assert.equal(res.isError, undefined, res.content?.[0]?.text);
  assert.equal(store.list().find((m) => m.id === h1.id).state, "closed");
});

// --- retrospective gate -------------------------------------------------------

test("reply_to_message kind 'done' stores the retro param on the card", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report", []);
  await client.callTool({
    name: "reply_to_message",
    arguments: { id: h1.id, text: "fixed, ready for review", kind: "done", retro: "Friction: none. Gaps: none. Different: none." },
  });
  assert.equal(store.list().find((m) => m.id === h1.id).retro, "Friction: none. Gaps: none. Different: none.");
});

test("close_issue refuses a no_review card with no retro anywhere, citing the three-point template", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const task = store.createTask({ tags: ["unity-free"], title: "Trivial task", noReview: true });
  const res = await client.callTool({ name: "close_issue", arguments: { id: task.id } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /Friction encountered/);
  assert.match(res.content[0].text, /Config\/skill gaps/);
  assert.match(res.content[0].text, /What to do differently/);
  assert.notEqual(store.list().find((m) => m.id === task.id).state, "closed");
});

test("close_issue succeeds on a no_review card when a retro is passed at close time", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const task = store.createTask({ tags: ["unity-free"], title: "Trivial task", noReview: true });
  const res = await client.callTool({ name: "close_issue", arguments: { id: task.id, retro: "friction: none, gaps: none, different: none" } });
  assert.equal(res.isError, undefined, res.content?.[0]?.text);
  const closed = store.list().find((m) => m.id === task.id);
  assert.equal(closed.state, "closed");
  assert.equal(closed.retro, "friction: none, gaps: none, different: none");
});

test("close_issue succeeds on a no_review card whose retro was already attached by the done delivery", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const task = store.createTask({ tags: ["unity-free"], title: "Trivial task", noReview: true });
  store.agentReply(task.id, "done, proof attached", "done", { retro: "friction: none" });
  const res = await client.callTool({ name: "close_issue", arguments: { id: task.id } });
  assert.equal(res.isError, undefined, res.content?.[0]?.text);
  assert.equal(store.list().find((m) => m.id === task.id).state, "closed");
});

test("close_issue({retro}) on an unapproved card stores the retro and closes it", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report", []);
  const res = await client.callTool({ name: "close_issue", arguments: { id: h1.id, retro: "friction: none" } });
  assert.equal(res.isError, undefined, res.content?.[0]?.text);
  const msg = store.list().find((m) => m.id === h1.id);
  assert.equal(msg.retro, "friction: none");
  assert.equal(msg.state, "closed");
});

test("move_task to closed refuses without a retro on an already-approved card — closes the move_task bypass around close_issue's gate", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report", []);
  store.humanThreadNote(h1.id, "Approuvé ✅"); // approved: only the retro gate is left to exercise
  const res = await client.callTool({ name: "move_task", arguments: { id: h1.id, state: "closed" } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /retrospective/);
  assert.notEqual(store.list().find((m) => m.id === h1.id).state, "closed");
});

test("reply_to_message rejects a retro param on any kind other than 'done', with no side effects", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report", []);
  const res = await client.callTool({
    name: "reply_to_message",
    arguments: { id: h1.id, text: "still on it", kind: "update", retro: "should be refused" },
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /kind "done"/);
  const msg = store.list().find((m) => m.id === h1.id);
  assert.equal(msg.retro, undefined, "no retro must be stored");
  assert.equal((msg.thread || []).length, 0, "no reply must be recorded");
});

test("the approved human-direction workflow lands: create_task -> done -> Approuvé -> move_task landing", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  await client.callTool({ name: "create_task", arguments: { tags: ["unity-free"], title: "wire the menu", context: SCOPE } });
  const task = store.list().find((m) => m.title === "wire the menu");
  await client.callTool({ name: "move_task", arguments: { id: task.id, state: "in_progress", agent: AGENT } });
  store.agentReply(task.id, "done, proof attached", "done");
  store.humanThreadNote(task.id, "Approuvé ✅");
  // An agent progress note after the approval must not cancel it.
  store.agentReply(task.id, "merging", "update");
  const res = await client.callTool({ name: "move_task", arguments: { id: task.id, state: "landing" } });
  assert.notEqual(res.isError, true, res.content?.[0]?.text);
  assert.equal(store.list().find((m) => m.id === task.id).state, "landing");
});

test("create_task/move_task accept blocked_by and priority; set_blockers/set_priority tools work standalone", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });

  const created = await client.callTool({
    name: "create_task",
    arguments: { context: SCOPE, tags: ["unity-free"], title: "Dependent", blocked_by: [blocker.id], priority: 1 },
  });
  const depId = created.content[0].text;
  const dep = store.list().find((m) => m.id === depId);
  assert.deepEqual(dep.blockedBy, [blocker.id]);
  assert.equal(dep.priority, 1);

  const other = store.createTask({ tags: ["unity-free"], title: "Other" });
  await client.callTool({ name: "move_task", arguments: { id: other.id, state: "in_progress", agent: AGENT, blocked_by: [blocker.id], priority: 3 } });
  const movedOther = store.list().find((m) => m.id === other.id);
  assert.deepEqual(movedOther.blockedBy, [blocker.id]);
  assert.equal(movedOther.priority, 3);

  await client.callTool({ name: "set_blockers", arguments: { id: other.id, blocked_by: [] } });
  assert.deepEqual(store.list().find((m) => m.id === other.id).blockedBy, []);

  await client.callTool({ name: "set_priority", arguments: { id: other.id, priority: 2 } });
  assert.equal(store.list().find((m) => m.id === other.id).priority, 2);
});

test("create_task with priority 0 roundtrips, and set_priority to 0 works", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);

  const created = await client.callTool({ name: "create_task", arguments: { context: SCOPE, tags: ["unity-free"], title: "Critical", priority: 0 } });
  const id = created.content[0].text;
  assert.equal(store.list().find((m) => m.id === id).priority, 0);

  const other = store.createTask({ tags: ["unity-free"], title: "Other" });
  await client.callTool({ name: "set_priority", arguments: { id: other.id, priority: 0 } });
  assert.equal(store.list().find((m) => m.id === other.id).priority, 0);
});

test("set_blockers rejects a cycle through the MCP tool boundary", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const a = store.createTask({ tags: ["unity-free"], title: "A" });
  const b = store.createTask({ tags: ["unity-free"], title: "B" });
  await client.callTool({ name: "set_blockers", arguments: { id: a.id, blocked_by: [b.id] } });
  const res = await client.callTool({ name: "set_blockers", arguments: { id: b.id, blocked_by: [a.id] } });
  assert.equal(res.isError, true);
});

test("create_task with no_review roundtrips onto the card, visible via list_messages like any other task", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const res = await client.callTool({ name: "create_task", arguments: { context: SCOPE, tags: ["unity-free"], title: "Trivial task", no_review: true } });
  const id = res.content[0].text;
  assert.equal(store.list().find((m) => m.id === id).noReview, true);
  const listed = await client.callTool({ name: "list_messages", arguments: {} });
  assert.match(listed.content[0].text, new RegExp(`\\[${id}\\].*Trivial task`));
});

test("move_task to landing on a normal in_progress card needs no approval (PL 2026-11-03)", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const task = store.createTask({ tags: ["unity-free"], title: "Do the thing" });
  await client.callTool({ name: "move_task", arguments: { id: task.id, state: "in_progress", agent: AGENT } });

  const res = await client.callTool({ name: "move_task", arguments: { id: task.id, state: "landing" } });
  assert.equal(res.isError, undefined, res.content?.[0]?.text);
  assert.equal(store.list().find((m) => m.id === task.id).state, "landing");
});

test("move_task to landing succeeds for a no_review card", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const created = await client.callTool({ name: "create_task", arguments: { context: SCOPE, tags: ["unity-free"], title: "Trivial task", no_review: true } });
  const id = created.content[0].text;
  await client.callTool({ name: "move_task", arguments: { id, state: "in_progress", agent: AGENT } });

  const res = await client.callTool({ name: "move_task", arguments: { id, state: "landing" } });
  assert.equal(res.isError, undefined);
  assert.equal(store.list().find((m) => m.id === id).state, "landing");
});

test("request_change files a backlog change-request card", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const res = await client.callTool({ name: "request_change", arguments: { title: "Add snooze", details: "defer a card" } });
  assert.deepEqual(store.list().find((card) => card.id === res.content[0].text).tags, ["unity-free"]);
  const id = res.content[0].text;
  const card = store.list().find((m) => m.id === id);
  assert.equal(card.taskKind, "change-request");
  assert.equal(card.state, "backlog");
  assert.equal(card.context, "defer a card");
});

test("list_messages appends blocked_by and priority suffixes only where applicable", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const blocker = store.createTask({ tags: ["unity-free"], title: "Blocker" });
  store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [blocker.id] });
  store.setPriority(blocker.id, 1);

  const res = await client.callTool({ name: "list_messages", arguments: {} });
  const text = res.content[0].text;
  assert.match(text, /Blocker.* p1/);
  assert.match(text, /Dependent.*blocked_by: /);
});

test("list_messages shows a P0 card", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const critical = store.createTask({ tags: ["unity-free"], title: "Critical", priority: 0 });

  const res = await client.callTool({ name: "list_messages", arguments: {} });
  assert.match(res.content[0].text, new RegExp(`\\[${critical.id}\\].*Critical.* p0`));
});

// --- attachment validation ---------------------------------------------------

test("send_message rejects a missing images/videos path, listing them verbatim and creating nothing", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const missingImg = path.join(os.tmpdir(), "review-board-missing-img-does-not-exist.png");
  const missingVid = path.join(os.tmpdir(), "review-board-missing-vid-does-not-exist.mp4");
  const res = await client.callTool({
    name: "send_message",
    arguments: { messages: [{ title: "Look at this", context: SCOPE, images: [{ path: missingImg }], videos: [{ path: missingVid }] }] },
  });
  assert.equal(res.isError, true);
  const text = res.content[0].text;
  assert.ok(text.includes(missingImg), "must list the missing image path verbatim");
  assert.ok(text.includes(missingVid), "must list the missing video path verbatim");
  assert.match(text, /POST the bytes first: \/api\/upload/);
  assert.equal(store.list().length, 0, "nothing must be created when an attachment is unreadable");
});

test("send_message succeeds when every images/videos path exists on this machine", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-attach-src-"));
  const img = path.join(srcDir, "shot.png");
  fs.writeFileSync(img, "bytes");
  const res = await client.callTool({
    name: "send_message",
    arguments: { messages: [{ title: "Look at this", context: SCOPE, images: [{ path: img, label: "Before", caption: "Our settlement at dawn" }] }] },
  });
  assert.equal(res.isError, undefined);
  assert.equal(store.list().length, 1);
  const stored = store.list()[0].images[0];
  assert.equal(stored.label, "Before");
  assert.equal(stored.caption, "Our settlement at dawn");
});

test("reply_to_message rejects a bare local markdown image path that does not exist, appending no thread entry", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report", []);
  const missing = path.join(os.tmpdir(), "review-board-missing-proof-does-not-exist.png");
  const res = await client.callTool({
    name: "reply_to_message",
    arguments: { id: h1.id, text: `fixed, see ![proof](${missing})`, kind: "done" },
  });
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes(missing));
  assert.equal((store.list().find((m) => m.id === h1.id).thread || []).length, 0, "no thread entry must be appended on rejection");
});

test("reply_to_message rejects an /api/image?path= ref that neither exists nor sits under the data dir", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report", []);
  const missing = path.join(os.tmpdir(), "review-board-missing-proof-2-does-not-exist.png");
  const res = await client.callTool({
    name: "reply_to_message",
    arguments: { id: h1.id, text: `fixed: ![proof](/api/image?path=${encodeURIComponent(missing)})`, kind: "done" },
  });
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes(missing));
});

test("reply_to_message accepts an existing local path, an http(s) URL, and a data-dir path even if not yet on disk", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report 1", []);
  const h2 = store.addHumanMessage("bug report 2", []);
  const h3 = store.addHumanMessage("bug report 3", []);

  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-reply-proof-"));
  const realImg = path.join(srcDir, "shot.png");
  fs.writeFileSync(realImg, "bytes");
  await client.callTool({ name: "reply_to_message", arguments: { id: h1.id, text: `![proof](${realImg})`, kind: "done" } });
  await client.callTool({ name: "reply_to_message", arguments: { id: h2.id, text: "![proof](https://example.com/shot.png)", kind: "done" } });
  const underData = path.join(store.DATA_DIR, "uploads", "not-yet-on-disk.png");
  await client.callTool({
    name: "reply_to_message",
    arguments: { id: h3.id, text: `![proof](/api/image?path=${encodeURIComponent(underData)})`, kind: "done" },
  });

  assert.equal(store.list().find((m) => m.id === h1.id).state, "landing");
  assert.equal(store.list().find((m) => m.id === h2.id).state, "landing");
  assert.equal(store.list().find((m) => m.id === h3.id).state, "landing");
});

// --- list_messages blocked_by -------------------------------------------------

test("list_messages blocked_by suffix lists only ACTIVE blockers, matching the UI", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const resolvedBlocker = store.createTask({ tags: ["unity-free"], title: "Resolved blocker" });
  const activeBlocker = store.createTask({ tags: ["unity-free"], title: "Active blocker" });
  store.moveTask(resolvedBlocker.id, "closed");
  const dependent = store.createTask({ tags: ["unity-free"], title: "Dependent", blockedBy: [resolvedBlocker.id, activeBlocker.id] });

  const res = await client.callTool({ name: "list_messages", arguments: {} });
  const depLine = res.content[0].text.split("\n").find((l) => l.startsWith(`[${dependent.id}]`));
  assert.ok(depLine.includes(`blocked_by: ${activeBlocker.id}`), "must list the still-active blocker");
  assert.ok(!depLine.includes(resolvedBlocker.id), "must not list a landed/closed blocker");
});

test("recent_history also finds a live (never-archived) delivered item", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const a1 = store.addAgentMessage({ title: "Review this" });
  store.reply(a1.id, { text: "ok" }); // -> in_progress, still deliverable
  store.peekDeliverable(); // stamps lastDeliveredAt; card stays live (ack keeps it around)
  store.acknowledge([a1.id]); // read, but not retired (active state)
  assert.ok(store.list().some((m) => m.id === a1.id), "card stays live after ack");

  const res = await client.callTool({ name: "recent_history", arguments: { minutes: 30 } });
  const text = res.content.map((b) => b.text).join("\n");
  assert.match(text, /Review this/);
});

test("move_task in_progress requires the agent declaration and stores it", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const task = store.createTask({ tags: ["unity-free"], title: "T" });
  const missing = await client.callTool({ name: "move_task", arguments: { id: task.id, state: "in_progress" } });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /agent/);
  assert.equal(store.list().find((m) => m.id === task.id).state, "backlog");

  const ok = await client.callTool({ name: "move_task", arguments: { id: task.id, state: "in_progress", agent: AGENT } });
  assert.equal(ok.isError, undefined, ok.content?.[0]?.text);
  assert.deepEqual(store.list().find((m) => m.id === task.id).agent, AGENT);

  const bad = await client.callTool({
    name: "move_task",
    arguments: { id: task.id, state: "questions", agent: { vendor: "skynet", model: "T-800" } },
  });
  assert.equal(bad.isError, true);
  const blank = await client.callTool({ name: "move_task", arguments: { id: task.id, state: "questions", agent: { vendor: "codex", model: "   " } } });
  assert.equal(blank.isError, true);
  const after = store.list().find((m) => m.id === task.id);
  assert.equal(after.state, "in_progress");
  assert.deepEqual(after.agent, AGENT, "a rejected declaration must not touch the card");

  // Re-entry (the human refused the delivery) needs no new declaration.
  store.agentReply(task.id, "done", "done");
  const back = await client.callTool({ name: "move_task", arguments: { id: task.id, state: "in_progress", priority: 1 } });
  assert.equal(back.isError, undefined, back.content?.[0]?.text);
  assert.equal(store.list().find((m) => m.id === task.id).state, "in_progress");
});

test("reply_to_message accepts an agent declaration when a card changes hands", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const task = store.createTask({ tags: ["unity-free"], title: "T" });
  await client.callTool({ name: "move_task", arguments: { id: task.id, state: "in_progress", agent: AGENT } });
  const res = await client.callTool({
    name: "reply_to_message",
    arguments: { id: task.id, text: "taking over", agent: { vendor: "antigravity", model: "Gemini 3.1 Pro", effort: "medium" } },
  });
  assert.equal(res.isError, undefined, res.content?.[0]?.text);
  assert.equal(store.list().find((m) => m.id === task.id).agent.vendor, "antigravity");
});

test("reply_to_message rejects a malformed image target even when a quoted title follows it", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const h1 = store.addHumanMessage("bug report", []);
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-title-ref-"));
  const img = path.join(srcDir, "shot.png");
  fs.writeFileSync(img, "bytes");
  const enc = encodeURIComponent(img);
  const res = await client.callTool({
    name: "reply_to_message",
    arguments: { id: h1.id, text: `see ![Before]($/api/image?path=${enc} "what it shows")`, kind: "done" },
  });
  assert.equal(res.isError, true);
  assert.ok(res.content[0].text.includes("$/api/image"), res.content[0].text);
  assert.equal((store.list().find((m) => m.id === h1.id).thread || []).length, 0);

  const ok = await client.callTool({
    name: "reply_to_message",
    arguments: { id: h1.id, text: `see ![Before](/api/image?path=${enc} "what it shows")`, kind: "done" },
  });
  assert.equal(ok.isError, undefined, ok.content?.[0]?.text);
});

test("tags travel through create_task / move_task and show in list_messages", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const created = await client.callTool({ name: "create_task", arguments: { context: SCOPE, title: "Build on the Mac", tags: ["mac", "unity"] } });
  const id = created.content[0].text;
  assert.deepEqual(store.list().find((m) => m.id === id).tags, ["mac", "unity"]);
  const res = await client.callTool({ name: "list_messages", arguments: {} });
  assert.match(res.content[0].text, new RegExp(`\\[${id}\\].*tags: mac,unity`));
  const moved = await client.callTool({ name: "move_task", arguments: { id, state: "in_progress", agent: AGENT, tags: ["mac"] } });
  assert.equal(moved.isError, undefined, moved.content?.[0]?.text);
  assert.deepEqual(store.list().find((m) => m.id === id).tags, ["mac"]);
});

test("await_replies hands a human video attachment to the agent as a path, next to the images", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-board-video-"));
  const clip = path.join(dir, "clip.mp4");
  fs.writeFileSync(clip, "bytes");
  store.addHumanMessage("regarde le clip", [{ path: clip }]);
  const res = await client.callTool({ name: "await_replies", arguments: { timeoutSeconds: 1 } });
  const texts = res.content.filter((b) => b.type === "text").map((b) => b.text);
  assert.ok(texts.some((t) => t.includes("attached video: clip.mp4") && t.includes(clip)), texts.join("\n"));
  assert.ok(!res.content.some((b) => b.type === "image"), "a video is never inlined as an image block");
});

// --- delivered image bytes ----------------------------------------------------

test("await_replies never hands out the bytes of a data-folder file, or of anything else outside the media roots", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  // Synthetic stand-ins: the same names as the board's secrets, never the real ones.
  const secret = "synthetic-vapid-private-key";
  const uploads = path.join(store.DATA_DIR, "uploads");
  fs.mkdirSync(uploads, { recursive: true });
  const key = path.join(store.DATA_DIR, "vapid-keys.json");
  const besideUploads = path.join(store.DATA_DIR, "beside-uploads.png");
  const htmlUpload = path.join(uploads, "page.html");
  for (const file of [key, besideUploads, htmlUpload]) fs.writeFileSync(file, secret);
  // Both unauthenticated roads that store a path verbatim: POST /api/messages
  // (a human message) and POST /api/reviews/:id/reply (a reply's images).
  store.addHumanMessage("look", [{ path: key }, { path: besideUploads }, { path: `${uploads}${path.sep}..${path.sep}vapid-keys.json` }, { path: htmlUpload }]);
  const card = store.addAgentMessage({ title: "Review this" });
  store.reply(card.id, { text: "ok", images: [{ path: key }] });

  const res = await client.callTool({ name: "await_replies", arguments: { timeoutSeconds: 1 } });
  assert.ok(!res.content.some((b) => b.type === "image"), "no refused attachment may come back as an image block");
  const dump = JSON.stringify(res.content);
  assert.ok(!dump.includes(secret) && !dump.includes(Buffer.from(secret).toString("base64")), "the file's bytes must not appear anywhere in the delivery");
});

test("await_replies still inlines an uploaded image byte for byte, next to an attachment it refuses", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const uploads = path.join(store.DATA_DIR, "uploads");
  fs.mkdirSync(uploads, { recursive: true });
  const upload = path.join(uploads, "1790000000000-shot.png");
  fs.writeFileSync(upload, "uploaded png bytes");
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "review-board-outside-")), "elsewhere.png");
  fs.writeFileSync(outside, "host png bytes");
  store.addHumanMessage("look", [{ path: outside }, { path: upload }]);

  const res = await client.callTool({ name: "await_replies", arguments: { timeoutSeconds: 1 } });
  const images = res.content.filter((b) => b.type === "image");
  assert.equal(images.length, 1, "only the upload is inlined");
  assert.equal(images[0].mimeType, "image/png");
  assert.deepEqual(Buffer.from(images[0].data, "base64"), fs.readFileSync(upload));
  assert.ok(res.content.some((b) => b.text === "attached image: shot.png"));
});

test("MCP rejects progress-only Questions without changing the card", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const card = store.addHumanMessage("Investigation", []);
  const before = JSON.stringify(store.list());
  const response = await client.callTool({ name: "reply_to_message", arguments: { id: card.id, text: "Je compare les erreurs.", kind: "question" } });
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /OWNER DECISION REQUIRED/);
  assert.equal(JSON.stringify(store.list()), before);
  await client.close();
});

test("MCP validates every Questions message before committing a mixed batch", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  const response = await client.callTool({ name: "send_message", arguments: { messages: [
    { title: "FYI", kind: "note", context: SCOPE },
    { title: "Technical investigation", kind: "question", context: "Je compare les erreurs.\nEstimate: 1 h" },
  ] } });
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /OWNER DECISION REQUIRED/);
  assert.deepEqual(store.list(), []);
  assert.equal(store.addAgentMessage({ title: "A real note", kind: "note" }).id, "r1");
  await client.close();
});

test("list_deleted and restore_card bring back a card the human deleted with the ×, under its own id", async () => {
  const { store, mcp } = freshServer();
  const client = await connectedClient(mcp);
  try {
    const card = store.createTask({ tags: ["unity-free"], title: "Deleted by mistake", priority: 1 });
    assert.equal((await client.callTool({ name: "list_deleted", arguments: {} })).content[0].text, "No deleted card");
    store.deleteCard(card.id);
    const listed = (await client.callTool({ name: "list_deleted", arguments: {} })).content[0].text;
    assert.match(listed, /^u1 \[backlog\] deleted \S+ — Deleted by mistake$/);
    const restored = await client.callTool({ name: "restore_card", arguments: { id: card.id } });
    assert.equal(restored.content[0].text, `Restored ${card.id} to backlog`);
    assert.equal(store.list().find((m) => m.id === card.id).priority, 1);
    const again = await client.callTool({ name: "restore_card", arguments: { id: card.id } });
    assert.equal(again.isError, true);
    assert.match(client.getInstructions(), /list_deleted shows it, restore_card puts it back/);
  } finally {
    await client.close();
  }
});
