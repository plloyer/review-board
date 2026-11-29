# Review Board

A local Electron app: a coding-session AI queues reviews, questions, and notes
to you over MCP; you reply, comment, or approve in the board; the session
picks the reply back up and continues right where it was.

## Run it

```bash
npm install
npm start
```

Opens a window on `http://localhost:5677`. Leave it running while you work —
messages sent while it's closed just fail to reach it (v1 has no queue-while-closed
or tray icon; see Skipped below).

On an always-on server, run it without Electron instead:

```bash
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
REVIEW_BOARD_DATA_DIR=/var/lib/review-board REVIEW_BOARD_NO_SUMMARY=1 node headless.js
```

Same web app, MCP endpoint and Web Push; no window, desktop notification or clipboard paste.
It listens on `127.0.0.1:5677` (`REVIEW_BOARD_HOST`, `REVIEW_BOARD_PORT`): put a reverse proxy
such as `tailscale serve` in front, since the board has no authentication. Player-filed
F7 reports land straight in the backlog as feedback cards; there is no intake approval
and no owner sign-in (`REVIEW_BOARD_PL_SECRET` is no longer read).
`REVIEW_BOARD_ICON` (a PNG path) and `REVIEW_BOARD_TITLE` replace the icon and the name a
phone shows for the board added to its home screen (and the notification icon).

## Point a coding session at it

Add to that project's `.mcp.json`:

```json
{
  "mcpServers": {
    "review-board": {
      "type": "http",
      "url": "http://localhost:5677/mcp",
      "timeout": 300000
    }
  }
}
```

`timeout` must exceed the longest `await_replies` wait (max 240s).

## Tools

| Tool | Direction | Notes |
|---|---|---|
| `send_message` | AI → you | Non-blocking, batch of messages, returns ids |
| `await_replies` | you → AI | Blocks (default 120s, max 240s); call again on timeout |
| `list_messages` | — | Current queue with direction/kind/status |
| `get_message` | - | One exact card/reply/direct thread; operator-scoped, default deny, at most 32 KiB; no acknowledgement. [Contract](docs/targeted-card-read.md) |
| `withdraw_messages` | — | Retire messages the AI solved itself |
| `list_deleted` | — | Cards the human deleted with the board's ×, newest first |
| `restore_card` | — | Put a deleted card back under its own id, whole |

The board's × is a recoverable delete: `DELETE /api/messages/:id` moves the card into the
store's `deleted` list (journal `removed`, `reason: "deleted"`), answering 409 with a French
question when the card is unfinished and an open card waits on it or an agent works it, until
`?confirm=1`. `GET /api/deleted` lists them; `POST /api/messages/:id/restore` puts one back
(journal `restored`). The page offers « Annuler » for 8 s and « Cartes supprimées » (30 days).

A message: `title` (required), `kind` (`review` default / `question` / `note`),
`options` (one-click answers, max 8), `context`, `details` (bullets), `images`
and `videos` (absolute local file paths — the board reads them directly, no
upload; videos render as `<video controls>`), `project`.

You can also type into the board's own compose box; that lands as a message
*from you* and is delivered on the AI's next `await_replies` call, which is
how a reply becomes a real back-and-forth rather than a one-shot approval.

## Skipped for v1 (ponytail: shortest thing that works)

- No image annotation/markup — before/after images just render side by side.
- No "keep receiving while the window is closed" — the app must be running.
- No packaging/installer — `npm start` only.
- No `Play://`-style deep link into an editor (that needs an editor bridge this
  app doesn't have).

Add any of these when they're actually missed.

## Testing

Run `node --test tests/*.test.js` (or `npm test`) before restarting the app after
changes to `server/`. Tests run against a temp data dir and never touch `data/`.

Owner questions use `shared/questions.js` in the browser and server. A local client
can pass JSON `{"text":"..."}` on stdin to `node tools/validate-question.js` and read
the same parser result on stdout, without loading the store or using the network.
The contract preserves decimal versions such as `5.5` and accepts one clearly
marked recommended answer `(recommandé)` or `(recommandée)`, as well as the existing
explicit recommendation forms. Unrelated, negated or multiple marked answers do
not supply a recommendation. A question with three or more answers must say
« une seule réponse » or « plusieurs réponses possibles »; a stored question from
before that rule still renders and lets him tick several. The board shows the answers
as boxes beside the reply box and stores `Choix : B, C`, then his text, verbatim
(`composeAnswer`). `tests/fixtures/owner-decision-cases.json` is the
common Python/MCP fixture set; its `owner-decision-q.txt` is the exact regression input.

Player bug reports can upload a Three Crowns save with `POST /api/upload`
using JSON `{dataUrl: "data:application/octet-stream;base64,...", filename: "save.tc"}`.
Saves are limited to 32 MiB. Existing image/video uploads still work. The response
contains `path` and a relative `downloadUrl`; resolve that URL against the board's
network address. `GET /api/file?path=...` serves identical bytes as an octet-stream
attachment, restricted to `.tc` saves and media (png/jpg/jpeg/gif/webp/mp4) inside
`data/uploads/` (including real-path checks). `GET /api/image?path=...` serves only
that media, from `data/uploads/` or the Game Bar `~/Videos/Captures` folder; anything
else on either route is a bare 404. MCP delivery (`await_replies`, `recent_history`)
inlines the same media only and skips any other attachment.

Call the MCP `create_task` tool with `taskKind: "feedback"`, `title`, and `context`
(Markdown, optionally linking to `downloadUrl`) to file a real feedback card in
the backlog/retours group. Every new card also requires `tags` containing at least
one work classification: `unity` (needs a Unity editor/pool copy), `unity-free`
(no Unity editor needed), or `koh2` (needs the original game installed).
This applies to every `taskKind`, including `feedback` and `change-request`.
`request_change` explicitly assigns `unity-free` because it proposes board work.
Existing cards are unchanged; `move_task` can still replace or clear their tags.
The public F7 intake accepts the same work tags. Shipped game clients omit `tags`,
so the intake explicitly classifies those reports as `unity`: a player's in-game
bug is fixed in the Unity project. Client-supplied work tags take precedence.
Malformed tags, empty arrays and host-only tags return a JSON-RPC `-32602` error
naming the choices, without changing storage. Direct MCP `create_task` still
requires a work tag, and (card scope, `server/mcp.js` `cardScopeRefusal`) a context with
exactly one line `Estimate: <hours> h` of at most 3 h and at most 5 top-level list items;
`send_message` too. A `feedback` context carrying an F7 report marker is exempt. Replays of an existing report marker still return its
original card, including legacy untagged cards.
The HTTP MCP endpoints are `/mcp` and `/mcp-live`;
there is no separate REST create-task endpoint. Omitting `taskKind` still creates
a `projet` card, and the first MCP result block remains the bare card id.
Feedback context appears on compact cards and in full in expanded cards/overlays.
`projet` and `change-request` cards now also show their context (a change request's
`details`) on the sent card and in the overlay, and `await_replies` delivers it with the card.
