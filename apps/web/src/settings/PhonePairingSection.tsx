import { useEffect, useRef, useState } from 'react';
import { QrCode, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';
import './phone-pairing.css';

/**
 * Phone pairing, embedded from the desktop service.
 *
 * The pairing service itself is owned by the Windows desktop app and served at
 * the fixed loopback URL below; this section only hosts it. The iframe is
 * mounted by the settings shell when this section is opened, so no request is
 * made until someone actually looks at pairing. The embedded page announces
 * itself with a `postMessage` handshake; until that arrives the panel honestly
 * says it is waiting, and after three seconds it points at Open.cmd instead of
 * pretending a phone is connected. No pairing codes are handled here.
 */
export const PAIRING_EMBED_URL = 'http://127.0.0.1:48921/pairing?embed=1';
/** The exact origin the handshake must come from — the embedded page's own origin. */
export const PAIRING_EMBED_ORIGIN = new URL(PAIRING_EMBED_URL).origin;
const READY_MESSAGE_TYPE = 'orchester-pairing-ready';
const READY_TIMEOUT_MS = 3_000;

type PairingStatus = 'waiting' | 'ready' | 'stalled';

export function PhonePairingSection(props: { readonly demo?: boolean }) {
  const { t } = useI18n();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [status, setStatus] = useState<PairingStatus>('waiting');
  // Bumping the key remounts the iframe, which is the reload: a fresh document,
  // a fresh handshake window. Changing `src` alone would not restart the wait.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (props.demo) return undefined;
    setStatus('waiting');
    let settled = false;
    const onMessage = (event: MessageEvent) => {
      // Only the embedded pairing page may declare readiness: exact origin,
      // this attempt's window, and the agreed message type. Anything else on
      // the window's message bus is ignored.
      if (event.origin !== PAIRING_EMBED_ORIGIN) return;
      if (event.source !== frameRef.current?.contentWindow) return;
      const data: unknown = event.data;
      if (typeof data !== 'object' || data === null) return;
      if ((data as { type?: unknown }).type !== READY_MESSAGE_TYPE) return;
      settled = true;
      setStatus('ready');
    };
    window.addEventListener('message', onMessage);
    const timer = setTimeout(() => {
      if (!settled) setStatus('stalled');
    }, READY_TIMEOUT_MS);
    return () => {
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
    };
  }, [attempt, props.demo]);

  return (
    <section className="settings-section settings-section--wide phone-pairing">
      <div className="section-title">
        <div>
          <span className="eyebrow">{t('手机配对')}</span>
          <h2>{t('Selbstlauf 手机配对')}</h2>
        </div>
        <QrCode size={20} />
      </div>
      <p className="section-hint">{t('用手机扫描此面板中的二维码完成配对。配对由本机电脑端服务提供，仅在打开本分区时加载。')}</p>
      <p className="section-hint">{t('局域网网关的监听地址、端口与配对码在「手机远控」分区设置。')}</p>
      {props.demo ? (
        <p role="note">{t('演示模式不提供手机配对。')}</p>
      ) : (
        <>
          <p className="phone-pairing__status" role="status">
            <span className={`state-chip ${status === 'ready' ? 'state-chip--ready' : status === 'stalled' ? 'state-chip--error' : 'state-chip--waiting'}`}>
              <span className="state-chip__dot" />
              {status === 'ready' ? t('配对服务已就绪') : status === 'stalled' ? t('配对服务未响应') : t('正在连接本机配对服务…')}
            </span>
          </p>
          <div className="phone-pairing__frame-wrap" aria-busy={status !== 'ready'}>
            <iframe
              key={attempt}
              ref={frameRef}
              className="phone-pairing__frame"
              src={PAIRING_EMBED_URL}
              title={t('Selbstlauf 手机配对')}
            />
          </div>
          {status === 'stalled' && (
            <div className="phone-pairing__notice" role="alert">
              <p>{t('未收到配对服务的响应。请在 Windows 电脑上运行 Open.cmd 启动电脑端，然后点击重新加载。')}</p>
              <div className="pref-actions">
                <button className="button button--secondary" type="button" onClick={() => setAttempt((current) => current + 1)}>
                  <RefreshCw size={16} />{t('重新加载')}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
