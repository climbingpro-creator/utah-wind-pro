import React, { useState, useEffect, useCallback } from 'react';
import { MessageSquare, X, Phone, Bell, BellOff, Clock, MapPin, Zap, Waves, Wind, Shield, Check, ChevronRight, Smartphone, Loader, ShieldCheck } from 'lucide-react';
import { useTheme } from '../context/ThemeContext';
import { getSMSPrefs, saveSMSPrefs, syncToServer, setPaused, callSmsVerify, formatPhone, isValidPhone } from '../services/SMSNotificationService';
import { getPushStatus, subscribeToPush, unsubscribeFromPush } from '../services/PushService';
import { isNativeApp } from '@utahwind/weather';

// The server keeps this with each confirmation as proof of what the person
// agreed to. Change it whenever the consent wording below changes.
const CONSENT_VERSION = '2026-12-27';

const SEND_FAILURES = {
  'twilio-not-configured': "Text messages aren't turned on yet, so we didn't send a code or save your number. You can use push notifications instead.",
  'opted-out': 'This number replied STOP to our texts. Text START to that same conversation, then try again.',
  'consent-required': 'Tick the box to agree to texts first.',
  'limit-unavailable': "We can't send codes right now, so we didn't save your number. Try again in a few minutes.",
  'sms-failed': "We couldn't send a code, and we didn't save your number. Check it and try again.",
};

