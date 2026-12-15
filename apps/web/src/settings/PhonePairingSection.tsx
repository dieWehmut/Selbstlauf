import { useEffect, useRef, useState } from 'react';
import { ExternalLink, QrCode, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';
import './phone-pairing.css';

export const PAIRING_PAGE_URL = 'http://127.0.0.1:48921/pairing';
export const PAIRING_EMBED_URL = PAIRING_PAGE_URL + '?embed=1';
export const PAIRING_EMBED_ORIGIN = new URL(PAIRING_PAGE_URL).origin;
const READY_TIMEOUT_MS = 3_000;

type PairingStatus = 'waiting' | 'ready' | 'stalled';

function PairingPanel() {
  const { t } = useI18n();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [status, setStatus] = useState<PairingStatus>('waiting');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // Even a browser-generated error page can fire a frame load event. Only
    // the local pairing page can confirm readiness for the current attempt.
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current?.contentWindow;
      if (!frame || event.origin !== PAIRING_EMBED_ORIGIN || event.source !== frame) return;
      if (event.data?.type !== 'orchester-pairing-ready') return;
      clearTimeout(timer);
      setStatus('ready');
    };
    const timer = setTimeout(() => setStatus('stalled'), READY_TIMEOUT_MS);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      clearTimeout(timer);
    };
  }, [attempt]);

  const ready = status === 'ready';
  const stalled = status === 'stalled';
  const reload = () => {
    setStatus('waiting');
    setAttempt((current) => current + 1);
  };
  return (
    <>
      <div className="phone-pairing__panel">
        <div className="phone-pairing__service">
          <span role="status" className={`state-chip ${ready ? 'state-chip--ready' : stalled ? 'state-chip--error' : 'state-chip--waiting'}`}>
            <span className="state-chip__dot" />
            {ready ? t('配对服务已就绪') : stalled ? t('配对页面未就绪') : t('正在连接本机配对服务…')}
          </span>
          <code>{PAIRING_EMBED_ORIGIN}</code>
        </div>
        {stalled && (
          <p className="phone-pairing__notice" role="alert">
            {t('未能在应用内加载配对页面。请先在浏览器中打开。如果仍无法访问，请在 Windows 上运行 Open.cmd，然后重新加载。')}
          </p>
        )}
        <div className="phone-pairing__actions">
          <a className="button button--secondary" href={PAIRING_PAGE_URL} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={15} aria-hidden="true" />{t('在浏览器中打开')}
          </a>
          {(stalled || ready) && (
            <button className="button button--secondary" type="button" onClick={reload}>
              <RefreshCw size={15} aria-hidden="true" />{t('重新加载')}
            </button>
          )}
        </div>
      </div>
      {!stalled && (
        <div className="phone-pairing__frame-wrap" aria-busy={!ready} hidden={!ready}>
          <iframe
            key={attempt}
            ref={frameRef}
            className="phone-pairing__frame"
            src={PAIRING_EMBED_URL}
            title={t('Selbstlauf 手机配对')}
          />
        </div>
      )}
    </>
  );
}

export function PhonePairingSection(props: { readonly demo?: boolean }) {
  const { t } = useI18n();
  return (
    <section className="settings-section settings-section--wide phone-pairing">
      <div className="section-title">
        <h2>{t('Selbstlauf 手机配对')}</h2>
        <QrCode size={20} aria-hidden="true" />
      </div>
      {props.demo ? (
        <p role="note">{t('演示模式不提供手机配对。')}</p>
      ) : (
        <>
          <p className="section-hint">{t('用手机扫描本机配对页面上的 QR 码。')}</p>
          <PairingPanel />
          <p className="section-hint">{t('局域网网关的监听地址、端口与配对码在「手机远控」分区设置。')}</p>
        </>
      )}
    </section>
  );
}
