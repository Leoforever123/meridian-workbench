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
const vm=await import('node:vm');
const _fL=await import('node:crypto');
const _fM=await import('acorn');
const _ay=await import('css-tree');
const _fN=await import('parse5');
const _aK=(globalThis.__meridianJsAnalysisCache??=new Map());
function _aL(pat,_bH){
if(!pat||typeof pat!=='object')return;
if(pat.type==='Identifier'&&typeof pat.name==='string')_bH.add(pat.name);
else if(pat.type==='ObjectPattern'){
for(const p of pat.properties??[])_aL(p.type==='RestElement'?p.argument:p.value,_bH);
}else if(pat.type==='ArrayPattern'){
for(const el of pat.elements??[])if(el)_aL(el,_bH);
}else if(pat.type==='RestElement')_aL(pat.argument,_bH);
else if(pat.type==='AssignmentPattern')_aL(pat.left,_bH);}
function _aU(n){
if(!n||typeof n!=='object')return null;
if(n.type==='Identifier'&&typeof n.name==='string')return n.name;
if(n.type==='Literal'&&typeof n.value==='string')return n.value;
return null;}
function _co(n){
if(!n||typeof n!=='object')return null;
if(n.type==='Literal'&&typeof n.value==='string')return n.value;
if(n.type==='TemplateLiteral'&&n.expressions.length===0&&n.quasis.length===1&&typeof n.quasis[0].value?.cooked==='string'){
return n.quasis[0].value.cooked;}
return null;}
function _bI(s){return typeof s==='string'&&s.charCodeAt(0)===0xfeff?s.slice(1):s;}
function _cp(attrs){
let importType=null,badAttr=false;
for(const a of attrs??[]){
const k=_aU(a?.key);
const v=_co(a?.value);
if(k==='type'){if(v==='json')importType='json';else badAttr=true;}
else badAttr=true;}
return{importType,badAttr};}
function _f3(sc,k){for(let c=sc;c;c=c.p)if(c.m.has(k))return c.m.get(k);return undefined;}
function _fZ(sc,k,v){for(let c=sc;c;c=c.p)if(c.m.has(k)){c.m.set(k,v);return;}if(sc)sc.m.set(k,v);}
function _fs(n,sc){
let cur=n;const _fH=new Set();
while(cur?.type==='Identifier'&&!_fH.has(cur.name)){
const v=_f3(sc,cur.name);if(v===undefined)break;
if(v==='dyn')return null;_fH.add(cur.name);cur=v;}
return cur;}
function _sEx(n,sc){
const r=_fs(n,sc);return r?_co(r):null;}
function _cI(p,sc){
if(!p||p.type!=='Property')return null;
return p.computed?_sEx(p.key,sc):_aU(p.key);}
function _bJ(n){
return(n?.type==='Identifier'&&n.name==='undefined')||(n?.type==='UnaryExpression'&&n.operator==='void');}
function _bx(n){
return n?.type==='Literal'||n?.type==='TemplateLiteral'||(n?.type==='UnaryExpression'&&n.operator!=='void')||n?.type==='BinaryExpression'||n?.type==='UpdateExpression';}
function _eQ(obj,sc,d=0){
const out=[];if(d>6)return[{dyn:true}];
for(const p of obj.properties??[]){
if(p?.type==='SpreadElement'){
const sr=_fs(p.argument,sc);
if(!sr)out.push({dyn:true});
else if(sr.type==='ObjectExpression')out.push(..._eQ(sr,sc,d+1));
else if(_bJ(sr)||(_bx(sr)&&typeof sr.value!=='string'))continue;
else out.push({dyn:true});
}else if(p?.type==='Property'){
const k=_cI(p,sc);
if(k===null)out.push({dyn:true});
else out.push({k,v:p.value});}}
return out;}
function _ec(_ej,_a9){
if(!_ej)return{importType:null,badAttr:false};
const _fa=_fs(_ej,_a9);
if(!_fa){return _ej.type==='Identifier'&&_f3(_a9,_ej.name)===undefined&&_ej.name==='undefined'?{importType:null,badAttr:false}:{importType:'dynamic',badAttr:false};}
if(_bJ(_fa))return{importType:null,badAttr:false};
if(_bx(_fa))return{importType:null,badAttr:true};
if(_fa.type==='ArrayExpression'||_fa.type==='FunctionExpression'||_fa.type==='ArrowFunctionExpression')return{importType:null,badAttr:false};
if(_fa.type!=='ObjectExpression')return{importType:'dynamic',badAttr:false};
let _cb=undefined,_de=false;
for(const it of _eQ(_fa,_a9)){
if(it.dyn){_de=true;_cb=undefined;}
else if(it.k==='with'){_cb=it.v;_de=false;}}
if(_cb===undefined)return{importType:_de?'dynamic':null,badAttr:false};
const _fb=_fs(_cb,_a9);
if(!_fb){return _cb?.type==='Identifier'&&_f3(_a9,_cb.name)===undefined&&_cb.name==='undefined'?{importType:null,badAttr:false}:{importType:'dynamic',badAttr:false};}
if(_bJ(_fb))return{importType:null,badAttr:false};
if(_bx(_fb))return{importType:null,badAttr:true};
if(_fb.type==='ArrayExpression'||_fb.type==='FunctionExpression'||_fb.type==='ArrowFunctionExpression')return{importType:null,badAttr:false};
if(_fb.type!=='ObjectExpression')return{importType:'dynamic',badAttr:false};
let importType=null,_df=false,_dX=false,_dE=false;
for(const it of _eQ(_fb,_a9)){
if(it.dyn){_dE=true;importType=null;_df=false;continue;}
if(it.k==='type'){
const vr=_fs(it.v,_a9);
const wv=vr?_co(vr):null;
if(vr&&(_bJ(vr)||(_bx(vr)&&wv===null))){importType=null;_df=true;}
else if(wv===null){importType='dynamic';_df=false;}
else{importType=wv;_df=wv!=='json';}
}else _dX=true;}
return{importType:importType??(_dE?'dynamic':null),badAttr:_dX||_df};}
function _cc(_bR,_bH){
if(!_bR||typeof _bR!=='object')return;
for(const _dF of Array.isArray(_bR.body)?_bR.body:[]){
if(_dF?.type==='FunctionDeclaration'&&_dF.id?.name)_bH.add(_dF.id.name);}
const _dG=(_ek)=>{
if(!_ek||typeof _ek!=='object')return;
if(_ek.type==='FunctionDeclaration'||_ek.type==='FunctionExpression'||_ek.type==='ArrowFunctionExpression')return;
if(_ek.type==='VariableDeclaration'&&_ek.kind==='var'){
for(const d of _ek.declarations??[])_aL(d.id,_bH);}
for(const k of Object.keys(_ek)){
if(k==='loc'||k==='range'||k==='start'||k==='end')continue;
const v=_ek[k];
if(Array.isArray(v)){for(const c of v)if(c&&typeof c.type==='string')_dG(c);}
else if(v&&typeof v.type==='string')_dG(v);}};
_dG(_bR);}
function _aG(_ft,_bH){
for(const s of _ft??[]){
if(!s||typeof s!=='object')continue;
if(s.type==='VariableDeclaration'&&s.kind!=='var'){
for(const d of s.declarations??[])_aL(d.id,_bH);
}else if((s.type==='ClassDeclaration'||s.type==='FunctionDeclaration')&&s.id?.name){
_bH.add(s.id.name);}}}
function _dY(ast,_eO){
const _eU=_eO==='module';
const _dt=_eO==='cjs';
const esmSpecs=[];
const cjsRequireSpecs=[];
const cjsResolveSpecs=[];
const importBindings=new Map();
const localExportMap=new Map();
const reExportMap=new Map();
const starExports=[];
const requiredImports=[];
let hasTopLevelAwait=false;
if(_eU){
const _dg=(n)=>{
if(!n||typeof n!=='object'||hasTopLevelAwait)return;
if(n.type==='FunctionDeclaration'||n.type==='FunctionExpression'||n.type==='ArrowFunctionExpression')return;
if(n.type==='AwaitExpression'||(n.type==='ForOfStatement'&&n.await===true)){hasTopLevelAwait=true;return;}
for(const k of Object.keys(n)){
if(k==='loc'||k==='range'||k==='start'||k==='end')continue;
const v=n[k];
if(Array.isArray(v)){for(const c of v)if(c&&typeof c.type==='string')_dg(c);}
else if(v&&typeof v.type==='string')_dg(v);}};
_dg(ast);
for(const _eN of ast.body??[]){
if(!_eN||typeof _eN!=='object')continue;
if(_eN.type==='ImportDeclaration'&&typeof _eN.source?.value==='string'){
const spec=_eN.source.value;
const{importType,badAttr}=_cp(_eN.attributes);
esmSpecs.push({spec,importType,badAttr,isStatic:true});
for(const sp of _eN.specifiers??[]){
if(sp.type==='ImportDefaultSpecifier'){
if(sp.local?.name)importBindings.set(sp.local.name,{spec,importedName:'default'});
requiredImports.push({spec,importedName:'default'});
}else if(sp.type==='ImportSpecifier'){
const _b1=_aU(sp.imported);
if(_b1!==null){
if(sp.local?.name)importBindings.set(sp.local.name,{spec,importedName:_b1});
requiredImports.push({spec,importedName:_b1});}}}
}else if(_eN.type==='ExportDefaultDeclaration'){
const d=_eN.declaration;
if((d?.type==='FunctionDeclaration'||d?.type==='ClassDeclaration')&&d.id?.name)localExportMap.set('default',d.id.name);
else localExportMap.set('default','*default*');
}else if(_eN.type==='ExportNamedDeclaration'){
if(typeof _eN.source?.value==='string'){
const spec=_eN.source.value;
const{importType,badAttr}=_cp(_eN.attributes);
esmSpecs.push({spec,importType,badAttr,isStatic:true});
for(const sp of _eN.specifiers??[]){
if(sp.type==='ExportSpecifier'){
const _b1=_aU(sp.local);
const _by=_aU(sp.exported);
if(_b1!==null&&_by!==null){
reExportMap.set(_by,{spec,importedName:_b1});
requiredImports.push({spec,importedName:_b1});}}}
}else{
for(const sp of _eN.specifiers??[]){
if(sp.type==='ExportSpecifier'){
const _el=_aU(sp.local);
const _by=_aU(sp.exported);
if(_el!==null&&_by!==null)localExportMap.set(_by,_el);}}
const _fc=_eN.declaration;
if(_fc){
if((_fc.type==='FunctionDeclaration'||_fc.type==='ClassDeclaration')&&_fc.id?.name){
localExportMap.set(_fc.id.name,_fc.id.name);
}else if(_fc.type==='VariableDeclaration'){
const _fO=new Set();
for(const d of _fc.declarations??[])_aL(d.id,_fO);
for(const n of _fO)localExportMap.set(n,n);}}}
}else if(_eN.type==='ExportAllDeclaration'&&typeof _eN.source?.value==='string'){
const spec=_eN.source.value;
const{importType,badAttr}=_cp(_eN.attributes);
esmSpecs.push({spec,importType,badAttr,isStatic:true});
if(_eN.exported){
const _by=_aU(_eN.exported);
if(_by!==null)localExportMap.set(_by,`*ns*:${_by}`);
}else{
starExports.push(spec);}}}}
const _bK=_dt?ast.body?.[0]?.expression?.body:null;
let _ao=false;
const _aV=(_ek,_dh,_em,_eK,sc,fSc)=>{
if(!_ek||typeof _ek!=='object')return;
let _ad=_dh,_al=_em,nSc=sc,_eL=fSc;
const _fu=(_ft)=>{
const s=new Set();_aG(_ft,s);
if(s.size){nSc={m:new Map(),p:nSc};for(const x of s)nSc.m.set(x,'dyn');}
return s;};
if(_ek===ast){
nSc={m:new Map(),p:null};_eL=nSc;
const vs=new Set();_cc(ast,vs);_aG(ast.body,vs);
for(const x of vs)nSc.m.set(x,'dyn');
}else if(_ek===_bK){
nSc={m:new Map(),p:null};_eL=nSc;
const vs=new Set();_cc(_bK,vs);for(const x of vs)nSc.m.set(x,'dyn');
const ls=new Set();_aG(_bK.body,ls);for(const x of ls)nSc.m.set(x,'dyn');
if(_dt&&ls.has('require'))_ad=true;
}else if(_ek.type==='FunctionDeclaration'||_ek.type==='FunctionExpression'||_ek.type==='ArrowFunctionExpression'){
_al=_em+1;nSc={m:new Map(),p:nSc};_eL=nSc;
const s=new Set();
if(_ek.id?.name)s.add(_ek.id.name);
for(const p of _ek.params??[])_aL(p,s);
if(_ek.body)_cc(_ek.body,s);
if(_ek.body?.type==='BlockStatement')_aG(_ek.body.body,s);
for(const x of s)nSc.m.set(x,'dyn');
if(_dt&&!_ad&&s.has('require'))_ad=true;
}else if(_ek.type==='BlockStatement'){
const s=_fu(_ek.body);
if(_dt&&!_ad&&s.has('require'))_ad=true;
}else if(_ek.type==='SwitchStatement'){
const s=new Set();
for(const sc0 of _ek.cases??[])_aG(sc0.consequent,s);
if(s.size){nSc={m:new Map(),p:nSc};for(const x of s)nSc.m.set(x,'dyn');}
if(_dt&&!_ad&&s.has('require'))_ad=true;
}else if(_ek.type==='ForStatement'||_ek.type==='ForInStatement'||_ek.type==='ForOfStatement'){
const init=_ek.init??_ek.left;
if(init?.type==='VariableDeclaration'&&init.kind!=='var'){
const s=new Set();for(const d of init.declarations??[])_aL(d.id,s);
if(s.size){nSc={m:new Map(),p:nSc};for(const x of s)nSc.m.set(x,'dyn');}
if(_dt&&!_ad&&s.has('require'))_ad=true;}
}else if(_ek.type==='CatchClause'&&_ek.param){
const s=new Set();_aL(_ek.param,s);
if(s.size){nSc={m:new Map(),p:nSc};for(const x of s)nSc.m.set(x,'dyn');}
if(_dt&&!_ad&&s.has('require'))_ad=true;}
if(_ek.type==='VariableDeclaration'){
const _fv=_ek.kind==='var'?_eL:nSc;
for(const d of _ek.declarations??[]){
if(d.init)_aV(d.init,_ad,_al,_eK,nSc,_eL);
if(d.id)_aV(d.id,_ad,_al,_eK,nSc,_eL);
if(d.id?.type==='Identifier'&&_fv){
if(d.init){const rv=_fs(d.init,nSc);_fv.m.set(d.id.name,_eK===0?(rv??'dyn'):'dyn');}
else if(_ek.kind!=='var')_fv.m.set(d.id.name,{type:'Identifier',name:'undefined'});}
if(_dt&&_al===0&&_eK===0&&!_ad&&d.init!==null){
const _aM=new Set();_aL(d.id,_aM);
if(_aM.has('require'))_ao=true;}}
return;}
if(_ek.type==='IfStatement'){
_aV(_ek.test,_ad,_al,_eK,nSc,_eL);
if(_ek.test?.type==='Literal'){
if(_ek.test.value){_aV(_ek.consequent,_ad,_al,_eK,nSc,_eL);if(_ek.alternate)_aV(_ek.alternate,_ad,_al,_eK+1,nSc,_eL);}
else{_aV(_ek.consequent,_ad,_al,_eK+1,nSc,_eL);if(_ek.alternate)_aV(_ek.alternate,_ad,_al,_eK,nSc,_eL);}
}else{
const _fd=_ao;
_aV(_ek.consequent,_ad,_al,_eK,nSc,_eL);const ow1=_ao;
_ao=_fd;
if(_ek.alternate){_aV(_ek.alternate,_ad,_al,_eK,nSc,_eL);_ao=ow1&&_ao;}
else _ao=_fd;}
return;}
if(_ek.type==='ConditionalExpression'){
_aV(_ek.test,_ad,_al,_eK,nSc,_eL);
_aV(_ek.consequent,_ad,_al,_eK+1,nSc,_eL);
_aV(_ek.alternate,_ad,_al,_eK+1,nSc,_eL);
return;}
if(_ek.type==='LogicalExpression'){
_aV(_ek.left,_ad,_al,_eK,nSc,_eL);
_aV(_ek.right,_ad,_al,_eK+1,nSc,_eL);
return;}
if(_ek.type==='ForStatement'){
if(_ek.init)_aV(_ek.init,_ad,_al,_eK,nSc,_eL);
if(_ek.test)_aV(_ek.test,_ad,_al,_eK,nSc,_eL);
const dead=_ek.test?.type==='Literal'&&!_ek.test.value;
const _f0=_ek.test===null||(_ek.test?.type==='Literal'&&Boolean(_ek.test.value));
_aV(_ek.body,_ad,_al,dead?_eK+1:(_f0?_eK:_eK+1),nSc,_eL);
if(_ek.update)_aV(_ek.update,_ad,_al,dead?_eK+1:(_f0?_eK:_eK+1),nSc,_eL);
return;}
if(_ek.type==='WhileStatement'){
_aV(_ek.test,_ad,_al,_eK,nSc,_eL);
const _f0=_ek.test?.type==='Literal'&&Boolean(_ek.test.value);
_aV(_ek.body,_ad,_al,_f0?_eK:_eK+1,nSc,_eL);
return;}
if(_ek.type==='ForInStatement'||_ek.type==='ForOfStatement'){
_aV(_ek.right,_ad,_al,_eK,nSc,_eL);
const r=_ek.right;
const _fP=(r?.type==='ArrayExpression'&&r.elements.length===0)||(_ek.type==='ForInStatement'&&r?.type==='ObjectExpression'&&r.properties.length===0)||(r?.type==='Literal'&&(r.value===''||r.value===null));
const _eP=(r?.type==='ArrayExpression'&&r.elements.length>0)||(r?.type==='Literal'&&typeof r.value==='string'&&r.value.length>0);
_aV(_ek.left,_ad,_al,_fP?_eK+1:_eK,nSc,_eL);
const _aM=new Set();
if(_ek.left?.type==='VariableDeclaration'){for(const d of _ek.left.declarations??[])_aL(d.id,_aM);}
else _aL(_ek.left,_aM);
if(!_fP)for(const x of _aM)_fZ(nSc,x,'dyn');
if(_dt&&_al===0&&_eK===0&&!_ad&&_eP&&_aM.has('require'))_ao=true;
_aV(_ek.body,_ad,_al,_eP?_eK:_eK+1,nSc,_eL);
return;}
if(_ek.type==='AssignmentExpression'){
if(_ek.right)_aV(_ek.right,_ad,_al,_eK,nSc,_eL);
if(_ek.left)_aV(_ek.left,_ad,_al,_eK,nSc,_eL);
const _aM=new Set();_aL(_ek.left,_aM);
if(_ek.operator==='='&&_ek.left?.type==='Identifier'){
const rv=_eK===0?(_fs(_ek.right,nSc)??'dyn'):'dyn';
_fZ(nSc,_ek.left.name,rv);
}else{for(const x of _aM)_fZ(nSc,x,'dyn');}
const _fw=_ek.operator==='='&&_ek.left?.type==='Identifier'&&_ek.right?.type==='Identifier'&&_ek.left.name==='require'&&_ek.right.name==='require';
if(_dt&&_al===0&&_eK===0&&!_ad&&!_fw&&(_ek.operator==='='||_ek.operator==='&&=')&&_aM.has('require'))_ao=true;
return;}
if(_ek.type==='UpdateExpression'){
if(_ek.argument?.type==='Identifier')_fZ(nSc,_ek.argument.name,'dyn');
if(_dt&&_al===0&&_eK===0&&!_ad&&_ek.argument?.type==='Identifier'&&_ek.argument.name==='require')_ao=true;
return;}
if(_ek.type==='ImportExpression'&&_ek.source){
const lit=_sEx(_ek.source,nSc);
if(lit!==null){
const{importType,badAttr}=_ec(_ek.options,nSc);
esmSpecs.push({spec:lit,importType,badAttr,isStatic:false});}
}else if(_dt&&!_ad&&!_ao&&_ek.type==='CallExpression'&&Array.isArray(_ek.arguments)&&_ek.arguments.length>=1){
const callee=_ek.callee;
if(callee?.type==='Identifier'&&callee.name==='require'){
const lit=_co(_ek.arguments[0]);
if(lit!==null)cjsRequireSpecs.push(lit);
}else if(callee?.type==='MemberExpression'&&!callee.computed&&callee.object?.type==='Identifier'&&callee.object.name==='require'&&callee.property?.type==='Identifier'&&callee.property.name==='resolve'){
const lit=_co(_ek.arguments[0]);
if(lit!==null)cjsResolveSpecs.push(lit);}}
for(const key of Object.keys(_ek)){
if(key==='loc'||key==='range'||key==='start'||key==='end')continue;
const val=_ek[key];
if(Array.isArray(val)){
for(const c of val)if(c&&typeof c.type==='string')_aV(c,_ad,_al,_eK,nSc,_eL);
}else if(val&&typeof val.type==='string'){
_aV(val,_ad,_al,_eK,nSc,_eL);}}};
const _rSc={m:new Map(),p:null};
_aV(_bK??ast,false,0,0,_rSc,_rSc);
return{esmSpecs,cjsRequireSpecs,cjsResolveSpecs,importBindings,localExportMap,reExportMap,starExports,requiredImports,hasTopLevelAwait};}
function _ap(_ax,_eO){
const _dZ=`${_eO}:${_ax}`;
const _fe=_aK.get(_dZ);
if(_fe!==undefined)return _fe;
let valid=false;
let _fI={
esmSpecs:[],
cjsRequireSpecs:[],
cjsResolveSpecs:[],
importBindings:new Map(),
localExportMap:new Map(),
reExportMap:new Map(),
starExports:[],
requiredImports:[],hasTopLevelAwait:false,};
try{
if(_eO==='cjs'){
const _en=_ax.startsWith('#!')?_ax.replace(/^#![^\r\n]*/,''):_ax;
const ast=_fM.parse(`(function (exports, require, module, __filename, __dirname) {${_en}\n})`,{
ecmaVersion:'latest',
sourceType:'script',
});
vm.compileFunction(_en,['exports','require','module','__filename','__dirname']);
_fI=_dY(ast,'cjs');
}else{
const ast=_fM.parse(_ax,{
ecmaVersion:'latest',
sourceType:_eO==='module'?'module':'script',
allowHashBang:true,
});
if(_eO==='classic')new vm.Script(_ax);
else if(typeof vm.SourceTextModule==='function')new vm.SourceTextModule(_ax);
_fI=_dY(ast,_eO);}
valid=true;
}catch{
valid=false;
const _ed=/(?:^|[^.\w$])(import|from|require(?:\s*\.\s*resolve)?)\s*\(?\s*(['"])([^'"]+)\2/g;
let m;
while((m=_ed.exec(_ax))!==null){
if(_eO==='cjs'&&m[1].startsWith('require')){
if(m[1].includes('resolve'))_fI.cjsResolveSpecs.push(m[3]);
else _fI.cjsRequireSpecs.push(m[3]);
}else _fI.esmSpecs.push({spec:m[3],importType:null,badAttr:false});}}
const res={valid,..._fI};
if(_aK.size>512)_aK.clear();
_aK.set(_dZ,res);
return res;}
function _bn(moduleId,_aQ,_aI,_ak,_bo=new Set()){
const _bf=`${moduleId}::${_aQ}`;
if(_bo.has(_bf))return{status:'circular'};
_bo.add(_bf);
const _bz=_aI.get(moduleId);
if(!_bz||!_bz.valid)return{status:'opaque'};
if(_bz.localExportMap.has(_aQ)){
const _cJ=_bz.localExportMap.get(_aQ);
if(_bz.importBindings.has(_cJ)){
const imp=_bz.importBindings.get(_cJ);
const _aH=_ak(moduleId,imp.spec);
if(_aH.kind==='opaque')return{status:'opaque'};
if(_aH.kind==='json')return imp.importedName==='default'?{status:'found',binding:`${_aH.moduleId}::json::default`}:{status:'not_found'};
return _bn(_aH.moduleId,imp.importedName,_aI,_ak,_bo);}
return{status:'found',binding:`${moduleId}::local::${_cJ}`};}
if(_bz.reExportMap.has(_aQ)){
const{spec,importedName}=_bz.reExportMap.get(_aQ);
const _aH=_ak(moduleId,spec);
if(_aH.kind==='opaque')return{status:'opaque'};
if(_aH.kind==='json')return importedName==='default'?{status:'found',binding:`${_aH.moduleId}::json::default`}:{status:'not_found'};
return _bn(_aH.moduleId,importedName,_aI,_ak,_bo);}
if(_aQ==='default')return{status:'not_found'};
let _ba=null;
let _bA=false;
for(const _eV of _bz.starExports){
const _aH=_ak(moduleId,_eV);
if(_aH.kind==='json')continue;
if(_aH.kind==='opaque'){
_bA=true;
continue;}
const r=_bn(_aH.moduleId,_aQ,_aI,_ak,new Set(_bo));
if(r.status==='ambiguous')return r;
if(r.status==='opaque'){
_bA=true;
continue;}
if(r.status==='found'){
if(_ba!==null&&_ba!==r.binding)return{status:'ambiguous'};
_ba=r.binding;}}
if(_ba!==null)return{status:'found',binding:_ba};
if(_bA)return{status:'opaque'};
return{status:'not_found'};}
function _aF(_dH){
try{return fs.statSync(_dH).isFile();}catch{return false;}}
function _b2(_dH){
try{
const st=fs.statSync(_dH);
return st.isFile()&&st.size>0;
}catch{
return false;}}
function _bS(relPath){
const _eS=path.resolve(rootDir,relPath);
if(!_b2(_eS)){
missing.push(relPath);
return false;}
return true;}
function _di(relPath){
if(!_bS(relPath))return false;
const _eS=path.resolve(rootDir,relPath);
try{
JSON.parse(_bI(fs.readFileSync(_eS,'utf8')));
return true;
}catch{
missing.push(`${relPath} (JSON syntax error)`);
return false;}}
function _dj(_dI){
let dir=path.dirname(_dI);
const _d0=path.resolve(rootDir);
let _bb=null;
while(dir===_d0||dir.startsWith(_d0+path.sep)){
const pj=path.join(dir,'package.json');
if(_aF(pj)){
const _f4=path.relative(rootDir,pj).split(path.sep).join('/');
try{
const _ff=JSON.parse(_bI(fs.readFileSync(pj,'utf8')));
if(_bb===null){
if(_ff?.type==='module')_bb='module';
else if(_ff?.type==='commonjs')_bb='cjs';
else _bb='auto';}
}catch{
missing.push(`${_f4} (invalid package.json)`);
return'invalid';}}
const _fg=path.dirname(dir);
if(_fg===dir)break;
dir=_fg;}
return _bb??'auto';}
const _az=path.resolve(rootDir,'dist-electron');
const _bp=new Map();
const _bB=new Map();
const _cd=[];
const _bc=[];
function _b3(_dJ,spec){
if(!spec||!/^(?:\.\.?\/|file:)/i.test(spec))return null;
try{
const u=new URL(spec,_dJ);
if(u.protocol!=='file:')return null;
if(u.pathname.endsWith('/')){
const _eW=path.resolve(fileURLToPath(u));
if(!_eW.startsWith(_az+path.sep))return null;
return{absTarget:null,urlHref:u.href,dirImport:true};}
const absTarget=path.resolve(fileURLToPath(u));
if(!absTarget.startsWith(_az+path.sep))return null;
return{absTarget,urlHref:u.href};
}catch{
return null;}}
function _cK(_dK,spec){
if(!spec||!/^\.\.?(?:\/|$)/.test(spec))return null;
const _ac=path.resolve(path.dirname(_dK),spec);
if(!_ac.startsWith(_az+path.sep))return null;
_dj(_ac);
const _eo=(_f1)=>{
if(_aF(_f1))return _f1;
for(const ext of['.js','.json','.node']){
if(_aF(_f1+ext))return _f1+ext;}
return null;};
const _d1=(dir)=>{
for(const idx of['index.js','index.json','index.node']){
const cand=path.join(dir,idx);
if(_aF(cand))return cand;}
return null;};
const _fh=(dir)=>{
const _dL=path.join(dir,'package.json');
if(_aF(_dL)){
try{
const pkg=JSON.parse(_bI(fs.readFileSync(_dL,'utf8')));
if(typeof pkg?.main==='string'&&pkg.main.trim()){
const pm=path.resolve(dir,pkg.main);
if(pm.startsWith(_az+path.sep)){
const hit=_eo(pm)??_d1(pm);
if(hit)return hit;}}
}catch{
missing.push(`${path.relative(rootDir,_dL).split(path.sep).join('/')} (invalid package.json)`);
return null;}}
return _d1(dir);};
if(spec.endsWith('/')){
const _fi=_fh(_ac);
if(!_fi){missing.push(`${path.relative(rootDir,_ac).split(path.sep).join('/')}/`);return null;}
return _fi;}
return _eo(_ac)??_fh(_ac)??_ac;}
function _cu(_cq,spec){
const _ae=_b3(_cq,spec);
if(!_ae||!_ae.absTarget)return{kind:'opaque'};
if(/\.json$/i.test(_ae.absTarget))return _b2(_ae.absTarget)?{kind:'json',moduleId:_ae.urlHref}:{kind:'opaque'};
if(!/\.(?:m?js)$/i.test(_ae.absTarget))return{kind:'opaque'};
const _eT=_bB.get(_ae.urlHref);
if(!_eT||!_eT.valid)return{kind:'opaque'};
return{kind:'esm',moduleId:_ae.urlHref};}
function _dM(_cC,_aA,_ac,targetUrlHref){
if(!_ac){missing.push(`${_cC} (ERR_UNSUPPORTED_DIR_IMPORT: '${_aA.spec}')`);return;}
const _aB=path.relative(rootDir,_ac).split(path.sep).join('/');
if(_aA.badAttr){missing.push(`${_cC} (unsupported import attribute for '${_aA.spec}')`);return;}
if(/\.json$/i.test(_ac)){
if(_aA.importType!=='json'&&_aA.importType!=='dynamic'){missing.push(`${_cC} (missing type: "json" import attribute for '${_aA.spec}')`);return;}
_di(_aB);
return;}
if(_aA.importType==='json'){missing.push(`${_cC} (invalid type: "json" import attribute for '${_aA.spec}')`);return;}
if(/\.cjs$/i.test(_ac))_a0(_aB,'cjs');
else if(/\.mjs$/i.test(_ac))_a0(_aB,'module',targetUrlHref);
else if(/\.js$/i.test(_ac))_a0(_aB,_dj(_ac),targetUrlHref);
else{missing.push(`${_cC} (unsupported ESM file extension: '${_aA.spec}')`);}}
function _dN(callerRel,_ac){
const _aB=path.relative(rootDir,_ac).split(path.sep).join('/');
if(/\.json$/i.test(_ac))_di(_aB);
else if(/\.node$/i.test(_ac))_bS(_aB);
else if(/\.mjs$/i.test(_ac)){
_a0(_aB,'module');
_bc.push({callerRel,targetUrlHref:pathToFileURL(_ac).href});
}else if(/\.cjs$/i.test(_ac))_a0(_aB,'cjs');
else if(/\.js$/i.test(_ac)){
const pm=_dj(_ac);
_a0(_aB,pm);
_bc.push({callerRel,targetUrlHref:pathToFileURL(_ac).href});
}else _a0(_aB,'cjs');}
function _a0(relPath,_eO,_cL){
if(_eO==='invalid')return false;
if(!_bS(relPath))return false;
const _eS=path.resolve(rootDir,relPath);
const moduleUrlHref=_cL??pathToFileURL(_eS).href;
const _bf=`${_eO}:${moduleUrlHref}`;
if(_bp.has(_bf))return _bp.get(_bf);
_bp.set(_bf,true);
let src;
try{
src=fs.readFileSync(_eS,'utf8');
}catch{
missing.push(relPath);
_bp.set(_bf,false);
return false;}
let _cM=_eO;
let _a3;
if(_eO==='auto'){
const _ep=_ap(src,'cjs');
if(_ep.valid){_cM='cjs';_a3=_ep;}
else{
const _fj=_ap(src,'module');
if(_fj.valid){_cM='module';_a3=_fj;}
else{_cM='cjs';_a3=_ep;}}
}else{
_a3=_ap(src,_eO);}
const{valid,esmSpecs,cjsRequireSpecs,cjsResolveSpecs,requiredImports}=_a3;
if(!valid){
missing.push(`${relPath} (JavaScript syntax error)`);
_bp.set(_bf,false);}
if(_cM==='module'&&_eS.startsWith(_az+path.sep)){
_bB.set(moduleUrlHref,_a3);}
if(_eS.startsWith(_az+path.sep)){
for(const _aA of esmSpecs){
const _ae=_b3(moduleUrlHref,_aA.spec);
if(_ae)_dM(relPath,_aA,_ae.absTarget,_ae.urlHref);}
for(const spec of cjsRequireSpecs){
const _ac=_cK(_eS,spec);
if(_ac)_dN(relPath,_ac);}
for(const spec of cjsResolveSpecs){
const _ac=_cK(_eS,spec);
if(_ac&&!_aF(_ac)){
missing.push(path.relative(rootDir,_ac).split(path.sep).join('/'));}}
if(_cM==='module'&&valid){
_cd.push({relPath,moduleUrlHref,requiredImports});}}
return valid;}
_bS('dist/index.html');
_a0('dist-electron/electron/main.js','module');
_a0('dist-electron/electron/preload.cjs','cjs');
_a0('dist-electron/core/ledger-worker.js','module');
_a0('dist-electron/core/dsh-runner.js','module');
_a0('src/dsh-plugin/zero-tool-guard.mjs','module');
function _ce(_fk){
const _fl=path.resolve(rootDir,_fk);
if(!fs.existsSync(_fl))return;
for(const ent of fs.readdirSync(_fl,{withFileTypes:true})){
const _cD=path.posix.join(_fk,ent.name);
if(ent.isDirectory())_ce(_cD);
else if(ent.isFile()&&!ent.name.endsWith('.d.ts')&&!ent.name.endsWith('.d.mts')&&!ent.name.endsWith('.d.cts')){
if(ent.name.endsWith('.cts'))_a0(_cD.replace(/^src\//,'dist-electron/').replace(/\.cts$/,'.cjs'),'cjs');
else if(ent.name.endsWith('.mts'))_a0(_cD.replace(/^src\//,'dist-electron/').replace(/\.mts$/,'.mjs'),'module');
else if(ent.name.endsWith('.ts'))_a0(_cD.replace(/^src\//,'dist-electron/').replace(/\.ts$/,'.js'),'module');}}}
for(const sub of['src/electron','src/core','src/bridges','src/shared'])_ce(sub);
for(const{relPath,moduleUrlHref,requiredImports}of _cd){
for(const req of requiredImports){
const _aH=_cu(moduleUrlHref,req.spec);
if(_aH.kind==='json'&&req.importedName!=='default'){
missing.push(`${relPath} (ESM link error: '${req.spec}' does not provide export '${req.importedName}')`);
}else if(_aH.kind==='esm'){
const _b4=_bn(_aH.moduleId,req.importedName,_bB,_cu);
if(_b4.status==='not_found'||_b4.status==='ambiguous'||_b4.status==='circular'){
missing.push(`${relPath} (ESM link error: '${req.spec}' does not provide export '${req.importedName}')`);}}}}
const _bY=(_cE,_fH=new Set())=>{
if(_fH.has(_cE))return false;
_fH.add(_cE);
const _eT=_bB.get(_cE);
if(!_eT||!_eT.valid)return false;
if(_eT.hasTopLevelAwait)return true;
for(const s of _eT.esmSpecs){
if(!s.isStatic)continue;
const r=_b3(_cE,s.spec);
if(r&&_bY(r.urlHref,_fH))return true;}
return false;};
for(const{callerRel,targetUrlHref}of _bc){
if(_bY(targetUrlHref)){
missing.push(`${callerRel} (ERR_REQUIRE_ASYNC_MODULE: cannot require() ES module with top-level await)`);}}
const _fx='http://www.w3.org/1999/xhtml';
const _cN=path.resolve(rootDir,'dist');
const _bC=path.join(_cN,'index.html');
if(fs.existsSync(_bC)){
const html=fs.readFileSync(_bC,'utf8');
const doc=_fN.parse(html,{scriptingEnabled:true});
const _ab=(s)=>String(s??'').replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g,'');
const _ag=(el,_cO)=>{
for(const _f5 of el.attrs??[]){
if(!_f5.prefix&&_f5.name===_cO)return _f5.value;}
return null;};
const _ah=(el,_cO)=>_ag(el,_cO)!==null;
const _bL=[];
const _eq=(_ek,_cv,_fm,_bM)=>{
const _du=Boolean(_ek&&_ek.tagName);
const _eX=Boolean(_du&&_ek.namespaceURI===_fx);
let _aZ=_cv;
let _cr=_fm;
let _bZ=_bM;
if(_eX){
_ek.__parentHtmlEl=_cv;
_ek.__inHead=_fm||_ek.tagName==='head';
_ek.__inMediaFallback=_bM;
_bL.push(_ek);
_aZ=_ek;
if(_ek.tagName==='head')_cr=true;
if(_ek.tagName==='video'||_ek.tagName==='audio'||_ek.tagName==='canvas'){
_bZ=true;}
}else if(_du){
_aZ=null;
_cr=false;}
for(const _cB of _ek?.childNodes??[]){
_eq(_cB,_aZ,_cr,_bZ);}};
_eq(doc,null,false,false);
const _bN=pathToFileURL(_bC);
const _dv=[];
const _cP=[];
let _bq=false;
let _bg=_bN;
const _ee=(_cw)=>{
for(const _dw of _dv){
if(_dw.length===0||_dw.includes("'none'"))return false;
let _dk=false;
for(const tok of _dw){
if(tok==='*'){
_dk=true;
break;}
if(tok==="'self'"&&_cw.protocol==='file:'){
_dk=true;
break;}
if(/^[a-z][a-z0-9+.-]*:$/.test(tok)&&_cw.protocol.toLowerCase()===tok){
_dk=true;
break;}}
if(!_dk)return false;}
return true;};
const _dx=(_d2,_a6)=>{
const _d3=_ah(_d2,'nonce')?_ag(_d2,'nonce'):'';
for(const _dy of _cP){
const _b5=_dy.map((t)=>t.toLowerCase());
if(_b5.length===0||_b5.includes("'none'"))return false;
let _aN=false;
let _ai=false;
for(const tok of _dy){
const _eY=tok.toLowerCase();
if(_eY==="'strict-dynamic'"){
_ai=true;
continue;}
const _c8=/^'nonce-([^']+)'$/i.exec(tok);
if(_c8){
_ai=true;
if(_d3&&_d3===_c8[1]){
_aN=true;}
continue;}
const _cQ=/^'(sha256|sha384|sha512)-([^']+)'$/i.exec(tok);
if(_cQ){
_ai=true;
const alg=_cQ[1].toLowerCase();
const digest=_fL.createHash(alg).update(_a6,'utf8').digest('base64');
if(digest===_cQ[2]){
_aN=true;}}}
if(_aN)continue;
if(!_ai&&_b5.includes("'unsafe-inline'"))continue;
return false;}
return true;};
const _aR=()=>_bg;
const _er=(cp)=>
cp===0||cp>0x10ffff||(cp>=0xd800&&cp<=0xdfff)
?'\ufffd'
:String.fromCodePoint(cp);
const _af=(raw)=>{
const s=String(raw??'');
if(!s.includes('\\'))return s;
let out='';
let i=0;
const n=s.length;
while(i<n){
if(s[i]!=='\\'){
out+=s[i];
i+=1;
continue;}
if(i+1>=n){
out+='\ufffd';
break;}
const _eR=s[i+1];
if(_eR==='\n'||_eR==='\r'||_eR==='\f'){
out+=s[i];
i+=1;
continue;}
const _bh=/^[0-9a-fA-F]{1,6}/.exec(s.slice(i+1,i+7));
if(_bh){
const cp=_eZ(_bh[0],16);
out+=_er(cp);
i+=1+_bh[0].length;
if(s[i]==='\r'&&s[i+1]==='\n')i+=2;
else if(i<n&&/[\t\n\f\r ]/.test(s[i]))i+=1;
continue;}
out+=_eR;
i+=2;}
return out;};
const _bO=(raw,_a1=false)=>{
const s=String(raw??'');
let out='';
let idx=0;
const len=s.length;
while(idx<len){
const c=s[idx];
if(c==='"'||c==="'"){
const q=c;
out+=c;
idx+=1;
while(idx<len){
if(s[idx]==='\\'&&idx+1<len){
out+=s[idx]+s[idx+1];
idx+=2;
continue;}
out+=s[idx];
if(s[idx]===q){
idx+=1;
break;}
idx+=1;}
continue;}
if(c==='/'&&s[idx+1]==='*'){
const end=s.indexOf('*/',idx+2);
idx=end>=0?end+2:len;
out+=' ';
continue;}
if(c==='\\'){
if(idx+1>=len){
out+='\ufffd';
break;}
const _eR=s[idx+1];
if(_eR==='\n'||_eR==='\r'||_eR==='\f'){
out+=c;
idx+=1;
continue;}
const _bh=/^[0-9a-fA-F]{1,6}/.exec(s.slice(idx+1,idx+7));
if(_bh){
const cp=_eZ(_bh[0],16);
const _b6=_er(cp);
if(_a1){
if(/^[a-zA-Z_\u0080-\u{10ffff}]$/u.test(_b6))out+=_b6;
else if(/^[0-9-]$/.test(_b6)&&/[a-zA-Z0-9_]$/.test(out))out+=_b6;
else if(cp<=0x1f||cp===0x7f||/^[0-9-]$/.test(_b6))out+='\\'+_bh[0]+' ';
else out+='\\'+_b6;
}else{
out+=_b6;}
idx+=1+_bh[0].length;
if(s[idx]==='\r'&&s[idx+1]==='\n')idx+=2;
else if(idx<len&&/[\t\n\f\r ]/.test(s[idx]))idx+=1;
continue;}
if(_a1&&!/[a-zA-Z0-9_-]/.test(_eR)){
out+='\\'+_eR;
}else{
out+=_eR;}
idx+=2;
continue;}
out+=c;
idx+=1;}
return out;};
const _bW=new Set(['only','not','and','or','layer']);
const _at=new Map([
['width','length'],
['height','length'],
['device-width','length'],
['device-height','length'],
['aspect-ratio','ratio'],
['device-aspect-ratio','ratio'],
['resolution','resolution'],
['device-pixel-ratio','number'],
['-webkit-device-pixel-ratio','number'],
['color','integer'],
['color-index','integer'],
['monochrome','integer'],
['horizontal-viewport-segments','integer'],
['vertical-viewport-segments','integer'],
['grid',new Set(['0','1'])],
['-webkit-transform-3d',new Set(['0','1'])],
['transform-3d',new Set(['0','1'])],
['orientation',new Set(['portrait','landscape'])],
['scan',new Set(['interlace','progressive'])],
['update',new Set(['none','slow','fast'])],
['overflow-block',new Set(['none','scroll','optional-paged','paged'])],
['overflow-inline',new Set(['none','scroll'])],
['color-gamut',new Set(['srgb','p3','rec2020'])],
['dynamic-range',new Set(['standard','high'])],
['video-dynamic-range',new Set(['standard','high'])],
['pointer',new Set(['none','coarse','fine'])],
['any-pointer',new Set(['none','coarse','fine'])],
['hover',new Set(['none','hover'])],
['any-hover',new Set(['none','hover'])],
['prefers-color-scheme',new Set(['light','dark'])],
['prefers-contrast',new Set(['no-preference','more','less','custom'])],
['prefers-reduced-motion',new Set(['no-preference','reduce'])],
['prefers-reduced-transparency',new Set(['no-preference','reduce'])],
['prefers-reduced-data',new Set(['no-preference','reduce'])],
['forced-colors',new Set(['none','active'])],
['inverted-colors',new Set(['none','inverted'])],
['scripting',new Set(['none','initial-only','enabled'])],
['display-mode',new Set(['fullscreen','standalone','minimal-ui','browser','window-controls-overlay','picture-in-picture'])],
['nav-controls',new Set(['none','back'])],]);
const _cx=new Set([
'px','em','rem','ex','rex','cap','rcap','ch','rch','ic','ric','lh','rlh',
'vw','vh','vi','vb','vmin','vmax','svw','svh','svi','svb','svmin','svmax',
'lvw','lvh','lvi','lvb','lvmin','lvmax','dvw','dvh','dvi','dvb','dvmin','dvmax',
'cqw','cqh','cqi','cqb','cqmin','cqmax','cm','mm','q','in','pt','pc',]);
const _bF=new Set(['dpi','dpcm','dppx','x']);
const _ef=new Set(['s','ms']);
const _dO=new Set(['deg','grad','rad','turn']);
const _eg=new Set(['hz','khz']);
const _eh=new Set(['fr']);
const _a2=(m)=>{
if(!m)return null;
const _cR=[];
for(const k of['L','R','T','A','F','X','P']){const v=m[k]||0;if(v!==0)_cR.push(`${k}:${v}`);}
return _cR.join(',');};
const _es=(a,b,sign)=>{
const out={};
for(const k of['L','R','T','A','F','X','P'])out[k]=(a[k]||0)+sign*(b[k]||0);
return out;};
const _cf=(_dw)=>{
const _d4=[[]];
for(const t of _dw){
if(t.type==='Operator'&&_ab(t.value)===',')_d4.push([]);
else if(t.type!=='WhiteSpace')_d4[_d4.length-1].push(t);}
return _d4;};
const _aa=(_e0)=>{
const _f6=(_e0??[]).filter((t)=>t&&t.type!=='WhiteSpace');
if(_f6.length===0)return null;
const _bT=[[]];
for(let i=0;i<_f6.length;i+=1){
const t=_f6[i];
if(t.type==='Operator'&&(_ab(t.value)==='+'||_ab(t.value)==='-')){
if(_bT[_bT.length-1].length===0)return null;
_bT.push([]);
}else{
_bT[_bT.length-1].push(t);}}
let _fn=null,_et=null;
for(const _fQ of _bT){
if(_fQ.length===0)return null;
let _cS=_br(_fQ[0]);
if(!_cS)return null;
for(let j=1;j<_fQ.length;j+=2){
const _fy=_fQ[j],_d5=_fQ[j+1];
if(!_fy||!_d5||_fy.type!=='Operator')return null;
const op=_ab(_fy.value);
const _f7=_br(_d5);
if(!_f7)return null;
if(op==='*')_cS=_es(_cS,_f7,1);
else if(op==='/')_cS=_es(_cS,_f7,-1);
else return null;}
const sig=_a2(_cS);
if(_et===null){_fn=_cS;_et=sig;}
else if(_et!==sig)return null;}
return _fn;};
function _br(tok){
if(!tok||typeof tok!=='object')return null;
if(tok.type==='Number')return{};
if(tok.type==='Percentage')return{P:1};
if(tok.type==='Identifier'){
const id=_af(tok.name).toLowerCase();
if(id==='pi'||id==='e'||id==='infinity'||id==='-infinity'||id==='nan')return{};
return null;}
if(tok.type==='Dimension'){
const u=_af(tok.unit).toLowerCase();
if(_cx.has(u))return{L:1};
if(_bF.has(u))return{R:1};
if(_ef.has(u))return{T:1};
if(_dO.has(u))return{A:1};
if(_eg.has(u))return{F:1};
if(_eh.has(u))return{X:1};
return null;}
if(tok.type==='Parentheses')return _aa(tok.children);
if(tok.type==='Function'){
const fn=_af(tok.name).toLowerCase();
if(fn==='calc')return _aa(tok.children);
const _eM=_cf(tok.children??[]);
if(_eM.some((a)=>a.length===0))return null;
if(fn==='min'||fn==='max'||fn==='hypot'){
let m=null,s=null;
for(const a of _eM){
const am=_aa(a);
if(!am)return null;
const as=_a2(am);
if(s!==null&&s!==as)return null;
m=am;s=as;}
return m;}
if(fn==='clamp'){
if(_eM.length!==3)return null;
let m=null,s=null;
for(let idx=0;idx<3;idx+=1){
const a=_eM[idx];
if((idx===0||idx===2)&&a.length===1&&a[0].type==='Identifier'&&_af(a[0].name).toLowerCase()==='none')continue;
const am=_aa(a);
if(!am)return null;
const as=_a2(am);
if(s!==null&&s!==as)return null;
m=am;s=as;}
return m;}
if(fn==='abs'||fn==='sign'){
if(_eM.length!==1)return null;
const am=_aa(_eM[0]);
return am?(fn==='sign'?{}:am):null;}
if(fn==='sqrt'||fn==='exp'){
if(_eM.length!==1)return null;
return _a2(_aa(_eM[0]))===''?{}:null;}
if(fn==='pow'){
if(_eM.length!==2)return null;
return _a2(_aa(_eM[0]))===''&&_a2(_aa(_eM[1]))===''?{}:null;}
if(fn==='log'){
if(_eM.length!==1&&_eM.length!==2)return null;
return _eM.every((a)=>_a2(_aa(a))==='')?{}:null;}
if(fn==='sin'||fn==='cos'||fn==='tan'){
if(_eM.length!==1)return null;
const s=_a2(_aa(_eM[0]));
return s===''||s==='A:1'?{}:null;}
if(fn==='asin'||fn==='acos'||fn==='atan'){
if(_eM.length!==1)return null;
return _a2(_aa(_eM[0]))===''?{A:1}:null;}
if(fn==='atan2'){
if(_eM.length!==2)return null;
const s0=_a2(_aa(_eM[0])),s1=_a2(_aa(_eM[1]));
return s0!==null&&s0===s1?{A:1}:null;}
if(fn==='mod'||fn==='rem'){
if(_eM.length!==2)return null;
const m0=_aa(_eM[0]),m1=_aa(_eM[1]);
return m0&&m1&&_a2(m0)===_a2(m1)?m0:null;}
if(fn==='round'){
let start=0;
if(_eM.length>=2&&_eM[0].length===1&&_eM[0][0].type==='Identifier'&&/^(?:nearest|up|down|to-zero)$/i.test(_af(_eM[0][0].name)))start=1;
const _cT=_eM.slice(start);
if(_cT.length!==1&&_cT.length!==2)return null;
const m0=_aa(_cT[0]);
if(!m0)return null;
if(_cT.length===2){const m1=_aa(_cT[1]);if(!m1||_a2(m0)!==_a2(m1))return null;}
else if(_a2(m0)!=='')return null;
return m0;}}
return null;}
const _cF=(_bs)=>{
try{
const vAst=_ay.toPlainObject(_ay.parse(_bs,{context:'value'}));
return _a2(_aa(vAst?.children));
}catch{
return null;}};
const _cg=(kind,_am,_aC)=>{
if(!_am||typeof _am!=='object')return false;
const _bs=_am.loc?_ab(_aC.slice(_am.loc.start.offset,_am.loc.end.offset)):'';
if(!_bs)return false;
if(kind==='length'){
if(_ay.lexer.matchType('length',_bs).error!==null)return false;
if(_am.type==='Number')return Number(_am.value)===0;
if(_am.type==='Dimension')return _cx.has(_af(_am.unit).toLowerCase());
return _cF(_bs)==='L:1';}
if(kind==='resolution'){
if(_ay.lexer.matchType('resolution',_bs).error!==null)return false;
if(_am.type==='Dimension')return Number(_am.value)>=0&&_bF.has(_af(_am.unit).toLowerCase());
return _cF(_bs)==='R:1';}
if(kind==='number'){
if(_ay.lexer.matchType('number',_bs).error!==null)return false;
if(_am.type==='Number')return Number(_am.value)>=0;
return _cF(_bs)==='';}
if(kind==='integer'){
if(_ay.lexer.matchType('integer',_bs).error!==null)return false;
if(_am.type==='Number')return /^[+-]?\d+$/.test(String(_am.value))&&Number(_am.value)>=0;
return _cF(_bs)==='';}
if(kind==='ratio'){
if(/%/.test(_bs)||_ay.lexer.matchType('ratio',_bs).error!==null)return false;
return true;}
if(kind instanceof Set){
if(_am.type==='Identifier')return kind.has(_af(_am.name).toLowerCase());
if(_am.type==='Number')return kind.has(String(_am.value));}
return false;};
const kNot=(v)=>(v==='true'?'false':v==='false'?'true':'unknown');
const kAnd=(a,b)=>(a==='false'||b==='false'?'false':a==='true'&&b==='true'?'true':'unknown');
const kOr=(a,b)=>(a==='true'||b==='true'?'true':a==='false'&&b==='false'?'false':'unknown');
const _eu=(s)=>{const o=new Set();for(const v of s)o.add(kNot(v));return o;};
const _ev=(s1,s2,fn)=>{const o=new Set();for(const a of s1)for(const b of s2)o.add(fn(a,b));return o;};
const _cG=(_ek,_fz,_aC)=>{
if(!_ek||typeof _ek!=='object'||_ek.type==='Raw')return null;
if(_ek.type==='GeneralEnclosed'){
if(_ek.function===null&&Array.isArray(_ek.children)&&_ek.children.length===1&&_ek.children[0]?.type==='Raw'){
const _bU=_ab(_ek.children[0].value??'');
if(_bU.includes('=')&&!/[<>]/.test(_bU)){
const _cU=_bU.split('=');
if(_cU.length===2&&_ab(_cU[0])&&_ab(_cU[1])){
const _fR=`(${_ab(_cU[0])} <= ${_ab(_cU[1])})`;
try{
const _e1=_ay.toPlainObject(_ay.parse(_fR,{context:'mediaQuery',positions:true}));
const _c9=_e1?.condition?.children?.[0];
if(_c9?.type==='FeatureRange')return _cG(_c9,false,_fR);
}catch{
return null;}}
return null;}
if(/^[a-zA-Z_-][a-zA-Z0-9_-]*\s*:\s*$/.test(_bU))return null;
if(/^[a-zA-Z_-][a-zA-Z0-9_-]*(?:[\t\n\f\r :]|$)/.test(_bU)&&!/[<>]/.test(_bU))return new Set(['unknown']);
return null;}
if(typeof _ek.function==='string'&&_ek.function.length>0)return new Set(['unknown']);
return null;}
if(_ek.type==='Condition'){
const ch=_ek.children??[];
if(ch.length===2&&ch[0]?.type==='Identifier'&&_af(ch[0].name).toLowerCase()==='not'){
const _ew=_cG(ch[1],true,_aC);
return _ew?_eu(_ew):null;}
if(ch.length<1||ch.length%2!==1)return null;
let _ch=null,acc=null;
for(let idx=0;idx<ch.length;idx+=1){
if(idx%2===0){
const st=_cG(ch[idx],true,_aC);
if(!st)return null;
acc=acc===null?st:_ev(acc,st,_ch==='or'?kOr:kAnd);
}else{
if(ch[idx]?.type!=='Identifier')return null;
const op=_af(ch[idx].name).toLowerCase();
if(op!=='and'&&op!=='or')return null;
if(op==='or'&&!_fz)return null;
if(_ch!==null&&_ch!==op)return null;
_ch=op;}}
return acc;}
if(_ek.type==='Feature'){
const _dP=_af(_ek.name).toLowerCase();
if(_ek.value===null){
if(/^(?:-webkit-)?(?:min|max)-/.test(_dP))return new Set(['unknown']);
return _at.has(_dP)?new Set(['true','false']):new Set(['unknown']);}
if(_ek.value.type==='Raw'&&_ab(_ek.value.value??'')==='')return null;
let _a4=_dP,_cV=false;
if(_a4.startsWith('-webkit-min-')||_a4.startsWith('-webkit-max-')){_a4='-webkit-'+_a4.slice(12);_cV=true;}
else if(_a4.startsWith('min-')||_a4.startsWith('max-')){_a4=_a4.slice(4);_cV=true;}
const kind=_at.get(_a4);
if(!kind||(_cV&&kind instanceof Set))return new Set(['unknown']);
return _cg(kind,_ek.value,_aC)?new Set(['true','false']):new Set(['unknown']);}
if(_ek.type==='FeatureRange'){
if(_ek.right===null){
const _dl=_ek.left?.type==='Identifier',_fA=_ek.middle?.type==='Identifier';
if(_dl===_fA)return null;
const _fS=_dl?_ek.left:_ek.middle,_am=_dl?_ek.middle:_ek.left;
const kind=_at.get(_af(_fS.name).toLowerCase());
if(!kind||kind instanceof Set)return new Set(['unknown']);
return _cg(kind,_am,_aC)?new Set(['true','false']):new Set(['unknown']);}
if(_ek.middle?.type!=='Identifier'||_ek.left?.type==='Identifier'||_ek.right?.type==='Identifier')return null;
const c1=_ek.leftComparison,c2=_ek.rightComparison;
const _e2=(c1==='<'||c1==='<=')&&(c2==='<'||c2==='<=');
const _dQ=(c1==='>'||c1==='>=')&&(c2==='>'||c2==='>=');
if(!_e2&&!_dQ)return null;
const kind=_at.get(_af(_ek.middle.name).toLowerCase());
if(!kind||kind instanceof Set)return new Set(['unknown']);
return _cg(kind,_ek.left,_aC)&&_cg(kind,_ek.right,_aC)?new Set(['true','false']):new Set(['unknown']);}
return null;};
const _fB=(rawQ)=>{
const q=_ab(_bO(rawQ,false));
if(q===''||_ay.lexer.matchType('media-query',q).error!==null)return'never';
let _dm;
try{_dm=_ay.toPlainObject(_ay.parse(q,{context:'mediaQuery',positions:true}));}catch{return'never';}
if(!_dm||_dm.type!=='MediaQuery')return'never';
const modifier=_dm.modifier?_af(_dm.modifier).toLowerCase():'';
const mediaType=_dm.mediaType?_af(_dm.mediaType).toLowerCase():null;
if(mediaType!==null&&_bW.has(mediaType))return'never';
const _ex=_dm.condition!==null?_cG(_dm.condition,mediaType===null,q):new Set(['true']);
if(!_ex)return'never';
const _fC=mediaType===null||mediaType==='all'||mediaType==='screen'?new Set(['true']):new Set(['false']);
let _cH=_ev(_fC,_ex,kAnd);
if(modifier==='not')_cH=_eu(_cH);
if(!_cH.has('true'))return'never';
return _cH.size===1?'always':'conditional';};
const _a7=(_bP)=>{
if(_bP===null||_bP===undefined)return'always';
const _bk=_ab(_bO(String(_bP),false));
if(_bk==='')return'always';
const _cR=[];
let cur='';
let _fD=0;
for(let i=0;i<_bk.length;i+=1){
const ch=_bk[i];
if(ch==='"'||ch==="'"){
const q=ch;
cur+=ch;
i+=1;
while(i<_bk.length){
if(_bk[i]==='\\'&&i+1<_bk.length){
cur+=_bk[i]+_bk[i+1];
i+=2;
continue;}
cur+=_bk[i];
if(_bk[i]===q)break;
i+=1;}
continue;}
if(ch==='(')_fD+=1;
else if(ch===')')_fD-=1;
else if(ch===','&&_fD===0){
_cR.push(cur);
cur='';
continue;}
cur+=ch;}
_cR.push(cur);
let _b0=false;
for(const p of _cR){
const cls=_fB(p);
if(cls==='always')return'always';
if(cls==='conditional')_b0=true;}
return _b0?'conditional':'never';};
const _e3=new Set([
'active','after','any-link','autofill','backdrop','before','checked','default',
'defined','dir','disabled','empty','enabled','file-selector-button','first-child',
'first-letter','first-line','first-of-type','focus','focus-visible','focus-within',
'fullscreen','future','grammar-error','has','host','host-context','hover','in-range',
'indeterminate','invalid','is','lang','last-child','last-of-type','link','marker',
'modal','not','nth-child','nth-last-child','nth-last-of-type','nth-of-type',
'only-child','only-of-type','open','optional','out-of-range','part','past','paused',
'picture-in-picture','placeholder','placeholder-shown','playing','popover-open',
'read-only','read-write','required','root','scope','selection','slotted',
'spelling-error','state','target','target-text','user-invalid','user-valid',
'valid','visited','where',]);
const _bG=new Set(['woff2','woff','truetype','opentype','collection']);
const _bX=new Set([
'color-colrv0','color-colrv1','color-sbix','color-cbdt',
'features-opentype','features-aat','variations','palettes',]);
const _cs=(_bQ)=>{
if(!_bQ||typeof _bQ!=='object')return false;
if(_bQ.type==='Raw')return false;
if(_bQ.type==='PseudoClassSelector'||_bQ.type==='PseudoElementSelector'){
const _fT=_af(_bQ.name).toLowerCase();
if(!_fT.startsWith('-webkit-')&&!_e3.has(_fT)){
return false;}}
for(const k of Object.keys(_bQ)){
if(k==='loc')continue;
const v=_bQ[k];
if(Array.isArray(v)){
for(const _fE of v){
if(_fE&&typeof _fE==='object'&&!_cs(_fE))return false;}
}else if(v&&typeof v==='object'&&!_cs(v)){
return false;}}
return true;};
const _e4=(_am)=>{
let sawVar=false;
let invalidVar=false;
const _ey=(n)=>{
if(!n||typeof n!=='object'||invalidVar)return;
if(n.type==='Function'){
const fn=_af(n.name).toLowerCase();
if(fn==='var'){
sawVar=true;
const ch=n.children??[];
if(
ch.length===0||
ch[0]?.type!=='Identifier'||
!_af(ch[0].name).startsWith('--')||
_af(ch[0].name).length<3||
(ch.length>=2&&(ch[1]?.type!=='Operator'||ch[1]?.value!==','))
){
invalidVar=true;
return;}
}else if(fn==='env'){
sawVar=true;
const ch=n.children??[];
if(ch.length===0||ch[0]?.type!=='Identifier'){
invalidVar=true;
return;}}}
if(Array.isArray(n.children)){
for(const c of n.children)_ey(c);}};
_ey(_am);
return{sawVar,invalidVar};};
const _ci=(_ek,_aW)=>{
if(!_ek||typeof _ek!=='object')return null;
if(_ek.type==='SupportsDeclaration'){
return _ci(_ek.declaration,_aW);}
if(_ek.type==='Declaration'){
const _f2=_af(_ek.property);
if(!_f2||!_ek.value)return false;
if(_f2.startsWith('--')&&_f2.length>=3)return true;
if(!_ek.value.loc)return false;
const _dR=_aW.slice(_ek.value.loc.start.offset,_ek.value.loc.end.offset);
const _ez=_ab(_bO(_dR,false));
if(!_ez)return false;
const _dz=_f2.toLowerCase();
if(!_ay.lexer.properties[_dz])return false;
const _d6=_e4(_ek.value);
if(_d6.invalidVar)return false;
if(_d6.sawVar)return true;
return _ay.lexer.matchProperty(_dz,_ez).error===null;}
if(_ek.type==='FeatureFunction'){
const _e5=_af(_ek.feature).toLowerCase();
if(_e5==='selector'&&_ek.value?.loc){
const _dS=_aW.slice(_ek.value.loc.start.offset,_ek.value.loc.end.offset);
const _eA=_ab(_bO(_dS,true));
if(!_eA||_ay.lexer.matchType('complex-real-selector-list',_eA).error!==null){
return false;}
return _cs(_ek.value);}
return false;}
if(_ek.type==='Condition'){
const ch=_ek.children??[];
if(ch.length===2&&ch[0]?.type==='Identifier'&&_af(ch[0].name).toLowerCase()==='not'){
const _ew=_ci(ch[1],_aW);
return _ew===null?null:!_ew;}
if(ch.length<1||ch.length%2!==1)return null;
let _ch=null;
const _f8=[];
for(let idx=0;idx<ch.length;idx+=1){
if(idx%2===0){
const v=_ci(ch[idx],_aW);
if(v===null)return null;
_f8.push(v);
}else{
if(ch[idx]?.type!=='Identifier')return null;
const op=_af(ch[idx].name).toLowerCase();
if(op!=='and'&&op!=='or')return null;
if(_ch!==null&&_ch!==op)return null;
_ch=op;}}
return _ch==='or'?_f8.some(Boolean):_f8.every(Boolean);}
if(_ek.type==='GeneralEnclosed'){
if(typeof _ek.function==='string'){
const fn=_af(_ek.function).toLowerCase();
const _fF=(_ek.children??[]).filter((c)=>c&&c.type!=='WhiteSpace');
if(_fF.length===1&&_fF[0].type==='Identifier'){
const _d7=_af(_fF[0].name).toLowerCase();
if(fn==='font-format')return _bG.has(_d7);
if(fn==='font-tech')return _bX.has(_d7);}}
return false;}
return null;};
const _dn=(_fo,_bl)=>{
if(typeof _fo!=='string')return null;
const _bm=_ab(_fo);
if(!_bm||_bm.startsWith('#')||/^(?:https?:|data:|blob:|mailto:|javascript:|about:)/i.test(_bm)){
return null;}
if(_bm.startsWith('//')){
return{invalid:_bm};}
let _cj;
try{
_cj=new URL(_bm,_bl);
}catch{
return{invalid:_bm};}
if(_cj.protocol!=='file:'||_cj.pathname.endsWith('/')){
return{invalid:_bm};}
let absTarget;
try{
absTarget=path.resolve(fileURLToPath(_cj));
}catch{
return{invalid:_bm};}
if(!absTarget.startsWith(_cN+path.sep)){
return{invalid:_bm};}
return{
absTarget,
urlHref:_cj.href,
relPath:path.posix.join('dist',path.relative(_cN,absTarget).split(path.sep).join('/')),};};
const _cy=(_aO)=>{
if(typeof _aO!=='string')return[];
const _da=[];
let i=0;
const n=_aO.length;
while(i<n){
while(i<n&&/[\t\n\f\r ,]/.test(_aO[i]))i+=1;
if(i>=n)break;
const start=i;
while(i<n&&!/[\t\n\f\r ]/.test(_aO[i]))i+=1;
let _ck=_aO.slice(start,i);
const _aT=[];
const _cW=_ck.replace(/,+$/,'');
if(_cW.length!==_ck.length){
_ck=_cW;
}else{
let _bD='';
let _cl=false;
while(i<n){
const ch=_aO[i];
if(!_cl&&ch===','){
i+=1;
if(_bD)_aT.push(_bD);
_bD='';
break;}
if(!_cl&&/[\t\n\f\r ]/.test(ch)){
if(_bD){
_aT.push(_bD);
_bD='';}
i+=1;
continue;}
if(ch==='(')_cl=true;
else if(ch===')'&&_cl)_cl=false;
_bD+=ch;
i+=1;}
if(_bD)_aT.push(_bD);}
if(!_ck)continue;
let _ei=null;
let density=null;
let _d8=null;
let _bt=false;
for(const d of _aT){
if(/^[+-]?\d+w$/.test(d)){
const val=Number(d.slice(0,-1));
if(_ei!==null||density!==null||!Number.isInteger(val)||val<=0||d.startsWith('+')){
_bt=true;
}else{
_ei=val;}
}else if(/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?x$/.test(d)){
const val=Number(d.slice(0,-1));
if(_ei!==null||density!==null||_d8!==null||!Number.isFinite(val)||val<0||d.startsWith('+')){
_bt=true;
}else{
density=val;}
}else if(/^[+-]?\d+h$/.test(d)){
const val=Number(d.slice(0,-1));
if(_d8!==null||density!==null||!Number.isInteger(val)||val<=0||d.startsWith('+')){
_bt=true;
}else{
_d8=val;}
}else{
_bt=true;}}
if(_d8!==null&&_ei===null)_bt=true;
if(_bt)continue;
_da.push({
url:_ck,
hasW:_ei!==null,
density:_ei===null?(density??1.0):null,
});}
return _da;};
const _cX=(_aO,_cY)=>{
const _eB=_aO!==null?_cy(_aO):[];
const _fJ=_eB.map((c)=>c.url);
const _cm=_eB.some((c)=>c.hasW||c.density===1);
if(!_cm&&_cY!==null){
_fJ.push(_cY);}
return _fJ;};
const _aw=(_fU,_f9,_bl)=>{
const _ae=_dn(_fU,_bl);
if(!_ae)return null;
if('invalid'in _ae){
missing.push(`dist/index.html (invalid ${_f9}: ${_ae.invalid})`);
return null;}
_bS(_ae.relPath);
return _ae;};
const _bi=new Set();
const _do=(_dT,_bu,_dp=false)=>{
const _ct=_bO(_dT,true);
let _d9;
try{
_d9=_ay.toPlainObject(
_ay.parse(_ct,{
context:_dp?'declarationList':'stylesheet',
positions:true,
parseCustomProperty:true,
}));
}catch{
return;}
const _aD=(_ek)=>{
if(!_ek||typeof _ek!=='object')return;
if(_ek.type==='Atrule'){
const _eC=_af(_ek.name).toLowerCase();
if(_eC==='import'){
if(_ek.block!==null||!_ek.prelude?.loc)return;
const _aE=_ek.prelude.children??[];
if(_aE.length===0)return;
const _dq=_aE[0];
let _cZ=null;
if((_dq.type==='String'||_dq.type==='Url')&&typeof _dq.value==='string'){
_cZ=_dq.value;
}else if(
_dq.type==='Function'&&
_af(_dq.name).toLowerCase()==='url'&&
_dq.children?.[0]?.type==='String'&&
typeof _dq.children[0].value==='string'
){
_cZ=_dq.children[0].value;
}else{
return;}
let idx=1;
if(_aE[idx]?.type==='Identifier'&&_af(_aE[idx].name).toLowerCase()==='layer'){
idx+=1;
}else if(_aE[idx]?.type==='Function'&&_af(_aE[idx].name).toLowerCase()==='layer'){
if((_aE[idx].children??[]).length===0)return;
idx+=1;}
if(_aE[idx]?.type==='Function'&&_af(_aE[idx].name).toLowerCase()==='supports'){
const _bd=_aE[idx].children??[];
if(_bd.length!==1||_ci(_bd[0],_ct)!==true){
return;}
idx+=1;}
const _cz=_aE[idx-1];
const _c3=_cz?.loc
?_ct.slice(_cz.loc.end.offset,_ek.prelude.loc.end.offset)
:'';
if(_a7(_c3)==='never')return;
const _b7=_aw(_cZ,'css @import',_bu);
if(_b7&&/\.css$/i.test(_b7.absTarget)){
_c0(_b7.absTarget);}
return;}
if(_eC==='media'){
if(!_ek.block)return;
const _e6=_ek.prelude?.loc
?_ct.slice(_ek.prelude.loc.start.offset,_ek.prelude.loc.end.offset)
:'';
if(_a7(_e6)!=='never'){
_aD(_ek.block);}
return;}
if(_eC==='supports'){
if(!_ek.block||!_ek.prelude)return;
const _bd=_ek.prelude.children??[];
if(_bd.length===1&&_ci(_bd[0],_ct)===true){
_aD(_ek.block);}
return;}
if(_ek.block)_aD(_ek.block);
return;}
if(_ek.type==='Url'){
if(typeof _ek.value==='string'){
_aw(_ek.value,'css url()',_bu);}
return;}
if(_ek.type==='Function'){
const _eD=_af(_ek.name).toLowerCase();
if(_eD==='url'){
const _fK=_ek.children?.[0];
if(_fK?.type==='String'&&typeof _fK.value==='string'){
_aw(_fK.value,'css url()',_bu);
}else if(_fK?.loc){
const _fp=_ab(
_af(_ct.slice(_fK.loc.start.offset,_ek.loc?_ek.loc.end.offset-1:_fK.loc.end.offset)));
if(_fp)_aw(_fp,'css url()',_bu);}
return;}
if(_eD==='image-set'||_eD==='-webkit-image-set'){
for(const _cB of _ek.children??[]){
if(!_cB||typeof _cB!=='object')continue;
if(_cB.type==='String'&&typeof _cB.value==='string'){
_aw(_cB.value,'css image-set()',_bu);
}else if(_cB.type==='Function'&&_af(_cB.name).toLowerCase()==='type'){
continue;
}else{
_aD(_cB);}}
return;}}
if(Array.isArray(_ek.children)){
for(const _cB of _ek.children)_aD(_cB);}
if(_ek.block&&typeof _ek.block==='object'){
_aD(_ek.block);}
if(_ek.value&&typeof _ek.value==='object'){
_aD(_ek.value);}};
_aD(_d9);};
const _c0=(_bV)=>{
if(_bi.has(_bV))return;
_bi.add(_bV);
let _db;
try{
_db=fs.readFileSync(_bV,'utf8');
}catch{
return;}
_do(_db,pathToFileURL(_bV),false);};
const _bv=new Map();
const _b8=new Map();
const _be=new Map();
const _cA=(_aS,spec)=>{
if(!spec||!/^(?:\.\.?\/|\/|file:)/i.test(spec))return{kind:'opaque'};
const _fG=_aS instanceof URL?_aS:new URL(_aS);
const _ae=_dn(spec,_fG);
if(!_ae||'invalid'in _ae)return{kind:'opaque'};
if(/\.json$/i.test(_ae.absTarget))return _b2(_ae.absTarget)?{kind:'json',moduleId:_ae.urlHref}:{kind:'opaque'};
if(!/\.(?:m?js)$/i.test(_ae.absTarget))return{kind:'opaque'};
const _eT=_b8.get(_ae.urlHref);
if(!_eT||!_eT.valid)return{kind:'opaque'};
return{kind:'esm',moduleId:_ae.urlHref};};
const _cn=[];
const _c1=(ownerLabel,baseUrlOrHref,requiredImports)=>{
_cn.push({ownerLabel,baseUrlOrHref,requiredImports});};
const _c4=()=>{
for(const{ownerLabel,baseUrlOrHref,requiredImports}of _cn){
for(const req of requiredImports){
const _aH=_cA(baseUrlOrHref,req.spec);
if(_aH.kind==='json'&&req.importedName!=='default'){
missing.push(`${ownerLabel} (ESM link error: '${req.spec}' does not provide export '${req.importedName}')`);
}else if(_aH.kind==='esm'){
const _b4=_bn(_aH.moduleId,req.importedName,_b8,_cA);
if(_b4.status==='not_found'||_b4.status==='ambiguous'||_b4.status==='circular'){
missing.push(`${ownerLabel} (ESM link error: '${req.spec}' does not provide export '${req.importedName}')`);}}}}};
const _bj=(_ga,_dr,ownerLabel='dist/index.html')=>{
let _as=0;
for(const _fE of _ga){
const _aA=typeof _fE==='string'?{spec:_fE,importType:null,badAttr:false}:_fE;
const spec=_aA?.spec;
if(!spec||!/^(?:\.\.?\/|\/|file:)/i.test(spec))continue;
const _aq=_aw(spec,'esm import',_dr);
if(_aq){
if(_aA.badAttr){missing.push(`${ownerLabel} (unsupported import attribute for '${spec}')`);continue;}
if(/\.json$/i.test(_aq.absTarget)){
if(_aA.importType!=='json'&&_aA.importType!=='dynamic')missing.push(`${ownerLabel} (missing type: "json" import attribute for '${spec}')`);
else if(_di(_aq.relPath))_as+=1;
}else{
if(_aA.importType==='json'){missing.push(`${ownerLabel} (invalid type: "json" import attribute for '${spec}')`);continue;}
if(/\.(?:m?js)$/i.test(_aq.absTarget)){
if(_au(_aq.absTarget,_aq.urlHref))_as+=1;
}else if(/\.cjs$/i.test(_aq.absTarget)){
if(_a0(_aq.relPath,'cjs'))_as+=1;
}else{
missing.push(`${ownerLabel} (unsupported ESM file extension: '${spec}')`);}}}}
return _as;};
function _au(_av,moduleUrlHref=pathToFileURL(_av).href){
if(_bv.has(moduleUrlHref))return _bv.get(moduleUrlHref);
_bv.set(moduleUrlHref,true);
const relPath=path.posix.join('dist',path.relative(_cN,_av).split(path.sep).join('/'));
let _ax;
try{
_ax=fs.readFileSync(_av,'utf8');
}catch{
missing.push(relPath);
_bv.set(moduleUrlHref,false);
return false;}
const _a3=_ap(_ax,'module');
const{valid,esmSpecs,requiredImports}=_a3;
_b8.set(moduleUrlHref,_a3);
if(!valid){
missing.push(`${relPath} (JavaScript syntax error)`);
_bv.set(moduleUrlHref,false);}
_bj(esmSpecs,new URL(moduleUrlHref),relPath);
if(valid)_c1(relPath,moduleUrlHref,requiredImports);
return valid;}
function _aJ(_av){
if(_be.has(_av))return _be.get(_av);
_be.set(_av,true);
const relPath=path.posix.join('dist',path.relative(_cN,_av).split(path.sep).join('/'));
let _ax;
try{
_ax=fs.readFileSync(_av,'utf8');
}catch{
missing.push(relPath);
_be.set(_av,false);
return false;}
const{valid,esmSpecs}=_ap(_ax,'classic');
if(!valid){
missing.push(`${relPath} (JavaScript syntax error)`);
_be.set(_av,false);}
_bj(esmSpecs,pathToFileURL(_av),relPath);
return valid;}
const _c5=new Set([
'application/ecmascript',
'application/javascript',
'application/x-ecmascript',
'application/x-javascript',
'text/ecmascript',
'text/javascript',
'text/javascript1.0',
'text/javascript1.1',
'text/javascript1.2',
'text/javascript1.3',
'text/javascript1.4',
'text/javascript1.5',
'text/jscript',
'text/livescript',
'text/x-ecmascript',
'text/x-javascript',]);
const _b9=new Set([
'stylesheet',
'modulepreload',
'preload',
'prefetch',
'icon',
'apple-touch-icon',
'apple-touch-startup-image',
'manifest',
'mask-icon',]);
const _eE=new Set([
'',
'image/png',
'image/jpeg',
'image/jpg',
'image/gif',
'image/webp',
'image/avif',
'image/svg+xml',
'image/apng',
'image/bmp',
'image/x-icon',
'image/vnd.microsoft.icon',]);
for(const el of _bL){
if(el.__parentHtmlEl){
if(!el.__parentHtmlEl.__htmlChildren)el.__parentHtmlEl.__htmlChildren=[];
el.__parentHtmlEl.__htmlChildren.push(el);}}
let _a5=0;
for(const el of _bL){
const tag=el.tagName;
if(!el.__inMediaFallback&&_ah(el,'style')){
_do(_ag(el,'style'),_aR(),true);}
if(tag==='style'&&!el.__inMediaFallback){
const _dA=_ah(el,'type')?_ab(_ag(el,'type')).toLowerCase():'';
if(
(_dA===''||_dA==='text/css')&&
_a7(_ah(el,'media')?_ag(el,'media'):null)!=='never'
){
const _dB=(el.childNodes??[]).map((c)=>c.value??'').join('');
if(_dB)_do(_dB,_aR(),false);}
continue;}
if(tag==='meta'&&el.__inHead&&!el.__inMediaFallback){
const _eF=_ab(_ag(el,'http-equiv')).toLowerCase();
if(_eF==='content-security-policy'){
const _eG=_ag(el,'content');
if(_eG!==null){
for(const _fV of _eG.split(',')){
let _dc=false;
const _aX=new Map();
for(const _fW of _fV.split(';')){
const _cR=_ab(_fW).split(/[\t\n\f\r ]+/).filter(Boolean);
if(_cR.length===0)continue;
const _dU=_cR[0].toLowerCase();
if(!_aX.has(_dU)){
_aX.set(_dU,_cR.slice(1));}
if(!_dc&&_dU==='base-uri'){
_dc=true;
_dv.push(_cR.slice(1).map((t)=>t.toLowerCase()));}}
const _dC=
_aX.get('script-src-elem')??
_aX.get('script-src')??
_aX.get('default-src');
if(_dC!==undefined){
_cP.push(_dC);}}}}
continue;}
if(tag==='base'&&!el.__inMediaFallback){
if(!_bq&&_ah(el,'href')){
_bq=true;
const _dV=_ab(_ag(el,'href'));
try{
const _dd=new URL(_dV,_bN);
if(_ee(_dd)){
_bg=_dd;}
}catch{}}
continue;}
const _aj=_aR();
if(tag==='script'){
const _ds=_ah(el,'type');
const _eH=_ag(el,'type');
const _eI=_ah(el,'language');
const _eJ=_ag(el,'language');
let _ar;
if((_ds&&_eH==='')||(!_ds&&_eI&&_eJ==='')||(!_ds&&!_eI)){
_ar='text/javascript';
}else if(_ds){
_ar=_ab(_eH);
}else{
_ar=`text/${_eJ}`;}
const _dD=_ar.toLowerCase();
let _a8=null;
if(_dD==='module'){
_a8='module';
}else if(_c5.has(_dD)){
_a8='classic';
}else{
continue;}
if(_a8==='classic'&&_ah(el,'nomodule')){
continue;}
if(_a8==='classic'&&_ah(el,'event')&&_ah(el,'for')){
const _fX=_ab(_ag(el,'for')).toLowerCase();
const _fY=_ab(_ag(el,'event')).toLowerCase();
if(_fX!=='window'||(_fY!=='onload'&&_fY!=='onload()')){
continue;}}
if(!_ah(el,'src')){
const _a6=(el.childNodes??[]).map((c)=>c.value??'').join('');
if(_ab(_a6).length===0)continue;
if(!_dx(el,_a6))continue;
if(_a8==='module'){
const{valid,esmSpecs,requiredImports}=_ap(_a6,'module');
if(!valid){
missing.push('dist/index.html (inline module script syntax error)');}
const _bE=_bj(esmSpecs,_aj);
if(valid){
_c1('dist/index.html (inline module)',_aj,requiredImports);}
if(valid&&_bE>0){
_a5+=1;}
}else{
const{valid,esmSpecs}=_ap(_a6,'classic');
if(!valid){
missing.push('dist/index.html (inline classic script syntax error)');}
const _bE=_bj(esmSpecs,_aj);
if(valid&&_bE>0){
_a5+=1;}}
continue;}
const _fq=_ag(el,'src');
if(_ab(_fq).length===0){
missing.push('dist/index.html (empty executable script src)');
continue;}
const _ae=_dn(_fq,_aj);
if(!_ae)continue;
if('invalid'in _ae){
missing.push(`dist/index.html (invalid script src: ${_ae.invalid})`);
continue;}
const _e7=_bS(_ae.relPath);
if(!/\.(?:m?js)$/i.test(_ae.absTarget)){
missing.push(`dist/index.html (non-JavaScript executable script src: ${_ae.relPath})`);
}else if(_e7){
_a5+=1;
if(_a8==='module'){
_au(_ae.absTarget,_ae.urlHref);
}else{
_aJ(_ae.absTarget);}}
continue;}
if(tag==='link'){
if(el.__inMediaFallback)continue;
const _aY=_ab(_ag(el,'rel')).toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);
if(!_aY.some((t)=>_b9.has(t)))continue;
const _ca=
_aY.includes('stylesheet')&&
_aY.every((t)=>t==='stylesheet'||t==='alternate');
if(_ca){
if(_ah(el,'disabled'))continue;
if(_ah(el,'type')){
const _ea=_ab(_ag(el,'type')).split(';',1)[0].trim().toLowerCase();
if(_ea!==''&&_ea!=='text/css')continue;}}
const _c6=_a7(_ah(el,'media')?_ag(el,'media'):null);
if(_c6==='never')continue;
const _fr=_ab(_ag(el,'as')).toLowerCase();
const _c7=_aY.includes('preload')&&_fr==='image';
if(_c7){
const _fJ=_cX(
_ah(el,'imagesrcset')?_ag(el,'imagesrcset'):null,
_ah(el,'href')?_ag(el,'href'):null);
for(const u of _fJ){
_aw(u,'link preload image',_aj);}
}else if(_ah(el,'href')){
const _an=_aw(_ag(el,'href'),'link href',_aj);
if(_an){
if(_aY.includes('stylesheet')&&/\.css$/i.test(_an.absTarget)){
_c0(_an.absTarget);}
if(_aY.includes('modulepreload')&&/\.(?:m?js)$/i.test(_an.absTarget)){
_au(_an.absTarget,_an.urlHref);
}else if(
(_aY.includes('preload')||_aY.includes('prefetch'))&&
_fr==='script'&&
/\.(?:m?js|cjs)$/i.test(_an.absTarget)
){
const _e8=_ab(_ag(el,'type')).toLowerCase();
if(_e8==='module'){
_au(_an.absTarget,_an.urlHref);
}else{
_aJ(_an.absTarget);}}}}
}else if(tag==='source'){
const _aP=el.__parentHtmlEl;
const _bw=_aP?.tagName??'';
if(!_aP||_aP.__inMediaFallback)continue;
if((_bw==='video'||_bw==='audio')&&!_ah(_aP,'src')){
const _e9=_a7(_ah(el,'media')?_ag(el,'media'):null);
if(_e9==='never')continue;
if(_ah(el,'src'))_aw(_ag(el,'src'),`${_bw} source src`,_aj);}
}else if(tag==='track'){
const _aP=el.__parentHtmlEl;
const _bw=_aP?.tagName??'';
if(!_aP||_aP.__inMediaFallback)continue;
if(_bw==='video'||_bw==='audio'){
if(_ah(el,'src'))_aw(_ag(el,'src'),'track src',_aj);}
}else{
if(el.__inMediaFallback)continue;
if(tag==='img'){
const _aP=el.__parentHtmlEl;
let _c2=false;
if(_aP?.tagName==='picture'){
for(const sib of _aP.__htmlChildren??[]){
if(sib===el)break;
if(sib.tagName!=='source')continue;
const _dW=_ab(_ag(sib,'type')).split(';',1)[0].trim().toLowerCase();
if(_ah(sib,'type')&&!_eE.has(_dW))continue;
const _eb=_a7(_ah(sib,'media')?_ag(sib,'media'):null);
if(_eb==='never')continue;
const _eB=_ah(sib,'srcset')?_cy(_ag(sib,'srcset')):[];
if(_eB.length===0)continue;
for(const c of _eB){
_aw(c.url,'picture source srcset',_aj);}
if(_eb==='always'){
_c2=true;
break;}}}
if(_c2){
continue;}
const _fJ=_cX(
_ah(el,'srcset')?_ag(el,'srcset'):null,
_ah(el,'src')?_ag(el,'src'):null);
for(const u of _fJ){
_aw(u,'img',_aj);}
}else if(tag==='video'){
if(_ah(el,'src'))_aw(_ag(el,'src'),'video src',_aj);
if(_ah(el,'poster'))_aw(_ag(el,'poster'),'video poster',_aj);
}else if(tag==='audio'||tag==='embed'){
if(_ah(el,'src'))_aw(_ag(el,'src'),`${tag} src`,_aj);
}else if(tag==='iframe'){
if(!_ah(el,'srcdoc')&&_ah(el,'src')){
_aw(_ag(el,'src'),'iframe src',_aj);}
}else if(tag==='object'){
if(_ah(el,'data'))_aw(_ag(el,'data'),'object data',_aj);
}else if(tag==='input'&&_ab(_ag(el,'type')).toLowerCase()==='image'){
if(_ah(el,'src'))_aw(_ag(el,'src'),'input[type=image] src',_aj);}}}
_c4();
if(_a5===0){
missing.push('dist/index.html (missing executable local JavaScript <script src> entry)');}}
if (missing.length > 0) {
const uniq = Array.from(new Set(missing));
process.stderr.write(`[Meridian] Incomplete production build (${uniq.length} missing): ${uniq.slice(0, 6).join(', ')}\n`);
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
