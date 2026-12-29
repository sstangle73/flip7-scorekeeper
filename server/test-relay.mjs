/* Integration test: drives the relay with simulated phones over real WebSockets.
 *
 *   npx wrangler dev --port 8787 --local --var HOST_GRACE_MS:1500
 *   node test-relay.mjs
 *
 * The grace period ships at 90 seconds, which no test run can wait out, so the
 * relay reads its timings from the environment and the suite compresses them.
 * Without that var the promotion test fails and says so -- deliberately, rather
 * than quietly asserting something weaker. See DEFAULT_TIMING in src/worker.js.
 */
const BASE = process.env.RELAY || "http://127.0.0.1:8787";
let pass = 0, fail = 0, skipped = 0;

/* An environment problem -- a rate limit, an uncompressed clock -- is neither a
   passing test nor a broken relay. Record it, say so loudly, and exit 2, so it
   can never be mistaken for either. */
function skip(label, why){
  skipped++;
  console.log("  SKIP  " + label);
  console.log("        " + why);
}

function check(label, cond, detail){
  if(cond){ pass++; console.log("  PASS  " + label); }
  else { fail++; console.log("  FAIL  " + label + (detail ? "  -> " + detail : "")); }
}

function phone(code, clientId, name){
  const ws = new WebSocket(BASE.replace(/^http/, "ws") + `/api/rooms/${code}/ws`);
  const inbox = [];
  const waiters = [];
  ws.addEventListener("message", ev => {
    const m = JSON.parse(ev.data);
    inbox.push(m);
    for(let i = waiters.length - 1; i >= 0; i--){
      if(waiters[i].match(m)){ waiters[i].resolve(m); waiters.splice(i, 1); }
    }
  });
  const api = {
    ws,
    open: () => new Promise(r => ws.readyState === 1 ? r() : ws.addEventListener("open", r, {once:true})),
    send: o => ws.send(JSON.stringify(o)),
    hello: () => api.send({t:"hello", clientId, name, secret: "secret-" + clientId}),
    /* Wait for the next message matching a predicate, with a timeout. */
    next(match, ms = 3000){
      const hit = inbox.find(match);
      if(hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = {match, resolve};
        waiters.push(w);
        setTimeout(() => {
          const i = waiters.indexOf(w);
          if(i >= 0){ waiters.splice(i, 1); reject(new Error("timed out waiting for a message")); }
        }, ms);
      });
    },
    /* The most recent state we have seen. */
    latest(){
      for(let i = inbox.length - 1; i >= 0; i--){
        if(inbox[i].t === "state" || inbox[i].t === "welcome") return inbox[i];
      }
      return null;
    },
    clear(){ inbox.length = 0; },
    close(){ ws.close(); }
  };
  return api;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

console.log("\nFlip 7 relay integration test\n");

/* --- health + room creation --- */
const health = await (await fetch(BASE + "/api/health")).json();
check("relay is healthy", health.ok === true, JSON.stringify(health));
check("and says which build it is, or that it doesn't know", "build" in health, JSON.stringify(health));
check("the relay reports its effective timings",
  !!health.timing && health.timing.HOST_GRACE_MS > 0, JSON.stringify(health.timing));

const madeRes = await fetch(BASE + "/api/rooms", {method:"POST"});
if(madeRes.status === 429){
  console.log("  SKIP  room creation is rate limited right now (5/min per IP).");
  console.log("        Wait a minute and re-run, or restart `wrangler dev` to reset the local counter.");
  process.exit(2);
}
const made = await madeRes.json();
const code = made.code;
check("room code allocated", typeof code === "string" && code.length === 4, JSON.stringify(made));
check("code avoids ambiguous characters", !/[O0I1]/.test(code), code);

const bad = await fetch(BASE + "/api/rooms/ZZ/ws");
check("a malformed code is rejected", bad.status === 400, "status " + bad.status);

/* --- a code nobody created must not be brought into existence by connecting --- */
function tryOpen(c){
  return new Promise(res => {
    const w = new WebSocket(BASE.replace(/^http/, "ws") + `/api/rooms/${c}/ws`);
    let opened = false;
    w.addEventListener("open", () => { opened = true; w.close(); res(true); });
    w.addEventListener("error", () => res(false));
    w.addEventListener("close", () => { if(!opened) res(false); });
    setTimeout(() => res(false), 4000);
  });
}
check("an unclaimed code refuses the socket", (await tryOpen("ZZZZ")) === false);
check("and stays unclaimed afterwards",
  (await (await fetch(BASE + "/api/rooms/ZZZZ/info?client=x")).json()).exists === false);
