import { compare } from '../lib/format.js';

// Role-scoped projection for the ordinary routine verifier. Their job is the
// recurring routine check: did the observed routine transmission reach the
// registered endpoint in a safe terminal state. They must not learn the
// details of materials participating under other handling purposes through
// those purposes' internal basis notes, field sets or finding details.
// The duty officer uses the full `purposes`/`explain` views instead.
export function routineBrief(report, routeFilter = null) {
  const routes = report.routes
    .filter(route => !routeFilter || route.route === routeFilter)
    .map(route => {
      const series = route.scenarios.find(item => item.name === 'routine') ?? null;
      const tally = series ? { confirmed: 0, unconfirmed: 0, violation: 0 } : null;
      if (series) {
        for (const entry of series.observed) {
          if (entry.outcome === 'confirmed') tally.confirmed += 1;
          else if (entry.outcome === 'violation') tally.violation += 1;
          else tally.unconfirmed += 1;
        }
      }
      return {
        route: route.route,
        recipient: route.recipient,
        blocked: report.blockers.includes(route.route),
        routine: series ? {
          required: series.required,
          status: series.status,
          sample: series.sample,
          tally,
          entries: series.observed.map(entry => ({
            batch: entry.batch,
            collector: entry.collector,
            exchange: entry.exchange,
            at: entry.at,
            outcome: entry.outcome,
            terminal: entry.terminal,
            // Codes remain actionable; details (field names, purpose notes) do not.
            codes: [...new Set(entry.findings.map(finding => finding.code))].sort(compare),
          })),
        } : null,
      };
    });
  return {
    role: 'routine-verifier',
    projection: 'routine-scenario facts only; purpose basis notes, field allowlists and finding details are withheld',
    window: report.window,
    blockers: report.blockers,
    routes,
  };
}
