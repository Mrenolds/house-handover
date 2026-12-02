import {
  GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  doc, collection, setDoc, updateDoc, getDocs, onSnapshot, query, where,
  serverTimestamp, Timestamp, writeBatch,
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import { ref, getDownloadURL, uploadBytes } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-storage.js";
import { compress } from "./photos.js";
import { buildPdf } from "./pdf.js";
import {
  auth, db, storage, AREAS, h, toast, normCode, sha256, subId, latestByArea, fmt,
  fingerprint, statusBadge, RESULT_LABEL, itemsFor, outstandingItems, APP_VERSION, photoLink, photoUrl,
} from "./common.js";
import { GROUPS, AREA_BY_ID, CHECKLIST_VERSION, TARGETS, areasForTarget } from "./checklist.js";
import { OWNER_EMAIL, CODE_VALID_DAYS } from "./config.js";

const root = document.getElementById("app");
clearTimeout(window.__startTimer);  // the app started: no "didn't start" message
const S = { subs: [], latest: {}, reviews: {}, codes: [], extras: [], outstanding: {}, resultIds: {}, tab: "progress", unsub: [] };

const WORDS = ("acorn amber anchor apple arrow aspen autumn badger bamboo banana basket beacon bear berry birch "
  + "biscuit blossom bramble breeze brick bridge brook bucket butter cabin cactus candle canoe canyon carrot castle "
  + "cedar cherry chestnut cinnamon citrus clover cobalt comet copper coral cotton crane crystal daisy delta desert "
  + "dolphin dragon drum eagle echo ember emerald falcon feather fern fiddle forest fossil fox garden garnet ginger "
  + "glacier granite grape gravel harbor hazel heron hickory honey horizon iris island ivory jade jasmine jungle "
  + "kettle kiwi koala ladder lagoon lantern lemon lily lime linen lotus magnet mango maple marble meadow melon "
  + "mint mirror monsoon moss mountain nectar nutmeg oak oasis ocean olive onyx orange orchid otter owl paddle "
  + "palm panda papaya parrot pearl pebble pepper pine planet plum pond poppy prairie quartz quill rabbit radish "
  + "rain raven reef ribbon river robin rocket rose ruby saddle saffron salmon sand sapphire savanna shadow shell "
  + "silver sparrow spruce star stone summit sunset swan tango thistle thunder tiger timber topaz tulip turtle "
  + "valley velvet violet walnut willow window winter wren yarrow zebra zinc").split(" ");

function newCode() {
  const r = crypto.getRandomValues(new Uint32Array(5));
  const w = [0, 1, 2, 3].map((i) => WORDS[r[i] % WORDS.length]);
  return `${w.join("-")}-${String(r[4] % 100).padStart(2, "0")}`;
}

function clearListeners() { S.unsub.forEach((u) => u()); S.unsub = []; }
function render(...nodes) { root.replaceChildren(...nodes.filter(Boolean)); }

// ---------- Sign in ----------
onAuthStateChanged(auth, (user) => {
  clearListeners();
  if (!user || user.isAnonymous) return signInScreen();
  if (user.email?.toLowerCase() !== OWNER_EMAIL.toLowerCase()) {
    signOut(auth);
    return signInScreen(`${user.email} is not the owner account for this app.`);
  }
  startOwner();
});

function signInScreen(msg) {
  render(h("header", {}, h("h1", {}, "Handover — owner")),
    msg ? h("p", { class: "warn" }, msg) : null,
    h("div", { class: "card" },
      h("p", {}, "Sign in with the owner Google account."),
      h("button", { class: "primary", onclick: () => signInWithPopup(auth, new GoogleAuthProvider()).catch((e) => toast(e.message)) }, "Sign in with Google")));
}

function startOwner() {
  S.unsub.push(onSnapshot(collection(db, "submissions"), (qs) => {
    S.subs = qs.docs.map((d) => ({ id: d.id, ...d.data() }));
    S.latest = latestByArea(S.subs);
    refreshOutstanding();
    if (S.tab === "progress") draw();
    else if (S.tab === "detail" && S.detailArgs) {
      // Only reload the open room if something in that room changed.
      const sig = JSON.stringify(S.subs.filter((x) => x.areaId === S.detailArgs[0]).map((x) => [x.id, x.status, x.submittedAt?.seconds]));
      if (sig !== S.detailSig) detail(S.detailArgs[0]);
    }
  }, (e) => toast("Can't read data: " + e.code)));
  S.unsub.push(onSnapshot(collection(db, "reviews"), (qs) => {
    const m = {};
    qs.docs.map((d) => d.data()).sort((a, b) => (a.at?.seconds || 0) - (b.at?.seconds || 0)).forEach((r) => { m[r.submissionId] = r; });
    S.reviews = m;
    if (S.tab === "progress") draw();
    else if (S.tab === "detail" && S.detailArgs && S.reviews[S.latest[S.detailArgs[0]]?.id] !== S.detailReview) detail(...S.detailArgs);
  }));
  S.unsub.push(onSnapshot(collection(db, "extraItems"), (qs) => {
    S.extras = qs.docs.map((d) => ({ id: d.id, ...d.data() }));
    refreshOutstanding();
    if (S.tab === "checklist" || S.tab === "progress") draw();
  }));
  S.unsub.push(onSnapshot(collection(db, "codes"), (qs) => {
    S.codes = qs.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (b.issuedAt?.seconds || 0) - (a.issuedAt?.seconds || 0));
    if (S.tab === "access") draw();
  }));
  draw();
}

// Added checks still to be answered on submitted areas: { areaId: [extra, ...] }.
let outTimer;
function refreshOutstanding() {
  clearTimeout(outTimer);
  outTimer = setTimeout(async () => {
    const out = {};
    const later = [];
    await Promise.all(AREAS.map(async (a) => {
      const sub = S.latest[a.id];
      if (!sub || sub.status !== "submitted") return;
      // A submitted revision's answers never change, so cache them.
      S.resultIds[sub.id] ||= new Set((await getDocs(collection(db, "submissions", sub.id, "results"))).docs.map((d) => d.id));
      const suppDocs = (await getDocs(collection(db, "submissions", sub.id, "supplements"))).docs;
      suppDocs.forEach((d) => later.push({ areaId: a.id, ...d.data() }));
      const list = outstandingItems(a.id, S.extras, sub, S.resultIds[sub.id], new Set(suppDocs.map((d) => d.id)));
      if (list.length) out[a.id] = list;
    }));
    S.outstanding = out;
    S.later = later;      // checks certified after an area's first submission
    S.outReady = true;
    if (S.tab === "progress") draw();
  }, 400);
}

function nav() {
  const tab = (id, label) => h("button", { class: `tab${S.tab === id ? " on" : ""}`, onclick: () => { S.tab = id; draw(); } }, label);
  return h("header", { class: "noprint" },
    h("h1", {}, "Handover — owner ", h("span", { class: "muted small" }, `v${APP_VERSION}`)),
    h("div", { class: "row" }, tab("progress", "Progress"), tab("defects", "Defects"), tab("checklist", "Checklist"), tab("access", "Code word"), tab("export", "Export"),
      h("button", { class: "link", onclick: () => signOut(auth) }, "Sign out")));
}

function draw() {
  if (S.tab === "progress") progress();
  else if (S.tab === "defects") defects();
  else if (S.tab === "access") access();
  else if (S.tab === "checklist") checklistTab();
  else if (S.tab === "export") exportTab();
}

