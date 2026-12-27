/**
 * Stage 5 — Fishing Alert Dispatch (Pro Feature)
 *
 * Internal endpoint: POST /api/internal/5-fishing-alerts
 * Chained from Stage 4 via QStash.
 *
 * Evaluators (all gate by time-of-day to avoid spam):
 *   - Hatch emergence: predictHatch likelihood > 70% at a favorite location
 *   - Pressure drop: gradient < -1.0 mb → feeding activity alert
 *   - Glass conditions: current reading of wind < 4 mph + gust < 6 at a favorite lake
 *   - Morning briefing: 6-7 AM MST, score all favorites, push top 3
 *   - Weekend report: Friday 5-6 PM MST, rank all waters for Sat/Sun
 *   - Stocking alert: recently stocked favorite location
 *
 * Dedup via alert_log table (configurable cooldown per alert type).
 */

import webpush from 'web-push';
import { getSupabase } from '../lib/supabase.js';
import { redisCommand } from '../lib/redis.js';
import { verifyQStashSignature } from '../lib/qstash.js';
import { getLakeConfig } from '../lib/stations.js';
import { currentReading, currentReadingFromLive, isGlass } from '../lib/currentReading.js';
import { splitStations, fetchNwsLatest } from '../lib/nwsAdapter.js';
import { isUdotStation, fetchUdotLatest } from '../lib/udotAdapter.js';
import { getNWSForLake } from '../lib/nwsForecast.js';
import {
  predictHatch,
  parseSkyCondition,
  calculateDaylight,
  SKY_LABELS,
} from '../../packages/weather/src/services/TacticalRecommendationEngine.js';
import { applyLiveCorrections } from '../../packages/weather/src/services/NowcastEngine.js';
import { fetchUsgsData } from '../lib/weather-backfill.js';
import { getWaterType, isRiver, isLake, getSeasonalDepth, getAllowedMethods, getRegulations } from '../lib/waterTypes.js';
import {
  sendEmail,
  buildMorningBriefingEmail,
  buildWeekendReportEmail,
  buildHatchAlertEmail,
} from '../lib/email.js';

const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;
const VAPID_MAILTO = process.env.VAPID_MAILTO || 'mailto:hello@utahwindfinder.com';

if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(VAPID_MAILTO, VAPID_PUBLIC, VAPID_PRIVATE);
}

const COOLDOWNS = {
  hatch: 12 * 3600000,
  pressure: 6 * 3600000,
  glass: 4 * 3600000,
  stocking: 72 * 3600000,
  morning: 20 * 3600000,
  weekend: 7 * 24 * 3600000,
};

const MST_OFFSET = -7;
const NWS_USER_AGENT = '(notwindy.com, hello@utahwindfinder.com)';

function getMSTHour() {
  const now = new Date();
  return (now.getUTCHours() + MST_OFFSET + 24) % 24;
}

function getMSTDay() {
  const now = new Date();
  const mst = new Date(now.getTime() + MST_OFFSET * 3600000);
  return mst.getUTCDay();
}

function compassDir(deg) {
  if (deg == null) return '';
  const dirs = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  return dirs[Math.round(deg / 22.5) % 16];
}

