/* Tests deploy-ci.mjs against a stand-in relay and a stand-in wrangler: when it
 * deploys, when it doesn't, that it notices a deploy that didn't take, and that
 * the token never reaches a command line or the log.
 *
 * Run with `node server/test-deploy.mjs`. Needs no network and no wrangler.
 */
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fingerprint, keyValues, relayUrl } from "./deploy-ci.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
function check(label, cond, detail){
  if(cond){ pass++; console.log("  PASS  " + label); }
  else { fail++; console.log("  FAIL  " + label + (detail ? "  -> " + detail : "")); }
}

const box = mkdtempSync(join(tmpdir(), "relay-deploy-"));
try {
  const copy = join(box, "server");
  mkdirSync(copy);
  cpSync(join(HERE, "src"), join(copy, "src"), {recursive: true});
  cpSync(join(HERE, "wrangler.jsonc"), join(copy, "wrangler.jsonc"));
  const want = fingerprint();
  check("a copy of the relay has the same fingerprint", fingerprint(copy) === want);
  const rules = join(copy, "src", "rules.js"), text = readFileSync(rules, "utf8").replace(/\r/g, "");
  writeFileSync(rules, text.replace(/\n/g, "\r\n"));
  check("Windows line endings don't change it", fingerprint(copy) === want);
  writeFileSync(rules, text + "\n// one more rule\n");
  check("a change to the rules does", fingerprint(copy) !== want);

  const kv = keyValues("# a note\r\nCLOUDFLARE_API_TOKEN=abc=1\r\nCLOUDFLARE_TOKEN_NAME=\"a name\"\n\n");
  check("key files read with comments, quotes and an = in a value",
    kv.CLOUDFLARE_API_TOKEN === "abc=1" && kv.CLOUDFLARE_TOKEN_NAME === "a name" && Object.keys(kv).length === 2);
  check("the relay's address is relay.config's first line that isn't a comment",
    relayUrl("# x\n\nhttps://a.example/ \n") === "https://a.example");

  /* The stand-in relay reports whatever build is in this file, and the stand-in
     wrangler writes there the BUILD it was told to deploy (or doesn't). */
  const build = join(box, "build"), args = join(box, "args");
  /* Cloudflare rolls a version out over about a minute, and the old one goes on
     answering some requests: `lagging` is how many of the next few it answers. */
  let lagging = 0, asked = 0;
  const relay = createServer((q, r) => {
    r.setHeader("content-type", "application/json");
    const old = ++asked % 2 === 0 && lagging-- > 0;
    r.end(JSON.stringify({ok: true, build: existsSync(build) && !old ? readFileSync(build, "utf8") : undefined}));
  });
  await new Promise(ok => relay.listen(0, "127.0.0.1", ok));
  const stub = join(box, "wrangler.mjs");
  writeFileSync(stub, `import { writeFileSync } from "node:fs";
    const a = process.argv.slice(2);
    writeFileSync(process.env.T_ARGS, JSON.stringify({args: a, token: process.env.CLOUDFLARE_API_TOKEN === "made-up-token"}));
    if(process.env.T_MODE === "breaks") process.exit(7);
    if(process.env.T_MODE !== "stale") writeFileSync(process.env.T_BUILD, a[a.indexOf("--var") + 1].replace("BUILD:", ""));`);
  writeFileSync(join(box, "cloudflare"), "CLOUDFLARE_API_TOKEN=made-up-token\nCLOUDFLARE_ACCOUNT_ID=made-up-account\n");
  const run = (mode, env = {}) => new Promise(done => {
    rmSync(args, {force: true});
    const p = spawn(process.execPath, [join(HERE, "deploy-ci.mjs")], {env: {...process.env, DEPLOY_KEYS_DIR: box, RELAY_KEY_FILE: "",
      RELAY_URL: "http://127.0.0.1:" + relay.address().port, RELAY_WRANGLER: stub, RELAY_WAIT_MS: "3000", RELAY_GAP_MS: "20",
      T_ARGS: args, T_BUILD: build, T_MODE: mode, ...env}});
    let out = "";
    p.stdout.on("data", d => { out += d; }); p.stderr.on("data", d => { out += d; });
    p.on("close", code => done({code, out, ran: existsSync(args) ? JSON.parse(readFileSync(args, "utf8")) : null}));
  });

  let r = await run("works");
  check("a relay that reports no build is deployed", r.code === 0 && r.ran && r.ran.args.includes("BUILD:" + want), r.out);
  check("wrangler gets the token in its environment, not its arguments or the log",
    r.ran && r.ran.token && !JSON.stringify(r.ran.args).includes("made-up") && !r.out.includes("made-up"));
  r = await run("works");
  check("one already running this code is left alone", r.code === 0 && !r.ran && /nothing to deploy/.test(r.out), r.out);
  writeFileSync(build, "an-older-build");
  asked = 0; lagging = 4;
  r = await run("works");
  check("the old version still answering now and then is waited out",
    r.code === 0 && r.ran && asked === 8 + 10, asked + " asked; " + r.out);
  writeFileSync(build, "an-older-build");
  asked = 0; lagging = 1e9;
  r = await run("works");
  check("and one that never stops answering is a failure", r.code === 1, r.out);
  lagging = 0;
  writeFileSync(build, "an-older-build");
  r = await run("stale");
  check("a deploy the live relay never shows is a failure", r.code === 1 && /not /.test(r.out), r.out);
  r = await run("breaks");
  check("so is wrangler failing", r.code === 1 && /exited 7/.test(r.out), r.out);
  r = await run("works", {RELAY_KEY_FILE: "missing"});
  check("and a missing key file, before wrangler runs", r.code === 1 && !r.ran, r.out);
  relay.close();
} finally { rmSync(box, {recursive: true, force: true}); }

console.log("\n" + pass + " passed, " + fail + " failed\n");
process.exit(fail ? 1 : 0);
