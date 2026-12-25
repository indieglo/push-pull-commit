import type { FitnessDailyLog } from '../types';

// When two wearables report the same day (e.g. the week you switch from Fitbit
// to Oura), earlier entries win field by field. Sources not listed rank last.
const SOURCE_PRIORITY = ['oura', 'fitbit'];

function rank(source: string): number {
  const i = SOURCE_PRIORITY.indexOf(source);
  return i === -1 ? SOURCE_PRIORITY.length : i;
}

// Collapses per-source rows into one row per date, newest date first. Each
// metric comes from the highest-priority source that has a value for it, so a
// day with Fitbit sleep and Oura steps shows both instead of two partial rows.
export function mergeFitnessLogsByDate(logs: FitnessDailyLog[]): FitnessDailyLog[] {
  const byDate = new Map<string, FitnessDailyLog[]>();
  for (const log of logs) {
    const group = byDate.get(log.date);
    if (group) group.push(log);
    else byDate.set(log.date, [log]);
  }

  const merged: FitnessDailyLog[] = [];
  for (const group of byDate.values()) {
    const ordered = [...group].sort((a, b) => rank(a.source) - rank(b.source));
    const pick = <K extends 'steps' | 'restingHeartRate' | 'heartRateVariability' | 'sleepMinutes'>(key: K) =>
      ordered.find(r => r[key] != null)?.[key] ?? null;
    merged.push({
      ...ordered[0],
      steps: pick('steps'),
      restingHeartRate: pick('restingHeartRate'),
      heartRateVariability: pick('heartRateVariability'),
      sleepMinutes: pick('sleepMinutes'),
    });
  }

  return merged.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}
