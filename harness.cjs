const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { createRequire } = require('node:module');

function resolveHarnessInstall() {
  const candidates = [];
  if (process.env.TRIFLOW_HARNESS_EXE) candidates.push(path.dirname(process.env.TRIFLOW_HARNESS_EXE));
  if (process.env.DSH_EXE) candidates.push(path.dirname(process.env.DSH_EXE));
  if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'));
  for (const root of [process.env.ProgramFiles,process.env.SystemDrive && process.env.SystemDrive+'/',path.parse(__dirname).root]) {
    if (root) candidates.push(path.join(root,'DeepSeek Harness'));
  }
  for (const dir of candidates) {
    if (!dir) continue;
    const exe = path.join(dir, 'DeepSeek Harness.exe');
    const rt = path.join(dir, 'resources', 'app.asar', 'dsh');
    if (fs.existsSync(exe) && fs.existsSync(path.join(rt, 'package.json'))) {
      return { install: dir, executable: exe, runtime: rt };
    }
  }
  throw new Error('DeepSeek Harness installation not found');
}

const { executable, runtime } = resolveHarnessInstall();
const runtimeRequire = createRequire(path.join(runtime, 'package.json'));
const YAML = runtimeRequire('yaml');
const bridgeRoot = path.join(__dirname, 'data', 'harness');
const stateRoot = path.join(bridgeRoot, 'state');

function ensureReadonlyCredsModule() {
  fs.mkdirSync(bridgeRoot, { recursive: true });
  const modPath = path.join(bridgeRoot, 'credentials-readonly.mjs');
  const localCredsPath = path.join(runtime, 'node_modules', '@deepseek-ai', 'dsh-credentials-local', 'lib', 'index.js');
  const content = `import { LocalCredentialProvider } from ${JSON.stringify(pathToFileURL(localCredsPath).href)};
export default class ReadonlyCredentialProvider extends LocalCredentialProvider {
  denyWrite() { throw new Error('The collaboration bridge cannot modify credentials'); }
  async set() { this.denyWrite(); }
  async unset() { this.denyWrite(); }
  async modifyRecord() { this.denyWrite(); }
  async deleteRecord() { this.denyWrite(); }
  async write() { this.denyWrite(); }
  async migrateFlatDocument() { this.denyWrite(); }
  warnIgnoredKeys() {}
}
`;
  fs.writeFileSync(modPath, content, 'utf8');
  return modPath;
}

function readProfileRows(existingHome) {
  const rows = [];
  for (const filename of [
    path.join(existingHome, 'profiles', 'desktop', 'cordis.patch.yml'),
    path.join(existingHome, 'cordis.patch.yml')
  ]) {
    if (!fs.existsSync(filename)) continue;
    const document = YAML.parseDocument(fs.readFileSync(filename, 'utf8'), {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }],
    });
    if (document.errors.length) throw new Error('Cannot parse the Harness profile');
    function visit(items) {
      if (!Array.isArray(items)) return;
      for (const row of items) {
        if (!row || typeof row !== 'object') continue;
        if (row.id) rows.push(row);
        visit(row.insert);
      }
    }
    visit(document.toJS());
  }
  return rows;
}

function assertNoInlineSecrets(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, item] of Object.entries(value)) {
    if (/^(apiKeyEnv)$/i.test(key)) {
      if (typeof item !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(item)) {
        throw new Error('The credential reference is not an environment-style name');
      }
    } else if (/(api.?key|authorization|token|password|secret|headers)/i.test(key) && !/Tokens$/i.test(key)) {
      throw new Error('Inline authentication is not supported by the bridge');
    }
    assertNoInlineSecrets(item);
  }
}

const { routes, publicGroups } = require('./groups.cjs');

function availableGroups() {
  const existingHome = process.env.DSH_HOME;
  if (!existingHome) return new Map();
  return routes(readProfileRows(existingHome), assertNoInlineSecrets);
}

function selectedRoute(id) {
  const map = availableGroups();
  const selected = map.get(id) || [...map.values()].find(r => r.provider === id);
  if (!selected) throw Error('Group unavailable');
  return selected;
}

function redact(text) {
  return String(text).replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]');
}

