const SMS_PREFS_KEY = 'utahwind_sms_prefs';

const DEFAULT_PREFS = {
  phone: '',
  enabled: false, // texts are on: number confirmed and not paused, per the server
  alerts: {
    windThreshold: true,
    glassConditions: true,
    thermalCycle: true,
    severeWeather: true,
    dailyBriefing: false,
  },
  thresholds: {
    windMin: 10,
    windMax: 30,
    gustMax: 35,
  },
  activities: ['kiting'],
  locations: ['utah-lake-zigzag'],
  quietHours: { start: 21, end: 7 },
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
};

const FRONTEND_TO_BACKEND_KEYS = {
  glassConditions: 'glassNotify',
  thermalCycle: 'thermalNotify',
  severeWeather: 'severeNotify',
};

function mapPrefsToServer(prefs) {
  const alerts = {};
  for (const [feKey, val] of Object.entries(prefs.alerts || {})) {
    const beKey = FRONTEND_TO_BACKEND_KEYS[feKey] || feKey;
    alerts[beKey] = val;
  }
  if (prefs.alerts?.windThreshold && prefs.thresholds?.windMin) {
    alerts.windThreshold = prefs.thresholds.windMin;
  }
  alerts.quietStart = `${String(prefs.quietHours?.start ?? 21).padStart(2, '0')}:00`;
  alerts.quietEnd = `${String(prefs.quietHours?.end ?? 7).padStart(2, '0')}:00`;
  return alerts;
}

/** Save settings. The number and its confirmation go through callSmsVerify instead. */
export function syncToServer(prefs) {
  return savePreferences({ alerts: mapPrefsToServer(prefs), activities: prefs.activities });
}

/** Pause or resume session alerts. */
export function setPaused(paused) {
  return savePreferences({ alerts: { paused } });
}

async function savePreferences(body) {
  try {
    const { supabase } = await import('../lib/supabase');
    if (!supabase) return { success: false, reason: 'no-supabase' };
    const { data: session } = await supabase.auth.getSession();
    const token = session?.session?.access_token;
    if (!token) return { success: false, reason: 'not-authenticated' };

    const apiOrigin = import.meta.env.VITE_API_ORIGIN || '';
    const resp = await fetch(`${apiOrigin}/api/user-preferences`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const text = await resp.text();
      console.warn('[SMS] Server sync failed:', resp.status, text);
      return { success: false, reason: `http-${resp.status}` };
    }
    return { success: true };
  } catch (err) {
    console.warn('[SMS] Server sync error:', err.message);
    return { success: false, reason: err.message };
  }
}

/** Call /api/sms-verify. Resolves to the reply, or { error } if there wasn't a usable one. */
export async function callSmsVerify(body) {
  try {
    const { supabase } = await import('../lib/supabase');
    const { data } = supabase ? await supabase.auth.getSession() : {};
    const token = data?.session?.access_token;
    if (!token) return { error: 'Sign in required' };

    const apiOrigin = import.meta.env.VITE_API_ORIGIN || '';
    const resp = await fetch(`${apiOrigin}/api/sms-verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const reply = await resp.json();
    if (resp.status >= 500 && !reply.reason) return { error: "We couldn't reach the server. Try again." };
    return reply;
  } catch (err) {
    console.warn('[SMS] sms-verify failed:', err.message);
    return { error: "We couldn't reach the server. Try again." };
  }
}

export function getSMSPrefs() {
  try {
    const stored = localStorage.getItem(SMS_PREFS_KEY);
    return stored ? { ...DEFAULT_PREFS, ...JSON.parse(stored) } : { ...DEFAULT_PREFS };
  } catch { return { ...DEFAULT_PREFS }; }
}

export function saveSMSPrefs(prefs) {
  localStorage.setItem(SMS_PREFS_KEY, JSON.stringify(prefs));
}

export function formatPhone(raw) {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  if (digits.length === 11 && digits[0] === '1') return `(${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  return raw;
}

export function isValidPhone(raw) {
  const digits = raw.replace(/\D/g, '');
  return digits.length === 10 || (digits.length === 11 && digits[0] === '1');
}
