import { planPreview, routeExplanation } from '../gate/inspection.js';
import { contrast } from '../gate/compare.js';
import { routineBrief } from '../gate/roles.js';
import { check, hex, parse } from '../lib/format.js';
import { registry } from '../lib/register.js';
import { approve, dashboard, historical, listCandidates, loadPolicy, review, seed, stage } from '../ledger/control.js';
import { admit, admitBasis, loadBatch } from '../ledger/records.js';
import { newStore, openStore, state } from '../ledger/store.js';
import { timeline } from '../ledger/timeline.js';
import { inspectIntegrity } from '../ledger/integrity.js';
import { traceScope } from '../evidence/trace.js';

export function initialize(file, rawAuthority, baseline, clock = Date.now) {
  const auth = registry(rawAuthority);
  let outcome;
  newStore(file, q => { outcome = seed(q, auth, baseline, clock()); });
  return outcome;
}

export function workspace(file, clock = Date.now) {
  const db = openStore(file);
  let authority;
  try {
    authority = db.read(q => {
      const context = state(q);
      const auth = registry(parse(context.registry, 'stored registry'));
      check(auth.digest === context.matter, 'registry-integrity', 'Trusted registry differs from the initialized digest');
      return auth;
    });
  } catch (error) {
    db.close();
    throw error;
  }
  function old(q, reference) {
    return historical(q, authority, reference);
  }
  return Object.freeze({
    status: () => db.read(dashboard),
    preview() {
      return db.read(q => {
        const current = state(q);
        check(current.staged, 'no-candidate', 'Stage a policy before previewing');
        const baseline = loadPolicy(q, authority, current.active);
        const candidate = loadPolicy(q, authority, current.staged);
        return planPreview(authority, baseline, candidate);
      });
    },
    explain: (reference, route, scenario = null, after = 0, limit = 32) =>
      db.read(q => routeExplanation(old(q, reference), route, scenario, after, limit)),
    stage(raw) {
      const now = clock();
      return db.write(now, (q, context) => stage(q, authority, context, raw, now));
    },
    import(raw) {
      const now = clock();
      return db.write(now, q => admit(q, authority, raw, now));
    },
    importBasis(raw) {
      const now = clock();
      return db.write(now, q => admitBasis(q, authority, raw, now));
    },
    review(raw) {
      const now = clock();
      return db.write(now, (q, context) => review(q, authority, context, raw, now));
    },
    approve(raw) {
      const now = clock();
      return db.write(now, (q, context) => approve(q, authority, context, raw, now));
    },
    report: reference => db.read(q => {
      const { digest, report, approval, reviewAt } = old(q, reference);
      return { digest, report, approval, reviewAt };
    }),
    purposes: (reference, route = null) => db.read(q => {
      const entry = old(q, reference);
      const report = entry.report;
      const routes = report.routes
        .filter(item => !route || item.route === route)
        .map(item => ({
          route: item.route, recipient: item.recipient, eligible: item.eligible,
          blocked: report.blockers.includes(item.route),
          staticFindings: item.findings, missingScenarios: item.missing,
          violations: item.violations, purposeMissing: item.purposeMissing,
          purposes: item.purposes,
        }));
      return {
        review: entry.digest, reviewAt: entry.reviewAt, window: report.window,
        active: report.active, candidate: report.candidate, blockers: report.blockers,
        basis: entry.basisRecords ?? report.purposeBases, checks: report.purposeChecks, routes,
      };
    }),
    routine: (reference, route = null) => db.read(q => {
      const entry = old(q, reference);
      return { review: entry.digest, reviewAt: entry.reviewAt, ...routineBrief(entry.report, route) };
    }),
    candidates: () => db.read(q => listCandidates(q, authority)),
    compare: (before, after, route) => db.read(q => contrast(old(q, before), old(q, after), route)),
    export(reference) {
      return db.read(q => {
        const entry = old(q, reference);
        const { report } = entry;
        return {
          version: 1, registry: authority.document,
          active: loadPolicy(q, authority, report.active).document,
          candidate: loadPolicy(q, authority, report.candidate).document,
          review: entry.digest, reviewedAt: entry.reviewAt, stagedAt: entry.stagedAt,
          window: report.window, packets: entry.packets, bindings: entry.bindings,
          basisBindings: entry.bindings.basis ?? [], basisPackets: entry.basisPackets ?? [],
        };
      });
    },
    observations: reference => db.read(q => {
      const batch = loadBatch(q, authority, hex(reference, 'signed observation digest'));
      return {
        digest: batch.digest, source: batch.body.collector, issuedAt: batch.body.issuedAt, arrived: batch.arrived,
        policy: batch.body.policy, exchanges: batch.body.exchanges.map(item => ({ id: item.id, ...traceScope(item) })),
      };
    }),
    timeline: (after = 0, limit = 32) => db.read(q => timeline(q, after, limit)),
    verifyJournal: (anchor = null) => db.read(q => inspectIntegrity(q, authority, anchor)),
    close: () => db.close(),
  });
}
