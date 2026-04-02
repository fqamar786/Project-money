import express from "express";

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const BASE_URL = `https://api.telegram.org/bot${BOT_TOKEN}`;
const PORT = process.env.PORT || 3000;
const CBR_DAILY_URL = "https://www.cbr.ru/scripts/XML_daily_eng.asp";
const ADMIN_CHAT_ID = process.env.ADMIN_CHAT_ID || "";
const SERVICE_NAME = process.env.SERVICE_NAME || "Money Exchange Trust Russia (MET Russia)";
const PAY_BANK_NAME = process.env.PAY_BANK_NAME || "YOUR_BANK_NAME";
const PAY_ACCOUNT_NAME = process.env.PAY_ACCOUNT_NAME || "YOUR_FULL_NAME";
const PAY_ACCOUNT_DETAILS = process.env.PAY_ACCOUNT_DETAILS || "YOUR_ACCOUNT_OR_CARD";
const SUPPORT_USERNAME = process.env.SUPPORT_USERNAME || "";

if (!BOT_TOKEN) {
  throw new Error("Missing TELEGRAM_BOT_TOKEN in environment variables");
}

const app = express();
app.use(express.json());

// Demo-only memory storage. Replace with a database in production.
const userStates = new Map();
const submittedRequests = new Map();
const ratesCache = { value: null, ts: 0 };
const CACHE_MS = 5 * 60 * 1000;

function escapeHtml(text = "") {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatMoney(value, digits = 2) {
  return Number(value).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function getMainKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "📊 Check Rates", callback_data: "menu_rates" },
        { text: "💱 Convert", callback_data: "menu_convert" },
      ],
      [
        { text: "💸 Send Money", callback_data: "menu_sendmoney" },
        { text: "📦 Status", callback_data: "menu_status" },
      ],
      [{ text: "ℹ️ Help", callback_data: "menu_help" }],
    ],
  };
}

function getTransferKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "RUB → USD", callback_data: "pair_RUB_USD" },
        { text: "USD → RUB", callback_data: "pair_USD_RUB" },
      ],
      [
        { text: "RUB → EUR", callback_data: "pair_RUB_EUR" },
        { text: "EUR → RUB", callback_data: "pair_EUR_RUB" },
      ],
      [
        { text: "RUB → CNY", callback_data: "pair_RUB_CNY" },
        { text: "CNY → RUB", callback_data: "pair_CNY_RUB" },
      ],
      [
        { text: "RUB → INR", callback_data: "pair_RUB_INR" },
        { text: "INR → RUB", callback_data: "pair_INR_RUB" },
      ],
      [
        { text: "RUB → PKR", callback_data: "pair_RUB_PKR" },
        { text: "PKR → RUB", callback_data: "pair_PKR_RUB" },
      ],
      [{ text: "❌ Cancel", callback_data: "cancel_flow" }],
    ],
  };
}

function setUserState(chatId, patch) {
  const current = userStates.get(chatId) || {};
  userStates.set(chatId, { ...current, ...patch });
}

function resetUserState(chatId) {
  userStates.delete(chatId);
}

async function fetchDailyRates() {
  const now = Date.now();
  if (ratesCache.value && now - ratesCache.ts < CACHE_MS) {
    return ratesCache.value;
  }

  const res = await fetch(CBR_DAILY_URL, { cache: "no-store" });
  if (!res.ok) throw new Error("Failed to fetch CBR rates");

  const xml = await res.text();
  const dateMatch = xml.match(/<ValCurs[^>]*Date="([^"]+)"/i);
  const date = dateMatch ? dateMatch[1] : null;

  const valuteBlocks = [...xml.matchAll(/<Valute ID="([^"]+)">([\s\S]*?)<\/Valute>/g)];
  const rates = valuteBlocks.map(([, id, body]) => {
    const get = (tag) => {
      const m = body.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"));
      return m ? m[1].trim() : "";
    };

    const nominal = Number(get("Nominal") || "1");
    const value = Number((get("Value") || "0").replace(",", "."));

    return {
      id,
      numCode: get("NumCode"),
      charCode: get("CharCode"),
      nominal,
      name: get("Name"),
      value,
      perUnit: value / nominal,
    };
  });

  const payload = { date, rates };
  ratesCache.value = payload;
  ratesCache.ts = now;
  return payload;
}

