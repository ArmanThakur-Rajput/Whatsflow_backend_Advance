const { getMessaging } = require('../config/firebase');
const User = require('../models/User.model');

// FCM error codes that mean "this token is dead, it will never work again".
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered', // app uninstalled / token expired
  'messaging/invalid-registration-token',        // malformed token
]);

function isDeadTokenError(err) {
  if (DEAD_TOKEN_CODES.has(err?.code)) return true;
  // Some bad tokens come back as invalid-argument with a "registration token" message.
  // (Other invalid-argument errors, e.g. a bad payload, must NOT delete the token.)
  return err?.code === 'messaging/invalid-argument' && /registration token/i.test(err?.message || '');
}

// Remove a dead token from every user that has it, so we never try it again.
async function removeToken(pushToken, reason) {
  try {
    const r = await User.updateMany({ pushTokens: pushToken }, { $pull: { pushTokens: pushToken } });
    console.log(`🧹 Removed dead push token (${reason}) from ${r.modifiedCount} user(s): ${pushToken.slice(0, 12)}…`);
  } catch (e) {
    console.error('⚠️ Could not remove dead push token:', e.message);
  }
}

const sendPushNotification = async (pushToken, title, body, data = {}) => {
  if (!pushToken) return;

  const messaging = getMessaging();
  if (!messaging) {
    console.warn('⚠️ Firebase not initialized — push notification skip');
    return;
  }

  // Purana Expo token — FCM pe kabhi nahi chalega, DB se hata do
  if (pushToken.startsWith('ExponentPushToken')) {
    await removeToken(pushToken, 'expo token');
    return;
  }

  try {
    const message = {
      token: pushToken,
      notification: {
        title,
        body,
      },
      // data sirf strings honi chahiye FCM mein
      data: Object.fromEntries(
        Object.entries(data).map(([k, v]) => [k, String(v)])
      ),
      android: {
        priority: 'high',
        notification: {
          sound: 'sound',      // assets/sounds/sound.wav — EAS build mein bundle hota hai
          channelId: 'default',
        },
      },
      apns: {
        payload: {
          aps: { sound: 'sound.wav' },
        },
      },
    };

    const result = await messaging.send(message);
    console.log('✅ FCM push sent:', result);
  } catch (err) {
    console.error(`❌ FCM push failed [${err.code || 'unknown'}]:`, err.message);
    if (isDeadTokenError(err)) await removeToken(pushToken, err.code);
  }
};

module.exports = sendPushNotification;
