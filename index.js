/**
 * WhatsApp MD Bot - Main Entry Point
 */
process.env.PUPPETEER_SKIP_DOWNLOAD = 'true';
process.env.PUPPETEER_SKIP_CHROMIUM_DOWNLOAD = 'true';
process.env.PUPPETEER_CACHE_DIR = process.env.PUPPETEER_CACHE_DIR || '/tmp/puppeteer_cache_disabled';

// ==========================================
// 🔇 ULTIMATE NOISE SUPPRESSOR (Hides WhatsApp Crypto Spam)
// ==========================================
const originalConsoleLog = console.log;
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;

const noisyLogs = [
  'Bad MAC', 'Failed to decrypt', 'Session error', 
  'Closing open session', 'prekey bundle', 'SessionEntry', 
  '_chains', 'registrationId', 'currentRatchet', 'indexInfo',
  'ephemeralKeyPair', 'rootKey', 'baseKey'
];

console.log = (...args) => {
  const logStr = args.map(a => typeof a === 'string' ? a : String(a)).join(' ');
  if (noisyLogs.some(noise => logStr.includes(noise))) return;
  originalConsoleLog.apply(console, args);
};
console.error = (...args) => {
  const logStr = args.map(a => typeof a === 'string' ? a : String(a)).join(' ');
  if (noisyLogs.some(noise => logStr.includes(noise))) return;
  originalConsoleError.apply(console, args);
};
console.warn = (...args) => {
  const logStr = args.map(a => typeof a === 'string' ? a : String(a)).join(' ');
  if (noisyLogs.some(noise => logStr.includes(noise))) return;
  originalConsoleWarn.apply(console, args);
};
// ==========================================

const BOT_START_TIME = Date.now();

const { initializeTempSystem } = require('./utils/tempManager');
const { startCleanup } = require('./utils/cleanup');
initializeTempSystem();
startCleanup();

const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  Browsers
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const config = require('./config');
const handler = require('./handler');
const { normalizeJidWithLid } = require('./utils/jidHelper');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const os = require('os');

// Remove Puppeteer cache
function cleanupPuppeteerCache() {
  try {
    const home = os.homedir();
    const cacheDir = path.join(home, '.cache', 'puppeteer');
    if (fs.existsSync(cacheDir)) {
      console.log('[⚙️] System: Removing Puppeteer cache...');
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  } catch (err) {}
}

// ==========================================
// 🌐 LIVE WA WEB VERSION RESOLVER (Fixes GitHub Issue #2987 405 Error)
// ==========================================
async function getLiveWaVersion() {
  try {
    const wa = await fetchLatestWaWebVersion({});
    if (Array.isArray(wa?.version) && wa.version.length === 3) {
      return wa.version;
    }
  } catch (e) {}

  try {
    const res = await fetch('https://raw.githubusercontent.com/WhiskeySockets/Baileys/master/packages/baileys/src/Defaults/index.ts');
    if (res.ok) {
      const text = await res.text();
      const match = text.match(/version\s*=\s*\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\]/);
      if (match) {
        return [Number(match[1]), Number(match[2]), Number(match[3])];
      }
    }
  } catch (e) {}

  try {
    const fallback = await fetchLatestBaileysVersion();
    if (Array.isArray(fallback?.version) && fallback.version.length === 3) {
      return fallback.version;
    }
  } catch (e) {}

  return [2, 3000, 1057578925];
}

// Safe timestamp extractor
const getMsgTimestampMs = (msg) => {
  let ts = msg?.messageTimestamp;
  if (!ts) return Date.now();
  if (typeof ts === 'object') ts = ts.low || ts.toNumber?.() || 0;
  ts = Number(ts);
  if (!ts || isNaN(ts)) return Date.now();
  return ts > 10000000000 ? ts : ts * 1000;
};

// Unwrap nested WhatsApp containers
const unwrapMessage = (message) => {
  let m = message;
  if (!m) return null;
  if (m.ephemeralMessage) m = m.ephemeralMessage.message;
  if (m.viewOnceMessage) m = m.viewOnceMessage.message;
  if (m.viewOnceMessageV2) m = m.viewOnceMessageV2.message;
  if (m.viewOnceMessageV2Extension) m = m.viewOnceMessageV2Extension.message;
  if (m.documentWithCaptionMessage) m = m.documentWithCaptionMessage.message;
  return m;
};

