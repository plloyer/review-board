"use strict";
const fs = require("fs");
const path = require("path");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { z } = require("zod");
const store = require("./store");
const {
  activeBlockers,
  extractPathRefs,
  RETRO_TEMPLATE_TEXT,
  retroRequiredText,
} = require("../shared/lifecycle");
const { AGENT_VENDORS } = require("../shared/agents");

const isVideoPath = (p) => /\.(mp4|webm|mov)$/i.test(String(p || ""));

// Card scope (PL 2026-10-23/25): every card an agent files is one deliverable it finishes in at
// most 3 h. Enforced here, on create_task and send_message, because every agent client (board.py,
// Claude, Codex, a bare HTTP call) files through these tools; the F7 intake (intake.js) and PL's
// own cards (web.js) never come here. Body: exactly one "Estimate: <hours> h" line <= 3, and at
// most 5 top-level list items (send_message's details count as items).
const MAXIMUM_ESTIMATE_HOURS = 3;
const MAXIMUM_LIST_ITEMS = 5;
const ESTIMATE_LINE = /^\s*Estimate:\s*(\d+(?:[.,]\d+)?)\s*h\b/gim;
const TOP_LEVEL_LIST_ITEM = /^(?:[-*]|\d+[.)])\s/gm;
const PLAYER_REPORT_MARKER = /\[three-crowns-report:[A-Za-z0-9-]{1,64}\]/;

function cardScopeRefusal(context, detailItems = 0) {
  const text = String(context || "");
  const fix =
    "Fix: state its agent-work estimate, at most 3 h (board.py task --estimate <hours>; a direct " +
    "create_task or send_message carries one body line 'Estimate: <hours> h'); more than one " +
    "deliverable: file each as its own card, a remainder that waits on this one with --blocked-by " +
    "(blocked_by on create_task).";
  const refused = (why) => `CARD SCOPE: one card = one deliverable an agent finishes in at most 3 h (PL 2026-10-23); ${why}. ${fix}`;
  const items = (text.match(TOP_LEVEL_LIST_ITEM) || []).length + detailItems;
  if (items > MAXIMUM_LIST_ITEMS) return refused(`the body lists ${items} top-level items, more than ${MAXIMUM_LIST_ITEMS}`);
  const estimates = [...text.matchAll(ESTIMATE_LINE)];
  if (estimates.length !== 1) return refused(`the body needs exactly one 'Estimate: <hours> h' line, found ${estimates.length}`);
  const hours = Number(estimates[0][1].replace(",", "."));
  if (hours > MAXIMUM_ESTIMATE_HOURS) return refused(`estimate ${hours} h is over ${MAXIMUM_ESTIMATE_HOURS} h`);
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// await_replies polls every 500ms and re-reads the same screenshots each time; memoize
// by path+mtime so an unchanged file is only base64-encoded once.
const IMAGE_CACHE_MAX = 50;
const imageCache = new Map();

// Same gate as /api/image: anyone on the network can put any path on a message,
// and this hands the file's bytes to whoever calls await_replies/recent_history.
function imageBlock(imgPath) {
  const file = store.servableMedia(imgPath);
  if (!file) return null;
  try {
    const key = `${file}:${fs.statSync(file).mtimeMs}`;
    const cached = imageCache.get(key);
    if (cached) return cached;
    const ext = path.extname(file).slice(1).toLowerCase();
    const mimeType = `image/${ext === "jpg" ? "jpeg" : ext}`;
    const block = { type: "image", data: fs.readFileSync(file).toString("base64"), mimeType };
    if (imageCache.size >= IMAGE_CACHE_MAX) imageCache.clear(); // ponytail: full-clear instead of real LRU
    imageCache.set(key, block);
    return block;
  } catch {
    return null;
  }
}

// Uploaded files are stored as "<timestamp>-<original name>"; hand the agent back
// the original name — the human names files exactly as the agent asked, so the
// name is part of the message.
function originalName(p) {
  return path.basename(p).replace(/^\d{10,}-/, "");
}

function pushImages(blocks, images) {
  for (const img of images || []) {
    // A video is never inlined; the agent gets the path and reads it itself.
    if (isVideoPath(img.path)) {
      blocks.push({ type: "text", text: `attached video: ${originalName(img.path)} (${img.path})` });
      continue;
    }
    const block = imageBlock(img.path);
    if (!block) continue;
    blocks.push({ type: "text", text: `attached image: ${originalName(img.path)}` });
    blocks.push(block);
  }
}

function formatDelivered(items) {
  const blocks = [];
  for (const m of items) {
    if (m.unblockNotice) {
      blocks.push({ type: "text", text: `[${m.id}] débloquée : ses bloqueurs sont fermés` });
      continue;
    }
    if (m.direction === "human") {
      blocks.push({ type: "text", text: `[${m.id}] the human sent you a message: ${m.title}` });
      if (m.context) blocks.push({ type: "text", text: m.context });
      pushImages(blocks, m.images);
      continue;
    }
    const chosen = m.reply.optionChosen ? ` (chose: "${m.reply.optionChosen}")` : "";
    const decision = m.reply.decision ? ` [decision: ${m.reply.decision}]` : "";
    blocks.push({ type: "text", text: `[${m.id}] reply to "${m.title}"${chosen}${decision}: ${m.reply.text}` });
    pushImages(blocks, m.reply.images);
  }
  return blocks;
}

// Shared by every tool that can set a card's priority (0 = critical, 1 = highest,
// 3 = lowest, absent = normal/2).
const PRIORITY_SCHEMA = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).optional();

