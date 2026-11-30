'use strict';

/**
 * Magic Ball (Room Daily Tasks + Sitting/Mic Coin Rewards + 5% Host Bonus Engine)
 *
 * - Daily reset strictly on GMT+5:30 IST (00:00 AM - 00:00 AM next day)
 * - Tracks 22 real-time room & personal daily tasks matching Masti's Magic Ball:
 *   1-3: Mic Invites (1 user, 10 users, 3 new users)
 *   4-8: Gifting (1 time, 10 times, to 3 new users, 5 users send in room, 3 new users send in room)
 *   9-11: Followers (1 new, 10 new, 3 from new users)
 *   12-13: Social Share (WhatsApp, Facebook)
 *   14-16: Room Entries (10 users, 3 new users, >5 users for 2 consecutive days)
 *   17-22: On-Mic Sitting Timers (3 users 1m/10m, 3 new users 5m, On mic 10m/30m/60m)
 * - Anti-cheat:
 *   - Server-authoritative timer deltas & unique user sets
 *   - Max 1 claim per (userId, taskId, IST day) globally across rooms
 *   - 5% Host bonus credited automatically on rewarded coins & tracked in cumulativeBonusCoins
 */

const IST_OFFSET_MS = 19800000; // +5h 30m
const DAY_MS = 86400000;
const NEW_USER_WINDOW_MS = 7 * DAY_MS;
const MAX_COIN_CAP = 500000000;

const MAGIC_BALL_TASK_DEFS = [
  { id: 'invite_mic_1', title: 'Successfully invited 1 user on mic.', iconType: 'MIC', rewardCoins: 3000, target: 1, actionType: 'INVITE_MIC' },
  { id: 'invite_mic_10', title: 'Successfully invited 10 users on mic.', iconType: 'MIC', rewardCoins: 12000, target: 10, actionType: 'INVITE_MIC' },
  { id: 'invite_mic_3_new', title: 'Successfully invited 3 new users on mic.', iconType: 'NEW_BADGE', rewardCoins: 12000, target: 3, actionType: 'INVITE_MIC' },
  { id: 'send_gift_1', title: 'Send gift once.', iconType: 'GIFT', rewardCoins: 3000, target: 1, actionType: 'SEND_GIFT' },
  { id: 'send_gift_10', title: 'Send gifts for 10 times.', iconType: 'GIFT', rewardCoins: 12000, target: 10, actionType: 'SEND_GIFT' },
  { id: 'send_gift_3_new', title: 'Send gifts to 3 new users.', iconType: 'NEW_BADGE', rewardCoins: 12000, target: 3, actionType: 'SEND_GIFT' },
  { id: 'five_users_gift_room', title: '5 users send gifts in the room.', iconType: 'GIFT', rewardCoins: 30000, target: 5, actionType: 'SEND_GIFT' },
  { id: 'three_new_users_gift_room', title: '3 new users send gifts in the room.', iconType: 'NEW_BADGE', rewardCoins: 12000, target: 3, actionType: 'SEND_GIFT' },
  { id: 'new_follower_1', title: '1 new follower.', iconType: 'FOLLOWER', rewardCoins: 3000, target: 1, actionType: 'FOLLOW' },
  { id: 'new_follower_10', title: '10 new followers.', iconType: 'NEW_BADGE', rewardCoins: 12000, target: 10, actionType: 'FOLLOW' },
  { id: 'new_follower_3_new', title: '3 new followers from new users.', iconType: 'NEW_BADGE', rewardCoins: 12000, target: 3, actionType: 'FOLLOW' },
  { id: 'share_whatsapp', title: 'Successfully shared room link to WhatsApp.', iconType: 'SHARE', rewardCoins: 12000, target: 1, actionType: 'SHARE_WHATSAPP' },
  { id: 'share_facebook', title: 'Successfully shared room link to Facebook.', iconType: 'SHARE', rewardCoins: 12000, target: 1, actionType: 'SHARE_FACEBOOK' },
  { id: 'users_enter_10', title: '10 users enter the room.', iconType: 'ENTRY', rewardCoins: 3000, target: 10, actionType: 'SHARE_ROOM' },
  { id: 'new_users_enter_3', title: '3 new users enter the room.', iconType: 'NEW_BADGE', rewardCoins: 12000, target: 3, actionType: 'SHARE_ROOM' },
  { id: 'consecutive_5_visitors_2d', title: 'More than 5 users enter your room for 2 consecutive days.', iconType: 'ENTRY', rewardCoins: 30000, target: 2, actionType: 'SHARE_ROOM' },
  { id: 'three_mic_1m', title: '3 users on mic at the same time for 1 minute.', iconType: 'MIC', rewardCoins: 3000, target: 1, actionType: 'TAKE_MIC' },
  { id: 'three_mic_10m', title: '3 users on mic at the same time for 10 minutes.', iconType: 'MIC', rewardCoins: 12000, target: 10, actionType: 'TAKE_MIC' },
  { id: 'three_new_mic_5m', title: '3 new users on mic at the same time for 5 minutes.', iconType: 'NEW_BADGE', rewardCoins: 30000, target: 5, actionType: 'TAKE_MIC' },
  { id: 'on_mic_10m', title: 'On mic for 10 minutes.', iconType: 'MIC', rewardCoins: 3000, target: 10, actionType: 'TAKE_MIC' },
  { id: 'on_mic_30m', title: 'On mic for 30 minutes.', iconType: 'MIC', rewardCoins: 12000, target: 30, actionType: 'TAKE_MIC' },
  { id: 'on_mic_60m', title: 'On mic for 60 minutes.', iconType: 'MIC', rewardCoins: 30000, target: 60, actionType: 'TAKE_MIC' },
];