// Optimized in-memory store with Media Pre-Cache for Anti-Delete & Anti-Status
const store = {
  messages: new Map(),
  mediaCache: new Map(),
  mediaPromises: new Map(),
  maxPerChat: 500,
  maxMediaItems: 80,

  bind: (ev, getSock, logger) => {
    ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;

      for (const msg of messages) {
        if (!msg.key?.id || !msg.message) continue;

        // Do not overwrite original stored message with a revoke frame
        const inner = unwrapMessage(msg.message);
        const proto = inner?.protocolMessage || msg.message?.protocolMessage;
        if (proto && (proto.type === 0 || proto.type === 'REVOKE')) continue;

        const msgTimeMs = getMsgTimestampMs(msg);
        if (msgTimeMs < BOT_START_TIME - 15000) continue;

        const jid = msg.key.remoteJid;
        if (!jid) continue;

        if (!store.messages.has(jid)) {
          store.messages.set(jid, new Map());
        }
        const chatMsgs = store.messages.get(jid);
        chatMsgs.set(msg.key.id, msg);
        if (chatMsgs.size > store.maxPerChat) {
          const oldestKey = chatMsgs.keys().next().value;
          chatMsgs.delete(oldestKey);
        }

        // Pre-cache Status & Chat media immediately before deletion
        const mediaObj =
          inner?.imageMessage ||
          inner?.videoMessage ||
          inner?.ptvMessage ||
          inner?.audioMessage ||
          inner?.stickerMessage ||
          inner?.documentMessage;

        const fileLen = Number(mediaObj?.fileLength?.low || mediaObj?.fileLength || 0);
        const isStatus = jid === 'status@broadcast';

        if (mediaObj && (isStatus || fileLen <= 15 * 1024 * 1024) && !store.mediaPromises.has(msg.key.id)) {
          const activeSock = typeof getSock === 'function' ? getSock() : null;
          const dlPromise = downloadMediaMessage(
            msg,
            'buffer',
            {},
            {
              logger,
              reuploadRequest: activeSock?.updateMediaMessage
            }
          )
            .then((buffer) => {
              if (buffer && buffer.length > 0) {
                store.mediaCache.set(msg.key.id, buffer);
                if (store.mediaCache.size > store.maxMediaItems) {
                  const oldestMedia = store.mediaCache.keys().next().value;
                  store.mediaCache.delete(oldestMedia);
                }
              }
              return buffer;
            })
            .catch(() => null)
            .finally(() => {
              store.mediaPromises.delete(msg.key.id);
            });

          store.mediaPromises.set(msg.key.id, dlPromise);
        }
      }
    });
  },

  loadMessage: async (jid, id) => {
    if (!id) return null;
    if (jid && store.messages.get(jid)?.has(id)) {
      return store.messages.get(jid).get(id);
    }
    // Global scan by message ID (handles @lid vs @s.whatsapp.net differences)
    for (const [, chatMsgs] of store.messages.entries()) {
      if (chatMsgs.has(id)) {
        return chatMsgs.get(id);
      }
    }
    return null;
  },

  getMediaBuffer: async (id) => {
    if (store.mediaCache.has(id)) return store.mediaCache.get(id);
    if (store.mediaPromises.has(id)) return await store.mediaPromises.get(id);
    return null;
  }
};

const processedMessages = new Set();
setInterval(() => processedMessages.clear(), 5 * 60 * 1000);

