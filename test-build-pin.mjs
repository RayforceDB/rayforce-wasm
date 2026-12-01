import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,readdirSync,symlinkSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
const root=mkdtempSync(join(tmpdir(),'rayforce-wasm-pin-'));
const script=fileURLToPath(new URL('./scripts/fetch-core.sh',import.meta.url));
const source=join(root,'origin'),dest=join(root,'managed'),patch=join(root,'core.patch');
const env={PATH:process.env.PATH,HOME:root,LANG:'C',LC_ALL:'C',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_AUTHOR_NAME:'Pin fixture',GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_COMMITTER_NAME:'Pin fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'};
function run(cmd,args,cwd=root,ok=true){const x=spawnSync(cmd,args,{cwd,env,encoding:'utf8',timeout:15000});assert.equal(x.error,undefined);if(ok)assert.equal(x.status,0,x.stderr);else assert.notEqual(x.status,0);return x;}
function git(...args){return run('git',args,source).stdout.trim();}
function fetch(ref,commit,p=patch,d=dest,ok=true){return run('sh',[script,d,source,ref,commit,p],root,ok);}
try {
 mkdirSync(source);git('init','-q');writeFileSync(join(source,'marker'),'base\n');git('add','marker');git('commit','-qm','first');const first=git('rev-parse','HEAD');git('tag','v1.0.0');
 writeFileSync(join(source,'other'),'second\n');git('add','other');git('commit','-qm','second');const second=git('rev-parse','HEAD');git('tag','v2.0.0');
 writeFileSync(patch,'diff --git a/marker b/marker\n--- a/marker\n+++ b/marker\n@@ -1 +1 @@\n-base\n+patched\n');
 fetch('v1.0.0',first);assert.equal(run('git',['rev-parse','HEAD'],dest).stdout.trim(),first);assert.equal(readFileSync(join(dest,'marker'),'utf8'),'patched\n');
 writeFileSync(join(dest,'keep'),'preserved\n');const mismatch=fetch('v2.0.0',first,patch,dest,false);assert.match(mismatch.stderr,/override both together/);assert.equal(readFileSync(join(dest,'keep'),'utf8'),'preserved\n');assert.equal(readFileSync(join(dest,'marker'),'utf8'),'patched\n');
 fetch('missing-ref',first,patch,dest,false);assert.equal(readFileSync(join(dest,'keep'),'utf8'),'preserved\n');
 const bad=join(root,'bad.patch');writeFileSync(bad,'not a patch\n');fetch('v1.0.0',first,bad,dest,false);assert.equal(readFileSync(join(dest,'keep'),'utf8'),'preserved\n');
 const linked=join(root,'linked');git('worktree','add','-q','--detach',linked,first);assert.match(fetch('v1.0.0',first,patch,linked,false).stderr,/linked core worktree/);assert.equal(readFileSync(join(linked,'marker'),'utf8'),'base\n');
 const link=join(root,'symlink');symlinkSync(source,link);assert.match(fetch('v1.0.0',first,patch,link,false).stderr,/symlink/);assert.equal(readFileSync(join(source,'marker'),'utf8'),'base\n');
 fetch('v2.0.0',second);assert.equal(run('git',['rev-parse','HEAD'],dest).stdout.trim(),second);assert.equal(readFileSync(join(dest,'marker'),'utf8'),'patched\n');assert.equal(existsSync(join(dest,'keep')),false);
 assert.equal(readdirSync(root).some(n=>n.startsWith('.rayforce-fetch.')),false);
 // Inspect Make's actual recipe without invoking it or touching its managed path.
 mkdirSync(join(source,'src'));const recipe=run('make',['-n','pull','RAYFORCE_REF=v1.0.0','RAYFORCE_COMMIT='+first,'RAYFORCE_SRC_DIR='+source,'RAYFORCE_VERSION=1.0.0'],fileURLToPath(new URL('.',import.meta.url))).stdout;
 assert.match(recipe,/sh scripts\/fetch-core\.sh/);assert.ok(recipe.includes('"v1.0.0" "'+first+'"'));
 // Build metadata comes from the source, not a supplied REF or nearest old tag.
 const flags=()=>run('make',['-s','show-flags','RAYFORCE_SRC_DIR='+source,'RAYFORCE_REF=v9.9.9','RAYFORCE_COMMIT='+second],fileURLToPath(new URL('.',import.meta.url))).stdout;
 assert.match(flags(),/RAYFORCE_VERSION: 2\.0\.0/);
 writeFileSync(join(source,'untagged'),'third\n');git('add','untagged');git('commit','-qm','untagged source');
 assert.match(flags(),/RAYFORCE_VERSION: 0\.0\.0/);
 console.log('CORE_PIN_REF_COMMIT_PATCH_AND_PRESERVED_REFUSAL_PASS');
} finally {rmSync(root,{recursive:true,force:true});}
