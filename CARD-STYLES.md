# Card styles and blur: test notes (2026-12-08)

Notes from testing locked cards with real Telegram Business accounts.

## Blur

- Old look: the private parts sat under a hard-edged square box. It looked bad.
- Now: a soft oval mask, bigger than the detected box, with a wide feather (`tools/preview/blurlib.py`, `tools/preview/preview.py`).
- Stronger default: whole picture sigma 18, private parts sigma 90 (`preview.js` `strengthParams`). Redo raises both.
- Target look: the body shape and face mood still read, nothing private does.

## Button

- Default text is now `🔓 Unlock ⭐{stars}` (`V4_BUTTON_TEXT`).
- `InlineKeyboardButton.style` takes `primary` (blue), `success` (green) or `danger` (red). Not wired into the config yet.
- Button text is plain text plus emoji. No bold or other rich text in a normal inline button.

## Card styles tried

All sent from a test account to the test fan:

1. Custom card: blurred photo, caption, colour button (blue, green, red).
2. HTML caption: bold, italic, strikethrough price, spoiler, quote.
3. Native Telegram paid media, one photo and a 3 photo album.
4. Designed covers: lock badge, price fade, gold VIP frame, neon text.
5. Bundle covers: strips, polaroid stack, big plus small grid.
6. Bundle grids like a VIP card: name and handle, 2x2 plus 3 grid, play icons, "+29 more pics & vids · 5 bundles", one line, colour button.
7. Spoiler shimmer with the caption above the photo.

None are built into the card code yet. Next: pick the styles, then make the cover and the button style per offer settings.

## Rich messages (Bot API 10.1+)

`sendRichMessage` can send a heading, a photo collage, paragraphs and coloured button rows (`<tg-collage>`, `<tg-button-row>`). Media goes in `rich_message.media` and is referenced as `tg://photo?id=...`.

Problems found:

- Sent on behalf of a Business account: `400 RICH_MESSAGE_UNSUPPORTED`. The docs say the business user must be able to send rich messages themselves, both test business accounts are not Premium, which is the likely cause.
- Sent from the bot's own chat: `403 bot can't initiate conversation with a user` until the fan presses Start on the bot.

## Other issues seen

- One send in each batch failed with a network error and was marked `unknown`. By design it is not resent.
- A fan's photos are stored only as `[sent a photo]`. The files are not kept, so they cannot be fetched later.

## Locked look (2026-12-08)

Chosen after the tests above. It replaces the earlier "pick the styles" step.

**Media**

- Every preview is 4:5, 1024x1280, whatever the item is.
- Blurred. Nothing is drawn on it: no text, lock, price or "+N" overlay.
- A single video preview, and any bundle that holds a video, plays: at most 3 seconds, sent with `sendVideo`. It carries a silent audio track so Telegram does not turn it into a GIF.
- A bundle is one picture or clip with the pieces touching, no lines between them: 4 is 2+2, 5 is 2+3, 7 is 2+2+3. A flip-through loop of all pieces also works.

**Text**

- Caption: one bold line in the creator's own texting voice. No info line such as piece counts.
- Directly under it, no blank line: a text link `vip app >` that opens the whole catalogue (`V4_SHOP_LINK`, only for creators with a catalogue). A creator's own `card.vip_link` setting, such as a profile in a mini app, wins over it. The button always asks to pay straight away.

**Button** (one, full width)

- Blue (`primary`): `Open it 🔞• ☆{stars}`
- Red (`danger`): `Unlock now 🔓• ☆{stars}`
- Settings, Card, button: `cycle` (default, takes turns per fan), `open` or `unlock`. In the dashboard and in the config API as `card.button`.

**Not used:** rich messages, albums, arrow slideshows, a second button.

**Status:** built for single photo and video cards: previews are made on upload (dashboard or API), videos get a 3 second moving preview, and the card carries the caption and button above. A bundle of 2 to 10 is one collage made from the approved previews (moving when it holds a video); every item must be approved.

**Size:** from the Telegram iOS source: the card is as wide as the picture unless a caption line is wider, which stretches it (videos further than photos). Caption lines are wrapped at 24 characters. On the largest iPhones a 4:5 video can still draw about 4% narrower than a photo. Android not checked.
