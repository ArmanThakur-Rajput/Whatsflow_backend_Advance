// One-time cleanup: checks every saved push token with an FCM *dry run* (nothing is
// delivered to anyone) and removes the ones that FCM says are dead.
//
//   node src/scripts/cleanupPushTokens.js          -> report only
//   node src/scripts/cleanupPushTokens.js --apply  -> actually remove dead tokens
require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User.model');
const { getMessaging } = require('../config/firebase');

const APPLY = process.argv.includes('--apply');
const DEAD = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);

const isDead = (e) =>
  DEAD.has(e?.code) || (e?.code === 'messaging/invalid-argument' && /registration token/i.test(e?.message || ''));

(async () => {
  const messaging = getMessaging();
  if (!messaging) { console.error('Firebase not configured (FIREBASE_SERVICE_ACCOUNT missing).'); process.exit(1); }
  await mongoose.connect(process.env.MONGO_URI);

  const users = await User.find({ 'pushTokens.0': { $exists: true } }).select('email pushTokens');
  let total = 0, dead = 0, kept = 0, unsure = 0;

  for (const u of users) {
    const bad = [];
    for (const token of u.pushTokens) {
      total++;
      if (token.startsWith('ExponentPushToken')) { bad.push(token); continue; }
      try {
        await messaging.send({ token, data: { ping: '1' } }, true); // true = dry run
        kept++;
      } catch (e) {
        if (isDead(e)) bad.push(token);
        else { unsure++; console.warn(`? ${u.email}: ${e.code} (kept)`); }
      }
    }
    if (bad.length) {
      dead += bad.length;
      console.log(`${APPLY ? 'removing' : 'would remove'} ${bad.length} token(s) from ${u.email}`);
      if (APPLY) await User.updateOne({ _id: u._id }, { $pull: { pushTokens: { $in: bad } } });
    }
  }

  console.log(`\nChecked ${total} | valid ${kept} | dead ${dead}${APPLY ? ' (removed)' : ' (not removed, run with --apply)'} | unsure ${unsure}`);
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
