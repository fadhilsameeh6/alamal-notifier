// Scheduled notifier for Al-Aamal. Runs every 10 minutes on GitHub Actions.
// Light runs (every 10 min): admin broadcasts, code resets, waitlist moves, cancellations.
// Full run (first run of each Baghdad hour 9–13 only, plus a safety run after 20h): voting open, reminders, low-count / closing alerts, payments, stats, gifts.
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
const teamSlots = t => (Number(t.duration) === 2 ? [0, 1] : [0]);
const slotCat = (t, i) => t.slots?.[i]?.category || t.category || '';
const slotTime = (t, i) => { if (!t.time || !i) return t.time; const [h, m] = t.time.split(':').map(Number); return `${String((h + i) % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}`; };
const playerHours = (p, t) => p.hours?.[t.id] ?? [0, 1];
const fmt12 = t => { if (!t) return ''; let [h, m] = t.split(':').map(Number); const s = h >= 12 ? 'م' : 'ص'; h = h % 12 || 12; return `${h}:${String(m).padStart(2, '0')} ${s}`; };

// a day kept as two one-hour teams: the other team on the same weekday (only when there is exactly one)
const pairOf = (team, teams) => {
  if (teamSlots(team).length > 1) return null;
  const c = teams.filter(t => t.id !== team.id && t.weekday === team.weekday && !!t.hidden === !!team.hidden && teamSlots(t).length === 1);
  return c.length === 1 ? c[0] : null;
};
// the other hour of a day (second hour of the team, or the partner team) and whether this hour is the first one
const otherHour = (team, slot, teams) => {
  const two = teamSlots(team).length > 1, partner = two ? null : pairOf(team, teams);
  const oth = two ? { team, slot: 1 - slot } : partner ? { team: partner, slot: 0 } : null;
  const tA = (t, s) => slotTime(t, s) || '';
  const first = !oth || (two ? slot === 0 : tA(team, slot) < tA(partner, 0) || (tA(team, slot) === tA(partner, 0) && team.id < partner.id));
  return { oth, first };
};
const midFor = (t, date, slot) => `${t.id}_${ymd(date)}${slot ? '_' + slot : ''}`;
const inHour = (p, t, s) => (p.teams || []).includes(t.id) && playerHours(p, t).includes(s);

// merged day: one entry per player from both hours (an "in" wins over any other vote)
const mergeVotes = (a, b) => { const by = new Map(a.map(v => [v.id, v])); b.forEach(o => { const v = by.get(o.id); if (!v || (o.status === 'in' && v.status !== 'in')) by.set(o.id, o); }); return [...by.values()]; };

// attending order: the day's own players by vote time, then invited guests
const orderIns = votes => votes.filter(v => v.status === 'in' && v.inAt)
  .sort((a, c) => (a.guest ? 1 : 0) - (c.guest ? 1 : 0) || a.inAt.toMillis() - c.inAt.toMillis());

// Voting closes 14:00 Baghdad on match day (date + 11h); closing alert at 13:00.
const CLOSE_H = 11;

// full runs (also forced by FULL=1 from the manual "Run workflow" button)
const metaRef = db.doc('notif_meta/run');
const lastFull = (await metaRef.get()).data()?.lastFull?.toMillis?.() || 0;
// full runs only in the hours that have scheduled alerts (Baghdad 9–13: reminders, voting opens, noon, closing);
// the first run of each of those hours is full. Outside them every run is light (saves most of the reads).
// A safety full run also happens if none ran for 20 hours (stats, gifts, clean-up).
const hourOf = ms => Math.floor((ms + 3 * H) / H);
const bHour = new Date(now + 3 * H).getUTCHours();
const FULL_HOURS = [9, 10, 11, 12, 13];
const FULL = process.env.FULL === '1' || now - lastFull >= 20 * H
  || (FULL_HOURS.includes(bHour) && (hourOf(now) !== hourOf(lastFull) || now - lastFull >= 55 * 60e3));
console.log(FULL ? 'FULL run' : 'light run');

const teamsS = await db.collection('teams').get();
const teams = teamsS.docs.map(d => ({ id: d.id, ...d.data() }));

