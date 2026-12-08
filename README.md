# Flirtwin

Flirtwin is a self-hosted framework for Telegram Business selling bots for adult creators (adults only). A bot chats for a creator inside her Telegram Business account and sells locked photos and videos for Telegram Stars. Everything that affects selling lives in one settings document per creator, edited in a small web dashboard or through an HTTP API.

Licence: to be decided

## Status

Early. What exists today:

- Dashboard (plain HTML, CSS and JavaScript, no build step) with these sections: Creators, Media, Sales, Templates, Log, Settings.
- Settings store with templates, immutable numbered versions, rollback and a change log.
- HTTP API for all of the above, with optional keys for outside tools.
- Media library with blurred previews, and the paid card code (two card styles, payment ledger, delivery outbox).

There is **no bot runtime yet**: nothing polls or receives Telegram updates, so the Sales screen is empty. Nothing in this repository has been tested against the real Telegram service. Use it for development only.

## Quick start

Needs Node 22.13 or newer. There are no npm dependencies.

    V4_UPLOAD_TOKEN=pick-a-long-secret npm run upload

Open http://127.0.0.1:3100/ and paste the token once. It is kept in your browser, never in a URL. Add a creator under Creators, upload media under Media, then edit her settings.

The preview maker is optional and needs Python with numpy, opencv-python-headless and nudenet, plus ffmpeg for videos. Without them uploads work but previews say "not done".

With Docker (one container per bot, all state in `/data`):

    V4_UPLOAD_TOKEN=pick-a-long-secret docker compose up -d --build

## Dashboard

The sidebar has four sections: Creators, Media, Sales and More (Templates, Log, Settings).

- **Creators**: a table with name, bot on or off, and item count. A creator page is deliberately simple: one big On/Off switch for the bot, one text box for her voice (the persona prompt), a list of items with a price each, an optional bundle, and one Save button. Save applies at once and offers Undo. Small links lead to Advanced settings, History and "What is running".
- **Advanced settings** (per creator): every switch, all four prompts, ladder steps with lines and card style, bundle, tips, credits, timing, follow-ups, welcome back, model, history with roll back, and a review sheet before saving. The simple page changes only the bot switch, the voice, the ladder items and prices, and the bundle, and copies everything else through untouched.
- **Media**: upload (then preview with Approve, Redo with stronger blur, Reject), list and item pages, per creator.
- **Sales**: read-only offers and payments with totals.
- **Templates**: edit the built-in `gold` template, save as a new one, apply to a creator (everything, prompts only, switches only, offers only).
- **Log**: the last 100 changes (who, when, which fields).
- **Settings**: read-only view of what is configured. Keys are shown as yes or no, never as values.

## API

All routes are under `/api/`. Send the dashboard token as `x-v4-token`, or a key as `Authorization: Bearer <key>`. A read key can use read routes and the "check" routes (which write nothing). A write key can use every route. Saves made with a key are logged as `api`.

| route | what |
|---|---|
| `GET /api/schema` | every field with type and bounds |
| `GET /api/creators`, `POST /api/creators` | list, create (starts with the bot off) |
| `GET /api/creators/:c/config?version=` | saved settings, or an older version |
| `POST /api/creators/:c/check` | difference, errors and warnings, writes nothing |
| `POST /api/creators/:c/save` | save (`base_version` required, 409 if stale) |
| `POST /api/creators/:c/toggle` | one switch, saved as a new version |
| `POST /api/creators/:c/rollback` | new version equal to an old one |
| `POST /api/creators/:c/apply-template` | copy a template (`dry_run` shows the difference) |
| `GET /api/creators/:c/history`, `GET /api/log` | versions, change log |
| `GET /api/creators/:c/assemble`, `POST /api/assemble` | exact prompt and plain-word rules, saved or unsaved |
| `GET/POST /api/templates` and `/api/templates/:n/...` | the same routes for templates |
| `GET /api/sales`, `GET /api/settings` | read-only views |

## Rules the code follows

