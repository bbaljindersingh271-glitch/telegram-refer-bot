const { Telegraf, Markup } = require('telegraf');
const mongoose = require('mongoose');

// Connect to MongoDB
if (mongoose.connection.readyState === 0) {
  mongoose.connect(process.env.MONGODB_URI);
}

// ---------------- MongoDB Schemas ----------------
const userSchema = new mongoose.Schema({
  chatId: { type: Number, required: true, unique: true },
  firstName: String,
  balance: { type: Number, default: 0 },
  totalWithdrawals: { type: Number, default: 0 },
  walletNumber: { type: String, default: null },
  referredBy: { type: Number, default: null },
  referralsCount: { type: Number, default: 0 },
  lastDailyBonus: { type: Date, default: null },
  isVerified: { type: Boolean, default: false }
});

const botConfigSchema = new mongoose.Schema({
  botToken: String,
  ownerChatId: { type: Number, default: 123456789 }, // Set your Telegram Chat ID
  referAmount: { type: Number, default: 10 },
  verificationType: { type: String, default: 'none' }, // 'none', 'contact', 'device'
  requiredChannels: { type: [String], default: [] }, // Array of @channelusernames
  fundChannelLink: { type: String, default: 'https://t.me/telegram' },
  dailyBonusAmount: { type: Number, default: 5 },
  gatewayToken: { type: String, default: '' },
  gatewayKey: { type: String, default: '' }
});

const giftCodeSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true },
  amount: { type: Number, required: true },
  minRefersRequired: { type: Number, default: 0 },
  claimedBy: { type: [Number], default: [] }
});

const User = mongoose.models.User || mongoose.model('User', userSchema);
const BotConfig = mongoose.models.BotConfig || mongoose.model('BotConfig', botConfigSchema);
const GiftCode = mongoose.models.GiftCode || mongoose.model('GiftCode', giftCodeSchema);

