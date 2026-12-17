const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ENGINE_USERNAME = 'antsclouds-engine';
const HEALTH_TIMEOUT_MS = 90 * 1000;
const HEALTH_POLL_MS = 400;
const REQUEST_TIMEOUT_MS = 30 * 1000;
/** manage 子命令（建账号/重置密码）超时：卡住时会拖死整个引擎启动流程。 */
const MANAGE_TIMEOUT_MS = 60 * 1000;
const LOG_TAIL_LIMIT = 32 * 1024;

/**
 * 内置监测引擎（vendor/monitor，Python + FastAPI）的进程与账号生命周期管理。
 *
 * 设计约束（与上游实现对齐，改动前请先读 vendor/monitor/.../api.py 与 security.py）：
 * - 单机也必须登录：access_control 中间件对 /api/ 下除 health/login 外的请求返回 401。
 * - 登录走 POST /api/auth/login，返回 Set-Cookie: bidmonitor_session=...，并给出 csrf。
 * - 非 GET 请求必须带 x-csrf-token，值等于当前会话的 csrf（不是登录瞬间的那个即可，用 /api/auth/me 取最新）。
 * - 同源中间件只在存在 Origin 或 sec-fetch-site: cross-site 时拦截，Node 侧不发这两个头，故不受影响。
 * - 密码策略 12–256 字符；账号 2–60 个字母数字中文或 ._-；scrypt 存储。
 *
 * 本服务只在首次请求时启动引擎（惰性启动），避免拖慢应用冷启动。
 */
