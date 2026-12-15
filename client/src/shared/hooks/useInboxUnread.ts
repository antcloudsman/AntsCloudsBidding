import { useEffect, useState } from 'react';

/**
 * 收件箱未读数的**共享**轮询（复审 L-6）。
 *
 * 之前 Sidebar（全局徽标）与商机监测页（页面内计数）各起一个 30s 轮询，
 * 同一页面里等于每 30 秒发两次 IPC。这里做成模块级单例：
 * 只有一个 timer，多个组件订阅同一份数值。
 */

const POLL_INTERVAL_MS = 30000;

const listeners = new Set<(count: number) => void>();
let timer: number | null = null;
let current = 0;
let inFlight: Promise<void> | null = null;
let cancelled = false;

async function pullOnce() {
  const bridge = window.yibiao?.inbox;
  if (!bridge?.unreadCount) return;
  try {
    const count = Number(await bridge.unreadCount()) || 0;
    if (cancelled) return;
    current = count;
    listeners.forEach((listener) => listener(current));
  } catch {
    // 引擎未就绪或库未初始化：保持上一次数值
  }
}

function ensurePolling() {
  if (timer !== null) return;
  cancelled = false;
  inFlight = pullOnce();
  timer = window.setInterval(() => {
    inFlight = pullOnce();
  }, POLL_INTERVAL_MS);
}

function stopIfIdle() {
  if (listeners.size > 0) return;
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
  cancelled = true;
  inFlight = null;
}

/** 订阅未读数；多个组件共享同一个轮询。 */
export function useInboxUnread(): number {
  const [count, setCount] = useState(current);

  useEffect(() => {
    const listener = (value: number) => setCount(value);
    listeners.add(listener);
    ensurePolling();
    // 立即同步一次当前值，避免新挂载的组件等到下一轮
    setCount(current);
    return () => {
      listeners.delete(listener);
      stopIfIdle();
    };
  }, []);

  return count;
}

/** 测试/诊断用：手动触发一次拉取。 */
export async function refreshInboxUnread() {
  if (!inFlight) inFlight = pullOnce();
  await inFlight;
  return current;
}
