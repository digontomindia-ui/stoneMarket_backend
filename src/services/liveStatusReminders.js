// Reminders that keep Local Transport drivers' status correct:
//  - half an hour after a customer calls: "Did you get the booking?"
//  - shortly before an available status expires: "Are you still free?"
const BusinessProfile = require('../models/BusinessProfile');
const { notifyCustomer } = require('./customerNotificationService');
const { FRESH_MS } = require('../utils/liveStatus');

const MINUTE = 60 * 1000;
const ASK_AFTER_CALL_MS = 30 * MINUTE;
const ASK_AGAIN_MS = 2 * 60 * MINUTE;
const BEFORE_EXPIRY_MS = 15 * MINUTE;
// Profile tab of the app, where the status buttons are
const STATUS_ROUTE = '/home?tab=2';

const isNight = (now) => {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23'
  }).format(now));
  return hour >= 22 || hour < 7;
};

const notifyDriver = (profile, title, description) =>
  notifyCustomer(profile.userId, {
    title,
    description,
    category: 'System',
    related_entity_id: profile._id,
    related_entity_type: 'system',
    deep_link: STATUS_ROUTE,
    route: STATUS_ROUTE
  });

/** Ask once per wave of calls, and never about the driver's own taps. */
async function scheduleBookingQuestion(profileId, callerId, now = new Date()) {
  await BusinessProfile.updateOne(
    {
      _id: profileId,
      userId: { $ne: callerId },
      business_type: 'transport_local',
      'live_status.status': { $nin: ['on_trip', 'off_duty'] },
      'live_call.ask_at': null,
      $or: [
        { 'live_call.asked_at': null },
        { 'live_call.asked_at': { $lt: new Date(now - ASK_AGAIN_MS) } }
      ]
    },
    { $set: { 'live_call.ask_at': new Date(now.getTime() + ASK_AFTER_CALL_MS) } }
  );
}

/** Each reminder is claimed in the database first, so it is sent only once. */
async function sendDueReminders(now = new Date()) {
  let profile;
  while ((profile = await BusinessProfile.findOneAndUpdate(
    { 'live_call.ask_at': { $lte: now } },
    { $set: { live_call: { asked_at: now } } }
  ))) {
    await notifyDriver(
      profile,
      'Did you get the booking?',
      'A customer contacted you. If you are loaded, set On Trip or Space Available.'
    );
  }

  if (isNight(now)) return;
  for (const [status, freshMs] of Object.entries(FRESH_MS)) {
    while ((profile = await BusinessProfile.findOneAndUpdate(
      {
        'live_status.status': status,
        'live_status.updated_at': {
          $lte: new Date(now - (freshMs - BEFORE_EXPIRY_MS)),
          $gt: new Date(now - freshMs)
        },
        'live_status.expiry_reminded_at': null
      },
      { $set: { 'live_status.expiry_reminded_at': now } }
    ))) {
      await notifyDriver(
        profile,
        'Are you still free?',
        'Your status turns off in a few minutes. Open the app to stay visible to customers.'
      );
    }
  }
}

function startLiveStatusReminders() {
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await sendDueReminders();
    } catch (err) {
      console.error('Live status reminder failed:', err.message);
    } finally {
      running = false;
    }
  }, MINUTE).unref();
}

module.exports = { scheduleBookingQuestion, sendDueReminders, startLiveStatusReminders };
