#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

usage() {
  cat <<'EOF'
Meridian Workbench (子午线个人工作台) Launcher

Usage:
  ./start.sh [options] [-- extra-electron-args...]

Options:
  --check     Run headless runtime, bundle integrity, SQLite (WAL + FTS5), and DSH 0-tool preflight checks (no GUI)
  --rebuild   Remove dist/ and dist-electron/ and run a clean production build before starting or checking
  -h, --help  Show this help message
EOF
}

resolve_electron_bin() {
  local candidates=()
  if [[ -n "${MERIDIAN_ELECTRON_BIN:-}" ]]; then
    candidates+=("$MERIDIAN_ELECTRON_BIN")
  fi
  candidates+=(
    "/usr/lib/electron40/electron"
    "/usr/lib/electron41/electron"
    "$ROOT_DIR/node_modules/.bin/electron"
  )
  for cand in "${candidates[@]}"; do
    if [[ -n "$cand" && -x "$cand" ]]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  if command -v electron >/dev/null 2>&1; then
    command -v electron
    return 0
  fi
  return 1
}

resolve_writable_tmp_dir() {
  local cand
  for cand in "${MERIDIAN_TMP_DIR:-}" "${TMPDIR:-}" "/dev/shm" "/tmp"; do
    if [[ -n "$cand" && -d "$cand" && -w "$cand" ]]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done
  return 1
}

