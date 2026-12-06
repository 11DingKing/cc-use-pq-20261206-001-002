import { evaluate, windowBounds } from '../gate/review.js';
import { staticFindings } from '../gate/authorize.js';
import { basisRecord } from '../gate/purpose.js';
import { check, digest, hex, id, parse, shape, shapeWith, stable, time } from '../lib/format.js';
import { policy } from '../lib/policy.js';
import { freezeInputs, loadBases, retake, select, selectBases } from './records.js';
import { state } from './store.js';
import { event } from './timeline.js';

export function seed(q, authority, raw, at) {
  time(at, 'initialization time');
  const active = policy(raw, authority);
  for (const rule of active.rules.values()) {
    if (!rule.enabled) continue;
    check(!staticFindings(authority, authority.routes.get(rule.route), rule).length,
      'baseline', 'Initial enabled route is inconsistent with its authorization');
  }
  putPolicy(q, active);
  q.run('INSERT INTO workspace VALUES (1,?,?,?,?,?,?)', stable(authority.document), authority.digest,
    active.digest, null, null, at);
  event(q, at, 'initialized', active.digest, { registry: authority.digest });
  return { registry: authority.digest, active: active.digest };
}

function putPolicy(q, compiled) {
  q.run('INSERT INTO policies VALUES (?,?,?)', compiled.document.id, compiled.digest, stable(compiled.document));
}

export function loadPolicy(q, authority, hash) {
  const row = q.get('SELECT * FROM policies WHERE digest=?', hex(hash, 'policy digest'));
  check(row, 'policy-missing', 'Policy is missing');
  const content = policy(parse(row.document, 'stored policy'), authority);
  check(content.digest === row.digest && content.document.id === row.id, 'policy-integrity', 'Stored policy is inconsistent');
  return content;
}

export function stage(q, authority, context, raw, at) {
  const planned = policy(raw, authority);
  const prior = q.get('SELECT digest FROM policies WHERE id=?', planned.document.id);
  if (prior) {
    check(prior.digest === planned.digest, 'policy-conflict', 'Policy ID is already in use');
    check(context.staged === planned.digest, 'policy-frozen', 'An earlier policy cannot be restaged');
    return { digest: planned.digest, duplicate: true, stagedAt: context.stage_at };
  }
  putPolicy(q, planned);
  q.run('UPDATE workspace SET staged=?, stage_at=? WHERE id=1', planned.digest, at);
  event(q, at, 'staged', planned.digest, { active: context.active, previousCandidate: context.staged });
  return { digest: planned.digest, duplicate: false, stagedAt: at };
}

function currentResult(q, authority, context, window, at) {
  check(context.staged, 'no-candidate', 'Stage a policy before reviewing');
  const active = loadPolicy(q, authority, context.active);
  const candidate = loadPolicy(q, authority, context.staged);
  const observations = {
    active: select(q, authority, active.digest, window),
    candidate: select(q, authority, candidate.digest, window, context.stage_at),
  };
  const bases = selectBases(q, authority, at);
  const summary = evaluate(authority, active, candidate, window, observations, context.stage_at, bases);
  return {
    ...summary,
    bindings: { ...freezeInputs(observations), basis: bases.map(basis => basis.digest) },
  };
}

export function review(q, authority, context, raw, at) {
  shape(raw, ['from', 'through'], 'review period');
  const window = windowBounds(raw.from, raw.through, at);
  const entry = currentResult(q, authority, context, window, at);
  const change = q.run('INSERT OR IGNORE INTO reviews VALUES (?,?,?,?,?,?,?,?,?)', entry.digest,
    context.active, context.staged, window.from, window.through, context.stage_at, at,
  stable(entry.report), stable(entry.bindings));
  if (change.changes) event(q, at, 'reviewed', entry.digest, { candidate: context.staged, blockers: entry.report.blockers });
  return { digest: entry.digest, report: entry.report, duplicate: !change.changes };
}

function frozen(q, reference) {
  const row = q.get('SELECT * FROM reviews WHERE digest=?', hex(reference, 'review digest'));
  check(row, 'review-missing', 'Review is missing');
  const report = parse(row.report, 'stored review', 12_000_000);
  check(digest(report) === row.digest && report.active === row.active && report.candidate === row.candidate &&
    report.window.from === row.captured_from && report.window.through === row.captured_until && report.stagedAt === row.stage_at,
    'review-integrity', 'Stored review differs from its original summary');
  const bindings = parse(row.references_json, 'stored input references');
  shapeWith(bindings, ['active', 'candidate'], ['basis'], 'stored inputs');
  if (!Array.isArray(bindings.basis)) bindings.basis = [];
  return { row, report, bindings };
}

