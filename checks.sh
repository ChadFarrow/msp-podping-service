#!/usr/bin/env bash
# The review gate's checks for msp-podping-service (vibe-kit skills/review-gate/SKILL.md).
#
#   bash checks.sh            # from the repo root (or a worktree's root)
#
# The gate runs the copy of this file on origin/main, from the job folder, with
# the worktree as the current directory — so nothing here may find a file
# relative to $0. Every path is relative to the current directory.
#
# Set up a new worktree once (these download, so this file never runs them):
#   (cd consumer && npm ci) && (cd viewer && npm ci) && (cd viewer/ui && npm ci)
#   python3 -m venv .venv && .venv/bin/pip install -r gossip-gate/requirements-test.txt
# and put `caddy` on PATH (macOS: brew install caddy).
#
# What it runs, in order, and why each is here:
#   1. deps         node_modules of consumer/, viewer/ and viewer/ui/ match their
#                   package-lock.json; a Python with pyzmq (.venv/bin/python, else
#                   python3); caddy on PATH. A missing piece FAILS with the command
#                   that fixes it: no check is skipped because a tool is missing.
#   2. net          Only where the network is blocked (below): a DNS lookup of
#                   example.com must fail, a connect to 192.0.2.1 (TEST-NET-1,
#                   never routed) must get EPERM, and a connect to a server on
#                   127.0.0.1 must work. So a sandbox that stops blocking fails
#                   here instead of letting a test reach the internet unseen.
#   3. consumer     tsc, then node --test on the compiled tests (refresh-target,
#                   the User-Agent scan), in a copy in a temp folder: the tests read
#                   package.json and src/ through __dirname/.., and a stale
#                   consumer/dist/*.test.js in the worktree would run too.
#   4. viewer-types tsc --noEmit on viewer/src (its tsconfig leaves out *.test.ts;
#                   vitest does not typecheck, so the tests' types are unchecked).
#   5. viewer-test  vitest run. db.test.ts and most of backfill.test.ts need
#                   Postgres and skip without TEST_DATABASE_URL, which this file
#                   unsets. The step lists each skipped test, and FAILS on a skip in
#                   a file that does not read TEST_DATABASE_URL.
#   6. viewer-ui    tsc --noEmit and vite build into a temp folder: viewer/Dockerfile
#                   builds the UI on every deploy.
#   7. gossip-gate  the unittest suite of gossip_gate.py, over real ZMQ sockets on
#                   127.0.0.1 with fake_writer.py. FAILS when no test ran, and on
#                   any skip but the Linux-only PR_SET_PDEATHSIG test on a host that
#                   is not Linux.
#   8. caddy        Caddyfile.template rendered with entrypoint.sh's sed (a test port
#                   and secret), no __PLACEHOLDER__ left, caddy validate, and in the
#                   caddy adapt JSON: /health proxies to hivepinger, every other route
#                   needs the exact bearer header, and the last route answers 401.
#   9. shell        bash -n on entrypoint.sh and on the branch's own checks.sh.
#  10. dockerfiles  Dockerfile and viewer/Dockerfile: every FROM names a tag or a
#                   digest and not :latest; every COPY source (not --from) is in
#                   its build context.
# Steps 2-10 all run even when one fails, so one gate round shows every failure.
#
# What it leaves out (each is named again in the PR that added this file):
#   - the Postgres suites: they need a database (the viewer-test step lists them).
#   - docker build, hadolint and shellcheck: a Docker daemon or a tool that is
#     not installed. Railway builds both images after each merge to main.
#   - the Caddy version: a local caddy can differ from CADDY_VERSION in the
#     Dockerfile (2.10.0 on the Mac mini on 2026-11-28). CI installs that version.
#   - hivepinger itself (its upstream image), Hive, gossip, stablekraft-app,
#     Podcast Index, Railway: network or secrets. npm audit: deps-check.mjs runs it.
#
# No network: on macOS every step runs under `sandbox-exec` with outbound
# traffic denied except to localhost, and DNS denied too (the mDNSResponder
# socket: getaddrinfo goes through it, not through an IP rule, so an IP rule
# alone lets every lookup out). So a check that starts to reach the internet,
# or only to look a name up, FAILS here instead of passing on a good day. The
# tests need neither: they reach only 127.0.0.1 and get fetch injected.
# "localhost" still resolves under the block (from /etc/hosts, to ::1).
# Elsewhere (the Linux sandbox, CI), or when sandbox-exec refuses to start (a
# shell that is already sandboxed), the steps run as they are, the net step
# does not run, and the summary says so.
#
# Exit 0: every step passed. Exit 1: a step failed, or the folder is not ready.