// ---------- Progress: one combined picture of everyone's work ----------
function progress() {
  const st = (a) => {
    const s = S.latest[a.id];
    if (!s) return "none";
    if (s.status !== "submitted") return "draft";
    if (!S.outReady) return "submitted";
    return S.outstanding[a.id]?.length ? "partial" : "complete";
  };
  const n = (k) => AREAS.filter((a) => st(a) === k).length;
  const accepted = AREAS.filter((a) => S.latest[a.id] && S.reviews[S.latest[a.id].id]?.decision === "accepted").length;
  const newChecks = Object.values(S.outstanding).reduce((t, l) => t + l.length, 0);
  // Who certified what (all revisions, plus who is mid-way through a draft).
  const team = {};
  for (const sub of S.subs) {
    if (sub.status !== "submitted") continue;
    const t = (team[sub.certName] ||= { areas: [], roles: new Set(), last: null });
    t.areas.push(AREA_BY_ID[sub.areaId]?.name + (sub.revision > 1 ? ` (rev ${sub.revision})` : ""));
    t.roles.add(sub.certRole);
    if (!t.last || sub.submittedAt?.seconds > t.last.seconds) t.last = sub.submittedAt;
  }
  // Batches submitted later on the same area (part-done rooms finished off, added checks).
  for (const x of S.later || []) {
    const t = (team[x.certName] ||= { areas: [], roles: new Set(), last: null });
    const name = AREA_BY_ID[x.areaId]?.name + " (later checks)";
    if (!t.areas.includes(name)) t.areas.push(name);
    t.roles.add(x.certRole);
    if (!t.last || x.at?.seconds > t.last.seconds) t.last = x.at;
  }
  const stat = (label, val) => h("div", { class: "stat" }, h("b", {}, val), h("span", {}, label));
  render(nav(),
    h("div", { class: "stats" },
      stat("fully done", `${n("complete")} / ${AREAS.length}`), stat("part done", n("partial") + n("submitted")),
      stat("in progress, not submitted", n("draft")), stat("not started", n("none")),
      stat("checks still to do in submitted rooms", newChecks), stat("accepted by you", accepted)),
    Object.keys(team).length ? h("details", { class: "card" }, h("summary", {}, `Who did what (${Object.keys(team).length} people)`),
      h("table", {}, h("thead", {}, h("tr", {}, ...["Certified by", "Role", "Areas", "Last submitted"].map((x) => h("th", {}, x)))),
        h("tbody", {}, ...Object.entries(team).sort((x, y) => y[1].areas.length - x[1].areas.length).map(([name, t]) =>
          h("tr", {}, h("td", {}, name), h("td", {}, [...t.roles].join(", ")), h("td", {}, `${t.areas.length}: ${t.areas.join(", ")}`), h("td", {}, fmt(t.last))))))) : null,
    ...GROUPS.map((g) => h("section", {}, h("h2", {}, g.name),
      ...AREAS.filter((a) => a.group === g.id).map((a) => {
        const s = S.latest[a.id];
        const rv = s && S.reviews[s.id];
        const nc = S.outstanding[a.id]?.length || 0;
        return h("button", { class: "area", onclick: () => detail(a.id) },
          h("span", {}, a.name, s?.revision > 1 ? h("span", { class: "muted small" }, ` rev ${s.revision}`) : "",
            s?.status === "submitted" ? h("div", { class: "muted small" }, `by ${s.certName} (${s.certRole}), ${fmt(s.submittedAt)}`) : ""),
          h("span", {}, statusBadge(st(a)),
            rv?.decision === "accepted" ? h("span", { class: "badge b-accepted" }, "Accepted") : null,
            nc ? h("span", { class: "badge b-new" }, `${nc} to do`) : null));
      }))));
}

// Read one part of a room. If Firebase refuses or fails, carry on with the rest and
// remember what was missing so the page can say so (instead of "Loading…" forever).
const PART_NAMES = { results: "answers", photos: "photos", addenda: "notes", supplements: "later checks", history: "change history" };
async function readPart(sid, part, problems) {
  try {
    return await Promise.race([
      getDocs(collection(db, "submissions", sid, part)),
      new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error("timeout"), { code: "timeout" })), 20000)),
    ]);
  } catch (e) {
    problems.push(`${PART_NAMES[part]} (${e.code || e.message})`);
    return { docs: [] };
  }
}

async function loadSub(sid) {
  const problems = [];
  const [res, ph, ad, sp, hi] = await Promise.all(
    ["results", "photos", "addenda", "supplements", "history"].map((part) => readPart(sid, part, problems)));
  const photos = ph.docs.map((d) => ({ id: d.id, ...d.data() }));
  return {
    problems,
    results: Object.fromEntries(res.docs.map((d) => [d.id, d.data()])),
    supp: Object.fromEntries(sp.docs.map((d) => [d.id, d.data()])),
    photos: photos.filter((p) => !p.removed),
    removedPhotos: photos.filter((p) => p.removed),
    history: hi.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.at?.seconds || 9e9) - (b.at?.seconds || 9e9)),
    addenda: ad.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.createdAt?.seconds || 0) - (b.createdAt?.seconds || 0)),
  };
}

const thumbs = (list) => list.length ? h("div", { class: "thumbs" },
  ...list.map((p) => photoLink(p.path, { title: `${p.byName} · ${p.source} · taken ${fmt(p.takenAt)}` }))) : null;

async function detail(areaId, rev) {
  try { await detailInner(areaId, rev); } catch (e) {
    console.error(e);
    render(nav(), h("button", { class: "link noprint", onclick: () => { S.tab = "progress"; draw(); } }, "‹ Back"),
      h("div", { class: "card error" }, h("b", {}, "This room couldn't be shown."),
        h("p", {}, `${e.code || e.message}. Reload the page; if it keeps happening, send Claude a screenshot.`)));
  }
}