// heavy collections are loaded only when needed (saves Firestore reads on the free plan)
let players = null, admins = null, paid = null, tokensByUid = null;
async function loadPlayers() { if (!players) players = (await db.collection('players').get()).docs.map(d => ({ id: d.id, ...d.data() })); return players; }
async function loadAdmins() { if (!admins) admins = (await db.collection('admins').get()).docs.map(d => ({ id: d.id, ...d.data() })); return admins; }
async function loadPaid() { if (!paid) paid = new Set((await db.collection('payments').where('month', '==', monthKey).get()).docs.map(d => d.id)); return paid; }
async function loadTokens() {
  if (!tokensByUid) { tokensByUid = {}; (await db.collection('tokens').get()).docs.forEach(d => (tokensByUid[d.data().uid] ||= []).push(d.id)); }
  return tokensByUid;
}
// owner + assistants who manage this day
const adminsFor = teamId => admins.filter(a => a.role === 'owner' || (a.teams || []).includes(teamId)).map(a => a.id);

let total = 0;
async function saveInbox(uids, title, body) {
  // log first (with recipients, for read receipts), then an in-app copy for every recipient
  const log = await db.collection('sent_log').add({ title, body, users: uids.length, recipients: uids, readBy: [], at: FieldValue.serverTimestamp() });
  for (let i = 0; i < uids.length; i += 450) {
    const batch = db.batch();
    uids.slice(i, i + 450).forEach(u => batch.set(db.collection(`inbox/${u}/items`).doc(), { title, body, at: FieldValue.serverTimestamp(), read: false, logId: log.id }));
    await batch.commit();
  }
  return log.id;
}

