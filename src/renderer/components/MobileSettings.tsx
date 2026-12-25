import React from 'react';
import { pairingInvitation } from '../../shared/mobile.js';
import { QRCodeSVG } from 'qrcode.react';
import { getMeridianApi } from '../meridian-api.js';
import type { SettingsModalProps } from './Overlays.js';

export function MobileSettings({
  settings,
  save,
}: {
  settings: SettingsModalProps['settings'];
  save: SettingsModalProps['onSaveSettings'];
}) {
  const api = getMeridianApi();
  const [state, setState] = React.useState<Awaited<ReturnType<typeof api.mobileState>>>();
  const [invite, setInvite] =
    React.useState<Awaited<ReturnType<typeof api.createMobilePairingInvite>>>();
  const [port, setPort] = React.useState(settings.mobileBridgePort ?? 43120);
  const [host, setHost] = React.useState('');
  const [error, setError] = React.useState('');
  const label = (zh: string, en: string) => (settings.locale === 'zh-CN' ? zh : en);
  const run = async (action: () => Promise<unknown>) => {
    try {
      setError('');
      await action();
      setState(await api.mobileState());
    } catch (e) {
      setError(String(e));
    }
  };
  React.useEffect(() => {
    let live = true;
    const poll = () =>
      api
        .mobileState()
        .then((s) => {
          if (live) setState(s);
        })
        .catch((e) => setError(String(e)));
    void poll();
    const timer = setInterval(poll, 1500);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [api]);
  const pending = state?.pendingApproval;
  const value = invite && pairingInvitation(host, invite);
  return (
    <section className="inset-card settings-group">
      <h3>{label('移动端配对', 'Mobile pairing')}</h3>
      <p>
        {label(
          '配对与同步已加密。请核对两端六位数字，勿分享邀请。',
          'Pairing and sync are encrypted. Compare the six digits on both screens and keep the invitation private.',
        )}
      </p>
      <div className="setting-row">
        <label>
          <input
            type="checkbox"
            checked={!!settings.mobileBridgeEnabled}
            onChange={(e) => {
              setInvite(undefined);
              void save({ mobileBridgeEnabled: e.target.checked, mobileBridgePort: port });
            }}
          />
          {label('启用桌面桥接', 'Enable bridge')}
        </label>
        <input
          aria-label="Port"
          type="number"
          value={port}
          min={1}
          max={65535}
          onChange={(e) => setPort(Number(e.target.value))}
        />
        <button
          className="btn"
          onClick={() => {
            setInvite(undefined);
            void save({ mobileBridgePort: port });
          }}
        >
          {label('应用端口', 'Apply port')}
        </button>
      </div>
      {settings.mobileBridgeEnabled && (
        <>
          {!state?.port && (
            <p role="alert">
              {label('未监听，请检查端口并重试', 'Not listening. Check port and retry.')}
            </p>
          )}
          <button
            className="btn"
            onClick={() =>
              run(async () => {
                const v = await api.createMobilePairingInvite();
                setInvite(v);
                setHost(v.hosts[0]);
              })
            }
          >
            {label('生成一次性邀请 · 5 分钟', 'New invitation · 5 minutes')}
          </button>
          {invite && value && !pending && Date.parse(invite.expiresAt) > Date.now() && (
            <div>
              <select aria-label="Host" value={host} onChange={(e) => setHost(e.target.value)}>
                {invite.hosts.map((h) => (
                  <option key={h}>{h}</option>
                ))}
              </select>
              <div>
                <QRCodeSVG size={228} marginSize={4} value={value.url} />
              </div>
              <input
                style={{ width: '100%' }}
                aria-label="Pairing string"
                readOnly
                value={value.code}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button
                className="btn"
                onClick={() => run(() => navigator.clipboard.writeText(value.code))}
              >
                {label('复制', 'Copy')}
              </button>
              <button
                className="btn"
                onClick={() => run(() => navigator.clipboard.writeText(value.url))}
              >
                {label('复制配对链接', 'Copy pairing link')}
              </button>
            </div>
          )}
          {pending && (
            <div className="setting-row">
              <strong>
                {pending.deviceName} · {pending.platform} · <code>{pending.code}</code>
              </strong>
              {[true, false].map((approved) => (
                <button
                  className="btn"
                  key={String(approved)}
                  onClick={() =>
                    run(() => {
                      setInvite(undefined);
                      return api.approveMobilePairing({ requestId: pending.requestId, approved });
                    })
                  }
                >
                  {approved ? label('批准配对', 'Approve') : label('拒绝', 'Reject')}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {state?.devices.map((d) => (
        <div key={d.id} className="setting-row">
          <span>
            {d.name} · {d.platform} · {new Date(d.lastSeenAt).toLocaleString()}
          </span>
          <button className="btn" onClick={() => run(() => api.revokeMobileDevice({ deviceId: d.id }))}>
            {label('撤销设备', 'Revoke')}
          </button>
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
