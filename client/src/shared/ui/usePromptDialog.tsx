import { useCallback, useRef, useState, type ReactNode } from 'react';
import AppDialog from './AppDialog';

/**
 * 应用内替代 `window.prompt` 的输入弹窗。
 *
 * 为什么必须有：Electron 渲染层不支持 `window.prompt`（调用即抛
 * "prompt() is and will not be supported."），所以「舍弃原因」「跳过检查原因」
 * 这类必填输入必须走应用内弹窗，否则动作会静默失效。
 */

export interface PromptDialogOptions {
  title: ReactNode;
  description?: ReactNode;
  /** 输入框占位与初始值 */
  placeholder?: string;
  defaultValue?: string;
  /** 确认按钮文案 */
  confirmLabel?: string;
  /** 为空时的校验提示；设置后非空才能提交 */
  requiredMessage?: string;
  /** 多行输入（原因类场景默认多行） */
  multiline?: boolean;
}

interface PendingPrompt extends PromptDialogOptions {
  resolve: (value: string | null) => void;
}

export interface PromptDialogApi {
  /** 打开弹窗并等待结果；取消/关闭返回 null。 */
  ask: (options: PromptDialogOptions) => Promise<string | null>;
  /** 需要挂载到组件树里的弹窗节点。 */
  dialog: ReactNode;
}

export function usePromptDialog(): PromptDialogApi {
  const [pending, setPending] = useState<PendingPrompt | null>(null);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const pendingRef = useRef<PendingPrompt | null>(null);

  const ask = useCallback((options: PromptDialogOptions) => new Promise<string | null>((resolve) => {
    const next: PendingPrompt = { ...options, resolve };
    pendingRef.current = next;
    setValue(options.defaultValue || '');
    setError('');
    setPending(next);
  }), []);

  const settle = useCallback((result: string | null) => {
    const current = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    setError('');
    current?.resolve(result);
  }, []);

  const submit = useCallback(() => {
    if (!pendingRef.current) return;
    const text = value.trim();
    if (pendingRef.current.requiredMessage && !text) {
      setError(pendingRef.current.requiredMessage);
      return;
    }
    settle(text);
  }, [settle, value]);

  const dialog = pending ? (
    <AppDialog
      open
      onOpenChange={(open) => {
        if (!open) settle(null);
      }}
      title={pending.title}
      description={pending.description}
      actions={
        <>
          <button type="button" className="secondary-action" onClick={() => settle(null)}>取消</button>
          <button type="button" className="primary-action" onClick={submit}>{pending.confirmLabel || '确定'}</button>
        </>
      }
    >
      {pending.multiline === false ? (
        <input
          type="text"
          className="prompt-dialog-input"
          autoFocus
          value={value}
          placeholder={pending.placeholder}
          onChange={(event) => { setValue(event.target.value); if (error) setError(''); }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              submit();
            }
          }}
        />
      ) : (
        <textarea
          className="prompt-dialog-input prompt-dialog-textarea"
          autoFocus
          rows={4}
          value={value}
          placeholder={pending.placeholder}
          onChange={(event) => { setValue(event.target.value); if (error) setError(''); }}
        />
      )}
      {error ? <p className="prompt-dialog-error">{error}</p> : null}
    </AppDialog>
  ) : null;

  return { ask, dialog };
}

export default usePromptDialog;