set -u

export TZ=UTC
export NO_UPDATE_NOTIFIER=1 npm_config_update_notifier=false npm_config_fund=false
export PYTHONDONTWRITEBYTECODE=1
# gate.mjs passes the agent's environment through. No check may reach a database,
# a key or a service, and a leftover GOSSIP_* timer would change the gate tests.
unset TEST_DATABASE_URL DATABASE_URL PORT PI_USER_AGENT STABLEKRAFT_BASE_URL PODPING_SHARED_SECRET VITE_API_TARGET
for v in $(compgen -v | grep -E '^(PODCASTINDEX_|PODCAST_INDEX_|HIVE_|GOSSIP_|CONSUMER_|ENRICH_|BACKFILL_|PG|IROH_|ZMQ_)'); do
  unset "$v"
done

if [ ! -f entrypoint.sh ] || [ ! -f Caddyfile.template ] || ! grep -q '"name": "msp-podping-consumer"' consumer/package.json 2>/dev/null; then
  echo "checks.sh: run me from the msp-podping-service repo root (cwd is $(pwd))."
  exit 1
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/podping-checks.XXXXXX")
trap 'rm -rf "${tmp:?}"' EXIT

# The mDNSResponder rule must come first: with it last, the localhost allow
# stops matching and every test server on 127.0.0.1 gets EPERM (measured
# 2026-11-28 on macOS 27, stablekraft-app checks.sh).
NO_NET='(version 1)(allow default)(deny network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))(deny network-outbound (remote ip "*:*"))(allow network-outbound (remote ip "localhost:*"))'
if [ "$(uname -s)" = Darwin ] && [ -x /usr/bin/sandbox-exec ] && /usr/bin/sandbox-exec -p "$NO_NET" /usr/bin/true 2>/dev/null; then
  net="blocked (sandbox-exec: localhost only, no DNS)"
  blocked=1
  run() { /usr/bin/sandbox-exec -p "$NO_NET" "$@"; }
elif [ "$(uname -s)" = Darwin ]; then
  # A process already inside a sandbox cannot start another one.
  net="NOT blocked: sandbox-exec is missing or refused (already sandboxed?)"
  blocked=0
  run() { "$@"; }
else
  net="NOT blocked on $(uname -s): no sandbox-exec"
  blocked=0
  run() { "$@"; }
fi

py=python3
if [ -x .venv/bin/python ]; then py=.venv/bin/python; fi

names=() results=() secs=() logs=()
step() { # step <name> <command...>
  local name=$1; shift
  local log="$tmp/$name.log" t0=$SECONDS rc
  echo "=== $name"
  run "$@" >"$log" 2>&1 < /dev/null
  rc=$?
  cat "$log"
  names+=("$name") secs+=($((SECONDS - t0))) logs+=("$log")
  if [ $rc -eq 0 ]; then results+=(PASS); else results+=("FAIL (exit $rc)"); fi
  echo
}

summary() {
  local i failed=0
  for i in "${!names[@]}"; do
    case ${results[$i]} in
      PASS) ;;
      *) failed=1
         echo "--- last lines of ${names[$i]} ---"
         tail -n 25 "${logs[$i]}"
         echo ;;
    esac
  done
  echo "=== checks.sh summary (network: $net)"
  for i in "${!names[@]}"; do
    printf '%-12s %-14s %4ss\n' "${names[$i]}" "${results[$i]}" "${secs[$i]}"
  done
  echo "total ${SECONDS}s"
  if [ $failed -eq 0 ]; then echo "CHECKS: PASS"; else echo "CHECKS: FAIL"; fi
  return $failed
}

# ---- helper scripts, written to the temp folder ------------------------------