check("a real room accepts the socket", (await tryOpen(code)) === true);

/* --- two phones join --- */
const host = phone(code, "client-host", "Sam");
await host.open(); host.hello();
const hostWelcome = await host.next(m => m.t === "welcome");
check("host receives welcome", hostWelcome.you === "client-host");
check("first client becomes host", hostWelcome.hostId === "client-host");

const guest = phone(code, "client-guest", "Jo");
let guestSock = guest;          // reassigned when the guest reconnects below
await guest.open(); guest.hello();
const guestWelcome = await guestSock.next(m => m.t === "welcome");
check("second client is not host", guestWelcome.hostId === "client-host");

/* --- a client id is not proof of identity on its own --- */
const impostor = phone(code, "client-host", "Mallory");
await impostor.open();
impostor.send({t:"hello", clientId:"client-host", name:"Mallory", secret:"guessed"});
const spoofRejected = await impostor.next(m => m.t === "error");
check("replaying another device's client id is refused",
  /another device/i.test(spoofRejected.error), spoofRejected.error);
check("and the impostor never gets a welcome",
  !(await impostor.next(m => m.t === "welcome", 600).then(() => true).catch(() => false)));
impostor.close();
await sleep(200);

const noSecret = phone(code, "client-host", "Mallory");
await noSecret.open();
noSecret.send({t:"hello", clientId:"client-host", name:"Mallory"});
const noSecretRejected = await noSecret.next(m => m.t === "error");
check("and omitting the secret entirely is refused too",
  /another device/i.test(noSecretRejected.error), noSecretRejected.error);
noSecret.close();
await sleep(200);

check("the real host is still the host", host.latest().hostId === "client-host");

/* --- host sets the table --- */
host.send({t:"action", action:{t:"addPlayer", name:"Sam"}});
await guestSock.next(m => m.t === "state" && m.state.players.length === 1);
host.send({t:"action", action:{t:"addPlayer", name:"Jo"}});
const seen = await guestSock.next(m => m.t === "state" && m.state.players.length === 2);
check("guest sees players the host added", seen.state.players.map(p => p.name).join(",") === "Sam,Jo");

/* --- a guest cannot do host-only things --- */
guestSock.clear();
guestSock.send({t:"action", action:{t:"addPlayer", name:"Sneaky"}});
const rejected = await guestSock.next(m => m.t === "reject");
check("guest cannot add players", /host/i.test(rejected.error), rejected.error);
check("rejection carries authoritative state", rejected.state.players.length === 2);

/* --- seats --- */
host.send({t:"claimSeat", pid:"p0"});
guestSock.send({t:"claimSeat", pid:"p1"});
await sleep(300);
const seatState = guestSock.latest();
check("seats are recorded", seatState.seats["client-host"] === "p0" && seatState.seats["client-guest"] === "p1",
  JSON.stringify(seatState.seats));

guestSock.clear();
guestSock.send({t:"claimSeat", pid:"p0"});
const seatTaken = await guestSock.next(m => m.t === "error");
check("cannot take an occupied seat", /already/i.test(seatTaken.error), seatTaken.error);

/* --- a dropped phone must not let two people share one seat --- */
const ghost = phone(code, "client-ghost", "Ghost");
await ghost.open(); ghost.hello();
await ghost.next(m => m.t === "welcome");
ghost.send({t:"claimSeat", pid:"p1"});      // guest already holds p1, so this is refused
await sleep(250);
ghost.clear();
guest.ws.close();                            // the live holder drops off
await sleep(500);
ghost.send({t:"claimSeat", pid:"p1"});      // now free, so this should succeed
await sleep(400);
const afterGhost = ghost.latest();
check("a seat freed by a dropped phone can be taken",
  afterGhost.seats["client-ghost"] === "p1", JSON.stringify(afterGhost.seats));
check("the dropped phone's stale claim is cleared",
  afterGhost.seats["client-guest"] === undefined, JSON.stringify(afterGhost.seats));