async function detailInner(areaId, rev) {
  S.tab = "detail";
  S.detailArgs = [areaId, rev];
  S.detailSig = JSON.stringify(S.subs.filter((x) => x.areaId === areaId).map((x) => [x.id, x.status, x.submittedAt?.seconds]));
  S.detailReview = S.reviews[S.latest[areaId]?.id];
  const a = AREA_BY_ID[areaId];
  const revs = S.subs.filter((s) => s.areaId === areaId).sort((x, y) => y.revision - x.revision);
  const sub = rev ? revs.find((s) => s.revision === rev) : revs[0];
  const back = h("button", { class: "link noprint", onclick: () => { S.tab = "progress"; draw(); } }, "‹ Back");
  if (!sub) return render(nav(), back, h("h2", {}, a.name), h("p", {}, "Not started."));
  render(nav(), back, h("h2", {}, a.name), h("p", { class: "muted" }, "Loading…"));
  const data = await loadSub(sub.id);
  // Check the fingerprint against the answers as certified: undo any later edits using
  // the change history (the earliest "before" of each edited answer).
  const original = Object.fromEntries(Object.entries(data.results).map(([k, v]) => [k, { ...v }]));
  for (const hst of data.history) {
    if (hst.coll === "results" && original[hst.itemId] && !original[hst.itemId]._restored) {
      Object.assign(original[hst.itemId], hst.before, { _restored: true });
    }
  }
  const fpOk = sub.status === "submitted" ? (await fingerprint(areaId, sub.revision, original)) === sub.fingerprint : null;
  const itemText = (id) => itemsFor(areaId, S.extras, { includeRetired: true }).find((i) => i.id === id)?.text || id;
  const review = S.reviews[sub.id];
  const isLatest = sub.revision === revs[0].revision;

  // Built-in items + checks you added (answered in this revision, answered later as an
  // added check, or still to do). Removed checks show only if someone answered them.
  const rows = itemsFor(areaId, S.extras, { includeRetired: true })
    .filter((i) => !i.extra || i.active || data.results[i.id] || data.supp[i.id])
    .map((i) => {
      const r = data.results[i.id];
      const sp = data.supp[i.id];
      const x = r || sp;
      const todo = !x && sub.status === "submitted";
      return h("tr", { class: x?.result === "defect" ? "defect" : todo ? "todo" : "" },
        h("td", {}, (i.extra || sp || todo) ? h("span", { class: "badge b-new" }, sp ? "Added check" : i.extra ? "Added by you" : "New check") : null, " ", i.text),
        h("td", {}, x ? RESULT_LABEL[x.result] : todo ? "To do" : "—"),
        h("td", {}, x?.note || "", thumbs(data.photos.filter((p) => p.itemId === i.id && !p.addendumId))),
        h("td", { class: "small muted" }, r ? `${r.byName}, ${fmt(r.updatedAt)}` : sp ? `${sp.byName}, ${fmt(sp.at)} — certified by ${sp.certName} (${sp.certRole})` : "",
          x?.edits ? h("div", { class: "warn-text" }, `Edited by ${x.editedByName}, ${fmt(x.editedAt)}${x.edits > 1 ? ` (${x.edits} changes)` : ""}`) : null));
    });

  const actions = h("div", { class: "row noprint" },
    revs.length > 1 ? h("select", { onchange: (e) => detail(areaId, Number(e.target.value)) },
      ...revs.map((s) => h("option", { value: s.revision, selected: s.revision === sub.revision }, `Revision ${s.revision} (${s.status})`))) : null,
    sub.status === "submitted" && isLatest && review?.decision !== "accepted"
      ? h("button", { class: "primary", onclick: () => decide(sub, "accepted") }, "Accept") : null,
    sub.status === "submitted" && isLatest
      ? h("button", { onclick: () => reopen(sub, true), title: "Back to the builders with their answers kept" }, "Undo submission") : null,
    sub.status === "submitted" && isLatest
      ? h("button", { onclick: () => reopen(sub, false), title: "Back to the builders with nothing filled in" }, "Reopen blank") : null,
    h("button", { onclick: () => window.print() }, "Print / PDF"));

  render(nav(), back,
    h("h2", {}, a.name, ` — revision ${sub.revision}`),
    data.problems.length ? h("div", { class: "card error" },
      h("b", {}, `Some of this room couldn't be loaded: ${data.problems.join(", ")}.`),
      h("p", {}, /permission-denied/.test(data.problems.join())
        ? "Firebase refused it, which almost always means the latest security rules haven't been published. Copy firestore.rules from GitHub into Firestore Database → Rules and click Publish (and storage.rules into Storage → Rules), then reload this page."
        : "Check your connection and reload the page.")) : null,
    h("p", {}, statusBadge(sub.status !== "submitted" ? "draft" : !isLatest ? "submitted" : S.outstanding[areaId]?.length ? "partial" : "complete"),
      isLatest && S.outstanding[areaId]?.length ? h("span", { class: "badge b-new" }, `${S.outstanding[areaId].length} to do`) : null, review ? h("span", { class: `badge b-${review.decision}` }, review.decision) : null),
    sub.reopenReason ? h("p", { class: "warn" }, `Reopened ${fmt(sub.reopenedAt)}: ${sub.reopenReason}`) : null,
    sub.status === "submitted" ? h("div", { class: "card" },
      h("p", {}, h("b", {}, "Certified by: "), `${sub.certName} (${sub.certRole}), signed in as ${sub.submittedByName}, ${fmt(sub.submittedAt)}`),
      h("p", { class: "small" }, "Fingerprint ", h("code", {}, (sub.fingerprint || "").slice(0, 16) + "…"), " ",
        fpOk ? h("span", { class: "ok-text" }, "matches the answers as certified") : h("span", { class: "warn-text" }, "does NOT match — the recorded answers differ from what was certified"),
        data.history.length ? h("span", {}, ` · ${data.history.length} change${data.history.length > 1 ? "s" : ""} made since — see Change history below`) : null),
      review?.comment ? h("p", {}, h("b", {}, "Your comment: "), review.comment) : null) : null,
    actions,
    h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Check"), h("th", {}, "Result"), h("th", {}, "Note / photos"), h("th", {}, "By"))), h("tbody", {}, ...rows)),
    h("h3", {}, "Change history"),
    data.history.length || data.removedPhotos.length
      ? h("table", {}, h("thead", {}, h("tr", {}, ...["When", "Who", "Check", "Before", "After"].map((x) => h("th", {}, x)))),
        h("tbody", {},
          ...data.history.map((x) => h("tr", {},
            h("td", { class: "small" }, fmt(x.at)), h("td", {}, x.byName), h("td", {}, itemText(x.itemId)),
            h("td", {}, RESULT_LABEL[x.before.result], x.before.note ? h("div", { class: "muted small" }, x.before.note) : null),
            h("td", {}, RESULT_LABEL[x.after.result], x.after.note ? h("div", { class: "muted small" }, x.after.note) : null))),
          ...data.removedPhotos.map((p) => h("tr", {},
            h("td", { class: "small" }, fmt(p.removedAt)), h("td", {}, p.removedByName), h("td", {}, p.itemId ? itemText(p.itemId) : "Photo on a note"),
            h("td", {}, h("div", { class: "removed" }, thumbs([p]))), h("td", {}, "Photo removed")))))
      : h("p", { class: "muted" }, "No changes since submission."),
    h("h3", {}, "Added after submission"),
    data.addenda.length || data.photos.some((p) => p.addendumId)
      ? h("div", {}, ...data.addenda.map((ad) => h("div", { class: "card small" },
        h("b", {}, ad.byName), ` · ${fmt(ad.createdAt)}`,
        ad.itemId ? h("div", { class: "muted" }, itemsFor(areaId, S.extras, { includeRetired: true }).find((i) => i.id === ad.itemId)?.text || "") : null,
        h("p", {}, ad.text), thumbs(data.photos.filter((p) => p.addendumId === ad.id)))),
      thumbs(data.photos.filter((p) => p.addendumId && !data.addenda.some((ad) => ad.id === p.addendumId))))
      : h("p", { class: "muted" }, "Nothing yet."),
    thumbs(data.photos.filter((p) => !p.itemId && !p.addendumId)));
}

async function decide(sub, decision, comment = "") {
  if (decision === "accepted") comment = prompt("Optional comment for the record:", "") ?? null;
  if (comment === null) return;
  await setDoc(doc(collection(db, "reviews")), { submissionId: sub.id, decision, comment, at: serverTimestamp() });
  toast(decision === "accepted" ? "Accepted." : "Recorded.");
  detail(sub.areaId);
}

// Undo a submission: the area goes back to the builders as a new draft revision.
// keep = true copies every answer (including answers to added checks) into it, so the
// builders only change what needs fixing. The certified revision is never altered.
async function reopen(sub, keep) {
  const reason = prompt(keep
    ? "Undo this submission. What should the builders fix? (They will see this.)"
    : "Reopen from blank. Why? (The builders will see this.)");
  if (!reason || !reason.trim()) return;
  const rev = sub.revision + 1;
  const newSid = subId(sub.areaId, rev);
  try {
    const batch = writeBatch(db);
    batch.set(doc(db, "submissions", newSid), {
      areaId: sub.areaId, revision: rev, status: "draft", checklistVersion: CHECKLIST_VERSION,
      reopenReason: reason.trim(), reopenedAt: serverTimestamp(),
    });
    let copied = 0;
    if (keep) {
      const [res, sup] = await Promise.all([
        getDocs(collection(db, "submissions", sub.id, "results")),
        getDocs(collection(db, "submissions", sub.id, "supplements")),
      ]);
      for (const d of [...res.docs, ...sup.docs]) {
        const r = d.data();
        batch.set(doc(db, "submissions", newSid, "results", d.id), {
          result: r.result, note: r.note || "", by: r.by, byName: r.byName,
          updatedAt: serverTimestamp(), copiedFrom: sub.id,
        });
        copied++;
      }
    }
    batch.set(doc(collection(db, "reviews")), { submissionId: sub.id, decision: "reopened", comment: reason.trim(), at: serverTimestamp() });
    await batch.commit();
    toast(keep ? `Submission undone: ${copied} answers kept for the builders to edit.` : "Reopened from blank.");
    detail(sub.areaId);
  } catch (e) { toast("Could not reopen: " + (e.code || e.message)); }
}