// Main connection function
async function startBot() {
  const sessionFolder = `./${config.sessionName}`;
  const sessionFile = path.join(sessionFolder, 'creds.json');
  const botSessionID = process.env.SESSION_ID || config.sessionID;

  if (botSessionID && botSessionID.startsWith('Kosem!') && !fs.existsSync(sessionFile)) {
    try {
      console.log('[📥] Auth: Downloading Session ID data...');
      const [header, b64data] = botSessionID.split('!');

      if (header === 'Kosem' && b64data) {
        const cleanB64 = b64data.replace('...', '');
        const compressedData = Buffer.from(cleanB64, 'base64');
        const decompressedData = zlib.gunzipSync(compressedData);
        if (!fs.existsSync(sessionFolder)) fs.mkdirSync(sessionFolder, { recursive: true });
        fs.writeFileSync(sessionFile, decompressedData, 'utf8');
        console.log('[✅] Auth: Session ID successfully loaded!');
      }
    } catch (e) {
      console.error('[❌] Error: Failed to process Kosem session ->', e.message);
    }
  }

  const { state, saveCreds } = await useMultiFileAuthState(sessionFolder);
  const version = await getLiveWaVersion();
  const silentLogger = pino({ level: 'silent' });

  const sock = makeWASocket({
    version,
    logger: silentLogger,
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    auth: state,
    syncFullHistory: false,
    downloadHistory: false,
    markOnlineOnConnect: false,
    getMessage: async (key) => {
      const stored = await store.loadMessage(key.remoteJid, key.id);
      return stored?.message || undefined;
    }
  });

  // ==========================================
  // 🔴 ISSUE #2553 FIX: STOP ALWAYS-ONLINE / LAST SEEN DISTURB
  // Prevents Baileys from sending <presence/> on partial creds.update
  // ==========================================
  const origEvEmit = sock.ev.emit.bind(sock.ev);
  sock.ev.emit = (event, ...args) => {
    if (event === 'creds.update' && args[0] && !args[0].me && state.creds?.me) {
      args[0].me = state.creds.me;
    }
    return origEvEmit(event, ...args);
  };

  const originalSendPresence = sock.sendPresenceUpdate.bind(sock);
  sock.sendPresenceUpdate = async (type) => {
    if (type !== 'unavailable') return;
    return originalSendPresence('unavailable').catch(() => {});
  };
  // ==========================================

  // Issue #2858 Fix: Ack top-level CB:status stanzas so connection doesn't drop every 50 min
  if (sock.ws && typeof sock.sendMessageAck === 'function') {
    sock.ws.on('CB:status', (node) => {
      sock.sendMessageAck(node).catch(() => {});
    });
  }

  store.bind(sock.ev, () => sock, silentLogger);

  let lastActivity = Date.now();
  const INACTIVITY_TIMEOUT = 30 * 60 * 1000;

  sock.ev.on('messages.upsert', () => { lastActivity = Date.now(); });

  const watchdogInterval = setInterval(async () => {
    if (Date.now() - lastActivity > INACTIVITY_TIMEOUT && sock.ws?.readyState === 1) {
      console.log('[⚠️] System: No activity detected. Reconnecting to maintain uptime...');
      await sock.end(undefined, undefined, { reason: 'inactive' });
      clearInterval(watchdogInterval);
    }
  }, 5 * 60 * 1000);

  sock.ev.on('connection.update', (update) => {
    const { connection } = update;
    if (connection === 'open') lastActivity = Date.now();
    else if (connection === 'close') clearInterval(watchdogInterval);
  });

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n[📱] Scan this QR code with WhatsApp:\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errorMessage = lastDisconnect?.error?.message || String(lastDisconnect?.error) || 'Unknown error';
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      if (statusCode === 409 || errorMessage.toLowerCase().includes('conflict')) {
        console.log('\n[🚨] CRITICAL ERROR: Stream Conflict Detected (409)!');
        console.log('[💀] System: Multiple instances fighting for connection. Terminating ghost process...\n');
        process.exit(1);
      } else if (!shouldReconnect) {
        console.log(`[🚨] Auth: Session logged out or expired (Code: ${statusCode} | ${errorMessage}).`);
        console.log('[🔑] Action: Please generate a new Kosem! Session ID from your pairing site and update SESSION_ID.');
      } else {
        console.log(`[⚠️] Network: Connection closed (Code: ${statusCode} | ${errorMessage}). Reconnecting in 3s...`);
        setTimeout(() => startBot(), 3000);
      }
    } else if (connection === 'open') {
      await originalSendPresence('unavailable').catch(() => {});

      const ownerNames = Array.isArray(config.ownerName) ? config.ownerName.join(', ') : config.ownerName;

      console.log('\n[✅] CONNECTION ESTABLISHED SUCCESSFULLY');
      console.log(`[📱] Number : +${sock.user.id.split(':')[0]}`);
      console.log(`[🤖] Bot    : ${config.botName}`);
      console.log(`[⚡] Prefix : ${config.prefix}`);
      console.log(`[👑] Owner  : ${ownerNames}`);
      console.log('[💬] System: Bot is fully online and ready to receive messages!\n');

      if (config.autoBio) await sock.updateProfileStatus(`${config.botName} | Active 24/7`);
      handler.initializeAntiCall(sock);

      try {
        const myJid = sock.user.id.split(':')[0] + '@s.whatsapp.net';
        const botName = config.botName || 'Kosem Bot';

        const bootText = `❖ ─── ✦ 𝐁𝐎𝐓 𝐀𝐂𝐓𝐈𝐕𝐄 ✦ ─── ❖\n\n` +
                         `✨ *${botName} is successfully connected and Online!*\n\n` +
                         `👑 *Owner:* ${ownerNames}\n` +
                         `🟢 *Status:* Active\n\n` +
                         `📝 *Description:* This is an advanced WhatsApp bot made by Muhammad Gohar.\n` +
                         `╰━━━━━━━━━━━━━━━━━━┈⊷`;

        await sock.sendMessage(myJid, {
          text: bootText,
          contextInfo: {
            forwardingScore: 999,
            isForwarded: true,
            forwardedNewsletterMessageInfo: {
              newsletterJid: '120363427491383372@newsletter',
              newsletterName: `✨ ${botName} Official`,
              serverMessageId: -1
            }
          }
        });
        console.log('[📩] Status: Premium Boot message sent to inbox!');
      } catch (err) {
        console.log('[⚠️] Warning: Failed to send boot message.', err);
      }

      const now = Date.now();
      for (const [jid, chatMsgs] of store.messages.entries()) {
        const timestamps = Array.from(chatMsgs.values()).map(m => getMsgTimestampMs(m));
        if (timestamps.length > 0 && now - Math.max(...timestamps) > 24 * 60 * 60 * 1000) {
          store.messages.delete(jid);
        }
      }
      console.log(`[🧹] Memory: Store optimized. Active chats: ${store.messages.size}`);
    }
  });

  sock.ev.on('creds.update', saveCreds);

  const isSystemJid = (jid) => {
    if (!jid) return true;
    return jid.includes('@broadcast') || jid.includes('status.broadcast') || jid.includes('@newsletter') || jid.includes('@newsletter.');
  };

  const processedDeletes = new Set();

  // ==========================================
  // 🔴 UNIFIED ANTI-DELETE & ANTI-DELETE STATUS ENGINE
  // ==========================================
  const handleAntiDeleteEvent = async (targetKey) => {
    try {
      if (!targetKey?.id) return;
      if (processedDeletes.has(targetKey.id)) return;

      // Find original message FIRST before marking as processed
      const deletedMsg = await store.loadMessage(targetKey.remoteJid, targetKey.id);
      if (!deletedMsg) return;

      processedDeletes.add(targetKey.id);
      if (processedDeletes.size > 500) {
        processedDeletes.delete(processedDeletes.values().next().value);
      }

      const from = deletedMsg.key.remoteJid || targetKey.remoteJid;
      const myJid = sock.user.id.split(':')[0] + '@s.whatsapp.net';

      if (deletedMsg.key?.fromMe && from === myJid) return;

      let rawSender = deletedMsg.key.participant || targetKey.participant || deletedMsg.key.remoteJid;
      if (!rawSender || rawSender === 'status@broadcast') return;

      const resolvedJid = normalizeJidWithLid(rawSender);
      const cleanSender = resolvedJid.includes(':') ? resolvedJid.split(':')[0] + '@s.whatsapp.net' : resolvedJid;
      const senderNumber = cleanSender.split('@')[0];

      const rawWrapper = deletedMsg.message;
      if (!rawWrapper) return;

      const isViewOnce = !!(
        rawWrapper.viewOnceMessage ||
        rawWrapper.viewOnceMessageV2 ||
        rawWrapper.viewOnceMessageV2Extension
      );

      const msgObj = unwrapMessage(rawWrapper);
      if (!msgObj) return;

      const isGroup = from.endsWith('@g.us');
      const isStatus = from === 'status@broadcast';
      let chatLocation = '';

      if (isStatus) {
        chatLocation = '📢 WhatsApp Status';
      } else if (isGroup) {
        try {
          const groupMeta = await handler.getGroupMetadata(sock, from);
          chatLocation = `👥 ${groupMeta?.subject || 'Group Chat'}`;
        } catch (e) {
          chatLocation = '👥 Group Chat';
        }
      } else {
        chatLocation = '💬 Private Chat';
      }

      const time = new Date().toLocaleTimeString('en-US', {
        timeZone: 'Asia/Karachi',
        hour: 'numeric',
        minute: 'numeric',
        hour12: true
      });

      const voTag = isViewOnce ? ' (View Once 👁️)' : '';
      let mediaType = '';
      if (msgObj.imageMessage) mediaType = (isStatus ? 'Status Photo' : 'Photo') + voTag;
      else if (msgObj.videoMessage || msgObj.ptvMessage) mediaType = (isStatus ? 'Status Video' : 'Video') + voTag;
      else if (msgObj.audioMessage) mediaType = msgObj.audioMessage.ptt ? 'Voice Note 🎙️' : 'Audio File 🎵';
      else if (msgObj.documentMessage) mediaType = 'Document 📄';
      else if (msgObj.stickerMessage) mediaType = 'Sticker 🎨';
      else if (msgObj.contactMessage || msgObj.contactsArrayMessage) mediaType = 'Contact 👤';
      else if (msgObj.locationMessage || msgObj.liveLocationMessage) mediaType = 'Location 📍';
      else mediaType = isStatus ? 'Text Status' : 'Text Message';

      const originalText =
        msgObj.conversation ||
        msgObj.extendedTextMessage?.text ||
        msgObj.imageMessage?.caption ||
        msgObj.videoMessage?.caption ||
        msgObj.documentMessage?.caption ||
        msgObj.documentMessage?.fileName ||
        '';

      const pushName = deletedMsg.pushName || 'Unknown';
      const headerTitle = isStatus ? '𝐀𝐍𝐓𝐈 𝐃𝐄𝐋𝐄𝐓𝐄 𝐒𝐓𝐀𝐓𝐔𝐒' : '𝐀𝐍𝐓𝐈 𝐃𝐄𝐋𝐄𝐓𝐄';

      let caption =
        `❖ ── ✦ ${headerTitle} ✦ ── ❖\n\n` +
        `👤 *Sender:* @${senderNumber} (${pushName})\n` +
        `📍 *Source:* ${chatLocation}\n` +
        `🕰️ *Time:* ${time}\n` +
        `📦 *Type:* ${mediaType}\n`;

      if (originalText) {
        caption += `\n❖ ── ✦ 𝐂𝐎𝐍𝐓𝐄𝐍𝐓 ✦ ── ❖\n💬 ${originalText}\n`;
      } else if (mediaType.includes('Text')) {
        caption += `\n❖ ── ✦ 𝐂𝐎𝐍𝐓𝐄𝐍𝐓 ✦ ── ❖\n💬 [Empty / Deleted Text]\n`;
      }
      caption += `╰━━━━━━━━━━━━━━━━━━┈⊷`;

      const getRecoveredBuffer = async () => {
        try {
          const cached = await store.getMediaBuffer(deletedMsg.key.id);
          if (cached && cached.length > 0) return cached;
          return await downloadMediaMessage(
            deletedMsg,
            'buffer',
            {},
            { logger: silentLogger, reuploadRequest: sock.updateMediaMessage }
          );
        } catch (e) {
          return null;
        }
      };

      if (msgObj.imageMessage) {
        const imgBuf = await getRecoveredBuffer();
        if (imgBuf) {
          await sock.sendMessage(myJid, { image: imgBuf, caption, mentions: [cleanSender] });
        } else {
          await sock.sendMessage(myJid, { text: caption, mentions: [cleanSender] });
          await sock.sendMessage(myJid, { forward: deletedMsg }).catch(() => {});
        }
      } else if (msgObj.videoMessage || msgObj.ptvMessage) {
        const vidMsg = msgObj.videoMessage || msgObj.ptvMessage;
        const vidBuf = await getRecoveredBuffer();
        if (vidBuf) {
          await sock.sendMessage(myJid, {
            video: vidBuf,
            caption,
            gifPlayback: !!vidMsg.gifPlayback,
            mentions: [cleanSender]
          });
        } else {
          await sock.sendMessage(myJid, { text: caption, mentions: [cleanSender] });
          await sock.sendMessage(myJid, { forward: deletedMsg }).catch(() => {});
        }
      } else if (msgObj.audioMessage) {
        const audBuf = await getRecoveredBuffer();
        await sock.sendMessage(myJid, { text: caption, mentions: [cleanSender] });
        if (audBuf) {
          await sock.sendMessage(myJid, {
            audio: audBuf,
            mimetype: msgObj.audioMessage.mimetype || 'audio/ogg; codecs=opus',
            ptt: !!msgObj.audioMessage.ptt
          });
        } else {
          await sock.sendMessage(myJid, { forward: deletedMsg }).catch(() => {});
        }
      } else if (msgObj.stickerMessage) {
        const stkBuf = await getRecoveredBuffer();
        await sock.sendMessage(myJid, { text: caption, mentions: [cleanSender] });
        if (stkBuf) {
          await sock.sendMessage(myJid, { sticker: stkBuf });
        } else {
          await sock.sendMessage(myJid, { forward: deletedMsg }).catch(() => {});
        }
      } else if (msgObj.documentMessage) {
        const docBuf = await getRecoveredBuffer();
        if (docBuf) {
          await sock.sendMessage(myJid, {
            document: docBuf,
            mimetype: msgObj.documentMessage.mimetype || 'application/octet-stream',
            fileName: msgObj.documentMessage.fileName || 'Deleted_File',
            caption,
            mentions: [cleanSender]
          });
        } else {
          await sock.sendMessage(myJid, { text: caption, mentions: [cleanSender] });
          await sock.sendMessage(myJid, { forward: deletedMsg }).catch(() => {});
        }
      } else if (msgObj.contactMessage || msgObj.contactsArrayMessage || msgObj.locationMessage || msgObj.liveLocationMessage) {
        await sock.sendMessage(myJid, { text: caption, mentions: [cleanSender] });
        await sock.sendMessage(myJid, { forward: deletedMsg }).catch(() => {});
      } else {
        await sock.sendMessage(myJid, { text: caption, mentions: [cleanSender] });
      }
    } catch (err) {
      console.error('[Anti-Delete Error]:', err.message);
    }
  };

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;

    for (const msg of messages) {
      if (!msg.message || !msg.key?.id) continue;

      const from = msg.key.remoteJid;
      if (!from) continue;

      // Catch REVOKE protocol messages in messages.upsert (Status deletes + Chat deletes)
      const innerMsg = unwrapMessage(msg.message);
      const proto = innerMsg?.protocolMessage || msg.message?.protocolMessage;
      if (proto && (proto.type === 0 || proto.type === 'REVOKE')) {
        const revokedKey = proto.key;
        if (revokedKey?.id) {
          await handleAntiDeleteEvent({
            remoteJid: revokedKey.remoteJid || from,
            id: revokedKey.id,
            participant: revokedKey.participant || msg.key.participant
          });
        }
        continue;
      }

      if (type !== 'notify') continue;

      const msgId = msg.key.id;
      if (processedMessages.has(msgId)) continue;
      processedMessages.add(msgId);

      if (!isSystemJid(from)) {
        handler.handleMessage(sock, msg).catch(err => {
          if (!err.message?.includes('rate-overlimit')) console.error('[❌] Error: Message handle failed ->', err.message);
        });

        setImmediate(async () => {
          if (config.autoRead && from.endsWith('@g.us')) {
            try { await sock.readMessages([msg.key]); } catch (e) { }
          }
          try {
            if (handler.autoSniffViewOnce) await handler.autoSniffViewOnce(sock, msg);
          } catch (err) { }

          if (from.endsWith('@g.us')) {
            try {
              const groupMetadata = await handler.getGroupMetadata(sock, from);
              if (groupMetadata) await handler.handleAntilink(sock, msg, groupMetadata);
            } catch (error) { }
          }
        });
      }
    }
  });

  sock.ev.on('message-receipt.update', () => { });

  sock.ev.on('messages.update', async (chatUpdate) => {
    for (const { key, update } of chatUpdate) {
      const isDeletedMessage =
        update.message === null ||
        update.messageStubType === 1 ||
        (update.message?.protocolMessage &&
          (update.message.protocolMessage.type === 0 || update.message.protocolMessage.type === 'REVOKE'));

      if (isDeletedMessage) {
        const targetId = update.message?.protocolMessage?.key?.id || key.id;
        await handleAntiDeleteEvent({
          remoteJid: key.remoteJid,
          id: targetId,
          participant: key.participant
        });
      }
    }
  });

  sock.ev.on('group-participants.update', async (update) => {
    try { await handler.handleGroupUpdate(sock, update); } catch (e) {}
  });

  return sock;
}

console.log('\n[🚀] System: STARTING KOSEM BOT...\n');

cleanupPuppeteerCache();
startBot();

process.on('uncaughtException', (err) => {
  if (err.code === 'ENOSPC' || err.message?.includes('no space left')) {
    console.error('[⚠️] System: Storage full. Triggering emergency cleanup...');
    require('./utils/cleanup').cleanupOldFiles();
    return;
  }
});

process.on('unhandledRejection', (err) => {
  if (err.message && err.message.includes('rate-overlimit')) return;
});

module.exports = { store };