// Rounded up, so a try at the time shown works.
function retryTime(iso) {
  const at = new Date(Math.ceil(new Date(iso).getTime() / 60_000) * 60_000);
  const day = at.toDateString() === new Date().toDateString() ? 'today' : at.toLocaleDateString([], { weekday: 'long' });
  return `${day} at ${at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

function sendFailure({ reason, retryAt, error }) {
  if (retryAt) {
    const why = reason === 'daily-cap' ? "We can't send any more codes for now." : 'Please wait before asking for another code.';
    return `${why} You can try again ${retryTime(retryAt)}.`;
  }
  return SEND_FAILURES[reason] || error || SEND_FAILURES['sms-failed'];
}

const ALERT_TYPES = [
  { id: 'windThreshold', label: 'Wind Threshold Reached', desc: 'Alert when wind hits your target speed', icon: Wind, color: 'text-emerald-500' },
  { id: 'glassConditions', label: 'Glass Conditions', desc: 'Perfect calm water for boating & paddling', icon: Waves, color: 'text-sky-500' },
  { id: 'thermalCycle', label: 'Thermal Cycle Starting', desc: 'When the thermal wind begins building', icon: Zap, color: 'text-amber-500' },
  { id: 'severeWeather', label: 'Severe Weather', desc: 'Dangerous conditions, gusts, lightning', icon: Shield, color: 'text-red-500' },
  { id: 'dailyBriefing', label: 'Daily Morning Briefing', desc: 'Summary of today\'s forecast at 7 AM', icon: Clock, color: 'text-indigo-500' },
];

const ACTIVITIES = [
  { id: 'kiting', label: 'Kiting' },
  { id: 'snowkiting', label: 'Snowkiting' },
  { id: 'sailing', label: 'Sailing' },
  { id: 'boating', label: 'Boating' },
  { id: 'paddling', label: 'Paddling' },
  { id: 'fishing', label: 'Fishing' },
  { id: 'paragliding', label: 'Paragliding' },
];

const LOCATIONS = [
  { id: 'utah-lake-zigzag', label: 'Zig Zag' },
  { id: 'utah-lake-lincoln', label: 'Lincoln Beach' },
  { id: 'utah-lake-sandy', label: 'Sandy Beach' },
  { id: 'utah-lake-vineyard', label: 'Vineyard' },
  { id: 'deer-creek', label: 'Deer Creek' },
  { id: 'willard-bay', label: 'Willard Bay' },
  { id: 'strawberry-ladders', label: 'Strawberry Ladders' },
  { id: 'skyline-drive', label: 'Skyline Drive' },
];

export default function SMSAlertSettings({ isOpen, onClose }) {
  const { theme } = useTheme();
  const isDark = theme === 'dark';
  const [prefs, setPrefs] = useState(getSMSPrefs);
  const [phoneInput, setPhoneInput] = useState(prefs.phone);
  const [saved, setSaved] = useState(false);
  const [syncStatus, setSyncStatus] = useState(null);
  const [server, setServer] = useState(null); // /api/sms-verify status, { error }, or null while loading
  const [serverBusy, setServerBusy] = useState(false);
  const [serverError, setServerError] = useState(null);
  const [consent, setConsent] = useState(false);
  const [step, setStep] = useState(prefs.phone ? 'settings' : 'setup');
  const [pushStatus, setPushStatus] = useState('loading');
  const [pushBusy, setPushBusy] = useState(false);
  const [verifyCode, setVerifyCode] = useState('');
  const [verifySending, setVerifySending] = useState(false);
  const [verifyError, setVerifyError] = useState(null);
  const smsVerified = server?.verified === true;

  const remember = useCallback((changes) => {
    setPrefs(prev => {
      const updated = { ...prev, ...changes };
      saveSMSPrefs(updated);
      return updated;
    });
  }, []);

  const loadServerState = useCallback(async () => {
    const state = await callSmsVerify({ action: 'status' });
    if (state.error) { setServer({ error: state.error }); return; }
    setServer(state);
    remember({
      phone: state.phone || '',
      enabled: state.verified && !state.paused,
      quietHours: { start: parseInt(state.quietStart, 10), end: parseInt(state.quietEnd, 10) },
    });
    if (state.codePending) {
      setPhoneInput(state.pendingPhone);
      setStep('verify');
    } else {
      setStep(state.phone ? 'settings' : 'setup');
    }
  }, [remember]);

  useEffect(() => {
    if (isOpen) {
      const loaded = getSMSPrefs();
      setPrefs(loaded);
      setPhoneInput(loaded.phone);
      setStep(loaded.phone ? 'settings' : 'setup');
      setServer(null);
      setServerError(null);
      setConsent(false);
      setVerifyCode('');
      setVerifyError(null);
      if (isNativeApp()) {
        import('../services/NativePushService').then(m => m.getNativePushStatus()).then(setPushStatus);
      } else {
        getPushStatus().then(setPushStatus);
      }
      loadServerState();
    }
  }, [isOpen, loadServerState]);

  const sendVerificationCode = async (phone) => {
    setVerifySending(true);
    setVerifyError(null);
    const reply = await callSmsVerify({ action: 'send-code', phone, consent: CONSENT_VERSION });
    if (reply.sent) setStep('verify');
    else setVerifyError(sendFailure(reply));
    setVerifySending(false);
  };

  const confirmVerificationCode = async () => {
    setVerifySending(true);
    setVerifyError(null);
    const reply = await callSmsVerify({ action: 'verify', code: verifyCode });
    if (reply.verified) {
      setStep('settings');
      await loadServerState();
    } else {
      setVerifyError(reply.error || 'Verification failed');
    }
    setVerifySending(false);
  };

  const togglePaused = async () => {
    const paused = !server.paused;
    setServerBusy(true);
    setServerError(null);
    const result = await setPaused(paused);
    if (result.success) {
      setServer(prev => ({ ...prev, paused }));
      remember({ enabled: server.verified && !paused });
    } else {
      setServerError(paused ? "Couldn't pause. Your alerts are still on. Try again." : "Couldn't resume. Your alerts are still paused. Try again.");
    }
    setServerBusy(false);
  };

  const removeNumber = async () => {
    setServerBusy(true);
    setServerError(null);
    const reply = await callSmsVerify({ action: 'remove' });
    if (reply.removed) {
      setServer(prev => ({ ...prev, phone: null, verified: false }));
      remember({ phone: '', enabled: false });
      setPhoneInput('');
      setConsent(false);
      setStep('setup');
    } else {
      setServerError("Couldn't remove your number. It's still saved. Try again.");
    }
    setServerBusy(false);
  };

  const handlePushToggle = async () => {
    setPushBusy(true);
    try {
      let token = null;
      try {
        const { supabase } = await import('../lib/supabase');
        if (supabase) {
          const { data } = await supabase.auth.getSession();
          token = data?.session?.access_token;
        }
      } catch {
        /* optional session — ignore */
      }

      if (isNativeApp()) {
        const nativePush = await import('../services/NativePushService');
        if (pushStatus === 'subscribed') {
          await nativePush.unsubscribeFromNativePush(token);
          setPushStatus('unsubscribed');
        } else {
          await nativePush.subscribeToNativePush(token);
          setPushStatus('subscribed');
        }
      } else {
        if (pushStatus === 'subscribed') {
          await unsubscribeFromPush(token);
          setPushStatus('unsubscribed');
        } else {
          await subscribeToPush(token);
          setPushStatus('subscribed');
        }
      }
    } catch (err) {
      if (err.message?.includes('denied')) setPushStatus('denied');
      console.error('[push-toggle]', err.message);
    }
    setPushBusy(false);
  };

  const handleSave = async () => {
    saveSMSPrefs(prefs);

    setSyncStatus('syncing');
    const result = await syncToServer(prefs);
    setSyncStatus(result.success ? 'synced' : 'failed');
    if (result.success) {
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    }
    setTimeout(() => setSyncStatus(null), 4000);
  };

  const toggleAlert = (id) => {
    setPrefs(prev => ({
      ...prev,
      alerts: { ...prev.alerts, [id]: !prev.alerts[id] },
    }));
  };

  const toggleActivity = (id) => {
    setPrefs(prev => ({
      ...prev,
      activities: prev.activities.includes(id)
        ? prev.activities.filter(a => a !== id)
        : [...prev.activities, id],
    }));
  };

  const toggleLocation = (id) => {
    setPrefs(prev => ({
      ...prev,
      locations: prev.locations.includes(id)
        ? prev.locations.filter(l => l !== id)
        : [...prev.locations, id],
    }));
  };

  if (!isOpen) return null;

  const sessionAlertsOn = !!server && !server.error && !server.paused;

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto">
      <div className="flex items-center justify-center min-h-screen p-4">
        <div className="fixed inset-0 bg-black/60" onClick={onClose} />
        <div className={`relative w-full max-w-md rounded-xl overflow-hidden ${
          isDark ? 'bg-slate-900 border border-slate-700' : 'bg-white border border-slate-200'
        }`}>
          {/* Header */}
          <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border-color)]">
            <div className="flex items-center gap-2">
              <MessageSquare className="w-5 h-5 text-sky-500" />
              <h2 className="text-base font-bold text-[var(--text-primary)]">Text Alerts</h2>
              {server?.phone && (
                <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full uppercase ${
                  smsVerified
                    ? 'bg-emerald-500/10 text-emerald-500'
                    : 'bg-amber-500/10 text-amber-500'
                }`}>{smsVerified ? 'Verified' : 'Not confirmed'}</span>
              )}
            </div>
            <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-[var(--bg-card-hover)] text-[var(--text-tertiary)]">
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="p-5 max-h-[70vh] overflow-y-auto space-y-5">
            {step === 'setup' ? (
              /* SETUP STEP — Phone number entry */
              <div className="space-y-5">
                <div className="text-center py-4">
                  <div className={`w-16 h-16 rounded-2xl mx-auto mb-4 flex items-center justify-center ${
                    isDark ? 'bg-sky-500/10' : 'bg-sky-50'
                  }`}>
                    <Phone className="w-8 h-8 text-sky-500" />
                  </div>
                  <h3 className="text-lg font-bold text-[var(--text-primary)]">Never Miss a Session</h3>
                  <p className="text-sm text-[var(--text-secondary)] mt-2 leading-relaxed">
                    Get a text when wind is forecast at your spots. Pick spots with the "Alert Me" button on the map.
                  </p>
                </div>

                <div>
                  <label htmlFor="sms-phone" className="data-label block mb-2">Phone Number</label>
                  <div className="relative">
                    <Phone className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--text-tertiary)]" />
                    <input
                      id="sms-phone"
                      type="tel"
                      value={phoneInput}
                      onChange={(e) => setPhoneInput(e.target.value)}
                      onBlur={() => isValidPhone(phoneInput) && setPhoneInput(formatPhone(phoneInput))}
                      placeholder="(801) 555-1234"
                      className={`w-full pl-10 pr-4 py-3 rounded-lg text-sm border outline-none transition-colors ${
                        isDark
                          ? 'bg-slate-800 border-slate-600 text-white placeholder:text-slate-500 focus:border-sky-500'
                          : 'bg-white border-slate-200 text-slate-800 placeholder:text-slate-400 focus:border-sky-400'
                      }`}
                    />
                  </div>
                  <div className="flex items-start gap-2.5 mt-3">
                    <input
                      id="sms-consent"
                      type="checkbox"
                      checked={consent}
                      onChange={(e) => setConsent(e.target.checked)}
                      className="mt-0.5 w-4 h-4 shrink-0 accent-sky-500"
                    />
                    <label htmlFor="sms-consent" className="text-xs text-[var(--text-secondary)] leading-relaxed">
                      I agree to receive a confirmation code and recurring automated session wind alert texts from LiftForecast (Arcadia INC) at this number. Message frequency varies. Message and data rates may apply. Reply HELP for help or STOP to opt out. Agreeing is not a condition of purchase.
                    </label>
                  </div>
                  <p className="text-xs text-[var(--text-secondary)] mt-2 ml-[26px]">
                    <a href="https://liftforecast.com/terms.html" target="_blank" rel="noopener noreferrer" className="text-sky-500 underline">Terms of Service</a>
                    {' · '}
                    <a href="https://liftforecast.com/privacy.html" target="_blank" rel="noopener noreferrer" className="text-sky-500 underline">Privacy Policy</a>
                  </p>
                </div>

                <button
                  onClick={() => {
                    if (isValidPhone(phoneInput) && consent) sendVerificationCode(phoneInput);
                  }}
                  disabled={!isValidPhone(phoneInput) || !consent || verifySending}
                  className={`w-full py-3 rounded-lg text-sm font-bold flex items-center justify-center gap-2 transition-all ${
                    isValidPhone(phoneInput) && consent && !verifySending
                      ? 'bg-sky-500 text-white hover:bg-sky-600 shadow-sm'
                      : 'bg-slate-200 text-slate-400 cursor-not-allowed dark:bg-slate-700 dark:text-slate-500'
                  }`}
                >
                  {verifySending ? (
                    <><Loader className="w-4 h-4 animate-spin" /> Sending code...</>
                  ) : (
                    <>Verify & Enable Alerts <ChevronRight className="w-4 h-4" /></>
                  )}
                </button>

                {verifyError && (
                  <div className={`p-3 rounded-lg text-xs font-semibold ${
                    isDark ? 'bg-amber-500/10 border border-amber-500/20 text-amber-400' : 'bg-amber-50 border border-amber-200 text-amber-700'
                  }`}>
                    {verifyError}
                  </div>
                )}

                <button
                  onClick={() => { setVerifyError(null); setStep('settings'); }}
                  className="w-full py-2 text-xs text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]"
                >
                  Other alert settings
                </button>
              </div>
            ) : step === 'verify' ? (
              /* VERIFY STEP — Enter 6-digit code */
              <div className="space-y-5">
                <div className="text-center py-4">
                  <div className={`w-16 h-16 rounded-2xl mx-auto mb-4 flex items-center justify-center ${
                    isDark ? 'bg-violet-500/10' : 'bg-violet-50'
                  }`}>
                    <ShieldCheck className="w-8 h-8 text-violet-500" />
                  </div>
                  <h3 className="text-lg font-bold text-[var(--text-primary)]">Verify Your Number</h3>
                  <p className="text-sm text-[var(--text-secondary)] mt-2 leading-relaxed">
                    We sent a 6-digit code to <strong>{formatPhone(phoneInput)}</strong>. Enter it below to confirm.
                  </p>
                </div>

                <div>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={verifyCode}
                    onChange={(e) => setVerifyCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="000000"
                    className={`w-full text-center text-2xl font-bold tracking-[0.5em] px-4 py-4 rounded-lg border outline-none transition-colors ${
                      isDark
                        ? 'bg-slate-800 border-slate-600 text-white placeholder:text-slate-600 focus:border-violet-500'
                        : 'bg-white border-slate-200 text-slate-800 placeholder:text-slate-300 focus:border-violet-400'
                    }`}
                  />
                </div>

                <button
                  onClick={confirmVerificationCode}
                  disabled={verifyCode.length !== 6 || verifySending}
                  className={`w-full py-3 rounded-lg text-sm font-bold flex items-center justify-center gap-2 transition-all ${
                    verifyCode.length === 6 && !verifySending
                      ? 'bg-violet-500 text-white hover:bg-violet-600 shadow-sm'
                      : 'bg-slate-200 text-slate-400 cursor-not-allowed dark:bg-slate-700 dark:text-slate-500'
                  }`}
                >
                  {verifySending ? (
                    <><Loader className="w-4 h-4 animate-spin" /> Verifying...</>
                  ) : (
                    <><ShieldCheck className="w-4 h-4" /> Confirm Code</>
                  )}
                </button>

                {verifyError && (
                  <p className={`text-center text-xs font-semibold ${isDark ? 'text-red-400' : 'text-red-600'}`}>
                    {verifyError}
                  </p>
                )}

                <div className="flex items-center justify-between">
                  <button
                    onClick={() => sendVerificationCode(phoneInput)}
                    disabled={verifySending}
                    className="text-xs text-sky-500 hover:text-sky-400 font-semibold"
                  >
                    Resend code
                  </button>
                  <button
                    onClick={() => { setStep('setup'); setVerifyCode(''); setVerifyError(null); }}
                    className="text-xs text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]"
                  >
                    Change number
                  </button>
                </div>
              </div>
            ) : (
              /* SETTINGS STEP — Configure alerts */
              <div className="space-y-5">
                {/* Master Toggle */}
                <div className={`flex items-center justify-between p-4 rounded-lg border ${
                  sessionAlertsOn
                    ? (isDark ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-emerald-200 bg-emerald-50')
                    : (isDark ? 'border-slate-700 bg-slate-800' : 'border-slate-200 bg-slate-50')
                }`}>
                  <div className="flex items-center gap-3">
                    {sessionAlertsOn ? <Bell className="w-5 h-5 text-emerald-500" /> : <BellOff className="w-5 h-5 text-[var(--text-tertiary)]" />}
                    <div>
                      <p className="text-sm font-semibold text-[var(--text-primary)]">
                        {!server ? 'Checking session alerts...' : server.error ? 'Session Alerts: Status Unavailable' : sessionAlertsOn ? 'Session Alerts On' : 'Session Alerts Paused'}
                      </p>
                      <p className="text-xs text-[var(--text-tertiary)]">
                        {server?.error || (server?.paused ? 'No session texts or pushes until you turn this on'
                          : smsVerified ? `Texts go to ${formatPhone(server.phone)}`
                          : server ? 'No confirmed number, so no texts' : '')}
                      </p>
                    </div>
                  </div>
                  <button
                    onClick={togglePaused}
                    disabled={!server || !!server.error || serverBusy}
                    role="switch"
                    aria-checked={sessionAlertsOn}
                    aria-label="Session alerts"
                    className={`relative w-12 h-6 rounded-full transition-colors disabled:opacity-50 ${
                      sessionAlertsOn ? 'bg-emerald-500' : isDark ? 'bg-slate-600' : 'bg-slate-300'
                    }`}
                  >
                    <span className={`absolute top-0.5 left-0 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                      sessionAlertsOn ? 'translate-x-6' : 'translate-x-0.5'
                    }`} />
                  </button>
                </div>

                {serverError && (
                  <p role="alert" className={`text-xs font-semibold ${isDark ? 'text-red-400' : 'text-red-600'}`}>{serverError}</p>
                )}

                {/* SMS Verification Status */}
                {server?.phone && !smsVerified && (
                  <div className={`flex items-center gap-3 p-3 rounded-lg border ${
                    isDark ? 'border-amber-500/20 bg-amber-500/5' : 'border-amber-200 bg-amber-50'
                  }`}>
                    <ShieldCheck className="w-5 h-5 text-amber-500 shrink-0" />
                    <div className="flex-1">
                      <p className="text-xs font-semibold text-amber-500">Phone Not Confirmed</p>
                      <p className="text-[10px] text-[var(--text-tertiary)]">
                        {server.textingAvailable
                          ? `We won't text ${formatPhone(server.phone)} until you confirm it.`
                          : `Text messages aren't turned on yet. When they are, we won't text ${formatPhone(server.phone)} until you confirm it.`}
                      </p>
                      {server.textingAvailable && (
                        <button
                          onClick={() => { setPhoneInput(formatPhone(server.phone)); setStep('setup'); }}
                          className="mt-1 text-xs font-bold text-sky-500 hover:text-sky-400"
                        >
                          Confirm this number
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {smsVerified && (
                  <div className={`flex items-center gap-3 p-3 rounded-lg border ${
                    isDark ? 'border-emerald-500/20 bg-emerald-500/5' : 'border-emerald-200 bg-emerald-50'
                  }`}>
                    <ShieldCheck className="w-5 h-5 text-emerald-500 shrink-0" />
                    <div>
                      <p className="text-xs font-semibold text-emerald-500">Phone Verified</p>
                      <p className="text-[10px] text-[var(--text-tertiary)]">Confirmed: {formatPhone(server.phone)}{server.textingAvailable ? '' : ". Text messages aren't turned on right now."}</p>
                    </div>
                  </div>
                )}

                {/* Push Notifications Toggle */}
                {pushStatus !== 'unsupported' && (
                  <div className={`flex items-center justify-between p-4 rounded-lg border ${
                    pushStatus === 'subscribed'
                      ? (isDark ? 'border-violet-500/30 bg-violet-500/5' : 'border-violet-200 bg-violet-50')
                      : (isDark ? 'border-slate-700 bg-slate-800' : 'border-slate-200 bg-slate-50')
                  }`}>
                    <div className="flex items-center gap-3">
                      <Smartphone className={`w-5 h-5 ${pushStatus === 'subscribed' ? 'text-violet-500' : 'text-[var(--text-tertiary)]'}`} />
                      <div>
                        <p className="text-sm font-semibold text-[var(--text-primary)]">Push Notifications</p>
                        <p className="text-[11px] text-[var(--text-tertiary)]">
                          {pushStatus === 'subscribed' ? (isNativeApp() ? 'Receiving native push alerts' : 'Receiving browser push alerts') :
                           pushStatus === 'denied' ? (isNativeApp() ? 'Permission denied — check Settings > Notifications' : 'Permission denied — check browser settings') :
                           'Get instant alerts even when the app is closed'}
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={handlePushToggle}
                      disabled={pushBusy || pushStatus === 'denied'}
                      className={`relative w-12 h-6 rounded-full transition-colors ${
                        pushStatus === 'subscribed' ? 'bg-violet-500' :
                        pushStatus === 'denied' ? (isDark ? 'bg-slate-700' : 'bg-slate-200') :
                        isDark ? 'bg-slate-600' : 'bg-slate-300'
                      } ${pushBusy ? 'opacity-50' : ''}`}
                    >
                      <span className={`absolute top-0.5 left-0 w-5 h-5 rounded-full bg-white shadow transition-transform ${
                        pushStatus === 'subscribed' ? 'translate-x-6' : 'translate-x-0.5'
                      }`} />
                    </button>
                  </div>
                )}

                {/* Alert Types */}
                <div>
                  <h3 className="data-label mb-3">Push Alert Types</h3>
                  <div className="space-y-2">
                    {ALERT_TYPES.map(alert => (
                      <button
                        key={alert.id}
                        onClick={() => toggleAlert(alert.id)}
                        className={`w-full flex items-center gap-3 p-3 rounded-lg border transition-colors text-left ${
                          prefs.alerts[alert.id]
                            ? (isDark ? 'border-sky-500/30 bg-sky-500/5' : 'border-sky-200 bg-sky-50/50')
                            : (isDark ? 'border-slate-700 bg-slate-800/30' : 'border-slate-100 bg-white')
                        }`}
                      >
                        <alert.icon className={`w-4 h-4 flex-shrink-0 ${prefs.alerts[alert.id] ? alert.color : 'text-[var(--text-tertiary)]'}`} />
                        <div className="flex-1 min-w-0">
                          <p className={`text-sm font-semibold ${prefs.alerts[alert.id] ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]'}`}>{alert.label}</p>
                          <p className="text-[11px] text-[var(--text-tertiary)]">{alert.desc}</p>
                        </div>
                        <div className={`w-5 h-5 rounded-md flex items-center justify-center border ${
                          prefs.alerts[alert.id]
                            ? 'bg-sky-500 border-sky-500'
                            : isDark ? 'border-slate-600' : 'border-slate-300'
                        }`}>
                          {prefs.alerts[alert.id] && <Check className="w-3 h-3 text-white" />}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Wind Thresholds */}
                {prefs.alerts.windThreshold && (
                  <div>
                    <h3 className="data-label mb-3">Wind Thresholds</h3>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="text-[11px] text-[var(--text-tertiary)] block mb-1">Alert when wind reaches</label>
                        <div className="flex items-center gap-2">
                          <input
                            type="number"
                            value={prefs.thresholds.windMin}
                            onChange={e => setPrefs(prev => ({ ...prev, thresholds: { ...prev.thresholds, windMin: Number(e.target.value) } }))}
                            className={`w-full px-3 py-2 rounded-lg text-sm border outline-none ${
                              isDark ? 'bg-slate-800 border-slate-600 text-white' : 'bg-white border-slate-200 text-slate-800'
                            }`}
                            min={1} max={50}
                          />
                          <span className="text-xs text-[var(--text-tertiary)] whitespace-nowrap">mph</span>
                        </div>
                      </div>
                      <div>
                        <label className="text-[11px] text-[var(--text-tertiary)] block mb-1">Gust warning above</label>
                        <div className="flex items-center gap-2">
                          <input
                            type="number"
                            value={prefs.thresholds.gustMax}
                            onChange={e => setPrefs(prev => ({ ...prev, thresholds: { ...prev.thresholds, gustMax: Number(e.target.value) } }))}
                            className={`w-full px-3 py-2 rounded-lg text-sm border outline-none ${
                              isDark ? 'bg-slate-800 border-slate-600 text-white' : 'bg-white border-slate-200 text-slate-800'
                            }`}
                            min={10} max={60}
                          />
                          <span className="text-xs text-[var(--text-tertiary)] whitespace-nowrap">mph</span>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Activities */}
                <div>
                  <h3 className="data-label mb-3">Activities to Monitor</h3>
                  <div className="flex flex-wrap gap-2">
                    {ACTIVITIES.map(a => (
                      <button
                        key={a.id}
                        onClick={() => toggleActivity(a.id)}
                        className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors ${
                          prefs.activities.includes(a.id)
                            ? 'bg-sky-500 text-white border-sky-500'
                            : isDark
                              ? 'border-slate-600 text-[var(--text-secondary)]'
                              : 'border-slate-200 text-slate-600'
                        }`}
                      >
                        {a.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Locations */}
                <div>
                  <h3 className="data-label mb-3">Locations</h3>
                  <div className="flex flex-wrap gap-2">
                    {LOCATIONS.map(loc => (
                      <button
                        key={loc.id}
                        onClick={() => toggleLocation(loc.id)}
                        className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors ${
                          prefs.locations.includes(loc.id)
                            ? 'bg-sky-500 text-white border-sky-500'
                            : isDark
                              ? 'border-slate-600 text-[var(--text-secondary)]'
                              : 'border-slate-200 text-slate-600'
                        }`}
                      >
                        <MapPin className="w-3 h-3" />
                        {loc.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Quiet Hours */}
                <div>
                  <h3 className="data-label mb-3">Quiet Hours</h3>
                  <p className="text-[11px] text-[var(--text-tertiary)] -mt-2 mb-3">No session texts or pushes between these times, Mountain time.</p>
                  <div className="flex items-center gap-3">
                    <div className="flex-1">
                      <label className="text-[11px] text-[var(--text-tertiary)] block mb-1">From</label>
                      <select
                        value={prefs.quietHours.start}
                        onChange={e => setPrefs(prev => ({ ...prev, quietHours: { ...prev.quietHours, start: Number(e.target.value) } }))}
                        className={`w-full px-3 py-2 rounded-lg text-sm border outline-none ${
                          isDark ? 'bg-slate-800 border-slate-600 text-white' : 'bg-white border-slate-200 text-slate-800'
                        }`}
                      >
                        {Array.from({ length: 24 }, (_, i) => (
                          <option key={i} value={i}>{i === 0 ? '12 AM' : i < 12 ? `${i} AM` : i === 12 ? '12 PM' : `${i - 12} PM`}</option>
                        ))}
                      </select>
                    </div>
                    <span className="text-[var(--text-tertiary)] mt-4">to</span>
                    <div className="flex-1">
                      <label className="text-[11px] text-[var(--text-tertiary)] block mb-1">Until</label>
                      <select
                        value={prefs.quietHours.end}
                        onChange={e => setPrefs(prev => ({ ...prev, quietHours: { ...prev.quietHours, end: Number(e.target.value) } }))}
                        className={`w-full px-3 py-2 rounded-lg text-sm border outline-none ${
                          isDark ? 'bg-slate-800 border-slate-600 text-white' : 'bg-white border-slate-200 text-slate-800'
                        }`}
                      >
                        {Array.from({ length: 24 }, (_, i) => (
                          <option key={i} value={i}>{i === 0 ? '12 AM' : i < 12 ? `${i} AM` : i === 12 ? '12 PM' : `${i - 12} PM`}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>

                {/* Save Button */}
                <button
                  onClick={handleSave}
                  disabled={serverBusy || syncStatus === 'syncing'}
                  className="w-full py-3 rounded-lg text-sm font-bold bg-sky-500 text-white hover:bg-sky-600 shadow-sm transition-all flex items-center justify-center gap-2"
                >
                  {saved ? (
                    <>
                      <Check className="w-4 h-4" />
                      Saved!
                    </>
                  ) : (
                    'Save Preferences'
                  )}
                </button>

                {syncStatus && (
                  <p className={`text-center text-[11px] font-semibold ${
                    syncStatus === 'synced' ? 'text-emerald-500' :
                    syncStatus === 'failed' ? 'text-amber-500' :
                    'text-slate-400'
                  }`}>
                    {syncStatus === 'syncing' ? 'Saving...' :
                     syncStatus === 'synced' ? 'Saved to your account' :
                     "Couldn't save to your account. Your alerts haven't changed. Try again."}
                  </p>
                )}

                <div className="flex items-center justify-between">
                  <button
                    onClick={() => { setPhoneInput(''); setConsent(false); setVerifyError(null); setStep('setup'); }}
                    className="py-2 text-xs text-sky-500 hover:text-sky-400 font-semibold"
                  >
                    {server?.phone ? 'Change number' : 'Add a phone number'}
                  </button>
                  {server?.phone && (
                    <button
                      onClick={removeNumber}
                      disabled={serverBusy}
                      className="py-2 text-xs text-[var(--text-tertiary)] hover:text-red-500 transition-colors"
                    >
                      Remove number
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
