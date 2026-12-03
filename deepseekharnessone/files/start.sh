#!/bin/bash
# DeepSeek Harness on Olares: install the pinned dsh release once into the app's data, seed the web profile with
# Olares Router as the model provider, then serve the Web UI on loopback behind proxy.mjs.
set -euo pipefail

VER="${DSH_VERSION:?}"
RT="/data/runtime/$VER"
# HOME is the workspace (Home/Code): the Web UI creates new projects under HOME, and they belong in the user's
# files, not in the app's data. Tool caches and settings stay in the app's data.
export DSH_HOME=/data/home HOME=/workspace npm_config_cache=/data/npm-cache npm_config_update_notifier=false
export XDG_CACHE_HOME=/data/cache XDG_CONFIG_HOME=/data/config XDG_DATA_HOME=/data/share XDG_STATE_HOME=/data/state
export GIT_CONFIG_GLOBAL=/data/gitconfig HISTFILE=/data/bash_history PYTHONUSERBASE=/data/python
# pip installs as the app's user land in PYTHONUSERBASE; their commands go on the PATH.
export PATH="$PYTHONUSERBASE/bin:$PATH"
export DSH_TELEMETRY_DISABLED=1 DSH_TOKEN_FILE=/tmp/dsh-token
mkdir -p /data/runtime "$DSH_HOME" /workspace "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME"
touch "$GIT_CONFIG_GLOBAL"

# 1.0.8: olares-cli, Olares' own command line (apps, files, settings, cluster, dashboard), pinned to a release and
# checked against its published SHA-256. Its profiles and tokens live in the app's data (an encrypted file, Linux
# has no keychain), so one `olares-cli profile login` survives restarts and upgrades. Its skill suite goes to the
# agent's user skills ($DSH_HOME/skills), refreshed when the version changes.
OLARES_CLI_VERSION=1.12.8
OLARES_CLI_SHA256=bbd6ba9d8bcb583c781f3c4c9fe057ef3a4e088149f86c4fb5202fcd0fe87d6b
export OLARES_CLI_HOME=/data/olares-cli OLARES_CLI_DATA_DIR=/data/olares-cli/keychain
export PATH="/data/tools/bin:$PATH"
mkdir -p /data/tools/bin "$OLARES_CLI_HOME" "$OLARES_CLI_DATA_DIR"
chmod 700 "$OLARES_CLI_HOME"
OCLI="/data/tools/olares-cli-$OLARES_CLI_VERSION/olares-cli"
if [ ! -x "$OCLI" ]; then
  echo "start: installing olares-cli $OLARES_CLI_VERSION"
  T=$(mktemp -d)
  if curl -fsSL --retry 3 -o "$T/cli.tgz" \
       "https://github.com/beclab/Olares/releases/download/$OLARES_CLI_VERSION/olares-cli-v${OLARES_CLI_VERSION}_linux_amd64.tar.gz" \
     && echo "$OLARES_CLI_SHA256  $T/cli.tgz" | sha256sum -c --quiet - \
     && tar -xzf "$T/cli.tgz" -C "$T" && [ -f "$T/olares-cli" ]; then
    mkdir -p "$(dirname "$OCLI")" && install -m 755 "$T/olares-cli" "$OCLI"
    find /data/tools -mindepth 1 -maxdepth 1 -name 'olares-cli-*' ! -name "olares-cli-$OLARES_CLI_VERSION" -exec rm -rf {} +
  else
    echo "start: olares-cli $OLARES_CLI_VERSION not installed (download or checksum failed), next start retries"
  fi
  rm -rf "$T"
fi
if [ -x "$OCLI" ]; then
  ln -sf "$OCLI" /data/tools/bin/olares-cli
  SKILLS_MARK="$DSH_HOME/.olares-cli-skills-$OLARES_CLI_VERSION"
  [ -f "$SKILLS_MARK" ] || { mkdir -p "$DSH_HOME/skills" && "$OCLI" skills export "$DSH_HOME/skills" >/dev/null \
    && touch "$SKILLS_MARK" && echo "start: olares-cli skills added to the agent"; } || true
fi

if [ ! -x "$RT/node_modules/.bin/dsh" ]; then
  echo "start: installing @deepseek-ai/dsh@$VER (first start, about 1.2 GB)"
  rm -rf "$RT.tmp" && mkdir -p "$RT.tmp"
  (cd "$RT.tmp" && npm init -y >/dev/null && npm install --no-audit --no-fund "@deepseek-ai/dsh@$VER")
  rm -rf "$RT" && mv "$RT.tmp" "$RT"
  find /data/runtime -mindepth 1 -maxdepth 1 ! -name "$VER" -exec rm -rf {} +
  npm cache clean --force >/dev/null 2>&1 || true
fi
DSH="$RT/node_modules/.bin/dsh"