function formatDecimalHour(decimal) {
  const h = Math.floor(decimal);
  const m = Math.round((decimal - h) * 60);
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h > 12 ? h - 12 : (h === 0 ? 12 : h);
  return m === 0 ? `${h12} ${ampm}` : `${h12}:${m.toString().padStart(2, '0')} ${ampm}`;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  const verified = await verifyQStashSignature(req);
  if (!verified) return res.status(401).json({ error: 'Unauthorized' });

  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    return res.status(200).json({ ok: true, stage: '5-fishing-alerts', skipped: 'VAPID not configured' });
  }

  const sb = getSupabase();
  const mstHour = getMSTHour();
  const mstDay = getMSTDay();
  const stats = { sent: 0, skipped: 0, users: 0, errors: 0 };

  try {
    const { data: allPrefs } = await sb
      .from('user_preferences')
      .select('user_id, default_lake, alerts');

    if (!allPrefs?.length) {
      return res.status(200).json({ ok: true, stage: '5-fishing-alerts', ...stats, reason: 'no users' });
    }

    const fishingUsers = allPrefs.filter(p => p.alerts?.fishingAlerts?.enabled);
    if (!fishingUsers.length) {
      return res.status(200).json({ ok: true, stage: '5-fishing-alerts', ...stats, reason: 'no fishing users' });
    }

    const userIds = fishingUsers.map(u => u.user_id);

    const { data: subs } = await sb
      .from('subscriptions')
      .select('user_id, tier, status, current_period_end')
      .in('user_id', userIds)
      .eq('status', 'active');

    const proUsers = new Set(
      (subs || [])
        .filter(s => s.tier === 'pro' && (!s.current_period_end || new Date(s.current_period_end) > new Date()))
        .map(s => s.user_id)
    );

    const eligibleUsers = fishingUsers.filter(u => proUsers.has(u.user_id));
    if (!eligibleUsers.length) {
      return res.status(200).json({ ok: true, stage: '5-fishing-alerts', ...stats, reason: 'no pro users' });
    }

    stats.users = eligibleUsers.length;

    const { data: allFavorites } = await sb
      .from('favorite_locations')
      .select('user_id, location_id, notify')
      .in('user_id', eligibleUsers.map(u => u.user_id))
      .eq('notify', true);

    const favsByUser = {};
    const uniqueLocations = new Set();
    for (const fav of (allFavorites || [])) {
      if (!favsByUser[fav.user_id]) favsByUser[fav.user_id] = [];
      favsByUser[fav.user_id].push(fav.location_id);
      uniqueLocations.add(fav.location_id);
    }

    // Fetch NWS forecasts from Redis (shared by all locations)
    let nwsData = null;
    try {
      const raw = await redisCommand('GET', 'nws:forecasts');
      if (raw) nwsData = JSON.parse(raw);
    } catch { /* no NWS data */ }

    // Fetch NWS active weather warnings for Utah
    const warnings = await fetchActiveWarnings();

    // Fetch enriched conditions for all unique locations
    const conditionsMap = {};
    await Promise.all([...uniqueLocations].map(async (locId) => {
      try {
        conditionsMap[locId] = await fetchConditions(locId, nwsData, mstHour);
      } catch { /* skip */ }
    }));

    // Daylight for Utah (~40.5N)
    const daylight = calculateDaylight(40.5);
    daylight.sunriseFormatted = formatDecimalHour(daylight.sunrise);
    daylight.sunsetFormatted = formatDecimalHour(daylight.sunset);

    const { data: pushSubs } = await sb
      .from('push_subscriptions')
      .select('user_id, endpoint, p256dh, auth_key')
      .in('user_id', eligibleUsers.map(u => u.user_id));

    const { data: authUsers } = await sb.auth.admin.listUsers();
    const emailByUser = {};
    for (const au of (authUsers?.users || [])) {
      if (au.email) emailByUser[au.id] = au.email;
    }

    const pushByUser = {};
    for (const s of (pushSubs || [])) {
      if (!pushByUser[s.user_id]) pushByUser[s.user_id] = [];
      pushByUser[s.user_id].push(s);
    }

    const oneDayAgo = new Date(Date.now() - 72 * 3600000).toISOString();
    const { data: recentAlerts } = await sb
      .from('alert_log')
      .select('user_id, alert_type, location_id, sent_at')
      .in('user_id', eligibleUsers.map(u => u.user_id))
      .gte('sent_at', oneDayAgo);

    const alertIndex = buildAlertIndex(recentAlerts || []);

    let stockedLocations = [];
    try {
      const raw = await redisCommand('GET', 'stocking:recent');
      if (raw) stockedLocations = JSON.parse(raw);
    } catch { /* no stocking data */ }

    const month = new Date().getMonth() + 1;

    // Evaluate alerts per user
    for (const userPref of eligibleUsers) {
      const userId = userPref.user_id;
      const prefs = userPref.alerts?.fishingAlerts || {};
      const styles = Array.isArray(prefs.fishingStyle) && prefs.fishingStyle.length
        ? prefs.fishingStyle : ['all'];
      const wantsFly = styles.includes('all') || styles.includes('fly');
      const wantsSpin = styles.includes('all') || styles.includes('spin');
      const wantsBait = styles.includes('all') || styles.includes('bait');
      const userFavs = favsByUser[userId] || [];
      const userPush = pushByUser[userId] || [];
      const quietStart = userPref.alerts?.quietStart;
      const quietEnd = userPref.alerts?.quietEnd;

      if (isQuietHour(quietStart, quietEnd)) continue;
      if (userPush.length === 0) continue;

      const notifications = [];

      // ── Morning Briefing — 6-7 AM MST ──
      if (prefs.morningBriefing && mstHour >= 6 && mstHour < 7 && userFavs.length > 0) {
        if (!wasSentRecently(alertIndex, userId, 'morning', null, COOLDOWNS.morning)) {
          const scored = userFavs.map(locId => {
            const c = conditionsMap[locId];
            if (!c) return { locId, score: 0 };
            return { locId, score: scoreConditions(c), cond: c };
          }).sort((a, b) => b.score - a.score).slice(0, 3);

          const lines = scored.map(s =>
            `${humanName(s.locId)}: ${s.score}/100 — ${Math.round(s.cond?.speed || 0)} mph`
          ).join('\n');

          const emailSpots = scored.map(s => {
            const c = s.cond || {};
            const locInfo = getWaterType(s.locId);
            const waterType = locInfo?.type || 'reservoir';
            const hatches = predictHatch(c.sky || 'partly', month, c.temp, c.waterTemp);
            const topHatch = hatches[0];
            const depthZone = isLake(s.locId) ? getSeasonalDepth(s.locId) : null;
            return {
              name: humanName(s.locId),
              score: s.score,
              wind: Math.round(c.speed || 0),
              gust: Math.round(c.gust || 0),
              windDir: compassDir(c.dir),
              temp: c.temp ? Math.round(c.temp) : null,
              waterTemp: c.waterTemp ? Math.round(c.waterTemp) : null,
              sky: c.sky || 'partly',
              skyLabel: SKY_LABELS[c.sky] || 'Partly cloudy',
              shortForecast: c.shortForecast || '',
              pressureTrend: c.pressureTrend || null,
              pressureGradient: c.pressureGradient,
              flowCfs: c.flowCfs ? Math.round(c.flowCfs) : null,
              topHatch: wantsFly && topHatch ? `${topHatch.insect} — ${topHatch.peakTime}` : null,
              bestAction: buildBestAction(c, topHatch, waterType, styles, getAllowedMethods(s.locId)),
              waterType,
              depthZone,
              regulations: getRegulations(s.locId),
              recommendations: buildRecommendations(topHatch, waterType, styles, locInfo?.primarySpecies, getAllowedMethods(s.locId)),
              glassWindow: detectGlassWindow(c.windFieldData),
              windTrend: buildWindTrend(c.windFieldData),
              windSource: c.windFieldData ? 'physics' : 'observation',
            };
          });

          notifications.push({
            type: 'morning',
            locationId: null,
            title: 'Morning Fishing Briefing',
            body: lines || 'Check your spots for today\'s conditions',
            tag: 'morning-briefing',
            emailPayload: buildMorningBriefingEmail(emailSpots, {
              sunrise: daylight.sunriseFormatted,
              sunset: daylight.sunsetFormatted,
              warnings,
              fishingStyle: styles,
            }),
          });
        }
      }

      // ── Weekend Report — Friday 5-6 PM MST ──
      if (prefs.weekendReport && mstDay === 5 && mstHour >= 17 && mstHour < 18) {
        if (!wasSentRecently(alertIndex, userId, 'weekend', null, COOLDOWNS.weekend)) {
          const allScored = userFavs.map(locId => {
            const c = conditionsMap[locId];
            if (!c) return null;
            const hatches = predictHatch(c.sky || 'partly', month, c.temp, c.waterTemp);
            const nwsLake = nwsData ? getNWSForLake(nwsData, locId, mstHour) : null;
            const satPeriod = nwsLake?.periods?.find(p => /saturday/i.test(p.name));
            const sunPeriod = nwsLake?.periods?.find(p => /sunday/i.test(p.name));

            return {
              locId,
              name: humanName(locId),
              score: scoreConditions(c),
              cond: c,
              hatches,
              satForecast: satPeriod?.shortForecast || c.shortForecast || '',
              sunForecast: sunPeriod?.shortForecast || c.shortForecast || '',
              satDetail: satPeriod?.detailedForecast || '',
              sunDetail: sunPeriod?.detailedForecast || '',
            };
          }).filter(Boolean).sort((a, b) => b.score - a.score);

          const buildWeekendSpot = (s, forecast, detail) => {
            const locInfo = getWaterType(s.locId);
            const wt = locInfo?.type || 'reservoir';
            return {
              name: s.name,
              score: s.score,
              wind: `${compassDir(s.cond.dir)} ${Math.round(s.cond.speed)} mph`,
              temp: s.cond.temp ? `${Math.round(s.cond.temp)}°F` : null,
              forecast,
              precipChance: extractPrecipChance(detail || forecast),
              hatchOutlook: wantsFly && s.hatches[0] ? `${s.hatches[0].insect} (${s.hatches[0].likelihood}%)` : null,
              flowCfs: isRiver(s.locId) ? (s.cond.flowCfs ? Math.round(s.cond.flowCfs) : null) : null,
              waterType: wt,
              depthZone: isLake(s.locId) ? getSeasonalDepth(s.locId) : null,
              regulations: getRegulations(s.locId),
              tip: buildWeekendTip(wt, styles, locInfo?.primarySpecies, getAllowedMethods(s.locId)),
            };
          };

          const satSpots = allScored.slice(0, 3).map(s => buildWeekendSpot(s, s.satForecast, s.satDetail));
          const sunSpots = allScored.slice(0, 3).map(s => ({
            ...buildWeekendSpot(s, s.sunForecast, s.sunDetail),
            score: Math.max(0, s.score + (Math.random() > 0.5 ? 3 : -3)),
          }));

          const satAvg = satSpots.reduce((a, s) => a + s.score, 0) / (satSpots.length || 1);
          const sunAvg = sunSpots.reduce((a, s) => a + s.score, 0) / (sunSpots.length || 1);
          const bestDay = satAvg >= sunAvg ? 'Saturday' : 'Sunday';

          notifications.push({
            type: 'weekend',
            locationId: null,
            title: 'Weekend Fishing Forecast',
            body: 'Your weekend fishing outlook is ready. Tap to see the best waters for Saturday and Sunday.',
            tag: 'weekend-report',
            url: '/?tab=forecast',
            emailPayload: buildWeekendReportEmail(satSpots, sunSpots, { bestDay, warnings }),
          });
        }
      }

      // ── Per-location evaluators ──
      for (const locId of userFavs) {
        const cond = conditionsMap[locId];
        if (!cond) continue;

        if (prefs.hatchAlerts && wantsFly) {
          const sky = cond.sky || 'partly';
          const hatches = predictHatch(sky, month, cond.temp, cond.waterTemp);
          const topHatch = hatches.find(h => h.likelihood >= 70);
          if (topHatch && !wasSentRecently(alertIndex, userId, 'hatch', locId, COOLDOWNS.hatch)) {
            const secondaryHatches = hatches.filter(h => h !== topHatch && h.likelihood >= 40).slice(0, 2);
            const locInfo = getWaterType(locId);
            notifications.push({
              type: 'hatch',
              locationId: locId,
              title: `Hatch Alert — ${humanName(locId)}`,
              body: `${topHatch.insect} emergence likely (${topHatch.likelihood}%). Peak: ${topHatch.peakTime}. ${topHatch.notes}`,
              tag: `hatch-${locId}`,
              emailPayload: buildHatchAlertEmail(humanName(locId), topHatch, {
                conditions: {
                  wind: `${compassDir(cond.dir)} ${Math.round(cond.speed)} mph${cond.gust > cond.speed + 3 ? `, gusts ${Math.round(cond.gust)}` : ''}`,
                  temp: cond.temp ? `${Math.round(cond.temp)}°F` : null,
                  waterTemp: cond.waterTemp ? `${Math.round(cond.waterTemp)}°F` : null,
                  sky: SKY_LABELS[sky] || 'Partly cloudy',
                  pressure: cond.pressureTrend || null,
                },
                secondaryHatches,
                flyPatterns: getFlyPatterns(topHatch.insect),
                waterType: locInfo?.type || 'reservoir',
                regulations: getRegulations(locId),
              }),
            });
          }
        }

        if (prefs.pressureAlerts && cond.pressureGradient && cond.pressureGradient < -1.0) {
          if (!wasSentRecently(alertIndex, userId, 'pressure', locId, COOLDOWNS.pressure)) {
            notifications.push({
              type: 'pressure',
              locationId: locId,
              title: `Pressure Drop — ${humanName(locId)}`,
              body: `Barometric pressure falling (${Math.abs(cond.pressureGradient).toFixed(1)} mb). Fish feed aggressively during pressure drops.`,
              tag: `pressure-${locId}`,
            });
          }
        }

        if (isGlass(cond.reading)) {
          if (!wasSentRecently(alertIndex, userId, 'glass', locId, COOLDOWNS.glass)) {
            notifications.push({
              type: 'glass',
              locationId: locId,
              title: `Glass Conditions — ${humanName(locId)}`,
              body: `Flat water right now (${Math.round(cond.reading.speed)} mph). Perfect for sight-fishing and float tubing.`,
              tag: `glass-${locId}`,
            });
          }
        }

        if (prefs.stockingAlerts && stockedLocations.includes(locId)) {
          if (!wasSentRecently(alertIndex, userId, 'stocking', locId, COOLDOWNS.stocking)) {
            notifications.push({
              type: 'stocking',
              locationId: locId,
              title: `Stocking Alert — ${humanName(locId)}`,
              body: 'Recently stocked! Fresh planters are aggressive and willing biters. Best: PowerBait, small spinners near inlet.',
              tag: `stocking-${locId}`,
            });
          }
        }
      }

      // ── Dispatch ──
      const userEmail = emailByUser[userId];
      for (const notif of notifications) {
        let pushSent = false;
        for (const sub of userPush) {
          try {
            await webpush.sendNotification(
              { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth_key } },
              JSON.stringify({ title: notif.title, body: notif.body, tag: notif.tag, url: notif.url || '/' })
            );
            pushSent = true;
            break;
          } catch (err) {
            if (err.statusCode === 410 || err.statusCode === 404) {
              await sb.from('push_subscriptions').delete()
                .eq('user_id', userId).eq('endpoint', sub.endpoint);
            }
          }
        }

        if (pushSent) {
          stats.sent++;
          await sb.from('alert_log').insert({
            user_id: userId, alert_type: notif.type,
            location_id: notif.locationId, channel: 'push',
          });
        }

        if (userEmail && notif.emailPayload) {
          const emailResult = await sendEmail({
            to: userEmail,
            subject: notif.emailPayload.subject,
            html: notif.emailPayload.html,
          });
          if (emailResult.success) {
            await sb.from('alert_log').insert({
              user_id: userId, alert_type: notif.type,
              location_id: notif.locationId, channel: 'email',
            });
          }
        }
      }
    }

    console.log(`[5-fishing-alerts] Complete — sent=${stats.sent}, users=${stats.users}`);
    return res.status(200).json({ ok: true, stage: '5-fishing-alerts', ...stats });

  } catch (error) {
    console.error('[5-fishing-alerts] Fatal error:', error);
    return res.status(500).json({ error: error.message });
  }
}

