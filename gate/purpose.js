import { basisApplies } from '../evidence/basis.js';
import { compare } from '../lib/format.js';

export const PURPOSE_GAP_CODE = 'purpose-basis-missing';
export const PURPOSE_EXCESS_CODE = 'purpose-field-excess';
export const PURPOSE_MISSING_CODE = 'purpose-required-missing';

// The set of finding codes that describe an evidence gap rather than a
// transmission violation. A missing independent basis must never be laundered
// into a compliance sample, but the retained network facts are not themselves
// unlawful.
export const PURPOSE_GAP_CODES = new Set([PURPOSE_GAP_CODE]);

function issue(code, details = []) {
  return { code, details: details.slice().sort(compare) };
}

function compareBasis(a, b) {
  return compare(a.body.from, b.body.from) ||
    compare(a.arrived ?? 0, b.arrived ?? 0) ||
    compare(a.digest, b.digest);
}

// Index admitted basis envelopes by `${route}\u0000${purpose}`.
export function indexBases(bases) {
  const index = new Map();
  for (const entry of bases ?? []) {
    const key = `${entry.body.route}\u0000${entry.body.purpose}`;
    const list = index.get(key) ?? [];
    list.push(entry);
    index.set(key, list);
  }
  for (const list of index.values()) list.sort(compareBasis);
  return index;
}

// Resolve the independent basis that actually governs one observed record at
// its capture time. The purpose tag on the record is only a claim; without a
// signature-verified, in-interval basis covering the route and purpose the
// result is `basis: null`.
export function resolvePurpose(index, payload) {
  const claim = payload.purpose ?? null;
  if (!claim) return { claim: null, basis: null };
  const applicable = (index.get(`${payload.route}\u0000${claim}`) ?? [])
    .filter(entry => basisApplies(entry.body, payload.capturedAt));
  return { claim, basis: applicable.at(-1) ?? null };
}

// Document-derived basis summary that is stable across the live review and a
// portable package reconstruction. Admission arrival is a ledger fact, not part
// of the authorization decision, so it is intentionally not embedded here.
export function basisSummary(entry) {
  return {
    digest: entry.digest,
    id: entry.body.id,
    authority: entry.body.authority,
    route: entry.body.route,
    purpose: entry.body.purpose,
    issuedAt: entry.body.issuedAt,
    from: entry.body.from,
    until: entry.body.until,
    fields: [...entry.body.fields],
    mandatory: [...entry.body.mandatory],
    ...(Object.hasOwn(entry.body, 'note') ? { note: entry.body.note } : {}),
  };
}

// Ledger-facing summary that additionally carries the admission time.
export function basisRecord(entry) {
  return { ...basisSummary(entry), arrived: entry.arrived ?? null };
}

// Purpose-scoped field decision for one transmitted hop. The basis fixes the
// minimal sendable set (anything outside it is borrowed authorization) and
// the required set (an accepted hop must carry all of it). Findings are raw
// (no hop stamp); the judge stamps the hop index uniformly.
export function purposeHopDecision(resolved, hop) {
  if (!resolved.claim || !resolved.basis) return { findings: [], decision: null };
  const basis = resolved.basis.body;
  const decision = {
    sent: [...hop.fields],
    allowed: [...basis.fields],
    required: [...basis.mandatory],
    excess: hop.fields.filter(field => !basis.fields.includes(field)).sort(compare),
    missing: hop.response?.result === 'accepted'
      ? basis.mandatory.filter(field => !hop.fields.includes(field)).sort(compare)
      : [],
  };
  const findings = [];
  if (decision.excess.length) findings.push(issue(PURPOSE_EXCESS_CODE, decision.excess));
  if (decision.missing.length) findings.push(issue(PURPOSE_MISSING_CODE, decision.missing));
  return { findings, decision };
}

export function purposeDescriptor(resolved, decisions) {
  if (!resolved.claim) return null;
  return {
    claim: resolved.claim,
    state: resolved.basis ? 'resolved' : 'unverified',
    basis: resolved.basis ? basisSummary(resolved.basis) : null,
    decisions,
  };
}

// Aggregate judged candidate entries into one track per handling purpose and
// add basis-covered purposes that had no sample in the review window.
export function assemblePurposeTracks(routeId, observedEntries, basisIndex) {
  const tracks = new Map();
  const ensure = purpose => {
    let track = tracks.get(purpose);
    if (!track) {
      track = { purpose, entries: [], basis: null };
      tracks.set(purpose, track);
    }
    return track;
  };
  for (const entry of observedEntries) {
    const descriptor = entry.purpose;
    if (!descriptor?.claim) continue;
    const track = ensure(descriptor.claim);
    track.entries.push({
      scenario: entry.scenario, batch: entry.batch, collector: entry.collector,
      exchange: entry.exchange, at: entry.at, outcome: entry.outcome, terminal: entry.terminal,
      codes: [...new Set(entry.findings.map(finding => finding.code))].sort(compare),
      sentFields: entry.observedFields ?? [],
      basisDigest: descriptor.basis?.digest ?? null,
      decisions: descriptor.decisions,
    });
    if (descriptor.basis) track.basis = descriptor.basis;
  }
  for (const [key, list] of basisIndex) {
    const [route, purpose] = key.split('\u0000');
    if (route !== routeId) continue;
    const track = ensure(purpose);
    if (!track.basis) track.basis = basisSummary(list.at(-1));
  }
  return [...tracks.values()].map(finalizeTrack).sort((a, b) => compare(a.purpose, b.purpose));
}

function finalizeTrack(track) {
  const denied = track.entries.some(entry => entry.outcome === 'violation');
  const confirmed = track.entries.filter(entry => entry.outcome === 'confirmed').length;
  const unverifiedOnly = track.entries.length > 0 &&
    track.entries.every(entry => entry.codes.includes(PURPOSE_GAP_CODE) && entry.outcome !== 'violation');
  let status;
  if (denied) status = 'violation';
  else if (track.entries.length === 0) status = 'unobserved';
  else if (confirmed === track.entries.length) status = 'confirmed';
  else if (unverifiedOnly) status = 'unverified-basis';
  else status = 'insufficient-evidence';
  return { ...track, status, confirmed, denied: denied || status === 'violation' };
}

// Three-way reconciliation problems between independent bases, the candidate
// line version and the observed transmissions.
export function purposeChecks(routeRows, candidate) {
  const checks = [];
  for (const route of routeRows) {
    for (const track of route.purposes ?? []) {
      if (track.status === 'unverified-basis') {
        checks.push({
          code: PURPOSE_GAP_CODE, route: route.route, purpose: track.purpose,
          exchanges: track.entries.map(entry => entry.exchange),
        });
      }
      const rule = candidate.rules.get(route.route);
      if (track.basis && rule?.enabled) {
        const outside = track.basis.fields.filter(field => !rule.fields.includes(field)).sort(compare);
        if (outside.length) {
          checks.push({
            code: 'candidate-missing-purpose-fields', route: route.route, purpose: track.purpose,
            candidate: candidate.digest, details: outside,
          });
        }
      }
    }
  }
  return checks.sort((a, b) => compare(a.code, b.code) || compare(a.route, b.route) || compare(a.purpose, b.purpose));
}
