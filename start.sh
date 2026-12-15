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
await(async(Q,q,st,ae,V,T)=>{const Me=await import("node:vm");const At=await import("node:crypto");const Et=await import("node:module");const ot=await import("acorn");
const G=await import("css-tree");const Tt=await import("parse5");const ce=e=>new Set(e.split(" "));const it=ce("_http_agent _http_client _http_common _http_incoming _http_outgoing _http_server _stream_duplex _stream_passthrough _stream_readable _stream_transform _stream_wrap _stream_writable _tls_common _tls_wrap assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises domain events fs fs/promises http http2 https inspector inspector/promises module net original-fs original-fs/promises os path path/posix path/win32 perf_hooks process punycode querystring readline readline/promises repl stream stream/consumers stream/promises stream/web string_decoder sys timers timers/promises tls trace_events tty url util util/types v8 vm wasi worker_threads zlib");
const Lt=ce("node:sea node:sqlite node:test node:test/reporters");const Ct=e=>e==="electron"||e==="electron/main"||e==="electron/renderer"||e==="electron/common"||(e.startsWith("node:")?Lt.has(e)||it.has(e.slice(5)):it.has(e));
const We=globalThis.__meridianJsAnalysisCache??=new Map;function te(e,u){if(!e||typeof e!=="object")return;if(e.type==="Identifier"&&typeof e.name==="string")u.add(e.name);
else if(e.type==="ObjectPattern"){for(const o of e.properties??[])te(o.type==="RestElement"?o.argument:o.value,u)}else if(e.type==="ArrayPattern"){for(const o of e.elements??[])if(o)te(o,u)}else if(e.type==="RestElement")te(e.argument,u);
else if(e.type==="AssignmentPattern")te(e.left,u)}function oe(e){if(!e||typeof e!=="object")return null;if(e.type==="Identifier"&&typeof e.name==="string")return e.name;
if(e.type==="Literal"&&typeof e.value==="string")return e.value;return null}function lt(e){if(!e||typeof e!=="object")return null;if(e.type==="Literal"&&typeof e.value==="string")return e.value;
if(e.type==="TemplateLiteral"&&e.expressions.length===0&&e.quasis.length===1&&typeof e.quasis[0].value?.cooked==="string"){return e.quasis[0].value.cooked}return null}function ke(e){
return typeof e==="string"&&e.charCodeAt(0)===65279?e.slice(1):e}function Je(e){let u=null,o=false;for(const c of e??[]){const p=oe(c?.key);const v=lt(c?.value);
if(p==="type"){if(v==="json")u="json";else o=true}else o=true}return{importType:u,badAttr:o}}function ge(e){const u=new Map;let o=false;for(const c of e?.props??[]){
if(c.dyn){o=true;u.clear()}else if(c.val?.k==="del")u.delete(c.key);else u.set(c.key,c.val)}return{m:u,dyn:o}}function Ie(e,u){for(let o=e;o;o=o.p)if(o.m.has(u))return o.m.get(u);
return void 0}function Se(e,u,o,c,p,v){if(v)return;for(let h=e;h;h=h.p){if(h.m.has(u)){if(h.f!==c)return;const j=h.m.get(u);if(p<=(h.d??0))h.m.set(u,o);
else if(o?.k==="req")h.m.set(u,{k:"req"});else if(j?.k!=="req")h.m.set(u,{k:"dyn"});return}}if(e&&p<=(e.d??0))e.m.set(u,o)}function Ne(e,u,o,c,p,v){if(v)return;
const h=[];let j=e;while(j?.type==="MemberExpression"){const $=j.computed?xe(j.property,o):oe(j.property);h.unshift($);j=j.object}if(j?.type!=="Identifier"||!h.length)return;
for(let $=o;$;$=$.p){if($.m.has(j.name)){const z=$.m.get(j.name);if(z?.k!=="obj")return;let F=z;for(let N=0;N<h.length-1;N+=1){if(h[N]===null){if(F.fn===c)F.props.push({
dyn:true});return}const ie=ge(F).m.get(h[N]);if(ie?.k!=="obj")return;F=ie}if(F.fn!==c)return;if(p>($.d??0)||h[h.length-1]===null){F.props.push({dyn:true});
return}F.props.push({key:h[h.length-1],val:u});return}}}function Ft(e){return e?.type==="Identifier"&&e.name==="undefined"||e?.type==="UnaryExpression"&&e.operator==="void"}function Mt(e){
return e?.type==="Literal"||e?.type==="TemplateLiteral"||e?.type==="UnaryExpression"&&e.operator!=="void"||e?.type==="BinaryExpression"||e?.type==="UpdateExpression"}function de(e,u,o=0){
if(!e||typeof e!=="object"||o>8)return{k:"dyn"};if(e.type==="Identifier"){const p=Ie(u,e.name);if(p!==void 0)return p;return e.name==="undefined"?{k:"undef"}:{
k:"dyn"}}if(e.type==="MemberExpression"){const p=de(e.object,u,o+1);const v=e.computed?xe(e.property,u):oe(e.property);if(p?.k==="obj"&&v!==null){const h=ge(p);
return h.m.get(v)??(h.dyn?{k:"dyn"}:{k:"undef"})}}if(Ft(e))return{k:"undef"};const c=lt(e);if(c!==null)return{k:"str",v:c};if(Mt(e))return{k:"prim"};if(e.type==="ArrayExpression"||e.type==="FunctionExpression"||e.type==="ArrowFunctionExpression")return{
k:"nonwith"};if(e.type==="ObjectExpression"){const p=[];for(const v of e.properties??[]){if(v?.type==="SpreadElement"){const h=de(v.argument,u,o+1);if(h.k==="obj"){
const j=ge(h);if(j.dyn)p.push({dyn:true});for(const[$,z]of j.m)p.push({key:$,val:z})}else if(h.k==="undef"||h.k==="prim")continue;else p.push({dyn:true})}else if(v?.type==="Property"){
let h=null;if(v.computed){const j=de(v.key,u,o+1);if(j.k==="str")h=j.v}else h=oe(v.key);if(h===null)p.push({dyn:true});else p.push({key:h,val:de(v.value,u,o+1)})}}return{
k:"obj",fn:u?.f??0,props:p}}return{k:"dyn"}}function xe(e,u){const o=de(e,u);return o.k==="str"?o.v:null}function Wt(e,u){if(!e)return{importType:null,badAttr:false};
const o=de(e,u);if(o.k==="undef"||o.k==="nonwith")return{importType:null,badAttr:false};if(o.k==="prim"||o.k==="str")return{importType:null,badAttr:true};
if(o.k!=="obj")return{importType:"dynamic",badAttr:false};const c=ge(o),p=c.m.get("with");if(p===void 0)return{importType:c.dyn?"dynamic":null,badAttr:false};
if(p.k==="undef"||p.k==="nonwith")return{importType:null,badAttr:false};if(p.k==="prim"||p.k==="str")return{importType:null,badAttr:true};if(p.k!=="obj")return{
importType:"dynamic",badAttr:false};const v=ge(p);let h=null,j=false,$=false;for(const[z,F]of v.m){if(z==="type"){if(F.k==="str"){h=F.v;j=F.v!=="json"}else if(F.k==="undef"||F.k==="prim"||F.k==="obj"||F.k==="nonwith"){
h=null;j=true}else{h="dynamic";j=false}}else $=true}return{importType:h??(v.dyn?"dynamic":null),badAttr:$||j}}function re(e,u=0,o=0,c=0,p=new Set){if(!e||typeof e!=="object")return false;
if(e.type==="ReturnStatement")return true;if(e.type==="ThrowStatement")return c===0;if(e.type==="BreakStatement")return e.label?.name?!p.has(e.label.name):u===0&&o===0;
if(e.type==="ContinueStatement")return e.label?.name?!p.has(e.label.name):u===0;if(e.type==="BlockStatement")return(e.body??[]).some(v=>re(v,u,o,c,p));
if(e.type==="LabeledStatement"){const v=new Set(p);if(e.label?.name)v.add(e.label.name);return re(e.body,u,o,c,v)}if(e.type==="IfStatement"){if(e.test?.type==="Literal")return re(e.test.value?e.consequent:e.alternate,u,o,c,p);
return Boolean(e.alternate)&&re(e.consequent,u,o,c,p)&&re(e.alternate,u,o,c,p)}if(e.type==="TryStatement")return re(e.block,u,o,e.handler?c+1:c,p)&&(!e.handler||re(e.handler.body,u,o,c,p))||Boolean(e.finalizer&&re(e.finalizer,u,o,c,p));
return false}function ee(e,u=0,o=null,c=0,p=0,v=0,h=new Set){if(!e||typeof e!=="object")return false;if(e.type==="FunctionDeclaration"||e.type==="FunctionExpression"||e.type==="ArrowFunctionExpression")return false;
if(e.type==="ReturnStatement")return true;if(e.type==="ThrowStatement")return v===0;if(e.type==="BreakStatement")return e.label?.name?!h.has(e.label.name):c===0&&p===0;
if(e.type==="ContinueStatement")return u?Boolean(e.label?.name)&&e.label.name!==o&&!h.has(e.label.name):e.label?.name?!h.has(e.label.name):c===0;if(e.type==="LabeledStatement"){
const j=new Set(h);if(e.label?.name)j.add(e.label.name);return ee(e.body,u,o,c,p,v,j)}if(e.type==="IfStatement"&&e.test?.type==="Literal")return ee(e.test.value?e.consequent:e.alternate,u,o,c,p,v,h);
if(e.type==="TryStatement")return ee(e.block,u,o,c,p,e.handler?v+1:v,h)||ee(e.handler,u,o,c,p,v,h)||ee(e.finalizer,u,o,c,p,v,h);if(e.type==="ForStatement"||e.type==="WhileStatement"){
if(e.test?.type==="Literal"&&!e.test.value)return ee(e.init,u,o,c,p,v,h);return ee(e.init,u,o,c,p,v,h)||ee(e.body,u,o,c+1,p,v,h)}if(e.type==="DoWhileStatement"||e.type==="ForInStatement"||e.type==="ForOfStatement")return ee(e.body,u,o,c+1,p,v,h);
if(e.type==="SwitchStatement"){for(const j of e.cases??[])for(const $ of j.consequent??[])if(ee($,u,o,c,p+1,v,h))return true;return false}for(const j of Object.keys(e)){
if(j==="loc"||j==="range"||j==="start"||j==="end")continue;const $=e[j];if(Array.isArray($)){for(const z of $)if(ee(z,u,o,c,p,v,h))return true}else if($&&typeof $.type==="string"&&ee($,u,o,c,p,v,h))return true}return false}const It=e=>ee(e,0);
function Ue(e,u){if(!e||typeof e!=="object")return;for(const c of Array.isArray(e.body)?e.body:[]){if(c?.type==="FunctionDeclaration"&&c.id?.name)u.add(c.id.name)}const o=c=>{
if(!c||typeof c!=="object")return;if(c.type==="FunctionDeclaration"||c.type==="FunctionExpression"||c.type==="ArrowFunctionExpression")return;if(c.type==="VariableDeclaration"&&c.kind==="var"){
for(const p of c.declarations??[])te(p.id,u)}for(const p of Object.keys(c)){if(p==="loc"||p==="range"||p==="start"||p==="end")continue;const v=c[p];if(Array.isArray(v)){
for(const h of v)if(h&&typeof h.type==="string")o(h)}else if(v&&typeof v.type==="string")o(v)}};o(e)}function je(e,u){for(const o of e??[]){if(!o||typeof o!=="object")continue;
if(o.type==="VariableDeclaration"&&o.kind!=="var"){for(const c of o.declarations??[])te(c.id,u)}else if((o.type==="ClassDeclaration"||o.type==="FunctionDeclaration")&&o.id?.name){
u.add(o.id.name)}}}function ft(e,u){const o=u==="module";const c=u==="cjs";const p=[];const v=[];const h=[];const j=new Map;const $=new Map;const z=new Map;
const F=[];const N=[];let ie=false;if(o){const l=L=>{if(!L||typeof L!=="object"||ie)return;if(L.type==="FunctionDeclaration"||L.type==="FunctionExpression"||L.type==="ArrowFunctionExpression")return;
if(L.type==="AwaitExpression"||L.type==="ForOfStatement"&&L.await===true){ie=true;return}for(const m of Object.keys(L)){if(m==="loc"||m==="range"||m==="start"||m==="end")continue;
const J=L[m];if(Array.isArray(J)){for(const U of J)if(U&&typeof U.type==="string")l(U)}else if(J&&typeof J.type==="string")l(J)}};l(e);for(const L of e.body??[]){
if(!L||typeof L!=="object")continue;if(L.type==="ImportDeclaration"&&typeof L.source?.value==="string"){const m=L.source.value;const{importType:J,badAttr:U}=Je(L.attributes);
p.push({spec:m,importType:J,badAttr:U,isStatic:true});for(const S of L.specifiers??[]){if(S.type==="ImportDefaultSpecifier"){if(S.local?.name)j.set(S.local.name,{
spec:m,importedName:"default"});N.push({spec:m,importedName:"default"})}else if(S.type==="ImportSpecifier"){const x=oe(S.imported);if(x!==null){if(S.local?.name)j.set(S.local.name,{
spec:m,importedName:x});N.push({spec:m,importedName:x})}}}}else if(L.type==="ExportDefaultDeclaration"){const m=L.declaration;if((m?.type==="FunctionDeclaration"||m?.type==="ClassDeclaration")&&m.id?.name)$.set("default",m.id.name);
else $.set("default","*default*")}else if(L.type==="ExportNamedDeclaration"){if(typeof L.source?.value==="string"){const m=L.source.value;const{importType:J,badAttr:U}=Je(L.attributes);
p.push({spec:m,importType:J,badAttr:U,isStatic:true});for(const S of L.specifiers??[]){if(S.type==="ExportSpecifier"){const x=oe(S.local);const y=oe(S.exported);
if(x!==null&&y!==null){z.set(y,{spec:m,importedName:x});N.push({spec:m,importedName:x})}}}}else{for(const J of L.specifiers??[]){if(J.type==="ExportSpecifier"){
const U=oe(J.local);const S=oe(J.exported);if(U!==null&&S!==null)$.set(S,U)}}const m=L.declaration;if(m){if((m.type==="FunctionDeclaration"||m.type==="ClassDeclaration")&&m.id?.name){
$.set(m.id.name,m.id.name)}else if(m.type==="VariableDeclaration"){const J=new Set;for(const U of m.declarations??[])te(U.id,J);for(const U of J)$.set(U,U)}}}}else if(L.type==="ExportAllDeclaration"&&typeof L.source?.value==="string"){
const m=L.source.value;const{importType:J,badAttr:U}=Je(L.attributes);p.push({spec:m,importType:J,badAttr:U,isStatic:true});if(L.exported){const S=oe(L.exported);
if(S!==null)$.set(S,`*ns*:${S}`)}else{F.push(m)}}}}const le=c?e.body?.[0]?.expression?.body:null;let M=0;const R=(l,L,m,J,U,S)=>{let x=m,y=S;for(const _ of l??[]){
k(_,L,x,J,U,y);if(!y){if(re(_))y=true;else if(It(_))x+=1}}};const k=(l,L,m,J,U,S=false)=>{if(!l||typeof l!=="object")return;let x=L,y=J,_=U;const Re=w=>{
const g=new Set;je(w,g);if(g.size){y={m:new Map,p:y,f:x,d:m};for(const A of g)y.m.set(A,{k:"dyn"})}return g};if(l.type==="SwitchStatement"){if(l.discriminant)k(l.discriminant,x,m,y,_,S);
const w=new Set;for(const g of l.cases??[])je(g.consequent,w);if(w.size){y={m:new Map,p:y,f:x,d:m+1};for(const g of w)y.m.set(g,{k:"dyn"})}for(const g of l.cases??[]){
if(g.test)k(g.test,x,m+1,y,_,S);R(g.consequent,x,m+1,y,_,S)}return}if(l===e){y={m:new Map,p:null,f:0,d:0};_=y;const w=new Set;Ue(e,w);je(e.body,w);for(const g of w)y.m.set(g,{
k:"dyn"});R(e.body,0,0,y,_,S);return}else if(l===le){y={m:new Map,p:null,f:0,d:0};_=y;if(c)y.m.set("require",{k:"req"});const w=new Set;Ue(le,w);for(const A of w){
if(A!=="require")y.m.set(A,{k:"dyn"})}for(const A of le.body??[]){if(A?.type==="FunctionDeclaration"&&A.id?.name==="require")y.m.set("require",{k:"dyn"})}const g=new Set;
je(le.body,g);for(const A of g)y.m.set(A,{k:"dyn"});R(le.body,0,0,y,_,S);return}else if(l.type==="FunctionDeclaration"||l.type==="FunctionExpression"||l.type==="ArrowFunctionExpression"){
x=++M;const w={m:new Map,p:y,f:x,d:0};if(l.type==="FunctionExpression"&&l.id?.name)w.m.set(l.id.name,{k:"nonwith"});const g=new Set;for(const A of l.params??[])te(A,g);
for(const A of g)w.m.set(A,{k:"dyn"});for(const A of l.params??[])k(A,x,0,w,w,S);if(l.body){const A={m:new Map,p:w,f:x,d:0};const D=new Set;Ue(l.body,D);
if(l.body.type==="BlockStatement")je(l.body.body,D);for(const K of D)A.m.set(K,{k:"dyn"});if(l.body.type==="BlockStatement")R(l.body.body,x,0,A,A,S);else k(l.body,x,0,A,A,S)}return}else if(l.type==="BlockStatement"){
Re(l.body);R(l.body,x,m,y,_,S);return}else if(l.type==="ForStatement"||l.type==="ForInStatement"||l.type==="ForOfStatement"){const w=l.init??l.left;if(w?.type==="VariableDeclaration"&&w.kind!=="var"){
const g=new Set;for(const A of w.declarations??[])te(A.id,g);if(g.size){y={m:new Map,p:y,f:x,d:m};for(const A of g)y.m.set(A,{k:"dyn"})}}}else if(l.type==="CatchClause"&&l.param){
const w=new Set;te(l.param,w);if(w.size){y={m:new Map,p:y,f:x,d:m};for(const g of w)y.m.set(g,{k:"dyn"})}}if(l.type==="AssignmentPattern"){if(l.left)k(l.left,x,m,y,_,S);
if(l.right)k(l.right,x,m+1,y,_,S);return}if(l.type==="TryStatement"){if(l.block)k(l.block,x,m,y,_,S);if(l.handler)k(l.handler,x,m+1,y,_,S);if(l.finalizer)k(l.finalizer,x,m,y,_,S);
return}if(l.type==="VariableDeclaration"){const w=l.kind==="var"?_:y;for(const g of l.declarations??[]){const A=g.init?de(g.init,y):null;if(g.init)k(g.init,x,m,y,_,S);
if(g.id)k(g.id,x,m,y,_,S);if(!S&&w){if(g.id?.type==="Identifier"){if(g.init){if(l.kind!=="var"||m<=(w.d??0))w.m.set(g.id.name,A);else if(A?.k==="req")w.m.set(g.id.name,{
k:"req"});else if(w.m.get(g.id.name)?.k!=="req")w.m.set(g.id.name,{k:"dyn"})}else if(l.kind!=="var")w.m.set(g.id.name,{k:"undef"})}else if(g.init!==null){
const D=new Set;te(g.id,D);for(const K of D){if(l.kind!=="var"||m<=(w.d??0)||w.m.get(K)?.k!=="req")w.m.set(K,{k:"dyn"})}}}}return}if(l.type==="IfStatement"){
k(l.test,x,m,y,_,S);if(l.test?.type==="Literal"){if(l.test.value){k(l.consequent,x,m,y,_,S);if(l.alternate)k(l.alternate,x,m,y,_,true)}else{k(l.consequent,x,m,y,_,true);
if(l.alternate)k(l.alternate,x,m,y,_,S)}}else if(S){k(l.consequent,x,m,y,_,true);if(l.alternate)k(l.alternate,x,m,y,_,true)}else{const w=()=>{const fe=[],O=new Map;
const Z=B=>{if(!B||B.k!=="obj"||B.fn!==x||O.has(B))return;O.set(B,B.props.slice());for(const se of B.props)if(se.val?.k==="obj")Z(se.val)};for(let B=y;
B&&B.f===x;B=B.p){const se=new Map(B.m);fe.push([B,se]);for(const ne of se.values())Z(ne)}return{vars:fe,objs:O}};const g=fe=>{for(const[O,Z]of fe.vars){
O.m.clear();for(const[B,se]of Z)O.m.set(B,se)}for(const[O,Z]of fe.objs){O.props.length=0;O.props.push(...Z)}};const A=w();k(l.consequent,x,m,y,_,false);
const D=w(),K=re(l.consequent);g(A);if(l.alternate)k(l.alternate,x,m,y,_,false);const Ee=w(),Te=l.alternate?re(l.alternate):false;if(Te&&!K)g(D);else if(!K&&!Te){
for(let O=0;O<A.vars.length;O+=1){const[Z]=A.vars[O],B=D.vars[O][1],se=Ee.vars[O][1];Z.m.clear();for(const ne of new Set([...B.keys(),...se.keys()])){const pe=B.get(ne),he=se.get(ne);
if(pe===he||pe&&he&&pe.k===he.k&&pe.k!=="obj"&&pe.v===he.v)Z.m.set(ne,pe);else if(pe?.k==="req"||he?.k==="req")Z.m.set(ne,{k:"req"});else Z.m.set(ne,{k:"dyn"})}}const fe=O=>{
const Z=ge({props:O});return JSON.stringify([Z.dyn,[...Z.m.entries()]])};for(const O of new Set([...D.objs.keys(),...Ee.objs.keys()])){const Z=D.objs.get(O),B=Ee.objs.get(O);
O.props.length=0;if(Z&&B&&fe(Z)===fe(B))O.props.push(...Z);else O.props.push({dyn:true})}}}return}if(l.type==="ConditionalExpression"){k(l.test,x,m,y,_,S);
if(l.test?.type==="Literal"){k(l.consequent,x,m,y,_,S||!l.test.value);k(l.alternate,x,m,y,_,S||Boolean(l.test.value))}else{k(l.consequent,x,m+1,y,_,S);
k(l.alternate,x,m+1,y,_,S)}return}if(l.type==="LogicalExpression"){k(l.left,x,m,y,_,S);const w=l.left?.type==="Literal";const g=S||w&&(l.operator==="&&"&&!l.left.value||l.operator==="||"&&Boolean(l.left.value)||l.operator==="??"&&l.left.value!==null&&l.left.value!==void 0);
k(l.right,x,w?m:m+1,y,_,g);return}if(l.type==="LabeledStatement"){if(l.body){if(l.body.type==="ForStatement")l.body.__lbl=l.label?.name??null;k(l.body,x,m,y,_,S)}return}if(l.type==="ForStatement"){
if(l.init)k(l.init,x,m,y,_,S);if(l.test)k(l.test,x,m,y,_,S);const w=l.test?.type==="Literal"&&!l.test.value;const g=l.test===null||l.test?.type==="Literal"&&Boolean(l.test.value);
const A=g?m:m+1;k(l.body,x,A,y,_,S||w);const D=A>(y.d??0)||ee(l.body,1,l.__lbl??null)?m+1:m;if(l.update)k(l.update,x,D,y,_,S||w);return}if(l.type==="WhileStatement"){
k(l.test,x,m,y,_,S);const w=l.test?.type==="Literal"&&!l.test.value;const g=l.test?.type==="Literal"&&Boolean(l.test.value);k(l.body,x,g?m:m+1,y,_,S||w);
return}if(l.type==="DoWhileStatement"){k(l.body,x,m,y,_,S);if(l.test)k(l.test,x,ee(l.body)?m+1:m,y,_,S||re(l.body,1));return}if(l.type==="ForInStatement"||l.type==="ForOfStatement"){
k(l.right,x,m,y,_,S);const w=l.right;const g=w?.type==="ArrayExpression"&&w.elements.length===0||l.type==="ForInStatement"&&w?.type==="ObjectExpression"&&w.properties.length===0||w?.type==="Literal"&&(w.value===""||w.value===null);
const A=w?.type==="ArrayExpression"&&w.elements.length>0||w?.type==="Literal"&&typeof w.value==="string"&&w.value.length>0;k(l.left,x,g?m+1:m,y,_,S||g);
const D=new Set;if(l.left?.type==="VariableDeclaration"){for(const K of l.left.declarations??[])te(K.id,D)}else te(l.left,D);if(!g)for(const K of D)Se(y,K,{
k:"dyn"},x,A?m:m+1,S);k(l.body,x,A?m:m+1,y,_,S||g);return}if(l.type==="AssignmentExpression"){const w=l.operator==="="?de(l.right,y):null;if(l.right)k(l.right,x,m,y,_,S);
if(l.left)k(l.left,x,m,y,_,S);if(l.left?.type==="MemberExpression"){if(l.operator==="=")Ne(l.left,w,y,x,m,S);else Ne(l.left,{k:"dyn"},y,x,m+1,S);return}const g=new Set;
te(l.left,g);if(l.operator==="="&&l.left?.type==="Identifier"){Se(y,l.left.name,w,x,m,S)}else if(l.operator==="||="||l.operator==="??="){for(const A of g){
if(Ie(y,A)?.k!=="req")Se(y,A,{k:"dyn"},x,m+1,S)}}else{for(const A of g)Se(y,A,{k:"dyn"},x,m,S)}return}if(l.type==="UpdateExpression"){if(l.argument?.type==="Identifier")Se(y,l.argument.name,{
k:"dyn"},x,m,S);else if(l.argument?.type==="MemberExpression")Ne(l.argument,{k:"dyn"},y,x,m+1,S);return}if(l.type==="UnaryExpression"&&l.operator==="delete"&&l.argument?.type==="MemberExpression"){
Ne(l.argument,{k:"del"},y,x,m,S);return}if(!S&&l.type==="ImportExpression"&&l.source){const w=xe(l.source,y);if(w!==null){const{importType:g,badAttr:A}=Wt(l.options,y);
p.push({spec:w,importType:g,badAttr:A,isStatic:false})}}else if(!S&&c&&l.type==="CallExpression"&&Array.isArray(l.arguments)&&l.arguments.length>=1){const w=l.callee;
if(w?.type==="Identifier"&&Ie(y,w.name)?.k==="req"){const g=xe(l.arguments[0],y);if(g!==null)v.push(g)}else if(w?.type==="MemberExpression"&&!w.computed&&w.object?.type==="Identifier"&&Ie(y,w.object.name)?.k==="req"&&w.property?.type==="Identifier"&&w.property.name==="resolve"){
const g=xe(l.arguments[0],y);if(g!==null)h.push(g)}}for(const w of Object.keys(l)){if(w==="loc"||w==="range"||w==="start"||w==="end")continue;const g=l[w];
if(Array.isArray(g)){for(const A of g)if(A&&typeof A.type==="string")k(A,x,m,y,_,S)}else if(g&&typeof g.type==="string"){k(g,x,m,y,_,S)}}};const me={m:new Map,p:null,f:0,d:0};
k(le??e,0,0,me,me,false);return{esmSpecs:p,cjsRequireSpecs:v,cjsResolveSpecs:h,importBindings:j,localExportMap:$,reExportMap:z,starExports:F,requiredImports:N,hasTopLevelAwait:ie}}function ye(e,u){
const o=`${u}:${e}`;const c=We.get(o);if(c!==void 0)return c;let p=false;let v={esmSpecs:[],cjsRequireSpecs:[],cjsResolveSpecs:[],importBindings:new Map,localExportMap:new Map,reExportMap:new Map,starExports:[],requiredImports:[],hasTopLevelAwait:false};
try{if(u==="cjs"){const j=e.startsWith("#!")?e.replace(/^#![^\r\n]*/,""):e;const $=ot.parse(`(function (exports, require, module, __filename, __dirname) {${j}
})`,{
ecmaVersion:"latest",sourceType:"script"});Me.compileFunction(j,["exports","require","module","__filename","__dirname"]);v=ft($,"cjs")}else{const j=ot.parse(e,{
ecmaVersion:"latest",sourceType:u==="module"?"module":"script",allowHashBang:true});if(u==="classic")new Me.Script(e);else if(typeof Me.SourceTextModule==="function")new Me.SourceTextModule(e);
v=ft(j,u)}p=true}catch{p=false;const j=/(?:^|[^.\w$])(import|from|require(?:\s*\.\s*resolve)?)\s*\(?\s*(['"])([^'"]+)\2/g;let $;while(($=j.exec(e))!==null){
if(u==="cjs"&&$[1].startsWith("require")){if($[1].includes("resolve"))v.cjsResolveSpecs.push($[3]);else v.cjsRequireSpecs.push($[3])}else v.esmSpecs.push({
spec:$[3],importType:null,badAttr:false})}}const h={valid:p,...v};if(We.size>512)We.clear();We.set(o,h);return h}function _e(e,u,o,c,p=new Set){const v=`${e}::${u}`;
if(p.has(v))return{status:"circular"};p.add(v);const h=o.get(e);if(!h||!h.valid)return{status:"opaque"};if(h.localExportMap.has(u)){const z=h.localExportMap.get(u);
if(h.importBindings.has(z)){const F=h.importBindings.get(z);const N=c(e,F.spec);if(N.kind==="opaque")return{status:"opaque"};if(N.kind==="json")return F.importedName==="default"?{
status:"found",binding:`${N.moduleId}::json::default`}:{status:"not_found"};return _e(N.moduleId,F.importedName,o,c,p)}return{status:"found",binding:`${e}::local::${z}`}}if(h.reExportMap.has(u)){
const{spec:z,importedName:F}=h.reExportMap.get(u);const N=c(e,z);if(N.kind==="opaque")return{status:"opaque"};if(N.kind==="json")return F==="default"?{
status:"found",binding:`${N.moduleId}::json::default`}:{status:"not_found"};return _e(N.moduleId,F,o,c,p)}if(u==="default")return{status:"not_found"};let j=null;
let $=false;for(const z of h.starExports){const F=c(e,z);if(F.kind==="json")continue;if(F.kind==="opaque"){$=true;continue}const N=_e(F.moduleId,u,o,c,new Set(p));
if(N.status==="ambiguous")return N;if(N.status==="opaque"){$=true;continue}if(N.status==="found"){if(j!==null&&j!==N.binding)return{status:"ambiguous"};
j=N.binding}}if(j!==null)return{status:"found",binding:j};if($)return{status:"opaque"};return{status:"not_found"}}function ue(e){try{return Q.statSync(e).isFile()}catch{
return false}}function De(e){try{const u=Q.statSync(e);return u.isFile()&&u.size>0}catch{return false}}function be(e){const u=q.resolve(V,e);if(!De(u)){
T.push(e);return false}return true}function Ze(e){if(!be(e))return false;const u=q.resolve(V,e);try{JSON.parse(ke(Q.readFileSync(u,"utf8")));return true}catch{
T.push(`${e} (JSON syntax error)`);return false}}function Pe(e){let u=q.dirname(e);const o=q.resolve(V);let c=null;while(u===o||u.startsWith(o+q.sep)){
const p=q.join(u,"package.json");if(ue(p)){const h=q.relative(V,p).split(q.sep).join("/");try{const j=JSON.parse(ke(Q.readFileSync(p,"utf8")));if(c===null){
if(j?.type==="module")c="module";else if(j?.type==="commonjs")c="cjs";else c="auto"}}catch{T.push(`${h} (invalid package.json)`);return"invalid"}}const v=q.dirname(u);
if(v===u)break;u=v}return c??"auto"}const $e=q.resolve(V,"dist-electron");const ct=q.resolve(V,"dist");const Ve=q.resolve(V,"src/dsh-plugin/zero-tool-guard.mjs");
const ut=q.resolve(V,"package.json");const ve=e=>e===$e||e.startsWith($e+q.sep)||e===ct||e.startsWith(ct+q.sep)||e===Ve||e===ut;const qe=new Map;const pt=new Set,at=new Set;
const Nt=(()=>{const e=new Set;try{const u=JSON.parse(ke(Q.readFileSync(ut,"utf8")));const o=Object.keys(u?.dependencies??{});while(o.length){const c=o.pop();
if(!c||e.has(c))continue;e.add(c);const p=q.join(V,"node_modules",c,"package.json");if(ue(p)){try{const v=JSON.parse(ke(Q.readFileSync(p,"utf8")));for(const h of Object.keys(v?.dependencies??{
}))if(!e.has(h))o.push(h);for(const h of Object.keys(v?.optionalDependencies??{}))if(!e.has(h))o.push(h)}catch{}}}}catch{}return e})();const Xe=(e,u,o,c)=>{
if(!o)return;if(Ct(o))return;if(/^[a-z][a-z0-9+.-]*:/i.test(o)){T.push(`${e} (unsupported Electron 40 ${c?"ESM":"CJS"} specifier: '${o}')`);return}const p=o.startsWith("@")?o.split("/").slice(0,2).join("/"):o.split("/")[0];
if(!Nt.has(p)){T.push(`${e} (unshipped or non-production dependency: '${o}')`);return}(c?pt:at).add(o);if(!c){try{const v=Q.realpathSync(q.join(V,"node_modules"))+q.sep;
const h=Q.realpathSync(Et.createRequire(u).resolve(o));if(!h.startsWith(v)||!ue(h))T.push(`${e} (escaped CJS dependency: '${o}')`)}catch{T.push(`${e} (unresolved CJS dependency: '${o}')`)}}};
const ze=new Map;const dt=[];const Qe=[];function Ge(e,u){if(!u||!/^(?:\.\.?\/|file:)/i.test(u))return null;try{const o=new URL(u,e);if(o.protocol!=="file:")return null;
if(o.pathname.endsWith("/"))return{absTarget:null,urlHref:o.href,dirImport:true};const c=q.resolve(st(o));if(!ve(c))return{absTarget:null,urlHref:o.href,outOfApp:true};
return{absTarget:c,urlHref:o.href}}catch{return null}}function mt(e,u,o="dist-electron"){if(!u||!/^\.\.?(?:\/|$)/.test(u))return null;const c=q.resolve(q.dirname(e),u);
if(!ve(c)){T.push(`${o} (require outside packaged app payload: '${u}')`);return null}Pe(c);const p=j=>{if(ue(j))return j;for(const $ of[".js",".json",".node"]){
if(ue(j+$))return j+$}return null};const v=j=>{for(const $ of["index.js","index.json","index.node"]){const z=q.join(j,$);if(ue(z))return z}return null};
const h=j=>{const $=q.join(j,"package.json");if(ue($)){try{const z=JSON.parse(ke(Q.readFileSync($,"utf8")));if(typeof z?.main==="string"&&z.main.trim()){
const F=q.resolve(j,z.main);if(F.startsWith($e+q.sep)){const N=p(F)??v(F);if(N)return N}}}catch{T.push(`${q.relative(V,$).split(q.sep).join("/")} (invalid package.json)`);
return null}}return v(j)};if(u.endsWith("/")){const j=h(c);if(!j){T.push(`${q.relative(V,c).split(q.sep).join("/")}/`);return null}return j}return p(c)??h(c)??c}function yt(e,u){
const o=Ge(e,u);if(!o||!o.absTarget)return{kind:"opaque"};if(/\.json$/i.test(o.absTarget))return De(o.absTarget)?{kind:"json",moduleId:o.urlHref}:{kind:"opaque"};
if(!/\.(?:m?js)$/i.test(o.absTarget))return{kind:"opaque"};const c=ze.get(o.urlHref);if(!c||!c.valid)return{kind:"opaque"};return{kind:"esm",moduleId:o.urlHref}}function ht(e,u,o,c,p=false){
if(p){T.push(`${e} (import outside packaged app payload: '${u.spec}')`);return}if(!o){T.push(`${e} (ERR_UNSUPPORTED_DIR_IMPORT: '${u.spec}')`);return}const v=q.relative(V,o).split(q.sep).join("/");
if(u.badAttr){T.push(`${e} (unsupported import attribute for '${u.spec}')`);return}if(/\.json$/i.test(o)){if(u.importType!=="json"&&u.importType!=="dynamic"){
T.push(`${e} (missing type: "json" import attribute for '${u.spec}')`);return}Ze(v);return}if(u.importType==="json"){T.push(`${e} (invalid type: "json" import attribute for '${u.spec}')`);
return}if(/\.cjs$/i.test(o))Y(v,"cjs");else if(/\.mjs$/i.test(o))Y(v,"module",c);else if(/\.js$/i.test(o))Y(v,Pe(o),c);else{T.push(`${e} (unsupported ESM file extension: '${u.spec}')`)}}function gt(e,u){
const o=q.relative(V,u).split(q.sep).join("/");if(/\.json$/i.test(u))Ze(o);else if(/\.node$/i.test(u))be(o);else if(/\.mjs$/i.test(u)){Y(o,"module");Qe.push({
callerRel:e,targetUrlHref:ae(u).href})}else if(/\.cjs$/i.test(u))Y(o,"cjs");else if(/\.js$/i.test(u)){const c=Pe(u);Y(o,c);Qe.push({callerRel:e,targetUrlHref:ae(u).href})}else Y(o,"cjs")}function Y(e,u,o){
if(u==="invalid")return false;if(!be(e))return false;const c=q.resolve(V,e);const p=o??ae(c).href;const v=`${u}:${p}`;if(qe.has(v))return qe.get(v);qe.set(v,true);
let h;try{h=Q.readFileSync(c,"utf8")}catch{T.push(e);qe.set(v,false);return false}let j=u;let $;if(u==="auto"){const M=ye(h,"cjs");if(M.valid){j="cjs";
$=M}else{const R=ye(h,"module");if(R.valid){j="module";$=R}else{j="cjs";$=M}}}else{$=ye(h,u)}const{valid:z,esmSpecs:F,cjsRequireSpecs:N,cjsResolveSpecs:ie,requiredImports:le}=$;
if(!z){T.push(`${e} (JavaScript syntax error)`);qe.set(v,false)}if(j==="module"&&(c.startsWith($e+q.sep)||c===Ve)){ze.set(p,$)}if(c.startsWith($e+q.sep)||c===Ve){
for(const M of F){const R=Ge(p,M.spec);if(R)ht(e,M,R.absTarget,R.urlHref,Boolean(R.outOfApp));else if(M.spec?.startsWith("/")){const k=q.resolve(M.spec);
ht(e,M,ve(k)?k:null,ae(k).href,!ve(k))}else if(M.spec?.startsWith("data:")){if(M.badAttr)T.push(`${e} (unsupported import attribute for '${M.spec}')`)}else if(M.spec){
if(M.badAttr||M.importType==="json")T.push(`${e} (unsupported import attribute for '${M.spec}')`);else Xe(e,c,M.spec,true)}}for(const M of N){if(/^\.\.?(?:\/|$)/.test(M)){
const R=mt(c,M,e);if(R)gt(e,R)}else if(M?.startsWith("/")){const R=q.resolve(M);if(!ve(R))T.push(`${e} (require outside packaged app payload: '${M}')`);
else gt(e,R)}else Xe(e,c,M,false)}for(const M of ie){if(/^\.\.?(?:\/|$)/.test(M)){const R=mt(c,M,e);if(R&&!ue(R)){T.push(q.relative(V,R).split(q.sep).join("/"))}}else if(M?.startsWith("/")){
const R=q.resolve(M);if(!ve(R)||!ue(R))T.push(`${e} (require.resolve outside packaged app payload: '${M}')`)}else Xe(e,c,M,false)}if(j==="module"&&z){dt.push({
relPath:e,moduleUrlHref:p,requiredImports:le})}}return z}be("dist/index.html");Y("dist-electron/electron/main.js","module");Y("dist-electron/electron/preload.cjs","cjs");
Y("dist-electron/core/ledger-worker.js","module");Y("dist-electron/core/dsh-runner.js","module");Y("src/dsh-plugin/zero-tool-guard.mjs","module");function bt(e){
const u=q.resolve(V,e);if(!Q.existsSync(u))return;for(const o of Q.readdirSync(u,{withFileTypes:true})){const c=q.posix.join(e,o.name);if(o.isDirectory())bt(c);
else if(o.isFile()&&!o.name.endsWith(".d.ts")&&!o.name.endsWith(".d.mts")&&!o.name.endsWith(".d.cts")){if(o.name.endsWith(".cts"))Y(c.replace(/^src\//,"dist-electron/").replace(/\.cts$/,".cjs"),"cjs");
else if(o.name.endsWith(".mts"))Y(c.replace(/^src\//,"dist-electron/").replace(/\.mts$/,".mjs"),"module");else if(o.name.endsWith(".ts"))Y(c.replace(/^src\//,"dist-electron/").replace(/\.ts$/,".js"),"module")}}}for(const e of["src/electron","src/core","src/bridges","src/shared"])bt(e);
globalThis.__meridianBackendBareSpecs={esm:[...pt],cjs:[...at]};for(const{relPath:e,moduleUrlHref:u,requiredImports:o}of dt){for(const c of o){const p=yt(u,c.spec);
if(p.kind==="json"&&c.importedName!=="default"){T.push(`${e} (ESM link error: '${c.spec}' does not provide export '${c.importedName}')`)}else if(p.kind==="esm"){
const v=_e(p.moduleId,c.importedName,ze,yt);if(v.status==="not_found"||v.status==="ambiguous"||v.status==="circular"){T.push(`${e} (ESM link error: '${c.spec}' does not provide export '${c.importedName}')`)}}}}const vt=(e,u=new Set)=>{
if(u.has(e))return false;u.add(e);const o=ze.get(e);if(!o||!o.valid)return false;if(o.hasTopLevelAwait)return true;for(const c of o.esmSpecs){if(!c.isStatic)continue;
const p=Ge(e,c.spec);if(p&&vt(p.urlHref,u))return true}return false};for(const{callerRel:e,targetUrlHref:u}of Qe){if(vt(u)){T.push(`${e} (ERR_REQUIRE_ASYNC_MODULE: cannot require() ES module with top-level await)`)}}const zt="http://www.w3.org/1999/xhtml";
const Ae=q.resolve(V,"dist");const Ye=q.join(Ae,"index.html");if(Q.existsSync(Ye)){let A=function(t){if(!t||typeof t!=="object")return null;if(t.type==="Number")return{
};if(t.type==="Percentage")return{P:1};if(t.type==="Identifier"){const s=k(t.name).toLowerCase();if(s==="pi"||s==="e"||s==="infinity"||s==="-infinity"||s==="nan")return{
};return null}if(t.type==="Dimension"){const s=k(t.unit).toLowerCase();if(m.has(s))return{L:1};if(J.has(s))return{R:1};if(U.has(s))return{T:1};if(S.has(s))return{
A:1};if(x.has(s))return{F:1};if(y.has(s))return{X:1};return null}if(t.type==="Parentheses")return g(t.children);if(t.type==="Function"){const s=k(t.name).toLowerCase();
if(s==="calc")return g(t.children);const r=w(t.children??[]);if(r.some(n=>n.length===0))return null;if(s==="min"||s==="max"||s==="hypot"){let n=null,i=null;
for(const a of r){const f=g(a);if(!f)return null;const d=_(f);if(i!==null&&i!==d)return null;n=f;i=d}return n}if(s==="clamp"){if(r.length!==3)return null;
let n=null,i=null;for(let a=0;a<3;a+=1){const f=r[a];if((a===0||a===2)&&f.length===1&&f[0].type==="Identifier"&&k(f[0].name).toLowerCase()==="none")continue;
const d=g(f);if(!d)return null;const b=_(d);if(i!==null&&i!==b)return null;n=d;i=b}return n}if(s==="abs"||s==="sign"){if(r.length!==1)return null;const n=g(r[0]);
return n?s==="sign"?{}:n:null}if(s==="sqrt"||s==="exp"){if(r.length!==1)return null;return _(g(r[0]))===""?{}:null}if(s==="pow"){if(r.length!==2)return null;
return _(g(r[0]))===""&&_(g(r[1]))===""?{}:null}if(s==="log"){if(r.length!==1&&r.length!==2)return null;return r.every(n=>_(g(n))==="")?{}:null}if(s==="sin"||s==="cos"||s==="tan"){
if(r.length!==1)return null;const n=_(g(r[0]));return n===""||n==="A:1"?{}:null}if(s==="asin"||s==="acos"||s==="atan"){if(r.length!==1)return null;return _(g(r[0]))===""?{
A:1}:null}if(s==="atan2"){if(r.length!==2)return null;const n=_(g(r[0])),i=_(g(r[1]));return n!==null&&n===i?{A:1}:null}if(s==="mod"||s==="rem"){if(r.length!==2)return null;
const n=g(r[0]),i=g(r[1]);return n&&i&&_(n)===_(i)?n:null}if(s==="round"){let n=0;if(r.length>=2&&r[0].length===1&&r[0][0].type==="Identifier"&&/^(?:nearest|up|down|to-zero)$/i.test(k(r[0][0].name)))n=1;
const i=r.slice(n);if(i.length!==1&&i.length!==2)return null;const a=g(i[0]);if(!a)return null;if(i.length===2){const f=g(i[1]);if(!f||_(a)!==_(f))return null}else if(_(a)!=="")return null;
return a}}return null},Oe=function(t,s=ae(t).href){if(Ce.has(s))return Ce.get(s);Ce.set(s,true);const r=q.posix.join("dist",q.relative(Ae,t).split(q.sep).join("/"));
let n;try{n=Q.readFileSync(t,"utf8")}catch{T.push(r);Ce.set(s,false);return false}const i=ye(n,"module");const{valid:a,esmSpecs:f,requiredImports:d}=i;
nt.set(s,i);if(!a){T.push(`${r} (JavaScript syntax error)`);Ce.set(s,false)}Be(f,new URL(s),r);if(a)$t(r,s,d);return a},qt=function(t){if(Fe.has(t))return Fe.get(t);
Fe.set(t,true);const s=q.posix.join("dist",q.relative(Ae,t).split(q.sep).join("/"));let r;try{r=Q.readFileSync(t,"utf8")}catch{T.push(s);Fe.set(t,false);
return false}const{valid:n,esmSpecs:i}=ye(r,"classic");if(!n){T.push(`${s} (JavaScript syntax error)`);Fe.set(t,false)}Be(i,ae(t),s);return n};const e=Q.readFileSync(Ye,"utf8");
const u=Tt.parse(e,{scriptingEnabled:true});const o=t=>String(t??"").replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g,"");const c=(t,s)=>{for(const r of t.attrs??[]){
if(!r.prefix&&r.name===s)return r.value}return null};const p=(t,s)=>c(t,s)!==null;const v=[];const h=(t,s,r,n)=>{const i=Boolean(t&&t.tagName);const a=Boolean(i&&t.namespaceURI===zt);
let f=s;let d=r;let b=n;if(a){t.__parentHtmlEl=s;t.__inHead=r||t.tagName==="head";t.__inMediaFallback=n;v.push(t);f=t;if(t.tagName==="head")d=true;if(t.tagName==="video"||t.tagName==="audio"||t.tagName==="canvas"){
b=true}}else if(i){f=null;d=false}for(const E of t?.childNodes??[]){h(E,f,d,b)}};h(u,null,false,false);const j=ae(Ye);const $=[];const z=[];let F=false;
let N=j;const ie=t=>{for(const s of $){if(s.length===0||s.includes("'none'"))return false;let r=false;for(const n of s){if(n==="*"){r=true;break}if(n==="'self'"&&t.protocol==="file:"){
r=true;break}if(/^[a-z][a-z0-9+.-]*:$/.test(n)&&t.protocol.toLowerCase()===n){r=true;break}}if(!r)return false}return true};const le=(t,s)=>{const r=p(t,"nonce")?c(t,"nonce"):"";
for(const n of z){const i=n.map(d=>d.toLowerCase());if(i.length===0||i.includes("'none'"))return false;let a=false;let f=false;for(const d of n){const b=d.toLowerCase();
if(b==="'strict-dynamic'"){f=true;continue}const E=/^'nonce-([^']+)'$/i.exec(d);if(E){f=true;if(r&&r===E[1]){a=true}continue}const I=/^'(sha256|sha384|sha512)-([^']+)'$/i.exec(d);
if(I){f=true;const C=I[1].toLowerCase();const W=At.createHash(C).update(s,"utf8").digest("base64");if(W===I[2]){a=true}}}if(a)continue;if(!f&&i.includes("'unsafe-inline'"))continue;
return false}return true};const M=()=>N;const R=t=>t===0||t>1114111||t>=55296&&t<=57343?"\uFFFD":String.fromCodePoint(t);const k=t=>{const s=String(t??"");
if(!s.includes("\\"))return s;let r="";let n=0;const i=s.length;while(n<i){if(s[n]!=="\\"){r+=s[n];n+=1;continue}if(n+1>=i){r+="\uFFFD";break}const a=s[n+1];
if(a==="\n"||a==="\r"||a==="\f"){r+=s[n];n+=1;continue}const f=/^[0-9a-fA-F]{1,6}/.exec(s.slice(n+1,n+7));if(f){const d=f0(f[0],16);r+=R(d);n+=1+f[0].length;
if(s[n]==="\r"&&s[n+1]==="\n")n+=2;else if(n<i&&/[\t\n\f\r ]/.test(s[n]))n+=1;continue}r+=a;n+=2}return r};const me=(t,s=false)=>{const r=String(t??"");
let n="";let i=0;const a=r.length;while(i<a){const f=r[i];if(f==='"'||f==="'"){const d=f;n+=f;i+=1;while(i<a){if(r[i]==="\\"&&i+1<a){n+=r[i]+r[i+1];i+=2;
continue}n+=r[i];if(r[i]===d){i+=1;break}i+=1}continue}if(f==="/"&&r[i+1]==="*"){const d=r.indexOf("*/",i+2);i=d>=0?d+2:a;n+=" ";continue}if(f==="\\"){
if(i+1>=a){n+="\uFFFD";break}const d=r[i+1];if(d==="\n"||d==="\r"||d==="\f"){n+=f;i+=1;continue}const b=/^[0-9a-fA-F]{1,6}/.exec(r.slice(i+1,i+7));if(b){
const E=f0(b[0],16);const I=R(E);if(s){if(/^[a-zA-Z_\u0080-\u{10ffff}]$/u.test(I))n+=I;else if(/^[0-9-]$/.test(I)&&/[a-zA-Z0-9_]$/.test(n))n+=I;else if(E<=31||E===127||/^[0-9-]$/.test(I))n+="\\"+b[0]+" ";
else n+="\\"+I}else{n+=I}i+=1+b[0].length;if(r[i]==="\r"&&r[i+1]==="\n")i+=2;else if(i<a&&/[\t\n\f\r ]/.test(r[i]))i+=1;continue}if(s&&!/[a-zA-Z0-9_-]/.test(d)){
n+="\\"+d}else{n+=d}i+=2;continue}n+=f;i+=1}return n};const l=new Set(["only","not","and","or","layer"]);const L=new Map([["width","length"],["height","length"],["device-width","length"],["device-height","length"],["aspect-ratio","ratio"],["device-aspect-ratio","ratio"],["resolution","resolution"],["device-pixel-ratio","number"],["-webkit-device-pixel-ratio","number"],["color","integer"],["color-index","integer"],["monochrome","integer"],["horizontal-viewport-segments","integer"],["vertical-viewport-segments","integer"],["grid",new Set(["0","1"])],["-webkit-transform-3d",new Set(["0","1"])],["transform-3d",new Set(["0","1"])],["orientation",new Set(["portrait","landscape"])],["scan",new Set(["interlace","progressive"])],["update",new Set(["none","slow","fast"])],["overflow-block",new Set(["none","scroll","optional-paged","paged"])],["overflow-inline",new Set(["none","scroll"])],["color-gamut",new Set(["srgb","p3","rec2020"])],["dynamic-range",new Set(["standard","high"])],["video-dynamic-range",new Set(["standard","high"])],["pointer",new Set(["none","coarse","fine"])],["any-pointer",new Set(["none","coarse","fine"])],["hover",new Set(["none","hover"])],["any-hover",new Set(["none","hover"])],["prefers-color-scheme",new Set(["light","dark"])],["prefers-contrast",new Set(["no-preference","more","less","custom"])],["prefers-reduced-motion",new Set(["no-preference","reduce"])],["prefers-reduced-transparency",new Set(["no-preference","reduce"])],["prefers-reduced-data",new Set(["no-preference","reduce"])],["forced-colors",new Set(["none","active"])],["inverted-colors",new Set(["none","inverted"])],["scripting",new Set(["none","initial-only","enabled"])],["display-mode",new Set(["fullscreen","standalone","minimal-ui","browser","window-controls-overlay","picture-in-picture"])],["nav-controls",new Set(["none","back"])]]);
const m=ce("px em rem ex rex cap rcap ch rch ic ric lh rlh vw vh vi vb vmin vmax svw svh svi svb svmin svmax lvw lvh lvi lvb lvmin lvmax dvw dvh dvi dvb dvmin dvmax cqw cqh cqi cqb cqmin cqmax cm mm q in pt pc");
const J=ce("dpi dpcm dppx x");const U=new Set(["s","ms"]);const S=new Set(["deg","grad","rad","turn"]);const x=new Set(["hz","khz"]);const y=new Set(["fr"]);
const _=t=>{if(!t)return null;const s=[];for(const r of["L","R","T","A","F","X","P"]){const n=t[r]||0;if(n!==0)s.push(`${r}:${n}`)}return s.join(",")};
const Re=(t,s,r)=>{const n={};for(const i of["L","R","T","A","F","X","P"])n[i]=(t[i]||0)+r*(s[i]||0);return n};const w=t=>{const s=[[]];for(const r of t){
if(r.type==="Operator"&&o(r.value)===",")s.push([]);else if(r.type!=="WhiteSpace")s[s.length-1].push(r)}return s};const g=t=>{const s=(t??[]).filter(a=>a&&a.type!=="WhiteSpace");
if(s.length===0)return null;const r=[[]];for(let a=0;a<s.length;a+=1){const f=s[a];if(f.type==="Operator"&&(o(f.value)==="+"||o(f.value)==="-")){if(r[r.length-1].length===0)return null;
r.push([])}else{r[r.length-1].push(f)}}let n=null,i=null;for(const a of r){if(a.length===0)return null;let f=A(a[0]);if(!f)return null;for(let b=1;b<a.length;
b+=2){const E=a[b],I=a[b+1];if(!E||!I||E.type!=="Operator")return null;const C=o(E.value);const W=A(I);if(!W)return null;if(C==="*")f=Re(f,W,1);else if(C==="/")f=Re(f,W,-1);
else return null}const d=_(f);if(i===null){n=f;i=d}else if(i!==d)return null}return n};const D=t=>{try{const s=G.toPlainObject(G.parse(t,{context:"value"}));
return _(g(s?.children))}catch{return null}};const K=(t,s,r)=>{if(!s||typeof s!=="object")return false;const n=s.loc?o(r.slice(s.loc.start.offset,s.loc.end.offset)):"";
if(!n)return false;if(t==="length"){if(G.lexer.matchType("length",n).error!==null)return false;if(s.type==="Number")return Number(s.value)===0;if(s.type==="Dimension")return m.has(k(s.unit).toLowerCase());
return D(n)==="L:1"}if(t==="resolution"){if(G.lexer.matchType("resolution",n).error!==null)return false;if(s.type==="Dimension")return Number(s.value)>=0&&J.has(k(s.unit).toLowerCase());
return D(n)==="R:1"}if(t==="number"){if(G.lexer.matchType("number",n).error!==null)return false;if(s.type==="Number")return Number(s.value)>=0;return D(n)===""}if(t==="integer"){
if(G.lexer.matchType("integer",n).error!==null)return false;if(s.type==="Number")return/^[+-]?\d+$/.test(String(s.value))&&Number(s.value)>=0;return D(n)===""}if(t==="ratio"){
if(/%/.test(n)||G.lexer.matchType("ratio",n).error!==null)return false;return true}if(t instanceof Set){if(s.type==="Identifier")return t.has(k(s.name).toLowerCase());
if(s.type==="Number")return t.has(String(s.value))}return false};const Ee=t=>t==="true"?"false":t==="false"?"true":"unknown";const Te=(t,s)=>t==="false"||s==="false"?"false":t==="true"&&s==="true"?"true":"unknown";
const fe=(t,s)=>t==="true"||s==="true"?"true":t==="false"&&s==="false"?"false":"unknown";const O=t=>{const s=new Set;for(const r of t)s.add(Ee(r));return s};
const Z=(t,s,r)=>{const n=new Set;for(const i of t)for(const a of s)n.add(r(i,a));return n};const B=(t,s,r)=>{if(!t||typeof t!=="object"||t.type==="Raw")return null;
if(t.type==="GeneralEnclosed"){if(t.function===null&&Array.isArray(t.children)&&t.children.length===1&&t.children[0]?.type==="Raw"){const n=o(t.children[0].value??"");
if(n.includes("=")&&!/[<>]/.test(n)){const i=n.split("=");if(i.length===2&&o(i[0])&&o(i[1])){const a=`(${o(i[0])} <= ${o(i[1])})`;try{const f=G.toPlainObject(G.parse(a,{
context:"mediaQuery",positions:true}));const d=f?.condition?.children?.[0];if(d?.type==="FeatureRange")return B(d,false,a)}catch{return null}}return null}if(/^[a-zA-Z_-][a-zA-Z0-9_-]*\s*:\s*$/.test(n))return null;
if(/^[a-zA-Z_-][a-zA-Z0-9_-]*(?:[\t\n\f\r :]|$)/.test(n)&&!/[<>]/.test(n))return new Set(["unknown"]);return null}if(typeof t.function==="string"&&t.function.length>0)return new Set(["unknown"]);
return null}if(t.type==="Condition"){const n=t.children??[];if(n.length===2&&n[0]?.type==="Identifier"&&k(n[0].name).toLowerCase()==="not"){const f=B(n[1],true,r);
return f?O(f):null}if(n.length<1||n.length%2!==1)return null;let i=null,a=null;for(let f=0;f<n.length;f+=1){if(f%2===0){const d=B(n[f],true,r);if(!d)return null;
a=a===null?d:Z(a,d,i==="or"?fe:Te)}else{if(n[f]?.type!=="Identifier")return null;const d=k(n[f].name).toLowerCase();if(d!=="and"&&d!=="or")return null;
if(d==="or"&&!s)return null;if(i!==null&&i!==d)return null;i=d}}return a}if(t.type==="Feature"){const n=k(t.name).toLowerCase();if(t.value===null){if(/^(?:-webkit-)?(?:min|max)-/.test(n))return new Set(["unknown"]);
return L.has(n)?new Set(["true","false"]):new Set(["unknown"])}if(t.value.type==="Raw"&&o(t.value.value??"")==="")return null;let i=n,a=false;if(i.startsWith("-webkit-min-")||i.startsWith("-webkit-max-")){
i="-webkit-"+i.slice(12);a=true}else if(i.startsWith("min-")||i.startsWith("max-")){i=i.slice(4);a=true}const f=L.get(i);if(!f||a&&f instanceof Set)return new Set(["unknown"]);
return K(f,t.value,r)?new Set(["true","false"]):new Set(["unknown"])}if(t.type==="FeatureRange"){if(t.right===null){const b=t.left?.type==="Identifier",E=t.middle?.type==="Identifier";
if(b===E)return null;const I=b?t.left:t.middle,C=b?t.middle:t.left;const W=L.get(k(I.name).toLowerCase());if(!W||W instanceof Set)return new Set(["unknown"]);
return K(W,C,r)?new Set(["true","false"]):new Set(["unknown"])}if(t.middle?.type!=="Identifier"||t.left?.type==="Identifier"||t.right?.type==="Identifier")return null;
const n=t.leftComparison,i=t.rightComparison;const a=(n==="<"||n==="<=")&&(i==="<"||i==="<=");const f=(n===">"||n===">=")&&(i===">"||i===">=");if(!a&&!f)return null;
const d=L.get(k(t.middle.name).toLowerCase());if(!d||d instanceof Set)return new Set(["unknown"]);return K(d,t.left,r)&&K(d,t.right,r)?new Set(["true","false"]):new Set(["unknown"])}return null};
const se=t=>{const s=o(me(t,false));if(s===""||G.lexer.matchType("media-query",s).error!==null)return"never";let r;try{r=G.toPlainObject(G.parse(s,{context:"mediaQuery",positions:true}))}catch{
return"never"}if(!r||r.type!=="MediaQuery")return"never";const n=r.modifier?k(r.modifier).toLowerCase():"";const i=r.mediaType?k(r.mediaType).toLowerCase():null;
if(i!==null&&l.has(i))return"never";const a=r.condition!==null?B(r.condition,i===null,s):new Set(["true"]);if(!a)return"never";const f=i===null||i==="all"||i==="screen"?new Set(["true"]):new Set(["false"]);
let d=Z(f,a,Te);if(n==="not")d=O(d);if(!d.has("true"))return"never";return d.size===1?"always":"conditional"};const ne=t=>{if(t===null||t===void 0)return"always";
const s=o(me(String(t),false));if(s==="")return"always";const r=[];let n="";let i=0;for(let f=0;f<s.length;f+=1){const d=s[f];if(d==='"'||d==="'"){const b=d;
n+=d;f+=1;while(f<s.length){if(s[f]==="\\"&&f+1<s.length){n+=s[f]+s[f+1];f+=2;continue}n+=s[f];if(s[f]===b)break;f+=1}continue}if(d==="(")i+=1;else if(d===")")i-=1;
else if(d===","&&i===0){r.push(n);n="";continue}n+=d}r.push(n);let a=false;for(const f of r){const d=se(f);if(d==="always")return"always";if(d==="conditional")a=true}return a?"conditional":"never"};
const pe=ce("active after any-link autofill backdrop before checked default defined dir disabled empty enabled file-selector-button first-child first-letter first-line first-of-type focus focus-visible focus-within fullscreen future grammar-error has host host-context hover in-range indeterminate invalid is lang last-child last-of-type link marker modal not nth-child nth-last-child nth-last-of-type nth-of-type only-child only-of-type open optional out-of-range part past paused picture-in-picture placeholder placeholder-shown playing popover-open read-only read-write required root scope selection slotted spelling-error state target target-text user-invalid user-valid valid visited where");
const he=ce("woff2 woff truetype opentype collection");const Rt=ce("color-colrv0 color-colrv1 color-sbix color-cbdt features-opentype features-aat variations palettes");
const Ke=t=>{if(!t||typeof t!=="object")return false;if(t.type==="Raw")return false;if(t.type==="PseudoClassSelector"||t.type==="PseudoElementSelector"){
const s=k(t.name).toLowerCase();if(!s.startsWith("-webkit-")&&!pe.has(s)){return false}}for(const s of Object.keys(t)){if(s==="loc")continue;const r=t[s];
if(Array.isArray(r)){for(const n of r){if(n&&typeof n==="object"&&!Ke(n))return false}}else if(r&&typeof r==="object"&&!Ke(r)){return false}}return true};
const Bt=t=>{let s=false;let r=false;const n=i=>{if(!i||typeof i!=="object"||r)return;if(i.type==="Function"){const a=k(i.name).toLowerCase();if(a==="var"){
s=true;const f=i.children??[];if(f.length===0||f[0]?.type!=="Identifier"||!k(f[0].name).startsWith("--")||k(f[0].name).length<3||f.length>=2&&(f[1]?.type!=="Operator"||f[1]?.value!==",")){
r=true;return}}else if(a==="env"){s=true;const f=i.children??[];if(f.length===0||f[0]?.type!=="Identifier"){r=true;return}}}if(Array.isArray(i.children)){
for(const a of i.children)n(a)}};n(t);return{sawVar:s,invalidVar:r}};const Le=(t,s)=>{if(!t||typeof t!=="object")return null;if(t.type==="SupportsDeclaration"){
return Le(t.declaration,s)}if(t.type==="Declaration"){const r=k(t.property);if(!r||!t.value)return false;if(r.startsWith("--")&&r.length>=3)return true;
if(!t.value.loc)return false;const n=s.slice(t.value.loc.start.offset,t.value.loc.end.offset);const i=o(me(n,false));if(!i)return false;const a=r.toLowerCase();
if(!G.lexer.properties[a])return false;const f=Bt(t.value);if(f.invalidVar)return false;if(f.sawVar)return true;return G.lexer.matchProperty(a,i).error===null}if(t.type==="FeatureFunction"){
const r=k(t.feature).toLowerCase();if(r==="selector"&&t.value?.loc){const n=s.slice(t.value.loc.start.offset,t.value.loc.end.offset);const i=o(me(n,true));
if(!i||G.lexer.matchType("complex-real-selector-list",i).error!==null){return false}return Ke(t.value)}return false}if(t.type==="Condition"){const r=t.children??[];
if(r.length===2&&r[0]?.type==="Identifier"&&k(r[0].name).toLowerCase()==="not"){const a=Le(r[1],s);return a===null?null:!a}if(r.length<1||r.length%2!==1)return null;
let n=null;const i=[];for(let a=0;a<r.length;a+=1){if(a%2===0){const f=Le(r[a],s);if(f===null)return null;i.push(f)}else{if(r[a]?.type!=="Identifier")return null;
const f=k(r[a].name).toLowerCase();if(f!=="and"&&f!=="or")return null;if(n!==null&&n!==f)return null;n=f}}return n==="or"?i.some(Boolean):i.every(Boolean)}if(t.type==="GeneralEnclosed"){
if(typeof t.function==="string"){const r=k(t.function).toLowerCase();const n=(t.children??[]).filter(i=>i&&i.type!=="WhiteSpace");if(n.length===1&&n[0].type==="Identifier"){
const i=k(n[0].name).toLowerCase();if(r==="font-format")return he.has(i);if(r==="font-tech")return Rt.has(i)}}return false}return null};const et=(t,s)=>{
if(typeof t!=="string")return null;const r=o(t);if(!r||r.startsWith("#")||/^(?:https?:|data:|blob:|mailto:|javascript:|about:)/i.test(r)){return null}if(r.startsWith("//")){
return{invalid:r}}let n;try{n=new URL(r,s)}catch{return{invalid:r}}if(n.protocol!=="file:"||n.pathname.endsWith("/")){return{invalid:r}}let i;try{i=q.resolve(st(n))}catch{
return{invalid:r}}if(!i.startsWith(Ae+q.sep)){return{invalid:r}}return{absTarget:i,urlHref:n.href,relPath:q.posix.join("dist",q.relative(Ae,i).split(q.sep).join("/"))}};
const wt=t=>{if(typeof t!=="string")return[];const s=[];let r=0;const n=t.length;while(r<n){while(r<n&&/[\t\n\f\r ,]/.test(t[r]))r+=1;if(r>=n)break;const i=r;
while(r<n&&!/[\t\n\f\r ]/.test(t[r]))r+=1;let a=t.slice(i,r);const f=[];const d=a.replace(/,+$/,"");if(d.length!==a.length){a=d}else{let W="";let H=false;
while(r<n){const P=t[r];if(!H&&P===","){r+=1;if(W)f.push(W);W="";break}if(!H&&/[\t\n\f\r ]/.test(P)){if(W){f.push(W);W=""}r+=1;continue}if(P==="(")H=true;
else if(P===")"&&H)H=false;W+=P;r+=1}if(W)f.push(W)}if(!a)continue;let b=null;let E=null;let I=null;let C=false;for(const W of f){if(/^[+-]?\d+w$/.test(W)){
const H=Number(W.slice(0,-1));if(b!==null||E!==null||!Number.isInteger(H)||H<=0||W.startsWith("+")){C=true}else{b=H}}else if(/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?x$/.test(W)){
const H=Number(W.slice(0,-1));if(b!==null||E!==null||I!==null||!Number.isFinite(H)||H<0||W.startsWith("+")){C=true}else{E=H}}else if(/^[+-]?\d+h$/.test(W)){
const H=Number(W.slice(0,-1));if(I!==null||E!==null||!Number.isInteger(H)||H<=0||W.startsWith("+")){C=true}else{I=H}}else{C=true}}if(I!==null&&b===null)C=true;
if(C)continue;s.push({url:a,hasW:b!==null,density:b===null?E??1:null})}return s};const kt=(t,s)=>{const r=t!==null?wt(t):[];const n=r.map(a=>a.url);const i=r.some(a=>a.hasW||a.density===1);
if(!i&&s!==null){n.push(s)}return n};const X=(t,s,r)=>{const n=et(t,r);if(!n)return null;if("invalid"in n){T.push(`dist/index.html (invalid ${s}: ${n.invalid})`);
return null}be(n.relPath);return n};const St=new Set;const tt=(t,s,r=false)=>{const n=me(t,true);let i;try{i=G.toPlainObject(G.parse(n,{context:r?"declarationList":"stylesheet",positions:true,parseCustomProperty:true}))}catch{
return}const a=f=>{if(!f||typeof f!=="object")return;if(f.type==="Atrule"){const d=k(f.name).toLowerCase();if(d==="import"){if(f.block!==null||!f.prelude?.loc)return;
const b=f.prelude.children??[];if(b.length===0)return;const E=b[0];let I=null;if((E.type==="String"||E.type==="Url")&&typeof E.value==="string"){I=E.value}else if(E.type==="Function"&&k(E.name).toLowerCase()==="url"&&E.children?.[0]?.type==="String"&&typeof E.children[0].value==="string"){
I=E.children[0].value}else{return}let C=1;if(b[C]?.type==="Identifier"&&k(b[C].name).toLowerCase()==="layer"){C+=1}else if(b[C]?.type==="Function"&&k(b[C].name).toLowerCase()==="layer"){
if((b[C].children??[]).length===0)return;C+=1}if(b[C]?.type==="Function"&&k(b[C].name).toLowerCase()==="supports"){const we=b[C].children??[];if(we.length!==1||Le(we[0],n)!==true){
return}C+=1}const W=b[C-1];const H=W?.loc?n.slice(W.loc.end.offset,f.prelude.loc.end.offset):"";if(ne(H)==="never")return;const P=X(I,"css @import",s);
if(P&&/\.css$/i.test(P.absTarget)){xt(P.absTarget)}return}if(d==="media"){if(!f.block)return;const b=f.prelude?.loc?n.slice(f.prelude.loc.start.offset,f.prelude.loc.end.offset):"";
if(ne(b)!=="never"){a(f.block)}return}if(d==="supports"){if(!f.block||!f.prelude)return;const b=f.prelude.children??[];if(b.length===1&&Le(b[0],n)===true){
a(f.block)}return}if(f.block)a(f.block);return}if(f.type==="Url"){if(typeof f.value==="string"){X(f.value,"css url()",s)}return}if(f.type==="Function"){
const d=k(f.name).toLowerCase();if(d==="url"){const b=f.children?.[0];if(b?.type==="String"&&typeof b.value==="string"){X(b.value,"css url()",s)}else if(b?.loc){
const E=o(k(n.slice(b.loc.start.offset,f.loc?f.loc.end.offset-1:b.loc.end.offset)));if(E)X(E,"css url()",s)}return}if(d==="image-set"||d==="-webkit-image-set"){
for(const b of f.children??[]){if(!b||typeof b!=="object")continue;if(b.type==="String"&&typeof b.value==="string"){X(b.value,"css image-set()",s)}else if(b.type==="Function"&&k(b.name).toLowerCase()==="type"){
continue}else{a(b)}}return}}if(Array.isArray(f.children)){for(const d of f.children)a(d)}if(f.block&&typeof f.block==="object"){a(f.block)}if(f.value&&typeof f.value==="object"){
a(f.value)}};a(i)};const xt=t=>{if(St.has(t))return;St.add(t);let s;try{s=Q.readFileSync(t,"utf8")}catch{return}tt(s,ae(t),false)};const Ce=new Map;const nt=new Map;
const Fe=new Map;const jt=(t,s)=>{if(!s||!/^(?:\.\.?\/|\/|file:)/i.test(s))return{kind:"opaque"};const r=t instanceof URL?t:new URL(t);const n=et(s,r);
if(!n||"invalid"in n)return{kind:"opaque"};if(/\.json$/i.test(n.absTarget))return De(n.absTarget)?{kind:"json",moduleId:n.urlHref}:{kind:"opaque"};if(!/\.(?:m?js)$/i.test(n.absTarget))return{
kind:"opaque"};const i=nt.get(n.urlHref);if(!i||!i.valid)return{kind:"opaque"};return{kind:"esm",moduleId:n.urlHref}};const _t=[];const $t=(t,s,r)=>{_t.push({
ownerLabel:t,baseUrlOrHref:s,requiredImports:r})};const Ot=()=>{for(const{ownerLabel:t,baseUrlOrHref:s,requiredImports:r}of _t){for(const n of r){const i=jt(s,n.spec);
if(i.kind==="json"&&n.importedName!=="default"){T.push(`${t} (ESM link error: '${n.spec}' does not provide export '${n.importedName}')`)}else if(i.kind==="esm"){
const a=_e(i.moduleId,n.importedName,nt,jt);if(a.status==="not_found"||a.status==="ambiguous"||a.status==="circular"){T.push(`${t} (ESM link error: '${n.spec}' does not provide export '${n.importedName}')`)}}}}};
const Be=(t,s,r="dist/index.html")=>{let n=0;for(const i of t){const a=typeof i==="string"?{spec:i,importType:null,badAttr:false}:i;const f=a?.spec;if(!f||!/^(?:\.\.?\/|\/|file:)/i.test(f))continue;
const d=X(f,"esm import",s);if(d){if(a.badAttr){T.push(`${r} (unsupported import attribute for '${f}')`);continue}if(/\.json$/i.test(d.absTarget)){if(a.importType!=="json"&&a.importType!=="dynamic")T.push(`${r} (missing type: "json" import attribute for '${f}')`);
else if(Ze(d.relPath))n+=1}else{if(a.importType==="json"){T.push(`${r} (invalid type: "json" import attribute for '${f}')`);continue}if(/\.(?:m?js)$/i.test(d.absTarget)){
if(Oe(d.absTarget,d.urlHref))n+=1}else if(/\.cjs$/i.test(d.absTarget)){if(Y(d.relPath,"cjs"))n+=1}else{T.push(`${r} (unsupported ESM file extension: '${f}')`)}}}}return n};
const Ht=ce("application/ecmascript application/javascript application/x-ecmascript application/x-javascript text/ecmascript text/javascript text/javascript1.0 text/javascript1.1 text/javascript1.2 text/javascript1.3 text/javascript1.4 text/javascript1.5 text/jscript text/livescript text/x-ecmascript text/x-javascript");
const Jt=ce("stylesheet modulepreload preload prefetch icon apple-touch-icon apple-touch-startup-image manifest mask-icon");const Ut=new Set(["",..."image/png image/jpeg image/jpg image/gif image/webp image/avif image/svg+xml image/apng image/bmp image/x-icon image/vnd.microsoft.icon".split(" ")]);
for(const t of v){if(t.__parentHtmlEl){if(!t.__parentHtmlEl.__htmlChildren)t.__parentHtmlEl.__htmlChildren=[];t.__parentHtmlEl.__htmlChildren.push(t)}}let He=0;
for(const t of v){const s=t.tagName;if(!t.__inMediaFallback&&p(t,"style")){tt(c(t,"style"),M(),true)}if(s==="style"&&!t.__inMediaFallback){const n=p(t,"type")?o(c(t,"type")).toLowerCase():"";
if((n===""||n==="text/css")&&ne(p(t,"media")?c(t,"media"):null)!=="never"){const i=(t.childNodes??[]).map(a=>a.value??"").join("");if(i)tt(i,M(),false)}continue}if(s==="meta"&&t.__inHead&&!t.__inMediaFallback){
const n=o(c(t,"http-equiv")).toLowerCase();if(n==="content-security-policy"){const i=c(t,"content");if(i!==null){for(const a of i.split(",")){let f=false;
const d=new Map;for(const E of a.split(";")){const I=o(E).split(/[\t\n\f\r ]+/).filter(Boolean);if(I.length===0)continue;const C=I[0].toLowerCase();if(!d.has(C)){
d.set(C,I.slice(1))}if(!f&&C==="base-uri"){f=true;$.push(I.slice(1).map(W=>W.toLowerCase()))}}const b=d.get("script-src-elem")??d.get("script-src")??d.get("default-src");
if(b!==void 0){z.push(b)}}}}continue}if(s==="base"&&!t.__inMediaFallback){if(!F&&p(t,"href")){F=true;const n=o(c(t,"href"));try{const i=new URL(n,j);if(ie(i)){
N=i}}catch{}}continue}const r=M();if(s==="script"){const n=p(t,"type");const i=c(t,"type");const a=p(t,"language");const f=c(t,"language");let d;if(n&&i===""||!n&&a&&f===""||!n&&!a){
d="text/javascript"}else if(n){d=o(i)}else{d=`text/${f}`}const b=d.toLowerCase();let E=null;if(b==="module"){E="module"}else if(Ht.has(b)){E="classic"}else{
continue}if(E==="classic"&&p(t,"nomodule")){continue}if(E==="classic"&&p(t,"event")&&p(t,"for")){const H=o(c(t,"for")).toLowerCase();const P=o(c(t,"event")).toLowerCase();
if(H!=="window"||P!=="onload"&&P!=="onload()"){continue}}if(!p(t,"src")){const H=(t.childNodes??[]).map(P=>P.value??"").join("");if(o(H).length===0)continue;
if(!le(t,H))continue;if(E==="module"){const{valid:P,esmSpecs:we,requiredImports:rt}=ye(H,"module");if(!P){T.push("dist/index.html (inline module script syntax error)")}const Dt=Be(we,r);
if(P){$t("dist/index.html (inline module)",r,rt)}if(P&&Dt>0){He+=1}}else{const{valid:P,esmSpecs:we}=ye(H,"classic");if(!P){T.push("dist/index.html (inline classic script syntax error)")}const rt=Be(we,r);
if(P&&rt>0){He+=1}}continue}const I=c(t,"src");if(o(I).length===0){T.push("dist/index.html (empty executable script src)");continue}const C=et(I,r);if(!C)continue;
if("invalid"in C){T.push(`dist/index.html (invalid script src: ${C.invalid})`);continue}const W=be(C.relPath);if(!/\.(?:m?js)$/i.test(C.absTarget)){T.push(`dist/index.html (non-JavaScript executable script src: ${C.relPath})`)}else if(W){
He+=1;if(E==="module"){Oe(C.absTarget,C.urlHref)}else{qt(C.absTarget)}}continue}if(s==="link"){if(t.__inMediaFallback)continue;const n=o(c(t,"rel")).toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);
if(!n.some(b=>Jt.has(b)))continue;const i=n.includes("stylesheet")&&n.every(b=>b==="stylesheet"||b==="alternate");if(i){if(p(t,"disabled"))continue;if(p(t,"type")){
const b=o(c(t,"type")).split(";",1)[0].trim().toLowerCase();if(b!==""&&b!=="text/css")continue}}const a=ne(p(t,"media")?c(t,"media"):null);if(a==="never")continue;
const f=o(c(t,"as")).toLowerCase();const d=n.includes("preload")&&f==="image";if(d){const b=kt(p(t,"imagesrcset")?c(t,"imagesrcset"):null,p(t,"href")?c(t,"href"):null);
for(const E of b){X(E,"link preload image",r)}}else if(p(t,"href")){const b=X(c(t,"href"),"link href",r);if(b){if(n.includes("stylesheet")&&/\.css$/i.test(b.absTarget)){
xt(b.absTarget)}if(n.includes("modulepreload")&&/\.(?:m?js)$/i.test(b.absTarget)){Oe(b.absTarget,b.urlHref)}else if((n.includes("preload")||n.includes("prefetch"))&&f==="script"&&/\.(?:m?js|cjs)$/i.test(b.absTarget)){
const E=o(c(t,"type")).toLowerCase();if(E==="module"){Oe(b.absTarget,b.urlHref)}else{qt(b.absTarget)}}}}}else if(s==="source"){const n=t.__parentHtmlEl;
const i=n?.tagName??"";if(!n||n.__inMediaFallback)continue;if((i==="video"||i==="audio")&&!p(n,"src")){const a=ne(p(t,"media")?c(t,"media"):null);if(a==="never")continue;
if(p(t,"src"))X(c(t,"src"),`${i} source src`,r)}}else if(s==="track"){const n=t.__parentHtmlEl;const i=n?.tagName??"";if(!n||n.__inMediaFallback)continue;
if(i==="video"||i==="audio"){if(p(t,"src"))X(c(t,"src"),"track src",r)}}else{if(t.__inMediaFallback)continue;if(s==="img"){const n=t.__parentHtmlEl;let i=false;
if(n?.tagName==="picture"){for(const f of n.__htmlChildren??[]){if(f===t)break;if(f.tagName!=="source")continue;const d=o(c(f,"type")).split(";",1)[0].trim().toLowerCase();
if(p(f,"type")&&!Ut.has(d))continue;const b=ne(p(f,"media")?c(f,"media"):null);if(b==="never")continue;const E=p(f,"srcset")?wt(c(f,"srcset")):[];if(E.length===0)continue;
for(const I of E){X(I.url,"picture source srcset",r)}if(b==="always"){i=true;break}}}if(i){continue}const a=kt(p(t,"srcset")?c(t,"srcset"):null,p(t,"src")?c(t,"src"):null);
for(const f of a){X(f,"img",r)}}else if(s==="video"){if(p(t,"src"))X(c(t,"src"),"video src",r);if(p(t,"poster"))X(c(t,"poster"),"video poster",r)}else if(s==="audio"||s==="embed"){
if(p(t,"src"))X(c(t,"src"),`${s} src`,r)}else if(s==="iframe"){if(!p(t,"srcdoc")&&p(t,"src")){X(c(t,"src"),"iframe src",r)}}else if(s==="object"){if(p(t,"data"))X(c(t,"data"),"object data",r)}else if(s==="input"&&o(c(t,"type")).toLowerCase()==="image"){
if(p(t,"src"))X(c(t,"src"),"input[type=image] src",r)}}}Ot();if(He===0){T.push("dist/index.html (missing executable local JavaScript <script src> entry)")}}})(fs,path,fileURLToPath,pathToFileURL,rootDir,missing);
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