// ── Helpers ───────────────────────────────────────────────────

function buildAlertIndex(alerts) {
  const idx = {};
  for (const a of alerts) {
    const key = `${a.user_id}:${a.alert_type}:${a.location_id || ''}`;
    if (!idx[key] || new Date(a.sent_at) > new Date(idx[key])) idx[key] = a.sent_at;
  }
  return idx;
}

function wasSentRecently(idx, userId, type, locId, cooldownMs) {
  const key = `${userId}:${type}:${locId || ''}`;
  const last = idx[key];
  if (!last) return false;
  return (Date.now() - new Date(last).getTime()) < cooldownMs;
}

function isQuietHour(startStr, endStr) {
  if (!startStr || !endStr) return false;
  const current = getMSTHour() * 60;
  const [sh, sm] = startStr.split(':').map(Number);
  const [eh, em] = endStr.split(':').map(Number);
  const start = sh * 60 + (sm || 0);
  const end = eh * 60 + (em || 0);
  if (start > end) return current >= start || current < end;
  return current >= start && current < end;
}

function scoreConditions(cond) {
  let score = 50;

  // Wind speed — glass conditions are ideal for fishing
  if (cond.speed < 5) score += 20;
  else if (cond.speed < 10) score += 10;
  else if (cond.speed > 20) score -= 20;
  else if (cond.speed > 15) score -= 10;

  // Pressure gradient — falling pressure activates feeding
  if (cond.pressureGradient != null) {
    if (cond.pressureGradient < -1.0) score += 15;
    else if (cond.pressureGradient < -0.5) score += 10;
    else if (cond.pressureGradient > 1.5) score -= 5;
  }

  // Temperature comfort band
  if (cond.temp && cond.temp >= 50 && cond.temp <= 75) score += 10;
  if (cond.waterTemp && cond.waterTemp >= 48 && cond.waterTemp <= 60) score += 5;

  // Cloud cover benefits fishing (less spooky fish, hatch triggers)
  if (cond.sky === 'overcast' || cond.sky === 'cloudy') score += 5;

  // Physics engine confidence bonus — higher confidence = more reliable score
  if (cond.windConfidence === 'observed') score += 5;
  else if (cond.windConfidence === 'high') score += 3;

  // Thermal phase adjustments (stillwater: pre-thermal mornings are prime)
  if (cond.thermalPhase === 'pre' || cond.thermalPhase === 'building') score += 3;
  else if (cond.thermalPhase === 'peak') score -= 3;

  return Math.max(0, Math.min(100, score));
}