verify_production_bundles() {
  if [[ -z "${TMPDIR:-}" || ! -w "${TMPDIR}" ]]; then
    local _d
    for _d in "${MERIDIAN_TMP_DIR:-}" /dev/shm /tmp; do
      if [[ -n "$_d" && -d "$_d" && -w "$_d" ]]; then export TMPDIR="$_d"; break; fi
    done
  fi
  node --input-type=module - "$ROOT_DIR" <<'NODE_EOF'
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const rootDir = process.argv[2];
const missing = [];
const vm=await import('node:vm');const fu=await import('node:crypto');const dE=await import('acorn');const az=await import('css-tree');const fv=await import('parse5');
const cd=(globalThis.__meridianJsAnalysisCache??=new Map());function aG(aI,aO){if(!aI||typeof aI!=='object')return;if(aI.type==='Identifier'&&typeof aI.name==='string')aO.add(aI.name);else if(aI.type==='ObjectPattern'){
for(const p of aI.properties??[])aG(p.type==='RestElement'?p.argument:p.value,aO);}else if(aI.type==='ArrayPattern'){for(const el of aI.elements??[])if(el)aG(el,aO);}else if(aI.type==='RestElement')aG(aI.argument,aO);
else if(aI.type==='AssignmentPattern')aG(aI.left,aO);}function bb(n){if(!n||typeof n!=='object')return null;if(n.type==='Identifier'&&typeof n.name==='string')return n.name;
if(n.type==='Literal'&&typeof n.value==='string')return n.value;return null;}function ce(n){if(!n||typeof n!=='object')return null;if(n.type==='Literal'&&typeof n.value==='string')return n.value;
if(n.type==='TemplateLiteral'&&n.expressions.length===0&&n.quasis.length===1&&typeof n.quasis[0].value?.cooked==='string'){return n.quasis[0].value.cooked;}return null;}function cI(s){return typeof s==='string'&&s.charCodeAt(0)===0xfeff?s.slice(1):s;}function cJ(attrs){let importType=null,badAttr=false;for(const a of attrs??[]){const k=bb(a?.key);const v=ce(a?.value);
if(k==='type'){if(v==='json')importType='json';else badAttr=true;}else badAttr=true;}return{importType,badAttr};}function fj(sc,k){for(let c=sc;c;c=c.p)if(c.m.has(k))return c.m.get(k);return undefined;}function cf(sc,k,v,fm,cd){for(let c=sc;c;c=c.p){if(c.m.has(k)){if(c.f!==fm)return;const fo=c.m.get(k);
if(cd===0)c.m.set(k,v);else if(fo?.k!=='req')c.m.set(k,{k:'dyn'});return;}}if(sc&&cd===0)sc.m.set(k,v);}function fk(fw,rv,sc,fm,cd){const ks=[];let fh=fw;while(fh?.type==='MemberExpression'){
const pk=fh.computed?_j(fh.property,sc):bb(fh.property);ks.unshift(pk);fh=fh.object;}if(fh?.type!=='Identifier'||!ks.length)return;for(let c=sc;c;c=c.p){if(c.m.has(fh.name)){if(c.f!==fm)return;
const ro=c.m.get(fh.name);if(ro?.k!=='obj')return;if(cd>0||ks.some((x)=>x===null)){ro.props.push({dyn:true});return;}let t=ro;for(let i=0;i<ks.length-1;i+=1){let fl=null;
for(const p of t.props){if(p.dyn)fl=null;else if(p.key===ks[i])fl=p.val;}if(fl?.k!=='obj')return;t=fl;}t.props.push({key:ks[ks.length-1],val:rv});return;}}}function fx(n){
return(n?.type==='Identifier'&&n.name==='undefined')||(n?.type==='UnaryExpression'&&n.operator==='void');}function fy(n){return n?.type==='Literal'||n?.type==='TemplateLiteral'||(n?.type==='UnaryExpression'&&n.operator!=='void')||n?.type==='BinaryExpression'||n?.type==='UpdateExpression';}function _a(n,sc,d=0){if(!n||typeof n!=='object'||d>8)return{k:'dyn'};if(n.type==='Identifier'){const b=fj(sc,n.name);
if(b!==undefined)return b;return n.name==='undefined'?{k:'undef'}:{k:'dyn'};}if(n.type==='MemberExpression'){const ov=_a(n.object,sc,d+1);const pk=n.computed?_j(n.property,sc):bb(n.property);
if(ov?.k==='obj'&&pk!==null){let fl={k:'undef'};for(const p of ov.props){if(p.dyn)fl={k:'dyn'};else if(p.key===pk)fl=p.val?.k==='del'?{k:'undef'}:p.val;}return fl;}}if(fx(n))return{k:'undef'};const sl=ce(n);if(sl!==null)return{k:'str',v:sl};if(fy(n))return{k:'prim'};
if(n.type==='ArrayExpression'||n.type==='FunctionExpression'||n.type==='ArrowFunctionExpression')return{k:'nonwith'};if(n.type==='ObjectExpression'){const props=[];for(const p of n.properties??[]){if(p?.type==='SpreadElement'){
const sv=_a(p.argument,sc,d+1);if(sv.k==='obj'){for(const sp of sv.props){if(sp.val?.k!=='del')props.push(sp);}}else if(sv.k==='undef'||sv.k==='prim')continue;else props.push({dyn:true});}else if(p?.type==='Property'){let pk=null;
if(p.computed){const kv=_a(p.key,sc,d+1);if(kv.k==='str')pk=kv.v;}else pk=bb(p.key);if(pk===null)props.push({dyn:true});else props.push({key:pk,val:_a(p.value,sc,d+1)});}}return{k:'obj',props};}return{k:'dyn'};}function _j(n,sc){const v=_a(n,sc);return v.k==='str'?v.v:null;}function fz(dF,fA){if(!dF)return{importType:null,badAttr:false};const bu=_a(dF,fA);
if(bu.k==='undef'||bu.k==='nonwith')return{importType:null,badAttr:false};if(bu.k==='prim'||bu.k==='str')return{importType:null,badAttr:true};if(bu.k!=='obj')return{importType:'dynamic',badAttr:false};let a2=undefined,cK=false;for(const it of bu.props){
if(it.dyn){cK=true;a2=undefined;}else if(it.key==='with'){a2=it.val?.k==='del'?undefined:it.val;cK=false;}}if(a2===undefined)return{importType:cK?'dynamic':null,badAttr:false};
if(a2.k==='undef'||a2.k==='nonwith')return{importType:null,badAttr:false};if(a2.k==='prim'||a2.k==='str')return{importType:null,badAttr:true};if(a2.k!=='obj')return{importType:'dynamic',badAttr:false};let importType=null,bM=false,dG=false,dH=false;
for(const it of a2.props){if(it.dyn){dH=true;importType=null;bM=false;continue;}if(it.key==='type'){const tv=it.val;if(tv?.k==='del'){importType=null;bM=false;}else if(tv.k==='str'){importType=tv.v;bM=tv.v!=='json';}else if(tv.k==='undef'||tv.k==='prim'||tv.k==='obj'||tv.k==='nonwith'){importType=null;bM=true;}else{importType='dynamic';bM=false;}}else if(it.val?.k!=='del')dG=true;}return{importType:importType??(dH?'dynamic':null),badAttr:dG||bM};}function _b(n,u=0,o=null,l=0,s=0,c=0,a=new Set()){if(!n||typeof n!=='object')return false;
if(n.type==='FunctionDeclaration'||n.type==='FunctionExpression'||n.type==='ArrowFunctionExpression')return false;if(n.type==='ReturnStatement')return true;if(n.type==='ThrowStatement')return c===0;
if(n.type==='BreakStatement')return n.label?.name?!a.has(n.label.name):(l===0&&s===0);if(n.type==='ContinueStatement')return u?(Boolean(n.label?.name)&&n.label.name!==o&&!a.has(n.label.name)):(n.label?.name?!a.has(n.label.name):l===0);
if(n.type==='LabeledStatement'){const b=new Set(a);if(n.label?.name)b.add(n.label.name);return _b(n.body,u,o,l,s,c,b);}if(n.type==='IfStatement'&&n.test?.type==='Literal')return _b(n.test.value?n.consequent:n.alternate,u,o,l,s,c,a);
if(n.type==='TryStatement')return _b(n.block,u,o,l,s,n.handler?c+1:c,a)||_b(n.handler,u,o,l,s,c,a)||_b(n.finalizer,u,o,l,s,c,a);if(n.type==='ForStatement'||n.type==='WhileStatement'){if(n.test?.type==='Literal'&&!n.test.value)return _b(n.init,u,o,l,s,c,a);return _b(n.init,u,o,l,s,c,a)||_b(n.body,u,o,l+1,s,c,a);}if(n.type==='DoWhileStatement'||n.type==='ForInStatement'||n.type==='ForOfStatement')return _b(n.body,u,o,l+1,s,c,a);
if(n.type==='SwitchStatement'){for(const x of n.cases??[])for(const y of x.consequent??[])if(_b(y,u,o,l,s+1,c,a))return true;return false;}for(const k of Object.keys(n)){if(k==='loc'||k==='range'||k==='start'||k==='end')continue;const v=n[k];
if(Array.isArray(v)){for(const x of v)if(_b(x,u,o,l,s,c,a))return true;}else if(v&&typeof v.type==='string'&&_b(v,u,o,l,s,c,a))return true;}return false;}const fi=(n)=>_b(n,0);
function cL(bN,aO){if(!bN||typeof bN!=='object')return;for(const cM of Array.isArray(bN.body)?bN.body:[]){if(cM?.type==='FunctionDeclaration'&&cM.id?.name)aO.add(cM.id.name);}const cN=(aa)=>{if(!aa||typeof aa!=='object')return;
if(aa.type==='FunctionDeclaration'||aa.type==='FunctionExpression'||aa.type==='ArrowFunctionExpression')return;if(aa.type==='VariableDeclaration'&&aa.kind==='var'){for(const d of aa.declarations??[])aG(d.id,aO);}for(const k of Object.keys(aa)){if(k==='loc'||k==='range'||k==='start'||k==='end')continue;const v=aa[k];
if(Array.isArray(v)){for(const c of v)if(c&&typeof c.type==='string')cN(c);}else if(v&&typeof v.type==='string')cN(v);}};cN(bN);}function bO(cO,aO){for(const s of cO??[]){if(!s||typeof s!=='object')continue;
if(s.type==='VariableDeclaration'&&s.kind!=='var'){for(const d of s.declarations??[])aG(d.id,aO);}else if((s.type==='ClassDeclaration'||s.type==='FunctionDeclaration')&&s.id?.name){aO.add(s.id.name);}}}function dI(aP,aD){const fB=aD==='module';const aK=aD==='cjs';const esmSpecs=[];const cjsRequireSpecs=[];
const cjsResolveSpecs=[];const importBindings=new Map();const localExportMap=new Map();const reExportMap=new Map();const starExports=[];const requiredImports=[];let hasTopLevelAwait=false;if(fB){const cP=(n)=>{
if(!n||typeof n!=='object'||hasTopLevelAwait)return;if(n.type==='FunctionDeclaration'||n.type==='FunctionExpression'||n.type==='ArrowFunctionExpression')return;if(n.type==='AwaitExpression'||(n.type==='ForOfStatement'&&n.await===true)){hasTopLevelAwait=true;return;}for(const k of Object.keys(n)){if(k==='loc'||k==='range'||k==='start'||k==='end')continue;const v=n[k];
if(Array.isArray(v)){for(const c of v)if(c&&typeof c.type==='string')cP(c);}else if(v&&typeof v.type==='string')cP(v);}};cP(aP);for(const au of aP.body??[]){if(!au||typeof au!=='object')continue;
if(au.type==='ImportDeclaration'&&typeof au.source?.value==='string'){const spec=au.source.value;const{importType,badAttr}=cJ(au.attributes);esmSpecs.push({spec,importType,badAttr,isStatic:true});
for(const sp of au.specifiers??[]){if(sp.type==='ImportDefaultSpecifier'){if(sp.local?.name)importBindings.set(sp.local.name,{spec,importedName:'default'});requiredImports.push({spec,importedName:'default'});}else if(sp.type==='ImportSpecifier'){const bm=bb(sp.imported);
if(bm!==null){if(sp.local?.name)importBindings.set(sp.local.name,{spec,importedName:bm});requiredImports.push({spec,importedName:bm});}}}}else if(au.type==='ExportDefaultDeclaration'){const d=au.declaration;
if((d?.type==='FunctionDeclaration'||d?.type==='ClassDeclaration')&&d.id?.name)localExportMap.set('default',d.id.name);else localExportMap.set('default','*default*');}else if(au.type==='ExportNamedDeclaration'){
if(typeof au.source?.value==='string'){const spec=au.source.value;const{importType,badAttr}=cJ(au.attributes);esmSpecs.push({spec,importType,badAttr,isStatic:true});for(const sp of au.specifiers??[]){
if(sp.type==='ExportSpecifier'){const bm=bb(sp.local);const a3=bb(sp.exported);if(bm!==null&&a3!==null){reExportMap.set(a3,{spec,importedName:bm});requiredImports.push({spec,importedName:bm});}}}}else{for(const sp of au.specifiers??[]){if(sp.type==='ExportSpecifier'){const dJ=bb(sp.local);const a3=bb(sp.exported);
if(dJ!==null&&a3!==null)localExportMap.set(a3,dJ);}}const bc=au.declaration;if(bc){if((bc.type==='FunctionDeclaration'||bc.type==='ClassDeclaration')&&bc.id?.name){
localExportMap.set(bc.id.name,bc.id.name);}else if(bc.type==='VariableDeclaration'){const dK=new Set();for(const d of bc.declarations??[])aG(d.id,dK);for(const n of dK)localExportMap.set(n,n);}}}}else if(au.type==='ExportAllDeclaration'&&typeof au.source?.value==='string'){const spec=au.source.value;
const{importType,badAttr}=cJ(au.attributes);esmSpecs.push({spec,importType,badAttr,isStatic:true});if(au.exported){const a3=bb(au.exported);if(a3!==null)localExportMap.set(a3,`*ns*:${a3}`);}else{starExports.push(spec);}}}}const cg=aK?aP.body?.[0]?.expression?.body:null;const ai=(aa,fC,dL,ae,sc,fD)=>{if(!aa||typeof aa!=='object')return;
let ad=fC,af=dL,ab=sc,ag=fD;const fE=(cO)=>{const s=new Set();bO(cO,s);if(s.size){ab={m:new Map(),p:ab,f:af};for(const x of s)ab.m.set(x,{k:'dyn'});}return s;};if(aa.type==='SwitchStatement'){if(aa.discriminant)ai(aa.discriminant,ad,af,ae,ab,ag);const s=new Set();
for(const bP of aa.cases??[])bO(bP.consequent,s);if(s.size){ab={m:new Map(),p:ab,f:af};for(const x of s)ab.m.set(x,{k:'dyn'});}if(aK&&!ad&&s.has('require'))ad=true;for(const bP of aa.cases??[]){if(bP.test)ai(bP.test,ad,af,ae+1,ab,ag);let aQ=ae+1;
for(const st of bP.consequent??[]){ai(st,ad,af,aQ,ab,ag);if(fi(st))aQ+=1;}}return;}if(aa===aP){ab={m:new Map(),p:null,f:0};ag=ab;const vs=new Set();cL(aP,vs);bO(aP.body,vs);
for(const x of vs)ab.m.set(x,{k:'dyn'});let aQ=ae;for(const st of aP.body??[]){ai(st,ad,af,aQ,ab,ag);if(fi(st))aQ+=1;}return;}else if(aa===cg){ab={m:new Map(),p:null,f:0};ag=ab;if(aK)ab.m.set('require',{k:'req'});
const vs=new Set();cL(cg,vs);for(const x of vs){if(x!=='require')ab.m.set(x,{k:'dyn'});}for(const fr of cg.body??[]){if(fr?.type==='FunctionDeclaration'&&fr.id?.name==='require')ab.m.set('require',{k:'dyn'});}const ls=new Set();bO(cg.body,ls);for(const x of ls)ab.m.set(x,{k:'dyn'});if(aK&&ls.has('require'))ad=true;let aQ=ae;
for(const st of cg.body??[]){ai(st,ad,af,aQ,ab,ag);if(fi(st))aQ+=1;}return;}else if(aa.type==='FunctionDeclaration'||aa.type==='FunctionExpression'||aa.type==='ArrowFunctionExpression'){
af=dL+1;ab={m:new Map(),p:ab,f:af};ag=ab;const s=new Set();if(aa.id?.name)s.add(aa.id.name);for(const p of aa.params??[])aG(p,s);if(aa.body)cL(aa.body,s);if(aa.body?.type==='BlockStatement')bO(aa.body.body,s);
for(const x of s)ab.m.set(x,{k:'dyn'});if(aK&&!ad&&s.has('require'))ad=true;for(const p of aa.params??[])ai(p,ad,af,0,ab,ag);if(aa.body){if(aa.body.type==='BlockStatement'){
let aQ=0;for(const st of aa.body.body??[]){ai(st,ad,af,aQ,ab,ag);if(fi(st))aQ+=1;}}else ai(aa.body,ad,af,0,ab,ag);}return;}else if(aa.type==='BlockStatement'){const s=fE(aa.body);if(aK&&!ad&&s.has('require'))ad=true;let aQ=ae;
for(const st of aa.body??[]){ai(st,ad,af,aQ,ab,ag);if(fi(st))aQ+=1;}return;}else if(aa.type==='ForStatement'||aa.type==='ForInStatement'||aa.type==='ForOfStatement'){
const init=aa.init??aa.left;if(init?.type==='VariableDeclaration'&&init.kind!=='var'){const s=new Set();for(const d of init.declarations??[])aG(d.id,s);if(s.size){ab={m:new Map(),p:ab,f:af};for(const x of s)ab.m.set(x,{k:'dyn'});}if(aK&&!ad&&s.has('require'))ad=true;}}else if(aa.type==='CatchClause'&&aa.param){const s=new Set();aG(aa.param,s);
if(s.size){ab={m:new Map(),p:ab,f:af};for(const x of s)ab.m.set(x,{k:'dyn'});}if(aK&&!ad&&s.has('require'))ad=true;}if(aa.type==='AssignmentPattern'){if(aa.left)ai(aa.left,ad,af,ae,ab,ag);if(aa.right)ai(aa.right,ad,af,ae+1,ab,ag);
return;}if(aa.type==='TryStatement'){if(aa.block)ai(aa.block,ad,af,ae,ab,ag);if(aa.handler)ai(aa.handler,ad,af,ae+1,ab,ag);if(aa.finalizer)ai(aa.finalizer,ad,af,ae,ab,ag);return;}if(aa.type==='VariableDeclaration'){const cQ=aa.kind==='var'?ag:ab;for(const d of aa.declarations??[]){
const iv=d.init?_a(d.init,ab):null;if(d.init)ai(d.init,ad,af,ae,ab,ag);if(d.id)ai(d.id,ad,af,ae,ab,ag);if(d.id?.type==='Identifier'&&cQ){if(d.init){if(ae===0)cQ.m.set(d.id.name,iv);
else if(cQ.m.get(d.id.name)?.k!=='req')cQ.m.set(d.id.name,{k:'dyn'});}else if(aa.kind!=='var')cQ.m.set(d.id.name,{k:'undef'});}else if(d.init!==null&&cQ){const aR=new Set();aG(d.id,aR);
for(const x of aR){if(ae===0||cQ.m.get(x)?.k!=='req')cQ.m.set(x,{k:'dyn'});}}}return;}if(aa.type==='IfStatement'){ai(aa.test,ad,af,ae,ab,ag);if(aa.test?.type==='Literal'){
if(aa.test.value){ai(aa.consequent,ad,af,ae,ab,ag);if(aa.alternate)ai(aa.alternate,ad,af,ae+1,ab,ag);}else{ai(aa.consequent,ad,af,ae+1,ab,ag);if(aa.alternate)ai(aa.alternate,ad,af,ae,ab,ag);}}else{const fF=fj(ab,'require');ai(aa.consequent,ad,af,ae+1,ab,ag);if(aa.alternate)ai(aa.alternate,ad,af,ae+1,ab,ag);
if(aK&&af===0&&ae===0&&!ad&&fF?.k==='req'&&aa.alternate){const fg=(n)=>{if(!n||typeof n!=='object')return false;if(n.type==='BlockStatement')return(n.body??[]).some(fg);
if(n.type==='ExpressionStatement'&&n.expression?.type==='AssignmentExpression'&&n.expression.operator==='='&&n.expression.left?.type==='Identifier'&&n.expression.left.name==='require')return true;
return false;};if(fg(aa.consequent)&&fg(aa.alternate))cf(ab,'require',{k:'dyn'},0,0);}}return;}if(aa.type==='ConditionalExpression'){ai(aa.test,ad,af,ae,ab,ag);ai(aa.consequent,ad,af,ae+1,ab,ag);
ai(aa.alternate,ad,af,ae+1,ab,ag);return;}if(aa.type==='LogicalExpression'){ai(aa.left,ad,af,ae,ab,ag);ai(aa.right,ad,af,ae+1,ab,ag);return;}if(aa.type==='LabeledStatement'){if(aa.body){if(aa.body.type==='ForStatement')aa.body.__lbl=aa.label?.name??null;ai(aa.body,ad,af,ae,ab,ag);}return;}if(aa.type==='ForStatement'){if(aa.init)ai(aa.init,ad,af,ae,ab,ag);if(aa.test)ai(aa.test,ad,af,ae,ab,ag);
const _k=aa.test?.type==='Literal'&&!aa.test.value;const cR=aa.test===null||(aa.test?.type==='Literal'&&Boolean(aa.test.value));const _c=_k?ae+1:(cR?ae:ae+1);ai(aa.body,ad,af,_c,ab,ag);const _e=_c>0||_b(aa.body,1,aa.__lbl??null)?ae+1:ae;if(aa.update)ai(aa.update,ad,af,_e,ab,ag);return;}if(aa.type==='WhileStatement'){ai(aa.test,ad,af,ae,ab,ag);const cR=aa.test?.type==='Literal'&&Boolean(aa.test.value);
ai(aa.body,ad,af,cR?ae:ae+1,ab,ag);return;}if(aa.type==='DoWhileStatement'){ai(aa.body,ad,af,ae,ab,ag);if(aa.test)ai(aa.test,ad,af,_b(aa.body)?ae+1:ae,ab,ag);return;}if(aa.type==='ForInStatement'||aa.type==='ForOfStatement'){ai(aa.right,ad,af,ae,ab,ag);const r=aa.right;
const dN=(r?.type==='ArrayExpression'&&r.elements.length===0)||(aa.type==='ForInStatement'&&r?.type==='ObjectExpression'&&r.properties.length===0)||(r?.type==='Literal'&&(r.value===''||r.value===null));
const dO=(r?.type==='ArrayExpression'&&r.elements.length>0)||(r?.type==='Literal'&&typeof r.value==='string'&&r.value.length>0);ai(aa.left,ad,af,dN?ae+1:ae,ab,ag);const aR=new Set();
if(aa.left?.type==='VariableDeclaration'){for(const d of aa.left.declarations??[])aG(d.id,aR);}else aG(aa.left,aR);if(!dN)for(const x of aR)cf(ab,x,{k:'dyn'},af,dO?ae:ae+1);ai(aa.body,ad,af,dO?ae:ae+1,ab,ag);
return;}if(aa.type==='AssignmentExpression'){const rv=aa.operator==='='?_a(aa.right,ab):null;if(aa.right)ai(aa.right,ad,af,ae,ab,ag);if(aa.left)ai(aa.left,ad,af,ae,ab,ag);if(aa.left?.type==='MemberExpression'){
if(aa.operator==='=')fk(aa.left,rv,ab,af,ae);else fk(aa.left,{k:'dyn'},ab,af,ae+1);return;}const aR=new Set();aG(aa.left,aR);if(aa.operator==='='&&aa.left?.type==='Identifier'){cf(ab,aa.left.name,rv,af,ae);
}else if(aa.operator==='||='||aa.operator==='??='){for(const x of aR){if(fj(ab,x)?.k!=='req')cf(ab,x,{k:'dyn'},af,ae+1);}}else{for(const x of aR)cf(ab,x,{k:'dyn'},af,ae);}return;}if(aa.type==='UpdateExpression'){if(aa.argument?.type==='Identifier')cf(ab,aa.argument.name,{k:'dyn'},af,ae);
else if(aa.argument?.type==='MemberExpression')fk(aa.argument,{k:'dyn'},ab,af,ae+1);return;}if(aa.type==='UnaryExpression'&&aa.operator==='delete'&&aa.argument?.type==='MemberExpression'){
fk(aa.argument,{k:'del'},ab,af,ae);return;}if(aa.type==='ImportExpression'&&aa.source){const bd=_j(aa.source,ab);if(bd!==null){const{importType,badAttr}=fz(aa.options,ab);esmSpecs.push({spec:bd,importType,badAttr,isStatic:false});}}else if(aK&&aa.type==='CallExpression'&&Array.isArray(aa.arguments)&&aa.arguments.length>=1){
const callee=aa.callee;if(callee?.type==='Identifier'&&fj(ab,callee.name)?.k==='req'){const bd=_j(aa.arguments[0],ab);if(bd!==null)cjsRequireSpecs.push(bd);}else if(callee?.type==='MemberExpression'&&!callee.computed&&callee.object?.type==='Identifier'&&fj(ab,callee.object.name)?.k==='req'&&callee.property?.type==='Identifier'&&callee.property.name==='resolve'){
const bd=_j(aa.arguments[0],ab);if(bd!==null)cjsResolveSpecs.push(bd);}}for(const key of Object.keys(aa)){if(key==='loc'||key==='range'||key==='start'||key==='end')continue;const val=aa[key];
if(Array.isArray(val)){for(const c of val)if(c&&typeof c.type==='string')ai(c,ad,af,ae,ab,ag);}else if(val&&typeof val.type==='string'){ai(val,ad,af,ae,ab,ag);}}};const _f={m:new Map(),p:null};
ai(cg??aP,false,0,0,_f,_f);return{esmSpecs,cjsRequireSpecs,cjsResolveSpecs,importBindings,localExportMap,reExportMap,starExports,requiredImports,hasTopLevelAwait};}function bn(aH,aD){const dP=`${aD}:${aH}`;const dQ=cd.get(dP);if(dQ!==undefined)return dQ;let valid=false;let bv={
esmSpecs:[],cjsRequireSpecs:[],cjsResolveSpecs:[],importBindings:new Map(),localExportMap:new Map(),reExportMap:new Map(),starExports:[],requiredImports:[],hasTopLevelAwait:false,};try{if(aD==='cjs'){
const dR=aH.startsWith('#!')?aH.replace(/^#![^\r\n]*/,''):aH;const aP=dE.parse(`(function (exports, require, module, __filename, __dirname) {${dR}\n})`,{ecmaVersion:'latest',sourceType:'script',});vm.compileFunction(dR,['exports','require','module','__filename','__dirname']);bv=dI(aP,'cjs');
}else{const aP=dE.parse(aH,{ecmaVersion:'latest',sourceType:aD==='module'?'module':'script',allowHashBang:true,});if(aD==='classic')new vm.Script(aH);else if(typeof vm.SourceTextModule==='function')new vm.SourceTextModule(aH);
bv=dI(aP,aD);}valid=true;}catch{valid=false;const fG=/(?:^|[^.\w$])(import|from|require(?:\s*\.\s*resolve)?)\s*\(?\s*(['"])([^'"]+)\2/g;let m;while((m=fG.exec(aH))!==null){if(aD==='cjs'&&m[1].startsWith('require')){
if(m[1].includes('resolve'))bv.cjsResolveSpecs.push(m[3]);else bv.cjsRequireSpecs.push(m[3]);}else bv.esmSpecs.push({spec:m[3],importType:null,badAttr:false});}}const dS={valid,...bv};if(cd.size>512)cd.clear();cd.set(dP,dS);return dS;}function bQ(moduleId,bo,ci,bw,bR=new Set()){const be=`${moduleId}::${bo}`;if(bR.has(be))return{status:'circular'};
bR.add(be);const a4=ci.get(moduleId);if(!a4||!a4.valid)return{status:'opaque'};if(a4.localExportMap.has(bo)){const cS=a4.localExportMap.get(bo);if(a4.importBindings.has(cS)){const cT=a4.importBindings.get(cS);
const av=bw(moduleId,cT.spec);if(av.kind==='opaque')return{status:'opaque'};if(av.kind==='json')return cT.importedName==='default'?{status:'found',binding:`${av.moduleId}::json::default`}:{status:'not_found'};
return bQ(av.moduleId,cT.importedName,ci,bw,bR);}return{status:'found',binding:`${moduleId}::local::${cS}`};}if(a4.reExportMap.has(bo)){const{spec,importedName}=a4.reExportMap.get(bo);const av=bw(moduleId,spec);
if(av.kind==='opaque')return{status:'opaque'};if(av.kind==='json')return importedName==='default'?{status:'found',binding:`${av.moduleId}::json::default`}:{status:'not_found'};
return bQ(av.moduleId,importedName,ci,bw,bR);}if(bo==='default')return{status:'not_found'};let bS=null;let cU=false;for(const fH of a4.starExports){const av=bw(moduleId,fH);if(av.kind==='json')continue;if(av.kind==='opaque'){cU=true;continue;}const r=bQ(av.moduleId,bo,ci,bw,new Set(bR));if(r.status==='ambiguous')return r;if(r.status==='opaque'){cU=true;
continue;}if(r.status==='found'){if(bS!==null&&bS!==r.binding)return{status:'ambiguous'};bS=r.binding;}}if(bS!==null)return{status:'found',binding:bS};if(cU)return{status:'opaque'};return{status:'not_found'};}function bx(cV){try{return fs.statSync(cV).isFile();}catch{return false;}}function cW(cV){try{const st=fs.statSync(cV);return st.isFile()&&st.size>0;}catch{return false;}}function by(relPath){const aX=path.resolve(rootDir,relPath);if(!cW(aX)){missing.push(relPath);return false;}return true;}function cX(relPath){if(!by(relPath))return false;const aX=path.resolve(rootDir,relPath);try{
JSON.parse(cI(fs.readFileSync(aX,'utf8')));return true;}catch{missing.push(`${relPath} (JSON syntax error)`);return false;}}function cY(fI){let aL=path.dirname(fI);const dT=path.resolve(rootDir);let bT=null;
while(aL===dT||aL.startsWith(dT+path.sep)){const pj=path.join(aL,'package.json');if(bx(pj)){const fJ=path.relative(rootDir,pj).split(path.sep).join('/');try{const dU=JSON.parse(cI(fs.readFileSync(pj,'utf8')));
if(bT===null){if(dU?.type==='module')bT='module';else if(dU?.type==='commonjs')bT='cjs';else bT='auto';}}catch{missing.push(`${fJ} (invalid package.json)`);return'invalid';}}const dV=path.dirname(aL);if(dV===aL)break;aL=dV;}return bT??'auto';}const bz=path.resolve(rootDir,'dist-electron');const ft=path.resolve(rootDir,'dist');
const fK=path.resolve(rootDir,'src/dsh-plugin/zero-tool-guard.mjs');const fL=path.resolve(rootDir,'package.json');const dM=(p)=>p===bz||p.startsWith(bz+path.sep)||p===ft||p.startsWith(ft+path.sep)||p===fK||p===fL;const bU=new Map();
const cj=new Map();const dW=[];const cZ=[];function c0(fM,spec){if(!spec||!/^(?:\.\.?\/|file:)/i.test(spec))return null;try{const u=new URL(spec,fM);if(u.protocol!=='file:')return null;
if(u.pathname.endsWith('/'))return{absTarget:null,urlHref:u.href,dirImport:true};const absTarget=path.resolve(fileURLToPath(u));if(!dM(absTarget))return{absTarget:null,urlHref:u.href,outOfApp:true};
return{absTarget,urlHref:u.href};}catch{return null;}}function dX(fN,spec,callerRel='dist-electron'){if(!spec||!/^\.\.?(?:\/|$)/.test(spec))return null;const an=path.resolve(path.dirname(fN),spec);
if(!dM(an)){missing.push(`${callerRel} (require outside packaged app payload: '${spec}')`);return null;}cY(an);const dY=(ck)=>{if(bx(ck))return ck;for(const dZ of['.js','.json','.node']){if(bx(ck+dZ))return ck+dZ;}return null;};const d0=(aL)=>{for(const ac of['index.js','index.json','index.node']){const _g=path.join(aL,ac);
if(bx(_g))return _g;}return null;};const d1=(aL)=>{const c3=path.join(aL,'package.json');if(bx(c3)){try{const c4=JSON.parse(cI(fs.readFileSync(c3,'utf8')));if(typeof c4?.main==='string'&&c4.main.trim()){
const pm=path.resolve(aL,c4.main);if(pm.startsWith(bz+path.sep)){const d2=dY(pm)??d0(pm);if(d2)return d2;}}}catch{missing.push(`${path.relative(rootDir,c3).split(path.sep).join('/')} (invalid package.json)`);return null;}}return d0(aL);};if(spec.endsWith('/')){const d3=d1(an);
if(!d3){missing.push(`${path.relative(rootDir,an).split(path.sep).join('/')}/`);return null;}return d3;}return dY(an)??d1(an)??an;}function d4(fO,spec){const ah=c0(fO,spec);if(!ah||!ah.absTarget)return{kind:'opaque'};
if(/\.json$/i.test(ah.absTarget))return cW(ah.absTarget)?{kind:'json',moduleId:ah.urlHref}:{kind:'opaque'};if(!/\.(?:m?js)$/i.test(ah.absTarget))return{kind:'opaque'};const aY=cj.get(ah.urlHref);
if(!aY||!aY.valid)return{kind:'opaque'};return{kind:'esm',moduleId:ah.urlHref};}function fP(bV,aw,an,targetUrlHref,outOfApp=false){if(outOfApp){missing.push(`${bV} (import outside packaged app payload: '${aw.spec}')`);return;}if(!an){missing.push(`${bV} (ERR_UNSUPPORTED_DIR_IMPORT: '${aw.spec}')`);return;}const aS=path.relative(rootDir,an).split(path.sep).join('/');
if(aw.badAttr){missing.push(`${bV} (unsupported import attribute for '${aw.spec}')`);return;}if(/\.json$/i.test(an)){if(aw.importType!=='json'&&aw.importType!=='dynamic'){missing.push(`${bV} (missing type: "json" import attribute for '${aw.spec}')`);return;}cX(aS);return;}if(aw.importType==='json'){missing.push(`${bV} (invalid type: "json" import attribute for '${aw.spec}')`);return;}if(/\.cjs$/i.test(an))aB(aS,'cjs');else if(/\.mjs$/i.test(an))aB(aS,'module',targetUrlHref);
else if(/\.js$/i.test(an))aB(aS,cY(an),targetUrlHref);else{missing.push(`${bV} (unsupported ESM file extension: '${aw.spec}')`);}}function fQ(callerRel,an){const aS=path.relative(rootDir,an).split(path.sep).join('/');if(/\.json$/i.test(an))cX(aS);
else if(/\.node$/i.test(an))by(aS);else if(/\.mjs$/i.test(an)){aB(aS,'module');cZ.push({callerRel,targetUrlHref:pathToFileURL(an).href});}else if(/\.cjs$/i.test(an))aB(aS,'cjs');
else if(/\.js$/i.test(an)){const pm=cY(an);aB(aS,pm);cZ.push({callerRel,targetUrlHref:pathToFileURL(an).href});}else aB(aS,'cjs');}function aB(relPath,aD,fR){if(aD==='invalid')return false;if(!by(relPath))return false;
const aX=path.resolve(rootDir,relPath);const moduleUrlHref=fR??pathToFileURL(aX).href;const be=`${aD}:${moduleUrlHref}`;if(bU.has(be))return bU.get(be);bU.set(be,true);let cl;try{cl=fs.readFileSync(aX,'utf8');}catch{missing.push(relPath);
bU.set(be,false);return false;}let bW=aD;let a5;if(aD==='auto'){const c5=bn(cl,'cjs');if(c5.valid){bW='cjs';a5=c5;}else{const d5=bn(cl,'module');if(d5.valid){bW='module';a5=d5;}else{bW='cjs';a5=c5;}}}else{a5=bn(cl,aD);}const{valid,esmSpecs,cjsRequireSpecs,cjsResolveSpecs,requiredImports}=a5;if(!valid){
missing.push(`${relPath} (JavaScript syntax error)`);bU.set(be,false);}if(bW==='module'&&(aX.startsWith(bz+path.sep)||aX===fK)){cj.set(moduleUrlHref,a5);}if(aX.startsWith(bz+path.sep)||aX===fK){for(const aw of esmSpecs){const ah=c0(moduleUrlHref,aw.spec);
if(ah)fP(relPath,aw,ah.absTarget,ah.urlHref,Boolean(ah.outOfApp));}for(const spec of cjsRequireSpecs){const an=dX(aX,spec,relPath);if(an)fQ(relPath,an);}for(const spec of cjsResolveSpecs){const an=dX(aX,spec,relPath);if(an&&!bx(an)){
missing.push(path.relative(rootDir,an).split(path.sep).join('/'));}}if(bW==='module'&&valid){dW.push({relPath,moduleUrlHref,requiredImports});}}return valid;}by('dist/index.html');aB('dist-electron/electron/main.js','module');aB('dist-electron/electron/preload.cjs','cjs');
aB('dist-electron/core/ledger-worker.js','module');aB('dist-electron/core/dsh-runner.js','module');aB('src/dsh-plugin/zero-tool-guard.mjs','module');function d6(d7){const d8=path.resolve(rootDir,d7);
if(!fs.existsSync(d8))return;for(const a6 of fs.readdirSync(d8,{withFileTypes:true})){const cm=path.posix.join(d7,a6.name);if(a6.isDirectory())d6(cm);else if(a6.isFile()&&!a6.name.endsWith('.d.ts')&&!a6.name.endsWith('.d.mts')&&!a6.name.endsWith('.d.cts')){
if(a6.name.endsWith('.cts'))aB(cm.replace(/^src\//,'dist-electron/').replace(/\.cts$/,'.cjs'),'cjs');else if(a6.name.endsWith('.mts'))aB(cm.replace(/^src\//,'dist-electron/').replace(/\.mts$/,'.mjs'),'module');
else if(a6.name.endsWith('.ts'))aB(cm.replace(/^src\//,'dist-electron/').replace(/\.ts$/,'.js'),'module');}}}for(const fS of['src/electron','src/core','src/bridges','src/shared'])d6(fS);
for(const{relPath,moduleUrlHref,requiredImports}of dW){for(const aE of requiredImports){const av=d4(moduleUrlHref,aE.spec);if(av.kind==='json'&&aE.importedName!=='default'){
missing.push(`${relPath} (ESM link error: '${aE.spec}' does not provide export '${aE.importedName}')`);}else if(av.kind==='esm'){const bp=bQ(av.moduleId,aE.importedName,cj,d4);
if(bp.status==='not_found'||bp.status==='ambiguous'||bp.status==='circular'){missing.push(`${relPath} (ESM link error: '${aE.spec}' does not provide export '${aE.importedName}')`);}}}}const d9=(cn,c6=new Set())=>{if(c6.has(cn))return false;c6.add(cn);const aY=cj.get(cn);if(!aY||!aY.valid)return false;
if(aY.hasTopLevelAwait)return true;for(const s of aY.esmSpecs){if(!s.isStatic)continue;const r=c0(cn,s.spec);if(r&&d9(r.urlHref,c6))return true;}return false;};for(const{callerRel,targetUrlHref}of cZ){if(d9(targetUrlHref)){
missing.push(`${callerRel} (ERR_REQUIRE_ASYNC_MODULE: cannot require() ES module with top-level await)`);}}const fT='http://www.w3.org/1999/xhtml';const bX=path.resolve(rootDir,'dist');const c7=path.join(bX,'index.html');if(fs.existsSync(c7)){
const _l=fs.readFileSync(c7,'utf8');const fU=fv.parse(_l,{scriptingEnabled:true});const ao=(s)=>String(s??'').replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g,'');const aj=(el,c8)=>{for(const c9 of el.attrs??[]){
if(!c9.prefix&&c9.name===c8)return c9.value;}return null;};const ak=(el,c8)=>aj(el,c8)!==null;const c_=[];const d_=(aa,d$,ea,eb)=>{const ec=Boolean(aa&&aa.tagName);
const fV=Boolean(ec&&aa.namespaceURI===fT);let c$=d$;let da=ea;let ed=eb;if(fV){aa.__parentHtmlEl=d$;aa.__inHead=ea||aa.tagName==='head';aa.__inMediaFallback=eb;c_.push(aa);c$=aa;if(aa.tagName==='head')da=true;
if(aa.tagName==='video'||aa.tagName==='audio'||aa.tagName==='canvas'){ed=true;}}else if(ec){c$=null;da=false;}for(const aM of aa?.childNodes??[]){d_(aM,c$,da,ed);}};d_(fU,null,false,false);const ee=pathToFileURL(c7);const ef=[];
const eg=[];let eh=false;let ei=ee;const fW=(ej)=>{for(const bY of ef){if(bY.length===0||bY.includes("'none'"))return false;let co=false;for(const at of bY){if(at==='*'){co=true;break;}if(at==="'self'"&&ej.protocol==='file:'){co=true;break;}if(/^[a-z][a-z0-9+.-]*:$/.test(at)&&ej.protocol.toLowerCase()===at){co=true;break;}}if(!co)return false;}return true;};const fX=(ek,bA)=>{const em=ak(ek,'nonce')?aj(ek,'nonce'):'';for(const en of eg){
const db=en.map((t)=>t.toLowerCase());if(db.length===0||db.includes("'none'"))return false;let dc=false;let cq=false;for(const at of en){const fY=at.toLowerCase();if(fY==="'strict-dynamic'"){cq=true;continue;}const eo=/^'nonce-([^']+)'$/i.exec(at);if(eo){cq=true;if(em&&em===eo[1]){dc=true;}continue;}const dd=/^'(sha256|sha384|sha512)-([^']+)'$/i.exec(at);if(dd){cq=true;const fZ=dd[1].toLowerCase();
const digest=fu.createHash(fZ).update(bA,'utf8').digest('base64');if(digest===dd[2]){dc=true;}}}if(dc)continue;if(!cq&&db.includes("'unsafe-inline'"))continue;return false;}return true;};const de=()=>ei;const ep=(cp)=>
cp===0||cp>0x10ffff||(cp>=0xd800&&cp<=0xdfff)
?'\ufffd'
:String.fromCodePoint(cp);const al=(df)=>{const s=String(df??'');if(!s.includes('\\'))return s;let aq='';let i=0;const n=s.length;while(i<n){if(s[i]!=='\\'){aq+=s[i];i+=1;continue;}if(i+1>=n){aq+='\ufffd';break;}const aT=s[i+1];if(aT==='\n'||aT==='\r'||aT==='\f'){aq+=s[i];i+=1;continue;}const bf=/^[0-9a-fA-F]{1,6}/.exec(s.slice(i+1,i+7));if(bf){const cp=f0(bf[0],16);aq+=ep(cp);i+=1+bf[0].length;
if(s[i]==='\r'&&s[i+1]==='\n')i+=2;else if(i<n&&/[\t\n\f\r ]/.test(s[i]))i+=1;continue;}aq+=aT;i+=2;}return aq;};const bZ=(df,eq=false)=>{const s=String(df??'');let aq='';let ac=0;const bB=s.length;while(ac<bB){
const c=s[ac];if(c==='"'||c==="'"){const q=c;aq+=c;ac+=1;while(ac<bB){if(s[ac]==='\\'&&ac+1<bB){aq+=s[ac]+s[ac+1];ac+=2;continue;}aq+=s[ac];if(s[ac]===q){ac+=1;break;}ac+=1;}continue;}if(c==='/'&&s[ac+1]==='*'){const end=s.indexOf('*/',ac+2);ac=end>=0?end+2:bB;aq+=' ';continue;}if(c==='\\'){if(ac+1>=bB){aq+='\ufffd';break;}const aT=s[ac+1];if(aT==='\n'||aT==='\r'||aT==='\f'){aq+=c;ac+=1;continue;}const bf=/^[0-9a-fA-F]{1,6}/.exec(s.slice(ac+1,ac+7));if(bf){const cp=f0(bf[0],16);const bq=ep(cp);if(eq){
if(/^[a-zA-Z_\u0080-\u{10ffff}]$/u.test(bq))aq+=bq;else if(/^[0-9-]$/.test(bq)&&/[a-zA-Z0-9_]$/.test(aq))aq+=bq;else if(cp<=0x1f||cp===0x7f||/^[0-9-]$/.test(bq))aq+='\\'+bf[0]+' ';else aq+='\\'+bq;}else{aq+=bq;}ac+=1+bf[0].length;if(s[ac]==='\r'&&s[ac+1]==='\n')ac+=2;else if(ac<bB&&/[\t\n\f\r ]/.test(s[ac]))ac+=1;continue;}if(eq&&!/[a-zA-Z0-9_-]/.test(aT)){aq+='\\'+aT;}else{aq+=aT;}ac+=2;continue;}aq+=c;ac+=1;}return aq;};const f1=new Set(['only','not','and','or','layer']);const cr=new Map([
['width','length'],['height','length'],['device-width','length'],['device-height','length'],['aspect-ratio','ratio'],['device-aspect-ratio','ratio'],['resolution','resolution'],['device-pixel-ratio','number'],['-webkit-device-pixel-ratio','number'],['color','integer'],['color-index','integer'],['monochrome','integer'],['horizontal-viewport-segments','integer'],['vertical-viewport-segments','integer'],['grid',new Set(['0','1'])],['-webkit-transform-3d',new Set(['0','1'])],['transform-3d',new Set(['0','1'])],['orientation',new Set(['portrait','landscape'])],['scan',new Set(['interlace','progressive'])],['update',new Set(['none','slow','fast'])],['overflow-block',new Set(['none','scroll','optional-paged','paged'])],['overflow-inline',new Set(['none','scroll'])],['color-gamut',new Set(['srgb','p3','rec2020'])],['dynamic-range',new Set(['standard','high'])],['video-dynamic-range',new Set(['standard','high'])],['pointer',new Set(['none','coarse','fine'])],['any-pointer',new Set(['none','coarse','fine'])],['hover',new Set(['none','hover'])],['any-hover',new Set(['none','hover'])],['prefers-color-scheme',new Set(['light','dark'])],['prefers-contrast',new Set(['no-preference','more','less','custom'])],['prefers-reduced-motion',new Set(['no-preference','reduce'])],['prefers-reduced-transparency',new Set(['no-preference','reduce'])],['prefers-reduced-data',new Set(['no-preference','reduce'])],['forced-colors',new Set(['none','active'])],['inverted-colors',new Set(['none','inverted'])],['scripting',new Set(['none','initial-only','enabled'])],['display-mode',new Set(['fullscreen','standalone','minimal-ui','browser','window-controls-overlay','picture-in-picture'])],['nav-controls',new Set(['none','back'])],]);const er=new Set([
'px','em','rem','ex','rex','cap','rcap','ch','rch','ic','ric','lh','rlh','vw','vh','vi','vb','vmin','vmax','svw','svh','svi','svb','svmin','svmax','lvw','lvh','lvi','lvb','lvmin','lvmax','dvw','dvh','dvi','dvb','dvmin','dvmax','cqw','cqh','cqi','cqb','cqmin','cqmax','cm','mm','q','in','pt','pc',]);const es=new Set(['dpi','dpcm','dppx','x']);
const f2=new Set(['s','ms']);const f3=new Set(['deg','grad','rad','turn']);const f4=new Set(['hz','khz']);const f5=new Set(['fr']);const aA=(m)=>{if(!m)return null;const aU=[];
for(const k of['L','R','T','A','F','X','P']){const v=m[k]||0;if(v!==0)aU.push(`${k}:${v}`);}return aU.join(',');};const et=(a,b,_m)=>{const aq={};for(const k of['L','R','T','A','F','X','P'])aq[k]=(a[k]||0)+_m*(b[k]||0);return aq;};const f6=(bY)=>{const cs=[[]];
for(const t of bY){if(t.type==='Operator'&&ao(t.value)===',')cs.push([]);else if(t.type!=='WhiteSpace')cs[cs.length-1].push(t);}return cs;};const ax=(f7)=>{const dg=(f7??[]).filter((t)=>t&&t.type!=='WhiteSpace');if(dg.length===0)return null;
const bC=[[]];for(let i=0;i<dg.length;i+=1){const t=dg[i];if(t.type==='Operator'&&(ao(t.value)==='+'||ao(t.value)==='-')){if(bC[bC.length-1].length===0)return null;bC.push([]);
}else{bC[bC.length-1].push(t);}}let eu=null,dh=null;for(const b0 of bC){if(b0.length===0)return null;let br=ev(b0[0]);if(!br)return null;for(let j=1;j<b0.length;j+=2){const di=b0[j],ew=b0[j+1];if(!di||!ew||di.type!=='Operator')return null;
const op=ao(di.value);const dj=ev(ew);if(!dj)return null;if(op==='*')br=et(br,dj,1);else if(op==='/')br=et(br,dj,-1);else return null;}const ex=aA(br);if(dh===null){eu=br;dh=ex;}else if(dh!==ex)return null;}return eu;};function ev(at){if(!at||typeof at!=='object')return null;if(at.type==='Number')return{};
if(at.type==='Percentage')return{P:1};if(at.type==='Identifier'){const id=al(at.name).toLowerCase();if(id==='pi'||id==='e'||id==='infinity'||id==='-infinity'||id==='nan')return{};return null;}if(at.type==='Dimension'){const u=al(at.unit).toLowerCase();if(er.has(u))return{L:1};if(es.has(u))return{R:1};
if(f2.has(u))return{T:1};if(f3.has(u))return{A:1};if(f4.has(u))return{F:1};if(f5.has(u))return{X:1};return null;}if(at.type==='Parentheses')return ax(at.children);if(at.type==='Function'){const fn=al(at.name).toLowerCase();
if(fn==='calc')return ax(at.children);const ap=f6(at.children??[]);if(ap.some((a)=>a.length===0))return null;if(fn==='min'||fn==='max'||fn==='hypot'){let m=null,s=null;for(const a of ap){const am=ax(a);if(!am)return null;
const as=aA(am);if(s!==null&&s!==as)return null;m=am;s=as;}return m;}if(fn==='clamp'){if(ap.length!==3)return null;let m=null,s=null;for(let ac=0;ac<3;ac+=1){const a=ap[ac];
if((ac===0||ac===2)&&a.length===1&&a[0].type==='Identifier'&&al(a[0].name).toLowerCase()==='none')continue;const am=ax(a);if(!am)return null;const as=aA(am);if(s!==null&&s!==as)return null;m=am;s=as;}return m;}if(fn==='abs'||fn==='sign'){if(ap.length!==1)return null;const am=ax(ap[0]);return am?(fn==='sign'?{}:am):null;}if(fn==='sqrt'||fn==='exp'){if(ap.length!==1)return null;return aA(ax(ap[0]))===''?{}:null;}if(fn==='pow'){if(ap.length!==2)return null;return aA(ax(ap[0]))===''&&aA(ax(ap[1]))===''?{}:null;}if(fn==='log'){if(ap.length!==1&&ap.length!==2)return null;return ap.every((a)=>aA(ax(a))==='')?{}:null;}if(fn==='sin'||fn==='cos'||fn==='tan'){if(ap.length!==1)return null;const s=aA(ax(ap[0]));
return s===''||s==='A:1'?{}:null;}if(fn==='asin'||fn==='acos'||fn==='atan'){if(ap.length!==1)return null;return aA(ax(ap[0]))===''?{A:1}:null;}if(fn==='atan2'){if(ap.length!==2)return null;const s0=aA(ax(ap[0])),s1=aA(ax(ap[1]));
return s0!==null&&s0===s1?{A:1}:null;}if(fn==='mod'||fn==='rem'){if(ap.length!==2)return null;const m0=ax(ap[0]),m1=ax(ap[1]);return m0&&m1&&aA(m0)===aA(m1)?m0:null;}if(fn==='round'){let start=0;
if(ap.length>=2&&ap[0].length===1&&ap[0][0].type==='Identifier'&&/^(?:nearest|up|down|to-zero)$/i.test(al(ap[0][0].name)))start=1;const b1=ap.slice(start);if(b1.length!==1&&b1.length!==2)return null;const m0=ax(b1[0]);if(!m0)return null;
if(b1.length===2){const m1=ax(b1[1]);if(!m1||aA(m0)!==aA(m1))return null;}else if(aA(m0)!=='')return null;return m0;}}return null;}const ct=(aJ)=>{try{const _n=az.toPlainObject(az.parse(aJ,{context:'value'}));return aA(ax(_n?.children));}catch{
return null;}};const cu=(kind,ar,bg)=>{if(!ar||typeof ar!=='object')return false;const aJ=ar.loc?ao(bg.slice(ar.loc.start.offset,ar.loc.end.offset)):'';if(!aJ)return false;if(kind==='length'){
if(az.lexer.matchType('length',aJ).error!==null)return false;if(ar.type==='Number')return Number(ar.value)===0;if(ar.type==='Dimension')return er.has(al(ar.unit).toLowerCase());return ct(aJ)==='L:1';}if(kind==='resolution'){if(az.lexer.matchType('resolution',aJ).error!==null)return false;
if(ar.type==='Dimension')return Number(ar.value)>=0&&es.has(al(ar.unit).toLowerCase());return ct(aJ)==='R:1';}if(kind==='number'){if(az.lexer.matchType('number',aJ).error!==null)return false;
if(ar.type==='Number')return Number(ar.value)>=0;return ct(aJ)==='';}if(kind==='integer'){if(az.lexer.matchType('integer',aJ).error!==null)return false;if(ar.type==='Number')return/^[+-]?\d+$/.test(String(ar.value))&&Number(ar.value)>=0;return ct(aJ)==='';}if(kind==='ratio'){if(/%/.test(aJ)||az.lexer.matchType('ratio',aJ).error!==null)return false;return true;}if(kind instanceof Set){if(ar.type==='Identifier')return kind.has(al(ar.name).toLowerCase());
if(ar.type==='Number')return kind.has(String(ar.value));}return false;};const _o=(v)=>(v==='true'?'false':v==='false'?'true':'unknown');const _h=(a,b)=>(a==='false'||b==='false'?'false':a==='true'&&b==='true'?'true':'unknown');
const f8=(a,b)=>(a==='true'||b==='true'?'true':a==='false'&&b==='false'?'false':'unknown');const ey=(s)=>{const o=new Set();for(const v of s)o.add(_o(v));return o;};
const ez=(s1,s2,fn)=>{const o=new Set();for(const a of s1)for(const b of s2)o.add(fn(a,b));return o;};const cv=(aa,f9,bg)=>{if(!aa||typeof aa!=='object'||aa.type==='Raw')return null;if(aa.type==='GeneralEnclosed'){
if(aa.function===null&&Array.isArray(aa.children)&&aa.children.length===1&&aa.children[0]?.type==='Raw'){const bD=ao(aa.children[0].value??'');if(bD.includes('=')&&!/[<>]/.test(bD)){const b2=bD.split('=');
if(b2.length===2&&ao(b2[0])&&ao(b2[1])){const eA=`(${ao(b2[0])} <= ${ao(b2[1])})`;try{const f_=az.toPlainObject(az.parse(eA,{context:'mediaQuery',positions:true}));const eB=f_?.condition?.children?.[0];
if(eB?.type==='FeatureRange')return cv(eB,false,eA);}catch{return null;}}return null;}if(/^[a-zA-Z_-][a-zA-Z0-9_-]*\s*:\s*$/.test(bD))return null;if(/^[a-zA-Z_-][a-zA-Z0-9_-]*(?:[\t\n\f\r :]|$)/.test(bD)&&!/[<>]/.test(bD))return new Set(['unknown']);return null;}if(typeof aa.function==='string'&&aa.function.length>0)return new Set(['unknown']);return null;}if(aa.type==='Condition'){const ch=aa.children??[];
if(ch.length===2&&ch[0]?.type==='Identifier'&&al(ch[0].name).toLowerCase()==='not'){const b3=cv(ch[1],true,bg);return b3?ey(b3):null;}if(ch.length<1||ch.length%2!==1)return null;let a7=null,cw=null;for(let ac=0;ac<ch.length;ac+=1){if(ac%2===0){
const st=cv(ch[ac],true,bg);if(!st)return null;cw=cw===null?st:ez(cw,st,a7==='or'?f8:_h);}else{if(ch[ac]?.type!=='Identifier')return null;const op=al(ch[ac].name).toLowerCase();if(op!=='and'&&op!=='or')return null;
if(op==='or'&&!f9)return null;if(a7!==null&&a7!==op)return null;a7=op;}}return cw;}if(aa.type==='Feature'){const dk=al(aa.name).toLowerCase();if(aa.value===null){
if(/^(?:-webkit-)?(?:min|max)-/.test(dk))return new Set(['unknown']);return cr.has(dk)?new Set(['true','false']):new Set(['unknown']);}if(aa.value.type==='Raw'&&ao(aa.value.value??'')==='')return null;let a8=dk,dl=false;
if(a8.startsWith('-webkit-min-')||a8.startsWith('-webkit-max-')){a8='-webkit-'+a8.slice(12);dl=true;}else if(a8.startsWith('min-')||a8.startsWith('max-')){a8=a8.slice(4);dl=true;}const kind=cr.get(a8);if(!kind||(dl&&kind instanceof Set))return new Set(['unknown']);
return cu(kind,aa.value,bg)?new Set(['true','false']):new Set(['unknown']);}if(aa.type==='FeatureRange'){if(aa.right===null){const dm=aa.left?.type==='Identifier',f$=aa.middle?.type==='Identifier';if(dm===f$)return null;
const ga=dm?aa.left:aa.middle,ar=dm?aa.middle:aa.left;const kind=cr.get(al(ga.name).toLowerCase());if(!kind||kind instanceof Set)return new Set(['unknown']);return cu(kind,ar,bg)?new Set(['true','false']):new Set(['unknown']);}if(aa.middle?.type!=='Identifier'||aa.left?.type==='Identifier'||aa.right?.type==='Identifier')return null;
const c1=aa.leftComparison,c2=aa.rightComparison;const gb=(c1==='<'||c1==='<=')&&(c2==='<'||c2==='<=');const gc=(c1==='>'||c1==='>=')&&(c2==='>'||c2==='>=');if(!gb&&!gc)return null;
const kind=cr.get(al(aa.middle.name).toLowerCase());if(!kind||kind instanceof Set)return new Set(['unknown']);return cu(kind,aa.left,bg)&&cu(kind,aa.right,bg)?new Set(['true','false']):new Set(['unknown']);}return null;};const gd=(_p)=>{const q=ao(bZ(_p,false));
if(q===''||az.lexer.matchType('media-query',q).error!==null)return'never';let a9;try{a9=az.toPlainObject(az.parse(q,{context:'mediaQuery',positions:true}));}catch{return'never';}if(!a9||a9.type!=='MediaQuery')return'never';const modifier=a9.modifier?al(a9.modifier).toLowerCase():'';
const mediaType=a9.mediaType?al(a9.mediaType).toLowerCase():null;if(mediaType!==null&&f1.has(mediaType))return'never';const eC=a9.condition!==null?cv(a9.condition,mediaType===null,q):new Set(['true']);if(!eC)return'never';
const ge=mediaType===null||mediaType==='all'||mediaType==='screen'?new Set(['true']):new Set(['false']);let cx=ez(ge,eC,_h);if(modifier==='not')cx=ey(cx);if(!cx.has('true'))return'never';
return cx.size===1?'always':'conditional';};const bE=(dn)=>{if(dn===null||dn===undefined)return'always';const aZ=ao(bZ(String(dn),false));if(aZ==='')return'always';const aU=[];let bs='';let dp=0;
for(let i=0;i<aZ.length;i+=1){const ch=aZ[i];if(ch==='"'||ch==="'"){const q=ch;bs+=ch;i+=1;while(i<aZ.length){if(aZ[i]==='\\'&&i+1<aZ.length){bs+=aZ[i]+aZ[i+1];i+=2;continue;}bs+=aZ[i];if(aZ[i]===q)break;i+=1;}continue;}if(ch==='(')dp+=1;else if(ch===')')dp-=1;else if(ch===','&&dp===0){aU.push(bs);bs='';continue;}bs+=ch;}aU.push(bs);let eD=false;for(const p of aU){const eE=gd(p);if(eE==='always')return'always';
if(eE==='conditional')eD=true;}return eD?'conditional':'never';};const gf=new Set([
'active','after','any-link','autofill','backdrop','before','checked','default','defined','dir','disabled','empty','enabled','file-selector-button','first-child','first-letter','first-line','first-of-type','focus','focus-visible','focus-within','fullscreen','future','grammar-error','has','host','host-context','hover','in-range','indeterminate','invalid','is','lang','last-child','last-of-type','link','marker','modal','not','nth-child','nth-last-child','nth-last-of-type','nth-of-type','only-child','only-of-type','open','optional','out-of-range','part','past','paused','picture-in-picture','placeholder','placeholder-shown','playing','popover-open','read-only','read-write','required','root','scope','selection','slotted','spelling-error','state','target','target-text','user-invalid','user-valid','valid','visited','where',]);
const gg=new Set(['woff2','woff','truetype','opentype','collection']);const gh=new Set([
'color-colrv0','color-colrv1','color-sbix','color-cbdt','features-opentype','features-aat','variations','palettes',]);const dq=(bh)=>{if(!bh||typeof bh!=='object')return false;if(bh.type==='Raw')return false;
if(bh.type==='PseudoClassSelector'||bh.type==='PseudoElementSelector'){const eF=al(bh.name).toLowerCase();if(!eF.startsWith('-webkit-')&&!gf.has(eF)){return false;}}for(const k of Object.keys(bh)){if(k==='loc')continue;const v=bh[k];if(Array.isArray(v)){for(const bt of v){
if(bt&&typeof bt==='object'&&!dq(bt))return false;}}else if(v&&typeof v==='object'&&!dq(v)){return false;}}return true;};const gi=(ar)=>{let sawVar=false;let invalidVar=false;const eG=(n)=>{
if(!n||typeof n!=='object'||invalidVar)return;if(n.type==='Function'){const fn=al(n.name).toLowerCase();if(fn==='var'){sawVar=true;const ch=n.children??[];if(
ch.length===0||
ch[0]?.type!=='Identifier'||
!al(ch[0].name).startsWith('--')||
al(ch[0].name).length<3||
(ch.length>=2&&(ch[1]?.type!=='Operator'||ch[1]?.value!==','))){invalidVar=true;return;}}else if(fn==='env'){sawVar=true;const ch=n.children??[];if(ch.length===0||ch[0]?.type!=='Identifier'){invalidVar=true;
return;}}}if(Array.isArray(n.children)){for(const c of n.children)eG(c);}};eG(ar);return{sawVar,invalidVar};};const b4=(aa,b5)=>{if(!aa||typeof aa!=='object')return null;if(aa.type==='SupportsDeclaration'){return b4(aa.declaration,b5);}if(aa.type==='Declaration'){const cy=al(aa.property);if(!cy||!aa.value)return false;
if(cy.startsWith('--')&&cy.length>=3)return true;if(!aa.value.loc)return false;const gj=b5.slice(aa.value.loc.start.offset,aa.value.loc.end.offset);const eH=ao(bZ(gj,false));if(!eH)return false;
const eI=cy.toLowerCase();if(!az.lexer.properties[eI])return false;const eJ=gi(aa.value);if(eJ.invalidVar)return false;if(eJ.sawVar)return true;return az.lexer.matchProperty(eI,eH).error===null;}if(aa.type==='FeatureFunction'){const gk=al(aa.feature).toLowerCase();if(gk==='selector'&&aa.value?.loc){
const gl=b5.slice(aa.value.loc.start.offset,aa.value.loc.end.offset);const eK=ao(bZ(gl,true));if(!eK||az.lexer.matchType('complex-real-selector-list',eK).error!==null){return false;}return dq(aa.value);}return false;}if(aa.type==='Condition'){const ch=aa.children??[];
if(ch.length===2&&ch[0]?.type==='Identifier'&&al(ch[0].name).toLowerCase()==='not'){const b3=b4(ch[1],b5);return b3===null?null:!b3;}if(ch.length<1||ch.length%2!==1)return null;let a7=null;const dr=[];for(let ac=0;ac<ch.length;ac+=1){if(ac%2===0){
const v=b4(ch[ac],b5);if(v===null)return null;dr.push(v);}else{if(ch[ac]?.type!=='Identifier')return null;const op=al(ch[ac].name).toLowerCase();if(op!=='and'&&op!=='or')return null;if(a7!==null&&a7!==op)return null;a7=op;}}return a7==='or'?dr.some(Boolean):dr.every(Boolean);}if(aa.type==='GeneralEnclosed'){if(typeof aa.function==='string'){const fn=al(aa.function).toLowerCase();
const ds=(aa.children??[]).filter((c)=>c&&c.type!=='WhiteSpace');if(ds.length===1&&ds[0].type==='Identifier'){const eL=al(ds[0].name).toLowerCase();if(fn==='font-format')return gg.has(eL);if(fn==='font-tech')return gh.has(eL);}}return false;}return null;};const dt=(eM,du)=>{if(typeof eM!=='string')return null;const a0=ao(eM);
if(!a0||a0.startsWith('#')||/^(?:https?:|data:|blob:|mailto:|javascript:|about:)/i.test(a0)){return null;}if(a0.startsWith('//')){return{invalid:a0};}let b6;try{b6=new URL(a0,du);}catch{return{invalid:a0};}if(b6.protocol!=='file:'||b6.pathname.endsWith('/')){return{invalid:a0};}let absTarget;try{absTarget=path.resolve(fileURLToPath(b6));}catch{return{invalid:a0};}if(!absTarget.startsWith(bX+path.sep)){return{invalid:a0};}return{absTarget,urlHref:b6.href,relPath:path.posix.join('dist',path.relative(bX,absTarget).split(path.sep).join('/')),};};const eN=(a_)=>{
if(typeof a_!=='string')return[];const eO=[];let i=0;const n=a_.length;while(i<n){while(i<n&&/[\t\n\f\r ,]/.test(a_[i]))i+=1;if(i>=n)break;const start=i;while(i<n&&!/[\t\n\f\r ]/.test(a_[i]))i+=1;
let b7=a_.slice(start,i);const cz=[];const eP=b7.replace(/,+$/,'');if(eP.length!==b7.length){b7=eP;}else{let a$='';let b8=false;while(i<n){const ch=a_[i];if(!b8&&ch===','){i+=1;if(a$)cz.push(a$);a$='';break;}if(!b8&&/[\t\n\f\r ]/.test(ch)){if(a$){cz.push(a$);a$='';}i+=1;continue;}if(ch==='(')b8=true;else if(ch===')'&&b8)b8=false;a$+=ch;i+=1;}if(a$)cz.push(a$);}if(!b7)continue;let bF=null;let density=null;let cA=null;let bG=false;for(const d of cz){if(/^[+-]?\d+w$/.test(d)){
const val=Number(d.slice(0,-1));if(bF!==null||density!==null||!Number.isInteger(val)||val<=0||d.startsWith('+')){bG=true;}else{bF=val;}}else if(/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?x$/.test(d)){const val=Number(d.slice(0,-1));
if(bF!==null||density!==null||cA!==null||!Number.isFinite(val)||val<0||d.startsWith('+')){bG=true;}else{density=val;}}else if(/^[+-]?\d+h$/.test(d)){const val=Number(d.slice(0,-1));
if(cA!==null||density!==null||!Number.isInteger(val)||val<=0||d.startsWith('+')){bG=true;}else{cA=val;}}else{bG=true;}}if(cA!==null&&bF===null)bG=true;if(bG)continue;eO.push({url:b7,hasW:bF!==null,density:bF===null?(density??1.0):null,});}return eO;};const eQ=(a_,eR)=>{const b9=a_!==null?eN(a_):[];const bH=b9.map((c)=>c.url);
const gm=b9.some((c)=>c.hasW||c.density===1);if(!gm&&eR!==null){bH.push(eR);}return bH;};const ay=(gn,go,du)=>{const ah=dt(gn,du);if(!ah)return null;if('invalid'in ah){
missing.push(`dist/index.html (invalid ${go}: ${ah.invalid})`);return null;}by(ah.relPath);return ah;};const eS=new Set();const dv=(gp,b_,gq=false)=>{const bI=bZ(gp,true);let eT;try{
eT=az.toPlainObject(
az.parse(bI,{context:gq?'declarationList':'stylesheet',positions:true,parseCustomProperty:true,}));}catch{return;}const bi=(aa)=>{if(!aa||typeof aa!=='object')return;if(aa.type==='Atrule'){const dw=al(aa.name).toLowerCase();
if(dw==='import'){if(aa.block!==null||!aa.prelude?.loc)return;const aV=aa.prelude.children??[];if(aV.length===0)return;const ba=aV[0];let dx=null;if((ba.type==='String'||ba.type==='Url')&&typeof ba.value==='string'){dx=ba.value;}else if(
ba.type==='Function'&&
al(ba.name).toLowerCase()==='url'&&
ba.children?.[0]?.type==='String'&&
typeof ba.children[0].value==='string'){dx=ba.children[0].value;}else{return;}let ac=1;if(aV[ac]?.type==='Identifier'&&al(aV[ac].name).toLowerCase()==='layer'){ac+=1;
}else if(aV[ac]?.type==='Function'&&al(aV[ac].name).toLowerCase()==='layer'){if((aV[ac].children??[]).length===0)return;ac+=1;}if(aV[ac]?.type==='Function'&&al(aV[ac].name).toLowerCase()==='supports'){const b$=aV[ac].children??[];
if(b$.length!==1||b4(b$[0],bI)!==true){return;}ac+=1;}const eU=aV[ac-1];const gr=eU?.loc
?bI.slice(eU.loc.end.offset,aa.prelude.loc.end.offset)
:'';if(bE(gr)==='never')return;const dy=ay(dx,'css @import',b_);if(dy&&/\.css$/i.test(dy.absTarget)){eV(dy.absTarget);}return;}if(dw==='media'){if(!aa.block)return;const gs=aa.prelude?.loc
?bI.slice(aa.prelude.loc.start.offset,aa.prelude.loc.end.offset)
:'';if(bE(gs)!=='never'){bi(aa.block);}return;}if(dw==='supports'){if(!aa.block||!aa.prelude)return;const b$=aa.prelude.children??[];if(b$.length===1&&b4(b$[0],bI)===true){bi(aa.block);}return;}if(aa.block)bi(aa.block);return;}if(aa.type==='Url'){if(typeof aa.value==='string'){ay(aa.value,'css url()',b_);}return;}if(aa.type==='Function'){const dz=al(aa.name).toLowerCase();if(dz==='url'){const bJ=aa.children?.[0];
if(bJ?.type==='String'&&typeof bJ.value==='string'){ay(bJ.value,'css url()',b_);}else if(bJ?.loc){const eW=ao(
al(bI.slice(bJ.loc.start.offset,aa.loc?aa.loc.end.offset-1:bJ.loc.end.offset)));if(eW)ay(eW,'css url()',b_);}return;}if(dz==='image-set'||dz==='-webkit-image-set'){for(const aM of aa.children??[]){if(!aM||typeof aM!=='object')continue;
if(aM.type==='String'&&typeof aM.value==='string'){ay(aM.value,'css image-set()',b_);}else if(aM.type==='Function'&&al(aM.name).toLowerCase()==='type'){continue;}else{bi(aM);}}return;}}if(Array.isArray(aa.children)){for(const aM of aa.children)bi(aM);}if(aa.block&&typeof aa.block==='object'){bi(aa.block);}if(aa.value&&typeof aa.value==='object'){bi(aa.value);}};bi(eT);};const eV=(cB)=>{if(eS.has(cB))return;eS.add(cB);
let eX;try{eX=fs.readFileSync(cB,'utf8');}catch{return;}dv(eX,pathToFileURL(cB),false);};const ca=new Map();const dA=new Map();const cb=new Map();const eY=(dB,spec)=>{
if(!spec||!/^(?:\.\.?\/|\/|file:)/i.test(spec))return{kind:'opaque'};const gt=dB instanceof URL?dB:new URL(dB);const ah=dt(spec,gt);if(!ah||'invalid'in ah)return{kind:'opaque'};
if(/\.json$/i.test(ah.absTarget))return cW(ah.absTarget)?{kind:'json',moduleId:ah.urlHref}:{kind:'opaque'};if(!/\.(?:m?js)$/i.test(ah.absTarget))return{kind:'opaque'};const aY=dA.get(ah.urlHref);
if(!aY||!aY.valid)return{kind:'opaque'};return{kind:'esm',moduleId:ah.urlHref};};const eZ=[];const e0=(ownerLabel,baseUrlOrHref,requiredImports)=>{eZ.push({ownerLabel,baseUrlOrHref,requiredImports});};
const gu=()=>{for(const{ownerLabel,baseUrlOrHref,requiredImports}of eZ){for(const aE of requiredImports){const av=eY(baseUrlOrHref,aE.spec);if(av.kind==='json'&&aE.importedName!=='default'){
missing.push(`${ownerLabel} (ESM link error: '${aE.spec}' does not provide export '${aE.importedName}')`);}else if(av.kind==='esm'){const bp=bQ(av.moduleId,aE.importedName,dA,eY);
if(bp.status==='not_found'||bp.status==='ambiguous'||bp.status==='circular'){missing.push(`${ownerLabel} (ESM link error: '${aE.spec}' does not provide export '${aE.importedName}')`);}}}}};
const cC=(gv,gw,ownerLabel='dist/index.html')=>{let cD=0;for(const bt of gv){const aw=typeof bt==='string'?{spec:bt,importType:null,badAttr:false}:bt;const spec=aw?.spec;
if(!spec||!/^(?:\.\.?\/|\/|file:)/i.test(spec))continue;const bj=ay(spec,'esm import',gw);if(bj){if(aw.badAttr){missing.push(`${ownerLabel} (unsupported import attribute for '${spec}')`);continue;}if(/\.json$/i.test(bj.absTarget)){
if(aw.importType!=='json'&&aw.importType!=='dynamic')missing.push(`${ownerLabel} (missing type: "json" import attribute for '${spec}')`);else if(cX(bj.relPath))cD+=1;}else{
if(aw.importType==='json'){missing.push(`${ownerLabel} (invalid type: "json" import attribute for '${spec}')`);continue;}if(/\.(?:m?js)$/i.test(bj.absTarget)){if(cE(bj.absTarget,bj.urlHref))cD+=1;}else if(/\.cjs$/i.test(bj.absTarget)){
if(aB(bj.relPath,'cjs'))cD+=1;}else{missing.push(`${ownerLabel} (unsupported ESM file extension: '${spec}')`);}}}}return cD;};function cE(aN,moduleUrlHref=pathToFileURL(aN).href){if(ca.has(moduleUrlHref))return ca.get(moduleUrlHref);
ca.set(moduleUrlHref,true);const relPath=path.posix.join('dist',path.relative(bX,aN).split(path.sep).join('/'));let aH;try{aH=fs.readFileSync(aN,'utf8');}catch{missing.push(relPath);ca.set(moduleUrlHref,false);return false;}const a5=bn(aH,'module');const{valid,esmSpecs,requiredImports}=a5;dA.set(moduleUrlHref,a5);if(!valid){
missing.push(`${relPath} (JavaScript syntax error)`);ca.set(moduleUrlHref,false);}cC(esmSpecs,new URL(moduleUrlHref),relPath);if(valid)e0(relPath,moduleUrlHref,requiredImports);return valid;}function e1(aN){if(cb.has(aN))return cb.get(aN);cb.set(aN,true);
const relPath=path.posix.join('dist',path.relative(bX,aN).split(path.sep).join('/'));let aH;try{aH=fs.readFileSync(aN,'utf8');}catch{missing.push(relPath);cb.set(aN,false);return false;}const{valid,esmSpecs}=bn(aH,'classic');if(!valid){missing.push(`${relPath} (JavaScript syntax error)`);
cb.set(aN,false);}cC(esmSpecs,pathToFileURL(aN),relPath);return valid;}const gx=new Set([
'application/ecmascript','application/javascript','application/x-ecmascript','application/x-javascript','text/ecmascript','text/javascript','text/javascript1.0','text/javascript1.1','text/javascript1.2','text/javascript1.3','text/javascript1.4','text/javascript1.5','text/jscript','text/livescript','text/x-ecmascript','text/x-javascript',]);
const gy=new Set([
'stylesheet','modulepreload','preload','prefetch','icon','apple-touch-icon','apple-touch-startup-image','manifest','mask-icon',]);const gz=new Set([
'','image/png','image/jpeg','image/jpg','image/gif','image/webp','image/avif','image/svg+xml','image/apng','image/bmp','image/x-icon','image/vnd.microsoft.icon',]);for(const el of c_){if(el.__parentHtmlEl){
if(!el.__parentHtmlEl.__htmlChildren)el.__parentHtmlEl.__htmlChildren=[];el.__parentHtmlEl.__htmlChildren.push(el);}}let cF=0;for(const el of c_){const aF=el.tagName;if(!el.__inMediaFallback&&ak(el,'style')){
dv(aj(el,'style'),de(),true);}if(aF==='style'&&!el.__inMediaFallback){const e2=ak(el,'type')?ao(aj(el,'type')).toLowerCase():'';if(
(e2===''||e2==='text/css')&&
bE(ak(el,'media')?aj(el,'media'):null)!=='never'){const e3=(el.childNodes??[]).map((c)=>c.value??'').join('');if(e3)dv(e3,de(),false);}continue;}if(aF==='meta'&&el.__inHead&&!el.__inMediaFallback){const gA=ao(aj(el,'http-equiv')).toLowerCase();
if(gA==='content-security-policy'){const e4=aj(el,'content');if(e4!==null){for(const gB of e4.split(',')){let e5=false;const cc=new Map();for(const gC of gB.split(';')){const aU=ao(gC).split(/[\t\n\f\r ]+/).filter(Boolean);
if(aU.length===0)continue;const dC=aU[0].toLowerCase();if(!cc.has(dC)){cc.set(dC,aU.slice(1));}if(!e5&&dC==='base-uri'){e5=true;ef.push(aU.slice(1).map((t)=>t.toLowerCase()));}}const e6=
cc.get('script-src-elem')??
cc.get('script-src')??
cc.get('default-src');if(e6!==undefined){eg.push(e6);}}}}continue;}if(aF==='base'&&!el.__inMediaFallback){if(!eh&&ak(el,'href')){eh=true;const gD=ao(aj(el,'href'));try{
const e7=new URL(gD,ee);if(fW(e7)){ei=e7;}}catch{}}continue;}const aC=de();if(aF==='script'){const cG=ak(el,'type');const e8=aj(el,'type');const e9=ak(el,'language');
const e_=aj(el,'language');let cH;if((cG&&e8==='')||(!cG&&e9&&e_==='')||(!cG&&!e9)){cH='text/javascript';}else if(cG){cH=ao(e8);}else{cH=`text/${e_}`;}const e$=cH.toLowerCase();let bK=null;if(e$==='module'){bK='module';}else if(gx.has(e$)){bK='classic';}else{continue;}if(bK==='classic'&&ak(el,'nomodule')){continue;}if(bK==='classic'&&ak(el,'event')&&ak(el,'for')){const gE=ao(aj(el,'for')).toLowerCase();
const fa=ao(aj(el,'event')).toLowerCase();if(gE!=='window'||(fa!=='onload'&&fa!=='onload()')){continue;}}if(!ak(el,'src')){const bA=(el.childNodes??[]).map((c)=>c.value??'').join('');if(ao(bA).length===0)continue;
if(!fX(el,bA))continue;if(bK==='module'){const{valid,esmSpecs,requiredImports}=bn(bA,'module');if(!valid){missing.push('dist/index.html (inline module script syntax error)');}const dD=cC(esmSpecs,aC);if(valid){e0('dist/index.html (inline module)',aC,requiredImports);}if(valid&&dD>0){cF+=1;}}else{const{valid,esmSpecs}=bn(bA,'classic');if(!valid){
missing.push('dist/index.html (inline classic script syntax error)');}const dD=cC(esmSpecs,aC);if(valid&&dD>0){cF+=1;}}continue;}const fb=aj(el,'src');if(ao(fb).length===0){missing.push('dist/index.html (empty executable script src)');continue;}const ah=dt(fb,aC);if(!ah)continue;if('invalid'in ah){
missing.push(`dist/index.html (invalid script src: ${ah.invalid})`);continue;}const gF=by(ah.relPath);if(!/\.(?:m?js)$/i.test(ah.absTarget)){missing.push(`dist/index.html (non-JavaScript executable script src: ${ah.relPath})`);}else if(gF){cF+=1;
if(bK==='module'){cE(ah.absTarget,ah.urlHref);}else{e1(ah.absTarget);}}continue;}if(aF==='link'){if(el.__inMediaFallback)continue;const bk=ao(aj(el,'rel')).toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);if(!bk.some((t)=>gy.has(t)))continue;
const gG=
bk.includes('stylesheet')&&
bk.every((t)=>t==='stylesheet'||t==='alternate');if(gG){if(ak(el,'disabled'))continue;if(ak(el,'type')){const fc=ao(aj(el,'type')).split(';',1)[0].trim().toLowerCase();if(fc!==''&&fc!=='text/css')continue;}}const gH=bE(ak(el,'media')?aj(el,'media'):null);if(gH==='never')continue;const fd=ao(aj(el,'as')).toLowerCase();
const gI=bk.includes('preload')&&fd==='image';if(gI){const bH=eQ(
ak(el,'imagesrcset')?aj(el,'imagesrcset'):null,ak(el,'href')?aj(el,'href'):null);for(const u of bH){ay(u,'link preload image',aC);}}else if(ak(el,'href')){const a1=ay(aj(el,'href'),'link href',aC);if(a1){
if(bk.includes('stylesheet')&&/\.css$/i.test(a1.absTarget)){eV(a1.absTarget);}if(bk.includes('modulepreload')&&/\.(?:m?js)$/i.test(a1.absTarget)){cE(a1.absTarget,a1.urlHref);}else if(
(bk.includes('preload')||bk.includes('prefetch'))&&
fd==='script'&&
/\.(?:m?js|cjs)$/i.test(a1.absTarget)){const gJ=ao(aj(el,'type')).toLowerCase();if(gJ==='module'){cE(a1.absTarget,a1.urlHref);}else{e1(a1.absTarget);}}}}}else if(aF==='source'){const aW=el.__parentHtmlEl;const bL=aW?.tagName??'';if(!aW||aW.__inMediaFallback)continue;
if((bL==='video'||bL==='audio')&&!ak(aW,'src')){const gK=bE(ak(el,'media')?aj(el,'media'):null);if(gK==='never')continue;if(ak(el,'src'))ay(aj(el,'src'),`${bL} source src`,aC);}}else if(aF==='track'){const aW=el.__parentHtmlEl;const bL=aW?.tagName??'';if(!aW||aW.__inMediaFallback)continue;
if(bL==='video'||bL==='audio'){if(ak(el,'src'))ay(aj(el,'src'),'track src',aC);}}else{if(el.__inMediaFallback)continue;if(aF==='img'){const aW=el.__parentHtmlEl;let fe=false;
if(aW?.tagName==='picture'){for(const bl of aW.__htmlChildren??[]){if(bl===el)break;if(bl.tagName!=='source')continue;const gL=ao(aj(bl,'type')).split(';',1)[0].trim().toLowerCase();if(ak(bl,'type')&&!gz.has(gL))continue;
const ff=bE(ak(bl,'media')?aj(bl,'media'):null);if(ff==='never')continue;const b9=ak(bl,'srcset')?eN(aj(bl,'srcset')):[];if(b9.length===0)continue;for(const c of b9){
ay(c.url,'picture source srcset',aC);}if(ff==='always'){fe=true;break;}}}if(fe){continue;}const bH=eQ(
ak(el,'srcset')?aj(el,'srcset'):null,ak(el,'src')?aj(el,'src'):null);for(const u of bH){ay(u,'img',aC);}}else if(aF==='video'){if(ak(el,'src'))ay(aj(el,'src'),'video src',aC);
if(ak(el,'poster'))ay(aj(el,'poster'),'video poster',aC);}else if(aF==='audio'||aF==='embed'){if(ak(el,'src'))ay(aj(el,'src'),`${aF} src`,aC);}else if(aF==='iframe'){if(!ak(el,'srcdoc')&&ak(el,'src')){
ay(aj(el,'src'),'iframe src',aC);}}else if(aF==='object'){if(ak(el,'data'))ay(aj(el,'data'),'object data',aC);}else if(aF==='input'&&ao(aj(el,'type')).toLowerCase()==='image'){
if(ak(el,'src'))ay(aj(el,'src'),'input[type=image] src',aC);}}}gu();if(cF===0){missing.push('dist/index.html (missing executable local JavaScript <script src> entry)');}}
if (missing.length > 0) {
const _i = Array.from(new Set(missing));
process.stderr.write(`[Meridian] Incomplete production build (${_i.length} missing): ${_i.slice(0, 6).join(', ')}\n`);
process.exit(1);
}
NODE_EOF
}

run_clean_production_build() {
  echo "[Meridian] Cleaning dist/ and dist-electron/ and building production bundles..."
  rm -rf "$ROOT_DIR/dist" "$ROOT_DIR/dist-electron"
  npm run build
}

MODE="run"
FORCE_REBUILD=0
EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check)
      MODE="check"
      shift
      ;;
    --rebuild)
      FORCE_REBUILD=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      EXTRA_ARGS+=("$@")
      break
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "[Meridian] Error: Node.js is required but was not found on PATH." >&2
  exit 1
fi

ELECTRON_BIN="$(resolve_electron_bin || true)"
if [[ -z "$ELECTRON_BIN" ]]; then
  echo "[Meridian] Error: Electron 40+ binary not found (checked MERIDIAN_ELECTRON_BIN, /usr/lib/electron40/electron, and node_modules/.bin/electron)." >&2
  exit 1
fi

if [[ "$FORCE_REBUILD" -eq 1 ]]; then
  run_clean_production_build
  verify_production_bundles
elif ! verify_production_bundles 2>/dev/null; then
  if [[ "$MODE" == "check" || ! -w "$ROOT_DIR" ]]; then
    verify_production_bundles
    exit 1
  fi
  run_clean_production_build
  verify_production_bundles
fi

if [[ "$MODE" == "check" ]]; then
  echo "[Meridian] Electron binary: $ELECTRON_BIN"
  echo "[Meridian] Node.js version: $(node --version)"
  echo "[Meridian] Production bundles: verified (renderer dist/ + Electron main/preload/worker dist-electron/)"

  if command -v pdftotext >/dev/null 2>&1; then
    echo "[Meridian] Optional poppler pdftotext: available ($(command -v pdftotext))"
  else
    echo "[Meridian] Optional poppler pdftotext: not found (paper digests will fall back to abstract-only until poppler is installed)"
  fi

  if command -v dbus-monitor >/dev/null 2>&1; then
    echo "[Meridian] Optional dbus-monitor: available ($(command -v dbus-monitor))"
  else
    echo "[Meridian] Optional dbus-monitor: not found (passive Desktop IM D-Bus bridge will stay disabled)"
  fi

  CHECK_TMP="$(resolve_writable_tmp_dir || true)"
  ALLOW_MEM="0"
  if [[ -z "$CHECK_TMP" ]]; then
    CHECK_TMP="/dev/shm"
    ALLOW_MEM="1"
  fi

  echo "[Meridian] Verifying Electron 40 built-in node:sqlite (WAL + FTS5, main & worker_threads)..."
  MERIDIAN_TMP_DIR="$CHECK_TMP" TMPDIR="$CHECK_TMP" MERIDIAN_ALLOW_MEMORY_FALLBACK="$ALLOW_MEM" \
    env -u NODE_OPTIONS ELECTRON_RUN_AS_NODE=1 "$ELECTRON_BIN" "$ROOT_DIR/scripts/verify-electron-sqlite.mjs"

  echo "[Meridian] Checking DeepSeek Harness (dsh) 0-tool runtime preflight..."
  MERIDIAN_TMP_DIR="$CHECK_TMP" TMPDIR="$CHECK_TMP" node --input-type=module -e '
    import { getDshRuntimeStatus } from "./dist-electron/core/dsh-runner.js";
    const status = await getDshRuntimeStatus({
      theme: "dark",
      dshProvider: "deepseek-account",
      dshModel: "deepseek-flash",
      imCloudAiConsent: false,
      whatsappSidecarEnabled: false,
      whatsappSidecarUrl: "http://127.0.0.1:18443",
      telegramPublicChannels: [],
    });
    console.log("DSH_PREFLIGHT_STATUS", JSON.stringify(status));
  '

  echo "MERIDIAN_PREFLIGHT_OK"
  exit 0
fi

unset ELECTRON_RUN_AS_NODE
unset NODE_OPTIONS
export MERIDIAN_ELECTRON_BIN="$ELECTRON_BIN"

exec node "$ROOT_DIR/scripts/run-electron.mjs" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"}
