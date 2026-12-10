// Admin → Analytics: what visitors see. Admins only, never API keys.
import { Router } from 'express';
import { audit, httpError } from '../db.js';
import { noApiKeys, requireAdmin } from '../auth.js';
import { analyticsReport, analyticsSettings, setAnalyticsSettings, clearAnalytics, rollupAnalytics, dayOf, addDays } from '../analytics.js';

const r = Router();
r.use(noApiKeys, requireAdmin);

const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(s).getTime());

r.get('/', (req, res) => {
  const today = dayOf(Date.now());
  const to = isDay(req.query.to) ? req.query.to : today;
  const from = isDay(req.query.from) ? req.query.from : addDays(to, -29);
  if (from > to) throw httpError(400, 'The start date is after the end date');
  if ((new Date(to) - new Date(from)) / 86400000 > 3660) throw httpError(400, 'Choose at most ten years');
  res.json(analyticsReport({ from, to }));
});

r.get('/settings', (_req, res) => res.json(analyticsSettings()));

r.put('/settings', (req, res) => {
  const before = analyticsSettings();
  const s = setAnalyticsSettings({ enabled: req.body?.enabled, retentionDays: req.body?.retentionDays });
  if (s.enabled !== before.enabled) audit(req, s.enabled ? 'analytics_on' : 'analytics_off');
  if (s.retentionDays !== before.retentionDays) { audit(req, 'analytics_retention', `${s.retentionDays} days`); rollupAnalytics(); }
  res.json(s);
});

r.delete('/', (req, res) => {
  clearAnalytics();
  audit(req, 'analytics_cleared');
  res.json({ ok: true });
});

export default r;