ghost.close();
await sleep(300);

/* the guest comes back and reclaims its seat */
const guest2 = phone(code, "client-guest", "Jo");
await guest2.open(); guest2.hello();
await guest2.next(m => m.t === "welcome");
guest2.send({t:"claimSeat", pid:"p1"});
await sleep(400);
check("the returning phone gets its seat back",
  guest2.latest().seats["client-guest"] === "p1", JSON.stringify(guest2.latest().seats));

/* --- a seat must follow the person, not the id --- */
host.clear();
host.send({t:"action", action:{t:"addPlayer", name:"Zed"}});
await host.next(m => m.t === "state" && m.state.players.length === 3);
host.send({t:"claimSeat", pid:"p2"});
await sleep(300);
check("the third seat is claimed", host.latest().seats["client-host"] === "p2",
  JSON.stringify(host.latest().seats));
/* Renaming is the same person under a new spelling -- the Players editor exists
   precisely to fix a typo -- so the seat must follow them. This originally
   asserted the opposite, which is what threw a renamed player out of their own
   seat and made the host's "all in" count wrong. */
host.send({t:"action", action:{t:"renamePlayer", pid:"p2", name:"Someone Else"}});
await sleep(400);
check("renaming a seated player keeps them in their seat",
  host.latest().seats["client-host"] === "p2", JSON.stringify(host.latest().seats));
host.send({t:"action", action:{t:"removePlayer", pid:"p2"}});
await sleep(300);
host.send({t:"claimSeat", pid:"p0"});
await sleep(300);

/* --- start, then each phone enters its own line --- */
guestSock = guest2;
host.send({t:"action", action:{t:"startGame", names:["Sam","Jo"]}});
await guestSock.next(m => m.t === "state" && m.state.started);

guestSock.clear();
guestSock.send({t:"action", action:{t:"setEntry", pid:"p1", entry:{nums:[3,5,7,10,11], mods:[10], x2:true, bust:false}}});
const guestEntry = await host.next(m => m.t === "state" && m.state.current.p1 && m.state.current.p1.nums.length === 5);
check("guest's own line reaches the host", guestEntry.state.current.p1.nums.join("+") === "3+5+7+10+11");

/* the rulebook's worked example: 36 -> x2 = 72 -> +10 = 82 */
const { default: Flip7Rules } = await import("./src/rules.js");
const G = Flip7Rules();
check("server-side score matches the rulebook", G.scoreOf(guestEntry.state.current.p1) === 82,
  "got " + G.scoreOf(guestEntry.state.current.p1));

guestSock.clear();
guestSock.send({t:"action", action:{t:"setEntry", pid:"p0", entry:{nums:[1], mods:[], x2:false, bust:false}}});
const notYours = await guestSock.next(m => m.t === "reject");
check("a phone cannot edit someone else's line", /your own/i.test(notYours.error), notYours.error);

/* --- the cross-player Flip 7 rule, enforced server-side --- */
host.send({t:"action", action:{t:"setEntry", pid:"p0", entry:{nums:[0,1,2,3,4,5,6], mods:[], x2:false, bust:false}}});
await guestSock.next(m => m.t === "state" && m.state.current.p0 && m.state.current.p0.nums.length === 7);
guestSock.clear();
guestSock.send({t:"action", action:{t:"setEntry", pid:"p1", entry:{nums:[2,3,4,5,6,7,8], mods:[], x2:false, bust:false}}});
const twoSevens = await guestSock.next(m => m.t === "reject");
check("server refuses a second Flip 7 in one round", /Flip 7/i.test(twoSevens.error), twoSevens.error);

/* --- submitting a line, and the host's waiting-on status --- */
guestSock.clear();
guestSock.send({t:"action", action:{t:"setEntry", pid:"p1", entry:{nums:[4,6], mods:[], x2:false, bust:false}}});
await host.next(m => m.t === "state" && m.state.current.p1 && m.state.current.p1.nums.length === 2);
guestSock.send({t:"action", action:{t:"submitEntry", pid:"p1"}});
const submitted = await host.next(m => m.t === "state" && m.state.submitted && m.state.submitted.p1 === true);
check("a submitted line is visible to the whole table", submitted.state.submitted.p1 === true);
check("the host can see who is still out",
  G.outstanding(submitted.state).map(p => p.id).join(",") === "p0",
  G.outstanding(submitted.state).map(p => p.id).join(","));

