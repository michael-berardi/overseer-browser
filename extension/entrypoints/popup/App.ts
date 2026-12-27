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

type SessionSummary = {
  sessionId: string;
  sessionKey?: string;
  name?: string;
  agentWindowId: number | null;
  userWindow?: boolean;
  startedAtMs: number;
};

type PopupState = {
  connected: boolean;
  native_enabled: boolean;
  evaluate_enabled: boolean;
  user_scripts_available: boolean;
  takeover_requested: boolean;
  native_error: { code: string; message: string } | null;
  permissions: PermissionState;
  sessions: SessionSummary[];
  active_tab: ActiveTab | null;
  update?: UpdateStatus | null;
};

type RuntimeReply = Partial<PopupState> & {
  enabled?: boolean;
  ok?: boolean;
  error?: { message?: unknown } | string;
};

type PendingRecording = {
  tabId: number;
  session: string;
  seconds: number;
  fps: number;
  token: string;
  phase?: string;
};

type RecordingReply = {
  phase?: unknown;
  error?: { message?: unknown } | string;
  ok?: boolean;
};

type RuntimeApi = {
  sendMessage(message: unknown): Promise<unknown>;
  getManifest(): { version: string };
  getURL(path: string): string;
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

function getRuntime(): RuntimeApi {
  const g = globalThis as { browser?: { runtime?: RuntimeApi }; chrome?: { runtime?: RuntimeApi } };
  const runtime = g.browser?.runtime ?? g.chrome?.runtime;
  if (!runtime) throw new Error('Extension runtime API is unavailable.');
  return runtime;
}

function isPendingRecording(value: unknown): value is PendingRecording {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.tabId === 'number' &&
    typeof candidate.session === 'string' &&
    typeof candidate.seconds === 'number' &&
    typeof candidate.fps === 'number' &&
    typeof candidate.token === 'string' &&
    candidate.token.length > 0
  );
}

function formatRecordingOutcome(approve: boolean, reply: unknown): string {
  if (reply && typeof reply === 'object') {
    const record = reply as RecordingReply;
    if (record.error !== undefined && record.error !== null) {
      const msg = typeof record.error === 'string'
        ? record.error
        : typeof record.error === 'object' && typeof record.error.message === 'string'
          ? record.error.message
          : 'The recording request failed.';
      throw new Error(msg);
    }
    if (record.ok === false) {
      throw new Error('The recording request was rejected.');
    }
    if (!approve) return 'Recording denied.';
    if (record.phase === 'recording') return 'Recording started on the approved tab.';
    if (record.phase === 'stopped') return 'Recording completed.';
    if (record.phase === 'denied' || record.phase === 'cancelled') return 'Recording request was cancelled.';
  }
  return approve ? 'Recording approved.' : 'Recording denied.';
}