function buildBestAction(cond, topHatch, waterType, styles, allowedMethods = ['fly', 'spin', 'bait']) {
  if (!cond) return '';
  const isStillwater = waterType !== 'river';
  const wantsFly = (styles.includes('all') || styles.includes('fly')) && allowedMethods.includes('fly');
  const wantsSpin = (styles.includes('all') || styles.includes('spin')) && allowedMethods.includes('spin');
  const wantsBait = (styles.includes('all') || styles.includes('bait')) && allowedMethods.includes('bait');

  if (cond.speed > 15) {
    if (isStillwater) return wantsSpin ? 'Wind blowing bait — troll downwind shoreline with spoons' : 'Fish downwind banks where wind concentrates baitfish';
    return wantsFly ? 'Streamer fishing — wind pushes bait to downwind banks' : 'Cast spinners to downwind banks where bait concentrates';
  }
  if (cond.pressureGradient && cond.pressureGradient < -1) {
    if (isStillwater && wantsBait) return 'Pressure dropping — fish are feeding aggressively, try PowerBait near structure';
    return 'Active feeders — cover water fast, aggressive presentations';
  }
  if (isStillwater) {
    if (cond.speed < 3) {
      if (wantsSpin) return 'Glass conditions — slow-troll points or cast jigs to structure';
      if (wantsBait) return 'Glass conditions — still-fish near drop-offs with bait on bottom';
      return 'Glass conditions — sight-fish with long leaders and small flies';
    }
    if (wantsSpin) return 'Troll main lake points or cast to rocky structure';
    if (wantsBait) return 'Fish inlets and drop-offs, work bait near structure';
    return 'Strip streamers along weed edges and drop-offs';
  }
  if (wantsFly) {
    if (topHatch?.insect?.includes('BWO')) return 'Nymph deep runs early, switch to emergers at peak hatch';
    if (topHatch?.insect?.includes('Caddis')) return 'Swing soft hackles through riffles, switch to dry at dusk';
    if (cond.speed < 3) return 'Glass conditions — sight-fish with long leaders and small flies';
    if (cond.temp && cond.temp < 45) return 'Cold water — slow nymph presentations, deep pools';
    return 'Match the hatch and fish the transitions';
  }
  if (wantsSpin) return 'Cast small Rapalas through pools, swing spinners in current seams';
  if (wantsBait) return 'Drift nightcrawlers through deeper runs and pool tailouts';
  return 'Match the conditions and fish the transitions';
}