// ---------- Defects ----------
// Issues people mentioned to the owner (1 Dec). Each has a best-guess room ("" = not known)
// and words used to look for a defect that is already registered.
const REPORTED = [
  ["rep-01", "Missing kitchen backsplash sockets that were requested", "g-kitchen", ["socket", "backsplash"]],
  ["rep-02", "Kitchen sockets not working", "g-kitchen", ["socket"]],
  ["rep-03", "Kitchen counters cracked; parts falling off the wall and look poorly attached", "g-kitchen", ["counter", "worktop", "quartz", "crack"]],
  ["rep-04", "Water pressure not good", "y-water", ["pressure"]],
  ["rep-05", "Cabinetry work is sloppy; some cabinet doors don't open", "g-kitchen", ["cabinet", "door", "drawer"]],
  ["rep-06", "Outdoor sink is chipped", "x-backyard", ["sink", "chip"]],
  ["rep-07", "Water damage on ceiling", "", ["ceiling", "water", "stain", "leak", "damp"]],
  ["rep-08", "No terrace light", "", ["terrace", "light"]],
  ["rep-09", "Jacuzzi switch is behind the tub", "f-bed4-bath", ["jacuzzi", "switch", "tub", "bath"]],
  ["rep-10", "Broken window glass in some rooms", "", ["window", "glass", "broken", "crack"]],
  ["rep-11", "Toilet seat is too high (Mummy's bathroom)", "f-bed4-bath", ["toilet", "seat", "wc", "pan"]],
  ["rep-12", "Shower slider not working (Mummy's bathroom)", "f-bed4-bath", ["shower", "slider", "rail"]],
  ["rep-13", "Ceiling fan in Mummy's room is not fixed", "f-bed4", ["fan"]],
  ["rep-14", "Leaking in bathroom", "", ["leak", "drip"]],
  ["rep-15", "Washing machine drainage is not connected to anything and spills onto the terrace", "g-kitchen", ["washing", "machine", "drain", "waste"]],
  ["rep-16", "Borehole tank filling not controlled: overflow runs down the side of the house", "y-water", ["overflow", "float", "tank", "borehole"]],
  ["rep-17", "Fridge is dented", "g-kitchen", ["fridge", "dent"]],
  ["rep-18", "Toilet roll holder rusting / discoloured", "", ["roll holder", "rust", "discolour"]],
  ["rep-19", "Wall not patched after the solar wiring was run", "y-solar", ["solar", "wiring", "patch", "wall"]],
];

async function defects(keepPlace) {
  const y = window.scrollY;
  if (keepPlace !== true) S.editing = null;
  try { await defectsInner(keepPlace === true); if (keepPlace === true) window.scrollTo(0, y); } catch (e) {
    console.error(e);
    render(nav(), h("div", { class: "card error" }, h("b", {}, "The defects list couldn't be loaded."),
      h("p", {}, /permission/.test(e.code || "")
        ? "Firebase refused it — publish the latest firestore.rules and storage.rules, then reload."
        : `${e.code || e.message}. Reload the page and try again.`)));
  }
}