function createInitialState(): PopupState {
  return {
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
}

function clearChildren(node: Element): void {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

export function mountPopup(root: HTMLElement): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView ?? (typeof window !== 'undefined' ? window : null);
  const runtime = getRuntime();
  const manifestVersion = runtime.getManifest().version;

  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
  ): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  let state = createInitialState();
  let busy = false;
  let notice = '';
  let noticeIsRefreshError = false;
  const setNotice = (text: string, isRefreshError = false): void => {
    notice = text;
    noticeIsRefreshError = isRefreshError;
  };
  let selectedSessionKey = '';
  let remindLater = false;
  let pendingRecording: PendingRecording | null = null;
  let recordingBusy = false;
  let recordingFeedback = '';
  let lastSessionsKey = '';
  let updatesAtTop: boolean | null = null;

  let destroyed = false;
  let refreshInFlight: Promise<boolean> | null = null;
  let pendingRefresh = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let updateActionTimer: ReturnType<typeof setTimeout> | null = null;

  const getChosenSessionKey = (): string => {
    if (state.sessions.some((session) => session.sessionKey === selectedSessionKey)) {
      return selectedSessionKey;
    }
    return state.sessions.length === 1 ? (state.sessions[0]?.sessionKey ?? 'default') : '';
  };

  const clearPollTimer = (): void => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const clearUpdateActionTimer = (): void => {
    if (updateActionTimer !== null) {
      clearTimeout(updateActionTimer);
      updateActionTimer = null;
    }
  };

  const needsActivePolling = (): boolean => {
    if (destroyed) return false;
    const reconnecting = state.native_enabled && !state.connected;
    const installingUpdate = state.update?.installing === true;
    return reconnecting || installingUpdate;
  };

  const schedulePoll = (): void => {
    clearPollTimer();
    if (!needsActivePolling()) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void refresh();
    }, 2_000);
  };

  // --- Build DOM tree once (textContent-only, preserves focus across updates) ---
  clearChildren(root);

  const main = el('main', 'popup');
  main.setAttribute('aria-labelledby', 'title');

  // Header
  const header = el('header', 'brand');
  const brandImg = el('img');
  brandImg.setAttribute('src', runtime.getURL('/icon.svg'));
  brandImg.setAttribute('alt', '');
  brandImg.setAttribute('width', '32');
  brandImg.setAttribute('height', '32');
  const brandText = el('div');
  brandText.append(el('p', 'eyebrow', 'LOCAL CONTROL'));
  const titleEl = el('h1', undefined, 'OverSeer Browser');
  titleEl.id = 'title';
  brandText.append(titleEl);
  header.append(brandImg, brandText);

  // Integrated Recording Consent Card
  const recordingSection = el('section', 'section recording-card');
  recordingSection.setAttribute('aria-labelledby', 'recording-heading');
  recordingSection.hidden = true;
  recordingSection.append(el('p', 'eyebrow', 'RECORDING REQUEST'));
  const recordingHeading = el('h2', undefined, 'Tab video capture');
  recordingHeading.id = 'recording-heading';
  const recordingDescription = el('p', 'body-copy');
  const recordingActions = el('div', 'recording-actions');
  const approveRecordingBtn = el('button', 'button primary', 'Approve recording');
  approveRecordingBtn.type = 'button';
  const denyRecordingBtn = el('button', 'button secondary', 'Deny recording');
  denyRecordingBtn.type = 'button';
  recordingActions.append(approveRecordingBtn, denyRecordingBtn);
  const recordingFeedbackEl = el('p', 'notice');
  recordingFeedbackEl.setAttribute('role', 'status');
  recordingFeedbackEl.hidden = true;
  recordingSection.append(recordingHeading, recordingDescription, recordingActions, recordingFeedbackEl);

  // Connection Panel
  const connectionSection = el('section', 'connection-panel');
  connectionSection.setAttribute('aria-labelledby', 'connection-heading');
  const connectionHeader = el('div', 'section-heading');
  const connectionHeaderText = el('div');
  connectionHeaderText.append(el('p', 'eyebrow', 'CONNECTION'));
  const connectionHeadingEl = el('h2', undefined, 'Not connected');
  connectionHeadingEl.id = 'connection-heading';
  connectionHeaderText.append(connectionHeadingEl);

  const statusDot = el('span', 'status-dot offline');
  const statusSrText = el('span', 'sr-only', 'Disconnected');
  statusDot.append(statusSrText);
  connectionHeader.append(connectionHeaderText, statusDot);

  const connectionCopy = el(
    'p',
    'body-copy',
    'Browser control and native-host transport stay local. Page content and screenshots are returned only for explicit commands and may be sent to the configured AI provider. Meeting reminders send only a minimized opaque payload locally.',
  );
  const connectionBtn = el('button', 'button primary', 'Connect local host');
  connectionBtn.type = 'button';
  connectionSection.append(connectionHeader, connectionCopy, connectionBtn);

  // Updates Section (moves between top and bottom depending on updateBanner)
  const updatesSection = el('section', 'section');
  updatesSection.setAttribute('aria-labelledby', 'updates-heading');
  updatesSection.append(el('p', 'eyebrow', 'UPDATES'));
  const updatesHeadingEl = el('h2', undefined, 'Not checked yet');
  updatesHeadingEl.id = 'updates-heading';

  const updateBannerEl = el('div', 'update-banner');
  updateBannerEl.setAttribute('role', 'status');
  updateBannerEl.hidden = true;
  const updateBannerRow = el('div', 'update-row');
  const updateBannerMessage = el('p', 'body-copy');
  const installUpdateBtn = el('button', 'button primary update-button', 'Install Update');
  installUpdateBtn.type = 'button';
  updateBannerRow.append(updateBannerMessage, installUpdateBtn);
  const updateNotesEl = el('p', 'update-notes');
  updateNotesEl.hidden = true;
  const updateActionsRow = el('div', 'update-actions');
  const skipUpdateBtn = el('button', 'button secondary update-button', 'Skip This Version');
  skipUpdateBtn.type = 'button';
  const remindLaterBtn = el('button', 'button secondary update-button', 'Remind Me Later');
  remindLaterBtn.type = 'button';
  updateActionsRow.append(skipUpdateBtn, remindLaterBtn);
  updateBannerEl.append(updateBannerRow, updateNotesEl, updateActionsRow);

  const checksLabel = el('label', 'update-row update-setting');
  const checksSpan = el('span', undefined, 'Check for updates automatically');
  const checksInput = el('input');
  checksInput.type = 'checkbox';
  checksLabel.append(checksSpan, checksInput);

  const autoLabel = el('label', 'update-row update-setting');
  const autoSpan = el('span', undefined, 'Install updates automatically');
  const autoInput = el('input');
  autoInput.type = 'checkbox';
  autoLabel.append(autoSpan, autoInput);

  const versionRow = el('div', 'update-row update-setting');
  const formatVersionText = (update: UpdateStatus | null): string => `Version ${update?.current ?? manifestVersion}`;
  const versionSpan = el('span', 'update-version', formatVersionText(null));
  const checkNowBtn = el('button', 'button secondary update-button', 'Check Now');
  checkNowBtn.type = 'button';
  versionRow.append(versionSpan, checkNowBtn);

  const updatePrivacyEl = el('p', 'muted', UPDATE_PRIVACY);
  updatesSection.append(updatesHeadingEl, updateBannerEl, checksLabel, autoLabel, versionRow, updatePrivacyEl);

  // Active Tab Section
  const activeTabSection = el('section', 'section');
  activeTabSection.setAttribute('aria-labelledby', 'active-tab-heading');
  const activeTabHeader = el('div', 'section-heading');
  const activeTabHeaderText = el('div');
  activeTabHeaderText.append(el('p', 'eyebrow', 'ACTIVE TAB'));
  const activeTabHeadingEl = el('h2', undefined, 'No active browser tab');
  activeTabHeadingEl.id = 'active-tab-heading';
  activeTabHeaderText.append(activeTabHeadingEl);
  const activeTabTag = el('span', 'tag', 'UNCONTROLLED');
  activeTabHeader.append(activeTabHeaderText, activeTabTag);

  const activeTabUrlEl = el('p', 'muted', 'Select a browser tab to borrow it for automation.');
  const sessionLabel = el('label', 'muted field-label', 'Browser session (0 active)');
  sessionLabel.setAttribute('for', 'session-target');
  const sessionSelect = el('select', 'button secondary');
  sessionSelect.id = 'session-target';
  const borrowBtn = el('button', 'button secondary', 'Borrow active tab');
  borrowBtn.type = 'button';
  activeTabSection.append(activeTabHeader, activeTabUrlEl, sessionLabel, sessionSelect, borrowBtn);

  // Meeting Reminders Section
  const meetingSection = el('section', 'section');
  meetingSection.setAttribute('aria-labelledby', 'meeting-heading');
  const meetingHeader = el('div', 'section-heading compact');
  const meetingHeaderText = el('div');
  meetingHeaderText.append(el('p', 'eyebrow', 'MEETING REMINDERS'));
  const meetingHeadingEl = el('h2', undefined, 'Meet and Zoom detection');
  meetingHeadingEl.id = 'meeting-heading';
  meetingHeaderText.append(meetingHeadingEl);
  meetingHeader.append(meetingHeaderText, el('span', 'tag', 'ON'));
  const meetingBody = el(
    'p',
    'body-copy',
    `${MEETING_HOST_POLICY} A salted opaque key is sent locally; URLs, titles, participants, and page text are never included.`,
  );
  const meetingNote = el('p', 'muted', 'Recording still requires explicit confirmation in the local host app.');
  meetingSection.append(meetingHeader, meetingBody, meetingNote);

  // Capabilities / Agent Access Section
  const accessSection = el('section', 'section');
  accessSection.setAttribute('aria-labelledby', 'access-heading');
  const accessHeader = el('div', 'section-heading compact');
  const accessHeaderText = el('div');
  accessHeaderText.append(el('p', 'eyebrow', 'CAPABILITIES'));
  const accessHeadingEl = el('h2', undefined, 'Agent access');
  accessHeadingEl.id = 'access-heading';
  accessHeaderText.append(accessHeadingEl);
  const accessTag = el('span', 'tag', 'OFF');
  accessHeader.append(accessHeaderText, accessTag);

  const accessBody = el('p', 'body-copy', SITE_ACCESS_POLICY);
  const currentSiteBtn = el('button', 'button secondary', 'Allow this site');
  currentSiteBtn.type = 'button';

  const unlimitedLabel = el('label', 'capability-row');
  const unlimitedInput = el('input');
  unlimitedInput.type = 'checkbox';
  const unlimitedTextWrap = el('span');
  unlimitedTextWrap.append(
    el('strong', undefined, 'Enable unlimited'),
    el('small', undefined, 'Allows page evaluation and automation on every HTTP and HTTPS site until disabled.'),
  );
  unlimitedLabel.append(unlimitedInput, unlimitedTextWrap);

  const userScriptsNotice = el(
    'p',
    'notice',
    'Chrome’s Allow User Scripts setting is off. Enable it once in this extension’s Chrome settings to use page evaluation.',
  );
  userScriptsNotice.setAttribute('role', 'status');
  accessSection.append(accessHeader, accessBody, currentSiteBtn, unlimitedLabel, userScriptsNotice);

  // Takeover Section
  const takeoverSection = el('section', 'takeover');
  takeoverSection.setAttribute('aria-labelledby', 'takeover-heading');
  takeoverSection.hidden = true;
  const takeoverHeading = el('strong', undefined, 'Human takeover active');
  takeoverHeading.id = 'takeover-heading';
  const takeoverBody = el('p', undefined, 'Browser actions are paused until you return control.');
  const takeoverBtn = el('button', 'button secondary', 'Return control to agent');
  takeoverBtn.type = 'button';
  takeoverSection.append(takeoverHeading, takeoverBody, takeoverBtn);

  // Native Error & Notice
  const nativeErrorEl = el('p', 'notice');
  nativeErrorEl.setAttribute('role', 'alert');
  nativeErrorEl.hidden = true;

  const noticeEl = el('p', 'notice');
  noticeEl.setAttribute('role', 'status');
  noticeEl.hidden = true;

  // Footer
  const footer = el('footer', undefined, `v${manifestVersion} · local-only, zero telemetry`);

  main.append(
    header,
    recordingSection,
    connectionSection,
    activeTabSection,
    meetingSection,
    accessSection,
    updatesSection,
    takeoverSection,
    nativeErrorEl,
    noticeEl,
    footer,
  );
  root.append(main);

  // --- Render ---
  const render = (): void => {
    if (destroyed) return;

    const activeTab = state.active_tab;
    const update = state.update ?? null;
    const updateBanner = remindLater ? null : updateBannerPresentation(update);
    const chosenSessionKey = getChosenSessionKey();
    const activeTabLabel = activeTab?.title || activeTab?.url || 'No active browser tab';
    const connectionStatus = connectionStatusPresentation(state.connected);
    const currentSiteEnabled = state.permissions.currentOriginAccess && state.evaluate_enabled;
    const unlimitedEnabled = state.permissions.allSiteAccess && state.evaluate_enabled;
    const accessLabel = unlimitedEnabled ? 'UNLIMITED' : currentSiteEnabled ? 'THIS SITE' : 'OFF';

    // Recording consent card
    const showRecordingCard = pendingRecording !== null || recordingFeedback.length > 0;
    recordingSection.hidden = !showRecordingCard;
    if (pendingRecording) {
      recordingDescription.hidden = false;
      recordingDescription.textContent = `Record owned tab ${pendingRecording.tabId} for session ${pendingRecording.session}: up to ${pendingRecording.seconds}s at requested ${pendingRecording.fps} FPS (no audio).`;
      recordingActions.hidden = false;
      approveRecordingBtn.disabled = recordingBusy;
      denyRecordingBtn.disabled = recordingBusy;
    } else {
      recordingDescription.hidden = true;
      recordingActions.hidden = true;
    }
    recordingFeedbackEl.hidden = recordingFeedback.length === 0;
    recordingFeedbackEl.textContent = recordingFeedback;

    // Connection panel
    connectionHeadingEl.textContent = state.connected ? 'Connected locally' : 'Not connected';
    statusDot.className = `status-dot ${state.connected ? 'online' : 'offline'}`;
    statusDot.setAttribute('role', connectionStatus.role);
    statusDot.setAttribute('aria-live', connectionStatus.ariaLive);
    statusDot.setAttribute('aria-atomic', connectionStatus.ariaAtomic);
    statusSrText.textContent = connectionStatus.label;

    connectionBtn.className = state.native_enabled ? 'button secondary' : 'button primary';
    connectionBtn.textContent = connectionActionLabel(state.connected, state.native_enabled);
    connectionBtn.disabled = busy;

    // Updates section placement (only move DOM node when position changes)
    const shouldPlaceUpdatesTop = updateBanner !== null;
    if (updatesAtTop !== shouldPlaceUpdatesTop) {
      updatesAtTop = shouldPlaceUpdatesTop;
      main.insertBefore(updatesSection, shouldPlaceUpdatesTop ? activeTabSection : takeoverSection);
    }

    updatesHeadingEl.textContent = updateHeading(update);
    if (updateBanner) {
      updateBannerEl.hidden = false;
      updateBannerMessage.textContent = updateBanner.message;
      installUpdateBtn.hidden = !updateBanner.actions;
      installUpdateBtn.disabled = busy;
      updateNotesEl.hidden = !updateBanner.notes;
      updateNotesEl.textContent = updateBanner.notes;
      updateActionsRow.hidden = !updateBanner.actions;
      skipUpdateBtn.disabled = busy;
      remindLaterBtn.disabled = busy;
    } else {
      updateBannerEl.hidden = true;
    }

    checksInput.checked = update?.checks ?? true;
    checksInput.disabled = busy || !update;
    autoInput.checked = update?.auto ?? false;
    autoInput.disabled = busy || !update;
    versionSpan.textContent = formatVersionText(update);
    checkNowBtn.disabled = busy || !state.connected;
    updatePrivacyEl.textContent = update?.error ? `Last check: ${update.error}` : UPDATE_PRIVACY;

    // Active tab section
    activeTabHeadingEl.textContent = activeTabLabel;
    activeTabTag.className = `tag ${activeTab?.borrowed || activeTab?.owned ? 'tag-on' : ''}`;
    activeTabTag.textContent = activeTab?.borrowed ? 'BORROWED' : activeTab?.owned ? 'SESSION-OWNED' : 'UNCONTROLLED';
    activeTabUrlEl.textContent = activeTab?.url ?? 'Select a browser tab to borrow it for automation.';
    sessionLabel.textContent = `Browser session (${state.sessions.length} active)`;

    const sessionsSignature = state.sessions
      .map((s) => `${s.sessionId}|${s.sessionKey ?? 'default'}|${s.name ?? ''}|${String(s.agentWindowId)}`)
      .join('\n');
    if (sessionsSignature !== lastSessionsKey || sessionSelect.children.length === 0) {
      lastSessionsKey = sessionsSignature;
      clearChildren(sessionSelect);
      const placeholder = el('option', undefined, 'Choose a session');
      placeholder.value = '';
      sessionSelect.append(placeholder);
      for (const session of state.sessions) {
        const option = el(
          'option',
          undefined,
          `${session.name ?? session.sessionKey ?? 'Legacy session'} · ${typeof session.agentWindowId === 'number' ? `window ${session.agentWindowId}` : 'user window'}`,
        );
        option.value = session.sessionKey ?? 'default';
        sessionSelect.append(option);
      }
    }
    sessionSelect.value = chosenSessionKey;
    sessionSelect.disabled = busy || state.sessions.length === 0;

    borrowBtn.textContent = activeTab?.borrowed ? 'Return active tab' : 'Borrow active tab';
    borrowBtn.disabled = busy || !activeTab || activeTab.owned || (!activeTab.borrowed && !chosenSessionKey);

    // Capabilities / Agent access section
    accessTag.className = `tag ${accessLabel !== 'OFF' ? 'tag-on' : ''}`;
    accessTag.textContent = accessLabel;
    currentSiteBtn.hidden = state.permissions.allSiteAccess;
    currentSiteBtn.textContent = currentSiteEnabled ? 'Revoke this site' : 'Allow this site';
    currentSiteBtn.disabled = busy || !activeTab?.url || !state.permissions.currentOrigin;

    unlimitedInput.checked = unlimitedEnabled;
    unlimitedInput.disabled = busy;
    userScriptsNotice.hidden = state.user_scripts_available;

    // Takeover section
    takeoverSection.hidden = !state.takeover_requested;
    takeoverBtn.disabled = busy;

    // Native error & notice
    if (state.native_error) {
      nativeErrorEl.hidden = false;
      nativeErrorEl.textContent = `Local host error (${state.native_error.code}): ${state.native_error.message}`;
    } else {
      nativeErrorEl.hidden = true;
      nativeErrorEl.textContent = '';
    }

    if (notice) {
      noticeEl.hidden = false;
      noticeEl.textContent = notice;
    } else {
      noticeEl.hidden = true;
      noticeEl.textContent = '';
    }
  };

  // --- Actions & Refresh ---
  const refresh = async (): Promise<boolean> => {
    if (destroyed) return false;
    if (refreshInFlight) {
      pendingRefresh = true;
      return refreshInFlight;
    }

    const task = (async (): Promise<boolean> => {
      try {
        const reply = (await runtime.sendMessage({ kind: 'popup_state' })) as RuntimeReply;
        if (destroyed) return false;
        const failure = runtimeReplyError(reply, 'The background state request was rejected.');
        if (failure) throw failure;
        state = {
          ...state,
          ...reply,
          permissions: reply.permissions ?? state.permissions,
          active_tab: reply.active_tab !== undefined ? reply.active_tab : state.active_tab,
        };
        if (noticeIsRefreshError) setNotice('');
        render();
        schedulePoll();
        return true;
      } catch (error) {
        if (destroyed) return false;
        setNotice(formatPopupError('Unable to refresh local status', error), true);
        render();
        schedulePoll();
        return false;
      } finally {
        refreshInFlight = null;
        if (pendingRefresh && !destroyed) {
          pendingRefresh = false;
          void refresh();
        }
      }
    })();

    refreshInFlight = task;
    return task;
  };

  const loadPendingRecording = async (): Promise<void> => {
    try {
      const pending = await runtime.sendMessage({ kind: 'record_pending' });
      if (destroyed || recordingBusy) return;
      const next = isPendingRecording(pending) ? pending : null;
      if (next !== pendingRecording && (next?.token !== pendingRecording?.token || next?.phase !== pendingRecording?.phase)) {
        pendingRecording = next;
        render();
      }
    } catch {
      // Ignore if no recording session is active or runtime rejected.
    }
  };

  const respondToRecording = async (approve: boolean): Promise<void> => {
    const request = pendingRecording;
    if (!request || recordingBusy || destroyed) return;
    recordingBusy = true;
    recordingFeedback = '';
    render();
    try {
      const reply = await runtime.sendMessage({
        kind: approve ? 'record_approve' : 'record_deny',
        token: request.token,
      });
      if (destroyed) return;
      recordingFeedback = formatRecordingOutcome(approve, reply);
      pendingRecording = null;
    } catch (error) {
      if (destroyed) return;
      pendingRecording = null;
      recordingFeedback = formatPopupError(approve ? 'Unable to start recording' : 'Unable to deny recording', error);
    } finally {
      recordingBusy = false;
      if (!destroyed) render();
    }
  };

  const setConnection = async (enabled: boolean): Promise<void> => {
    busy = true;
    setNotice('');
    render();
    try {
      const reply = (await runtime.sendMessage({ kind: 'set_connection', enabled })) as RuntimeReply;
      if (destroyed) return;
      const failure = runtimeReplyError(reply, 'The local host rejected the connection change.');
      if (failure) throw failure;
      await refresh();
      if (!destroyed && enabled && reply.connected !== true && !reply.native_error) {
        setNotice('Local host handshake is pending; status will update when it succeeds.');
      }
    } catch (error) {
      if (!destroyed) setNotice(formatPopupError('Unable to change local connection', error));
    } finally {
      busy = false;
      if (!destroyed) render();
    }
  };

  const setAgentAccess = async (scope: 'current' | 'unlimited', enabled: boolean): Promise<void> => {
    busy = true;
    setNotice('');
    render();
    try {
      const activeUrl = state.active_tab?.url;
      const changed = scope === 'unlimited'
        ? await setAllSiteAccess(enabled)
        : activeUrl
          ? await setCurrentOriginAccess(activeUrl, enabled)
          : false;
      if (destroyed) return;
      if (!changed) throw new Error(enabled ? 'Chrome did not grant the requested site access.' : 'Chrome did not remove the requested site access.');
      const evaluateEnabled = enabled ? true : scope === 'unlimited' ? false : state.evaluate_enabled;
      if (evaluateEnabled !== state.evaluate_enabled) {
        const reply = (await runtime.sendMessage({ kind: 'set_capability', capability: 'evaluate', enabled: evaluateEnabled })) as RuntimeReply;
        if (destroyed) return;
        const failure = runtimeReplyError(reply, 'The page evaluation capability change was rejected.');
        if (failure) throw failure;
        if (reply.enabled !== evaluateEnabled) throw new Error('The page evaluation capability was not changed.');
      }
      await refresh();
    } catch (error) {
      if (!destroyed) setNotice(formatPopupError('Unable to change agent access', error));
    } finally {
      busy = false;
      if (!destroyed) render();
    }
  };

  const setTakeover = async (enabled: boolean): Promise<void> => {
    busy = true;
    setNotice('');
    render();
    try {
      const reply = (await runtime.sendMessage({ kind: 'set_takeover', enabled })) as RuntimeReply;
      if (destroyed) return;
      const failure = runtimeReplyError(reply, 'The takeover change was rejected.');
      if (failure) throw failure;
      if (reply.takeover_requested !== enabled) throw new Error('The takeover change was not applied.');
      await refresh();
    } catch (error) {
      if (!destroyed) setNotice(formatPopupError('Unable to change takeover state', error));
    } finally {
      busy = false;
      if (!destroyed) render();
    }
  };

  const setActiveBorrowed = async (borrowed: boolean): Promise<void> => {
    busy = true;
    setNotice('');
    render();
    try {
      const sessionKey = !borrowed ? (state.active_tab?.session_key ?? getChosenSessionKey()) : getChosenSessionKey();
      if (!sessionKey) throw new Error('Choose the intended browser session first.');
      const reply = (await runtime.sendMessage({ kind: borrowed ? 'popup_borrow_active' : 'popup_return_active', session_key: sessionKey })) as RuntimeReply;
      if (destroyed) return;
      const failure = runtimeReplyError(reply, 'The active tab could not be updated.');
      if (failure) throw failure;
      await refresh();
    } catch (error) {
      if (!destroyed) setNotice(formatPopupError('Unable to update the active tab', error));
    } finally {
      busy = false;
      if (!destroyed) render();
    }
  };

  const updateAction = async (action: UpdateAction): Promise<void> => {
    busy = true;
    setNotice('');
    render();
    try {
      const reply = (await runtime.sendMessage({ kind: 'update_action', action })) as RuntimeReply;
      if (destroyed) return;
      const failure = runtimeReplyError(reply, 'The local host did not accept the update request.');
      if (failure) throw failure;
      clearUpdateActionTimer();
      updateActionTimer = setTimeout(() => {
        updateActionTimer = null;
        void refresh();
      }, 400);
    } catch (error) {
      if (!destroyed) setNotice(formatPopupError('Unable to change updates', error));
    } finally {
      busy = false;
      if (!destroyed) render();
    }
  };

  // --- Wire Event Listeners ---
  approveRecordingBtn.addEventListener('click', () => void respondToRecording(true));
  denyRecordingBtn.addEventListener('click', () => void respondToRecording(false));
  connectionBtn.addEventListener('click', () => void setConnection(!state.native_enabled));
  installUpdateBtn.addEventListener('click', () => void updateAction('install'));
  skipUpdateBtn.addEventListener('click', () => void updateAction('skip'));
  remindLaterBtn.addEventListener('click', () => {
    remindLater = true;
    render();
  });
  checksInput.addEventListener('change', () => void updateAction(checksInput.checked ? 'checks_on' : 'checks_off'));
  autoInput.addEventListener('change', () => void updateAction(autoInput.checked ? 'auto_on' : 'auto_off'));
  checkNowBtn.addEventListener('click', () => void updateAction('check'));
  sessionSelect.addEventListener('change', () => {
    selectedSessionKey = sessionSelect.value;
    render();
  });
  borrowBtn.addEventListener('click', () => void setActiveBorrowed(!state.active_tab?.borrowed));
  currentSiteBtn.addEventListener('click', () => {
    const currentSiteEnabled = state.permissions.currentOriginAccess && state.evaluate_enabled;
    void setAgentAccess('current', !currentSiteEnabled);
  });
  unlimitedInput.addEventListener('change', () => void setAgentAccess('unlimited', unlimitedInput.checked));
  takeoverBtn.addEventListener('click', () => void setTakeover(false));

  const onVisibilityChange = (): void => {
    if (doc.visibilityState === 'visible') {
      void refresh();
      void loadPendingRecording();
    }
  };
  const onFocus = (): void => {
    void refresh();
    void loadPendingRecording();
  };

  doc.addEventListener('visibilitychange', onVisibilityChange);
  win?.addEventListener('focus', onFocus);

  render();
  void refresh();
  void loadPendingRecording();

  return () => {
    destroyed = true;
    clearPollTimer();
    clearUpdateActionTimer();
    doc.removeEventListener('visibilitychange', onVisibilityChange);
    win?.removeEventListener('focus', onFocus);
    clearChildren(root);
  };
}