// Creation requires a work classification; existing cards remain freely retaggable.
const TAGS_SCHEMA = z
  .array(z.string())
  .optional()
  .describe(
    'create_task requires at least one work tag: "unity" (needs a Unity editor/pool copy), "unity-free" (no Unity editor needed), "koh2" (needs the original game installed). Optional host constraints: "windows", "mac", "linux", or a machine name. On move_task tags remain optional and an empty list clears them.'
  );

const AGENT_SCHEMA = z
  .object({
    vendor: z.enum(Object.keys(AGENT_VENDORS)).describe("Which tool runs you: claude (Claude Code), codex (OpenAI Codex), antigravity (Google Antigravity)."),
    model: z.string().trim().min(1).describe("The model you run on, as the human sees it, e.g. \"Fable 5.1\", \"GPT-5.4\", \"Gemini 3.1 Pro\"."),
    effort: z.string().optional().describe("Optional: your reasoning effort setting if you have one, e.g. \"max\", \"high\", \"medium\"."),
  })
  .optional()
  .describe("Declare who works on the card: {vendor, model, effort}. Required the first time a card enters in_progress; also accepted when handing a card to another agent.");

// Attachment validation (live incident: a path unreadable on the board machine
// renders as a broken image/video there, with no signal back to the agent).
// Checked at the MCP tool boundary, before anything is created/replied — the
// store layer itself stays permissive (addAgentMessage keeps a remote-machine
// path verbatim, which is correct for the file itself, just not for a client
// that never uploaded the bytes first).
function attachmentErrorText(missing) {
  return (
    `Not readable on this machine: ${missing.join(", ")}\n` +
    "These paths are not readable on the board machine. POST the bytes first: /api/upload {dataUrl, filename} -> {path}, then attach that path."
  );
}

function missingLocalPaths(messages) {
  const missing = [];
  for (const m of messages) {
    for (const img of m.images || []) if (!fs.existsSync(img.path)) missing.push(img.path);
    for (const vid of m.videos || []) if (!fs.existsSync(vid.path)) missing.push(vid.path);
  }
  return missing;
}

// Same check for a markdown image/video ref embedded in reply text (e.g. proof
// screenshots): a bare local path or an /api/image?path= target must either
// exist here or already sit under our own data dir — an http(s)/data: URL
// never reaches this list (extractPathRefs skips those).
function missingTextRefs(text) {
  return extractPathRefs(text).filter((p) => !fs.existsSync(p) && !store.isUnderDataDir(path.resolve(p)));
}

