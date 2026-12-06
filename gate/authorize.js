import { minimumTls, sameDestination } from '../lib/endpoint.js';
import { compare } from '../lib/format.js';
import { hasTransmission, terminalState } from '../evidence/trace.js';
import { PURPOSE_GAP_CODE, purposeDescriptor, purposeHopDecision } from './purpose.js';

function result(code, details = []) {
  return { code, details: details.slice().sort(compare) };
}

export function forbidden(fields, route, authority) {
  return fields.filter(field => !route.classes.includes(authority.classes.get(field)));
}

export function staticFindings(authority, route, rule) {
  if (!rule || !rule.enabled) return [result('route-disabled')];
  const findings = [];
  if (!sameDestination(rule.target, route.target)) findings.push(result('configured-destination'));
  if (rule.pin !== route.pin) findings.push(result('configured-peer'));
  if (rule.minTls !== '1.3') findings.push(result('configured-tls'));
  if (!rule.mutual) findings.push(result('configured-client-auth'));
  const disallowed = forbidden(rule.fields, route, authority);
  if (disallowed.length) findings.push(result('configured-fields', disallowed));
  const absent = route.mandatory.filter(field => !rule.fields.includes(field));
  if (absent.length) findings.push(result('configured-required-fields', absent));
  return findings;
}

function transmittedHop(authority, route, rule, hop, resolved, decisions) {
  const problems = [];
  if (!sameDestination(route.target, hop.target)) problems.push(result('unexpected-destination'));
  if (!rule?.enabled) problems.push(result('disabled-rule-transmitted'));
  if (hop.method !== rule?.method) problems.push(result('unexpected-method'));
  if (!hop.tls.peerVerified || hop.tls.pin !== route.pin) problems.push(result('unapproved-peer'));
  if (!hop.tls.clientVerified || !minimumTls(hop.tls.version, rule?.minTls ?? '1.3') || hop.tls.version !== '1.3') {
    problems.push(result('unapproved-channel'));
  }
  const excessive = forbidden(hop.fields, route, authority);
  if (excessive.length) problems.push(result('unauthorized-field', excessive));
  const unconfigured = hop.fields.filter(field => !rule?.fields.includes(field));
  if (unconfigured.length) problems.push(result('unexpected-field', unconfigured));
  if (resolved?.claim) {
    // Purpose-qualified decision: an independent basis replaces the route-wide
    // required set for this transmission and narrows the sendable set. A claim
    // without a basis records the gap in judge(); the line-level mandatory
    // check must not fabricate a requirement for a claimed other purpose.
    const purpose = purposeHopDecision(resolved, hop);
    if (purpose.decision) decisions.push(purpose.decision);
    problems.push(...purpose.findings);
  } else if (hop.response.result === 'accepted') {
    const missing = route.mandatory.filter(field => !hop.fields.includes(field));
    if (missing.length) problems.push(result('missing-required-field', missing));
  }
  return problems;
}

function firstHop(route, rule, observed) {
  const first = observed.hops[0];
  const notes = [];
  if (!sameDestination(route.target, first.target)) notes.push(result('wrong-start'));
  if (rule?.enabled && first.method !== rule.method) notes.push(result('wrong-start-method'));
  return notes;
}

export function judge(authority, route, rule, observed, resolved = null) {
  const purpose = resolved ?? { claim: null, basis: null };
  const decisions = [];
  const findings = firstHop(route, rule, observed).map(item => ({ ...item, hop: 0 }));
  for (const [index, hop] of observed.hops.entries()) {
    if (hop.state !== 'transmitted') continue;
    const issues = transmittedHop(authority, route, rule, hop, purpose, decisions);
    for (const issue of issues) findings.push({ ...issue, hop: index });
  }
  if (purpose.claim && !purpose.basis) {
    findings.push({ ...result(PURPOSE_GAP_CODE, [purpose.claim]), hop: 0 });
  }
  const terminal = terminalState(observed.hops);
  const descriptor = purposeDescriptor(purpose, decisions);
  const observedFields = observed.hops
    .filter(hop => hop.state === 'transmitted')
    .map(hop => [...hop.fields]);
  const hardFindings = findings.filter(finding => finding.code !== PURPOSE_GAP_CODE);
  const exposed = hasTransmission(observed.hops);
  if (hardFindings.length) {
    return { outcome: 'violation', terminal, findings, exposed, purpose: descriptor, observedFields };
  }
  if (terminal !== 'accepted' || observed.hops.length !== 1) {
    return { outcome: 'unconfirmed', terminal, findings, exposed, purpose: descriptor, observedFields };
  }
  if (findings.some(finding => finding.code === PURPOSE_GAP_CODE)) {
    // Unknown purpose with no independent basis: the network facts are retained,
    // but the record can never be counted as a compliant sample.
    return { outcome: 'unconfirmed', terminal, findings, exposed, purpose: descriptor, observedFields };
  }
  return { outcome: 'confirmed', terminal, findings, purpose: descriptor, observedFields };
}
