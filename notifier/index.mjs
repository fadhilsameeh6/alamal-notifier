// Scheduled notifier for Al-Aamal. Runs hourly on GitHub Actions.
// Needs the secret FIREBASE_SA (service account JSON). Every message is sent at most once (notif_log).
import admin from 'firebase-admin';

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SA)) });
const db = admin.firestore();
const fcm = admin.messaging();
const FieldValue = admin.firestore.FieldValue;

const APP_URL = 'https://al-aamal-football-groups.web.app';
const H = 3600e3, DAY = 24 * H;
const DAYS = ['', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت', 'الأحد'];
const DRY = process.env.DRY_RUN === '1';

// Baghdad = UTC+3. Dates are UTC-midnight timestamps of the Baghdad calendar date (same as the app).
const now = Date.now();
const b = new Date(now + 3 * H);
const today = Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate());
const hour = b.getUTCHours() + b.getUTCMinutes() / 60;
const dom = b.getUTCDate();
const monthKey = String(b.getUTCFullYear() * 100 + b.getUTCMonth() + 1);
const isoDow = ms => ((new Date(ms).getUTCDay() + 6) % 7) + 1;
const ymd = ms => { const d = new Date(ms); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`; };
const fmt12 = t => { if (!t) return ''; let [h, m] = t.split(':').map(Number); const s = h >= 12 ? 'م' : 'ص'; h = h % 12 || 12; return `${h}:${String(m).padStart(2, '0')} ${s}`; };

const [teamsS, playersS, adminsS, tokensS, paysS] = await Promise.all([
  db.collection('teams').get(), db.collection('players').get(), db.collection('admins').get(),
  db.collection('tokens').get(), db.collection('payments').where('month', '==', monthKey).get()
]);
const teams = teamsS.docs.map(d => ({ id: d.id, ...d.data() }));
const players = playersS.docs.map(d => ({ id: d.id, ...d.data() }));
const adminIds = adminsS.docs.map(d => d.id);
const paid = new Set(paysS.docs.map(d => d.id));
const tokensByUid = {};
tokensS.docs.forEach(d => (tokensByUid[d.data().uid] ||= []).push(d.id));

let total = 0;
async function saveInbox(uids, title, body) {
  // in-app inbox: every recipient gets a copy, even without push enabled
  for (let i = 0; i < uids.length; i += 450) {
    const batch = db.batch();
    uids.slice(i, i + 450).forEach(u => batch.set(db.collection(`inbox/${u}/items`).doc(), { title, body, at: FieldValue.serverTimestamp(), read: false }));
    await batch.commit();
  }
  await db.collection('sent_log').add({ title, body, users: uids.length, at: FieldValue.serverTimestamp() });
}

async function send(uids, title, body) {
  uids = [...new Set(uids)];
  const tokens = [...new Set(uids.flatMap(u => tokensByUid[u] || []))];
  console.log(`→ ${title} | ${uids.length} users, ${tokens.length} devices`);
  if (DRY || !uids.length) return 0;
  await saveInbox(uids, title, body);
  if (!tokens.length) return 0;
  let ok = 0;
  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500);
    const res = await fcm.sendEachForMulticast({
      tokens: batch,
      notification: { title, body },
      webpush: { notification: { icon: APP_URL + '/icons/icon-192.png', dir: 'rtl', lang: 'ar' }, fcmOptions: { link: APP_URL } }
    });
    ok += res.successCount;
    await Promise.all(res.responses.map((r, j) => {
      const code = r.error?.code || '';
      if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token') || code.includes('invalid-argument'))
        return db.doc('tokens/' + batch[j]).delete().catch(() => {});
    }));
  }
  total += ok;
  return ok;
}

async function once(key, fn) {
  const ref = db.doc('notif_log/' + key);
  if ((await ref.get()).exists) return;
  const count = await fn();
  if (!DRY) await ref.set({ at: FieldValue.serverTimestamp(), count: count ?? 0 });
}

for (const team of teams) {
  const members = players.filter(p => p.status === 'active' && (p.teams || []).includes(team.id));
  const isPaid = p => paid.has(`${team.id}_${p.id}_${monthKey}`);
  const canVote = members.filter(p => dom < 21 || isPaid(p)); // unpaid after the 21st get only payment reminders
  const max = team.max || 16, min = team.min || 12;
  const when = `${team.name}: ${DAYS[team.weekday]} ${fmt12(team.time)}${team.stadium ? ' – ' + team.stadium : ''}`;

  for (const date of [today, today + DAY]) {
    if (isoDow(date) !== team.weekday) continue;
    const mid = `${team.id}_${ymd(date)}`;
    const opens = date - 17 * H, closes = date + 12 * H;
    const isToday = date === today;
    const [matchS, votesS] = await Promise.all([db.doc('matches/' + mid).get(), db.collection(`matches/${mid}/votes`).get()]);
    const match = matchS.exists ? matchS.data() : {};

    if (match.cancelled) {
      await once(`cancel_${mid}`, () => send(members.map(p => p.id), '❌ إلغاء المباراة', `${when}${match.reason ? ' – السبب: ' + match.reason : ''}`));
      continue;
    }

    const votes = votesS.docs.map(d => ({ id: d.id, ...d.data() }));
    const ins = votes.filter(v => v.status === 'in' && v.inAt).sort((a, c) => a.inAt.toMillis() - c.inAt.toMillis());
    const attending = ins.slice(0, max).map(v => v.id), waiting = ins.slice(max).map(v => v.id);
    const voted = new Set(votes.map(v => v.id));
    const nonVoters = canVote.filter(p => !voted.has(p.id)).map(p => p.id);

    // 1) voting opens: 10:00 the day before
    if (!isToday && now >= opens) {
      await once(`open_${mid}`, () => send(canVote.map(p => p.id), '🗳️ التصويت مفتوح', `مباراة غداً – ${when}. سجّل حضورك أو اعتذارك قبل 3 عصراً غداً.`));
    }
    if (isToday && hour >= 9 && now < closes + 6 * H) {
      // 2) match-day reminder to attendees
      await once(`remind_${mid}`, () => send(attending, '⚽ مباراة اليوم', `${when}. الحاضرون حتى الآن: ${attending.length}.`));
    }
    if (isToday && hour >= 12 && now < closes && attending.length < min) {
      // 3) noon: fewer than the minimum → non-voters and admins
      await once(`low_${mid}`, () => send([...nonVoters, ...adminIds], '⚠️ العدد غير مكتمل', `${team.name}: الحاضرون ${attending.length} فقط من ${min}. صوّت قبل الساعة 3 عصراً.`));
    }
    if (isToday && hour >= 14 && now < closes && attending.length < max) {
      // 4) closing soon: under the maximum → non-voters
      await once(`close_${mid}`, () => send(nonVoters, '⏰ التصويت يُغلق قريباً', `${team.name}: يُغلق التصويت الساعة 3 عصراً. الحاضرون ${attending.length}/${max}.`));
    }

    // 5) waitlist changes while voting is open
    if (now >= opens && now < closes + H) {
      const stRef = db.doc('notif_state/' + mid);
      const prev = (await stRef.get()).data() || { attending: [], waiting: [] };
      const promoted = attending.filter(id => prev.waiting.includes(id));
      const newWait = waiting.filter(id => !prev.waiting.includes(id) && !prev.attending.includes(id));
      for (const id of promoted) await send([id], '✅ انتقلت إلى قائمة الحضور', `${when}. تم نقلك من الانتظار إلى الحضور.`);
      for (const id of newWait) await send([id], '⏳ قائمة الانتظار', `${team.name}: اكتمل العدد (${max}). أنت رقم ${waiting.indexOf(id) + 1} في الانتظار وستُبلَّغ إذا اعتذر أحد.`);
      if (!DRY) await stRef.set({ attending, waiting, at: FieldValue.serverTimestamp() });
    }
  }

  // 6) payment reminders on the 15th and 20th
  if ((dom === 15 || dom === 20) && hour >= 11) {
    const unpaid = members.filter(p => !isPaid(p)).map(p => p.id);
    if (unpaid.length) await once(`pay_${team.id}_${monthKey}_${dom}`, () => send(unpaid, '💰 تذكير الاشتراك', `اشتراك ${team.name} لهذا الشهر لم يُسدد بعد. يتوقف التصويت يوم 21 لغير المسددين.`));
  }
}

// 7) admin broadcasts
const bs = await db.collection('broadcasts').where('sent', '==', false).get();
for (const d of bs.docs) {
  const x = d.data();
  const target = players.filter(p => p.status === 'active' && (!x.teamIds?.length || (p.teams || []).some(t => x.teamIds.includes(t)))).map(p => p.id);
  const count = await send([...new Set([...target, ...adminIds])], x.title, x.body);
  if (!DRY) await d.ref.update({ sent: true, count, sentAt: FieldValue.serverTimestamp() });
}

console.log(`done – ${total} notifications delivered`);
process.exit(0);