# Subagents run on the parent's model. With model selection on, the model may send a child reasoning_effort alone,
# which dsh refuses ("requires both provider and model") when the only provider is Router.
for f in "$RT"/node_modules/@deepseek-ai/dsh-web-app/presets/*.patch.yml; do
  sed -i -e 's/^\( *\)modelSelection: true$/\1modelSelection: false/' -e 's/^\( *\)modelDiscovery: true$/\1modelDiscovery: false/' "$f"
done

# The profile patch is seeded once: the Web UI saves its own model settings into the same file afterwards.
PATCH="$DSH_HOME/profiles/web/cordis.patch.yml"
[ -f "$PATCH" ] || "$DSH" --profile web --help >/dev/null
if ! grep -q '^- id:' "$PATCH"; then
  echo "start: seeding the web profile with Olares Router"
  cp /app/router.patch.yml "$PATCH"
fi

# 1.0.5: profiles seeded by 1.0.0-1.0.4 get replies up to 65536 tokens (was 32768), reasoning effort high, and an
# hour per request (15 min without a token) before the agent gives up. Only what the app wrote is changed, once:
# a value set in Settings → Models stays.
QUALITY_MARK="$DSH_HOME/.olares-quality-1.0.5"
[ -f "$QUALITY_MARK" ] || node - "$PATCH" <<'JS' && touch "$QUALITY_MARK" || true
const fs = require('fs');
const patch = process.argv[2];
let t = fs.readFileSync(patch, 'utf8');
const before = t;
t = t.replace(/^([ \t]*defaultMaxTokens:[ \t]*)32768[ \t]*$/m, '$165536');
const win = t.match(/^([ \t]*)defaultContextWindow:.*$/m);
if (win && !/^[ \t]*timeoutMs:/m.test(t) && !/^[ \t]*compat:/m.test(t)) {
  const i = win[1];
  t = t.replace(win[0], [win[0], `${i}timeoutMs: 3600000`, `${i}streamIdleTimeoutMs: 900000`, `${i}compat:`,
    `${i}  thinkingFormat: chat-template`, `${i}  chatTemplateKwargs:`, `${i}    reasoning_effort: high`].join('\n'));
}
const name = t.match(/^([ \t]*)name: Router default chat model[ \t]*$/m);
if (name && !/^[ \t]*reasoningEfforts:/m.test(t)) {
  const i = name[1];
  t = t.replace(name[0], [name[0], `${i}reasoningEfforts:`, `${i}  low: low`, `${i}  medium: medium`,
    `${i}  high: high`].join('\n'));
}
if (t !== before) { fs.writeFileSync(patch, t); console.log('start: profile set to 65536-token replies, reasoning high'); }
JS

# 1.0.6: the image carries a headless Chromium and Playwright's MCP server. A profile seeded before 1.0.6 gets the
# browser entry once (only if it has none); a profile that removes it later keeps it removed.
BROWSER_MARK="$DSH_HOME/.olares-browser-1.0.6"
if [ ! -f "$BROWSER_MARK" ] && command -v playwright-mcp >/dev/null 2>&1; then
  if ! grep -q 'id: mcp-browser' "$PATCH"; then
    sed -n '/^# A headless Chromium in the app/,/^# pip installs/p' /app/router.patch.yml | sed '$d' >> "$PATCH" \
      && echo "start: browser tools added to the profile (Playwright MCP, headless Chromium)"
  fi
  touch "$BROWSER_MARK"
fi

# 1.0.13: 1.0.6-1.0.12 wrote the browser as `- id: mcp-browser`, which dsh reads as a patch of an entry the bundles
# do not have ("patch: entry "mcp-browser" not found"), so the agent never got the browser tools. A top-level
# entry of that form becomes an insert, once.
INSERT_MARK="$DSH_HOME/.olares-browser-insert-1.0.13"
if [ ! -f "$INSERT_MARK" ]; then
  node - "$PATCH" <<'JS' || true
const fs = require('fs');
const patch = process.argv[2];
const lines = fs.readFileSync(patch, 'utf8').split('\n');
const a = lines.findIndex(l => l === '- id: mcp-browser');
if (a >= 0) {
  let b = a + 1;
  while (b < lines.length && (lines[b].startsWith(' ') || lines[b].trim() === '')) b++;
  while (b > a + 1 && lines[b - 1].trim() === '') b--;
  const body = lines.slice(a + 1, b).map(l => (l.trim() ? '    ' + l : l));
  lines.splice(a, b - a, '- insert:', '    - id: mcp-browser', ...body);
  fs.writeFileSync(patch, lines.join('\n'));
  console.log('start: browser tools entry rewritten as an insert (Playwright MCP now loads)');
}
JS
  touch "$INSERT_MARK"
fi

# Chromium keeps its crash-report database under $XDG_CONFIG_HOME/chromium, which the agent's sandbox cannot
# create: without it, chrome_crashpad_handler exits ("--database is required") and Chromium dies of SIGTRAP.
mkdir -p "$XDG_CONFIG_HOME/chromium/Crash Reports"

# 1.0.7: the image carries pip. Packages the agent installs go to /data/python, which its sandbox could not write;
# a profile seeded before 1.0.7 gets that grant once (only if it sets no sandbox policy of its own).
mkdir -p "$PYTHONUSERBASE" "$XDG_CACHE_HOME" /data/npm-cache
PIP_MARK="$DSH_HOME/.olares-pip-1.0.7"
if [ ! -f "$PIP_MARK" ]; then
  if ! grep -q '^- id: sandbox-policy' "$PATCH"; then
    { printf '\n'; sed -n '/^# pip installs as the app/,/additionalWritableRoots/p' /app/router.patch.yml; } >> "$PATCH" \
      && echo "start: the agent may install Python packages (pip, /data/python)"
  fi
  touch "$PIP_MARK"
fi

# 1.0.8: olares-cli refreshes its tokens in /data/olares-cli: a sandbox row written by 1.0.7 gets that root once.
# The Web UI rewrites the list on save (`[ a, b ]` or `[a, b]`): any one-line list that holds /data/python matches.
CLI_MARK="$DSH_HOME/.olares-cli-root"
if [ ! -f "$CLI_MARK" ]; then
  sed -i '/^ *additionalWritableRoots: *\[.*\/data\/python.*\] *$/{/\/data\/olares-cli/!s#[[:space:]]*\][[:space:]]*$#, /data/olares-cli ]#}' "$PATCH"
  if grep -q '/data/olares-cli' "$PATCH"; then
    echo "start: the agent may keep olares-cli logged in (/data/olares-cli)"
    touch "$CLI_MARK"
  elif ! grep -q 'additionalWritableRoots:.*/data/python' "$PATCH"; then
    touch "$CLI_MARK"   # no sandbox list of ours (removed or rewritten by the user): leave it as it is
  fi
