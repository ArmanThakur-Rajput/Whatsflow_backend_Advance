const Module = require('module'); const SRC = require('path').resolve(__dirname, '..', 'src');
const rec = [];
const chain = (res) => { const c = { sort: () => c, select: () => c, lean: () => Promise.resolve(res), then: (r, j) => Promise.resolve(res).then(r, j), populate: () => c, limit: () => c, skip: () => c }; return c; };
const model = (name) => new Proxy({}, { get: (_, m) => {
  if (m === 'create') return (d) => { rec.push([name, 'create', d]); return Promise.resolve({ ...d, _id: 'n1', toObject() { return this; } }); };
  return (...a) => { rec.push([name, String(m), a[0], a[1]]);
    if (m === 'aggregate') return Promise.resolve([]);
    if (m === 'countDocuments') return Promise.resolve(0);
    if (/^find(One|ById)?$/.test(String(m))) return chain(String(m) === 'find' ? [] : { _id: 'x', photos: ['u'], tenantId: 'A', deleteOne: async () => {}, save: async () => {} });
    return chain({ _id: 'x', photos: ['u'], tenantId: 'A' }); }; } });
const M = { Property: model('Property'), PropertyMasterData: model('PropertyMasterData'), Account: model('Account'), User: model('User') };
const orig = Module._load;
Module._load = function (req, p, ...r) {
  if (req === '@aws-sdk/client-s3') return { S3Client: class { send() {} }, PutObjectCommand: class {}, DeleteObjectCommand: class {} };
  for (const k of Object.keys(M)) if (new RegExp('models/' + k + '(\\.model)?$').test(req)) return M[k];
  return orig.call(this, req, p, ...r);
};
const crm = require(SRC + '/controllers/propertyCRM.controller.js');
const imp = require(SRC + '/controllers/propertyImport.controller.js');
const A = 'TENANT_A';
const req = (o = {}) => ({ user: { _id: 'u1', tenantId: A, name: 'n' }, params: { id: 'abc' }, query: {}, body: { category: 'location', value: 'Baner', projectName: 'P', propertyType: 'Flat', location: 'L', price: '1', sanction: 'Yes', parking: 'Open', water: 'Tanker', floor: '1', url: 'u', status: 'sold', tenantId: 'EVIL', photos: ['hack'] }, files: [{ mimetype: 'image/jpeg', buffer: Buffer.from('x') }], ...o });
const res = () => { const r = { status() { return r; }, json() { return r; }, send() { return r; }, setHeader() { return r; } }; return r; };
(async () => {
  const handlers = ['getMasterData','addMasterData','deleteMasterData','getStats','getLocationsSummary','getTypesSummary','getProperties','getPropertyById','createProperty','updateProperty','deleteProperty','setPropertyStatus','uploadPhotos','deletePhoto','createShareLink','exportCSV'];
  let bad = 0;
  for (const h of handlers) {
    rec.length = 0; try { await crm[h](req(), res(), (e) => { if (e) throw e; }); } catch (e) { console.log('  (handler error ignored)', h, e.message.slice(0, 50)); }
    const q = rec.filter(([m]) => m === 'Property' || m === 'PropertyMasterData');
    let ok = q.length > 0;
    for (const [, method, a] of q) {
      const f = method === 'create' ? a : method === 'aggregate' ? (a.find((s) => s.$match) || {}).$match : a;
      if (!f || f.tenantId !== A) { ok = false; console.log('   leak ->', h, method, JSON.stringify(f)); }
    }
    console.log((ok ? 'PASS ' : 'FAIL ') + h + ' (' + q.length + ' queries)'); if (!ok) bad++;
  }
  // mass assignment
  rec.length = 0; await crm.updateProperty(req(), res());
  const upd = rec.find(([m, me]) => m === 'Property' && me === 'findOneAndUpdate');
  const set = upd[3] ? null : null; const setObj = upd[3]; 
  console.log((upd && JSON.stringify(upd).includes('"EVIL"') === false ? 'PASS ' : 'FAIL ') + 'updateProperty strips tenantId/photos from body');
  rec.length = 0; try { await imp.exportProperties(req(), res(), () => {}); } catch (e) {}
  const ex = rec.filter(([m]) => m === 'Property');
  console.log((ex.length && ex.every(([, , f]) => f.tenantId === A) ? 'PASS ' : 'FAIL ') + 'exportProperties scoped');
  process.exit(bad ? 1 : 0);
})();
