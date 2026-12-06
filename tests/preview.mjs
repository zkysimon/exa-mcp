// Isolated, in-memory UI preview. Never reads .dev.vars or production accounts.
import { createRuntime } from "./admin-runtime.mjs";

const mf = await createRuntime({ host: "127.0.0.1", port: 8790 });
const now = Date.now(), day = 86_400_000;
const keys = Array.from({length:8},(_,i)=>({api_key:`demo-account-${i}-a6d120c8`,email:`workspace-${i+1}@example.com`,remark:["主力账号","研究任务专用","备用账号","个人使用"][i%4],created_at:new Date(now-(i+2)*day).toISOString()}));
const volumes = [128,174,96,152,110,78,64];
const midnight = Math.floor((now+8*3600000)/day)*day-8*3600000;
const metrics = volumes.flatMap((count,d)=>Array.from({length:count},(_,i)=>({id:`preview-${d}-${i}`,timestamp:d===0?midnight+Math.floor((now-midnight)*i/count):midnight-d*day+Math.floor(day*i/count),source:i%4?"MCP":"REST",operation:i%4?["web_search_exa","web_fetch_exa","agent_run"][i%3]:"/search",client:i%3?"OpenCode Desktop":"个人脚本",status:i%29===0?429:200,duration_ms:420+i%13*95,upstream:i%3===2?3:1,retries:i%23===0?1:0,key_hint:"demo…20c8",error:i%29===0?"上游请求限流":""}))).sort((a,b)=>a.timestamp-b.timestamp);
const attempts=Array.from({length:38},(_,i)=>({key:keys[i%8].api_key,status:200}));
await mf.dispatchFetch("http://localhost/__fixture",{method:"POST",body:JSON.stringify({keys,metrics,attempts,tokens:[{token:"demo-token-opencode-only",remark:"OpenCode Desktop",created_at:new Date(now-day).toISOString()},{token:"demo-token-script-only",remark:"个人脚本",created_at:new Date(now-2*day).toISOString()}],cooling:[keys[5].api_key]})});
await mf.dispatchFetch("http://localhost/admin/api/keys",{method:"PATCH",headers:{"x-admin-token":"test-admin-token","content-type":"application/json"},body:JSON.stringify({api_key:keys[7].api_key,disabled:true})});
console.log("Isolated UI preview: http://127.0.0.1:8790/admin · dummy admin token: test-admin-token");
for (const signal of ["SIGINT","SIGTERM"]) process.on(signal,async()=>{await mf.dispose();process.exit(0);});