fi

# Plugin Manager installs with pnpm, which the image lacks: a corepack wrapper in the app's data, wired in once.
# Pinned: the version plugins were installed and checked with (lockfile 9.0).
mkdir -p "$DSH_HOME/bin"
cat > "$DSH_HOME/bin/pnpm" <<'SH'
#!/bin/sh
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_ENABLE_AUTO_PIN=0
exec /usr/local/bin/corepack pnpm@10.17.0 --config.confirmModulesPurge=false "$@"
SH
chmod +x "$DSH_HOME/bin/pnpm"
if ! grep -q '^- id: plugin-manager' "$PATCH"; then
  printf '\n- id: plugin-manager\n  config:\n    pnpmCommand: %s\n' "$DSH_HOME/bin/pnpm" >> "$PATCH"
fi

# Context window: the one of the model behind Router's default-chat (Router lists each model's context_size and
# names the model it answered with). Only a value the app wrote is changed: 1.0.0-1.0.2 seeded 131072, later ones
# record theirs in $WINDOW_MARK. A value set in Settings → Models stays. Router or the model down: nothing changes.
WINDOW_MARK="$DSH_HOME/.olares-context-window"
node - "$PATCH" "$WINDOW_MARK" <<'JS' || true
const fs = require('fs');
const [patch, mark] = process.argv.slice(2);
const base = (process.env.ROUTER_BASE_URL || '').replace(/\/$/, '');
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.ROUTER_API_KEY || 'none'}` };
const call = async (path, init = {}) => {
  const r = await fetch(base + path, { ...init, headers, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
};
(async () => {
  const text = fs.readFileSync(patch, 'utf8');
  const m = text.match(/^([ \t]*defaultContextWindow:[ \t]*)(\d+)[ \t]*$/m);
  if (!m) return;
  const cur = Number(m[2]);
  const prev = fs.existsSync(mark) ? Number(fs.readFileSync(mark, 'utf8')) : 0;
  if (prev ? cur !== prev : cur !== 131072) return console.log(`start: context window ${cur}, set in Settings, kept`);
  const chats = (await call('/models')).data.filter((x) => x.mode === 'chat' && x.context_size > 0);
  let pick = chats.length === 1 ? chats[0] : null;
  try {
    const r = await call('/chat/completions', { method: 'POST',
      body: JSON.stringify({ model: 'default-chat', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1 }) });
    pick = chats.find((x) => x.id === r.model || x.id.endsWith('/' + r.model)) || pick;
  } catch {}
  if (!pick) return console.log(`start: no default chat model in Router, context window stays ${cur}`);
  const want = pick.context_size;
  if (want !== cur) fs.writeFileSync(patch, text.replace(m[0], m[1] + want));
  fs.writeFileSync(mark, String(want));
  console.log(`start: context window ${want} (${pick.id})`);
})().catch((e) => console.log(`start: context window not checked (${e.message})`));
JS

cd /workspace
rm -f "$DSH_TOKEN_FILE"
"$DSH" --profile web --no-open --port 3080 > >(tee /tmp/dsh.log) 2>&1 &
for _ in $(seq 1 120); do
  grep -q 'token=' /tmp/dsh.log 2>/dev/null && break
  sleep 1
done
grep -o 'token=[^ ]*' /tmp/dsh.log | head -1 | cut -d= -f2 > "$DSH_TOKEN_FILE"
[ -s "$DSH_TOKEN_FILE" ] || { echo "start: dsh did not print its launch URL"; exit 1; }

node /app/proxy.mjs &
wait -n
echo "start: a process exited, restarting the container"
exit 1