- The bot answers only inside Telegram Business chats. `send.js` is the only file that calls a Telegram send method, and it refuses to run without a `business_connection_id`.
- The offer row is written before anything is sent.
- A paid card that times out or gets a 5xx is marked `unknown` and never resent on its own. A 429 waits `retry_after` and retries.
- Money is recorded first: one transaction writes the ledger row (charge id unique) and queues delivery. Delivery is retried with backoff and does not decide whether the payment counts.
- Stored Telegram file ids (per bot) are reused instead of uploading again.
- A `custom` card without an approved preview is sent as `telegram` style and the reason is stored.
- The end of every prompt is a fixed part written by code. It cannot be edited. It says whether an offer follows, bans long dashes, sets the reply length, keeps everything adults only, never claims the creator is typing, and makes the bot answer honestly (in one short line) if a fan sincerely asks whether he is talking to an AI.
- Prices come from the offer fields, never from prompt text. Text that looks like a bot token or API key is refused.
- The gap between sends is never below 20 seconds.

## Settings (environment variables)

| name | default | meaning |
|---|---|---|
| `V4_UPLOAD_TOKEN` | none, required | dashboard token (8+ characters) |
| `V4_API_READ_KEY` | empty | Bearer key for read routes (16+ characters) |
| `V4_API_WRITE_KEY` | empty | Bearer key for all routes (16+ characters) |
| `V4_READ_ONLY` | `0` | `1` refuses every change with a clear message |
| `V4_DATA_DIR` | `./data` | the one folder with the sqlite file and all media; mount a volume here |
| `V4_UPLOAD_HOST` | `127.0.0.1` | bind address (the Docker image sets `0.0.0.0`) |
| `V4_UPLOAD_PORT` | `3100` | port, `0` picks a free one |
| `V4_UPLOAD_ALLOWED_HOSTS` | empty | extra Host names to accept besides 127.0.0.1 and localhost |
| `V4_BOT_TOKEN` | empty | bot token (only the future bot runtime needs it) |
| `V4_MAX_ACCOUNTS` | `1` | how many Business accounts this bot may serve (1 to 10). Each must be pre-registered with the account's agreement |
| `V4_TELEGRAM_BASE_URL` | `https://api.telegram.org` | point at a fake server in tests |
| `V4_PREVIEW_PYTHON` | `./.venv/bin/python` if present, else `python3` | Python with numpy, opencv and nudenet |
| `V4_FFMPEG` | `ffmpeg` | ffmpeg binary for video previews |
| `V4_BUTTON_TEXT` | empty | replaces the two built in custom card buttons (chosen in the settings) |
| `V4_SHOP_LINK` | empty | bot link that opens the shop, shown as `vip app >` on custom cards |
| `V4_INTAKE_URL` | empty | n8n form that fills a creator's personality form (Fill from her details). Empty = off |
| `V4_PROTECT_CONTENT` | `true` | `protect_content` on delivered clean files |

A `.env` file in this folder is read too (see `.env.example`). Real environment values win. The `V4_` prefix is the name prefix of every setting.

## Tests

    npm test

Offline: a fake Telegram server on 127.0.0.1 and a fake clock. The preview tests need the Python from `V4_PREVIEW_PYTHON` and ffmpeg, and say so when they skip.

An optional browser smoke script (not part of `npm test`) loads the dashboard in Chromium or Chrome and fails on any console error:

    npm run smoke

## Not built

- The bot runtime: nothing polls or receives Telegram updates, there is no webhook or `getUpdates` loop, and nothing chooses which item to send. `cards.handleUpdate()` is ready to be fed updates.
- Nothing starts `resumePending()` or its retry timer at boot, because there is no boot yet.
- No handling of the `purchased_paid_media` update for `telegram` style cards, no refunds, no manual resend for offers stuck in `unknown`, no limit on outbox retries.
- No "try a fan line" preview of a reply, no per-version sales stats, no MCP connector.
- One shared token for the dashboard, no user accounts, no HTTPS (put it behind a tunnel or a reverse proxy).
- The settings the bot would read (switches, ladder, timing) are stored and validated, but no code uses them yet.

## Not tested (needs a live Telegram test)

- Whether `protect_content` works in a Business chat for the delivered file.
- Whether an inline URL button with an invoice link works inside a Business chat, and whether `createInvoiceLink` accepts `business_connection_id` for Stars there.
- Whether payment updates arrive for payments started from a Business chat.
- Whether a file id taken from a `sendPaidMedia` result is reusable.
- The Docker image builds and the dashboard starts in it (checked by hand once), but previews and `compose.yml` have not been exercised inside the container.
