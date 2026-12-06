import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyReviewPackage } from '../evidence/export.js';
import { initialize, workspace } from './workspace.js';
import {
  P_START, PURPOSE_AUTHORITY, RETURN, RETURN_RECEIPT, SHARED, FULL_TRANSFER, NOTICE,
  purposeSample,
} from './purpose-example.js';

// Local synthetic live run for the purpose-qualified egress review.
// Story: one administrative intake serves both complete transfers (case
// number required) and rectification notices (category + deadline only).
// Notice records are interleaved with transfer records; the notice purpose
// basis arrives late; a second route already holds a valid independent basis.
const base = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runDir = process.env.PURPOSE_RUN_DIR ? resolve(process.env.PURPOSE_RUN_DIR) : join(base, 'runs', 'purpose-demo');
rmSync(runDir, { recursive: true, force: true });
mkdirSync(join(runDir, 'inputs'), { recursive: true });
mkdirSync(join(runDir, 'queries'), { recursive: true });

const model = purposeSample(P_START);
const dbFile = join(runDir, 'desk.db');
let now = P_START;
const clock = () => now;
const setClock = ms => { now = ms; return now; };
const writeJson = (rel, value) => writeFileSync(join(runDir, rel), JSON.stringify(value, null, 2) + '\n');
const line = text => { process.stdout.write(text + '\n'); };

const MARKER = 'NOTE-MARKER-7Q2X';

line('============================================================');
line(' 用途核定驱动的外发审核 · 本地合成实办 (pq-purpose)');
line(` 运行目录: ${runDir}`);
line('============================================================');

const { active: baselineDigest, registry: registryDigest } = initialize(dbFile, model.directory, model.baseline, clock);
const api = workspace(dbFile, clock);
let apiClosed = false;
const summary = { runDir, db: dbFile, registry: registryDigest, baseline: baselineDigest, phases: {} };

