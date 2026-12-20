import { useEffect, useState } from 'react';
import { setAllSiteAccess, setCurrentOriginAccess, type PermissionState } from '../../src/permissions';
import type { UpdateAction, UpdateStatus } from '../../src/protocol';


type ActiveTab = {
  id: number;
  window_id?: number;
  session_key?: string;
  url?: string;
  title?: string;
  owned: boolean;
  borrowed: boolean;
};

type PopupState = {
  connected: boolean;
  native_enabled: boolean;
  evaluate_enabled: boolean;
  user_scripts_available: boolean;
  takeover_requested: boolean;
  native_error: { code: string; message: string } | null;
  permissions: PermissionState;
  sessions: Array<{ sessionId: string; sessionKey?: string; name?: string; agentWindowId: number | null; userWindow?: boolean; startedAtMs: number }>;
  active_tab: ActiveTab | null;
  update?: UpdateStatus | null;
};

type RuntimeReply = Partial<PopupState> & {
  enabled?: boolean;
  ok?: boolean;
  error?: { message?: unknown } | string;
};

export const MEETING_HOST_POLICY = 'Only the exact Meet host meet.google.com and Zoom provider subdomains such as us02web.zoom.us are watched.';
export const SITE_ACCESS_POLICY = 'Agent access is off by default. Allow only the current site or enable unlimited access for every HTTP and HTTPS site. Commands still require an active session and a session-owned or explicitly borrowed tab.';
export const UPDATE_PRIVACY = 'The local host checks the public release record at most once a day, anonymously; the extension makes no request of its own.';

export function updateHeading(status: UpdateStatus | null | undefined): string {
  if (!status) return 'Not checked yet';
  if (status.available && status.installed) return `${status.latest} installed`;
  if (status.available && status.installing) return `Installing ${status.latest}…`;
  if (status.available) return 'Update available';
  return status.error ? 'Last check failed' : 'Up to date';
}

export function updateBannerPresentation(status: UpdateStatus | null | undefined): { message: string; notes: string; actions: boolean } | null {
  if (!status?.available || !status.latest) return null;
  if (status.installed) {
    return { message: `OverSeer Browser ${status.latest} is installed. Reload it in chrome://extensions to finish.`, notes: '', actions: false };
  }
  return {
    message: `OverSeer Browser ${status.latest} is available — you have ${status.current}.`,
    notes: status.notes,
    actions: !status.installing,
  };
}

export function connectionStatusPresentation(connected: boolean): {
  label: 'Connected' | 'Disconnected';
  role: 'status';
  ariaLive: 'polite';
  ariaAtomic: 'true';
} {
  return {
    label: connected ? 'Connected' : 'Disconnected',
    role: 'status',
    ariaLive: 'polite',
    ariaAtomic: 'true',
  };
}

export function connectionActionLabel(connected: boolean, nativeEnabled: boolean): 'Disconnect' | 'Stop reconnecting' | 'Connect local host' {
  if (connected) return 'Disconnect';
  return nativeEnabled ? 'Stop reconnecting' : 'Connect local host';
}

export function isFailedRuntimeReply(reply: RuntimeReply | null | undefined): boolean {
  return reply?.ok === false;
}

export function formatPopupError(operation: string, error: unknown): string {
  const detail = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
        ? error.message
        : '';
  const suffix = detail.replace(/\s+/g, ' ').trim().slice(0, Math.max(0, 158 - operation.length));
  return suffix ? `${operation}: ${suffix}` : `${operation}.`;
}

function runtimeReplyError(reply: RuntimeReply | null | undefined, fallback: string): Error | null {
  if (!isFailedRuntimeReply(reply)) return null;
  const detail = typeof reply?.error === 'string' ? reply.error : reply?.error?.message;
  return new Error(typeof detail === 'string' && detail.trim() ? detail : fallback);
}

const initialState: PopupState = {
  connected: false,
  native_enabled: false,
  evaluate_enabled: false,
  user_scripts_available: false,
  takeover_requested: false,
  native_error: null,
  permissions: { meetingHosts: true, optionalSiteAccess: false, currentOriginAccess: false, allSiteAccess: false },
  sessions: [],
  active_tab: null,
  update: null,
};