async function defectsInner(quiet) {
  if (!quiet) render(nav(), h("p", { class: "muted" }, "Loading defects and photos…"));
  // Latest submitted revision per area (a reopened draft keeps showing the last certified defects).
  const latest = Object.values(latestByArea(S.subs.filter((x) => x.status === "submitted")));
  const found = [];
  await Promise.all(latest.map(async (s) => {
    for (const coll of ["results", "supplements"]) {
      const qs = await getDocs(query(collection(db, "submissions", s.id, coll), where("result", "==", "defect")));
      qs.docs.forEach((d) => found.push({ sub: s, coll, itemId: d.id, ...d.data(), when: d.data().updatedAt || d.data().at }));
    }
  }));
  // Photos and later notes for the rooms that have defects.
  const media = {};
  await Promise.all([...new Set(found.map((f) => f.sub.id))].map(async (sid) => {
    const [ph, ad] = await Promise.all([
      getDocs(collection(db, "submissions", sid, "photos")),
      getDocs(collection(db, "submissions", sid, "addenda")),
    ]);
    const photos = ph.docs.map((d) => ({ id: d.id, ...d.data() }));
    media[sid] = { photos: photos.filter((p) => !p.removed), addenda: ad.docs.map((d) => ({ id: d.id, ...d.data() })) };
  }));
  const track = {};
  (await getDocs(collection(db, "defects"))).docs.forEach((d) => { track[d.id] = d.data(); });

  // Defects you logged yourself (reported to you), with their photos.
  let ownerDefs = [], odProblem = null;
  try {
    ownerDefs = (await getDocs(collection(db, "ownerDefects"))).docs.map((d) => ({ id: d.id, ...d.data() }));
    await Promise.all(ownerDefs.map(async (o) => {
      o.photos = (await getDocs(collection(db, "ownerDefects", o.id, "photos"))).docs.map((d) => ({ id: d.id, ...d.data() })).filter((p) => !p.removed);
    }));
  } catch (e) { odProblem = e.code || e.message; }

  // For spotting duplicates: defects in rooms still in progress too.
  const drafts = Object.values(S.latest).filter((x) => x.status === "draft");
  const draftFound = [];
  await Promise.all(drafts.map(async (s) => {
    try {
      const qs = await getDocs(query(collection(db, "submissions", s.id, "results"), where("result", "==", "defect")));
      qs.docs.forEach((d) => draftFound.push({ sub: s, itemId: d.id, ...d.data() }));
    } catch { /* ignore */ }
  }));

  // One list: builders' defects and yours, in room order ("no room yet" last).
  const order = (areaId) => (areaId && AREA_BY_ID[areaId] ? AREAS.indexOf(AREA_BY_ID[areaId]) : 9999);
  const entries = [
    ...found.map((f) => ({ kind: "builder", f, key: `${f.sub.id}__${f.itemId}`, areaId: f.sub.areaId })),
    ...ownerDefs.filter((o) => !o.dismissed).map((o) => ({ kind: "owner", o, key: `od__${o.id}`, areaId: o.areaId })),
  ].sort((x, y) => order(x.areaId) - order(y.areaId));
  const isClosed = (e) => !!track[e.key]?.closed;
  const open = entries.filter((e) => !isClosed(e)).length;
  S.showClosed ??= false;
  const shown = entries.filter((e) => S.showClosed || !isClosed(e));

  const bigPhotos = (list, sid) => list.length ? h("div", { class: "defect-photos" }, ...list.map((p) =>
    h("figure", {}, photoLink(p.path, { thumb: false }), h("figcaption", {}, `${p.byName} · taken ${fmt(p.takenAt)} `,
      h("button", { class: "link small noprint", onclick: () => ownerRemovePhoto(sid, p) }, "Remove photo"))))) : h("p", { class: "muted small" }, "No photo.");

  // Your edits to a builder's note or verdict: saved with a change-history record, so the
  // original wording is never lost.
  const editNote = (f) => {
    const box = h("div", { class: "card noprint" });
    const verdict = h("select", {}, ...["defect", "pass", "na"].map((v) => h("option", { value: v, selected: v === f.result }, RESULT_LABEL[v])));
    const ta = h("textarea", { rows: 4 }, f.note || "");
    const saveBtn = h("button", { class: "primary small-btn" }, "Save");
    saveBtn.addEventListener("click", async () => {
      const note = ta.value.trim();
      if (verdict.value !== "pass" && !note) return toast("A Defect or N/A needs a note.");
      if (verdict.value === f.result && note === (f.note || "")) { S.editing = null; return defects(true); }
      saveBtn.disabled = true;
      const hist = doc(collection(db, "submissions", f.sub.id, "history"));
      const batch = writeBatch(db);
      batch.set(hist, { itemId: f.itemId, coll: f.coll, before: { result: f.result, note: f.note || "" }, after: { result: verdict.value, note }, by: auth.currentUser.uid, byName: "Owner", at: serverTimestamp() });
      batch.update(doc(db, "submissions", f.sub.id, f.coll, f.itemId), {
        result: verdict.value, note, editedAt: serverTimestamp(), editedBy: auth.currentUser.uid, editedByName: "Owner",
        edits: (f.edits || 0) + 1, lastEditId: hist.id,
      });
      try { await batch.commit(); toast("Saved. The original is kept in the room's change history."); S.editing = null; defects(true); }
      catch (e) { saveBtn.disabled = false; toast(e.code === "permission-denied" ? "Not saved — publish the latest firestore.rules first." : "Not saved: " + e.code); }
    });
    box.append(h("label", {}, "Verdict"), verdict, h("label", {}, "Note (you can rewrite or add clarification)"), ta,
      h("div", { class: "row" }, saveBtn, h("button", { onclick: () => { S.editing = null; defects(true); } }, "Cancel")));
    return box;
  };
  const editLater = (sid, ad) => {
    const ta = h("textarea", { rows: 3 }, ad.text);
    const saveBtn = h("button", { class: "primary small-btn" }, "Save");
    saveBtn.addEventListener("click", async () => {
      const text = ta.value.trim();
      if (!text) return toast("The note can't be empty.");
      saveBtn.disabled = true;
      try {
        await updateDoc(doc(db, "submissions", sid, "addenda", ad.id), { text, editedAt: serverTimestamp(), originalText: ad.originalText ?? ad.text });
        toast("Saved. The original text is kept."); S.editing = null; defects(true);
      } catch (e) { saveBtn.disabled = false; toast(e.code === "permission-denied" ? "Not saved — publish the latest firestore.rules first." : "Not saved: " + e.code); }
    });
    return h("div", { class: "card noprint" }, ta, h("div", { class: "row" }, saveBtn, h("button", { onclick: () => { S.editing = null; defects(true); } }, "Cancel")));
  };

  S.pdfSource = { shown, track, media };
  const cards = shown.map((e, n) => e.kind === "owner" ? ownerCard(e.o, n, track[e.key] || {}, e.key, bigOwnerPhotos) : builderCard(e.f, n));
  function bigOwnerPhotos(o) {
    return o.photos.length ? h("div", { class: "defect-photos" }, ...o.photos.map((p) =>
      h("figure", {}, photoLink(p.path, { thumb: false }), h("figcaption", {}, `Owner · taken ${fmt(p.takenAt)} `,
        h("button", { class: "link small noprint", onclick: () => removeOwnerDefPhoto(o.id, p) }, "Remove photo"))))) : h("p", { class: "muted small" }, "No photo yet.");
  }
  function builderCard(f, n) {
    const key = `${f.sub.id}__${f.itemId}`;
    const t = track[key] || {};
    const a = AREA_BY_ID[f.sub.areaId];
    const m = media[f.sub.id] || { photos: [], addenda: [] };
    const text = itemsFor(a.id, S.extras, { includeRetired: true }).find((i) => i.id === f.itemId)?.text || f.itemId;
    const later = m.addenda.filter((ad) => ad.itemId === f.itemId).sort((x, y) => (x.createdAt?.seconds || 0) - (y.createdAt?.seconds || 0));
    const save = (patch) => setDoc(doc(db, "defects", key), { ...patch, updatedAt: serverTimestamp() }, { merge: true }).catch((e) => toast(e.code));
    return h("div", { class: `card defect-card${t.closed ? " closed" : ""}` },
      h("div", { class: "defect-head" },
        h("b", {}, `${n + 1}. ${a.name}`), h("span", { class: "muted small" }, ` · ${GROUPS.find((g) => g.id === a.group).name}`),
        h("span", { class: `badge ${t.closed ? "b-complete" : "b-reopened"}` }, t.closed ? "Closed" : "Open")),
      h("p", { class: "defect-text" }, text),
      S.editing === key ? editNote(f) : h("p", {}, h("b", {}, "Note: "), f.note, h("span", { class: "muted small" }, ` — ${f.byName}, ${fmt(f.when)}`),
        f.edits ? h("span", { class: "warn-text small" }, ` · edited by ${f.editedByName}, ${fmt(f.editedAt)}`) : null,
        h("button", { class: "link small noprint", onclick: () => { S.editing = key; defects(true); } }, " Edit")),
      bigPhotos(m.photos.filter((p) => p.itemId === f.itemId && !p.addendumId), f.sub.id),
      h("button", { class: "btn small noprint", onclick: () => ownerAddPhoto(f.sub.id, f.itemId) }, "Add photo"),
      ...later.map((ad) => h("div", { class: "later" },
        S.editing === `ad:${ad.id}` ? editLater(f.sub.id, ad) : h("p", {}, h("b", {}, "Later note: "), ad.text,
          h("span", { class: "muted small" }, ` — ${ad.byName}, ${fmt(ad.createdAt)}`),
          ad.editedAt ? h("span", { class: "warn-text small" }, ` · edited by you, ${fmt(ad.editedAt)}`) : null,
          h("button", { class: "link small noprint", onclick: () => { S.editing = `ad:${ad.id}`; defects(true); } }, " Edit")),
        bigPhotos(m.photos.filter((p) => p.addendumId === ad.id), f.sub.id))),
      h("p", { class: "print-only" }, `Fix by: ${t.fixBy || "—"} · ${t.closed ? "Closed" : "Open"}${t.comment ? ` · ${t.comment}` : ""}`),
      h("div", { class: "row noprint" },
        h("label", {}, "Fix by ", h("input", { type: "date", value: t.fixBy || "", onchange: (e) => save({ fixBy: e.target.value }) })),
        h("label", { class: "check" }, h("input", { type: "checkbox", checked: !!t.closed, onchange: (e) => save({ closed: e.target.checked }).then(defects) }), " Closed"),
        h("input", { value: t.comment || "", placeholder: "Comment", onchange: (e) => save({ comment: e.target.value }) })));
  }

  const handled = new Set(ownerDefs.map((o) => o.id));
  const pending = REPORTED.filter(([id]) => !handled.has(id));
  const allBuilderDefects = [...found, ...draftFound];
  const matchesFor = ([, , areaId, words]) => allBuilderDefects.filter((f) => {
    const hay = `${itemsFor(f.sub.areaId, S.extras, { includeRetired: true }).find((i) => i.id === f.itemId)?.text || ""} ${f.note || ""}`.toLowerCase();
    const wordHit = words.some((w) => hay.includes(w));
    return areaId ? f.sub.areaId === areaId && wordHit : words.filter((w) => hay.includes(w)).length >= 2;
  });
  const roomSelect = (value) => h("select", {}, h("option", { value: "" }, "No room / not sure"),
    ...GROUPS.map((g) => h("optgroup", { label: g.name }, ...AREAS.filter((a) => a.group === g.id).map((a) => h("option", { value: a.id, selected: a.id === value }, a.name)))));
  const reportedPanel = pending.length ? h("details", { class: "card noprint", open: true },
    h("summary", {}, `Issues reported to you — ${pending.length} to check`),
    h("p", { class: "muted small" }, "For each one, look at the possible matches. If it's already in the list, tap Already registered. Otherwise check the room and tap Add to defects; you can add photos once it's added."),
    ...pending.map((r) => {
      const [id, text, areaId] = r;
      const sel = roomSelect(areaId);
      const m = matchesFor(r);
      return h("div", { class: "reported" },
        h("b", {}, text),
        h("div", { class: "small" }, m.length
          ? h("div", {}, h("span", { class: "warn-text" }, `Possible match${m.length > 1 ? "es" : ""}: `),
            h("ul", {}, ...m.map((f) => h("li", {}, `${AREA_BY_ID[f.sub.areaId].name} — `,
              itemsFor(f.sub.areaId, S.extras, { includeRetired: true }).find((i) => i.id === f.itemId)?.text.slice(0, 60) || f.itemId, `: “${f.note}” (${f.byName}${f.sub.status === "draft" ? ", not yet submitted" : ""})`))))
          : h("span", { class: "muted" }, "No matching defect found in the report.")),
        h("div", { class: "row" }, h("span", { class: "small" }, "Room:"), sel,
          h("button", { class: "primary small-btn", onclick: () => addOwnerDefect(id, text, sel.value, "reported") }, "Add to defects"),
          h("button", { onclick: () => addOwnerDefect(id, text, sel.value, "reported", true) }, "Already registered")));
    })) : null;
  const newSel = roomSelect("");
  const newText = h("textarea", { rows: 2, placeholder: "Describe the defect" });
  const addPanel = h("details", { class: "card noprint" }, h("summary", {}, "Add a defect yourself"),
    h("label", {}, "Room"), newSel, h("label", {}, "Defect"), newText,
    h("button", { class: "primary small-btn", onclick: () => {
      if (newText.value.trim().length < 4) return toast("Describe the defect first.");
      addOwnerDefect(doc(collection(db, "ownerDefects")).id, newText.value.trim(), newSel.value, "owner");
    } }, "Add to defects"));

  render(nav(),
    odProblem ? h("div", { class: "card error noprint" }, h("b", {}, "Your own defects couldn't be loaded."),
      h("p", {}, /permission/.test(odProblem) ? "Publish the latest firestore.rules (Firestore Database → Rules → Publish), then reload." : odProblem)) : null,
    reportedPanel, addPanel,
    h("div", { class: "row noprint" },
      h("p", {}, `${entries.length} defects recorded, ${open} open.`),
      h("label", { class: "check" }, h("input", { type: "checkbox", checked: S.showClosed, onchange: (e) => { S.showClosed = e.target.checked; defects(); } }), " Show closed"),
      h("button", { class: "primary small-btn", onclick: downloadDefectsPdf }, "Download PDF"),
      h("button", { onclick: printDefects }, "Print")),
    h("h2", { class: "print-only" }, `Defects list — ${new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })} — ${S.showClosed ? "all" : "open"} defects (${shown.length})`),
    ...(shown.length ? cards : [h("p", { class: "muted" }, found.length ? "No open defects." : "No defects recorded.")]));
}