async function getRateToRub(code) {
  const upper = code.toUpperCase();
  if (upper === "RUB") return 1;

  const { rates } = await fetchDailyRates();
  const item = rates.find((r) => r.charCode === upper);
  if (item) return item.perUnit;

  // Demo fallback. Replace with a real source before using live.
  const manual = {
    INR: 0.96,
    PKR: 0.31,
  };

  if (manual[upper]) return manual[upper];
  throw new Error(`Currency ${upper} not configured`);
}

async function convertAmount(amount, from, to) {
  const fromRub = await getRateToRub(from);
  const toRub = await getRateToRub(to);
  return (amount * fromRub) / toRub;
}

async function telegram(method, payload) {
  const res = await fetch(`${BASE_URL}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Telegram ${method} failed: ${body}`);
  }

  return res.json();
}

async function sendMessage(chatId, text, extra = {}) {
  return telegram("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    ...extra,
  });
}

async function answerCallback(callbackQueryId, text = "Done") {
  return telegram("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    text,
  });
}

function helpText() {
  const support = SUPPORT_USERNAME ? `Support: @${SUPPORT_USERNAME}` : "Support: contact admin in your deployment";
  return [
    `<b>${escapeHtml(SERVICE_NAME)}</b>`,
    "",
    "Commands:",
    "/start - open main menu",
    "/help - show help",
    "/rates - show main official rates",
    "/usd - show USD to RUB",
    "/eur - show EUR to RUB",
    "/cny - show CNY to RUB",
    "/convert 100 USD RUB - convert currency",
    "/sendmoney - start transfer request",
    "/status - check latest request status",
    "/cancel - cancel current flow",
    "",
    support,
    "⚠️ Transfer requests are manual.",
    "⚠️ For live money movement, complete legal, AML/KYC, and banking compliance first.",
  ].join("\n");
}

async function buildRatesMessage() {
  const { date, rates } = await fetchDailyRates();
  const wanted = ["USD", "EUR", "CNY", "GBP", "TRY", "KZT"];
  const items = wanted
    .map((code) => rates.find((r) => r.charCode === code))
    .filter(Boolean);

  const lines = [
    "<b>📊 Official Bank of Russia rates</b>",
    date ? `Date: ${escapeHtml(date)}` : "",
    "",
    ...items.map((r) => `${r.charCode}: <b>${r.perUnit.toFixed(4)}</b> RUB`),
    "",
    "Try: <code>/convert 100 USD RUB</code>",
  ].filter(Boolean);

  return lines.join("\n");
}

async function buildSingleRateMessage(code) {
  const rate = await getRateToRub(code);
  return `<b>${escapeHtml(code.toUpperCase())} to RUB</b>\n1 ${escapeHtml(code.toUpperCase())} = <b>${rate.toFixed(4)}</b> RUB`;
}

async function buildConvertMessage(text) {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 4) {
    return "Usage: <code>/convert 100 USD RUB</code>";
  }

  const [, amountRaw, from, to] = parts;
  const amount = Number(amountRaw.replace(",", "."));
  if (!Number.isFinite(amount) || amount <= 0) {
    return "Please enter a valid positive amount. Example: <code>/convert 100 USD RUB</code>";
  }

  const result = await convertAmount(amount, from, to);

  return [
    "<b>💱 Conversion</b>",
    `${formatMoney(amount)} ${escapeHtml(from.toUpperCase())} = <b>${formatMoney(result, 4)} ${escapeHtml(to.toUpperCase())}</b>`,
    "",
    "Based on configured reference rates.",
  ].join("\n");
}

function startText() {
  return [
    `<b>Welcome to ${escapeHtml(SERVICE_NAME)}</b>`,
    "",
    "Choose an option below:",
    "• Check exchange rates",
    "• Convert currencies",
    "• Submit a transfer request",
    "• Check request status",
    "",
    "⚠️ Transfer requests are processed manually.",
  ].join("\n");
}

async function startSendMoneyFlow(chatId) {
  setUserState(chatId, { step: "choose_pair", request: {} });
  await sendMessage(chatId, "<b>💸 Select transfer type</b>", {
    reply_markup: getTransferKeyboard(),
  });
}

function pairToLabels(pair) {
  const [from, to] = pair.split("_");
  return { from, to };
}

function buildStatusMessage(chatId) {
  const last = submittedRequests.get(chatId);
  if (!last) {
    return "No submitted request found yet. Use <code>/sendmoney</code> to create one.";
  }

  return [
    "<b>📦 Latest Request Status</b>",
    `Status: <b>${escapeHtml(last.status)}</b>`,
    `Pair: ${escapeHtml(last.pair || "")}`,
    `Amount: ${escapeHtml(last.amount || "")}`,
    last.receiverName ? `Receiver: ${escapeHtml(last.receiverName)}` : "",
    last.createdAt ? `Created: ${escapeHtml(last.createdAt)}` : "",
  ].filter(Boolean).join("\n");
}

