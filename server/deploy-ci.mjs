/* Deploys the relay from CI, so the live one always runs the rules in this repo.
 *
 *   node deploy-ci.mjs            (GitLab CI's deploy-relay job, on main only)
 *
 * The app and the relay share the rules, but CI used to publish only the app. By
 * December 2026 the live relay was four months behind it, and quietly threw away
 * the half of every line it had never heard of. So the relay now reports a
 * fingerprint of the code it runs, and every merge compares it with the repo's:
 * the same, and nothing is deployed (a deploy drops every phone's connection for
 * a moment); different, and this deploys, then waits until the live relay reports
 * the new one. It fails if that never happens.
 *
 * The token comes from a key file on the runner, never the repo or a CI variable:
 *   DEPLOY_KEYS_DIR     the folder
 *   RELAY_KEY_FILE      the file in it, with CLOUDFLARE_API_TOKEN=... and
 *                       CLOUDFLARE_ACCOUNT_ID=... lines
 * It goes into wrangler's environment only: not a command line, not the log.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SERVER = dirname(fileURLToPath(import.meta.url));

/* What the relay is made of. CRs are dropped, as build.sh does, so a Windows
   working copy and a Linux runner agree. */
export function fingerprint(dir = SERVER){
  const files = ["wrangler.jsonc", ...readdirSync(join(dir, "src")).sort().map(f => "src/" + f)];
  const h = createHash("sha256");
  for(const f of files) h.update(f + "\0" + readFileSync(join(dir, f), "utf8").replace(/\r/g, "") + "\0");
  return h.digest("hex").slice(0, 16);
}

/* key=value lines; comments, blank lines and surrounding quotes dropped. */
export function keyValues(text){
  const kv = {};
  for(const line of text.split(/\r?\n/)){
    const m = /^\s*([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if(m) kv[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return kv;
}

export function relayUrl(config){
  const line = config.split(/\r?\n/).map(l => l.trim()).find(l => l && !l.startsWith("#"));
  return (line || "").replace(/\/+$/, "");
}

async function liveBuild(url){
  const r = await fetch(url + "/api/health?t=" + Date.now(),
    {headers: {"cache-control": "no-cache"}, signal: AbortSignal.timeout(10000)});
  const body = await r.json();
  if(!r.ok || !body.ok) throw new Error("health answered HTTP " + r.status);
  return body.build || null;
}

function fail(msg){ console.error("FAILED: " + msg); process.exit(1); }

async function main(){
  const url = process.env.RELAY_URL || relayUrl(readFileSync(join(SERVER, "..", "relay.config"), "utf8"));
  if(!/^https?:\/\//.test(url)) fail("no relay address in relay.config");
  const want = fingerprint();

  let live = null;
  try { live = await liveBuild(url); }
  catch(e){ console.log("The live relay didn't answer (" + e.message + "), so this deploys."); }
  console.log("repo " + want + ", live " + (live || "unknown"));
  if(live === want){ console.log("OK: the live relay already runs this code; nothing to deploy."); return; }

  const file = join(process.env.DEPLOY_KEYS_DIR || fail("DEPLOY_KEYS_DIR is not set: this runs only on the deploy runner"),
    process.env.RELAY_KEY_FILE || "cloudflare");
  if(!existsSync(file)) fail("no key file " + file);
  const kv = keyValues(readFileSync(file, "utf8"));
  const env = {...process.env, WRANGLER_SEND_METRICS: "false", CI: "true"};
  for(const k of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) env[k] = kv[k] || fail("the key file has no " + k);

  const wrangler = process.env.RELAY_WRANGLER || join(SERVER, "node_modules", "wrangler", "bin", "wrangler.js");
  const r = spawnSync(process.execPath, [wrangler, "deploy", "--var", "BUILD:" + want,
    "--message", "CI " + (process.env.CI_COMMIT_SHORT_SHA || "local")], {cwd: SERVER, env, stdio: ["ignore", "inherit", "inherit"]});
  if(r.status !== 0) fail("wrangler deploy exited " + r.status);

  /* Cloudflare rolls a version out over about a minute, and until then the old
     one answers some requests. So one good answer proves little: STEADY in a row
     says the old one has gone. */
  const STEADY = 10, gap = Number(process.env.RELAY_GAP_MS || 1500);
  const end = Date.now() + Number(process.env.RELAY_WAIT_MS || 180000);
  let other = "nothing", row = 0;
  while(Date.now() < end){
    let seen;
    try { seen = (await liveBuild(url)) || "no build"; } catch(e){ seen = e.message; }
    if(seen === want) row++; else { row = 0; other = seen; }
    if(row === STEADY){ console.log("OK: the live relay runs " + want + ", " + STEADY + " answers in a row."); return; }
    await new Promise(ok => setTimeout(ok, gap));
  }
  fail("the live relay still reports " + other + " at times, not " + want);
}

if(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