// Your own photos on a defect: compressed, uploaded with a small thumbnail, and recorded
// as taken by "Owner".
function ownerAddPhoto(sid, itemId) {
  const input = h("input", { type: "file", accept: "image/*", multiple: true, hidden: true });
  input.addEventListener("change", async () => {
    const files = [...input.files];
    if (!files.length) return;
    toast(`Uploading ${files.length} photo${files.length > 1 ? "s" : ""}…`, 6000);
    const meta = { contentType: "image/jpeg", cacheControl: "private, max-age=31536000" };
    try {
      for (const f of files) {
        const pref = doc(collection(db, "submissions", sid, "photos"));
        const path = `photos/${sid}/${auth.currentUser.uid}_${pref.id}.jpg`;
        const full = await compress(f);
        await uploadBytes(ref(storage, path.replace(/\.jpg$/, "_t.jpg")), await compress(f, 360, 0.7), meta);
        await uploadBytes(ref(storage, path), full, meta);
        await setDoc(pref, { itemId, addendumId: "", path, by: auth.currentUser.uid, byName: "Owner",
          takenAt: new Date(f.lastModified || Date.now()), source: "gallery", uploadedAt: serverTimestamp() });
      }
      toast("Photo added."); defects(true);
    } catch (e) {
      toast(/unauthorized|permission/.test(e.code || "") ? "Not added — publish the latest firestore.rules and storage.rules first." : "Not added: " + (e.code || e.message), 6000);
    }
  });
  input.click();
}

// ---- Defects as a PDF file (built in the browser; works on phones) ----
async function photoBytes(path) {
  try {
    const url = await photoUrl(path);
    if (!url) return { bytes: null, url: null };
    const r = await fetch(url);
    if (!r.ok) throw new Error(String(r.status));
    return { bytes: new Uint8Array(await r.arrayBuffer()), url };
  } catch {
    return { bytes: null, url: await photoUrl(path).catch(() => null), failed: true };
  }
}