async function handleTextMessage(message) {
  const chatId = message.chat?.id;
  const text = message.text?.trim();
  if (!chatId || !text) return;

  const state = userStates.get(chatId) || {};

  if (text === "/cancel") {
    resetUserState(chatId);
    await sendMessage(chatId, "✅ Current flow cancelled.", {
      reply_markup: getMainKeyboard(),
    });
    return;
  }

  if (text === "/start") {
    resetUserState(chatId);
    await sendMessage(chatId, startText(), {
      reply_markup: getMainKeyboard(),
    });
    return;
  }

  if (text === "/help") {
    await sendMessage(chatId, helpText(), {
      reply_markup: getMainKeyboard(),
    });
    return;
  }

  if (text === "/rates") {
    await sendMessage(chatId, await buildRatesMessage(), {
      reply_markup: getMainKeyboard(),
    });
    return;
  }

  if (text === "/usd") {
    await sendMessage(chatId, await buildSingleRateMessage("USD"), {
      reply_markup: getMainKeyboard(),
    });
    return;
  }

  if (text === "/eur") {
    await sendMessage(chatId, await buildSingleRateMessage("EUR"), {
      reply_markup: getMainKeyboard(),
    });
    return;
  }

  if (text === "/cny") {
    await sendMessage(chatId, await buildSingleRateMessage("CNY"), {
      reply_markup: getMainKeyboard(),
    });
    return;
  }

  if (text === "/status") {
    await sendMessage(chatId, buildStatusMessage(chatId), {
      reply_markup: getMainKeyboard(),
    });
    return;
  }

  if (text.startsWith("/convert")) {
    await sendMessage(chatId, await buildConvertMessage(text), {
      reply_markup: getMainKeyboard(),
    });
    return;
  }

  if (text === "/sendmoney") {
    await startSendMoneyFlow(chatId);
    return;
  }

  if (state.step === "await_amount") {
    const amount = Number(text.replace(",", "."));
    if (!Number.isFinite(amount) || amount <= 0) {
      await sendMessage(chatId, "Please enter a valid amount.");
      return;
    }

    const { from, to } = pairToLabels(state.request.pair);
    const estimate = await convertAmount(amount, from, to);

    setUserState(chatId, {
      step: "await_receiver_name",
      request: { ...state.request, amount, estimate },
    });

    await sendMessage(
      chatId,
      [
        `<b>Transfer Summary</b>`,
        `Pair: ${escapeHtml(from)} → ${escapeHtml(to)}`,
        `Amount: ${formatMoney(amount)} ${escapeHtml(from)}`,
        `Estimated result: ${formatMoney(estimate)} ${escapeHtml(to)}`,
        "",
        "Enter receiver full name:",
      ].join("\n")
    );
    return;
  }

  if (state.step === "await_receiver_name") {
    setUserState(chatId, {
      step: "await_bank_name",
      request: { ...state.request, receiverName: text },
    });
    await sendMessage(chatId, "Enter receiver bank name:");
    return;
  }

  if (state.step === "await_bank_name") {
    setUserState(chatId, {
      step: "await_account_number",
      request: { ...state.request, bankName: text },
    });
    await sendMessage(chatId, "Enter receiver account number:");
    return;
  }

  if (state.step === "await_account_number") {
    setUserState(chatId, {
      step: "await_branch_details",
      request: { ...state.request, accountNumber: text },
    });
    await sendMessage(chatId, "Enter IFSC / IBAN / branch details:");
    return;
  }

  if (state.step === "await_branch_details") {
    setUserState(chatId, {
      step: "await_payment_proof",
      request: { ...state.request, branchDetails: text },
    });

    await sendMessage(
      chatId,
      [
        "<b>Step 2: Send payment to admin account</b>",
        "",
        `Bank: ${escapeHtml(PAY_BANK_NAME)}`,
        `Name: ${escapeHtml(PAY_ACCOUNT_NAME)}`,
        `Account/Card: ${escapeHtml(PAY_ACCOUNT_DETAILS)}`,
        "",
        "After payment, upload screenshot here.",
      ].join("\n")
    );
    return;
  }

  await sendMessage(chatId, "Use the menu below.", {
    reply_markup: getMainKeyboard(),
  });
}