# Every package that a lockfile installs is in node_modules at the locked
# version, and nothing installed is missing from the lockfile. Optional packages
# that the lockfile names for other platforms are not installed, so only what
# npm installed is compared both ways.
cat >"$tmp/lockcheck.js" <<'JS'
const fs = require("node:fs");
const read = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")).packages; } catch { return null; } };
let failed = false;
for (const dir of process.argv.slice(2)) {
  const lock = read(`${dir}/package-lock.json`);
  const have = read(`${dir}/node_modules/.package-lock.json`);
  if (!lock) { console.error(`${dir}/package-lock.json is missing or unreadable.`); failed = true; continue; }
  if (!have) { console.error(`${dir}/node_modules is missing: run (cd ${dir} && npm ci).`); failed = true; continue; }
  const bad = [];
  for (const [k, v] of Object.entries(lock)) {
    if (!k || v.optional || v.link) continue;
    if (!have[k]) bad.push(`missing  ${k}@${v.version}`);
    else if (have[k].version !== v.version) bad.push(`version  ${k}: installed ${have[k].version}, locked ${v.version}`);
  }
  for (const [k, v] of Object.entries(have)) {
    if (!lock[k]) bad.push(`extra    ${k}@${v.version}`);
    else if (lock[k].version !== v.version && lock[k].optional) bad.push(`version  ${k}: installed ${v.version}, locked ${lock[k].version}`);
  }
  if (bad.length) {
    console.error(`${dir}/node_modules does not match package-lock.json (${bad.length}): run (cd ${dir} && npm ci).`);
    for (const b of bad.slice(0, 20)) console.error("  " + b);
    failed = true;
  } else {
    console.log(`${dir}: node_modules matches package-lock.json (${Object.keys(have).length} packages).`);
  }
}
console.log(`Node ${process.version}.`);
process.exit(failed ? 1 : 0);
JS

# The network block, tested from inside it. 192.0.2.1 is TEST-NET-1 (RFC 5737):
# no host answers there, so even a sandbox that leaks reaches nobody.
cat >"$tmp/net.js" <<'JS'
const dns = require("node:dns");
const net = require("node:net");
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r("no answer in 5 s"), ms).unref())]);
const connect = (host, port) => new Promise((r) => {
  const s = net.connect({ host, port });
  s.on("connect", () => { s.destroy(); r("connected"); });
  s.on("error", (e) => r(`error ${e.code}`));
});
(async () => {
  const errors = [];
  const look = await within(new Promise((r) => dns.lookup("example.com", (e, a) => r(e ? `error ${e.code}` : `resolved to ${a}`))), 5000);
  console.log(`dns.lookup("example.com"): ${look}`);
  if (!look.startsWith("error")) errors.push("DNS answered inside the sandbox: DNS is not blocked.");
  const out = await within(connect("192.0.2.1", 443), 5000);
  console.log(`connect 192.0.2.1:443: ${out}`);
  if (out !== "error EPERM") errors.push("A connect to an internet address did not get EPERM: outbound traffic is not blocked.");
  const srv = net.createServer((s) => s.end());
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const local = await within(connect("127.0.0.1", srv.address().port), 5000);
  srv.close();
  console.log(`connect 127.0.0.1 (a local server): ${local}`);
  if (local !== "connected") errors.push("localhost is blocked too: fix the sandbox profile (the mDNSResponder rule must come first).");
  if (errors.length) { for (const e of errors) console.error(e); process.exit(1); }
  console.log("The sandbox blocks DNS and outbound traffic, and lets localhost through.");
})();
JS

cat >"$tmp/deps.sh" <<'SH'
py=$1 lockcheck=$2 rc=0
node "$lockcheck" consumer viewer viewer/ui || rc=1
if out=$("$py" -c 'import sys, zmq; print(f"Python {sys.version.split()[0]} ({sys.executable}), pyzmq {zmq.__version__}.")' 2>&1); then
  echo "$out"
else
  echo "No Python with pyzmq ($py: ${out##*$'\n'}). Run:"
  echo "  python3 -m venv .venv && .venv/bin/pip install -r gossip-gate/requirements-test.txt"
  rc=1
fi
if command -v caddy >/dev/null; then
  echo "caddy $(caddy version | cut -d' ' -f1) at $(command -v caddy) (the Dockerfile pins $(sed -n 's/^ARG CADDY_VERSION=//p' Dockerfile))."
else
  echo "No caddy on PATH. Install it (macOS: brew install caddy)."
  rc=1
fi
exit $rc
SH

# vitest's JSON report: list every skipped test, and fail on a skip in a file
# that does not read TEST_DATABASE_URL, or on a run with no test.
cat >"$tmp/skips.js" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (!j.numTotalTests) { console.error("vitest ran no test."); process.exit(1); }
let bad = 0;
const lines = [];
for (const f of j.testResults) {
  const skipped = f.assertionResults.filter((a) => a.status !== "passed" && a.status !== "failed");
  if (!skipped.length) continue;
  const name = path.relative(process.cwd(), f.name);
  const db = fs.readFileSync(f.name, "utf8").includes("TEST_DATABASE_URL");
  if (!db) bad += skipped.length;
  lines.push(`  ${name}: ${skipped.length} of ${f.assertionResults.length} skipped${db ? "" : "  <- this file does not read TEST_DATABASE_URL"}`);
}
console.log(`Skipped without TEST_DATABASE_URL (Postgres)${lines.length ? ":" : ": none."}`);
for (const l of lines) console.log(l);
if (bad) { console.error(`${bad} test(s) skipped for another reason: un-skip them or say why in checks.sh.`); process.exit(1); }
JS

