import { generateKeyPairSync } from 'node:crypto';
import { registry } from '../lib/register.js';
import { policy } from '../lib/policy.js';
import { signBatch } from '../evidence/signed.js';
import { signBasis } from '../evidence/basis.js';

export const P_START = 1_800_000_000_000;

// One administrative intake point serves both complete case transfers and
// rectification notices; a second route holds its own independently based
// purpose. Field names are fictional and all endpoints stay on the .test suffix.
export const SHARED = 'shared-intake';
export const RETURN = 'independent-return';
export const FULL_TRANSFER = 'full-transfer';
export const NOTICE = 'rectification-notice';
export const RETURN_RECEIPT = 'return-receipt';
export const PURPOSE_AUTHORITY = 'purpose-adjudicator';
export const COLLECTOR = 'intake-collector';

export function purposeSample(epoch = P_START) {
  const collectorKeys = generateKeyPairSync('ed25519');
  const authorityKeys = generateKeyPairSync('ed25519');

  const routes = [
    {
      id: SHARED, sender: 'duty-coordinator', recipient: 'administrative-intake',
      target: { origin: 'https://intake.admin.test', path: '/filing' }, pin: 'a'.repeat(64),
      // The route charter covers both duty classes. Route-level mandatory is
      // intentionally empty: requiredness is decided per approved purpose.
      classes: ['public', 'case'], mandatory: [], scenarios: ['routine'],
    },
    {
      id: RETURN, sender: 'duty-coordinator', recipient: 'return-desk',
      target: { origin: 'https://return.admin.test', path: '/ack' }, pin: 'c'.repeat(64),
      classes: ['public'], mandatory: [], scenarios: ['routine'],
    },
  ];

  const directory = {
    version: 1, workspace: 'purpose-governed-cooperation',
    fields: [
      { name: 'case-number', class: 'case' },          // 案号：完整移送必需
      { name: 'rect-category', class: 'public' },      // 整改类别：通知可见
      { name: 'rect-deadline', class: 'public' },      // 期限：通知可见
      { name: 'receipt-number', class: 'public' },    // 独立回函路线
      { name: 'internal-note', class: 'restricted' }, // 越界陷阱字段
    ],
    routes,
    collectors: [{
      id: COLLECTOR,
      key: collectorKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
      routes: [SHARED, RETURN], from: epoch - 10_000, until: epoch + 100_000_000,
    }],
    purposeAuthorities: [{
      id: PURPOSE_AUTHORITY,
      key: authorityKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    }],
  };

  const auth = registry(directory);

  // The status-quo line configuration: one field set for the whole route, i.e.
  // the union of both purposes. A narrow notice can therefore borrow the full
  // transfer's case-number authorization at the line layer.
  const baseline = {
    version: 1, id: 'initial-purpose',
    rules: routes.map(route => ({
      route: route.id, target: route.target, pin: route.pin, method: 'POST',
      minTls: '1.3', mutual: true, enabled: true,
      fields: route.id === SHARED
        ? ['case-number', 'rect-category', 'rect-deadline']
        : ['receipt-number'],
    })),
  };

  return {
    directory, auth, baseline, routes,
    authorityPrivate: authorityKeys.privateKey,
    collectorPrivate: collectorKeys.privateKey,
    candidate(id, ...changes) {
      const record = structuredClone(baseline);
      record.id = id;
      for (const [name, overrides] of changes) {
        Object.assign(record.rules.find(item => item.route === name), overrides);
      }
      return record;
    },
    exchange(id, routeId, purpose, at, fields, overrides = {}) {
      const route = routes.find(item => item.id === routeId);
      return {
        id, route: routeId, scenario: 'routine', purpose, capturedAt: at,
        hops: [{
          target: route.target, method: 'POST', elapsedMs: 1, state: 'transmitted',
          tls: { version: '1.3', pin: route.pin, peerVerified: true, clientVerified: true },
          fields: [...fields], response: { result: 'accepted', next: null }, ...overrides,
        }],
      };
    },
    packet(id, settings, issuedAt, exchanges) {
      return signBatch({
        version: 1, id, registry: auth.digest, collector: COLLECTOR,
        policy: typeof settings === 'string' ? settings : policy(settings, auth).digest,
        issuedAt, exchanges,
      }, collectorKeys.privateKey);
    },
    basisPacket(id, routeId, purpose, fields, mandatory, timing = {}, note) {
      return signBasis({
        version: 1, id, authority: PURPOSE_AUTHORITY, route: routeId, purpose,
        issuedAt: timing.issuedAt ?? P_START + 1_000,
        from: timing.from ?? P_START - 10_000,
        until: timing.until ?? P_START + 600_000,
        fields, mandatory, ...(note ? { note } : {}),
      }, authorityKeys.privateKey);
    },
  };
}