const TASK_DEF_BY_ID = new Map(MAGIC_BALL_TASK_DEFS.map((t) => [t.id, t]));

function getIstDayIndex(nowMs = Date.now()) {
  return Math.floor((nowMs + IST_OFFSET_MS) / DAY_MS);
}

function getIstDayKey(nowMs = Date.now()) {
  return new Date(nowMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function getNextIstResetAtMs(nowMs = Date.now()) {
  const dayIdx = getIstDayIndex(nowMs);
  return (dayIdx + 1) * DAY_MS - IST_OFFSET_MS;
}

function createEmptyDailyBucket(dayKey, dayIndex) {
  return {
    dayKey,
    dayIndex,
    lastMicSyncMs: Date.now(),
    invitedUsers: new Set(),
    invitedNewUsers: new Set(),
    roomGifters: new Set(),
    roomNewUserGifters: new Set(),
    roomFollowers: new Set(),
    roomNewUserFollowers: new Set(),
    visitors: new Set(),
    newUserVisitors: new Set(),
    threeOnMicSeconds: 0,
    threeNewOnMicSeconds: 0,
    userMicSeconds: new Map(),           // uid -> seconds
    userGiftTimes: new Map(),            // uid -> int
    userNewGiftRecipients: new Map(),    // uid -> Set<targetUid>
    userSharedChannels: new Map(),       // uid -> Set<'WHATSAPP'|'FACEBOOK'>
    claimedTasksByUser: new Map(),       // uid -> Set<taskId>
  };
}

function createInitialMagicBallState(nowMs = Date.now()) {
  const dayKey = getIstDayKey(nowMs);
  const dayIndex = getIstDayIndex(nowMs);
  return {
    cumulativeBonusCoins: 0,
    hostFivePercentBonusTotal: 0,
    prevQualifyingVisitorDayIndex: -1, // dayIndex when room had >5 unique visitors
    daily: createEmptyDailyBucket(dayKey, dayIndex),
  };
}

function initMagicBallModule(ctx) {
  const {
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
  } = ctx;

  // Anti-abuse global daily claim ledger: uid -> { dayKey, tasks: Set<taskId> }
  const globalUserClaimsByDay = new Map();

  function checkUserMagicBallEligibility(room, uid) {
    if (!room || !uid) return { eligible: false, reason: 'INVALID_ROOM' };
    const cleanUid = String(uid).trim();
    const hostUid = String(room.hostId || room.id || '').trim();
    if (!cleanUid || cleanUid !== hostUid) {
      return { eligible: false, reason: 'NOT_HOST' };
    }
    const prof = users.get(cleanUid);
    if (prof?.lastIntegrity?.isClonedEnvironment) {
      return { eligible: false, reason: 'CLONE_DETECTED' };
    }
    const devKeys = userKnownDevices ? Array.from(userKnownDevices.get(cleanUid) || []) : [];
    if (devKeys.length > 0 && typeof getRegisteredAccountsForDeviceKeys === 'function') {
      const accounts = getRegisteredAccountsForDeviceKeys(devKeys);
      if (accounts.length > 0 && String(accounts[0].user8DigitId) !== cleanUid) {
        return { eligible: false, reason: 'NOT_FIRST_DEVICE_ACCOUNT' };
      }
      if (deviceUserAccounts) {
        const candidateIds = new Set();
        for (const dk of devKeys) {
          const s = deviceUserAccounts.get(dk);
          if (s) s.forEach((id) => candidateIds.add(String(id)));
        }
        if (candidateIds.size > 1) {
          const myCreated = Number(prof?.createdAtMs || Number.MAX_SAFE_INTEGER);
          for (const otherId of candidateIds) {
            if (otherId === cleanUid) continue;
            const otherProf = users.get(otherId);
            const otherCreated = Number(otherProf?.createdAtMs || 0);
            if (otherCreated > 0 && (otherCreated < myCreated || (otherCreated === myCreated && otherId < cleanUid))) {
              return { eligible: false, reason: 'NOT_FIRST_DEVICE_ACCOUNT' };
            }
          }
        }
      }
    }
    return { eligible: true, reason: 'ELIGIBLE' };
  }

  function isNewUser(uid, nowMs = Date.now()) {
    const idStr = String(uid || '').trim();
    if (!idStr) return false;
    const prof = users.get(idStr);
    const createdAt = Number(prof?.createdAtMs || 0);
    if (createdAt > 0 && nowMs - createdAt <= NEW_USER_WINDOW_MS) {
      return true;
    }
    const lv = Number(userLevels.get(idStr)?.level ?? prof?.level ?? 0);
    const exp = Number(userLevels.get(idStr)?.exp ?? 0);
    return lv <= 2 && exp < 2000;
  }

  function ensureMagicBallFresh(room, nowMs = Date.now()) {
    if (!room.magicBall) {
      room.magicBall = createInitialMagicBallState(nowMs);
    }
    const mb = room.magicBall;
    const todayKey = getIstDayKey(nowMs);
    const todayIdx = getIstDayIndex(nowMs);
    if (!mb.daily || mb.daily.dayKey !== todayKey) {
      // Carry forward whether previous bucket qualified for >5 visitors
      if (mb.daily && mb.daily.visitors && mb.daily.visitors.size > 5) {
        mb.prevQualifyingVisitorDayIndex = mb.daily.dayIndex;
      }
      mb.daily = createEmptyDailyBucket(todayKey, todayIdx);
      mb.daily.lastMicSyncMs = nowMs;
      firestoreStore?.markRoomDirty?.(room.id);
    }
    return mb;
  }

  function getActiveSeatedUsers(room) {
    const seated = new Set();
    if (!room) return [];
    const active = room.activeClients;
    const isPresent = (uid) => Boolean(uid && active && active.has(String(uid)));

    // Check Host seat when Host is in the room & not moved to No.1..8
    const hostUid = String(room.hostId || '');
    if (hostUid && !room.isHostOnOtherSeat && isPresent(hostUid)) {
      seated.add(hostUid);
    }

    if (Array.isArray(room.seats)) {
      for (const s of room.seats) {
        const occ = s?.occupiedUserId ? String(s.occupiedUserId) : '';
        if (occ && isPresent(occ)) {
          seated.add(occ);
        }
      }
    }
    return Array.from(seated);
  }

  function syncRoomMicTimers(room, nowMs = Date.now()) {
    if (!room) return;
    const mb = ensureMagicBallFresh(room, nowMs);
    const d = mb.daily;
    const prevSync = Number(d.lastMicSyncMs || nowMs);
    const rawElapsedSec = Math.floor((nowMs - prevSync) / 1000);
    if (rawElapsedSec <= 0) return;

    // Cap single tick delta to 45s so dormant server pauses don't fabricate hours
    const elapsedSec = Math.min(45, rawElapsedSec);
    d.lastMicSyncMs = nowMs;

    if (!room.activeClients || room.activeClients.size === 0) return;
    const seatedIds = getActiveSeatedUsers(room);
    if (seatedIds.length === 0) return;

    let newSeatedCount = 0;
    for (const uid of seatedIds) {
      const prev = Number(d.userMicSeconds.get(uid) || 0);
      d.userMicSeconds.set(uid, prev + elapsedSec);
      if (isNewUser(uid, nowMs)) newSeatedCount += 1;
    }

    if (seatedIds.length >= 3) {
      d.threeOnMicSeconds = Number(d.threeOnMicSeconds || 0) + elapsedSec;
    }
    if (newSeatedCount >= 3) {
      d.threeNewOnMicSeconds = Number(d.threeNewOnMicSeconds || 0) + elapsedSec;
    }
  }

  function hasGlobalClaimedToday(uid, taskId, todayKey) {
    const rec = globalUserClaimsByDay.get(uid);
    if (!rec || rec.dayKey !== todayKey) return false;
    return rec.tasks.has(taskId);
  }

  function markGlobalClaimedToday(uid, taskId, todayKey) {
    let rec = globalUserClaimsByDay.get(uid);
    if (!rec || rec.dayKey !== todayKey) {
      rec = { dayKey: todayKey, tasks: new Set() };
      globalUserClaimsByDay.set(uid, rec);
    }
    rec.tasks.add(taskId);
  }

  function getConsecutiveDaysProgress(mb, nowMs = Date.now()) {
    const d = mb.daily;
    const todayIdx = getIstDayIndex(nowMs);
    const visitorsToday = d.visitors.size;
    const qualifiedToday = visitorsToday > 5;
    const qualifiedYesterday = Number(mb.prevQualifyingVisitorDayIndex || -99) === (todayIdx - 1);
    let days = 0;
    if (qualifiedYesterday && qualifiedToday) {
      days = 2;
    } else if (qualifiedToday || qualifiedYesterday) {
      days = 1;
    }
    return { days, visitorsToday, qualifiedYesterday, qualifiedToday };
  }

  function computeTaskProgress(room, mb, uid, taskId, nowMs = Date.now()) {
    const d = mb.daily;
    const userMicMins = Math.floor(Number(d.userMicSeconds.get(uid) || 0) / 60);
    const threeMicMins = Math.floor(Number(d.threeOnMicSeconds || 0) / 60);
    const threeNewMicMins = Math.floor(Number(d.threeNewOnMicSeconds || 0) / 60);
    const sharedSet = d.userSharedChannels.get(uid);

    switch (taskId) {
      case 'invite_mic_1':
      case 'invite_mic_10':
        return d.invitedUsers.size;
      case 'invite_mic_3_new':
        return d.invitedNewUsers.size;
      case 'send_gift_1':
      case 'send_gift_10':
        return Number(d.userGiftTimes.get(uid) || 0);
      case 'send_gift_3_new':
        return d.userNewGiftRecipients.get(uid)?.size || 0;
      case 'five_users_gift_room':
        return d.roomGifters.size;
      case 'three_new_users_gift_room':
        return d.roomNewUserGifters.size;
      case 'new_follower_1':
      case 'new_follower_10':
        return d.roomFollowers.size;
      case 'new_follower_3_new':
        return d.roomNewUserFollowers.size;
      case 'share_whatsapp':
        return sharedSet?.has('WHATSAPP') ? 1 : 0;
      case 'share_facebook':
        return sharedSet?.has('FACEBOOK') ? 1 : 0;
      case 'users_enter_10':
        return d.visitors.size;
      case 'new_users_enter_3':
        return d.newUserVisitors.size;
      case 'consecutive_5_visitors_2d':
        return getConsecutiveDaysProgress(mb, nowMs).days;
      case 'three_mic_1m':
      case 'three_mic_10m':
        return threeMicMins;
      case 'three_new_mic_5m':
        return threeNewMicMins;
      case 'on_mic_10m':
      case 'on_mic_30m':
      case 'on_mic_60m':
        return userMicMins;
      default:
        return 0;
    }
  }

  function buildMagicBallPayload(room, userId, nowMs = Date.now()) {
    syncRoomMicTimers(room, nowMs);
    const mb = ensureMagicBallFresh(room, nowMs);
    const d = mb.daily;
    const uid = String(userId || '');
    const elig = checkUserMagicBallEligibility(room, uid);
    if (!elig.eligible) {
      return {
        type: 'MAGIC_BALL_STATE',
        roomId: String(room.id),
        hostId: String(room.hostId || room.id),
        dayKey: d.dayKey,
        isEligible: false,
        ineligibleReason: elig.reason,
        cumulativeBonusCoins: 0,
        hostFivePercentBonusCoins: 0,
        nextResetAtMs: getNextIstResetAtMs(nowMs),
        serverNowMs: nowMs,
        claimableCount: 0,
        completedCount: 0,
        totalCount: 22,
        userMicSecondsToday: 0,
        visitorsToday: 0,
        tasks: [],
      };
    }

    const userClaimedSet = d.claimedTasksByUser.get(uid);
    const streakInfo = getConsecutiveDaysProgress(mb, nowMs);
    const userMicSec = Number(d.userMicSeconds.get(uid) || 0);

    const tasks = MAGIC_BALL_TASK_DEFS.map((def) => {
      const rawProgress = computeTaskProgress(room, mb, uid, def.id, nowMs);
      const progress = Math.min(def.target, Math.max(0, Math.floor(rawProgress)));
      const isClaimed = Boolean(
        (userClaimedSet && userClaimedSet.has(def.id)) ||
        hasGlobalClaimedToday(uid, def.id, d.dayKey)
      );
      let status = 'GO_FINISH';
      if (isClaimed) {
        status = 'CLAIMED';
      } else if (progress >= def.target) {
        status = 'CLAIMABLE';
      }
      let subLabel = '';
      if (def.id === 'consecutive_5_visitors_2d') {
        subLabel = `Today: ${streakInfo.visitorsToday}/6 visitors`;
      } else if (def.id.startsWith('on_mic_') && userMicSec > 0 && progress < def.target) {
        const remSec = userMicSec % 60;
        subLabel = `${progress}m ${remSec}s seated`;
      }
      return {
        id: def.id,
        title: def.title,
        iconType: def.iconType,
        rewardCoins: def.rewardCoins,
        progress,
        target: def.target,
        actionType: def.actionType,
        status,
        subLabel,
      };
    });

    const claimableCount = tasks.filter((t) => t.status === 'CLAIMABLE').length;
    const completedCount = tasks.filter((t) => t.status !== 'GO_FINISH').length;

    return {
      type: 'MAGIC_BALL_STATE',
      roomId: String(room.id),
      hostId: String(room.hostId || room.id),
      dayKey: d.dayKey,
      isEligible: true,
      ineligibleReason: 'ELIGIBLE',
      cumulativeBonusCoins: Math.floor(Number(mb.cumulativeBonusCoins || 0)),
      hostFivePercentBonusCoins: Math.floor(Number(mb.hostFivePercentBonusTotal || 0)),
      nextResetAtMs: getNextIstResetAtMs(nowMs),
      serverNowMs: nowMs,
      claimableCount,
      completedCount,
      totalCount: tasks.length,
      userMicSecondsToday: userMicSec,
      visitorsToday: streakInfo.visitorsToday,
      tasks,
    };
  }

  function pushMagicBallStateToUser(room, uid) {
    if (!room || !uid) return;
    sendToUser(String(uid), buildMagicBallPayload(room, String(uid)));
  }

  function broadcastMagicBallStateToRoom(room) {
    if (!room || !room.activeClients) return;
    const nowMs = Date.now();
    syncRoomMicTimers(room, nowMs);
    const hostUid = String(room.hostId || room.id || '');
    if (hostUid && room.activeClients.has(hostUid)) {
      const hostWs = room.activeClients.get(hostUid);
      safeSend(hostWs, buildMagicBallPayload(room, hostUid, nowMs));
    }
  }

  function onRoomJoined(room, userId) {
    if (!room || !userId) return;
    const nowMs = Date.now();
    const uid = String(userId);
    const mb = ensureMagicBallFresh(room, nowMs);
    syncRoomMicTimers(room, nowMs);
    const isNew = isNewUser(uid, nowMs);
    const beforeSize = mb.daily.visitors.size;
    mb.daily.visitors.add(uid);
    if (isNew) {
      mb.daily.newUserVisitors.add(uid);
    }
    if (mb.daily.visitors.size !== beforeSize) {
      firestoreStore?.markRoomDirty?.(room.id);
    }
    pushMagicBallStateToUser(room, uid);
  }

  function onSeatInviteAccepted({ room, inviterId, inviteeId }) {
    if (!room || !inviteeId) return;
    const nowMs = Date.now();
    const mb = ensureMagicBallFresh(room, nowMs);
    const tUid = String(inviteeId);
    mb.daily.invitedUsers.add(tUid);
    if (isNewUser(tUid, nowMs)) {
      mb.daily.invitedNewUsers.add(tUid);
    }
    firestoreStore?.markRoomDirty?.(room.id);
    if (inviterId) pushMagicBallStateToUser(room, inviterId);
    pushMagicBallStateToUser(room, tUid);
  }

  function onSeatsUpdated(room) {
    if (!room) return;
    syncRoomMicTimers(room, Date.now());
  }

  function onGiftSent({ room, fromUserId, uniqueTargets, giftCount }) {
    if (!room || !fromUserId) return;
    const nowMs = Date.now();
    const uid = String(fromUserId);
    const mb = ensureMagicBallFresh(room, nowMs);
    syncRoomMicTimers(room, nowMs);
    const d = mb.daily;

    const timesAdd = Math.max(1, Math.floor(Number(giftCount || 1)));
    d.userGiftTimes.set(uid, Number(d.userGiftTimes.get(uid) || 0) + timesAdd);
    d.roomGifters.add(uid);
    if (isNewUser(uid, nowMs)) {
      d.roomNewUserGifters.add(uid);
    }

    if (Array.isArray(uniqueTargets)) {
      let recSet = d.userNewGiftRecipients.get(uid);
      if (!recSet) {
        recSet = new Set();
        d.userNewGiftRecipients.set(uid, recSet);
      }
      for (const tUidRaw of uniqueTargets) {
        const tUid = String(tUidRaw || '');
        if (tUid && tUid !== uid && isNewUser(tUid, nowMs)) {
          recSet.add(tUid);
        }
      }
    }

    firestoreStore?.markRoomDirty?.(room.id);
    broadcastMagicBallStateToRoom(room);
  }

  function onUserFollowed({ room, fromUserId, targetUserId, isNewUniqueFollower }) {
    if (!isNewUniqueFollower) return;
    const nowMs = Date.now();
    const followerUid = String(fromUserId || '');
    const targetUid = String(targetUserId || '');
    const candidateRooms = new Set();
    if (room) candidateRooms.add(room);
    if (targetUid && rooms.has(targetUid)) {
      candidateRooms.add(rooms.get(targetUid));
    }

    for (const r of candidateRooms) {
      if (!r) continue;
      const mb = ensureMagicBallFresh(r, nowMs);
      mb.daily.roomFollowers.add(followerUid);
      if (isNewUser(followerUid, nowMs)) {
        mb.daily.roomNewUserFollowers.add(followerUid);
      }
      firestoreStore?.markRoomDirty?.(r.id);
      broadcastMagicBallStateToRoom(r);
    }
  }

  function handleClaim(ws, msg, meta) {
    const uid = String(msg.userId || meta.userId || '').trim();
    const roomId = String(msg.roomId || meta.roomId || '').trim();
    const taskId = String(msg.taskId || '').trim();
    if (!uid || !roomId || !taskId) return;

    const def = TASK_DEF_BY_ID.get(taskId);
    if (!def) {
      safeSend(ws, {
        type: 'MAGIC_BALL_CLAIM_RESULT',
        success: false,
        roomId,
        taskId,
        error: 'Invalid task.',
      });
      return;
    }

    const room = rooms.get(roomId);
    if (!room) {
      safeSend(ws, {
        type: 'MAGIC_BALL_CLAIM_RESULT',
        success: false,
        roomId,
        taskId,
        error: 'Room not found.',
      });
      return;
    }

    const nowMs = Date.now();
    const elig = checkUserMagicBallEligibility(room, uid);
    if (!elig.eligible) {
      safeSend(ws, {
        type: 'MAGIC_BALL_CLAIM_RESULT',
        success: false,
        roomId,
        taskId,
        error: elig.reason === 'NOT_FIRST_DEVICE_ACCOUNT'
          ? 'Magic Ball is available only on the 1st ID of this device.'
          : 'Magic Ball is available only to the Host in their own room.',
      });
      safeSend(ws, buildMagicBallPayload(room, uid, nowMs));
      return;
    }

    syncRoomMicTimers(room, nowMs);
    const mb = ensureMagicBallFresh(room, nowMs);
    const d = mb.daily;

    const alreadyRoomClaimed = Boolean(d.claimedTasksByUser.get(uid)?.has(taskId));
    const alreadyGlobalClaimed = hasGlobalClaimedToday(uid, taskId, d.dayKey);
    if (alreadyRoomClaimed || alreadyGlobalClaimed) {
      safeSend(ws, {
        type: 'MAGIC_BALL_CLAIM_RESULT',
        success: false,
        roomId,
        taskId,
        error: 'Task reward already claimed today!',
      });
      safeSend(ws, buildMagicBallPayload(room, uid, nowMs));
      return;
    }

    const progress = computeTaskProgress(room, mb, uid, taskId, nowMs);
    if (progress < def.target) {
      safeSend(ws, {
        type: 'MAGIC_BALL_CLAIM_RESULT',
        success: false,
        roomId,
        taskId,
        error: `Complete task first (${Math.floor(progress)}/${def.target}).`,
      });
      safeSend(ws, buildMagicBallPayload(room, uid, nowMs));
      return;
    }

    // Mark claimed atomically
    let uClaimed = d.claimedTasksByUser.get(uid);
    if (!uClaimed) {
      uClaimed = new Set();
      d.claimedTasksByUser.set(uid, uClaimed);
    }
    uClaimed.add(taskId);
    markGlobalClaimedToday(uid, taskId, d.dayKey);

    // Credit Task Reward Coins to Claimer
    const rewardCoins = def.rewardCoins;
    const prevBal = getOrInitGreedyBalance(uid);
    const newBal = Math.min(MAX_COIN_CAP, prevBal + rewardCoins);
    greedyUserBalances.set(uid, newBal);
    recordWalletTx(
      uid,
      'COIN_USAGE',
      `Magic Ball: ${def.title.slice(0, 42)}`,
      `+${rewardCoins.toLocaleString('en-US')} Coins`,
      true,
      `mb_${d.dayKey}_${uid}_${taskId}`
    );
    firestoreStore?.markUserDirty?.(uid);
    pushWalletSyncToUser(uid);

    // Host 5% Bonus of room rewarded coins
    const hostUid = String(room.hostId || room.id || '');
    const hostBonusCoins = Math.floor(rewardCoins * 0.05);
    if (hostUid && hostBonusCoins > 0) {
      const prevHostBal = getOrInitGreedyBalance(hostUid);
      const nextHostBal = Math.min(MAX_COIN_CAP, prevHostBal + hostBonusCoins);
      greedyUserBalances.set(hostUid, nextHostBal);
      recordWalletTx(
        hostUid,
        'COIN_USAGE',
        'Magic Ball 5% Host Bonus',
        `+${hostBonusCoins.toLocaleString('en-US')} Coins`,
        true,
        `mb_host_${d.dayKey}_${room.id}_${uid}_${taskId}`
      );
      firestoreStore?.markUserDirty?.(hostUid);
      pushWalletSyncToUser(hostUid);
      mb.hostFivePercentBonusTotal = Number(mb.hostFivePercentBonusTotal || 0) + hostBonusCoins;
    }

    mb.cumulativeBonusCoins = Number(mb.cumulativeBonusCoins || 0) + rewardCoins + hostBonusCoins;
    firestoreStore?.markRoomDirty?.(room.id);

    const claimerProf = users.get(uid) || {};
    const claimerName = claimerProf.nickname || `User ${uid}`;
    const sysMsg = {
      id: `mb_sys_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
      senderId: 'system',
      senderName: 'Magic Ball',
      message:
        hostUid && hostUid !== uid && hostBonusCoins > 0
          ? `🔮 ${claimerName} claimed +${rewardCoins.toLocaleString('en-US')} Coins from Magic Ball! Host got +${hostBonusCoins.toLocaleString('en-US')} (5% Bonus).`
          : `🔮 ${claimerName} claimed +${rewardCoins.toLocaleString('en-US')} Coins from Magic Ball! (+${hostBonusCoins.toLocaleString('en-US')} 5% Bonus)`,
      isSystem: true,
      createdAtMs: nowMs,
    };
    room.messages.push(sysMsg);
    if (room.messages.length > 200) room.messages = room.messages.slice(-200);
    broadcastToRoom(room, { type: 'NEW_MESSAGE', roomId: room.id, message: sysMsg });

    safeSend(ws, {
      type: 'MAGIC_BALL_CLAIM_RESULT',
      success: true,
      roomId: room.id,
      taskId,
      taskTitle: def.title,
      rewardCoins,
      hostBonusCoins,
      serverBalance: newBal,
    });
    broadcastMagicBallStateToRoom(room);
  }

  function handleSocketMessage(ws, msg, meta) {
    if (!msg || !msg.type) return false;
    switch (msg.type) {
      case 'MAGIC_BALL_GET_STATE':
      case 'MAGIC_BALL_HEARTBEAT': {
        const uid = String(msg.userId || meta.userId || '').trim();
        const roomId = String(msg.roomId || meta.roomId || '').trim();
        if (!uid || !roomId) return true;
        const room = rooms.get(roomId);
        if (!room) return true;
        const nowMs = Date.now();
        syncRoomMicTimers(room, nowMs);
        safeSend(ws, buildMagicBallPayload(room, uid, nowMs));
        return true;
      }

      case 'MAGIC_BALL_SHARE_TRACK': {
        const uid = String(msg.userId || meta.userId || '').trim();
        const roomId = String(msg.roomId || meta.roomId || '').trim();
        const channel = String(msg.channel || '').toUpperCase().trim();
        if (!uid || !roomId || (channel !== 'WHATSAPP' && channel !== 'FACEBOOK')) return true;
        const room = rooms.get(roomId);
        if (!room) return true;
        const nowMs = Date.now();
        const mb = ensureMagicBallFresh(room, nowMs);
        let chSet = mb.daily.userSharedChannels.get(uid);
        if (!chSet) {
          chSet = new Set();
          mb.daily.userSharedChannels.set(uid, chSet);
        }
        chSet.add(channel);
        firestoreStore?.markRoomDirty?.(room.id);
        safeSend(ws, buildMagicBallPayload(room, uid, nowMs));
        return true;
      }

      case 'MAGIC_BALL_CLAIM': {
        handleClaim(ws, msg, meta);
        return true;
      }

      default:
        return false;
    }
  }

  function mapToPlainObj(map, valMapper = (v) => v) {
    const out = {};
    if (!map) return out;
    for (const [k, v] of map.entries()) {
      const cleanK = String(k || '').trim();
      if (cleanK) out[cleanK] = valMapper(v);
    }
    return out;
  }

  function serializeRoomMagicBall(room) {
    if (!room || !room.magicBall) return null;
    const mb = room.magicBall;
    const d = mb.daily;
    return {
      cumulativeBonusCoins: Number(mb.cumulativeBonusCoins || 0),
      hostFivePercentBonusTotal: Number(mb.hostFivePercentBonusTotal || 0),
      prevQualifyingVisitorDayIndex: Number(mb.prevQualifyingVisitorDayIndex || -1),
      daily: d
        ? {
            dayKey: d.dayKey,
            dayIndex: Number(d.dayIndex || 0),
            lastMicSyncMs: Number(d.lastMicSyncMs || Date.now()),
            invitedUsers: Array.from(d.invitedUsers || []),
            invitedNewUsers: Array.from(d.invitedNewUsers || []),
            roomGifters: Array.from(d.roomGifters || []),
            roomNewUserGifters: Array.from(d.roomNewUserGifters || []),
            roomFollowers: Array.from(d.roomFollowers || []),
            roomNewUserFollowers: Array.from(d.roomNewUserFollowers || []),
            visitors: Array.from(d.visitors || []),
            newUserVisitors: Array.from(d.newUserVisitors || []),
            threeOnMicSeconds: Number(d.threeOnMicSeconds || 0),
            threeNewOnMicSeconds: Number(d.threeNewOnMicSeconds || 0),
            userMicSeconds: mapToPlainObj(d.userMicSeconds, (sec) => Number(sec || 0)),
            userGiftTimes: mapToPlainObj(d.userGiftTimes, (cnt) => Number(cnt || 0)),
            userNewGiftRecipients: mapToPlainObj(d.userNewGiftRecipients, (s) => Array.from(s || [])),
            userSharedChannels: mapToPlainObj(d.userSharedChannels, (s) => Array.from(s || [])),
            claimedTasksByUser: mapToPlainObj(d.claimedTasksByUser, (s) => Array.from(s || [])),
          }
        : null,
    };
  }

  function hydrateRoomMagicBall(room, saved) {
    if (!room || !saved) return;
    const nowMs = Date.now();
    const mb = createInitialMagicBallState(nowMs);
    mb.cumulativeBonusCoins = Number(saved.cumulativeBonusCoins || 0);
    mb.hostFivePercentBonusTotal = Number(saved.hostFivePercentBonusTotal || 0);
    mb.prevQualifyingVisitorDayIndex = Number(saved.prevQualifyingVisitorDayIndex ?? -1);

    const sd = saved.daily;
    if (sd && sd.dayKey === getIstDayKey(nowMs)) {
      const d = mb.daily;
      d.dayIndex = Number(sd.dayIndex || d.dayIndex);
      d.lastMicSyncMs = nowMs; // Reset sync timestamp on server boot so downtime isn't counted
      if (Array.isArray(sd.invitedUsers)) sd.invitedUsers.forEach((u) => d.invitedUsers.add(String(u)));
      if (Array.isArray(sd.invitedNewUsers)) sd.invitedNewUsers.forEach((u) => d.invitedNewUsers.add(String(u)));
      if (Array.isArray(sd.roomGifters)) sd.roomGifters.forEach((u) => d.roomGifters.add(String(u)));
      if (Array.isArray(sd.roomNewUserGifters)) sd.roomNewUserGifters.forEach((u) => d.roomNewUserGifters.add(String(u)));
      if (Array.isArray(sd.roomFollowers)) sd.roomFollowers.forEach((u) => d.roomFollowers.add(String(u)));
      if (Array.isArray(sd.roomNewUserFollowers)) sd.roomNewUserFollowers.forEach((u) => d.roomNewUserFollowers.add(String(u)));
      if (Array.isArray(sd.visitors)) sd.visitors.forEach((u) => d.visitors.add(String(u)));
      if (Array.isArray(sd.newUserVisitors)) sd.newUserVisitors.forEach((u) => d.newUserVisitors.add(String(u)));
      d.threeOnMicSeconds = Number(sd.threeOnMicSeconds || 0);
      d.threeNewOnMicSeconds = Number(sd.threeNewOnMicSeconds || 0);

      const hydrateMap = (raw, onEntry) => {
        if (Array.isArray(raw)) {
          raw.forEach((pair) => {
            if (Array.isArray(pair) && pair[0]) onEntry(String(pair[0]), pair[1]);
          });
        } else if (raw && typeof raw === 'object') {
          Object.entries(raw).forEach(([k, v]) => onEntry(String(k), v));
        }
      };

      hydrateMap(sd.userMicSeconds, (u, sec) => d.userMicSeconds.set(u, Number(sec || 0)));
      hydrateMap(sd.userGiftTimes, (u, cnt) => d.userGiftTimes.set(u, Number(cnt || 0)));
      hydrateMap(sd.userNewGiftRecipients, (u, arr) =>
        d.userNewGiftRecipients.set(u, new Set(Array.isArray(arr) ? arr.map(String) : []))
      );
      hydrateMap(sd.userSharedChannels, (u, arr) =>
        d.userSharedChannels.set(u, new Set(Array.isArray(arr) ? arr.map(String) : []))
      );
      hydrateMap(sd.claimedTasksByUser, (u, arr) => {
        const set = new Set(Array.isArray(arr) ? arr.map(String) : []);
        d.claimedTasksByUser.set(u, set);
        set.forEach((tid) => markGlobalClaimedToday(u, tid, d.dayKey));
      });
    } else if (sd && Array.isArray(sd.visitors) && sd.visitors.length > 5) {
      const yesterdayIdx = getIstDayIndex(nowMs) - 1;
      if (Number(sd.dayIndex) === yesterdayIdx) {
        mb.prevQualifyingVisitorDayIndex = yesterdayIdx;
      }
    }
    room.magicBall = mb;
  }

  function tickActiveRooms() {
    const nowMs = Date.now();
    for (const room of rooms.values()) {
      if (room && room.activeClients && room.activeClients.size > 0) {
        syncRoomMicTimers(room, nowMs);
      }
    }
  }

  // Background 15-second timer so seated mic time ticks even when users don't tap
  const timer = setInterval(tickActiveRooms, 15000);
  if (typeof timer.unref === 'function') timer.unref();

  return {
    onRoomJoined,
    onSeatsUpdated,
    onSeatInviteAccepted,
    onGiftSent,
    onUserFollowed,
    handleSocketMessage,
    serializeRoomMagicBall,
    hydrateRoomMagicBall,
    buildMagicBallPayload,
    broadcastMagicBallStateToRoom,
  };
}

module.exports = {
  initMagicBallModule,
  MAGIC_BALL_TASK_DEFS,
};
