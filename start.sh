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
const imResolve = fs.realpathSync(process.cwd()) === fs.realpathSync(path.resolve(rootDir)) ? (s) => import.meta.resolve(s) : null;
const missing = [];
await(async(G,A,ut,ge,Mt,C,Lt)=>{const Oe="ArrowFunctionExpression",Tn="ExportNamedDeclaration",qn="ImportDefaultSpecifier",An="ImportNamespaceSpecifier",Cn="ExportDefaultDeclaration",En="ExportAllDeclaration",Mn="ConditionalExpression",Ln="SupportsDeclaration",Nn="PseudoElementSelector",Wn="PseudoClassSelector",be="FunctionDeclaration",Ae="VariableDeclaration",Nt="AssignmentExpression",je="FunctionExpression",Rn="ImportDeclaration",pt="AssignmentPattern",Wt="ContinueStatement",Fn="LogicalExpression",Rt="TemplateLiteral",Be="MemberExpression",zn="ImportExpression",Ft="ObjectExpression",zt="UpdateExpression",at="LabeledStatement",Ht="DoWhileStatement",dt="UnaryExpression",Hn="BinaryExpression",On="ImportSpecifier",Ot="ExportSpecifier",Bt="SwitchStatement",Jt="ReturnStatement",Pt="GeneralEnclosed",Bn="FeatureFunction",Jn="SequenceExpression",mt="ArrayExpression",Ce="BlockStatement",It="BreakStatement",Ut="ThrowStatement",Zt="WhileStatement",Ge="ForInStatement",Ke="ForOfStatement",Qt="CallExpression",Pn="ObjectPattern",Xt="SpreadElement",In="AwaitExpression",Un="ArrayPattern",yt="TryStatement",Ve="ForStatement",Yt="FeatureRange",Zn="CatchClause",ht="IfStatement",Gt="RestElement",Qn="Declaration",Xn="Parentheses",P="Identifier",Yn="Percentage",gt="WhiteSpace",bt="Dimension",Kt="Condition",De="Operator",Gn="Property",_e="Function",le="Literal",Kn="Feature",et=await import("node:vm"),Vn=await import("node:crypto"),Dn=await import("node:module"),Vt=await import("acorn"),re=await import("css-tree"),er=await import("parse5"),Z=e=>new Set(e.split(" ")),Dt=Z("_http_agent _http_client _http_common _http_incoming _http_outgoing _http_server _stream_duplex _stream_passthrough _stream_readable _stream_transform _stream_wrap _stream_writable _tls_common _tls_wrap assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises domain events fs fs/promises http http2 https inspector inspector/promises module net original-fs original-fs/promises os path path/posix path/win32 perf_hooks process punycode querystring readline readline/promises repl stream stream/consumers stream/promises stream/web string_decoder sys timers timers/promises tls trace_events tty url util util/types v8 vm wasi worker_threads zlib"),tr=Z("node:sea node:sqlite node:test node:test/reporters"),nr=e=>e==="electron"||e==="electron/main"||e==="electron/renderer"||e==="electron/common"||(e.startsWith("node:")?tr.has(e)||Dt.has(e.slice(5)):Dt.has(e)),tt=globalThis.__meridianJsAnalysisCache??=new Map;
function oe(e,o){if(!(!e||typeof e!="object"))if(e.type===P&&typeof e.name=="string")o.add(e.name);else if(e.type===Pn)for(const r of e.properties??[])oe(r.type===Gt?r.argument:r.value,o);
else if(e.type===Un)for(const r of e.elements??[])r&&oe(r,o);else e.type===Gt?oe(e.argument,o):e.type===pt&&oe(e.left,o)}function ae(e){return!e||typeof e!="object"?null:e.type===P&&typeof e.name=="string"?e.name:e.type===le&&(typeof e.value=="string"||typeof e.value=="number"||typeof e.value=="boolean"||typeof e.value=="bigint")?String(e.value):null}function en(e){
return!e||typeof e!="object"?null:e.type===le&&typeof e.value=="string"?e.value:e.type===Rt&&e.expressions.length===0&&e.quasis.length===1&&typeof e.quasis[0].value?.cooked=="string"?e.quasis[0].value.cooked:null}function Ee(e){
return typeof e=="string"&&e.charCodeAt(0)===65279?e.slice(1):e}function vt(e){let o=null,r=!1;for(const p of e??[]){const c=ae(p?.key),d=en(p?.value);c==="type"&&d==="json"?o="json":r=!0}return{
importType:o,badAttr:r}}function Se(e){const o=new Map;let r=!1;for(const p of e?.props??[])p.dyn?(r=!0,o.clear()):p.val?.k==="del"?o.delete(p.key):o.set(p.key,p.val);
return{m:o,dyn:r}}function kt(e,o,r=new Set){if(e===o)return!0;if(!e||!o||e.k!==o.k)return!1;if(e.k==="str")return e.v===o.v;if(e.k==="fn")return e.node===o.node;
if(e.k==="obj"){const p=e.id+":"+o.id;if(r.has(p))return!0;r.add(p);const c=Se(e),d=Se(o);if(c.dyn!==d.dyn||c.m.size!==d.m.size)return!1;for(const[g,$]of c.m)if(!d.m.has(g)||!kt($,d.m.get(g),r))return!1;
return!0}return e.k!=="dyn"}let rr=0;function tn(e,o){for(let r=e;r;r=r.p)if(r.m.has(o))return r.m.get(o)}function Je(e,o,r,p,c,d){if(!d){for(let g=e;g;g=g.p)if(g.m.has(o)){
if(g.f!==p)return;const $=g.m.get(o);c<=(g.d??0)||r?.k==="req"||r?.k==="reqres"||r?.k==="creq"?g.m.set(o,r):$?.k!=="req"&&$?.k!=="reqres"&&$?.k!=="creq"&&g.m.set(o,{
k:"dyn"});return}e&&c<=(e.d??0)&&e.m.set(o,r)}}function nt(e,o,r,p,c,d){if(d)return;const g=[];let $=e;for(;$?.type===Be;){const q=$.computed?Me($.property,r)??ae($.property):ae($.property);
g.unshift(q),$=$.object}if(!($?.type!==P||!g.length)){for(let q=r;q;q=q.p)if(q.m.has($.name)){const R=q.m.get($.name);if(R?.k!=="obj")return;let E=R;for(let N=0;
N<g.length-1;N+=1){if(g[N]===null){E.fn===p&&E.props.push({dyn:!0});return}const se=Se(E).m.get(g[N]);if(se?.k!=="obj")return;E=se}if(E.fn!==p)return;if(c>(q.d??0)||g[g.length-1]===null){
E.props.push({dyn:!0});return}E.props.push({key:g[g.length-1],val:o});return}}}function sr(e){return e?.type===P&&e.name==="undefined"||e?.type===dt&&e.operator==="void"}function or(e){
return e?.type===le||e?.type===Rt||e?.type===dt&&e.operator!=="void"||e?.type===Hn||e?.type===zt}function ue(e,o,r=0){if(!e||typeof e!="object"||r>8)return{k:"dyn"};
if(e.type===P){const c=tn(o,e.name);return c!==void 0?c:e.name==="undefined"?{k:"undef"}:{k:"dyn"}}if(e.type===Nt&&e.operator==="=")return ue(e.right,o,r+1);if(e.type===Jn&&Array.isArray(e.expressions)&&e.expressions.length>0)return ue(e.expressions[e.expressions.length-1],o,r+1);
if(e.type===Be){const c=ue(e.object,o,r+1),d=e.computed?Me(e.property,o)??ae(e.property):ae(e.property);if(c?.k==="req"&&d==="resolve")return{k:"reqres"};if(c?.k==="cjsmod"&&d==="require")return{
k:"req"};if(c?.k==="nmod"&&d==="createRequire")return{k:"creq"};if(c?.k==="obj"&&d!==null){const g=Se(c);return g.m.get(d)??(g.dyn?{k:"dyn"}:{k:"undef"})}}if(e.type===Qt){
const c=ue(e.callee,o,r+1);if(c?.k==="creq")return{k:"req"};if(c?.k==="req"&&Array.isArray(e.arguments)&&e.arguments.length>=1){const d=Me(e.arguments[0],o);if(d==="module"||d==="node:module")return{
k:"nmod"}}}if(e.type===je||e.type===Oe)return{k:"fn",node:e,env:o};if(sr(e))return{k:"undef"};const p=en(e);if(p!==null)return{k:"str",v:p};if(or(e))return{k:"prim"};
if(e.type===mt)return{k:"nonwith"};if(e.type===Ft){const c=[];for(const d of e.properties??[])if(d?.type===Xt){const g=ue(d.argument,o,r+1);if(g.k==="obj"){const $=Se(g);
$.dyn&&c.push({dyn:!0});for(const[q,R]of $.m)c.push({key:q,val:R})}else{if(g.k==="undef"||g.k==="prim")continue;c.push({dyn:!0})}}else if(d?.type===Gn){let g=null;
if(d.computed){const $=ue(d.key,o,r+1);g=$.k==="str"?$.v:ae(d.key)}else g=ae(d.key);g===null?c.push({dyn:!0}):c.push({key:g,val:ue(d.value,o,r+1)})}return{k:"obj",id:++rr,fn:o?.f??0,props:c}}return{
k:"dyn"}}function Me(e,o){const r=ue(e,o);return r.k==="str"?r.v:null}function ir(e,o){if(!e)return{importType:null,badAttr:!1};const r=ue(e,o);if(r.k==="undef"||r.k==="nonwith"||r.k==="fn")return{
importType:null,badAttr:!1};if(r.k==="prim"||r.k==="str")return{importType:null,badAttr:!0};if(r.k!=="obj")return{importType:"dynamic",badAttr:!1};const p=Se(r),c=p.m.get("with");
if(c===void 0)return{importType:p.dyn?"dynamic":null,badAttr:!1};if(c.k==="undef"||c.k==="nonwith"||c.k==="fn")return{importType:null,badAttr:!1};if(c.k==="prim"||c.k==="str")return{
importType:null,badAttr:!0};if(c.k!=="obj")return{importType:"dynamic",badAttr:!1};const d=Se(c);let g=null,$=!1,q=!1;for(const[R,E]of d.m)R==="type"?E.k==="str"?(g=E.v,$=E.v!=="json"):E.k==="undef"||E.k==="prim"||E.k==="obj"||E.k==="nonwith"||E.k==="fn"?(g=null,$=!0):(g="dynamic",$=!1):q=!0;
return{importType:g??(d.dyn?"dynamic":null),badAttr:q||$}}function me(e,o=0,r=0,p=0,c=new Set){if(!e||typeof e!="object")return!1;if(e.type===Jt)return!0;if(e.type===Ut)return p===0;
if(e.type===It)return e.label?.name?!c.has(e.label.name):o===0&&r===0;if(e.type===Wt)return e.label?.name?!c.has(e.label.name):o===0;if(e.type===Ce)return(e.body??[]).some(d=>me(d,o,r,p,c));
if(e.type===at){const d=new Set(c);return e.label?.name&&d.add(e.label.name),me(e.body,o,r,p,d)}return e.type===ht?e.test?.type===le?me(e.test.value?e.consequent:e.alternate,o,r,p,c):!!e.alternate&&me(e.consequent,o,r,p,c)&&me(e.alternate,o,r,p,c):e.type===yt?me(e.block,o,r,e.handler?p+1:p,c)&&(!e.handler||me(e.handler.body,o,r,p,c))||!!(e.finalizer&&me(e.finalizer,o,r,p,c)):!1}function fe(e,o=0,r=null,p=0,c=0,d=0,g=new Set){
if(!e||typeof e!="object"||e.type===be||e.type===je||e.type===Oe)return!1;if(e.type===Jt)return!0;if(e.type===Ut)return d===0;if(e.type===It)return e.label?.name?!g.has(e.label.name):p===0&&c===0;
if(e.type===Wt)return o?!!e.label?.name&&e.label.name!==r&&!g.has(e.label.name):e.label?.name?!g.has(e.label.name):p===0;if(e.type===at){const $=new Set(g);return e.label?.name&&$.add(e.label.name),fe(e.body,o,r,p,c,d,$)}if(e.type===ht&&e.test?.type===le)return fe(e.test.value?e.consequent:e.alternate,o,r,p,c,d,g);
if(e.type===yt)return fe(e.block,o,r,p,c,e.handler?d+1:d,g)||fe(e.handler,o,r,p,c,d,g)||fe(e.finalizer,o,r,p,c,d,g);if(e.type===Ve||e.type===Zt)return e.test?.type===le&&!e.test.value?fe(e.init,o,r,p,c,d,g):fe(e.init,o,r,p,c,d,g)||fe(e.body,o,r,p+1,c,d,g);
if(e.type===Ht||e.type===Ge||e.type===Ke)return fe(e.body,o,r,p+1,c,d,g);if(e.type===Bt){for(const $ of e.cases??[])for(const q of $.consequent??[])if(fe(q,o,r,p,c+1,d,g))return!0;
return!1}for(const $ of Object.keys(e)){if($==="loc"||$==="range"||$==="start"||$==="end")continue;const q=e[$];if(Array.isArray(q)){for(const R of q)if(fe(R,o,r,p,c,d,g))return!0}else if(q&&typeof q.type=="string"&&fe(q,o,r,p,c,d,g))return!0}return!1}const lr=e=>fe(e,0);
function rt(e,o){if(!e||typeof e!="object")return;for(const p of Array.isArray(e.body)?e.body:[])p?.type===be&&p.id?.name&&o.add(p.id.name);const r=p=>{if(!(!p||typeof p!="object")&&!(p.type===be||p.type===je||p.type===Oe)){
if(p.type===Ae&&p.kind==="var")for(const c of p.declarations??[])oe(c.id,o);for(const c of Object.keys(p)){if(c==="loc"||c==="range"||c==="start"||c==="end")continue;
const d=p[c];if(Array.isArray(d))for(const g of d)g&&typeof g.type=="string"&&r(g);else d&&typeof d.type=="string"&&r(d)}}};r(e)}function Le(e,o){for(const r of e??[])if(!(!r||typeof r!="object"))if(r.type===Ae&&r.kind!=="var")for(const p of r.declarations??[])oe(p.id,o);
else(r.type==="ClassDeclaration"||r.type===be)&&r.id?.name&&o.add(r.id.name)}function Ne(e,o){for(const r of e??[])r?.type===be&&r.id?.name&&o.m.set(r.id.name,{k:"fn",node:r,env:o})}function nn(e,o){
const r=o==="module",p=o==="cjs",c=[],d=[],g=[],$=new Map,q=new Map,R=new Map,E=[],N=[],se=new Map;let ke=!1;if(r){const i=L=>{if(!(!L||typeof L!="object"||ke)&&!(L.type===be||L.type===je||L.type===Oe)){
if(L.type===In||L.type===Ke&&L.await===!0){ke=!0;return}for(const m of Object.keys(L)){if(m==="loc"||m==="range"||m==="start"||m==="end")continue;const B=L[m];if(Array.isArray(B))for(const J of B)J&&typeof J.type=="string"&&i(J);
else B&&typeof B.type=="string"&&i(B)}}};i(e);for(const L of e.body??[])if(!(!L||typeof L!="object")){if(L.type===Rn&&typeof L.source?.value=="string"){const m=L.source.value,{
importType:B,badAttr:J}=vt(L.attributes),_=m==="module"||m==="node:module";c.push({spec:m,importType:B,badAttr:J,isStatic:!0});for(const w of L.specifiers??[])if(w.type===qn)w.local?.name&&($.set(w.local.name,{
spec:m,importedName:"default"}),_&&se.set(w.local.name,{k:"nmod"})),N.push({spec:m,importedName:"default"});else if(w.type===An)w.local?.name&&_&&se.set(w.local.name,{
k:"nmod"});else if(w.type===On){const v=ae(w.imported);v!==null&&(w.local?.name&&($.set(w.local.name,{spec:m,importedName:v}),_&&v==="createRequire"&&se.set(w.local.name,{
k:"creq"})),N.push({spec:m,importedName:v}))}}else if(L.type===Cn){const m=L.declaration;(m?.type===be||m?.type==="ClassDeclaration")&&m.id?.name?q.set("default",m.id.name):q.set("default","*default*")}else if(L.type===Tn)if(typeof L.source?.value=="string"){
const m=L.source.value,{importType:B,badAttr:J}=vt(L.attributes);c.push({spec:m,importType:B,badAttr:J,isStatic:!0});for(const _ of L.specifiers??[])if(_.type===Ot){
const w=ae(_.local),v=ae(_.exported);w!==null&&v!==null&&(R.set(v,{spec:m,importedName:w}),N.push({spec:m,importedName:w}))}}else{for(const B of L.specifiers??[])if(B.type===Ot){
const J=ae(B.local),_=ae(B.exported);J!==null&&_!==null&&q.set(_,J)}const m=L.declaration;if(m){if((m.type===be||m.type==="ClassDeclaration")&&m.id?.name)q.set(m.id.name,m.id.name);
else if(m.type===Ae){const B=new Set;for(const J of m.declarations??[])oe(J.id,B);for(const J of B)q.set(J,J)}}}else if(L.type===En&&typeof L.source?.value=="string"){
const m=L.source.value,{importType:B,badAttr:J}=vt(L.attributes);if(c.push({spec:m,importType:B,badAttr:J,isStatic:!0}),L.exported){const _=ae(L.exported);_!==null&&q.set(_,`*ns*:${_}`)}else E.push(m)}}}const ye=p?e.body?.[0]?.expression?.body:null;
let Fe=0;const W=(i,L,m,B,J,_,w)=>{let v=m,y=_;for(const T of i??[])x(T,L,v,B,J,T?.type===be?!1:y,w),y||(me(T)?y=!0:lr(T)&&(v+=1))},z=(i,L,m,B,J,_)=>{const w=i.node,v={
m:new Map,p:i.env,f:B,d:J};w.type===je&&w.id?.name&&v.m.set(w.id.name,i);const y=w.params??[];for(let b=0;b<y.length;b+=1){const j=y[b],S=b<L.length?L[b]?.type===Xt?{
k:"dyn"}:ue(L[b],m):{k:"undef"};if(j?.type===P)v.m.set(j.name,S);else if(j?.type===pt){j.right&&S.k==="undef"&&x(j.right,B,J,v,v,!1,_);const U=S.k==="undef"?ue(j.right,v):S;
if(j.left?.type===P)v.m.set(j.left.name,U);else{const te=new Set;oe(j.left,te);for(const Q of te)v.m.set(Q,{k:"dyn"})}}else{const U=new Set;oe(j,U);for(const te of U)v.m.set(te,{
k:"dyn"})}}if(!w.body)return;const T={m:new Map,p:v,f:B,d:J},Te=new Set;rt(w.body,Te),w.body.type===Ce&&Le(w.body.body,Te);for(const b of Te)T.m.set(b,{k:"dyn"});
w.body.type===Ce?(Ne(w.body.body,T),W(w.body.body,B,J,T,T,!1,_)):x(w.body,B,J,T,T,!1,_)},x=(i,L,m,B,J,_=!1,w=0)=>{if(!i||typeof i!="object")return;let v=L,y=B,T=J;
const Te=b=>{const j=new Set;if(Le(b,j),j.size){y={m:new Map,p:y,f:v,d:m};for(const S of j)y.m.set(S,{k:"dyn"});Ne(b,y)}return j};if(i.type===Bt){i.discriminant&&x(i.discriminant,v,m,y,T,_,w);
const b=new Set;for(const j of i.cases??[])Le(j.consequent,b);if(b.size){y={m:new Map,p:y,f:v,d:m+1};for(const j of b)y.m.set(j,{k:"dyn"});for(const j of i.cases??[])Ne(j.consequent,y)}for(const j of i.cases??[])j.test&&x(j.test,v,m+1,y,T,_,w),W(j.consequent,v,m+1,y,T,_,w);
return}if(i===e){y={m:new Map,p:null,f:0,d:0},T=y;const b=new Set;rt(e,b),Le(e.body,b);for(const j of b)y.m.set(j,{k:"dyn"});for(const[j,S]of se)y.m.set(j,S);Ne(e.body,y),W(e.body,0,0,y,T,_,w);
return}else if(i===ye){y={m:new Map,p:null,f:0,d:0},T=y,p&&(y.m.set("require",{k:"req"}),y.m.set("module",{k:"cjsmod"}));const b=new Set;rt(ye,b);for(const S of b)S!=="require"&&S!=="module"&&y.m.set(S,{
k:"dyn"});const j=new Set;Le(ye.body,j);for(const S of j)y.m.set(S,{k:"dyn"});Ne(ye.body,y),W(ye.body,0,0,y,T,_,w);return}else if(i.type===be||i.type===je||i.type===Oe){
v=++Fe;const b={m:new Map,p:y,f:v,d:0};i.type===je&&i.id?.name&&b.m.set(i.id.name,{k:"fn",node:i,env:y});const j=new Set;for(const S of i.params??[])oe(S,j);for(const S of j)b.m.set(S,{
k:"dyn"});for(const S of i.params??[])x(S,v,0,b,b,_,w);if(i.body){const S={m:new Map,p:b,f:v,d:0},U=new Set;rt(i.body,U),i.body.type===Ce&&Le(i.body.body,U);for(const te of U)S.m.set(te,{
k:"dyn"});i.body.type===Ce?(Ne(i.body.body,S),W(i.body.body,v,0,S,S,_,w)):x(i.body,v,0,S,S,_,w)}return}else if(i.type===Ce){Te(i.body),W(i.body,v,m,y,T,_,w);return}else if(i.type===Ve||i.type===Ge||i.type===Ke){
const b=i.init??i.left;if(b?.type===Ae&&b.kind!=="var"){const j=new Set;for(const S of b.declarations??[])oe(S.id,j);if(j.size){y={m:new Map,p:y,f:v,d:m};for(const S of j)y.m.set(S,{
k:"dyn"})}}}else if(i.type===Zn&&i.param){const b=new Set;if(oe(i.param,b),b.size){y={m:new Map,p:y,f:v,d:m};for(const j of b)y.m.set(j,{k:"dyn"})}}if(i.type===pt){
i.left&&x(i.left,v,m,y,T,_,w),i.right&&x(i.right,v,m+1,y,T,_,w);return}if(i.type===yt){i.block&&x(i.block,v,m,y,T,_,w),i.handler&&x(i.handler,v,m+1,y,T,_,w),i.finalizer&&x(i.finalizer,v,m,y,T,_,w);
return}if(i.type===Ae){const b=i.kind==="var"?T:y;for(const j of i.declarations??[]){j.init&&x(j.init,v,m,y,T,_,w);const S=j.init?ue(j.init,y):null;if(j.id&&x(j.id,v,m,y,T,_,w),!_&&b){
if(j.id?.type===P)j.init?i.kind!=="var"||m<=(b.d??0)||S?.k==="req"||S?.k==="reqres"||S?.k==="creq"?b.m.set(j.id.name,S):b.m.get(j.id.name)?.k!=="req"&&b.m.get(j.id.name)?.k!=="reqres"&&b.m.set(j.id.name,{
k:"dyn"}):i.kind!=="var"&&b.m.set(j.id.name,{k:"undef"});else if(j.init!==null){const U=new Set;oe(j.id,U);for(const te of U)(i.kind!=="var"||m<=(b.d??0)||b.m.get(te)?.k!=="req")&&b.m.set(te,{
k:"dyn"})}}}return}if(i.type===ht){if(x(i.test,v,m,y,T,_,w),i.test?.type===le)i.test.value?(x(i.consequent,v,m,y,T,_,w),i.alternate&&x(i.alternate,v,m,y,T,!0,w)):(x(i.consequent,v,m,y,T,!0,w),i.alternate&&x(i.alternate,v,m,y,T,_,w));
else if(_)x(i.consequent,v,m,y,T,!0,w),i.alternate&&x(i.alternate,v,m,y,T,!0,w);else{const b=()=>{const X=[],Y=new Map,pe=V=>{if(!(!V||V.k!=="obj"||V.fn!==v||Y.has(V))){
Y.set(V,V.props.slice());for(const ie of V.props)ie.val?.k==="obj"&&pe(ie.val)}};for(let V=y;V&&V.f===v;V=V.p){const ie=new Map(V.m);X.push([V,ie]);for(const we of ie.values())pe(we)}return{
vars:X,objs:Y}},j=X=>{for(const[Y,pe]of X.vars){Y.m.clear();for(const[V,ie]of pe)Y.m.set(V,ie)}for(const[Y,pe]of X.objs)Y.props.length=0,Y.props.push(...pe)},S=b();
x(i.consequent,v,m,y,T,!1,w);const U=b(),te=me(i.consequent);j(S),i.alternate&&x(i.alternate,v,m,y,T,!1,w);const Q=b(),Ze=i.alternate?me(i.alternate):!1;if(Ze&&!te)j(U);
else if(!te&&!Ze){for(let X=0;X<S.vars.length;X+=1){const[Y]=S.vars[X],pe=U.vars[X][1],V=Q.vars[X][1];Y.m.clear();for(const ie of new Set([...pe.keys(),...V.keys()])){
const we=pe.get(ie),qe=V.get(ie);we&&qe&&kt(we,qe)?Y.m.set(ie,we):we?.k==="req"||qe?.k==="req"?Y.m.set(ie,{k:"req"}):we?.k==="reqres"||qe?.k==="reqres"?Y.m.set(ie,{
k:"reqres"}):Y.m.set(ie,{k:"dyn"})}}for(const X of new Set([...U.objs.keys(),...Q.objs.keys()])){const Y=U.objs.get(X),pe=Q.objs.get(X);X.props.length=0,Y&&pe&&kt({
k:"obj",id:X.id,props:Y},{k:"obj",id:X.id,props:pe})?X.props.push(...Y):X.props.push({dyn:!0})}}}return}if(i.type===Mn){x(i.test,v,m,y,T,_,w),i.test?.type===le?(x(i.consequent,v,m,y,T,_||!i.test.value,w),x(i.alternate,v,m,y,T,_||!!i.test.value,w)):(x(i.consequent,v,m+1,y,T,_,w),x(i.alternate,v,m+1,y,T,_,w));
return}if(i.type===Fn){x(i.left,v,m,y,T,_,w);const b=i.left?.type===le,j=_||b&&(i.operator==="&&"&&!i.left.value||i.operator==="||"&&!!i.left.value||i.operator==="??"&&i.left.value!==null&&i.left.value!==void 0);
x(i.right,v,b?m:m+1,y,T,j,w);return}if(i.type===at){i.body&&(i.body.type===Ve&&(i.body.__lbl=i.label?.name??null),x(i.body,v,m,y,T,_,w));return}if(i.type===Ve){i.init&&x(i.init,v,m,y,T,_,w),i.test&&x(i.test,v,m,y,T,_,w);
const b=i.test?.type===le&&!i.test.value,S=i.test===null||i.test?.type===le&&!!i.test.value?m:m+1;x(i.body,v,S,y,T,_||b,w);const U=S>(y.d??0)||fe(i.body,1,i.__lbl??null)?m+1:m;
i.update&&x(i.update,v,U,y,T,_||b,w);return}if(i.type===Zt){x(i.test,v,m,y,T,_,w);const b=i.test?.type===le&&!i.test.value,j=i.test?.type===le&&!!i.test.value;x(i.body,v,j?m:m+1,y,T,_||b,w);
return}if(i.type===Ht){x(i.body,v,m,y,T,_,w),i.test&&x(i.test,v,fe(i.body)?m+1:m,y,T,_||me(i.body,1),w);return}if(i.type===Ge||i.type===Ke){x(i.right,v,m,y,T,_,w);
const b=i.right,j=b?.type===mt&&b.elements.length===0||i.type===Ge&&b?.type===Ft&&b.properties.length===0||b?.type===le&&(b.value===""||b.value===null),S=b?.type===mt&&b.elements.length>0||b?.type===le&&typeof b.value=="string"&&b.value.length>0;
x(i.left,v,j?m+1:m,y,T,_||j,w);const U=new Set;if(i.left?.type===Ae)for(const te of i.left.declarations??[])oe(te.id,U);else oe(i.left,U);if(!j)for(const te of U)Je(y,te,{
k:"dyn"},v,S?m:m+1,_);x(i.body,v,S?m:m+1,y,T,_||j,w);return}if(i.type===Nt){i.right&&x(i.right,v,m,y,T,_,w);const b=i.operator==="="?ue(i.right,y):null;if(i.left&&x(i.left,v,m,y,T,_,w),i.left?.type===Be){
i.operator==="="?nt(i.left,b,y,v,m,_):nt(i.left,{k:"dyn"},y,v,m+1,_);return}const j=new Set;if(oe(i.left,j),i.operator==="="&&i.left?.type===P)Je(y,i.left.name,b,v,m,_);
else if(i.operator==="||="||i.operator==="??=")for(const S of j)tn(y,S)?.k!=="req"&&Je(y,S,{k:"dyn"},v,m+1,_);else for(const S of j)Je(y,S,{k:"dyn"},v,m,_);return}if(i.type===zt){
i.argument?.type===P?Je(y,i.argument.name,{k:"dyn"},v,m,_):i.argument?.type===Be&&nt(i.argument,{k:"dyn"},y,v,m+1,_);return}if(i.type===dt&&i.operator==="delete"&&i.argument?.type===Be){
nt(i.argument,{k:"del"},y,v,m,_);return}if(i.type===zn){if(i.source&&x(i.source,v,m,y,T,_,w),i.options&&x(i.options,v,m,y,T,_,w),!_&&i.source){const b=Me(i.source,y);
if(b!==null){const{importType:j,badAttr:S}=ir(i.options,y);c.push({spec:b,importType:j,badAttr:S,isStatic:!1})}}return}if(i.type===Qt){i.callee&&x(i.callee,v,m,y,T,_,w);
for(const b of i.arguments??[])b&&x(b,v,m,y,T,_,w);if(!_){const b=ue(i.callee,y);if(b?.k==="req"&&Array.isArray(i.arguments)&&i.arguments.length>=1){const j=Me(i.arguments[0],y);
j!==null&&d.push(j)}else if(b?.k==="reqres"&&Array.isArray(i.arguments)&&i.arguments.length>=1){const j=Me(i.arguments[0],y);j!==null&&g.push(j)}else if(b?.k==="fn"&&w<2&&(b.node.end-b.node.start)<=2048&&(b.c=(b.c??0)+1)<=2)z(b,i.arguments??[],y,v,m,w+1)}return}for(const b of Object.keys(i)){
if(b==="loc"||b==="range"||b==="start"||b==="end")continue;const j=i[b];if(Array.isArray(j))for(const S of j)S&&typeof S.type=="string"&&x(S,v,m,y,T,_,w);else j&&typeof j.type=="string"&&x(j,v,m,y,T,_,w)}},he={
m:new Map,p:null,f:0,d:0};return x(ye??e,0,0,he,he,!1,0),{esmSpecs:c,cjsRequireSpecs:d,cjsResolveSpecs:g,importBindings:$,localExportMap:q,reExportMap:R,starExports:E,requiredImports:N,hasTopLevelAwait:ke}}function xe(e,o){
const r=`${o}:${e}`,p=tt.get(r);if(p!==void 0)return p;let c=!1,d={esmSpecs:[],cjsRequireSpecs:[],cjsResolveSpecs:[],importBindings:new Map,localExportMap:new Map,reExportMap:new Map,starExports:[],requiredImports:[],hasTopLevelAwait:!1};
try{if(o==="cjs"){const $=e.startsWith("#!")?e.replace(/^#![^\r\n]*/,""):e,q=Vt.parse(`(function (exports, require, module, __filename, __dirname) {${$}
})`,{ecmaVersion:"latest",sourceType:"script"});
et.compileFunction($,["exports","require","module","__filename","__dirname"]),d=nn(q,"cjs")}else{const $=Vt.parse(e,{ecmaVersion:"latest",sourceType:o==="module"?"module":"script",allowHashBang:!0});
o==="classic"?new et.Script(e):typeof et.SourceTextModule=="function"&&new et.SourceTextModule(e),d=nn($,o)}c=!0}catch{c=!1;const $=/(?:^|[^.\w$])(import|from|require(?:\s*\.\s*resolve)?)\s*\(?\s*(['"])([^'"]+)\2/g;
let q;for(;(q=$.exec(e))!==null;)o==="cjs"&&q[1].startsWith("require")?q[1].includes("resolve")?d.cjsResolveSpecs.push(q[3]):d.cjsRequireSpecs.push(q[3]):d.esmSpecs.push({
spec:q[3],importType:null,badAttr:!1})}const g={valid:c,...d};return tt.size>512&&tt.clear(),tt.set(r,g),g}function Pe(e,o,r,p,c=new Set){const d=`${e}::${o}`;if(c.has(d))return{
status:"circular"};c.add(d);const g=r.get(e);if(!g||!g.valid)return{status:"opaque"};if(g.localExportMap.has(o)){const R=g.localExportMap.get(o);if(g.importBindings.has(R)){
const E=g.importBindings.get(R),N=p(e,E.spec);return N.kind==="opaque"?{status:"opaque"}:N.kind==="json"?E.importedName==="default"?{status:"found",binding:`${N.moduleId}::json::default`}:{
status:"not_found"}:Pe(N.moduleId,E.importedName,r,p,c)}return{status:"found",binding:`${e}::local::${R}`}}if(g.reExportMap.has(o)){const{spec:R,importedName:E}=g.reExportMap.get(o),N=p(e,R);
return N.kind==="opaque"?{status:"opaque"}:N.kind==="json"?E==="default"?{status:"found",binding:`${N.moduleId}::json::default`}:{status:"not_found"}:Pe(N.moduleId,E,r,p,c)}if(o==="default")return{
status:"not_found"};let $=null,q=!1;for(const R of g.starExports){const E=p(e,R);if(E.kind==="json")continue;if(E.kind==="opaque"){q=!0;continue}const N=Pe(E.moduleId,o,r,p,new Set(c));
if(N.status==="ambiguous")return N;if(N.status==="opaque"){q=!0;continue}if(N.status==="found"){if($!==null&&$!==N.binding)return{status:"ambiguous"};$=N.binding}}return $!==null?{
status:"found",binding:$}:q?{status:"opaque"}:{status:"not_found"}}function ve(e){try{return G.statSync(e).isFile()}catch{return!1}}function wt(e){try{const o=G.statSync(e);
return o.isFile()&&o.size>0}catch{return!1}}function ce(e){try{return G.realpathSync(e)}catch{return e}}const K=ce(A.resolve(Mt));function We(e){const o=A.resolve(K,e);
return wt(o)?!0:(C.push(e),!1)}function jt(e){if(!We(e))return!1;const o=A.resolve(K,e);try{return JSON.parse(Ee(G.readFileSync(o,"utf8"))),!0}catch{return C.push(`${e} (JSON syntax error)`),!1}}function $e(e){
let o=A.dirname(ce(e)),r=null;for(;o===K||o.startsWith(K+A.sep);){const p=A.join(o,"package.json");if(ve(p)){const d=A.relative(K,p).split(A.sep).join("/");try{const g=JSON.parse(Ee(G.readFileSync(p,"utf8")));
r===null&&(g?.type==="module"?r="module":g?.type==="commonjs"?r="cjs":r="auto")}catch{return C.push(`${d} (invalid package.json)`),"invalid"}}const c=A.dirname(o);
if(c===o)break;o=c}return r??"auto"}const rn=A.resolve(K,"dist-electron"),sn=A.resolve(K,"dist"),fr=A.resolve(K,"src/dsh-plugin/zero-tool-guard.mjs"),on=A.resolve(K,"package.json"),de=e=>e===rn||e.startsWith(rn+A.sep)||e===sn||e.startsWith(sn+A.sep)||e===fr||e===on,Ie=new Map,ln=new Set,fn=new Set,st=[];
let Re=null;const cr=(()=>{const e=new Set;try{Re=JSON.parse(Ee(G.readFileSync(on,"utf8")));const o=Object.keys(Re?.dependencies??{});for(;o.length;){const r=o.pop();
if(!r||e.has(r))continue;e.add(r);const p=A.join(K,"node_modules",r,"package.json");if(ve(p))try{const c=JSON.parse(Ee(G.readFileSync(p,"utf8")));for(const d of Object.keys(c?.dependencies??{
}))e.has(d)||o.push(d);for(const d of Object.keys(c?.optionalDependencies??{}))e.has(d)||o.push(d)}catch{}}}catch{C.push("package.json (invalid or missing)")}return e})(),_t=(e,o,r,p,c=null,d=[])=>{
if(!r)return;if(nr(r)){p&&c==="json"&&C.push(`${e} (invalid type: "json" import attribute for builtin '${r}')`);return}if(/^[a-z][a-z0-9+.-]*:/i.test(r)){C.push(`${e} (unsupported Electron 40 ${p?"ESM":"CJS"} specifier: '${r}')`);
return}const g=r.startsWith("@")?r.split("/").slice(0,2).join("/"):r.split("/")[0];if(!cr.has(g)){C.push(`${e} (unshipped or non-production dependency: '${r}')`);
return}if(p){ln.add(r);const $=d.filter(q=>q.spec===r).map(q=>q.importedName);st.push({callerRel:e,callerFile:o,spec:r,importType:c,importedNames:$})}else{fn.add(r);
try{const $=ce(A.join(K,"node_modules"))+A.sep,q=ce(Dn.createRequire(o).resolve(r));(!q.startsWith($)||!ve(q))&&C.push(`${e} (escaped CJS dependency: '${r}')`)}catch{
C.push(`${e} (unresolved CJS dependency: '${r}')`)}}},ot=new Map,cn=[],St=[];function xt(e,o){if(!o||!/^(?:\.\.?\/|file:)/i.test(o))return null;try{const r=new URL(o,e);
if(r.protocol!=="file:")return null;if(r.pathname.endsWith("/"))return{absTarget:null,urlHref:r.href,dirImport:!0};const p=A.resolve(ut(r));if(!de(p))return{absTarget:null,urlHref:r.href,outOfApp:!0};
const c=G.existsSync(p)?ce(p):p;return de(c)?{absTarget:c,urlHref:ge(c).href}:{absTarget:null,urlHref:r.href,outOfApp:!0}}catch{return null}}function un(e,o,r="dist-electron"){
if(!o||!/^\.\.?(?:\/|$)/.test(o))return null;const p=ce(e),c=A.resolve(A.dirname(p),o);if(!de(c))return C.push(`${r} (require outside packaged app payload: '${o}')`),null;
$e(c);const d=R=>{if(ve(R))return R;for(const E of[".js",".json",".node"])if(ve(R+E))return R+E;return null},g=R=>{for(const E of["index.js","index.json","index.node"]){
const N=A.join(R,E);if(ve(N))return N}return null},$=R=>{const E=A.join(R,"package.json");if(ve(E))try{const N=JSON.parse(Ee(G.readFileSync(E,"utf8")));if(typeof N?.main=="string"&&N.main.trim()){
const se=A.resolve(R,N.main);if(de(se)){const ke=d(se)??g(se);if(ke)return ke}}}catch{return C.push(`${A.relative(K,E).split(A.sep).join("/")} (invalid package.json)`),null}return g(R)};
let q;if(o.endsWith("/")){if(q=$(c),!q)return C.push(`${A.relative(K,c).split(A.sep).join("/")}/`),null}else q=d(c)??$(c)??c;if(G.existsSync(q)){const R=ce(q);return de(R)?R:(C.push(`${r} (require symlink escaped packaged app payload: '${o}')`),null)}return q}function pn(e,o){
const r=xt(e,o);if(!r||!r.absTarget)return{kind:"opaque"};if(/\.json$/i.test(r.absTarget))return wt(r.absTarget)?{kind:"json",moduleId:r.urlHref}:{kind:"opaque"};
if(!/\.(?:m?js)$/i.test(r.absTarget))return{kind:"opaque"};const p=ot.get(r.urlHref);return!p||!p.valid?{kind:"opaque"}:{kind:"esm",moduleId:r.urlHref}}function an(e,o,r,p,c=!1){
if(c){C.push(`${e} (import outside packaged app payload: '${o.spec}')`);return}if(!r){C.push(`${e} (ERR_UNSUPPORTED_DIR_IMPORT: '${o.spec}')`);return}const d=A.relative(K,r).split(A.sep).join("/");
if(o.badAttr){C.push(`${e} (unsupported import attribute for '${o.spec}')`);return}if(/\.json$/i.test(r)){if(o.importType!=="json"&&o.importType!=="dynamic"){C.push(`${e} (missing type: "json" import attribute for '${o.spec}')`);
return}jt(d);return}if(o.importType==="json"){C.push(`${e} (invalid type: "json" import attribute for '${o.spec}')`);return}/\.cjs$/i.test(r)?ee(d,"cjs"):/\.mjs$/i.test(r)?ee(d,"module",p):/\.js$/i.test(r)?ee(d,$e(r),p):C.push(`${e} (unsupported ESM file extension: '${o.spec}')`)}function dn(e,o){
const r=A.relative(K,o).split(A.sep).join("/");if(/\.json$/i.test(o))jt(r);else if(/\.node$/i.test(o))We(r);else if(/\.mjs$/i.test(o))ee(r,"module"),St.push({callerRel:e,targetUrlHref:ge(ce(o)).href});
else if(/\.cjs$/i.test(o))ee(r,"cjs");else if(/\.js$/i.test(o)){const p=$e(o);ee(r,p),St.push({callerRel:e,targetUrlHref:ge(ce(o)).href})}else ee(r,"cjs")}function ee(e,o,r){
if(o==="invalid"||!We(e))return!1;const p=A.resolve(K,e),c=ce(p);if(!de(c))return C.push(`${e} (symlink target outside packaged app payload)`),!1;const d=A.relative(K,c).split(A.sep).join("/"),g=ge(c).href,$=o==="auto"?$e(c):o;
if($==="invalid")return!1;const q=`${$}:${g}`;if(Ie.has(q))return Ie.get(q);Ie.set(q,!0);let R;try{R=G.readFileSync(c,"utf8")}catch{return C.push(d),Ie.set(q,!1),!1}let E=$,N;
if($==="auto"){const z=xe(R,"cjs");if(z.valid)E="cjs",N=z;else{const x=xe(R,"module");x.valid?(E="module",N=x):(E="cjs",N=z)}}else N=xe(R,$);const{valid:se,esmSpecs:ke,cjsRequireSpecs:ye,cjsResolveSpecs:Fe,requiredImports:W}=N;
if(se||(C.push(`${d} (JavaScript syntax error)`),Ie.set(q,!1)),E==="module"&&de(c)&&ot.set(g,N),de(c)){for(const z of ke){const x=xt(g,z.spec);if(x)an(d,z,x.absTarget,x.urlHref,!!x.outOfApp);
else if(z.spec?.startsWith("/")){const he=A.resolve(z.spec),i=G.existsSync(he)?ce(he):he;an(d,z,de(i)?i:null,ge(i).href,!de(i))}else z.spec?.startsWith("data:")?z.badAttr&&C.push(`${d} (unsupported import attribute for '${z.spec}')`):z.spec&&(z.badAttr?C.push(`${d} (unsupported import attribute for '${z.spec}')`):_t(d,c,z.spec,!0,z.importType,W))}for(const z of ye)if(/^\.\.?(?:\/|$)/.test(z)){
const x=un(c,z,d);x&&dn(d,x)}else if(z?.startsWith("/")){const x=ce(A.resolve(z));de(x)?dn(d,x):C.push(`${d} (require outside packaged app payload: '${z}')`)}else _t(d,c,z,!1);
for(const z of Fe)if(/^\.\.?(?:\/|$)/.test(z)){const x=un(c,z,d);x&&!ve(x)&&C.push(A.relative(K,x).split(A.sep).join("/"))}else if(z?.startsWith("/")){const x=ce(A.resolve(z));
(!de(x)||!ve(x))&&C.push(`${d} (require.resolve outside packaged app payload: '${z}')`)}else _t(d,c,z,!1);E==="module"&&se&&cn.push({relPath:d,moduleUrlHref:g,requiredImports:W})}return se}if(We("dist/index.html"),typeof Re?.main=="string"&&Re.main.trim()){
const e=A.resolve(K,Re.main);if(!de(e))C.push(`package.json (main outside packaged app payload: '${Re.main}')`);else{const o=A.relative(K,e).split(A.sep).join("/"),r=o.endsWith(".cjs")?"cjs":o.endsWith(".mjs")?"module":$e(e);
ee(o,r)}}else C.push("package.json (missing main entry)");ee("dist-electron/electron/main.js","module"),ee("dist-electron/electron/preload.cjs","cjs"),ee("dist-electron/core/ledger-worker.js","module"),ee("dist-electron/core/dsh-runner.js","module"),ee("src/dsh-plugin/zero-tool-guard.mjs","module");
function mn(e){const o=A.resolve(K,e);if(G.existsSync(o))for(const r of G.readdirSync(o,{withFileTypes:!0})){const p=A.posix.join(e,r.name);r.isDirectory()?mn(p):r.isFile()&&!r.name.endsWith(".d.ts")&&!r.name.endsWith(".d.mts")&&!r.name.endsWith(".d.cts")&&(r.name.endsWith(".cts")?ee(p.replace(/^src\//,"dist-electron/").replace(/\.cts$/,".cjs"),"cjs"):r.name.endsWith(".mts")?ee(p.replace(/^src\//,"dist-electron/").replace(/\.mts$/,".mjs"),"module"):r.name.endsWith(".ts")&&ee(p.replace(/^src\//,"dist-electron/").replace(/\.ts$/,".js"),"module"))}}for(const e of["src/electron","src/core","src/bridges","src/shared"])mn(e);
function yn(e){const o=A.resolve(K,e);if(G.existsSync(o))for(const r of G.readdirSync(o,{withFileTypes:!0})){const p=A.posix.join(e,r.name),c=A.join(o,r.name),d=G.lstatSync(c);
if(d.isSymbolicLink()){if(/\.(?:[mc]?js)$/i.test(r.name)){const g=r.name.endsWith(".cjs")?"cjs":r.name.endsWith(".mjs")?"module":$e(c);ee(p,g)}}else if(d.isDirectory())yn(p);
else if(d.isFile()&&/\.(?:[mc]?js)$/i.test(r.name)){const g=r.name.endsWith(".cjs")?"cjs":r.name.endsWith(".mjs")?"module":$e(c);ee(p,g)}}}yn("dist-electron");const hn=typeof Lt=="function"?Lt:null;
if(hn&&st.length>0){const e=ce(A.join(K,"node_modules"))+A.sep,_lc=new Set;for(const o of st){let r;try{r=hn(o.spec)}catch(c){C.push(`${o.callerRel} (unresolved ESM dependency '${o.spec}': ${c.message})`);
continue}let p;try{p=ce(ut(r))}catch{C.push(`${o.callerRel} (invalid resolved ESM URL for '${o.spec}': ${r})`);continue}if(!p.startsWith(e)||!ve(p)){C.push(`${o.callerRel} (escaped ESM dependency '${o.spec}': ${p})`);
continue}if(/\.json$/i.test(p)){if(o.importType!=="json"&&o.importType!=="dynamic"){C.push(`${o.callerRel} (missing type: "json" import attribute for '${o.spec}')`);
continue}try{JSON.parse(Ee(G.readFileSync(p,"utf8")))}catch{C.push(`${o.callerRel} (invalid JSON in '${o.spec}')`);continue}for(const c of o.importedNames)c!=="default"&&C.push(`${o.callerRel} (ESM link error: JSON module '${o.spec}' has no named export '${c}')`)}else{
if(o.importType==="json"){C.push(`${o.callerRel} (invalid type: "json" import attribute for '${o.spec}')`);continue}const c=Array.from(new Set(o.importedNames)),_k=r+":"+c.join(",");
if(c.length>0&&!_lc.has(_k)){_lc.add(_k);try{const d=c.map((g,$)=>`${JSON.stringify(g)} as _i${$}`).join(",");await import(`data:text/javascript,${encodeURIComponent(`import{${d}}from${JSON.stringify(r)};`)}`)}catch(d){C.push(`${o.callerRel} (ESM link error for '${o.spec}': ${d.message.split("\n")[0]})`)}}}}}globalThis.__meridianBackendBareSpecs={esm:[...ln],cjs:[...fn],esmDetails:st.map(({
callerRel:e,spec:o,importType:r,importedNames:p})=>({callerRel:e,spec:o,importType:r,importedNames:p}))};for(const{relPath:e,moduleUrlHref:o,requiredImports:r}of cn)for(const p of r){
const c=pn(o,p.spec);if(c.kind==="json"&&p.importedName!=="default")C.push(`${e} (ESM link error: '${p.spec}' does not provide export '${p.importedName}')`);else if(c.kind==="esm"){
const d=Pe(c.moduleId,p.importedName,ot,pn);(d.status==="not_found"||d.status==="ambiguous"||d.status==="circular")&&C.push(`${e} (ESM link error: '${p.spec}' does not provide export '${p.importedName}')`)}}const gn=(e,o=new Set)=>{
if(o.has(e))return!1;o.add(e);const r=ot.get(e);if(!r||!r.valid)return!1;if(r.hasTopLevelAwait)return!0;for(const p of r.esmSpecs){if(!p.isStatic)continue;const c=xt(e,p.spec);
if(c&&gn(c.urlHref,o))return!0}return!1};for(const{callerRel:e,targetUrlHref:o}of St)gn(o)&&C.push(`${e} (ERR_REQUIRE_ASYNC_MODULE: cannot require() ES module with top-level await)`);
const bn=parseInt,ur="http://www.w3.org/1999/xhtml",Ue=A.resolve(Mt,"dist"),$t=A.join(Ue,"index.html");if(G.existsSync($t)){let Ze=function(t){if(!t||typeof t!="object")return null;
if(t.type==="Number")return{};if(t.type===Yn)return{P:1};if(t.type===P){const l=W(t.name).toLowerCase();return l==="pi"||l==="e"||l==="infinity"||l==="-infinity"||l==="nan"?{
}:null}if(t.type===bt){const l=W(t.unit).toLowerCase();return v.has(l)?{L:1}:y.has(l)?{R:1}:T.has(l)?{T:1}:Te.has(l)?{A:1}:b.has(l)?{F:1}:j.has(l)?{X:1}:null}if(t.type===Xn)return Q(t.children);
if(t.type===_e){const l=W(t.name).toLowerCase();if(l==="calc")return Q(t.children);const s=te(t.children??[]);if(s.some(n=>n.length===0))return null;if(l==="min"||l==="max"||l==="hypot"){
let n=null,f=null;for(const a of s){const u=Q(a);if(!u)return null;const h=S(u);if(f!==null&&f!==h)return null;n=u,f=h}return n}if(l==="clamp"){if(s.length!==3)return null;
let n=null,f=null;for(let a=0;a<3;a+=1){const u=s[a];if((a===0||a===2)&&u.length===1&&u[0].type===P&&W(u[0].name).toLowerCase()==="none")continue;const h=Q(u);if(!h)return null;
const k=S(h);if(f!==null&&f!==k)return null;n=h,f=k}return n}if(l==="abs"||l==="sign"){if(s.length!==1)return null;const n=Q(s[0]);return n?l==="sign"?{}:n:null}if(l==="sqrt"||l==="exp")return s.length!==1?null:S(Q(s[0]))===""?{
}:null;if(l==="pow")return s.length!==2?null:S(Q(s[0]))===""&&S(Q(s[1]))===""?{}:null;if(l==="log")return s.length!==1&&s.length!==2?null:s.every(n=>S(Q(n))==="")?{
}:null;if(l==="sin"||l==="cos"||l==="tan"){if(s.length!==1)return null;const n=S(Q(s[0]));return n===""||n==="A:1"?{}:null}if(l==="asin"||l==="acos"||l==="atan")return s.length!==1?null:S(Q(s[0]))===""?{
A:1}:null;if(l==="atan2"){if(s.length!==2)return null;const n=S(Q(s[0])),f=S(Q(s[1]));return n!==null&&n===f?{A:1}:null}if(l==="mod"||l==="rem"){if(s.length!==2)return null;
const n=Q(s[0]),f=Q(s[1]);return n&&f&&S(n)===S(f)?n:null}if(l==="round"){let n=0;s.length>=2&&s[0].length===1&&s[0][0].type===P&&/^(?:nearest|up|down|to-zero)$/i.test(W(s[0][0].name))&&(n=1);
const f=s.slice(n);if(f.length!==1&&f.length!==2)return null;const a=Q(f[0]);if(!a)return null;if(f.length===2){const u=Q(f[1]);if(!u||S(a)!==S(u))return null}else if(S(a)!=="")return null;
return a}}return null},ft=function(t,l=ge(t).href){if(Xe.has(l))return Xe.get(l);Xe.set(l,!0);const s=A.posix.join("dist",A.relative(Ue,t).split(A.sep).join("/"));
let n;try{n=G.readFileSync(t,"utf8")}catch{return C.push(s),Xe.set(l,!1),!1}const f=xe(n,"module"),{valid:a,esmSpecs:u,requiredImports:h}=f;return Ct.set(l,f),a||(C.push(`${s} (JavaScript syntax error)`),Xe.set(l,!1)),lt(u,new URL(l),s),a&&xn(s,l,h),a},$n=function(t){
if(Ye.has(t))return Ye.get(t);Ye.set(t,!0);const l=A.posix.join("dist",A.relative(Ue,t).split(A.sep).join("/"));let s;try{s=G.readFileSync(t,"utf8")}catch{return C.push(l),Ye.set(t,!1),!1}const{
valid:n,esmSpecs:f}=xe(s,"classic");return n||(C.push(`${l} (JavaScript syntax error)`),Ye.set(t,!1)),lt(f,ge(t),l),n};const e=G.readFileSync($t,"utf8"),o=er.parse(e,{
scriptingEnabled:!0}),r=t=>String(t??"").replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g,""),p=(t,l)=>{for(const s of t.attrs??[])if(!s.prefix&&s.name===l)return s.value;
return null},c=(t,l)=>p(t,l)!==null,d=[],g=(t,l,s,n)=>{const f=!!(t&&t.tagName),a=!!(f&&t.namespaceURI===ur);let u=l,h=s,k=n;a?(t.__parentHtmlEl=l,t.__inHead=s||t.tagName==="head",t.__inMediaFallback=n,d.push(t),u=t,t.tagName==="head"&&(h=!0),(t.tagName==="video"||t.tagName==="audio"||t.tagName==="canvas")&&(k=!0)):f&&(u=null,h=!1);
for(const M of t?.childNodes??[])g(M,u,h,k)};g(o,null,!1,!1);const $=ge($t),q=[],R=[];let E=!1,N=$;const se=t=>{for(const l of q){if(l.length===0||l.includes("'none'"))return!1;
let s=!1;for(const n of l){if(n==="*"){s=!0;break}if(n==="'self'"&&t.protocol==="file:"){s=!0;break}if(/^[a-z][a-z0-9+.-]*:$/.test(n)&&t.protocol.toLowerCase()===n){
s=!0;break}}if(!s)return!1}return!0},ke=(t,l)=>{const s=c(t,"nonce")?p(t,"nonce"):"";for(const n of R){const f=n.map(h=>h.toLowerCase());if(f.length===0||f.includes("'none'"))return!1;
let a=!1,u=!1;for(const h of n){if(h.toLowerCase()==="'strict-dynamic'"){u=!0;continue}const M=/^'nonce-([^']+)'$/i.exec(h);if(M){u=!0,s&&s===M[1]&&(a=!0);continue}const H=/^'(sha256|sha384|sha512)-([^']+)'$/i.exec(h);
if(H){u=!0;const F=H[1].toLowerCase();Vn.createHash(F).update(l,"utf8").digest("base64")===H[2]&&(a=!0)}}if(!a&&!(!u&&f.includes("'unsafe-inline'")))return!1}return!0},ye=()=>N,Fe=t=>t===0||t>1114111||t>=55296&&t<=57343?"\uFFFD":String.fromCodePoint(t),W=t=>{
const l=String(t??"");if(!l.includes("\\"))return l;let s="",n=0;const f=l.length;for(;n<f;){if(l[n]!=="\\"){s+=l[n],n+=1;continue}if(n+1>=f){s+="\uFFFD";break}const a=l[n+1];
if(a===`
`||a==="\r"||a==="\f"){s+=l[n],n+=1;continue}const u=/^[0-9a-fA-F]{1,6}/.exec(l.slice(n+1,n+7));if(u){const h=bn(u[0],16);s+=Fe(h),n+=1+u[0].length,l[n]==="\r"&&l[n+1]===`
`?n+=2:n<f&&/[\t\n\f\r ]/.test(l[n])&&(n+=1);
continue}s+=a,n+=2}return s},z=(t,l=!1)=>{const s=String(t??"");let n="",f=0;const a=s.length;for(;f<a;){const u=s[f];if(u==='"'||u==="'"){const h=u;for(n+=u,f+=1;
f<a;){if(s[f]==="\\"&&f+1<a){n+=s[f]+s[f+1],f+=2;continue}if(n+=s[f],s[f]===h){f+=1;break}f+=1}continue}if(u==="/"&&s[f+1]==="*"){const h=s.indexOf("*/",f+2);f=h>=0?h+2:a,n+=" ";
continue}if(u==="\\"){if(f+1>=a){n+="\uFFFD";break}const h=s[f+1];if(h===`
`||h==="\r"||h==="\f"){n+=u,f+=1;continue}const k=/^[0-9a-fA-F]{1,6}/.exec(s.slice(f+1,f+7));
if(k){const M=bn(k[0],16),H=Fe(M);l?/^[a-zA-Z_\u0080-\u{10ffff}]$/u.test(H)||/^[0-9-]$/.test(H)&&/[a-zA-Z0-9_]$/.test(n)?n+=H:M<=31||M===127||/^[0-9-]$/.test(H)?n+="\\"+k[0]+" ":n+="\\"+H:n+=H,f+=1+k[0].length,s[f]==="\r"&&s[f+1]===`
`?f+=2:f<a&&/[\t\n\f\r ]/.test(s[f])&&(f+=1);
continue}l&&!/[a-zA-Z0-9_-]/.test(h)?n+="\\"+h:n+=h,f+=2;continue}n+=u,f+=1}return n},x=new Set(["only","not","and","or","layer"]),he="length",i="integer",L=Z("0 1"),m=Z("no-preference reduce"),B=Z("standard high"),J=Z("none coarse fine"),_=Z("none hover"),w=new Map([["width",he],["height",he],["device-width",he],["device-height",he],["aspect-ratio","ratio"],["device-aspect-ratio","ratio"],["resolution","resolution"],["device-pixel-ratio","number"],["-webkit-device-pixel-ratio","number"],["color",i],["color-index",i],["monochrome",i],["horizontal-viewport-segments",i],["vertical-viewport-segments",i],["grid",L],["-webkit-transform-3d",L],["transform-3d",L],["orientation",Z("portrait landscape")],["scan",Z("interlace progressive")],["update",Z("none slow fast")],["overflow-block",Z("none scroll optional-paged paged")],["overflow-inline",Z("none scroll")],["color-gamut",Z("srgb p3 rec2020")],["dynamic-range",B],["video-dynamic-range",B],["pointer",J],["any-pointer",J],["hover",_],["any-hover",_],["prefers-color-scheme",Z("light dark")],["prefers-contrast",Z("no-preference more less custom")],["prefers-reduced-motion",m],["prefers-reduced-transparency",m],["prefers-reduced-data",m],["forced-colors",Z("none active")],["inverted-colors",Z("none inverted")],["scripting",Z("none initial-only enabled")],["display-mode",Z("fullscreen standalone minimal-ui browser window-controls-overlay picture-in-picture")],["nav-controls",Z("none back")]]),v=Z("px em rem ex rex cap rcap ch rch ic ric lh rlh vw vh vi vb vmin vmax svw svh svi svb svmin svmax lvw lvh lvi lvb lvmin lvmax dvw dvh dvi dvb dvmin dvmax cqw cqh cqi cqb cqmin cqmax cm mm q in pt pc"),y=new Set(["dpi","dpcm","dppx","x"]),T=new Set(["s","ms"]),Te=new Set(["deg","grad","rad","turn"]),b=new Set(["hz","khz"]),j=new Set(["fr"]),S=t=>{
if(!t)return null;const l=[];for(const s of["L","R","T","A","F","X","P"]){const n=t[s]||0;n!==0&&l.push(`${s}:${n}`)}return l.join(",")},U=(t,l,s)=>{const n={};for(const f of["L","R","T","A","F","X","P"])n[f]=(t[f]||0)+s*(l[f]||0);
return n},te=t=>{const l=[[]];for(const s of t)s.type===De&&r(s.value)===","?l.push([]):s.type!==gt&&l[l.length-1].push(s);return l},Q=t=>{const l=(t??[]).filter(a=>a&&a.type!==gt);
if(l.length===0)return null;const s=[[]];for(let a=0;a<l.length;a+=1){const u=l[a];if(u.type===De&&(r(u.value)==="+"||r(u.value)==="-")){if(s[s.length-1].length===0)return null;
s.push([])}else s[s.length-1].push(u)}let n=null,f=null;for(const a of s){if(a.length===0)return null;let u=Ze(a[0]);if(!u)return null;for(let k=1;k<a.length;k+=2){
const M=a[k],H=a[k+1];if(!M||!H||M.type!==De)return null;const F=r(M.value),O=Ze(H);if(!O)return null;if(F==="*")u=U(u,O,1);else if(F==="/")u=U(u,O,-1);else return null}const h=S(u);
if(f===null)n=u,f=h;else if(f!==h)return null}return n},X=t=>{try{const l=re.toPlainObject(re.parse(t,{context:"value"}));return S(Q(l?.children))}catch{return null}},Y=(t,l,s)=>{
if(!l||typeof l!="object")return!1;const n=l.loc?r(s.slice(l.loc.start.offset,l.loc.end.offset)):"";if(!n)return!1;if(t==="length")return re.lexer.matchType("length",n).error!==null?!1:l.type==="Number"?Number(l.value)===0:l.type===bt?v.has(W(l.unit).toLowerCase()):X(n)==="L:1";
if(t==="resolution")return re.lexer.matchType("resolution",n).error!==null?!1:l.type===bt?Number(l.value)>=0&&y.has(W(l.unit).toLowerCase()):X(n)==="R:1";if(t==="number")return re.lexer.matchType("number",n).error!==null?!1:l.type==="Number"?Number(l.value)>=0:X(n)==="";
if(t==="integer")return re.lexer.matchType("integer",n).error!==null?!1:l.type==="Number"?/^[+-]?\d+$/.test(String(l.value))&&Number(l.value)>=0:X(n)==="";if(t==="ratio")return!(/%/.test(n)||re.lexer.matchType("ratio",n).error!==null);
if(t instanceof Set){if(l.type===P)return t.has(W(l.name).toLowerCase());if(l.type==="Number")return t.has(String(l.value))}return!1},pe=t=>t==="true"?"false":t==="false"?"true":"unknown",V=(t,l)=>t==="false"||l==="false"?"false":t==="true"&&l==="true"?"true":"unknown",ie=(t,l)=>t==="true"||l==="true"?"true":t==="false"&&l==="false"?"false":"unknown",we=t=>{
const l=new Set;for(const s of t)l.add(pe(s));return l},qe=(t,l,s)=>{const n=new Set;for(const f of t)for(const a of l)n.add(s(f,a));return n},it=(t,l,s)=>{if(!t||typeof t!="object"||t.type==="Raw")return null;
if(t.type===Pt){if(t.function===null&&Array.isArray(t.children)&&t.children.length===1&&t.children[0]?.type==="Raw"){const n=r(t.children[0].value??"");if(n.includes("=")&&!/[<>]/.test(n)){
const f=n.split("=");if(f.length===2&&r(f[0])&&r(f[1])){const a=`(${r(f[0])} <= ${r(f[1])})`;try{const h=re.toPlainObject(re.parse(a,{context:"mediaQuery",positions:!0}))?.condition?.children?.[0];
if(h?.type===Yt)return it(h,!1,a)}catch{return null}}return null}return/^[a-zA-Z_-][a-zA-Z0-9_-]*\s*:\s*$/.test(n)?null:/^[a-zA-Z_-][a-zA-Z0-9_-]*(?:[\t\n\f\r :]|$)/.test(n)&&!/[<>]/.test(n)?new Set(["unknown"]):null}return typeof t.function=="string"&&t.function.length>0?new Set(["unknown"]):null}if(t.type===Kt){
const n=t.children??[];if(n.length===2&&n[0]?.type===P&&W(n[0].name).toLowerCase()==="not"){const u=it(n[1],!0,s);return u?we(u):null}if(n.length<1||n.length%2!==1)return null;
let f=null,a=null;for(let u=0;u<n.length;u+=1)if(u%2===0){const h=it(n[u],!0,s);if(!h)return null;a=a===null?h:qe(a,h,f==="or"?ie:V)}else{if(n[u]?.type!==P)return null;
const h=W(n[u].name).toLowerCase();if(h!=="and"&&h!=="or"||h==="or"&&!l||f!==null&&f!==h)return null;f=h}return a}if(t.type===Kn){const n=W(t.name).toLowerCase();
if(t.value===null)return/^(?:-webkit-)?(?:min|max)-/.test(n)?new Set(["unknown"]):w.has(n)?new Set(["true","false"]):new Set(["unknown"]);if(t.value.type==="Raw"&&r(t.value.value??"")==="")return null;
let f=n,a=!1;f.startsWith("-webkit-min-")||f.startsWith("-webkit-max-")?(f="-webkit-"+f.slice(12),a=!0):(f.startsWith("min-")||f.startsWith("max-"))&&(f=f.slice(4),a=!0);
const u=w.get(f);return!u||a&&u instanceof Set?new Set(["unknown"]):Y(u,t.value,s)?new Set(["true","false"]):new Set(["unknown"])}if(t.type===Yt){if(t.right===null){
const k=t.left?.type===P,M=t.middle?.type===P;if(k===M)return null;const H=k?t.left:t.middle,F=k?t.middle:t.left,O=w.get(W(H.name).toLowerCase());return!O||O instanceof Set?new Set(["unknown"]):Y(O,F,s)?new Set(["true","false"]):new Set(["unknown"])}if(t.middle?.type!==P||t.left?.type===P||t.right?.type===P)return null;
const n=t.leftComparison,f=t.rightComparison;if(!((n==="<"||n==="<=")&&(f==="<"||f==="<="))&&!((n===">"||n===">=")&&(f===">"||f===">=")))return null;const h=w.get(W(t.middle.name).toLowerCase());
return!h||h instanceof Set?new Set(["unknown"]):Y(h,t.left,s)&&Y(h,t.right,s)?new Set(["true","false"]):new Set(["unknown"])}return null},pr=t=>{const l=r(z(t,!1));
if(l===""||re.lexer.matchType("media-query",l).error!==null)return"never";let s;try{s=re.toPlainObject(re.parse(l,{context:"mediaQuery",positions:!0}))}catch{return"never"}if(!s||s.type!=="MediaQuery")return"never";
const n=s.modifier?W(s.modifier).toLowerCase():"",f=s.mediaType?W(s.mediaType).toLowerCase():null;if(f!==null&&x.has(f))return"never";const a=s.condition!==null?it(s.condition,f===null,l):new Set(["true"]);
if(!a)return"never";let h=qe(f===null||f==="all"||f==="screen"?new Set(["true"]):new Set(["false"]),a,V);return n==="not"&&(h=we(h)),h.has("true")?h.size===1?"always":"conditional":"never"},ze=t=>{
if(t==null)return"always";const l=r(z(String(t),!1));if(l==="")return"always";const s=[];let n="",f=0;for(let u=0;u<l.length;u+=1){const h=l[u];if(h==='"'||h==="'"){
const k=h;for(n+=h,u+=1;u<l.length;){if(l[u]==="\\"&&u+1<l.length){n+=l[u]+l[u+1],u+=2;continue}if(n+=l[u],l[u]===k)break;u+=1}continue}if(h==="(")f+=1;else if(h===")")f-=1;
else if(h===","&&f===0){s.push(n),n="";continue}n+=h}s.push(n);let a=!1;for(const u of s){const h=pr(u);if(h==="always")return"always";h==="conditional"&&(a=!0)}return a?"conditional":"never"},ar=Z("active after any-link autofill backdrop before checked default defined dir disabled empty enabled file-selector-button first-child first-letter first-line first-of-type focus focus-visible focus-within fullscreen future grammar-error has host host-context hover in-range indeterminate invalid is lang last-child last-of-type link marker modal not nth-child nth-last-child nth-last-of-type nth-of-type only-child only-of-type open optional out-of-range part past paused picture-in-picture placeholder placeholder-shown playing popover-open read-only read-write required root scope selection slotted spelling-error state target target-text user-invalid user-valid valid visited where"),dr=new Set(["woff2","woff","truetype","opentype","collection"]),mr=new Set(["color-colrv0","color-colrv1","color-sbix","color-cbdt","features-opentype","features-aat","variations","palettes"]),Tt=t=>{
if(!t||typeof t!="object"||t.type==="Raw")return!1;if(t.type===Wn||t.type===Nn){const l=W(t.name).toLowerCase();if(!l.startsWith("-webkit-")&&!ar.has(l))return!1}for(const l of Object.keys(t)){
if(l==="loc")continue;const s=t[l];if(Array.isArray(s)){for(const n of s)if(n&&typeof n=="object"&&!Tt(n))return!1}else if(s&&typeof s=="object"&&!Tt(s))return!1}return!0},yr=t=>{
let l=!1,s=!1;const n=f=>{if(!(!f||typeof f!="object"||s)){if(f.type===_e){const a=W(f.name).toLowerCase();if(a==="var"){l=!0;const u=f.children??[];if(u.length===0||u[0]?.type!==P||!W(u[0].name).startsWith("--")||W(u[0].name).length<3||u.length>=2&&(u[1]?.type!==De||u[1]?.value!==",")){
s=!0;return}}else if(a==="env"){l=!0;const u=f.children??[];if(u.length===0||u[0]?.type!==P){s=!0;return}}}if(Array.isArray(f.children))for(const a of f.children)n(a)}};
return n(t),{sawVar:l,invalidVar:s}},Qe=(t,l)=>{if(!t||typeof t!="object")return null;if(t.type===Ln)return Qe(t.declaration,l);if(t.type===Qn){const s=W(t.property);
if(!s||!t.value)return!1;if(s.startsWith("--")&&s.length>=3)return!0;if(!t.value.loc)return!1;const n=l.slice(t.value.loc.start.offset,t.value.loc.end.offset),f=r(z(n,!1));
if(!f)return!1;const a=s.toLowerCase();if(!re.lexer.properties[a])return!1;const u=yr(t.value);return u.invalidVar?!1:u.sawVar?!0:re.lexer.matchProperty(a,f).error===null}if(t.type===Bn){
if(W(t.feature).toLowerCase()==="selector"&&t.value?.loc){const n=l.slice(t.value.loc.start.offset,t.value.loc.end.offset),f=r(z(n,!0));return!f||re.lexer.matchType("complex-real-selector-list",f).error!==null?!1:Tt(t.value)}return!1}if(t.type===Kt){
const s=t.children??[];if(s.length===2&&s[0]?.type===P&&W(s[0].name).toLowerCase()==="not"){const a=Qe(s[1],l);return a===null?null:!a}if(s.length<1||s.length%2!==1)return null;
let n=null;const f=[];for(let a=0;a<s.length;a+=1)if(a%2===0){const u=Qe(s[a],l);if(u===null)return null;f.push(u)}else{if(s[a]?.type!==P)return null;const u=W(s[a].name).toLowerCase();
if(u!=="and"&&u!=="or"||n!==null&&n!==u)return null;n=u}return n==="or"?f.some(Boolean):f.every(Boolean)}if(t.type===Pt){if(typeof t.function=="string"){const s=W(t.function).toLowerCase(),n=(t.children??[]).filter(f=>f&&f.type!==gt);
if(n.length===1&&n[0].type===P){const f=W(n[0].name).toLowerCase();if(s==="font-format")return dr.has(f);if(s==="font-tech")return mr.has(f)}}return!1}return null},qt=(t,l)=>{
if(typeof t!="string")return null;const s=r(t);if(!s||s.startsWith("#")||/^(?:https?:|data:|blob:|mailto:|javascript:|about:)/i.test(s))return null;if(s.startsWith("//"))return{
invalid:s};let n;try{n=new URL(s,l)}catch{return{invalid:s}}if(n.protocol!=="file:"||n.pathname.endsWith("/"))return{invalid:s};let f;try{f=A.resolve(ut(n))}catch{
return{invalid:s}}return f.startsWith(Ue+A.sep)?{absTarget:f,urlHref:n.href,relPath:A.posix.join("dist",A.relative(Ue,f).split(A.sep).join("/"))}:{invalid:s}},vn=t=>{
if(typeof t!="string")return[];const l=[];let s=0;const n=t.length;for(;s<n;){for(;s<n&&/[\t\n\f\r ,]/.test(t[s]);)s+=1;if(s>=n)break;const f=s;for(;s<n&&!/[\t\n\f\r ]/.test(t[s]);
)s+=1;let a=t.slice(f,s);const u=[],h=a.replace(/,+$/,"");if(h.length!==a.length)a=h;else{let O="",I=!1;for(;s<n;){const D=t[s];if(!I&&D===","){s+=1,O&&u.push(O),O="";
break}if(!I&&/[\t\n\f\r ]/.test(D)){O&&(u.push(O),O=""),s+=1;continue}D==="("?I=!0:D===")"&&I&&(I=!1),O+=D,s+=1}O&&u.push(O)}if(!a)continue;let k=null,M=null,H=null,F=!1;
for(const O of u)if(/^[+-]?\d+w$/.test(O)){const I=Number(O.slice(0,-1));k!==null||M!==null||!Number.isInteger(I)||I<=0||O.startsWith("+")?F=!0:k=I}else if(/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?x$/.test(O)){
const I=Number(O.slice(0,-1));k!==null||M!==null||H!==null||!Number.isFinite(I)||I<0||O.startsWith("+")?F=!0:M=I}else if(/^[+-]?\d+h$/.test(O)){const I=Number(O.slice(0,-1));
H!==null||M!==null||!Number.isInteger(I)||I<=0||O.startsWith("+")?F=!0:H=I}else F=!0;H!==null&&k===null&&(F=!0),!F&&l.push({url:a,hasW:k!==null,density:k===null?M??1:null})}return l},kn=(t,l)=>{
const s=t!==null?vn(t):[],n=s.map(a=>a.url);return!s.some(a=>a.hasW||a.density===1)&&l!==null&&n.push(l),n},ne=(t,l,s)=>{const n=qt(t,s);return n?"invalid"in n?(C.push(`dist/index.html (invalid ${l}: ${n.invalid})`),null):(We(n.relPath),n):null},wn=new Set,At=(t,l,s=!1)=>{
const n=z(t,!0);let f;try{f=re.toPlainObject(re.parse(n,{context:s?"declarationList":"stylesheet",positions:!0,parseCustomProperty:!0}))}catch{return}const a=u=>{
if(!(!u||typeof u!="object")){if(u.type==="Atrule"){const h=W(u.name).toLowerCase();if(h==="import"){if(u.block!==null||!u.prelude?.loc)return;const k=u.prelude.children??[];
if(k.length===0)return;const M=k[0];let H=null;if((M.type==="String"||M.type==="Url")&&typeof M.value=="string")H=M.value;else if(M.type===_e&&W(M.name).toLowerCase()==="url"&&M.children?.[0]?.type==="String"&&typeof M.children[0].value=="string")H=M.children[0].value;
else return;let F=1;if(k[F]?.type===P&&W(k[F].name).toLowerCase()==="layer")F+=1;else if(k[F]?.type===_e&&W(k[F].name).toLowerCase()==="layer"){if((k[F].children??[]).length===0)return;
F+=1}if(k[F]?.type===_e&&W(k[F].name).toLowerCase()==="supports"){const He=k[F].children??[];if(He.length!==1||Qe(He[0],n)!==!0)return;F+=1}const O=k[F-1],I=O?.loc?n.slice(O.loc.end.offset,u.prelude.loc.end.offset):"";
if(ze(I)==="never")return;const D=ne(H,"css @import",l);D&&/\.css$/i.test(D.absTarget)&&jn(D.absTarget);return}if(h==="media"){if(!u.block)return;const k=u.prelude?.loc?n.slice(u.prelude.loc.start.offset,u.prelude.loc.end.offset):"";
ze(k)!=="never"&&a(u.block);return}if(h==="supports"){if(!u.block||!u.prelude)return;const k=u.prelude.children??[];k.length===1&&Qe(k[0],n)===!0&&a(u.block);return}u.block&&a(u.block);
return}if(u.type==="Url"){typeof u.value=="string"&&ne(u.value,"css url()",l);return}if(u.type===_e){const h=W(u.name).toLowerCase();if(h==="url"){const k=u.children?.[0];
if(k?.type==="String"&&typeof k.value=="string")ne(k.value,"css url()",l);else if(k?.loc){const M=r(W(n.slice(k.loc.start.offset,u.loc?u.loc.end.offset-1:k.loc.end.offset)));
M&&ne(M,"css url()",l)}return}if(h==="image-set"||h==="-webkit-image-set"){for(const k of u.children??[])if(!(!k||typeof k!="object"))if(k.type==="String"&&typeof k.value=="string")ne(k.value,"css image-set()",l);
else{if(k.type===_e&&W(k.name).toLowerCase()==="type")continue;a(k)}return}}if(Array.isArray(u.children))for(const h of u.children)a(h);u.block&&typeof u.block=="object"&&a(u.block),u.value&&typeof u.value=="object"&&a(u.value)}};
a(f)},jn=t=>{if(wn.has(t))return;wn.add(t);let l;try{l=G.readFileSync(t,"utf8")}catch{return}At(l,ge(t),!1)},Xe=new Map,Ct=new Map,Ye=new Map,_n=(t,l)=>{if(!l||!/^(?:\.\.?\/|\/|file:)/i.test(l))return{
kind:"opaque"};const s=t instanceof URL?t:new URL(t),n=qt(l,s);if(!n||"invalid"in n)return{kind:"opaque"};if(/\.json$/i.test(n.absTarget))return wt(n.absTarget)?{
kind:"json",moduleId:n.urlHref}:{kind:"opaque"};if(!/\.(?:m?js)$/i.test(n.absTarget))return{kind:"opaque"};const f=Ct.get(n.urlHref);return!f||!f.valid?{kind:"opaque"}:{
kind:"esm",moduleId:n.urlHref}},Sn=[],xn=(t,l,s)=>{Sn.push({ownerLabel:t,baseUrlOrHref:l,requiredImports:s})},hr=()=>{for(const{ownerLabel:t,baseUrlOrHref:l,requiredImports:s}of Sn)for(const n of s){
const f=_n(l,n.spec);if(f.kind==="json"&&n.importedName!=="default")C.push(`${t} (ESM link error: '${n.spec}' does not provide export '${n.importedName}')`);else if(f.kind==="esm"){
const a=Pe(f.moduleId,n.importedName,Ct,_n);(a.status==="not_found"||a.status==="ambiguous"||a.status==="circular")&&C.push(`${t} (ESM link error: '${n.spec}' does not provide export '${n.importedName}')`)}}},lt=(t,l,s="dist/index.html")=>{
let n=0;for(const f of t){const a=typeof f=="string"?{spec:f,importType:null,badAttr:!1}:f,u=a?.spec;if(!u)continue;if(!/^(?:\.\.?\/|\/|file:|data:)/i.test(u)){C.push(`${s} (unresolved bare specifier in renderer module: '${u}')`);
continue}if(u.startsWith("data:"))continue;const h=ne(u,"esm import",l);if(h){if(a.badAttr){C.push(`${s} (unsupported import attribute for '${u}')`);continue}if(/\.json$/i.test(h.absTarget))a.importType!=="json"&&a.importType!=="dynamic"?C.push(`${s} (missing type: "json" import attribute for '${u}')`):jt(h.relPath)&&(n+=1);
else{if(a.importType==="json"){C.push(`${s} (invalid type: "json" import attribute for '${u}')`);continue}/\.(?:m?js)$/i.test(h.absTarget)?ft(h.absTarget,h.urlHref)&&(n+=1):/\.cjs$/i.test(h.absTarget)?ee(h.relPath,"cjs")&&(n+=1):C.push(`${s} (unsupported ESM file extension: '${u}')`)}}}return n},gr=Z("application/ecmascript application/javascript application/x-ecmascript application/x-javascript text/ecmascript text/javascript text/javascript1.0 text/javascript1.1 text/javascript1.2 text/javascript1.3 text/javascript1.4 text/javascript1.5 text/jscript text/livescript text/x-ecmascript text/x-javascript"),br=Z("stylesheet modulepreload preload prefetch icon apple-touch-icon apple-touch-startup-image manifest mask-icon"),vr=new Set(["",..."image/png image/jpeg image/jpg image/gif image/webp image/avif image/svg+xml image/apng image/bmp image/x-icon image/vnd.microsoft.icon".split(" ")]);
for(const t of d)t.__parentHtmlEl&&(t.__parentHtmlEl.__htmlChildren||(t.__parentHtmlEl.__htmlChildren=[]),t.__parentHtmlEl.__htmlChildren.push(t));let ct=0;for(const t of d){
const l=t.tagName;if(!t.__inMediaFallback&&c(t,"style")&&At(p(t,"style"),ye(),!0),l==="style"&&!t.__inMediaFallback){const n=c(t,"type")?r(p(t,"type")).toLowerCase():"";
if((n===""||n==="text/css")&&ze(c(t,"media")?p(t,"media"):null)!=="never"){const f=(t.childNodes??[]).map(a=>a.value??"").join("");f&&At(f,ye(),!1)}continue}if(l==="meta"&&t.__inHead&&!t.__inMediaFallback){
if(r(p(t,"http-equiv")).toLowerCase()==="content-security-policy"){const f=p(t,"content");if(f!==null)for(const a of f.split(",")){let u=!1;const h=new Map;for(const M of a.split(";")){
const H=r(M).split(/[\t\n\f\r ]+/).filter(Boolean);if(H.length===0)continue;const F=H[0].toLowerCase();h.has(F)||h.set(F,H.slice(1)),!u&&F==="base-uri"&&(u=!0,q.push(H.slice(1).map(O=>O.toLowerCase())))}const k=h.get("script-src-elem")??h.get("script-src")??h.get("default-src");
k!==void 0&&R.push(k)}}continue}if(l==="base"&&!t.__inMediaFallback){if(!E&&c(t,"href")){E=!0;const n=r(p(t,"href"));try{const f=new URL(n,$);se(f)&&(N=f)}catch{
}}continue}const s=ye();if(l==="script"){const n=c(t,"type"),f=p(t,"type"),a=c(t,"language"),u=p(t,"language");let h;n&&f===""||!n&&a&&u===""||!n&&!a?h="text/javascript":n?h=r(f):h=`text/${u}`;
const k=h.toLowerCase();let M=null;if(k==="module")M="module";else if(gr.has(k))M="classic";else continue;if(M==="classic"&&c(t,"nomodule"))continue;if(M==="classic"&&c(t,"event")&&c(t,"for")){
const I=r(p(t,"for")).toLowerCase(),D=r(p(t,"event")).toLowerCase();if(I!=="window"||D!=="onload"&&D!=="onload()")continue}if(!c(t,"src")){const I=(t.childNodes??[]).map(D=>D.value??"").join("");
if(r(I).length===0||!ke(t,I))continue;if(M==="module"){const{valid:D,esmSpecs:He,requiredImports:Et}=xe(I,"module");D||C.push("dist/index.html (inline module script syntax error)");
const kr=lt(He,s);D&&xn("dist/index.html (inline module)",s,Et),D&&kr>0&&(ct+=1)}else{const{valid:D,esmSpecs:He}=xe(I,"classic");D||C.push("dist/index.html (inline classic script syntax error)");
const Et=lt(He,s);D&&Et>0&&(ct+=1)}continue}const H=p(t,"src");if(r(H).length===0){C.push("dist/index.html (empty executable script src)");continue}const F=qt(H,s);
if(!F)continue;if("invalid"in F){C.push(`dist/index.html (invalid script src: ${F.invalid})`);continue}const O=We(F.relPath);/\.(?:m?js)$/i.test(F.absTarget)?O&&(ct+=1,M==="module"?ft(F.absTarget,F.urlHref):$n(F.absTarget)):C.push(`dist/index.html (non-JavaScript executable script src: ${F.relPath})`);
continue}if(l==="link"){if(t.__inMediaFallback)continue;const n=r(p(t,"rel")).toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);if(!n.some(k=>br.has(k)))continue;
if(n.includes("stylesheet")&&n.every(k=>k==="stylesheet"||k==="alternate")){if(c(t,"disabled"))continue;if(c(t,"type")){const k=r(p(t,"type")).split(";",1)[0].trim().toLowerCase();
if(k!==""&&k!=="text/css")continue}}if(ze(c(t,"media")?p(t,"media"):null)==="never")continue;const u=r(p(t,"as")).toLowerCase();if(n.includes("preload")&&u==="image"){
const k=kn(c(t,"imagesrcset")?p(t,"imagesrcset"):null,c(t,"href")?p(t,"href"):null);for(const M of k)ne(M,"link preload image",s)}else if(c(t,"href")){const k=ne(p(t,"href"),"link href",s);
k&&(n.includes("stylesheet")&&/\.css$/i.test(k.absTarget)&&jn(k.absTarget),n.includes("modulepreload")&&/\.(?:m?js)$/i.test(k.absTarget)?ft(k.absTarget,k.urlHref):(n.includes("preload")||n.includes("prefetch"))&&u==="script"&&/\.(?:m?js|cjs)$/i.test(k.absTarget)&&(r(p(t,"type")).toLowerCase()==="module"?ft(k.absTarget,k.urlHref):$n(k.absTarget)))}}else if(l==="source"){
const n=t.__parentHtmlEl,f=n?.tagName??"";if(!n||n.__inMediaFallback)continue;if((f==="video"||f==="audio")&&!c(n,"src")){if(ze(c(t,"media")?p(t,"media"):null)==="never")continue;
c(t,"src")&&ne(p(t,"src"),`${f} source src`,s)}}else if(l==="track"){const n=t.__parentHtmlEl,f=n?.tagName??"";if(!n||n.__inMediaFallback)continue;(f==="video"||f==="audio")&&c(t,"src")&&ne(p(t,"src"),"track src",s)}else{
if(t.__inMediaFallback)continue;if(l==="img"){const n=t.__parentHtmlEl;let f=!1;if(n?.tagName==="picture")for(const u of n.__htmlChildren??[]){if(u===t)break;if(u.tagName!=="source")continue;
const h=r(p(u,"type")).split(";",1)[0].trim().toLowerCase();if(c(u,"type")&&!vr.has(h))continue;const k=ze(c(u,"media")?p(u,"media"):null);if(k==="never")continue;
const M=c(u,"srcset")?vn(p(u,"srcset")):[];if(M.length!==0){for(const H of M)ne(H.url,"picture source srcset",s);if(k==="always"){f=!0;break}}}if(f)continue;const a=kn(c(t,"srcset")?p(t,"srcset"):null,c(t,"src")?p(t,"src"):null);
for(const u of a)ne(u,"img",s)}else l==="video"?(c(t,"src")&&ne(p(t,"src"),"video src",s),c(t,"poster")&&ne(p(t,"poster"),"video poster",s)):l==="audio"||l==="embed"?c(t,"src")&&ne(p(t,"src"),`${l} src`,s):l==="iframe"?!c(t,"srcdoc")&&c(t,"src")&&ne(p(t,"src"),"iframe src",s):l==="object"?c(t,"data")&&ne(p(t,"data"),"object data",s):l==="input"&&r(p(t,"type")).toLowerCase()==="image"&&c(t,"src")&&ne(p(t,"src"),"input[type=image] src",s)}}hr(),ct===0&&C.push("dist/index.html (missing executable local JavaScript <script src> entry)")}})(fs,path,fileURLToPath,pathToFileURL,rootDir,missing,typeof imResolve=="function"?imResolve:null);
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
