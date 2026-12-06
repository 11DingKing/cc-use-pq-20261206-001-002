import { evaluate, MAX_OBSERVATIONS, windowBounds } from '../gate/review.js';
import { registry } from '../lib/register.js';
import { policy } from '../lib/policy.js';
import { bounded, check, compare, distinct, hex, id, one, shape, shapeWith, time } from '../lib/format.js';
import { verifyBatch } from './signed.js';
import { verifyBasis } from './basis.js';

function reviewSide(raw, name, loaded, expectedPolicy, scope, lowerBound, used) {
  const list = distinct(bounded(raw, MAX_OBSERVATIONS, name).map(pair => {
    check(Array.isArray(pair) && pair.length === 2, 'binding-shape', 'An input reference requires a batch and exchange');
    return [hex(pair[0], 'batch digest'), id(pair[1], 'exchange id')];
  }), pair => pair.join('/'), name);
  return list.map(([batch, exchange]) => {
    const envelope = loaded.get(batch);
    check(envelope && envelope.body.policy === expectedPolicy, 'proof-policy', 'Referenced observation is missing or belongs to another policy');
    const payload = envelope.exchanges.get(exchange);
    check(payload && payload.capturedAt >= lowerBound && payload.capturedAt < scope.through,
      'proof-window', 'Referenced capture does not belong in the original period');
    used.add(batch);
    return { batch, collector: envelope.body.collector, payload };
  }).sort((a, b) => a.payload.capturedAt - b.payload.capturedAt || compare(a.collector, b.collector) ||
    compare(a.payload.id, b.payload.id));
}

export function verifyReviewPackage(raw, expected) {
  shapeWith(raw, ['version', 'registry', 'active', 'candidate', 'review', 'reviewedAt', 'stagedAt', 'window',
    'bindings', 'packets'], ['basisBindings', 'basisPackets'], 'review package');
  shape(expected, ['registry', 'review'], 'independently recorded anchors');
  one(raw.version, [1], 'review package version');
  const authority = registry(raw.registry);
  check(authority.digest === hex(expected.registry, 'registry anchor') &&
    raw.review === hex(expected.review, 'review anchor'), 'proof-anchor', 'Package does not match the independent anchors');
  const active = policy(raw.active, authority);
  const candidate = policy(raw.candidate, authority);
  shape(raw.window, ['from', 'through'], 'review window');
  const window = windowBounds(raw.window.from, raw.window.through, raw.reviewedAt, false);
  const stagedAt = time(raw.stagedAt, 'staging time');
  check(stagedAt <= raw.reviewedAt, 'proof-window', 'Staging time is later than the original review');
  shapeWith(raw.bindings, ['active', 'candidate'], ['basis'], 'proof input references');
  const basisBindings = Array.isArray(raw.basisBindings) ? raw.basisBindings
    : (Array.isArray(raw.bindings.basis) ? raw.bindings.basis : []);
  const envelopes = distinct(bounded(raw.packets, MAX_OBSERVATIONS, 'signed packets').map(value =>
    verifyBatch(value, authority)), item => item.digest, 'signed packets');
  const seen = new Set();
  for (const item of envelopes) {
    check(item.body.issuedAt <= raw.reviewedAt, 'proof-window', 'Packet was issued after the original review');
    for (const payload of item.body.exchanges) {
      const identity = `${item.body.collector}/${payload.id}`;
      check(!seen.has(identity), 'proof-replay', 'Packet list repeats a collector exchange');
      seen.add(identity);
    }
    item.exchanges = new Map(item.body.exchanges.map(payload => [payload.id, payload]));
  }
  const loaded = new Map(envelopes.map(item => [item.digest, item]));
  const used = new Set();
  const observations = {
    active: reviewSide(raw.bindings.active, 'active references', loaded, active.digest, window, window.from, used),
    candidate: reviewSide(raw.bindings.candidate, 'candidate references', loaded, candidate.digest, window,
      Math.max(window.from, stagedAt), used),
  };
  check(used.size === loaded.size, 'proof-extra', 'Package contains unrelated batches');
  const basisEnvelopes = distinct(bounded(raw.basisPackets ?? [], 16, 'purpose basis packets').map(value =>
    verifyBasis(value, authority)), item => item.digest, 'purpose basis packets');
  const basisLoaded = new Map(basisEnvelopes.map(item => [item.digest, item]));
  const basisView = basisBindings.map(digest => {
    const envelope = basisLoaded.get(hex(digest, 'basis binding digest'));
    check(envelope, 'proof-basis', 'Referenced purpose basis is missing from the package');
    check(envelope.body.issuedAt <= raw.reviewedAt, 'proof-window', 'Basis was issued after the original review');
    return envelope;
  });
  check(basisEnvelopes.length === basisView.length &&
    new Set(basisView.map(item => item.digest)).size === basisView.length,
    'proof-basis-extra', 'Package contains unrelated or repeated purpose bases');
  const rebuilt = evaluate(authority, active, candidate, window, observations, stagedAt, basisView);
  check(rebuilt.digest === expected.review, 'proof-review', 'Reconstructed result differs from the trusted review');
  return { digest: rebuilt.digest, report: rebuilt.report, packets: used.size, bases: basisView.length };
}
