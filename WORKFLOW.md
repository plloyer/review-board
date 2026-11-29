# Board workflow (for the AI agent)

Six states: `backlog` -> `in_progress` -> `questions` -> `approbation` -> `landing` -> `closed`.

Player-filed F7 reports, identified by `[F7] ` titles (the board rewrites the legacy
`F7 : ` and `(player-filed) ` prefixes to `[F7] `), land in `backlog` as ordinary feedback cards the moment the
game files them: no intake approval (PL, 2026-10-06). The ordinary review/landing
gates below still apply to the fix.

## The loop

1. `await_replies` blocks until something is deliverable (his replies, his new feedback). Delivery is at-least-once: call `acknowledge_messages` after reading, or the same items come back every call. Acknowledge means READ, never fixed.
2. Pick work: his `feedback` backlog cards always outrank `projet` tasks. File your own project tasks with `create_task` (they land in backlog). Card scope: every `create_task` and `send_message` body carries exactly one line `Estimate: <hours> h` of at most 3 h and at most 5 top-level list items (one card = one deliverable; file the rest as cards with `blocked_by`), else the board refuses it with a `CARD SCOPE:` error. The F7 intake, an F7 report's marker and the human's own cards are exempt. Pass `no_review: true` for a task that legitimately never needs his review before landing.
3. Starting a card: `move_task(id, "in_progress", agent: {vendor, model, effort})`. `vendor` is `claude`, `codex` or `antigravity`; the board draws that icon on the card with the model and effort (optional) in its tooltip. Required the first time a card enters `in_progress`; `reply_to_message` also takes `agent` when a card changes hands. A card sent back to `backlog` loses its agent.
4. Blocked on him: `reply_to_message(id, kind "question")` — moves the card to `questions` automatically. Routine progress notes use kind `update` (silent, no ping, folded away under "notes de suivi"; free-form). The text of a `question` or `done` is the bright box he must read: plain, friendly language, no jargon, and every piece of it needed for him to understand, nothing else (no tag prefixes like `[3C-host]` or `(plloyer-desktop)`; provenance goes in one final line `Posted by: <machine>` that the poster tool adds, not in a prefix; a machine name, id or technical term only when he needs it), readable on its own.
5. Done with proof: `reply_to_message(id, kind "done")` — moves it to `approbation`. Attach proof as markdown images/videos in the text, each one labelled: `![Before](/api/image?path=<encoded local path> "one sentence on what it shows")`. The alt is a short tag (`Before`, `After`, `Original`, `Target`), the quoted title says what the image shows; both are displayed over the zoomed image so he knows what he is looking at. `send_message` images take the same pair as `label` and `caption`. Real screenshots, never claims. Proof files must be readable by the board machine - from another machine, POST /api/upload {dataUrl, filename} first and use the returned path.
6. He approves (his card replies/notes say so) -> merge, then `move_task(id, "landing")`.
7. The fix is in the build he actually runs -> `close_issue(id, note)`. Never before. He retests closed cards in his build and archives them himself.
8. He refuses / asks changes -> his reply moves it back to `in_progress`; iterate from step 4.

## How to write to PL

A `question` or `done` is the one box he reads, alone, without the notes before it.

- Everyday French. No file names, paths, ids, shas, code, abbreviations (TMP, SDF, 4K) or English
  workshop words (critic, build, worktree, baseline) unless he needs them. A card he needs is
  described first, its id in parentheses: "le lobby multijoueur (u781)".
- Say what he will see in the game: which screen, where on it, what differs. Say what was changed in
  plain words before any figure.
- One question: OUI / NON, or one line per option (`A : <what happens>`), then your recommendation.
  Three or more options: add the line « une seule réponse » or « plusieurs réponses possibles ».
  He ticks boxes and can always type; his reply reads `Choix : B, C`, then his own text.
- Attach every image you mention, each labelled with what it shows.

Bad (u812, his answer: "je sais pas de quoi tu parles"): « le critique visuel n'accepte notre
capture en 4K réduite de moitié que si elle vient d'un jeu compilé. A) on l'assouplit ; B) on
attend un build », plus a second question and one unlabelled image that did not load.

Good: « Cette carte touche la fenêtre « Prisoners in our dungeon » : la liste des nobles ennemis
que ton royaume garde en prison. Sur l'image, à gauche le jeu original, à droite notre version.
Le texte est maintenant pareil à l'original. Ce qui reste différent, c'est le cadre autour des
portraits. On accepte cette carte et on ouvre une carte à part pour le cadre ? OUI ou NON. Je
recommande OUI. »

## Who moves what

You move cards (`move_task`, or automatically via `reply_to_message`/`close_issue`). He answers, approves, archives — he never drags cards.

## Dependencies & priority

Tags (`tags` on `create_task`/`move_task`, shown by `list_messages` as `tags: a,b`) say who CAN take a card: `windows` / `mac` / `linux` for the OS, `unity` when it needs a Unity pass, a machine name (e.g. `3c-unity`) to force one box. No tag = anyone. Never start a card whose tags exclude your machine. The human tags his own cards by typing `#linux`-style words in the text.

Dependencies: `set_blockers` / `blocked_by` on `create_task`/`move_task` (blocked until blockers reach `landing`/`closed`; you get a "débloquée" delivery). Priority: `set_priority` / `priority` 0-3 (0 = critical, 1 = highest, then in order).

Deleted cards: the human's × takes a card off the board and out of `list_messages` like `withdraw_messages`, but the board keeps it whole. `list_deleted` shows it and `restore_card(id)` puts it back under its own id, in the column it left, with its thread, tags, priority and blockers.

## Hard rules

1. His feedback before your project tasks.
2. `acknowledge_messages` = read, not fixed. Never skip it (redelivery floods you); never treat it as closing.
3. Never `closed` before the fix is in the build he runs; never close a card he has not approved.
4. Board bug or missing tool? `request_change` — never patch the board yourself.
5. Entering `landing`/`closed` requires his approval unless the task was created `no_review` — `move_task`/`close_issue` refuse otherwise. Closing a card already in `landing` is free (the approval was paid at the landing door).
6. Every card needs a retrospective before it can close. The work is usually a subagent's, and it's gone by close time — so require your subagent to end its final report with the three points below, and attach them to your `kind:"done"` delivery (`reply_to_message`'s `retro` param). `close_issue` also accepts one late, but refuses a card with none stored and none passed — and so does `move_task(id, "closed")`, the same way, so there's no bypass around the gate:
   - Friction encountered — what slowed the work down or took trial and error.
   - Config/skill gaps — any rule, tool, or instruction that was missing, wrong, or unclear.
   - What to do differently — the one change that would have made this task faster or cleaner.

   A few sentences per point; state "none" explicitly rather than omitting a point. (Canonical wording: `shared/lifecycle.js`'s `RETRO_TEMPLATE_TEXT`.)