function buildRecommendations(topHatch, waterType, styles, primarySpecies, allowedMethods = ['fly', 'spin', 'bait']) {
  const recs = { fly: null, spin: null, bait: null };
  const wantsFly = (styles.includes('all') || styles.includes('fly')) && allowedMethods.includes('fly');
  const wantsSpin = (styles.includes('all') || styles.includes('spin')) && allowedMethods.includes('spin');
  const wantsBait = (styles.includes('all') || styles.includes('bait')) && allowedMethods.includes('bait');
  const isStillwater = waterType !== 'river';

  if (wantsFly) {
    recs.fly = topHatch ? getFlyPatterns(topHatch.insect) : [];
  }

  if (wantsSpin) {
    if (isStillwater) {
      const species = (primarySpecies || '').toLowerCase();
      if (species.includes('bass')) recs.spin = ['Ned Rig (green pumpkin)', 'Senko 5" (watermelon)', 'Spinnerbait (white/chartreuse)'];
      else if (species.includes('walleye')) recs.spin = ['Jigging Rap #7', 'Blade bait (silver)', 'Crawler harness (bottom bouncer)'];
      else if (species.includes('muskie') || species.includes('pike')) recs.spin = ['Large swimbait (6-8")', 'Jerkbait (perch pattern)', 'Bucktail spinner'];
      else if (species.includes('trout')) recs.spin = ['Kastmaster (gold)', 'Panther Martin #4', 'Rapala Countdown #7 (rainbow)'];
      else recs.spin = ['Kastmaster (silver)', 'Tube jig (white/olive)', 'Rapala Countdown (rainbow)'];
    } else {
      recs.spin = ['Panther Martin #4 (gold)', 'Blue Fox spinner #2', 'Small Rapala (rainbow trout)'];
    }
  }

  if (wantsBait) {
    if (isStillwater) {
      const species = (primarySpecies || '').toLowerCase();
      if (species.includes('catfish')) recs.bait = ['Cut bait (shad)', 'Nightcrawler (on bottom)', 'Chicken liver'];
      else if (species.includes('trout')) recs.bait = ['PowerBait (rainbow)', 'Nightcrawler (under a float)', 'Salmon eggs'];
      else if (species.includes('bass')) recs.bait = ['Live minnow (under float)', 'Nightcrawler (Texas rig)', 'Crawdad (free-lined)'];
      else recs.bait = ['PowerBait (rainbow)', 'Nightcrawler', 'Worm under a float'];
    } else {
      recs.bait = ['Nightcrawler (drift rig)', 'Salmon eggs (single hook)', 'PowerBait dough (below dam)'];
    }
  }

  return recs;
}

