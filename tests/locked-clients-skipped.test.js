const Module=require('module'),SRC=require('path').resolve(__dirname,'..','src');const seen=[];
const chain=(r)=>{const c={select:()=>c,lean:()=>Promise.resolve(r),then:(a,b)=>Promise.resolve(r).then(a,b)};return c;};
const accounts=[{_id:'LIVE',isActive:true,expiresAt:null},{_id:'LOCKED',isActive:false},{_id:'EXPIRED',isActive:true,expiresAt:new Date(Date.now()-30*864e5),graceDays:3}];
const Lead={find:(q)=>{seen.push(q);return chain([]);},updateMany:(q)=>{seen.push(q);return Promise.resolve({modifiedCount:0});},findOneAndUpdate:()=>Promise.resolve(null)};
const o=Module._load;Module._load=function(r,p,...x){
 if(/models\/Lead\.model/.test(r))return Lead;
 if(/models\/Account\.model/.test(r))return {find:(q)=>chain(accounts.filter(a=>q.isActive===undefined||a.isActive===q.isActive))};
 if(/models\/(User|Notification)\.model/.test(r))return {};
 if(r==='node-cron')return {schedule:()=>({})};
 if(/sendPushNotification$/.test(r))return async()=>{};
 return o.call(this,r,p,...x);};
const {getLiveTenantIds}=require(SRC+'/utils/liveTenants');
(async()=>{const ids=await getLiveTenantIds();
 console.log((JSON.stringify(ids)==='["LIVE"]'?'PASS':'FAIL'),'live tenants =',JSON.stringify(ids),'(locked + expired excluded)');
 const n=require(SRC+'/utils/visitorDateNotifier.js');
 const fn=n.sendEveNotifications||n.sendPreVisitReminders;
 for(const k of Object.keys(n)) if(/^send/.test(k)){seen.length=0;try{await n[k]();}catch(e){}
   const q=seen.find(s=>s&&s.tenantId);console.log(q&&JSON.stringify(q.tenantId.$in)==='["LIVE"]'?'PASS':'FAIL',k,'only queries live clients');}
 process.exit(0);})();