async function handlePhotoMessage(message) {
  const chatId = message.chat?.id;
  if (!chatId) return;

  const state = userStates.get(chatId) || {};
  if (state.step !== "await_payment_proof") {
    await sendMessage(chatId, "Photo received. If this is for a payment, start with /sendmoney first.");
    return;
  }

  const req = state.request || {};
  resetUserState(chatId);

  const saved = {
    ...req,
    status: "Pending verification",
    createdAt: new Date().toISOString(),
  };
  submittedRequests.set(chatId, saved);

  await sendMessage(
    chatId,
    [
      "✅ Payment screenshot received.",
      "Your request is now <b>Pending verification</b>.",
      "Use <code>/status</code> anytime to check your latest request.",
    ].join("\n"),
    { reply_markup: getMainKeyboard() }
  );

  if (ADMIN_CHAT_ID) {
    const adminText = [
      "<b>New Transfer Request</b>",
      `User chat ID: ${chatId}`,
      `Pair: ${escapeHtml(req.pair || "")}`,
      `Amount: ${escapeHtml(req.amount || "")}`,
      `Estimated: ${req.estimate ? escapeHtml(req.estimate.toFixed(2)) : "n/a"}`,
      `Receiver: ${escapeHtml(req.receiverName || "")}`,
      `Bank: ${escapeHtml(req.bankName || "")}`,
      `Account: ${escapeHtml(req.accountNumber || "")}`,
      `Branch/IFSC/IBAN: ${escapeHtml(req.branchDetails || "")}`,
    ].join("\n");

    try {
      await sendMessage(ADMIN_CHAT_ID, adminText);
    } catch (e) {
      console.error("Failed to notify admin", e);
    }
  }
}

async function handleCallbackQuery(callbackQuery) {
  const chatId = callbackQuery.message?.chat?.id;
  const data = callbackQuery.data;
  if (!chatId || !data) return;

  await answerCallback(callbackQuery.id);

  if (data === "menu_rates") {
    await sendMessage(chatId, await buildRatesMessage(), { reply_markup: getMainKeyboard() });
    return;
  }

  if (data === "menu_convert") {
    await sendMessage(chatId, "Send conversion like this: <code>/convert 100 USD RUB</code>", {
      reply_markup: getMainKeyboard(),
    });
    return;
  }

  if (data === "menu_sendmoney") {
    await startSendMoneyFlow(chatId);
    return;
  }

  if (data === "menu_status") {
    await sendMessage(chatId, buildStatusMessage(chatId), { reply_markup: getMainKeyboard() });
    return;
  }

  if (data === "menu_help") {
    await sendMessage(chatId, helpText(), { reply_markup: getMainKeyboard() });
    return;
  }

  if (data === "cancel_flow") {
    resetUserState(chatId);
    await sendMessage(chatId, "❌ Flow cancelled.", { reply_markup: getMainKeyboard() });
    return;
  }

  if (data.startsWith("pair_")) {
    const pair = data.replace("pair_", "");
    setUserState(chatId, { step: "await_amount", request: { pair } });
    await sendMessage(chatId, `Enter amount for <b>${escapeHtml(pair.replace("_", " → "))}</b>:`);
  }
}

app.get("/", (_req, res) => {
  res.send(`${SERVICE_NAME} Telegram bot is running.`);
});

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/set-webhook", async (req, res) => {
  const baseUrl = req.query.base_url;
  if (!baseUrl) {
    return res.status(400).json({ ok: false, message: "Pass ?base_url=https://your-domain.com" });
  }

  try {
    const result = await telegram("setWebhook", { url: `${baseUrl}/webhook` });
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.post("/webhook", async (req, res) => {
  res.sendStatus(200);
  const update = req.body;

  try {
    if (update?.message?.text) {
      await handleTextMessage(update.message);
      return;
    }
    if (update?.message?.photo) {
      await handlePhotoMessage(update.message);
      return;
    }
    if (update?.callback_query) {
      await handleCallbackQuery(update.callback_query);
    }
  } catch (err) {
    console.error(err);
    const chatId = update?.message?.chat?.id || update?.callback_query?.message?.chat?.id;
    if (chatId) {
      await sendMessage(chatId, `Error: ${escapeHtml(err.message || "Unknown error")}`);
    }
  }
});

app.listen(PORT, () => {
  console.log(`Bot server running on port ${PORT}`);
});
