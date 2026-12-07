// Puts the bot together from the settings: accounts, owner switches, Telegram, model and the bot itself.
import { createAccounts } from './accounts.js';
import { createControl } from './control.js';
import { createTelegram } from './telegram.js';
import { createModel } from './model.js';
import { createBot } from './bot.js';
import { createBundleRunner } from './preview.js';

// bot is null when there is no bot token: the dashboard still works.
export function createRuntime({ cfg, db, media, store, log = () => {}, now, sleep, random }) {
  const clock = { ...(now ? { now } : {}), ...(sleep ? { sleep } : {}) };
  const accounts = createAccounts(db, { maxAccounts: cfg.maxAccounts, ...(now ? { now } : {}) });
  const control = createControl(db, { dataDir: cfg.dataDir, forceStop: cfg.forceStop });
  const model = createModel({ baseUrl: cfg.modelBaseUrl, apiKey: cfg.modelApiKey });
  const bot = cfg.botToken
    ? createBot({
      db, store, media, accounts, control, model, log, ...clock, ...(random ? { random } : {}),
      tg: createTelegram({ token: cfg.botToken, baseUrl: cfg.telegramBaseUrl, log, ...(sleep ? { sleep } : {}) }),
      buttonText: cfg.buttonText, protectContent: cfg.protectContent, shopLink: cfg.shopLink, dataDir: cfg.dataDir,
      makeBundle: createBundleRunner({ python: cfg.previewPython, ffmpeg: process.env.V4_FFMPEG }),
    })
    : null;
  return { accounts, control, model, bot };
}
