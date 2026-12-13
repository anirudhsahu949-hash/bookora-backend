// =======================================================
// One-time cleanup for the new signup (auto Pro profile).
//
//   node migrate-profiles.js          → DRY RUN, only prints what it would do
//   node migrate-profiles.js --apply  → really writes
//
// What it does:
//   1. Every member (users/{uid}) with a valid 10-digit phone gets a
//      phoneIndex/{digits} → uid entry (first account wins; clashes are listed).
//   2. Every member without playerProfiles/{uid} gets one with
//      name, city, sport only (stats start at 0).
//   3. playerProfiles: the public "phone" field is removed.
//   4. Placeholders with "importedPhone" (not claimed yet): the number moves
//      to the private placeholderIndex/{digits}; importedPhone is removed.
//   5. Profiles with no isPublic field get isPublic: true (the Stats
//      leaderboard now lists isPublic == true).
//
// Needs serviceAccountKey.json in this folder (it is already here).
// =======================================================
const admin = require("firebase-admin");
const path = require("path");

const APPLY = process.argv.includes("--apply");
admin.initializeApp({ credential: admin.credential.cert(require(path.join(__dirname, "serviceAccountKey.json"))) });
const db = admin.firestore();
const FV = admin.firestore.FieldValue;

const SPORTS = ["Cricket", "Football", "Badminton", "Pickleball", "Swimming"];
const STAT_KEYS = ["matches", "wins", "losses", "draws", "runs", "wickets", "fifties", "hundreds", "goals", "assists", "points"];
const zeroStats = () => Object.fromEntries(STAT_KEYS.map((k) => [k, 0]));

function tenDigits(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : "";
}

// Writes in groups of 400 (Firestore batch limit is 500).
let batch = db.batch(), pending = 0, written = 0;
async function write(fn) {
  if (!APPLY) return;
  fn(batch); pending++;
  if (pending >= 400) { await batch.commit(); written += pending; batch = db.batch(); pending = 0; }
}
async function flush() {
  if (APPLY && pending) { await batch.commit(); written += pending; pending = 0; }
}

(async () => {
  console.log(APPLY ? "=== APPLY: writing changes ===" : "=== DRY RUN: nothing is written ===");
  const count = { index: 0, clash: 0, created: 0, phoneRemoved: 0, placeholders: 0, madePublic: 0 };
  const clashes = [];

  const [usersSnap, profSnap, idxSnap] = await Promise.all([
    db.collection("users").get(),
    db.collection("playerProfiles").get(),
    db.collection("phoneIndex").get(),
  ]);
  const profiles = new Map(profSnap.docs.map((d) => [d.id, d.data()]));
  const taken = new Map(idxSnap.docs.map((d) => [d.id, d.data().uid]));

  // ── 1 + 2: members ──────────────────────────────────────────────────────
  for (const u of usersSnap.docs) {
    const x = u.data();
    if (x.role && x.role !== "user") continue;   // owners, admins etc. don't play
    const d = tenDigits(x.phone);
    if (d) {
      const owner = taken.get(d);
      if (!owner) {
        taken.set(d, u.id); count.index++;
        await write((b) => b.set(db.collection("phoneIndex").doc(d), { uid: u.id, updatedAt: FV.serverTimestamp() }));
      } else if (owner !== u.id) {
        count.clash++; clashes.push(`${d}: kept ${owner}, also on ${u.id} (${x.name || "no name"})`);
      }
    }
    if (!profiles.has(u.id)) {
      const name = String(x.name || "Player").trim().slice(0, 40) || "Player";
      const sport = SPORTS.includes(x.favoriteSport) ? x.favoriteSport : "";
      count.created++;
      await write((b) => b.set(db.collection("playerProfiles").doc(u.id), {
        displayName: name, displayNameLower: name.toLowerCase(),
        city: String(x.cityName || x.city || "").trim().slice(0, 40),
        sports: sport ? [sport] : [],
        ...(x.photoURL || x.photo ? { photoURL: x.photoURL || x.photo } : {}),
        stats: zeroStats(), rating: 0, isProPlayer: false, isPublic: true,
        createdAt: FV.serverTimestamp(), createdFrom: "migration",
      }));
    }
  }

  // ── 3 + 4 + 5: profiles ────────────────────────────────────────────────
  for (const [id, p] of profiles) {
    const ref = db.collection("playerProfiles").doc(id);
    const change = {};
    if (p.phone !== undefined) { change.phone = FV.delete(); count.phoneRemoved++; }
    if (p.importedPhone !== undefined) {
      const d = tenDigits(p.importedPhone);
      if (d && !p.claimedBy) {
        count.placeholders++;
        await write((b) => b.set(db.collection("placeholderIndex").doc(d),
          { ids: FV.arrayUnion(id), updatedAt: FV.serverTimestamp() }, { merge: true }));
      }
      change.importedPhone = FV.delete();
    }
    if (p.isPublic === undefined && !p.claimedBy) { change.isPublic = true; count.madePublic++; }
    if (Object.keys(change).length) await write((b) => b.update(ref, change));
  }
  await flush();

  console.log(`Members: ${usersSnap.size}, Pro profiles: ${profSnap.size}`);
  console.log(`New phoneIndex entries:       ${count.index}`);
  console.log(`Pro profiles to create:       ${count.created}`);
  console.log(`Public phone fields removed:  ${count.phoneRemoved}`);
  console.log(`Placeholders moved to index:  ${count.placeholders}`);
  console.log(`Profiles set to public:       ${count.madePublic}`);
  console.log(`Same number on 2+ accounts:   ${count.clash}`);
  clashes.forEach((c) => console.log("   " + c));
  console.log(APPLY ? `Done. ${written} writes.` : "Dry run finished. Run with --apply to write.");
  process.exit(0);
})().catch((e) => { console.error("Migration failed:", e); process.exit(1); });