async function downloadDefectsPdf(ev) {
  const btn = ev?.target;
  const src = S.pdfSource;
  if (!src) return;
  if (btn) { btn.disabled = true; btn.textContent = "Preparing PDF…"; }
  try {
    const today = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
    const blocks = [
      { type: "title", text: `Defects list — ${today} — ${S.showClosed ? "all" : "open"} defects (${src.shown.length})` },
      { type: "p", text: "From the house handover app. Each defect shows its location, the check, notes and photos. Tap a photo to open it full size.", size: 9, color: [0.4, 0.4, 0.38] },
      { type: "gap", h: 4 },
    ];
    let photosDone = 0, photosFailed = 0;
    const total = src.shown.reduce((n, e) => n + (e.kind === "owner" ? e.o.photos.length
      : (src.media[e.f.sub.id]?.photos || []).filter((p) => p.itemId === e.f.itemId).length), 0);
    const progress = () => { if (btn) btn.textContent = `Preparing PDF… ${photosDone}/${total} photos`; };
    const photoBlock = async (list, captionOf) => {
      const items = [];
      for (const p of list) {
        const r = await photoBytes(p.path);
        if (r.failed) photosFailed++;
        photosDone++; progress();
        items.push({ bytes: r.bytes, url: r.url, caption: captionOf(p) });
      }
      return items.length ? [{ type: "photos", items }] : [];
    };
    for (const [n, e] of src.shown.entries()) {
      const t = src.track[e.key] || {};
      const tag = t.closed ? "CLOSED" : "OPEN";
      const tagColor = t.closed ? [0.18, 0.49, 0.31] : [0.48, 0.18, 0.11];
      const fixLine = `Fix by: ${t.fixBy || "—"}  ·  ${t.closed ? "Closed" : "Open"}${t.comment ? `  ·  Comment: ${t.comment}` : ""}`;
      if (e.kind === "owner") {
        const o = e.o, a = o.areaId ? AREA_BY_ID[o.areaId] : null;
        blocks.push({ type: "h", text: `${n + 1}. ${a ? `${a.name} · ${GROUPS.find((g) => g.id === a.group).name}` : "No room yet"}`, tag, tagColor });
        blocks.push({ type: "p", text: o.text, bold: true, size: 10.5 });
        blocks.push({ type: "p", text: `${o.source === "reported" ? "Reported to the owner" : "Added by the owner"}, ${fmt(o.createdAt)}`, size: 8.5, color: [0.4, 0.4, 0.38] });
        blocks.push(...await photoBlock(o.photos, (p) => `Owner · taken ${fmt(p.takenAt)}`));
        blocks.push({ type: "p", text: fixLine, size: 9 });
      } else {
        const f = e.f, a = AREA_BY_ID[f.sub.areaId];
        const m = src.media[f.sub.id] || { photos: [], addenda: [] };
        const text = itemsFor(a.id, S.extras, { includeRetired: true }).find((i) => i.id === f.itemId)?.text || f.itemId;
        blocks.push({ type: "h", text: `${n + 1}. ${a.name} · ${GROUPS.find((g) => g.id === a.group).name}`, tag, tagColor });
        blocks.push({ type: "p", text, bold: true, size: 10.5 });
        blocks.push({ type: "p", text: `Note: ${f.note} — ${f.byName}, ${fmt(f.when)}${f.edits ? ` (edited by ${f.editedByName}, ${fmt(f.editedAt)})` : ""}` });
        blocks.push(...await photoBlock(m.photos.filter((p) => p.itemId === f.itemId && !p.addendumId), (p) => `${p.byName} · taken ${fmt(p.takenAt)}`));
        for (const ad of m.addenda.filter((x) => x.itemId === f.itemId)) {
          blocks.push({ type: "p", text: `Later note: ${ad.text} — ${ad.byName}, ${fmt(ad.createdAt)}`, indent: 10 });
          blocks.push(...await photoBlock(m.photos.filter((p) => p.addendumId === ad.id), (p) => `${p.byName} · taken ${fmt(p.takenAt)}`));
        }
        blocks.push({ type: "p", text: fixLine, size: 9 });
      }
      blocks.push({ type: "gap", h: 6 });
    }
    const bytes = buildPdf(blocks, { footer: `House handover — defects — ${today}` });
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
    const name = `Defects-${new Date().toISOString().slice(0, 10)}.pdf`;
    const a = h("a", { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    if (photosFailed) {
      alert(`The PDF is downloaded, but ${photosFailed} photo${photosFailed > 1 ? "s" : ""} could not be put inside it, so ${photosFailed > 1 ? "they appear" : "it appears"} as "tap to open" links. ` +
        "This needs a one-time Firebase setting (see the setup notes from Claude).");
    } else toast("PDF downloaded.");
  } catch (e) {
    console.error(e);
    toast("Couldn't make the PDF: " + (e.message || e), 6000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "Download PDF"; }
  }
}

// Print: make sure every photo has loaded first (phones load lazily), then print.
async function printDefects() {
  const imgs = [...document.querySelectorAll(".defect-photos img")];
  imgs.forEach((i) => { i.loading = "eager"; });
  toast("Loading photos for printing…");
  await Promise.race([
    Promise.all(imgs.map((i) => (i.complete && i.src) ? null : new Promise((r) => { i.addEventListener("load", r, { once: true }); i.addEventListener("error", r, { once: true }); }))),
    new Promise((r) => setTimeout(r, 15000)),
  ]);
  window.print();
}

// ---- Defects you log yourself ----
async function addOwnerDefect(id, text, areaId, source, alreadyRegistered = false) {
  try {
    await setDoc(doc(db, "ownerDefects", id), {
      text, areaId: areaId || "", source, dismissed: alreadyRegistered, createdAt: serverTimestamp(),
    });
    toast(alreadyRegistered ? "Marked as already registered." : "Added to the defects list — you can add photos to it now.");
    defects(true);
  } catch (e) { toast(e.code === "permission-denied" ? "Not saved — publish the latest firestore.rules first." : "Not saved: " + e.code, 6000); }
}

function ownerCard(o, n, t, key, photosOf) {
  const a = o.areaId ? AREA_BY_ID[o.areaId] : null;
  const save = (patch) => setDoc(doc(db, "defects", key), { ...patch, updatedAt: serverTimestamp() }, { merge: true }).catch((e) => toast(e.code));
  const editing = S.editing === key;
  let body;
  if (editing) {
    const sel = h("select", {}, h("option", { value: "" }, "No room / not sure"),
      ...GROUPS.map((g) => h("optgroup", { label: g.name }, ...AREAS.filter((x) => x.group === g.id).map((x) => h("option", { value: x.id, selected: x.id === o.areaId }, x.name)))));
    const ta = h("textarea", { rows: 3 }, o.text);
    body = h("div", { class: "card noprint" }, h("label", {}, "Room"), sel, h("label", {}, "Defect"), ta,
      h("div", { class: "row" },
        h("button", { class: "primary small-btn", onclick: async () => {
          try {
            await updateDoc(doc(db, "ownerDefects", o.id), { text: ta.value.trim() || o.text, areaId: sel.value, editedAt: serverTimestamp() });
            S.editing = null; defects(true);
          } catch (e) { toast("Not saved: " + e.code); }
        } }, "Save"),
        h("button", { onclick: () => { S.editing = null; defects(true); } }, "Cancel"),
        h("button", { class: "link", onclick: async () => {
          if (!confirm("Take this off the defects list (e.g. a duplicate or not a defect)? It's kept on record.")) return;
          await updateDoc(doc(db, "ownerDefects", o.id), { dismissed: true, editedAt: serverTimestamp() }).catch((e) => toast(e.code));
          S.editing = null; defects(true);
        } }, "Not a defect / duplicate")));
  } else {
    body = h("p", { class: "defect-text" }, o.text, h("button", { class: "link small noprint", onclick: () => { S.editing = key; defects(true); } }, " Edit"));
  }
  return h("div", { class: `card defect-card owner-defect${t.closed ? " closed" : ""}` },
    h("div", { class: "defect-head" },
      h("b", {}, `${n + 1}. ${a ? a.name : "No room yet"}`), a ? h("span", { class: "muted small" }, ` · ${GROUPS.find((g) => g.id === a.group).name}`) : null,
      h("span", { class: "badge b-new" }, o.source === "reported" ? "Reported to owner" : "Added by owner"),
      h("span", { class: `badge ${t.closed ? "b-complete" : "b-reopened"}` }, t.closed ? "Closed" : "Open")),
    body,
    h("p", { class: "muted small" }, `Logged by you, ${fmt(o.createdAt)}`),
    photosOf(o),
    h("button", { class: "btn small noprint", onclick: () => ownerAddPhotoOD(o.id) }, "Add photo"),
    h("p", { class: "print-only" }, `Fix by: ${t.fixBy || "—"} · ${t.closed ? "Closed" : "Open"}${t.comment ? ` · ${t.comment}` : ""}`),
    h("div", { class: "row noprint" },
      h("label", {}, "Fix by ", h("input", { type: "date", value: t.fixBy || "", onchange: (e) => save({ fixBy: e.target.value }) })),
      h("label", { class: "check" }, h("input", { type: "checkbox", checked: !!t.closed, onchange: (e) => save({ closed: e.target.checked }).then(() => defects(true)) }), " Closed"),
      h("input", { value: t.comment || "", placeholder: "Comment", onchange: (e) => save({ comment: e.target.value }) })));
}

function ownerAddPhotoOD(odId) {
  const input = h("input", { type: "file", accept: "image/*", multiple: true, hidden: true });
  input.addEventListener("change", async () => {
    const files = [...input.files];
    if (!files.length) return;
    toast(`Uploading ${files.length} photo${files.length > 1 ? "s" : ""}…`, 6000);
    const meta = { contentType: "image/jpeg", cacheControl: "private, max-age=31536000" };
    try {
      for (const f of files) {
        const pref = doc(collection(db, "ownerDefects", odId, "photos"));
        const path = `photos/od-${odId}/${auth.currentUser.uid}_${pref.id}.jpg`;
        const full = await compress(f);
        await uploadBytes(ref(storage, path.replace(/\.jpg$/, "_t.jpg")), await compress(f, 360, 0.7), meta);
        await uploadBytes(ref(storage, path), full, meta);
        await setDoc(pref, { path, takenAt: new Date(f.lastModified || Date.now()), uploadedAt: serverTimestamp() });
      }
      toast("Photo added."); defects(true);
    } catch (e) {
      toast(/unauthorized|permission/.test(e.code || "") ? "Not added — publish the latest firestore.rules and storage.rules first." : "Not added: " + (e.code || e.message), 6000);
    }
  });
  input.click();
}

async function removeOwnerDefPhoto(odId, p) {
  if (!confirm("Remove this photo?")) return;
  try {
    await updateDoc(doc(db, "ownerDefects", odId, "photos", p.id), { removed: true, removedAt: serverTimestamp() });
    defects(true);
  } catch (e) { toast("Not removed: " + e.code); }
}

async function ownerRemovePhoto(sid, p) {
  if (!confirm("Remove this photo? It disappears from the defects list, printouts and the builders' view. It stays listed in the room's change history.")) return;
  try {
    await updateDoc(doc(db, "submissions", sid, "photos", p.id), {
      removed: true, removedBy: auth.currentUser.uid, removedByName: "Owner", removedAt: serverTimestamp(),
    });
    toast("Photo removed."); defects(true);
  } catch (e) { toast(e.code === "permission-denied" ? "Not removed — publish the latest firestore.rules first." : "Not removed: " + e.code); }
}

// ---------- Code word ----------
async function access() {
  // Last time each sign-in actually submitted something (rooms, later checks), from the
  // stored submissions. Signing in happens once per phone, so it says little on its own.
  const lastBy = {};
  const note = (uid, ts) => { if (uid && ts && (!lastBy[uid] || ts.seconds > lastBy[uid].seconds)) lastBy[uid] = ts; };
  S.subs.forEach((x) => note(x.submittedBy, x.submittedAt));
  (S.later || []).forEach((x) => note(x.by, x.at));
  const sessions = (await getDocs(collection(db, "sessions"))).docs.map((d) => ({ uid: d.id, ...d.data() }))
    .sort((a, b) => ((lastBy[b.uid] || b.createdAt)?.seconds || 0) - ((lastBy[a.uid] || a.createdAt)?.seconds || 0));
  const now = Date.now();
  const issue = h("button", { class: "primary" }, "Issue new code word");
  const shown = h("div");
  const showCode = ({ code, expires }) => shown.replaceChildren(h("div", { class: "card ok" },
    h("p", {}, "New code word (shown only until you leave this page — copy it now):"),
    h("p", { class: "code" }, code),
    h("p", {}, `Valid until ${fmt(expires)}.`),
    h("button", { onclick: () => navigator.clipboard.writeText(code).then(() => toast("Copied.")) }, "Copy")));
  if (S.lastCode) showCode(S.lastCode);
  issue.addEventListener("click", async () => {
    const code = newCode();
    const hash = await sha256(normCode(code));
    const expires = new Date(now + CODE_VALID_DAYS * 864e5);
    try {
      await setDoc(doc(db, "codes", hash), {
        hint: `${code.split("-")[0]}…${code.slice(-2)}`, issuedAt: serverTimestamp(),
        expiresAt: Timestamp.fromDate(expires), revoked: false,
      });
      S.lastCode = { code, expires };
      showCode(S.lastCode);
    } catch (e) { toast("Could not issue: " + e.code); }
  });
  const codeRows = S.codes.map((c) => {
    const live = !c.revoked && c.expiresAt?.toMillis() > now;
    return h("tr", {},
      h("td", {}, c.hint), h("td", {}, fmt(c.issuedAt)), h("td", {}, fmt(c.expiresAt)),
      h("td", {}, c.revoked ? "Revoked" : live ? "Active" : "Expired"),
      h("td", {}, live ? h("button", {
        onclick: async () => { if (confirm("Revoke this code word? Everyone using it is signed out.")) await updateDoc(doc(db, "codes", c.id), { revoked: true }); },
      }, "Revoke") : ""));
  });
  const hintOf = Object.fromEntries(S.codes.map((c) => [c.id, c.hint]));
  render(nav(),
    h("p", {}, `Builders sign in with a code word you issue here. Each code works for ${CODE_VALID_DAYS} days from issue. Issuing a new one does not cancel the old one — revoke it if needed.`),
    issue, shown,
    h("h3", {}, "Code words"),
    h("table", {}, h("thead", {}, h("tr", {}, ...["Code", "Issued", "Expires", "Status", ""].map((x) => h("th", {}, x)))), h("tbody", {}, ...codeRows)),
    h("h3", {}, "People and phones"),
    h("p", { class: "muted small" }, "A row is added when someone types the code word on a phone. They then stay signed in on that phone for days, so “First signed in” doesn't change when they come back. “Last submitted” shows the latest room or check they submitted."),
    h("table", {}, h("thead", {}, h("tr", {}, ...["Name", "First signed in on this phone", "Last submitted", "Code", "Phone"].map((x) => h("th", {}, x)))),
      h("tbody", {}, ...sessions.map((s) => h("tr", {}, h("td", {}, s.name), h("td", {}, fmt(s.createdAt)),
        h("td", {}, lastBy[s.uid] ? fmt(lastBy[s.uid]) : h("span", { class: "muted" }, "nothing submitted yet")),
        h("td", {}, hintOf[s.codeHash] || "?"), h("td", { class: "small muted" }, (s.deviceId || "").slice(0, 8)))))));
}

// ---------- Export ----------
function exportTab() {
  const btn = h("button", { class: "primary" }, "Download all results (CSV)");
  btn.addEventListener("click", async () => {
    btn.disabled = true; btn.textContent = "Preparing…";
    const lines = [["Group", "Area", "Revision", "Status", "Item", "Result", "Note", "Checked by", "Checked at", "Certified by", "Role", "Submitted at"]];
    for (const a of AREAS) {
      for (const s of S.subs.filter((x) => x.areaId === a.id).sort((x, y) => x.revision - y.revision)) {
        const res = Object.fromEntries((await getDocs(collection(db, "submissions", s.id, "results"))).docs.map((d) => [d.id, d.data()]));
        const sup = Object.fromEntries((await getDocs(collection(db, "submissions", s.id, "supplements"))).docs.map((d) => [d.id, d.data()]));
        for (const i of itemsFor(a.id, S.extras, { includeRetired: true })) {
          if (i.extra && !i.active && !res[i.id] && !sup[i.id]) continue;
          if (sup[i.id]) {
            const r = sup[i.id];
            lines.push([GROUPS.find((g) => g.id === a.group).name, a.name, s.revision, s.status, `[Added check] ${i.text}`, RESULT_LABEL[r.result], r.note || "", r.byName, fmt(r.at), r.certName, r.certRole, fmt(r.at)]);
            continue;
          }
          const r = res[i.id] || {};
          lines.push([GROUPS.find((g) => g.id === a.group).name, a.name, s.revision, s.status, (i.extra ? "[Added check] " : "") + i.text, RESULT_LABEL[r.result] || "", r.note || "", r.byName || "", fmt(r.updatedAt), s.certName || "", s.certRole || "", fmt(s.submittedAt)]);
        }
      }
    }
    const csv = lines.map((l) => l.map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv" }));
    h("a", { href: url, download: `handover-results-${new Date().toISOString().slice(0, 10)}.csv` }).click();
    btn.disabled = false; btn.textContent = "Download all results (CSV)";
  });
  render(nav(), h("div", { class: "card" },
    h("p", {}, "One row per checklist item per area revision, with notes, who checked it and the certification."), btn,
    h("p", { class: "muted small" }, "For a PDF of an area, open it from Progress and use Print / PDF. Photos can be downloaded in bulk from Firebase console → Storage.")));
}

// ---------- Checklist: add your own checks at any time ----------
function checklistTab() {
  const target = h("select", {},
    h("optgroup", { label: "Several areas at once" }, ...TARGETS.map((t) => h("option", { value: t.id }, t.name))),
    ...GROUPS.map((g) => h("optgroup", { label: g.name }, ...AREAS.filter((a) => a.group === g.id).map((a) => h("option", { value: a.id }, a.name)))));
  const text = h("textarea", { rows: 2, placeholder: "e.g. Towel radiator heats up and has no leaks" });
  const needNote = h("input", { type: "checkbox" });
  const add = h("button", { class: "primary" }, "Add check");
  add.addEventListener("click", async () => {
    const t = text.value.trim();
    if (t.length < 4) return toast("Describe the check first.");
    const areas = areasForTarget(target.value);
    if (!confirm(`Add this check to ${areas.length} area${areas.length > 1 ? "s" : ""}?`)) return;
    add.disabled = true;
    try {
      const batch = writeBatch(db);
      areas.forEach((a) => batch.set(doc(collection(db, "extraItems")), {
        areaId: a.id, text: t, noteRequired: needNote.checked, active: true, createdAt: serverTimestamp(),
      }));
      await batch.commit();
      text.value = ""; needNote.checked = false;
      toast(`Added to ${areas.length} area${areas.length > 1 ? "s" : ""}.`);
    } catch (e) { toast("Could not add: " + e.code); }
    add.disabled = false;
  });

  const byArea = {};
  S.extras.forEach((x) => (byArea[x.areaId] ||= []).push(x));
  const list = AREAS.filter((a) => byArea[a.id]).map((a) => h("div", { class: "card" },
    h("b", {}, a.name),
    h("ul", {}, ...byArea[a.id].sort((x, y) => (x.createdAt?.seconds || 0) - (y.createdAt?.seconds || 0)).map((x) => h("li", { class: x.active ? "" : "muted" },
      x.text, x.noteRequired ? " (note required)" : "", h("span", { class: "muted small" }, ` · added ${fmt(x.createdAt)}`),
      x.active
        ? h("button", { class: "link", onclick: async () => { if (confirm("Remove this check? Answers already given are kept.")) await updateDoc(doc(db, "extraItems", x.id), { active: false }); } }, " Remove")
        : " · removed")))));

  render(nav(),
    h("div", { class: "card" },
      h("h3", {}, "Add a check"),
      h("p", { class: "muted small" }, "It appears straight away on the builders' phones. In areas not yet submitted it becomes part of the normal list. In areas already submitted it shows as a new check: the builders answer and certify it separately, and the original answers stay locked."),
      h("label", {}, "Add to"), target,
      h("label", {}, "Check"), text,
      h("label", { class: "check" }, needNote, " Builder must write a note (e.g. a reading or count)"),
      add),
    h("h3", {}, `Checks you have added (${S.extras.filter((x) => x.active).length})`),
    list.length ? h("div", {}, ...list) : h("p", { class: "muted" }, "None yet. The built-in checklist has " + AREAS.reduce((n, a) => n + a.items.length, 0) + " checks across " + AREAS.length + " areas."));
}