async function send(uids, title, body) {
  uids = [...new Set(uids)];
  if (uids.length) await loadTokens();
  const tokens = [...new Set(uids.flatMap(u => tokensByUid[u] || []))];
  console.log(`→ ${title} | ${uids.length} users, ${tokens.length} devices`);
  if (DRY || !uids.length) return 0;
  const logId = await saveInbox(uids, title, body);
  if (!tokens.length) return 0;
  let ok = 0;
  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500);
    const res = await fcm.sendEachForMulticast({
      tokens: batch,
      notification: { title, body },
      // tapping it opens the app's inbox at this notification (counts as read)
      data: { logId },
      webpush: { notification: { icon: APP_URL + '/icons/v4-logo-192.png', dir: 'rtl', lang: 'ar', tag: 'n_' + logId }, fcmOptions: { link: `${APP_URL}/?n=${logId}` } }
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

if (FULL) { await loadPlayers(); await loadAdmins(); await loadPaid(); }
for (const team of teams) {
  const maxT = team.max || 16, min = team.min || 12;
  const when = `${team.name}: ${DAYS[team.weekday]} ${fmt12(team.time)}${team.stadium ? ' – ' + team.stadium : ''}`;
  let members = [], canVote = [];
  const isPaid = p => paid.has(`${team.id}_${p.id}_${monthKey}`);
  const loadMembers = async () => {
    await loadPlayers(); await loadPaid();
    members = players.filter(p => p.status === 'active' && (p.teams || []).includes(team.id));
    canVote = members.filter(p => dom < 21 || isPaid(p)); // unpaid after the 21st get only payment reminders
  };
  if (FULL) await loadMembers();

  for (const date of [today, today + DAY]) {
    if (isoDow(date) !== team.weekday) continue;
    const opens = date - 17 * H, closes0 = date + CLOSE_H * H;
    const isToday = date === today;
    // light runs only look at matches that are in (or just after) their voting window (an extension ends before kick-off)
    if (!FULL && !(now >= opens && now < closes0 + 8 * H)) continue;

    // 1) voting opens: 10:00 the day before (one message per team/day)
    if (!isToday && now >= opens) {
      if (FULL) await once(`open_${team.id}_${ymd(date)}`, () => send(canVote.map(p => p.id), '🗳️ التصويت مفتوح', `مباراة غداً – ${when}. سجّل حضورك أو اعتذارك قبل 2 ظهراً غداً.`));
    }

    for (const slot of teamSlots(team)) {
      const two = teamSlots(team).length > 1;
      const mid = `${team.id}_${ymd(date)}${slot ? '_' + slot : ''}`;
      let name = two ? `${team.name} (${slot ? 'الساعة الثانية' : 'الساعة الأولى'} – ${slotCat(team, slot)})` : team.name;
      const [matchS, votesS] = await Promise.all([db.doc('matches/' + mid).get(), db.collection(`matches/${mid}/votes`).get()]);
      const match = matchS.exists ? matchS.data() : {};
      // the admin may extend (or reopen) voting for this match only
      const closes = Math.max(closes0, match.closeAt?.toMillis?.() || 0);
      // time changed by the admin for this date only: 'swap' (hours trade places) or 'merge' (both start at hour 1)
      const { oth, first } = otherHour(team, slot, teams);
      const othMid = oth ? midFor(oth.team, date, oth.slot) : null;
      const mode = oth ? match.timeMode || (match.swapped ? 'swap' : '') : '';
      const firstH = first ? { team, slot } : oth;
      const effTime = mode === 'swap' ? slotTime(oth.team, oth.slot) : mode === 'merge' ? slotTime(firstH.team, firstH.slot) : slotTime(team, slot);
      if (mode === 'merge') name = `${team.name} (مختلط)`;
      const whenS = `${name}: ${DAYS[team.weekday]} ${fmt12(effTime)}${mode === 'merge' ? ' – ساعتان، الفئتان معاً' : ''}${team.stadium ? ' – ' + team.stadium : ''}`;
      if ((match.cancelled || match.openToAll) && !members.length) await loadMembers();
      const merged = mode === 'merge';
      if (merged && !members.length) await loadMembers();
      // merged day: the players of both hours (also of the partner team)
      const inMine = p => inHour(p, team, slot) || (merged && oth && inHour(p, oth.team, oth.slot));
      const paidFor = p => (p.teams || []).includes(team.id) ? isPaid(p) : paid.has(`${oth.team.id}_${p.id}_${monthKey}`);
      const slotMembers = (merged ? players.filter(p => p.status === 'active') : members).filter(inMine);
      const slotCanVote = slotMembers.filter(p => dom < 21 || paidFor(p));

      if (match.cancelled) {
        await once(`cancel_${mid}`, () => send(slotMembers.map(p => p.id), '❌ إلغاء المباراة', `${whenS}${match.reason ? ' – السبب: ' + match.reason : ''}`));
        continue;
      }

      // match opened to every category → tell all other active players (once)
      if (match.openToAll && !team.hidden && now >= opens && now < closes) {
        const inSlot = new Set(slotMembers.map(p => p.id));
        const others = players.filter(p => p.status === 'active' && !inSlot.has(p.id)).map(p => p.id);
        await once(`openall_${mid}`, () => send(others, '📣 مباراة مفتوحة لكل الفئات', `${whenS}. التصويت مفتوح لجميع اللاعبين لهذه المباراة فقط – سجّل حضورك قبل 2 ظهراً.`));
      }

      // merged day: one vote for both hours, handled once on the first hour (the second hour only sends cancellations)
      if (merged && !first) continue;
      let votes = votesS.docs.map(d => ({ id: d.id, ...d.data() }));
      if (merged) votes = mergeVotes(votes, (await db.collection(`matches/${othMid}/votes`).get()).docs.map(d => ({ id: d.id, ...d.data() })));
      // originals first, then invited guests; referees, "moved" and water-only votes are not players
      const ins = orderIns(votes);
      const max = merged ? team.mergeMax || 22 : maxT; // merged day: one bigger list
      const attending = ins.slice(0, max).map(v => v.id), waiting = ins.slice(max).map(v => v.id);
      const voted = new Set(votes.map(v => v.id));
      const nonVoters = slotCanVote.filter(p => !voted.has(p.id)).map(p => p.id);

      if (FULL && isToday && hour >= 9 && now < closes + 6 * H) {
        // 2) match-day reminder to attendees
        await once(`remind_${mid}`, () => send(attending, '⚽ مباراة اليوم', `${whenS}. الحاضرون حتى الآن: ${attending.length}.`));
      }
      if (FULL && isToday && hour >= 12 && now < closes && attending.length < min) {
        // 3) noon: fewer than the minimum → non-voters and admins
        await once(`low_${mid}`, () => send([...nonVoters, ...adminsFor(team.id)], '⚠️ العدد غير مكتمل', `${name}: الحاضرون ${attending.length} فقط من ${min}. صوّت قبل الساعة 2 ظهراً.`));
      }
      if (isToday && hour >= 13 && now < closes0 && attending.length < max) {
        // 4) closing soon (13:00): under the maximum → non-voters
        if (!members.length) await loadMembers();
        const nv = (merged ? slotCanVote : canVote.filter(p => playerHours(p, team).includes(slot))).filter(p => !voted.has(p.id)).map(p => p.id);
        await once(`close_${mid}`, () => send(nv, '⏰ التصويت يُغلق قريباً', `${name}: يُغلق التصويت الساعة 2 ظهراً. الحاضرون ${attending.length}/${max}.`));
      }

      // 5) waitlist changes while voting is open
      if (now >= opens && now < Math.max(closes0 + H, closes)) {
        const stRef = db.doc('notif_state/' + mid);
        const prev = (await stRef.get()).data() || { attending: [], waiting: [] };
        const promoted = attending.filter(id => prev.waiting.includes(id));
        const newWait = waiting.filter(id => !prev.waiting.includes(id) && !prev.attending.includes(id));
        for (const id of promoted) await send([id], '✅ انتقلت إلى قائمة الحضور', `${whenS}. تم نقلك من الانتظار إلى الحضور.`);
        for (const id of newWait) await send([id], '⏳ قائمة الانتظار', `${name}: اكتمل العدد (${max}). أنت رقم ${waiting.indexOf(id) + 1} في الانتظار وستُبلَّغ إذا اعتذر أحد.`);
        const changed = attending.join() !== prev.attending.join() || waiting.join() !== prev.waiting.join();
        if (!DRY && changed) await stRef.set({ attending, waiting, at: FieldValue.serverTimestamp() });
      }
    }
  }

  // 6) payment reminders on the 15th and 20th
  if (FULL && (dom === 15 || dom === 20) && hour >= 11) {
    const unpaid = members.filter(p => !isPaid(p)).map(p => p.id);
    if (unpaid.length) await once(`pay_${team.id}_${monthKey}_${dom}`, () => send(unpaid, '💰 تذكير الاشتراك', `اشتراك ${team.name} لهذا الشهر لم يُسدد بعد. يتوقف التصويت يوم 21 لغير المسددين.`));
  }
}

// 7) admin broadcasts
const bs = await db.collection('broadcasts').where('sent', '==', false).get();
if (!bs.empty) { await loadPlayers(); await loadAdmins(); }
for (const d of bs.docs) {
  const x = d.data();
  let target, toAdmins = true;
  if (x.uids?.length) {
    // chosen players (extension: non-voters / a player picked by search; the other hour's invitees)
    target = x.uids; toAdmins = false;
  } else if (x.toTeams?.length) {
    // invitation to players of other days
    target = players.filter(p => p.status === 'active' && (p.teams || []).some(t => x.toTeams.includes(t))).map(p => p.id); toAdmins = false;
  } else if (x.voters?.length) {
    // time change for one day: only players who voted (attending, waiting or excused) in those matches
    const vs = await Promise.all(x.voters.map(mid => db.collection(`matches/${mid}/votes`).get()));
    target = vs.flatMap(s => s.docs.map(v => v.id));
  } else {
    target = players.filter(p => ['active', 'inactive', 'injured', 'work'].includes(p.status) && (!x.teamIds?.length || (p.teams || []).some(t => x.teamIds.includes(t)))).map(p => p.id);
  }
  const extraAdmins = !toAdmins ? [] : x.teamIds?.length ? [...new Set(x.teamIds.flatMap(adminsFor))] : admins.map(a => a.id);
  const count = await send([...new Set([...target, ...extraAdmins])], x.title, x.body);
  if (!DRY) await d.ref.update({ sent: true, count, sentAt: FieldValue.serverTimestamp() });
}

// 8) login-code resets requested by the admin
// ---- attendance stats for finished matches (read by the attendance report) ----
// mid = <teamId>_<YYYYMMDD>[_1]; a match is finished at midnight Baghdad after its day
function statsFromVotes(voteDocs, max) {
  const ins = voteDocs.filter(v => v.status === 'in').length, outs = voteDocs.filter(v => v.status === 'out').length;
  const attending = Math.min(ins, max);
  return { attending, waiting: ins - attending, excused: outs,
    referees: voteDocs.filter(v => v.status === 'ref').length, water: voteDocs.filter(v => v.water).length,
    guests: voteDocs.filter(v => v.status === 'in' && v.guest).length };
}
async function writeStats(mid, votes, matchData) {
  const m = mid.match(/^(.+)_(\d{8})(?:_(\d))?$/); if (!m) return;
  const team = teams.find(t => t.id === m[1]); if (!team) return;
  const st = matchData?.cancelled ? { attending: 0, waiting: 0, excused: 0, cancelled: true } : statsFromVotes(votes, matchData?.timeMode === 'merge' ? team.mergeMax || 22 : team.max || 16);
  if (!DRY) await db.doc('match_stats/' + mid).set({ teamId: m[1], date: m[2], month: m[2].slice(0, 6), slot: Number(m[3] || 0), ...st });
}
if (FULL) {
  // one-time backfill of every past match
  const bfRef = db.doc('notif_meta/statsBackfill');
  if (!(await bfRef.get()).exists && typeof db.collectionGroup === 'function') {
    const all = await db.collectionGroup('votes').get();
    const byMid = {};
    all.docs.forEach(v => { const parent = v.ref.parent.parent; if (parent && parent.parent.id === 'matches') (byMid[parent.id] ||= []).push(v.data()); });
    let n = 0;
    for (const [mid, vs] of Object.entries(byMid)) {
      const dk = (mid.match(/_(\d{8})(?:_\d)?$/) || [])[1]; if (!dk) continue;
      const d = Date.UTC(+dk.slice(0, 4), +dk.slice(4, 6) - 1, +dk.slice(6, 8));
      if (now < d + DAY - 3 * H) continue; // not finished yet
      await writeStats(mid, vs, (await db.doc('matches/' + mid).get()).data()); n++;
    }
    if (!DRY) await bfRef.set({ at: FieldValue.serverTimestamp(), matches: n });
    console.log(`stats backfill: ${n} matches`);
  }
  // the last 3 days, matches not counted yet
  for (const team of teams) for (let back = 1; back <= 3; back++) {
    const date = today - back * DAY;
    if (isoDow(date) !== team.weekday) continue;
    for (const slot of teamSlots(team)) {
      const mid = team.id + '_' + ymd(date) + (slot ? '_' + slot : '');
      if ((await db.doc('match_stats/' + mid).get()).exists) continue;
      const [vs, md] = await Promise.all([db.collection(`matches/${mid}/votes`).get(), db.doc('matches/' + mid).get()]);
      const mdata = md.data();
      const { oth, first } = otherHour(team, slot, teams);
      if (mdata?.timeMode === 'merge' && oth) {
        // merged day: all votes counted once on the first hour; the second hour is marked as merged
        if (!first) { if (!DRY) await db.doc('match_stats/' + mid).set({ teamId: team.id, date: ymd(date), month: ymd(date).slice(0, 6), slot, attending: 0, waiting: 0, excused: 0, merged: true }); continue; }
        const v1 = await db.collection(`matches/${midFor(oth.team, date, oth.slot)}/votes`).get();
        await writeStats(mid, mergeVotes(vs.docs.map(v => ({ id: v.id, ...v.data() })), v1.docs.map(v => ({ id: v.id, ...v.data() }))), mdata);
        continue;
      }
      await writeStats(mid, vs.docs.map(v => v.data()), mdata);
    }
  }
}

// ---- new assistant admin: tell him what he manages ----
const PERMS = { notify: 'إرسال الإشعارات', matches: 'إدارة المباريات', follow: 'متابعة البطاقات', payments: 'تسجيل الاشتراكات',
  status: 'تغيير حالة اللاعبين', assign: 'توزيع اللاعبين على الأيام', add: 'إضافة واستيراد لاعبين', codes: 'إرسال الأكواد',
  reports: 'مشاهدة التقارير', pages: 'تعديل الصفحات' };
const newAdmins = await db.collection('admins').where('welcomed', '==', false).get();
for (const d of newAdmins.docs) {
  const a = d.data();
  const days = (a.teams || []).map(id => teams.find(t => t.id === id)?.name).filter(Boolean).join('، ') || '—';
  const perms = Object.keys(PERMS).filter(k => a.perms?.[k]).map(k => PERMS[k]).join('، ') || '—';
  await send([d.id], '🛡️ تم تعيينك مشرفاً', `الأيام: ${days}. الصلاحيات: ${perms}. أغلق التطبيق وافتحه لتظهر لك أدوات الإشراف.`);
  if (!DRY) await d.ref.update({ welcomed: true });
}

// ---- captain's gift: tell the player (one message per player, all days/months together) ----
const giftsS = await db.collection('payments').where('type', '==', 'gift').where('notified', '==', false).get();
if (!giftsS.empty) {
  const byUid = {};
  giftsS.docs.forEach(d => (byUid[d.data().uid] ||= []).push(d));
  for (const [uid, docs] of Object.entries(byUid)) {
    const what = docs.map(d => { const x = d.data(); return `${teams.find(t => t.id === x.teamId)?.name || ''} (${+x.month.slice(4)}/${x.month.slice(0, 4)})`; }).join('، ');
    await send([uid], '🎁 هدية من الكابتن', `اشتراكك مجاني هدية من الكابتن: ${what}.`);
    if (!DRY) await Promise.all(docs.map(d => d.ref.update({ notified: true })));
  }
}

// ---- polls: reminder 3 hours before closing → eligible members who have not voted ----
const pollsS = await db.collection('polls').where('closesAt', '>', new Date(now)).where('closesAt', '<=', new Date(now + 3 * H)).get();
for (const d of pollsS.docs) {
  const p = d.data();
  if (p.closed || p.remind === false) continue;
  // an extended poll gets a new reminder (the key carries the closing time; the first closing time keeps the old key)
  await once(p.extended ? `pollrem_${d.id}_${p.closesAt.toMillis()}` : `pollrem_${d.id}`, async () => {
    await loadPlayers();
    const voted = new Set((await db.collection(`polls/${d.id}/votes`).get()).docs.map(v => v.id));
    const target = players.filter(pl => ['active', 'inactive', 'injured', 'work'].includes(pl.status)
      && (!(p.teamIds || []).length || (pl.teams || []).some(t => p.teamIds.includes(t))) && !voted.has(pl.id)).map(pl => pl.id);
    const c = new Date(p.closesAt.toMillis() + 3 * H);
    const at = fmt12(`${c.getUTCHours()}:${String(c.getUTCMinutes()).padStart(2, '0')}`);
    return send(target, '📊 الاستبيان يُغلق قريباً', `${p.question} – صوّت قبل الساعة ${at} من الصفحة الرئيسية.`);
  });
}

const resets = await db.collection('code_resets').where('done', '==', false).get();
if (!resets.empty) await loadAdmins();
for (const d of resets.docs) {
  const { uid, name, by } = d.data();
  const code = String(Math.floor(100000 + Math.random() * 900000));
  try {
    if (!DRY) {
      await admin.auth().updateUser(uid, { password: code });
      await db.doc('players_private/' + uid).set({ code }, { merge: true });
      await d.ref.update({ done: true, doneAt: FieldValue.serverTimestamp() });
    }
    console.log('code reset done'); // no names in logs (the repository may be public)
    const ownerIds = admins.filter(a => a.role === 'owner').map(a => a.id);
    await send([...new Set([...ownerIds, ...(by ? [by] : [])])], '🔑 كود جديد جاهز', `تم إنشاء كود جديد لـ ${name || 'اللاعب'}. أرسله له من زر 🔑 في صفحة اللاعبين.`);
  } catch (e) { console.error('reset failed', uid, e.message); }
}

// ---- permanent referees: this month's subscription is a gift (amount 0) on every day they play ----
if (FULL) {
  await loadPlayers(); await loadPaid();
  let n = 0;
  for (const p of players.filter(p => p.permRef && p.status === 'active')) {
    for (const t of p.teams || []) {
      const id = `${t}_${p.id}_${monthKey}`;
      if (paid.has(id)) continue;
      if (!DRY) await db.doc('payments/' + id).set({ teamId: t, uid: p.id, month: monthKey, type: 'gift', amount: 0, auto: 'permRef', notified: true, at: FieldValue.serverTimestamp(), by: 'auto' });
      paid.add(id); n++;
    }
  }
  if (n) console.log(`permanent referee gifts: ${n}`);
  // invitations of finished matches no longer need to be listed for players
  const go = await db.collection('matches').where('guestOpen', '==', true).get();
  for (const d of go.docs) {
    const dk = d.data().date; if (!dk) continue;
    const dd = Date.UTC(+dk.slice(0, 4), +dk.slice(4, 6) - 1, +dk.slice(6, 8));
    if (now >= dd + DAY - 3 * H && !DRY) await d.ref.update({ guestOpen: false });
  }
}

if (FULL && !DRY) await metaRef.set({ lastFull: FieldValue.serverTimestamp() });
console.log(`done – ${total} notifications delivered`);
process.exit(0);