cat >"$tmp/gossip.py" <<'PY'
import sys
import unittest

suite = unittest.defaultTestLoader.discover(sys.argv[1])
total = suite.countTestCases()
result = unittest.TextTestRunner(stream=sys.stdout, verbosity=2).run(suite)
linux = sys.platform.startswith("linux")
allowed = "PR_SET_PDEATHSIG is Linux only"
bad = 0
for test, why in result.skipped:
    ok = why == allowed and not linux
    bad += not ok
    print(f"skipped: {test.id()}: {why}{'' if ok else '  <- not an allowed skip'}")
print(f"gossip-gate: {result.testsRun} of {total} test(s) ran, {len(result.skipped)} skipped, "
      f"{len(result.failures)} failed, {len(result.errors)} error(s).")
if total == 0:
    print("No gossip-gate test was found.")
sys.exit(0 if total and result.testsRun == total and not bad and result.wasSuccessful() else 1)
PY

# The adapted Caddy config: /health proxies to hivepinger, every other route
# needs `Authorization: Bearer <secret>` exactly, and the last route is a
# catch-all 401. This is the pusher's only auth.
cat >"$tmp/caddy.js" <<'JS'
const fs = require("node:fs");
const [file, secret, port] = process.argv.slice(2);
const servers = JSON.parse(fs.readFileSync(file, "utf8")).apps.http.servers;
const errors = [];
const all = Object.values(servers);
if (all.length !== 1) errors.push(`${all.length} servers, not 1`);
const srv = all[0] || { routes: [] };
if (JSON.stringify(srv.listen) !== JSON.stringify([`:${port}`])) errors.push(`listen is ${JSON.stringify(srv.listen)}, not [":${port}"]`);
const routes = srv.routes || [];
const handlers = (r) => JSON.stringify(r.handle || []);
const proxiesToHivepinger = (r) => handlers(r).includes('"dial":"127.0.0.1:8000"');
const last = routes[routes.length - 1];
if (!last || last.match || !/"handler":"static_response"/.test(handlers(last)) || !/"status_code":401/.test(handlers(last))) {
  errors.push("the last route is not a catch-all 401");
}
let health = false;
routes.slice(0, -1).forEach((r, i) => {
  const m = JSON.stringify(r.match || []);
  if (m === JSON.stringify([{ path: ["/health"] }])) {
    health = true;
    if (!proxiesToHivepinger(r)) errors.push(`route ${i} (/health) does not proxy to 127.0.0.1:8000`);
  } else if (m !== JSON.stringify([{ header: { Authorization: [`Bearer ${secret}`] } }])) {
    // A site-wide directive (encode, header) adapts to a route with no match too.
    // This check fails it on purpose: change this file on main first.
    errors.push(`route ${i} does not require the bearer token: match ${m}, handlers ${(r.handle || []).map((h) => h.handler).join(",")}`
      + (m === "[]" ? " (a site-wide directive such as encode also adapts to a route with no match; if it is wanted, change checks.sh on main first)" : ""));
  }
});
if (!health) errors.push("no /health route");
if (errors.length) { for (const e of errors) console.error(e); process.exit(1); }
console.log(`Caddy: ${routes.length} routes; /health is open, the rest need the bearer, the last answers 401.`);
JS

