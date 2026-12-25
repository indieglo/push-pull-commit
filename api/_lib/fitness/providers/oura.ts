import type { FitnessProvider, TokenSet, DailyFitnessRow } from '../types.js';

const AUTHORIZE_URL = 'https://cloud.ouraring.com/oauth/authorize';
const TOKEN_URL = 'https://api.ouraring.com/oauth/token';
const API_BASE = 'https://api.ouraring.com';

// `daily` covers the daily activity summary (steps) and the sleep periods
// (sleep duration, overnight HRV, lowest heart rate). Nothing else is requested.
const SCOPES = 'daily';

function getEnv() {
  const clientId = process.env.OURA_CLIENT_ID;
  const clientSecret = process.env.OURA_CLIENT_SECRET;
  const redirectUri = process.env.OURA_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error('Oura credentials not configured');
  }
  return { clientId, clientSecret, redirectUri };
}

async function ouraTokenRequest(body: URLSearchParams): Promise<TokenSet> {
  const { clientId, clientSecret } = getEnv();
  body.set('client_id', clientId);
  body.set('client_secret', clientSecret);
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  });
  const text = await res.text();
  let json: Partial<TokenSet> & { error?: string; error_description?: string } = {};
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON error page; fall through to the status-based message below.
  }
  if (!res.ok || !json.access_token || json.expires_in == null) {
    const detail = json.error_description ?? json.error ?? `status ${res.status}`;
    throw new Error(`Oura token error: ${detail}`);
  }
  return {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    expires_in: json.expires_in,
    scope: json.scope ?? null,
  };
}

function isoDaysFromNow(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

interface OuraList<T> {
  data?: T[];
  next_token?: string | null;
}

// Fetches every page of a /v2/usercollection list route.
async function ouraGetAll<T>(accessToken: string, route: string, startDate: string, endDate: string): Promise<T[]> {
  const out: T[] = [];
  let nextToken: string | null = null;
  // 30 days of daily documents fits in one page; the cap only guards against a runaway loop.
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({ start_date: startDate, end_date: endDate });
    if (nextToken) params.set('next_token', nextToken);
    const res = await fetch(`${API_BASE}/v2/usercollection/${route}?${params.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    });
    if (res.status === 401) {
      throw new Error('Oura rejected the access token. Disconnect and reconnect Oura in Settings.');
    }
    if (res.status === 403) {
      throw new Error('Oura refused access (403). Check that your Oura Membership is active and the app still has the "daily" permission.');
    }
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Oura ${route} error: ${res.status} ${text.slice(0, 200)}`);
    }
    const json = await res.json() as OuraList<T>;
    out.push(...(json.data ?? []));
    nextToken = json.next_token ?? null;
    if (!nextToken) break;
  }
  return out;
}

export interface OuraDailyActivity {
  day: string; // yyyy-mm-dd; Oura's activity day runs 4am to 4am local time
  steps?: number | null;
}

export interface OuraSleepPeriod {
  day: string; // yyyy-mm-dd the sleep belongs to (the morning you woke up)
  type?: string | null; // long_sleep | sleep | late_nap | rest | deleted
  total_sleep_duration?: number | null; // seconds asleep
  average_hrv?: number | null; // rmssd ms, averaged over the period
  lowest_heart_rate?: number | null; // bpm
}

// Periods Oura itself discards: `rest` is a falsely detected sleep, `deleted` was removed by the user.
const IGNORED_SLEEP_TYPES = new Set(['rest', 'deleted']);

// Pure mapping from Oura documents to our per-day rows, kept separate from the
// network code so it can be checked against sample payloads.
//
//   steps            <- daily_activity.steps
//   sleepMinutes     <- total_sleep_duration summed over the day's sleep periods (main sleep + naps),
//                       matching how the Fitbit provider sums minutesAsleep
//   HRV / resting HR <- average_hrv and lowest_heart_rate of the day's main (long_sleep) period,
//                       which is what the Oura app shows as overnight HRV and resting heart rate
export function buildDailyRows(
  activity: OuraDailyActivity[],
  sleep: OuraSleepPeriod[],
): Map<string, DailyFitnessRow> {
  const rows = new Map<string, DailyFitnessRow>();
  const get = (date: string): DailyFitnessRow => {
    let r = rows.get(date);
    if (!r) { r = { date }; rows.set(date, r); }
    return r;
  };

  for (const doc of activity) {
    const steps = doc.steps;
    if (!doc.day || steps == null || !Number.isFinite(steps) || steps <= 0) continue;
    get(doc.day).steps = Math.round(steps);
  }

  const sleepSeconds = new Map<string, number>();
  const mainSleep = new Map<string, OuraSleepPeriod>();
  for (const period of sleep) {
    if (!period.day) continue;
    if (period.type && IGNORED_SLEEP_TYPES.has(period.type)) continue;
    const secs = period.total_sleep_duration;
    if (secs != null && secs > 0) {
      sleepSeconds.set(period.day, (sleepSeconds.get(period.day) ?? 0) + secs);
    }
    if (period.type === 'long_sleep') {
      const current = mainSleep.get(period.day);
      if (!current || (secs ?? 0) > (current.total_sleep_duration ?? 0)) {
        mainSleep.set(period.day, period);
      }
    }
  }

  for (const [day, secs] of sleepSeconds) {
    get(day).sleepMinutes = Math.round(secs / 60);
  }
  for (const [day, period] of mainSleep) {
    if (period.average_hrv != null) get(day).heartRateVariability = Math.round(period.average_hrv);
    if (period.lowest_heart_rate != null) get(day).restingHeartRate = Math.round(period.lowest_heart_rate);
  }

  return rows;
}

async function fetchDailyFitness(accessToken: string, sinceDate: string): Promise<Map<string, DailyFitnessRow>> {
  // Ask through tomorrow: last night's sleep is filed under today's date, and
  // the list routes can leave out the end date itself.
  const end = isoDaysFromNow(1);

  const [activity, sleep] = await Promise.allSettled([
    ouraGetAll<OuraDailyActivity>(accessToken, 'daily_activity', sinceDate, end),
    ouraGetAll<OuraSleepPeriod>(accessToken, 'sleep', sinceDate, end),
  ]);

  // One route failing still lets the other through, but if both fail the caller
  // should see the error instead of a silent "0 new, 0 updated".
  if (activity.status === 'rejected' && sleep.status === 'rejected') {
    throw activity.reason as Error;
  }
  if (activity.status === 'rejected') console.warn('[oura] daily_activity:', (activity.reason as Error).message);
  if (sleep.status === 'rejected') console.warn('[oura] sleep:', (sleep.reason as Error).message);

  return buildDailyRows(
    activity.status === 'fulfilled' ? activity.value : [],
    sleep.status === 'fulfilled' ? sleep.value : [],
  );
}

export const ouraProvider: FitnessProvider = {
  name: 'oura',
  displayName: 'Oura',
  description: 'Pull steps, sleep, resting HR, and HRV from your Oura Ring',
  getEnv,
  buildAuthorizeUrl(state) {
    const { clientId, redirectUri } = getEnv();
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: SCOPES,
      state,
    });
    return `${AUTHORIZE_URL}?${params.toString()}`;
  },
  exchangeCodeForTokens(code) {
    const { redirectUri } = getEnv();
    return ouraTokenRequest(new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    }));
  },
  // Oura refresh tokens are single-use: each refresh returns a new one, which
  // getValidAccessToken() in oauth.ts stores in place of the old.
  refreshTokens(refreshToken) {
    return ouraTokenRequest(new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }));
  },
  fetchDailyFitness,
};