try {
  // ---- Independent purpose bases -------------------------------------------------
  const basisTransfer = model.basisPacket('basis-full-transfer-001', SHARED, FULL_TRANSFER,
    ['case-number'], ['case-number'],
    { issuedAt: P_START + 1_000, from: P_START - 10_000, until: P_START + 600_000 },
    '完整移送用途核定：案号属职责内必需资料，仅限完整移送卷宗使用。');
  const basisReturn = model.basisPacket('basis-return-receipt-001', RETURN, RETURN_RECEIPT,
    ['receipt-number'], ['receipt-number'],
    { issuedAt: P_START + 1_100, from: P_START - 10_000, until: P_START + 600_000 },
    '独立路线回函用途核定：回执编号为该路线唯一字段。');
  // The notice basis is signed now but admitted only after the first review.
  const basisNotice = model.basisPacket('basis-rectification-notice-001', SHARED, NOTICE,
    ['rect-category', 'rect-deadline'], ['rect-category', 'rect-deadline'],
    { issuedAt: P_START + 1_200, from: P_START - 10_000, until: P_START + 600_000 },
    `整改通知用途核定：仅可见整改类别与期限；${MARKER} 该内部说明不对普通例行验证角色展开。`);

  setClock(P_START + 2_000);
  const admittedTransfer = api.importBasis(basisTransfer);
  setClock(P_START + 3_000);
  const admittedReturn = api.importBasis(basisReturn);
  assert.deepEqual([admittedTransfer.duplicate, admittedReturn.duplicate], [false, false]);
  line(`[依据] 已收录独立依据: ${admittedTransfer.digest.slice(0, 12)}… ${FULL_TRANSFER}@${SHARED}`);
  line(`[依据] 已收录独立依据: ${admittedReturn.digest.slice(0, 12)}… ${RETURN_RECEIPT}@${RETURN}（开局即有效）`);
  line(`[依据] ${NOTICE} 依据已签发但故意晚到，首次审查时工作区尚不可见`);

  writeJson('inputs/registry.json', model.directory);
  writeJson('inputs/baseline.json', model.baseline);
  writeJson('inputs/basis-full-transfer.json', basisTransfer);
  writeJson('inputs/basis-return-receipt.json', basisReturn);
  writeJson('inputs/basis-notice-late.json', basisNotice);

  // ---- Candidate version v1: the whole-line union configuration -------------------
  setClock(P_START + 4_000);
  const v1 = api.stage(model.candidate('purpose-line-v1'));
  line(`[候选] 锁定候选版本 purpose-line-v1 ${v1.digest.slice(0, 12)}…（线路字段为两用途并集，未按用途收窄）`);

  // ---- Interleaved records arrive (transfer / notice / transfer / notice / other)-
  const ex01 = model.exchange('ex-01', SHARED, FULL_TRANSFER, P_START + 5_000, ['case-number']);
  const ex02 = model.exchange('ex-02', SHARED, NOTICE, P_START + 5_500, ['rect-category', 'rect-deadline']);
  const ex03 = model.exchange('ex-03', SHARED, FULL_TRANSFER, P_START + 6_000, ['case-number']);
  const ex04 = model.exchange('ex-04', SHARED, NOTICE, P_START + 6_500,
    ['rect-category', 'rect-deadline', 'case-number']); // 通知借用了完整移送的案号
  const ex05 = model.exchange('ex-05', RETURN, RETURN_RECEIPT, P_START + 7_000, ['receipt-number']);

  setClock(P_START + 9_000);
  const wave1 = model.packet('wave-interleaved-1', v1.digest, P_START + 9_000, [ex01, ex02, ex03]);
  const imported1 = api.import(wave1);
  setClock(P_START + 12_000);
  const wave2 = model.packet('wave-interleaved-2', v1.digest, P_START + 12_000, [ex04, ex05]);
  const imported2 = api.import(wave2);
  assert.equal(imported1.exchanges, 3);
  assert.equal(imported2.exchanges, 2);
  writeJson('inputs/packet-wave-1.json', wave1);
  writeJson('inputs/packet-wave-2.json', wave2);
  line('[到达] 交错记录两批收录: ex-01 移送 → ex-02 通知 → ex-03 移送 ‖ ex-04 通知(含案号) → ex-05 独立路线回函');

  // ---- Review R1: notice basis still missing -> the report that lacked evidence --
  setClock(P_START + 15_000);
  const window1 = { from: P_START, through: P_START + 15_000 };
  const r1 = api.review(window1);
  assert.deepEqual(r1.report.blockers, [SHARED]);
  const sharedR1 = r1.report.routes.find(route => route.route === SHARED);
  const returnR1 = r1.report.routes.find(route => route.route === RETURN);
  const track = (route, purpose) => route.purposes.find(item => item.purpose === purpose);
  assert.equal(track(sharedR1, FULL_TRANSFER).status, 'confirmed');
  assert.equal(track(sharedR1, NOTICE).status, 'unverified-basis');
  assert.equal(track(returnR1, RETURN_RECEIPT).status, 'confirmed');
  assert.ok(r1.report.purposeChecks.some(check => check.code === 'purpose-basis-missing' && check.purpose === NOTICE));
  assert.throws(() => api.approve({ review: r1.digest, expectedActive: baselineDigest, operator: 'duty-officer' }),
    { code: 'review-blocked' });
  line(`[R1] ${r1.digest.slice(0, 12)}… 阻断路线=${JSON.stringify(r1.report.blockers)}`);
  line('       完整移送轨道=confirmed；整改通知轨道=unverified-basis（缺独立依据，不作合规样本）；独立路线=confirmed');
  line('       提交批准被拒: review-blocked —— R1 即“原先缺少证据的报告”，原样冻结可查。');

  const purposesR1 = api.purposes(r1.digest);
  const routineR1 = api.routine(r1.digest);
  writeJson('queries/purposes-r1.json', purposesR1);
  writeJson('queries/routine-r1.json', routineR1);
  assert.ok(!JSON.stringify(routineR1).includes(MARKER), 'routine view must not carry basis note markers');
  assert.ok(!JSON.stringify(routineR1).includes('case-number'), 'routine view must not expose purpose field names');

  // ---- Late basis arrives; re-review same window turns facts into a verdict -----
  setClock(P_START + 30_000);
  const lateImport = api.importBasis(basisNotice);
  assert.equal(lateImport.duplicate, false);
  assert.equal(api.importBasis(basisNotice).duplicate, true);
  line(`[依据] 晚到的整改通知依据已收录 ${lateImport.digest.slice(0, 12)}…（重复提交幂等）`);

  setClock(P_START + 32_000);
  const r2 = api.review(window1);
  assert.notEqual(r2.digest, r1.digest);
  assert.deepEqual(r2.report.blockers, [SHARED]);
  const sharedR2 = r2.report.routes.find(route => route.route === SHARED);
  const noticeTrackR2 = track(sharedR2, NOTICE);
  assert.equal(noticeTrackR2.status, 'violation');
  const borrowed = noticeTrackR2.entries.find(entry => entry.exchange === 'ex-04');
  assert.ok(borrowed.codes.includes('purpose-field-excess'));
  const excessDecision = borrowed.decisions.flatMap(decision => decision.excess);
  assert.deepEqual(excessDecision, ['case-number']);
  assert.deepEqual(api.report(r1.digest).report, r1.report); // frozen R1 unchanged

  const comparison = api.compare(r1.digest, r2.digest, SHARED);
  assert.ok(comparison.newFindings.some(finding => finding.code === 'purpose-field-excess'));
  assert.equal(comparison.publishable, false);
  const purposesR2 = api.purposes(r2.digest);
  writeJson('queries/purposes-r2-late-basis.json', purposesR2);
  writeJson('queries/compare-r1-r2.json', comparison);
  line(`[R2] ${r2.digest.slice(0, 12)}… 同一窗口重审：晚到依据使 ex-04 的“通知借案号”被判定 purpose-field-excess=['case-number']`);
  line('       R1 冻结报告内容不变；compare 显示新增发现，路线仍不可发布。');

  // ---- Candidate v2 with a clean interleaved run bound to the new version -------
  setClock(P_START + 40_000);
  const v2 = api.stage(model.candidate('purpose-governed-v2'));
  line(`[候选] 锁定候选版本 purpose-governed-v2 ${v2.digest.slice(0, 12)}…（线路并集不变，用途判定负责逐发送收窄）`);

  const ok01 = model.exchange('ok-01', SHARED, FULL_TRANSFER, P_START + 41_000, ['case-number']);
  const ok02 = model.exchange('ok-02', SHARED, NOTICE, P_START + 41_500, ['rect-category', 'rect-deadline']);
  const ok03 = model.exchange('ok-03', RETURN, RETURN_RECEIPT, P_START + 42_000, ['receipt-number']);
  setClock(P_START + 43_000);
  const wave3 = model.packet('wave-clean-v2', v2.digest, P_START + 43_000, [ok01, ok02, ok03]);
  assert.equal(api.import(wave3).exchanges, 3);
  writeJson('inputs/packet-wave-clean-v2.json', wave3);

  setClock(P_START + 45_000);
  const window3 = { from: P_START, through: P_START + 45_000 };
  const r3 = api.review(window3);
  assert.deepEqual(r3.report.blockers, []);
  for (const routeId of [SHARED, RETURN]) {
    const row = r3.report.routes.find(route => route.route === routeId);
    assert.ok(row.purposes.length > 0);
    for (const purposeTrack of row.purposes) assert.equal(purposeTrack.status, 'confirmed',
      `${routeId}/${purposeTrack.purpose} should be confirmed`);
  }
  assert.deepEqual(r3.report.purposeChecks, []);
  line(`[R3] ${r3.digest.slice(0, 12)}… 全部用途轨道 confirmed，三路互相核对一致，blockers=[]`);

  const candidates = api.candidates();
  const c1 = candidates.find(item => item.id === 'purpose-line-v1');
  const c2 = candidates.find(item => item.id === 'purpose-governed-v2');
  assert.equal(c1.submittable, false);
  assert.equal(c1.reviews.length, 2);
  assert.equal(c1.release, null);
  assert.equal(c2.submittable, true);
  assert.equal(c2.cleanReview, r3.digest);
  assert.equal(c2.currentStaged, true);
  writeJson('queries/candidates.json', candidates);
  line(`[候选] candidates 视图: purpose-line-v1 可提交=${c1.submittable}（R1 缺依据/R2 违规）; purpose-governed-v2 可提交=${c2.submittable}（R3 无阻断）`);

  // ---- Approval of the clean candidate ------------------------------------------
  setClock(P_START + 46_000);
  const approval = api.approve({ review: r3.digest, expectedActive: baselineDigest, operator: 'duty-officer' });
  assert.equal(approval.duplicate, false);
  assert.equal(approval.active, v2.digest);
  const status = api.status();
  assert.equal(status.active, v2.digest);
  assert.equal(status.candidate, null);
  assert.equal(status.releases, 1);
  assert.equal(status.bases, 3);
  assert.equal(status.batches, 3);
  assert.equal(status.reviews, 3);
  writeJson('queries/status.json', status);
  line(`[批准] duty-officer 依据 R3 ${r3.digest.slice(0, 12)}… 正式推进基准到 purpose-governed-v2`);

  // ---- Portable packages with independent anchors -------------------------------
  const pkgR3 = api.export(r3.digest);
  const proofR3 = verifyReviewPackage(pkgR3, { registry: registryDigest, review: r3.digest });
  assert.equal(proofR3.digest, r3.digest);
  assert.equal(proofR3.bases, 3);
  assert.deepEqual(proofR3.report.blockers, []);
  const pkgR1 = api.export(r1.digest);
  const proofR1 = verifyReviewPackage(pkgR1, { registry: registryDigest, review: r1.digest });
  assert.equal(proofR1.digest, r1.digest);
  assert.equal(proofR1.bases, 2);
  assert.deepEqual(proofR1.report.blockers, [SHARED]);
  writeJson('queries/verify-package-r3.json', { digest: proofR3.digest, packets: proofR3.packets, bases: proofR3.bases, blockers: proofR3.report.blockers });
  writeJson('queries/package-r3.json', pkgR3);
  writeJson('queries/anchors-r3.json', { registry: registryDigest, review: r3.digest });
  writeJson('queries/package-r1.json', pkgR1);
  writeJson('queries/anchors-r1.json', { registry: registryDigest, review: r1.digest });
  line('[核对] 独立锚点 verify-package: R3 重建一致(含3份依据)；R1 历史包重建一致(仅含当时2份依据，仍阻断)');

  const integrity = api.verifyJournal();
  assert.equal(integrity.releases, 1);
  assert.equal(integrity.bases, 3);
  assert.equal(integrity.reviews, 3);
  writeJson('queries/journal-verify.json', integrity);
  line(`[账本] verify 链式完整性通过: events=${integrity.events} head=${integrity.head.slice(0, 12)}…`);

  const purposesR3 = api.purposes(r3.digest);
  const routineR3 = api.routine(r3.digest);
  writeJson('queries/purposes-r3-cleared.json', purposesR3);
  writeJson('queries/routine-r3.json', routineR3);
  assert.ok(JSON.stringify(purposesR3).includes(MARKER), 'duty view keeps the internal basis note');
  assert.ok(!JSON.stringify(routineR3).includes(MARKER), 'routine view must redact other-purpose internal notes');
  assert.ok(!JSON.stringify(routineR3).includes('case-number'), 'routine view must withhold field details');

  api.close();
  apiClosed = true;

  // ---- Restart from disk: the duty officer's later queries must still work -------
  const restarted = workspace(dbFile, clock);
  try {
    assert.deepEqual(restarted.report(r1.digest).report.blockers, [SHARED]);
    assert.equal(restarted.report(r3.digest).approval.after, v2.digest);
    const candidatesAgain = restarted.candidates();
    const approvedV2 = candidatesAgain.find(item => item.digest === v2.digest);
    assert.equal(approvedV2.release.operator, 'duty-officer');
    assert.equal(restarted.verifyJournal(integrity.head).head, integrity.head);
    const routineAfterRestart = restarted.routine(r1.digest);
    writeJson('queries/routine-r1-after-restart.json', routineAfterRestart);
  } finally {
    restarted.close();
  }
  line('[重启] 重新打开数据库后：R1 缺证报告、R3 批准记录、候选清单与账本锚点全部可查');

  summary.phases = {
    r1MissingEvidence: r1.digest,
    r2LateBasisViolation: r2.digest,
    r3Cleared: r3.digest,
    candidateV1: v1.digest,
    candidateV2: v2.digest,
    basisNotice: lateImport.digest,
    journalHead: integrity.head,
    blockersR1: r1.report.blockers,
    blockersR2: r2.report.blockers,
    blockersR3: r3.report.blockers,
  };
  summary.dutyQueries = {
    purposeImpact: `node operator/main.js purposes --db ${dbFile} --review ${r1.digest}`,
    purposeImpactCleared: `node operator/main.js purposes --db ${dbFile} --review ${r3.digest}`,
    routineVerification: `node operator/main.js routine --db ${dbFile} --review ${r3.digest}`,
    candidates: `node operator/main.js candidates --db ${dbFile}`,
    originalMissingReport: `node operator/main.js report --db ${dbFile} --review ${r1.digest}`,
    compareLateBasis: `node operator/main.js compare --db ${dbFile} --before ${r1.digest} --review ${r2.digest} --route ${SHARED}`,
  };
  writeJson('run-summary.json', summary);
  line('------------------------------------------------------------');
  line(' 实办完成：通知/移送交错记录、依据晚到、独立路线、候选批准与历史缺证报告均已核对。');
  line(' 值班员查询命令已写入 run-summary.json 的 dutyQueries。');
  line('------------------------------------------------------------');
  process.stdout.write(JSON.stringify({
    runDir,
    r1MissingEvidence: r1.digest,
    r2LateBasis: r2.digest,
    r3ClearedAndApproved: r3.digest,
    approvedPolicy: v2.digest,
    blockers: { r1: r1.report.blockers, r2: r2.report.blockers, r3: r3.report.blockers },
    candidatesSubmittable: [c1.id, c2.id],
    routineProjectionRedacted: true,
    journalHead: integrity.head,
  }, null, 2) + '\n');
} finally {
  if (!apiClosed) api.close();
}