// Bumped whenever a tool contract changes (new tool, changed schema/behavior).
// Stateless HTTP has no tools/list_changed channel, so the version rides every
// await_replies trailer instead — a session that connected under an older
// version learns from the delivery text that its cached tool list is stale.
const TOOLS_VERSION = "v18"; // v18: the human's × is a recoverable delete, list_deleted + restore_card (2026-11-29); v17: answer mode on 3+ answer questions, ticked answers + typed text (PL 2026-11-29); v16: no approbation step, done -> landing (PL 2026-11-03); v15: card scope (Estimate line) on create_task/send_message; v14: required work tags; v13: scoped, bounded get_message

function buildServer() {
  // The workflow travels with the MCP handshake so every client learns it without
  // needing the repo's WORKFLOW.md (kept in sync with that file, condensed).
  const WORKFLOW_INSTRUCTIONS = [
    `Review-board workflow (tools ${TOOLS_VERSION}). States: backlog -> in_progress -> questions -> landing -> closed. No approbation step (PL 2026-11-03): he tests the builds and annotates what is wrong.`,
    "Loop: await_replies (at-least-once: acknowledge_messages after reading, or items redeliver; ack = READ, never fixed).",
    "Focused decision read: get_message reads one exact card and its direct thread only, without delivery or acknowledgement. Server-side exact-id scope must allow that card; this read grants no native permission. Never fall back to a global dump after a denied read.",
    "Pick work: the human's feedback backlog cards outrank projet tasks. Player-filed F7 cards ('[F7] ' titles) land in backlog like any feedback card. File your own tasks with create_task. Card scope: every create_task/send_message body carries exactly one line 'Estimate: <hours> h' of at most 3 h and at most 5 top-level list items (one card = one deliverable; split the rest into cards with blocked_by), else the board refuses it.",
    "Dependencies: set_blockers / blocked_by on create_task/move_task (blocked until blockers reach landing/closed; you get a \"débloquée\" delivery). Priority: set_priority / priority 0-3 (0 = critical, 1 = highest, then in order).",
    "Tags (listed by list_messages as tags: a,b): create_task requires at least one work tag for every taskKind: unity (needs a Unity editor/pool copy), unity-free (no Unity editor needed), koh2 (needs the original game installed). request_change explicitly assigns unity-free for board work. F7 intake classifies reports that omit tags as unity for compatibility with shipped game clients; client-supplied work tags take precedence, while malformed or host-only tags are refused. Optional host constraints: windows / mac / linux or a machine name. Never start a card whose tags exclude your machine. Existing cards keep their legacy classification; move_task may replace or clear tags.",
    "Start a card: move_task in_progress with agent {vendor, model, effort} (required the first time: it draws who works the card; reply_to_message also takes agent when a card changes hands). Blocked on the human: reply_to_message kind question (auto-moves to questions). Progress notes: kind update (silent, folded away under a closed \"notes de suivi\" line; free-form). The text of a question or done is the bright box he must read: plain, friendly language, no jargon, and every piece of it needed for him to understand, nothing else (no tag prefixes like [3C-host] or (plloyer-desktop); provenance goes in one final line \"Posted by: <machine>\" that the poster tool adds, not in a prefix; a machine name, id or technical term only when he needs it), readable on its own without the updates.",
    "How to write to PL (question or done): everyday French; no file names, paths, ids, shas, code, abbreviations (TMP, 4K) or English workshop words (critic, build, worktree) unless he needs them, and a card he needs is described first with its id in parentheses (\"le lobby multijoueur (u781)\"). Say what he will see in the game: which screen, where, what differs; say what was changed in plain words before any figure. Questions requires one actual owner decision: Question, two or more possible answers, Recommandation, Conséquence; with three or more answers, one line \"une seule réponse\" or \"plusieurs réponses possibles\" (he ticks boxes; his typed text always comes with them); the store refuses missing or multiple decisions. Technical investigation belongs in in_progress; description and replies remain under Détails. Attach every image you mention, each labelled with what it shows. Bad (u812): \"le critique n'accepte notre capture en 4K réduite de moitié que si elle vient d'un jeu compilé. A) on l'assouplit ; B) on attend un build\", plus a second question and an unlabelled image. Good: \"Cette carte touche la fenêtre « Prisoners in our dungeon » : la liste des nobles ennemis que ton royaume garde en prison. Sur l'image, à gauche le jeu original, à droite notre version. Le texte est maintenant pareil ; ce qui reste différent, c'est le cadre autour des portraits. Valides-tu ce texte ? OUI ou NON. Je recommande OUI.\"",
    "Done with real proof: reply_to_message kind done (auto-moves to landing; no approval wait). Every proof image is labelled: ![Before](/api/image?path=<enc> \"one sentence on what it shows\") - alt = short tag (Before / After / Original), quoted title = what the image shows; both appear over the zoomed image.",
    "Entering landing/closed needs no approval from the human: a reviewed card lands, then closes once merged.",
    "Proof files must be readable by the BOARD's machine. Running elsewhere? First POST the bytes: /api/upload {dataUrl, filename} -> {path}, then reference THAT path. A path from your own disk renders as a broken image on his board.",
    "Reviewed -> merge (the card is in landing) -> close_issue once merged. He tests the builds and files what is wrong as a new card or a comment on the closed card.",
    "He refuses -> the card returns to in_progress; iterate.",
    "A card the human deletes with the board's × is gone from list_messages like a withdrawn one, but kept: list_deleted shows it, restore_card puts it back under its own id.",
    "Board bug or missing tool? request_change — never patch the board yourself.",
    "Every card needs a retrospective before it can close. The work is usually a subagent's: REQUIRE your subagent to end its final report with the three-point retro, and attach it to your kind:done delivery (reply_to_message retro param); close_issue also accepts it late but will refuse a card with none.",
  ].join("\n");

  const server = new McpServer(
    { name: "review-board", version: "1.0.0" },
    { capabilities: { logging: {} }, instructions: WORKFLOW_INSTRUCTIONS }
  );

  server.registerTool("get_message", {
    description: "Read one exact card's text, exact reply/choice/decision and direct associated thread, live or archived. Requires operator-configured exact-id scope (default deny). At most 32 KiB, no attachment paths/bytes, search, batch, parent/sibling expansion, delivery, acknowledgement or permission grant. Text references remain literal; no files are read. Explicit omitted thread count; oversized primary decisions fail without truncation. Do not substitute another reader after an access denial.",
    inputSchema: z.object({
      id: z.string().regex(require("./card-read").CARD_ID).max(13).describe("One exact card id, such as r293; no prefix, wildcard or array."),
      threadLimit: z.number().int().min(0).max(50).default(20).describe("Maximum newest direct thread items; zero returns the card and exact reply only."),
    }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async parameters => {
    try {
      return { content: [{ type: "text", text: JSON.stringify(store.getMessage(parameters)) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
  });

  server.registerTool("record_execution_event", {
    description: "Record immutable, action-scoped execution evidence on an existing card. Reports denial, consent readback, publication and activation separately. Never grants native permission or retries an action. See docs/execution-trace.md for the contract.",
    inputSchema: { cardId: z.string().min(1), event: z.record(z.unknown()) },
  }, async ({ cardId, event }) => {
    try {
      const card = store.recordExecutionEvent(cardId, event);
      return { content: [{ type: "text", text: JSON.stringify(card.execution) }] };
    } catch (error) { return { isError: true, content: [{ type: "text", text: error.message }] }; }
  });

  server.registerTool(
    "send_message",
    {
      description:
        "Queue one or more messages on the human's local review board — a review to look at (attach screenshots via `images` and/or a short clip via `videos` so they can see what it looks like/plays like), a blocking question, or an FYI note. Non-blocking; returns the ids assigned. Each message's context needs exactly one line 'Estimate: <hours> h' of at most 3 h, and context list items plus details at most 5 (card scope).",
      inputSchema: {
        messages: z
          .array(
            z.object({
              title: z.string().describe("Required. For a question, ask it here."),
              kind: z.enum(["review", "question", "note"]).default("review"),
              options: z.array(z.string()).max(8).optional().describe("One-click answers for a question."),
              context: z.string().optional().describe("One line of context."),
              details: z.array(z.string()).optional().describe("Bullet points."),
              images: z
                .array(
                  z.object({
                    path: z.string(),
                    label: z.string().optional().describe('Short tag shown over the image when zoomed: "Before", "After", "Original", "Target".'),
                    caption: z.string().optional().describe("One sentence on what the image shows, so the human knows what he is looking at."),
                  })
                )
                .optional()
                .describe("Absolute local file paths, each with a label and a caption."),
              videos: z.array(z.object({ path: z.string() })).optional().describe("Absolute local video file paths (mp4/webm) — a gameplay/before-after clip."),
              project: z.string().optional(),
            })
          )
          .min(1),
      },
    },
    async ({ messages }) => {
      const missing = missingLocalPaths(messages);
      if (missing.length) return { isError: true, content: [{ type: "text", text: attachmentErrorText(missing) }] };
      // Validate the complete batch before the first card or id is persisted.
      for (const message of messages) {
        const scope = cardScopeRefusal(message.context, (message.details || []).length);
        if (scope) return { isError: true, content: [{ type: "text", text: scope }] };
        if (message.kind === "question") require("../shared/questions").requireDecision(message.context, message.options, message.title);
      }
      const created = messages.map((m) => store.addAgentMessage(m));
      return { content: [{ type: "text", text: created.map((m) => m.id).join(", ") }] };
    }
  );

  server.registerTool(
    "await_replies",
    {
      description:
        "Block until the human replies to a queued message, or sends a new message of their own. Returns everything currently deliverable (replies + human messages). Delivery is at-least-once: items stay queued and will be returned again on every call until you confirm receipt with acknowledge_messages(ids). Never lose data to a dropped response again.",
      inputSchema: {
        timeoutSeconds: z.number().min(1).max(240).default(120),
      },
    },
    async ({ timeoutSeconds }) => {
      const deadline = Date.now() + timeoutSeconds * 1000;
      while (Date.now() < deadline) {
        const delivered = store.peekDeliverable();
        if (delivered.length > 0) {
          const ids = delivered.map((m) => m.id).join(", ");
          return {
            content: [
              ...formatDelivered(delivered),
              {
                type: "text",
                text: `IMPORTANT: after you have read and acted on these, call acknowledge_messages with ids [${ids}] — until you do, they will be re-delivered on every await_replies/check. For a human message, acknowledging only marks it read (it stays on their board until they archive it); once you've fixed what they raised, call reply_to_message to tell them it's resolved. [board tools ${TOOLS_VERSION} — if your session connected under an older version, your cached tool list is stale: reconnect the review-board MCP server to pick up new tools]`,
              },
            ],
          };
        }
        await sleep(500);
      }
      return { content: [{ type: "text", text: "Nothing yet" }] };
    }
  );

  server.registerTool(
    "list_messages",
    {
      description:
        "List the current queue, with direction/kind/status. Read-only: reading a human message here does NOT clear it — after acting on it, call acknowledge_messages (or drain via await_replies), or it stays stuck on the human's board as \"waiting\".",
      inputSchema: {},
    },
    async () => {
      const live = store.list();
      const rows = live.map((m) => {
        let row = `[${m.id}] ${m.direction}/${m.kind}/${m.status}/${m.state || "-"}: ${m.title}`;
        if (m.priority === 0 || m.priority === 1 || m.priority === 3) row += ` p${m.priority}`;
        if (m.tags && m.tags.length) row += ` tags: ${m.tags.join(",")}`;
        // Only the still-active blockers, matching what the board itself shows
        // (a landed/closed blocker no longer counts, even if still listed in
        // blockedBy).
        const active = activeBlockers(m, live);
        if (active.length) row += ` blocked_by: ${active.join(",")}`;
        return row;
      });
      return { content: [{ type: "text", text: rows.length ? rows.join("\n") : "Queue is empty" }] };
    }
  );

  server.registerTool(
    "recent_history",
    {
      description:
        "Re-fetch the full content (text + images) of everything delivered by await_replies in the last N minutes. Use this if a previous await_replies call seems to have dropped its response (e.g. after a timeout or error) — the human's message isn't lost, it's already in history; this hands it back to you. Replays everything delivered to ANY client in the window.",
      inputSchema: { minutes: z.number().min(1).max(1440).default(30) },
    },
    async ({ minutes }) => {
      const cutoff = Date.now() - minutes * 60 * 1000;
      const fromHistory = store.history().filter((m) => {
        // A message the human dismissed without an agent ever having received it
        // (archivedAt but no lastDeliveredAt) must not surface here as if it were live.
        if (m.archivedAt && !m.lastDeliveredAt) return false;
        return m.deliveredAt && new Date(m.deliveredAt).getTime() >= cutoff;
      });
      // A delivered item stays on the live board now that ack keeps cards around
      // (only archive/withdraw removes them) — scan store.list() too, or a card
      // still sitting in its column would look like it was never delivered.
      const fromLive = store.list().filter((m) => m.lastDeliveredAt && new Date(m.lastDeliveredAt).getTime() >= cutoff);
      const seen = new Set();
      const recent = [];
      for (const m of [...fromHistory, ...fromLive]) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        recent.push(m);
      }
      if (recent.length === 0) return { content: [{ type: "text", text: "Nothing delivered in that window" }] };
      return { content: formatDelivered(recent) };
    }
  );

  server.registerTool(
    "withdraw_messages",
    {
      description: "Retire messages you solved yourself, so they stop waiting on the human.",
      inputSchema: { ids: z.array(z.string()).min(1) },
    },
    async ({ ids }) => {
      const removed = store.withdraw(ids);
      return { content: [{ type: "text", text: `Withdrew ${removed} message(s)` }] };
    }
  );

  server.registerTool(
    "list_deleted",
    {
      description:
        "List the cards the human deleted with the board's ×, newest first (id, column it left, deleted at, title). A deleted card is gone from list_messages and the board; restore_card puts it back.",
      inputSchema: {},
    },
    async () => {
      const rows = [...store.listDeleted()]
        .reverse()
        .map((m) => `${m.id} [${m.state}] deleted ${m.deletedAt} — ${m.title}`);
      return { content: [{ type: "text", text: rows.length ? rows.join("\n") : "No deleted card" }] };
    }
  );

  server.registerTool(
    "restore_card",
    {
      description:
        "Put a card the human deleted back on the board under its own id, in the column it left, with its thread, tags, priority and blockers.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const card = store.restoreCard(id, "agent");
      return { content: [{ type: "text", text: `Restored ${card.id} to ${card.state}` }] };
    }
  );

  server.registerTool(
    "acknowledge_messages",
    {
      description:
        "Confirm receipt of items returned by await_replies (replies AND human messages) after you've read/acted on them. Either way this stops re-delivery: an agent reply retires to history only once its card is closed (or has no kanban state); until then, like a human message, it just stops being re-delivered and stays in its column on the board until archived or closed. Also usable after list_messages. After fixing an issue a human filed, call reply_to_message to tell them it's resolved.",
      inputSchema: { ids: z.array(z.string()).min(1) },
    },
    async ({ ids }) => {
      const acked = store.acknowledge(ids);
      return { content: [{ type: "text", text: `Acknowledged ${acked} message(s)` }] };
    }
  );

  server.registerTool(
    "reply_to_message",
    {
      description:
        "Reply under the human's message/issue on their board (e.g. \"fixed in <sha>\"). This is how you tell the human an issue they filed is resolved — acknowledge_messages only marks it read, it no longer removes it from their board. Kind 'question' also moves the card to state questions; kind 'done' moves it to landing. Label every embedded image: ![Before](url \"what it shows\") (alt = short tag such as Before / After / Original, quoted title = one sentence), both are shown over the zoomed image. Embedded proof images must use a path readable by the board's machine — from another machine, POST /api/upload {dataUrl, filename} first and reference the returned path. A kind:'done' delivery should carry the worker's retro param — every card needs one before it can close. Once the fix is merged, finish with close_issue.",
      inputSchema: {
        id: z.string(),
        text: z.string(),
        kind: z
          .enum(["update", "question", "done"])
          .default("update")
          .describe(
            "kind: 'update' (default) for routine progress notes — silent, no notification, folded away as a log he rarely opens, free-form; 'question' when you need the human's input to continue — pings them and moves the card to questions; 'done' when the work on this issue is complete — moves the card to landing, no ping, no approval wait. A question or done is the bright box the human must read: plain, friendly language, no jargon, and every piece of it needed for him to understand, nothing else (no tag prefixes like [3C-host] or (plloyer-desktop); provenance goes in one final line \"Posted by: <machine>\" that the poster tool adds, not in a prefix; a machine name, id or technical term only when he needs it), readable on its own. Write it in everyday French: what he will see in the game, one OUI / NON or A / B question (three or more answers: say une seule réponse or plusieurs réponses possibles) with your recommendation, every image labelled (server instructions: How to write to PL)."
          ),
        retro: z
          .string()
          .optional()
          .describe(
            "Only honored with kind 'done'. Attach the worker's retrospective at delivery time, while the subagent that did the work can still be asked for it."
          ),
        agent: AGENT_SCHEMA,
      },
    },
    async ({ id, text, kind, retro, agent }) => {
      // Validated before agentReply so a rejected call has no side effects at
      // all — nothing stored, no reply recorded (a "done" retro attached to a
      // silent "update" would be premature; see stateAfterAgentReply).
      if (retro && kind !== "done") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: 'retro is only stored on a kind "done" delivery — resend it with your done, or pass it to close_issue',
            },
          ],
        };
      }
      const missing = missingTextRefs(text);
      if (missing.length) return { isError: true, content: [{ type: "text", text: attachmentErrorText(missing) }] };
      store.agentReply(id, text, kind, { retro, agent });
      return { content: [{ type: "text", text: `Replied to ${id}` }] };
    }
  );

  server.registerTool(
    "close_issue",
    {
      description:
        "Mark a task as present in the human's current build (state closed). He retests it there and archives it himself — this does NOT remove the card from his board. Never close before the fix is actually delivered in his build. Requires a retrospective: refuses (with the three-point template) a card that has none stored and none passed here — pass retro, or attach one earlier via reply_to_message's kind:done delivery. Optional note: a final line recorded in the thread.",
      inputSchema: {
        id: z.string(),
        note: z.string().optional(),
        retro: z
          .string()
          .optional()
          .describe(
            `Attaches the retrospective late if the card doesn't already carry one from its done delivery. Required one way or the other before a card can close:\n${RETRO_TEMPLATE_TEXT}`
          ),
      },
    },
    async ({ id, note, retro }) => {
      const msg = store.list().find((m) => m.id === id);
      if (!msg) throw new Error(`No message ${id}`);
      // Validate before mutating: the retro requirement, then the write.
      if (!retro && !msg.retro) return { isError: true, content: [{ type: "text", text: retroRequiredText(id) }] };
      if (retro) store.setRetro(id, retro);
      store.moveTask(id, "closed", note, { actor: "agent" });
      return { content: [{ type: "text", text: `Closed ${id}` }] };
    }
  );

  server.registerTool(
    "create_task",
    {
      description:
        "Add a card to the human's backlog. Every taskKind requires tags containing unity (needs a Unity editor/pool copy), unity-free (no Unity editor needed), or koh2 (needs the original game installed). Defaults to taskKind projet with priority 2 when omitted; use feedback for a player's bug report, with context and optional save download link. Feedback cards, player-filed F7 reports included, start in backlog and outrank project tasks. The context needs exactly one line 'Estimate: <hours> h' of at most 3 h and at most 5 top-level list items (card scope; a player's F7 report is exempt).",
      inputSchema: {
        title: z.string(),
        taskKind: z.enum(["projet", "feedback", "change-request"]).optional().describe("Defaults to projet. feedback files a real feedback/retours card; change-request proposes a change. All require a work tag."),
        context: z.string().optional(),
        project: z.string().optional(),
        blocked_by: z.array(z.string()).optional().describe("Ids of cards that must land/close before this one is unblocked."),
        priority: PRIORITY_SCHEMA,
        no_review: z
          .boolean()
          .optional()
          .describe("Marks a task that needs no code reviewer before it lands — it still shows on the board like any other."),
        tags: TAGS_SCHEMA,
      },
    },
    async ({ title, context, project, blocked_by, priority, no_review, tags, taskKind }) => {
      // A player's F7 report sent to this endpoint instead of the intake is scoped later, like the intake's.
      const playerReport = taskKind === "feedback" && PLAYER_REPORT_MARKER.test(context || "");
      const scope = playerReport ? null : cardScopeRefusal(context);
      if (scope) return { isError: true, content: [{ type: "text", text: scope }] };
      const msg = store.createTask({ title, context, project, blockedBy: blocked_by, priority, noReview: no_review, tags, taskKind });
      // First block stays the bare id (callers parse it as-is); a second block reminds
      // how to wire dependencies/priority, which the bare-id return left easy to miss.
      return {
        content: [
          { type: "text", text: msg.id },
          {
            type: "text",
            text: `Created ${msg.id}. Set dependencies with blocked_by (on create_task/move_task) or the set_blockers tool; priority with the priority param or set_priority.`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "move_task",
    {
      description:
        "Move a task through the board: backlog -> in_progress (you started) -> questions (you need the human — prefer asking via reply_to_message kind question, which moves it automatically) -> landing (done, being merged; no approval wait since 2026-11-03) -> closed (merged, present in the next build he tests). Optional note lands in the thread. Entering in_progress requires agent {vendor, model, effort} unless the card already carries one.",
      inputSchema: {
        id: z.string(),
        state: z.enum(store.TASK_STATES),
        note: z.string().optional(),
        blocked_by: z.array(z.string()).optional().describe("Replaces this card's blockers (ids); empty list unblocks."),
        priority: PRIORITY_SCHEMA,
        agent: AGENT_SCHEMA,
        tags: TAGS_SCHEMA,
        mover: z.string().optional().describe("The tool moving the card; \"board_invariants\" is the tools' single move function."),
      },
    },
    async ({ id, state, note, blocked_by, priority, agent, tags, mover }) => {
      store.moveTask(id, state, note, { blockedBy: blocked_by, priority, actor: "agent", agent, tags, mover });
      return { content: [{ type: "text", text: `Moved ${id} to ${state}` }] };
    }
  );

  server.registerTool(
    "set_blockers",
    {
      description: "Replace a card's blockers; empty list unblocks; a card is blocked while any blocker is not landing/closed.",
      inputSchema: {
        id: z.string(),
        blocked_by: z.array(z.string()),
      },
    },
    async ({ id, blocked_by }) => {
      store.setBlockers(id, blocked_by);
      return { content: [{ type: "text", text: `Set blockers for ${id}: [${blocked_by.join(", ")}]` }] };
    }
  );

  server.registerTool(
    "set_priority",
    {
      description: "Set a card's priority: 0 (critical) to 3 (lowest); absent/2 is normal.",
      inputSchema: {
        id: z.string(),
        priority: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
      },
    },
    async ({ id, priority }) => {
      store.setPriority(id, priority);
      return { content: [{ type: "text", text: `Set priority for ${id}: ${priority}` }] };
    }
  );

  server.registerTool(
    "request_change",
    {
      description:
        "File a change request about the review board itself (new tool, workflow change, bug in the board). Explicitly assigns unity-free (no Unity editor needed); no work-tag argument is needed. It needs the human's validation before anyone builds it — do not implement board changes yourself.",
      inputSchema: {
        title: z.string(),
        details: z.string().optional(),
      },
    },
    async ({ title, details }) => {
      const msg = store.createChangeRequest({ title, details });
      return { content: [{ type: "text", text: msg.id }] };
    }
  );

  return server;
}

module.exports = { buildServer, originalName };