function classifyFailure(text) {
  if (/\b400\b|UNSUPPORTED_CONTENT|does not support images|multimodal|image.*unsupported/i.test(text)) return 'unsupported-image';
  if (/401|403|UNAUTHORIZED|API_KEY|credential.*(?:missing|unavailable|not found)/i.test(text)) return 'authentication';
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|network|proxy|timed out/i.test(text)) return 'network';
  if (/SESSION_QUERY_SESSION_NOT_FOUND|does not exist; omit --session-id/i.test(text)) return 'unknown-session';
  if (/startup|failed to load|cannot find module|Cannot parse|ERR_MODULE/i.test(text)) return 'startup';
  return 'task-or-runtime';
}

function getRuntimeVersion() {
  return JSON.parse(fs.readFileSync(path.join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version;
}

async function run(options) {
  const runtimeVersion = getRuntimeVersion();
  const existingHome = process.env.DSH_HOME;
  if (!existingHome || path.resolve(existingHome) === path.resolve(stateRoot)) {
    throw new Error('Run the bridge with the original Harness DSH_HOME environment');
  }
  fs.mkdirSync(options.workspace, { recursive: true });
  const workspace = fs.realpathSync(options.workspace);
  const route = selectedRoute(options.route);
  const runId = (options.label || 'task').replace(/[^A-Za-z0-9_-]/g, '_') + '-' + crypto.randomUUID();
  const runRoot = path.join(bridgeRoot, 'runs', runId);
  fs.mkdirSync(runRoot, { recursive: true });
  fs.mkdirSync(path.join(stateRoot, 'tmp'), { recursive: true });
  const credsMod = ensureReadonlyCredsModule();
  const overlay = [
    { insert: [{ id: 'bridge-credentials', name: credsMod,
      config: { path: path.join(existingHome, '.credentials.yaml'), watch: false } }] },
    ...(process.env.TRIFLOW_IMAGES ? [{ insert: [{ id:'triflow-images', name:path.join(__dirname,'harness-images.mjs') }] }] : []),
    { id: 'llm-pi-ai', config: { providers: { [route.provider]: route.profile } } },
    { id: 'agent-default-model', config: { provider: route.provider, model: route.modelId } },
    ...['llm-deepseek', 'llm-deepseek-account', 'session-title-llm', 'tool-web',
      'tool-subagent', 'tool-subagent-fork', 'tool-workflow',
      'tool-read', 'tool-write', 'tool-edit', 'tool-glob', 'tool-grep',
      'tool-pwsh', 'pwsh-sandbox', 'tool-bash', 'bash-sandbox', 'tool-jobs'].filter(id => !options.write || !['tool-read','tool-write','tool-edit'].includes(id)).map(id => ({ id, disabled: true })),
    { id: 'system-prompt', config: { personaPrefix:
      options.write ? 'Only edit requested files in your independent workspace. Return [[FILE: path]].' : 'You are participating in a multi-agent text collaboration room. Answer concisely without invoking tools or modifying files.' } }
  ];
  const overlayPath = path.join(runRoot, 'overlay.json');
  fs.writeFileSync(overlayPath, JSON.stringify(overlay, null, 2), { flag: 'wx' });
  const cli = path.join(runtime, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
  const args = ['--expose-internals', cli, '--profile', 'headless', '--patch', overlayPath, '--json'];
  if (options.sessionId) args.push('--session-id', options.sessionId);
  args.push('-');
  const childEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: stateRoot,
    DSH_AGENTS_HOME: path.join(stateRoot, 'agents'),
    DSH_TELEMETRY_DISABLED: '1',
    DSH_PERMISSION_MODE: options.write ? 'workspace-write' : 'read-only',
    TEMP: path.join(stateRoot, 'tmp'),
    TMP: path.join(stateRoot, 'tmp')
  };
  const started = Date.now();
  let stdout = '', stderr = '', timedOut = false;
  const child = spawn(executable, args, { cwd: workspace, env: childEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => {});
  child.stdin.end(options.task);
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, options.timeoutMs || 1200000);
  const stopChild = () => { try { child.kill(); } catch {} };
  process.once('SIGTERM', stopChild);
  process.once('SIGINT', stopChild);
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  }).finally(() => { clearTimeout(timer); process.off('SIGTERM', stopChild); process.off('SIGINT', stopChild); });
  const events = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (['session', 'status', 'text', 'final', 'tool_call', 'tool_result'].includes(event.type)) {
        events.push(JSON.parse(redact(JSON.stringify(event))));
      } else if (event.type === 'error') {
        events.push({ type: 'error', category: classifyFailure(event.message || '') });
      }
    } catch {}
  }
  const sessionId = events.find(event => event.type === 'session')?.sessionId;
  const finalEvent = events.findLast(event => event.type === 'final');
  const finalText = finalEvent?.text || '';
  const usageEvent = [...events].reverse().find(e => e?.usage || e?.tokenUsage || Number.isFinite(e?.inputTokens) || Number.isFinite(e?.promptTokens));
  const rawUsage = usageEvent?.usage || usageEvent?.tokenUsage || usageEvent;
  const usedTokens = Number(rawUsage?.totalTokens ?? rawUsage?.total_tokens ?? ((Number(rawUsage?.inputTokens ?? rawUsage?.promptTokens ?? rawUsage?.prompt_tokens ?? 0) + Number(rawUsage?.outputTokens ?? rawUsage?.completionTokens ?? rawUsage?.completion_tokens ?? 0)) || NaN));
  const maxTokens = Number(rawUsage?.contextWindow ?? rawUsage?.maxTokens ?? rawUsage?.max_tokens ?? NaN);
  const usage = Number.isFinite(usedTokens) && usedTokens > 0
    ? { usedTokens: Math.round(usedTokens), ...(Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens: Math.round(maxTokens), percent: Math.min(100, Math.round((usedTokens / maxTokens) * 100)) } : {}) }
    : undefined;
  const termination = events.findLast(event => event.phase === 'turn_end')?.reason;
  const toolFailures = events.filter(event => event.type === 'tool_result' && event.status === 'error');
  return {
    runtimeVersion,
    exitCode,
    timedOut,
    elapsedMs: Date.now() - started,
    sessionId,
    finalText,
    usage,
    termination: termination?.kind,
    toolFailures,
    failureCategory: exitCode === 0 ? undefined : /\b403\b/.test(stdout) && /not.allowed|permission/i.test(stdout) ? 'model-denied' : classifyFailure(stdout + stderr)
  };
}