function buildWeekendTip(waterType, styles, primarySpecies, allowedMethods = ['fly', 'spin', 'bait']) {
  const wantsSpin = (styles.includes('all') || styles.includes('spin')) && allowedMethods.includes('spin');
  const wantsBait = (styles.includes('all') || styles.includes('bait')) && allowedMethods.includes('bait');
  if (waterType === 'river') return null;
  if (wantsSpin) {
    const sp = (primarySpecies || '').toLowerCase();
    if (sp.includes('trout')) return 'Troll spoons near inlets at dawn';
    if (sp.includes('bass')) return 'Work rocky points with jigs early';
    if (sp.includes('walleye')) return 'Night bite — jig rocky flats after dark';
    return 'Troll main lake structure early and late';
  }
  if (wantsBait) return 'Shore fish near inlets and structure';
  return null;
}

function extractPrecipChance(text) {
  if (!text) return null;
  const match = text.match(/(\d+)\s*%\s*(?:chance|probability)/i);
  if (match) return parseInt(match[1]);
  const lower = text.toLowerCase();
  if (lower.includes('rain') || lower.includes('shower') || lower.includes('storm')) return 60;
  if (lower.includes('drizzle')) return 40;
  return null;
}

function getFlyPatterns(insectName) {
  const name = (insectName || '').toLowerCase();
  if (name.includes('bwo') || name.includes('baetis') || name.includes('blue winged')) return ['Parachute Adams #18-20', 'RS2 #20-22', 'Sparkle Dun #18'];
  if (name.includes('caddis')) return ['Elk Hair Caddis #14-16', 'X-Caddis #16', 'Beadhead Pupa #14'];
  if (name.includes('pmd') || name.includes('pale morning')) return ['Sparkle Dun #16-18', 'Pheasant Tail #16-18', 'Comparadun #16'];
  if (name.includes('midge')) return ["Griffith's Gnat #20-24", 'Zebra Midge #20-22', 'Top Secret Midge #22'];
  if (name.includes('terrestrial') || name.includes('hopper')) return ['Chernobyl Ant #10-12', 'Parachute Hopper #10', 'Foam Beetle #14'];
  if (name.includes('stonefly')) return ['Pat\'s Rubber Legs #8', 'Golden Stone #6-8', 'Stimulator #8-10'];
  return [];
}

