require("dotenv").config();
const { Telegraf } = require("telegraf");
const { createClient } = require("@supabase/supabase-js");

const BOT_TOKEN = process.env.BOT_TOKEN;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!BOT_TOKEN || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("❌ Missing env vars. Check .env");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const bot = new Telegraf(BOT_TOKEN);

// ------------------------
// Helpers
// ------------------------
function normCode(text) {
  // прибирає /link, пробіли і переводить в uppercase
  return (text || "")
    .replace("/link", "")
    .trim()
    .toUpperCase();
}

async function linkShopToChat({ shopId, chatId }) {
  // shop_id у тебе uuid, chat_id int8
  return supabase
    .from("shop_telegram")
    .upsert(
      { shop_id: shopId, telegram_chat_id: chatId },
      { onConflict: "shop_id" }
    );
}

async function getShopIdByCode(code) {
  // таблиця з кодами: telegram_link_codes
  // очікуємо колонки: code (text), shop_id (uuid), expires_at (timestamptz)
  const { data, error } = await supabase
    .from("telegram_link_codes")
    .select("shop_id, expires_at")
    .eq("code", code)
    .maybeSingle();

  if (error) return { error };
  if (!data?.shop_id) return { error: new Error("CODE_NOT_FOUND") };

  // якщо є expires_at — перевіряємо
  if (data.expires_at) {
    const exp = new Date(data.expires_at).getTime();
    if (!Number.isNaN(exp) && Date.now() > exp) {
      return { error: new Error("CODE_EXPIRED") };
    }
  }

  return { shopId: data.shop_id };
}

async function sendNewOrderToTelegram({ chatId, payload }) {
  const p = payload || {};
  const text =
    `🛎️ НОВЕ ЗАМОВЛЕННЯ!\n\n` +
    `Кількість: ${p.quantity ?? "—"}\n` +
    `Статус: ${p.status ?? "new"}\n\n` +
    `👤 ${p.buyer_name ?? "—"}\n` +
    `📞 ${p.buyer_phone ?? "—"}\n` +
    `${p.buyer_comment ? `💬 ${p.buyer_comment}\n` : ""}` +
    `\n🆔 Order: ${p.order_id ?? "—"}`;

  await bot.telegram.sendMessage(chatId, text);
}

// ------------------------
// Commands
// ------------------------
bot.start(async (ctx) => {
  await ctx.reply(
    "👋 Привіт!\n\n" +
      "Щоб підключити сповіщення магазину — надішли команду:\n" +
      "`/link CODE`\n\n" +
      "CODE ти отримуєш в кабінеті продавця.",
    { parse_mode: "Markdown" }
  );
});

bot.command("link", async (ctx) => {
  try {
    const raw = ctx.message?.text || "";
    const code = normCode(raw);

    if (!code) {
      return ctx.reply("❗️Надішли так: /link CODE");
    }

    const chatId = ctx.chat.id;

    const { shopId, error } = await getShopIdByCode(code);

    if (error) {
      if (String(error.message).includes("CODE_NOT_FOUND")) {
        return ctx.reply("❌ Код не знайдено. Створи новий у кабінеті.");
      }
      if (String(error.message).includes("CODE_EXPIRED")) {
        return ctx.reply("❌ Код протермінований. Створи новий у кабінеті.");
      }
      console.error("getShopIdByCode error:", error);
      return ctx.reply("❌ Не вдалося перевірити код. Спробуй ще раз.");
    }

    const { error: upsertErr } = await linkShopToChat({ shopId, chatId });

    if (upsertErr) {
      console.error("shop_telegram upsert error:", upsertErr);
      return ctx.reply("❌ Не вдалося підключити. Спробуй ще раз.");
    }

    return ctx.reply("✅ Підключено! Тепер нові замовлення будуть приходити сюди.");
  } catch (e) {
    console.error(e);
    return ctx.reply("❌ Сталася помилка. Спробуй пізніше.");
  }
});

// ------------------------
// Realtime: notifications_queue INSERT
// ------------------------
supabase
  .channel("queue-insert")
  .on(
    "postgres_changes",
    { event: "INSERT", schema: "public", table: "notifications_queue" },
    async (payload) => {
      const row = payload.new;

      try {
        console.log("🆕 queue insert:", row?.id, row?.shop_id);

        // 1) знайти chat_id по shop_id
        const { data: tg, error: tgErr } = await supabase
          .from("shop_telegram")
          .select("telegram_chat_id")
          .eq("shop_id", row.shop_id)
          .maybeSingle();

        if (tgErr || !tg?.telegram_chat_id) {
          console.log("❌ No telegram_chat_id for shop:", row.shop_id, tgErr);

          await supabase
            .from("notifications_queue")
            .update({
              status: "failed",
              last_error: "No telegram_chat_id",
              attempts: (row.attempts || 0) + 1,
            })
            .eq("id", row.id);

          return;
        }

        // 2) send telegram
        await sendNewOrderToTelegram({
          chatId: tg.telegram_chat_id,
          payload: row.payload,
        });

        // 3) mark as sent
        await supabase
          .from("notifications_queue")
          .update({
            status: "sent",
            sent_at: new Date().toISOString(),
            last_error: null,
          })
          .eq("id", row.id);

        console.log("✅ Sent. queue id:", row.id);
      } catch (e) {
        console.error("❌ queue handler error:", e?.message || e);

        await supabase
          .from("notifications_queue")
          .update({
            status: "failed",
            attempts: (row.attempts || 0) + 1,
            last_error: e?.message || String(e),
          })
          .eq("id", row.id);
      }
    }
  )
  .subscribe((status) => console.log("Realtime status:", status));

bot.launch();
console.log("🤖 Bot started");

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