// ---------------- Main Webhook Handler ----------------
module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(200).send('<b>⚡ Bot Webhook Server Running ⚡</b>');
  }

  const { token } = req.query;
  if (!token) return res.status(400).send('Token missing');

  const bot = new Telegraf(token);

  // Helper: Fetch or initialize Config
  let config = await BotConfig.findOne({ botToken: token });
  if (!config) {
    config = await BotConfig.create({ botToken: token });
  }

  // ---------------- Command: /start ----------------
  bot.start(async (ctx) => {
    const chatId = ctx.from.id;
    const firstName = ctx.from.first_name;
    const startPayload = ctx.payload; // For refer link ?start=userchatid

    let user = await User.findOne({ chatId });

    // Handle Referral logic on new user
    if (!user) {
      let referrerId = null;
      if (startPayload && !isNaN(startPayload) && Number(startPayload) !== chatId) {
        const referrer = await User.findOne({ chatId: Number(startPayload) });
        if (referrer) {
          referrerId = referrer.chatId;
          referrer.balance += config.referAmount;
          referrer.referralsCount += 1;
          await referrer.save();

          try {
            await ctx.telegram.sendMessage(
              referrer.chatId,
              `<b>🎉 New Referral! User ${firstName} joined using your link. You earned ₹${config.referAmount}!</b>`,
              { parse_mode: 'HTML' }
            );
          } catch (e) {
            console.error('Failed to notify referrer', e);
          }
        }
      }

      user = await User.create({
        chatId,
        firstName,
        referredBy: referrerId
      });
    }

    // 1. Channel Join Check
    if (config.requiredChannels.length > 0) {
      let unjoinedChannels = [];
      for (const channel of config.requiredChannels) {
        try {
          const member = await ctx.telegram.getChatMember(channel, chatId);
          if (['left', 'kicked'].includes(member.status)) {
            unjoinedChannels.push(channel);
          }
        } catch (e) {
          unjoinedChannels.push(channel);
        }
      }

      if (unjoinedChannels.length > 0) {
        const channelButtons = unjoinedChannels.map(ch => [
          Markup.button.url(`📢 Join ${ch}`, `https://t.me/${ch.replace('@', '')}`)
        ]);
        channelButtons.push([Markup.button.callback('✅ Verify Joining', 'check_channels')]);

        return ctx.reply(
          `<b>⚠️ You must join all our channels to use this bot:</b>`,
          { parse_mode: 'HTML', ...Markup.inlineKeyboard(channelButtons) }
        );
      }
    }

    // 2. Secondary Verification Type Check
    if (!user.isVerified) {
      if (config.verificationType === 'contact') {
        return ctx.reply(
          `<b>📱 Contact Verification Required! Please click the button below to share your contact.</b>`,
          {
            parse_mode: 'HTML',
            ...Markup.keyboard([
              [Markup.button.contactRequest('📞 Verify via Contact')]
            ]).resize().oneTime()
          }
        );
      }
    }

    user.isVerified = true;
    await user.save();

    return sendMainMenu(ctx, firstName, config);
  });

  // Handle Channel Verification Callback Button
  bot.action('check_channels', async (ctx) => {
    await ctx.answerCbQuery();
    return ctx.reply('<b>🔄 Verification checked. Please send /start again to enter main menu!</b>', { parse_mode: 'HTML' });
  });

  // Handle Contact Verification Response
  bot.on('contact', async (ctx) => {
    const user = await User.findOne({ chatId: ctx.from.id });
    if (user) {
      user.isVerified = true;
      await user.save();
      await ctx.reply('<b>✅ Contact Verification Successful!</b>', { parse_mode: 'HTML' });
      return sendMainMenu(ctx, ctx.from.first_name, config);
    }
  });

  // ---------------- Function: Main Menu Renderer ----------------
  async function sendMainMenu(ctx, firstName, cfg) {
    const menuButtons = Markup.keyboard([
      ['💰 Balance', '🤝 Refer and earn'],
      ['🎁 Bonus', '💸 Withdrawal'],
      ['📱 Link Wallet']
    ]).resize();

    await ctx.reply(
      `<b>Welcome ${firstName}! 👋✨</b>\n\n` +
      `<b>👉 <a href="${cfg.fundChannelLink}">Click here to know how to earn from this bot</a></b>`,
      {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...menuButtons
      }
    );
  }

  // ---------------- Button: Balance ----------------
  bot.hears('💰 Balance', async (ctx) => {
    const user = await User.findOne({ chatId: ctx.from.id });
    if (!user) return;

    const globalAgg = await User.aggregate([
      { $group: { _id: null, total: { $sum: '$totalWithdrawals' } } }
    ]);
    const globalTotalWithdrawals = globalAgg[0]?.total || 0;

    const msg = 
      `<b>Hy, ${ctx.from.first_name} 👋</b>\n` +
      `<b>Balance:- ₹${user.balance}</b>\n` +
      `<b>Total withdrawals:- ₹${user.totalWithdrawals}</b>\n\n` +
      `<b>Globally total withdrawals:- ₹${globalTotalWithdrawals}</b>`;

    ctx.reply(msg, { parse_mode: 'HTML' });
  });

  // ---------------- Button: Refer & Earn ----------------
  bot.hears('🤝 Refer and earn', async (ctx) => {
    const botInfo = await bot.telegram.getMe();
    const referLink = `https://t.me/${botInfo.username}?start=${ctx.from.id}`;

    const msg = 
      `<b>💰 Per Refer Rs.${config.referAmount} Cash</b>\n\n` +
      `<b>👤 Your Referral Link: ${referLink}</b>\n\n` +
      `<b>Share With Your Friend's & Family And Earn Refer Bonus Easily ✨🤑</b>`;

    ctx.reply(msg, { parse_mode: 'HTML' });
  });

  // ---------------- Button: Bonus ----------------
  bot.hears('🎁 Bonus', async (ctx) => {
    const inlineButtons = Markup.inlineKeyboard([
      [Markup.button.callback('📅 Daily Bonus', 'claim_daily_bonus')],
      [Markup.button.callback('🎁 Gift Code', 'claim_gift_code')]
    ]);

    ctx.reply('<b>✨ Choose One:</b>', { parse_mode: 'HTML', ...inlineButtons });
  });

  // Bonus Option 1: Daily Bonus Callback
  bot.action('claim_daily_bonus', async (ctx) => {
    await ctx.answerCbQuery();
    const user = await User.findOne({ chatId: ctx.from.id });
    if (!user) return;

    const now = new Date();
    if (user.lastDailyBonus) {
      const hoursSince = (now - new Date(user.lastDailyBonus)) / (1000 * 60 * 60);
      if (hoursSince < 24) {
        return ctx.reply('<b>⚠️ You have already claimed your Daily Bonus today! Come back tomorrow.</b>', { parse_mode: 'HTML' });
      }
    }

    user.balance += config.dailyBonusAmount;
    user.lastDailyBonus = now;
    await user.save();

    ctx.reply(`<b>🎉 Successfully claimed Daily Bonus of ₹${config.dailyBonusAmount}!</b>`, { parse_mode: 'HTML' });
  });

  // Bonus Option 2: Gift Code Prompt
  bot.action('claim_gift_code', async (ctx) => {
    await ctx.answerCbQuery();
    ctx.reply('<b>🔑 Send your Gift Code in this format: /redeem YOUR_CODE</b>', { parse_mode: 'HTML' });
  });

  // Command: /redeem <CODE>
  bot.command('redeem', async (ctx) => {
    const text = ctx.message.text.split(' ');
    if (text.length < 2) {
      return ctx.reply('<b>⚠️ Usage: /redeem YOUR_CODE</b>', { parse_mode: 'HTML' });
    }

    const codeInput = text[1];
    const gift = await GiftCode.findOne({ code: codeInput });
    const user = await User.findOne({ chatId: ctx.from.id });

    if (!gift) {
      return ctx.reply('<b>❌ Invalid Gift Code!</b>', { parse_mode: 'HTML' });
    }

    if (gift.claimedBy.includes(ctx.from.id)) {
      return ctx.reply('<b>⚠️ You have already redeemed this Gift Code!</b>', { parse_mode: 'HTML' });
    }

    if (user.referralsCount < gift.minRefersRequired) {
      return ctx.reply(
        `<b>🔒 Minimum ${gift.minRefersRequired} referrals required to redeem this Gift Code! (You have ${user.referralsCount})</b>`,
        { parse_mode: 'HTML' }
      );
    }

    user.balance += gift.amount;
    gift.claimedBy.push(ctx.from.id);
    await user.save();
    await gift.save();

    ctx.reply(`<b>🎁 Congratulations! You redeemed ₹${gift.amount} from Gift Code!</b>`, { parse_mode: 'HTML' });
  });

  // ---------------- Button: Link Wallet ----------------
  bot.hears('📱 Link Wallet', async (ctx) => {
    ctx.reply('<b>📱 Please send your Ultra Pay phone number using format: /wallet YOUR_NUMBER</b>', { parse_mode: 'HTML' });
  });

  // Command: /wallet <NUMBER>
  bot.command('wallet', async (ctx) => {
    const text = ctx.message.text.split(' ');
    if (text.length < 2 || text[1].length < 10) {
      return ctx.reply('<b>⚠️ Please send a valid 10-digit number! Example: /wallet 9876543210</b>', { parse_mode: 'HTML' });
    }

    const walletNum = text[1];
    await User.findOneAndUpdate({ chatId: ctx.from.id }, { walletNumber: walletNum });

    ctx.reply(`<b>✅ Your Wallet Number has been updated to: ${walletNum}</b>`, { parse_mode: 'HTML' });
  });

  // ---------------- Button: Withdrawal ----------------
  bot.hears('💸 Withdrawal', async (ctx) => {
    const user = await User.findOne({ chatId: ctx.from.id });

    if (!user || !user.walletNumber) {
      return ctx.reply('<b>⚠️ You must link your wallet first before requesting withdrawal! Use [ 📱 Link Wallet ]</b>', { parse_mode: 'HTML' });
    }

    if (user.balance <= 0) {
      return ctx.reply('<b>❌ Your balance is 0. Earn more from referrals first!</b>', { parse_mode: 'HTML' });
    }

    if (!config.gatewayToken || !config.gatewayKey) {
      return ctx.reply('<b>⚠️ Payment Gateway is not configured by Admin! Contact support.</b>', { parse_mode: 'HTML' });
    }

    const withdrawAmount = user.balance;

    try {
      // API call to Ultra Pay Gateway
      const gatewayUrl = `https://ultra-pay.store/APIs/api?token=${config.gatewayToken}&key=${config.gatewayKey}&paytoNumber=${user.walletNumber}&amount=${withdrawAmount}&comment=TelegramBotWithdrawal`;

      const apiRes = await fetch(gatewayUrl);
      const resData = await apiRes.json();

      user.totalWithdrawals += withdrawAmount;
      user.balance = 0;
      await user.save();

      ctx.reply(`<b>✅ Withdrawal request of ₹${withdrawAmount} sent successfully to ${user.walletNumber}!</b>`, { parse_mode: 'HTML' });
    } catch (err) {
      ctx.reply('<b>❌ Ultra Pay Gateway processing error. Try again later!</b>', { parse_mode: 'HTML' });
    }
  });

  // ---------------- ADMIN COMMANDS (Owner Panel) ----------------
  bot.command('admin', async (ctx) => {
    if (ctx.from.id !== config.ownerChatId) {
      return ctx.reply('<b>⛔ Unauthorized! You are not the owner.</b>', { parse_mode: 'HTML' });
    }

    const adminMsg = 
      `<b>⚙️ ADMIN CONTROL PANEL ⚙️</b>\n\n` +
      `<b>Commands:</b>\n` +
      `<b>• /setgateway <token> <key></b> - Set Gateway credentials\n` +
      `<b>• /setfundchannel <link></b> - Set Fund Channel Link\n` +
      `<b>• /setrefer <amount></b> - Set Per Refer Amount\n` +
      `<b>• /creategift <code> <amount> <min_refers></b> - Create Gift Code`;

    ctx.reply(adminMsg, { parse_mode: 'HTML' });
  });

  bot.command('setgateway', async (ctx) => {
    if (ctx.from.id !== config.ownerChatId) return;
    const [, tokenVal, keyVal] = ctx.message.text.split(' ');
    if (!tokenVal || !keyVal) return ctx.reply('<b>Usage: /setgateway <token> <key></b>', { parse_mode: 'HTML' });

    config.gatewayToken = tokenVal;
    config.gatewayKey = keyVal;
    await config.save();
    ctx.reply('<b>✅ Gateway configured successfully!</b>', { parse_mode: 'HTML' });
  });

  bot.command('setfundchannel', async (ctx) => {
    if (ctx.from.id !== config.ownerChatId) return;
    const [, linkVal] = ctx.message.text.split(' ');
    if (!linkVal) return ctx.reply('<b>Usage: /setfundchannel <url></b>', { parse_mode: 'HTML' });

    config.fundChannelLink = linkVal;
    await config.save();
    ctx.reply('<b>✅ Fund Channel Link updated!</b>', { parse_mode: 'HTML' });
  });

  bot.command('creategift', async (ctx) => {
    if (ctx.from.id !== config.ownerChatId) return;
    const [, code, amount, minRef] = ctx.message.text.split(' ');
    if (!code || !amount) return ctx.reply('<b>Usage: /creategift <code> <amount> <min_refers></b>', { parse_mode: 'HTML' });

    await GiftCode.create({
      code,
      amount: Number(amount),
      minRefersRequired: Number(minRef || 0)
    });

    ctx.reply(`<b>✅ Gift Code "${code}" Created for ₹${amount} (Min Refers: ${minRef || 0})!</b>`, { parse_mode: 'HTML' });
  });

  // Execute bot engine on request body
  await bot.handleUpdate(req.body);
  return res.status(200).json({ status: 'ok' });
};