function createBidMonitorSidecar({ app, onStatus } = {}) {
  const state = {
    status: 'stopped',
    error: '',
    port: 0,
    version: '',
    pythonPath: '',
    monitorRoot: '',
    dataHome: '',
    startedAt: 0,
    logTail: '',
  };

  let child = null;
  let startPromise = null;
  let cookie = '';
  let csrf = '';
  let closed = false;

  const emit = () => {
    try {
      onStatus?.(getStatus());
    } catch (error) {
      console.warn('[bidmonitor] 状态回调失败', error?.message || String(error));
    }
  };

  const setStatus = (status, extra = {}) => {
    state.status = status;
    Object.assign(state, extra);
    emit();
  };

  function getStatus() {
    return {
      status: state.status,
      error: state.error,
      port: state.port,
      version: state.version,
      pythonPath: state.pythonPath,
      monitorRoot: state.monitorRoot,
      dataHome: state.dataHome,
      uptimeSeconds: state.startedAt ? Math.max(0, Math.round((Date.now() - state.startedAt) / 1000)) : 0,
      logTail: state.logTail,
    };
  }

  /** 打包后引擎随 extraResources 分发；开发态用仓库内 vendor/monitor。 */
  function resolveMonitorRoot() {
    const override = process.env.ANTS_MONITOR_ROOT;
    if (override) return path.resolve(override);
    if (app?.isPackaged) return path.join(process.resourcesPath, 'monitor');
    return path.resolve(app.getAppPath(), '..', 'vendor', 'monitor');
  }

  /**
   * 解析「引擎运行器」。两种形态的命令行不同，必须严格区分：
   * - 冻结态：engine.exe serve --port N / engine.exe manage …
   * - 开发态：python run_workbench.py --no-browser --port N / python -m apps.…manage …
   * 冻结态优先（安装包内只有它）；ANTS_MONITOR_PYTHON 可强制指定解释器（便于本地调试）。
   */
  function resolveRunner(monitorRoot) {
    const pythonOverride = process.env.ANTS_MONITOR_PYTHON;
    const frozenName = process.platform === 'win32' ? 'engine.exe' : 'engine';
    const candidates = [
      path.join(monitorRoot, 'engine', frozenName),
      path.join(monitorRoot, frozenName),
    ];
    if (!pythonOverride) {
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
          return {
            kind: 'frozen',
            command: candidate,
            serveArgs: (port) => ['serve', '--port', String(port)],
            manageArgs: (args) => ['manage', ...args],
          };
        }
      }
    }
    const pythonCandidates = pythonOverride
      ? [pythonOverride]
      : (process.platform === 'win32'
        ? ['Scripts/python.exe', 'Scripts/python3.exe']
        : ['bin/python3', 'bin/python']).map((relative) => path.join(monitorRoot, '.venv', relative));
    const python = pythonCandidates.find((candidate) => fs.existsSync(candidate))
      || (process.platform === 'win32' ? 'python' : 'python3');
    return {
      kind: 'python',
      command: python,
      serveArgs: (port) => ['run_workbench.py', '--no-browser', '--port', String(port)],
      manageArgs: (args) => ['-m', 'apps.workbench.bidmonitor_workbench.manage', ...args],
    };
  }

  function resolveDataHome() {
    const override = process.env.ANTS_MONITOR_HOME;
    if (override) return path.resolve(override);
    return path.join(app.getPath('userData'), 'bidmonitor');
  }

  /** 账号文件：优先系统钥匙串加密，不可用时退化为仅当前用户可读的明文（并告警）。 */
  function accountPath(dataHome) {
    return path.join(dataHome, 'engine-account.json');
  }

  function encryptSecret(text) {
    try {
      const { safeStorage } = require('electron');
      if (safeStorage?.isEncryptionAvailable?.()) {
        return { cipher: 'safeStorage', value: safeStorage.encryptString(text).toString('base64') };
      }
    } catch {
      // 关闭加密只是降级，不阻断引擎启动。
    }
    return { cipher: 'plain', value: Buffer.from(text, 'utf-8').toString('base64') };
  }

  function decryptSecret(record) {
    if (!record) return '';
    try {
      if (record.cipher === 'safeStorage') {
        const { safeStorage } = require('electron');
        return safeStorage.decryptString(Buffer.from(record.value, 'base64'));
      }
      return Buffer.from(record.value, 'base64').toString('utf-8');
    } catch {
      return '';
    }
  }

  function loadOrCreateCredentials(dataHome) {
    const file = accountPath(dataHome);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      const password = decryptSecret(parsed);
      if (parsed.username && password) return { username: parsed.username, password };
    } catch {
      // 文件不存在或损坏时重建，下面重新生成。
    }
    const password = crypto.randomBytes(24).toString('base64url');
    const record = { username: ENGINE_USERNAME, ...encryptSecret(password), createdAt: new Date().toISOString() };
    fs.mkdirSync(dataHome, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(record, null, 2), { encoding: 'utf-8', mode: 0o600 });
    return { username: ENGINE_USERNAME, password };
  }

  function appendLog(chunk) {
    state.logTail = (state.logTail + chunk).slice(-LOG_TAIL_LIMIT);
    try {
      if (state.dataHome) {
        const logDir = path.join(state.dataHome, 'logs');
        fs.mkdirSync(logDir, { recursive: true });
        const logFile = path.join(logDir, 'engine.log');
        // S6-04：engine.log 不能无限追加——超过阈值轮转为 .1/.2/.3 并保留最近 3 份。
        rotateEngineLogIfNeeded(logFile);
        fs.appendFileSync(logFile, chunk, 'utf-8');
      }
    } catch {
      // 日志写入失败不影响引擎运行。
    }
  }

  const ENGINE_LOG_MAX_BYTES = 5 * 1024 * 1024;
  const ENGINE_LOG_KEEP_FILES = 3;
  function rotateEngineLogIfNeeded(logFile) {
    let size = 0;
    try {
      size = fs.statSync(logFile).size;
    } catch {
      return;
    }
    if (size < ENGINE_LOG_MAX_BYTES) return;
    for (let index = ENGINE_LOG_KEEP_FILES - 1; index >= 1; index -= 1) {
      const from = `${logFile}.${index}`;
      if (!fs.existsSync(from)) continue;
      try {
        fs.renameSync(from, `${logFile}.${index + 1}`);
      } catch {
        // 单个历史文件轮转失败继续，不阻断后续日志写入
      }
    }
    try {
      fs.renameSync(logFile, `${logFile}.1`);
    } catch {
      // 被占用等情况下保留原文件继续追加，下次再尝试轮转
    }
  }

  function findFreePort() {
    return new Promise((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        server.close(() => resolve(port));
      });
    });
  }

  function baseUrl() {
    return `http://127.0.0.1:${state.port}`;
  }

  /** 常驻引擎进程。开发态工作目录必须是 monitor 根，CLI 才能导入 apps 包。 */
  async function spawnEngine({ monitorRoot, runner, dataHome, port }) {
    const env = {
      ...process.env,
      BIDMONITOR_WORKBENCH_HOME: dataHome,
      BIDMONITOR_SECURITY_DB: path.join(dataHome, 'data', 'security.db'),
      // 本机 HTTP 回环，Secure Cookie 会导致调试期行为不一致；上游 README 亦以此方式说明。
      BIDMONITOR_COOKIE_SECURE: '0',
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    };
    const proc = spawn(runner.command, runner.serveArgs(port), {
      cwd: monitorRoot,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onChunk = (stream) => (buffer) => {
      const text = buffer.toString('utf-8');
      appendLog(stream === 'err' ? `[engine:err] ${text}` : text);
    };
    proc.stdout?.on('data', onChunk('out'));
    proc.stderr?.on('data', onChunk('err'));
    proc.once('exit', (code, signal) => {
      if (closed) return;
      child = null;
      if (state.status === 'ready' || state.status === 'starting') {
        setStatus('error', { error: `监测引擎进程已退出（code=${code} signal=${signal || '-'}）` });
      }
    });
    proc.once('error', (error) => {
      if (closed) return;
      setStatus('error', { error: `无法启动监测引擎：${error.message}` });
    });
    return proc;
  }

  async function waitHealthy() {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    let lastError = '';
    while (Date.now() < deadline) {
      if (!child) throw new Error(state.error || '监测引擎进程未运行');
      try {
        const response = await fetch(`${baseUrl()}/api/health`, {
          signal: AbortSignal.timeout(3000),
          headers: { accept: 'application/json' },
        });
        if (response.ok) {
          const body = await response.json();
          if (body?.app === 'bidmonitor-workbench') {
            /**
             * S6-11：端口是“先探测空闲→关闭→让引擎重新绑定”，存在 TOCTOU 窗口：
             * 其它本地进程可能抢到该端口并伪造 health（app 字段是固定字符串），随后 establishSession
             * 会把引擎账号密码发给它。这里在发送任何凭据之前核对：监听该端口的 PID 必须是我们刚启动的 child。
             */
            const ownership = await verifyHealthResponderOwnership();
            if (!ownership.ok) {
              const error = new Error(ownership.message);
              error.code = 'ENGINE_PORT_OWNERSHIP_MISMATCH';
              throw error;
            }
            return body;
          }
        }
        lastError = `健康检查返回 ${response.status}`;
      } catch (error) {
        if (error?.code === 'ENGINE_PORT_OWNERSHIP_MISMATCH') throw error;
        lastError = error?.message || String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, HEALTH_POLL_MS));
    }
    throw new Error(`监测引擎启动超时：${lastError || '未知原因'}`);
  }

  function execFileText(command, args, timeoutMs = 6000) {
    return new Promise((resolve) => {
      execFile(command, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        resolve({ ok: !error, stdout: String(stdout || '') });
      });
    });
  }

  /** 当前监听指定本地端口的进程 PID 集合（Windows netstat / POSIX lsof）。 */
  async function findListeningPids(port) {
    if (process.platform === 'win32') {
      const { ok, stdout } = await execFileText('netstat', ['-ano', '-p', 'tcp']);
      if (!ok) return null;
      const pids = new Set();
      const suffix = `:${port}`;
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!/^TCP\b/i.test(trimmed)) continue;
        const parts = trimmed.split(/\s+/);
        if (parts.length < 4) continue;
        const local = parts[1] || '';
        const pid = Number(parts[parts.length - 1]);
        if (!Number.isInteger(pid) || pid <= 4) continue;
        if (local.endsWith(suffix)) pids.add(pid);
      }
      return pids;
    }
    const { ok, stdout } = await execFileText('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
    if (!ok && !stdout.trim()) return null;
    return new Set(stdout.split(/\r?\n/).map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value > 4));
  }

  async function verifyHealthResponderOwnership() {
    const expectedPid = child?.pid;
    if (!expectedPid) return { ok: false, message: '无法确认端口归属：监测引擎进程标识缺失' };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const pids = await findListeningPids(state.port);
      if (pids) {
        if (pids.has(expectedPid)) return { ok: true };
        return {
          ok: false,
          message: `监测引擎健康检查响应的端口 ${state.port} 不属于本次启动的引擎进程（期望 PID ${expectedPid}，实际监听 PID ${[...pids].join('、') || '未知'}）；已拒绝发送账号凭据。请检查端口是否被其它程序占用后重试。`,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return { ok: false, message: `无法确认端口 ${state.port} 的监听进程归属（系统端口查询不可用），已拒绝向健康检查响应方发送账号凭据。` };
  }

  /** 运行引擎的 manage 子命令；用于建账号与重置本服务专用账号的密码。 */
  function runManage(monitorRoot, runner, dataHome, args, passwordFile) {
    return new Promise((resolve) => {
      const env = {
        ...process.env,
        BIDMONITOR_WORKBENCH_HOME: dataHome,
        BIDMONITOR_SECURITY_DB: path.join(dataHome, 'data', 'security.db'),
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
      };
      const proc = spawn(runner.command, [
        ...runner.manageArgs(args),
        '--username',
        ENGINE_USERNAME,
        '--password-file',
        passwordFile,
      ], { cwd: monitorRoot, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      proc.stdout?.on('data', (buffer) => { output += buffer.toString('utf-8'); });
      proc.stderr?.on('data', (buffer) => { output += buffer.toString('utf-8'); });
      /**
       * S6-03：manage 子进程没有超时/强杀。若它因数据库锁、等待输入或杀毒拦截而永不退出，
       * start() 就永远不 settle，状态卡在 starting，之后所有请求都 await 同一个 Promise。
       * 这里加超时并杀掉整个进程树。
       */
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        output += '\n[账号准备超时，已终止 manage 子进程]';
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          } else {
            proc.kill('SIGKILL');
          }
        } catch {
          // 进程可能已退出
        }
        finish({ ok: false, output });
      }, MANAGE_TIMEOUT_MS);
      proc.once('error', (error) => finish({ ok: false, output: `${output}${error.message}` }));
      proc.once('exit', (code) => finish({ ok: code === 0, output }));
    });
  }

  /** 账号准备：先建，失败说明已存在则重置密码，保证本服务始终能登录自己的账号。 */
  async function provisionAccount({ monitorRoot, runner, dataHome, password }) {
    const passwordFile = path.join(os.tmpdir(), `ants-bidmonitor-${crypto.randomUUID()}.txt`);
    fs.writeFileSync(passwordFile, password, { encoding: 'utf-8', mode: 0o600 });
    try {
      const created = await runManage(monitorRoot, runner, dataHome, ['create-user', '--role', 'admin'], passwordFile);
      if (created.ok) return;
      const reset = await runManage(monitorRoot, runner, dataHome, ['reset-password'], passwordFile);
      if (!reset.ok) {
        throw new Error(`无法准备引擎账号：${(reset.output || created.output || '').trim().slice(-400)}`);
      }
    } finally {
      try {
        fs.rmSync(passwordFile, { force: true });
      } catch {
        // 临时密码文件清理失败不影响后续流程。
      }
    }
  }

  function extractSessionCookie(response) {
    const raw = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
    for (const entry of raw) {
      const match = /bidmonitor_session=([^;]+)/.exec(entry || '');
      if (match) return match[1];
    }
    return '';
  }

  async function authFetch(method, apiPath, body) {
    const headers = { accept: 'application/json' };
    if (cookie) headers.cookie = `bidmonitor_session=${cookie}`;
    if (method !== 'GET' && csrf) headers['x-csrf-token'] = csrf;
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    return fetch(`${baseUrl()}${apiPath}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }

  async function login(credentials) {
    const response = await authFetch('POST', '/api/auth/login', {
      username: credentials.username,
      password: credentials.password,
    });
    if (!response.ok) {
      const detail = await safeDetail(response);
      const error = new Error(detail || `登录监测引擎失败（${response.status}）`);
      error.status = response.status;
      throw error;
    }
    cookie = extractSessionCookie(response);
    if (!cookie) throw new Error('监测引擎登录成功但未返回会话 Cookie');
    // 会话 csrf 与登录返回的 csrf 同源，仍以 /api/auth/me 为准确认身份已生效。
    const me = await authFetch('GET', '/api/auth/me');
    if (!me.ok) throw new Error(`监测引擎会话校验失败（${me.status}）`);
    const profile = await me.json();
    csrf = profile?.csrf || '';
    return profile?.user || null;
  }

  async function safeDetail(response) {
    try {
      const body = await response.json();
      if (typeof body?.detail === 'string') return body.detail;
      if (Array.isArray(body?.detail)) return body.detail.map((item) => item?.msg || '').filter(Boolean).join('；');
    } catch {
      // 非 JSON 错误体（如代理页）不解析。
    }
    return '';
  }

  async function establishSession() {
    const monitorRoot = state.monitorRoot;
    const dataHome = state.dataHome;
    const runner = resolveRunner(monitorRoot);
    state.pythonPath = runner.command;
    const credentials = loadOrCreateCredentials(dataHome);
    try {
      return await login(credentials);
    } catch (error) {
      if (error.status !== 401 && error.status !== 429) throw error;
      // 401：账号可能被重置过；429：本机连试次数用尽。两种情况都用重置密码重建本账号。
      await provisionAccount({ monitorRoot, runner, dataHome, password: credentials.password });
      return login(credentials);
    }
  }

  async function start() {
    if (closed) throw new Error('监测引擎已关闭');
    if (state.status === 'ready' && child) return getStatus();
    if (startPromise) return startPromise;
    startPromise = (async () => {
      const monitorRoot = resolveMonitorRoot();
      const dataHome = resolveDataHome();
      state.monitorRoot = monitorRoot;
      state.dataHome = dataHome;
      if (!fs.existsSync(monitorRoot)) {
        throw new Error(`未找到监测引擎目录：${monitorRoot}（可用 ANTS_MONITOR_ROOT 指定）`);
      }
      fs.mkdirSync(path.join(dataHome, 'data'), { recursive: true });
      const runner = resolveRunner(monitorRoot);
      state.pythonPath = runner.command;
      // 开发态必须能跑 run_workbench.py；冻结态必须有 engine 可执行文件，否则给出可操作的报错。
      if (runner.kind === 'python' && !fs.existsSync(path.join(monitorRoot, 'run_workbench.py'))) {
        throw new Error(`监测引擎源码缺失：${path.join(monitorRoot, 'run_workbench.py')}`);
      }
      const port = await findFreePort();
      setStatus('starting', { port, error: '' });
      child = await spawnEngine({ monitorRoot, runner, dataHome, port });
      const health = await waitHealthy();
      const user = await establishSession();
      state.startedAt = Date.now();
      state.version = String(health.version || '');
      setStatus('ready', { error: '', version: state.version });
      return { ...getStatus(), user: user?.username || '' };
    })().catch((error) => {
      const message = error?.message || String(error);
      setStatus('error', { error: message });
      // 启动失败时清掉进程，允许下次重试。
      try { child?.kill(); } catch { /* 进程可能已退出 */ }
      child = null;
      throw error;
    }).finally(() => {
      startPromise = null;
    });
    return startPromise;
  }

  /** 统一出口：401 自动重登一次，403 且属 CSRF 失效时刷新 csrf 再试一次。 */
  async function request(method, apiPath, body) {
    await start();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await authFetch(method, apiPath, body);
      if (response.ok) {
        const text = await response.text();
        return text ? JSON.parse(text) : null;
      }
      if (attempt === 0 && response.status === 401) {
        await establishSession();
        continue;
      }
      const detail = await safeDetail(response);
      if (attempt === 0 && response.status === 403 && /验证失败/.test(detail)) {
        const me = await authFetch('GET', '/api/auth/me');
        if (me.ok) {
          csrf = (await me.json())?.csrf || csrf;
          continue;
        }
      }
      const error = new Error(detail || `监测引擎请求失败（${response.status}）`);
      error.status = response.status;
      throw error;
    }
    throw new Error('监测引擎请求重试后仍未成功');
  }

  function buildQuery(params = {}) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item === '' || item === null || item === undefined) continue;
          search.append(key, String(item));
        }
        continue;
      }
      search.set(key, String(value));
    }
    const query = search.toString();
    return query ? `?${query}` : '';
  }

  async function searchNotices(params) {
    return request('GET', `/api/projects${buildQuery(params)}`);
  }

  async function getMeta() {
    return request('GET', '/api/meta?compact=true');
  }

  async function getCollectionStatus() {
    return request('GET', '/api/collection/status');
  }

  /**
   * 供 Main 侧打开引擎自带工作台界面使用（含采集/来源/订阅/预警/审计）。
   * 只返回端口与会话 Cookie，不向 Renderer 暴露；调用前确保引擎已就绪。
   */
  async function getSession() {
    await start();
    if (!cookie) throw new Error('监测引擎会话尚未建立');
    return { port: state.port, cookie, version: state.version };
  }

  async function close() {
    closed = true;
    const proc = child;
    child = null;
    if (!proc) return;
    try {
      proc.kill();
    } catch (error) {
      console.warn('[bidmonitor] 关闭监测引擎失败', error?.message || String(error));
    }
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return {
    getStatus,
    start,
    close,
    // 通用出口：只给 Main 侧其它服务/后续阶段使用，不经 preload 暴露给 Renderer。
    request,
    searchNotices,
    getMeta,
    getCollectionStatus,
    getSession,
  };
}

module.exports = { createBidMonitorSidecar };