(async () => {
  const argv = process.argv.slice(2);
  const wsIdx = argv.indexOf('--workspace');
  const workspace = wsIdx >= 0 && argv[wsIdx + 1] ? argv[wsIdx + 1] : process.cwd();
  const routeArg = argv[0] && !argv[0].startsWith('--') ? argv[0] : '';

  if (argv.includes('--groups')) {
    const version = getRuntimeVersion();
    const list = [...availableGroups().values()].map(r => ({
      id: r.id,
      name: r.name,
      providerHost: r.providerHost,
      model: r.modelId,
      source: 'dsh'
    }));
    console.log(JSON.stringify({ version, items: publicGroups(list) }));
    return;
  }
  if (argv.includes('--probe')) {
    const version = getRuntimeVersion();
    if (routeArg) selectedRoute(routeArg);
    console.log(version);
    return;
  }
  const options = { workspace, write: argv.includes('--write'), route: routeArg, label: 'triflow' };
  const toIdx = argv.indexOf('--timeout');
  if (toIdx >= 0 && Number(argv[toIdx + 1]) > 0) options.timeoutMs = Number(argv[toIdx + 1]);
  const sidIdx = argv.indexOf('--session-id');
  if (sidIdx >= 0 && argv[sidIdx + 1]) {
    if (!/^[a-z0-9][a-z0-9_-]{0,160}$/i.test(argv[sidIdx + 1])) throw Error('session');
    options.sessionId = argv[sidIdx + 1];
  }
  let task = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) task += chunk;
  const r = await run({ ...options, task });
  console.log(JSON.stringify({
    ok: r.exitCode === 0 && !r.timedOut && !r.toolFailures.length && r.termination === 'completed',
    text: r.finalText,
    sessionId: r.sessionId,
    ...(r.usage ? { usage: r.usage } : {}),
    reason: r.timedOut ? 'timeout' : r.failureCategory || r.termination
  }));
})().catch(e => {
  console.error(e.code || e.message || 'startup');
  process.exitCode = 1;
});