guestSock.clear();
guestSock.send({t:"action", action:{t:"submitEntry", pid:"p0"}});
const notMine = await guestSock.next(m => m.t === "reject");
check("a phone cannot submit someone else's line", /your own/i.test(notMine.error), notMine.error);

/* changing a line after submitting withdraws it, so a declared score can't move */
guestSock.send({t:"action", action:{t:"setEntry", pid:"p1", entry:{nums:[4,6,8], mods:[], x2:false, bust:false}}});
const withdrawn = await host.next(m => m.t === "state" && m.state.current.p1 && m.state.current.p1.nums.length === 3);
check("editing a submitted line withdraws it", !withdrawn.state.submitted.p1);

guestSock.send({t:"action", action:{t:"submitEntry", pid:"p1"}});
await host.next(m => m.t === "state" && m.state.submitted.p1);

/* --- only the host commits --- */
guestSock.clear();
guestSock.send({t:"action", action:{t:"commitRound"}});
const noCommit = await guestSock.next(m => m.t === "reject");
check("guest cannot commit the round", /host/i.test(noCommit.error), noCommit.error);

host.send({t:"action", action:{t:"commitRound"}});
const committed = await guestSock.next(m => m.t === "state" && m.state.rounds.length === 1);
check("host commits and everyone sees it", committed.state.rounds.length === 1);
/* p0 flipped 7: 0+1+2+3+4+5+6 = 21, +15 = 36.
   p1's line is whatever they last submitted: 4+6+8 = 18. */
check("committed scores are right", G.totalFor(committed.state, "p0") === 36 && G.totalFor(committed.state, "p1") === 18,
  "p0=" + G.totalFor(committed.state, "p0") + " p1=" + G.totalFor(committed.state, "p1"));
check("current round cleared after commit", Object.keys(committed.state.current).length === 0);
check("submissions reset for the next round", Object.keys(committed.state.submitted).length === 0,
  JSON.stringify(committed.state.submitted));

/* --- a scored round is the host's to correct, and the wire agrees ---
   Correcting history is the one permission that is neither "the host" nor "your
   own seat" as the rest of the model has it: a seat grants no claim on a round
   that is already scored, so a guest is refused even on their own line. That
   distinction only exists if the server makes it, not the interface. */
guestSock.clear();
guestSock.send({t:"action", action:{t:"editRound", index:0}});
const noEdit = await guestSock.next(m => m.t === "reject");
check("a guest cannot step into a scored round", /host/i.test(noEdit.error), noEdit.error);

host.send({t:"action", action:{t:"editRound", index:0}});
const opened = await guestSock.next(m => m.t === "state" && m.state.editing === 0);
check("the host can, and the whole table is told", opened.state.editing === 0);

guestSock.clear();
guestSock.send({t:"action", action:{t:"setEntry", pid:"p1", entry:{nums:[2], mods:[], x2:false, bust:false}}});
const noFix = await guestSock.next(m => m.t === "reject");
check("and cannot correct even their own line inside it", /host/i.test(noFix.error), noFix.error);

host.send({t:"action", action:{t:"setEntry", pid:"p1", entry:{nums:[4,6,8], mods:[2], x2:false, bust:false}}});
const corrected = await guestSock.next(m =>
  m.t === "state" && m.state.rounds[0] && m.state.rounds[0].p1.mods.length === 1);
check("the host's correction lands in the scored round",
  G.totalFor(corrected.state, "p1") === 20, String(G.totalFor(corrected.state, "p1")));
check("and the round being entered is left alone",
  Object.keys(corrected.state.current).length === 0, JSON.stringify(corrected.state.current));

host.send({t:"action", action:{t:"closeEdit"}});
const reopened = await guestSock.next(m => m.t === "state" && m.state.editing === null);
check("closing it returns the whole table to the live round", reopened.state.editing === null);

/* --- a rename is the same person under a new spelling, not a new occupant --- */
host.clear();
host.send({t:"action", action:{t:"renamePlayer", pid:"p0", name:"Samuel"}});
await host.next(m => m.t === "state" && m.state.players.some(p => p.name === "Samuel"));
await sleep(250);
check("renaming a seated player keeps them in their seat",
  host.latest().seats["client-host"] === "p0", JSON.stringify(host.latest().seats));
