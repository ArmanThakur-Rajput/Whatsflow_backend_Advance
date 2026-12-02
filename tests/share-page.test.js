const Module = require('module'); const path = require('path');
const SRC = require('path').resolve(__dirname, '..', 'src');
const calls = [];
const prop = { _id: 'p1', tenantId: 'T1', createdBy: 'u1', shareToken: 'a'.repeat(40), projectName: 'X', location: 'Baner', propertyType: 'Flat', price: '4500000', photos: [], toObject() { return { ...this }; } };
const mk = (res) => ({ select() { return this; }, lean() { return Promise.resolve(res); }, then(r) { return Promise.resolve(res).then(r); } });
let acct = { name: 'Acme Realty', isActive: true, expiresAt: null, graceDays: 3, brandName: 'Acme Homes', contactPhone: '+91 98765-43210' };
const stubs = {
  '@aws-sdk/client-s3': { S3Client: class { send() {} }, PutObjectCommand: class {}, DeleteObjectCommand: class {} },
  Property: { findOne: (q) => { calls.push(['Property.findOne', q]); return mk(q.shareToken === prop.shareToken ? { ...prop, toObject: prop.toObject } : null); } },
  Account: { findById: () => mk(acct) },
  User: { findOne: () => mk({ phone: '1111111111' }) },
  PropertyMasterData: {},
};
const orig = Module._load;
Module._load = function (req, parent, ...r) {
  if (req === '@aws-sdk/client-s3') return stubs[req];
  if (/models\/Property\.model/.test(req)) return stubs.Property;
  if (/models\/Account\.model/.test(req)) return stubs.Account;
  if (/models\/User\.model/.test(req)) return stubs.User;
  if (/models\/PropertyMasterData/.test(req)) return stubs.PropertyMasterData;
  return orig.call(this, req, parent, ...r);
};
const ctrl = require(SRC + '/controllers/propertyCRM.controller.js');
const run = async (params) => { const out = { headers: {} }; await ctrl.getGalleryPage({ params }, { status(c) { out.code = c; return this; }, setHeader(k, v) { out.headers[k] = v; }, send(b) { out.body = b; } }); return out; };
(async () => {
  let ok = true; const t = (n, c) => { console.log((c ? 'PASS' : 'FAIL') + '  ' + n); if (!c) ok = false; };
  let r = await run({ token: prop.shareToken });
  t('valid token renders page', r.body && r.body.includes('Acme Homes'));
  t('hardcoded "Kin Property" brand gone', !/Kin Property|"Kin "/.test(r.body));
  t('client phone injected (98765-43210 -> 9876543210)', r.body.includes('"agentPhone":"9876543210"'));
  t('old hardcoded phone 7498366577 gone', !r.body.includes('7498366577'));
  r = await run({ id: 'p1' }); t('legacy public /:id route cannot load anything', r.code === 404);
  r = await run({ token: 'zzz' }); t('garbage token -> 404', r.code === 404);
  r = await run({ token: 'b'.repeat(40) }); t('unknown token -> 404', r.code === 404);
  acct = { ...acct, isActive: false }; r = await run({ token: prop.shareToken }); t('locked client: public link dead', r.code === 404);
  acct = { ...acct, isActive: true, expiresAt: new Date(Date.now() - 10 * 86400000) }; r = await run({ token: prop.shareToken }); t('expired client (past grace): public link dead', r.code === 404);
  acct = { ...acct, expiresAt: new Date(Date.now() - 1 * 86400000) }; r = await run({ token: prop.shareToken }); t('expired but inside 3-day grace: still works', !!r.body && r.code !== 404);
  const { isExpired } = require(SRC + '/utils/subscription');
  t('subscription: null expiry never expires', !isExpired({ expiresAt: null }));
  t('subscription: future date ok', !isExpired({ expiresAt: new Date(Date.now() + 86400000), graceDays: 0 }));
  t('subscription: past date + 0 grace = expired', isExpired({ expiresAt: new Date(Date.now() - 1000), graceDays: 0 }));
  console.log(ok ? '\nALL PASSED' : '\nSOME FAILED'); process.exit(ok ? 0 : 1);
})();
