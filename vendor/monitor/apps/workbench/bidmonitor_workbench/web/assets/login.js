'use strict';
function loginFetchWithTimeout(url, options, timeoutMs) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer;
  if (controller) timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, {...options, ...(controller ? {signal: controller.signal} : {})})
    .catch(error => {
      if (error && error.name === 'AbortError') throw new Error('登录超时，请检查网络后重试');
      throw new Error('连接失败，请检查网络后重试');
    })
    .finally(() => clearTimeout(timer));
}
document.querySelector('#loginForm').addEventListener('submit', async event => {
  event.preventDefault();
  const form=event.currentTarget, button=form.querySelector('button'), error=document.querySelector('#loginError');
  button.disabled=true; error.textContent='';
  try {
    const response=await loginFetchWithTimeout('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.fromEntries(new FormData(form)))},15000);
    const data=await response.json().catch(()=>({}));
    if (!response.ok) {
      const detail=Array.isArray(data.detail) ? data.detail.map(item => item && item.msg).filter(Boolean).join('；') : data.detail;
      throw new Error(detail || '账号或密码错误，或服务暂时不可用，请稍后重试');
    }
    form.reset();
    const destination = /^#(?:project\/[A-Za-z0-9_-]{1,128}|settings\/alerts|alerts|subscriptions|favorites)$/.test(location.hash) ? location.hash : '';
    location.replace('/' + destination);
  } catch (e) { error.textContent=(e && e.message) || '连接失败，请重试'; }
  finally { button.disabled=false; }
});
