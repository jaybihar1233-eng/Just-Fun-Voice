const express = require('express');
const http = require('http');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Auto-load .env from backend/, project root, or cwd (without overriding already-set non-empty env values)
(function loadLocalDotEnv() {
  const candidatePaths = [
    path.join(__dirname, '.env'),
    path.join(__dirname, '..', '.env'),
    path.join(process.cwd(), '.env'),
  ];
  for (const envPath of candidatePaths) {
    try {
      if (!fs.existsSync(envPath)) continue;
      const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim().replace(/^export\s+/i, '');
        let val = line.slice(eqIdx + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1).trim();
        }
        if (key && (!process.env[key] || !String(process.env[key]).trim())) {
          process.env[key] = val;
        }
      }
    } catch (_) {}
  }
})();

const { WebSocketServer, WebSocket } = require('ws');
let profileAndMedalsModule;
try {
  profileAndMedalsModule = require('./modules/profileAndMedalsModule');
} catch (_) {
  try {
    profileAndMedalsModule = require('./backend/modules/profileAndMedalsModule');
  } catch (__) {
    try {
      profileAndMedalsModule = require('./profileAndMedalsModule');
    } catch (___) {
      profileAndMedalsModule = null;
    }
  }
}
let globalRocketBroadcastModule;
try {
  globalRocketBroadcastModule = require('./rocket_broadcast/globalRocketBroadcast');
} catch (_) {
  try {
    globalRocketBroadcastModule = require('./backend/rocket_broadcast/globalRocketBroadcast');
  } catch (__) {
    try {
      globalRocketBroadcastModule = require('./globalRocketBroadcast');
    } catch (___) {
      globalRocketBroadcastModule = null;
    }
  }
}
let storeAndMedalCatalogModule;
try {
  storeAndMedalCatalogModule = require('./catalog_manager/storeAndMedalCatalog');
} catch (_) {
  try {
    storeAndMedalCatalogModule = require('./backend/catalog_manager/storeAndMedalCatalog');
  } catch (__) {
    try {
      storeAndMedalCatalogModule = require('./storeAndMedalCatalog');
    } catch (___) {
      storeAndMedalCatalogModule = null;
    }
  }
}
let magicBallModule;
try {
  magicBallModule = require('./modules/magicBallModule');
} catch (_) {
  try {
    magicBallModule = require('./backend/modules/magicBallModule');
  } catch (__) {
    try {
      magicBallModule = require('./magicBallModule');
    } catch (___) {
      magicBallModule = null;
    }
  }
}
let firestoreStore;
try {
  firestoreStore = require('./firestoreStore');
} catch (err) {
  try {
    firestoreStore = require('./backend/firestoreStore');
  } catch (_) {
    console.warn('[Server] firestoreStore.js missing in deploy directory — running in standby fallback mode.');
    firestoreStore = {
      bindStateRefs: () => {},
      hydrateFromCloud: async () => {},
      flushDirtyState: async () => {},
      markUserDirty: () => {},
      markRoomDirty: () => {},
      markDeviceDirty: () => {},
      markDmDirty: () => {},
      markGlobalDirty: () => {},
      signCloudinaryUpload: () => { throw new Error('firestoreStore.js missing'); },
      uploadMediaToCloudinary: async () => { throw new Error('firestoreStore.js missing'); },
      saveGiftToFirestoreCollection: async () => { throw new Error('firestoreStore.js missing'); },
      deleteGiftFromFirestoreCollection: async () => {},
      getStatus: () => ({
        enabled: false,
        mode: 'standby_missing_module',
        error: 'firestoreStore.js file not uploaded alongside server.js yet',
      }),
    };
  }
}

function getLocalCloudinaryConfig() {
  const cleanVal = (v) =>
    String(v || '')
      .trim()
      .replace(/^['"]+|['"]+$/g, '')
      .trim();

  let cloudName = cleanVal(process.env.CLOUDINARY_CLOUD_NAME || process.env.CLOUD_NAME);
  let apiKey = cleanVal(process.env.CLOUDINARY_API_KEY || process.env.CLOUDINARY_KEY || process.env.API_KEY);
  let apiSecret = cleanVal(
    process.env.CLOUDINARY_API_SECRET || process.env.CLOUDINARY_SECRET || process.env.API_SECRET
  );

  let rawUrl = cleanVal(process.env.CLOUDINARY_URL);
  if (rawUrl.toUpperCase().startsWith('CLOUDINARY_URL=')) {
    rawUrl = cleanVal(rawUrl.slice('CLOUDINARY_URL='.length));
  }
  if (!rawUrl && cloudName.startsWith('cloudinary://')) {
    rawUrl = cloudName;
    cloudName = '';
  }
  if (rawUrl.startsWith('cloudinary://')) {
    try {
      const parsed = new URL(rawUrl);
      if (!cloudName && parsed.hostname) cloudName = decodeURIComponent(parsed.hostname);
      if (!apiKey && parsed.username) apiKey = decodeURIComponent(parsed.username);
      if (!apiSecret && parsed.password) apiSecret = decodeURIComponent(parsed.password);
    } catch (_) {}
  }
  const baseFolder =
    cleanVal(process.env.CLOUDINARY_UPLOAD_FOLDER || 'justfun/gifts').replace(/^\/+|\/+$/g, '') ||
    'justfun/gifts';
  return {
    configured: Boolean(cloudName && apiKey && apiSecret),
    cloudName,
    apiKey,
    apiSecret,
    baseFolder,
  };
}

function signCloudinaryUploadLocal({ kind = 'video' } = {}) {
  if (firestoreStore && typeof firestoreStore.signCloudinaryUpload === 'function') {
    return firestoreStore.signCloudinaryUpload({ kind });
  }
  const cfg = getLocalCloudinaryConfig();
  if (!cfg.configured) {
    throw new Error(
      'Cloudinary is not configured on the server. Please set CLOUDINARY_URL (or CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) in environment variables.'
    );
  }
  const isVideo = String(kind).toLowerCase() === 'video';
  const resourceType = isVideo ? 'video' : 'image';
  const folder = isVideo ? `${cfg.baseFolder}/videos` : `${cfg.baseFolder}/icons`;
  const publicId = crypto.randomUUID();
  const timestamp = Math.floor(Date.now() / 1000);
  const paramsToSign = `folder=${folder}&public_id=${publicId}&timestamp=${timestamp}`;
  const signature = crypto
    .createHash('sha1')
    .update(paramsToSign + cfg.apiSecret)
    .digest('hex');
  return {
    cloudName: cfg.cloudName,
    apiKey: cfg.apiKey,
    timestamp,
    signature,
    folder,
    publicId,
    resourceType,
    uploadUrl: `https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}/${resourceType}/upload`,
  };
}

async function uploadMediaToCloudinaryLocal({ buffer, kind = 'video', contentType }) {
  if (firestoreStore && typeof firestoreStore.uploadMediaToCloudinary === 'function') {
    return firestoreStore.uploadMediaToCloudinary({ buffer, kind, contentType });
  }
  const sign = signCloudinaryUploadLocal({ kind });
  const form = new FormData();
  const ext = sign.resourceType === 'video' ? 'mp4' : 'png';
  const mime = contentType || (sign.resourceType === 'video' ? 'video/mp4' : 'image/png');
  form.append('file', new Blob([buffer], { type: mime }), `${sign.publicId}.${ext}`);
  form.append('api_key', sign.apiKey);
  form.append('timestamp', String(sign.timestamp));
  form.append('signature', sign.signature);
  form.append('folder', sign.folder);
  form.append('public_id', sign.publicId);

  const response = await fetch(sign.uploadUrl, { method: 'POST', body: form });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    throw new Error(data?.error?.message || `Cloudinary upload failed (HTTP ${response.status})`);
  }
  return {
    downloadUrl: data.secure_url || data.url,
    publicId: data.public_id,
    resourceType: sign.resourceType,
  };
}
const PORT = process.env.PORT || 8080;
const PUBLIC_BASE_URL = String(
  process.env.PUBLIC_BASE_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    'https://justfun1233.duckdns.org'
)
  .trim()
  .replace(/\/+$/, '');

// ============================================================================
// HIGH-SCALE ENGINE CONFIG (Zero-Cost Concurrency, Backpressure & CDN Caching)
// ============================================================================
const SCALE_CONFIG = {
  MAX_VOICE_BUFFERED_BYTES: Number(process.env.MAX_VOICE_BUFFERED_BYTES || 256 * 1024), // 256 KB for global/4G links
  MAX_SOFT_BUFFERED_BYTES: Number(process.env.MAX_SOFT_BUFFERED_BYTES || 192 * 1024), // 192 KB
  MAX_FATAL_BUFFERED_BYTES: Number(process.env.MAX_FATAL_BUFFERED_BYTES || 2 * 1024 * 1024), // 2 MB
  MAX_ACTIVE_USERS_IN_SNAPSHOT: Number(process.env.MAX_ACTIVE_USERS_IN_SNAPSHOT || 60),
  MAX_ACTIVE_USER_IDS_IN_SNAPSHOT: Number(process.env.MAX_ACTIVE_USER_IDS_IN_SNAPSHOT || 200),
  MAX_LIVE_ROOMS_PUSH: Number(process.env.MAX_LIVE_ROOMS_PUSH || 80),
  ROOM_COALESCE_THRESHOLD: Number(process.env.ROOM_COALESCE_THRESHOLD || 3),
  ROOM_COALESCE_MS: Number(process.env.ROOM_COALESCE_MS || 55),
  WS_CONTROL_LIMIT_PER_SEC: Number(process.env.WS_CONTROL_LIMIT_PER_SEC || 50),
  WS_VOICE_LIMIT_PER_SEC: Number(process.env.WS_VOICE_LIMIT_PER_SEC || 200),
  MEDIA_BINARY_CACHE_MAX: Number(process.env.MEDIA_BINARY_CACHE_MAX || 250),
};

const scaleMetrics = {
  startedAtMs: Date.now(),
  droppedVoiceFrames: 0,
  droppedLowPriorityPackets: 0,
  terminatedStalledSockets: 0,
  rateLimitedMessages: 0,
  mediaCacheHits: 0,
  mediaCacheMisses: 0,
  skippedIdenticalHomeBroadcasts: 0,
  coalescedRoomBroadcasts: 0,
};

// Bounded LRU cache for decoded binary avatars/backgrounds served over HTTP + CDN
const mediaBinaryCache = new Map(); // key -> { buffer, contentType, etag }

function isLargeInlineImage(uri) {
  if (!uri || typeof uri !== 'string') return false;
  if (uri.length <= 2048) return false;
  return (
    uri.startsWith('base64://') ||
    uri.startsWith('uri://base64://') ||
    uri.startsWith('data:image/')
  );
}

function shortContentHash(str) {
  return crypto.createHash('sha1').update(String(str)).digest('hex').slice(0, 10);
}

function toLightweightMediaUrl(rawUri, kind, ownerId) {
  if (!rawUri || typeof rawUri !== 'string') return '';
  if (!isLargeInlineImage(rawUri)) return rawUri;
  const cleanOwner = String(ownerId || '').trim();
  if (!cleanOwner) return rawUri;
  const ver = shortContentHash(rawUri);
  return `${PUBLIC_BASE_URL}/api/media/${kind}/${encodeURIComponent(cleanOwner)}?v=${ver}`;
}

function decodeInlineImageToBuffer(rawUri) {
  if (!rawUri || typeof rawUri !== 'string') return null;
  let contentType = 'image/jpeg';
  let b64 = rawUri.trim();
  if (b64.startsWith('uri://base64://')) {
    b64 = b64.slice('uri://base64://'.length);
  } else if (b64.startsWith('base64://')) {
    b64 = b64.slice('base64://'.length);
  } else if (b64.startsWith('data:image/')) {
    const commaIdx = b64.indexOf(',');
    if (commaIdx < 0) return null;
    const header = b64.slice(5, commaIdx); // e.g. image/png;base64
    const mimePart = header.split(';')[0].trim();
    if (mimePart.startsWith('image/')) contentType = mimePart;
    b64 = b64.slice(commaIdx + 1);
  } else {
    return null;
  }
  const cleanB64 = b64.replace(/\s+/g, '');
  if (!cleanB64) return null;
  const buffer = Buffer.from(cleanB64, 'base64');
  if (!buffer || buffer.length === 0) return null;
  // Detect PNG / WEBP magic bytes if raw base64:// had no mime header
  if (buffer.length >= 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    contentType = 'image/png';
  } else if (buffer.length >= 12 && buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP') {
    contentType = 'image/webp';
  }
  return { buffer, contentType };
}

function getCachedMediaEntry(cacheKey, rawUri) {
  const existing = mediaBinaryCache.get(cacheKey);
  if (existing) {
    // Refresh LRU order
    mediaBinaryCache.delete(cacheKey);
    mediaBinaryCache.set(cacheKey, existing);
    scaleMetrics.mediaCacheHits += 1;
    return existing;
  }
  scaleMetrics.mediaCacheMisses += 1;
  const decoded = decodeInlineImageToBuffer(rawUri);
  if (!decoded) return null;
  const entry = {
    buffer: decoded.buffer,
    contentType: decoded.contentType,
    etag: `"${shortContentHash(rawUri)}"`,
  };
  mediaBinaryCache.set(cacheKey, entry);
  if (mediaBinaryCache.size > SCALE_CONFIG.MEDIA_BINARY_CACHE_MAX) {
    const oldestKey = mediaBinaryCache.keys().next().value;
    if (oldestKey) mediaBinaryCache.delete(oldestKey);
  }
  return entry;
}

function sendWithBackpressure(ws, serializedPayload, priority = 'normal') {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  const buffered = Number(ws.bufferedAmount || 0);
  if (buffered > SCALE_CONFIG.MAX_FATAL_BUFFERED_BYTES) {
    scaleMetrics.terminatedStalledSockets += 1;
    try {
      ws.terminate();
    } catch (_) {}
    return false;
  }
  if (priority === 'voice' && buffered > SCALE_CONFIG.MAX_VOICE_BUFFERED_BYTES) {
    scaleMetrics.droppedVoiceFrames += 1;
    return false;
  }
  if (priority === 'low' && buffered > SCALE_CONFIG.MAX_SOFT_BUFFERED_BYTES) {
    scaleMetrics.droppedLowPriorityPackets += 1;
    return false;
  }
  try {
    ws.send(serializedPayload);
    return true;
  } catch (_) {
    return false;
  }
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '6mb' }));

// ============================================================================
// HIGH-SCALE IN-MEMORY STATE (O(1) lookup, supports 10,000+ rooms concurrently)
// ============================================================================
// rooms: Map<roomId, RoomState>
const rooms = new Map();
// users: Map<userId, UserProfile>
const users = new Map();
// homeSubscribers: Set<WebSocket> (clients currently watching Popular / Mine tabs)
const homeSubscribers = new Set();
// clientMeta: WeakMap<WebSocket, { userId, roomId, missedPings }>
const clientMeta = new WeakMap();
// feedbacks: Array<FeedbackTicket>
const feedbacks = [];
// pendingDisconnectTimers: Map<`${roomId}:${userId}`, Timeout>
const pendingDisconnectTimers = new Map();

// ============================================================================
// SOCIAL GRAPH, VISITORS, GLOBAL SEARCH & 1-ON-1 PERSONAL MESSAGES (DM)
// ============================================================================
// userSockets: Map<userId, Set<WebSocket>>
const userSockets = new Map();
// userFollowers: Map<userId, Set<followerUserId>>
const userFollowers = new Map();
// userFollowing: Map<userId, Set<targetUserId>>
const userFollowing = new Map();
// userEverFollowedBy: Map<targetUserId, Set<followerUserId>> (prevents duplicate red-badge spam on repeated follow/unfollow)
const userEverFollowedBy = new Map();
// userEverVisitedBy: Map<targetUserId, Set<visitorUserId>> (prevents duplicate visit counts & red-badge spam from same user)
const userEverVisitedBy = new Map();
// userVisitors: Map<userId, Array<{ userId, nickname, avatarUri, gender, level, visitedAt }>>
const userVisitors = new Map();
// dmThreads: Map<threadKey, Array<DmMessage>> where threadKey = [u1, u2].sort().join('_')
const dmThreads = new Map();
// dmUnreadCounts: Map<`${viewerUserId}:${peerUserId}`, number>
const dmUnreadCounts = new Map();
// blockedUsers: Map<userId, Map<blockedUserId, { userId, nickname, avatarUri, blockedAtMs }>>
const blockedUsers = new Map();
// userDmPrivacy: Map<userId, 'ALL' | 'FOLLOWING'>
const userDmPrivacy = new Map();
// userFollowAlerts: Map<userId, Array<{ fromUserId, fromName, fromAvatarUri, timestampMs, isRead }>>
const userFollowAlerts = new Map();
// userSystemNotices: Map<userId, Array<{ id, title, content, subTitle, actionText, createdAtMs, isRead }>>
const userSystemNotices = new Map();
let MAX_UNFOLLOWED_DM_MESSAGES = 5;
// reports: Array<ReportRecord>
const reports = [];
// Admin Ban & Dynamic Catalog State
const ADMIN_SECRET = process.env.ADMIN_SECRET || 'justfun-admin-2026';
const bannedUserIds = new Map(); // Map<userId, { reason, bannedAtMs }>
const bannedDeviceKeys = new Map(); // Map<deviceKey, { reason, bannedAtMs }>
const LEGACY_BUILTIN_GIFT_IDS = new Set([
  'g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8', 'g9',
  'g_rose_3d', 'g_kiss', 'g_sports_car', 'g_golden_crown', 'g_private_jet',
  'g_vip_halo', 'g_cyber_light', 'g_neon_galaxy', 'g_vip_fly',
]);
const DYNAMIC_GIFTS_CATALOG = new Map();
const DYNAMIC_MEDALS_CATALOG = new Map();
let giftsCustomizedByAdmin = true;
let storeCustomizedByAdmin = false;
const DYNAMIC_EVENTS_CATALOG = new Map([
  ['ev_anniv', { id: 'ev_anniv', title: '🎆 3rd Anniversary Party', subtitle: "Let's enjoy the 3rd anniversary fireworks show & live party together!", bannerUrl: '', createdAtMs: Date.now() }],
  ['ev_daily', { id: 'ev_daily', title: '🎁 Daily Sign-In & Lucky Box', subtitle: 'Log in every day and chat in rooms to collect free coins!', bannerUrl: '', createdAtMs: Date.now() }],
]);

function formatNoticeDate(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getDate()}/${d.getMonth() + 1} ${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function getOrInitSystemNotices(uid) {
  const key = String(uid || '');
  if (!key) return [];
  let list = userSystemNotices.get(key);
  if (!list) {
    const u = users.get(key) || {};
    const name = u.nickname || `User ${key}`;
    const now = Date.now();
    list = [
      {
        id: `sys_welcome_${key}`,
        title: 'Welcome to Just Fun Live!',
        subTitle: formatNoticeDate(now),
        content: `Hello ${name}! Welcome to Just Fun Voice Party. Follow friends mutually to unlock unlimited real-time 1-on-1 messages, voice clips, photos, and gifts!`,
        actionText: 'Explore Rooms',
        createdAtMs: now,
        isRead: false,
      },
    ];
    userSystemNotices.set(key, list);
  }
  return list;
}

function pushSystemNotificationToUser(uid, title, content, actionText = 'Go to check') {
  const key = String(uid || '');
  if (!key) return;
  const list = getOrInitSystemNotices(key);
  const now = Date.now();
  const item = {
    id: `notice_${now}_${Math.random().toString(36).slice(2, 6)}`,
    title,
    subTitle: formatNoticeDate(now),
    content,
    actionText,
    createdAtMs: now,
    isRead: false,
  };
  list.unshift(item);
  if (list.length > 50) list.pop();
  sendToUser(key, {
    type: 'SYSTEM_NOTIFICATION',
    notice: item,
  });
}

// ============================================================================
// ZERO-LOAD ANTI-CHEAT GREEDY BABY ENGINE (SYNCED ACROSS ALL CHAT ROOMS)
// ============================================================================
const GREEDY_EPOCH_MS = 1730000000000;
const GREEDY_ROUND_MS = 40000;
const GREEDY_BET_CUTOFF_MS = 29500;
const GREEDY_SLOT_MULTIPLIERS = [5, 5, 5, 5, 10, 15, 25, 45];
const GREEDY_ALLOWED_CHIPS = new Set([100, 1000, 10000, 50000, 100000, 200000, 500000, 1000000, 5000000]);
const GREEDY_INITIAL_COINS = 0;
const GREEDY_MAX_BALANCE = 500000000;
const GREEDY_MAX_BETS_PER_ROUND = 400;
const WALLET_RECHARGE_PACKS = {
  p1: { coins: 800000, priceInr: 100 },
  p2: { coins: 3549000, priceInr: 500 },
  p3: { coins: 7099000, priceInr: 1000 },
  p4: { coins: 17290000, priceInr: 2500 },
};
const WALLET_EXCHANGE_DIAMOND_COST = {
  330: 1000,
  3300: 10000,
  33000: 100000,
  330000: 1000000,
  3300000: 10000000,
};
let DAILY_CHECKIN_REWARD_COINS = 10;
const WALLET_RECHARGE_COOLDOWN_MS = 4000;
const GREEDY_HMAC_SECRET = process.env.GREEDY_HMAC_SECRET || crypto.randomBytes(32).toString('hex');

const greedySubscribers = new Set(); // Only sockets actively viewing Greedy Baby
const greedyRoundBets = new Map();   // Map<roundNumber, Map<userId, { userId, nickname, avatarUri, slotBets, updatedAt }>>
const greedyRoundSlotTotals = new Map(); // Map<roundNumber, number[8]> O(1) running slot totals
const greedyRecentChips = new Map(); // Map<roundNumber, Array<{ slotId, chipIndex, userId }>>
const greedySettlements = new Map(); // Map<roundNumber, CachedSettlement>
const greedyUserBalances = new Map(); // Map<userId, number> (Server-authoritative unified Wallet + Game coins)
const userDiamonds = new Map();       // Map<userId, number> (Server-authoritative Diamonds earned from gifts)
const walletTransactions = new Map(); // Map<userId, Array<{ id, type, title, amountText, date, createdAtMs, isAddition }>>
const walletDailyCheckIns = new Map(); // Map<userId, string(YYYY-MM-DD)>
const deviceDailyCheckIns = new Map(); // Map<deviceKey, string(YYYY-MM-DD)>
const walletProcessedTxIds = new Map(); // Map<txId, { userId, amount, remainingGiftCoins, createdAtMs }>
const walletLastRechargeAt = new Map(); // Map<userId, number>
const greedyRoundBetCounts = new Map(); // Map<roundNumber, Map<userId, number>>
const greedyLastBetAtMs = new Map(); // Map<userId, number>
const greedyBetRecords = new Map(); // Map<userId, Array<{ roundNumber, settleTimeMs, betsBySlot, winningFoodId, totalCost, totalWin, afterBalance }>>
const GREEDY_RECORD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const GREEDY_RECORD_MAX_COUNT = 200;

function getPrunedGreedyBetRecords(uid, nowMs = Date.now()) {
  if (!uid) return [];
  const raw = greedyBetRecords.get(String(uid)) || [];
  const cutoff = nowMs - GREEDY_RECORD_RETENTION_MS;
  const filtered = raw
    .filter((rec) => rec && Number(rec.settleTimeMs || 0) >= cutoff && Number(rec.totalCost || 0) > 0)
    .sort((a, b) => Number(b.settleTimeMs || 0) - Number(a.settleTimeMs || 0))
    .slice(0, GREEDY_RECORD_MAX_COUNT);
  if (filtered.length !== raw.length) {
    greedyBetRecords.set(String(uid), filtered);
  }
  return filtered;
}

function appendGreedyBetRecord(uid, record) {
  const key = String(uid || '');
  if (!key || !record || Number(record.totalCost || 0) <= 0) return;
  const nowMs = Date.now();
  const existing = getPrunedGreedyBetRecords(key, nowMs);
  if (existing.some((r) => Number(r.roundNumber) === Number(record.roundNumber))) {
    return;
  }
  const next = [record, ...existing].slice(0, GREEDY_RECORD_MAX_COUNT);
  greedyBetRecords.set(key, next);
}
let greedyCrowdBatch = null; // { roundNumber, events: Array<{ userId, slotIds, chipIndex }>, slotTotals, singleSourceWs }
let greedyCrowdFlushTimer = null;

// ============================================================================
// REAL-TIME ANTI-CHEAT MASTI STORE & MY ITEMS ("MINE") ENGINE
// ============================================================================
const STORE_DAY_MS = 24 * 60 * 60 * 1000;
const STORE_DURATION_MULT = {
  7: 1.0,
  15: 1.8,
  30: 3.0,
};
// Admin Panel is the single source of truth — zero pre-seeded hardcoded Store items.
const STORE_CATALOG = {};
const userStoreInventories = new Map(); // Map<userId, { items: Map<itemId, ...>, equipped: { VEHICLE, THEME, FRAME, BUBBLE, MIC_WAVE, SPECIAL_ID } }>
const storeProcessedOrderIds = new Map(); // Map<orderId, number>
const storeLastActionAt = new Map(); // Map<userId, number>
const STORE_ACTION_COOLDOWN_MS = 1200;

function getOrCreateStoreInventory(uid) {
  let inv = userStoreInventories.get(uid);
  if (!inv) {
    inv = {
      items: new Map(),
      equipped: {
        VEHICLE: null,
        THEME: null,
        FRAME: null,
        BUBBLE: null,
        MIC_WAVE: null,
        SPECIAL_ID: null,
      },
    };
    userStoreInventories.set(uid, inv);
  }
  if (inv.equipped && !Object.prototype.hasOwnProperty.call(inv.equipped, 'THEME')) {
    inv.equipped.THEME = null;
  }
  return inv;
}

function buildStoreItemSnapshot(spec) {
  if (!spec || !spec.id) return null;
  return {
    id: String(spec.id),
    name: String(spec.name || 'Store Item'),
    subtitle: String(spec.subtitle || 'Exclusive Store Item'),
    category: String(spec.category || 'FRAME'),
    basePrice7Days: Number(spec.basePrice7Days || 10000),
    rarityStars: Number(spec.rarityStars || 2),
    hasAnimationPlay: Boolean(spec.hasAnimationPlay || spec.category === 'VEHICLE' || spec.category === 'MIC_WAVE'),
    iconUrl: String(spec.iconUrl || '').trim(),
    animationUrl: String(spec.animationUrl || '').trim(),
    specialIdNumber: String(spec.specialIdNumber || '').trim(),
    sampleBubbleText: String(spec.sampleBubbleText || 'Welcome to Just Fun Voice Party! 🎤'),
    micWaveColorHex: spec.micWaveColorHex !== undefined && spec.micWaveColorHex !== null ? spec.micWaveColorHex : null,
    frameScalePercent: Math.max(90, Math.min(280, Math.round(Number(spec.frameScalePercent || 128)))),
    entryDisplayMode: String(spec.entryDisplayMode || 'FULLSCREEN').trim().toUpperCase() || 'FULLSCREEN',
    entryScalePercent: Math.max(40, Math.min(160, Math.round(Number(spec.entryScalePercent || 100)))),
    entryOffsetYPercent: Math.max(-35, Math.min(35, Math.round(Number(spec.entryOffsetYPercent || 0)))),
    entryDurationSec: Math.max(2, Math.min(12, Math.round(Number(spec.entryDurationSec || 4)))),
    entryFeatherEdges: Boolean(spec.entryFeatherEdges),
    unlockMode: String(spec.unlockMode || 'PURCHASE'),
    minLevelRequired: Number(spec.minLevelRequired || 0),
    active: spec.active !== false,
  };
}

function resolveOwnedItemSpec(itemId, entry = null) {
  return STORE_CATALOG[itemId] || (entry && entry.itemSnapshot) || null;
}

function pruneAndSyncUserStore(uid, nowMs = Date.now()) {
  const inv = getOrCreateStoreInventory(uid);
  const catalogLoaded = Object.keys(STORE_CATALOG).length > 0;
  for (const [itemId, entry] of inv.items.entries()) {
    const liveSpec = STORE_CATALOG[itemId];
    const effectiveSpec = liveSpec || entry?.itemSnapshot || null;
    const isExpired = !entry || Number(entry.expiresAtMs || 0) <= nowMs;
    // Never wipe unexpired items if STORE_CATALOG is empty or if item has a saved snapshot
    if (isExpired || (catalogLoaded && !effectiveSpec)) {
      inv.items.delete(itemId);
    } else {
      if (liveSpec) {
        entry.itemSnapshot = buildStoreItemSnapshot(liveSpec);
      }
      if (!entry.category && effectiveSpec?.category) {
        entry.category = effectiveSpec.category;
      }
    }
  }
  for (const cat of Object.keys(inv.equipped)) {
    const eqId = inv.equipped[cat];
    if (eqId && !inv.items.has(eqId)) {
      inv.equipped[cat] = null;
    }
  }
  const prof = users.get(uid);
  if (prof) {
    const eqFrameId = inv.equipped.FRAME || '';
    const eqFrameSpec = eqFrameId ? resolveOwnedItemSpec(eqFrameId, inv.items.get(eqFrameId)) : null;
    const eqFrameAnim = eqFrameSpec ? String(eqFrameSpec.animationUrl || '').trim() : '';
    const isVideoAnim = /\.(mp4|webm|mov|mkv)(\?|$)/i.test(eqFrameAnim) || eqFrameAnim.includes('/video/upload/') || eqFrameAnim.startsWith('data:video');
    const eqFrameMediaUrl = eqFrameSpec ? ((!isVideoAnim && eqFrameAnim) ? eqFrameAnim : String(eqFrameSpec.iconUrl || '').trim()) : '';
    const eqFrameScale = eqFrameSpec ? Math.max(90, Math.min(280, Math.round(Number(eqFrameSpec.frameScalePercent || 128)))) : 128;
    const eqVehicleId = inv.equipped.VEHICLE || '';
    const eqVehicleSpec = eqVehicleId ? resolveOwnedItemSpec(eqVehicleId, inv.items.get(eqVehicleId)) : null;
    const eqThemeId = inv.equipped.THEME || '';
    const eqThemeSpec = eqThemeId ? resolveOwnedItemSpec(eqThemeId, inv.items.get(eqThemeId)) : null;
    const eqThemeAnim = eqThemeSpec ? String(eqThemeSpec.animationUrl || '').trim() : '';
    const isThemeVideoAnim = /\.(mp4|webm|mov|mkv)(\?|$)/i.test(eqThemeAnim) || eqThemeAnim.includes('/video/upload/') || eqThemeAnim.startsWith('data:video');
    const eqThemeMediaUrl = eqThemeSpec ? ((!isThemeVideoAnim && eqThemeAnim) ? eqThemeAnim : String(eqThemeSpec.iconUrl || '').trim()) : '';
    const eqSidId = inv.equipped.SPECIAL_ID || '';
    const eqSidSpec = eqSidId ? resolveOwnedItemSpec(eqSidId, inv.items.get(eqSidId)) : null;
    const eqMicWaveId = inv.equipped.MIC_WAVE || '';
    const eqMicWaveSpec = eqMicWaveId ? resolveOwnedItemSpec(eqMicWaveId, inv.items.get(eqMicWaveId)) : null;
    const eqMicWaveColorHex = (eqMicWaveSpec && eqMicWaveSpec.micWaveColorHex !== undefined && eqMicWaveSpec.micWaveColorHex !== null)
      ? Number(eqMicWaveSpec.micWaveColorHex)
      : null;
    prof.equippedFrameId = eqFrameId;
    prof.equippedFrameUrl = eqFrameMediaUrl;
    prof.equippedFrameScalePercent = eqFrameScale;
    prof.equippedVehicleId = eqVehicleId;
    prof.equippedVehicleName = eqVehicleSpec ? eqVehicleSpec.name : '';
    prof.equippedThemeId = eqThemeId;
    prof.equippedThemeUrl = eqThemeMediaUrl;
    prof.equippedBubbleId = inv.equipped.BUBBLE || '';
    prof.equippedMicWaveId = eqMicWaveId;
    prof.equippedMicWaveColorHex = Number.isFinite(eqMicWaveColorHex) ? eqMicWaveColorHex : null;
    prof.equippedSpecialId = eqSidSpec ? eqSidSpec.specialIdNumber : '';
    users.set(uid, prof);
  }
  return inv;
}

function buildStoreStatePayload(uid, integrity = null) {
  const nowMs = Date.now();
  const inv = pruneAndSyncUserStore(uid, nowMs);
  const ownedItems = Array.from(inv.items.values())
    .sort((a, b) => Number(b.purchasedAtMs || 0) - Number(a.purchasedAtMs || 0))
    .map((entry) => {
      const spec = resolveOwnedItemSpec(entry.itemId, entry);
      const cat = entry.category || spec?.category || '';
      return {
        itemId: entry.itemId,
        category: cat,
        expiresAtMs: Number(entry.expiresAtMs || 0),
        totalDaysPurchased: Number(entry.totalDaysPurchased || 7),
        purchasedAtMs: Number(entry.purchasedAtMs || nowMs),
        isEquipped: Boolean(cat && inv.equipped[cat] === entry.itemId),
        giftedById: entry.giftedById || '',
        giftedByName: entry.giftedByName || '',
        itemSnapshot: buildStoreItemSnapshot(spec),
      };
    });
  const effIntegrity = integrity || users.get(uid)?.lastIntegrity || null;
  const isCloned = Boolean(effIntegrity && effIntegrity.isClonedEnvironment);
  return {
    type: 'STORE_STATE_SYNC',
    userId: uid,
    serverNowMs: nowMs,
    ownedItems,
    equipped: { ...inv.equipped },
    securityVerified: !isCloned,
    securityReason: isCloned ? (effIntegrity?.reasons?.[0] || 'CLONE_DETECTED') : '',
  };
}

function pushStoreSyncToUser(uid) {
  if (!uid || !userSockets.has(uid)) return;
  sendToUser(uid, buildStoreStatePayload(uid));
}

function pruneStoreOrderCache(nowMs = Date.now()) {
  if (storeProcessedOrderIds.size < 4000) return;
  for (const [key, ts] of storeProcessedOrderIds.entries()) {
    if (nowMs - Number(ts || 0) > 3600000) {
      storeProcessedOrderIds.delete(key);
    }
  }
}
const GREEDY_JACKPOT_SHARE_PCTS = [50, 22, 10, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1];
const GREEDY_IST_OFFSET_MS = 19800000;

function getGreedyDayIndexIst(nowMs = Date.now()) {
  return Math.floor((nowMs + GREEDY_IST_OFFSET_MS) / 86400000);
}

function getGreedyNextResetAtMs(dayIdx = getGreedyDayIndexIst()) {
  return (dayIdx + 1) * 86400000 - GREEDY_IST_OFFSET_MS;
}

let greedyDayIndex = getGreedyDayIndexIst();
let greedyTodayJackpotPool = 0;
let greedyYesterdayJackpotPool = 0;
let greedyTodayLeaderboard = new Map(); // Map<userId, { userId, userName, avatarUri, coinsPlay, winCoins }>
let greedyYesterdayLeaderboard = new Map();

function getGreedyEntryCoinsPlay(e) {
  return Math.max(0, Number((e && (e.coinsPlay ?? e.winCoins)) || 0));
}

function distributeGreedyJackpotRewards(lbMap, poolCoins) {
  const pool = Math.floor(Number(poolCoins || 0));
  if (pool <= 0 || !lbMap || lbMap.size === 0) return;
  const sorted = Array.from(lbMap.values())
    .filter((e) => getGreedyEntryCoinsPlay(e) > 0)
    .sort((a, b) => getGreedyEntryCoinsPlay(b) - getGreedyEntryCoinsPlay(a))
    .slice(0, 15);
  sorted.forEach((entry, idx) => {
    const pct = GREEDY_JACKPOT_SHARE_PCTS[idx] || 0;
    const reward = Math.floor((pool * pct) / 100);
    if (reward > 0 && entry.userId) {
      const prevBal = getOrInitGreedyBalance(entry.userId);
      greedyUserBalances.set(entry.userId, prevBal + reward);
      recordWalletTx(
        entry.userId,
        'GREEDY_JACKPOT',
        `Ranking Jackpot #${idx + 1} (${pct}%)`,
        `+${reward} Gold Coins`,
        true,
        `greedy_jp_${greedyDayIndex}_${idx + 1}_${entry.userId}`
      );
      pushWalletSyncToUser(entry.userId);
      firestoreStore.markUserDirty(entry.userId);
    }
  });
}

function ensureGreedyDayFresh() {
  const curDay = getGreedyDayIndexIst();
  if (curDay !== greedyDayIndex) {
    distributeGreedyJackpotRewards(greedyTodayLeaderboard, greedyTodayJackpotPool);
    if (curDay === greedyDayIndex + 1) {
      greedyYesterdayLeaderboard = greedyTodayLeaderboard;
      greedyYesterdayJackpotPool = greedyTodayJackpotPool;
    } else {
      greedyYesterdayLeaderboard = new Map();
      greedyYesterdayJackpotPool = 0;
    }
    greedyTodayLeaderboard = new Map();
    greedyTodayJackpotPool = 0;
    greedyDayIndex = curDay;
    firestoreStore.markGlobalDirty();
  }
}

function getOrInitGreedyBalance(userId) {
  if (!userId) return GREEDY_INITIAL_COINS;
  if (!greedyUserBalances.has(userId)) {
    greedyUserBalances.set(userId, GREEDY_INITIAL_COINS);
    return GREEDY_INITIAL_COINS;
  }
  return greedyUserBalances.get(userId);
}

function getOrInitDiamondsBalance(userId) {
  if (!userId) return 0;
  if (!userDiamonds.has(userId)) {
    userDiamonds.set(userId, 0);
    return 0;
  }
  return userDiamonds.get(userId);
}

function recordWalletTx(uid, type, title, amountText, isAddition, customId = null) {
  if (!uid) return;
  const list = walletTransactions.get(uid) || [];
  const tx = {
    id: customId || `wtx_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type,
    title: String(title || 'Wallet Transaction').slice(0, 96),
    amountText: String(amountText || ''),
    date: 'Just now',
    createdAtMs: Date.now(),
    isAddition: Boolean(isAddition),
  };
  list.unshift(tx);
  if (list.length > 60) {
    list.length = 60;
  }
  walletTransactions.set(uid, list);
}

function getTodayDateKeyIst() {
  const istMs = Date.now() + 19800000;
  return new Date(istMs).toISOString().slice(0, 10);
}

function buildWalletStatePayload(uid, integrity = null) {
  const coinsBalance = getOrInitGreedyBalance(uid);
  const diamondsBalance = getOrInitDiamondsBalance(uid);
  const txs = walletTransactions.get(uid) || [];
  const todayKey = getTodayDateKeyIst();
  const dailyCheckInDone = walletDailyCheckIns.get(uid) === todayKey;
  const effIntegrity = integrity || users.get(uid)?.lastIntegrity || null;
  const isCloned = Boolean(effIntegrity && effIntegrity.isClonedEnvironment);
  return {
    type: 'WALLET_STATE_SYNC',
    userId: uid,
    coinsBalance,
    serverBalance: coinsBalance,
    diamondsBalance,
    dailyCheckInDone,
    securityVerified: !isCloned,
    securityReason: isCloned ? (effIntegrity?.reasons?.[0] || 'CLONE_DETECTED') : '',
    serverTimeMs: Date.now(),
    transactions: txs,
  };
}

function pushWalletSyncToUser(uid) {
  if (!uid || !userSockets.has(uid)) return;
  const payload = buildWalletStatePayload(uid);
  sendToUser(uid, payload);
  sendToUser(uid, { type: 'WALLET_BALANCE_SYNC', serverBalance: payload.coinsBalance });
}

const OFFICIAL_PACKAGE_NAME = 'com.aistudio.yovoiceparty.app';

function validateIntegrityForWallet(uid, integrity) {
  if (!integrity) {
    return { ok: true };
  }
  if (integrity.isClonedEnvironment || Number(integrity.userProfileSlot || 0) !== 0 || integrity.uidMatchesPackage === false || integrity.isKernelPathClean === false) {
    return {
      ok: false,
      error: `Clone / Dual-App detected (${(integrity.reasons || []).join(', ') || 'CLONE'}). Wallet actions are disabled.`,
    };
  }
  if (integrity.packageName && integrity.packageName !== OFFICIAL_PACKAGE_NAME) {
    return {
      ok: false,
      error: 'Tampered app package detected. Please install the official JustFun app.',
    };
  }
  return { ok: true };
}

function pruneWalletTxCache(now = Date.now()) {
  if (walletProcessedTxIds.size < 4000) return;
  for (const [key, entry] of walletProcessedTxIds.entries()) {
    if (now - Number(entry.createdAtMs || 0) > 3600000) {
      walletProcessedTxIds.delete(key);
    }
  }
}

function getGreedyCurrentRoundInfo(nowMs = Date.now()) {
  const safeDiff = Math.max(0, nowMs - GREEDY_EPOCH_MS);
  const roundNumber = Math.floor(safeDiff / GREEDY_ROUND_MS);
  const elapsedMs = safeDiff % GREEDY_ROUND_MS;
  return { nowMs, roundNumber, elapsedMs };
}

// Balanced server-authoritative Greedy Baby weights (out of 10,000 = 100.00%):
// 5x Fruits (0..3): 19.25% each = 77.00% total
// Big Side (4..7): 10x=9.75%, 15x=6.40%, 25x=3.85%, 45x=2.05% = 22.05% total
// Rare Combos: All Fruit (8) = 0.70% (~1 in 143 rounds), All Pizza (9) = 0.25% (~1 in 400 rounds)
const GREEDY_OUTCOME_WEIGHTS = [1925, 1925, 1925, 1925, 975, 640, 385, 205, 70, 25];
const GREEDY_TARGET_RTP = 0.89; // ~11% healthy house margin
const greedyLockedOutcomes = new Map(); // Map<roundNumber, winningFoodId>
let greedyHousePoolBalance = 0;

function getGreedyBaseWeightedOutcome(roundNumber) {
  const hmac = crypto
    .createHmac('sha256', GREEDY_HMAC_SECRET)
    .update(`greedy_v3:${Math.floor(roundNumber)}`)
    .digest();
  const r = hmac.readUInt32BE(0) % 10000;
  let acc = 0;
  for (let id = 0; id < GREEDY_OUTCOME_WEIGHTS.length; id++) {
    acc += GREEDY_OUTCOME_WEIGHTS[id];
    if (r < acc) return id;
  }
  return 0;
}

function calcGreedyOutcomeTotalPayout(outcomeId, slotTotals) {
  const winSlots = getGreedyWinningSlots(outcomeId);
  let payout = 0;
  for (const sId of winSlots) {
    const betAmt = Number(slotTotals[sId] || 0);
    if (betAmt > 0) {
      payout += betAmt * (GREEDY_SLOT_MULTIPLIERS[sId] || 5);
    }
  }
  return payout;
}

function getGreedyWinningOutcomeForRound(roundNumber, slotTotals = null, totalRoundWager = 0) {
  const rNum = Math.floor(roundNumber);
  if (greedyLockedOutcomes.has(rNum)) {
    return greedyLockedOutcomes.get(rNum);
  }

  const baseOutcome = getGreedyBaseWeightedOutcome(rNum);

  // If no bets were placed in this round, use the pure balanced server probability
  if (!slotTotals || totalRoundWager <= 0) {
    return baseOutcome;
  }

  // Smart server pool protection: allow big wins / combos naturally whenever the live pool supports them,
  // and prevent heavy bets from draining the game economy when pool margin is low.
  const maxSafePayout = Math.max(0, greedyHousePoolBalance) + Math.floor(totalRoundWager * GREEDY_TARGET_RTP);
  const basePayout = calcGreedyOutcomeTotalPayout(baseOutcome, slotTotals);

  let chosenOutcome = baseOutcome;
  if (basePayout > maxSafePayout) {
    const hmac2 = crypto
      .createHmac('sha256', GREEDY_HMAC_SECRET)
      .update(`greedy_pool_v3:${rNum}`)
      .digest();
    const seed = hmac2.readUInt32BE(0);

    // Prefer safe single outcomes (0..7) weighted by their natural probabilities (5x favored)
    const safeCandidates = [];
    let safeWeightSum = 0;
    for (let id = 0; id <= 7; id++) {
      if (calcGreedyOutcomeTotalPayout(id, slotTotals) <= maxSafePayout) {
        const w = GREEDY_OUTCOME_WEIGHTS[id];
        safeCandidates.push({ id, w });
        safeWeightSum += w;
      }
    }

    if (safeCandidates.length > 0 && safeWeightSum > 0) {
      const pick = seed % safeWeightSum;
      let acc = 0;
      chosenOutcome = safeCandidates[0].id;
      for (const c of safeCandidates) {
        acc += c.w;
        if (pick < acc) {
          chosenOutcome = c.id;
          break;
        }
      }
    } else {
      // Edge case (e.g., bets spread across all 8 slots): choose among lowest-payout single slots
      let minPayout = Infinity;
      for (let id = 0; id <= 7; id++) {
        const p = calcGreedyOutcomeTotalPayout(id, slotTotals);
        if (p < minPayout) minPayout = p;
      }
      const minCandidates = [];
      let minWeightSum = 0;
      for (let id = 0; id <= 7; id++) {
        if (calcGreedyOutcomeTotalPayout(id, slotTotals) === minPayout) {
          const w = GREEDY_OUTCOME_WEIGHTS[id];
          minCandidates.push({ id, w });
          minWeightSum += w;
        }
      }
      if (minCandidates.length > 0 && minWeightSum > 0) {
        const pick = seed % minWeightSum;
        let acc = 0;
        chosenOutcome = minCandidates[0].id;
        for (const c of minCandidates) {
          acc += c.w;
          if (pick < acc) {
            chosenOutcome = c.id;
            break;
          }
        }
      }
    }
  }

  greedyLockedOutcomes.set(rNum, chosenOutcome);
  for (const oldRound of greedyLockedOutcomes.keys()) {
    if (oldRound < rNum - 40) greedyLockedOutcomes.delete(oldRound);
  }
  return chosenOutcome;
}

function getGreedyResultHistory(latestCompletedRound) {
  const arr = [];
  for (let i = 0; i < 8; i++) {
    const r = Math.floor(latestCompletedRound) - i;
    if (r >= 0) {
      if (greedyLockedOutcomes.has(r)) {
        arr.push(greedyLockedOutcomes.get(r));
      } else if (greedySettlements.has(r)) {
        arr.push(greedySettlements.get(r).winningFoodId);
      } else {
        arr.push(getGreedyBaseWeightedOutcome(r));
      }
    }
  }
  return arr;
}

function getGreedyWinningSlots(outcomeId) {
  if (outcomeId === 8) return [0, 1, 2, 3];
  if (outcomeId === 9) return [4, 5, 6, 7];
  if (outcomeId >= 0 && outcomeId <= 7) return [outcomeId];
  return [0];
}

function pruneOldGreedyRounds(currentRound) {
  for (const r of greedyRoundBets.keys()) {
    if (r < currentRound - 2) greedyRoundBets.delete(r);
  }
  for (const r of greedyRoundSlotTotals.keys()) {
    if (r < currentRound - 2) greedyRoundSlotTotals.delete(r);
  }
  for (const r of greedyRoundBetCounts.keys()) {
    if (r < currentRound - 2) greedyRoundBetCounts.delete(r);
  }
  for (const r of greedyRecentChips.keys()) {
    if (r < currentRound - 1) greedyRecentChips.delete(r);
  }
  for (const r of greedySettlements.keys()) {
    if (r < currentRound - 4) greedySettlements.delete(r);
  }
}

function computeGreedySlotTotals(roundNumber) {
  const cached = greedyRoundSlotTotals.get(roundNumber);
  if (cached) return [...cached];
  const totals = [0, 0, 0, 0, 0, 0, 0, 0];
  const bettors = greedyRoundBets.get(roundNumber);
  if (bettors) {
    for (const b of bettors.values()) {
      for (let s = 0; s < 8; s++) {
        totals[s] += Number(b.slotBets[s] || 0);
      }
    }
  }
  greedyRoundSlotTotals.set(roundNumber, totals);
  return [...totals];
}

function formatGreedyLeaderboard(map, limit = 15) {
  return Array.from(map.values())
    .filter((e) => getGreedyEntryCoinsPlay(e) > 0)
    .sort((a, b) => getGreedyEntryCoinsPlay(b) - getGreedyEntryCoinsPlay(a))
    .slice(0, limit)
    .map((e, idx) => {
      const userProf = users.get(e.userId) || {};
      const coinsPlay = getGreedyEntryCoinsPlay(e);
      return {
        rank: idx + 1,
        userId: e.userId,
        userName: userProf.nickname || e.userName || `User ${e.userId}`,
        avatarUri: resolveLiveUserAvatar(e.userId, e.avatarUri || ''),
        coinsPlay,
        winCoins: coinsPlay,
      };
    });
}

function computeMyGreedyRank(map, uid) {
  if (!uid) return { rank: 0, coinsPlay: 0 };
  const sorted = Array.from(map.values())
    .filter((e) => getGreedyEntryCoinsPlay(e) > 0)
    .sort((a, b) => getGreedyEntryCoinsPlay(b) - getGreedyEntryCoinsPlay(a));
  const idx = sorted.findIndex((e) => e.userId === uid);
  if (idx < 0) {
    return { rank: 0, coinsPlay: 0 };
  }
  return {
    rank: idx + 1,
    coinsPlay: getGreedyEntryCoinsPlay(sorted[idx]),
  };
}

function buildGreedyRankState(uid) {
  ensureGreedyDayFresh();
  return {
    todayJackpotPool: Math.floor(Number(greedyTodayJackpotPool || 0)),
    yesterdayJackpotPool: Math.floor(Number(greedyYesterdayJackpotPool || 0)),
    nextResetAtMs: getGreedyNextResetAtMs(greedyDayIndex),
    serverNowMs: Date.now(),
    todayRankList: formatGreedyLeaderboard(greedyTodayLeaderboard, 15),
    yesterdayRankList: formatGreedyLeaderboard(greedyYesterdayLeaderboard, 15),
    myTodayRank: computeMyGreedyRank(greedyTodayLeaderboard, uid),
    myYesterdayRank: computeMyGreedyRank(greedyYesterdayLeaderboard, uid),
  };
}

function computeAndCacheGreedySettlement(roundNumber) {
  if (greedySettlements.has(roundNumber)) {
    return greedySettlements.get(roundNumber);
  }
  ensureGreedyDayFresh();
  const roundSlotTotals = computeGreedySlotTotals(roundNumber);
  let preTotalWager = 0;
  for (let s = 0; s < 8; s++) {
    preTotalWager += Number(roundSlotTotals[s] || 0);
  }
  const winningFoodId = getGreedyWinningOutcomeForRound(roundNumber, roundSlotTotals, preTotalWager);
  greedyLockedOutcomes.set(Math.floor(roundNumber), winningFoodId);
  const winningSlots = getGreedyWinningSlots(winningFoodId);
  const bettors = greedyRoundBets.get(roundNumber);
  const allWinners = [];
  const userWinAmountsById = {};
  const userBetTotalsById = {};
  let totalRoundWager = 0;
  let totalRoundPayout = 0;
  let anyPersistentChange = false;

  if (bettors) {
    for (const b of bettors.values()) {
      let betTotal = 0;
      for (let s = 0; s < 8; s++) {
        betTotal += Number(b.slotBets[s] || 0);
      }
      userBetTotalsById[b.userId] = betTotal;
      totalRoundWager += betTotal;
      if (betTotal > 0) {
        firestoreStore.markUserDirty(b.userId);
        anyPersistentChange = true;
      }

      let winAmount = 0;
      for (const sId of winningSlots) {
        const betAmt = Number(b.slotBets[sId] || 0);
        if (betAmt > 0) {
          winAmount += betAmt * (GREEDY_SLOT_MULTIPLIERS[sId] || 5);
        }
      }
      userWinAmountsById[b.userId] = winAmount;
      totalRoundPayout += winAmount;

      if (winAmount > 0) {
        const prevBal = getOrInitGreedyBalance(b.userId);
        greedyUserBalances.set(b.userId, prevBal + winAmount);
        if (typeof catalogManager !== 'undefined' && catalogManager) {
          catalogManager.onGameCoinsWon(b.userId, winAmount);
          catalogManager.onGameRoundWon(b.userId);
        }

        const userProf = users.get(b.userId) || {};
        const name = b.nickname || userProf.nickname || `User ${b.userId}`;
        const avatar = resolveLiveUserAvatar(b.userId, b.avatarUri || '');
        allWinners.push({
          userId: b.userId,
          userName: name,
          avatarUri: avatar,
          winAmount,
        });
      }

      if (betTotal > 0) {
        const cleanBetsBySlot = {};
        for (let s = 0; s < 8; s++) {
          const amt = Number(b.slotBets[s] || 0);
          if (amt > 0) cleanBetsBySlot[s] = amt;
        }
        const settleTimeMs = GREEDY_EPOCH_MS + (Math.floor(roundNumber) * GREEDY_ROUND_MS) + 35000;
        appendGreedyBetRecord(b.userId, {
          roundNumber: Math.floor(roundNumber),
          settleTimeMs,
          betsBySlot: cleanBetsBySlot,
          winningFoodId,
          totalCost: betTotal,
          totalWin: winAmount,
          afterBalance: getOrInitGreedyBalance(b.userId),
        });
      }
    }
  }

  if (totalRoundWager > 0) {
    // Update live server house pool balance (target ~89% RTP, ~11% house margin)
    const poolDelta = Math.floor(totalRoundWager * GREEDY_TARGET_RTP) - totalRoundPayout;
    greedyHousePoolBalance = Math.max(-5000000, Math.min(500000000, greedyHousePoolBalance + poolDelta));

    // 5% of total coins wagered in each round grows the live Global Ranking Jackpot Pool
    const poolIncrement = Math.max(10, Math.floor(totalRoundWager * 0.05));
    greedyTodayJackpotPool = Math.floor(Number(greedyTodayJackpotPool || 0)) + poolIncrement;
    anyPersistentChange = true;
  }

  if (anyPersistentChange) {
    firestoreStore.markGlobalDirty();
  }

  allWinners.sort((a, b) => b.winAmount - a.winAmount);
  const topWinners = allWinners.slice(0, 3).map((w, idx) => ({
    rank: idx + 1,
    userId: w.userId,
    userName: w.userName,
    avatarUri: w.avatarUri || '',
    winAmount: w.winAmount,
  }));

  const cached = {
    roundNumber,
    winningFoodId,
    topWinners,
    userWinAmountsById,
    userBetTotalsById,
    todayJackpotPool: Math.floor(Number(greedyTodayJackpotPool || 0)),
    yesterdayJackpotPool: Math.floor(Number(greedyYesterdayJackpotPool || 0)),
    nextResetAtMs: getGreedyNextResetAtMs(greedyDayIndex),
    todayRankList: formatGreedyLeaderboard(greedyTodayLeaderboard, 15),
    yesterdayRankList: formatGreedyLeaderboard(greedyYesterdayLeaderboard, 15),
    completedHistory: getGreedyResultHistory(roundNumber),
  };
  greedySettlements.set(roundNumber, cached);
  return cached;
}

function buildGreedyPerUserOutcomePayload(type, roundNumber, userId, clientSentElapsedMs = 0) {
  const cached = computeAndCacheGreedySettlement(roundNumber);
  const payload = {
    type,
    roundNumber: cached.roundNumber,
    winningFoodId: cached.winningFoodId,
    topWinners: cached.topWinners,
    userBetTotal: Number(cached.userBetTotalsById[userId] || 0),
    userWinAmount: Number(cached.userWinAmountsById[userId] || 0),
    serverBalance: userId ? getOrInitGreedyBalance(userId) : GREEDY_INITIAL_COINS,
    completedHistory: cached.completedHistory,
    serverNowMs: Date.now(),
    clientSentElapsedMs: Number(clientSentElapsedMs || 0),
  };
  // Omit bulky leaderboards during 30s DRAW_REVEAL; send capped Today leaderboard & Jackpot Pool on SETTLEMENT
  if (type === 'GREEDY_SETTLEMENT') {
    payload.todayRankList = cached.todayRankList;
    payload.todayJackpotPool = cached.todayJackpotPool;
    payload.yesterdayJackpotPool = cached.yesterdayJackpotPool;
    payload.nextResetAtMs = cached.nextResetAtMs;
    payload.myTodayRank = computeMyGreedyRank(greedyTodayLeaderboard, userId);
    payload.myYesterdayRank = computeMyGreedyRank(greedyYesterdayLeaderboard, userId);
  }
  return payload;
}

function broadcastToGreedySubscribers(payloadObj, excludeWs = null) {
  const raw = JSON.stringify(payloadObj);
  for (const clientWs of greedySubscribers) {
    if (excludeWs && clientWs === excludeWs) continue;
    if (clientWs && clientWs.readyState === WebSocket.OPEN) {
      try {
        clientWs.send(raw);
      } catch (_) {}
    } else {
      greedySubscribers.delete(clientWs);
    }
  }
}

function flushGreedyCrowdBetBatch() {
  if (greedyCrowdFlushTimer) {
    clearTimeout(greedyCrowdFlushTimer);
    greedyCrowdFlushTimer = null;
  }
  const batch = greedyCrowdBatch;
  greedyCrowdBatch = null;
  if (!batch || greedySubscribers.size === 0 || batch.events.length === 0) return;
  broadcastToGreedySubscribers(
    {
      type: 'GREEDY_BET_BATCH',
      serverNowMs: Date.now(),
      roundNumber: batch.roundNumber,
      events: batch.events,
      slotTotals: batch.slotTotals,
    },
    batch.singleSourceWs || null
  );
}

function queueGreedyCrowdBetEvent(roundNumber, userId, slotIds, chipIndex, slotTotals, sourceWs) {
  if (greedySubscribers.size === 0) return;
  if (greedyCrowdBatch && greedyCrowdBatch.roundNumber !== roundNumber) {
    flushGreedyCrowdBetBatch();
  }
  if (!greedyCrowdBatch) {
    greedyCrowdBatch = {
      roundNumber,
      events: [],
      slotTotals,
      singleSourceWs: sourceWs || null,
    };
  } else {
    if (greedyCrowdBatch.singleSourceWs !== sourceWs) {
      greedyCrowdBatch.singleSourceWs = null;
    }
    greedyCrowdBatch.slotTotals = slotTotals;
  }
  if (greedyCrowdBatch.events.length < 14) {
    greedyCrowdBatch.events.push({
      userId,
      slotIds,
      chipIndex,
    });
  }
  if (!greedyCrowdFlushTimer) {
    greedyCrowdFlushTimer = setTimeout(flushGreedyCrowdBetBatch, 120);
  }
}

function addUserSocket(userId, ws) {
  if (!userId || !ws) return;
  let set = userSockets.get(userId);
  if (!set) {
    set = new Set();
    userSockets.set(userId, set);
  }
  set.add(ws);
}

function removeUserSocket(userId, ws) {
  if (!userId || !ws) return;
  const set = userSockets.get(userId);
  if (!set) return;
  set.delete(ws);
  if (set.size === 0) {
    userSockets.delete(userId);
  }
}

function sendToUser(userId, payloadObj) {
  if (!userId) return;
  const set = userSockets.get(userId);
  if (!set) return;
  const raw = JSON.stringify(payloadObj);
  for (const clientWs of set) {
    if (clientWs && clientWs.readyState === WebSocket.OPEN) {
      try {
        clientWs.send(raw);
      } catch (_) {}
    } else {
      set.delete(clientWs);
    }
  }
}

function getOrCreateSet(map, key) {
  let s = map.get(key);
  if (!s) {
    s = new Set();
    map.set(key, s);
  }
  return s;
}

function getThreadKey(a, b) {
  return [String(a), String(b)].sort().join('_');
}

function findUserActiveRoomId(userId) {
  if (!userId) return '';
  const uid = String(userId);
  for (const room of rooms.values()) {
    if (room.activeClients.has(uid)) return room.id;
  }
  return '';
}

function getRoomHostOwnerId(room) {
  if (!room) return '';
  return String(room.hostId || room.id || '').trim();
}

function getActiveRoomBanEntry(room, userId, nowMs = Date.now()) {
  if (!room || !userId || !Array.isArray(room.bannedUsers)) return null;
  const uid = String(userId).trim();
  const ownerId = getRoomHostOwnerId(room);
  if (!uid || (ownerId && uid === ownerId)) return null;
  return (
    room.bannedUsers.find((b) => {
      if (!b || String(b.userId || '').trim() !== uid) return false;
      return Boolean(b.isPermanent) || Number(b.banUntilTimestamp || 0) > nowMs;
    }) || null
  );
}

function isPairRoomPermanentlyBanned(uidA, uidB) {
  const a = String(uidA || '').trim();
  const b = String(uidB || '').trim();
  if (!a || !b || a === b) return false;
  for (const room of rooms.values()) {
    const ownerId = getRoomHostOwnerId(room);
    if (ownerId === a) {
      const ban = getActiveRoomBanEntry(room, b);
      if (ban && ban.isPermanent) return true;
    } else if (ownerId === b) {
      const ban = getActiveRoomBanEntry(room, a);
      if (ban && ban.isPermanent) return true;
    }
  }
  return false;
}

function isPairInteractionBlocked(uidA, uidB) {
  const a = String(uidA || '').trim();
  const b = String(uidB || '').trim();
  if (!a || !b || a === b) return false;
  if (blockedUsers.get(a)?.has(b) || blockedUsers.get(b)?.has(a)) return true;
  return isPairRoomPermanentlyBanned(a, b);
}

function getInteractionBlockedIdsForUser(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return [];
  const result = new Set();
  const myBlocked = blockedUsers.get(uid);
  if (myBlocked) {
    for (const tid of myBlocked.keys()) {
      if (tid && tid !== uid) result.add(String(tid));
    }
  }
  for (const [otherUid, otherMap] of blockedUsers.entries()) {
    if (otherUid !== uid && otherMap?.has(uid)) {
      result.add(String(otherUid));
    }
  }
  for (const room of rooms.values()) {
    const ownerId = getRoomHostOwnerId(room);
    if (ownerId === uid) {
      if (Array.isArray(room.bannedUsers)) {
        for (const b of room.bannedUsers) {
          const buid = String(b?.userId || '').trim();
          if (buid && buid !== uid && Boolean(b?.isPermanent)) {
            result.add(buid);
          }
        }
      }
    } else if (ownerId) {
      const ban = getActiveRoomBanEntry(room, uid);
      if (ban && ban.isPermanent) {
        result.add(ownerId);
      }
    }
  }
  return Array.from(result);
}

function getUserBannedRoomsList(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return [];
  const nowMs = Date.now();
  const list = [];
  const seenRoomIds = new Set();
  for (const room of rooms.values()) {
    const ownerId = getRoomHostOwnerId(room);
    if (ownerId && ownerId === uid) continue;
    const ban = getActiveRoomBanEntry(room, uid, nowMs);
    if (ban) {
      seenRoomIds.add(room.id);
      list.push({
        roomId: room.id,
        isPermanent: Boolean(ban.isPermanent),
        banUntilTimestamp: Number(ban.banUntilTimestamp || 0),
      });
    } else if (ownerId && isPairInteractionBlocked(ownerId, uid)) {
      seenRoomIds.add(room.id);
      list.push({
        roomId: room.id,
        isPermanent: true,
        banUntilTimestamp: Number.MAX_SAFE_INTEGER,
      });
    }
  }
  return list;
}

function severMutualFollowBetween(uidA, uidB) {
  const a = String(uidA || '').trim();
  const b = String(uidB || '').trim();
  if (!a || !b || a === b) return false;
  const aFollowedB = Boolean(userFollowing.get(a)?.delete(b));
  const bFollowersHadA = Boolean(userFollowers.get(b)?.delete(a));
  const bFollowedA = Boolean(userFollowing.get(b)?.delete(a));
  const aFollowersHadB = Boolean(userFollowers.get(a)?.delete(b));

  const alertsA = userFollowAlerts.get(a);
  if (Array.isArray(alertsA)) {
    userFollowAlerts.set(a, alertsA.filter((al) => String(al.fromUserId) !== b));
  }
  const alertsB = userFollowAlerts.get(b);
  if (Array.isArray(alertsB)) {
    userFollowAlerts.set(b, alertsB.filter((al) => String(al.fromUserId) !== a));
  }

  sendToUser(a, {
    type: 'FOLLOW_STATE_UPDATED',
    peerUserId: b,
    isFollowedByMe: false,
    isFollowingMe: false,
    isMutualFollow: false,
    severedByBlock: true,
  });
  sendToUser(b, {
    type: 'FOLLOW_STATE_UPDATED',
    peerUserId: a,
    isFollowedByMe: false,
    isFollowingMe: false,
    isMutualFollow: false,
    severedByBlock: true,
  });

  if (aFollowedB || bFollowersHadA || bFollowedA || aFollowersHadB) {
    firestoreStore.markUserDirty(a);
    firestoreStore.markUserDirty(b);
    return true;
  }
  return false;
}

function buildHiddenUserSummary(targetUserId, viewerId = '') {
  const uid = String(targetUserId || '');
  const viewerBlockedMap = viewerId ? blockedUsers.get(String(viewerId)) : null;
  return {
    userId: uid,
    user8DigitId: uid,
    nickname: 'Unavailable User',
    avatarUri: '',
    gender: 'Boy',
    bio: 'Profile and actions are hidden.',
    birthday: '2004-01-01',
    country: 'India',
    level: 0,
    totalCharmPoints: 0,
    followersCount: 0,
    followingCount: 0,
    visitorsCount: 0,
    isFollowedByMe: false,
    isBlockedByMe: viewerBlockedMap ? viewerBlockedMap.has(uid) : false,
    isProfileHidden: true,
    isBlockedInteraction: true,
    inRoomId: '',
    equippedFrameId: '',
    equippedFrameUrl: '',
    equippedFrameScalePercent: 128,
    equippedVehicleId: '',
    equippedVehicleName: '',
    ownedFrameIds: [],
    ownedVehicleIds: [],
    equippedBubbleId: '',
    equippedMicWaveId: '',
    equippedMicWaveColorHex: null,
    equippedSpecialId: '',
    bgUrl: '',
    unlockedMedalIds: [],
    equippedMedalIds: [],
    medalProgress: {},
    receivedGifts: [],
    photos: [],
  };
}

function buildUserSummary(u, viewerId = '') {
  if (!u || !u.userId) return null;
  const uid = String(u.userId);
  const followersSet = userFollowers.get(uid);
  const followingSet = userFollowing.get(uid);
  const visitorsArr = userVisitors.get(uid);
  const viewerFollowingSet = viewerId ? userFollowing.get(String(viewerId)) : null;
  const viewerBlockedMap = viewerId ? blockedUsers.get(String(viewerId)) : null;
  const interactionBlocked = Boolean(viewerId && String(viewerId) !== uid && isPairInteractionBlocked(viewerId, uid));

  const inv = pruneAndSyncUserStore(uid);
  const activeOwnedEntries = Array.from(inv.items.values())
    .sort((a, b) => Number(b.purchasedAtMs || 0) - Number(a.purchasedAtMs || 0));
  const ownedFrameIds = Array.from(
    new Set(
      activeOwnedEntries
        .filter((entry) => (entry.category || STORE_CATALOG[entry.itemId]?.category) === 'FRAME')
        .map((entry) => entry.itemId)
    )
  );
  const ownedVehicleIds = Array.from(
    new Set(
      activeOwnedEntries
        .filter((entry) => (entry.category || STORE_CATALOG[entry.itemId]?.category) === 'VEHICLE')
        .map((entry) => entry.itemId)
    )
  );

  return {
    userId: uid,
    user8DigitId: u.user8DigitId || uid,
    nickname: u.nickname || 'Just Fun User',
    avatarUri: toLightweightMediaUrl(u.avatarUri || '', 'avatar', uid),
    gender: u.gender || 'Boy',
    bio: u.bio || "He/she hasn't set a bio yet.",
    birthday: u.birthday || '2004-01-01',
    country: u.country || 'India',
    level: Number(u.level || 0),
    totalCharmPoints: Number(u.totalCharmPoints || 0),
    followersCount: followersSet ? followersSet.size : 0,
    followingCount: followingSet ? followingSet.size : 0,
    visitorsCount: Math.max((userEverVisitedBy.get(uid)?.size || 0), visitorsArr ? visitorsArr.length : 0),
    isFollowedByMe: interactionBlocked ? false : (viewerFollowingSet ? viewerFollowingSet.has(uid) : false),
    isBlockedByMe: viewerBlockedMap ? viewerBlockedMap.has(uid) : false,
    isProfileHidden: false,
    isBlockedInteraction: interactionBlocked,
    inRoomId: interactionBlocked ? '' : findUserActiveRoomId(uid),
    equippedFrameId: u.equippedFrameId || '',
    equippedFrameUrl: u.equippedFrameUrl || '',
    equippedFrameScalePercent: Number(u.equippedFrameScalePercent || 128),
    equippedVehicleId: u.equippedVehicleId || '',
    equippedVehicleName: u.equippedVehicleName || '',
    ownedFrameIds,
    ownedVehicleIds,
    equippedBubbleId: u.equippedBubbleId || '',
    equippedMicWaveId: u.equippedMicWaveId || '',
    equippedMicWaveColorHex: (u.equippedMicWaveColorHex !== undefined && u.equippedMicWaveColorHex !== null)
      ? Number(u.equippedMicWaveColorHex)
      : null,
    equippedSpecialId: u.equippedSpecialId || '',
    bgUrl: toLightweightMediaUrl(u.bgUrl || '', 'bg', uid),
    unlockedMedalIds: (Array.isArray(u.unlockedMedalIds) ? u.unlockedMedalIds : []).filter((mid) => {
      const m = DYNAMIC_MEDALS_CATALOG.get(String(mid || '').trim());
      return Boolean(m && m.active !== false);
    }),
    equippedMedalIds: (Array.isArray(u.equippedMedalIds) ? u.equippedMedalIds : [])
      .filter((mid) => {
        const m = DYNAMIC_MEDALS_CATALOG.get(String(mid || '').trim());
        return Boolean(m && m.active !== false);
      })
      .slice(0, 10),
    medalProgress: u.medalProgress && typeof u.medalProgress === 'object' ? u.medalProgress : {},
    receivedGifts: Array.isArray(u.receivedGifts) ? u.receivedGifts : [],
    photos: Array.isArray(u.photos) ? u.photos.slice(0, 4) : [],
  };
}

function buildSocialSnapshotForUser(userId) {
  const uid = String(userId || '');
  const u = users.get(uid) || { userId: uid, user8DigitId: uid };
  const followerIds = Array.from(userFollowers.get(uid) || []);
  const followingIds = Array.from(userFollowing.get(uid) || []);

  const followers = followerIds
    .map((fid) => buildUserSummary(users.get(fid) || { userId: fid, user8DigitId: fid }, uid))
    .filter(Boolean);

  const following = followingIds
    .map((tid) => buildUserSummary(users.get(tid) || { userId: tid, user8DigitId: tid }, uid))
    .filter(Boolean);

  const visitors = (userVisitors.get(uid) || []).slice(0, 50).map((v) => {
    const profile = users.get(v.userId) || {};
    const myFollowSet = userFollowing.get(uid);
    return {
      userId: v.userId,
      user8DigitId: v.userId,
      nickname: profile.nickname || v.nickname || 'User',
      avatarUri: profile.avatarUri || v.avatarUri || '',
      gender: profile.gender || v.gender || 'Boy',
      bio: profile.bio || '',
      level: Number(profile.level || v.level || 0),
      totalCharmPoints: Number(profile.totalCharmPoints || 0),
      followersCount: (userFollowers.get(v.userId) || new Set()).size,
      followingCount: (userFollowing.get(v.userId) || new Set()).size,
      visitorsCount: Math.max((userEverVisitedBy.get(v.userId)?.size || 0), (userVisitors.get(v.userId) || []).length),
      isFollowedByMe: myFollowSet ? myFollowSet.has(v.userId) : false,
      visitedAt: v.visitedAt,
      visitCount: Number(v.visitCount || 1),
    };
  });

  // Collect DM threads involving this user
  const myThreads = [];
  let totalUnreadDm = 0;
  for (const [threadKey, messages] of dmThreads.entries()) {
    const parts = threadKey.split('_');
    if (parts.length !== 2) continue;
    if (parts[0] !== uid && parts[1] !== uid) continue;
    const peerId = parts[0] === uid ? parts[1] : parts[0];
    const visibleMessages = messages.filter(
      (m) => !(Array.isArray(m.deletedBy) && m.deletedBy.includes(uid))
    );
    if (visibleMessages.length === 0 && messages.length > 0) continue;
    const peerProfile =
      peerId === '10000'
        ? { userId: '10000', nickname: 'Customer service', avatarUri: '' }
        : users.get(peerId) || {};
    const unreadKey = `${uid}:${peerId}`;
    const unreadCount = dmUnreadCounts.get(unreadKey) || 0;
    totalUnreadDm += unreadCount;
    const lastMsg = visibleMessages[visibleMessages.length - 1];
    let previewText = '';
    if (lastMsg) {
      if (lastMsg.isRecalled) {
        previewText = 'Message recalled';
      } else if (lastMsg.msgType === 'VOICE') {
        previewText = `[Voice ${lastMsg.voiceDurationSec || 1}s]`;
      } else if (lastMsg.msgType === 'IMAGE') {
        previewText = '[Photo]';
      } else if (lastMsg.msgType === 'GIFT') {
        previewText = `[Gift: ${lastMsg.giftName || 'Gift'}]`;
      } else {
        previewText = lastMsg.text || '';
      }
    }
    const iFollowPeer = peerId === '10000' ? true : Boolean(userFollowing.get(uid)?.has(peerId));
    const peerFollowsMe = peerId === '10000' ? true : Boolean(userFollowing.get(peerId)?.has(uid));
    const isMutualFollow = iFollowPeer && peerFollowsMe;
    const mySentCount = messages.filter((m) => m.fromUserId === uid && !m.isRecalled).length;
    const isPeerOnline =
      peerId === '10000' || Boolean(userSockets.has(peerId) && userSockets.get(peerId).size > 0);
    myThreads.push({
      peerUserId: peerId,
      peerName: peerProfile.nickname || lastMsg?.fromName || lastMsg?.toName || `User ${peerId}`,
      peerAvatarUri: peerProfile.avatarUri || '',
      unreadCount,
      lastMessageText: previewText,
      lastMessageAtMs: lastMsg ? lastMsg.createdAtMs : 0,
      isPeerOnline,
      isFollowedByMe: iFollowPeer,
      isFollowingMe: peerFollowsMe,
      isMutualFollow,
      mySentCount,
      messages: visibleMessages.slice(-80),
    });
  }
  myThreads.sort((a, b) => (b.lastMessageAtMs || 0) - (a.lastMessageAtMs || 0));

  const myBlockedMap = blockedUsers.get(uid);
  const blockedList = myBlockedMap ? Array.from(myBlockedMap.values()) : [];
  const alertsList = (userFollowAlerts.get(uid) || []).slice(0, 30);
  const sysNotices = getOrInitSystemNotices(uid).slice(0, 30);

  const bannedFromRooms = getUserBannedRoomsList(uid);
  const interactionBlockedUserIds = getInteractionBlockedIdsForUser(uid);

  return {
    type: 'SOCIAL_STATE_SYNC',
    userId: uid,
    followersCount: followers.length,
    followingCount: following.length,
    visitorsCount: Math.max((userEverVisitedBy.get(uid)?.size || 0), visitors.length),
    totalCharmPoints: Number(u.totalCharmPoints || 0),
    followerIds,
    followingIds,
    followers,
    following,
    visitors,
    dmThreads: myThreads,
    totalUnreadDm,
    blockedUsers: blockedList,
    bannedFromRooms,
    interactionBlockedUserIds,
    dmPrivacy: userDmPrivacy.get(uid) || 'ALL',
    followAlerts: alertsList,
    systemNotifications: sysNotices,
  };
}

function pushSocialSyncToUser(userId) {
  if (!userId || !userSockets.has(userId)) return;
  sendToUser(userId, buildSocialSnapshotForUser(userId));
}

function recordProfileVisit(viewerId, targetId) {
  if (!viewerId || !targetId || String(viewerId) === String(targetId)) return;
  const tid = String(targetId);
  const vid = String(viewerId);
  const viewerProfile = users.get(vid) || {};
  let list = userVisitors.get(tid);
  if (!list) {
    list = [];
    userVisitors.set(tid, list);
  }
  const everSet = getOrCreateSet(userEverVisitedBy, tid);
  const existingEntry = list.find((v) => v.userId === vid);
  const isNewUniqueVisitor = !everSet.has(vid) && !existingEntry;
  everSet.add(vid);

  const nowMs = Date.now();
  const filtered = list.filter((v) => v.userId !== vid);
  filtered.unshift({
    userId: vid,
    nickname: viewerProfile.nickname || `User ${vid}`,
    avatarUri: toLightweightMediaUrl(viewerProfile.avatarUri || '', 'avatar', vid),
    gender: viewerProfile.gender || 'Boy',
    level: Number(viewerProfile.level || 0),
    visitedAt: nowMs,
    visitCount: 1,
  });
  const nextList = filtered.slice(0, 60);
  userVisitors.set(tid, nextList);

  let targetProfile = users.get(tid);
  if (!targetProfile) {
    targetProfile = {
      userId: tid,
      user8DigitId: tid,
      nickname: rooms.get(tid)?.hostName || `User ${tid}`,
      avatarUri: rooms.get(tid)?.hostAvatarUri || '',
      totalVisitCount: 0,
    };
    users.set(tid, targetProfile);
  }
  const uniqueVisitCount = Math.max(everSet.size, nextList.length);
  targetProfile.totalVisitCount = uniqueVisitCount;

  // Only emit PROFILE_VISITED badge event when a NEW unique person visits (same user revisiting won't bump count or red badge)
  if (isNewUniqueVisitor) {
    sendToUser(tid, {
      type: 'PROFILE_VISITED',
      visitorUserId: vid,
      visitorName: viewerProfile.nickname || `User ${vid}`,
      visitorAvatarUri: toLightweightMediaUrl(viewerProfile.avatarUri || '', 'avatar', vid),
      visitedAt: nowMs,
      visitorsCount: uniqueVisitCount,
      isNewUniqueVisitor: true,
    });
  }
}

function searchRoomsAndUsers(rawQuery, viewerId = '') {
  const q = String(rawQuery || '').trim().toLowerCase();
  const matchedRoomsMap = new Map();
  const matchedUsers = [];

  for (const room of rooms.values()) {
    const idMatch = room.id.toLowerCase().includes(q);
    const titleMatch = (room.title || '').toLowerCase().includes(q);
    const hostMatch = (room.hostName || '').toLowerCase().includes(q);
    if (!q || idMatch || titleMatch || hostMatch) {
      const hostUid = room.hostId || room.id;
      const hostUser = users.get(hostUid) || users.get(room.id);
      const validRoomDp = room.hostAvatarUri && !String(room.hostAvatarUri).startsWith('res://')
        ? room.hostAvatarUri
        : '';
      const validHostDp = hostUser?.avatarUri && !String(hostUser.avatarUri).startsWith('res://')
        ? hostUser.avatarUri
        : '';
      const resolvedRoomDp = validRoomDp
        ? toLightweightMediaUrl(validRoomDp, 'room', room.id)
        : toLightweightMediaUrl(validHostDp, 'avatar', hostUid);
      matchedRoomsMap.set(room.id, {
        id: room.id,
        title: room.title || hostUser?.nickname || 'Voice Room',
        announcement: room.announcement || 'Welcome!',
        categoryTag: room.categoryTag || 'Popular',
        countryName: room.countryName || 'India',
        onlineCount: room.activeClients.size,
        hostId: hostUid,
        hostName: room.hostName || hostUser?.nickname || 'Host',
        hostAvatarUri: resolvedRoomDp,
        isLive: room.activeClients.size > 0,
        isLockedRoom: Boolean(room.roomPassword),
      });
    }
  }

  for (const u of users.values()) {
    const uid = String(u.userId || '');
    const id8 = String(u.user8DigitId || uid);
    const name = String(u.nickname || '');
    if (!q || uid.toLowerCase().includes(q) || id8.toLowerCase().includes(q) || name.toLowerCase().includes(q)) {
      const isHiddenUser = Boolean(viewerId && uid && uid !== String(viewerId) && isPairInteractionBlocked(viewerId, uid));
      if (!isHiddenUser) {
        const summary = buildUserSummary(u, viewerId);
        if (summary) matchedUsers.push(summary);
      }

      // Ensure every matching user also has a searchable Room entry in the Room tab (like Masti Search!)
      if (!matchedRoomsMap.has(uid)) {
        const existingRoom = rooms.get(uid);
        const validRoomDp = existingRoom?.hostAvatarUri && !String(existingRoom.hostAvatarUri).startsWith('res://')
          ? existingRoom.hostAvatarUri
          : '';
        const validUserDp = u.avatarUri && !String(u.avatarUri).startsWith('res://')
          ? u.avatarUri
          : '';
        const resolvedRoomDp = validRoomDp
          ? toLightweightMediaUrl(validRoomDp, 'room', uid)
          : toLightweightMediaUrl(validUserDp, 'avatar', uid);
        matchedRoomsMap.set(uid, {
          id: uid,
          title: existingRoom?.title || u.nickname || 'Voice Room',
          announcement: existingRoom?.announcement || u.bio || 'Welcome to my room!',
          categoryTag: existingRoom?.categoryTag || 'Popular',
          countryName: u.country || 'India',
          onlineCount: existingRoom ? existingRoom.activeClients.size : 0,
          hostId: uid,
          hostName: u.nickname || 'Host',
          hostAvatarUri: resolvedRoomDp,
          isLive: existingRoom ? existingRoom.activeClients.size > 0 : false,
          isLockedRoom: Boolean(existingRoom?.roomPassword),
        });
      }
    }
  }

  const matchedRooms = Array.from(matchedRoomsMap.values())
    .sort((a, b) => (b.onlineCount - a.onlineCount))
    .slice(0, 40);

  return {
    rooms: matchedRooms,
    users: matchedUsers.slice(0, 40),
  };
}

function createDefaultSeats() {
  return Array.from({ length: 8 }, (_, index) => ({
    seatIndex: index,
    isLocked: index === 0 || index === 3 || index === 4 || index === 5 || index === 7,
    isMuted: false,
    isForceMuted: false,
    isSpeaking: false,
    occupiedUserId: null,
    occupiedNickname: null,
    occupiedAvatarUri: null,
    occupiedLevel: 23,
    occupiedGender: 'male',
    occupiedIsAdmin: false,
  }));
}

// ============================================================================
// AUTHORITATIVE REAL-TIME USER LEVEL & EXP ENGINE (`Lv.0`..`Lv.50`)
// EXP Sources (ONLY):
//   1. Gift Send (`SEND_GIFT_TX`): 5 Coins spent = 1 EXP (min 1)
//   2. Rocket Launch (`ROCKET_LAUNCHED`): Top 1-3 (min 50,000 coins sent) win 1x Coin Reward as EXP
//   3. Room Stay (`ROOM_STAY_CLAIM`): 10 mins = 1,000 EXP
//      - Own Room Max: 10,000 EXP/day
//      - Other Room Max: 20,000 EXP/day
// ============================================================================
const LEVEL_CUMULATIVE_EXP = {
  0: 0,
  1: 15000,
  2: 45000,
  3: 90000,
  4: 150000,
  5: 240000,
  6: 360000,
  7: 510000,
  8: 690000,
  9: 900000,
  10: 1200000,
  11: 1560000,
  12: 1980000,
  13: 2460000,
  14: 3000000,
  15: 3600000,
  16: 4260000,
  17: 4980000,
  18: 5760000,
  19: 6600000,
  20: 7500000,
  21: 8460000,
  22: 9480000,
  23: 10560000,
  24: 11700000,
  25: 12900000,
  26: 13800000,
  27: 14706846,
  28: 16091100,
  29: 19500000,
  30: 24000000,
  31: 36000000,
  32: 51000000,
  33: 72000000,
  34: 96000000,
  35: 126000000,
  36: 165000000,
  37: 210000000,
  38: 264000000,
  39: 330000000,
  40: 405000000,
  41: 486000000,
  42: 576000000,
  43: 672000000,
  44: 774000000,
  45: 870000000,
  46: 951200712,
  47: 990770400,
  48: 1050000000,
  49: 1125000000,
  50: 1200000000,
};

const LEVEL_COIN_MILESTONES = [
  { level: 4, coins: 9000 },
  { level: 6, coins: 12000 },
  { level: 8, coins: 30000 },
  { level: 10, coins: 60000 },
  { level: 12, coins: 90000 },
  { level: 15, coins: 180000 },
  { level: 18, coins: 240000 },
  { level: 20, coins: 300000 },
  { level: 22, coins: 480000 },
  { level: 25, coins: 780000 },
  { level: 27, coins: 900000 },
  { level: 30, coins: 3000000 },
  { level: 33, coins: 6000000 },
  { level: 36, coins: 9000000 },
  { level: 40, coins: 10000000 },
  { level: 43, coins: 11000000 },
  { level: 46, coins: 12000000 },
  { level: 50, coins: 13000000 },
];

const ROOM_STAY_INTERVAL_MS = 10 * 60 * 1000;
const ROOM_STAY_MIN_ELAPSED_MS = 580 * 1000; // 20s clock tolerance on 10m
const ROOM_STAY_EXP_PER_STEP = 1000;
const ROOM_STAY_MAX_OWN_DAILY = 10000;
const ROOM_STAY_MAX_OTHER_DAILY = 20000;

// Map<userId, { exp, level, creditedCoinLevels: Set<number>, dayKey: number, dailyOwnRoomStayExp: number, dailyOtherRoomStayExp: number }>
const userLevels = new Map();
// Map<userId, { roomId, joinedAtMs, lastClaimAtMs }>
const userRoomStayTracking = new Map();

function getCurrentDayKey() {
  return Math.floor(Date.now() / 86400000);
}

function computeLevelFromExp(exp) {
  const safeExp = Math.max(0, Math.floor(Number(exp || 0)));
  let lv = 0;
  for (let i = 1; i <= 50; i++) {
    if (safeExp >= LEVEL_CUMULATIVE_EXP[i]) {
      lv = i;
    } else {
      break;
    }
  }
  const nextLv = Math.min(50, lv + 1);
  const nextExp = lv >= 50
    ? Math.max(LEVEL_CUMULATIVE_EXP[50], safeExp)
    : LEVEL_CUMULATIVE_EXP[nextLv];
  return { level: lv, exp: safeExp, nextLevelExp: nextExp };
}

function getOrCreateUserLevelState(uid) {
  const today = getCurrentDayKey();
  let st = userLevels.get(uid);
  if (!st) {
    st = {
      exp: 0,
      level: 0,
      creditedCoinLevels: new Set(),
      dayKey: today,
      dailyOwnRoomStayExp: 0,
      dailyOtherRoomStayExp: 0,
    };
    userLevels.set(uid, st);
  }
  if (st.dayKey !== today) {
    st.dayKey = today;
    st.dailyOwnRoomStayExp = 0;
    st.dailyOtherRoomStayExp = 0;
  }
  return st;
}

function buildLevelStatePayload(uid, extra = {}) {
  const st = getOrCreateUserLevelState(uid);
  const computed = computeLevelFromExp(st.exp);
  return {
    type: 'LEVEL_STATE_SYNC',
    userId: uid,
    currentLevel: computed.level,
    currentExp: computed.exp,
    nextLevelExp: computed.nextLevelExp,
    creditedCoinLevels: Array.from(st.creditedCoinLevels).sort((a, b) => a - b),
    dayKey: st.dayKey,
    dailyOwnRoomStayExpEarned: st.dailyOwnRoomStayExp,
    dailyOtherRoomStayExpEarned: st.dailyOtherRoomStayExp,
    ...extra,
  };
}

function broadcastUserLevelToRooms(uid, newLevel) {
  for (const room of rooms.values()) {
    let changed = false;
    if (room.activeClients.has(uid)) {
      changed = true;
    }
    if (Array.isArray(room.seats)) {
      room.seats = room.seats.map((seat) => {
        if (seat && seat.occupiedUserId === uid && Number(seat.occupiedLevel || 0) !== newLevel) {
          changed = true;
          return { ...seat, occupiedLevel: newLevel };
        }
        return seat;
      });
    }
    if (changed) {
      broadcastToRoom(room, buildRoomSnapshot(room));
    }
  }
}

function grantUserExp(uid, expGain, reason = 'EXP') {
  if (!uid || !Number.isFinite(expGain) || expGain <= 0) return null;
  const st = getOrCreateUserLevelState(uid);
  const prevLevel = st.level;
  st.exp = Math.max(0, Math.floor(st.exp + expGain));
  const computed = computeLevelFromExp(st.exp);
  st.level = computed.level;

  let milestoneCoinsAdded = 0;
  const unlockedMilestones = [];
  for (const m of LEVEL_COIN_MILESTONES) {
    if (st.level >= m.level && !st.creditedCoinLevels.has(m.level)) {
      st.creditedCoinLevels.add(m.level);
      milestoneCoinsAdded += m.coins;
      unlockedMilestones.push(m.level);
    }
  }

  if (milestoneCoinsAdded > 0) {
    const curBal = getOrInitGreedyBalance(uid);
    const newBal = Math.min(GREEDY_MAX_BALANCE, curBal + milestoneCoinsAdded);
    greedyUserBalances.set(uid, newBal);
    recordWalletTx(
      uid,
      'COIN_USAGE',
      `Level Up Reward (Lv.${unlockedMilestones[unlockedMilestones.length - 1] ?? st.level})`,
      `+${milestoneCoinsAdded.toLocaleString('en-US')} Coins`,
      true
    );
    pushWalletSyncToUser(uid);
  }

  const prof = users.get(uid);
  if (prof) {
    prof.level = st.level;
    users.set(uid, prof);
  }

  if (st.level !== prevLevel) {
    broadcastUserLevelToRooms(uid, st.level);
    if (typeof catalogManager !== 'undefined' && catalogManager) {
      catalogManager.onLevelUpdated(uid, st.level);
    }
  }

  sendToUser(
    uid,
    buildLevelStatePayload(uid, {
      lastExpGain: Math.floor(expGain),
      lastExpReason: reason,
      leveledUpFrom: st.level > prevLevel ? prevLevel : -1,
      milestoneCoinsAdded,
      unlockedMilestones,
    })
  );
  firestoreStore.markUserDirty(uid);

  return {
    newLevel: st.level,
    newExp: st.exp,
    leveledUp: st.level > prevLevel,
    milestoneCoinsAdded,
  };
}

// ============================================================================
// REAL-TIME ANTI-CHEAT & NON-CLONE INVITE REWARDS ENGINE
// ============================================================================
let INVITE_FRIEND_WELCOME_COINS = 250000;
let INVITE_DAY1_COINS = 150000;
let INVITE_DAY3_COINS = 100000;
const INVITE_DAY3_DELAY_MS = 48 * 60 * 60 * 1000;
const INVITE_RECHARGE_THRESHOLD = 500000;
const INVITE_RECHARGE_BONUS_COINS = 250000;
const INVITE_GIFT_REBATE_RATE = 0.05;
const INVITE_COMMISSION_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

const userInviteLedgers = new Map();     // Map<userId, InviteLedger>
const deviceInviteClaims = new Map();    // Map<fingerprintKey, { firstUserId, boundInviterId, boundAtMs }>
const userKnownDevices = new Map();      // Map<userId, Set<fingerprintKey>>
const userHardwareSignatures = new Map();// Map<userId, Set<hardwareSignature>>
const userLastIps = new Map();           // Map<userId, Set<ip>>
const deviceUserAccounts = new Map();    // Map<fingerprintKey, Set<userId>>
const inviteBindRateLimits = new Map();  // Map<userId, Array<timestampMs>>
const inviteTickerHistory = [];          // Array<{ id, userName, coins, reason, createdAtMs }>
const INVITE_SECURITY_FILE = path.join(__dirname, '.invite_security_ledger.json');

function saveInviteSecurityLedgerToDisk(affectedUserIds = [], affectedDeviceKeys = []) {
  try {
    affectedUserIds.forEach((u) => firestoreStore.markUserDirty(u));
    affectedDeviceKeys.forEach((k) => firestoreStore.markDeviceDirty(k));
    if (affectedUserIds.length === 0 && affectedDeviceKeys.length === 0) {
      firestoreStore.markGlobalDirty();
    }
  } catch (err) {
    console.warn('Failed to mark invite security ledger dirty:', err.message);
  }
}

function loadInviteSecurityLedgerFromDisk() {
  try {
    if (!fs.existsSync(INVITE_SECURITY_FILE)) return;
    const raw = fs.readFileSync(INVITE_SECURITY_FILE, 'utf8');
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed.claims && typeof parsed.claims === 'object') {
      Object.entries(parsed.claims).forEach(([k, v]) => deviceInviteClaims.set(k, v));
    }
    if (parsed.knownDevices && typeof parsed.knownDevices === 'object') {
      Object.entries(parsed.knownDevices).forEach(([uid, arr]) => {
        if (Array.isArray(arr)) userKnownDevices.set(uid, new Set(arr));
      });
    }
    if (parsed.hwSigs && typeof parsed.hwSigs === 'object') {
      Object.entries(parsed.hwSigs).forEach(([uid, arr]) => {
        if (Array.isArray(arr)) userHardwareSignatures.set(uid, new Set(arr));
      });
    }
    if (parsed.userIps && typeof parsed.userIps === 'object') {
      Object.entries(parsed.userIps).forEach(([uid, arr]) => {
        if (Array.isArray(arr)) userLastIps.set(uid, new Set(arr));
      });
    }
    if (parsed.ledgers && typeof parsed.ledgers === 'object') {
      Object.entries(parsed.ledgers).forEach(([uid, l]) => {
        if (!l || typeof l !== 'object') return;
        userInviteLedgers.set(uid, {
          ...l,
          invitedFriends: new Map(Array.isArray(l.invitedFriends) ? l.invitedFriends : []),
        });
      });
    }
  } catch (err) {
    console.warn('Failed to load invite security ledger:', err.message);
  }
}

loadInviteSecurityLedgerFromDisk();

// ============================================================================
// STRICT 3-ID PER PHONE HARDWARE LOCK (SERVER-AUTHORITATIVE + DISK PERSISTED)
// ============================================================================
let MAX_ACCOUNTS_PER_DEVICE = 3;
const DEVICE_LEDGER_FILE = path.join(__dirname, '.device_account_ledger.json');
// deviceAccountSlots: Map<deviceKey, Map<user8DigitId, AccountSlotRecord>>
const deviceAccountSlots = new Map();

function loadDeviceAccountLedgerFromDisk() {
  try {
    if (!fs.existsSync(DEVICE_LEDGER_FILE)) return;
    const raw = fs.readFileSync(DEVICE_LEDGER_FILE, 'utf8');
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    Object.entries(parsed).forEach(([devKey, slotList]) => {
      if (!Array.isArray(slotList)) return;
      const slotMap = new Map();
      slotList.forEach((slot) => {
        const id8 = String(slot.user8DigitId || slot.userId || '').trim();
        if (id8.length === 8) {
          slotMap.set(id8, {
            user8DigitId: id8,
            accountUid: String(slot.accountUid || id8),
            nickname: String(slot.nickname || ''),
            avatarUri: String(slot.avatarUri || ''),
            gender: String(slot.gender || 'Boy'),
            bio: String(slot.bio || 'Welcome to JustFun'),
            country: String(slot.country || 'India'),
            level: Number(slot.level || 0),
            profileCompleted: Boolean(slot.profileCompleted ?? true),
            createdAtMs: Number(slot.createdAtMs || Date.now()),
          });
        }
      });
      if (slotMap.size > 0) {
        deviceAccountSlots.set(devKey, slotMap);
      }
    });
  } catch (err) {
    console.warn('Failed to load device account ledger:', err.message);
  }
}

function saveDeviceAccountLedgerToDisk(affectedDeviceKeys = []) {
  try {
    if (Array.isArray(affectedDeviceKeys) && affectedDeviceKeys.length > 0) {
      affectedDeviceKeys.forEach((k) => firestoreStore.markDeviceDirty(k));
    } else {
      for (const dk of deviceAccountSlots.keys()) {
        firestoreStore.markDeviceDirty(dk);
      }
    }
  } catch (err) {
    console.warn('Failed to mark device account ledger dirty:', err.message);
  }
}

loadDeviceAccountLedgerFromDisk();

function getRegisteredAccountsForDeviceKeys(keys) {
  if (!Array.isArray(keys) || keys.length === 0) return [];
  const mergedBy8DigitId = new Map();
  keys.forEach((k) => {
    const slotMap = deviceAccountSlots.get(k);
    if (!slotMap) return;
    slotMap.forEach((slot, id8) => {
      const prev = mergedBy8DigitId.get(id8);
      if (!prev || (slot.nickname && !prev.nickname)) {
        mergedBy8DigitId.set(id8, { ...slot });
      }
    });
  });
  return Array.from(mergedBy8DigitId.values())
    .sort((a, b) => Number(a.createdAtMs || 0) - Number(b.createdAtMs || 0))
    .slice(0, MAX_ACCOUNTS_PER_DEVICE);
}

function upsertAccountSlotAcrossDeviceKeys(keys, slotRecord) {
  if (!Array.isArray(keys) || keys.length === 0 || !slotRecord || !slotRecord.user8DigitId) return;
  const id8 = String(slotRecord.user8DigitId);
  keys.forEach((k) => {
    let slotMap = deviceAccountSlots.get(k);
    if (!slotMap) {
      slotMap = new Map();
      deviceAccountSlots.set(k, slotMap);
    }
    const existing = slotMap.get(id8);
    if (existing || slotMap.size < MAX_ACCOUNTS_PER_DEVICE) {
      slotMap.set(id8, {
        ...(existing || {}),
        ...slotRecord,
        user8DigitId: id8,
        createdAtMs: Number(existing?.createdAtMs || slotRecord.createdAtMs || Date.now()),
      });
    }
  });
}

function evaluateServerDeviceAccountSlot(uid, accountUid, profileObj, integrity) {
  const cleanId8 = String(uid || '').trim();
  const cleanAccUid = String(accountUid || cleanId8).trim();
  if (!integrity || typeof integrity !== 'object') {
    return { allowed: true, accounts: [] };
  }
  const keys = getDeviceKeysFromIntegrity(integrity);
  const existingAccounts = getRegisteredAccountsForDeviceKeys(keys);

  if (integrity.isClonedEnvironment || Number(integrity.userProfileSlot || 0) !== 0 || integrity.uidMatchesPackage === false || integrity.isKernelPathClean === false || (integrity.packageName && integrity.packageName !== OFFICIAL_PACKAGE_NAME)) {
    return {
      allowed: false,
      reason: 'CLONE_DETECTED',
      allowedAccounts: existingAccounts,
      error: 'Clone / Dual-App / Parallel Space me nayi ID banana allowed nahi hai. Kripya main phone app use karein.',
    };
  }

  if (keys.length === 0) {
    return { allowed: true, accounts: existingAccounts };
  }

  const matched = existingAccounts.find(
    (acc) => acc.user8DigitId === cleanId8 || (cleanAccUid && acc.accountUid === cleanAccUid)
  );

  if (matched) {
    const updatedSlot = {
      ...matched,
      user8DigitId: matched.user8DigitId,
      accountUid: cleanAccUid || matched.accountUid,
      nickname: String(profileObj?.nickname || matched.nickname || ''),
      avatarUri: String(profileObj?.avatarUri || matched.avatarUri || ''),
      gender: String(profileObj?.gender || matched.gender || 'Boy'),
      bio: String(profileObj?.bio || matched.bio || 'Welcome to JustFun'),
      country: String(profileObj?.country || matched.country || 'India'),
      level: Math.max(Number(matched.level || 0), Number(profileObj?.level || 0)),
      profileCompleted: Boolean(
        matched.profileCompleted ||
          (profileObj?.nickname && profileObj.nickname !== 'जितेश ❤️')
      ),
    };
    upsertAccountSlotAcrossDeviceKeys(keys, updatedSlot);
    saveDeviceAccountLedgerToDisk(keys);
    return {
      allowed: true,
      accounts: getRegisteredAccountsForDeviceKeys(keys),
    };
  }

  if (existingAccounts.length >= MAX_ACCOUNTS_PER_DEVICE) {
    return {
      allowed: false,
      reason: 'LIMIT_REACHED',
      allowedAccounts: existingAccounts,
      error: `Ek phone me maximum ${MAX_ACCOUNTS_PER_DEVICE} IDs hi ban sakti hain (${existingAccounts.length}/${MAX_ACCOUNTS_PER_DEVICE} IDs ban chuki hain). Nayi 4th ID is phone par nahi ban sakti. Kripya apni pehle se bani 3 IDs me se kisi ek se login karein.`,
    };
  }

  if (cleanId8.length === 8) {
    const newSlot = {
      user8DigitId: cleanId8,
      accountUid: cleanAccUid || cleanId8,
      nickname: String(profileObj?.nickname || ''),
      avatarUri: String(profileObj?.avatarUri || ''),
      gender: String(profileObj?.gender || 'Boy'),
      bio: String(profileObj?.bio || 'Welcome to JustFun'),
      country: String(profileObj?.country || 'India'),
      level: Number(profileObj?.level || 0),
      profileCompleted: Boolean(profileObj?.nickname && profileObj.nickname !== 'जितेश ❤️'),
      createdAtMs: Date.now(),
    };
    upsertAccountSlotAcrossDeviceKeys(keys, newSlot);
    saveDeviceAccountLedgerToDisk(keys);
  }

  return {
    allowed: true,
    accounts: getRegisteredAccountsForDeviceKeys(keys),
  };
}

function getOrCreateInviteLedger(uid) {
  if (!uid) return null;
  let ledger = userInviteLedgers.get(uid);
  if (!ledger) {
    ledger = {
      boundInviterId: null,
      boundAtMs: 0,
      day3Credited: false,
      friendRechargedTotal: 0,
      rechargeBonusCredited: false,
      giftRebateTotal: 0,
      withdrawableCoins: 0,
      totalCoinsRewarded: 0,
      invitedFriends: new Map(), // Map<friendId, Record>
    };
    userInviteLedgers.set(uid, ledger);
  }
  return ledger;
}

function getDeviceKeysFromIntegrity(integrity) {
  if (!integrity || typeof integrity !== 'object') return [];
  const keys = [];
  const fp = String(integrity.deviceFingerprint || '').trim();
  const drm = String(integrity.mediaDrmHash || '').trim();
  if (fp) keys.push(`fp:${fp}`);
  if (drm) keys.push(`drm:${drm}`);
  return keys;
}

function recordUserDeviceIntegrity(uid, integrity, clientIp = '') {
  if (!uid || !integrity || typeof integrity !== 'object') return;
  const keys = getDeviceKeysFromIntegrity(integrity);

  if (keys.length > 0) {
    let uDevs = userKnownDevices.get(uid);
    if (!uDevs) {
      uDevs = new Set();
      userKnownDevices.set(uid, uDevs);
    }
    keys.forEach((k) => {
      uDevs.add(k);
      let dUsers = deviceUserAccounts.get(k);
      if (!dUsers) {
        dUsers = new Set();
        deviceUserAccounts.set(k, dUsers);
      }
      dUsers.add(uid);
    });
  }

  const hwSig = String(integrity.hardwareSignature || '').trim();
  if (hwSig) {
    let hwSet = userHardwareSignatures.get(uid);
    if (!hwSet) {
      hwSet = new Set();
      userHardwareSignatures.set(uid, hwSet);
    }
    hwSet.add(hwSig);
  }

  const cleanIp = String(clientIp || '').trim();
  if (cleanIp) {
    let ipSet = userLastIps.get(uid);
    if (!ipSet) {
      ipSet = new Set();
      userLastIps.set(uid, ipSet);
    }
    ipSet.add(cleanIp);
  }

  const existing = users.get(uid);
  if (existing) {
    existing.lastIntegrity = {
      isClonedEnvironment: Boolean(integrity.isClonedEnvironment),
      isEmulator: Boolean(integrity.isEmulator),
      reasons: Array.isArray(integrity.reasons) ? integrity.reasons.slice(0, 6) : [],
      updatedAtMs: Date.now(),
    };
    users.set(uid, existing);
  }
}

function isDeviceAlreadyClaimedForKeys(keys) {
  for (const k of keys) {
    if (deviceInviteClaims.has(k)) return true;
  }
  return false;
}

function shareSameDevice(uidA, uidB, currentKeys = [], integrity = null, clientIp = '') {
  const devsA = new Set([...(userKnownDevices.get(uidA) || []), ...currentKeys]);
  const devsB = userKnownDevices.get(uidB);
  if (devsB && devsA.size > 0) {
    for (const k of devsA) {
      if (devsB.has(k)) return true;
    }
  }
  // Catch Dual-App / Cloner where ANDROID_ID changed & MediaDrm failed, by matching same hardwareSignature + same clientIp
  const hwA = new Set(userHardwareSignatures.get(uidA) || []);
  const curHw = String(integrity?.hardwareSignature || '').trim();
  if (curHw) hwA.add(curHw);
  const hwB = userHardwareSignatures.get(uidB);

  const ipsA = new Set(userLastIps.get(uidA) || []);
  const cleanIp = String(clientIp || '').trim();
  if (cleanIp) ipsA.add(cleanIp);
  const ipsB = userLastIps.get(uidB);

  if (hwB && ipsB && hwA.size > 0 && ipsA.size > 0) {
    let hwOverlap = false;
    for (const h of hwA) {
      if (hwB.has(h)) { hwOverlap = true; break; }
    }
    if (hwOverlap) {
      for (const ip of ipsA) {
        if (ipsB.has(ip)) return true;
      }
    }
  }
  return false;
}

function validateIntegrityForInvite(integrity) {
  if (!integrity || typeof integrity !== 'object') {
    return { ok: false, error: 'Device integrity check missing. Please restart the app.' };
  }
  if (integrity.packageName && integrity.packageName !== OFFICIAL_PACKAGE_NAME) {
    return {
      ok: false,
      error: 'Tampered/Cloned APK package detected. Please install the official JustFun app.',
    };
  }
  if (integrity.isClonedEnvironment || Number(integrity.userProfileSlot || 0) !== 0 || integrity.uidMatchesPackage === false || integrity.isKernelPathClean === false) {
    const reasonCode = Array.isArray(integrity.reasons) && integrity.reasons.length > 0
      ? integrity.reasons[0]
      : 'CLONE_DETECTED';
    return {
      ok: false,
      error: `Clone / Dual-App detected (${reasonCode}). Invite rewards are only allowed on the official non-cloned app.`,
    };
  }
  if (integrity.isEmulator) {
    return {
      ok: false,
      error: 'Emulators are blocked from invite rewards by anti-cheat policy.',
    };
  }
  const keys = getDeviceKeysFromIntegrity(integrity);
  if (keys.length === 0) {
    return {
      ok: false,
      error: 'Hardware device verification failed. Please retry on a physical device.',
    };
  }
  return { ok: true, keys };
}

function pushInviteTicker(userName, coins, reason) {
  if (!userName || !Number.isFinite(coins) || coins <= 0) return;
  const entry = {
    id: `itk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    userName: String(userName).slice(0, 32),
    coins: Math.floor(coins),
    reason: String(reason || 'INVITE'),
    createdAtMs: Date.now(),
  };
  inviteTickerHistory.unshift(entry);
  if (inviteTickerHistory.length > 30) {
    inviteTickerHistory.splice(30);
  }
  const payload = JSON.stringify({
    type: 'INVITE_TICKER_UPDATE',
    entry,
    tickers: inviteTickerHistory.slice(0, 15),
  });
  for (const sockets of userSockets.values()) {
    for (const client of sockets) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }
}

function buildInviteStatePayload(uid, integrity = null) {
  const ledger = getOrCreateInviteLedger(uid);
  const keys = getDeviceKeysFromIntegrity(integrity);
  const deviceClaimed = keys.length > 0 ? isDeviceAlreadyClaimedForKeys(keys) : false;
  const invitedList = Array.from(ledger.invitedFriends.values())
    .sort((a, b) => Number(b.boundAtMs || 0) - Number(a.boundAtMs || 0));

  const boundInviterProfile = ledger.boundInviterId ? users.get(ledger.boundInviterId) : null;

  return {
    type: 'INVITE_STATE_SYNC',
    userId: uid,
    myInviteCode: uid,
    coinsToWithdraw: Math.max(0, Math.floor(ledger.withdrawableCoins)),
    numberOfInvitations: invitedList.length,
    totalCoinsRewarded: Math.max(0, Math.floor(ledger.totalCoinsRewarded)),
    isCodeBound: Boolean(ledger.boundInviterId),
    boundInviterId: ledger.boundInviterId || '',
    boundInviterName: boundInviterProfile?.nickname || '',
    isDeviceAlreadyClaimed: deviceClaimed || Boolean(ledger.boundInviterId),
    invitedFriends: invitedList,
    tickers: inviteTickerHistory.slice(0, 15),
  };
}

function pushInviteSyncToUser(uid, integrity = null) {
  if (!uid || !userSockets.has(uid)) return;
  sendToUser(uid, buildInviteStatePayload(uid, integrity));
}

function evaluateInviteDay3Retention(uid, integrity = null) {
  if (!uid) return;
  const ledger = userInviteLedgers.get(uid);
  if (!ledger || !ledger.boundInviterId || ledger.day3Credited) return;
  if (Date.now() - Number(ledger.boundAtMs || 0) < INVITE_DAY3_DELAY_MS) return;

  if (integrity && (integrity.isClonedEnvironment || integrity.isEmulator)) return;

  ledger.day3Credited = true;
  const inviterId = ledger.boundInviterId;
  const inviterLedger = getOrCreateInviteLedger(inviterId);
  if (!inviterLedger) return;

  const rec = inviterLedger.invitedFriends.get(uid);
  if (rec && !rec.day3Credited) {
    rec.day3Credited = true;
    rec.coinsRewarded = Number(rec.coinsRewarded || 0) + INVITE_DAY3_COINS;
    inviterLedger.invitedFriends.set(uid, rec);
  }
  inviterLedger.withdrawableCoins += INVITE_DAY3_COINS;
  inviterLedger.totalCoinsRewarded += INVITE_DAY3_COINS;

  const inviterName = users.get(inviterId)?.nickname || `User ${inviterId}`;
  pushInviteTicker(inviterName, INVITE_DAY3_COINS, 'DAY3_LOGIN');
  firestoreStore.markUserDirty(uid);
  firestoreStore.markUserDirty(inviterId);
  pushInviteSyncToUser(inviterId);
  pushInviteSyncToUser(uid, integrity);
}

function creditInviteRechargeProgress(uid, packCoins) {
  if (!uid || !Number.isFinite(packCoins) || packCoins <= 0) return;
  const ledger = userInviteLedgers.get(uid);
  if (!ledger || !ledger.boundInviterId) return;

  const u = users.get(uid);
  if (u?.lastIntegrity?.isClonedEnvironment || u?.lastIntegrity?.isEmulator) return;

  ledger.friendRechargedTotal = Number(ledger.friendRechargedTotal || 0) + Math.floor(packCoins);
  const inviterId = ledger.boundInviterId;
  const inviterLedger = getOrCreateInviteLedger(inviterId);
  const rec = inviterLedger.invitedFriends.get(uid);
  if (rec) {
    rec.rechargeCoins = ledger.friendRechargedTotal;
  }

  if (!ledger.rechargeBonusCredited && ledger.friendRechargedTotal >= INVITE_RECHARGE_THRESHOLD) {
    ledger.rechargeBonusCredited = true;
    if (rec) {
      rec.hasRecharged = true;
      rec.coinsRewarded = Number(rec.coinsRewarded || 0) + INVITE_RECHARGE_BONUS_COINS;
    }
    inviterLedger.withdrawableCoins += INVITE_RECHARGE_BONUS_COINS;
    inviterLedger.totalCoinsRewarded += INVITE_RECHARGE_BONUS_COINS;
    const inviterName = users.get(inviterId)?.nickname || `User ${inviterId}`;
    pushInviteTicker(inviterName, INVITE_RECHARGE_BONUS_COINS, 'FRIEND_RECHARGE');
  }

  if (rec) {
    inviterLedger.invitedFriends.set(uid, rec);
  }
  firestoreStore.markUserDirty(uid);
  firestoreStore.markUserDirty(inviterId);
  pushInviteSyncToUser(inviterId);
}

function creditInviteGiftCommission(fromUserId, coinsSpent) {
  if (!fromUserId || !Number.isFinite(coinsSpent) || coinsSpent <= 0) return;
  const ledger = userInviteLedgers.get(fromUserId);
  if (!ledger || !ledger.boundInviterId) return;
  if (Date.now() - Number(ledger.boundAtMs || 0) > INVITE_COMMISSION_WINDOW_MS) return;

  const rebate = Math.floor(coinsSpent * INVITE_GIFT_REBATE_RATE);
  if (rebate <= 0) return;

  const inviterId = ledger.boundInviterId;
  const inviterLedger = getOrCreateInviteLedger(inviterId);
  ledger.giftRebateTotal = Number(ledger.giftRebateTotal || 0) + rebate;

  const rec = inviterLedger.invitedFriends.get(fromUserId);
  if (rec) {
    rec.hasSentGifts = true;
    rec.giftCoinsReward = Number(rec.giftCoinsReward || 0) + rebate;
    rec.coinsRewarded = Number(rec.coinsRewarded || 0) + rebate;
    inviterLedger.invitedFriends.set(fromUserId, rec);
  }
  inviterLedger.withdrawableCoins += rebate;
  inviterLedger.totalCoinsRewarded += rebate;
  firestoreStore.markUserDirty(fromUserId);
  firestoreStore.markUserDirty(inviterId);
  pushInviteSyncToUser(inviterId);
}

const ROCKET_TARGETS = {
  1: 2500000,
  2: 5000000,
  3: 10000000,
};

const ROCKET_MIN_TOP_COINS = 50000;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

function getNextDailyResetMs() {
  const dayMs = 24 * 60 * 60 * 1000;
  return (Math.floor((Date.now() + IST_OFFSET_MS) / dayMs) + 1) * dayMs - IST_OFFSET_MS;
}

const ROCKET_LAUNCH_REPLAY_WINDOW_MS = 20_000;

function createInitialRocketState() {
  return {
    level: 1,
    currentExp: 0,
    allLaunched: false,
    resetAtMs: getNextDailyResetMs(),
    contributors: new Map(),
    history: [],
    activeLaunches: [],
  };
}

function replayActiveRocketLaunches(ws, room) {
  if (!ws || !room || !room.rocketState) return;
  const rs = room.rocketState;
  if (!Array.isArray(rs.activeLaunches) || rs.activeLaunches.length === 0) return;
  const now = Date.now();
  rs.activeLaunches = rs.activeLaunches.filter((entry) => entry && now < Number(entry.expiresAtMs || 0));
  for (const entry of rs.activeLaunches) {
    if (entry.payload) {
      safeSend(ws, entry.payload);
    }
  }
}

function ensureRocketDailyFresh(room) {
  if (!room) return;
  if (!room.rocketState) {
    room.rocketState = createInitialRocketState();
    return;
  }
  if (!Array.isArray(room.rocketState.activeLaunches)) {
    room.rocketState.activeLaunches = [];
  }
  if (Date.now() >= Number(room.rocketState.resetAtMs || 0)) {
    room.rocketState = createInitialRocketState();
    firestoreStore.markRoomDirty(room.id);
  }
}

function resolveLiveUserAvatar(uid, fallbackAvatar = '') {
  const uProf = users.get(uid);
  const liveAv = uProf?.avatarUri && !String(uProf.avatarUri).startsWith('res://') ? String(uProf.avatarUri) : '';
  const fb = fallbackAvatar && !String(fallbackAvatar).startsWith('res://') ? String(fallbackAvatar) : '';
  return liveAv || fb || uProf?.avatarUri || fallbackAvatar || '';
}

function buildRocketStatePayload(room) {
  ensureRocketDailyFresh(room);
  const rs = room.rocketState;
  const lvl = Math.min(3, Math.max(1, Number(rs.level || 1)));
  const contribs = Array.from(rs.contributors.values())
    .filter((c) => Number(c.coins || 0) >= ROCKET_MIN_TOP_COINS)
    .sort((a, b) => Number(b.coins || 0) - Number(a.coins || 0))
    .slice(0, 20)
    .map((c) => {
      const uProf = users.get(c.userId);
      return {
        ...c,
        nickname: uProf?.nickname || c.nickname || `User ${c.userId}`,
        avatarUri: resolveLiveUserAvatar(c.userId, c.avatarUri),
      };
    });
  const history = (Array.isArray(rs.history) ? rs.history.slice(0, 20) : []).map((h) => {
    const tProf = h.topGifterId ? users.get(h.topGifterId) : null;
    return {
      ...h,
      topGifterName: tProf?.nickname || h.topGifterName || 'Top Gifter',
      topGifterAvatarUri: h.topGifterId ? resolveLiveUserAvatar(h.topGifterId, h.topGifterAvatarUri) : (h.topGifterAvatarUri || ''),
    };
  });
  return {
    roomId: room.id,
    level: lvl,
    currentExp: Number(rs.currentExp || 0),
    targetExp: ROCKET_TARGETS[lvl] || ROCKET_TARGETS[1],
    allLaunched: Boolean(rs.allLaunched),
    resetAtMs: Number(rs.resetAtMs || getNextDailyResetMs()),
    contributors: contribs,
    history,
  };
}

function grantStoreItemReward(uid, itemId, days, giftedByName = 'Rocket Reward') {
  const spec = STORE_CATALOG[itemId];
  const d = Math.max(1, Math.floor(Number(days || 0)));
  if (!uid || !spec || d <= 0) return false;
  const nowMs = Date.now();
  const inv = pruneAndSyncUserStore(uid, nowMs);
  const existing = inv.items.get(itemId);
  const baseStart = existing && Number(existing.expiresAtMs || 0) > nowMs ? Number(existing.expiresAtMs) : nowMs;
  inv.items.set(itemId, {
    itemId,
    category: spec.category,
    expiresAtMs: baseStart + d * STORE_DAY_MS,
    totalDaysPurchased: (existing ? Number(existing.totalDaysPurchased || 0) : 0) + d,
    purchasedAtMs: existing ? existing.purchasedAtMs : nowMs,
    giftedById: 'rocket_system',
    giftedByName,
    itemSnapshot: buildStoreItemSnapshot(spec),
  });
  pruneAndSyncUserStore(uid, nowMs);
  firestoreStore.markUserDirty(uid);
  return true;
}

function computeRocketLaunchRewards(level, sortedContribs, room) {
  const topRewards = level === 1
    ? [50000, 25000, 15000]
    : level === 2
      ? [120000, 60000, 30000]
      : [300000, 150000, 80000];
  const baseLucky = level === 1 ? 8000 : level === 2 ? 18000 : 35000;
  const topFrameId = level === 1
    ? 'f_charm_crescent'
    : level === 2
      ? 'f_3rd_anniversary'
      : 'f_ornate_gold';
  const topVehicleId = level === 1
    ? 'v_silver_roadster'
    : level === 2
      ? 'v_phantom_car'
      : 'v_supersonic_jet';

  const rewardsByUser = {};
  const expByUser = {};
  const winners = [];

  const qualifiedTop = Array.isArray(sortedContribs)
    ? sortedContribs.filter((c) => Number(c?.coins || 0) >= ROCKET_MIN_TOP_COINS)
    : [];

  for (let i = 0; i < Math.min(3, qualifiedTop.length); i++) {
    const c = qualifiedTop[i];
    if (!c || !c.userId) continue;
    const amt = topRewards[i];
    const expWon = amt; // 1x Coin Reward as EXP
    const uProf = users.get(c.userId);
    rewardsByUser[c.userId] = amt;
    expByUser[c.userId] = expWon;
    winners.push({
      userId: c.userId,
      nickname: uProf?.nickname || c.nickname || `User ${c.userId}`,
      avatarUri: resolveLiveUserAvatar(c.userId, c.avatarUri),
      coinsWon: amt,
      expWon,
      isTopContributor: true,
      rank: i + 1,
      frameItemId: topFrameId,
      frameDays: 3,
      vehicleItemId: topVehicleId,
      vehicleDays: 3,
    });
  }

  for (const uid of room.activeClients.keys()) {
    if (rewardsByUser[uid] !== undefined) continue;
    const uProf = users.get(uid) || {};
    const stepBonus = (Math.floor(Math.random() * 4) + 1) * Math.floor(baseLucky / 4);
    const amt = baseLucky + stepBonus;
    rewardsByUser[uid] = amt;
    const luckyVehicleChance = level === 1 ? 0.15 : level === 2 ? 0.25 : 0.35;
    const wonLuckyVehicle = Math.random() < luckyVehicleChance;
    winners.push({
      userId: uid,
      nickname: uProf.nickname || (uid === room.hostId ? room.hostName : `User ${uid}`),
      avatarUri: uProf.avatarUri || (uid === room.hostId ? room.hostAvatarUri : ''),
      coinsWon: amt,
      expWon: 0,
      isTopContributor: false,
      rank: winners.length + 1,
      frameItemId: '',
      frameDays: 0,
      vehicleItemId: wonLuckyVehicle ? 'v_silver_roadster' : '',
      vehicleDays: wonLuckyVehicle ? 1 : 0,
    });
  }

  const totalPoolCoins = Object.values(rewardsByUser).reduce((acc, v) => acc + Number(v || 0), 0);
  return { rewardsByUser, expByUser, winners, totalPoolCoins };
}

const YOUTUBE_PLAYLIST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const YOUTUBE_PLAYLIST_MAX_ITEMS = 20;

function formatYoutubeDurationText(sec) {
  const total = Math.max(0, Math.floor(Number(sec || 0)));
  if (total <= 0) return '';
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => (n < 10 ? `0${n}` : `${n}`);
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function createInitialRoomVideoState() {
  return {
    isVideoMode: false,
    currentVideoId: '',
    currentTitle: '',
    currentThumbnailUrl: '',
    currentDurationSec: 0,
    currentDurationText: '',
    addedByUserId: '',
    addedByName: '',
    addedByAvatarUri: '',
    isPlaying: false,
    positionSec: 0,
    updatedAtServerMs: Date.now(),
    playlist: [],
  };
}

function pruneAndFormatRoomVideoState(room, nowMs = Date.now()) {
  if (!room.videoState || typeof room.videoState !== 'object') {
    room.videoState = createInitialRoomVideoState();
  }
  const vs = room.videoState;
  const rawList = Array.isArray(vs.playlist) ? vs.playlist : [];
  const validList = [];
  for (const item of rawList) {
    if (!item || !item.videoId) continue;
    const addedAt = Number(item.addedAtMs || nowMs);
    if (nowMs - addedAt > YOUTUBE_PLAYLIST_RETENTION_MS) continue;
    const durSec = Math.max(0, Math.floor(Number(item.durationSec || 0)));
    validList.push({
      id: String(item.id || `yt_${item.videoId}`),
      videoId: String(item.videoId).trim(),
      title: String(item.title || 'YouTube Video').slice(0, 180),
      durationSec: durSec,
      durationText: String(item.durationText || formatYoutubeDurationText(durSec) || ''),
      thumbnailUrl: String(
        item.thumbnailUrl || `https://i.ytimg.com/vi/${String(item.videoId).trim()}/hqdefault.jpg`
      ),
      addedByUserId: String(item.addedByUserId || ''),
      addedByName: String(item.addedByName || 'User').slice(0, 60),
      addedByAvatarUri: toLightweightMediaUrl(
        item.addedByAvatarUri || '',
        'avatar',
        item.addedByUserId || ''
      ),
      addedAtMs: addedAt,
    });
    if (validList.length >= YOUTUBE_PLAYLIST_MAX_ITEMS) break;
  }
  vs.playlist = validList;

  let livePos = Math.max(0, Number(vs.positionSec || 0));
  if (vs.isPlaying && vs.currentVideoId && Number(vs.updatedAtServerMs || 0) > 0) {
    const elapsedSec = Math.max(0, (nowMs - Number(vs.updatedAtServerMs)) / 1000);
    livePos += elapsedSec;
    const maxDur = Number(vs.currentDurationSec || 0);
    if (maxDur > 0 && livePos > maxDur) {
      livePos = maxDur;
    }
  }

  return {
    isVideoMode: Boolean(vs.isVideoMode),
    currentVideoId: String(vs.currentVideoId || ''),
    currentTitle: String(vs.currentTitle || ''),
    currentThumbnailUrl: String(vs.currentThumbnailUrl || ''),
    currentDurationSec: Math.max(0, Math.floor(Number(vs.currentDurationSec || 0))),
    currentDurationText: String(
      vs.currentDurationText || formatYoutubeDurationText(vs.currentDurationSec) || ''
    ),
    addedByUserId: String(vs.addedByUserId || ''),
    addedByName: String(vs.addedByName || ''),
    addedByAvatarUri: toLightweightMediaUrl(
      vs.addedByAvatarUri || '',
      'avatar',
      vs.addedByUserId || ''
    ),
    isPlaying: Boolean(vs.isPlaying && vs.currentVideoId && vs.isVideoMode),
    positionSec: Number(livePos.toFixed(2)),
    updatedAtServerMs: nowMs,
    playlist: validList,
    serverNowMs: nowMs,
  };
}

function createInitialCarromCoins() {
  const coins = [];
  // 1 Red Queen at center (0.5, 0.5)
  coins.push({ id: 0, type: 'QUEEN', x: 0.5, y: 0.5, pocketed: false });
  // Inner ring of 6 coins alternating BLACK and WHITE (spaced for 6.5% puck size)
  const r1 = 0.064;
  let cid = 1;
  for (let i = 0; i < 6; i++) {
    const ang = (i * 60 - 90) * (Math.PI / 180);
    const type = i % 2 === 0 ? 'BLACK' : 'WHITE';
    coins.push({
      id: cid++,
      type,
      x: Number((0.5 + Math.cos(ang) * r1).toFixed(4)),
      y: Number((0.5 + Math.sin(ang) * r1).toFixed(4)),
      pocketed: false,
    });
  }
  // Outer ring of 12 coins (6 BLACK, 6 WHITE)
  const r2 = 0.128;
  const outerTypes = [
    'WHITE', 'BLACK', 'WHITE', 'WHITE',
    'BLACK', 'WHITE', 'BLACK', 'WHITE',
    'BLACK', 'BLACK', 'WHITE', 'BLACK',
  ];
  for (let i = 0; i < 12; i++) {
    const ang = (i * 30 - 90) * (Math.PI / 180);
    coins.push({
      id: cid++,
      type: outerTypes[i],
      x: Number((0.5 + Math.cos(ang) * r2).toFixed(4)),
      y: Number((0.5 + Math.sin(ang) * r2).toFixed(4)),
      pocketed: false,
    });
  }
  return coins;
}

function createDefaultCarromSlots(mode = '1V1') {
  const count = mode === '2V2' ? 4 : 2;
  const slots = [];
  for (let i = 0; i < count; i++) {
    slots.push({
      slotIndex: i,
      teamIndex: i % 2, // 0 = Black Team, 1 = White Team
      userId: '',
      userName: '',
      userAvatarUri: '',
      isReady: false,
    });
  }
  return slots;
}

function createInitialRoomCarromState() {
  return {
    isCarromMode: false,
    gameMode: '1V1', // '1V1' or '2V2'
    phase: 'LOBBY', // 'LOBBY' | 'PLAYING' | 'GAME_OVER'
    entryFee: 0,
    slots: createDefaultCarromSlots('1V1'),
    currentTurnSlot: 0,
    turnDeadlineServerMs: 0,
    scoreTeam0: 0,
    scoreTeam1: 0,
    queenPocketedByTeam: -1,
    queenCovered: false,
    winnerTeam: -1,
    strikerX: 0.5,
    aimAngleDeg: -90,
    aimPower: 0,
    isAiming: false,
    lastShotId: 0,
    lastShotStrikerX: 0.5,
    lastShotVx: 0,
    lastShotVy: 0,
    lastShotByUserId: '',
    lastShotAtMs: 0,
    coins: createInitialCarromCoins(),
    updatedAtServerMs: Date.now(),
  };
}

function formatRoomCarromState(room, nowMs = Date.now()) {
  if (!room.carromState || typeof room.carromState !== 'object') {
    room.carromState = createInitialRoomCarromState();
  }
  const cs = room.carromState;
  const mode = cs.gameMode === '2V2' ? '2V2' : '1V1';
  const expectedCount = mode === '2V2' ? 4 : 2;
  if (!Array.isArray(cs.slots) || cs.slots.length !== expectedCount) {
    cs.slots = createDefaultCarromSlots(mode);
  }
  const formattedSlots = cs.slots.map((s, idx) => ({
    slotIndex: idx,
    teamIndex: idx % 2,
    userId: String(s?.userId || ''),
    userName: String(s?.userName || '').slice(0, 60),
    userAvatarUri: s?.userId
      ? toLightweightMediaUrl(s?.userAvatarUri || '', 'avatar', s.userId)
      : '',
    isReady: Boolean(s?.isReady && s?.userId),
  }));
  return {
    isCarromMode: Boolean(cs.isCarromMode),
    gameMode: mode,
    phase: String(cs.phase || 'LOBBY'),
    entryFee: Math.max(0, Number(cs.entryFee || 0)),
    slots: formattedSlots,
    currentTurnSlot: Math.max(0, Math.min(expectedCount - 1, Number(cs.currentTurnSlot || 0))),
    turnDeadlineServerMs: Number(cs.turnDeadlineServerMs || 0),
    scoreTeam0: Math.max(0, Number(cs.scoreTeam0 || 0)),
    scoreTeam1: Math.max(0, Number(cs.scoreTeam1 || 0)),
    queenPocketedByTeam: Number(cs.queenPocketedByTeam ?? -1),
    queenCovered: Boolean(cs.queenCovered),
    winnerTeam: Number(cs.winnerTeam ?? -1),
    strikerX: Number(cs.strikerX ?? 0.5),
    aimAngleDeg: Number(cs.aimAngleDeg ?? -90),
    aimPower: Number(cs.aimPower ?? 0),
    isAiming: Boolean(cs.isAiming),
    lastShotId: Number(cs.lastShotId || 0),
    lastShotStrikerX: Number(cs.lastShotStrikerX ?? 0.5),
    lastShotVx: Number(cs.lastShotVx || 0),
    lastShotVy: Number(cs.lastShotVy || 0),
    lastShotByUserId: String(cs.lastShotByUserId || ''),
    lastShotAtMs: Number(cs.lastShotAtMs || 0),
    coins: Array.isArray(cs.coins) ? cs.coins : createInitialCarromCoins(),
    updatedAtServerMs: Number(cs.updatedAtServerMs || nowMs),
    serverNowMs: nowMs,
  };
}

function getOrCreateRoom(roomId, init = {}) {
  let room = rooms.get(roomId);
  if (!room) {
    room = {
      id: roomId,
      title: init.title || 'Voice Room',
      announcement: init.announcement || 'Welcome to my room, let\'s chat together !',
      hostId: init.hostId || roomId,
      hostName: init.hostName || 'Host',
      hostAvatarUri: init.hostAvatarUri || '',
      isHostOnOtherSeat: false,
      isHostMuted: false,
      themeDrawableResId: init.themeDrawableResId || 0,
      roomThemeItemId: String(init.roomThemeItemId || ''),
      roomThemeUrl: String(init.roomThemeUrl || ''),
      roomThemeName: String(init.roomThemeName || ''),
      isAdminChatOnly: false,
      chatClearedAt: 0,
      roomPassword: init.roomPassword || '',
      roomTotalCharm: 0,
      roomContributions: {
        daily: new Map(),
        weekly: new Map(),
        monthly: new Map(),
      },
      rocketState: createInitialRocketState(),
      videoState: init.videoState
        ? { ...createInitialRoomVideoState(), ...init.videoState }
        : createInitialRoomVideoState(),
      carromState: init.carromState
        ? { ...createInitialRoomCarromState(), ...init.carromState }
        : createInitialRoomCarromState(),
      categoryTag: init.categoryTag || 'Hot Party',
      countryName: init.countryName || 'India',
      seats: createDefaultSeats(),
      adminUsers: [],
      bannedChatUserIds: [],
      bannedUsers: [],
      messages: [],
      activeClients: new Map(), // Map<userId, WebSocket>
      mutedListeners: new Set(), // Set<userId> with speaker turned off (0 KB voice fan-out)
      activeSpeakers: new Map(), // Map<userId, { volume, lastAtMs }> for Top-3 speaker gate
      updatedAt: Date.now(),
    };
    rooms.set(roomId, room);
  }
  return room;
}

function getLiveRoomsSummary(maxRooms = SCALE_CONFIG.MAX_LIVE_ROOMS_PUSH) {
  const list = [];
  for (const room of rooms.values()) {
    const activeCount = room.activeClients.size;
    if (activeCount > 0) {
      const hostUid = room.hostId || room.id;
      const hostUser = users.get(hostUid) || users.get(room.id);
      const validRoomDp = room.hostAvatarUri && !String(room.hostAvatarUri).startsWith('res://')
        ? room.hostAvatarUri
        : '';
      const validHostDp = hostUser?.avatarUri && !String(hostUser.avatarUri).startsWith('res://')
        ? hostUser.avatarUri
        : '';
      const resolvedRoomDp = validRoomDp
        ? toLightweightMediaUrl(validRoomDp, 'room', room.id)
        : toLightweightMediaUrl(validHostDp, 'avatar', hostUid);
      const previewIds = [];
      for (const uid of room.activeClients.keys()) {
        previewIds.push(uid);
        if (previewIds.length >= 16) break;
      }
      list.push({
        id: room.id,
        title: room.title,
        announcement: room.announcement,
        categoryTag: room.categoryTag,
        countryName: room.countryName,
        onlineCount: activeCount,
        hostId: room.hostId,
        hostName: room.hostName || hostUser?.nickname || 'Host',
        hostAvatarUri: resolvedRoomDp,
        isLive: true,
        isLockedRoom: Boolean(room.roomPassword),
        activeUserIds: previewIds,
        activeUsers: buildRoomActiveUsers(room, 4),
      });
    }
  }
  list.sort((a, b) => b.onlineCount - a.onlineCount);
  if (typeof maxRooms === 'number' && maxRooms > 0 && list.length > maxRooms) {
    return list.slice(0, maxRooms);
  }
  return list;
}

function formatContributionList(map) {
  if (!map) return [];
  return Array.from(map.values())
    .sort((a, b) => (b.coins || 0) - (a.coins || 0))
    .slice(0, 50);
}

function buildContributionsPayload(room) {
  return {
    type: 'ROOM_CONTRIBUTIONS_UPDATE',
    roomId: room.id,
    roomTotalCharm: Number(room.roomTotalCharm || 0),
    daily: formatContributionList(room.roomContributions?.daily),
    weekly: formatContributionList(room.roomContributions?.weekly),
    monthly: formatContributionList(room.roomContributions?.monthly),
  };
}

function buildRoomActiveUsers(room, limit = SCALE_CONFIG.MAX_ACTIVE_USERS_IN_SNAPSHOT) {
  const list = [];
  const seen = new Set();
  const pushUser = (uid) => {
    if (!uid || seen.has(uid) || !room.activeClients.has(uid)) return;
    seen.add(uid);
    const u = users.get(uid);
    const rawAvatar = u?.avatarUri || (uid === room.hostId ? room.hostAvatarUri : '');
    list.push({
      userId: uid,
      nickname: u?.nickname || (uid === room.hostId ? room.hostName : `User ${uid}`),
      avatarUri: toLightweightMediaUrl(rawAvatar, 'avatar', uid),
      level: Number(userLevels.get(uid)?.level ?? u?.level ?? 0),
      gender: u?.gender || 'Boy',
      bio: u?.bio || "He/she hasn't set a bio yet.",
    });
  };

  // Prioritize host, seated speakers, and admins first so huge rooms (1,000+ listeners) always show key people
  if (room.hostId) pushUser(room.hostId);
  if (Array.isArray(room.seats)) {
    for (const s of room.seats) {
      if (s && s.occupiedUserId) pushUser(s.occupiedUserId);
      if (list.length >= limit) return list;
    }
  }
  if (Array.isArray(room.adminUsers)) {
    for (const adm of room.adminUsers) {
      const admId = typeof adm === 'string' ? adm : adm?.userId;
      if (admId) pushUser(admId);
      if (list.length >= limit) return list;
    }
  }
  for (const uid of room.activeClients.keys()) {
    pushUser(uid);
    if (list.length >= limit) break;
  }
  return list;
}

function resolveUserEquippedFrameMedia(uid) {
  if (!uid) return { url: '', scale: 128 };
  const uidStr = String(uid);
  const inv = userStoreInventories.get(uidStr);
  const frameId = inv ? (inv.equipped?.FRAME || '') : (users.get(uidStr)?.equippedFrameId || '');
  const ownedEntry = frameId ? inv?.items?.get(frameId) : null;
  const spec = frameId ? resolveOwnedItemSpec(frameId, ownedEntry) : null;
  if (!spec) return { url: '', scale: 128 };
  const anim = String(spec.animationUrl || '').trim();
  const isVideo = /\.(mp4|webm|mov|mkv)(\?|$)/i.test(anim) || anim.includes('/video/upload/') || anim.startsWith('data:video');
  const url = (!isVideo && anim) ? anim : String(spec.iconUrl || '').trim();
  const scale = Math.max(90, Math.min(280, Math.round(Number(spec.frameScalePercent || 128))));
  return { url, scale };
}

function resolveUserEquippedMicWaveColor(uid) {
  if (!uid) return null;
  const uidStr = String(uid);
  const inv = userStoreInventories.get(uidStr);
  const prof = users.get(uidStr);
  const micId = inv ? (inv.equipped?.MIC_WAVE || '') : (prof?.equippedMicWaveId || '');
  if (!micId) return null;
  const ownedEntry = inv?.items?.get(micId) || null;
  const spec = resolveOwnedItemSpec(micId, ownedEntry);
  if (spec && spec.micWaveColorHex !== undefined && spec.micWaveColorHex !== null) {
    const num = Number(spec.micWaveColorHex);
    return Number.isFinite(num) ? num : null;
  }
  if (prof && prof.equippedMicWaveColorHex !== undefined && prof.equippedMicWaveColorHex !== null) {
    const num = Number(prof.equippedMicWaveColorHex);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function resolveUserEquippedThemeMedia(uid) {
  if (!uid) return { itemId: '', url: '', name: '' };
  const uidStr = String(uid);
  const inv = userStoreInventories.get(uidStr);
  const prof = users.get(uidStr);
  const themeId = inv ? (inv.equipped?.THEME || '') : (prof?.equippedThemeId || '');
  const ownedEntry = themeId ? inv?.items?.get(themeId) : null;
  const spec = themeId ? resolveOwnedItemSpec(themeId, ownedEntry) : null;
  if (!spec) return { itemId: '', url: '', name: '' };
  const anim = String(spec.animationUrl || '').trim();
  const isVideo = /\.(mp4|webm|mov|mkv)(\?|$)/i.test(anim) || anim.includes('/video/upload/') || anim.startsWith('data:video');
  const url = (!isVideo && anim) ? anim : String(spec.iconUrl || '').trim();
  return {
    itemId: String(spec.id || themeId),
    url,
    name: String(spec.name || 'Store Theme'),
  };
}

function buildUserCosmeticsPayload(uid) {
  const uidStr = String(uid || '').trim();
  const nowMs = Date.now();
  const inv = userStoreInventories.get(uidStr);
  const prof = users.get(uidStr) || {};
  const frameMedia = resolveUserEquippedFrameMedia(uidStr);
  const themeMedia = resolveUserEquippedThemeMedia(uidStr);
  const micWaveColorHex = resolveUserEquippedMicWaveColor(uidStr);
  const activeOwnedEntries = inv
    ? Array.from(inv.items.values()).filter((entry) => Number(entry.expiresAtMs || 0) > nowMs)
    : [];
  const ownedFrameIds = Array.from(
    new Set(
      activeOwnedEntries
        .filter((entry) => (entry.category || resolveOwnedItemSpec(entry.itemId, entry)?.category) === 'FRAME')
        .map((entry) => entry.itemId)
    )
  );
  const ownedVehicleIds = Array.from(
    new Set(
      activeOwnedEntries
        .filter((entry) => (entry.category || resolveOwnedItemSpec(entry.itemId, entry)?.category) === 'VEHICLE')
        .map((entry) => entry.itemId)
    )
  );
  return {
    type: 'USER_COSMETICS_UPDATED',
    userId: uidStr,
    updatedAtMs: nowMs,
    equippedFrameId: prof.equippedFrameId || (inv ? (inv.equipped?.FRAME || '') : ''),
    equippedFrameUrl: frameMedia.url || '',
    equippedFrameScalePercent: frameMedia.scale || 128,
    equippedVehicleId: prof.equippedVehicleId || (inv ? (inv.equipped?.VEHICLE || '') : ''),
    equippedVehicleName: prof.equippedVehicleName || '',
    equippedThemeId: themeMedia.itemId || '',
    equippedThemeUrl: themeMedia.url || '',
    equippedThemeName: themeMedia.name || '',
    equippedBubbleId: prof.equippedBubbleId || (inv ? (inv.equipped?.BUBBLE || '') : ''),
    equippedMicWaveId: prof.equippedMicWaveId || (inv ? (inv.equipped?.MIC_WAVE || '') : ''),
    equippedMicWaveColorHex: micWaveColorHex,
    equippedSpecialId: prof.equippedSpecialId || '',
    ownedFrameIds,
    ownedVehicleIds,
  };
}

function syncAndBroadcastUserCosmeticsLive(uid) {
  const uidStr = String(uid || '').trim();
  if (!uidStr) return;

  const latestFrame = resolveUserEquippedFrameMedia(uidStr);
  const latestMicWave = resolveUserEquippedMicWaveColor(uidStr);
  const themeUpdatedRoomIds = new Set(syncEquippedThemeToHostRooms(uidStr, false));
  const roomsToBroadcast = new Set();
  let isHostOfAnyRoom = false;

  for (const room of rooms.values()) {
    const isHostRoom = String(room.hostId || '') === uidStr || String(room.id || '') === uidStr;
    if (isHostRoom) isHostOfAnyRoom = true;
    const isActiveInRoom = Boolean(room.activeClients && room.activeClients.has(uidStr));
    let isSeatedInRoom = false;
    if (Array.isArray(room.seats)) {
      for (let i = 0; i < room.seats.length; i += 1) {
        const s = room.seats[i];
        if (s && String(s.occupiedUserId || '') === uidStr) {
          isSeatedInRoom = true;
          room.seats[i] = {
            ...s,
            occupiedFrameUrl: latestFrame.url || null,
            occupiedFrameScalePercent: latestFrame.url ? latestFrame.scale : 128,
            occupiedMicWaveColorHex: latestMicWave,
          };
        }
      }
    }
    if ((isHostRoom || isActiveInRoom || isSeatedInRoom || themeUpdatedRoomIds.has(room.id)) && room.activeClients && room.activeClients.size > 0) {
      roomsToBroadcast.add(room);
    }
  }

  // 1) Instant (0ms, high-priority) broadcast to ALL connected phones across the server
  const cosmeticsPayloadRaw = JSON.stringify(buildUserCosmeticsPayload(uidStr));
  if (typeof wss !== 'undefined' && wss?.clients) {
    for (const clientWs of wss.clients) {
      if (clientWs && clientWs.readyState === WebSocket.OPEN) {
        sendWithBackpressure(clientWs, cosmeticsPayloadRaw, 'high');
      }
    }
  }

  // 2) Instant (0ms, high-priority) ROOM_STATE broadcast to every affected active room
  for (const room of roomsToBroadcast) {
    broadcastToRoom(room, buildRoomSnapshot(room), null, 'high');
  }

  // 3) Refresh Home live rooms list if user hosts a live room
  if (isHostOfAnyRoom) {
    broadcastLiveRoomsToHome();
  }
}

function syncEquippedThemeToHostRooms(uid, broadcastNow = true) {
  if (!uid) return [];
  const uidStr = String(uid);
  const resolved = resolveUserEquippedThemeMedia(uidStr);
  const updatedRoomIds = [];
  for (const room of rooms.values()) {
    const hostUid = String(room.hostId || room.id || '');
    if (hostUid !== uidStr && String(room.id || '') !== uidStr) continue;
    const changed =
      String(room.roomThemeItemId || '') !== resolved.itemId ||
      String(room.roomThemeUrl || '') !== resolved.url ||
      String(room.roomThemeName || '') !== resolved.name;
    if (!changed) continue;
    room.roomThemeItemId = resolved.itemId;
    room.roomThemeUrl = resolved.url;
    room.roomThemeName = resolved.name;
    if (!resolved.itemId) {
      room.themeDrawableResId = 0;
    }
    room.updatedAt = Date.now();
    firestoreStore.markRoomDirty(room.id);
    updatedRoomIds.push(room.id);
    if (broadcastNow && room.activeClients && room.activeClients.size > 0) {
      broadcastToRoom(room, buildRoomSnapshot(room), null, 'high');
    }
  }
  return updatedRoomIds;
}

function resolveUserEquippedVehicleEntry(uid) {
  if (!uid) return null;
  const inv = userStoreInventories.get(String(uid));
  const vehicleId = inv?.equipped?.VEHICLE || '';
  const ownedEntry = vehicleId ? inv?.items?.get(vehicleId) : null;
  const spec = vehicleId ? resolveOwnedItemSpec(vehicleId, ownedEntry) : null;
  if (!spec) return null;
  const videoUrl = String(spec.animationUrl || '').trim();
  let iconUrl = String(spec.iconUrl || '').trim();
  if (!iconUrl && videoUrl && /res\.cloudinary\.com/i.test(videoUrl) && /\/video\/upload\//i.test(videoUrl)) {
    const cleanNoQuery = videoUrl.split('?')[0];
    iconUrl = cleanNoQuery
      .replace(/\/video\/upload\/(?!so_)/i, '/video/upload/so_auto,w_480,c_limit,q_auto/')
      .replace(/\.(mp4|webm|mov|mkv|m4v|3gp)$/i, '.png');
  }
  if (!videoUrl && !iconUrl) return null;
  const validModes = new Set(['FULLSCREEN', 'CENTER', 'LOWER', 'DRIVE_ACROSS']);
  const rawMode = String(spec.entryDisplayMode || 'FULLSCREEN').trim().toUpperCase();
  return {
    vehicleId: spec.id,
    vehicleName: spec.name || 'VIP Entry Effect',
    videoUrl,
    iconUrl,
    entryDisplayMode: validModes.has(rawMode) ? rawMode : 'FULLSCREEN',
    entryScalePercent: Math.max(40, Math.min(160, Math.round(Number(spec.entryScalePercent || 100)))),
    entryOffsetYPercent: Math.max(-35, Math.min(35, Math.round(Number(spec.entryOffsetYPercent || 0)))),
    entryDurationSec: Math.max(2, Math.min(12, Math.round(Number(spec.entryDurationSec || 4)))),
    entryFeatherEdges: Boolean(spec.entryFeatherEdges),
  };
}

function buildRoomSnapshot(room) {
  const hostUid = room.hostId || room.id;
  const hostFrame = resolveUserEquippedFrameMedia(hostUid);
  const hostMicWaveColorHex = resolveUserEquippedMicWaveColor(hostUid);
  const hostHasInv = userStoreInventories.has(String(hostUid));
  const hostStoreTheme = resolveUserEquippedThemeMedia(hostUid);
  const effectiveRoomThemeItemId = hostHasInv
    ? hostStoreTheme.itemId
    : (hostStoreTheme.itemId || String(room.roomThemeItemId || ''));
  const effectiveRoomThemeUrl = hostHasInv
    ? hostStoreTheme.url
    : (hostStoreTheme.url || String(room.roomThemeUrl || ''));
  const effectiveRoomThemeName = hostHasInv
    ? hostStoreTheme.name
    : (hostStoreTheme.name || String(room.roomThemeName || ''));
  const enrichedSeats = Array.isArray(room.seats)
    ? room.seats.map((seat) => {
        if (!seat || !seat.occupiedUserId) return seat;
        const eq = resolveUserEquippedFrameMedia(seat.occupiedUserId);
        const eqMicWave = resolveUserEquippedMicWaveColor(seat.occupiedUserId);
        const lightSeatAvatar = toLightweightMediaUrl(
          seat.occupiedAvatarUri || '',
          'avatar',
          seat.occupiedUserId
        );
        return {
          ...seat,
          occupiedAvatarUri: lightSeatAvatar || seat.occupiedAvatarUri,
          occupiedFrameUrl: eq.url || null,
          occupiedFrameScalePercent: eq.url ? eq.scale : 128,
          occupiedMicWaveColorHex: eqMicWave,
        };
      })
    : [];
  const cappedActiveIds = [];
  for (const uid of room.activeClients.keys()) {
    cappedActiveIds.push(uid);
    if (cappedActiveIds.length >= SCALE_CONFIG.MAX_ACTIVE_USER_IDS_IN_SNAPSHOT) break;
  }
  const validRoomDp = room.hostAvatarUri && !String(room.hostAvatarUri).startsWith('res://')
    ? room.hostAvatarUri
    : '';
  const hostUserObj = users.get(hostUid) || users.get(room.id);
  const validHostUserDp = hostUserObj?.avatarUri && !String(hostUserObj.avatarUri).startsWith('res://')
    ? hostUserObj.avatarUri
    : '';
  const resolvedRoomCoverUri = validRoomDp
    ? toLightweightMediaUrl(validRoomDp, 'room', room.id)
    : toLightweightMediaUrl(validHostUserDp, 'avatar', hostUid);
  const hostIsRestricted = isUserRestricted(hostUid);
  return {
    type: 'ROOM_STATE',
    room: {
      roomId: room.id,
      title: room.title,
      announcement: room.announcement,
      hostId: room.hostId,
      hostName: room.hostName,
      hostAvatarUri: resolvedRoomCoverUri,
      hostFrameUrl: hostFrame.url,
      hostFrameScalePercent: hostFrame.scale,
      hostMicWaveColorHex,
      isHostOnOtherSeat: hostIsRestricted ? true : room.isHostOnOtherSeat,
      isHostMuted: hostIsRestricted ? true : room.isHostMuted,
      themeDrawableResId: room.themeDrawableResId,
      roomThemeItemId: effectiveRoomThemeItemId,
      roomThemeUrl: effectiveRoomThemeUrl,
      roomThemeName: effectiveRoomThemeName,
      isAdminChatOnly: room.isAdminChatOnly,
      chatClearedAt: room.chatClearedAt,
      isLockedRoom: Boolean(room.roomPassword),
      roomTotalCharm: Number(room.roomTotalCharm || 0),
      onlineCount: room.activeClients.size,
      isLive: room.activeClients.size > 0,
      activeUserIds: cappedActiveIds,
      activeUsers: buildRoomActiveUsers(room, SCALE_CONFIG.MAX_ACTIVE_USERS_IN_SNAPSHOT),
      adminUsers: room.adminUsers,
      bannedChatUserIds: room.bannedChatUserIds,
      bannedUsers: room.bannedUsers,
      seats: enrichedSeats,
      // Strictly ephemeral chat: new joiners always start with an empty chat feed (zero server history)
      messages: [],
      rocketState: buildRocketStatePayload(room),
      videoState: pruneAndFormatRoomVideoState(room),
      carromState: formatRoomCarromState(room),
    },
  };
}

function safeSend(ws, payloadObj, priority = 'normal') {
  if (ws && ws.readyState === WebSocket.OPEN) {
    sendWithBackpressure(ws, JSON.stringify(payloadObj), priority);
  }
}

const MAX_CONCURRENT_VOICE_SPEAKERS = 4;
const ACTIVE_SPEAKER_WINDOW_MS = 1600;

function shouldForwardVoiceSpeaker(room, senderId, volume, nowMs) {
  if (!room || !senderId) return true;
  if (!room.activeSpeakers) room.activeSpeakers = new Map();
  for (const [uid, info] of room.activeSpeakers.entries()) {
    if (nowMs - info.lastAtMs > ACTIVE_SPEAKER_WINDOW_MS) {
      room.activeSpeakers.delete(uid);
    }
  }
  const numVol = Number(volume);
  const recentlyActive = room.activeSpeakers.has(senderId);
  // Only drop strictly silent frames (<= 0) when speaker is not in an active talk-spurt
  if (Number.isFinite(numVol) && numVol <= 0 && !recentlyActive) {
    return false;
  }
  const effectiveVol = Number.isFinite(numVol) && numVol > 0 ? numVol : 6;
  room.activeSpeakers.set(senderId, { volume: effectiveVol, lastAtMs: nowMs });
  if (room.activeSpeakers.size <= MAX_CONCURRENT_VOICE_SPEAKERS) {
    return true;
  }
  // Always prioritize the room Host when actively speaking; otherwise Top 4 loudest speakers pass
  if (senderId === room.hostId) {
    return true;
  }
  const sorted = Array.from(room.activeSpeakers.entries()).sort((a, b) => {
    if (a[0] === room.hostId) return -1;
    if (b[0] === room.hostId) return 1;
    return b[1].volume - a[1].volume;
  });
  for (let i = 0; i < MAX_CONCURRENT_VOICE_SPEAKERS && i < sorted.length; i += 1) {
    if (sorted[i][0] === senderId) return true;
  }
  return false;
}

function broadcastToRoom(room, payloadObj, excludeUserId = null, priority = 'normal') {
  const raw = JSON.stringify(payloadObj);
  for (const [uid, clientWs] of room.activeClients.entries()) {
    if (excludeUserId && uid === excludeUserId) continue;
    sendWithBackpressure(clientWs, raw, priority);
  }
}

// Coalesced ROOM_STATE broadcaster: prevents O(N^2) broadcast storms in busy rooms (15+ users)
const pendingRoomSnapshotTimers = new Map();
function scheduleRoomSnapshotBroadcast(room) {
  if (!room || room.activeClients.size === 0) return;
  if (room.activeClients.size < SCALE_CONFIG.ROOM_COALESCE_THRESHOLD) {
    broadcastToRoom(room, buildRoomSnapshot(room));
    return;
  }
  if (pendingRoomSnapshotTimers.has(room.id)) {
    scaleMetrics.coalescedRoomBroadcasts += 1;
    return;
  }
  const timer = setTimeout(() => {
    pendingRoomSnapshotTimers.delete(room.id);
    if (room.activeClients.size > 0) {
      broadcastToRoom(room, buildRoomSnapshot(room));
    }
  }, SCALE_CONFIG.ROOM_COALESCE_MS);
  pendingRoomSnapshotTimers.set(room.id, timer);
}

let homeLiveRoomsTimer = null;
let lastHomeLiveRoomsHash = '';
function broadcastLiveRoomsToHome() {
  if (homeLiveRoomsTimer) return;
  const totalClients = typeof wss !== 'undefined' && wss?.clients ? wss.clients.size : homeSubscribers.size;
  const adaptiveDelayMs = totalClients > 2000 ? 2200 : totalClients > 300 ? 900 : 200;
  homeLiveRoomsTimer = setTimeout(() => {
    homeLiveRoomsTimer = null;
    if (homeSubscribers.size === 0) return;
    const summary = getLiveRoomsSummary(SCALE_CONFIG.MAX_LIVE_ROOMS_PUSH);
    const summaryHash = shortContentHash(JSON.stringify(summary));
    if (summaryHash === lastHomeLiveRoomsHash) {
      scaleMetrics.skippedIdenticalHomeBroadcasts += 1;
      return;
    }
    lastHomeLiveRoomsHash = summaryHash;
    const payload = JSON.stringify({
      type: 'LIVE_ROOMS_UPDATE',
      serverNowMs: Date.now(),
      rooms: summary,
    });
    for (const clientWs of homeSubscribers) {
      if (clientWs.readyState === WebSocket.OPEN) {
        sendWithBackpressure(clientWs, payload, 'low');
      } else {
        homeSubscribers.delete(clientWs);
      }
    }
  }, adaptiveDelayMs);
}

function removeUserFromRoom(ws, roomId, userId) {
  if (!roomId || !userId) return;
  const room = rooms.get(roomId);
  if (!room) return;

  const existingWs = room.activeClients.get(userId);
  if (existingWs && existingWs !== ws && existingWs.readyState === WebSocket.OPEN) {
    return;
  }

  room.activeClients.delete(userId);
  if (room.mutedListeners) room.mutedListeners.delete(userId);
  if (room.activeSpeakers) room.activeSpeakers.delete(userId);
  if (userId === room.hostId) {
    room.isHostOnOtherSeat = false;
    room.isHostMuted = false;
  }

  let seatChanged = false;
  room.seats = room.seats.map((seat) => {
    if (seat.occupiedUserId === userId) {
      seatChanged = true;
      return {
        ...seat,
        occupiedUserId: null,
        occupiedNickname: null,
        occupiedAvatarUri: null,
        isSpeaking: false,
        isMuted: Boolean(seat.isForceMuted),
      };
    }
    return seat;
  });

  if (room.activeClients.size > 0) {
    scheduleRoomSnapshotBroadcast(room);
    broadcastToRoom(room, {
      type: 'WEBRTC_SIGNAL',
      roomId: room.id,
      fromPeerId: userId,
      toPeerId: 'ALL',
      signalType: 'PEER_LEFT',
    });
  } else if (seatChanged) {
    room.updatedAt = Date.now();
  }

  broadcastLiveRoomsToHome();
}

// HTTP Health, CDN-Cached Media & High-Scale Pagination Routes
app.get('/', (req, res) => {
  const liveRooms = getLiveRoomsSummary(SCALE_CONFIG.MAX_LIVE_ROOMS_PUSH);
  res.json({
    service: 'JustFun Real-Time Voice & Social Backend',
    status: 'ONLINE',
    liveRoomsCount: liveRooms.length,
    totalSavedRooms: rooms.size,
    registeredUsers: users.size,
    uptimeSeconds: Math.floor(process.uptime()),
    firestore: firestoreStore.getStatus(),
  });
});

app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

// CDN-cacheable binary media endpoint (replaces 150KB base64 WebSocket payloads with 7-day cached HTTP images)
// 'avatar' = user's own profile DP (users map), 'room' = chat room cover DP (rooms map), 'bg' = user's profile cover
app.get('/api/media/:kind/:userId', (req, res) => {
  const kind = String(req.params.kind || '').toLowerCase();
  const uid = String(req.params.userId || '').trim();
  if ((kind !== 'avatar' && kind !== 'bg' && kind !== 'room') || !uid || uid.length > 64) {
    return res.status(400).send('Invalid media request');
  }
  const userObj = users.get(uid);
  const roomObj = rooms.get(uid);
  let rawUri = '';
  if (kind === 'room') {
    rawUri = roomObj && isLargeInlineImage(roomObj.hostAvatarUri) ? roomObj.hostAvatarUri : '';
  } else if (kind === 'avatar') {
    rawUri = userObj && isLargeInlineImage(userObj.avatarUri) ? userObj.avatarUri : '';
  } else {
    rawUri = userObj && isLargeInlineImage(userObj.bgUrl) ? userObj.bgUrl : '';
  }
  if (!rawUri) {
    return res.status(404).send('Media not found');
  }
  const cacheKey = `${kind}:${uid}:${shortContentHash(rawUri)}`;
  const entry = getCachedMediaEntry(cacheKey, rawUri);
  if (!entry) {
    return res.status(404).send('Invalid image payload');
  }
  res.setHeader('Content-Type', entry.contentType);
  res.setHeader('ETag', entry.etag);
  res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
  if (req.headers['if-none-match'] === entry.etag) {
    return res.status(304).end();
  }
  return res.status(200).send(entry.buffer);
});

app.get('/api/rooms/live', (req, res) => {
  res.json({ rooms: getLiveRoomsSummary(SCALE_CONFIG.MAX_LIVE_ROOMS_PUSH) });
});

// Paginated rooms endpoint for 10,000+ rooms scale
app.get('/api/rooms', (req, res) => {
  const page = Math.max(1, Math.min(500, parseInt(String(req.query.page || '1'), 10) || 1));
  const limit = Math.max(1, Math.min(100, parseInt(String(req.query.limit || '40'), 10) || 40));
  const q = String(req.query.q || '').trim().toLowerCase();
  let allLive = getLiveRoomsSummary(0);
  if (q) {
    allLive = allLive.filter(
      (r) =>
        String(r.id || '').toLowerCase().includes(q) ||
        String(r.title || '').toLowerCase().includes(q) ||
        String(r.hostName || '').toLowerCase().includes(q)
    );
  }
  const total = allLive.length;
  const start = (page - 1) * limit;
  res.json({
    page,
    limit,
    total,
    hasMore: start + limit < total,
    rooms: allLive.slice(start, start + limit),
  });
});

app.get('/api/scale-stats', (req, res) => {
  const mem = process.memoryUsage();
  let totalRoomParticipants = 0;
  let liveRoomsCount = 0;
  for (const r of rooms.values()) {
    if (r.activeClients.size > 0) {
      liveRoomsCount += 1;
      totalRoomParticipants += r.activeClients.size;
    }
  }
  res.json({
    status: 'OK',
    uptimeSeconds: Math.floor(process.uptime()),
    activeWebSockets: typeof wss !== 'undefined' && wss?.clients ? wss.clients.size : 0,
    homeSubscribers: homeSubscribers.size,
    liveRoomsCount,
    totalRoomParticipants,
    registeredUsers: users.size,
    memoryMB: {
      rss: Math.round(mem.rss / (1024 * 1024)),
      heapUsed: Math.round(mem.heapUsed / (1024 * 1024)),
      heapTotal: Math.round(mem.heapTotal / (1024 * 1024)),
    },
    mediaBinaryCacheSize: mediaBinaryCache.size,
    metrics: scaleMetrics,
  });
});

app.get('/api/users', (req, res) => {
  res.json({ users: Array.from(users.values()).slice(0, 50) });
});

function getSortedEventsList() {
  return Array.from(DYNAMIC_EVENTS_CATALOG.values()).sort((a, b) => {
    const orderA = typeof a.sortOrder === 'number' ? a.sortOrder : 999;
    const orderB = typeof b.sortOrder === 'number' ? b.sortOrder : 999;
    if (orderA !== orderB) return orderA - orderB;
    return (a.createdAtMs || 0) - (b.createdAtMs || 0);
  });
}

function buildDynamicCatalogPayload() {
  return {
    type: 'DYNAMIC_CATALOG_SYNC',
    gifts: Array.from(DYNAMIC_GIFTS_CATALOG.values()),
    storeCatalog: Object.values(STORE_CATALOG),
    customMedals: Array.from(DYNAMIC_MEDALS_CATALOG.values()),
    events: getSortedEventsList(),
    rechargePacks: WALLET_RECHARGE_PACKS,
    rules: {
      maxUnfollowedDmMessages: MAX_UNFOLLOWED_DM_MESSAGES,
      maxAccountsPerDevice: MAX_ACCOUNTS_PER_DEVICE,
      inviteDay1Coins: INVITE_DAY1_COINS,
      inviteDay3Coins: INVITE_DAY3_COINS,
      inviteFriendWelcomeCoins: INVITE_FRIEND_WELCOME_COINS,
      dailyCheckInCoins: DAILY_CHECKIN_REWARD_COINS,
    },
    updatedAtMs: Date.now(),
  };
}

function broadcastDynamicCatalog() {
  const payload = JSON.stringify(buildDynamicCatalogPayload());
  for (const ws of wss.clients) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(payload);
      } catch (_) {}
    }
  }
}

function isUserOrDeviceBanned(uid, integrity = null) {
  const cleanId = String(uid || '').trim();
  if (cleanId && bannedUserIds.has(cleanId)) {
    const info = bannedUserIds.get(cleanId);
    return { banned: true, reason: info.reason || 'Your account ID has been banned by Admin.' };
  }
  const keys = [
    ...(userKnownDevices.get(cleanId) || []),
    ...getDeviceKeysFromIntegrity(integrity),
  ];
  for (const k of keys) {
    if (bannedDeviceKeys.has(k)) {
      const info = bannedDeviceKeys.get(k);
      return { banned: true, reason: info.reason || 'This phone device has been hardware-banned by Admin.' };
    }
  }
  return { banned: false, reason: '' };
}

function kickAndNotifyBannedUser(uid, reason) {
  const cleanId = String(uid || '').trim();
  if (!cleanId) return;
  for (const r of rooms.values()) {
    if (r.activeClients && r.activeClients.has(cleanId)) {
      const sock = r.activeClients.get(cleanId);
      removeUserFromRoom(sock, r.id, cleanId);
    }
  }
  sendToUser(cleanId, {
    type: 'ACCOUNT_BANNED',
    userId: cleanId,
    reason: reason || 'Your account has been suspended by Admin.',
    bannedAtMs: Date.now(),
  });
}

// =========================================================================
// EVIDENCE-FIRST REPORT VERIFICATION & 24-HOUR RESTRICTED MODE ENGINE
// =========================================================================
const RESTRICTION_DEFAULT_HOURS = 24;
const RESTRICTION_DURATION_MS = RESTRICTION_DEFAULT_HOURS * 60 * 60 * 1000;
const userRestrictions = new Map(); // userId -> { restrictedUntilMs, reason, evidence, appliedBy, appliedAtMs }
const userRecentActivityLog = new Map(); // userId -> Array<{ kind, text, roomId, ts }>
const userLastMicSpokeAt = new Map(); // userId -> tsMs
const userRecentVoiceFrames = new Map(); // userId -> Array<{ ts, buf }> (volatile RAM-only rolling 12s buffer, ZERO DB writes)
const reportDedupeMap = new Map(); // "reporterId:targetUserId" -> tsMs
const REPORT_COOLDOWN_MS = 60 * 1000; // 60s cooldown per reporter->target pair to stop spam while allowing real re-reports
const VOICE_BUFFER_WINDOW_MS = 30 * 1000; // Keep recent voice frames for up to 30s in volatile RAM
const VOICE_BUFFER_MAX_FRAMES = 550; // ~11-12 seconds @ 20ms/frame
const VOICE_BUFFER_MAX_SPEAKERS = 60;

function recordUserVoiceFrame(userId, audioBuf) {
  const uid = String(userId || '').trim();
  if (!uid || !Buffer.isBuffer(audioBuf) || audioBuf.length < 8) return;
  // Only cache valid BFP8 (0xAF) or PCM16 (0xAE) voice frames
  const magic = audioBuf[0];
  if (magic !== 0xaf && magic !== 0xae) return;
  const now = Date.now();
  let list = userRecentVoiceFrames.get(uid);
  if (!list) {
    if (userRecentVoiceFrames.size >= VOICE_BUFFER_MAX_SPEAKERS) {
      let oldestUid = null;
      let oldestTs = Infinity;
      for (const [k, arr] of userRecentVoiceFrames.entries()) {
        const lastTs = arr.length > 0 ? arr[arr.length - 1].ts : 0;
        if (lastTs < oldestTs) {
          oldestTs = lastTs;
          oldestUid = k;
        }
      }
      if (oldestUid) userRecentVoiceFrames.delete(oldestUid);
    }
    list = [];
    userRecentVoiceFrames.set(uid, list);
  }
  // Copy compact audio slice so parent WebSocket buffer can be GC'd
  list.push({ ts: now, buf: Buffer.from(audioBuf) });
  const cutoff = now - VOICE_BUFFER_WINDOW_MS;
  while (list.length > VOICE_BUFFER_MAX_FRAMES || (list.length > 0 && list[0].ts < cutoff)) {
    list.shift();
  }
}

function decodeJustFunPacketToPcm16(packet) {
  if (!Buffer.isBuffer(packet) || packet.length <= 6) return null;
  const magic = packet[0];
  const rateTag = packet[1];
  const sampleRate = rateTag === 0x24 ? 24000 : 16000;
  if (magic === 0xae) {
    const pcmLen = (packet.length - 6) & ~1;
    if (pcmLen <= 0) return null;
    const samples = new Int16Array(pcmLen / 2);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = packet.readInt16LE(6 + i * 2);
    }
    return { samples, sampleRate };
  }
  if (magic === 0xaf) {
    const BFP8_BLOCK = 16;
    let idx = 6;
    let totalSamples = 0;
    while (idx < packet.length) {
      idx += 1; // step byte
      const avail = packet.length - idx;
      if (avail <= 0) break;
      const count = Math.min(BFP8_BLOCK, avail);
      totalSamples += count;
      idx += count;
    }
    if (totalSamples <= 0) return null;
    const samples = new Int16Array(totalSamples);
    let inIdx = 6;
    let outIdx = 0;
    while (inIdx < packet.length && outIdx < totalSamples) {
      const step = Math.max(1, packet[inIdx++]);
      const avail = packet.length - inIdx;
      if (avail <= 0) break;
      const count = Math.min(BFP8_BLOCK, avail);
      for (let i = 0; i < count && outIdx < totalSamples; i += 1) {
        const rawByte = packet[inIdx++];
        const q = rawByte > 127 ? rawByte - 256 : rawByte;
        let s = q * step;
        if (s > 32767) s = 32767;
        else if (s < -32768) s = -32768;
        samples[outIdx++] = s;
      }
    }
    return { samples, sampleRate };
  }
  return null;
}

function buildRecentVoiceWavForUser(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return null;
  const now = Date.now();
  const cutoff = now - VOICE_BUFFER_WINDOW_MS;
  const frames = (userRecentVoiceFrames.get(uid) || []).filter((f) => f.ts >= cutoff);
  if (frames.length < 15) return null; // Less than ~0.3s of audio

  const targetRate = 16000;
  const maxOutSamples = targetRate * 12; // Cap at 12 seconds (~384 KB WAV)
  const chunks = [];
  let totalOutSamples = 0;

  for (let i = frames.length - 1; i >= 0 && totalOutSamples < maxOutSamples; i -= 1) {
    const decoded = decodeJustFunPacketToPcm16(frames[i].buf);
    if (!decoded || decoded.samples.length === 0) continue;
    let outArr;
    if (decoded.sampleRate === targetRate) {
      outArr = decoded.samples;
    } else {
      // Clean linear resample from 24kHz -> 16kHz
      const ratio = decoded.sampleRate / targetRate;
      const outLen = Math.max(1, Math.floor(decoded.samples.length / ratio));
      outArr = new Int16Array(outLen);
      for (let j = 0; j < outLen; j += 1) {
        const srcPos = j * ratio;
        const idx0 = Math.floor(srcPos);
        const idx1 = Math.min(decoded.samples.length - 1, idx0 + 1);
        const frac = srcPos - idx0;
        outArr[j] = Math.round(decoded.samples[idx0] * (1 - frac) + decoded.samples[idx1] * frac);
      }
    }
    chunks.push(outArr);
    totalOutSamples += outArr.length;
  }

  if (totalOutSamples < targetRate * 0.6) return null; // Need at least 0.6s of voice
  chunks.reverse();

  const dataByteLen = totalOutSamples * 2;
  const wav = Buffer.alloc(44 + dataByteLen);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + dataByteLen, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16); // PCM fmt chunk size
  wav.writeUInt16LE(1, 20); // PCM format
  wav.writeUInt16LE(1, 22); // Mono
  wav.writeUInt32LE(targetRate, 24);
  wav.writeUInt32LE(targetRate * 2, 28); // Byte rate
  wav.writeUInt16LE(2, 32); // Block align
  wav.writeUInt16LE(16, 34); // Bits per sample
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(dataByteLen, 40);

  let offset = 44;
  for (const ch of chunks) {
    for (let i = 0; i < ch.length; i += 1) {
      wav.writeInt16LE(ch[i], offset);
      offset += 2;
    }
  }

  return {
    wavBase64: wav.toString('base64'),
    durationSec: Number((totalOutSamples / targetRate).toFixed(1)),
  };
}

function normalizePunishmentCategory(rawCategory, fallbackReason = '') {
  const txt = `${rawCategory || ''} ${fallbackReason || ''}`.toLowerCase();
  if (txt.includes('sexual') || txt.includes('nude') || txt.includes('porn') || txt.includes('vulgar')) return 'Sexual Content';
  if (txt.includes('threat') || txt.includes('violence') || txt.includes('kill') || txt.includes('self-harm')) return 'Threats';
  if (txt.includes('hate') || txt.includes('racist') || txt.includes('religion')) return 'Hate Speech';
  if (txt.includes('harass') || txt.includes('bully') || txt.includes('stalk')) return 'Harassment';
  if (txt.includes('spam') || txt.includes('scam') || txt.includes('promo') || txt.includes('other_app') || txt.includes('whatsapp')) return 'Spam';
  return 'Abuse';
}

async function verifyReportWithGeminiAI({
  targetUserId,
  reporterId,
  targetRoomId,
  reason,
  details,
  clientEvidenceMessages = [],
}) {
  const uid = String(targetUserId || '').trim();
  const now = Date.now();
  const recentCutoff = now - 30 * 60 * 1000; // Last 30 mins of messages
  const blockedCutoff = now - RESTRICTION_DURATION_MS; // Last 24h for already-blocked violations

  const activity = userRecentActivityLog.get(uid) || [];
  const evidenceLines = [];
  const seenLineSet = new Set();
  const addLine = (tag, text) => {
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    if (!clean || clean === '[Chat Photo]') return;
    const key = `${tag}:${clean.toLowerCase()}`;
    if (seenLineSet.has(key)) return;
    seenLineSet.add(key);
    evidenceLines.push(`[${tag}] ${clean}`);
  };

  for (const e of activity) {
    if (e.kind === 'BLOCKED_VIOLATION' && e.ts >= blockedCutoff) {
      addLine('BLOCKED_ATTEMPT', e.text);
    } else if ((e.kind === 'ROOM_CHAT' || e.kind === 'DM') && e.ts >= recentCutoff) {
      addLine(e.kind, e.text);
    }
  }

  // Also include recent DMs sent by target user to reporter
  if (reporterId && uid) {
    const thread = dmThreads.get(getThreadKey(reporterId, uid)) || [];
    for (let i = Math.max(0, thread.length - 12); i < thread.length; i += 1) {
      const dm = thread[i];
      if (dm && String(dm.senderId || '') === uid && Number(dm.createdAtMs || 0) >= recentCutoff && dm.text) {
        addLine('DM', dm.text);
      }
    }
  }

  // Include recent room chat messages sent by client (strictly tagged as client-submitted context, capped to 8 lines)
  if (Array.isArray(clientEvidenceMessages)) {
    for (const rawMsg of clientEvidenceMessages.slice(-8)) {
      const clean = String(rawMsg || '').trim();
      if (clean && !clean.startsWith('[CHAT_IMAGE_B64:')) {
        addLine('RECENT_ROOM_CHAT', clean);
      }
    }
  }

  // Include target user's nickname & bio
  const targetUser = users.get(uid);
  const nickname = String(targetUser?.nickname || '').trim();
  const bio = String(targetUser?.bio || '').trim();
  if (nickname) addLine('NICKNAME', nickname);
  if (bio && bio !== 'Welcome to JustFun') addLine('BIO', bio);

  // Extract recent live mic audio clip (RAM-only, up to 12 seconds)
  const voiceClip = buildRecentVoiceWavForUser(uid);

  // Deterministic fast-path check first (never requires waiting on network if server already caught explicit blocked abuse)
  const deterministic = verifyReportEvidence(uid, targetRoomId, reason, details);

  // If there is literally zero chat/DM/profile/audio evidence at all, never waste an AI call or ban an innocent user!
  const hasMeaningfulEvidence =
    evidenceLines.some((l) => !l.startsWith('[NICKNAME]')) ||
    Boolean(voiceClip) ||
    deterministic.verified;
  if (!hasMeaningfulEvidence) {
    return {
      verified: false,
      aiChecked: false,
      category: normalizePunishmentCategory(reason),
      likelyFakeMic: deterministic.likelyFakeMic,
      summary: deterministic.summary,
    };
  }

  const geminiApiKey = String(
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GOOGLE_GEMINI_API_KEY ||
    ''
  ).trim();

  if (!geminiApiKey) {
    // Fallback cleanly to deterministic check when API key is absent
    return {
      verified: deterministic.verified,
      aiChecked: false,
      category: normalizePunishmentCategory(reason),
      likelyFakeMic: deterministic.likelyFakeMic,
      summary: deterministic.summary,
    };
  }

  const promptText = [
    'You are an impartial, strict voice-chat moderation AI for the JustFun social voice app (mostly Hindi, Hinglish, Urdu, English, and Indian regional language users).',
    'A user submitted a report. Your job is to inspect ONLY the actual evidence below (recent messages, profile text, and optional live voice audio clip from the reported user) and decide if the reported user GENUINELY committed abuse or a severe violation.',
    '',
    'VIOLATION criteria (return verdict = "VIOLATION" ONLY if clear proof exists in the evidence):',
    '- Abusive language / gali-galoj / profanity / slurs / swearing in Hindi, Hinglish, Urdu, English, or regional languages (e.g., MC, BC, BKL, madarchod, bhenchod, chutiya, bhosdike, gandu, randi, harami, fuck, bitch, etc., including creative spellings or spoken abuse in audio).',
    '- Sexual harassment, vulgar sexual remarks, or asking for nudes.',
    '- Violent threats, self-harm encouragement, or severe hate speech.',
    '- Targeted harassment / bullying or spam/poaching links (WhatsApp/Telegram/Instagram phone numbers/links).',
    '',
    'FALSE REPORT PROTECTION (CRITICAL):',
    '- The reporter\'s claim/reason alone is NOT proof.',
    '- Normal friendly conversation, joking without slurs, silence, background music, unclear noise, or innocent nicknames MUST return verdict = "CLEAN".',
    '- Never punish an innocent user when unsure.',
    '',
    `Reporter selected reason: ${String(reason || 'Abuse').slice(0, 80)}`,
    details ? `Reporter note: ${String(details).slice(0, 180)}` : '',
    '',
    'ACTUAL EVIDENCE FROM REPORTED USER:',
    evidenceLines.length > 0 ? evidenceLines.slice(-18).join('\n') : '(No recent text messages)',
    voiceClip ? `\n[VOICE AUDIO ATTACHED: ${voiceClip.durationSec}s of reported user's recent live mic speech — listen carefully for spoken Hindi/Hinglish/English gali-galoj or harassment]` : '',
    '',
    'Reply ONLY with valid JSON (no markdown, no code fences):',
    '{"verdict":"VIOLATION" or "CLEAN","category":"Abuse" or "Harassment" or "Hate Speech" or "Sexual Content" or "Threats" or "Spam","confidence":0.0 to 1.0,"summary":"short 1-sentence factual reason"}',
  ].filter(Boolean).join('\n');

  const parts = [{ text: promptText }];
  if (voiceClip && voiceClip.wavBase64) {
    parts.push({
      inlineData: {
        mimeType: 'audio/wav',
        data: voiceClip.wavBase64,
      },
    });
  }

  const isVertexExpressKey = geminiApiKey.startsWith('AQ.');
  const geminiEndpoint = isVertexExpressKey
    ? `https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiApiKey)}`
    : 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';
  const geminiHeaders = isVertexExpressKey
    ? { 'Content-Type': 'application/json' }
    : { 'Content-Type': 'application/json', 'x-goog-api-key': geminiApiKey };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 18_000);
  try {
    const resp = await fetch(geminiEndpoint, {
      method: 'POST',
      headers: geminiHeaders,
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 180,
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
      signal: controller.signal,
    });
    const json = await resp.json().catch(() => null);
    if (!resp.ok || !json) {
      console.warn('[AIReport] Gemini non-OK:', resp.status, json?.error?.message || '');
      return {
        verified: deterministic.verified,
        aiChecked: false,
        category: normalizePunishmentCategory(reason),
        likelyFakeMic: deterministic.likelyFakeMic,
        summary: deterministic.summary,
      };
    }

    // If Gemini's own safety filter blocked the prompt/response due to extreme profanity/harassment in the evidence -> VIOLATION!
    const blockReason = String(json?.promptFeedback?.blockReason || '').toUpperCase();
    const firstCandidate = Array.isArray(json.candidates) ? json.candidates[0] : null;
    const finishReason = String(firstCandidate?.finishReason || '').toUpperCase();
    if (
      blockReason === 'SAFETY' ||
      finishReason === 'SAFETY' ||
      finishReason === 'PROHIBITED_CONTENT'
    ) {
      return {
        verified: true,
        aiChecked: true,
        category: normalizePunishmentCategory(reason, 'Abuse'),
        likelyFakeMic: false,
        summary: `AI Safety confirmed severe violation (${voiceClip ? 'Voice/Text' : 'Text'} evidence).`,
      };
    }

    const rawOut = (firstCandidate?.content?.parts || [])
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join(' ')
      .trim();

    let parsed = null;
    try {
      const jsonMatch = rawOut.match(/\{[\s\S]*\}/);
      if (jsonMatch) parsed = JSON.parse(jsonMatch[0]);
    } catch (_) {
      parsed = null;
    }

    if (parsed && typeof parsed === 'object') {
      const verdict = String(parsed.verdict || '').trim().toUpperCase();
      const confidence = Number(parsed.confidence ?? 0.85);
      const category = normalizePunishmentCategory(parsed.category, reason);
      const summary = String(parsed.summary || '').trim().slice(0, 200);
      const isConfirmed = verdict === 'VIOLATION' && confidence >= 0.7;
      if (isConfirmed) {
        return {
          verified: true,
          aiChecked: true,
          category,
          likelyFakeMic: false,
          summary: `AI Verified (${category}, ${Math.round(confidence * 100)}%): ${summary || 'Abusive content confirmed'}`,
        };
      }
      // If Gemini says CLEAN, only override if server itself literally caught a blocked profanity attempt in logs
      if (deterministic.verified) {
        return {
          verified: true,
          aiChecked: true,
          category: normalizePunishmentCategory(reason),
          likelyFakeMic: false,
          summary: deterministic.summary,
        };
      }
      return {
        verified: false,
        aiChecked: true,
        category,
        likelyFakeMic: false,
        summary: `AI Reviewed (Clean): ${summary || 'No confirmed abuse found in evidence'}`,
      };
    }

    // Could not parse JSON -> fall back safely to deterministic proof
    return {
      verified: deterministic.verified,
      aiChecked: true,
      category: normalizePunishmentCategory(reason),
      likelyFakeMic: deterministic.likelyFakeMic,
      summary: deterministic.summary,
    };
  } catch (err) {
    console.warn('[AIReport] Gemini error:', err?.message || err);
    return {
      verified: deterministic.verified,
      aiChecked: false,
      category: normalizePunishmentCategory(reason),
      likelyFakeMic: deterministic.likelyFakeMic,
      summary: deterministic.summary,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

const SERVER_PROFANITY_WORDS = new Set([
  'mc', 'bc', 'bkl', 'mkc', 'bsdk', 'bhsdk', 'tmkc', 'fk', 'fuk', 'fck',
  'sex', 'sexy', 'ass', 'cum', 'hoe', 'saala', 'sala', 'sale', 'saale', 'tatti'
]);
const SERVER_PROFANITY_SUBS = [
  'madarchod', 'maderchod', 'bhenchod', 'behenchod', 'bahinchod', 'bhosdike', 'bhosdi', 'bhosda', 'bsdk', 'bhsdk',
  'chutiya', 'chutiye', 'chutya', 'gandu', 'gaandu', 'gaand', 'randi', 'harami', 'haramkhor', 'kamina', 'kamine',
  'kuttiya', 'kutta', 'kutte', 'chinal', 'chinaal', 'bhadwa', 'bhadwe', 'lauda', 'lawda', 'lavda', 'loda', 'lodu', 'lund',
  'chodu', 'chodna', 'choda', 'chudai', 'choot', 'chut', 'jhatu', 'jhant', 'hijda', 'hijra', 'chakka', 'suwar', 'suar', 'dalla',
  'terimaa', 'teribehen', 'makichut', 'bhenkelode', 'nanga', 'nangi', 'nudes', 'nude',
  'motherfucker', 'mofo', 'fuck', 'fucking', 'fucker', 'bitch', 'asshole', 'bastard', 'bullshit',
  'cunt', 'dick', 'cock', 'pussy', 'slut', 'whore', 'boobs', 'porn', 'xvideos', 'xnxx', 'xxx', 'horny', 'rape',
  'मादरचोद', 'बहनचोद', 'भोसड़ी', 'भोसडी', 'चूतिया', 'चूत', 'गांडू', 'रंडी', 'लंड', 'लौड़ा', 'हरामी', 'कमीना', 'चोद', 'भड़वा'
];
const SERVER_OTHER_APP_WORDS = new Set([
  'wp', 'wa', 'ig', 'fb', 'tg', 'yt', 'snap', 'imo', 'moj', 'josh', 'frnd', 'tele', 'messenger'
]);
const SERVER_OTHER_APP_SUBS = [
  'whatsapp', 'watsapp', 'whatsap', 'whtsapp', 'telegram', 'teligram', 'instagram', 'instagrm', 'insta',
  'snapchat', 'facebook', 'sharechat', 'youtube', 'tiktok', 'yalla', 'bigo', 'helloyo', 'chamet',
  'olaparty', 'poppo', 'masti', 'hago', 'tango', 'likee', 'wechat', 'viber', 'skype', 'discord',
  'clubhouse', 'tinder', 'bumble', 'hinge', 'omegle', 'azar', 'eloelo', 'elochat', 'sugo', 'soulchill',
  'weplay', 'starmaker', 'smule', 'chingari', 'roposo', 'uplive', 'kumu', 'kwai', 'twitter', 'threads',
  'व्हाट्सएप', 'व्हाट्सऐप', 'टेलीग्राम', 'इंस्टाग्राम', 'इंस्टा', 'स्नैपचैट', 'फेसबुक', 'यूट्यूब', 'टिकटॉक', 'मस्ती'
];

function checkAbuseOrOtherAppText(text) {
  const raw = String(text || '').trim();
  if (!raw) return { blocked: false, reason: null, snippet: '' };
  // Never run text profanity / other-app regex on encoded Base64 image payloads
  if (
    raw.startsWith('[CHAT_IMAGE_B64:') ||
    raw.startsWith('data:image/') ||
    raw.startsWith('base64://')
  ) {
    return { blocked: false, reason: null, snippet: '' };
  }
  const rawLower = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').toLowerCase();
  const leet = rawLower
    .replace(/[@4]/g, 'a')
    .replace(/3/g, 'e')
    .replace(/[1!]/g, 'i')
    .replace(/0/g, 'o')
    .replace(/[$5]/g, 's')
    .replace(/7/g, 't')
    .replace(/[*_.\-/]/g, ' ');
  const tokens = leet.split(/[^a-z0-9\u0900-\u097F]+/).filter(Boolean);
  const compact = tokens.join('');
  const collapseSingle = (s) => s.replace(/(.)\1+/g, '$1');
  const compactSingle = collapseSingle(compact);

  const hasProfanity =
    tokens.some((t) => SERVER_PROFANITY_WORDS.has(t) || SERVER_PROFANITY_WORDS.has(collapseSingle(t))) ||
    SERVER_PROFANITY_SUBS.some((w) =>
      /[\u0900-\u097F]/.test(w)
        ? rawLower.includes(w)
        : w.length <= 4
          ? tokens.some((t) => t === w || t.startsWith(w) || collapseSingle(t) === collapseSingle(w))
          : compact.includes(w) || compactSingle.includes(collapseSingle(w))
    );
  if (hasProfanity) {
    return { blocked: true, reason: 'PROFANITY_BLOCKED', snippet: raw.slice(0, 80) };
  }

  const hasLinkOrPhone =
    /(https?:\/\/|www\.|t\.me\/|wa\.me\/|bit\.ly\/|youtu\.be\/|discord\.gg\/|[a-z0-9-]+\.(com|in|net|org|co|me|xyz|app|live)(\/|$|\s))/i.test(rawLower) ||
    /(?<!\d)(\+?91[\s-]?)?[6-9]\d{9}(?!\d)/.test(rawLower);
  const hasOtherApp =
    hasLinkOrPhone ||
    tokens.some((t) => SERVER_OTHER_APP_WORDS.has(t) || SERVER_OTHER_APP_WORDS.has(collapseSingle(t))) ||
    SERVER_OTHER_APP_SUBS.some((a) =>
      /[\u0900-\u097F]/.test(a)
        ? rawLower.includes(a)
        : a.length <= 4
          ? tokens.some((t) => t === a || collapseSingle(t) === collapseSingle(a))
          : compact.includes(a) || compactSingle.includes(collapseSingle(a))
    );
  if (hasOtherApp) {
    return { blocked: true, reason: 'OTHER_APP_BLOCKED', snippet: raw.slice(0, 80) };
  }
  return { blocked: false, reason: null, snippet: '' };
}

function recordUserActivity(userId, kind, text, roomId = '') {
  const uid = String(userId || '').trim();
  if (!uid) return;
  const now = Date.now();
  let list = userRecentActivityLog.get(uid);
  if (!list) {
    list = [];
    userRecentActivityLog.set(uid, list);
  }
  list.push({ kind: String(kind || 'TEXT'), text: String(text || '').slice(0, 200), roomId: String(roomId || ''), ts: now });
  const cutoff = now - RESTRICTION_DURATION_MS;
  while (list.length > 40 || (list.length > 0 && list[0].ts < cutoff)) {
    list.shift();
  }
}

function formatRemainingHoursMins(ms) {
  const safeMs = Math.max(0, Number(ms || 0));
  const totalMin = Math.ceil(safeMs / 60000);
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${Math.max(1, mins)}m`;
}

function getActiveRestriction(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return { isRestricted: false, restrictedUntilMs: 0, remainingMs: 0, reason: '', appliedBy: '' };
  const now = Date.now();
  const mem = userRestrictions.get(uid);
  const userObj = users.get(uid);
  const untilMs = Math.max(Number(mem?.restrictedUntilMs || 0), Number(userObj?.restrictedUntilMs || 0));
  const reason = String(mem?.reason || userObj?.restrictionReason || 'Verified policy violation');
  const appliedBy = String(mem?.appliedBy || 'SYSTEM');

  if (untilMs > now) {
    return {
      isRestricted: true,
      restrictedUntilMs: untilMs,
      remainingMs: untilMs - now,
      reason,
      appliedBy,
    };
  }
  // Auto-expire cleanly after 24 hours
  if (mem) userRestrictions.delete(uid);
  if (userObj && Number(userObj.restrictedUntilMs || 0) > 0) {
    userObj.restrictedUntilMs = 0;
    userObj.restrictionReason = '';
    firestoreStore.markUserDirty(uid);
  }
  return { isRestricted: false, restrictedUntilMs: 0, remainingMs: 0, reason: '', appliedBy: '' };
}

function isUserRestricted(userId) {
  return getActiveRestriction(userId).isRestricted;
}

function sendRestrictedActionDenied(ws, userId, actionName = 'Action') {
  const st = getActiveRestriction(userId);
  const rem = formatRemainingHoursMins(st.remainingMs);
  safeSend(ws, {
    type: 'ACCOUNT_RESTRICTED_ACTION',
    userId: String(userId || ''),
    action: actionName,
    restrictedUntilMs: st.restrictedUntilMs,
    remainingMs: st.remainingMs,
    serverNowMs: Date.now(),
    reason: st.reason,
    showPopup: true,
    message: `Your ID(${String(userId || '')}) got restricted due to ${st.reason || 'Abuse'}. Will unrestrict after ${rem}.`,
  });
}

function forceStandUpRestrictedUser(uid) {
  const cleanId = String(uid || '').trim();
  if (!cleanId) return;
  for (const r of rooms.values()) {
    let changed = false;
    const rHostId = String(r.hostId || r.id || '').trim();
    if (rHostId === cleanId && (!r.isHostOnOtherSeat || !r.isHostMuted)) {
      r.isHostOnOtherSeat = true;
      r.isHostMuted = true;
      changed = true;
    }
    if (Array.isArray(r.seats)) {
      r.seats = r.seats.map((seat) => {
        if (seat && String(seat.occupiedUserId || '') === cleanId) {
          changed = true;
          return {
            ...seat,
            occupiedUserId: null,
            occupiedNickname: null,
            occupiedAvatarUri: null,
            occupiedFrameUrl: null,
            occupiedFrameScalePercent: 128,
            isSpeaking: false,
          };
        }
        return seat;
      });
    }
    if (changed) {
      r.updatedAt = Date.now();
      broadcastToRoom(r, buildRoomSnapshot(r));
    }
  }
}

function apply24HourRestriction(targetUserId, reason, evidence = '', appliedBy = 'AI_VERIFIED', hours = RESTRICTION_DEFAULT_HOURS) {
  const uid = String(targetUserId || '').trim();
  if (!uid) return null;
  const now = Date.now();
  const durationMs = Math.max(1, Number(hours || RESTRICTION_DEFAULT_HOURS)) * 60 * 60 * 1000;
  const restrictedUntilMs = now + durationMs;
  const cleanReason = normalizePunishmentCategory(reason, reason);
  userRestrictions.set(uid, {
    restrictedUntilMs,
    reason: cleanReason,
    evidence: String(evidence || '').slice(0, 220),
    appliedBy: String(appliedBy || 'AI_VERIFIED'),
    appliedAtMs: now,
  });
  const u = users.get(uid);
  if (u) {
    u.restrictedUntilMs = restrictedUntilMs;
    u.restrictionReason = cleanReason;
    firestoreStore.markUserDirty(uid);
  }
  forceStandUpRestrictedUser(uid);
  sendToUser(uid, {
    type: 'RESTRICTION_STATUS',
    userId: uid,
    isRestricted: true,
    restrictedUntilMs,
    remainingMs: durationMs,
    serverNowMs: now,
    reason: cleanReason,
    appliedBy,
    showPopup: true,
  });
  pushSystemNotificationToUser(
    uid,
    'Punishment — 24h ID Restriction',
    `Your ID(${uid}) got restricted due to ${cleanReason}. Will unrestrict after ${Math.round(durationMs / 3600000)} hour(s) 0 minute(s). Mic, Room Chat, Photos, and DM are disabled until the restriction ends.`,
    'OK'
  );
  return { userId: uid, restrictedUntilMs, reason: cleanReason };
}

function clearUserRestriction(targetUserId) {
  const uid = String(targetUserId || '').trim();
  if (!uid) return;
  userRestrictions.delete(uid);
  const u = users.get(uid);
  if (u) {
    u.restrictedUntilMs = 0;
    u.restrictionReason = '';
    firestoreStore.markUserDirty(uid);
  }
  sendToUser(uid, {
    type: 'RESTRICTION_STATUS',
    userId: uid,
    isRestricted: false,
    restrictedUntilMs: 0,
    remainingMs: 0,
    reason: '',
  });
  pushSystemNotificationToUser(
    uid,
    '🔓 Restriction Removed',
    'Aapki ID se 24-hour restriction hata di gayi hai. Ab aap sabhi chat room, mic aur features use kar sakte hain.',
    'OK'
  );
}

function verifyReportEvidence(targetUserId, targetRoomId, reason, details) {
  const uid = String(targetUserId || '').trim();
  const now = Date.now();
  const cutoff = now - RESTRICTION_DURATION_MS;
  const recent = (userRecentActivityLog.get(uid) || []).filter((e) => e.ts >= cutoff);

  // 1. Check logged blocked gali-galoch / other-app attempts in last 24h
  const blockedHits = recent.filter((e) => e.kind === 'BLOCKED_VIOLATION');
  if (blockedHits.length > 0) {
    const latest = blockedHits[blockedHits.length - 1];
    return {
      verified: true,
      likelyFakeMic: false,
      summary: `Verified blocked abuse/other-app attempt (${latest.roomId || 'Chat'}): "${latest.text.slice(0, 60)}"`,
    };
  }

  // 2. Scan recent Room Chat & DM messages sent by target user
  for (let i = recent.length - 1; i >= 0; i--) {
    const entry = recent[i];
    if (entry.kind === 'ROOM_CHAT' || entry.kind === 'DM') {
      const chk = checkAbuseOrOtherAppText(entry.text);
      if (chk.blocked) {
        return {
          verified: true,
          likelyFakeMic: false,
          summary: `Verified ${chk.reason} in ${entry.kind}: "${chk.snippet}"`,
        };
      }
    }
  }

  // 3. Scan live messages in reported room from target user
  if (targetRoomId && rooms.has(targetRoomId)) {
    const r = rooms.get(targetRoomId);
    const msgs = Array.isArray(r.messages) ? r.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (String(m.senderId || '') === uid && Number(m.createdAtMs || 0) >= cutoff) {
        const chk = checkAbuseOrOtherAppText(m.message || '');
        if (chk.blocked) {
          return {
            verified: true,
            likelyFakeMic: false,
            summary: `Verified room message abuse: "${chk.snippet}"`,
          };
        }
      }
    }
  }

  // 4. Scan target user's current nickname / bio
  const targetUser = users.get(uid);
  if (targetUser) {
    const nickChk = checkAbuseOrOtherAppText(targetUser.nickname || '');
    if (nickChk.blocked) {
      return { verified: true, likelyFakeMic: false, summary: `Verified abusive nickname: "${nickChk.snippet}"` };
    }
    const bioChk = checkAbuseOrOtherAppText(targetUser.bio || '');
    if (bioChk.blocked) {
      return { verified: true, likelyFakeMic: false, summary: `Verified abusive profile bio: "${bioChk.snippet}"` };
    }
  }

  // 5. No text/profile/violation proof -> NEVER auto-restrict innocent user!
  const reasonLower = `${reason || ''} ${details || ''}`.toLowerCase();
  const isMicReport = reasonLower.includes('mic') || reasonLower.includes('voice') || reasonLower.includes('audio') || reasonLower.includes('abuse') || reasonLower.includes('harass');
  const room = targetRoomId ? rooms.get(targetRoomId) : null;
  const isCurrentlySeated = Boolean(room && Array.isArray(room.seats) && room.seats.some((s) => String(s?.occupiedUserId || '') === uid));
  const lastSpoke = Number(userLastMicSpokeAt.get(uid) || 0);
  const spokeRecently = lastSpoke > 0 && (now - lastSpoke) <= 15 * 60 * 1000;

  if (isMicReport && !isCurrentlySeated && !spokeRecently) {
    return {
      verified: false,
      likelyFakeMic: true,
      summary: 'No abuse proof found & user was NOT on mic recently (Likely fake report — Zero penalty applied)',
    };
  }
  return {
    verified: false,
    likelyFakeMic: false,
    summary: 'No automatic chat/profile/violation proof found — queued for Admin Review (Zero penalty applied)',
  };
}

// Public API for app dynamic catalog
app.get('/api/config/catalog', (req, res) => {
  res.json(buildDynamicCatalogPayload());
});

const EMBEDDED_ADMIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>JustFun — Master Admin Control Panel</title>
  <style>
    :root {
      --bg: #0b0f17;
      --card: #151c28;
      --card-2: #1c2536;
      --border: #28344b;
      --accent: #19cc9d;
      --accent-2: #4e6fff;
      --danger: #ff4d4f;
      --warn: #ffb74d;
      --text: #f3f6fa;
      --muted: #94a3b8;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background: var(--bg); color: var(--text); min-height: 100vh; display: flex; flex-direction: column; }
    header {
      background: var(--card);
      border-bottom: 1px solid var(--border);
      padding: 14px 22px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      position: sticky;
      top: 0;
      z-index: 20;
    }
    .brand { display: flex; align-items: center; gap: 10px; font-size: 18px; font-weight: 800; color: var(--accent); }
    .auth-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    input, select, textarea {
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 9px 12px;
      border-radius: 8px;
      font-size: 13.5px;
      outline: none;
    }
    input:focus, select:focus, textarea:focus { border-color: var(--accent); }
    button {
      background: var(--accent);
      color: #062119;
      border: none;
      padding: 9px 15px;
      border-radius: 8px;
      font-weight: 700;
      font-size: 13px;
      cursor: pointer;
      transition: opacity 0.15s;
    }
    button:hover { opacity: 0.9; }
    button.secondary { background: var(--card-2); color: var(--text); border: 1px solid var(--border); }
    button.danger { background: var(--danger); color: #fff; }
    button.warn { background: var(--warn); color: #1a1200; }
    .layout { display: flex; flex: 1; min-height: 0; }
    nav {
      width: 230px;
      background: var(--card);
      border-right: 1px solid var(--border);
      padding: 14px 10px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .nav-btn {
      text-align: left;
      background: transparent;
      color: var(--muted);
      padding: 11px 14px;
      border-radius: 8px;
      font-size: 13.5px;
      font-weight: 600;
    }
    .nav-btn.active { background: rgba(25, 204, 157, 0.15); color: var(--accent); border: 1px solid rgba(25, 204, 157, 0.35); }
    main { flex: 1; padding: 22px; overflow-y: auto; max-width: 1400px; }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .stat-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
    }
    .stat-label { color: var(--muted); font-size: 12px; margin-bottom: 6px; }
    .stat-val { font-size: 22px; font-weight: 800; color: var(--accent); }
    .panel { display: none; }
    .panel.active { display: block; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px;
      margin-bottom: 18px;
    }
    .card h3 { font-size: 16px; margin-bottom: 12px; color: var(--text); display: flex; align-items: center; justify-content: space-between; }
    .form-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 10px;
      margin-bottom: 12px;
    }
    table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
    th, td { border-bottom: 1px solid var(--border); padding: 10px 8px; text-align: left; vertical-align: middle; }
    th { color: var(--muted); font-weight: 600; }
    .badge {
      display: inline-block;
      padding: 3px 8px;
      border-radius: 99px;
      font-size: 11px;
      font-weight: 700;
    }
    .badge.ok { background: rgba(25, 204, 157, 0.16); color: var(--accent); }
    .badge.ban { background: rgba(255, 77, 79, 0.2); color: var(--danger); }
    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      background: #111827;
      border: 1px solid var(--accent);
      color: var(--text);
      padding: 12px 18px;
      border-radius: 10px;
      font-size: 13.5px;
      font-weight: 600;
      display: none;
      z-index: 100;
      box-shadow: 0 10px 25px rgba(0,0,0,0.45);
    }
    @media (max-width: 820px) {
      .layout { flex-direction: column; }
      nav { width: 100%; display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; border-right: none; border-bottom: 1px solid var(--border); }
      .nav-btn { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-size: 12.5px; padding: 10px 10px; }
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">⚡ JustFun Master Admin Panel (Real-Time API)</div>
    <div class="auth-bar">
      <input type="password" id="adminKey" placeholder="Admin Secret Key" value="justfun-admin-2026" />
      <button onclick="loadAll()">🔄 Sync Live State</button>
    </div>
  </header>

  <div class="layout">
    <nav>
      <button class="nav-btn active" onclick="switchTab('events', this)">🖼️ Popular Banners & Broadcast</button>
      <button class="nav-btn" onclick="switchTab('users', this)">👤 Users, ID & Device Ban</button>
      <button class="nav-btn" onclick="switchTab('wallet', this)">💰 Wallet, Coins & Packs</button>
      <button class="nav-btn" onclick="switchTab('gifts', this)">🎁 Gifts Manager (API)</button>
      <button class="nav-btn" onclick="switchTab('store', this)">🏎️ Store: Frame / Car / Bubble</button>
      <button class="nav-btn" onclick="switchTab('medals', this)">🏅 Medals & Levels</button>
      <button class="nav-btn" onclick="switchTab('rules', this)">🛡️ Invite & Chat Rules</button>
      <button class="nav-btn" onclick="switchTab('rooms', this)">🎤 Live Rooms & Reports</button>
    </nav>

    <main>
      <div class="stats-grid" id="statsGrid">
        <div class="stat-card"><div class="stat-label">Registered Users</div><div class="stat-val" id="stUsers">0</div></div>
        <div class="stat-card"><div class="stat-label">Online Sockets</div><div class="stat-val" id="stOnline">0</div></div>
        <div class="stat-card"><div class="stat-label">Live Voice Rooms</div><div class="stat-val" id="stRooms">0</div></div>
        <div class="stat-card"><div class="stat-label">API Gifts Count</div><div class="stat-val" id="stGifts">0</div></div>
        <div class="stat-card"><div class="stat-label">Banned IDs / Devices</div><div class="stat-val" id="stBanned">0 / 0</div></div>
        <div class="stat-card"><div class="stat-label">24h Restricted IDs</div><div class="stat-val" id="stRestricted" style="color:#ffd166;">0</div></div>
        <div class="stat-card"><div class="stat-label">Unfollowed DM Limit</div><div class="stat-val" id="stDmLimit">5</div></div>
      </div>

      <section class="panel" id="panel-users">
        <div class="card">
          <h3>🔒 Manual 24-Hour ID Ban / Unban (Punishment Popup Mode)</h3>
          <div style="font-size:12px; color:var(--muted); margin-bottom:10px;">
            24h ID Ban lagane par user ko turant Punishment popup aayega — mic seat, room chat, photo aur personal DM 24 ghante tak band ho jayega. Unban karte hi turant unlock ho jayega!
          </div>
          <div class="form-grid">
            <input id="restrictUserId" placeholder="8-Digit User ID (e.g. 12345678)" />
            <select id="restrictReason">
              <option value="Abuse" selected>Reason: Abuse</option>
              <option value="Harassment">Reason: Harassment</option>
              <option value="Hate Speech">Reason: Hate Speech</option>
              <option value="Sexual Content">Reason: Sexual Content</option>
              <option value="Threats">Reason: Threats</option>
              <option value="Spam">Reason: Spam</option>
            </select>
            <select id="restrictHours">
              <option value="24" selected>Duration: 24 Hours</option>
              <option value="1">Duration: 1 Hour</option>
              <option value="6">Duration: 6 Hours</option>
              <option value="12">Duration: 12 Hours</option>
              <option value="48">Duration: 48 Hours</option>
              <option value="72">Duration: 72 Hours</option>
            </select>
            <button class="warn" onclick="manualRestrictUser(true)">🔒 24h ID Ban</button>
            <button class="secondary" onclick="manualRestrictUser(false)">🔓 24h ID Unban</button>
          </div>
        </div>

        <div class="card">
          <h3>🚫 Quick Permanent Ban / Unban User ID or Hardware Phone Device</h3>
          <div class="form-grid">
            <input id="banUserId" placeholder="8-Digit User ID (e.g. 12345678)" />
            <input id="banReason" placeholder="Ban Reason (e.g. Fraud / Abuse)" value="Violated community rules" />
            <button class="danger" onclick="banUser(true)">🚫 Perm Ban ID</button>
            <button class="secondary" onclick="banUser(false)">✅ Unban User ID</button>
          </div>
          <div class="form-grid">
            <input id="banDeviceTarget" placeholder="User ID or Device Key to Hardware-Ban" />
            <button class="danger" onclick="banDevice(true)">📱 Ban Full Phone (Device)</button>
            <button class="secondary" onclick="banDevice(false)">🔓 Unban Phone Device</button>
            <button class="warn" onclick="resetDeviceSlots()">🔄 Reset Phone 3-ID Limit</button>
          </div>
        </div>

        <div class="card">
          <h3>👥 All Users (Real-Time)</h3>
          <div style="overflow-x:auto;">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Nickname</th>
                  <th>Status</th>
                  <th>Lv / Charm</th>
                  <th>Coins / Diamonds</th>
                  <th>Device Keys</th>
                  <th>Quick Actions</th>
                </tr>
              </thead>
              <tbody id="usersTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section class="panel" id="panel-wallet">
        <div class="card">
          <h3>💰 Add / Deduct / Set User Coins &amp; Diamonds (Live Real-Time Sync)</h3>
          <div style="display:flex; gap:8px; flex-wrap:wrap; margin-bottom:12px;">
            <button type="button" id="walModeAdd" onclick="setWalletMode('ADD')" style="background:#19cc9d; color:#062119;">➕ Add Coins (Badhao)</button>
            <button type="button" id="walModeDeduct" class="secondary" onclick="setWalletMode('DEDUCT')">➖ Deduct Coins (Kam Karo)</button>
            <button type="button" id="walModeSet" class="secondary" onclick="setWalletMode('SET')">🎯 Set Exact Coins</button>
          </div>
          <div class="form-grid">
            <input id="walUserId" placeholder="8-Digit User ID (e.g. 12345678)" oninput="onWalletInputChanged()" />
            <input id="walCoinsAmount" type="number" min="0" placeholder="Coins Amount (e.g. 50000)" value="100000" oninput="updateWalletPreview()" />
            <input id="walDiamondsDelta" type="number" placeholder="Diamonds (+Add / -Deduct, optional)" value="0" oninput="updateWalletPreview()" />
            <input id="walNote" placeholder="Reason / Note" value="Admin Wallet Adjustment" />
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:12px; align-items:center;">
            <span style="font-size:12px; color:var(--muted);">Quick Amount:</span>
            <button type="button" class="secondary" style="padding:5px 10px; font-size:12px;" onclick="setQuickCoinAmount(1000)">1K</button>
            <button type="button" class="secondary" style="padding:5px 10px; font-size:12px;" onclick="setQuickCoinAmount(5000)">5K</button>
            <button type="button" class="secondary" style="padding:5px 10px; font-size:12px;" onclick="setQuickCoinAmount(10000)">10K</button>
            <button type="button" class="secondary" style="padding:5px 10px; font-size:12px;" onclick="setQuickCoinAmount(50000)">50K</button>
            <button type="button" class="secondary" style="padding:5px 10px; font-size:12px;" onclick="setQuickCoinAmount(100000)">1L</button>
            <button type="button" class="secondary" style="padding:5px 10px; font-size:12px;" onclick="setQuickCoinAmount(500000)">5L</button>
            <button type="button" class="secondary" style="padding:5px 10px; font-size:12px;" onclick="setQuickCoinAmount(1000000)">10L</button>
            <button type="button" class="secondary" style="padding:5px 10px; font-size:12px;" onclick="setQuickCoinAmount(0)">0</button>
          </div>
          <div id="walLivePreview" style="background:rgba(255,255,255,0.04); border:1px solid var(--border); border-radius:10px; padding:10px 12px; font-size:13px; color:var(--muted); margin-bottom:12px;">
            Enter an 8-Digit User ID above (ya All Users tab me ➕ / ➖ Coins click karein) to see live current balance &amp; preview.
          </div>
          <button id="walApplyBtn" onclick="adjustWallet()">➕ Add Coins Now</button>
        </div>

        <div class="card">
          <h3>📜 Recent Admin Coin Adjustments</h3>
          <div style="overflow-x:auto;">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>User</th>
                  <th>Action</th>
                  <th>Before → After</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody id="walletAuditTableBody"></tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <h3>💎 Edit Wallet Recharge Packs (API Synced)</h3>
          <div class="form-grid">
            <input id="packId" placeholder="Pack ID (p1, p2, p3, p4)" value="p1" />
            <input id="packCoins" type="number" placeholder="Coins Amount" value="800000" />
            <input id="packInr" type="number" placeholder="Price (INR ₹)" value="100" />
            <button onclick="saveRechargePack()">💾 Update Recharge Pack</button>
          </div>
          <div id="packsPreview" style="color:var(--muted); font-size:13px; margin-top:8px;"></div>
        </div>
      </section>

      <section class="panel" id="panel-gifts">
        <div class="card" style="border-color: rgba(25,204,157,0.45); background: linear-gradient(145deg, #151c28, #13222d);">
          <h3>🎬 Upload New MP4 Gift (Phone / PC Gallery → Cloudinary & Firestore)</h3>
          <div class="form-grid">
            <input id="mp4GiftName" placeholder="Gift Name (e.g. Royal Dragon)" />
            <input id="mp4GiftPrice" type="number" min="1" placeholder="Price in Coins (Int, e.g. 5000)" />
            <select id="mp4GiftCategory">
              <option value="Gifts">Gifts</option>
              <option value="Customized">Customized</option>
              <option value="Lucky">Lucky</option>
              <option value="Popular">Popular</option>
              <option value="Luxury">Luxury</option>
              <option value="CP">CP</option>
            </select>
            <input id="mp4GiftTag" placeholder="Badge Tag (MP4 / HOT / VIP)" value="MP4" />
          </div>

          <div style="display:flex; flex-wrap:wrap; gap:12px; margin-bottom:14px;">
            <div style="flex:1; min-width:240px; background:var(--bg); border:1px solid var(--border); border-radius:12px; padding:12px;">
              <input type="file" id="mp4VideoFile" accept="video/mp4" style="display:none;" onchange="onMp4VideoSelected(this)" />
              <button type="button" id="btnSelectMp4Video" onclick="document.getElementById('mp4VideoFile').click()" style="width:100%; background:#1f3348; color:#4de8c0; border:1px solid #19cc9d;">
                🎥 Select MP4 Video
              </button>
              <div id="mp4VideoFileName" style="margin-top:8px; font-size:12px; color:var(--muted); word-break:break-all;">
                No MP4 video selected yet (MIME: video/mp4)
              </div>
            </div>

            <div style="flex:1; min-width:240px; background:var(--bg); border:1px solid var(--border); border-radius:12px; padding:12px; display:flex; align-items:center; gap:12px;">
              <img id="mp4ThumbPreview" src="" alt="" style="display:none; width:48px; height:48px; object-fit:cover; border-radius:10px; border:1px solid var(--gold); flex-shrink:0;" />
              <div style="flex:1; min-width:0;">
                <input type="file" id="mp4ThumbFile" accept="image/*" style="display:none;" onchange="onMp4ThumbSelected(this)" />
                <button type="button" id="btnSelectThumbIcon" onclick="document.getElementById('mp4ThumbFile').click()" style="width:100%; background:#2b2618; color:#ffc83d; border:1px solid #ffc83d;">
                  🖼️ Select Thumbnail Icon
                </button>
                <div id="mp4ThumbFileName" style="margin-top:8px; font-size:12px; color:var(--muted); word-break:break-all;">
                  No thumbnail icon selected yet (image/*)
                </div>
              </div>
            </div>
          </div>

          <div id="mp4ProgressWrap" style="display:none; margin-bottom:14px; background:var(--bg); border:1px solid var(--border); border-radius:12px; padding:12px;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; font-size:13px;">
              <span id="mp4ProgressStage" style="color:#d6ddf7; font-weight:600;">Preparing upload...</span>
              <span id="mp4ProgressPct" style="color:var(--accent); font-weight:800;">0%</span>
            </div>
            <div style="width:100%; height:10px; background:#1c2536; border-radius:8px; overflow:hidden;">
              <div id="mp4ProgressFill" style="width:0%; height:100%; background:linear-gradient(90deg, #19cc9d, #4e6fff); transition:width 0.15s ease;"></div>
            </div>
          </div>

          <button type="button" id="btnUploadSaveMp4Gift" onclick="uploadAndSaveMp4Gift()" style="width:100%; padding:13px 18px; font-size:15px;">
            ☁️ Upload &amp; Save Gift
          </button>
        </div>

        <div class="card">
          <h3>🎁 Add or Update Gift via API (Loads Directly in App Without APK Update)</h3>
          <div class="form-grid">
            <input id="giftId" placeholder="Gift ID (e.g. g_dragon)" />
            <input id="giftName" placeholder="Gift Name (e.g. Golden Dragon)" />
            <input id="giftPrice" type="number" placeholder="Price in Coins (e.g. 5000)" />
            <select id="giftCategory">
              <option value="Popular">Popular</option>
              <option value="Luxury">Luxury</option>
              <option value="Privilege">Privilege</option>
              <option value="CP">CP</option>
            </select>
            <input id="giftTag" placeholder="Tag (HOT / LUXURY / VIP)" value="HOT" />
            <input id="giftIcon" placeholder="Emoji (🌹) OR Image URL (https://...)" value="🐉" />
            <input id="giftAnimUrl" placeholder="Full-Screen GIF/WebP/PNG URL (Optional)" />
            <input id="giftDuration" type="number" step="0.5" placeholder="Duration Sec (e.g. 4.0)" value="3.5" />
            <button onclick="saveGift()">➕ Save / Update Gift</button>
          </div>
        </div>

        <div class="card">
          <h3>📦 Active API Gifts Catalog</h3>
          <div style="overflow-x:auto;">
            <table>
              <thead>
                <tr><th>ID</th><th>Icon</th><th>Name</th><th>Category / Tag</th><th>Coins</th><th>Animation URL</th><th>Action</th></tr>
              </thead>
              <tbody id="giftsTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section class="panel" id="panel-store">
        <div class="card">
          <h3>🎁 Grant VIP Frame / Entry Car / Bubble / Special ID to User</h3>
          <div class="form-grid">
            <input id="grantUserId" placeholder="8-Digit User ID" />
            <select id="grantItemId"></select>
            <input id="grantDays" type="number" placeholder="Validity Days (e.g. 7, 15, 30)" value="30" />
            <button onclick="grantStoreItem()">🚀 Grant & Equip Item Live</button>
          </div>
        </div>

        <div class="card">
          <h3>🏎️ Add or Update Store Catalog Item (Frame / Vehicle / Bubble / Mic Wave / Special ID)</h3>
          <div class="form-grid">
            <input id="stItemId" placeholder="Item ID (e.g. f_royal_king)" />
            <input id="stItemName" placeholder="Item Name (e.g. Royal King Frame)" />
            <input id="stItemSub" placeholder="Subtitle / Effect Note" />
            <select id="stItemCat">
              <option value="FRAME">FRAME (Avatar Frame)</option>
              <option value="VEHICLE">VEHICLE (Entry Car)</option>
              <option value="BUBBLE">BUBBLE (Chat Bubble)</option>
              <option value="MIC_WAVE">MIC_WAVE (Mic Wave)</option>
              <option value="SPECIAL_ID">SPECIAL_ID (VIP ID)</option>
            </select>
            <input id="stItemPrice" type="number" placeholder="7-Day Base Price (Coins)" value="12000" />
            <select id="stItemStars">
              <option value="1">1 Star ★</option>
              <option value="2">2 Stars ★★</option>
              <option value="3" selected>3 Stars ★★★</option>
            </select>
            <input id="stItemIconUrl" placeholder="Custom Image/GIF URL (https://...)" />
            <input id="stSpecialIdNum" placeholder="Special ID Number (if SPECIAL_ID)" />
            <button onclick="saveStoreCatalogItem()">💾 Save Store Item</button>
          </div>
          <div style="overflow-x:auto;">
            <table>
              <thead>
                <tr><th>ID</th><th>Name</th><th>Category</th><th>7-Day Price</th><th>Image URL</th><th>Action</th></tr>
              </thead>
              <tbody id="storeTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section class="panel" id="panel-medals">
        <div class="card">
          <h3>🏅 Set User Level / EXP or Grant Medal to User ID</h3>
          <div class="form-grid">
            <input id="medUserId" placeholder="8-Digit User ID" />
            <input id="medLevel" type="number" placeholder="New Level (e.g. 25, leave blank to skip)" />
            <input id="medIdToGrant" placeholder="Medal ID (e.g. ach_greedy_king, m_superstar)" />
            <button onclick="updateUserMedalAndLevel()">⚡ Update Level / Unlock Medal</button>
          </div>
        </div>

        <div class="card">
          <h3>🎖️ Add or Update Gift-Linked Star Medal (1★ to 4★ Real-Time Sync)</h3>
          <div class="form-grid">
            <input id="newMedalId" placeholder="Medal ID (e.g. g_ferris_star)" />
            <input id="newMedalName" placeholder="Medal Title (e.g. Ferris Wheel Star)" />
            <select id="newMedalCat">
              <option value="GIFT">GIFT (Gift-Linked)</option>
              <option value="ACHIEVEMENT">ACHIEVEMENT (Total Coins)</option>
              <option value="ACTIVITY">ACTIVITY</option>
            </select>
            <select id="newMedalLinkType">
              <option value="SPECIFIC_GIFT">Specific Gift (By Gift ID / Name)</option>
              <option value="ALL_GIFTS_COINS">Total Gift Coins Sent (All Gifts)</option>
            </select>
            <input id="newMedalGiftId" placeholder="Linked Gift ID (e.g. g_ferris) or blank" />
            <input id="newMedalGiftName" placeholder="Linked Gift Name (e.g. Ferris Wheel)" />
            <input id="newMedalStar1" type="number" value="1000000" placeholder="1★ Coins (e.g. 10,00,000)" />
            <input id="newMedalStar2" type="number" value="5000000" placeholder="2★ Coins (e.g. 50,00,000)" />
            <input id="newMedalStar3" type="number" value="10000000" placeholder="3★ Coins (e.g. 1,00,00,000)" />
            <input id="newMedalStar4" type="number" value="50000000" placeholder="4★ Coins (e.g. 5,00,00,000)" />
            <input id="newMedalDesc" placeholder="Description" value="Send linked gift in voice rooms to upgrade 1★ to 4★" />
            <input id="newMedalIconUrl" placeholder="Medal Icon URL (https://...)" />
            <button onclick="saveCustomMedal()">➕ Save / Update Gift-Linked Medal</button>
          </div>
          <div id="customMedalsPreview" style="color:var(--muted); font-size:13px; margin-top:8px;"></div>
        </div>
      </section>

      <section class="panel active" id="panel-events">
        <div class="card">
          <h3>📢 Send Real-Time Notification / Customer Service Message</h3>
          <div class="form-grid">
            <input id="bcTargetUserId" placeholder="Target User ID (Leave blank for ALL users)" />
            <input id="bcTitle" placeholder="Notification Title" value="🎉 Official JustFun Reward Event!" />
            <input id="bcContent" placeholder="Message Content" value="Join live voice rooms tonight at 9 PM for double Lucky Box rewards!" />
            <select id="bcChannel">
              <option value="NOTIFICATION">System Notification + Customer Service</option>
              <option value="CUSTOMER_SERVICE">Customer Service Chat Only</option>
            </select>
            <button onclick="sendBroadcast()">📣 Send Live Broadcast</button>
          </div>
        </div>

        <div class="card" style="border-color: rgba(25,204,157,0.45); background: linear-gradient(145deg, #151c28, #13222d);">
          <h3>🖼️ Live Popular Tab Banner Carousel Manager (Auto-Slides + Opens Screen or WebView on Tap)</h3>
          <input type="hidden" id="evEditId" value="" />
          <div class="form-grid">
            <input id="evTitle" placeholder="Banner / Event Title (e.g. Recharge Bonus)" />
            <input id="evSubtitle" placeholder="Banner Subtitle / Rules Description" />
            <select id="evActionType">
              <option value="WEBVIEW">🌐 Open In-App WebView / Event Landing Page</option>
              <option value="WALLET">💰 Open Wallet Screen (Coins &amp; Recharge)</option>
              <option value="INVITE">🎁 Open Invite Friends Screen (Refer &amp; Earn)</option>
              <option value="STORE">🏎️ Open Store Screen (Frames, Cars &amp; Bubbles)</option>
              <option value="MY_ITEMS">🎒 Open My Items / Backpack Screen</option>
              <option value="LEVEL">👑 Open Level &amp; EXP Privileges Screen</option>
              <option value="MEDAL">🏅 Open Medals Wall Screen</option>
              <option value="CUSTOMER_SERVICE">💬 Open Official Customer Service Chat</option>
              <option value="ROOM">🎤 Join Target Voice Room Directly</option>
              <option value="FEEDBACK">📝 Open Feedback &amp; Report Screen</option>
            </select>
            <input id="evWebUrl" placeholder="In-App WebView Link URL (if WebView selected, e.g. https://...)" />
            <input id="evTargetRoomId" placeholder="Target Voice Room ID (if Join Room selected)" />
            <input id="evSortOrder" type="number" min="1" value="1" placeholder="Slide Order (1, 2, 3...)" />
          </div>

          <div style="display:flex; flex-wrap:wrap; gap:12px; margin-bottom:14px; align-items:center;">
            <div style="flex:1; min-width:250px; background:var(--bg); border:1px solid var(--border); border-radius:12px; padding:12px; display:flex; align-items:center; gap:12px;">
              <img id="evBannerPreview" src="" alt="" style="display:none; width:110px; height:42px; object-fit:cover; border-radius:8px; border:1px solid var(--accent); flex-shrink:0;" />
              <div style="flex:1; min-width:0;">
                <input type="file" id="evBannerFile" accept="image/*" style="display:none;" onchange="onBannerFileSelected(this)" />
                <button type="button" onclick="document.getElementById('evBannerFile').click()" style="width:100%; background:#1f3348; color:#4de8c0; border:1px solid #19cc9d;">
                  🖼️ Upload Banner Photo from Phone / PC Gallery
                </button>
                <div id="evBannerFileName" style="margin-top:6px; font-size:12px; color:var(--muted); word-break:break-all;">
                  No gallery image selected
                </div>
              </div>
            </div>
            <div style="flex:1; min-width:240px;">
              <input id="evBannerUrl" placeholder="OR Paste Direct Banner Image URL (https://...)" style="width:100%;" oninput="onBannerUrlTyped(this.value)" />
            </div>
          </div>

          <div style="display:flex; gap:10px; flex-wrap:wrap;">
            <button id="btnPublishBanner" onclick="addEventBanner()" style="flex:1; min-width:220px; padding:12px 18px; font-size:14.5px;">
              🚀 Upload &amp; Publish Live Banner
            </button>
            <button id="btnCancelBannerEdit" class="secondary" onclick="resetBannerForm()" style="display:none;">
              ✖ Cancel Edit
            </button>
            <button class="danger" onclick="deleteAllEventBanners()">
              🗑️ Delete All Banners
            </button>
          </div>

          <div style="overflow-x:auto; margin-top:16px;">
            <table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Banner Preview</th>
                  <th>Title &amp; Description</th>
                  <th>Click Target / Action</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody id="eventsTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section class="panel" id="panel-rules">
        <div class="card">
          <h3>🛡️ Global App Rules, Invite Rewards & Anti-Cheat Settings</h3>
          <div class="form-grid">
            <div>
              <label class="stat-label">Max Messages Without Mutual Follow</label>
              <input id="ruleDmLimit" type="number" value="5" style="width:100%" />
            </div>
            <div>
              <label class="stat-label">Max Accounts Per Phone (Device Limit)</label>
              <input id="ruleMaxAccounts" type="number" value="3" style="width:100%" />
            </div>
            <div>
              <label class="stat-label">Invite Day-1 Reward (Coins)</label>
              <input id="ruleInvDay1" type="number" value="50000" style="width:100%" />
            </div>
            <div>
              <label class="stat-label">Invite Day-3 Reward (Coins)</label>
              <input id="ruleInvDay3" type="number" value="150000" style="width:100%" />
            </div>
            <div>
              <label class="stat-label">Invited Friend Welcome Bonus (Coins)</label>
              <input id="ruleInvWelcome" type="number" value="250000" style="width:100%" />
            </div>
            <div>
              <label class="stat-label">Daily Check-In Reward (Coins)</label>
              <input id="ruleCheckInCoins" type="number" value="10" style="width:100%" />
            </div>
          </div>
          <button onclick="saveGlobalRules()">💾 Save & Broadcast Rules Live</button>
        </div>
      </section>

      <section class="panel" id="panel-rooms">
        <div class="card">
          <h3>🎤 Active Voice Party Rooms</h3>
          <div style="overflow-x:auto;">
            <table>
              <thead><tr><th>Room ID</th><th>Title</th><th>Host</th><th>Online</th><th>Official</th><th>Actions</th></tr></thead>
              <tbody id="roomsTableBody"></tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <h3>🚩 User Reports & Feedback Tickets</h3>
          <div style="overflow-x:auto;">
            <table>
              <thead><tr><th>Type</th><th>From User</th><th>Target / Proof</th><th>Reason / Evidence</th><th>Time</th><th>Admin Actions</th></tr></thead>
              <tbody id="reportsTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>
    </main>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    function getSecret() {
      const el = document.getElementById('adminKey');
      return el ? el.value.trim() : 'justfun-admin-2026';
    }
    var secret = 'justfun-admin-2026';

    function showToast(msg, isErr = false) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.style.borderColor = isErr ? '#ff4d4f' : '#19cc9d';
      el.style.display = 'block';
      clearTimeout(window._toastTimer);
      window._toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3200);
    }

    function switchTab(id, btn) {
      document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
      document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
      document.getElementById('panel-' + id).classList.add('active');
      if (btn) btn.classList.add('active');
    }

    async function api(path, method = 'GET', body = null) {
      const key = getSecret();
      secret = key;
      const opts = {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-admin-key': key,
          'x-admin-secret': key
        }
      };
      if (body) opts.body = JSON.stringify(body);
      const res = await fetch(path, opts);
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'Request failed');
      return data;
    }

    async function loadAll() {
      try {
        const d = await api('/api/admin/overview');
        document.getElementById('stUsers').textContent = d.stats.totalUsers;
        document.getElementById('stOnline').textContent = d.stats.onlineUsers;
        document.getElementById('stRooms').textContent = d.stats.liveRoomsCount;
        document.getElementById('stGifts').textContent = d.gifts.length;
        document.getElementById('stBanned').textContent = d.stats.bannedUsersCount + ' / ' + d.stats.bannedDevicesCount;
        const stRestrEl = document.getElementById('stRestricted');
        if (stRestrEl) stRestrEl.textContent = String(d.stats.restrictedUsersCount || 0);
        document.getElementById('stDmLimit').textContent = d.rules.maxUnfollowedDmMessages;

        document.getElementById('ruleDmLimit').value = d.rules.maxUnfollowedDmMessages;
        document.getElementById('ruleMaxAccounts').value = d.rules.maxAccountsPerDevice;
        document.getElementById('ruleInvDay1').value = d.rules.inviteDay1Coins;
        document.getElementById('ruleInvDay3').value = d.rules.inviteDay3Coins;
        document.getElementById('ruleInvWelcome').value = d.rules.inviteFriendWelcomeCoins;
        document.getElementById('ruleCheckInCoins').value = d.rules.dailyCheckInCoins;

        window._loadedUsers = d.users || [];
        renderUsersTable();

        const auditBody = document.getElementById('walletAuditTableBody');
        if (auditBody) {
          auditBody.innerHTML = (d.walletAuditLog || []).map(a => {
            const sign = a.coinsDelta > 0 ? '+' : '';
            const badgeCls = a.coinsDelta > 0 ? 'ok' : (a.coinsDelta < 0 ? 'ban' : '');
            return '<tr>' +
              '<td style="font-size:11px;color:var(--muted);">' + new Date(a.createdAt || Date.now()).toLocaleString() + '</td>' +
              '<td><b>' + (a.nickname || 'User') + '</b> (' + a.userId + ')</td>' +
              '<td><span class="badge ' + badgeCls + '">' + a.mode + ' ' + sign + Number(a.coinsDelta || 0).toLocaleString() + ' 🪙</span></td>' +
              '<td>🪙 ' + Number(a.previousCoins || 0).toLocaleString() + ' → <b>' + Number(a.nextCoins || 0).toLocaleString() + '</b></td>' +
              '<td style="font-size:12px;color:var(--muted);">' + (a.title || '-') + '</td>' +
            '</tr>';
          }).join('') || '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:14px;">No coin adjustments yet.</td></tr>';
        }
        updateWalletPreview();

        document.getElementById('packsPreview').innerHTML = Object.entries(d.rechargePacks || {})
          .map(([k, v]) => '<b>' + k + '</b>: ' + Number(v.coins).toLocaleString() + ' Coins (₹' + v.priceInr + ')')
          .join(' &nbsp;|&nbsp; ');

        window._cachedCatalogData = { gifts: d.gifts || [], storeCatalog: d.storeCatalog || [], customMedals: d.customMedals || [] };
        const gBody = document.getElementById('giftsTableBody');
        gBody.innerHTML = d.gifts.map(g => '<tr>' +
          '<td><b>' + g.id + '</b></td>' +
          '<td style="font-size:20px;">' + (g.icon && g.icon.startsWith('http') ? '<img src="' + g.icon + '" style="width:28px;height:28px;border-radius:6px;object-fit:cover;"/>' : (g.icon || '🎁')) + '</td>' +
          '<td>' + g.name + '</td>' +
          '<td>' + g.category + ' <span class="badge ok">' + (g.tag || 'HOT') + '</span></td>' +
          '<td>🪙 ' + Number(g.priceCoins).toLocaleString() + '</td>' +
          '<td style="font-size:11px; color:var(--muted); max-width:200px; overflow:hidden; text-overflow:ellipsis;">' + (g.animationUrl || 'Built-in') + '</td>' +
          '<td>' +
            '<button class="secondary" style="padding:5px 9px; font-size:11px; margin-right:4px;" onclick="editGift(\\'' + g.id + '\\')">Edit</button>' +
            '<button class="danger" style="padding:5px 9px; font-size:11px;" onclick="deleteGift(\\'' + g.id + '\\')">Delete</button>' +
          '</td>' +
        '</tr>').join('');

        const grantSel = document.getElementById('grantItemId');
        grantSel.innerHTML = d.storeCatalog.map(item => '<option value="' + item.id + '">[' + item.category + '] ' + item.name + ' (' + item.id + ')</option>').join('');
        document.getElementById('storeTableBody').innerHTML = d.storeCatalog.map(item => '<tr>' +
          '<td><b>' + item.id + '</b></td>' +
          '<td>' + item.name + '</td>' +
          '<td><span class="badge ok">' + item.category + '</span></td>' +
          '<td>🪙 ' + Number(item.basePrice7Days).toLocaleString() + '</td>' +
          '<td style="font-size:11px; color:var(--muted);">' + (item.iconUrl ? '<img src="' + item.iconUrl + '" style="width:24px;height:24px;border-radius:4px;vertical-align:middle;margin-right:4px;object-fit:cover;"/>URL' : 'Built-in') + '</td>' +
          '<td>' +
            '<button class="secondary" style="padding:5px 9px; font-size:11px; margin-right:4px;" onclick="editStoreItem(\\'' + item.id + '\\')">Edit</button>' +
            '<button class="danger" style="padding:5px 9px; font-size:11px;" onclick="deleteStoreItem(\\'' + item.id + '\\')">Remove</button>' +
          '</td>' +
        '</tr>').join('');

        document.getElementById('customMedalsPreview').innerHTML = (d.customMedals || [])
          .map(m => '<span class="badge ok" style="margin:4px 6px 4px 0; display:inline-flex; align-items:center; gap:6px;">🏅 ' + m.id + ': ' + m.name + ' (' + (m.linkedGiftName ? ('Gift: ' + m.linkedGiftName) : (m.category || 'ACHIEVEMENT')) + ' | 1★:' + ((m.starThresholds && m.starThresholds[0]) || m.targetProgress || 1000000).toLocaleString() + ') <a href="#" style="color:#ff8a80; text-decoration:none; font-weight:800;" onclick="deleteCustomMedal(\\'' + m.id + '\\');return false;">✕</a></span>').join('') || 'No custom medals added yet.';

        window._loadedEvents = d.events || [];
        const actionLabels = {
          WALLET: '💰 Opens Wallet Screen',
          INVITE: '🎁 Opens Invite Friends Screen',
          STORE: '🏎️ Opens Store Screen',
          MY_ITEMS: '🎒 Opens My Items Screen',
          LEVEL: '👑 Opens Level Screen',
          MEDAL: '🏅 Opens Medals Screen',
          CUSTOMER_SERVICE: '💬 Opens Customer Service Chat',
          ROOM: '🎤 Joins Voice Room',
          FEEDBACK: '📝 Opens Feedback Screen',
          WEBVIEW: '🌐 Opens In-App WebView'
        };
        document.getElementById('eventsTableBody').innerHTML = (d.events || []).map(function(ev, idx) {
          const isActive = ev.active !== false;
          const act = String(ev.actionType || 'WEBVIEW').toUpperCase();
          const cleanImg = String(ev.bannerUrl || '').split('#jfmeta=')[0];
          const thumbHtml = cleanImg
            ? '<img src="' + cleanImg + '" style="width:124px;height:46px;object-fit:cover;border-radius:8px;border:1px solid var(--border);" />'
            : '<span style="font-size:11px;color:var(--muted);">Default Banner</span>';
          let clickInfo = '';
          if (act !== 'WEBVIEW') {
            clickInfo = '<span class="badge ok" style="font-size:11.5px;">' + (actionLabels[act] || act) + (act === 'ROOM' && ev.targetRoomId ? ' (#' + ev.targetRoomId + ')' : '') + '</span>';
          } else if (ev.webUrl) {
            clickInfo = '<a href="' + ev.webUrl + '" target="_blank" style="color:var(--accent);font-size:12px;word-break:break-all;">🌐 ' + ev.webUrl + '</a>';
          } else {
            clickInfo = '<span style="font-size:12px;color:var(--muted);">📄 Built-in Event WebView' + (ev.targetRoomId ? ' (Room: ' + ev.targetRoomId + ')' : '') + '</span>';
          }
          return '<tr>' +
            '<td><b>#' + (ev.sortOrder || (idx + 1)) + '</b></td>' +
            '<td>' + thumbHtml + '</td>' +
            '<td><b>' + (ev.title || '-') + '</b><div style="font-size:11.5px;color:var(--muted);max-width:260px;margin-top:2px;">' + (ev.subtitle || '') + '</div></td>' +
            '<td>' + clickInfo + '</td>' +
            '<td><span class="badge ' + (isActive ? 'ok' : 'ban') + '">' + (isActive ? 'LIVE' : 'PAUSED') + '</span></td>' +
            '<td><div style="display:flex;gap:6px;flex-wrap:wrap;">' +
              '<button class="secondary" style="padding:5px 9px; font-size:11px;" onclick="toggleEventBanner(\\'' + ev.id + '\\', ' + (!isActive) + ')">' + (isActive ? '⏸️ Pause' : '▶️ Live') + '</button>' +
              '<button class="secondary" style="padding:5px 9px; font-size:11px;" onclick="editEventBanner(\\'' + ev.id + '\\')">✏️ Edit</button>' +
              '<button class="danger" style="padding:5px 9px; font-size:11px;" onclick="deleteEvent(\\'' + ev.id + '\\')">🗑️ Delete</button>' +
            '</div></td></tr>';
        }).join('') || '<tr><td colspan="6" style="text-align:center;color:var(--muted);padding:18px;">No custom banners published yet. Upload a banner above to push it live!</td></tr>';

        document.getElementById('roomsTableBody').innerHTML = (d.rooms || []).map(r => '<tr>' +
          '<td><b>' + r.id + '</b></td>' +
          '<td>' + r.title + '</td>' +
          '<td>' + r.hostName + ' (' + r.hostId + ')</td>' +
          '<td>🔥 ' + r.onlineCount + '</td>' +
          '<td>' + (r.isOfficial ? '<span class="badge ok">OFFICIAL</span>' : '-') + '</td>' +
          '<td>' +
            '<button class="secondary" style="padding:5px 9px; font-size:11px; margin-right:4px;" onclick="toggleOfficialRoom(\\'' + r.id + '\\', ' + (!r.isOfficial) + ')">' + (r.isOfficial ? 'Unpin' : 'Pin Official') + '</button>' +
            '<button class="danger" style="padding:5px 9px; font-size:11px;" onclick="closeRoom(\\'' + r.id + '\\')">Close Room</button>' +
          '</td></tr>'
        ).join('');

        const repRows = [
          ...(d.reports || []).map(r => ({
            type: 'REPORT',
            id: r.id || '',
            from: r.reporterId,
            target: r.targetUserId || r.targetRoomId,
            targetUserId: r.targetUserId || '',
            proofStatus: r.proofStatus || 'NEEDS_REVIEW',
            status: r.status || 'PENDING_REVIEW',
            text: (r.reason || 'Report') + (r.details ? ': ' + r.details : '') + (r.proofDetails ? ' | ' + r.proofDetails : ''),
            ts: r.createdAt
          })),
          ...(d.feedbacks || []).map(f => ({
            type: 'FEEDBACK',
            id: '',
            from: f.userId,
            target: f.contact || '-',
            targetUserId: '',
            proofStatus: '',
            status: '',
            text: '[' + f.type + '] ' + f.content,
            ts: f.createdAt
          }))
        ];
        document.getElementById('reportsTableBody').innerHTML = repRows.map(r => {
          const proofBadge = r.type === 'REPORT'
            ? (r.proofStatus === 'AI_VERIFIED_24H'
              ? '<span class="badge ok">🤖 AI VERIFIED (24H BAN)</span>'
              : (r.proofStatus === 'VERIFIED_PROOF'
                ? '<span class="badge ok">✅ VERIFIED PROOF (24H BAN)</span>'
                : (r.proofStatus === 'AI_CLEAN'
                  ? '<span class="badge">🤖 AI CLEAN (NO BAN)</span>'
                  : (r.proofStatus === 'LIKELY_FAKE_MIC'
                    ? '<span class="badge">⚠️ LIKELY FAKE</span>'
                    : (r.status === 'DISMISSED' ? '<span class="badge">DISMISSED</span>' : '<span class="badge warn" style="background:#3d2f12;color:#ffd166;">🔍 NEEDS REVIEW</span>')))))
            : '<span class="badge ok">FEEDBACK</span>';
          const actionsHtml = (r.type === 'REPORT' && r.targetUserId)
            ? '<div style="display:flex;gap:4px;flex-wrap:wrap;">' +
                '<button class="warn" style="padding:4px 7px;font-size:11px;" onclick="handleReportAction(\\'' + r.id + '\\', \\'RESTRICT_24H\\')">🔒 24h Ban</button>' +
                '<button class="secondary" style="padding:4px 7px;font-size:11px;" onclick="quickToggleRestrict(\\'' + r.targetUserId + '\\', false)">🔓 24h Unban</button>' +
                '<button class="secondary" style="padding:4px 7px;font-size:11px;" onclick="handleReportAction(\\'' + r.id + '\\', \\'DISMISS\\')">❌ Dismiss</button>' +
                '<button class="danger" style="padding:4px 7px;font-size:11px;" onclick="quickToggleBan(\\'' + r.targetUserId + '\\', true)">🚫 Perm Ban</button>' +
              '</div>'
            : '-';
          return '<tr>' +
            '<td><span class="badge ' + (r.type === 'REPORT' ? 'ban' : 'ok') + '">' + r.type + '</span></td>' +
            '<td>' + r.from + '</td>' +
            '<td><b>' + r.target + '</b><div style="margin-top:3px;">' + proofBadge + '</div></td>' +
            '<td style="max-width:300px;font-size:12px;">' + r.text + '</td>' +
            '<td style="font-size:11px; color:var(--muted);">' + new Date(r.ts || Date.now()).toLocaleString() + '</td>' +
            '<td>' + actionsHtml + '</td>' +
          '</tr>';
        }).join('');
      } catch (e) {
        showToast(e.message, true);
      }
    }

    window._walletMode = 'ADD';
    window._walletLookupCache = null;

    function fmtRem24h(untilMs) {
      const rem = Math.max(0, Number(untilMs || 0) - Date.now());
      if (rem <= 0) return '';
      const totalMin = Math.ceil(rem / 60000);
      const h = Math.floor(totalMin / 60);
      const m = totalMin % 60;
      return h > 0 ? (h + 'h ' + m + 'm') : (m + 'm');
    }

    function renderUsersTable() {
      const uBody = document.getElementById('usersTableBody');
      if (!uBody) return;
      const list = window._loadedUsers || [];
      uBody.innerHTML = list.map(u => {
        const isRestr = Boolean(u.isRestricted && Number(u.restrictedUntilMs || 0) > Date.now());
        const restrLabel = (u.restrictionReason || 'Abuse');
        const statusHtml = u.isBanned
          ? '<span class="badge ban">PERM BANNED</span>'
          : (isRestr
            ? '<span class="badge warn" style="background:#3d2f12;color:#ffd166;">🔒 24H BAN • ' + restrLabel + ' (' + fmtRem24h(u.restrictedUntilMs) + ')</span>'
            : (u.isOnline ? '<span class="badge ok">ONLINE</span>' : '<span class="badge">OFFLINE</span>'));
        return '<tr>' +
          '<td><b>' + u.userId + '</b></td>' +
          '<td>' + (u.nickname || '-') + '</td>' +
          '<td>' + statusHtml + '</td>' +
          '<td>Lv.' + (u.level || 0) + ' / ✨' + (u.totalCharmPoints || 0) + '</td>' +
          '<td>🪙 ' + Number(u.coins || 0).toLocaleString() + ' / 💎 ' + Number(u.diamonds || 0).toLocaleString() + '</td>' +
          '<td style="font-size:11px; color:var(--muted); max-width:180px; word-break:break-all;">' + ((u.deviceKeys || []).join(', ') || '-') + '</td>' +
          '<td style="display:flex; gap:4px; flex-wrap:wrap;">' +
            '<button class="' + (isRestr ? 'secondary' : 'warn') + '" style="padding:5px 8px; font-size:11px;" onclick="quickToggleRestrict(\\'' + u.userId + '\\', ' + (!isRestr) + ')">' + (isRestr ? '🔓 24h Unban' : '🔒 24h Ban') + '</button>' +
            '<button class="' + (u.isBanned ? 'secondary' : 'danger') + '" style="padding:5px 8px; font-size:11px;" onclick="quickToggleBan(\\'' + u.userId + '\\', ' + (!u.isBanned) + ')">' + (u.isBanned ? 'Unban' : 'Perm Ban') + '</button>' +
            '<button style="padding:5px 8px; font-size:11px; background:#19cc9d; color:#062119;" onclick="prefillWallet(\\'' + u.userId + '\\', \\'ADD\\')">➕ Coins</button>' +
            '<button class="danger" style="padding:5px 8px; font-size:11px;" onclick="prefillWallet(\\'' + u.userId + '\\', \\'DEDUCT\\')">➖ Coins</button>' +
            '<button class="warn" style="padding:5px 8px; font-size:11px;" onclick="prefillWallet(\\'' + u.userId + '\\', \\'SET\\')">🎯 Set</button>' +
          '</td></tr>';
      }).join('');
    }

    function setWalletMode(mode) {
      window._walletMode = mode || 'ADD';
      const bAdd = document.getElementById('walModeAdd');
      const bDed = document.getElementById('walModeDeduct');
      const bSet = document.getElementById('walModeSet');
      if (bAdd) { bAdd.className = mode === 'ADD' ? '' : 'secondary'; bAdd.style.background = mode === 'ADD' ? '#19cc9d' : ''; bAdd.style.color = mode === 'ADD' ? '#062119' : ''; }
      if (bDed) { bDed.className = mode === 'DEDUCT' ? 'danger' : 'secondary'; bDed.style.background = ''; bDed.style.color = ''; }
      if (bSet) { bSet.className = mode === 'SET' ? 'warn' : 'secondary'; bSet.style.background = ''; bSet.style.color = ''; }
      updateWalletPreview();
    }

    function setQuickCoinAmount(val) {
      const el = document.getElementById('walCoinsAmount');
      if (el) el.value = String(val);
      updateWalletPreview();
    }

    function onWalletInputChanged() {
      const uid = (document.getElementById('walUserId')?.value || '').trim();
      const found = (window._loadedUsers || []).find(u => String(u.userId) === uid) || null;
      window._walletLookupCache = found;
      updateWalletPreview();
      if (uid.length >= 6 && !found) {
        clearTimeout(window._walLookupTimer);
        window._walLookupTimer = setTimeout(async () => {
          try {
            const info = await api('/api/admin/wallet/user/' + encodeURIComponent(uid));
            if ((document.getElementById('walUserId')?.value || '').trim() === uid) {
              window._walletLookupCache = info;
              updateWalletPreview();
            }
          } catch (_) {}
        }, 300);
      }
    }

    function updateWalletPreview() {
      const box = document.getElementById('walLivePreview');
      const btn = document.getElementById('walApplyBtn');
      const uid = (document.getElementById('walUserId')?.value || '').trim();
      const rawAmt = Math.max(0, Math.trunc(Number(document.getElementById('walCoinsAmount')?.value || 0)));
      const mode = window._walletMode || 'ADD';
      if (btn) {
        if (mode === 'ADD') { btn.className = ''; btn.textContent = '➕ Add ' + rawAmt.toLocaleString() + ' Coins'; }
        else if (mode === 'DEDUCT') { btn.className = 'danger'; btn.textContent = '➖ Deduct ' + rawAmt.toLocaleString() + ' Coins'; }
        else { btn.className = 'warn'; btn.textContent = '🎯 Set Exact Balance to ' + rawAmt.toLocaleString() + ' Coins'; }
      }
      if (!box) return;
      if (!uid) {
        box.innerHTML = 'Enter an 8-Digit User ID above (ya All Users tab me ➕ / ➖ Coins click karein) to see live current balance &amp; preview.';
        return;
      }
      const u = (window._loadedUsers || []).find(x => String(x.userId) === uid) || window._walletLookupCache;
      const curCoins = Number(u?.coins || 0);
      const curDiamonds = Number(u?.diamonds || 0);
      const nextCoins = mode === 'ADD' ? (curCoins + rawAmt) : (mode === 'DEDUCT' ? Math.max(0, curCoins - rawAmt) : rawAmt);
      const label = u?.nickname ? (u.nickname + ' (ID: ' + uid + ')') : ('User ID: ' + uid);
      box.innerHTML = '<b>' + label + '</b> &nbsp;|&nbsp; Current: <b>🪙 ' + curCoins.toLocaleString() + '</b> &nbsp;•&nbsp; 💎 ' + curDiamonds.toLocaleString() +
        ' &nbsp;→&nbsp; New Balance: <b style="color:' + (nextCoins >= curCoins ? '#4de8c0' : '#ff8787') + ';">🪙 ' + nextCoins.toLocaleString() + '</b>';
    }

    function prefillWallet(uid, mode) {
      document.getElementById('walUserId').value = uid;
      setWalletMode(mode || 'ADD');
      onWalletInputChanged();
      switchTab('wallet', document.querySelectorAll('.nav-btn')[1]);
    }

    async function quickToggleBan(uid, ban) {
      document.getElementById('banUserId').value = uid;
      await banUser(ban);
    }

    async function manualRestrictUser(restrict) {
      try {
        const userId = (document.getElementById('restrictUserId')?.value || '').trim();
        if (!userId) { showToast('Enter an 8-Digit User ID first!', true); return; }
        const reason = (document.getElementById('restrictReason')?.value || 'Abuse').trim();
        const hours = Math.max(1, Number(document.getElementById('restrictHours')?.value || 24));
        await api('/api/admin/users/restrict', 'POST', {
          userId,
          restrict: Boolean(restrict),
          hours,
          reason: restrict ? reason : ''
        });
        showToast(restrict ? ('ID(' + userId + ') restricted for ' + hours + 'h (' + reason + ')!') : ('ID(' + userId + ') 24h restriction UNBANNED!'));
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function quickToggleRestrict(uid, restrict) {
      try {
        const reason = (document.getElementById('restrictReason')?.value || 'Abuse').trim();
        const hours = Math.max(1, Number(document.getElementById('restrictHours')?.value || 24));
        await api('/api/admin/users/restrict', 'POST', {
          userId: uid,
          restrict: Boolean(restrict),
          hours,
          reason: restrict ? reason : ''
        });
        showToast(restrict ? ('ID(' + uid + ') restricted for ' + hours + 'h (' + reason + ')!') : ('ID(' + uid + ') 24h restriction UNBANNED!'));
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function handleReportAction(reportId, action) {
      try {
        await api('/api/admin/reports/action', 'POST', { reportId, action });
        showToast(action === 'RESTRICT_24H' ? 'Report verified: User locked for 24h!' : 'Report dismissed (No action taken).');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function banUser(ban) {
      try {
        const userId = document.getElementById('banUserId').value.trim();
        const reason = document.getElementById('banReason').value.trim();
        await api('/api/admin/users/ban', 'POST', { userId, ban, reason });
        showToast(ban ? 'User ' + userId + ' BANNED!' : 'User ' + userId + ' UNBANNED!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function banDevice(ban) {
      try {
        const target = document.getElementById('banDeviceTarget').value.trim();
        const reason = document.getElementById('banReason').value.trim();
        await api('/api/admin/devices/ban', 'POST', { target, ban, reason });
        showToast(ban ? 'Hardware Device BANNED for ' + target + '!' : 'Hardware Device UNBANNED!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function resetDeviceSlots() {
      try {
        const target = document.getElementById('banDeviceTarget').value.trim();
        await api('/api/admin/devices/reset-slots', 'POST', { target });
        showToast('3-ID Device Slots reset for ' + (target || 'ALL') + '!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function adjustWallet() {
      try {
        const userId = document.getElementById('walUserId').value.trim();
        if (!userId) { showToast('Please enter 8-Digit User ID first!', true); return; }
        const mode = window._walletMode || 'ADD';
        const coinsAmount = Math.max(0, Math.trunc(Number(document.getElementById('walCoinsAmount').value || 0)));
        const diamondsDelta = Math.trunc(Number(document.getElementById('walDiamondsDelta').value || 0));
        const title = document.getElementById('walNote').value.trim() || (mode === 'DEDUCT' ? 'Admin Coin Deduction' : (mode === 'SET' ? 'Admin Balance Update' : 'Admin Coin Bonus'));
        const res = await api('/api/admin/wallet/adjust', 'POST', { userId, mode, coinsAmount, diamondsDelta, title });
        showToast('✅ ' + (res.nickname || userId) + ': 🪙 ' + Number(res.previousCoins || 0).toLocaleString() + ' → ' + Number(res.coins || 0).toLocaleString());
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function saveRechargePack() {
      try {
        const packId = document.getElementById('packId').value.trim();
        const coins = Number(document.getElementById('packCoins').value || 0);
        const priceInr = Number(document.getElementById('packInr').value || 0);
        await api('/api/admin/wallet/packs', 'POST', { packId, coins, priceInr });
        showToast('Pack ' + packId + ' updated!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    function editGift(id) {
      const g = (window._cachedCatalogData?.gifts || []).find(x => x.id === id);
      if (!g) return;
      document.getElementById('giftId').value = g.id || '';
      document.getElementById('giftName').value = g.name || '';
      document.getElementById('giftPrice').value = g.priceCoins || 10;
      document.getElementById('giftCategory').value = g.category || 'Popular';
      document.getElementById('giftTag').value = g.tag || 'HOT';
      document.getElementById('giftIcon').value = g.icon || '🎁';
      document.getElementById('giftAnimUrl').value = g.animationUrl || '';
      document.getElementById('giftDuration').value = g.durationSeconds || 3.0;
    }

    async function saveGift() {
      try {
        const body = {
          id: document.getElementById('giftId').value.trim(),
          name: document.getElementById('giftName').value.trim(),
          priceCoins: Number(document.getElementById('giftPrice').value || 10),
          category: document.getElementById('giftCategory').value,
          tag: document.getElementById('giftTag').value.trim() || 'HOT',
          icon: document.getElementById('giftIcon').value.trim() || '🎁',
          animationUrl: document.getElementById('giftAnimUrl').value.trim(),
          durationSeconds: Number(document.getElementById('giftDuration').value || 3.0),
          active: true
        };
        await api('/api/admin/gifts', 'POST', body);
        showToast('Gift "' + body.name + '" saved & synced to Firestore!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    function onMp4VideoSelected(input) {
      const f = input.files && input.files[0];
      const label = document.getElementById('mp4VideoFileName');
      if (!f) {
        label.textContent = 'No MP4 video selected yet (MIME: video/mp4)';
        label.style.color = 'var(--muted)';
        return;
      }
      const mb = (f.size / (1024 * 1024)).toFixed(2);
      label.textContent = '✅ Selected: ' + f.name + ' (' + mb + ' MB)';
      label.style.color = 'var(--accent)';
    }

    function onMp4ThumbSelected(input) {
      const f = input.files && input.files[0];
      const label = document.getElementById('mp4ThumbFileName');
      const preview = document.getElementById('mp4ThumbPreview');
      if (!f) {
        label.textContent = 'No thumbnail icon selected yet (image/*)';
        label.style.color = 'var(--muted)';
        preview.style.display = 'none';
        preview.src = '';
        return;
      }
      label.textContent = '✅ Selected: ' + f.name;
      label.style.color = 'var(--gold)';
      preview.src = URL.createObjectURL(f);
      preview.style.display = 'block';
    }

    function setMp4UploadProgress(pct, stageText) {
      const clamped = Math.max(0, Math.min(100, Math.round(pct)));
      document.getElementById('mp4ProgressWrap').style.display = 'block';
      document.getElementById('mp4ProgressPct').textContent = clamped + '%';
      document.getElementById('mp4ProgressStage').textContent = stageText || 'Uploading...';
      document.getElementById('mp4ProgressFill').style.width = clamped + '%';
      const btn = document.getElementById('btnUploadSaveMp4Gift');
      if (btn.disabled) btn.textContent = '⏳ Uploading... ' + clamped + '%';
    }

    function uploadDirectToCloudinary(sign, file, onFraction) {
      return new Promise((resolve, reject) => {
        const formData = new FormData();
        formData.append('file', file);
        formData.append('api_key', sign.apiKey);
        formData.append('timestamp', String(sign.timestamp));
        formData.append('signature', sign.signature);
        formData.append('folder', sign.folder);
        formData.append('public_id', sign.publicId);

        const xhr = new XMLHttpRequest();
        xhr.open('POST', sign.uploadUrl, true);
        xhr.upload.onprogress = function(ev) {
          if (ev.lengthComputable && ev.total > 0) {
            onFraction(ev.loaded / ev.total);
          }
        };
        xhr.onload = function() {
          try {
            const data = JSON.parse(xhr.responseText || '{}');
            if (xhr.status >= 200 && xhr.status < 300 && (data.secure_url || data.url)) {
              resolve(data.secure_url || data.url);
            } else {
              reject(new Error((data.error && data.error.message) || ('Cloudinary HTTP ' + xhr.status)));
            }
          } catch (err) {
            reject(new Error('Cloudinary upload failed (HTTP ' + xhr.status + ')'));
          }
        };
        xhr.onerror = function() {
          reject(new Error('Network error while uploading directly to Cloudinary'));
        };
        xhr.send(formData);
      });
    }

    async function uploadAndSaveMp4Gift() {
      const name = document.getElementById('mp4GiftName').value.trim();
      const price = Math.floor(Number(document.getElementById('mp4GiftPrice').value || 0));
      const category = document.getElementById('mp4GiftCategory').value || 'Gifts';
      const tag = document.getElementById('mp4GiftTag').value.trim() || 'MP4';
      const videoFile = document.getElementById('mp4VideoFile').files[0];
      const thumbFile = document.getElementById('mp4ThumbFile').files[0];

      if (!name) return showToast('Please enter Gift Name', true);
      if (!price || price <= 0) return showToast('Please enter a valid Coin Price (Int)', true);
      if (!videoFile) return showToast('Please select an MP4 Video', true);
      if (!thumbFile) return showToast('Please select a Thumbnail Icon', true);

      const submitBtn = document.getElementById('btnUploadSaveMp4Gift');
      const vidBtn = document.getElementById('btnSelectMp4Video');
      const thumbBtn = document.getElementById('btnSelectThumbIcon');
      submitBtn.disabled = true;
      vidBtn.disabled = true;
      thumbBtn.disabled = true;

      try {
        setMp4UploadProgress(1, 'Preparing direct Cloudinary video upload...');
        const videoSign = await api('/api/admin/cloudinary/sign', 'POST', { kind: 'video' });
        const videoUrl = await uploadDirectToCloudinary(
          videoSign,
          videoFile,
          (f) => setMp4UploadProgress(2 + f * 73, 'Uploading MP4 video directly to Cloudinary...')
        );

        setMp4UploadProgress(76, 'Preparing direct Cloudinary thumbnail upload...');
        const iconSign = await api('/api/admin/cloudinary/sign', 'POST', { kind: 'icon' });
        const iconUrl = await uploadDirectToCloudinary(
          iconSign,
          thumbFile,
          (f) => setMp4UploadProgress(76 + f * 16, 'Uploading Thumbnail icon directly to Cloudinary...')
        );

        setMp4UploadProgress(94, 'Saving Cloudinary gift URLs to database...');
        await api('/api/admin/gifts/upload-save', 'POST', {
          name,
          price,
          category,
          tag,
          videoUrl,
          iconUrl,
          type: 'mp4',
          durationSeconds: 5.5
        });

        setMp4UploadProgress(100, 'Gift uploaded to Cloudinary & saved!');
        showToast('Gift "' + name + '" uploaded to Cloudinary & saved!');
        document.getElementById('mp4GiftName').value = '';
        document.getElementById('mp4GiftPrice').value = '';
        document.getElementById('mp4VideoFile').value = '';
        document.getElementById('mp4ThumbFile').value = '';
        onMp4VideoSelected(document.getElementById('mp4VideoFile'));
        onMp4ThumbSelected(document.getElementById('mp4ThumbFile'));
        loadAll();
      } catch (e) {
        showToast('Upload failed: ' + e.message, true);
      } finally {
        submitBtn.disabled = false;
        vidBtn.disabled = false;
        thumbBtn.disabled = false;
        submitBtn.textContent = '☁️ Upload & Save Gift';
      }
    }

    async function deleteGift(id) {
      try {
        await api('/api/admin/gifts/' + encodeURIComponent(id), 'DELETE');
        showToast('Gift ' + id + ' deleted!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function grantStoreItem() {
      try {
        const userId = document.getElementById('grantUserId').value.trim();
        const itemId = document.getElementById('grantItemId').value;
        const days = Number(document.getElementById('grantDays').value || 7);
        await api('/api/admin/store/grant', 'POST', { userId, itemId, days });
        showToast('Granted ' + itemId + ' to ' + userId + ' for ' + days + ' days!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    function editStoreItem(id) {
      const item = (window._cachedCatalogData?.storeCatalog || []).find(x => x.id === id);
      if (!item) return;
      document.getElementById('stItemId').value = item.id || '';
      document.getElementById('stItemName').value = item.name || '';
      document.getElementById('stItemSub').value = item.subtitle || '';
      document.getElementById('stItemCat').value = item.category || 'FRAME';
      document.getElementById('stItemPrice').value = item.basePrice7Days || 10000;
      document.getElementById('stItemStars').value = String(item.rarityStars || 2);
      document.getElementById('stItemIconUrl').value = item.iconUrl || '';
      document.getElementById('stSpecialIdNum').value = item.specialIdNumber || '';
    }

    async function saveStoreCatalogItem() {
      try {
        const body = {
          id: document.getElementById('stItemId').value.trim(),
          name: document.getElementById('stItemName').value.trim(),
          subtitle: document.getElementById('stItemSub').value.trim(),
          category: document.getElementById('stItemCat').value,
          basePrice7Days: Number(document.getElementById('stItemPrice').value || 10000),
          rarityStars: Number(document.getElementById('stItemStars').value || 2),
          iconUrl: document.getElementById('stItemIconUrl').value.trim(),
          specialIdNumber: document.getElementById('stSpecialIdNum').value.trim(),
          active: true
        };
        await api('/api/admin/store/catalog', 'POST', body);
        showToast('Store item "' + body.name + '" saved & synced to Firestore!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function deleteStoreItem(id) {
      try {
        await api('/api/admin/store/catalog/' + encodeURIComponent(id), 'DELETE');
        showToast('Store item ' + id + ' removed!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function updateUserMedalAndLevel() {
      try {
        const userId = document.getElementById('medUserId').value.trim();
        const level = document.getElementById('medLevel').value.trim();
        const medalId = document.getElementById('medIdToGrant').value.trim();
        await api('/api/admin/users/medal-level', 'POST', {
          userId,
          level: level === '' ? null : Number(level),
          medalId
        });
        showToast('Updated Level/Medal for ' + userId + '!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function saveCustomMedal() {
      try {
        const s1 = Number(document.getElementById('newMedalStar1')?.value || 1000000);
        const s2 = Number(document.getElementById('newMedalStar2')?.value || s1 * 5);
        const s3 = Number(document.getElementById('newMedalStar3')?.value || s2 * 2);
        const s4 = Number(document.getElementById('newMedalStar4')?.value || s3 * 5);
        const body = {
          id: document.getElementById('newMedalId').value.trim(),
          name: document.getElementById('newMedalName').value.trim(),
          category: document.getElementById('newMedalCat').value,
          linkType: document.getElementById('newMedalLinkType')?.value || 'SPECIFIC_GIFT',
          linkedGiftId: document.getElementById('newMedalGiftId')?.value.trim() || '',
          linkedGiftName: document.getElementById('newMedalGiftName')?.value.trim() || '',
          starThresholds: [s1, s2, s3, s4],
          starCount: 4,
          description: document.getElementById('newMedalDesc').value.trim(),
          iconUrl: document.getElementById('newMedalIconUrl').value.trim(),
          active: true
        };
        await api('/api/admin/medals', 'POST', body);
        showToast('Medal "' + body.name + '" saved & synced to Firestore!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function deleteCustomMedal(id) {
      try {
        await api('/api/admin/medals/' + encodeURIComponent(id), 'DELETE');
        showToast('Medal ' + id + ' deleted!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function sendBroadcast() {
      try {
        const body = {
          targetUserId: document.getElementById('bcTargetUserId').value.trim(),
          title: document.getElementById('bcTitle').value.trim(),
          content: document.getElementById('bcContent').value.trim(),
          channel: document.getElementById('bcChannel').value
        };
        await api('/api/admin/broadcast', 'POST', body);
        showToast('Live broadcast sent!');
      } catch (e) { showToast(e.message, true); }
    }

    var selectedBannerDataUrl = '';
    function compressImageFileToDataUrl(file, maxW, maxH, quality) {
      return new Promise(function(resolve, reject) {
        const reader = new FileReader();
        reader.onerror = function() { reject(new Error('Failed to read image file')); };
        reader.onload = function() {
          const img = new Image();
          img.onerror = function() { resolve(reader.result); };
          img.onload = function() {
            const scale = Math.min(1, (maxW || 1080) / img.width, (maxH || 420) / img.height);
            const w = Math.max(1, Math.round(img.width * scale));
            const h = Math.max(1, Math.round(img.height * scale));
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, w, h);
            resolve(canvas.toDataURL('image/jpeg', quality || 0.86));
          };
          img.src = reader.result;
        };
        reader.readAsDataURL(file);
      });
    }

    async function onBannerFileSelected(input) {
      const f = input.files && input.files[0];
      const label = document.getElementById('evBannerFileName');
      const preview = document.getElementById('evBannerPreview');
      if (!f) {
        selectedBannerDataUrl = '';
        label.textContent = 'No gallery image selected';
        preview.style.display = 'none';
        return;
      }
      label.textContent = '⏳ Processing ' + f.name + '...';
      selectedBannerDataUrl = await compressImageFileToDataUrl(f, 1080, 420, 0.86);
      label.textContent = '✅ Ready: ' + f.name;
      preview.src = selectedBannerDataUrl;
      preview.style.display = 'block';
    }

    function onBannerUrlTyped(url) {
      const trimmed = (url || '').trim();
      const preview = document.getElementById('evBannerPreview');
      if (trimmed) {
        preview.src = trimmed;
        preview.style.display = 'block';
      } else if (!selectedBannerDataUrl) {
        preview.style.display = 'none';
      }
    }

    function resetBannerForm() {
      document.getElementById('evEditId').value = '';
      document.getElementById('evTitle').value = '';
      document.getElementById('evSubtitle').value = '';
      document.getElementById('evActionType').value = 'WEBVIEW';
      document.getElementById('evWebUrl').value = '';
      document.getElementById('evTargetRoomId').value = '';
      document.getElementById('evSortOrder').value = ((window._loadedEvents || []).length + 1);
      document.getElementById('evBannerUrl').value = '';
      document.getElementById('evBannerFile').value = '';
      selectedBannerDataUrl = '';
      document.getElementById('evBannerFileName').textContent = 'No gallery image selected';
      document.getElementById('evBannerPreview').style.display = 'none';
      document.getElementById('btnPublishBanner').textContent = '🚀 Upload & Publish Live Banner';
      document.getElementById('btnCancelBannerEdit').style.display = 'none';
    }

    function editEventBanner(id) {
      const ev = (window._loadedEvents || []).find(function(x) { return x.id === id; });
      if (!ev) return;
      const cleanImg = String(ev.bannerUrl || '').split('#jfmeta=')[0];
      document.getElementById('evEditId').value = ev.id;
      document.getElementById('evTitle').value = ev.title || '';
      document.getElementById('evSubtitle').value = ev.subtitle || '';
      document.getElementById('evActionType').value = String(ev.actionType || 'WEBVIEW').toUpperCase();
      document.getElementById('evWebUrl').value = ev.webUrl || '';
      document.getElementById('evTargetRoomId').value = ev.targetRoomId || '';
      document.getElementById('evSortOrder').value = ev.sortOrder || 1;
      document.getElementById('evBannerUrl').value = (cleanImg && !cleanImg.startsWith('data:')) ? cleanImg : '';
      selectedBannerDataUrl = (cleanImg && cleanImg.startsWith('data:')) ? cleanImg : '';
      const preview = document.getElementById('evBannerPreview');
      if (cleanImg) {
        preview.src = cleanImg;
        preview.style.display = 'block';
      } else {
        preview.style.display = 'none';
      }
      document.getElementById('btnPublishBanner').textContent = '💾 Save Updated Banner Live';
      document.getElementById('btnCancelBannerEdit').style.display = 'inline-block';
    }

    async function addEventBanner() {
      const btn = document.getElementById('btnPublishBanner');
      try {
        const id = document.getElementById('evEditId').value.trim();
        const title = document.getElementById('evTitle').value.trim() || 'Official Event';
        const subtitle = document.getElementById('evSubtitle').value.trim();
        const actionType = document.getElementById('evActionType').value || 'WEBVIEW';
        const webUrl = document.getElementById('evWebUrl').value.trim();
        const targetRoomId = document.getElementById('evTargetRoomId').value.trim();
        const sortOrder = Number(document.getElementById('evSortOrder').value || 1);
        let bannerUrl = document.getElementById('evBannerUrl').value.trim();
        const fileInput = document.getElementById('evBannerFile');
        const rawFile = fileInput && fileInput.files && fileInput.files[0];
        btn.disabled = true;
        btn.textContent = '⏳ Uploading & Publishing...';
        if (!bannerUrl && rawFile) {
          try {
            const iconSign = await api('/api/admin/cloudinary/sign', 'POST', { kind: 'icon' });
            if (iconSign && iconSign.uploadUrl && iconSign.apiKey) {
              bannerUrl = await uploadDirectToCloudinary(iconSign, rawFile, function() {});
            }
          } catch (_) {
            bannerUrl = selectedBannerDataUrl;
          }
        }
        if (!bannerUrl && selectedBannerDataUrl) bannerUrl = selectedBannerDataUrl;
        if (!bannerUrl) throw new Error('Please upload a Banner Photo from Gallery or paste a Banner Image URL');
        await api('/api/admin/events', 'POST', {
          id,
          title,
          subtitle,
          bannerUrl,
          actionType,
          webUrl,
          targetRoomId,
          sortOrder,
          active: true
        });
        showToast(id ? 'Banner updated & pushed live to Popular!' : 'New Banner published live to Popular!');
        resetBannerForm();
        loadAll();
      } catch (e) {
        showToast(e.message, true);
      } finally {
        btn.disabled = false;
        if (!document.getElementById('evEditId').value) {
          btn.textContent = '🚀 Upload & Publish Live Banner';
        }
      }
    }

    async function toggleEventBanner(id, active) {
      try {
        await api('/api/admin/events/toggle', 'POST', { id, active });
        showToast(active ? 'Banner is now LIVE!' : 'Banner paused!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function deleteEvent(id) {
      try {
        await api('/api/admin/events/' + encodeURIComponent(id), 'DELETE');
        showToast('Banner deleted live!');
        if (document.getElementById('evEditId').value === id) resetBannerForm();
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function deleteAllEventBanners() {
      if (!confirm('Are you sure you want to delete ALL banners from Popular?')) return;
      try {
        await api('/api/admin/events', 'DELETE');
        showToast('All banners deleted live!');
        resetBannerForm();
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function saveGlobalRules() {
      try {
        const body = {
          maxUnfollowedDmMessages: Number(document.getElementById('ruleDmLimit').value || 5),
          maxAccountsPerDevice: Number(document.getElementById('ruleMaxAccounts').value || 3),
          inviteDay1Coins: Number(document.getElementById('ruleInvDay1').value || 50000),
          inviteDay3Coins: Number(document.getElementById('ruleInvDay3').value || 150000),
          inviteFriendWelcomeCoins: Number(document.getElementById('ruleInvWelcome').value || 250000),
          dailyCheckInCoins: Number(document.getElementById('ruleCheckInCoins').value || 10)
        };
        await api('/api/admin/rules', 'POST', body);
        showToast('Global Rules saved & pushed live!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function toggleOfficialRoom(roomId, isOfficial) {
      try {
        await api('/api/admin/rooms/official', 'POST', { roomId, isOfficial });
        showToast('Room ' + roomId + ' official status updated!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    async function closeRoom(roomId) {
      try {
        await api('/api/admin/rooms/close', 'POST', { roomId });
        showToast('Room ' + roomId + ' closed!');
        loadAll();
      } catch (e) { showToast(e.message, true); }
    }

    loadAll();
  </script>
</body>
</html>`;

// Standalone Web Admin Dashboard (/admin and /admin.html)
app.get(['/admin', '/admin.html'], (req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  try {
    const diskHtml = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');
    if (diskHtml && diskHtml.includes('<!DOCTYPE html>')) {
      return res.status(200).send(diskHtml);
    }
  } catch (_) {}
  res.status(200).send(EMBEDDED_ADMIN_HTML);
});

function requireAdminAuth(req, res, next) {
  const key = String(
    req.headers['x-admin-key'] ||
      req.headers['x-admin-secret'] ||
      req.query.key ||
      req.query.secret ||
      ''
  ).trim();
  if (key !== ADMIN_SECRET) {
    return res.status(401).json({ error: 'Invalid Admin Secret Key!' });
  }
  next();
}

app.get('/api/admin/overview', requireAdminAuth, (req, res) => {
  const userList = Array.from(users.values()).map((u) => {
    const uid = String(u.userId || '');
    const devKeys = Array.from(userKnownDevices.get(uid) || []);
    const isDevBanned = devKeys.some((k) => bannedDeviceKeys.has(k));
    const rest = getActiveRestriction(uid);
    return {
      userId: uid,
      nickname: u.nickname || `User ${uid}`,
      gender: u.gender || 'Boy',
      level: Number(userLevels.get(uid)?.level ?? u.level ?? 0),
      totalCharmPoints: Number(u.totalCharmPoints || 0),
      coins: getOrInitGreedyBalance(uid),
      diamonds: Number(userDiamonds.get(uid) || 0),
      isOnline: Boolean(userSockets.get(uid)?.size),
      isBanned: bannedUserIds.has(uid) || isDevBanned,
      isRestricted: rest.isRestricted,
      restrictedUntilMs: rest.restrictedUntilMs,
      restrictionReason: rest.reason,
      deviceKeys: devKeys,
    };
  });
  let onlineCount = 0;
  for (const s of userSockets.values()) {
    if (s && s.size > 0) onlineCount += 1;
  }
  const restrictedUsersCount = userList.filter((u) => u.isRestricted).length;
  res.json({
    stats: {
      totalUsers: users.size,
      onlineUsers: onlineCount,
      liveRoomsCount: getLiveRoomsSummary().length,
      bannedUsersCount: bannedUserIds.size,
      bannedDevicesCount: bannedDeviceKeys.size,
      restrictedUsersCount,
    },
    users: userList,
    gifts: Array.from(DYNAMIC_GIFTS_CATALOG.values()),
    storeCatalog: Object.values(STORE_CATALOG),
    customMedals: Array.from(DYNAMIC_MEDALS_CATALOG.values()),
    events: getSortedEventsList(),
    rechargePacks: WALLET_RECHARGE_PACKS,
    rules: {
      maxUnfollowedDmMessages: MAX_UNFOLLOWED_DM_MESSAGES,
      maxAccountsPerDevice: MAX_ACCOUNTS_PER_DEVICE,
      inviteDay1Coins: INVITE_DAY1_COINS,
      inviteDay3Coins: INVITE_DAY3_COINS,
      inviteFriendWelcomeCoins: INVITE_FRIEND_WELCOME_COINS,
      dailyCheckInCoins: DAILY_CHECKIN_REWARD_COINS,
    },
    rooms: getLiveRoomsSummary(),
    reports: reports.slice(-50).reverse(),
    feedbacks: feedbacks.slice(-50).reverse(),
    walletAuditLog: adminWalletAuditLog.slice(-50).reverse(),
  });
});

app.post('/api/admin/users/ban', requireAdminAuth, (req, res) => {
  const userId = String(req.body.userId || '').trim();
  const ban = Boolean(req.body.ban);
  const reason = String(req.body.reason || 'Banned by Admin').trim();
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  if (ban) {
    bannedUserIds.set(userId, { reason, bannedAtMs: Date.now() });
    kickAndNotifyBannedUser(userId, reason);
  } else {
    bannedUserIds.delete(userId);
    sendToUser(userId, { type: 'ACCOUNT_UNBANNED', userId });
  }
  firestoreStore.markGlobalDirty();
  res.json({ ok: true, userId, banned: ban });
});

app.post('/api/admin/users/restrict', requireAdminAuth, (req, res) => {
  const userId = String(req.body.userId || '').trim();
  const restrict = Boolean(req.body.restrict);
  const hours = Math.max(1, Math.min(720, Number(req.body.hours || 24)));
  const reason = String(req.body.reason || 'Abuse').trim();
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  if (restrict) {
    const applied = apply24HourRestriction(userId, reason, 'Manual Admin Action', 'ADMIN', hours);
    res.json({ ok: true, userId, restricted: true, restrictedUntilMs: applied?.restrictedUntilMs || 0 });
  } else {
    clearUserRestriction(userId);
    res.json({ ok: true, userId, restricted: false, restrictedUntilMs: 0 });
  }
});

app.post('/api/admin/reports/action', requireAdminAuth, (req, res) => {
  const reportId = String(req.body.reportId || '').trim();
  const action = String(req.body.action || '').trim().toUpperCase();
  const rep = reports.find((r) => r.id === reportId);
  if (!rep) return res.status(404).json({ error: 'Report not found' });
  if (action === 'RESTRICT_24H') {
    if (!rep.targetUserId) return res.status(400).json({ error: 'Report has no targetUserId' });
    const applied = apply24HourRestriction(
      rep.targetUserId,
      `Admin Verified Report: ${rep.reason}`,
      rep.details || rep.proofDetails || '',
      'ADMIN_REPORT_REVIEW',
      24
    );
    rep.status = 'ADMIN_RESTRICTED_24H';
    rep.proofStatus = 'VERIFIED_PROOF';
    rep.reviewedAt = Date.now();
    return res.json({ ok: true, reportId, status: rep.status, restrictedUntilMs: applied?.restrictedUntilMs || 0 });
  } else if (action === 'DISMISS') {
    rep.status = 'DISMISSED';
    rep.reviewedAt = Date.now();
    return res.json({ ok: true, reportId, status: rep.status });
  }
  return res.status(400).json({ error: 'Invalid action (use RESTRICT_24H or DISMISS)' });
});

app.post('/api/admin/devices/ban', requireAdminAuth, (req, res) => {
  const target = String(req.body.target || '').trim();
  const ban = Boolean(req.body.ban);
  const reason = String(req.body.reason || 'Hardware device banned by Admin').trim();
  if (!target) return res.status(400).json({ error: 'User ID or Device Key is required' });
  const keysToAffect = new Set();
  if (target.startsWith('fp:') || target.startsWith('drm:')) {
    keysToAffect.add(target);
  } else {
    for (const k of userKnownDevices.get(target) || []) keysToAffect.add(k);
    deviceAccountSlots.forEach((slotMap, devKey) => {
      if (slotMap.has(target)) keysToAffect.add(devKey);
    });
  }
  if (keysToAffect.size === 0) {
    keysToAffect.add(`fp:${target}`);
  }
  keysToAffect.forEach((k) => {
    if (ban) {
      bannedDeviceKeys.set(k, { reason, bannedAtMs: Date.now() });
      for (const uid of deviceUserAccounts.get(k) || []) {
        kickAndNotifyBannedUser(uid, reason);
      }
    } else {
      bannedDeviceKeys.delete(k);
    }
    firestoreStore.markDeviceDirty(k);
  });
  res.json({ ok: true, affectedKeys: Array.from(keysToAffect), banned: ban });
});

app.post('/api/admin/devices/reset-slots', requireAdminAuth, (req, res) => {
  const target = String(req.body.target || '').trim();
  if (!target) {
    const allKeys = Array.from(deviceAccountSlots.keys());
    deviceAccountSlots.clear();
    saveDeviceAccountLedgerToDisk(allKeys);
    return res.json({ ok: true, cleared: 'ALL' });
  }
  const keys = new Set();
  if (target.startsWith('fp:') || target.startsWith('drm:')) {
    keys.add(target);
  } else {
    for (const k of userKnownDevices.get(target) || []) keys.add(k);
    deviceAccountSlots.forEach((slotMap, devKey) => {
      if (slotMap.has(target)) keys.add(devKey);
    });
  }
  keys.forEach((k) => deviceAccountSlots.delete(k));
  saveDeviceAccountLedgerToDisk(Array.from(keys));
  res.json({ ok: true, clearedKeys: Array.from(keys) });
});

const adminWalletAuditLog = [];

app.get('/api/admin/wallet/user/:userId', requireAdminAuth, (req, res) => {
  const userId = String(req.params.userId || '').trim();
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  const u = users.get(userId);
  const devKeys = Array.from(userKnownDevices.get(userId) || []);
  const isDevBanned = devKeys.some((k) => bannedDeviceKeys.has(k));
  res.json({
    ok: true,
    found: Boolean(u),
    userId,
    nickname: u?.nickname || `User ${userId}`,
    level: Number(userLevels.get(userId)?.level ?? u?.level ?? 0),
    isOnline: Boolean(userSockets.get(userId)?.size),
    isBanned: bannedUserIds.has(userId) || isDevBanned,
    coins: getOrInitGreedyBalance(userId),
    diamonds: Number(userDiamonds.get(userId) || 0),
  });
});

app.post('/api/admin/wallet/adjust', requireAdminAuth, (req, res) => {
  const userId = String(req.body.userId || '').trim();
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  const rawMode = String(req.body.mode || '').trim().toUpperCase();
  const hasExplicitAmount = req.body.coinsAmount !== undefined && req.body.coinsAmount !== null && req.body.coinsAmount !== '';
  const coinsAmount = Math.max(0, Math.trunc(Number(req.body.coinsAmount || 0)));
  const legacyCoinsDelta = Math.trunc(Number(req.body.coinsDelta || 0));

  const diamondsDelta = Math.trunc(Number(req.body.diamondsDelta || 0));
  const curCoins = getOrInitGreedyBalance(userId);
  const curDiamonds = Number(userDiamonds.get(userId) || 0);

  let mode = rawMode;
  let nextCoins = curCoins;
  if (mode === 'ADD') {
    const addVal = hasExplicitAmount ? coinsAmount : Math.abs(legacyCoinsDelta);
    nextCoins = Math.max(0, Math.min(GREEDY_MAX_BALANCE, curCoins + addVal));
  } else if (mode === 'DEDUCT') {
    const subVal = hasExplicitAmount ? coinsAmount : Math.abs(legacyCoinsDelta);
    nextCoins = Math.max(0, Math.min(GREEDY_MAX_BALANCE, curCoins - subVal));
  } else if (mode === 'SET') {
    const setVal = hasExplicitAmount ? coinsAmount : Math.max(0, legacyCoinsDelta);
    nextCoins = Math.max(0, Math.min(GREEDY_MAX_BALANCE, setVal));
  } else {
    // Legacy signed coinsDelta fallback
    mode = legacyCoinsDelta > 0 ? 'ADD' : (legacyCoinsDelta < 0 ? 'DEDUCT' : 'DELTA');
    nextCoins = Math.max(0, Math.min(GREEDY_MAX_BALANCE, curCoins + legacyCoinsDelta));
  }

  const actualCoinsDelta = nextCoins - curCoins;
  const defaultTitle =
    mode === 'DEDUCT'
      ? 'Admin Coin Deduction'
      : mode === 'SET'
        ? 'Admin Coin Balance Set'
        : 'Admin Coin Bonus';
  const title = String(req.body.title || defaultTitle).trim() || defaultTitle;

  greedyUserBalances.set(userId, nextCoins);
  if (actualCoinsDelta !== 0 || mode === 'SET') {
    recordWalletTx(
      userId,
      actualCoinsDelta >= 0 ? 'RECHARGE' : 'COIN_USAGE',
      title,
      `${actualCoinsDelta >= 0 ? '+' : ''}${actualCoinsDelta.toLocaleString('en-US')} Coins`,
      actualCoinsDelta >= 0
    );
  }

  const nextDiamonds = Math.max(0, curDiamonds + diamondsDelta);
  const actualDiamondsDelta = nextDiamonds - curDiamonds;
  userDiamonds.set(userId, nextDiamonds);
  if (actualDiamondsDelta !== 0) {
    recordWalletTx(
      userId,
      'DIAMOND_BILLS',
      title,
      `${actualDiamondsDelta > 0 ? '+' : ''}${actualDiamondsDelta.toLocaleString('en-US')} Diamonds`,
      actualDiamondsDelta > 0
    );
  }

  const userObj = users.get(userId);
  const nickname = userObj?.nickname || `User ${userId}`;
  adminWalletAuditLog.push({
    id: `wal_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    userId,
    nickname,
    mode,
    previousCoins: curCoins,
    nextCoins,
    coinsDelta: actualCoinsDelta,
    previousDiamonds: curDiamonds,
    nextDiamonds,
    diamondsDelta: actualDiamondsDelta,
    title,
    createdAt: Date.now(),
  });
  if (adminWalletAuditLog.length > 120) {
    adminWalletAuditLog.splice(0, adminWalletAuditLog.length - 120);
  }

  pushWalletSyncToUser(userId);
  sendToUser(userId, { type: 'WALLET_BALANCE_SYNC', serverBalance: nextCoins });
  const deltaSummary =
    actualCoinsDelta !== 0
      ? `${actualCoinsDelta > 0 ? '+' : ''}${actualCoinsDelta.toLocaleString('en-US')} Coins`
      : `Balance set to ${nextCoins.toLocaleString('en-US')} Coins`;
  pushSystemNotificationToUser(
    userId,
    'Wallet Updated by Official Admin',
    `${title} (${deltaSummary}) • New Balance: ${nextCoins.toLocaleString('en-US')} Coins, ${nextDiamonds.toLocaleString('en-US')} Diamonds`
  );
  firestoreStore.markUserDirty(userId);
  res.json({
    ok: true,
    userId,
    nickname,
    mode,
    previousCoins: curCoins,
    coins: nextCoins,
    coinsDelta: actualCoinsDelta,
    previousDiamonds: curDiamonds,
    diamonds: nextDiamonds,
    diamondsDelta: actualDiamondsDelta,
  });
});

app.post('/api/admin/wallet/packs', requireAdminAuth, (req, res) => {
  const packId = String(req.body.packId || '').trim();
  const coins = Math.max(100, Math.floor(Number(req.body.coins || 0)));
  const priceInr = Math.max(1, Math.floor(Number(req.body.priceInr || 0)));
  if (!packId) return res.status(400).json({ error: 'packId is required' });
  WALLET_RECHARGE_PACKS[packId] = { coins, priceInr };
  broadcastDynamicCatalog();
  firestoreStore.markGlobalDirty();
  res.json({ ok: true, rechargePacks: WALLET_RECHARGE_PACKS });
});

app.post('/api/admin/cloudinary/sign', requireAdminAuth, (req, res) => {
  try {
    const kind = String(req.body?.kind || req.query?.kind || 'video').toLowerCase() === 'icon' ? 'icon' : 'video';
    const signed = signCloudinaryUploadLocal({ kind });
    res.json({ ok: true, ...signed });
  } catch (err) {
    console.error('[AdminCloudinarySign]', err);
    res.status(500).json({ error: err.message || 'Cloudinary sign failed' });
  }
});

const handleAdminStorageRawUpload = async (req, res) => {
  try {
    const kind = String(req.query.kind || 'video').toLowerCase() === 'icon' ? 'icon' : 'video';
    const buffer = req.body;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return res.status(400).json({ error: 'Empty file upload body' });
    }
    const isVideo = kind === 'video';
    const rawHeaderMime = String(req.headers['x-file-mime'] || req.headers['content-type'] || '').split(';')[0].trim();
    const contentType =
      rawHeaderMime && rawHeaderMime !== 'application/octet-stream'
        ? rawHeaderMime
        : (isVideo ? 'video/mp4' : 'image/png');
    const uploaded = await uploadMediaToCloudinaryLocal({
      buffer,
      kind,
      contentType,
    });
    res.json({ ok: true, url: uploaded.downloadUrl || uploaded.url, ...uploaded });
  } catch (err) {
    console.error('[AdminCloudinaryUpload]', err);
    res.status(500).json({ error: err.message || 'Cloudinary upload failed' });
  }
};

app.put(
  '/api/admin/storage/upload',
  requireAdminAuth,
  express.raw({ type: '*/*', limit: '85mb' }),
  handleAdminStorageRawUpload
);
app.post(
  '/api/admin/storage/upload',
  requireAdminAuth,
  express.raw({ type: '*/*', limit: '85mb' }),
  handleAdminStorageRawUpload
);

app.post('/api/admin/gifts/upload-save', requireAdminAuth, async (req, res) => {
  try {
    const id = String(req.body.id || `g_mp4_${Date.now()}`).trim();
    const name = String(req.body.name || '').trim();
    const price = Math.max(1, Math.floor(Number(req.body.price || req.body.priceCoins || 10)));
    const videoUrl = String(req.body.videoUrl || '').trim();
    const iconUrl = String(req.body.iconUrl || '').trim();
    const type = String(req.body.type || 'mp4').trim() || 'mp4';
    const category = String(req.body.category || 'Gifts').trim() || 'Gifts';
    const tag = String(req.body.tag || 'MP4').trim() || 'MP4';
    const durationSeconds = Math.max(1, Number(req.body.durationSeconds || 5.5));
    if (!name) return res.status(400).json({ error: 'Gift name is required' });
    if (!videoUrl || !iconUrl) return res.status(400).json({ error: 'Both videoUrl and iconUrl are required' });

    let savedDoc = null;
    let firestoreWarning = '';
    try {
      savedDoc = await firestoreStore.saveGiftToFirestoreCollection({
        giftId: id,
        name,
        price,
        videoUrl,
        iconUrl,
        category,
        tag,
        type,
        durationSeconds,
        active: true,
      });
    } catch (fsErr) {
      if (!firestoreStore.getStatus().firestoreConnected) {
        firestoreWarning = fsErr.message || 'Firestore standby';
        console.warn('[AdminSaveMp4Gift] Firestore standby, saved to catalog + snapshot:', firestoreWarning);
      } else {
        throw fsErr;
      }
    }

    const gift = {
      id,
      name,
      icon: iconUrl,
      priceCoins: price,
      tag,
      category,
      animationUrl: videoUrl,
      durationSeconds,
      type,
      active: true,
    };
    DYNAMIC_GIFTS_CATALOG.set(id, gift);
    giftsCustomizedByAdmin = true;
    broadcastDynamicCatalog();
    firestoreStore.markGlobalDirty();
    firestoreStore.flushDirtyState().catch(() => {});
    res.json({ ok: true, gift, firestoreDoc: savedDoc, warning: firestoreWarning || undefined });
  } catch (err) {
    console.error('[AdminSaveMp4Gift]', err);
    res.status(500).json({ error: err.message || 'Failed to save gift to database' });
  }
});

app.post('/api/admin/gifts', requireAdminAuth, async (req, res) => {
  try {
    const id = String(req.body.id || `g_${Date.now()}`).trim();
    const name = String(req.body.name || '').trim();
    const priceCoins = Math.max(1, Math.floor(Number(req.body.priceCoins || 10)));
    const category = String(req.body.category || 'Popular').trim();
    const tag = String(req.body.tag || 'HOT').trim();
    const icon = String(req.body.icon || '🎁').trim();
    const animationUrl = String(req.body.animationUrl || '').trim();
    const durationSeconds = Math.max(1, Number(req.body.durationSeconds || 3.0));
    const active = req.body.active !== false;
    const type = String(req.body.type || (animationUrl.toLowerCase().includes('.mp4') ? 'mp4' : 'standard')).trim();
    if (!name) return res.status(400).json({ error: 'Gift name is required' });

    let savedDoc = null;
    let firestoreWarning = '';
    try {
      savedDoc = await firestoreStore.saveGiftToFirestoreCollection({
        giftId: id,
        name,
        price: priceCoins,
        videoUrl: animationUrl,
        iconUrl: icon,
        category,
        tag,
        type,
        durationSeconds,
        active,
      });
    } catch (fsErr) {
      if (!firestoreStore.getStatus().firestoreConnected) {
        firestoreWarning = fsErr.message || 'Firestore standby';
        console.warn('[AdminSaveGift] Firestore standby, saved to catalog + snapshot:', firestoreWarning);
      } else {
        console.warn('[AdminSaveGift] Firestore collection save warning:', fsErr.message);
        firestoreWarning = fsErr.message || 'Firestore collection warning';
      }
    }

    const gift = { id, name, icon, priceCoins, tag, category, animationUrl, durationSeconds, type, active };
    DYNAMIC_GIFTS_CATALOG.set(id, gift);
    giftsCustomizedByAdmin = true;
    broadcastDynamicCatalog();
    firestoreStore.markGlobalDirty();
    firestoreStore.flushDirtyState().catch(() => {});
    res.json({ ok: true, gift, firestoreDoc: savedDoc, warning: firestoreWarning || undefined });
  } catch (err) {
    console.error('[AdminSaveGift]', err);
    res.status(500).json({ error: err.message || 'Failed to save gift' });
  }
});

app.delete('/api/admin/gifts/:id', requireAdminAuth, async (req, res) => {
  const id = String(req.params.id || '').trim();
  DYNAMIC_GIFTS_CATALOG.delete(id);
  giftsCustomizedByAdmin = true;
  broadcastDynamicCatalog();
  firestoreStore.markGlobalDirty();
  await firestoreStore.deleteGiftFromFirestoreCollection(id);
  firestoreStore.flushDirtyState().catch(() => {});
  res.json({ ok: true, deletedId: id });
});

// Store & Medal CRUD + Upload routes are mounted by /backend/catalog_manager/storeAndMedalCatalog.js

app.post('/api/admin/store/grant', requireAdminAuth, (req, res) => {
  const userId = String(req.body.userId || '').trim();
  const itemId = String(req.body.itemId || '').trim();
  const days = Math.max(1, Math.floor(Number(req.body.days || 7)));
  const spec = STORE_CATALOG[itemId];
  if (!userId || !spec) return res.status(400).json({ error: 'Valid userId and itemId required' });
  if (!users.has(userId)) {
    users.set(userId, { userId, user8DigitId: userId, nickname: `User ${userId}` });
  }
  const nowMs = Date.now();
  const inv = pruneAndSyncUserStore(userId, nowMs);
  const existing = inv.items.get(itemId);
  const baseExpiry = existing && Number(existing.expiresAtMs || 0) > nowMs ? Number(existing.expiresAtMs) : nowMs;
  inv.items.set(itemId, {
    itemId,
    category: spec.category,
    expiresAtMs: baseExpiry + days * STORE_DAY_MS,
    totalDaysPurchased: (existing ? Number(existing.totalDaysPurchased || 0) : 0) + days,
    giftedByName: 'Official Admin',
    purchasedAtMs: nowMs,
    itemSnapshot: buildStoreItemSnapshot(spec),
  });
  inv.equipped[spec.category] = itemId;
  pruneAndSyncUserStore(userId, nowMs);
  sendToUser(userId, buildDynamicCatalogPayload());
  sendToUser(userId, buildStoreStatePayload(userId));
  pushSystemNotificationToUser(
    userId,
    '🎁 VIP Store Item Granted!',
    `Official Admin granted you "${spec.name}" (${days} Days) and equipped it automatically!`
  );
  firestoreStore.markUserDirty(userId);
  firestoreStore.flushDirtyState().catch(() => {});
  syncAndBroadcastUserCosmeticsLive(userId);
  res.json({ ok: true, userId, itemId, days });
});

app.post('/api/admin/users/medal-level', requireAdminAuth, (req, res) => {
  const userId = String(req.body.userId || '').trim();
  if (!userId) return res.status(400).json({ error: 'userId is required' });
  const prof = users.get(userId) || { userId, user8DigitId: userId, nickname: `User ${userId}` };
  if (req.body.level !== null && req.body.level !== undefined && req.body.level !== '') {
    const newLv = Math.max(0, Math.min(50, Math.floor(Number(req.body.level))));
    const st = getOrCreateUserLevelState(userId);
    st.level = newLv;
    st.exp = LEVEL_CUMULATIVE_EXP[newLv] ?? 0;
    userLevels.set(userId, st);
    prof.level = newLv;
    broadcastUserLevelToRooms(userId, newLv);
    sendToUser(userId, buildLevelStatePayload(userId));
  }
  const medalId = String(req.body.medalId || '').trim();
  if (medalId) {
    const medals = new Set(Array.isArray(prof.unlockedMedalIds) ? prof.unlockedMedalIds : []);
    medals.add(medalId);
    prof.unlockedMedalIds = Array.from(medals);
  }
  users.set(userId, prof);
  sendToUser(userId, { type: 'USER_REGISTERED', profile: prof });
  pushSystemNotificationToUser(userId, '🏅 Profile Upgraded by Admin!', `Your Level/Medals were updated by Official Admin.`);
  firestoreStore.markUserDirty(userId);
  res.json({ ok: true, profile: prof });
});

// ============================================================================
// STRICT FAIL-CLOSED GEMINI 2.5 FLASH VISION MODERATION (POST /api/verify-image)
// ============================================================================
const verifyImageRateLimiter = new Map(); // key -> { count, windowStartMs }
const VERIFY_IMAGE_ALLOWED_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const VERIFY_IMAGE_PROMPT =
  'Check this image for any nudity, private body parts, sexual content, blood, gore, self-harm, or graphic violence. Reply ONLY with SAFE or UNSAFE.';

function hasSafeImageMagicBytes(buf) {
  if (!buf || buf.length < 12) return false;
  // Block GIF87a / GIF89a explicitly
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return false;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng =
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  const isWebp =
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50;
  return isJpeg || isPng || isWebp;
}

app.post('/api/verify-image', express.json({ limit: '6mb' }), async (req, res) => {
  try {
    // 1. Per-IP / per-user sliding window rate limit (prevents quota abuse)
    const nowMs = Date.now();
    const rawIp = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
    const userId = String(req.body?.userId || '').trim().slice(0, 64);
    const rateKey = userId ? `u:${userId}` : `ip:${rawIp}`;
    const rateEntry = verifyImageRateLimiter.get(rateKey);
    if (!rateEntry || nowMs - rateEntry.windowStartMs > 60_000) {
      verifyImageRateLimiter.set(rateKey, { count: 1, windowStartMs: nowMs });
    } else {
      rateEntry.count += 1;
      if (rateEntry.count > 20) {
        return res.status(429).json({
          approved: false,
          verdict: 'UNSAFE',
          reason: 'Too many verification requests. Please wait a moment and try again.',
        });
      }
    }
    if (verifyImageRateLimiter.size > 5000) {
      for (const [k, v] of verifyImageRateLimiter.entries()) {
        if (nowMs - v.windowStartMs > 60_000) verifyImageRateLimiter.delete(k);
      }
    }

    // 2. Extract and strictly validate image payload (fail-closed)
    const rawImage = String(
      req.body?.base64Data || req.body?.imageBase64 || req.body?.image || ''
    ).trim();
    if (!rawImage) {
      return res.status(400).json({
        approved: false,
        verdict: 'UNSAFE',
        reason: 'Missing image data.',
      });
    }

    let mimeType = String(req.body?.mimeType || 'image/jpeg').trim().toLowerCase();
    let cleanBase64 = rawImage;
    const dataUriMatch = rawImage.match(/^data:([a-zA-Z0-9.+/-]+);base64,(.+)$/s);
    if (dataUriMatch) {
      mimeType = dataUriMatch[1].toLowerCase();
      cleanBase64 = dataUriMatch[2].trim();
    } else if (cleanBase64.startsWith('base64://')) {
      cleanBase64 = cleanBase64.slice('base64://'.length).trim();
    }
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';

    if (!VERIFY_IMAGE_ALLOWED_MIMES.has(mimeType)) {
      return res.status(400).json({
        approved: false,
        verdict: 'UNSAFE',
        reason: 'Only JPG, PNG, or WebP images are allowed.',
      });
    }

    const decodedBuf = Buffer.from(cleanBase64, 'base64');
    if (!decodedBuf.length || decodedBuf.length > 4 * 1024 * 1024 || !hasSafeImageMagicBytes(decodedBuf)) {
      return res.status(400).json({
        approved: false,
        verdict: 'UNSAFE',
        reason: 'Invalid or unsupported image file.',
      });
    }

    // 3. Require server-side GEMINI_API_KEY (fail-closed if unconfigured)
    const geminiApiKey = String(
      process.env.GEMINI_API_KEY ||
      process.env.GOOGLE_API_KEY ||
      process.env.GOOGLE_GEMINI_API_KEY ||
      ''
    ).trim();
    if (!geminiApiKey) {
      console.error('[VerifyImage] GEMINI_API_KEY is not configured on the server — failing closed.');
      return res.status(503).json({
        approved: false,
        verdict: 'UNSAFE',
        code: 'GEMINI_KEY_NOT_CONFIGURED',
        reason: 'Image moderation service unavailable.',
      });
    }

    // 4. Call gemini-2.5-flash with strict fail-closed moderation prompt
    // Supports BOTH Google AI Studio keys (AIza...) and Vertex AI Express Mode keys (AQ....)
    const isVertexExpressKey = geminiApiKey.startsWith('AQ.');
    const geminiEndpoint = isVertexExpressKey
      ? `https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiApiKey)}`
      : 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';
    const geminiHeaders = isVertexExpressKey
      ? { 'Content-Type': 'application/json' }
      : { 'Content-Type': 'application/json', 'x-goog-api-key': geminiApiKey };

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20_000);
    let geminiResp;
    let geminiJson;
    try {
      geminiResp = await fetch(geminiEndpoint, {
        method: 'POST',
        headers: geminiHeaders,
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                { text: VERIFY_IMAGE_PROMPT },
                {
                  inlineData: {
                    mimeType,
                    data: cleanBase64,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 32,
            thinkingConfig: {
              thinkingBudget: 0,
            },
          },
        }),
        signal: controller.signal,
      });
      geminiJson = await geminiResp.json().catch(() => null);
    } finally {
      clearTimeout(timeoutId);
    }

    if (!geminiResp || !geminiResp.ok || !geminiJson) {
      console.warn(
        '[VerifyImage] Gemini API non-OK response:',
        geminiResp?.status,
        geminiJson?.error?.message || ''
      );
      return res.json({
        approved: false,
        verdict: 'UNSAFE',
        reason: 'Image could not be verified as safe.',
      });
    }

    // Any safety block at prompt or candidate level -> strictly UNSAFE (fail-closed)
    if (geminiJson?.promptFeedback?.blockReason) {
      return res.json({
        approved: false,
        verdict: 'UNSAFE',
        reason: 'Image blocked by safety policy.',
      });
    }

    const firstCandidate = Array.isArray(geminiJson.candidates) ? geminiJson.candidates[0] : null;
    const finishReason = String(firstCandidate?.finishReason || '').toUpperCase();
    if (
      !firstCandidate ||
      finishReason === 'SAFETY' ||
      finishReason === 'PROHIBITED_CONTENT' ||
      finishReason === 'IMAGE_SAFETY' ||
      finishReason === 'BLOCKLIST' ||
      finishReason === 'RECITATION'
    ) {
      return res.json({
        approved: false,
        verdict: 'UNSAFE',
        reason: 'Image blocked by safety policy.',
      });
    }

    const rawText = (firstCandidate?.content?.parts || [])
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join(' ')
      .trim();
    const normalizedVerdict = rawText
      .toUpperCase()
      .replace(/[^A-Z]/g, '');

    // STRICT FAIL-CLOSED: Approve ONLY if the model explicitly replies "SAFE"
    if (normalizedVerdict === 'SAFE') {
      return res.json({
        approved: true,
        verdict: 'SAFE',
      });
    }

    return res.json({
      approved: false,
      verdict: 'UNSAFE',
      reason: 'Image rejected by safety moderation.',
    });
  } catch (err) {
    console.error('[VerifyImage] Error verifying image (failing closed):', err?.message || err);
    return res.json({
      approved: false,
      verdict: 'UNSAFE',
      reason: 'Image verification failed. Please try again.',
    });
  }
});

const profileAndMedals = profileAndMedalsModule
  ? profileAndMedalsModule.initProfileAndMedalsModule({
      app,
      users,
      rooms,
      userFollowers,
      userFollowing,
      userVisitors,
      blockedUsers,
      DYNAMIC_GIFTS_CATALOG,
      DYNAMIC_MEDALS_CATALOG,
      firestoreStore,
      sendToUser,
      pushSocialSyncToUser,
      pushSystemNotificationToUser,
      broadcastDynamicCatalog,
      requireAdminAuth,
      buildUserSummary,
    })
  : null;

const catalogManager = storeAndMedalCatalogModule
  ? storeAndMedalCatalogModule.initStoreAndMedalCatalog({
      app,
      users,
      userLevels,
      STORE_CATALOG,
      DYNAMIC_MEDALS_CATALOG,
      firestoreStore,
      sendToUser,
      pushSocialSyncToUser,
      pushSystemNotificationToUser,
      broadcastDynamicCatalog,
      requireAdminAuth,
      uploadMediaToCloudinaryLocal,
      markStoreCustomized: (v) => {
        storeCustomizedByAdmin = Boolean(v);
      },
    })
  : null;

const magicBallManager = magicBallModule
  ? magicBallModule.initMagicBallModule({
      users,
      rooms,
      userLevels,
      greedyUserBalances,
      getOrInitGreedyBalance,
      recordWalletTx,
      pushWalletSyncToUser,
      sendToUser,
      broadcastToRoom,
      firestoreStore,
      safeSend,
      userKnownDevices,
      deviceUserAccounts,
      getRegisteredAccountsForDeviceKeys,
    })
  : null;

app.post('/api/admin/broadcast', requireAdminAuth, (req, res) => {
  const targetUserId = String(req.body.targetUserId || '').trim();
  const title = String(req.body.title || 'Official Notice').trim();
  const content = String(req.body.content || '').trim();
  const channel = String(req.body.channel || 'NOTIFICATION').trim();
  if (!content) return res.status(400).json({ error: 'Content is required' });

  const targets = targetUserId ? [targetUserId] : Array.from(users.keys());
  targets.forEach((uid) => {
    if (channel === 'NOTIFICATION') {
      pushSystemNotificationToUser(uid, title, content, 'Go to check');
    }
    const threadKey = getThreadKey('10000', uid);
    const list = dmThreads.get(threadKey) || [];
    const dmItem = {
      id: `dm_admin_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      fromUserId: '10000',
      fromName: 'Customer service',
      fromAvatarUri: '',
      toUserId: uid,
      toName: users.get(uid)?.nickname || `User ${uid}`,
      toAvatarUri: '',
      text: `${title}: ${content}`,
      msgType: 'TEXT',
      voiceDurationSec: 0,
      audioBase64: '',
      imageBase64: '',
      giftName: '',
      giftIcon: '',
      giftCount: 1,
      createdAtMs: Date.now(),
      isRecalled: false,
      isRead: false,
      deletedBy: [],
    };
    list.push(dmItem);
    dmThreads.set(threadKey, list);
    dmUnreadCounts.set(`${uid}:10000`, (dmUnreadCounts.get(`${uid}:10000`) || 0) + 1);
    sendToUser(uid, { type: 'NEW_DM', peerUserId: '10000', message: dmItem });
    pushSocialSyncToUser(uid);
    firestoreStore.markDmDirty(threadKey);
    firestoreStore.markUserDirty(uid);
  });
  res.json({ ok: true, sentCount: targets.length });
});

app.post('/api/admin/events', requireAdminAuth, (req, res) => {
  const rawId = String(req.body.id || '').trim();
  const id = rawId || `ev_${Date.now()}`;
  const existing = DYNAMIC_EVENTS_CATALOG.get(id) || {};
  const title = String(req.body.title ?? existing.title ?? '').trim() || 'Official Event';
  const subtitle = String(req.body.subtitle ?? existing.subtitle ?? '').trim();
  const bannerUrl = String(req.body.bannerUrl ?? existing.bannerUrl ?? '').trim();
  const rawAction = String(req.body.actionType ?? existing.actionType ?? 'WEBVIEW').trim().toUpperCase();
  const allowedActions = [
    'WEBVIEW',
    'WALLET',
    'INVITE',
    'STORE',
    'MY_ITEMS',
    'LEVEL',
    'MEDAL',
    'CUSTOMER_SERVICE',
    'ROOM',
    'FEEDBACK',
  ];
  const actionType = allowedActions.includes(rawAction) ? rawAction : 'WEBVIEW';
  let webUrl = String(req.body.webUrl ?? existing.webUrl ?? '').trim();
  if (webUrl && !/^https?:\/\//i.test(webUrl) && !webUrl.startsWith('data:')) {
    webUrl = 'https://' + webUrl;
  }
  const targetRoomId = String(req.body.targetRoomId ?? existing.targetRoomId ?? '').trim();
  const sortOrder = req.body.sortOrder !== undefined && req.body.sortOrder !== ''
    ? Math.max(1, Math.floor(Number(req.body.sortOrder) || 1))
    : (existing.sortOrder || (DYNAMIC_EVENTS_CATALOG.size + 1));
  const active = req.body.active !== undefined ? Boolean(req.body.active) : (existing.active !== false);

  if (!bannerUrl && !title) {
    return res.status(400).json({ error: 'Banner Image or Title is required' });
  }

  const ev = {
    id,
    title,
    subtitle,
    bannerUrl,
    actionType,
    webUrl,
    targetRoomId,
    sortOrder,
    active,
    createdAtMs: existing.createdAtMs || Date.now(),
    updatedAtMs: Date.now(),
  };
  DYNAMIC_EVENTS_CATALOG.set(id, ev);
  broadcastDynamicCatalog();
  firestoreStore.markGlobalDirty();
  res.json({ ok: true, event: ev, events: getSortedEventsList() });
});

app.post('/api/admin/events/toggle', requireAdminAuth, (req, res) => {
  const id = String(req.body.id || '').trim();
  const ev = DYNAMIC_EVENTS_CATALOG.get(id);
  if (!ev) return res.status(404).json({ error: 'Banner not found' });
  ev.active = req.body.active !== undefined ? Boolean(req.body.active) : !(ev.active !== false);
  ev.updatedAtMs = Date.now();
  DYNAMIC_EVENTS_CATALOG.set(id, ev);
  broadcastDynamicCatalog();
  firestoreStore.markGlobalDirty();
  res.json({ ok: true, event: ev });
});

app.delete('/api/admin/events/:id', requireAdminAuth, (req, res) => {
  const id = String(req.params.id || '').trim();
  DYNAMIC_EVENTS_CATALOG.delete(id);
  broadcastDynamicCatalog();
  firestoreStore.markGlobalDirty();
  res.json({ ok: true, deletedId: id, events: getSortedEventsList() });
});

app.delete('/api/admin/events', requireAdminAuth, (req, res) => {
  DYNAMIC_EVENTS_CATALOG.clear();
  broadcastDynamicCatalog();
  firestoreStore.markGlobalDirty();
  res.json({ ok: true, cleared: true, events: [] });
});

app.post('/api/admin/rules', requireAdminAuth, (req, res) => {
  if (req.body.maxUnfollowedDmMessages !== undefined) {
    MAX_UNFOLLOWED_DM_MESSAGES = Math.max(1, Math.floor(Number(req.body.maxUnfollowedDmMessages)));
  }
  if (req.body.maxAccountsPerDevice !== undefined) {
    MAX_ACCOUNTS_PER_DEVICE = Math.max(1, Math.floor(Number(req.body.maxAccountsPerDevice)));
  }
  if (req.body.inviteDay1Coins !== undefined) {
    INVITE_DAY1_COINS = Math.max(0, Math.floor(Number(req.body.inviteDay1Coins)));
  }
  if (req.body.inviteDay3Coins !== undefined) {
    INVITE_DAY3_COINS = Math.max(0, Math.floor(Number(req.body.inviteDay3Coins)));
  }
  if (req.body.inviteFriendWelcomeCoins !== undefined) {
    INVITE_FRIEND_WELCOME_COINS = Math.max(0, Math.floor(Number(req.body.inviteFriendWelcomeCoins)));
  }
  if (req.body.dailyCheckInCoins !== undefined) {
    DAILY_CHECKIN_REWARD_COINS = Math.max(0, Math.floor(Number(req.body.dailyCheckInCoins)));
  }
  broadcastDynamicCatalog();
  firestoreStore.markGlobalDirty();
  res.json({ ok: true, rules: buildDynamicCatalogPayload().rules });
});

app.post('/api/admin/rooms/official', requireAdminAuth, (req, res) => {
  const roomId = String(req.body.roomId || '').trim();
  const isOfficial = Boolean(req.body.isOfficial);
  const room = rooms.get(roomId);
  if (!room) return res.status(404).json({ error: 'Room not found' });
  room.isOfficial = isOfficial;
  firestoreStore.markRoomDirty(roomId);
  broadcastLiveRoomsToHome();
  res.json({ ok: true, roomId, isOfficial });
});

app.post('/api/admin/rooms/close', requireAdminAuth, (req, res) => {
  const roomId = String(req.body.roomId || '').trim();
  const room = rooms.get(roomId);
  if (!room) return res.status(404).json({ error: 'Room not found' });
  broadcastToRoom(room, { type: 'ROOM_CLOSED_BY_ADMIN', roomId, reason: 'Closed by Official Admin' });
  rooms.delete(roomId);
  broadcastLiveRoomsToHome();
  res.json({ ok: true, closedRoomId: roomId });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 4 * 1024 * 1024, perMessageDeflate: false });
const globalRocketBroadcast = globalRocketBroadcastModule
  ? globalRocketBroadcastModule.initGlobalRocketBroadcast({
      wss,
      rooms,
      users,
      resolveLiveUserAvatar,
      safeSend,
    })
  : null;

// Server-side WebSocket heartbeat to detect dead connections cleanly without kicking slow/international 4G/5G phones
const pingInterval = setInterval(() => {
  for (const ws of wss.clients) {
    const meta = clientMeta.get(ws);
    if (!meta) continue;
    meta.missedPings = (meta.missedPings || 0) + 1;
    if (meta.missedPings >= 4) {
      ws.terminate();
      continue;
    }
    try {
      ws.ping();
    } catch (_) {}
  }
}, 15000);

// Periodic memory hygiene (every 5 min) so server stays lean 24x7 under massive churn
const memoryHygieneInterval = setInterval(() => {
  for (const [uid, sockSet] of userSockets.entries()) {
    for (const s of sockSet) {
      if (!s || s.readyState !== WebSocket.OPEN) sockSet.delete(s);
    }
    if (sockSet.size === 0) userSockets.delete(uid);
  }
  for (const s of homeSubscribers) {
    if (!s || s.readyState !== WebSocket.OPEN) homeSubscribers.delete(s);
  }
  for (const room of rooms.values()) {
    if (Array.isArray(room.messages) && room.messages.length > 0) {
      room.messages = [];
    }
    for (const [uid, clientWs] of room.activeClients.entries()) {
      if (!clientWs || clientWs.readyState !== WebSocket.OPEN) {
        room.activeClients.delete(uid);
      }
    }
  }
  if (feedbacks.length > 500) {
    feedbacks.splice(0, feedbacks.length - 500);
  }
}, 5 * 60 * 1000);

wss.on('close', () => {
  clearInterval(pingInterval);
  clearInterval(memoryHygieneInterval);
});

wss.on('connection', (ws, req) => {
  // Disable Nagle's algorithm & enable TCP keepalive so 20ms international voice packets flush immediately
  try {
    req?.socket?.setNoDelay?.(true);
    req?.socket?.setKeepAlive?.(true, 15000);
  } catch (_) {}
  const forwarded = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const clientIp = forwarded || String(req?.socket?.remoteAddress || '').replace('::ffff:', '').trim();
  const meta = {
    userId: '',
    roomId: '',
    missedPings: 0,
    clientIp,
    rateWindowMs: Date.now(),
    controlCount: 0,
    voiceCount: 0,
  };
  clientMeta.set(ws, meta);
  homeSubscribers.add(ws);

  // Immediately push live rooms list + authoritative dynamic catalogs on connect
  safeSend(ws, { type: 'SERVER_CAPABILITIES', binaryVoice: true });
  safeSend(ws, { type: 'LIVE_ROOMS_UPDATE', serverNowMs: Date.now(), rooms: getLiveRoomsSummary(SCALE_CONFIG.MAX_LIVE_ROOMS_PUSH) }, 'low');
  safeSend(ws, buildDynamicCatalogPayload());
  globalRocketBroadcast?.pushActiveBroadcasts(ws);

  ws.on('pong', () => {
    meta.missedPings = 0;
  });

  ws.on('message', (rawBuffer, isBinary) => {
    meta.missedPings = 0;

    // Fast path for JFV1 binary HD voice/music frames (zero JSON/Base64 overhead)
    if (
      isBinary ||
      (Buffer.isBuffer(rawBuffer) &&
        rawBuffer.length >= 14 &&
        rawBuffer[0] === 0x4a &&
        rawBuffer[1] === 0x46 &&
        rawBuffer[2] === 0x56 &&
        rawBuffer[3] === 0x01)
    ) {
      const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
      if (buf.length < 14 || buf[0] !== 0x4a || buf[1] !== 0x46 || buf[2] !== 0x56 || buf[3] !== 0x01) return;
      const nowBinMs = Date.now();
      if (nowBinMs - meta.rateWindowMs >= 1000) {
        meta.rateWindowMs = nowBinMs;
        meta.controlCount = 0;
        meta.voiceCount = 0;
      }
      meta.voiceCount += 1;
      if (meta.voiceCount > SCALE_CONFIG.WS_VOICE_LIMIT_PER_SEC) {
        scaleMetrics.rateLimitedMessages += 1;
        return;
      }
      const kindByte = buf[4];
      const volByte = buf[5];
      const isMusicFrame = kindByte === 0x02;
      let p = 10;
      const roomLen = buf[p++];
      if (roomLen <= 0 || p + roomLen >= buf.length) return;
      const binRoomId = buf.toString('utf8', p, p + roomLen);
      p += roomLen;
      const senderLen = buf[p++];
      if (senderLen <= 0 || p + senderLen >= buf.length) return;
      const binSenderId = buf.toString('utf8', p, p + senderLen);
      p += senderLen;
      const headerPrefixEnd = p;
      if (p >= buf.length) return;
      const targetCount = buf[p++];
      let targets = null;
      if (targetCount !== 0xff) {
        targets = [];
        for (let i = 0; i < targetCount; i += 1) {
          if (p >= buf.length) return;
          const tLen = buf[p++];
          if (tLen <= 0 || p + tLen > buf.length) return;
          targets.push(buf.toString('utf8', p, p + tLen));
          p += tLen;
        }
      }
      if (p >= buf.length) return;
      const room = rooms.get(binRoomId);
      if (!room) return;
      const voiceUid = String(binSenderId || meta.userId || '');
      if (voiceUid && isUserRestricted(voiceUid)) return;
      if (!isMusicFrame && !shouldForwardVoiceSpeaker(room, voiceUid, volByte, nowBinMs)) {
        return;
      }
      if (voiceUid) {
        userLastMicSpokeAt.set(voiceUid, nowBinMs);
        if (!isMusicFrame && volByte >= 3 && p < buf.length) {
          recordUserVoiceFrame(voiceUid, buf.subarray(p));
        }
      }
      let outBuf;
      if (targetCount === 0xff) {
        outBuf = buf;
      } else {
        const audioLen = buf.length - p;
        outBuf = Buffer.allocUnsafe(headerPrefixEnd + 1 + audioLen);
        buf.copy(outBuf, 0, 0, headerPrefixEnd);
        outBuf[headerPrefixEnd] = 0xff;
        buf.copy(outBuf, headerPrefixEnd + 1, p, buf.length);
      }
      const mutedSet = room.mutedListeners;
      if (Array.isArray(targets)) {
        for (const targetId of targets) {
          if (targetId === binSenderId) continue;
          if (mutedSet && mutedSet.has(targetId)) continue;
          const targetWs = room.activeClients.get(targetId);
          sendWithBackpressure(targetWs, outBuf, 'voice');
        }
      } else {
        const excludeUid = binSenderId || meta.userId;
        for (const [uid, clientWs] of room.activeClients.entries()) {
          if (excludeUid && uid === excludeUid) continue;
          if (mutedSet && mutedSet.has(uid)) continue;
          sendWithBackpressure(clientWs, outBuf, 'voice');
        }
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(rawBuffer.toString());
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    // Lightweight per-socket anti-flood rate limiter (exempts PING; higher budget for real-time voice)
    const nowMs = Date.now();
    if (nowMs - meta.rateWindowMs >= 1000) {
      meta.rateWindowMs = nowMs;
      meta.controlCount = 0;
      meta.voiceCount = 0;
    }
    if (msg.type === 'VOICE_FRAME') {
      meta.voiceCount += 1;
      if (meta.voiceCount > SCALE_CONFIG.WS_VOICE_LIMIT_PER_SEC) {
        scaleMetrics.rateLimitedMessages += 1;
        return;
      }
    } else if (msg.type !== 'PING' && msg.type !== 'WEBRTC_SIGNAL') {
      meta.controlCount += 1;
      if (meta.controlCount > SCALE_CONFIG.WS_CONTROL_LIMIT_PER_SEC) {
        scaleMetrics.rateLimitedMessages += 1;
        return;
      }
    }

    switch (msg.type) {
      case 'PING': {
        safeSend(ws, {
          type: 'PONG',
          ts: Date.now(),
          binaryVoice: true,
          clientSentElapsedMs: Number(msg.clientSentElapsedMs || 0),
        });
        break;
      }

      case 'SYNC_DEVICE_ACCOUNT_SLOTS': {
        const integrity = msg.deviceIntegrity;
        const keys = getDeviceKeysFromIntegrity(integrity);
        if (keys.length > 0 && Array.isArray(msg.localAccounts)) {
          let changed = false;
          msg.localAccounts.slice(0, MAX_ACCOUNTS_PER_DEVICE).forEach((acc) => {
            if (!acc || typeof acc !== 'object') return;
            const id8 = String(acc.user8DigitId || acc.userId || '').trim();
            if (id8.length !== 8) return;
            const currentList = getRegisteredAccountsForDeviceKeys(keys);
            const alreadyPresent = currentList.some((item) => item.user8DigitId === id8);
            if (alreadyPresent || currentList.length < MAX_ACCOUNTS_PER_DEVICE) {
              upsertAccountSlotAcrossDeviceKeys(keys, {
                user8DigitId: id8,
                accountUid: String(acc.accountUid || id8),
                nickname: String(acc.nickname || ''),
                avatarUri: String(acc.avatarUri || ''),
                gender: String(acc.gender || 'Boy'),
                bio: String(acc.bio || 'Welcome to JustFun'),
                country: String(acc.country || 'India'),
                level: Number(acc.level || 0),
                profileCompleted: Boolean(acc.profileCompleted ?? true),
                createdAtMs: Number(acc.createdAtMs || Date.now()),
              });
              changed = true;
            }
          });
          if (changed) {
            saveDeviceAccountLedgerToDisk(keys);
          }
        }
        const authoritativeAccounts = getRegisteredAccountsForDeviceKeys(keys);
        safeSend(ws, {
          type: 'DEVICE_ACCOUNT_SLOTS_STATE',
          maxAccounts: MAX_ACCOUNTS_PER_DEVICE,
          usedAccounts: authoritativeAccounts.length,
          accounts: authoritativeAccounts,
        });
        break;
      }

      case 'REGISTER_USER': {
        const profile = msg.profile;
        if (!profile || !profile.userId) break;
        const uid = String(profile.userId);
        const accountUid = String(profile.accountUid || uid);

        const banCheck = isUserOrDeviceBanned(uid, msg.deviceIntegrity || null);
        if (banCheck.banned) {
          safeSend(ws, {
            type: 'ACCOUNT_BANNED',
            userId: uid,
            reason: banCheck.reason,
            bannedAtMs: Date.now(),
          });
          break;
        }

        if (msg.deviceIntegrity) {
          const slotCheck = evaluateServerDeviceAccountSlot(
            uid,
            accountUid,
            profile,
            msg.deviceIntegrity
          );
          if (!slotCheck.allowed) {
            safeSend(ws, {
              type: 'DEVICE_ACCOUNT_LIMIT_BLOCKED',
              maxAccounts: MAX_ACCOUNTS_PER_DEVICE,
              usedAccounts: Array.isArray(slotCheck.allowedAccounts) ? slotCheck.allowedAccounts.length : MAX_ACCOUNTS_PER_DEVICE,
              allowedAccounts: slotCheck.allowedAccounts || [],
              error: slotCheck.error,
            });
            break;
          }
          safeSend(ws, {
            type: 'DEVICE_ACCOUNT_SLOTS_STATE',
            maxAccounts: MAX_ACCOUNTS_PER_DEVICE,
            usedAccounts: Array.isArray(slotCheck.accounts) ? slotCheck.accounts.length : 0,
            accounts: slotCheck.accounts || [],
          });
        }

        // Detach any previously bound account on this same WebSocket so multi-account switches on 1 phone never cross-receive events
        if (meta.userId && meta.userId !== uid) {
          if (meta.roomId) {
            removeUserFromRoom(ws, meta.roomId, meta.userId);
            meta.roomId = '';
          }
          const prevSet = userSockets.get(meta.userId);
          if (prevSet) {
            prevSet.delete(ws);
            if (prevSet.size === 0) userSockets.delete(meta.userId);
          }
        }
        meta.userId = uid;
        addUserSocket(uid, ws);
        safeSend(ws, buildDynamicCatalogPayload());

        const existing = users.get(uid) || {};
        const srvLevelState = userLevels.get(uid);
        const isActiveCatalogMedal = (mid) => {
          const m = DYNAMIC_MEDALS_CATALOG.get(String(mid || '').trim());
          return Boolean(m && m.active !== false);
        };
        const mergedUnlockedMedals = Array.from(
          new Set([
            ...(Array.isArray(existing.unlockedMedalIds) ? existing.unlockedMedalIds : []),
            ...(Array.isArray(profile.unlockedMedalIds) ? profile.unlockedMedalIds : []),
          ].filter(isActiveCatalogMedal))
        );
        const unlockedMedalSet = new Set(mergedUnlockedMedals);
        const rawEquippedSource = Array.isArray(existing.equippedMedalIds)
          ? existing.equippedMedalIds
          : (Array.isArray(profile.equippedMedalIds) ? profile.equippedMedalIds : []);
        const mergedEquippedMedals = rawEquippedSource
          .filter((mid) => isActiveCatalogMedal(mid) && unlockedMedalSet.has(mid))
          .slice(0, 10);
        const mergedPhotos = profile.photosExplicit === true && Array.isArray(profile.photos)
          ? profile.photos.slice(0, 4)
          : (Array.isArray(profile.photos) && profile.photos.length > 0
            ? profile.photos.slice(0, 4)
            : (Array.isArray(existing.photos) ? existing.photos.slice(0, 4) : []));
        const incomingAvatar = profile.avatarUri !== undefined ? String(profile.avatarUri || '') : undefined;
        const safeAvatarUri =
          incomingAvatar !== undefined && incomingAvatar !== '' && !incomingAvatar.includes('/api/media/')
            ? incomingAvatar
            : (existing.avatarUri || incomingAvatar || '');
        const incomingBg = profile.bgUrl !== undefined ? String(profile.bgUrl || '') : undefined;
        const safeBgUrl =
          incomingBg !== undefined && incomingBg !== '' && !incomingBg.includes('/api/media/')
            ? incomingBg
            : (existing.bgUrl || '');
        const merged = {
          ...existing,
          ...profile,
          userId: uid,
          user8DigitId: uid,
          accountUid,
          avatarUri: safeAvatarUri,
          bgUrl: safeBgUrl,
          photos: mergedPhotos,
          unlockedMedalIds: mergedUnlockedMedals,
          equippedMedalIds: mergedEquippedMedals,
          medalProgress: existing.medalProgress || profile.medalProgress || {},
          receivedGifts: Array.isArray(existing.receivedGifts) && existing.receivedGifts.length > 0
            ? existing.receivedGifts
            : (Array.isArray(profile.receivedGifts) ? profile.receivedGifts : []),
          level: srvLevelState ? srvLevelState.level : Number(profile.level ?? existing.level ?? 0),
          // Keep server-authoritative charm points if higher than client cache
          totalCharmPoints: Math.max(Number(existing.totalCharmPoints || 0), Number(profile.totalCharmPoints || 0)),
          updatedAt: Date.now(),
        };
        users.set(uid, merged);
        pruneAndSyncUserStore(uid);
        if (msg.deviceIntegrity) {
          recordUserDeviceIntegrity(uid, msg.deviceIntegrity, meta.clientIp);
          saveInviteSecurityLedgerToDisk([uid], getDeviceKeysFromIntegrity(msg.deviceIntegrity));
        }
        firestoreStore.markUserDirty(uid);
        evaluateInviteDay3Retention(uid, msg.deviceIntegrity || null);
        if (catalogManager) catalogManager.onUserLogin(uid);
        const latestProf = users.get(uid) || merged;
        const activeRestr = getActiveRestriction(uid);
        safeSend(ws, {
          type: 'USER_REGISTERED',
          profile: {
            ...latestProf,
            restrictedUntilMs: activeRestr.restrictedUntilMs,
            restrictionReason: activeRestr.reason,
          },
        });
        safeSend(ws, buildStoreStatePayload(uid, msg.deviceIntegrity || null));
        safeSend(ws, {
          type: 'RESTRICTION_STATUS',
          userId: uid,
          isRestricted: activeRestr.isRestricted,
          restrictedUntilMs: activeRestr.restrictedUntilMs,
          remainingMs: activeRestr.remainingMs,
          serverNowMs: Date.now(),
          reason: activeRestr.reason,
          showPopup: false,
        });
        safeSend(ws, {
          type: 'MEDAL_PROGRESS_SYNC',
          userId: uid,
          medalProgress: latestProf.medalProgress || {},
          unlockedMedalIds: latestProf.unlockedMedalIds || [],
          equippedMedalIds: latestProf.equippedMedalIds || [],
        });
        safeSend(ws, buildSocialSnapshotForUser(uid));
        safeSend(ws, buildInviteStatePayload(uid, msg.deviceIntegrity || null));
        safeSend(ws, buildWalletStatePayload(uid, msg.deviceIntegrity || null));
        safeSend(ws, buildStoreStatePayload(uid, msg.deviceIntegrity || null));
        break;
      }

      case 'GET_USERS': {
        const viewerId = meta.userId || '';
        const list = Array.from(users.values())
          .slice(0, 50)
          .map((u) => buildUserSummary(u, viewerId))
          .filter(Boolean);
        safeSend(ws, {
          type: 'USERS_LIST',
          users: list,
        });
        break;
      }

      case 'SUBSCRIBE_HOME': {
        homeSubscribers.add(ws);
        safeSend(ws, { type: 'LIVE_ROOMS_UPDATE', serverNowMs: Date.now(), rooms: getLiveRoomsSummary() });
        safeSend(ws, buildDynamicCatalogPayload());
        if (msg.userId) {
          const uid = String(msg.userId);
          meta.userId = uid;
          addUserSocket(uid, ws);
          const ownRoom = rooms.get(uid);
          if (ownRoom) {
            const ownRoomDp = ownRoom.hostAvatarUri && !String(ownRoom.hostAvatarUri).startsWith('res://')
              ? toLightweightMediaUrl(ownRoom.hostAvatarUri, 'room', ownRoom.id)
              : '';
            safeSend(ws, {
              type: 'MY_ROOM_UPDATE',
              room: {
                id: ownRoom.id,
                title: ownRoom.title,
                announcement: ownRoom.announcement,
                hostId: ownRoom.hostId,
                hostName: ownRoom.hostName,
                hostAvatarUri: ownRoomDp,
                onlineCount: ownRoom.activeClients.size,
                isLive: ownRoom.activeClients.size > 0,
                isLockedRoom: Boolean(ownRoom.roomPassword),
              },
            });
          }
          safeSend(ws, buildSocialSnapshotForUser(uid));
        }
        break;
      }

      case 'SEARCH_ALL': {
        const query = msg.query || '';
        const viewerId = msg.viewerId || meta.userId || '';
        const results = searchRoomsAndUsers(query, viewerId);
        safeSend(ws, {
          type: 'SEARCH_RESULTS',
          query,
          rooms: results.rooms,
          users: results.users,
        });
        break;
      }

      case 'GET_USER_PROFILE': {
        const viewerUserId = String(msg.viewerUserId || meta.userId || '');
        const targetUserId = String(msg.targetUserId || '');
        if (!targetUserId) break;
        if (viewerUserId && viewerUserId !== targetUserId && isPairInteractionBlocked(viewerUserId, targetUserId)) {
          safeSend(ws, {
            type: 'USER_PROFILE_DETAIL',
            profile: buildHiddenUserSummary(targetUserId, viewerUserId),
          });
          break;
        }
        const shouldRecordVisit = msg.recordVisit !== false;
        if (shouldRecordVisit) {
          recordProfileVisit(viewerUserId, targetUserId);
          firestoreStore.markUserDirty(targetUserId);
        }
        const target = users.get(targetUserId) || {
          userId: targetUserId,
          user8DigitId: targetUserId,
          nickname: rooms.get(targetUserId)?.hostName || `User ${targetUserId}`,
          avatarUri: rooms.get(targetUserId)?.hostAvatarUri || '',
        };
        safeSend(ws, {
          type: 'USER_PROFILE_DETAIL',
          profile: buildUserSummary(target, viewerUserId),
        });
        if (shouldRecordVisit) {
          pushSocialSyncToUser(targetUserId);
        }
        break;
      }

      case 'LOGOUT_USER': {
        const oldUid = String(meta.userId || msg.userId || '');
        if (meta.roomId && oldUid) {
          removeUserFromRoom(ws, meta.roomId, oldUid);
          meta.roomId = '';
        }
        if (oldUid) {
          const oldSet = userSockets.get(oldUid);
          if (oldSet) {
            oldSet.delete(ws);
            if (oldSet.size === 0) userSockets.delete(oldUid);
          }
        }
        meta.userId = '';
        break;
      }

      case 'FOLLOW_USER': {
        const fromUserId = String(msg.fromUserId || meta.userId || '');
        const targetUserId = String(msg.targetUserId || '');
        if (!fromUserId || !targetUserId || fromUserId === targetUserId) break;
        if (isUserRestricted(fromUserId)) {
          sendRestrictedActionDenied(ws, fromUserId, 'Follow');
          break;
        }
        if (isPairInteractionBlocked(fromUserId, targetUserId)) {
          safeSend(ws, {
            type: 'FOLLOW_STATE_UPDATED',
            peerUserId: targetUserId,
            isFollowedByMe: false,
            isFollowingMe: false,
            isMutualFollow: false,
            severedByBlock: true,
          });
          pushSocialSyncToUser(fromUserId);
          break;
        }

        const targetFollowersSet = getOrCreateSet(userFollowers, targetUserId);
        const everFollowedSet = getOrCreateSet(userEverFollowedBy, targetUserId);
        const isNewUniqueFollower = !everFollowedSet.has(fromUserId) && !targetFollowersSet.has(fromUserId);

        getOrCreateSet(userFollowing, fromUserId).add(targetUserId);
        targetFollowersSet.add(fromUserId);
        everFollowedSet.add(fromUserId);

        const followerProfile = users.get(fromUserId) || {};
        const fromName = followerProfile.nickname || `User ${fromUserId}`;
        const fromAvatarUri = toLightweightMediaUrl(followerProfile.avatarUri || '', 'avatar', fromUserId);
        const nowMs = Date.now();
        const isNowMutual = Boolean(userFollowing.get(targetUserId)?.has(fromUserId));

        if (isNewUniqueFollower) {
          let alerts = userFollowAlerts.get(targetUserId);
          if (!alerts) {
            alerts = [];
            userFollowAlerts.set(targetUserId, alerts);
          }
          alerts = [
            {
              fromUserId,
              fromName,
              fromAvatarUri,
              timestampMs: nowMs,
              isRead: false,
            },
            ...alerts.filter((a) => a.fromUserId !== fromUserId),
          ].slice(0, 30);
          userFollowAlerts.set(targetUserId, alerts);

          pushSystemNotificationToUser(
            targetUserId,
            isNowMutual ? 'Mutual Follow Unlocked! 🎉' : 'New Follower 👋',
            isNowMutual
              ? `${fromName} followed you back! You can now send unlimited real-time messages to each other.`
              : `${fromName} started following you! Follow back to unlock unlimited 1-on-1 chat.`,
            'Say Hi'
          );

          sendToUser(targetUserId, {
            type: 'FOLLOW_NOTIFICATION',
            fromUserId,
            fromName,
            fromAvatarUri,
            timestampMs: nowMs,
            isMutualFollow: isNowMutual,
            isNewUniqueFollower: true,
          });
        }
        sendToUser(fromUserId, {
          type: 'FOLLOW_STATE_UPDATED',
          peerUserId: targetUserId,
          isFollowedByMe: true,
          isFollowingMe: isNowMutual,
          isMutualFollow: isNowMutual,
        });
        sendToUser(targetUserId, {
          type: 'FOLLOW_STATE_UPDATED',
          peerUserId: fromUserId,
          isFollowedByMe: isNowMutual,
          isFollowingMe: true,
          isMutualFollow: isNowMutual,
        });

        pushSocialSyncToUser(fromUserId);
        pushSocialSyncToUser(targetUserId);
        firestoreStore.markUserDirty(fromUserId);
        firestoreStore.markUserDirty(targetUserId);
        if (magicBallManager && isNewUniqueFollower) {
          const activeFollowRoom = (msg.roomId && rooms.get(String(msg.roomId))) || (meta.roomId && rooms.get(String(meta.roomId))) || null;
          magicBallManager.onUserFollowed({
            room: activeFollowRoom,
            fromUserId,
            targetUserId,
            isNewUniqueFollower,
          });
        }
        break;
      }

      case 'UNFOLLOW_USER': {
        const fromUserId = String(msg.fromUserId || meta.userId || '');
        const targetUserId = String(msg.targetUserId || '');
        if (!fromUserId || !targetUserId) break;
        if (isUserRestricted(fromUserId)) {
          sendRestrictedActionDenied(ws, fromUserId, 'Unfollow');
          break;
        }

        userFollowing.get(fromUserId)?.delete(targetUserId);
        userFollowers.get(targetUserId)?.delete(fromUserId);

        const peerStillFollowsFrom = Boolean(userFollowing.get(targetUserId)?.has(fromUserId));
        sendToUser(fromUserId, {
          type: 'FOLLOW_STATE_UPDATED',
          peerUserId: targetUserId,
          isFollowedByMe: false,
          isFollowingMe: peerStillFollowsFrom,
          isMutualFollow: false,
        });
        sendToUser(targetUserId, {
          type: 'FOLLOW_STATE_UPDATED',
          peerUserId: fromUserId,
          isFollowedByMe: peerStillFollowsFrom,
          isFollowingMe: false,
          isMutualFollow: false,
        });

        pushSocialSyncToUser(fromUserId);
        pushSocialSyncToUser(targetUserId);
        firestoreStore.markUserDirty(fromUserId);
        firestoreStore.markUserDirty(targetUserId);
        break;
      }

      case 'GET_SOCIAL_STATE': {
        const uid = String(msg.userId || meta.userId || '');
        if (uid) {
          addUserSocket(uid, ws);
          safeSend(ws, buildSocialSnapshotForUser(uid));
        }
        break;
      }

      case 'DM_TYPING': {
        const fromUserId = String(msg.fromUserId || meta.userId || '');
        const toUserId = String(msg.toUserId || '');
        if (!fromUserId || !toUserId || toUserId === '10000') break;
        if (isPairInteractionBlocked(fromUserId, toUserId)) break;
        sendToUser(toUserId, {
          type: 'DM_TYPING',
          fromUserId,
          toUserId,
          isTyping: Boolean(msg.isTyping),
          ts: Date.now(),
        });
        break;
      }

      case 'SEND_DM': {
        const fromUserId = String(msg.fromUserId || meta.userId || '');
        const toUserId = String(msg.toUserId || '');
        const text = String(msg.text || '');
        const msgType = String(msg.msgType || 'TEXT');
        const hasMedia = Boolean(msg.audioBase64 || msg.imageBase64 || msg.giftName);
        if (!fromUserId || !toUserId || (!text.trim() && !hasMedia)) break;

        // Enforce 24h Restricted Mode on all user DMs (only Greedy Baby & Room Listen allowed)
        if (toUserId !== '10000' && isUserRestricted(fromUserId)) {
          sendRestrictedActionDenied(ws, fromUserId, 'Direct Message');
          safeSend(ws, {
            type: 'DM_REJECTED',
            peerUserId: toUserId,
            reason: 'ACCOUNT_RESTRICTED_24H',
            rejectedMessageId: String(msg.id || ''),
            message: '🔒 Aapki ID 24h ke liye restricted hai. Abhi DM bhejna band hai!',
          });
          break;
        }

        // Server-side DM Content Safety Filter (blocks profanity/gali-galoch & other app names/links/numbers)
        if (toUserId !== '10000' && text.trim() && msgType === 'TEXT') {
          const check = checkAbuseOrOtherAppText(text);
          if (check.blocked) {
            recordUserActivity(fromUserId, 'BLOCKED_VIOLATION', text, `DM:${toUserId}`);
            safeSend(ws, {
              type: 'DM_REJECTED',
              peerUserId: toUserId,
              reason: check.reason,
              rejectedMessageId: String(msg.id || ''),
              message: check.reason === 'PROFANITY_BLOCKED'
                ? '⚠️ DM mein gali-galoch ya galat bhasha bhejna strictly mana hai!'
                : '⚠️ DM mein dusre app ka naam (WhatsApp/Insta/Telegram etc.), link ya number share karna mana hai!',
            });
            break;
          }
          recordUserActivity(fromUserId, 'DM', text, toUserId);
        }

        const threadKey = getThreadKey(fromUserId, toUserId);
        let thread = dmThreads.get(threadKey);
        if (!thread) {
          thread = [];
          dmThreads.set(threadKey, thread);
        }

        // Enforce real block, permanent room ban block, DM privacy & 5-Message Mutual Follow rules for user-to-user chat
        if (toUserId !== '10000') {
          if (isPairInteractionBlocked(fromUserId, toUserId)) {
            safeSend(ws, {
              type: 'DM_REJECTED',
              peerUserId: toUserId,
              reason: 'BLOCKED',
              rejectedMessageId: String(msg.id || ''),
              message: 'Cannot send message: user is blocked',
            });
            break;
          }
          if (userDmPrivacy.get(toUserId) === 'FOLLOWING' && !(userFollowing.get(toUserId)?.has(fromUserId))) {
            safeSend(ws, {
              type: 'DM_REJECTED',
              peerUserId: toUserId,
              reason: 'FOLLOWING_ONLY',
              rejectedMessageId: String(msg.id || ''),
              message: 'This user only accepts messages from people they follow',
            });
            break;
          }

          // Real-Time 5-Message Limit before Mutual Follow (Follow Back Required)
          const iFollowPeer = Boolean(userFollowing.get(fromUserId)?.has(toUserId));
          const peerFollowsMe = Boolean(userFollowing.get(toUserId)?.has(fromUserId));
          const isMutualFollow = iFollowPeer && peerFollowsMe;
          const sentBySenderCount = thread.filter(
            (m) => m.fromUserId === fromUserId && !m.isRecalled
          ).length;

          if (!isMutualFollow && sentBySenderCount >= MAX_UNFOLLOWED_DM_MESSAGES) {
            safeSend(ws, {
              type: 'DM_REJECTED',
              peerUserId: toUserId,
              reason: 'FOLLOW_BACK_REQUIRED',
              rejectedMessageId: String(msg.id || ''),
              sentCount: sentBySenderCount,
              maxAllowed: MAX_UNFOLLOWED_DM_MESSAGES,
              iFollowPeer,
              peerFollowsMe,
              message: '5 message se jyada nahi jayega! Follow back ke baad hi message jayega.',
            });
            break;
          }
        }

        const fromProfile = users.get(fromUserId) || {};
        const toProfile =
          toUserId === '10000'
            ? { nickname: 'Customer service', avatarUri: '' }
            : users.get(toUserId) || {};
        const fromName = msg.fromName || fromProfile.nickname || `User ${fromUserId}`;
        const fromAvatarUri = msg.fromAvatarUri || fromProfile.avatarUri || '';
        const toName = msg.toName || toProfile.nickname || `User ${toUserId}`;
        const toAvatarUri = msg.toAvatarUri || toProfile.avatarUri || '';

        const dmItem = {
          id: msg.id || `dm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          fromUserId,
          fromName,
          fromAvatarUri,
          toUserId,
          toName,
          toAvatarUri,
          text,
          msgType,
          voiceDurationSec: Number(msg.voiceDurationSec || 0),
          audioBase64: msg.audioBase64 || '',
          imageBase64: msg.imageBase64 || '',
          giftName: msg.giftName || '',
          giftIcon: msg.giftIcon || '',
          giftCount: Number(msg.giftCount || 1),
          createdAtMs: Number(msg.createdAtMs || Date.now()),
          isRecalled: false,
          isRead: toUserId === '10000',
          deletedBy: [],
        };
        thread.push(dmItem);
        if (thread.length > 150) {
          thread = thread.slice(-100);
          dmThreads.set(threadKey, thread);
        }
        firestoreStore.markDmDirty(threadKey);

        if (toUserId === '10000') {
          sendToUser(fromUserId, { type: 'NEW_DM', peerUserId: '10000', message: dmItem });
          pushSocialSyncToUser(fromUserId);
          setTimeout(() => {
            sendToUser(fromUserId, {
              type: 'DM_TYPING',
              fromUserId: '10000',
              toUserId: fromUserId,
              isTyping: true,
              ts: Date.now(),
            });
          }, 250);
          setTimeout(() => {
            sendToUser(fromUserId, {
              type: 'DM_TYPING',
              fromUserId: '10000',
              toUserId: fromUserId,
              isTyping: false,
              ts: Date.now(),
            });
            const lower = text.toLowerCase();
            let csReply =
              'Hello! Just Fun Official Support here. How can we assist you with your account, coins, voice room, or friends today?';
            if (lower.includes('follow') || lower.includes('message') || lower.includes('5')) {
              csReply =
                'Chat Rule: Bina mutual follow (Follow Back) ke aap kisi user ko maximum 5 messages bhej sakte hain. Jab dono ek dusre ko follow kar lenge, tab unlimited real-time messages bhej sakte hain!';
            } else if (lower.includes('coin') || lower.includes('recharge') || lower.includes('wallet') || lower.includes('diamond')) {
              csReply =
                'Wallet Support: Coins recharge aur Diamond exchange real-time server se sync hote hain. Aap Me -> Wallet me ja kar apna balance aur transaction history dekh sakte hain.';
            } else if (lower.includes('invite') || lower.includes('code') || lower.includes('refer')) {
              csReply =
                'Invite Rewards: Apने dosto ko apna 8-digit ID code share karein! Har valid friend invite par 250,000 Coins tak milte hain.';
            } else if (lower.includes('id') || lower.includes('account') || lower.includes('login')) {
              csReply =
                'Account Security: Ek phone me maximum 3 IDs banayi ja sakti hain. Aapki teeno IDs hamesha safe rehti hain.';
            }
            const replyItem = {
              id: `dm_cs_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              fromUserId: '10000',
              fromName: 'Customer service',
              fromAvatarUri: '',
              toUserId: fromUserId,
              toName: fromName,
              toAvatarUri: fromAvatarUri,
              text: csReply,
              msgType: 'TEXT',
              voiceDurationSec: 0,
              audioBase64: '',
              imageBase64: '',
              giftName: '',
              giftIcon: '',
              giftCount: 1,
              createdAtMs: Date.now(),
              isRecalled: false,
              isRead: true,
              deletedBy: [],
            };
            const curThread = dmThreads.get(threadKey) || [];
            curThread.push(replyItem);
            dmThreads.set(threadKey, curThread);
            firestoreStore.markDmDirty(threadKey);
            sendToUser(fromUserId, { type: 'NEW_DM', peerUserId: '10000', message: replyItem });
            pushSocialSyncToUser(fromUserId);
          }, 1050);
          break;
        }

        // Increment unread counter for recipient
        const unreadKey = `${toUserId}:${fromUserId}`;
        dmUnreadCounts.set(unreadKey, (dmUnreadCounts.get(unreadKey) || 0) + 1);

        sendToUser(toUserId, { type: 'NEW_DM', peerUserId: fromUserId, message: dmItem });
        sendToUser(fromUserId, { type: 'NEW_DM', peerUserId: toUserId, message: dmItem });
        pushSocialSyncToUser(toUserId);
        pushSocialSyncToUser(fromUserId);
        break;
      }

      case 'DELETE_DM_THREAD': {
        const userId = String(msg.userId || meta.userId || '');
        const peerUserId = String(msg.peerUserId || '');
        if (!userId || !peerUserId) break;
        const threadKey = getThreadKey(userId, peerUserId);
        dmUnreadCounts.set(`${userId}:${peerUserId}`, 0);
        dmThreads.delete(threadKey);
        firestoreStore.markDmDirty(threadKey);
        pushSocialSyncToUser(userId);
        break;
      }

      case 'DELETE_DM_MESSAGE': {
        const userId = String(msg.userId || meta.userId || '');
        const peerUserId = String(msg.peerUserId || '');
        const msgId = String(msg.msgId || '');
        if (!userId || !peerUserId || !msgId) break;
        const threadKey = getThreadKey(userId, peerUserId);
        const thread = dmThreads.get(threadKey);
        if (thread) {
          for (const item of thread) {
            if (item.id === msgId) {
              if (!Array.isArray(item.deletedBy)) item.deletedBy = [];
              if (!item.deletedBy.includes(userId)) item.deletedBy.push(userId);
            }
          }
          firestoreStore.markDmDirty(threadKey);
        }
        sendToUser(userId, { type: 'DM_MESSAGE_DELETED', peerUserId, msgId });
        pushSocialSyncToUser(userId);
        break;
      }

      case 'BLOCK_USER': {
        const fromUserId = String(msg.fromUserId || meta.userId || '');
        const targetUserId = String(msg.targetUserId || '');
        if (!fromUserId || !targetUserId || fromUserId === targetUserId) break;
        if (isUserRestricted(fromUserId)) {
          sendRestrictedActionDenied(ws, fromUserId, 'Block User');
          break;
        }
        let map = blockedUsers.get(fromUserId);
        if (!map) {
          map = new Map();
          blockedUsers.set(fromUserId, map);
        }
        const targetProf = users.get(targetUserId) || {};
        map.set(targetUserId, {
          userId: targetUserId,
          nickname: msg.targetNickname || targetProf.nickname || `User ${targetUserId}`,
          avatarUri: msg.targetAvatarUri || targetProf.avatarUri || '',
          blockedAtMs: Date.now(),
        });
        severMutualFollowBetween(fromUserId, targetUserId);
        // If target is currently inside blocker's room (or blocker is inside target's room), kick immediately
        for (const room of rooms.values()) {
          const ownerId = getRoomHostOwnerId(room);
          if ((ownerId === fromUserId && room.activeClients.has(targetUserId)) ||
              (ownerId === targetUserId && room.activeClients.has(fromUserId))) {
            const kickUid = ownerId === fromUserId ? targetUserId : fromUserId;
            const kickWs = room.activeClients.get(kickUid);
            if (kickWs) {
              const kMeta = clientMeta.get(kickWs);
              if (kMeta && kMeta.roomId === room.id) kMeta.roomId = '';
            }
            userRoomStayTracking.delete(kickUid);
            removeUserFromRoom(kickWs || null, room.id, kickUid);
            sendToUser(kickUid, {
              type: 'ROOM_JOIN_REJECTED',
              roomId: room.id,
              userId: kickUid,
              isPermanent: true,
              kickedLive: true,
              reason: 'You are permanently blocked from entering this room.',
            });
          }
        }
        firestoreStore.markUserDirty(fromUserId);
        firestoreStore.markUserDirty(targetUserId);
        firestoreStore.flushDirtyState().catch(() => {});
        pushSocialSyncToUser(fromUserId);
        pushSocialSyncToUser(targetUserId);
        break;
      }

      case 'UNBLOCK_USER': {
        const fromUserId = String(msg.fromUserId || meta.userId || '');
        const targetUserId = String(msg.targetUserId || '');
        if (!fromUserId || !targetUserId) break;
        if (isUserRestricted(fromUserId)) {
          sendRestrictedActionDenied(ws, fromUserId, 'Unblock User');
          break;
        }
        blockedUsers.get(fromUserId)?.delete(targetUserId);
        firestoreStore.markUserDirty(fromUserId);
        pushSocialSyncToUser(fromUserId);
        pushSocialSyncToUser(targetUserId);
        break;
      }

      case 'SET_DM_PRIVACY': {
        const uid = String(msg.userId || meta.userId || '');
        if (!uid) break;
        userDmPrivacy.set(uid, msg.mode === 'FOLLOWING' ? 'FOLLOWING' : 'ALL');
        firestoreStore.markUserDirty(uid);
        pushSocialSyncToUser(uid);
        break;
      }

      case 'SUBMIT_REPORT': {
        const reporterId = String(msg.reporterId || meta.userId || '').trim();
        const targetUserId = String(msg.targetUserId || '').trim();
        const targetRoomId = String(msg.targetRoomId || '').trim();
        const reason = String(msg.reason || 'Abuse').trim();
        const details = String(msg.details || '').trim();
        const clientEvidenceMessages = Array.isArray(msg.evidenceMessages) ? msg.evidenceMessages.slice(-8) : [];
        const now = Date.now();

        if (targetUserId && targetUserId === reporterId) {
          safeSend(ws, {
            type: 'REPORT_ACK',
            reportId: 'self',
            verified: false,
            actionTaken: 'INVALID',
            message: 'You cannot report your own ID.',
          });
          break;
        }

        // If target is already restricted for 24h, acknowledge immediately without redundant AI calls
        if (targetUserId && isUserRestricted(targetUserId)) {
          safeSend(ws, {
            type: 'REPORT_ACK',
            reportId: 'already_restricted',
            verified: true,
            actionTaken: 'ALREADY_RESTRICTED',
            message: 'This user ID is already restricted for 24 hours.',
          });
          break;
        }

        // Cooldown per reporter -> target (60s) to stop spam while allowing real re-reports
        const dedupeKey = `${reporterId}:${targetUserId || targetRoomId}`;
        const prevReportAt = Number(reportDedupeMap.get(dedupeKey) || 0);
        if (reporterId && prevReportAt > 0 && (now - prevReportAt) < REPORT_COOLDOWN_MS) {
          safeSend(ws, {
            type: 'REPORT_ACK',
            reportId: 'duplicate',
            duplicate: true,
            verified: false,
            actionTaken: 'ALREADY_REPORTED',
            message: 'Report already submitted recently. Please wait a moment.',
          });
          break;
        }
        if (reporterId) reportDedupeMap.set(dedupeKey, now);

        // Async AI Report Verification (Gemini 2.5 Flash — checks Text Chat + DM + Live Mic Audio!)
        (async () => {
          try {
            const evidence = targetUserId
              ? await verifyReportWithGeminiAI({
                  targetUserId,
                  reporterId,
                  targetRoomId,
                  reason,
                  details,
                  clientEvidenceMessages,
                })
              : {
                  verified: false,
                  aiChecked: false,
                  category: normalizePunishmentCategory(reason),
                  likelyFakeMic: false,
                  summary: 'Room report queued for Admin review',
                };

            let status = 'PENDING_REVIEW';
            let proofStatus = evidence.likelyFakeMic
              ? 'LIKELY_FAKE_MIC'
              : evidence.aiChecked
                ? 'AI_CLEAN'
                : 'NEEDS_REVIEW';
            const cleanCategory = normalizePunishmentCategory(evidence.category, reason);

            if (evidence.verified && targetUserId && targetUserId !== reporterId) {
              // DIRECT 24-HOUR ID RESTRICTION — NO WARNING!
              apply24HourRestriction(
                targetUserId,
                cleanCategory,
                evidence.summary,
                evidence.aiChecked ? 'AI_VERIFIED' : 'AUTO_VERIFIED',
                RESTRICTION_DEFAULT_HOURS
              );
              status = 'AUTO_RESTRICTED_24H';
              proofStatus = evidence.aiChecked ? 'AI_VERIFIED_24H' : 'VERIFIED_PROOF';
            }

            const record = {
              id: `rep_${now}_${Math.random().toString(36).slice(2, 6)}`,
              reporterId,
              targetUserId,
              targetRoomId,
              reason: cleanCategory,
              details,
              status,
              proofStatus,
              proofDetails: evidence.summary,
              createdAt: now,
            };
            reports.push(record);
            if (reports.length > 500) reports.shift();

            safeSend(ws, {
              type: 'REPORT_ACK',
              reportId: record.id,
              verified: Boolean(evidence.verified),
              category: cleanCategory,
              actionTaken: evidence.verified ? 'RESTRICTED_24H' : 'QUEUED_FOR_REVIEW',
              message: evidence.verified
                ? `AI verified ${cleanCategory} — ID(${targetUserId}) restricted for 24 hours!`
                : 'Report checked by AI — no confirmed abuse proof right now. Queued for review.',
            });
          } catch (repErr) {
            console.error('[SUBMIT_REPORT] Async verification error:', repErr?.message || repErr);
            safeSend(ws, {
              type: 'REPORT_ACK',
              reportId: `rep_err_${now}`,
              verified: false,
              actionTaken: 'QUEUED_FOR_REVIEW',
              message: 'Report submitted for review.',
            });
          }
        })();
        break;
      }

      case 'RECALL_DM': {
        const userId = String(msg.userId || meta.userId || '');
        const peerUserId = String(msg.peerUserId || '');
        const msgId = String(msg.msgId || '');
        if (!userId || !peerUserId || !msgId) break;
        const threadKey = getThreadKey(userId, peerUserId);
        const thread = dmThreads.get(threadKey);
        if (thread) {
          for (const item of thread) {
            if (item.id === msgId) {
              item.isRecalled = true;
            }
          }
          firestoreStore.markDmDirty(threadKey);
        }
        sendToUser(userId, { type: 'DM_RECALLED', peerUserId, msgId });
        sendToUser(peerUserId, { type: 'DM_RECALLED', peerUserId: userId, msgId });
        pushSocialSyncToUser(userId);
        pushSocialSyncToUser(peerUserId);
        break;
      }

      case 'MARK_DM_READ': {
        const userId = String(msg.userId || meta.userId || '');
        const peerUserId = String(msg.peerUserId || '');
        if (!userId || !peerUserId) break;
        dmUnreadCounts.set(`${userId}:${peerUserId}`, 0);
        const threadKey = getThreadKey(userId, peerUserId);
        const thread = dmThreads.get(threadKey);
        let markedAny = false;
        if (thread) {
          for (const item of thread) {
            if (item.toUserId === userId && !item.isRead) {
              item.isRead = true;
              markedAny = true;
            }
          }
          if (markedAny) firestoreStore.markDmDirty(threadKey);
        }
        if (markedAny && peerUserId !== '10000') {
          sendToUser(peerUserId, {
            type: 'DM_READ_RECEIPT',
            peerUserId: userId,
            readerUserId: userId,
            readAtMs: Date.now(),
          });
          pushSocialSyncToUser(peerUserId);
        }
        pushSocialSyncToUser(userId);
        break;
      }

      case 'MARK_SYSTEM_NOTICES_READ': {
        const userId = String(msg.userId || meta.userId || '');
        if (!userId) break;
        const notices = getOrInitSystemNotices(userId);
        for (const n of notices) n.isRead = true;
        const alerts = userFollowAlerts.get(userId) || [];
        for (const a of alerts) a.isRead = true;
        firestoreStore.markUserDirty(userId);
        pushSocialSyncToUser(userId);
        break;
      }

      case 'SEND_GIFT_TX': {
        const fromUserId = String(msg.fromUserId || meta.userId || '');
        const singleTarget = String(msg.targetUserId || '');
        const targetListRaw = Array.isArray(msg.targetUserIds)
          ? msg.targetUserIds.map((id) => String(id || '').trim()).filter(Boolean)
          : [];
        const uniqueTargets = Array.from(new Set(
          targetListRaw.length > 0 ? targetListRaw : (singleTarget ? [singleTarget] : [])
        ));
        const roomId = String(msg.roomId || meta.roomId || '');
        const charmDelta = Math.max(0, Math.floor(Number(msg.charmDelta || 0)));
        const coinsSpent = Math.max(0, Math.floor(Number(msg.coinsSpent || charmDelta)));
        const txId = String(msg.txId || '').trim();
        if (!fromUserId || coinsSpent <= 0) break;
        if (isUserRestricted(fromUserId)) {
          sendRestrictedActionDenied(ws, fromUserId, 'Send Gift');
          break;
        }
        if (uniqueTargets.some((tUid) => tUid && tUid !== fromUserId && isPairInteractionBlocked(fromUserId, tUid))) {
          safeSend(ws, {
            type: 'WALLET_ACTION_RESULT',
            action: 'SPEND',
            success: false,
            error: 'Action blocked: cannot send gift to this user.',
          });
          pushWalletSyncToUser(fromUserId);
          break;
        }
        if (meta.userId && fromUserId !== meta.userId) break;
        if (!meta.userId) meta.userId = fromUserId;
        addUserSocket(fromUserId, ws);

        pruneWalletTxCache();
        if (txId && walletProcessedTxIds.has(txId)) {
          // Idempotent duplicate after reconnect: just re-sync wallet & rocket state cleanly
          pushWalletSyncToUser(fromUserId);
          if (roomId && rooms.has(roomId)) {
            safeSend(ws, {
              type: 'ROCKET_STATE_UPDATE',
              ackedTxId: txId,
              rocketState: buildRocketStatePayload(rooms.get(roomId)),
            });
          }
          break;
        }

        // Authoritative balance check / pre-paid spend tx linkage (prevents free gifts & double deduction)
        const prePaidTxId = msg.prePaidTxId ? String(msg.prePaidTxId) : '';
        let authorizedSpend = false;
        if (prePaidTxId && walletProcessedTxIds.has(prePaidTxId)) {
          const txEntry = walletProcessedTxIds.get(prePaidTxId);
          if (txEntry && txEntry.userId === fromUserId && Number(txEntry.remainingGiftCoins || 0) >= coinsSpent) {
            txEntry.remainingGiftCoins -= coinsSpent;
            walletProcessedTxIds.set(prePaidTxId, txEntry);
            authorizedSpend = true;
          }
        }
        if (!authorizedSpend) {
          const senderBal = getOrInitGreedyBalance(fromUserId);
          if (senderBal < coinsSpent) {
            safeSend(ws, {
              type: 'WALLET_ACTION_RESULT',
              action: 'SPEND',
              success: false,
              error: 'Insufficient Coins balance for gift!',
            });
            pushWalletSyncToUser(fromUserId);
            if (roomId && rooms.has(roomId)) {
              safeSend(ws, {
                type: 'ROCKET_STATE_UPDATE',
                ackedTxId: txId,
                rocketState: buildRocketStatePayload(rooms.get(roomId)),
              });
            }
            break;
          }
          greedyUserBalances.set(fromUserId, senderBal - coinsSpent);
          recordWalletTx(
            fromUserId,
            'COIN_USAGE',
            `Gift: ${msg.giftName || 'Gift'} x${Number(msg.giftCount || 1)}${uniqueTargets.length > 1 ? ` (${uniqueTargets.length} mics)` : ''}`,
            `-${coinsSpent.toLocaleString('en-US')} Coins`,
            false,
            txId || null
          );
          pushWalletSyncToUser(fromUserId);
        }

        if (txId) {
          walletProcessedTxIds.set(txId, {
            userId: fromUserId,
            amount: coinsSpent,
            remainingGiftCoins: 0,
            createdAtMs: Date.now(),
          });
        }

        const perTargetCoins = uniqueTargets.length > 0
          ? Math.max(1, Math.floor(coinsSpent / uniqueTargets.length))
          : coinsSpent;
        const perTargetCharm = uniqueTargets.length === 1 && charmDelta > 0
          ? charmDelta
          : perTargetCoins;

        for (const tUid of uniqueTargets) {
          if (!tUid || perTargetCharm <= 0) continue;
          const existing = users.get(tUid) || { userId: tUid, user8DigitId: tUid };
          existing.totalCharmPoints = Number(existing.totalCharmPoints || 0) + perTargetCharm;
          if (msg.giftName) {
            const gifts = Array.isArray(existing.receivedGifts) ? [...existing.receivedGifts] : [];
            const gIdx = gifts.findIndex((g) => g.name === msg.giftName);
            const gCount = Number(msg.giftCount || 1);
            if (gIdx >= 0) {
              gifts[gIdx] = {
                ...gifts[gIdx],
                count: Number(gifts[gIdx].count || 0) + gCount,
                charmValue: Number(gifts[gIdx].charmValue || 0) + perTargetCharm,
              };
            } else {
              gifts.push({
                id: msg.giftId || `g_${Date.now()}`,
                name: msg.giftName,
                icon: msg.giftIcon || '🎁',
                count: gCount,
                charmValue: perTargetCharm,
              });
            }
            existing.receivedGifts = gifts.slice(0, 30);
          }
          users.set(tUid, existing);
          if (catalogManager) catalogManager.onCharmUpdated(tUid, existing.totalCharmPoints);
          firestoreStore.markUserDirty(tUid);
          pushSocialSyncToUser(tUid);

          // Credit authoritative Diamonds to receiver (1 Coin gift = 1 Diamond, exchange = 33%)
          if (tUid !== fromUserId && perTargetCoins > 0) {
            const curDiamonds = getOrInitDiamondsBalance(tUid);
            userDiamonds.set(tUid, curDiamonds + perTargetCoins);
            recordWalletTx(
              tUid,
              'DIAMOND_INCOME',
              `Gift Income: ${msg.giftName || 'Gift'} x${Number(msg.giftCount || 1)}`,
              `+${perTargetCoins.toLocaleString('en-US')} Diamonds`,
              true
            );
            pushWalletSyncToUser(tUid);
          }
        }

        if (fromUserId && coinsSpent > 0) {
          const giftSendExp = Math.max(1, Math.floor(coinsSpent / 5));
          grantUserExp(fromUserId, giftSendExp, 'GIFT_SEND');
          creditInviteGiftCommission(fromUserId, coinsSpent);
          if (profileAndMedals && typeof profileAndMedals.onGiftTransactionCompleted === 'function') {
            profileAndMedals.onGiftTransactionCompleted({
              fromUserId,
              uniqueTargets,
              coinsSpent,
              perTargetCharm,
              giftId: msg.giftId || '',
              giftName: msg.giftName || '',
              giftIcon: msg.giftIcon || '',
              giftCount: Number(msg.giftCount || 1),
            });
          }
          firestoreStore.markUserDirty(fromUserId);
        }

        if (roomId && coinsSpent > 0) {
          const room = rooms.get(roomId) || getOrCreateRoom(roomId, { hostId: roomId });
          if (room) {
            firestoreStore.markRoomDirty(room.id);
            room.roomTotalCharm = Number(room.roomTotalCharm || 0) + coinsSpent;
            const senderProf = users.get(fromUserId) || {};
            const contribEntry = {
              userId: fromUserId,
              nickname: msg.fromName || senderProf.nickname || `User ${fromUserId}`,
              avatarUri: msg.fromAvatarUri || senderProf.avatarUri || '',
              level: Number(userLevels.get(fromUserId)?.level ?? senderProf.level ?? 0),
              gender: senderProf.gender || 'Boy',
            };
            ['daily', 'weekly', 'monthly'].forEach((period) => {
              const map = room.roomContributions[period];
              const prev = map.get(fromUserId);
              map.set(fromUserId, {
                ...contribEntry,
                coins: Number(prev?.coins || 0) + coinsSpent,
              });
            });
            // Rocket Launcher Fuel Progression & Launch Trigger (25L / 50L / 1Cr)
            ensureRocketDailyFresh(room);
            const rs = room.rocketState;
            if (!rs.allLaunched) {
              rs.currentExp = Number(rs.currentExp || 0) + coinsSpent;
              const prevRc = rs.contributors.get(fromUserId);
              rs.contributors.set(fromUserId, {
                userId: fromUserId,
                nickname: contribEntry.nickname,
                avatarUri: contribEntry.avatarUri,
                coins: Number(prevRc?.coins || 0) + coinsSpent,
              });

              while (!rs.allLaunched) {
                const lvl = Math.min(3, Math.max(1, Number(rs.level || 1)));
                const target = ROCKET_TARGETS[lvl] || ROCKET_TARGETS[1];
                if (rs.currentExp < target) break;

                const excess = rs.currentExp - target;
                const sortedContribs = Array.from(rs.contributors.values())
                  .sort((a, b) => Number(b.coins || 0) - Number(a.coins || 0));
                const eligibleTopContribs = sortedContribs.filter(
                  (c) => Number(c.coins || 0) >= ROCKET_MIN_TOP_COINS
                );
                const topGifter = eligibleTopContribs[0] || sortedContribs[0] || {
                  userId: fromUserId,
                  nickname: contribEntry.nickname,
                  avatarUri: contribEntry.avatarUri,
                  coins: coinsSpent,
                };

                const { rewardsByUser, expByUser, winners, totalPoolCoins } = computeRocketLaunchRewards(lvl, eligibleTopContribs, room);
                const launchId = `rocket_${room.id}_L${lvl}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
                const launchedAtMs = Date.now();

                const resolvedTopGifterAvatar = resolveLiveUserAvatar(topGifter.userId, topGifter.avatarUri);
                const resolvedTopGifterName = users.get(topGifter.userId)?.nickname || topGifter.nickname || 'Top Gifter';

                rs.history.unshift({
                  launchId,
                  level: lvl,
                  topGifterId: topGifter.userId,
                  topGifterName: resolvedTopGifterName,
                  topGifterAvatarUri: resolvedTopGifterAvatar,
                  totalPoolCoins,
                  launchedAtMs,
                });
                rs.history = rs.history.slice(0, 30);

                // Credit Rocket 1x EXP AND Rocket Blast Coins authoritatively on server
                for (const [winnerUid, expAmt] of Object.entries(expByUser)) {
                  if (Number(expAmt) > 0) {
                    grantUserExp(winnerUid, Number(expAmt), `ROCKET_L${lvl}`);
                  }
                }
                for (const [winnerUid, coinAmtRaw] of Object.entries(rewardsByUser)) {
                  const coinAmt = Math.floor(Number(coinAmtRaw || 0));
                  if (coinAmt > 0) {
                    const prevB = getOrInitGreedyBalance(winnerUid);
                    const nextB = Math.min(GREEDY_MAX_BALANCE, prevB + coinAmt);
                    greedyUserBalances.set(winnerUid, nextB);
                    firestoreStore.markUserDirty(winnerUid);
                    recordWalletTx(
                      winnerUid,
                      'COIN_USAGE',
                      `Lv.${lvl} Rocket Blast Reward`,
                      `+${coinAmt.toLocaleString('en-US')} Coins`,
                      true,
                      `rocket_win_${launchId}_${winnerUid}`
                    );
                    pushWalletSyncToUser(winnerUid);
                  }
                }
                for (const w of winners) {
                  let grantedStoreItem = false;
                  if (w.frameItemId && Number(w.frameDays || 0) > 0) {
                    grantedStoreItem = grantStoreItemReward(w.userId, w.frameItemId, w.frameDays, `Lv.${lvl} Rocket TOP${w.rank}`) || grantedStoreItem;
                  }
                  if (w.vehicleItemId && Number(w.vehicleDays || 0) > 0) {
                    grantedStoreItem = grantStoreItemReward(w.userId, w.vehicleItemId, w.vehicleDays, `Lv.${lvl} Rocket Reward`) || grantedStoreItem;
                  }
                  if (grantedStoreItem) {
                    sendToUser(w.userId, buildStoreStatePayload(w.userId));
                  }
                }

                const rocketLaunchPayload = {
                  type: 'ROCKET_LAUNCHED',
                  roomId: room.id,
                  launchId,
                  level: lvl,
                  topGifterId: topGifter.userId,
                  topGifterName: resolvedTopGifterName,
                  topGifterAvatarUri: resolvedTopGifterAvatar,
                  totalPoolCoins,
                  rewardsByUser,
                  expByUser,
                  winners,
                  launchedAtMs,
                };
                if (!Array.isArray(rs.activeLaunches)) rs.activeLaunches = [];
                rs.activeLaunches = rs.activeLaunches
                  .filter((entry) => entry && launchedAtMs < Number(entry.expiresAtMs || 0))
                  .slice(-4);
                rs.activeLaunches.push({
                  launchId,
                  expiresAtMs: launchedAtMs + ROCKET_LAUNCH_REPLAY_WINDOW_MS,
                  payload: rocketLaunchPayload,
                });
                broadcastToRoom(room, rocketLaunchPayload);
                globalRocketBroadcast?.onRocketLaunched({
                  room,
                  level: lvl,
                  topGifter: {
                    userId: topGifter.userId,
                    nickname: resolvedTopGifterName,
                    avatarUri: resolvedTopGifterAvatar,
                  },
                  totalPoolCoins,
                  launchId,
                });

                const sysMsg = {
                  id: `sys_rocket_${launchId}`,
                  senderId: 'system',
                  senderName: 'System',
                  message: `🚀 Lv.${lvl} Rocket launched! Top Fueler: ${topGifter.nickname || 'VIP'} • ${totalPoolCoins.toLocaleString()} coins shared!`,
                  isSystem: true,
                  createdAtMs: launchedAtMs,
                };
                // Ephemeral pass-through broadcast only — never store in server RAM or Firestore
                broadcastToRoom(room, { type: 'NEW_MESSAGE', roomId: room.id, message: sysMsg });

                if (lvl < 3) {
                  rs.level = lvl + 1;
                  rs.currentExp = excess;
                  rs.contributors = new Map();
                  if (excess > 0) {
                    rs.contributors.set(fromUserId, {
                      userId: fromUserId,
                      nickname: contribEntry.nickname,
                      avatarUri: contribEntry.avatarUri,
                      coins: excess,
                    });
                  }
                } else {
                  rs.allLaunched = true;
                  rs.currentExp = target;
                  break;
                }
              }
            }

            if (!rs.allLaunched) {
              const afterLvl = Math.min(3, Math.max(1, Number(rs.level || 1)));
              globalRocketBroadcast?.onRocketProgress({
                room,
                level: afterLvl,
                currentExp: Number(rs.currentExp || 0),
                targetExp: ROCKET_TARGETS[afterLvl] || ROCKET_TARGETS[1],
                contributor: contribEntry,
              });
            }

            const rocketPayload = buildRocketStatePayload(room);
            safeSend(ws, {
              type: 'ROCKET_STATE_UPDATE',
              ackedTxId: txId,
              rocketState: rocketPayload,
            });
            broadcastToRoom(room, {
              type: 'ROCKET_STATE_UPDATE',
              ackedTxId: txId,
              rocketState: rocketPayload,
            });
            broadcastToRoom(room, buildContributionsPayload(room));
            broadcastToRoom(room, buildRoomSnapshot(room));
            magicBallManager?.onGiftSent({
              room,
              fromUserId,
              uniqueTargets,
              giftCount: Number(msg.giftCount || 1),
            });
          }
        }
        break;
      }

      case 'GET_ROCKET_STATE': {
        const room = rooms.get(String(msg.roomId || ''));
        if (room) {
          safeSend(ws, {
            type: 'ROCKET_STATE_UPDATE',
            rocketState: buildRocketStatePayload(room),
          });
          replayActiveRocketLaunches(ws, room);
        }
        break;
      }

      case 'GET_ROOM_CONTRIBUTIONS': {
        const room = rooms.get(String(msg.roomId || ''));
        if (room) {
          safeSend(ws, buildContributionsPayload(room));
        }
        break;
      }

      case 'ROOM_SOUND_EFFECT': {
        const room = rooms.get(String(msg.roomId || ''));
        if (!room) break;
        const soundSender = String(msg.senderId || meta.userId || '');
        if (soundSender && isUserRestricted(soundSender)) {
          sendRestrictedActionDenied(ws, soundSender, 'Sound Effect');
          break;
        }
        broadcastToRoom(room, {
          type: 'ROOM_SOUND_EFFECT',
          roomId: room.id,
          senderId: soundSender,
          senderName: String(msg.senderName || 'User'),
          effectId: String(msg.effectId || 'applause'),
          effectName: String(msg.effectName || 'Applause'),
          emoji: String(msg.emoji || '👏'),
        });
        break;
      }

      case 'VERIFY_ROOM_PASSWORD': {
        const roomId = String(msg.roomId || '');
        const pin = String(msg.password || '');
        const room = rooms.get(roomId);
        const ok = !room || !room.roomPassword || room.roomPassword === pin;
        safeSend(ws, {
          type: 'ROOM_PASSWORD_RESULT',
          roomId,
          ok,
        });
        break;
      }

      case 'CREATE_OR_SAVE_ROOM': {
        const { roomId, title, announcement, hostId, hostName, hostAvatarUri, roomPassword } = msg;
        if (!roomId) break;
        const creatorUid = String(hostId || meta.userId || '');
        if (creatorUid && isUserRestricted(creatorUid)) {
          sendRestrictedActionDenied(ws, creatorUid, 'Room Settings');
          break;
        }
        const room = getOrCreateRoom(roomId, {
          title,
          announcement,
          hostId,
          hostName,
          hostAvatarUri,
          roomPassword: roomPassword || '',
        });
        if (title) room.title = title;
        if (announcement) room.announcement = announcement;
        if (hostId) room.hostId = hostId;
        if (hostName) room.hostName = hostName;
        if (hostAvatarUri && !String(hostAvatarUri).includes('/api/media/')) room.hostAvatarUri = hostAvatarUri;
        if (roomPassword !== undefined) room.roomPassword = String(roomPassword || '');
        room.updatedAt = Date.now();
        firestoreStore.markRoomDirty(room.id);
        scheduleRoomSnapshotBroadcast(room);
        broadcastLiveRoomsToHome();
        break;
      }

      case 'JOIN_ROOM': {
        const { roomId, userId, title, announcement, isHost, hostName, hostAvatarUri } = msg;
        if (!roomId || !userId) break;

        const cleanJoinRoomId = String(roomId);
        const cleanJoinUserId = String(userId);
        const existingCheckRoom = rooms.get(cleanJoinRoomId);
        const checkOwnerId = existingCheckRoom ? getRoomHostOwnerId(existingCheckRoom) : cleanJoinRoomId;
        if (cleanJoinUserId !== checkOwnerId) {
          const activeBan = existingCheckRoom ? getActiveRoomBanEntry(existingCheckRoom, cleanJoinUserId) : null;
          const pairBlocked = isPairInteractionBlocked(checkOwnerId, cleanJoinUserId);
          if (activeBan || pairBlocked) {
            const isPerm = Boolean(activeBan?.isPermanent || pairBlocked);
            const banUntilTs = Number(activeBan?.banUntilTimestamp || 0);
            const remainingMins = Math.max(1, Math.floor(Math.max(60000, banUntilTs - Date.now()) / 60000));
            const rejectReason = isPerm
              ? 'You are permanently blocked from entering this room.'
              : `You have been banned from this room. Please try again after ${remainingMins} minutes.`;
            safeSend(ws, {
              type: 'ROOM_JOIN_REJECTED',
              roomId: cleanJoinRoomId,
              userId: cleanJoinUserId,
              isPermanent: isPerm,
              banUntilTimestamp: banUntilTs,
              kickedLive: false,
              reason: rejectReason,
            });
            pushSocialSyncToUser(cleanJoinUserId);
            break;
          }
        }

        const timerKey = `${cleanJoinRoomId}:${cleanJoinUserId}`;
        if (pendingDisconnectTimers.has(timerKey)) {
          clearTimeout(pendingDisconnectTimers.get(timerKey));
          pendingDisconnectTimers.delete(timerKey);
        }

        if (meta.roomId && meta.roomId !== cleanJoinRoomId) {
          removeUserFromRoom(ws, meta.roomId, meta.userId || cleanJoinUserId);
        }

        meta.userId = cleanJoinUserId;
        meta.roomId = cleanJoinRoomId;
        addUserSocket(meta.userId, ws);

        const room = getOrCreateRoom(cleanJoinRoomId, {
          title,
          announcement,
          hostId: isHost ? cleanJoinUserId : cleanJoinRoomId,
          hostName,
          hostAvatarUri,
        });

        // O(1) cleanup of any previous room held by other sockets of this same user (avoids scanning all rooms)
        const existingUserSockets = userSockets.get(cleanJoinUserId);
        if (existingUserSockets) {
          for (const otherWs of existingUserSockets) {
            const otherMeta = clientMeta.get(otherWs);
            if (otherMeta && otherMeta.roomId && otherMeta.roomId !== cleanJoinRoomId) {
              removeUserFromRoom(otherWs, otherMeta.roomId, cleanJoinUserId);
            }
          }
        }

        if (isHost) {
          if (title) room.title = title;
          if (announcement) room.announcement = announcement;
          room.hostId = cleanJoinUserId;
          if (hostName) room.hostName = hostName;
          if (hostAvatarUri && !String(hostAvatarUri).includes('/api/media/')) {
            room.hostAvatarUri = hostAvatarUri;
          }
          syncEquippedThemeToHostRooms(cleanJoinUserId, false);
        }

        const wasAlreadyInRoom = room.activeClients.has(cleanJoinUserId);
        room.activeClients.set(cleanJoinUserId, ws);
        if (room.mutedListeners) room.mutedListeners.delete(cleanJoinUserId);
        room.updatedAt = Date.now();
        const prevStay = userRoomStayTracking.get(cleanJoinUserId);
        if (!prevStay || prevStay.roomId !== cleanJoinRoomId) {
          const nowTs = Date.now();
          userRoomStayTracking.set(cleanJoinUserId, {
            roomId: cleanJoinRoomId,
            joinedAtMs: nowTs,
            lastClaimAtMs: nowTs,
          });
        }

        // Send immediate snapshot to the joining user; coalesce fan-out to other room members in large rooms
        if (room.activeClients.size >= SCALE_CONFIG.ROOM_COALESCE_THRESHOLD) {
          safeSend(ws, buildRoomSnapshot(room));
          scheduleRoomSnapshotBroadcast(room);
        } else {
          broadcastToRoom(room, buildRoomSnapshot(room));
        }
        safeSend(ws, buildContributionsPayload(room));
        replayActiveRocketLaunches(ws, room);
        globalRocketBroadcast?.pushActiveBroadcasts(ws);
        broadcastLiveRoomsToHome();
        if (catalogManager) catalogManager.onRoomJoined(userId, roomId);
        magicBallManager?.onRoomJoined(room, userId);

        // Broadcast live Room Entry Animation to all participants when user enters with an equipped Vehicle
        if (!wasAlreadyInRoom) {
          const eqEntry = resolveUserEquippedVehicleEntry(userId);
          if (eqEntry) {
            const uProfile = users.get(String(userId));
            const rawEntryAvatar = String(
              uProfile?.avatarUri || (isHost ? hostAvatarUri : '') || msg.userAvatarUri || ''
            );
            const resolvedEntryName = String(
              uProfile?.nickname || (isHost ? hostName : '') || msg.userName || `User ${userId}`
            );
            broadcastToRoom(room, {
              type: 'ROOM_ENTRY_EFFECT',
              roomId: String(roomId),
              userId: String(userId),
              userName: resolvedEntryName,
              userAvatarUri: toLightweightMediaUrl(rawEntryAvatar, 'avatar', userId),
              userLevel: Number(uProfile?.level || 0),
              ...eqEntry,
              ts: Date.now(),
            });
          }
        }
        break;
      }

      case 'LEAVE_ROOM': {
        const targetRoomId = msg.roomId || meta.roomId;
        const targetUserId = msg.userId || meta.userId;
        const timerKey = `${targetRoomId}:${targetUserId}`;
        if (pendingDisconnectTimers.has(timerKey)) {
          clearTimeout(pendingDisconnectTimers.get(timerKey));
          pendingDisconnectTimers.delete(timerKey);
        }
        if (meta.roomId === targetRoomId) {
          meta.roomId = '';
        }
        removeUserFromRoom(ws, targetRoomId, targetUserId);
        break;
      }

      case 'UPDATE_SEATS': {
        const { roomId, updatedSeats, localUserId, currentLocalSeatIndex, isModeratorSeatEdit } = msg;
        const room = rooms.get(roomId);
        if (!room || !Array.isArray(updatedSeats)) break;
        const seatActorId = String(localUserId || meta.userId || '');
        if (seatActorId && isUserRestricted(seatActorId)) {
          if (currentLocalSeatIndex !== null && currentLocalSeatIndex !== undefined) {
            sendRestrictedActionDenied(ws, seatActorId, 'Mic Seat');
            safeSend(ws, buildRoomSnapshot(room));
            break;
          }
          if (isModeratorSeatEdit) {
            sendRestrictedActionDenied(ws, seatActorId, 'Room Moderator Action');
            safeSend(ws, buildRoomSnapshot(room));
            break;
          }
        }

        if (seatActorId && getActiveRoomBanEntry(room, seatActorId)) {
          safeSend(ws, buildRoomSnapshot(room));
          break;
        }

        room.seats = room.seats.map((serverSeat, idx) => {
          const localSeat = updatedSeats[idx] || serverSeat;
          const serverOccId = serverSeat.occupiedUserId || null;
          const localOccId = localSeat.occupiedUserId || null;

          if (currentLocalSeatIndex !== null && currentLocalSeatIndex !== undefined && idx === currentLocalSeatIndex && localUserId) {
            const effLocked = isModeratorSeatEdit ? Boolean(localSeat.isLocked) : Boolean(serverSeat.isLocked);
            const effForceMuted = isModeratorSeatEdit ? Boolean(localSeat.isForceMuted) : Boolean(serverSeat.isForceMuted);
            const effMuted = Boolean(localSeat.isMuted) || effForceMuted;
            return {
              ...serverSeat,
              ...localSeat,
              seatIndex: idx,
              occupiedUserId: localSeat.occupiedUserId || serverSeat.occupiedUserId || localUserId,
              isLocked: effLocked,
              isForceMuted: effForceMuted,
              isMuted: effMuted,
            };
          } else if (localUserId && idx !== currentLocalSeatIndex && (serverOccId === localUserId || localOccId === localUserId)) {
            const base = isModeratorSeatEdit ? localSeat : serverSeat;
            const effForceMuted = isModeratorSeatEdit ? Boolean(localSeat.isForceMuted) : Boolean(serverSeat.isForceMuted);
            return {
              ...base,
              seatIndex: idx,
              isLocked: isModeratorSeatEdit ? Boolean(localSeat.isLocked) : Boolean(serverSeat.isLocked),
              isForceMuted: effForceMuted,
              occupiedUserId: null,
              occupiedNickname: null,
              occupiedAvatarUri: null,
              occupiedFrameUrl: null,
              occupiedFrameScalePercent: 128,
              isSpeaking: false,
              isMuted: effForceMuted,
            };
          } else if (isModeratorSeatEdit) {
            return {
              ...serverSeat,
              ...localSeat,
              seatIndex: idx,
            };
          }
          return serverSeat;
        });

        room.updatedAt = Date.now();
        scheduleRoomSnapshotBroadcast(room);
        magicBallManager?.onSeatsUpdated(room);
        break;
      }

      case 'UPDATE_ROOM_FIELDS': {
        const { roomId, fields } = msg;
        const room = rooms.get(roomId);
        if (!room || !fields) break;
        const actorUid = String(meta.userId || '');
        if (actorUid && isUserRestricted(actorUid)) {
          sendRestrictedActionDenied(ws, actorUid, 'Room Settings');
          break;
        }

        const prevBanMap = new Map();
        if (Array.isArray(room.bannedUsers)) {
          for (const prevB of room.bannedUsers) {
            const pUid = String(prevB?.userId || '').trim();
            if (pUid) prevBanMap.set(pUid, prevB);
          }
        }

        const allowedKeys = [
          'title',
          'announcement',
          'hostId',
          'hostName',
          'hostAvatarUri',
          'isHostOnOtherSeat',
          'isHostMuted',
          'themeDrawableResId',
          'roomThemeItemId',
          'roomThemeUrl',
          'roomThemeName',
          'isAdminChatOnly',
          'chatClearedAt',
          'roomPassword',
          'adminUsers',
          'bannedChatUserIds',
          'bannedUsers',
          'categoryTag',
          'countryName',
        ];
        for (const key of allowedKeys) {
          if (fields[key] !== undefined) {
            if (key === 'hostAvatarUri') {
              const incomingRoomDp = String(fields[key] || '').trim();
              if (!incomingRoomDp || incomingRoomDp.includes('/api/media/')) continue;
              room.hostAvatarUri = incomingRoomDp;
            } else {
              room[key] = fields[key] === null ? '' : fields[key];
            }
          }
        }

        let liveClientsOrSeatsModified = false;
        const socialSyncTargets = new Set();
        if (fields.bannedUsers !== undefined) {
          const ownerId = getRoomHostOwnerId(room);
          if (ownerId) socialSyncTargets.add(ownerId);
          if (actorUid) socialSyncTargets.add(actorUid);

          const nextBanList = Array.isArray(room.bannedUsers) ? room.bannedUsers : [];
          const nextBanMap = new Map();
          const nowMs = Date.now();
          let anyFollowSevered = false;

          for (const ban of nextBanList) {
            const bUid = String(ban?.userId || '').trim();
            if (!bUid || (ownerId && bUid === ownerId)) continue;
            nextBanMap.set(bUid, ban);

            const isPerm = Boolean(ban.isPermanent);
            const untilTs = Number(ban.banUntilTimestamp || 0);
            const isActiveBan = isPerm || untilTs > nowMs;
            if (!isActiveBan) continue;

            // Immediately remove banned user from room active clients & seats if currently inside
            if (room.activeClients.has(bUid)) {
              const bWs = room.activeClients.get(bUid);
              if (bWs) {
                const bMeta = clientMeta.get(bWs);
                if (bMeta && bMeta.roomId === room.id) bMeta.roomId = '';
              }
              const bSockets = userSockets.get(bUid);
              if (bSockets) {
                for (const sWs of bSockets) {
                  const sMeta = clientMeta.get(sWs);
                  if (sMeta && sMeta.roomId === room.id) sMeta.roomId = '';
                }
              }
              room.activeClients.delete(bUid);
              room.mutedListeners?.delete(bUid);
              room.activeSpeakers?.delete(bUid);
              userRoomStayTracking.delete(bUid);
              liveClientsOrSeatsModified = true;

              const remMins = Math.max(1, Math.floor(Math.max(60000, untilTs - nowMs) / 60000));
              sendToUser(bUid, {
                type: 'ROOM_JOIN_REJECTED',
                roomId: room.id,
                userId: bUid,
                isPermanent: isPerm,
                banUntilTimestamp: untilTs,
                kickedLive: true,
                reason: isPerm
                  ? 'You are permanently blocked from entering this room.'
                  : `You have been banned from this room. Please try again after ${remMins} minutes.`,
              });
              broadcastToRoom(room, {
                type: 'WEBRTC_SIGNAL',
                roomId: room.id,
                fromPeerId: bUid,
                toPeerId: 'ALL',
                signalType: 'PEER_LEFT',
              });
            }

            if (Array.isArray(room.seats)) {
              room.seats = room.seats.map((seat) => {
                if (seat && seat.occupiedUserId === bUid) {
                  liveClientsOrSeatsModified = true;
                  return {
                    ...seat,
                    occupiedUserId: null,
                    occupiedNickname: null,
                    occupiedAvatarUri: null,
                    occupiedFrameUrl: null,
                    occupiedFrameScalePercent: 128,
                    isSpeaking: false,
                    isMuted: Boolean(seat.isForceMuted),
                  };
                }
                return seat;
              });
            }

            const prevBan = prevBanMap.get(bUid);
            const newlyPermBanned = isPerm && (!prevBan || !prevBan.isPermanent);
            if (newlyPermBanned) {
              if (ownerId && severMutualFollowBetween(ownerId, bUid)) {
                anyFollowSevered = true;
              }
              if (actorUid && actorUid !== ownerId && actorUid !== bUid && severMutualFollowBetween(actorUid, bUid)) {
                anyFollowSevered = true;
              }
              socialSyncTargets.add(bUid);
              firestoreStore.markUserDirty(bUid);
              if (ownerId) firestoreStore.markUserDirty(ownerId);
            } else if (!prevBan) {
              socialSyncTargets.add(bUid);
            }
          }

          // Any unbanned user also needs fresh SOCIAL_STATE_SYNC so their bannedFromRooms & block status clear immediately
          for (const prevUid of prevBanMap.keys()) {
            if (!nextBanMap.has(prevUid)) {
              socialSyncTargets.add(prevUid);
            }
          }

          if (anyFollowSevered || socialSyncTargets.size > 0) {
            firestoreStore.flushDirtyState().catch(() => {});
          }
        }

        room.updatedAt = Date.now();
        firestoreStore.markRoomDirty(room.id);
        scheduleRoomSnapshotBroadcast(room);
        if (
          liveClientsOrSeatsModified ||
          fields.title !== undefined ||
          fields.hostName !== undefined ||
          fields.hostAvatarUri !== undefined ||
          fields.roomPassword !== undefined
        ) {
          broadcastLiveRoomsToHome();
        }
        for (const tUid of socialSyncTargets) {
          pushSocialSyncToUser(tUid);
        }
        break;
      }

      case 'SEND_MESSAGE': {
        const { roomId, message } = msg;
        const room = rooms.get(roomId);
        if (!room || !message) break;
        const isSystemOrEnter = Boolean(message.isEnterRoom || message.isSystem);
        const msgSenderId = String(message.senderId || meta.userId || '');
        if (!isSystemOrEnter && msgSenderId && getActiveRoomBanEntry(room, msgSenderId)) {
          break;
        }
        if (!isSystemOrEnter && msgSenderId && isUserRestricted(msgSenderId)) {
          sendRestrictedActionDenied(ws, msgSenderId, 'Room Chat');
          break;
        }
        if (!isSystemOrEnter && message.message) {
          const rawMsgText = String(message.message || '').trim();
          const isChatImage = rawMsgText.startsWith('[CHAT_IMAGE_B64:');
          if (isChatImage) {
            recordUserActivity(msgSenderId, 'ROOM_CHAT', '[Chat Photo]', roomId);
          } else {
            const chk = checkAbuseOrOtherAppText(rawMsgText);
            if (chk.blocked) {
              recordUserActivity(msgSenderId, 'BLOCKED_VIOLATION', rawMsgText, `ROOM:${roomId}`);
              safeSend(ws, {
                type: 'ACCOUNT_RESTRICTED_ACTION',
                userId: msgSenderId,
                action: 'Room Chat',
                restrictedUntilMs: 0,
                message: chk.reason === 'PROFANITY_BLOCKED'
                  ? '⚠️ Room chat mein gali-galoch ya galat bhasha likhna mana hai!'
                  : '⚠️ Room chat mein dusre app ka naam, link ya number share karna mana hai!',
              });
              break;
            }
            recordUserActivity(msgSenderId, 'ROOM_CHAT', rawMsgText, roomId);
          }
        }
        const knownSender = message.senderId ? users.get(message.senderId) : null;
        const resolvedAvatar = message.senderAvatarUri || (knownSender && knownSender.avatarUri) || '';
        const chatItem = {
          ...message,
          id: message.id || `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          senderAvatarUri: resolvedAvatar,
          createdAtMs: message.createdAtMs || Date.now(),
        };
        // Strictly ephemeral pass-through: broadcast ONLY to currently connected room clients and discard immediately (zero RAM/DB storage)
        broadcastToRoom(room, {
          type: 'NEW_MESSAGE',
          roomId,
          message: chatItem,
        });
        break;
      }

      case 'CLEAR_MESSAGES': {
        const { roomId, clearedAtMs } = msg;
        const room = rooms.get(roomId);
        if (!room) break;
        const actorId = String(meta.userId || msg.userId || '').trim();
        const isHostOrAdmin = Boolean(
          actorId &&
          (room.id === actorId ||
            room.hostId === actorId ||
            (room.adminUsers || []).some((a) => a && String(a.userId || a.id || '') === actorId))
        );
        if (!isHostOrAdmin) break;
        room.chatClearedAt = clearedAtMs || Date.now();
        room.messages = [];
        broadcastToRoom(room, {
          type: 'ROOM_CHAT_CLEARED',
          roomId,
          clearedAtMs: room.chatClearedAt,
        });
        scheduleRoomSnapshotBroadcast(room);
        break;
      }

      case 'YOUTUBE_ROOM_ACTION': {
        const roomId = String(msg.roomId || meta.roomId || '').trim();
        const room = roomId ? rooms.get(roomId) : null;
        if (!room) break;
        const actorId = String(meta.userId || msg.userId || '').trim();
        const ownerId = getRoomHostOwnerId(room);
        const isHostOrAdmin = Boolean(
          actorId &&
          (room.id === actorId ||
            room.hostId === actorId ||
            ownerId === actorId ||
            (room.adminUsers || []).some((a) => a && String(a.userId || a.id || '') === actorId))
        );
        const action = String(msg.action || '').toUpperCase().trim();
        // Normal users can only watch; only Room Owner or Admin can control Video/Music mode
        if (!isHostOrAdmin && action !== 'UPDATE_META') {
          break;
        }
        const actorUser = actorId ? users.get(actorId) : null;
        const actorName = String(msg.userName || actorUser?.nickname || 'User').slice(0, 60);
        const actorAvatar = String(msg.userAvatarUri || actorUser?.avatarUri || '');
        const nowMs = Date.now();

        if (!room.videoState || typeof room.videoState !== 'object') {
          room.videoState = createInitialRoomVideoState();
        }
        // Prune >7-day playlist entries before applying action
        pruneAndFormatRoomVideoState(room, nowMs);
        const vs = room.videoState;

        const computeCurrentLivePos = () => {
          let pos = Math.max(0, Number(vs.positionSec || 0));
          if (vs.isPlaying && vs.currentVideoId && Number(vs.updatedAtServerMs || 0) > 0) {
            pos += Math.max(0, (nowMs - Number(vs.updatedAtServerMs)) / 1000);
            if (vs.currentDurationSec > 0 && pos > vs.currentDurationSec) {
              pos = vs.currentDurationSec;
            }
          }
          return pos;
        };

        const applyVideoItemAsCurrent = (item, autoPlay = true) => {
          if (!item || !item.videoId) {
            vs.currentVideoId = '';
            vs.currentTitle = '';
            vs.currentThumbnailUrl = '';
            vs.currentDurationSec = 0;
            vs.currentDurationText = '';
            vs.addedByUserId = '';
            vs.addedByName = '';
            vs.addedByAvatarUri = '';
            vs.isPlaying = false;
            vs.positionSec = 0;
            vs.updatedAtServerMs = nowMs;
            return;
          }
          vs.currentVideoId = String(item.videoId).trim();
          vs.currentTitle = String(item.title || 'YouTube Video').slice(0, 180);
          vs.currentThumbnailUrl = String(
            item.thumbnailUrl || `https://i.ytimg.com/vi/${vs.currentVideoId}/hqdefault.jpg`
          );
          vs.currentDurationSec = Math.max(0, Math.floor(Number(item.durationSec || 0)));
          vs.currentDurationText = String(
            item.durationText || formatYoutubeDurationText(vs.currentDurationSec) || ''
          );
          vs.addedByUserId = String(item.addedByUserId || actorId);
          vs.addedByName = String(item.addedByName || actorName);
          vs.addedByAvatarUri = String(item.addedByAvatarUri || actorAvatar);
          vs.isPlaying = Boolean(autoPlay && vs.isVideoMode);
          vs.positionSec = 0;
          vs.updatedAtServerMs = nowMs;
        };

        if (action === 'SET_VIDEO_MODE') {
          const enabled = Boolean(msg.enabled);
          vs.isVideoMode = enabled;
          if (!enabled) {
            // Closing video mode clears active stage video while keeping 7-day playlist intact
            applyVideoItemAsCurrent(null, false);
          } else {
            // Opening video mode starts at the stage prompt ("Choose a YouTube music/video...")
            // unless an explicit videoId was passed
            if (!msg.keepCurrentVideo) {
              applyVideoItemAsCurrent(null, false);
            }
          }
        } else if (action === 'ADD_VIDEO') {
          const videoId = String(msg.videoId || '').trim();
          if (!videoId) break;
          const durSec = Math.max(0, Math.floor(Number(msg.durationSec || 0)));
          const durText = String(msg.durationText || formatYoutubeDurationText(durSec) || '').trim();
          const title = String(msg.title || 'YouTube Video').trim().slice(0, 180);
          const thumb = String(
            msg.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
          ).trim();

          if (!Array.isArray(vs.playlist)) vs.playlist = [];
          const existingIdx = vs.playlist.findIndex((it) => it && it.videoId === videoId);
          let targetItem;
          if (existingIdx >= 0) {
            targetItem = {
              ...vs.playlist[existingIdx],
              title: title || vs.playlist[existingIdx].title,
              durationSec: durSec || vs.playlist[existingIdx].durationSec || 0,
              durationText: durText || vs.playlist[existingIdx].durationText || '',
              thumbnailUrl: thumb || vs.playlist[existingIdx].thumbnailUrl,
              addedByUserId: actorId || vs.playlist[existingIdx].addedByUserId,
              addedByName: actorName || vs.playlist[existingIdx].addedByName,
              addedByAvatarUri: actorAvatar || vs.playlist[existingIdx].addedByAvatarUri,
              addedAtMs: nowMs,
            };
            vs.playlist[existingIdx] = targetItem;
          } else {
            if (vs.playlist.length >= YOUTUBE_PLAYLIST_MAX_ITEMS) {
              vs.playlist.shift();
            }
            targetItem = {
              id: `yt_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
              videoId,
              title,
              durationSec: durSec,
              durationText: durText,
              thumbnailUrl: thumb,
              addedByUserId: actorId,
              addedByName: actorName,
              addedByAvatarUri: actorAvatar,
              addedAtMs: nowMs,
            };
            vs.playlist.push(targetItem);
          }
          vs.isVideoMode = true;
          if (msg.playImmediately !== false || !vs.currentVideoId) {
            applyVideoItemAsCurrent(targetItem, true);
          }
        } else if (action === 'SELECT_VIDEO') {
          const itemId = String(msg.itemId || '').trim();
          const videoId = String(msg.videoId || '').trim();
          const found = (vs.playlist || []).find(
            (it) => it && ((itemId && it.id === itemId) || (videoId && it.videoId === videoId))
          );
          if (found) {
            vs.isVideoMode = true;
            applyVideoItemAsCurrent(found, true);
          } else if (videoId) {
            vs.isVideoMode = true;
            applyVideoItemAsCurrent(
              {
                videoId,
                title: msg.title || 'YouTube Video',
                durationSec: msg.durationSec || 0,
                durationText: msg.durationText || '',
                thumbnailUrl: msg.thumbnailUrl || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
                addedByUserId: actorId,
                addedByName: actorName,
                addedByAvatarUri: actorAvatar,
              },
              true
            );
          }
        } else if (action === 'REMOVE_VIDEO') {
          const itemId = String(msg.itemId || '').trim();
          const videoId = String(msg.videoId || '').trim();
          if (!Array.isArray(vs.playlist)) vs.playlist = [];
          const removeIdx = vs.playlist.findIndex(
            (it) => it && ((itemId && it.id === itemId) || (videoId && it.videoId === videoId))
          );
          if (removeIdx >= 0) {
            const removed = vs.playlist[removeIdx];
            vs.playlist.splice(removeIdx, 1);
            if (removed && removed.videoId === vs.currentVideoId) {
              if (vs.playlist.length > 0) {
                const nextIdx = removeIdx < vs.playlist.length ? removeIdx : 0;
                applyVideoItemAsCurrent(vs.playlist[nextIdx], true);
              } else {
                applyVideoItemAsCurrent(null, false);
              }
            }
          }
        }

        let shouldMarkFirestoreDirty = true;
        let shouldBroadcast = true;
        let excludeActorFromBroadcast = false;

        if (action === 'PLAY_PAUSE') {
          shouldMarkFirestoreDirty = false;
          if (vs.currentVideoId) {
            const currentPos =
              typeof msg.positionSec === 'number' && msg.positionSec >= 0
                ? Number(msg.positionSec)
                : computeCurrentLivePos();
            vs.positionSec = Math.max(0, currentPos);
            vs.isPlaying = Boolean(msg.isPlaying);
            vs.updatedAtServerMs = nowMs;
            if (msg.optimistic === true) {
              excludeActorFromBroadcast = true;
            }
          } else {
            shouldBroadcast = false;
          }
        } else if (action === 'SEEK') {
          shouldMarkFirestoreDirty = false;
          if (vs.currentVideoId) {
            const nextPos = Math.max(0, Number(msg.positionSec || 0));
            const clampedPos =
              vs.currentDurationSec > 0 ? Math.min(nextPos, vs.currentDurationSec) : nextPos;
            const prevLivePos = computeCurrentLivePos();
            const lastSeekMs = Number(room._ytLastSeekMs || 0);
            const isTinyDuplicateSeek =
              nowMs - lastSeekMs < 240 && Math.abs(clampedPos - prevLivePos) < 0.75;
            if (isTinyDuplicateSeek && typeof msg.isPlaying !== 'boolean') {
              shouldBroadcast = false;
            } else {
              room._ytLastSeekMs = nowMs;
              vs.positionSec = clampedPos;
              if (typeof msg.isPlaying === 'boolean') {
                vs.isPlaying = msg.isPlaying;
              }
              vs.updatedAtServerMs = nowMs;
              if (msg.optimistic === true) {
                excludeActorFromBroadcast = true;
              }
            }
          } else {
            shouldBroadcast = false;
          }
        } else if (action === 'NEXT_VIDEO' || action === 'VIDEO_ENDED') {
          if (
            action === 'VIDEO_ENDED' &&
            msg.endedVideoId &&
            String(msg.endedVideoId) !== String(vs.currentVideoId)
          ) {
            break;
          }
          const list = Array.isArray(vs.playlist) ? vs.playlist : [];
          if (list.length > 0) {
            const curIdx = list.findIndex((it) => it && it.videoId === vs.currentVideoId);
            const nextIdx = curIdx >= 0 ? (curIdx + 1) % list.length : 0;
            applyVideoItemAsCurrent(list[nextIdx], true);
          } else {
            vs.isPlaying = false;
            vs.positionSec = 0;
            vs.updatedAtServerMs = nowMs;
          }
        } else if (action === 'UPDATE_META') {
          const videoId = String(msg.videoId || '').trim();
          const durSec = Math.max(0, Math.floor(Number(msg.durationSec || 0)));
          const title = String(msg.title || '').trim().slice(0, 180);
          let metaChanged = false;
          if (videoId) {
            if (vs.currentVideoId === videoId) {
              if (durSec > 0 && vs.currentDurationSec !== durSec) {
                vs.currentDurationSec = durSec;
                vs.currentDurationText = formatYoutubeDurationText(durSec);
                metaChanged = true;
              }
              if (title && (!vs.currentTitle || vs.currentTitle === 'YouTube Video') && vs.currentTitle !== title) {
                vs.currentTitle = title;
                metaChanged = true;
              }
            }
            for (const item of vs.playlist || []) {
              if (item && item.videoId === videoId) {
                if (durSec > 0 && item.durationSec !== durSec) {
                  item.durationSec = durSec;
                  item.durationText = formatYoutubeDurationText(durSec);
                  metaChanged = true;
                }
                if (title && (!item.title || item.title === 'YouTube Video') && item.title !== title) {
                  item.title = title;
                  metaChanged = true;
                }
              }
            }
          }
          if (!metaChanged) {
            // Already up-to-date: skip Firestore write & room broadcast completely (zero load!)
            break;
          }
        }

        if (!shouldBroadcast) {
          break;
        }

        if (shouldMarkFirestoreDirty) {
          room.updatedAt = nowMs;
          firestoreStore.markRoomDirty(room.id);
        }
        const formattedVideoState = pruneAndFormatRoomVideoState(room, nowMs);
        broadcastToRoom(
          room,
          {
            type: 'ROOM_VIDEO_STATE',
            roomId: room.id,
            videoState: formattedVideoState,
            action,
            actorId,
            serverNowMs: nowMs,
          },
          excludeActorFromBroadcast ? actorId : null
        );
        break;
      }

      case 'CARROM_ROOM_ACTION': {
        const roomId = String(msg.roomId || meta.roomId || '').trim();
        const room = roomId ? rooms.get(roomId) : null;
        if (!room) break;
        const actorId = String(meta.userId || msg.userId || '').trim();
        if (!actorId) break;
        const ownerId = getRoomHostOwnerId(room);
        const isHostOrAdmin = Boolean(
          room.id === actorId ||
          room.hostId === actorId ||
          ownerId === actorId ||
          (room.adminUsers || []).some((a) => a && String(a.userId || a.id || '') === actorId)
        );
        const action = String(msg.action || '').toUpperCase().trim();
        const actorUser = users.get(actorId);
        const actorName = String(msg.userName || actorUser?.nickname || 'Player').slice(0, 60);
        const actorAvatar = String(msg.userAvatarUri || actorUser?.avatarUri || '');
        const nowMs = Date.now();

        if (!room.carromState || typeof room.carromState !== 'object') {
          room.carromState = createInitialRoomCarromState();
        }
        const cs = room.carromState;
        const mode = cs.gameMode === '2V2' ? '2V2' : '1V1';
        const expectedSlots = mode === '2V2' ? 4 : 2;
        if (!Array.isArray(cs.slots) || cs.slots.length !== expectedSlots) {
          cs.slots = createDefaultCarromSlots(mode);
        }

        if (action === 'SET_CARROM_MODE') {
          // Only Room Owner or Admin can open/close Carrom mode on the room stage
          if (!isHostOrAdmin) break;
          const enabled = Boolean(msg.enabled);
          cs.isCarromMode = enabled;
          if (enabled) {
            // Turn off YouTube cinema mode if active so stage modes don't overlap
            if (room.videoState && room.videoState.isVideoMode) {
              room.videoState.isVideoMode = false;
              room.videoState.isPlaying = false;
              broadcastToRoom(room, {
                type: 'ROOM_VIDEO_STATE',
                roomId: room.id,
                videoState: pruneAndFormatRoomVideoState(room, nowMs),
                action: 'SET_VIDEO_MODE',
                actorId,
                serverNowMs: nowMs,
              });
            }
            const reqMode = String(msg.gameMode || cs.gameMode || '1V1').toUpperCase() === '2V2' ? '2V2' : '1V1';
            cs.gameMode = reqMode;
            cs.phase = 'LOBBY';
            cs.slots = createDefaultCarromSlots(reqMode);
            cs.scoreTeam0 = 0;
            cs.scoreTeam1 = 0;
            cs.winnerTeam = -1;
            cs.queenPocketedByTeam = -1;
            cs.queenCovered = false;
            cs.coins = createInitialCarromCoins();
          } else {
            cs.phase = 'LOBBY';
            cs.slots = createDefaultCarromSlots(cs.gameMode);
          }
        } else if (action === 'SET_GAME_MODE') {
          if (cs.phase !== 'LOBBY') break;
          const nextMode = String(msg.gameMode || '1V1').toUpperCase() === '2V2' ? '2V2' : '1V1';
          if (cs.gameMode !== nextMode) {
            cs.gameMode = nextMode;
            cs.slots = createDefaultCarromSlots(nextMode);
          }
        } else if (action === 'JOIN_SLOT') {
          if (!cs.isCarromMode || cs.phase !== 'LOBBY') break;
          const existingIdx = cs.slots.findIndex((s) => s && s.userId === actorId);
          const requestedSlot = typeof msg.slotIndex === 'number' ? Math.floor(msg.slotIndex) : -1;
          if (existingIdx >= 0 && requestedSlot >= 0 && requestedSlot < cs.slots.length && !cs.slots[requestedSlot].userId) {
            // Move user to the tapped empty slot
            cs.slots[existingIdx] = {
              slotIndex: existingIdx,
              teamIndex: existingIdx % 2,
              userId: '',
              userName: '',
              userAvatarUri: '',
              isReady: false,
            };
          } else if (existingIdx >= 0) {
            break;
          }
          let targetIdx = -1;
          if (requestedSlot >= 0 && requestedSlot < cs.slots.length && !cs.slots[requestedSlot].userId) {
            targetIdx = requestedSlot;
          } else {
            targetIdx = cs.slots.findIndex((s) => !s.userId);
          }
          if (targetIdx >= 0) {
            cs.slots[targetIdx] = {
              slotIndex: targetIdx,
              teamIndex: targetIdx % 2,
              userId: actorId,
              userName: actorName,
              userAvatarUri: actorAvatar,
              isReady: false,
            };
          }
        } else if (action === 'QUIT_SLOT') {
          if (cs.phase === 'LOBBY') {
            const idx = cs.slots.findIndex((s) => s && s.userId === actorId);
            if (idx >= 0) {
              cs.slots[idx] = {
                slotIndex: idx,
                teamIndex: idx % 2,
                userId: '',
                userName: '',
                userAvatarUri: '',
                isReady: false,
              };
            }
          } else if (cs.phase === 'PLAYING') {
            const idx = cs.slots.findIndex((s) => s && s.userId === actorId);
            if (idx >= 0) {
              const forfeitTeam = idx % 2;
              cs.winnerTeam = forfeitTeam === 0 ? 1 : 0;
              cs.phase = 'GAME_OVER';
            }
          }
        } else if (action === 'TOGGLE_READY') {
          if (!cs.isCarromMode || cs.phase !== 'LOBBY') break;
          let idx = cs.slots.findIndex((s) => s && s.userId === actorId);
          if (idx < 0) {
            // Auto-join first empty slot if user taps Ready directly
            idx = cs.slots.findIndex((s) => !s.userId);
            if (idx >= 0) {
              cs.slots[idx] = {
                slotIndex: idx,
                teamIndex: idx % 2,
                userId: actorId,
                userName: actorName,
                userAvatarUri: actorAvatar,
                isReady: true,
              };
            }
          } else {
            cs.slots[idx].isReady = !cs.slots[idx].isReady;
          }
          const allFilledAndReady = cs.slots.every((s) => Boolean(s && s.userId && s.isReady));
          if (allFilledAndReady) {
            cs.phase = 'PLAYING';
            cs.currentTurnSlot = 0;
            cs.turnDeadlineServerMs = nowMs + 25000;
            cs.scoreTeam0 = 0;
            cs.scoreTeam1 = 0;
            cs.queenPocketedByTeam = -1;
            cs.queenCovered = false;
            cs.winnerTeam = -1;
            cs.strikerX = 0.5;
            cs.aimAngleDeg = -90;
            cs.aimPower = 0;
            cs.isAiming = false;
            cs.coins = createInitialCarromCoins();
          }
        } else if (action === 'AIM_UPDATE') {
          if (cs.phase !== 'PLAYING') break;
          const activeSlot = cs.slots[cs.currentTurnSlot];
          if (!activeSlot || activeSlot.userId !== actorId) break;
          if (typeof msg.strikerX === 'number') {
            cs.strikerX = Math.max(0.22, Math.min(0.78, Number(msg.strikerX)));
          }
          if (typeof msg.aimAngleDeg === 'number') {
            cs.aimAngleDeg = Number(msg.aimAngleDeg);
            if (cs.aimAngleDeg > 500) {
              cs.turnDeadlineServerMs = Math.max(Number(cs.turnDeadlineServerMs || 0), nowMs + 7000);
            }
          }
          if (typeof msg.aimPower === 'number') {
            cs.aimPower = Math.max(0, Math.min(1, Number(msg.aimPower)));
          }
          if (typeof msg.isAiming === 'boolean') {
            cs.isAiming = msg.isAiming;
          }
          cs.updatedAtServerMs = nowMs;
          // Lightweight broadcast without DB write for 0% server disk/CPU overhead
          broadcastToRoom(room, {
            type: 'ROOM_CARROM_STATE',
            roomId: room.id,
            carromState: formatRoomCarromState(room, nowMs),
            action,
            actorId,
            serverNowMs: nowMs,
          });
          break;
        } else if (action === 'SHOOT') {
          if (cs.phase !== 'PLAYING') break;
          const activeSlot = cs.slots[cs.currentTurnSlot];
          if (!activeSlot || activeSlot.userId !== actorId) break;
          cs.strikerX = Math.max(0.22, Math.min(0.78, Number(msg.strikerX ?? cs.strikerX ?? 0.5)));
          cs.lastShotId = Number(cs.lastShotId || 0) + 1;
          cs.lastShotStrikerX = cs.strikerX;
          cs.lastShotVx = Math.max(-5.0, Math.min(5.0, Number(msg.vx || 0)));
          cs.lastShotVy = Math.max(-5.0, Math.min(5.0, Number(msg.vy || 0)));
          cs.lastShotByUserId = actorId;
          cs.lastShotAtMs = nowMs;
          cs.isAiming = false;
          cs.aimPower = 0;
          cs.turnDeadlineServerMs = nowMs + 28000;
        } else if (action === 'COMMIT_TURN') {
          if (cs.phase !== 'PLAYING') break;
          const activeSlot = cs.slots[cs.currentTurnSlot];
          // Accept commit from active shooter or host/admin fallback on timeout
          if ((!activeSlot || activeSlot.userId !== actorId) && !isHostOrAdmin) break;
          if (Array.isArray(msg.coins) && msg.coins.length === 19) {
            cs.coins = msg.coins.map((c, idx) => ({
              id: Number(c?.id ?? idx),
              type: c?.type === 'QUEEN' ? 'QUEEN' : (c?.type === 'WHITE' ? 'WHITE' : 'BLACK'),
              x: Math.max(0.05, Math.min(0.95, Number(c?.x ?? 0.5))),
              y: Math.max(0.05, Math.min(0.95, Number(c?.y ?? 0.5))),
              pocketed: Boolean(c?.pocketed),
            }));
          }
          const blackPocketed = cs.coins.filter((c) => c.type === 'BLACK' && c.pocketed).length;
          const whitePocketed = cs.coins.filter((c) => c.type === 'WHITE' && c.pocketed).length;
          const queenCoin = cs.coins.find((c) => c.type === 'QUEEN');
          if (typeof msg.queenPocketedByTeam === 'number' && typeof msg.queenCovered === 'boolean') {
            cs.queenPocketedByTeam = Number(msg.queenPocketedByTeam);
            cs.queenCovered = Boolean(msg.queenCovered);
          } else if (queenCoin && queenCoin.pocketed && cs.queenPocketedByTeam < 0) {
            cs.queenPocketedByTeam = cs.currentTurnSlot % 2;
            cs.queenCovered = true;
          } else if (queenCoin && !queenCoin.pocketed) {
            cs.queenPocketedByTeam = -1;
            cs.queenCovered = false;
          }
          cs.scoreTeam0 = blackPocketed;
          cs.scoreTeam1 = whitePocketed;
          const keepTurn = Boolean(msg.keepTurn);
          if (blackPocketed >= 9) {
            cs.winnerTeam = 0;
            cs.phase = 'GAME_OVER';
          } else if (whitePocketed >= 9) {
            cs.winnerTeam = 1;
            cs.phase = 'GAME_OVER';
          } else {
            if (!keepTurn) {
              cs.currentTurnSlot = (cs.currentTurnSlot + 1) % cs.slots.length;
            }
            cs.strikerX = 0.5;
            cs.aimAngleDeg = -90;
            cs.isAiming = false;
            cs.aimPower = 0;
            cs.turnDeadlineServerMs = nowMs + 25000;
          }
        } else if (action === 'PLAY_AGAIN') {
          cs.phase = 'LOBBY';
          cs.slots = createDefaultCarromSlots(cs.gameMode);
          cs.scoreTeam0 = 0;
          cs.scoreTeam1 = 0;
          cs.winnerTeam = -1;
          cs.queenPocketedByTeam = -1;
          cs.queenCovered = false;
          cs.coins = createInitialCarromCoins();
        }

        cs.updatedAtServerMs = nowMs;
        room.updatedAt = nowMs;
        firestoreStore.markRoomDirty(room.id);
        broadcastToRoom(room, {
          type: 'ROOM_CARROM_STATE',
          roomId: room.id,
          carromState: formatRoomCarromState(room, nowMs),
          action,
          actorId,
          serverNowMs: nowMs,
        });
        break;
      }

      case 'WEBRTC_SIGNAL': {
        const { roomId, toPeerId } = msg;
        const room = rooms.get(roomId);
        if (!room) break;
        if (msg.signalType === 'FAST_SEAT' && typeof msg.payload === 'string' && magicBallManager) {
          try {
            const seatEv = JSON.parse(msg.payload);
            if (seatEv && seatEv.op === 'SEAT_INVITE_ACCEPT') {
              magicBallManager.onSeatInviteAccepted({
                room,
                inviterId: seatEv.inviterId || '',
                inviteeId: seatEv.u || meta.userId || '',
              });
            } else if (seatEv && seatEv.op === 'INVITE' && seatEv.tid) {
              magicBallManager.onSeatInviteAccepted({
                room,
                inviterId: seatEv.u || meta.userId || '',
                inviteeId: seatEv.tid,
              });
            }
          } catch (_) {}
        }
        if (toPeerId && toPeerId !== 'ALL') {
          const targetWs = room.activeClients.get(toPeerId);
          safeSend(targetWs, msg);
        } else {
          broadcastToRoom(room, msg, msg.fromPeerId || meta.userId);
        }
        break;
      }

      case 'VOICE_FRAME': {
        const { roomId, senderId, targetPeerIds } = msg;
        const room = rooms.get(roomId);
        if (!room) break;
        const voiceUid = String(senderId || meta.userId || '');
        if (voiceUid && isUserRestricted(voiceUid)) {
          break;
        }
        const kind = String(msg.kind || 'voice').toLowerCase();
        const isMusicControl = kind === 'music_control';
        const isMusicOrControl = kind === 'music' || isMusicControl;
        const nowMs = Date.now();
        if (!isMusicOrControl && !shouldForwardVoiceSpeaker(room, voiceUid, msg.volume, nowMs)) {
          break;
        }
        if (voiceUid) {
          userLastMicSpokeAt.set(voiceUid, nowMs);
          if (!isMusicOrControl && Number(msg.volume || 0) >= 3 && typeof msg.audioBase64 === 'string' && msg.audioBase64.length > 10) {
            try {
              recordUserVoiceFrame(voiceUid, Buffer.from(msg.audioBase64, 'base64'));
            } catch (_) {}
          }
        }
        const mutedSet = !isMusicControl ? room.mutedListeners : null;
        const raw = JSON.stringify(msg);
        if (Array.isArray(targetPeerIds)) {
          for (const targetId of targetPeerIds) {
            if (targetId === senderId) continue;
            if (mutedSet && mutedSet.has(targetId)) continue;
            const targetWs = room.activeClients.get(targetId);
            sendWithBackpressure(targetWs, raw, 'voice');
          }
        } else {
          const excludeUid = senderId || meta.userId;
          for (const [uid, clientWs] of room.activeClients.entries()) {
            if (excludeUid && uid === excludeUid) continue;
            if (mutedSet && mutedSet.has(uid)) continue;
            sendWithBackpressure(clientWs, raw, 'voice');
          }
        }
        break;
      }

      case 'AUDIO_SUBSCRIPTION': {
        const targetRoomId = String(msg.roomId || meta.roomId || '');
        const targetUid = String(meta.userId || msg.userId || '');
        const receiveAudio = msg.receiveAudio !== false;
        const room = targetRoomId ? rooms.get(targetRoomId) : null;
        if (!room || !targetUid) break;
        if (!room.mutedListeners) room.mutedListeners = new Set();
        if (receiveAudio) {
          room.mutedListeners.delete(targetUid);
        } else {
          room.mutedListeners.add(targetUid);
        }
        break;
      }

      case 'SUBMIT_FEEDBACK': {
        feedbacks.push({
          ...msg.ticket,
          createdAt: Date.now(),
        });
        if (feedbacks.length > 500) feedbacks.shift();
        safeSend(ws, { type: 'FEEDBACK_ACK', ticketId: msg.ticket?.id || '' });
        break;
      }

      case 'LEVEL_INIT_SYNC': {
        const uid = String(meta.userId || msg.userId || '');
        if (!uid) break;
        if (!meta.userId) meta.userId = uid;
        addUserSocket(uid, ws);
        const st = getOrCreateUserLevelState(uid);
        const clientExp = Math.max(0, Math.floor(Number(msg.clientExp || 0)));
        if (st.exp === 0 && clientExp > 0) {
          st.exp = clientExp;
          const computed = computeLevelFromExp(st.exp);
          st.level = computed.level;
          if (Array.isArray(msg.creditedCoinLevels)) {
            for (const lv of msg.creditedCoinLevels) {
              const n = Number(lv);
              if (Number.isInteger(n) && n > 0) st.creditedCoinLevels.add(n);
            }
          }
          const today = getCurrentDayKey();
          if (Number(msg.dayKey) === today) {
            st.dailyOwnRoomStayExp = Math.min(
              ROOM_STAY_MAX_OWN_DAILY,
              Math.max(st.dailyOwnRoomStayExp, Math.floor(Number(msg.dailyOwnRoomStayExpEarned || 0)))
            );
            st.dailyOtherRoomStayExp = Math.min(
              ROOM_STAY_MAX_OTHER_DAILY,
              Math.max(st.dailyOtherRoomStayExp, Math.floor(Number(msg.dailyOtherRoomStayExpEarned || 0)))
            );
          }
          const prof = users.get(uid);
          if (prof) {
            prof.level = st.level;
            users.set(uid, prof);
          }
        }
        safeSend(ws, buildLevelStatePayload(uid));
        break;
      }

      case 'ROOM_STAY_CLAIM': {
        const uid = String(meta.userId || msg.userId || '');
        const roomId = String(msg.roomId || meta.roomId || '');
        if (!uid || !roomId) break;
        const room = rooms.get(roomId);
        if (!room || !room.activeClients.has(uid)) break;

        const nowMs = Date.now();
        let track = userRoomStayTracking.get(uid);
        if (!track || track.roomId !== roomId) {
          track = { roomId, joinedAtMs: nowMs, lastClaimAtMs: nowMs };
          userRoomStayTracking.set(uid, track);
          safeSend(ws, buildLevelStatePayload(uid));
          break;
        }
        if (nowMs - track.lastClaimAtMs < ROOM_STAY_MIN_ELAPSED_MS) {
          // Too soon (anti-cheat interval guard)
          safeSend(ws, buildLevelStatePayload(uid));
          break;
        }
        track.lastClaimAtMs = nowMs;

        const st = getOrCreateUserLevelState(uid);
        const isOwnRoom = roomId === uid || room.hostId === uid;
        if (isOwnRoom) {
          const remaining = Math.max(0, ROOM_STAY_MAX_OWN_DAILY - st.dailyOwnRoomStayExp);
          const gain = Math.min(ROOM_STAY_EXP_PER_STEP, remaining);
          if (gain > 0) {
            st.dailyOwnRoomStayExp += gain;
            grantUserExp(uid, gain, 'ROOM_STAY_OWN');
          } else {
            safeSend(ws, buildLevelStatePayload(uid));
          }
        } else {
          const remaining = Math.max(0, ROOM_STAY_MAX_OTHER_DAILY - st.dailyOtherRoomStayExp);
          const gain = Math.min(ROOM_STAY_EXP_PER_STEP, remaining);
          if (gain > 0) {
            st.dailyOtherRoomStayExp += gain;
            grantUserExp(uid, gain, 'ROOM_STAY_OTHER');
          } else {
            safeSend(ws, buildLevelStatePayload(uid));
          }
        }
        break;
      }

      case 'WALLET_INIT_SYNC': {
        const uid = String(meta.userId || msg.userId || '');
        if (!uid) break;
        if (!meta.userId) meta.userId = uid;
        if (msg.deviceIntegrity) {
          recordUserDeviceIntegrity(uid, msg.deviceIntegrity);
        }
        safeSend(ws, buildWalletStatePayload(uid, msg.deviceIntegrity || null));
        safeSend(ws, { type: 'WALLET_BALANCE_SYNC', serverBalance: getOrInitGreedyBalance(uid) });
        break;
      }

      case 'WALLET_DAILY_CHECKIN': {
        const uid = String(meta.userId || msg.userId || '');
        const integrity = msg.deviceIntegrity || null;
        if (!uid) break;
        if (meta.userId && msg.userId && String(msg.userId) !== meta.userId) break;
        if (!meta.userId) meta.userId = uid;

        if (integrity) recordUserDeviceIntegrity(uid, integrity);
        const check = validateIntegrityForWallet(uid, integrity);
        if (!check.ok) {
          safeSend(ws, { type: 'WALLET_ACTION_RESULT', action: 'CHECKIN', success: false, error: check.error });
          break;
        }

        const todayKey = getTodayDateKeyIst();
        if (walletDailyCheckIns.get(uid) === todayKey) {
          safeSend(ws, { type: 'WALLET_ACTION_RESULT', action: 'CHECKIN', success: false, error: 'Already checked in today!' });
          safeSend(ws, buildWalletStatePayload(uid, integrity));
          break;
        }
        const devKeys = getDeviceKeysFromIntegrity(integrity);
        if (devKeys.some((dk) => deviceDailyCheckIns.get(dk) === todayKey)) {
          safeSend(ws, { type: 'WALLET_ACTION_RESULT', action: 'CHECKIN', success: false, error: 'Daily check-in already claimed on this device today.' });
          break;
        }

        walletDailyCheckIns.set(uid, todayKey);
        devKeys.forEach((dk) => {
          deviceDailyCheckIns.set(dk, todayKey);
          firestoreStore.markDeviceDirty(dk);
        });

        const curBal = getOrInitGreedyBalance(uid);
        const newBal = Math.min(GREEDY_MAX_BALANCE, curBal + DAILY_CHECKIN_REWARD_COINS);
        greedyUserBalances.set(uid, newBal);
        recordWalletTx(uid, 'COIN_USAGE', 'Daily Check-In Bonus', `+${DAILY_CHECKIN_REWARD_COINS} Coins`, true, `checkin_${uid}_${todayKey}`);
        firestoreStore.markUserDirty(uid);

        safeSend(ws, buildWalletStatePayload(uid, integrity));
        safeSend(ws, { type: 'WALLET_BALANCE_SYNC', serverBalance: newBal });
        safeSend(ws, { type: 'WALLET_ACTION_RESULT', action: 'CHECKIN', success: true, message: `Daily Check-In +${DAILY_CHECKIN_REWARD_COINS} Coins credited!` });
        if (catalogManager) catalogManager.onDailyCheckIn(uid);
        break;
      }

      case 'WALLET_CREDIT_PACK': {
        const uid = String(meta.userId || msg.userId || '');
        const integrity = msg.deviceIntegrity || null;
        if (!uid) break;
        if (meta.userId && msg.userId && String(msg.userId) !== meta.userId) break;
        if (!meta.userId) meta.userId = uid;
        if (integrity) recordUserDeviceIntegrity(uid, integrity);

        const check = validateIntegrityForWallet(uid, integrity);
        if (!check.ok) {
          safeSend(ws, { type: 'WALLET_RECHARGE_RESULT', success: false, error: check.error });
          break;
        }

        const packId = String(msg.packId || '');
        const packSpec = WALLET_RECHARGE_PACKS[packId];
        if (!packSpec) {
          safeSend(ws, { type: 'WALLET_RECHARGE_RESULT', success: false, error: 'Invalid recharge package.' });
          break;
        }

        const channel = ['PhonePe', 'Paytm', 'UPI', 'GPay'].includes(String(msg.channel || ''))
          ? String(msg.channel)
          : 'UPI';

        const now = Date.now();
        pruneWalletTxCache(now);
        const orderId = String(msg.clientOrderId || '').trim();
        if (!orderId || orderId.length < 8) {
          safeSend(ws, { type: 'WALLET_RECHARGE_RESULT', success: false, error: 'Missing valid order reference.' });
          break;
        }
        if (walletProcessedTxIds.has(`rc_${orderId}`)) {
          safeSend(ws, { type: 'WALLET_RECHARGE_RESULT', success: false, error: 'Duplicate order blocked by anti-cheat.' });
          safeSend(ws, buildWalletStatePayload(uid, integrity));
          break;
        }

        const prevRcAt = walletLastRechargeAt.get(uid) || 0;
        if (now - prevRcAt < WALLET_RECHARGE_COOLDOWN_MS) {
          safeSend(ws, { type: 'WALLET_RECHARGE_RESULT', success: false, error: 'Please wait a few seconds between recharges.' });
          break;
        }

        walletProcessedTxIds.set(`rc_${orderId}`, { userId: uid, amount: packSpec.coins, remainingGiftCoins: 0, createdAtMs: now });
        walletLastRechargeAt.set(uid, now);

        const curBal = getOrInitGreedyBalance(uid);
        const newBal = Math.min(GREEDY_MAX_BALANCE, curBal + packSpec.coins);
        greedyUserBalances.set(uid, newBal);

        recordWalletTx(
          uid,
          'COIN_RECHARGE',
          `Recharge Coins (${channel})`,
          `+${packSpec.coins.toLocaleString('en-US')} Coins (₹${packSpec.priceInr.toFixed(1)})`,
          true,
          `rc_rec_${orderId}`
        );
        recordWalletTx(
          uid,
          'COIN_USAGE',
          'Account Recharge',
          `+${packSpec.coins.toLocaleString('en-US')} Coins`,
          true,
          `rc_use_${orderId}`
        );

        creditInviteRechargeProgress(uid, packSpec.coins);
        if (catalogManager) catalogManager.onRechargeCoins(uid, packSpec.coins);
        firestoreStore.markUserDirty(uid);
        safeSend(ws, buildWalletStatePayload(uid, integrity));
        safeSend(ws, { type: 'WALLET_BALANCE_SYNC', serverBalance: newBal });
        safeSend(ws, {
          type: 'WALLET_RECHARGE_RESULT',
          success: true,
          packId,
          orderId,
          coinsAdded: packSpec.coins,
          priceInr: packSpec.priceInr,
          channel,
          message: `Recharged ₹${packSpec.priceInr.toFixed(1)} (+${packSpec.coins.toLocaleString('en-US')} Coins) via ${channel}!`,
        });
        break;
      }

      case 'WALLET_EXCHANGE_DIAMONDS': {
        const uid = String(meta.userId || msg.userId || '');
        const integrity = msg.deviceIntegrity || null;
        if (!uid) break;
        if (meta.userId && msg.userId && String(msg.userId) !== meta.userId) break;
        if (!meta.userId) meta.userId = uid;
        if (integrity) recordUserDeviceIntegrity(uid, integrity);

        const check = validateIntegrityForWallet(uid, integrity);
        if (!check.ok) {
          safeSend(ws, { type: 'WALLET_EXCHANGE_RESULT', success: false, error: check.error });
          break;
        }

        const exCoins = Number(msg.coins);
        const requiredDiamonds = WALLET_EXCHANGE_DIAMOND_COST[exCoins];
        if (!Number.isInteger(exCoins) || !requiredDiamonds) {
          safeSend(ws, { type: 'WALLET_EXCHANGE_RESULT', success: false, error: 'Invalid exchange package.' });
          break;
        }

        const curDiamonds = getOrInitDiamondsBalance(uid);
        if (curDiamonds < requiredDiamonds) {
          safeSend(ws, {
            type: 'WALLET_EXCHANGE_RESULT',
            success: false,
            error: `Insufficient Diamonds! Need ${requiredDiamonds.toLocaleString('en-US')} Diamonds.`,
          });
          safeSend(ws, buildWalletStatePayload(uid, integrity));
          break;
        }

        userDiamonds.set(uid, curDiamonds - requiredDiamonds);
        const curBal = getOrInitGreedyBalance(uid);
        const newBal = Math.min(GREEDY_MAX_BALANCE, curBal + exCoins);
        greedyUserBalances.set(uid, newBal);

        recordWalletTx(
          uid,
          'DIAMOND_EXCHANGE',
          'Exchange diamonds to coins',
          `-${requiredDiamonds.toLocaleString('en-US')} Diamonds`,
          false
        );
        recordWalletTx(
          uid,
          'COIN_USAGE',
          'Exchange from Diamonds',
          `+${exCoins.toLocaleString('en-US')} Coins`,
          true
        );
        firestoreStore.markUserDirty(uid);

        safeSend(ws, buildWalletStatePayload(uid, integrity));
        safeSend(ws, { type: 'WALLET_BALANCE_SYNC', serverBalance: newBal });
        safeSend(ws, {
          type: 'WALLET_EXCHANGE_RESULT',
          success: true,
          coinsAdded: exCoins,
          diamondsSpent: requiredDiamonds,
          message: `Exchanged ${requiredDiamonds.toLocaleString('en-US')} Diamonds for +${exCoins.toLocaleString('en-US')} Coins!`,
        });
        break;
      }

      case 'WALLET_ADD_REWARD': {
        // Blocked by Anti-Cheat: rewards can only be credited by authoritative server events (Level, Rocket, Invite, Check-In).
        const uid = String(meta.userId || msg.userId || '');
        safeSend(ws, {
          type: 'WALLET_ACTION_RESULT',
          action: 'ADD_REWARD',
          success: false,
          error: 'Direct client coin minting is blocked by anti-cheat.',
        });
        if (uid) {
          safeSend(ws, buildWalletStatePayload(uid));
        }
        break;
      }

      case 'WALLET_SPEND': {
        const uid = String(meta.userId || msg.userId || '');
        if (!uid) break;
        if (meta.userId && msg.userId && String(msg.userId) !== meta.userId) break;
        if (!meta.userId) meta.userId = uid;

        const amt = Number(msg.amount);
        const txId = String(msg.txId || '').trim();
        const title = String(msg.title || 'Purchase').slice(0, 96);
        if (!Number.isInteger(amt) || amt <= 0) break;

        pruneWalletTxCache();
        if (txId && walletProcessedTxIds.has(txId)) {
          safeSend(ws, buildWalletStatePayload(uid));
          safeSend(ws, { type: 'WALLET_SPEND_RESULT', success: true, txId, serverBalance: getOrInitGreedyBalance(uid) });
          break;
        }

        const curBal = getOrInitGreedyBalance(uid);
        if (curBal < amt) {
          safeSend(ws, {
            type: 'WALLET_SPEND_RESULT',
            success: false,
            txId,
            error: 'Insufficient Coins balance on server!',
            serverBalance: curBal,
          });
          safeSend(ws, buildWalletStatePayload(uid));
          break;
        }

        const newBal = curBal - amt;
        greedyUserBalances.set(uid, newBal);
        if (txId) {
          walletProcessedTxIds.set(txId, {
            userId: uid,
            amount: amt,
            remainingGiftCoins: title.toLowerCase().includes('gift') ? amt : 0,
            createdAtMs: Date.now(),
          });
        }
        recordWalletTx(uid, 'COIN_USAGE', title, `-${amt.toLocaleString('en-US')} Coins`, false, txId || null);
        firestoreStore.markUserDirty(uid);

        safeSend(ws, buildWalletStatePayload(uid));
        safeSend(ws, { type: 'WALLET_BALANCE_SYNC', serverBalance: newBal });
        safeSend(ws, { type: 'WALLET_SPEND_RESULT', success: true, txId, serverBalance: newBal });
        break;
      }

      case 'STORE_INIT_SYNC': {
        const uid = String(meta.userId || msg.userId || '');
        if (!uid) break;
        if (!meta.userId) meta.userId = uid;
        addUserSocket(uid, ws);
        if (msg.deviceIntegrity) {
          recordUserDeviceIntegrity(uid, msg.deviceIntegrity);
        }
        safeSend(ws, buildDynamicCatalogPayload());
        safeSend(ws, buildStoreStatePayload(uid, msg.deviceIntegrity || null));
        break;
      }

      case 'STORE_BUY_ITEM': {
        const uid = String(msg.userId || meta.userId || '').trim();
        const integrity = msg.deviceIntegrity || null;
        if (!uid) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'BUY', success: false, error: 'Missing user ID.' });
          break;
        }
        if (!meta.userId) meta.userId = uid;
        addUserSocket(uid, ws);
        if (integrity) recordUserDeviceIntegrity(uid, integrity);

        const check = validateIntegrityForWallet(uid, integrity);
        if (!check.ok) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'BUY', success: false, error: check.error });
          break;
        }

        const itemId = String(msg.itemId || '');
        const durationDays = Number(msg.durationDays);
        const equipImmediately = Boolean(msg.equipImmediately);
        const orderId = String(msg.clientOrderId || '').trim();
        const itemSpec = STORE_CATALOG[itemId];
        const durationMult = STORE_DURATION_MULT[durationDays];
        const buyPerm = catalogManager
          ? catalogManager.validateStorePurchase(uid, itemSpec)
          : { ok: Boolean(itemSpec && itemSpec.active !== false), error: 'Store item is unavailable or discontinued.' };
        if (!buyPerm.ok || !durationMult) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'BUY', success: false, error: buyPerm.error || 'Store item is unavailable or discontinued.' });
          break;
        }
        if (!orderId || orderId.length < 8) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'BUY', success: false, error: 'Missing order reference.' });
          break;
        }

        const nowMs = Date.now();
        pruneStoreOrderCache(nowMs);
        if (storeProcessedOrderIds.has(`sb_${orderId}`)) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'BUY', success: false, error: 'Duplicate purchase blocked by anti-cheat.' });
          safeSend(ws, buildStoreStatePayload(uid, integrity));
          safeSend(ws, buildWalletStatePayload(uid, integrity));
          break;
        }

        const lastAct = storeLastActionAt.get(uid) || 0;
        if (nowMs - lastAct < STORE_ACTION_COOLDOWN_MS) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'BUY', success: false, error: 'Please wait a moment before next purchase.' });
          break;
        }

        const price = Math.floor(itemSpec.basePrice7Days * durationMult);
        const curBal = getOrInitGreedyBalance(uid);
        if (curBal < price) {
          safeSend(ws, {
            type: 'STORE_ACTION_RESULT',
            action: 'BUY',
            success: false,
            insufficientCoins: true,
            requiredCoins: price,
            serverBalance: curBal,
            itemId,
            durationDays,
            error: `Insufficient Coins! Need ${price.toLocaleString('en-US')} Coins.`,
          });
          safeSend(ws, buildWalletStatePayload(uid, integrity));
          break;
        }

        storeProcessedOrderIds.set(`sb_${orderId}`, nowMs);
        storeLastActionAt.set(uid, nowMs);

        const newBal = curBal - price;
        greedyUserBalances.set(uid, newBal);

        const inv = pruneAndSyncUserStore(uid, nowMs);
        const existing = inv.items.get(itemId);
        const isRenewal = Boolean(existing);
        const baseStart = existing ? Math.max(Number(existing.expiresAtMs || 0), nowMs) : nowMs;
        const nextExpiresAt = baseStart + durationDays * STORE_DAY_MS;
        inv.items.set(itemId, {
          itemId,
          category: itemSpec.category,
          expiresAtMs: nextExpiresAt,
          totalDaysPurchased: (existing ? Number(existing.totalDaysPurchased || 0) : 0) + durationDays,
          purchasedAtMs: existing ? existing.purchasedAtMs : nowMs,
          giftedById: existing?.giftedById || '',
          giftedByName: existing?.giftedByName || '',
          itemSnapshot: buildStoreItemSnapshot(itemSpec),
        });

        if (equipImmediately) {
          inv.equipped[itemSpec.category] = itemId;
        }
        pruneAndSyncUserStore(uid, nowMs);

        const actionLabel = isRenewal ? 'Store Renew' : 'Store Buy';
        recordWalletTx(
          uid,
          'COIN_USAGE',
          `${actionLabel}: ${itemSpec.name} (+${durationDays} Days)`,
          `-${price.toLocaleString('en-US')} Coins`,
          false,
          `sb_tx_${orderId}`
        );

        const expGained = Math.max(1, Math.floor(price / 5));
        grantUserExp(uid, expGained, 'STORE_BUY');
        firestoreStore.markUserDirty(uid);
        firestoreStore.flushDirtyState().catch(() => {});

        syncAndBroadcastUserCosmeticsLive(uid);

        safeSend(ws, buildWalletStatePayload(uid, integrity), 'high');
        safeSend(ws, { type: 'WALLET_BALANCE_SYNC', serverBalance: newBal }, 'high');
        sendToUser(uid, buildStoreStatePayload(uid, integrity));
        safeSend(ws, {
          type: 'STORE_ACTION_RESULT',
          action: 'BUY',
          success: true,
          itemId,
          durationDays,
          totalCost: price,
          expGained,
          isRenewal,
          equippedNow: equipImmediately,
          serverBalance: newBal,
          message: isRenewal
            ? `${itemSpec.name} renewed for +${durationDays} Days!`
            : `${itemSpec.name} (${durationDays} Days) purchased!`,
        });
        break;
      }

      case 'STORE_GIFT_ITEM': {
        const uid = String(meta.userId || msg.userId || '');
        const integrity = msg.deviceIntegrity || null;
        if (!uid) break;
        if (meta.userId && msg.userId && String(msg.userId) !== meta.userId) break;
        if (!meta.userId) meta.userId = uid;
        addUserSocket(uid, ws);
        if (integrity) recordUserDeviceIntegrity(uid, integrity);

        const check = validateIntegrityForWallet(uid, integrity);
        if (!check.ok) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'GIFT', success: false, error: check.error });
          break;
        }

        const targetUserId = String(msg.targetUserId || '').trim();
        const targetName = String(msg.targetName || `User ${targetUserId}`).trim().slice(0, 48);
        const itemId = String(msg.itemId || '');
        const durationDays = Number(msg.durationDays);
        const orderId = String(msg.clientOrderId || '').trim();
        const itemSpec = STORE_CATALOG[itemId];
        const durationMult = STORE_DURATION_MULT[durationDays];

        if (!/^\d{6,10}$/.test(targetUserId)) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'GIFT', success: false, error: 'Enter a valid numeric Friend ID.' });
          break;
        }
        if (targetUserId === uid) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'GIFT', success: false, error: 'You cannot send a Store gift to yourself. Use Buy instead.' });
          break;
        }
        if (isPairInteractionBlocked(uid, targetUserId)) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'GIFT', success: false, error: 'Action blocked: cannot send Store gift to this user.' });
          break;
        }
        if (!itemSpec || itemSpec.active === false || !durationMult) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'GIFT', success: false, error: 'Store item is unavailable or discontinued.' });
          break;
        }
        if (!orderId || orderId.length < 8) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'GIFT', success: false, error: 'Missing order reference.' });
          break;
        }

        const nowMs = Date.now();
        pruneStoreOrderCache(nowMs);
        if (storeProcessedOrderIds.has(`sg_${orderId}`)) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'GIFT', success: false, error: 'Duplicate gift blocked by anti-cheat.' });
          safeSend(ws, buildWalletStatePayload(uid, integrity));
          break;
        }

        const lastAct = storeLastActionAt.get(uid) || 0;
        if (nowMs - lastAct < STORE_ACTION_COOLDOWN_MS) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'GIFT', success: false, error: 'Please wait a moment before next gift.' });
          break;
        }

        const price = Math.floor(itemSpec.basePrice7Days * durationMult);
        const curBal = getOrInitGreedyBalance(uid);
        if (curBal < price) {
          safeSend(ws, {
            type: 'STORE_ACTION_RESULT',
            action: 'GIFT',
            success: false,
            insufficientCoins: true,
            requiredCoins: price,
            serverBalance: curBal,
            itemId,
            durationDays,
            error: `Insufficient Coins! Need ${price.toLocaleString('en-US')} Coins.`,
          });
          safeSend(ws, buildWalletStatePayload(uid, integrity));
          break;
        }

        storeProcessedOrderIds.set(`sg_${orderId}`, nowMs);
        storeLastActionAt.set(uid, nowMs);

        const newBal = curBal - price;
        greedyUserBalances.set(uid, newBal);

        const senderName = users.get(uid)?.nickname || `User ${uid}`;
        const recipientInv = pruneAndSyncUserStore(targetUserId, nowMs);
        const existingTarget = recipientInv.items.get(itemId);
        const baseStart = existingTarget ? Math.max(Number(existingTarget.expiresAtMs || 0), nowMs) : nowMs;
        recipientInv.items.set(itemId, {
          itemId,
          category: itemSpec.category,
          expiresAtMs: baseStart + durationDays * STORE_DAY_MS,
          totalDaysPurchased: (existingTarget ? Number(existingTarget.totalDaysPurchased || 0) : 0) + durationDays,
          purchasedAtMs: existingTarget ? existingTarget.purchasedAtMs : nowMs,
          giftedById: uid,
          giftedByName: senderName,
          itemSnapshot: buildStoreItemSnapshot(itemSpec),
        });
        pruneAndSyncUserStore(targetUserId, nowMs);

        const recipientProf = users.get(targetUserId);
        const resolvedRecipientName = recipientProf?.nickname || targetName;

        recordWalletTx(
          uid,
          'COIN_USAGE',
          `Store Gift to ${resolvedRecipientName} (${targetUserId}): ${itemSpec.name} (${durationDays} Days)`,
          `-${price.toLocaleString('en-US')} Coins`,
          false,
          `sg_tx_${orderId}`
        );

        const expGained = Math.max(1, Math.floor(price / 5));
        grantUserExp(uid, expGained, 'STORE_GIFT');
        firestoreStore.markUserDirty(uid);
        firestoreStore.markUserDirty(targetUserId);
        firestoreStore.flushDirtyState().catch(() => {});

        // Push real-time Store & My Items update to the recipient if online
        pushStoreSyncToUser(targetUserId);
        sendToUser(targetUserId, {
          type: 'STORE_GIFT_RECEIVED',
          itemId,
          itemName: itemSpec.name,
          durationDays,
          fromUserId: uid,
          fromName: senderName,
          message: `🎁 ${senderName} gifted you ${itemSpec.name} (${durationDays} Days) in My Items!`,
        });

        safeSend(ws, buildWalletStatePayload(uid, integrity));
        safeSend(ws, { type: 'WALLET_BALANCE_SYNC', serverBalance: newBal });
        safeSend(ws, buildStoreStatePayload(uid, integrity));
        safeSend(ws, {
          type: 'STORE_ACTION_RESULT',
          action: 'GIFT',
          success: true,
          itemId,
          durationDays,
          totalCost: price,
          expGained,
          recipientId: targetUserId,
          recipientName: `${resolvedRecipientName} (ID: ${targetUserId})`,
          serverBalance: newBal,
          message: `Sent ${itemSpec.name} (${durationDays} Days) to ${resolvedRecipientName}!`,
        });
        break;
      }

      case 'STORE_EQUIP_ITEM': {
        const uid = String(msg.userId || meta.userId || '').trim();
        const integrity = msg.deviceIntegrity || null;
        if (!uid) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'EQUIP', success: false, error: 'Missing user ID.' });
          break;
        }
        if (!meta.userId) meta.userId = uid;
        addUserSocket(uid, ws);
        if (integrity) recordUserDeviceIntegrity(uid, integrity);

        const check = validateIntegrityForWallet(uid, integrity);
        if (!check.ok) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'EQUIP', success: false, error: check.error });
          break;
        }

        const itemId = String(msg.itemId || '');
        const equip = Boolean(msg.equip);
        const nowMs = Date.now();
        const inv = pruneAndSyncUserStore(uid, nowMs);
        const ownedEntry = inv.items.get(itemId);
        const itemSpec = resolveOwnedItemSpec(itemId, ownedEntry);
        if (!itemSpec) {
          safeSend(ws, { type: 'STORE_ACTION_RESULT', action: 'EQUIP', success: false, error: 'Unknown store item.' });
          break;
        }
        if (equip) {
          const owned = inv.items.get(itemId);
          if (!owned || Number(owned.expiresAtMs || 0) <= nowMs) {
            safeSend(ws, {
              type: 'STORE_ACTION_RESULT',
              action: 'EQUIP',
              success: false,
              itemId,
              error: 'Item not owned or expired! Buy or renew it in Store first.',
            });
            safeSend(ws, buildStoreStatePayload(uid, integrity));
            break;
          }
          if (!owned.itemSnapshot) {
            owned.itemSnapshot = buildStoreItemSnapshot(itemSpec);
          }
          inv.equipped[itemSpec.category] = itemId;
        } else {
          if (inv.equipped[itemSpec.category] === itemId) {
            inv.equipped[itemSpec.category] = null;
          }
        }
        pruneAndSyncUserStore(uid, nowMs);
        firestoreStore.markUserDirty(uid);
        firestoreStore.flushDirtyState().catch(() => {});

        syncAndBroadcastUserCosmeticsLive(uid);

        const storePayload = buildStoreStatePayload(uid, integrity);
        safeSend(ws, storePayload, 'high');
        sendToUser(uid, storePayload);
        safeSend(ws, {
          type: 'STORE_ACTION_RESULT',
          action: 'EQUIP',
          success: true,
          itemId,
          category: itemSpec.category,
          equipped: inv.equipped[itemSpec.category] === itemId,
          message: inv.equipped[itemSpec.category] === itemId
            ? `${itemSpec.name} equipped!`
            : `${itemSpec.name} unequipped`,
        }, 'high');
        break;
      }

      case 'GREEDY_OPEN': {
        greedySubscribers.add(ws);
        ensureGreedyDayFresh();
        const uid = String(meta.userId || msg.userId || '');
        if (uid && !meta.userId) meta.userId = uid;
        const { nowMs, roundNumber, elapsedMs } = getGreedyCurrentRoundInfo();
        pruneOldGreedyRounds(roundNumber);

        const serverBalance = uid ? getOrInitGreedyBalance(uid) : GREEDY_INITIAL_COINS;
        const roundBettors = greedyRoundBets.get(roundNumber);
        const myEntry = uid && roundBettors ? roundBettors.get(uid) : null;
        const userSlotBets = myEntry ? myEntry.slotBets : {};

        // Never leak the current round's outcome before DRAWING starts (elapsedMs >= 30000)!
        const latestCompletedForHistory = elapsedMs >= 35000 ? roundNumber : roundNumber - 1;
        const drawReveal = elapsedMs >= 30000
          ? buildGreedyPerUserOutcomePayload('GREEDY_DRAW_REVEAL', roundNumber, uid, msg.clientSentElapsedMs)
          : null;
        const settlement = elapsedMs >= 35000
          ? buildGreedyPerUserOutcomePayload('GREEDY_SETTLEMENT', roundNumber, uid, msg.clientSentElapsedMs)
          : null;

        const rankState = buildGreedyRankState(uid);
        safeSend(ws, {
          type: 'GREEDY_STATE_SYNC',
          serverNowMs: nowMs,
          clientSentElapsedMs: Number(msg.clientSentElapsedMs || 0),
          roundNumber,
          elapsedMs,
          serverBalance,
          slotTotals: computeGreedySlotTotals(roundNumber),
          userSlotBets,
          recentChips: (greedyRecentChips.get(roundNumber) || []).slice(-32),
          resultHistory: getGreedyResultHistory(latestCompletedForHistory),
          drawReveal,
          settlement,
          ...rankState,
        });
        break;
      }

      case 'GREEDY_GET_RANK': {
        const uid = String(meta.userId || msg.userId || '');
        if (uid && !meta.userId) meta.userId = uid;
        safeSend(ws, {
          type: 'GREEDY_RANK_SYNC',
          ...buildGreedyRankState(uid),
        });
        break;
      }

      case 'GREEDY_GET_RECORDS': {
        const uid = String(meta.userId || msg.userId || '');
        if (uid && !meta.userId) meta.userId = uid;
        safeSend(ws, {
          type: 'GREEDY_RECORDS_SYNC',
          records: getPrunedGreedyBetRecords(uid),
          serverNowMs: Date.now(),
        });
        break;
      }

      case 'GREEDY_CLOSE': {
        greedySubscribers.delete(ws);
        break;
      }

      case 'GREEDY_PLACE_BET': {
        const uid = String(meta.userId || msg.userId || '');
        if (!uid) break;
        if (meta.userId && msg.userId && String(msg.userId) !== meta.userId) {
          safeSend(ws, { type: 'GREEDY_BET_REJECTED', reason: 'Invalid user session' });
          break;
        }
        if (!meta.userId) meta.userId = uid;

        const { nowMs, roundNumber: curRound, elapsedMs } = getGreedyCurrentRoundInfo();
        const curBal = getOrInitGreedyBalance(uid);

        // Strict round & timing check: reject any bet once Betting Window locks at 29.5s!
        const reqRound = Number(msg.roundNumber);
        if (!Number.isFinite(reqRound) || reqRound !== curRound || elapsedMs >= GREEDY_BET_CUTOFF_MS) {
          safeSend(ws, {
            type: 'GREEDY_BET_REJECTED',
            reason: 'Betting closed for this round!',
            roundNumber: curRound,
            serverBalance: curBal,
            serverNowMs: nowMs,
          });
          break;
        }

        // Anti-spam rate limiting (allows rapid coalesced bet batches & hold-to-bet without false rejections)
        const prevBetAt = greedyLastBetAtMs.get(uid) || 0;
        if (nowMs - prevBetAt < 10) {
          safeSend(ws, {
            type: 'GREEDY_BET_REJECTED',
            reason: 'Too many bets! Slow down.',
            roundNumber: curRound,
            serverBalance: curBal,
            serverNowMs: nowMs,
          });
          break;
        }
        let roundCounts = greedyRoundBetCounts.get(curRound);
        if (!roundCounts) {
          roundCounts = new Map();
          greedyRoundBetCounts.set(curRound, roundCounts);
        }
        const curCount = roundCounts.get(uid) || 0;
        if (curCount >= GREEDY_MAX_BETS_PER_ROUND) {
          safeSend(ws, {
            type: 'GREEDY_BET_REJECTED',
            reason: 'Max bets per round reached!',
            roundNumber: curRound,
            serverBalance: curBal,
            serverNowMs: nowMs,
          });
          break;
        }

        // Validate every slot and chip denomination strictly (can batch multiple taps on up to 8 slots)
        const incomingBets = msg.betsBySlot || {};
        const entries = Object.entries(incomingBets);
        if (entries.length === 0 || entries.length > 8) {
          safeSend(ws, { type: 'GREEDY_BET_REJECTED', reason: 'Invalid bet slots', serverBalance: curBal });
          break;
        }

        const validBets = [];
        let totalCost = 0;
        let isInvalid = false;
        for (const [sKey, sAmtRaw] of entries) {
          const sId = Number(sKey);
          const sAmt = Number(sAmtRaw);
          if (!Number.isInteger(sId) || sId < 0 || sId > 7 || !Number.isInteger(sAmt) || sAmt < 100 || sAmt > 50000000 || sAmt % 100 !== 0) {
            isInvalid = true;
            break;
          }
          validBets.push([sId, sAmt]);
          totalCost += sAmt;
        }
        if (isInvalid || validBets.length === 0 || totalCost <= 0 || totalCost > 50000000) {
          safeSend(ws, { type: 'GREEDY_BET_REJECTED', reason: 'Invalid wager amount', serverBalance: curBal });
          break;
        }

        if (curBal < totalCost) {
          safeSend(ws, {
            type: 'GREEDY_BET_REJECTED',
            reason: 'Insufficient Gold Coins!',
            roundNumber: curRound,
            serverBalance: curBal,
            serverNowMs: nowMs,
          });
          break;
        }

        // Atomic balance deduction & record
        const newBal = curBal - totalCost;
        greedyUserBalances.set(uid, newBal);
        greedyLastBetAtMs.set(uid, nowMs);
        roundCounts.set(uid, curCount + 1);
        pruneOldGreedyRounds(curRound);

        let roundBettors = greedyRoundBets.get(curRound);
        if (!roundBettors) {
          roundBettors = new Map();
          greedyRoundBets.set(curRound, roundBettors);
        }
        const userProf = users.get(uid) || {};
        const incomingHttpAvatar = msg.avatarUri && String(msg.avatarUri).startsWith('http') ? String(msg.avatarUri) : '';
        const existing = roundBettors.get(uid) || {
          userId: uid,
          nickname: msg.nickname || userProf.nickname || `User ${uid}`,
          avatarUri: incomingHttpAvatar,
          slotBets: {},
          updatedAt: nowMs,
        };
        if (msg.nickname) existing.nickname = String(msg.nickname).slice(0, 32);
        if (incomingHttpAvatar) existing.avatarUri = incomingHttpAvatar;
        existing.updatedAt = nowMs;

        let cachedTotals = greedyRoundSlotTotals.get(curRound);
        if (!cachedTotals) {
          cachedTotals = computeGreedySlotTotals(curRound);
          greedyRoundSlotTotals.set(curRound, cachedTotals);
        }

        const betSlots = [];
        for (const [sId, sAmt] of validBets) {
          existing.slotBets[sId] = Number(existing.slotBets[sId] || 0) + sAmt;
          cachedTotals[sId] = Number(cachedTotals[sId] || 0) + sAmt;
          betSlots.push(sId);
        }
        roundBettors.set(uid, existing);

        let chipHist = greedyRecentChips.get(curRound);
        if (!chipHist) {
          chipHist = [];
          greedyRecentChips.set(curRound, chipHist);
        }
        const chipIdx = Math.max(0, Math.min(8, Number(msg.chipIndex || 1)));
        betSlots.forEach((sId) => {
          chipHist.push({ slotId: sId, chipIndex: chipIdx, userId: uid });
        });
        if (chipHist.length > 32) {
          chipHist.splice(0, chipHist.length - 32);
        }

        ensureGreedyDayFresh();
        const prevLb = greedyTodayLeaderboard.get(uid);
        const nextCoinsPlay = getGreedyEntryCoinsPlay(prevLb) + totalCost;
        greedyTodayLeaderboard.set(uid, {
          userId: uid,
          userName: existing.nickname || userProf.nickname || `User ${uid}`,
          avatarUri: incomingHttpAvatar || (prevLb && prevLb.avatarUri) || '',
          coinsPlay: nextCoinsPlay,
          winCoins: nextCoinsPlay,
        });
        firestoreStore.markGlobalDirty();

        const slotTotals = [...cachedTotals];
        safeSend(ws, {
          type: 'GREEDY_BET_ACK',
          roundNumber: curRound,
          userSlotBets: existing.slotBets,
          slotTotals,
          serverBalance: newBal,
          serverNowMs: nowMs,
          myTodayRank: computeMyGreedyRank(greedyTodayLeaderboard, uid),
          todayRankList: formatGreedyLeaderboard(greedyTodayLeaderboard, 15),
        });

        queueGreedyCrowdBetEvent(curRound, uid, betSlots, chipIdx, slotTotals, ws);
        if (catalogManager) catalogManager.onGamePlayed(uid, curRound);
        break;
      }

      case 'EVENT_PARTICIPATE': {
        const uid = String(meta.userId || msg.userId || '').trim();
        if (!uid) break;
        if (catalogManager) {
          catalogManager.onEventParticipated(uid, msg.eventId || '', msg.eventTitle || '');
        }
        break;
      }

      case 'GREEDY_GET_DRAW': {
        const uid = String(meta.userId || msg.userId || '');
        const reqRound = Number(msg.roundNumber);
        if (!Number.isFinite(reqRound)) break;
        const { roundNumber: curRound, elapsedMs } = getGreedyCurrentRoundInfo();
        // Anti-cheat: strictly refuse to reveal draw outcome before 30.0s (after betting is closed)!
        if (reqRound > curRound || (reqRound === curRound && elapsedMs < 30000) || reqRound < curRound - 2) {
          break;
        }
        safeSend(ws, buildGreedyPerUserOutcomePayload('GREEDY_DRAW_REVEAL', reqRound, uid, msg.clientSentElapsedMs));
        break;
      }

      case 'GREEDY_GET_SETTLEMENT': {
        const uid = String(meta.userId || msg.userId || '');
        const reqRound = Number(msg.roundNumber);
        if (!Number.isFinite(reqRound)) break;
        const { roundNumber: curRound, elapsedMs } = getGreedyCurrentRoundInfo();
        if (reqRound > curRound || (reqRound === curRound && elapsedMs < 35000) || reqRound < curRound - 2) {
          break;
        }
        safeSend(ws, buildGreedyPerUserOutcomePayload('GREEDY_SETTLEMENT', reqRound, uid, msg.clientSentElapsedMs));
        break;
      }

      case 'INVITE_SYNC': {
        const uid = String(msg.userId || meta.userId || '');
        if (!uid) break;
        if (!meta.userId) meta.userId = uid;
        addUserSocket(uid, ws);
        if (msg.deviceIntegrity) {
          recordUserDeviceIntegrity(uid, msg.deviceIntegrity);
        }
        evaluateInviteDay3Retention(uid, msg.deviceIntegrity || null);
        safeSend(ws, buildInviteStatePayload(uid, msg.deviceIntegrity || null));
        break;
      }

      case 'INVITE_LOOKUP': {
        const uid = String(msg.userId || meta.userId || '');
        const code = String(msg.code || '').trim();
        if (!/^\d{8}$/.test(code)) {
          safeSend(ws, {
            type: 'INVITE_LOOKUP_RESULT',
            code,
            found: false,
            error: 'Please enter a valid 8-digit invitation ID.',
          });
          break;
        }
        if (uid && code === uid) {
          safeSend(ws, {
            type: 'INVITE_LOOKUP_RESULT',
            code,
            found: false,
            error: 'You cannot bind your own invitation code.',
          });
          break;
        }
        const inviterUser = users.get(code);
        const inviterRoom = rooms.get(code);
        if (!inviterUser && !inviterRoom) {
          safeSend(ws, {
            type: 'INVITE_LOOKUP_RESULT',
            code,
            found: false,
            error: 'User ID not found. Ask your friend to open JustFun online first.',
          });
          break;
        }
        const targetLedger = getOrCreateInviteLedger(code);
        if (uid && targetLedger && targetLedger.boundInviterId === uid) {
          safeSend(ws, {
            type: 'INVITE_LOOKUP_RESULT',
            code,
            found: false,
            error: 'Mutual invite loops are blocked by anti-cheat.',
          });
          break;
        }
        const inviterLevel = Number(userLevels.get(code)?.level ?? inviterUser?.level ?? 0);
        safeSend(ws, {
          type: 'INVITE_LOOKUP_RESULT',
          code,
          found: true,
          inviter: {
            userId: code,
            nickname: inviterUser?.nickname || inviterRoom?.hostName || `User ${code}`,
            avatarUri: inviterUser?.avatarUri || inviterRoom?.hostAvatarUri || '',
            level: inviterLevel,
          },
        });
        break;
      }

      case 'INVITE_BIND_CODE': {
        const uid = String(msg.userId || meta.userId || '');
        const code = String(msg.code || '').trim();
        const integrity = msg.deviceIntegrity || null;
        if (!uid) break;
        if (!meta.userId) meta.userId = uid;
        addUserSocket(uid, ws);

        // Rate limit bind attempts (max 6 per 60s)
        const now = Date.now();
        const attempts = (inviteBindRateLimits.get(uid) || []).filter((t) => now - t < 60000);
        if (attempts.length >= 6) {
          safeSend(ws, {
            type: 'INVITE_BIND_RESULT',
            success: false,
            error: 'Too many attempts. Please wait a minute before trying again.',
          });
          break;
        }
        attempts.push(now);
        inviteBindRateLimits.set(uid, attempts);

        // 1. Validate format, self-invite & account existence
        if (!/^\d{8}$/.test(code)) {
          safeSend(ws, { type: 'INVITE_BIND_RESULT', success: false, error: 'Invalid 8-digit invitation ID.' });
          break;
        }
        if (code === uid) {
          safeSend(ws, { type: 'INVITE_BIND_RESULT', success: false, error: 'Self-invitation is blocked by anti-cheat!' });
          break;
        }
        const inviterUser = users.get(code);
        const inviterRoom = rooms.get(code);
        if (!inviterUser && !inviterRoom) {
          safeSend(ws, { type: 'INVITE_BIND_RESULT', success: false, error: 'Inviter account does not exist.' });
          break;
        }

        // 2. Non-Clone, Non-Emulator & Hardware Fingerprint Check
        const intCheck = validateIntegrityForInvite(integrity);
        if (!intCheck.ok) {
          safeSend(ws, { type: 'INVITE_BIND_RESULT', success: false, error: intCheck.error });
          break;
        }
        recordUserDeviceIntegrity(uid, integrity, meta.clientIp);

        // 3. Account-level already bound check
        const myLedger = getOrCreateInviteLedger(uid);
        if (myLedger.boundInviterId) {
          safeSend(ws, {
            type: 'INVITE_BIND_RESULT',
            success: false,
            error: `Already bound to ID ${myLedger.boundInviterId}. Only one bind allowed.`,
          });
          break;
        }

        // 4. Mutual invite loop check
        const inviterLedger = getOrCreateInviteLedger(code);
        if (inviterLedger.boundInviterId === uid) {
          safeSend(ws, {
            type: 'INVITE_BIND_RESULT',
            success: false,
            error: 'Mutual invite loops are blocked by anti-cheat.',
          });
          break;
        }

        // 5. Same-device & 1-device-lifetime-claim anti-fraud lock
        if (isDeviceAlreadyClaimedForKeys(intCheck.keys)) {
          safeSend(ws, {
            type: 'INVITE_BIND_RESULT',
            success: false,
            error: 'This physical device has already claimed an invitation reward!',
          });
          break;
        }
        if (shareSameDevice(uid, code, intCheck.keys, integrity, meta.clientIp)) {
          safeSend(ws, {
            type: 'INVITE_BIND_RESULT',
            success: false,
            error: 'Inviter and friend share the same device. Blocked by anti-cheat!',
          });
          break;
        }

        // All Anti-Cheat & Non-Clone Checks Passed!
        intCheck.keys.forEach((k) => {
          deviceInviteClaims.set(k, { firstUserId: uid, boundInviterId: code, boundAtMs: now });
        });

        myLedger.boundInviterId = code;
        myLedger.boundAtMs = now;

        const friendProfile = users.get(uid) || {};
        const joinDate = new Date(now).toISOString().slice(0, 10);
        inviterLedger.invitedFriends.set(uid, {
          userId: uid,
          nickname: friendProfile.nickname || `User ${uid}`,
          avatarUri: friendProfile.avatarUri || '',
          day1Credited: true,
          day3Credited: false,
          hasRecharged: false,
          rechargeCoins: 0,
          hasSentGifts: false,
          giftCoinsReward: 0,
          coinsRewarded: INVITE_DAY1_COINS,
          joinDate,
          boundAtMs: now,
        });
        inviterLedger.withdrawableCoins += INVITE_DAY1_COINS;
        inviterLedger.totalCoinsRewarded += INVITE_DAY1_COINS;

        // Credit Friend's Wallet (+250,000 Coins welcome reward)
        const curBal = getOrInitGreedyBalance(uid);
        const newBal = Math.min(GREEDY_MAX_BALANCE, curBal + INVITE_FRIEND_WELCOME_COINS);
        greedyUserBalances.set(uid, newBal);
        recordWalletTx(uid, 'COIN_USAGE', 'Invite Friend Welcome Bonus', `+${INVITE_FRIEND_WELCOME_COINS.toLocaleString('en-US')} Coins`, true);
        safeSend(ws, buildWalletStatePayload(uid, integrity));
        safeSend(ws, { type: 'WALLET_BALANCE_SYNC', serverBalance: newBal });

        const inviterName = inviterUser?.nickname || inviterRoom?.hostName || `User ${code}`;
        pushInviteTicker(inviterName, INVITE_DAY1_COINS, 'FRIEND_JOIN');
        if (catalogManager) catalogManager.onFriendInvited(code, inviterLedger.invitedFriends.size);
        saveInviteSecurityLedgerToDisk([uid, code], intCheck.keys);

        safeSend(ws, {
          type: 'INVITE_BIND_RESULT',
          success: true,
          boundInviterId: code,
          boundInviterName: inviterName,
          welcomeCoins: INVITE_FRIEND_WELCOME_COINS,
          message: `Verified & bound to ${inviterName}! +250,000 Coins credited to your Wallet.`,
        });
        safeSend(ws, buildInviteStatePayload(uid, integrity));
        pushInviteSyncToUser(code);
        break;
      }

      case 'INVITE_WITHDRAW': {
        const uid = String(msg.userId || meta.userId || '');
        const integrity = msg.deviceIntegrity || null;
        if (!uid) break;
        if (!meta.userId) meta.userId = uid;

        if (integrity && (integrity.isClonedEnvironment || Number(integrity.userProfileSlot || 0) !== 0 || integrity.uidMatchesPackage === false || integrity.isKernelPathClean === false)) {
          safeSend(ws, {
            type: 'INVITE_WITHDRAW_RESULT',
            success: false,
            error: 'Clone / Dual-App detected. Withdrawals are disabled in cloned environments.',
          });
          break;
        }

        const ledger = getOrCreateInviteLedger(uid);
        const amount = Math.max(0, Math.floor(ledger.withdrawableCoins));
        if (amount <= 0) {
          safeSend(ws, {
            type: 'INVITE_WITHDRAW_RESULT',
            success: false,
            error: 'No withdrawable invitation coins available yet.',
          });
          break;
        }

        ledger.withdrawableCoins = 0;
        const curBal = getOrInitGreedyBalance(uid);
        const newBal = Math.min(GREEDY_MAX_BALANCE, curBal + amount);
        greedyUserBalances.set(uid, newBal);
        recordWalletTx(uid, 'COIN_USAGE', 'Invite Friends Reward', `+${amount.toLocaleString('en-US')} Coins`, true);
        firestoreStore.markUserDirty(uid);

        safeSend(ws, buildWalletStatePayload(uid, integrity));
        safeSend(ws, { type: 'WALLET_BALANCE_SYNC', serverBalance: newBal });
        safeSend(ws, {
          type: 'INVITE_WITHDRAW_RESULT',
          success: true,
          withdrawnAmount: amount,
          serverBalance: newBal,
        });
        safeSend(ws, buildInviteStatePayload(uid, integrity));
        break;
      }

      default: {
        if (magicBallManager && magicBallManager.handleSocketMessage(ws, msg, meta)) {
          break;
        }
        if (profileAndMedals && typeof profileAndMedals.handleSocketMessage === 'function') {
          profileAndMedals.handleSocketMessage(ws, msg, meta);
        }
        break;
      }
    }
  });

  const scheduleGraceDisconnect = () => {
    homeSubscribers.delete(ws);
    greedySubscribers.delete(ws);
    if (meta.userId) {
      removeUserSocket(meta.userId, ws);
    }
    if (meta.roomId && meta.userId) {
      const targetRoomId = meta.roomId;
      const targetUserId = meta.userId;
      const timerKey = `${targetRoomId}:${targetUserId}`;
      if (pendingDisconnectTimers.has(timerKey)) {
        clearTimeout(pendingDisconnectTimers.get(timerKey));
      }
      // 12s grace window for unintentional socket drops (WiFi<->4G/5G handoff, international jitter)
      // prevents seated on-board IDs from blinking/vanishing while explicit LEAVE_ROOM stays instant (0ms).
      const t = setTimeout(() => {
        pendingDisconnectTimers.delete(timerKey);
        removeUserFromRoom(ws, targetRoomId, targetUserId);
      }, 12000);
      pendingDisconnectTimers.set(timerKey, t);
    }
  };

  ws.on('close', scheduleGraceDisconnect);
  ws.on('error', scheduleGraceDisconnect);
});

firestoreStore.bindStateRefs({
  users,
  greedyUserBalances,
  greedyBetRecords,
  userDiamonds,
  userLevels,
  walletTransactions,
  walletDailyCheckIns,
  userStoreInventories,
  userInviteLedgers,
  userFollowers,
  userFollowing,
  userVisitors,
  blockedUsers,
  userDmPrivacy,
  userSystemNotices,
  userFollowAlerts,
  userKnownDevices,
  userHardwareSignatures,
  userLastIps,
  rooms,
  getOrCreateRoom,
  deviceAccountSlots,
  deviceInviteClaims,
  deviceDailyCheckIns,
  bannedDeviceKeys,
  dmThreads,
  DYNAMIC_GIFTS_CATALOG,
  STORE_CATALOG,
  DYNAMIC_MEDALS_CATALOG,
  DYNAMIC_EVENTS_CATALOG,
  bannedUserIds,
  serializeRoomMagicBall: (room) => magicBallManager?.serializeRoomMagicBall?.(room) || null,
  hydrateRoomMagicBall: (room, saved) => magicBallManager?.hydrateRoomMagicBall?.(room, saved),
  getGiftsCustomizedByAdmin: () => giftsCustomizedByAdmin,
  getStoreCustomizedByAdmin: () => storeCustomizedByAdmin,
  getGreedyDayIndex: () => greedyDayIndex,
  getGreedyTodayJackpotPool: () => greedyTodayJackpotPool,
  getGreedyYesterdayJackpotPool: () => greedyYesterdayJackpotPool,
  getGreedyTodayLeaderboard: () => greedyTodayLeaderboard,
  getGreedyYesterdayLeaderboard: () => greedyYesterdayLeaderboard,
  getAdminRules: () => ({
    maxUnfollowedDmMessages: MAX_UNFOLLOWED_DM_MESSAGES,
    maxAccountsPerDevice: MAX_ACCOUNTS_PER_DEVICE,
    inviteDay1Coins: INVITE_DAY1_COINS,
    inviteDay3Coins: INVITE_DAY3_COINS,
    inviteFriendWelcomeCoins: INVITE_FRIEND_WELCOME_COINS,
    dailyCheckInCoins: DAILY_CHECKIN_REWARD_COINS,
  }),
  applyHydratedGlobalState: (doc) => {
    if (!doc || typeof doc !== 'object') return;
    if (typeof doc.greedyDayIndex === 'number') {
      greedyDayIndex = doc.greedyDayIndex;
    }
    if (typeof doc.greedyTodayJackpotPool === 'number') {
      greedyTodayJackpotPool = Math.max(0, Math.floor(doc.greedyTodayJackpotPool));
    }
    if (typeof doc.greedyYesterdayJackpotPool === 'number') {
      greedyYesterdayJackpotPool = Math.max(0, Math.floor(doc.greedyYesterdayJackpotPool));
    }
    if (Array.isArray(doc.greedyTodayLeaderboard)) {
      greedyTodayLeaderboard = new Map();
      doc.greedyTodayLeaderboard.forEach((e) => {
        if (e && e.userId) {
          const cp = getGreedyEntryCoinsPlay(e);
          greedyTodayLeaderboard.set(e.userId, { ...e, coinsPlay: cp, winCoins: cp });
        }
      });
    }
    if (Array.isArray(doc.greedyYesterdayLeaderboard)) {
      greedyYesterdayLeaderboard = new Map();
      doc.greedyYesterdayLeaderboard.forEach((e) => {
        if (e && e.userId) {
          const cp = getGreedyEntryCoinsPlay(e);
          greedyYesterdayLeaderboard.set(e.userId, { ...e, coinsPlay: cp, winCoins: cp });
        }
      });
    }
    ensureGreedyDayFresh();
    if (typeof doc.giftsCustomizedByAdmin === 'boolean') {
      giftsCustomizedByAdmin = doc.giftsCustomizedByAdmin;
    }
    if (Array.isArray(doc.dynamicGifts)) {
      DYNAMIC_GIFTS_CATALOG.clear();
      doc.dynamicGifts.forEach((g) => {
        if (!g || !g.id) return;
        const isLegacyBuiltIn = LEGACY_BUILTIN_GIFT_IDS.has(String(g.id)) && !String(g.animationUrl || '').trim();
        if (!isLegacyBuiltIn) {
          DYNAMIC_GIFTS_CATALOG.set(g.id, g);
        }
      });
    }
    if (typeof doc.storeCustomizedByAdmin === 'boolean') {
      storeCustomizedByAdmin = doc.storeCustomizedByAdmin;
    }
    if (Array.isArray(doc.storeCatalog)) {
      Object.keys(STORE_CATALOG).forEach((k) => delete STORE_CATALOG[k]);
      doc.storeCatalog.forEach((item) => {
        if (item && item.id) STORE_CATALOG[item.id] = item;
      });
    }
    if (Array.isArray(doc.dynamicMedals)) {
      DYNAMIC_MEDALS_CATALOG.clear();
      doc.dynamicMedals.forEach((m) => {
        if (m && m.id) DYNAMIC_MEDALS_CATALOG.set(m.id, m);
      });
    }
    if (Array.isArray(doc.dynamicEvents)) {
      DYNAMIC_EVENTS_CATALOG.clear();
      doc.dynamicEvents.forEach((ev) => {
        if (ev && ev.id) DYNAMIC_EVENTS_CATALOG.set(ev.id, ev);
      });
    }
    if (Array.isArray(doc.bannedUserIds)) {
      doc.bannedUserIds.forEach((entry) => {
        if (Array.isArray(entry) && entry[0]) bannedUserIds.set(entry[0], entry[1]);
      });
    }
    if (doc.rules && typeof doc.rules === 'object') {
      if (typeof doc.rules.maxUnfollowedDmMessages === 'number') {
        MAX_UNFOLLOWED_DM_MESSAGES = Math.max(1, doc.rules.maxUnfollowedDmMessages);
      }
      if (typeof doc.rules.maxAccountsPerDevice === 'number') {
        MAX_ACCOUNTS_PER_DEVICE = Math.max(1, doc.rules.maxAccountsPerDevice);
      }
      if (typeof doc.rules.inviteDay1Coins === 'number') INVITE_DAY1_COINS = doc.rules.inviteDay1Coins;
      if (typeof doc.rules.inviteDay3Coins === 'number') INVITE_DAY3_COINS = doc.rules.inviteDay3Coins;
      if (typeof doc.rules.inviteFriendWelcomeCoins === 'number') {
        INVITE_FRIEND_WELCOME_COINS = doc.rules.inviteFriendWelcomeCoins;
      }
      if (typeof doc.rules.dailyCheckInCoins === 'number') DAILY_CHECKIN_REWARD_COINS = doc.rules.dailyCheckInCoins;
    }
  },
  applyHydratedGiftsCollection: (giftDocs) => {
    if (!Array.isArray(giftDocs) || giftDocs.length === 0) return;
    giftDocs.forEach((doc) => {
      if (!doc || !doc.id || !doc.name) return;
      const cleanId = String(doc.id).trim();
      const videoUrl = String(doc.videoUrl || '').trim();
      const isLegacyBuiltIn = LEGACY_BUILTIN_GIFT_IDS.has(cleanId) && !videoUrl;
      if (isLegacyBuiltIn) return;
      const existing = DYNAMIC_GIFTS_CATALOG.get(cleanId) || {};
      DYNAMIC_GIFTS_CATALOG.set(cleanId, {
        id: cleanId,
        name: String(doc.name).trim(),
        icon: String(doc.iconUrl || existing.icon || '🎁').trim() || '🎁',
        priceCoins: Math.max(1, Math.floor(Number(doc.price || existing.priceCoins || 10))),
        tag: String(doc.tag || existing.tag || (String(doc.type || '').toLowerCase() === 'mp4' ? 'MP4' : 'HOT')).trim(),
        category: String(doc.category || existing.category || 'Gifts').trim() || 'Gifts',
        animationUrl: videoUrl || existing.animationUrl || '',
        durationSeconds: Math.max(1, Number(doc.durationSeconds || existing.durationSeconds || (videoUrl ? 5.5 : 3.0))),
        type: String(doc.type || existing.type || (videoUrl ? 'mp4' : 'standard')).trim(),
        active: doc.active !== false,
      });
    });
    giftsCustomizedByAdmin = true;
  },
});

async function startServer() {
  try {
    await firestoreStore.hydrateFromCloud();
    if (catalogManager && typeof catalogManager.purgeLegacyDefaults === 'function') {
      catalogManager.purgeLegacyDefaults();
    }
    if (profileAndMedals && typeof profileAndMedals.ensureDefaultMedalsSeeded === 'function') {
      profileAndMedals.ensureDefaultMedalsSeeded();
    }
    // Rebuild reverse device->user index after hydration
    userKnownDevices.forEach((keys, uid) => {
      keys.forEach((k) => {
        let dUsers = deviceUserAccounts.get(k);
        if (!dUsers) {
          dUsers = new Set();
          deviceUserAccounts.set(k, dUsers);
        }
        dUsers.add(uid);
      });
    });
  } catch (err) {
    console.warn('Startup hydration warning:', err.message);
  }
  server.listen(PORT, () => {
    console.log(`JustFun Real-Time Voice & Social Backend running on port ${PORT}`);
  });
}

async function gracefulShutdown(signal) {
  console.log(`Received ${signal}, flushing state before exit...`);
  try {
    await firestoreStore.flushDirtyState();
  } catch (_) {}
  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

startServer();
