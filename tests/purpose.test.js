import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyReviewPackage } from '../evidence/export.js';
import { verifyBasis, signBasis } from '../evidence/basis.js';
import { initialize, workspace } from '../operator/workspace.js';
import { cleanReview, work } from './harness.js';
import {
  P_START, PURPOSE_AUTHORITY, RETURN, RETURN_RECEIPT, SHARED, FULL_TRANSFER, NOTICE,
  purposeSample,
} from '../operator/purpose-example.js';

const CLI = fileURLToPath(new URL('../operator/main.js', import.meta.url));
const MARKER = 'TEST-MARKER-9K2';

function scene(t, epoch = P_START) {
  const model = purposeSample(epoch);
  const root = mkdtempSync(join(tmpdir(), 'purpose-test-'));
  const db = join(root, 'purpose.db');
  let now = epoch;
  const clock = () => now;
  const identity = initialize(db, model.directory, model.baseline, clock);
  let api = workspace(db, clock);
  t.after(() => {
    try { api?.close(); } catch { /* already closed */ }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    model, root, db, identity, clock,
    get api() { return api; },
    setClock(ms) { now = ms; return now; },
    tick(ms) { now += ms; return now; },
    restart() { api.close(); api = workspace(db, clock); return api; },
  };
}

function basisPackets(model) {
  return {
    transfer: model.basisPacket('basis-full-transfer-001', SHARED, FULL_TRANSFER,
      ['case-number'], ['case-number'],
      { issuedAt: P_START + 1_000, from: P_START - 10_000, until: P_START + 600_000 },
      '完整移送内部说明，含案号职责细节'),
    returning: model.basisPacket('basis-return-receipt-001', RETURN, RETURN_RECEIPT,
      ['receipt-number'], ['receipt-number'],
      { issuedAt: P_START + 1_100, from: P_START - 10_000, until: P_START + 600_000 },
      '独立回函路线内部说明'),
    notice: model.basisPacket('basis-rectification-notice-001', SHARED, NOTICE,
      ['rect-category', 'rect-deadline'], ['rect-category', 'rect-deadline'],
      { issuedAt: P_START + 1_200, from: P_START - 10_000, until: P_START + 600_000 },
      `整改通知内部说明：仅类别与期限；${MARKER} 例行角色不应看到`),
  };
}

// Arc through R2: interleaved records, R1 missing the late notice basis, the
// blocked R1 approval attempt, then the late basis and the R2 violation.
function arcToR2(s) {
  const { model, api } = s;
  const bases = basisPackets(model);
  s.setClock(P_START + 2_000);
  const bTransfer = api.importBasis(bases.transfer);
  s.setClock(P_START + 3_000);
  const bReturn = api.importBasis(bases.returning);
  s.setClock(P_START + 4_000);
  const v1 = api.stage(model.candidate('purpose-line-v1'));

  const ex01 = model.exchange('ex-01', SHARED, FULL_TRANSFER, P_START + 5_000, ['case-number']);
  const ex02 = model.exchange('ex-02', SHARED, NOTICE, P_START + 5_500, ['rect-category', 'rect-deadline']);
  const ex03 = model.exchange('ex-03', SHARED, FULL_TRANSFER, P_START + 6_000, ['case-number']);
  const ex04 = model.exchange('ex-04', SHARED, NOTICE, P_START + 6_500,
    ['rect-category', 'rect-deadline', 'case-number']);
  const ex05 = model.exchange('ex-05', RETURN, RETURN_RECEIPT, P_START + 7_000, ['receipt-number']);

  s.setClock(P_START + 9_000);
  api.import(model.packet('wave-1', v1.digest, P_START + 9_000, [ex01, ex02, ex03]));
  s.setClock(P_START + 12_000);
  api.import(model.packet('wave-2', v1.digest, P_START + 12_000, [ex04, ex05]));

  s.setClock(P_START + 15_000);
  const window1 = { from: P_START, through: P_START + 15_000 };
  const r1 = api.review(window1);
  assert.deepEqual(r1.report.blockers, [SHARED]);
  assert.throws(() => api.approve({
    review: r1.digest, expectedActive: s.identity.active, operator: 'duty-officer',
  }), { code: 'review-blocked' });

  s.setClock(P_START + 30_000);
  const bNotice = api.importBasis(bases.notice);
  assert.equal(api.importBasis(bases.notice).duplicate, true);

  s.setClock(P_START + 32_000);
  const r2 = api.review(window1);
  assert.notEqual(r2.digest, r1.digest);
  assert.deepEqual(r2.report.blockers, [SHARED]);

  return { bases, bTransfer, bReturn, bNotice, v1, r1, r2, window1 };
}

// Full arc adds the clean v2 candidate, R3 clearance and the recorded release.
function arcFull(s) {
  const a = arcToR2(s);
  const { model, api } = s;
  s.setClock(P_START + 40_000);
  const v2 = api.stage(model.candidate('purpose-governed-v2'));
  const ok01 = model.exchange('ok-01', SHARED, FULL_TRANSFER, P_START + 41_000, ['case-number']);
  const ok02 = model.exchange('ok-02', SHARED, NOTICE, P_START + 41_500, ['rect-category', 'rect-deadline']);
  const ok03 = model.exchange('ok-03', RETURN, RETURN_RECEIPT, P_START + 42_000, ['receipt-number']);
  s.setClock(P_START + 43_000);
  api.import(model.packet('wave-clean', v2.digest, P_START + 43_000, [ok01, ok02, ok03]));
  s.setClock(P_START + 45_000);
  const window3 = { from: P_START, through: P_START + 45_000 };
  const r3 = api.review(window3);
  assert.deepEqual(r3.report.blockers, []);
  s.setClock(P_START + 46_000);
  const approval = api.approve({ review: r3.digest, expectedActive: s.identity.active, operator: 'duty-officer' });
  return { ...a, v2, r3, window3, approval };
}

function track(report, routeId, purpose) {
  return report.routes.find(route => route.route === routeId).purposes.find(item => item.purpose === purpose);
}

test('purpose basis is an independent signed authority; a record claim alone cannot authorize', t => {
  const s = scene(t);
  const { model } = s;
  const bases = basisPackets(model);
  const verified = verifyBasis(bases.transfer, model.auth);
  assert.equal(verified.body.purpose, FULL_TRANSFER);

  // Tampering with the signed basis invalidates the signature.
  const tampered = structuredClone(bases.transfer);
  tampered.body.fields.push('internal-note');
  assert.throws(() => verifyBasis(tampered, model.auth), { code: 'basis-signature' });

  // A valid body signed by an unrelated key is rejected.
  const stranger = generateKeyPairSync('ed25519');
  const forged = signBasis({
    version: 1, id: 'basis-forged', authority: PURPOSE_AUTHORITY, route: SHARED, purpose: NOTICE,
    issuedAt: P_START + 1_200, from: P_START - 10_000, until: P_START + 600_000,
    fields: ['rect-category', 'rect-deadline'], mandatory: ['rect-category', 'rect-deadline'],
  }, stranger.privateKey);
  assert.throws(() => verifyBasis(forged, model.auth), { code: 'basis-signature' });

  // An unregistered authority id is rejected even with a syntactically valid signature.
  const unknownAuthority = signBasis({
    version: 1, id: 'basis-stranger', authority: 'ghost-adjudicator', route: SHARED, purpose: NOTICE,
    issuedAt: P_START + 1_200, from: P_START - 10_000, until: P_START + 600_000,
    fields: ['rect-category'], mandatory: ['rect-category'],
  }, stranger.privateKey);
  assert.throws(() => verifyBasis(unknownAuthority, model.auth), { code: 'unknown-purpose-authority' });

  // A basis cannot widen authorization beyond the route's registered charter.
  const overreach = model.basisPacket('basis-overreach', SHARED, NOTICE,
    ['rect-category', 'internal-note'], ['rect-category']);
  assert.throws(() => verifyBasis(overreach, model.auth), { code: 'basis-scope' });

  // Required fields must be inside the sendable set at signing time.
  assert.throws(() => model.basisPacket('basis-bad', SHARED, NOTICE,
    ['rect-category'], ['rect-deadline']), { code: 'basis-required' });

  // A purpose tag on an observation is only a claim: with no admitted basis the
  // transmission keeps its network facts but is never a compliant sample.
  s.setClock(P_START + 2_000);
  s.api.importBasis(bases.returning); // the other route holds its valid basis
  s.setClock(P_START + 4_000);
  const claimCandidate = s.api.stage(model.candidate('claim-only'));
  const claimed = model.exchange('claim-1', SHARED, NOTICE, P_START + 5_000,
    ['rect-category', 'rect-deadline', 'case-number']);
  const cleanReturn = model.exchange('claim-return', RETURN, RETURN_RECEIPT, P_START + 6_000,
    ['receipt-number']);
  s.setClock(P_START + 9_000);
  s.api.import(model.packet('claim-packet', claimCandidate.digest, P_START + 9_000,
    [claimed, cleanReturn]));
  s.setClock(P_START + 15_000);
  const review = s.api.review({ from: P_START, through: P_START + 15_000 });
  assert.deepEqual(review.report.blockers, [SHARED]);
  const noticeTrack = track(review.report, SHARED, NOTICE);
  assert.equal(noticeTrack.status, 'unverified-basis');
  const entry = noticeTrack.entries[0];
  assert.equal(entry.outcome, 'unconfirmed');
  assert.ok(entry.codes.includes('purpose-basis-missing'));
  // Retained network fact: the actually sent field list survives in the view.
  assert.deepEqual(entry.sentFields, [['case-number', 'rect-category', 'rect-deadline']]);
  // The independently backed other route stays clean in the same review.
  assert.equal(track(review.report, RETURN, RETURN_RECEIPT).status, 'confirmed');
});

test('interleaved notice/transfer records and late basis produce the missing-evidence report then a violation', t => {
  const s = scene(t);
  const a = arcToR2(s);

  // R1: notice basis absent -> the original report lacks independent evidence.
  assert.equal(track(a.r1.report, SHARED, FULL_TRANSFER).status, 'confirmed');
  assert.equal(track(a.r1.report, SHARED, NOTICE).status, 'unverified-basis');
  assert.equal(track(a.r1.report, RETURN, RETURN_RECEIPT).status, 'confirmed');

  // The R1 duty view explains the field decision and keeps raw facts.
  const r1View = s.api.purposes(a.r1.digest, SHARED);
  const noticeView = r1View.routes[0].purposes.find(p => p.purpose === NOTICE);
  assert.equal(noticeView.basis, null);
  const borrowedFact = noticeView.entries.find(e => e.exchange === 'ex-04');
  assert.deepEqual(borrowedFact.sentFields, [['case-number', 'rect-category', 'rect-deadline']]);
  assert.ok(r1View.checks.some(c => c.code === 'purpose-basis-missing'));

  // R2 after the late basis: the borrowed case number is now a purpose violation.
  const r2Notice = track(a.r2.report, SHARED, NOTICE);
  assert.equal(r2Notice.status, 'violation');
  const ex04 = r2Notice.entries.find(e => e.exchange === 'ex-04');
  assert.ok(ex04.codes.includes('purpose-field-excess'));
  assert.deepEqual(ex04.decisions.flatMap(d => d.excess), ['case-number']);
  const ex02 = r2Notice.entries.find(e => e.exchange === 'ex-02');
  assert.equal(ex02.outcome, 'confirmed');

  // The frozen R1 report is unchanged and can no longer be approved once the
  // evidence set changed (re-evaluation yields the R2 digest -> stale-review).
  assert.deepEqual(s.api.report(a.r1.digest).report, a.r1.report);
  s.setClock(P_START + 33_000);
  assert.throws(() => s.api.approve({
    review: a.r1.digest, expectedActive: s.identity.active, operator: 'duty-officer',
  }), { code: 'stale-review' });

  const comparison = s.api.compare(a.r1.digest, a.r2.digest, SHARED);
  assert.ok(comparison.newFindings.some(f => f.code === 'purpose-field-excess' &&
    f.details.includes('case-number')));
  assert.ok(comparison.noLongerObserved.some(f => f.code === 'purpose-basis-missing'));
  assert.equal(comparison.publishable, false);

  // Journal integrity still holds across basis admissions and reviews.
  const integrity = s.api.verifyJournal();
  assert.equal(integrity.bases, 3);
  assert.equal(integrity.reviews, 2);
  assert.equal(integrity.releases, 0);
});

test('a fully backed clean candidate is submittable, approvable and portable with its bases', t => {
  const s = scene(t);
  const a = arcFull(s);

  assert.deepEqual(a.r3.report.blockers, []);
  assert.deepEqual(a.r3.report.purposeChecks, []);
  for (const [routeId, purpose] of [[SHARED, FULL_TRANSFER], [SHARED, NOTICE], [RETURN, RETURN_RECEIPT]]) {
    assert.equal(track(a.r3.report, routeId, purpose).status, 'confirmed');
  }
  // The route line still carries the case-number field; narrowing happens per
  // purpose instead of stripping the field from the whole route.
  const v2Rules = s.api.candidates().find(c => c.digest === a.v2.digest);
  assert.ok(v2Rules.fieldsByRoute[SHARED].fields.includes('case-number'));
  assert.ok(v2Rules.fieldsByRoute[SHARED].fields.includes('rect-category'));

  const candidates = s.api.candidates();
  const c1 = candidates.find(c => c.id === 'purpose-line-v1');
  const c2 = candidates.find(c => c.id === 'purpose-governed-v2');
  assert.equal(c1.submittable, false);
  assert.equal(c1.reviews.length, 2);
  assert.equal(c1.release, null);
  assert.equal(c2.submittable, true);
  assert.equal(c2.cleanReview, a.r3.digest);
  assert.equal(c2.currentActive, true);
  assert.equal(a.approval.active, a.v2.digest);
  assert.equal(s.api.status().releases, 1);

  // Portable packages reconstruct the purpose-aware reports with independent anchors.
  const pkgR3 = s.api.export(a.r3.digest);
  const proofR3 = verifyReviewPackage(pkgR3, { registry: s.identity.registry, review: a.r3.digest });
  assert.equal(proofR3.digest, a.r3.digest);
  assert.equal(proofR3.bases, 3);
  assert.deepEqual(proofR3.report.blockers, []);
  const pkgR1 = s.api.export(a.r1.digest);
  const proofR1 = verifyReviewPackage(pkgR1, { registry: s.identity.registry, review: a.r1.digest });
  assert.equal(proofR1.digest, a.r1.digest);
  assert.equal(proofR1.bases, 2); // R1 froze only the two early bases
  assert.deepEqual(proofR1.report.blockers, [SHARED]);

  // A package missing the late basis binding cannot silently reconstruct R3.
  const trimmed = structuredClone(pkgR3);
  trimmed.basisPackets = trimmed.basisPackets.slice(0, 2);
  assert.throws(() => verifyReviewPackage(trimmed, { registry: s.identity.registry, review: a.r3.digest }),
    { code: 'proof-basis' });

  // Restart from disk: the original missing-evidence report and approval survive.
  const restarted = s.restart();
  assert.deepEqual(restarted.report(a.r1.digest).report.blockers, [SHARED]);
  assert.equal(restarted.report(a.r3.digest).approval.after, a.v2.digest);
  const again = restarted.candidates().find(c => c.digest === a.v2.digest);
  assert.equal(again.release.operator, 'duty-officer');
  assert.equal(restarted.verifyJournal().releases, 1);
});

test('the routine verifier projection withholds other purposes notes and field details', t => {
  const s = scene(t);
  const a = arcFull(s);

  const routineR1 = s.api.routine(a.r1.digest);
  const serializedR1 = JSON.stringify(routineR1);
  assert.equal(routineR1.role, 'routine-verifier');
  assert.ok(!serializedR1.includes(MARKER));
  assert.ok(!serializedR1.includes('case-number'));
  assert.ok(!serializedR1.includes('rect-category'));
  assert.ok(!serializedR1.includes('basis-full-transfer'));
  // Operational codes and the route-level block are still visible.
  const shared = routineR1.routes.find(r => r.route === SHARED);
  assert.equal(shared.blocked, true);
  assert.ok(shared.routine.entries.some(e => e.codes.includes('purpose-basis-missing')));
  assert.deepEqual(shared.routine.tally, { confirmed: 2, unconfirmed: 2, violation: 0 });

  const routineR3 = s.api.routine(a.r3.digest, SHARED);
  assert.equal(routineR3.routes.length, 1); // route filter
  assert.ok(!JSON.stringify(routineR3).includes(MARKER));
  assert.equal(routineR3.routes[0].routine.status, 'observed-safe');

  // The duty officer view retains the internal basis note and full decisions.
  const dutyR3 = s.api.purposes(a.r3.digest);
  assert.ok(JSON.stringify(dutyR3).includes(MARKER));
  const notice = dutyR3.routes.flatMap(r => r.purposes).find(p => p.purpose === NOTICE);
  assert.equal(notice.status, 'confirmed');
  assert.deepEqual(notice.basis.fields, ['rect-category', 'rect-deadline']);
});

test('purpose views stay empty and valid on legacy workspaces without purpose data', t => {
  const legacy = work(t);
  const { result } = cleanReview(legacy);
  const purposes = legacy.api.purposes(result.digest);
  assert.equal(purposes.basis.length, 0);
  assert.deepEqual(purposes.checks, []);
  for (const route of purposes.routes) assert.deepEqual(route.purposes, []);
  const routine = legacy.api.routine(result.digest);
  assert.equal(routine.role, 'routine-verifier');
  assert.ok(routine.routes.every(r => r.routine));
  // The legacy explain path still carries the ordinary scenario judgments.
  const explanation = legacy.api.explain(result.digest, 'heritage-case', 'routine');
  assert.equal(explanation.review, result.digest);
  assert.equal(explanation.blocked, false);
});

test('new CLI commands parse JSON and the basis command admits a signed basis over subprocess', t => {
  const root = mkdtempSync(join(tmpdir(), 'purpose-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const model = purposeSample(Date.now());
  const db = join(root, 'cli.db');
  const doc = (name, value) => {
    const file = join(root, name);
    writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
    return file;
  };
  const run = (args, expectStatus = 0) => {
    const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf-8', timeout: 10000 });
    if (result.error) throw result.error;
    assert.equal(result.status, expectStatus, result.stderr);
    if (expectStatus === 0) return JSON.parse(result.stdout);
    const errors = result.stderr.split('\n').filter(line => line.startsWith('{'));
    return JSON.parse(errors[0]);
  };

  const registryFile = doc('registry.json', model.directory);
  const baselineFile = doc('baseline.json', model.baseline);
  run(['init', '--db', db, '--registry', registryFile, '--baseline', baselineFile]);

  const now = Date.now();
  const timing = { issuedAt: now, from: now - 60_000, until: now + 3_600_000 };
  const transferBasis = model.basisPacket('cli-basis-transfer', SHARED, FULL_TRANSFER,
    ['case-number'], ['case-number'], timing, 'CLI transfer note');
  run(['basis', '--db', db, '--input', doc('basis-transfer.json', transferBasis)]);
  const basis = model.basisPacket('cli-basis-notice', SHARED, NOTICE,
    ['rect-category', 'rect-deadline'], ['rect-category', 'rect-deadline'],
    timing, 'CLI basis note');
  const basisFile = doc('basis.json', basis);
  const admitted = run(['basis', '--db', db, '--input', basisFile]);
  assert.equal(admitted.duplicate, false);
  assert.equal(run(['basis', '--db', db, '--input', basisFile]).duplicate, true);

  const staged = run(['stage', '--db', db, '--input', doc('candidate.json', model.candidate('cli-purpose'))]);
  const mark = Math.max(Date.now(), staged.stagedAt);
  const exchanges = [
    model.exchange('cli-ex-1', SHARED, FULL_TRANSFER, mark + 0, ['case-number']),
    model.exchange('cli-ex-2', SHARED, NOTICE, mark + 1, ['rect-category', 'rect-deadline']),
    model.exchange('cli-ex-3', RETURN, RETURN_RECEIPT, mark + 2, ['receipt-number']),
  ];
  const returnBasis = model.basisPacket('cli-basis-return', RETURN, RETURN_RECEIPT,
    ['receipt-number'], ['receipt-number'], timing);
  run(['basis', '--db', db, '--input', doc('basis-return.json', returnBasis)]);
  run(['import', '--db', db, '--input', doc('packet.json', model.packet('cli-wave', staged.digest, mark + 10, exchanges))]);
  const period = doc('period.json', { from: staged.stagedAt, through: Date.now() });
  const reviewed = run(['review', '--db', db, '--input', period]);
  assert.deepEqual(reviewed.report.blockers, []);

  const purposes = run(['purposes', '--db', db, '--review', reviewed.digest]);
  assert.equal(purposes.routes.length, 2);
  const routine = run(['routine', '--db', db, '--review', reviewed.digest]);
  assert.equal(routine.role, 'routine-verifier');
  assert.ok(!JSON.stringify(routine).includes('CLI basis note'));
  const candidates = run(['candidates', '--db', db]);
  assert.ok(candidates.some(c => c.id === 'cli-purpose' && c.submittable === true));
  const status = run(['status', '--db', db]);
  assert.equal(status.bases, 3);

  const missing = run(['routine', '--db', db, '--review', 'f'.repeat(64)], 1);
  assert.equal(missing.code, 'review-missing');
});