host.send({t:"action", action:{t:"renamePlayer", pid:"p0", name:"Sam"}});
await host.next(m => m.t === "state" && m.state.players.some(p => p.name === "Sam"));
await sleep(200);
check("and renaming back keeps it too",
  host.latest().seats["client-host"] === "p0", JSON.stringify(host.latest().seats));

/* --- a bare hello must not create a binding, or the map could be filled --- */
for(let i = 0; i < 5; i++){
  const junk = phone(code, "junk-" + i, "Junk");
  await junk.open();
  junk.send({t:"hello", clientId:"junk-" + i, name:"Junk", secret:"junk-secret-" + i});
  await junk.next(m => m.t === "welcome");
  junk.close();
}
await sleep(400);
/* A spectator that never took a role can be impersonated -- that is fine, there
   is nothing to steal -- but it must not have consumed storage either. */
const reuse = phone(code, "junk-0", "Someone else");
await reuse.open();
reuse.send({t:"hello", clientId:"junk-0", name:"Someone else", secret:"different"});
const reuseOk = await reuse.next(m => m.t === "welcome", 2000).then(() => true).catch(() => false);
check("a spectator id is not bound, so the auth map cannot be filled", reuseOk === true);
reuse.close();
await sleep(200);
check("but the host binding still holds", host.latest().hostId === "client-host");

/* --- the host role must never strand the table --- */
host.clear();
host.send({t:"passHost", to:"client-guest"});
const passed = await guestSock.next(m => m.t === "state" && m.hostId === "client-guest");
check("the host can hand the role over", passed.hostId === "client-guest");
check("a non-host cannot grab it back",
  (host.send({t:"passHost", to:"client-host"}), true));
const grabbed = await host.next(m => m.t === "error");
check("passing host is refused for non-hosts", /only the host/i.test(grabbed.error), grabbed.error);

guestSock.send({t:"passHost", to:"client-host"});
await host.next(m => m.t === "state" && m.hostId === "client-host");
check("and back again", true);

check("the room reports who is connected, with names",
  Array.isArray(host.latest().people) && host.latest().people.some(p => p.name === "Jo"),
  JSON.stringify(host.latest().people));

/* --- a host who never comes back must be replaced without anyone acting ---
   This is the bug that stranded a table through two code reviews: promotion ran
   only when some message arrived, and a table waiting on the host to score
   sends nothing at all. What stood here asserted a proxy -- that the close was
   noticed -- and reasoned that "promotion itself is exercised by the passHost
   tests", which is a different code path entirely. That assertion passed with
   promotion deleted outright. So this waits the real grace period out and
   asserts the outcome: a different phone is host, and nobody sent a thing. */
const grace = Number(health.timing && health.timing.HOST_GRACE_MS) || 0;
const slack = Number(health.timing && health.timing.slack) || 0;
let promoRoom = null;
if(grace > 10000){
  skip("a dead host is replaced with nobody sending anything",
    `HOST_GRACE_MS is ${grace}ms, too long to wait out. Restart the relay with a ` +
    "compressed clock:\n        npx wrangler dev --port 8787 --local --var HOST_GRACE_MS:1500");
} else {
  const secondRes = await fetch(BASE + "/api/rooms", {method:"POST"});
  if(secondRes.status === 429){
    /* This test needs a second room and creation is capped at 3/min per IP, so
       a re-run inside the minute cannot have one. That is the limiter working,
       not the relay breaking, and it must not read as either a pass or a bug. */
    skip("a dead host is replaced with nobody sending anything",
      "room creation is rate limited right now, and this test needs its own room.\n" +
      "        Wait a minute and re-run, or restart `wrangler dev` to reset the local counter.");
  } else {
    const second = await secondRes.json();
    promoRoom = second.code;
    const dying = phone(second.code, "dying-host", "Alice");
    await dying.open(); dying.hello();
    const first = await dying.next(m => m.t === "welcome");
    check("the first phone into a room hosts it", first.hostId === "dying-host", first.hostId);

    const bob = phone(second.code, "still-here", "Bob");
    await bob.open(); bob.hello();
    await bob.next(m => m.t === "welcome");
    const carol = phone(second.code, "also-here", "Carol");
    await carol.open(); carol.hello();
    await carol.next(m => m.t === "welcome");

    bob.clear(); carol.clear();
    dying.close();
    /* Not one message is sent by anybody between here and the assertion. */
    const waitFor = grace + slack + 4000;
    const promoted = await bob
      .next(m => (m.t === "state" || m.t === "welcome") && m.hostId && m.hostId !== "dying-host", waitFor)
      .catch(() => null);
    check("a dead host is replaced with nobody sending anything",
      !!promoted, `nothing arrived in ${waitFor}ms`);
    check("the role lands on a phone that is actually present",
      !!promoted && ["still-here", "also-here"].includes(promoted.hostId),
      promoted && promoted.hostId);
    /* Carol's socket is a separate delivery. Reading her inbox the instant bob's
       promise resolves is a race: bob's handler resolving is a microtask, and
       carol's message event is a whole task that may not have run yet. Wait for
       her copy instead of whatever happens to be sitting there. */
    const carolSaw = promoted
      ? await carol.next(m => m.hostId === promoted.hostId, 3000).catch(() => null)
      : null;
    check("every phone still connected is told who the new host is",
      !!carolSaw, promoted ? "carol never saw " + promoted.hostId : "nobody was promoted");

    bob.close(); carol.close();
    await sleep(200);
  }
}