# FROM lines and COPY sources of each Dockerfile, against its build context.
cat >"$tmp/docker.js" <<'JS'
const fs = require("node:fs");
const path = require("node:path");
let failed = false;
for (const spec of process.argv.slice(2)) {
  const [file, ctx] = spec.split(":");
  const lines = fs.readFileSync(file, "utf8").replace(/\\\n/g, " ").split("\n").map((l) => l.trim());
  const stages = new Set();
  let copies = 0;
  for (const l of lines) {
    const from = l.match(/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i);
    if (from) {
      const [, image, as] = from;
      const isStage = stages.has(image.toLowerCase());
      if (as) stages.add(as.toLowerCase());
      if (isStage) continue; // FROM <an earlier stage>
      const last = image.split("@")[0].split("/").pop();
      const tag = last.includes(":") ? last.split(":")[1] : "";
      if (!image.includes("@sha256:") && (!tag || tag === "latest")) { console.error(`${file}: FROM ${image} has no tag or digest, or uses :latest.`); failed = true; }
      continue;
    }
    const copy = l.match(/^(COPY|ADD)\s+(.*)$/i);
    if (!copy || /--from=/.test(copy[2])) continue;
    const args = copy[2].split(/\s+/).filter((a) => !a.startsWith("--"));
    for (const src of args.slice(0, -1)) {
      copies++;
      if (src.includes("*")) continue; // a glob may match nothing on purpose (package-lock.json*)
      if (!fs.existsSync(path.join(ctx, src))) { console.error(`${file}: COPY ${src}: no ${path.join(ctx, src)} in the build context ${ctx}/.`); failed = true; }
    }
  }
  console.log(`${file}: context ${ctx}/, ${copies} COPY source(s) checked.`);
}
process.exit(failed ? 1 : 0);
JS

# ---- the steps ----------------------------------------------------------------

step deps bash "$tmp/deps.sh" "$py" "$tmp/lockcheck.js"
if [ "${results[0]}" != PASS ]; then
  summary
  exit 1
fi

[ "$blocked" = 1 ] && step net node "$tmp/net.js"

step consumer bash -c '
  set -e
  mkdir -p "$1/consumer"
  cp -R consumer/package.json consumer/tsconfig.json consumer/src "$1/consumer/"
  ln -s "$PWD/consumer/node_modules" "$1/consumer/node_modules"
  ./consumer/node_modules/.bin/tsc -p "$1/consumer"
  node --test "$1"/consumer/dist/*.test.js
' _ "$tmp"

step viewer-types ./viewer/node_modules/.bin/tsc --noEmit -p viewer

step viewer-test bash -c '
  cd viewer || exit 1
  ./node_modules/.bin/vitest run --reporter=default --reporter=json --outputFile.json="$1" || exit $?
  node "$2" "$1"
' _ "$tmp/vitest.json" "$tmp/skips.js"

step viewer-ui bash -c '
  set -e
  ./viewer/ui/node_modules/.bin/tsc --noEmit -p viewer/ui
  cd viewer/ui
  ./node_modules/.bin/vite build --outDir "$1" --emptyOutDir --logLevel warn
  echo "vite build: $(find "$1" -type f | wc -l | tr -d " ") file(s)."
' _ "$tmp/ui-dist"

step gossip-gate "$py" "$tmp/gossip.py" gossip-gate

# A test secret of 64 hex characters, as `openssl rand -hex 32` makes.
step caddy bash -c '
  set -e
  export HOME="$1/caddy-home" XDG_DATA_HOME="$1/caddy-home" XDG_CONFIG_HOME="$1/caddy-home"
  PORT=18080 PODPING_SHARED_SECRET=$2
  sed \
    -e "s|__PORT__|${PORT}|g" \
    -e "s|__PODPING_SHARED_SECRET__|${PODPING_SHARED_SECRET}|g" \
    Caddyfile.template > "$1/Caddyfile"
  if grep -n "__[A-Z_]*__" "$1/Caddyfile"; then
    echo "Caddyfile.template has a placeholder that entrypoint.sh does not fill."
    exit 1
  fi
  if ! caddy validate --config "$1/Caddyfile" --adapter caddyfile >"$1/validate.log" 2>&1; then
    cat "$1/validate.log"
    exit 1
  fi
  echo "caddy validate: $(tail -n 1 "$1/validate.log")"
  caddy adapt --config "$1/Caddyfile" --adapter caddyfile > "$1/caddy.json" 2>/dev/null
  node "$1/caddy.js" "$1/caddy.json" "$PODPING_SHARED_SECRET" "$PORT"
' _ "$tmp" "$(printf '0123456789abcdef%.0s' 1 2 3 4)"

# One command per line: set -e does not stop at a failed command inside `a && b`.
step shell bash -c '
  set -e
  bash -n entrypoint.sh
  echo "entrypoint.sh: syntax OK."
  if [ -f checks.sh ]; then
    bash -n checks.sh
    echo "checks.sh: syntax OK."
  fi
'

step dockerfiles node "$tmp/docker.js" Dockerfile:. viewer/Dockerfile:viewer

summary
exit $?
