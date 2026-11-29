"use strict";
// The browser's reply paths (public/app.js), run against a minimal fake card: what he ticks and
// what he types both reach the stored reply, whole. PL (2026-11-29): "tu lis toujours ce qui est
// dans les input boxes aussi que j'écris."
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const Questions = require("../shared/questions");
const source = fs.readFileSync(path.join(__dirname, "../public/app.js"), "utf8");
const start = source.indexOf("async function submitThreadComment");
const end = source.indexOf("// Shared by card() and the overlay's agent body");
const options = ["A : Les ombres des arbres.", "B : La brume au loin.", "C : Les reflets sur l'eau."];
const long = "Je préfère la lumière actuelle, mais les ombres sont trop dures.\n"
  + "Des fois, je peux même te proposer des solutions plus claires, peut-être des idées de baker la light sur le sol. ".repeat(6);

function fakeCard(mode, ticked, typed) {
  const listeners = [];
  const boxes = options.map((option) => {
    const label = { classList: { toggle() {} } };
    return { value: encodeURIComponent(option), checked: ticked.includes(option[0]), closest: () => label };
  });
  const group = { dataset: { mode }, addEventListener: (_, listener) => listeners.push(listener),
    querySelectorAll: () => boxes.filter((box) => box.checked) };
  const textarea = { value: typed };
  const el = {
    querySelector: () => textarea,
    querySelectorAll: (selector) => selector === ".question-choices" ? [group]
      : selector === ".question-choice:checked" ? boxes.filter((box) => box.checked) : boxes,
  };
  const tick = (index) => {
    boxes[index].checked = true;
    listeners.forEach((listener) => listener({ target: { closest: () => boxes[index] } }));
  };
  return { el, boxes, textarea, tick };
}

function loadApp() {
  const posted = [];
  const context = vm.createContext({
    Questions, pendingImages: new Map(), renderPendingRows() {}, refresh() {}, expandedSent: new Set(),
    fetchJSON: async (url, request) => { posted.push({ url, body: JSON.parse(request.body) }); return {}; },
    sendReply: async (id, body) => { posted.push({ url: `/api/reviews/${id}/reply`, body }); },
  });
  vm.runInContext(source.slice(start, end), context);
  return { context, posted };
}

test("ticked answers and his typed text are both stored, his text whole", async () => {
  const { context, posted } = loadApp();
  const card = fakeCard("multiple", ["B", "C"], long);
  await context.submitThreadComment(card.el, ".comment-text", "comment:u1", "Lumière", "u1");
  assert.equal(posted.at(-1).url, "/api/messages/u1/thread-note");
  assert.equal(posted.at(-1).body.text, `Choix : B, C\n\n${long.trim()}`);
  assert.ok(posted.at(-1).body.text.length > 600);
  assert.deepEqual([card.textarea.value, card.boxes.filter((box) => box.checked).length], ["", 0]);
});

test("a multiple-choice question accepts his text alone", async () => {
  const { context, posted } = loadApp();
  await context.submitThreadComment(fakeCard("multiple", [], "Aucune, refais la brume.").el, ".comment-text", "comment:u1", "Lumière", "u1");
  assert.equal(posted.at(-1).body.text, "Aucune, refais la brume.");
});

test("an agent card's reply carries the ticked answers with the text", async () => {
  const { context, posted } = loadApp();
  assert.equal(await context.submitAgentReply(fakeCard("single", ["A"], long).el, ".reply-text", "r1", []), true);
  assert.equal(JSON.stringify(posted.at(-1)), JSON.stringify({ url: "/api/reviews/r1/reply",
    body: { decision: "iteration", text: `Choix : A\n\n${long}`, images: [] } }));
  assert.equal(await context.submitAgentReply(fakeCard("single", [], " ").el, ".reply-text", "r1", []), false);
});

test("a single-choice question keeps one tick; a multiple-choice one keeps all", () => {
  const { context } = loadApp();
  const single = fakeCard("single", [], ""), multiple = fakeCard("multiple", [], "");
  for (const card of [single, multiple]) {
    context.wireQuestionOptions(card.el);
    card.tick(0);
    card.tick(2);
  }
  assert.deepEqual(single.boxes.map((box) => box.checked), [false, false, true]);
  assert.deepEqual(multiple.boxes.map((box) => box.checked), [true, false, true]);
});