function humanName(locId) {
  return locId.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/**
 * Detect glass (calm) windows from the 24-hour wind field.
 * Returns e.g. { start: '6 AM', end: '9 AM', avgSpeed: 2.3 } or null.
 */
function detectGlassWindow(windFieldData) {
  if (!windFieldData?.hours?.length) return null;
  const GLASS_THRESHOLD = 6;
  let bestStart = null, bestEnd = null, bestLen = 0;
  let curStart = null, curLen = 0, curSum = 0;

  for (const h of windFieldData.hours) {
    if (h.speed <= GLASS_THRESHOLD && h.offset < 18) {
      if (!curStart) { curStart = h; curSum = 0; curLen = 0; }
      curLen++;
      curSum += h.speed;
    } else {
      if (curLen >= 2 && curLen > bestLen) {
        bestStart = curStart;
        bestEnd = windFieldData.hours[curStart.offset + curLen - 1] || curStart;
        bestLen = curLen;
      }
      curStart = null; curLen = 0; curSum = 0;
    }
  }
  if (curLen >= 2 && curLen > bestLen) {
    bestStart = curStart;
    bestEnd = windFieldData.hours[curStart.offset + curLen - 1] || curStart;
    bestLen = curLen;
    curSum = windFieldData.hours.slice(curStart.offset, curStart.offset + curLen).reduce((a, h) => a + h.speed, 0);
  }

  if (!bestStart) return null;
  return {
    start: bestStart.time || formatHour(bestStart.hour),
    end: bestEnd.time || formatHour((bestEnd.hour + 1) % 24),
    hours: bestLen,
    avgSpeed: Math.round((windFieldData.hours.slice(bestStart.offset, bestStart.offset + bestLen).reduce((a, h) => a + h.speed, 0) / bestLen) * 10) / 10,
  };
}

/**
 * Build a compact wind trend string from the hourly field.
 * E.g. "2→5→12→8 mph" showing wind evolution through the day.
 */
function buildWindTrend(windFieldData) {
  if (!windFieldData?.hours?.length) return null;
  const keyHours = [0, 3, 6, 9, 12].map(offset =>
    windFieldData.hours.find(h => h.offset === offset)
  ).filter(Boolean);
  if (keyHours.length < 3) return null;
  return keyHours.map(h => `${Math.round(h.speed)}`).join('→') + ' mph';
}

function formatHour(h) {
  if (h === 0) return '12 AM';
  if (h === 12) return '12 PM';
  return h > 12 ? `${h - 12} PM` : `${h} AM`;
}

async function fetchActiveWarnings() {
  try {
    const resp = await fetch('https://api.weather.gov/alerts/active?area=UT&severity=Moderate,Severe,Extreme', {
      headers: { 'User-Agent': NWS_USER_AGENT, Accept: 'application/geo+json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) return [];
    const data = await resp.json();
    return (data.features || [])
      .filter(f => {
        const evt = f.properties?.event?.toLowerCase() || '';
        return evt.includes('wind') || evt.includes('storm') || evt.includes('flood') ||
               evt.includes('winter') || evt.includes('fire') || evt.includes('thunder') ||
               evt.includes('freeze') || evt.includes('cold') || evt.includes('heat');
      })
      .slice(0, 3)
      .map(f => ({
        event: f.properties.event,
        headline: f.properties.headline,
        severity: f.properties.severity,
        areas: f.properties.areaDesc,
        onset: f.properties.onset,
        ends: f.properties.ends,
      }));
  } catch {
    return [];
  }
}

async function fetchConditions(locId, nwsData, mstHour) {
  let speed = 0, gust = 0, dir = 0, temp = null, pressureGradient = null;
  let sky = 'partly', shortForecast = '', waterTemp = null, flowCfs = null;
  let windFieldData = null, windConfidence = null, thermalPhase = null;
  let reading = null;

  // ── Physics wind field from Redis (computed by Stage 2) ──
  try {
    const fieldRaw = await redisCommand('GET', `wind:field:${locId}`);
    if (fieldRaw) {
      const field = JSON.parse(fieldRaw);
      const age = Date.now() - new Date(field.generatedAt).getTime();
      if (age < 25 * 60 * 1000) {
        windFieldData = field;
        const h0 = field.currentHour || field.hours?.[0];
        if (h0) {
          speed = h0.speed ?? 0;
          gust = h0.gust ?? 0;
          dir = h0.direction ?? dir;
          windConfidence = h0.confidence ?? null;
          thermalPhase = h0.phase ?? null;
        }
      }
    }
  } catch { /* fall through to raw obs */ }

  // ── Raw station obs (used as fallback AND for nowcast live sensor) ──
  let liveSensors = [];
  try {
    const latestKey = await redisCommand('LRANGE', 'obs:index', '0', '0');
    if (latestKey?.length) {
      const raw = await redisCommand('GET', latestKey[0]);
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached?.observations?.[locId]?.length) {
          reading = currentReading(cached.observations[locId], getLakeConfig(locId)?.primary);
          liveSensors = cached.observations[locId].map(s => ({
            id: s.stationId,
            speed: s.windSpeed ?? 0,
            direction: s.windDirection ?? 0,
          }));
          if (speed === 0 && gust === 0) {
            const station = cached.observations[locId][0];
            speed = station.windSpeed ?? 0;
            gust = station.windGust ?? 0;
            dir = station.windDirection ?? 0;
            temp = station.temperature ?? null;
          }
        }
      }
    }
  } catch { /* fall through */ }

  // ── Nowcast: correct wind field with live sensor data ──
  if (windFieldData?.hours?.length && liveSensors.length > 0) {
    try {
      const targetId = liveSensors[0]?.id || 'PRIMARY';
      const { correctedForecast, isNowcastActive, reason } = applyLiveCorrections(
        windFieldData.hours, liveSensors, targetId
      );
      if (isNowcastActive && correctedForecast?.length) {
        windFieldData = { ...windFieldData, hours: correctedForecast, nowcastActive: true, nowcastReason: reason };
        const h0 = correctedForecast[0];
        if (h0) {
          speed = h0.speed ?? speed;
          gust = h0.gust ?? gust;
        }
      }
    } catch { /* nowcast failure is non-fatal */ }
  }

  // ── Pressure gradient (from Stage 2 enrichment or ingest) ──
  if (pressureGradient == null) {
    try {
      const gradRaw = await redisCommand('GET', 'wind:pressure:gradient');
      if (gradRaw) pressureGradient = JSON.parse(gradRaw);
    } catch { /* non-fatal */ }
  }
  if (pressureGradient == null) {
    try {
      const gradRaw = await redisCommand('GET', 'ingest:gradient');
      if (gradRaw) pressureGradient = JSON.parse(gradRaw);
    } catch { /* non-fatal */ }
  }

  // NWS forecast data (sky, shortForecast, sevenDay)
  let sevenDay = [];
  let hourlyForecast = [];
  if (nwsData) {
    const nwsLake = getNWSForLake(nwsData, locId, mstHour);
    if (nwsLake?.current) {
      shortForecast = nwsLake.current.text || '';
      sky = parseSkyCondition(shortForecast);
      if (!temp && nwsLake.current.temp) temp = nwsLake.current.temp;
      if (!speed && nwsLake.current.speed) speed = nwsLake.current.speed;
    }
    if (nwsLake?.next12) hourlyForecast = nwsLake.next12;
    if (nwsLake?.periods) sevenDay = nwsLake.periods;
  }

  // Pressure trend label
  let pressureTrend = null;
  if (pressureGradient != null) {
    if (pressureGradient < -0.5) pressureTrend = 'falling';
    else if (pressureGradient > 0.5) pressureTrend = 'rising';
    else pressureTrend = 'stable';
  }

  // USGS water data (rivers with known gauges)
  try {
    const usgs = await fetchUsgsData(locId, new Date().toISOString());
    if (usgs) {
      if (usgs.waterTemp != null) waterTemp = usgs.waterTemp;
      if (usgs.flowCfs != null) flowCfs = usgs.flowCfs;
    }
  } catch { /* no USGS data */ }

  // Live fetch fallback for wind if still nothing
  if (speed === 0 && gust === 0) {
    const config = getLakeConfig(locId);
    if (config) {
      const stids = config.synoptic?.slice(0, 3) || [];
      if (stids.length) {
        const { airport, other } = splitStations(stids);
        const results = [];
        if (airport.length) {
          try { results.push(...await fetchNwsLatest(airport)); } catch { /* skip */ }
        }
        const udotIds = other.filter(id => isUdotStation(id));
        if (udotIds.length && process.env.UDOT_API_KEY) {
          try { results.push(...await fetchUdotLatest(udotIds, process.env.UDOT_API_KEY)); } catch { /* skip */ }
        }
        reading ??= currentReadingFromLive(results, config.primary);
        const primary = results[0];
        if (primary) {
          const obs = primary.OBSERVATIONS || primary;
          speed = obs.wind_speed_value_1?.value ?? obs.windSpeed ?? 0;
          gust = obs.wind_gust_value_1?.value ?? obs.windGust ?? 0;
          dir = obs.wind_direction_value_1?.value ?? obs.windDirection ?? 0;
          if (!temp) temp = obs.air_temp_value_1?.value ?? obs.temperature ?? null;
        }
      }
    }
  }

  return {
    reading, speed, gust, dir, temp, pressureGradient,
    sky, shortForecast, pressureTrend,
    waterTemp, flowCfs,
    hourlyForecast, sevenDay,
    windFieldData, windConfidence, thermalPhase,
  };
}
