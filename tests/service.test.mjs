import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'

export async function server(t,env={}){
 const dir=await mkdtemp(join(tmpdir(),'mergeon-'))
 const binary=join(process.env.CARGO_TARGET_DIR||'target','debug','mergeon')
 const options={env:{HOME:dir,PATH:'/usr/bin:/bin',MERGEON_HOME:dir,...env}}
 const proc=spawn(binary,['serve'],{...options,stdio:'inherit'})
 t.after(async()=>{
   if(proc.exitCode===null && proc.signalCode===null){const exit=once(proc,'exit');proc.kill();await exit}
   await rm(dir,{recursive:true})
 })
 for(let n=0;n<100;n++){
   await delay(50)
   try{
     const [first,,code]=execFileSync(binary,['pair'],{...options,stdio:['ignore','pipe','pipe']}).toString().trim().split('\n')
     const origin=first.slice(5)
     const post=(path,body,cookie='',source=origin)=>fetch(origin+path,{method:'POST',headers:{cookie,origin:source,'content-type':'application/json'},body:JSON.stringify(body)})
     return {origin,code,post}
   }catch(e){if(n===99)throw e}
 }
}
test('P11 — session requires one-time code and same origin',async t=>{
 const {origin,code,post}=await server(t)
 const me=async(cookie='')=>(await fetch(origin+'/api/v1/me',{headers:{cookie}})).status
 assert.equal(await me(),401)
 assert.equal((await post('/api/v1/pair',{code},'','https://invalid.example')).status,403)
 const paired=await post('/api/v1/pair',{code})
 assert.equal(paired.status,200)
 const cookie=paired.headers.get('set-cookie').split(';')[0]
 assert.equal((await post('/api/v1/pair',{code})).status,401)
 assert.equal(await me(cookie),200)
 assert.equal((await post('/api/v1/logout',{},cookie)).status,204)
 assert.equal(await me(cookie),401)
})
