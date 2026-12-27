const { spawn, execFile, execFileSync } = require('node:child_process');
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
/** 登录限流退避：引擎侧 login 失败过多会限流约 15 分钟，本服务期间不再自动尝试。 */
const LOGIN_RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000;
/** 下载附件到内存的硬上限（与 tenderAttachmentService 的落盘上限一致）。 */
const MAX_ATTACHMENT_BYTES = 80 * 1024 * 1024;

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
  /** 登录接口 429 后的退避截止时间戳（仅本进程内存，不落盘）。 */
  let loginBackoffUntil = 0;
  /** safeStorage 不可用时的进程内临时密码（绝不落盘，重启即失效并由 manage 重置）。 */
  let volatileCredential = '';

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

  /**
   * 账号文件：只用系统安全存储（Electron safeStorage，Windows 下为 DPAPI）加密后落盘。
   * safeStorage 不可用时**绝不落盘明文或可逆 Base64**：改为进程内随机的临时密码，
   * 下次启动重新生成，并由 manage reset-password 重置本服务专用账号。
   */
  function accountPath(dataHome) {
    return path.join(dataHome, 'engine-account.json');
  }

  /** 返回 safeStorage 加密记录；不可用时返回 null（调用方不得自行编码明文落盘）。 */
  function encryptSecret(text) {
    try {
      const { safeStorage } = require('electron');
      if (safeStorage?.isEncryptionAvailable?.()) {
        return { cipher: 'safeStorage', value: safeStorage.encryptString(text).toString('base64') };
      }
    } catch {
      // safeStorage 不可用：降级为进程内临时凭据，不落盘。
    }
    return null;
  }

  function decryptSecret(record) {
    if (!record || record.cipher !== 'safeStorage') return '';
    try {
      const { safeStorage } = require('electron');
      return safeStorage.decryptString(Buffer.from(record.value, 'base64'));
    } catch {
      return '';
    }
  }

  function loadOrCreateCredentials(dataHome) {
    const file = accountPath(dataHome);
    let staleEncrypted = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      const password = decryptSecret(parsed);
      if (parsed.username && password) return { username: parsed.username, password, ephemeral: false };
      if (parsed && parsed.cipher === 'safeStorage' && !password) staleEncrypted = true;
      // 旧版本在 safeStorage 不可用时写入的 cipher=plain（可逆 Base64）立即删除，不再使用。
      if (parsed && parsed.cipher && parsed.cipher !== 'safeStorage') {
        try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      }
    } catch {
      // 文件不存在或损坏时重建，下面重新生成。
    }
    const password = volatileCredential || (volatileCredential = crypto.randomBytes(24).toString('base64url'));
    const encrypted = encryptSecret(password);
    if (encrypted) {
      const record = { username: ENGINE_USERNAME, ...encrypted, createdAt: new Date().toISOString() };
      fs.mkdirSync(dataHome, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(record, null, 2), { encoding: 'utf-8', mode: 0o600 });
      return { username: ENGINE_USERNAME, password, ephemeral: false };
    }
    // safeStorage 不可用时不能落盘任何可逆密文；旧密文无法解密时也清理，避免下次恢复 safeStorage 后解出过期密码。
    if (staleEncrypted) {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
    return { username: ENGINE_USERNAME, password, ephemeral: true };
  }

  /**
   * 日志异步化：stdout/stderr 的每个 chunk 只进内存队列，由 256ms 定时器批量落盘，
   * 不再逐块 appendFileSync + statSync（引擎刷日志时阻塞 Electron Main 事件循环）。
   * - state.logTail 仍同步更新，getStatus 立即可见；
   * - 落盘通过 flushLogs() 串行排空，所有写入错误在内部吞掉，不产生未处理 rejection；
   * - 关闭/进程退出时尽力刷出剩余队列。
   */
  const LOG_FLUSH_INTERVAL_MS = 256;
  let logQueue = '';
  let logFlushTimer = null;
  let logDrainPromise = null;
  let logDirReady = '';
  const logSize = { file: '', bytes: 0 };

  function appendLog(chunk) {
    const text = String(chunk ?? '');
    if (!text) return;
    state.logTail = (state.logTail + text).slice(-LOG_TAIL_LIMIT);
    if (!state.dataHome) return;
    logQueue += text;
    // 防御极端刷屏：内存队列同样受日志上限约束，只保留最新内容（磁盘侧仍按 5MB 轮转）。
    if (logQueue.length > ENGINE_LOG_MAX_BYTES) logQueue = logQueue.slice(-ENGINE_LOG_MAX_BYTES);
    scheduleLogFlush();
  }

  function scheduleLogFlush() {
    if (logFlushTimer || logDrainPromise) return;
    logFlushTimer = setTimeout(() => {
      logFlushTimer = null;
      void flushLogs();
    }, LOG_FLUSH_INTERVAL_MS);
    // 不因日志定时器拖住进程退出；退出时由 exit 钩子尽力同步刷出剩余队列。
    logFlushTimer.unref?.();
  }

  const ENGINE_LOG_MAX_BYTES = 5 * 1024 * 1024;
  const ENGINE_LOG_KEEP_FILES = 3;
  /**
   * S6-04：engine.log 超过阈值轮转为 .1/.2/.3 并保留最近 3 份。
   * 轮转检查降频：按累计写入量判断，只有跨过阈值时才 stat 复核；普通 flush 不再逐块 statSync。
   */
  async function rotateEngineLogIfNeeded(logFile) {
    if (logSize.file !== logFile) {
      logSize.file = logFile;
      try {
        logSize.bytes = (await fs.promises.stat(logFile)).size;
      } catch {
        logSize.bytes = 0;
      }
    }
    // 累计大小未达阈值：直接跳过 stat 与轮转。
    if (logSize.bytes < ENGINE_LOG_MAX_BYTES) return;
    // 到达阈值：stat 复核真实大小（容忍外部截断/删除）。
    try {
      logSize.bytes = (await fs.promises.stat(logFile)).size;
    } catch {
      logSize.bytes = 0;
      return;
    }
    if (logSize.bytes < ENGINE_LOG_MAX_BYTES) return;
    for (let index = ENGINE_LOG_KEEP_FILES - 1; index >= 1; index -= 1) {
      const from = `${logFile}.${index}`;
      try {
        await fs.promises.rename(from, `${logFile}.${index + 1}`);
      } catch {
        // 单个历史文件轮转失败继续，不阻断后续日志写入
      }
    }
    try {
      await fs.promises.rename(logFile, `${logFile}.1`);
      logSize.bytes = 0;
    } catch {
      // 被占用等情况下保留原文件继续追加，下一批写入时再尝试轮转
    }
  }

  async function writeLogBatch(batch) {
    const dataHome = state.dataHome;
    if (!dataHome) return;
    const logDir = path.join(dataHome, 'logs');
    const logFile = path.join(logDir, 'engine.log');
    if (logDirReady !== logDir) {
      await fs.promises.mkdir(logDir, { recursive: true });
      logDirReady = logDir;
    }
    await rotateEngineLogIfNeeded(logFile);
    await fs.promises.appendFile(logFile, batch, 'utf-8');
    if (logSize.file === logFile) logSize.bytes += Buffer.byteLength(batch, 'utf-8');
  }

  /** 排空日志队列：异步、串行、绝不 reject。定时器、close() 与退出钩子共用。 */
  async function flushLogs() {
    if (logFlushTimer) {
      clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }
    while (logQueue) {
      if (!logDrainPromise) {
        logDrainPromise = (async () => {
          try {
            while (logQueue) {
              const batch = logQueue;
              logQueue = '';
              try {
                await writeLogBatch(batch);
              } catch {
                // 日志写入失败不影响引擎运行，也不向调用方抛错。
              }
            }
          } finally {
            logDrainPromise = null;
          }
        })();
      }
      await logDrainPromise;
    }
  }

  /** 进程退出时最后尽力同步刷出队列（异步写入来不及完成时兜底）。 */
  const flushLogsOnExit = () => {
    try {
      if (!logQueue || !state.dataHome) return;
      const logDir = path.join(state.dataHome, 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(path.join(logDir, 'engine.log'), logQueue, 'utf-8');
      logQueue = '';
    } catch {
      // 退出阶段无法补救，忽略。
    }
  };
  process.once('exit', flushLogsOnExit);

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
      // POSIX 下创建独立进程组，close/失败时才能用 kill(-pid) 连同其派生 worker 一起清理。
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const onChunk = (stream) => (buffer) => {
      const text = buffer.toString('utf-8');
      appendLog(stream === 'err' ? `[engine:err] ${text}` : text);
    };
    proc.stdout?.on('data', onChunk('out'));
    proc.stderr?.on('data', onChunk('err'));
    proc.once('exit', (code, signal) => {
      if (child === proc) child = null;
      if (closed) return;
      if (state.status === 'ready' || state.status === 'starting') {
        setStatus('error', { error: `监测引擎进程已退出（code=${code} signal=${signal || '-'}）` });
      }
    });
    proc.once('error', (error) => {
      // spawn 失败（如可执行文件缺失/无权限）时清掉 child，让 waitHealthy 立即失败而不是空转 90 秒。
      if (child === proc) child = null;
      if (closed) return;
      setStatus('error', { error: `无法启动监测引擎：${error.message}`, port: 0 });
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
        if (!child) throw new Error(state.error || lastError || '监测引擎进程未运行');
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
    // 临时密码文件不再放公共 os.tmpdir()：放 dataHome 下专属 mkdtemp 目录，尽力用 ACL 限制为当前用户，并整体清理。
    fs.mkdirSync(dataHome, { recursive: true });
    const tempDir = fs.mkdtempSync(path.join(dataHome, '.tmp-account-'));
    try { fs.chmodSync(tempDir, 0o700); } catch { /* Windows 下由 ACL 控制 */ }
    if (process.platform === 'win32') {
      try {
        const user = process.env.USERNAME || os.userInfo().username;
        if (user) {
          execFileSync('icacls', [tempDir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`], {
            windowsHide: true,
            timeout: 3000,
            stdio: 'ignore',
          });
        }
      } catch {
        // icacls 不可用时仍保证目录在用户 dataHome 下且权限收紧为尽力而为。
      }
    }
    const passwordFile = path.join(tempDir, 'password.txt');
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
        fs.rmSync(tempDir, { recursive: true, force: true });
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
    if (method !== 'GET' && method !== 'HEAD' && csrf) headers['x-csrf-token'] = csrf;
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
      if (response.status === 429) {
        // 429 = 登录尝试次数过多被限流：只进入退避，绝不重置密码/踢出已有会话（那些操作可能加剧锁定）。
        const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), LOGIN_RATE_LIMIT_BACKOFF_MS);
        loginBackoffUntil = Math.max(loginBackoffUntil, Date.now() + Math.max(retryAfterMs, LOGIN_RATE_LIMIT_BACKOFF_MS));
        throw createRateLimitError(detail);
      }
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
      // 只读一次正文：兼容 JSON 错误体、纯文本错误体，以及代理/引擎异常时返回的 HTML 页面。
      const text = await response.text();
      if (!text) return '';
      try {
        const body = JSON.parse(text);
        if (typeof body?.detail === 'string') return body.detail;
        if (Array.isArray(body?.detail)) return body.detail.map((item) => item?.msg || '').filter(Boolean).join('；');
        if (typeof body?.message === 'string') return body.message;
      } catch {
        // 非 JSON：压缩空白并剥离标签，限制长度，保证错误提示可读且不刷屏。
      }
      return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    } catch {
      // 读取响应体失败时不阻断错误上抛。
    }
    return '';
  }

  function parseRetryAfter(value, fallbackMs) {
    const text = String(value || '').trim();
    if (!text) return fallbackMs;
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds, 3600) * 1000;
    const at = Date.parse(text);
    if (Number.isFinite(at)) return Math.min(Math.max(at - Date.now(), 1000), 3600 * 1000);
    return fallbackMs;
  }

  function createRateLimitError(detail = '') {
    const seconds = Math.max(1, Math.ceil((loginBackoffUntil - Date.now()) / 1000));
    const minutes = Math.max(1, Math.ceil(seconds / 60));
    const error = new Error(
      `监测引擎登录尝试次数过多（HTTP 429），已暂停自动登录与密码重置，请约 ${minutes} 分钟后再试`
      + `${detail ? `：${detail}` : ''}`,
    );
    error.status = 429;
    error.retryAfterSeconds = seconds;
    error.code = 'ENGINE_LOGIN_RATE_LIMITED';
    return error;
  }

  function createNetworkError(error, apiPath) {
    if (error?.status) return error;
    const wrapped = new Error(`无法连接监测引擎（${apiPath}）：${error?.message || String(error)}`);
    wrapped.code = error?.code || 'ENGINE_UNREACHABLE';
    wrapped.network = true;
    return wrapped;
  }

  function isReplayableMethod(method) {
    const upper = String(method || 'GET').toUpperCase();
    return upper === 'GET' || upper === 'HEAD';
  }

  async function establishSession() {
    if (loginBackoffUntil > Date.now()) throw createRateLimitError();
    const monitorRoot = state.monitorRoot;
    const dataHome = state.dataHome;
    const runner = resolveRunner(monitorRoot);
    state.pythonPath = runner.command;
    const credentials = loadOrCreateCredentials(dataHome);
    if (credentials.ephemeral) {
      // 无可用的安全持久化凭据（例如 safeStorage 不可用）：直接创建/重置本服务账号后登录，
      // 不先用随机临时密码尝试旧密码，避免每次重启烧掉一次登录失败配额甚至触发 429。
      await provisionAccount({ monitorRoot, runner, dataHome, password: credentials.password });
      return login(credentials);
    }
    try {
      return await login(credentials);
    } catch (error) {
      // 429：只退避并上抛可读错误，不重置密码（重置可能踢出会话，且限流窗口内重试登录仍会失败）。
      if (error.status === 429) throw error;
      // 仅 401 才用重置密码重建本服务专用账号；网络错误/5xx/403 等原样上抛，不盲目改密码。
      if (error.status !== 401) throw error;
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
      // 登录 429 时保留已有引擎进程与端口；退避结束后直接复用该引擎恢复会话，不再重复 spawn。
      if (child && state.port) {
        if (loginBackoffUntil > Date.now()) throw createRateLimitError();
        try {
          const health = await waitHealthy();
          const user = await establishSession();
          state.startedAt = state.startedAt || Date.now();
          state.version = String(health.version || '');
          setStatus('ready', { error: '', version: state.version });
          return { ...getStatus(), user: user?.username || '' };
        } catch (error) {
          if (error?.status === 429 || error?.code === 'ENGINE_LOGIN_RATE_LIMITED') {
            if (!closed) setStatus('error', { error: error.message || String(error) });
            throw error;
          }
          const proc = child;
          child = null;
          cookie = '';
          csrf = '';
          await killProcessTree(proc);
        }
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
    })().catch(async (error) => {
      const message = error?.message || String(error);
      if (!closed) setStatus('error', { error: message });
      // 登录限流（429）：保留引擎与端口，等退避结束后复用现有引擎，不杀进程、不重复启动。
      if (error?.status === 429 || error?.code === 'ENGINE_LOGIN_RATE_LIMITED') {
        state.error = message;
        throw error;
      }
      // 启动失败时杀掉整个进程树并清理状态，允许下次重试。
      const proc = child;
      child = null;
      cookie = '';
      csrf = '';
      await killProcessTree(proc);
      throw error;
    }).finally(() => {
      startPromise = null;
    });
    return startPromise;
  }

  /**
   * 通用 JSON 请求出口。
   * - 仅 GET/HEAD 允许自动重放：网络错误有限重试一次；401 自动重登后重放一次。
   * - 写操作（POST/PATCH/PUT/DELETE 等）绝不自动重放：401 时重建会话后报错让用户重试；
   *   403 时刷新 csrf（若 csrf 确实变化，说明是安全校验失效而不是权限不足）后报错让用户重试。
   * - 429 不重置密码/不踢会话，只返回带等待时间的可读错误。
   * - 2xx 但非 JSON 的响应给出可读错误，不抛出原始 SyntaxError。
   */
  async function request(method, apiPath, body) {
    const upper = String(method || 'GET').toUpperCase();
    const replayable = isReplayableMethod(upper);
    let networkRetried = false;
    let authReplayed = false;
    await start();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      let response;
      try {
        response = await authFetch(upper, apiPath, body);
      } catch (error) {
        if (replayable && !networkRetried) {
          networkRetried = true;
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        throw createNetworkError(error, apiPath);
      }
      if (response.ok) {
        const text = await response.text();
        if (!text) return null;
        try {
          return JSON.parse(text);
        } catch {
          const preview = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
          const error = new Error(`监测引擎返回了非 JSON 响应（HTTP ${response.status}）：${preview || '空内容'}`);
          error.status = response.status;
          error.code = 'ENGINE_NON_JSON_RESPONSE';
          throw error;
        }
      }
      if (response.status === 401) {
        if (replayable && !authReplayed) {
          authReplayed = true;
          await establishSession();
          continue;
        }
        if (!replayable) {
          // 写操作不自动重放：重建会话供用户手动重试，但本次操作明确失败（避免重复提交）。
          try { await establishSession(); } catch { /* 保留原始 401 错误 */ }
          const error = new Error('监测引擎会话已失效（HTTP 401），本次操作未执行，请重试');
          error.status = 401;
          throw error;
        }
        const error = new Error('监测引擎会话已失效（HTTP 401），请稍后重试');
        error.status = 401;
        throw error;
      }
      if (response.status === 429) {
        const detail = await safeDetail(response);
        const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), 60 * 1000);
        const waitSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
        const error = new Error(
          `监测引擎请求过于频繁（HTTP 429），请 ${waitSeconds} 秒后再试${detail ? `：${detail}` : ''}`,
        );
        error.status = 429;
        error.retryAfterSeconds = waitSeconds;
        throw error;
      }
      if (response.status === 403) {
        const detail = await safeDetail(response);
        if (!replayable) {
          // 不依赖具体错误文案判断 CSRF：刷新 /api/auth/me 的 csrf，若确实变化则提示重试，否则按权限/解锁问题上抛。
          const previousCsrf = csrf;
          try {
            const me = await authFetch('GET', '/api/auth/me');
            if (me.ok) {
              const profile = await me.json();
              csrf = profile?.csrf || csrf;
            }
          } catch { /* 刷新失败时保留原 csrf */ }
          if (csrf && csrf !== previousCsrf) {
            const error = new Error('监测引擎会话安全校验已失效，已刷新校验令牌，请重试本次操作（本次操作未执行）');
            error.status = 403;
            error.code = 'ENGINE_CSRF_REFRESHED';
            throw error;
          }
        }
        const error = new Error(
          detail || `监测引擎拒绝了本次请求（HTTP 403）：权限不足或来源未解锁`,
        );
        error.status = 403;
        throw error;
      }
      const detail = await safeDetail(response);
      const error = new Error(detail || `监测引擎请求失败（HTTP ${response.status}）`);
      error.status = response.status;
      throw error;
    }
    throw new Error('监测引擎请求重试后仍未成功');
  }

  /** 流式读取响应体并限制大小，超过上限立即取消，避免整包读进内存。 */
  async function readResponseLimited(response, limitBytes) {
    const body = response.body;
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          total += chunk.length;
          if (total > limitBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw new Error(`附件过大（超过 ${(limitBytes / 1024 / 1024).toFixed(0)}MB），已中止下载`);
          }
          chunks.push(chunk);
        }
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
      return Buffer.concat(chunks, total);
    }
    const fallback = Buffer.from(await response.arrayBuffer());
    if (fallback.length > limitBytes) throw new Error('附件过大，超过上限');
    return fallback;
  }

  /**
   * 通过引擎下载已归档附件（带 Main 侧会话 Cookie，不经 Renderer）。
   * 返回原始二进制内容与响应头；401 自动重登一次（GET 幂等）。
   * 403/404/409/429 等给出可读错误并保留 status，调用方不得静默当作「无附件」。
   */
  async function downloadAttachment(attachmentId, options = {}) {
    const id = String(attachmentId || '').trim();
    if (!id) throw new Error('缺少附件标识');
    const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_ATTACHMENT_BYTES;
    const apiPath = `/api/attachments/${encodeURIComponent(id)}/download`;
    let networkRetried = false;
    let authReplayed = false;
    await start();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      let response;
      try {
        response = await authFetch('GET', apiPath);
      } catch (error) {
        if (!networkRetried) {
          networkRetried = true;
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        throw createNetworkError(error, apiPath);
      }
      if (response.status === 401) {
        if (!authReplayed) {
          authReplayed = true;
          await establishSession();
          continue;
        }
        const error = new Error('监测引擎会话已失效（HTTP 401），无法下载附件');
        error.status = 401;
        throw error;
      }
      if (!response.ok) {
        const detail = await safeDetail(response);
        let message;
        if (response.status === 404) message = `附件不存在或引擎尚未收录（HTTP 404）${detail ? `：${detail}` : ''}`;
        else if (response.status === 409) message = detail || '附件尚未下载完成或文件不可用（HTTP 409），请重新抓取正文与附件';
        else if (response.status === 403) message = `无权下载该附件（HTTP 403）：${detail || '来源未解锁或账号权限不足'}`;
        else if (response.status === 429) message = `监测引擎请求过于频繁（HTTP 429），请稍后再试${detail ? `：${detail}` : ''}`;
        else message = detail || `附件下载失败（HTTP ${response.status}）`;
        const error = new Error(message);
        error.status = response.status;
        throw error;
      }
      const contentLength = Number(response.headers.get('content-length') || 0);
      if (contentLength > maxBytes) {
        throw new Error(`附件过大（${(contentLength / 1024 / 1024).toFixed(1)}MB），超过上限`);
      }
      const buffer = await readResponseLimited(response, maxBytes);
      if (!buffer.length) throw new Error('监测引擎返回的附件内容为空');
      return {
        buffer,
        contentType: response.headers.get('content-type') || 'application/octet-stream',
        contentDisposition: response.headers.get('content-disposition') || '',
      };
    }
    throw new Error('附件下载重试后仍未成功');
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

  function killProcessTree(proc) {
    if (!proc) return Promise.resolve();
    const pid = proc.pid;
    if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
    try {
      if (process.platform === 'win32' && pid) {
        // Windows 下引擎可能再派生子进程（采集/模型 worker），必须按进程树强杀。
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        try { process.kill(-pid, 'SIGTERM'); } catch { proc.kill('SIGTERM'); }
      }
    } catch {
      try { proc.kill(); } catch { /* 进程可能已退出 */ }
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          if (proc.exitCode === null && proc.signalCode === null) {
            if (process.platform !== 'win32' && pid) {
              try { process.kill(-pid, 'SIGKILL'); } catch { proc.kill('SIGKILL'); }
            } else {
              proc.kill('SIGKILL');
            }
          }
        } catch { /* ignore */ }
        finish();
      }, 3000);
      proc.once('exit', finish);
    });
  }

  async function close() {
    closed = true;
    cookie = '';
    csrf = '';
    loginBackoffUntil = 0;
    const proc = child;
    child = null;
    // 杀掉整个进程树并清理状态（端口/版本/启动时间/错误），状态置为 stopped。
    await killProcessTree(proc);
    state.port = 0;
    state.version = '';
    state.startedAt = 0;
    state.error = '';
    state.status = 'stopped';
    // 最佳努力刷出剩余日志；flushLogs 内部捕获写入错误，不会产生未处理 rejection。
    try { await flushLogs(); } catch { /* ignore */ }
    process.removeListener('exit', flushLogsOnExit);
    emit();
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
    downloadAttachment,
  };
}

module.exports = { createBidMonitorSidecar };
