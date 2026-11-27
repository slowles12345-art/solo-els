
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion
} = require('@whiskeysockets/baileys');

const pino = require('pino');
const readline = require('readline');

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

const question = (text) =>
  new Promise(resolve => rl.question(text, resolve));

const warnings = new Map();

let reconnectTimer = null;
let starting = false;
let sock = null;
let pairingRequested = false;

const bareJid = jid => (jid || '').split(':')[0];

async function start() {
  if (starting) return;
  starting = true;

  try {
    const { state, saveCreds } =
      await useMultiFileAuthState('session');

    const { version } = await fetchLatestWaWebVersion();

    console.log('🌐 WhatsApp Web version:', version.join('.'));

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      printQRInTerminal: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async ({
      connection,
      lastDisconnect
    }) => {

      if (connection === 'connecting') {
        console.log('🔄 جاري الاتصال بواتساب...');
      }

      if (connection === 'open') {
        console.log('✅ بوت الحماية متصل بواتساب');
        pairingRequested = false;
      }

      if (connection === 'close') {
        const status =
          lastDisconnect?.error?.output?.statusCode;

        starting = false;

        if (status === DisconnectReason.loggedOut) {
          console.log('❌ انتهت الجلسة. أعد ربط الحساب.');
          return;
        }

        console.log('⚠️ انقطع الاتصال، إعادة المحاولة...');

        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            start();
          }, 5000);
        }
      }
    });

    starting = false;

    if (!state.creds.registered && !pairingRequested) {
      pairingRequested = true;

      let number = await question(
        '📱 أدخل رقم واتساب مع رمز الدولة بدون +: '
      );

      number = number.trim().replace(/\D/g, '');

      if (!/^\d{8,15}$/.test(number)) {
        pairingRequested = false;
        console.log('❌ رقم الهاتف غير صالح.');
        return;
      }

      try {
        const code = await sock.requestPairingCode(number);

        console.log('\n🔐 كود الربط: ' + code);
        console.log('افتح واتساب > الأجهزة المرتبطة');
        console.log('اختر ربط جهاز باستخدام رقم الهاتف');
        console.log('أدخل الكود الظاهر أعلاه.\n');

      } catch (error) {
        pairingRequested = false;
        console.log('❌ تعذر إنشاء كود الربط:', error.message);
      }
    }

    // الترحيب ومراقبة الأعضاء الجدد
    sock.ev.on('group-participants.update', async ({
      id,
      participants,
      action
    }) => {
      if (action !== 'add') return;

      for (const p of participants) {
        try {
          const num = p.split('@')[0];

          if (
            p.endsWith('@s.whatsapp.net') &&
            !num.startsWith('249')
          ) {
            await sock.sendMessage(id, {
              text: `🚫 @${num} هذا الرقم غير مسموح به.`,
              mentions: [p]
            });

            await sock.groupParticipantsUpdate(
              id, [p], 'remove'
            );

            continue;
          }

          await sock.sendMessage(id, {
            text:
              `👋 أهلاً بك @${num}\n\n` +
              '📜 قوانين المجموعة:\n' +
              '1- ممنوع نشر الروابط.\n' +
              '2- ممنوع السبام.\n' +
              '3- احترام جميع الأعضاء.',
            mentions: [p]
          });

        } catch (e) {
          console.log('خطأ في معالجة العضو:', e.message);
        }
      }
    });

    // مراقبة الرسائل والروابط
    sock.ev.on('messages.upsert', async ({ messages }) => {

      for (const msg of messages) {
        try {
          if (!msg.message || msg.key.fromMe) continue;

          const jid = msg.key.remoteJid;

          if (!jid || !jid.endsWith('@g.us')) continue;

          const sender = msg.key.participant;

          if (!sender) continue;

          const senderNum =
            sender.split('@')[0].split(':')[0];

          if (
            sender.endsWith('@s.whatsapp.net') &&
            !senderNum.startsWith('249')
          ) {
            await sock.sendMessage(jid, {
              text: `🚫 @${senderNum} هذا الرقم غير مسموح به.`,
              mentions: [sender]
            });

            await sock.groupParticipantsUpdate(
              jid, [sender], 'remove'
            );

            continue;
          }

          const meta = await sock.groupMetadata(jid);

          const senderId = bareJid(sender);
          const botId = bareJid(sock.user?.id);

          const member = meta.participants.find(
            p => bareJid(p.id) === senderId
          );

          const bot = meta.participants.find(
            p => bareJid(p.id) === botId
          );

          if (member?.admin || !bot?.admin) continue;

          const content = msg.message;

          const text =
            content.conversation ||
            content.extendedTextMessage?.text ||
            content.imageMessage?.caption ||
            content.videoMessage?.caption ||
            '';

          const hasLink =
            /https?:\/\/|chat\.whatsapp\.com|t\.me\/|tiktok\.com|instagram\.com|youtube\.com|wa\.me\//i
              .test(text);

          if (!hasLink) continue;

          await sock.sendMessage(jid, {
            delete: msg.key
          });

          const key = jid + sender;

          const count = (warnings.get(key) || 0) + 1;
          warnings.set(key, count);

          if (count === 1) {
            await sock.sendMessage(jid, {
              text: `⚠️ @${senderNum} تحذير 1/2: ممنوع نشر الروابط.`,
              mentions: [sender]
            });

          } else if (count === 2) {
            await sock.sendMessage(jid, {
              text: `⚠️ @${senderNum} تحذير 2/2: هذا آخر تحذير.`,
              mentions: [sender]
            });

          } else {
            await sock.sendMessage(jid, {
              text: `⛔ @${senderNum} تم طردك بسبب تكرار نشر الروابط.`,
              mentions: [sender]
            });

            await sock.groupParticipantsUpdate(
              jid, [sender], 'remove'
            );

            warnings.delete(key);
          }

        } catch (e) {
          console.log('خطأ في مراقبة الرسائل:', e.message);
        }
      }
    });

  } catch (error) {
    starting = false;

    console.log('خطأ في تشغيل البوت:', error.message);

    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        start();
      }, 5000);
    }
  }
}

start();

