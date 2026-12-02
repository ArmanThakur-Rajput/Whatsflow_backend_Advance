const Module=require('module'),SRC=require('path').resolve(__dirname,'..','src');
const users={A:{_id:'A',tenant:'X',pushTokens:['dev1']},B:{_id:'B',tenant:'Y',pushTokens:[]}};
let current='B';
const User={
 updateMany:async(q,u)=>{for(const k in users){if(k!==q._id.$ne&&users[k].pushTokens.includes(q.pushTokens))users[k].pushTokens=users[k].pushTokens.filter(x=>x!==u.$pull.pushTokens);}},
 findByIdAndUpdate:(id,u)=>{const x=users[id];if(u.$addToSet&&!x.pushTokens.includes(u.$addToSet.pushTokens))x.pushTokens.push(u.$addToSet.pushTokens);return {select:()=>Promise.resolve(x)};},
 updateOne:async(q,u)=>{users[q._id].pushTokens=users[q._id].pushTokens.filter(x=>x!==u.$pull.pushTokens);},
};
const o=Module._load;Module._load=function(r,p,...a){
 if(/models\/User\.model/.test(r))return User;
 if(/middleware\/auth$/.test(r))return (req,res,next)=>{req.user={_id:current};next();};
 if(/controllers\/auth\.controller/.test(r))return {login:()=>{},changePassword:()=>{}};
 if(/validators/i.test(r))return new Proxy({}, {get:()=>[]});
 if(/middleware\/validate/.test(r))return (q,s,n)=>n();
 return o.call(this,r,p,...a);};
const express=require('express');const app=express();app.use(express.json());app.use('/',require(SRC+'/routes/auth.routes.js'));
const srv=app.listen(0,async()=>{const port=srv.address().port;const call=(m,b)=>fetch(`http://127.0.0.1:${port}/push-token`,{method:m,headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(r=>r.status);
 current='B';await call('POST',{pushToken:'dev1'});
 console.log(users.A.pushTokens.length===0&&users.B.pushTokens.includes('dev1')?'PASS':'FAIL','device token moves from client X user to client Y user (X no longer gets pushes on it)');
 await call('DELETE',{pushToken:'dev1'});
 console.log(users.B.pushTokens.length===0?'PASS':'FAIL','logout removes token');
 srv.close();process.exit(0);});