/* --- reconnect keeps the host role and the seat ---
   The other half of promotion: a phone that backgrounds itself and comes back
   inside the grace must keep what it had. With the compressed clock the timer
   is genuinely running while this happens, so the window is really being
   tested rather than trivially cleared by a 90-second grace. */
host.close();
await sleep(400);
const hostAgain = phone(code, "client-host", "Sam");
await hostAgain.open(); hostAgain.hello();
const back = await hostAgain.next(m => m.t === "welcome");
check("reconnecting keeps the host role", back.hostId === "client-host");
check("reconnecting keeps the seat", back.seats["client-host"] === "p0");
check("state survived the reconnect", back.state.rounds.length === 1);

/* --- room info, which the homepage uses to offer a rejoin --- */
const infoMine = await (await fetch(BASE + `/api/rooms/${code}/info?client=client-host`)).json();
check("info says the room is alive", infoMine.exists === true && infoMine.started === true,
  JSON.stringify(infoMine));
check("info tells a returning device what it was", infoMine.you && infoMine.you.seat === "p0",
  JSON.stringify(infoMine.you));
check("info reports the round it is up to", infoMine.rounds === 1, "rounds=" + infoMine.rounds);

const infoStranger = await (await fetch(BASE + `/api/rooms/${code}/info?client=someone-else`)).json();
check("a stranger probing a code learns nothing personal", infoStranger.you === null,
  JSON.stringify(infoStranger.you));
check("but can still see the room exists", infoStranger.exists === true);

const infoDead = await (await fetch(BASE + "/api/rooms/ZZZZ/info?client=x")).json();
check("an unused code reports not-exists rather than creating one", infoDead.exists === false,
  JSON.stringify(infoDead));

/* --- aggregate usage counters --- */
const stats = await (await fetch(BASE + "/api/stats")).json();
check("stats counts rooms created", stats.roomsCreated >= 1, JSON.stringify(stats));
check("stats counts rounds scored", stats.roundsScored >= 1, JSON.stringify(stats));
check("stats counts this room as live", stats.liveRooms >= 1, JSON.stringify(stats));
check("stats exposes no room codes or names",
  !JSON.stringify(stats).includes(code) &&
  (!promoRoom || !JSON.stringify(stats).includes(promoRoom)) &&
  stats.rooms === undefined && stats.players === undefined,
  JSON.stringify(stats));
check("stats says plainly what it does not record",
  typeof stats.note === "string" && /no names|identifying/i.test(stats.note));

hostAgain.close(); guestSock.close();
await sleep(200);

console.log(`\n${pass} passed, ${fail} failed` + (skipped ? `, ${skipped} SKIPPED -- see above` : "") + "\n");
/* 1 = the relay is wrong. 2 = the suite could not run something, so this is not
   a green run either. 0 only when everything actually ran and passed. */
process.exit(fail ? 1 : skipped ? 2 : 0);