export function historical(q, authority, reference) {
  const recorded = frozen(q, reference);
  const { row, bindings } = recorded;
  const window = windowBounds(row.captured_from, row.captured_until, row.reviewed_at, false);
  const active = loadPolicy(q, authority, row.active);
  const candidate = loadPolicy(q, authority, row.candidate);
  const seen = new Map();
  const basisSeen = loadBases(q, authority, bindings.basis);
  check(basisSeen.every(item => item.arrived <= row.reviewed_at), 'review-integrity',
    'A purpose basis used by the review arrived after it');
  const rebuilt = evaluate(authority, active, candidate, window, {
    active: retake(q, authority, bindings.active, active.digest, window, null, seen),
    candidate: retake(q, authority, bindings.candidate, candidate.digest, window, row.stage_at, seen),
  }, row.stage_at, basisSeen);
  check(rebuilt.digest === reference && [...seen.values()].every(item => item.arrived <= row.reviewed_at),
    'review-integrity', 'Reconstructed evidence differs from the frozen review');
  const approval = q.get('SELECT * FROM releases WHERE review=?', reference) ?? null;
  if (approval) {
    check(approval.before === row.active && approval.after === row.candidate && approval.approved >= row.reviewed_at,
      'release-integrity', 'Release points to an unexpected review');
    check(!rebuilt.report.blockers.length, 'release-integrity', 'Release depends on a blocked review');
    windowBounds(window.from, window.through, approval.approved);
  }
  return { digest: reference, report: rebuilt.report, reviewAt: row.reviewed_at, stagedAt: row.stage_at,
    bindings, approval, packets: [...seen.values()].map(item => item.packet),
    basisPackets: basisSeen.map(item => item.packet),
    basisRecords: basisSeen.map(basisRecord) };
}

export function approve(q, authority, context, raw, at) {
  shape(raw, ['review', 'expectedActive', 'operator'], 'approval');
  const operator = id(raw.operator, 'operator');
  const expected = hex(raw.expectedActive, 'expected active policy');
  const proof = historical(q, authority, raw.review);
  check(proof.report.active === expected, 'active-mismatch', 'Approval names a different baseline');
  if (proof.approval) {
    check(context.active === proof.approval.after && proof.approval.operator === operator,
      'approval-conflict', 'This approval was already recorded with other facts');
    return { review: raw.review, active: context.active, duplicate: true };
  }
  check(context.active === expected && context.staged === proof.report.candidate && context.stage_at === proof.stagedAt,
    'changed-candidate', 'Active or staged policy changed after review');
  const latest = currentResult(q, authority, context,
    windowBounds(proof.report.window.from, proof.report.window.through, at), at);
  check(latest.digest === raw.review, 'stale-review', 'Evidence changed after review');
  check(!latest.report.blockers.length, 'review-blocked', 'Review has unresolved issues');
  q.run('INSERT INTO releases(review,before,after,operator,approved) VALUES (?,?,?,?,?)',
    raw.review, expected, context.staged, operator, at);
  q.run('UPDATE workspace SET active=staged, staged=NULL, stage_at=NULL WHERE id=1');
  event(q, at, 'approved', raw.review, { before: expected, after: context.staged, operator });
  return { review: raw.review, active: context.staged, duplicate: false };
}

export function dashboard(q) {
  const context = state(q);
  return {
    registry: context.matter, active: context.active, candidate: context.staged,
    stageAt: context.stage_at, lastOperation: context.clock,
    batches: q.get('SELECT count(*) AS count FROM batches').count,
    bases: q.get('SELECT count(*) AS count FROM purpose_bases').count,
    reviews: q.get('SELECT count(*) AS count FROM reviews').count,
    releases: q.get('SELECT count(*) AS count FROM releases').count,
  };
}

// Every candidate policy version ever staged, joined to the reviews that judged
// it and the release that advanced it. This is the duty officer's answer to
// which candidate versions can be submitted for approval and why.
export function listCandidates(q, authority) {
  const rows = q.all('SELECT id, digest, document FROM policies ORDER BY rowid');
  const stagedAt = new Map(q.all("SELECT reference AS digest, happened FROM journal WHERE event='staged'")
    .map(row => [row.digest, row.happened]));
  const reviews = q.all('SELECT digest, candidate, reviewed_at, report FROM reviews ORDER BY reviewed_at, rowid');
  const releases = q.all('SELECT review, before, after, operator, approved FROM releases');
  const context = state(q);
  return rows.map(row => {
    const compiled = policy(parse(row.document, 'stored policy'), authority);
    const ownReviews = reviews
      .filter(item => item.candidate === row.digest)
      .map(item => {
        const report = parse(item.report, 'stored review', 12_000_000);
        return { digest: item.digest, reviewedAt: item.reviewed_at, blockers: report.blockers,
          window: report.window, purposeChecks: report.purposeChecks ?? [] };
      });
    const release = releases.find(item => item.after === row.digest) ?? null;
    const cleanReview = ownReviews.find(item => item.blockers.length === 0) ?? null;
    return {
      id: row.id, digest: row.digest, stagedAt: stagedAt.get(row.digest) ?? null,
      fieldsByRoute: Object.fromEntries(compiled.rules.values().map(rule => [rule.route, {
        enabled: rule.enabled, fields: rule.fields, ruleIdentity: digest(['dispatch-rule-v1', rule]),
      }])),
      reviews: ownReviews,
      release: release ? { review: release.review, operator: release.operator, approved: release.approved } : null,
      currentStaged: context.staged === row.digest,
      currentActive: context.active === row.digest,
      // A candidate is submittable when a frozen review under it has no blockers;
      // actual approval additionally requires the workspace state anchors to match.
      submittable: Boolean(cleanReview),
      cleanReview: cleanReview?.digest ?? null,
    };
  });
}
