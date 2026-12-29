/* Flip 7 rules core.
 *
 * Pure logic: no DOM, no storage, no network, no clock, no randomness. The
 * browser concatenates this file directly; build.sh also emits an ESM copy for
 * the Cloudflare Worker, so the server validates rounds with exactly the same
 * code the client scores them with.
 *
 * Determinism matters here. applyAction() runs on both sides — optimistically
 * in the browser, authoritatively on the server — so anything time- or
 * random-dependent would let the two disagree.
 */
function Flip7Rules(){
  "use strict";

  var NUM_WORDS = ["ZERO","ONE","TWO","THREE","FOUR","FIVE","SIX","SEVEN","EIGHT","NINE","TEN","ELEVEN","TWELVE"];
  var MODS = [2,4,6,8,10];
  var FLIP7_BONUS = 15;

  /* n copies of card n, plus a single 0. */
  function copiesOf(n){ return n === 0 ? 1 : n; }

  var ACTIONS = [{name:"Freeze", count:3}, {name:"Flip Three", count:3}, {name:"Second Chance", count:3}];
  var DECK_SIZE = (function(){
    var t = 0;
    for(var n = 0; n <= 12; n++) t += copiesOf(n);
    ACTIONS.forEach(function(a){ t += a.count; });
    return t + MODS.length + 1;
  })();

  /* ---------- entries ---------- */
  function blankEntry(){ return {nums:[], mods:[], x2:false, bust:false}; }
  function isEmpty(e){ return !e || (!e.bust && e.nums.length === 0 && e.mods.length === 0 && !e.x2); }
  function sum(a){ return a.reduce(function(x, y){ return x + y; }, 0); }

  /* ---------- scoring, in the rulebook's order ---------- */
  function scoreOf(e){
    if(!e || e.bust) return 0;                    // bust scores nothing
    var base = sum(e.nums);                       // 1. add the number cards
    if(e.x2) base = base * 2;                     // 2. double them if the x2 card is out
    base += sum(e.mods);                          // 3. then add the +2..+10 bonuses
    if(e.nums.length === 7) base += FLIP7_BONUS;  // 4. Flip 7 (after, so never doubled)
    return base;
  }
  function totalFor(state, pid){
    var t = 0;
    state.rounds.forEach(function(r){ t += scoreOf(r[pid]); });
    return t;
  }
  function tapeSteps(e){
    var steps = [];
    var s = sum(e.nums);
    steps.push({expr: e.nums.length ? e.nums.join(" + ") : "no number cards", val:s, kind:"nums"});
    var run = s;
    if(e.x2){ run = s * 2; steps.push({expr:"× 2", val:run, kind:"x2"}); }
    var m = sum(e.mods);
    if(m){ run += m; steps.push({expr:"+ " + m, val:run, kind:"mod"}); }
    if(e.nums.length === 7){ run += FLIP7_BONUS; steps.push({expr:"+ 15 Flip 7", val:run, kind:"flip7"}); }
    return steps;
  }

  /* ---------- states the rules make impossible ---------- */

  /* A busted line stops at six: the seventh unique card ends the round before a
     duplicate can turn up. */
  function numCap(e){ return e.bust ? 6 : 7; }

  /* The round the table is looking at: normally the one being entered, or a
     scored one the host has stepped back into. Every cross-player rule below
     asks this rather than reading `current` directly -- a check that always
     looked at the live round would answer about round 8 while you were editing
     round 5, which is the whole reason editing in place exists. */
  function openRound(state){
    if(!state) return {};
    if(state.editing == null) return state.current || {};
    return (state.rounds && state.rounds[state.editing]) || {};
  }

  /* A Flip 7 ends the round instantly and cards are flipped one at a time, so
     only one player per round can hold seven. */
  function flip7Holder(state, exceptId){
    var round = openRound(state);
    for(var i = 0; i < state.players.length; i++){
      var p = state.players[i];
      if(p.id === exceptId) continue;
      var e = round[p.id];
      if(e && !e.bust && e.nums.length === 7) return p;
    }
    return null;
  }

  function roundConflicts(state){
    var out = [], numCount = {}, modCount = {}, x2Count = 0;
    var round = openRound(state);

    var sevens = state.players.filter(function(p){
      var e = round[p.id];
      return e && !e.bust && e.nums.length === 7;
    });
    if(sevens.length > 1){
      out.push(sevens.map(function(p){ return p.name; }).join(" and ") +
        " both have seven number cards. A Flip 7 ends the round immediately, so only one player can reach it.");
    }

    state.players.forEach(function(p){
      var e = round[p.id];
      if(!e) return;
      e.nums.forEach(function(n){ numCount[n] = (numCount[n] || 0) + 1; });
      e.mods.forEach(function(m){ modCount[m] = (modCount[m] || 0) + 1; });
      if(e.x2) x2Count++;
    });
    Object.keys(numCount).map(Number).sort(function(a, b){ return a - b; }).forEach(function(n){
      var have = numCount[n], copies = copiesOf(n);
      if(have > copies){
        out.push("The " + n + " card is in front of " + have + " players, but the deck holds " +
          (copies === 1 ? "only one." : "just " + copies + "."));
      }
    });
    MODS.forEach(function(m){
      if((modCount[m] || 0) > 1){
        out.push("The +" + m + " card is in front of " + modCount[m] + " players — there's only one in the deck.");
      }
    });
    if(x2Count > 1){
      out.push("The ×2 card is in front of " + x2Count + " players — there's only one in the deck.");
    }
    return out;
  }

  /* ---------- shared state ---------- */

  /* Only what every device must agree on. Per-device view preferences (which
     scoring mode, which board is folded, whose turn it is to hold the phone)
     stay local and are deliberately not in here. */
  function newGame(){
    return {
      started:false,
      gameId:null,      // stamped when a game starts, so finished games archive once
      target:200,
      players:[],
      nextPid:0,
      rounds:[],
      current:{},
      editing:null,     // index into rounds while a scored round is being edited
      submitted:{},     // pid -> true once that player says their line is final
      dismissedWin:false
    };
  }

  /* Repair anything repairable, reject only what cannot be a game. Used on
     stored saves in the browser and on every inbound payload on the server. */
  function normalize(s){
    if(!s || typeof s !== "object" || !Array.isArray(s.players)) return null;
    for(var i = 0; i < s.players.length; i++){
      var p = s.players[i];
      if(!p || typeof p.id !== "string" || typeof p.name !== "string") return null;
    }
    if(!Array.isArray(s.rounds)) s.rounds = [];
    if(typeof s.target !== "number" || !isFinite(s.target) || s.target < 1) s.target = 200;
    if(typeof s.nextPid !== "number" || !isFinite(s.nextPid) || s.nextPid < 0) s.nextPid = s.players.length;
    s.started = !!s.started && s.players.length > 0;
    s.gameId = typeof s.gameId === "string" ? s.gameId.slice(0, 40) : null;
    s.dismissedWin = !!s.dismissedWin;
    s.rounds = s.rounds.map(scrubRound);
    s.current = scrubRound(s.current);
    /* An index that no longer names a round means the live round, not a crash
       waiting to be dereferenced. */
    var ed = typeof s.editing === "number" && isFinite(s.editing) ? Math.floor(s.editing) : null;
    s.editing = (ed != null && ed >= 0 && ed < s.rounds.length) ? ed : null;
    if(!s.submitted || typeof s.submitted !== "object") s.submitted = {};
    else {
      var live = {};
      s.players.forEach(function(p){ if(s.submitted[p.id]) live[p.id] = true; });
      s.submitted = live;
    }
    return s;
  }
  function scrubRound(r){
    var out = {};
    if(!r || typeof r !== "object") return out;
    Object.keys(r).forEach(function(k){ out[k] = scrubEntry(r[k]); });
    return out;
  }
  function scrubEntry(e){
    var b = blankEntry();
    if(!e || typeof e !== "object") return b;
    if(Array.isArray(e.nums)){
      b.nums = e.nums
        .filter(function(n){ return typeof n === "number" && n >= 0 && n <= 12 && n === Math.floor(n); })
        .filter(function(n, i, a){ return a.indexOf(n) === i; })
        .slice(0, 7)
        .sort(function(x, y){ return x - y; });
    }
    if(Array.isArray(e.mods)){
      b.mods = e.mods
        .filter(function(m){ return MODS.indexOf(m) >= 0; })
        .filter(function(m, i, a){ return a.indexOf(m) === i; });
    }
    b.x2 = !!e.x2;
    b.bust = !!e.bust;
    var lv = scrubLive(e.live, b);
    if(lv) b.live = lv;
    return b;
  }

  /* Live mode: the cards a line was dealt that don't score, recorded as they
     come out so the table can see the odds. Absent on a line entered the
     end-of-round way. Every number named here must be one the line holds:
       bustOn  the number whose duplicate busted it (so bust is true)
       sc      1 while an unused Second Chance sits in front of the player
       scUsed  numbers a Second Chance absorbed -- that duplicate and the
               Second Chance both went to the discard
       freeze  1 once frozen; flip3 Flip Three cards received; f3left how many
               forced flips are still to come
       f3on    the cards that used one of those flips, so taking a mis-tap
               off gives its flip back (live.js names them). */
  function scrubLive(v, b){
    if(!v || typeof v !== "object") return null;
    function count(x, max){ x = Math.floor(Number(x)); return x > 0 ? Math.min(x, max) : 0; }
    var held = function(n){ return b.nums.indexOf(n) >= 0; };
    var out = {
      bustOn: b.bust && held(v.bustOn) ? v.bustOn : null,
      sc: count(v.sc, 1),
      scUsed: (Array.isArray(v.scUsed) ? v.scUsed : []).filter(held).slice(0, 3),
      freeze: count(v.freeze, 1),
      flip3: count(v.flip3, 3),
      f3left: count(v.f3left, 9),
      f3on: (Array.isArray(v.f3on) ? v.f3on : []).filter(function(k){
        return typeof k === "string" && /^([nsm]\d{1,2}|x2|bust|freeze|sc|flip3)$/.test(k);
      }).slice(0, 9)
    };
    if(out.sc + out.scUsed.length > 3) out.sc = 0;
    return out;
  }

  /* Players the host is still waiting on.
     `awaited` is the set of seats actually held by another live phone. Anyone
     else -- a player whose scores the host is entering, or whose phone has gone
     -- cannot submit even in principle, so waiting on them would mean waiting
     forever. Pass null to consider every player, which is what the pure rules
     tests do. */
  function outstanding(state, awaited){
    return state.players.filter(function(p){
      if(awaited && awaited.indexOf(p.id) < 0) return false;
      return !state.submitted[p.id];
    });
  }

  function clone(s){ return JSON.parse(JSON.stringify(s)); }
  function cleanName(n, fallback){
    n = typeof n === "string" ? n.trim().slice(0, 18) : "";
    return n || fallback;
  }

  /* ---------- the reducer ---------- */

  /* actor: {isHost:bool, seat:playerId|null}. Returns {ok, state} or {ok:false, error}.
     Never mutates the state it is given. */
  function applyAction(state, action, actor){
    if(!action || typeof action.t !== "string") return fail("Unrecognised action.");
    actor = actor || {isHost:true, seat:null};
    var host = !!actor.isHost;
    var s = clone(state);

    function fail(msg){ return {ok:false, error:msg}; }
    function ok(){ return {ok:true, state:s}; }
    function hostOnly(){ return host ? null : fail("Only the host can do that."); }
    function findPlayer(pid){
      for(var i = 0; i < s.players.length; i++) if(s.players[i].id === pid) return s.players[i];
      return null;
    }

    switch(action.t){

      /* Builds a roster from names. Only for a table that has none yet -- the
         solo setup screen. It mints ids, so it must never be used on a roster
         whose ids other devices are already holding as seats. */
      case "startGame": {
        var g = hostOnly(); if(g) return g;
        var names = Array.isArray(action.names) ? action.names : [];
        if(names.length < 1) return fail("Add at least one player first.");
        s.players = names.slice(0, 12).map(function(n, i){
          return {id:"p" + i, name:cleanName(n, "Player " + (i + 1))};
        });
        s.nextPid = s.players.length;
        s.rounds = [];
        s.current = {};
        s.editing = null;
        s.submitted = {};
        s.started = true;
        s.dismissedWin = false;
        if(typeof action.gameId === "string") s.gameId = action.gameId.slice(0, 40);
        return ok();
      }

      /* Starts play on the roster as it already stands. The networked lobby uses
         this: ids stay exactly as they were when phones claimed their seats.
         Re-minting them there silently moved every seat onto the wrong player. */
      case "beginGame": {
        var gb = hostOnly(); if(gb) return gb;
        if(!s.players.length) return fail("Add at least one player first.");
        s.rounds = [];
        s.current = {};
        s.editing = null;
        s.submitted = {};
        s.started = true;
        s.dismissedWin = false;
        if(typeof action.gameId === "string") s.gameId = action.gameId.slice(0, 40);
        return ok();
      }

      case "addPlayer": {
        var g2 = hostOnly(); if(g2) return g2;
        if(s.players.length >= 12) return fail("That's the maximum of 12 players.");
        var id = "p" + s.nextPid;
        s.nextPid++;
        s.players.push({id:id, name:cleanName(action.name, "Player " + s.players.length)});
        return ok();
      }

      case "removePlayer": {
        var g3 = hostOnly(); if(g3) return g3;
        if(!findPlayer(action.pid)) return fail("No such player.");
        s.players = s.players.filter(function(p){ return p.id !== action.pid; });
        delete s.current[action.pid];
        s.rounds.forEach(function(r){ delete r[action.pid]; });
        return ok();
      }

      case "renamePlayer": {
        if(!host && actor.seat !== action.pid) return fail("You can only rename yourself.");
        var pr = findPlayer(action.pid);
        if(!pr) return fail("No such player.");
        pr.name = cleanName(action.name, pr.name);
        return ok();
      }

      case "setEntry": {
        if(!host && actor.seat !== action.pid) return fail("You can only change your own cards.");
        if(!findPlayer(action.pid)) return fail("No such player.");
        var entry = scrubEntry(action.entry);

        /* A scored round is the host's to correct: it is not anybody's live
           hand any more, and a guest editing history has no seat to check. */
        if(s.editing != null && !host) return fail("Only the host can edit a scored round.");
        var into = s.editing == null ? s.current : s.rounds[s.editing];
        if(!into) return fail("That round is no longer there.");

        /* Re-check the cross-player rule against everyone else's committed
           lines, so a race between two phones can't produce two Flip 7s. */
        if(!entry.bust && entry.nums.length === 7){
          var holder = flip7Holder(s, action.pid);
          if(holder) return fail(holder.name + " already has the Flip 7 this round.");
        }
        if(entry.bust && entry.nums.length > 6) entry.nums = entry.nums.slice(0, 6);
        into[action.pid] = entry;
        /* Submissions are about the live round only, so correcting history
           leaves them alone. */
        if(s.editing == null) delete s.submitted[action.pid];   // changing a line withdraws it
        return ok();
      }

      case "submitEntry": {
        if(!host && actor.seat !== action.pid) return fail("You can only submit your own line.");
        if(!findPlayer(action.pid)) return fail("No such player.");
        s.submitted[action.pid] = true;
        return ok();
      }

      case "withdrawEntry": {
        if(!host && actor.seat !== action.pid) return fail("You can only withdraw your own line.");
        if(!findPlayer(action.pid)) return fail("No such player.");
        delete s.submitted[action.pid];
        return ok();
      }

      case "commitRound": {
        var g4 = hostOnly(); if(g4) return g4;
        if(!s.started) return fail("The game hasn't started.");
        if(s.editing != null) return fail("Finish editing round " + (s.editing + 1) + " first.");
        /* A round where everyone scored nothing is perfectly legal -- everybody
           busts, or gets frozen before drawing a number. So an empty round is
           only refused as a likely accident, and `force` says otherwise. A
           submitted blank line is already a deliberate answer. */
        var any = s.players.some(function(p){
          return !isEmpty(s.current[p.id]) || s.submitted[p.id];
        });
        if(!any && !action.force) return fail("Nobody has entered any cards yet.");
        var round = {};
        s.players.forEach(function(p){
          var e = s.current[p.id] || blankEntry();
          round[p.id] = {nums:e.nums.slice(), mods:e.mods.slice(), x2:e.x2, bust:e.bust};
          if(e.live) round[p.id].live = clone(e.live);
        });
        s.rounds.push(round);
        s.current = {};
        s.submitted = {};
        return ok();
      }

      /* Step into a scored round to correct it. Deliberately touches nothing
         else: the round being entered stays exactly where it was, which is what
         undo used to destroy on its way to the same place. */
      case "editRound": {
        var g5 = hostOnly(); if(g5) return g5;
        var idx = Math.floor(Number(action.index));
        if(!(idx >= 0 && idx < s.rounds.length)) return fail("There's no such round to edit.");
        s.editing = idx;
        return ok();
      }

      case "closeEdit": {
        var g9 = hostOnly(); if(g9) return g9;
        s.editing = null;
        return ok();
      }

      /* Removing a round outright -- scored one by accident, or the table
         agreed it never happened. The rounds after it shift down a number,
         so the pointer has to shift with them. */
      case "deleteRound": {
        var g5b = hostOnly(); if(g5b) return g5b;
        var del = Math.floor(Number(action.index));
        if(!(del >= 0 && del < s.rounds.length)) return fail("There's no such round to delete.");
        s.rounds.splice(del, 1);
        if(s.editing != null){
          if(s.editing === del) s.editing = null;
          else if(s.editing > del) s.editing--;
        }
        return ok();
      }

      case "setTarget": {
        var g6 = hostOnly(); if(g6) return g6;
        var t = parseInt(action.target, 10);
        if(!(t > 0)) return fail("The target has to be a positive number.");
        s.target = t;
        return ok();
      }

      case "dismissWin": {
        var g7 = hostOnly(); if(g7) return g7;
        s.dismissedWin = true;
        return ok();
      }

      case "newGame": {
        var g8 = hostOnly(); if(g8) return g8;
        /* Carry the player objects across untouched. Rebuilding them from names
           would renumber the ids and detach every seat. */
        var keep = s.players.map(function(p){ return {id:p.id, name:p.name}; });
        var target = s.target, nextPid = s.nextPid;
        s = newGame();
        s.target = target;
        s.players = keep;
        s.nextPid = nextPid;
        s.started = keep.length > 0;
        if(typeof action.gameId === "string") s.gameId = action.gameId.slice(0, 40);
        return ok();
      }

      default:
        return fail("Unrecognised action.");
    }
  }

  return {
    NUM_WORDS:NUM_WORDS, MODS:MODS, FLIP7_BONUS:FLIP7_BONUS, ACTIONS:ACTIONS, DECK_SIZE:DECK_SIZE,
    copiesOf:copiesOf, blankEntry:blankEntry, isEmpty:isEmpty, sum:sum,
    scoreOf:scoreOf, totalFor:totalFor, tapeSteps:tapeSteps,
    numCap:numCap, openRound:openRound, flip7Holder:flip7Holder, roundConflicts:roundConflicts,
    outstanding:outstanding,
    newGame:newGame, normalize:normalize, scrubRound:scrubRound, scrubEntry:scrubEntry,
    applyAction:applyAction, clone:clone, cleanName:cleanName
  };
}
