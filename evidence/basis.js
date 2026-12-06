import { sign, verify } from 'node:crypto';
import { check, bytes, digest, distinct, id, names, one, shape, shapeWith, stable, time } from '../lib/format.js';

const DOMAIN = 'case-transfer.purpose-basis.v1';
const MAX_FIELDS = 16;

// A purpose basis is the independent adjudication of the handling purpose that
// a route may serve. Unlike a purpose tag on an observation (a network fact
// about a transmission), this document is signed by a purpose authority whose
// key is registered in the authorization directory. It fixes, per route and
// purpose, the minimal sendable field set and the required fields.
export function basisBody(raw) {
  shapeWith(raw,
    ['version', 'id', 'authority', 'route', 'purpose', 'issuedAt', 'from', 'until', 'fields', 'mandatory'],
    ['note'], 'purpose basis');
  const body = {
    version: one(raw.version, [1], 'basis version'),
    id: id(raw.id, 'purpose basis'),
    authority: id(raw.authority, 'purpose authority'),
    route: id(raw.route, 'basis route'),
    purpose: id(raw.purpose, 'handling purpose'),
    issuedAt: time(raw.issuedAt, 'basis issue time'),
    from: time(raw.from, 'basis valid start'),
    until: time(raw.until, 'basis valid end'),
    fields: names(raw.fields, MAX_FIELDS, 'minimum sendable fields'),
    mandatory: names(raw.mandatory, MAX_FIELDS, 'purpose required fields'),
  };
  if (Object.hasOwn(raw, 'note')) {
    check(typeof raw.note === 'string' && raw.note.length <= 2000, 'basis-note', 'Basis note must be short internal text');
    body.note = raw.note;
  }
  check(body.from < body.until, 'basis-time', 'Basis validity interval must have positive duration');
  check(body.mandatory.every(field => body.fields.includes(field)),
    'basis-required', 'Required fields must belong to the minimum sendable set');
  return body;
}

function signedBytes(value) {
  return Buffer.from(stable([DOMAIN, value]));
}

export function signBasis(raw, key) {
  check(key?.type === 'private' && key.asymmetricKeyType === 'ed25519', 'key', 'An Ed25519 signing key is required');
  const body = basisBody(raw);
  return { body, signature: sign(null, signedBytes(body), key).toString('base64url') };
}

export function verifyBasis(raw, authority) {
  shape(raw, ['body', 'signature'], 'signed purpose basis');
  const body = basisBody(raw.body);
  const source = authority.purposeAuthorities.get(body.authority);
  check(source, 'unknown-purpose-authority', 'Basis is signed by an unregistered purpose authority');
  const route = authority.routes.get(body.route);
  check(route, 'basis-route', 'Basis references an unknown route');
  const receivedSignature = bytes(raw.signature, 64, 'basis signature');
  check(verify(null, signedBytes(body), source.verification, receivedSignature), 'basis-signature',
    'Purpose basis signature is invalid');
  for (const field of body.fields) {
    check(authority.classes.has(field), 'basis-field', 'Basis names a field absent from the dictionary');
    check(route.classes.includes(authority.classes.get(field)), 'basis-scope',
      'Purpose basis exceeds the route charter');
  }
  distinct(body.fields, field => field, 'basis fields');
  distinct(body.mandatory, field => field, 'basis required fields');
  const packet = { body, signature: raw.signature };
  return { packet, body, digest: digest(packet) };
}

export function verifyBasisArrival(verified, now) {
  time(now, 'basis arrival time');
  check(verified.body.issuedAt <= now, 'future-basis', 'The purpose basis has not yet been issued');
}

export function basisApplies(body, capturedAt) {
  return Number.isSafeInteger(capturedAt) && capturedAt >= body.from && capturedAt < body.until;
}