export default function App() {
  const [state, setState] = useState(initialState);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [selectedSessionKey, setSelectedSessionKey] = useState('');
  const [remindLater, setRemindLater] = useState(false);
  const chosenSessionKey = state.sessions.some((session) => session.sessionKey === selectedSessionKey)
    ? selectedSessionKey : state.sessions.length === 1 ? state.sessions[0]?.sessionKey ?? 'default' : '';

  const refresh = async (): Promise<boolean> => {
    try {
      const reply = (await browser.runtime.sendMessage({ kind: 'popup_state' })) as RuntimeReply;
      const failure = runtimeReplyError(reply, 'The background state request was rejected.');
      if (failure) throw failure;
      setState((current) => ({
        ...current,
        ...reply,
        permissions: reply.permissions ?? current.permissions,
        active_tab: reply.active_tab !== undefined ? reply.active_tab : current.active_tab,
      }));
      return true;
    } catch (error) {
      setNotice(formatPopupError('Unable to refresh local status', error));
      return false;
    }
  };

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2_000);
    return () => window.clearInterval(timer);
  }, []);

  const setConnection = async (enabled: boolean): Promise<void> => {
    setBusy(true);
    setNotice('');
    try {
      const reply = (await browser.runtime.sendMessage({ kind: 'set_connection', enabled })) as RuntimeReply;
      const failure = runtimeReplyError(reply, 'The local host rejected the connection change.');
      if (failure) throw failure;
      await refresh();
      if (enabled && reply.connected !== true && !reply.native_error) {
        setNotice('Local host handshake is pending; status will update when it succeeds.');
      }
    } catch (error) {
      setNotice(formatPopupError('Unable to change local connection', error));
    } finally {
      setBusy(false);
    }
  };
  const setAgentAccess = async (scope: 'current' | 'unlimited', enabled: boolean): Promise<void> => {
    setBusy(true);
    setNotice('');
    try {
      const changed = scope === 'unlimited'
        ? await setAllSiteAccess(enabled)
        : activeTab?.url
          ? await setCurrentOriginAccess(activeTab.url, enabled)
          : false;
      if (!changed) throw new Error(enabled ? 'Chrome did not grant the requested site access.' : 'Chrome did not remove the requested site access.');
      const evaluateEnabled = enabled ? true : scope === 'unlimited' ? false : state.evaluate_enabled;
      if (evaluateEnabled !== state.evaluate_enabled) {
        const reply = (await browser.runtime.sendMessage({ kind: 'set_capability', capability: 'evaluate', enabled: evaluateEnabled })) as RuntimeReply;
        const failure = runtimeReplyError(reply, 'The page evaluation capability change was rejected.');
        if (failure) throw failure;
        if (reply.enabled !== evaluateEnabled) throw new Error('The page evaluation capability was not changed.');
      }
      await refresh();
    } catch (error) {
      setNotice(formatPopupError('Unable to change agent access', error));
    } finally {
      setBusy(false);
    }
  };

  const setTakeover = async (enabled: boolean): Promise<void> => {
    setBusy(true);
    setNotice('');
    try {
      const reply = (await browser.runtime.sendMessage({ kind: 'set_takeover', enabled })) as RuntimeReply;
      const failure = runtimeReplyError(reply, 'The takeover change was rejected.');
      if (failure) throw failure;
      if (reply.takeover_requested !== enabled) throw new Error('The takeover change was not applied.');
      await refresh();
    } catch (error) {
      setNotice(formatPopupError('Unable to change takeover state', error));
    } finally {
      setBusy(false);
    }
  };

  const setActiveBorrowed = async (borrowed: boolean): Promise<void> => {
    setBusy(true);
    setNotice('');
    try {
      const sessionKey = !borrowed ? state.active_tab?.session_key ?? chosenSessionKey : chosenSessionKey;
      if (!sessionKey) throw new Error('Choose the intended browser session first.');
      const reply = (await browser.runtime.sendMessage({ kind: borrowed ? 'popup_borrow_active' : 'popup_return_active', session_key: sessionKey })) as RuntimeReply;
      const failure = runtimeReplyError(reply, 'The active tab could not be updated.');
      if (failure) throw failure;
      await refresh();
    } catch (error) {
      setNotice(formatPopupError('Unable to update the active tab', error));
    } finally {
      setBusy(false);
    }
  };

  const updateAction = async (action: UpdateAction): Promise<void> => {
    setBusy(true);
    setNotice('');
    try {
      const reply = (await browser.runtime.sendMessage({ kind: 'update_action', action })) as RuntimeReply;
      const failure = runtimeReplyError(reply, 'The local host did not accept the update request.');
      if (failure) throw failure;
      window.setTimeout(() => void refresh(), 400);
    } catch (error) {
      setNotice(formatPopupError('Unable to change updates', error));
    } finally {
      setBusy(false);
    }
  };

  const activeTab = state.active_tab;
  const update = state.update ?? null;
  const updateBanner = remindLater ? null : updateBannerPresentation(update);
  const activeTabLabel = activeTab?.title || activeTab?.url || 'No active browser tab';
  const connectionStatus = connectionStatusPresentation(state.connected);
  const currentSiteEnabled = state.permissions.currentOriginAccess && state.evaluate_enabled;
  const unlimitedEnabled = state.permissions.allSiteAccess && state.evaluate_enabled;
  const accessLabel = unlimitedEnabled ? 'UNLIMITED' : currentSiteEnabled ? 'THIS SITE' : 'OFF';


  const updatesSection = (
    <section className="section" aria-labelledby="updates-heading">
      <p className="eyebrow">UPDATES</p>
      <h2 id="updates-heading">{updateHeading(update)}</h2>
      {updateBanner ? (
        <div className="update-banner" role="status">
          <div className="update-row">
            <p className="body-copy">{updateBanner.message}</p>
            {updateBanner.actions ? (
              <button className="button primary update-button" type="button" onClick={() => void updateAction('install')} disabled={busy}>Install Update</button>
            ) : null}
          </div>
          {updateBanner.notes ? <p className="update-notes">{updateBanner.notes}</p> : null}
          {updateBanner.actions ? (
            <div className="update-actions">
              <button className="button secondary update-button" type="button" onClick={() => void updateAction('skip')} disabled={busy}>Skip This Version</button>
              <button className="button secondary update-button" type="button" onClick={() => setRemindLater(true)} disabled={busy}>Remind Me Later</button>
            </div>
          ) : null}
        </div>
      ) : null}
      <label className="update-row update-setting">
        <span>Check for updates automatically</span>
        <input type="checkbox" checked={update?.checks ?? true} onChange={(event) => void updateAction(event.target.checked ? 'checks_on' : 'checks_off')} disabled={busy || !update} />
      </label>
      <label className="update-row update-setting">
        <span>Install updates automatically</span>
        <input type="checkbox" checked={update?.auto ?? false} onChange={(event) => void updateAction(event.target.checked ? 'auto_on' : 'auto_off')} disabled={busy || !update} />
      </label>
      <div className="update-row update-setting">
        <span className="update-version">Version {update?.current ?? browser.runtime.getManifest().version}</span>
        <button className="button secondary update-button" type="button" onClick={() => void updateAction('check')} disabled={busy || !state.connected}>Check Now</button>
      </div>
      <p className="muted">{update?.error ? `Last check: ${update.error}` : UPDATE_PRIVACY}</p>
    </section>
  );

  return (
    <main className="popup" aria-labelledby="title">
      <header className="brand">
        <img src={browser.runtime.getURL('/icon.svg')} alt="" width="32" height="32" />
        <div>
          <p className="eyebrow">LOCAL CONTROL</p>
          <h1 id="title">OverSeer Browser</h1>
        </div>
      </header>

      <section className="connection-panel" aria-labelledby="connection-heading">
        <div className="section-heading">
          <div>
            <p className="eyebrow">CONNECTION</p>
            <h2 id="connection-heading">{state.connected ? 'Connected locally' : 'Not connected'}</h2>
          </div>
          <span
            className={`status-dot ${state.connected ? 'online' : 'offline'}`}
            role={connectionStatus.role}
            aria-label={connectionStatus.label}
            aria-live={connectionStatus.ariaLive}
            aria-atomic={connectionStatus.ariaAtomic}
          />
        </div>
        <p className="body-copy">Browser control and native-host transport stay local. Page content and screenshots are returned only for explicit commands and may be sent to the configured AI provider. Meeting reminders send only a minimized opaque payload locally.</p>
        <button className={state.native_enabled ? 'button secondary' : 'button primary'} type="button" onClick={() => void setConnection(!state.native_enabled)} disabled={busy}>
          {connectionActionLabel(state.connected, state.native_enabled)}
        </button>
      </section>

      {updateBanner ? updatesSection : null}

      <section className="section" aria-labelledby="active-tab-heading">
        <div className="section-heading compact">
          <div>
            <p className="eyebrow">ACTIVE TAB</p>
            <h2 id="active-tab-heading">{activeTabLabel}</h2>
          </div>
          <span className={`tag ${activeTab?.borrowed || activeTab?.owned ? 'tag-on' : ''}`}>{activeTab?.borrowed ? 'BORROWED' : activeTab?.owned ? 'SESSION-OWNED' : 'UNCONTROLLED'}</span>
        </div>
        <p className="muted">{activeTab?.url ?? 'Select a browser tab to borrow it for automation.'}</p>
        <label className="muted" htmlFor="session-target">Browser session ({state.sessions.length} active)</label>
        <select id="session-target" className="button secondary" value={chosenSessionKey} onChange={(event) => setSelectedSessionKey(event.target.value)} disabled={busy || !state.sessions.length}>
          <option value="">Choose a session</option>
          {state.sessions.map((session) => (
            <option key={session.sessionId} value={session.sessionKey ?? 'default'}>{session.name ?? session.sessionKey ?? 'Legacy session'} · {session.agentWindowId === null ? 'user window' : `window ${session.agentWindowId}`}</option>
          ))}
        </select>
        <button className="button secondary" type="button" onClick={() => void setActiveBorrowed(!activeTab?.borrowed)} disabled={busy || !activeTab || activeTab.owned || (!activeTab.borrowed && !chosenSessionKey)}>
          {activeTab?.borrowed ? 'Return active tab' : 'Borrow active tab'}
        </button>
      </section>

      <section className="section" aria-labelledby="meeting-heading">
        <div className="section-heading compact">
          <div>
            <p className="eyebrow">MEETING REMINDERS</p>
            <h2 id="meeting-heading">Meet and Zoom detection</h2>
          </div>
          <span className="tag">ON</span>
        </div>
        <p className="body-copy">{MEETING_HOST_POLICY} A salted opaque key is sent locally; URLs, titles, participants, and page text are never included.</p>
        <p className="muted">Recording still requires an explicit confirmation in UltraVox.</p>
      </section>

      <section className="section" aria-labelledby="access-heading">
        <div className="section-heading compact">
          <div>
            <p className="eyebrow">CAPABILITIES</p>
            <h2 id="access-heading">Agent access</h2>
          </div>
          <span className={`tag ${accessLabel !== 'OFF' ? 'tag-on' : ''}`}>{accessLabel}</span>
        </div>
        <p className="body-copy">{SITE_ACCESS_POLICY}</p>
        {!state.permissions.allSiteAccess ? (
          <button
            className="button secondary"
            type="button"
            onClick={() => void setAgentAccess('current', !currentSiteEnabled)}
            disabled={busy || !activeTab?.url || !state.permissions.currentOrigin}
          >
            {currentSiteEnabled ? 'Revoke this site' : 'Allow this site'}
          </button>
        ) : null}
        <label className="capability-row">
          <input type="checkbox" checked={unlimitedEnabled} onChange={(event) => void setAgentAccess('unlimited', event.target.checked)} disabled={busy} />
          <span>
            <strong>Enable unlimited</strong>
            <small>Allows page evaluation and automation on every HTTP and HTTPS site until disabled.</small>
          </span>
        </label>
        {!state.user_scripts_available ? (
          <p className="notice" role="status">Chrome’s Allow User Scripts setting is off. Enable it once in this extension’s Chrome settings to use page evaluation.</p>
        ) : null}
      </section>

      {updateBanner ? null : updatesSection}

      {state.takeover_requested ? (
        <section className="takeover" aria-labelledby="takeover-heading">
          <strong id="takeover-heading">Human takeover active</strong>
          <p>Browser actions are paused until you return control.</p>
          <button className="button secondary" type="button" onClick={() => void setTakeover(false)} disabled={busy}>Return control to agent</button>
        </section>
      ) : null}
      {state.native_error ? (
        <p className="notice" role="alert">
          Local host error ({state.native_error.code}): {state.native_error.message}
        </p>
      ) : null}
      {notice ? <p className="notice" role="status">{notice}</p> : null}
      <footer>v{browser.runtime.getManifest().version} · local control, optional anonymous metrics</footer>
    </main>
  );
}
