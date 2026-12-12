/** A sandboxed MCP App. The host owns authentication and all tool requests. */
export const panel = {
  uri: 'ui://dataflare/onboarding.html',
  name: 'Dataflare onboarding',
  mimeType: 'text/html;profile=mcp-app',
  _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
};

export const panelHtml = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{color-scheme:light dark;font:14px/1.5 system-ui}body{margin:0;padding:18px}header,section{display:flex;gap:12px;align-items:center;justify-content:space-between}
h1{font-size:19px;margin:0}small{font-weight:650;letter-spacing:.12em;color:light-dark(#276158,#73d6bc)}
p{margin:6px 0 14px}button{font:inherit;font-weight:600;border:1px solid #81928f88;color:inherit;background:transparent;border-radius:8px;padding:6px 12px;cursor:pointer}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}td,th{text-align:right;padding:9px 4px;border-bottom:1px solid #81928f44}
td:first-child,th:first-child{text-align:left}th{font-size:12px}#report{overflow:auto}button:disabled{opacity:.55}
</style>
<header><div><small>DATAFLARE</small><h1 id="title">Onboarding</h1></div><button id="refresh" disabled>Refresh</button></header>
<p role="status" id="status">Waiting for project details…</p><div id="report"></div>
<script>
const $=id=>document.getElementById(id);
let seq=1, pending, last;
function send(message){parent.postMessage({jsonrpc:'2.0',...message},'*')}
function row(table,cells,tag='td'){
  const tr=table.insertRow();
  for(const text of cells){const cell=document.createElement(tag);cell.textContent=String(text??'—');tr.append(cell)}
}
function render(result){
  const d=result?.structuredContent;
  $('refresh').disabled=!last;
  if(!d||result.isError){$('status').textContent='Unable to verify. Check project access.';return}
  $('title').textContent=[d.project,d.stage].filter(Boolean).join(' · ');
  const events=Array.isArray(d.events)&&!d.projectState;
  const catalog=events&&!d.stage;
  last=catalog?{name:'list_events',arguments:{project:d.project,...(d.range||{days:d.days})}}:{name:events?'verify_events':'verify_trace_project',arguments:{project:d.project,stage:d.stage}};
  $('refresh').disabled=false;
  $('status').textContent=[catalog?'Event catalog':null,d.worker,d.projectState,d.delivery&&'Delivery '+d.delivery.replaceAll('_',' '),
    d.received===true?'Traffic received':d.received===false?'No recent traffic':null].filter(Boolean).join(' · ');
  const table=document.createElement('table');$('report').replaceChildren(table);
  if(events){
    row(table,['Event','Count','Last seen'],'th');
    for(const e of d.events)row(table,[e.event,e.count,e.lastSeen&&new Date(e.lastSeen).toLocaleTimeString()]);
  }else if(d.projectState){
    row(table,['Signal','Approved names'],'th');row(table,['Routes',d.routes.join(', ')]);row(table,['Events',d.events.join(', ')]);
  }else if(d.routes?.length){
    row(table,['Route','Requests','Errors','Median ms','p99 ms','Sample HTTP'],'th');
    for(const r of d.routes)row(table,[r.route,r.requests,r.errors,r.latencyMs.median,r.latencyMs.p99,r.sample?.['http.response.status_code']]);
  }
}
$('refresh').onclick=()=>{if(!last)return;$('refresh').disabled=true;pending=++seq;send({id:pending,method:'tools/call',params:last})};
new ResizeObserver(()=>send({method:'ui/notifications/size-changed',params:{height:document.body.scrollHeight}})).observe(document.body);
addEventListener('message',e=>{
  if(e.source!==parent||e.data?.jsonrpc!=='2.0')return;
  const m=e.data;
  if(m.id===1&&m.result)send({method:'ui/notifications/initialized',params:{}});
  else if(m.method==='ui/notifications/tool-result')render(m.params);
  else if(pending&&m.id===pending){pending=undefined;render(m.result)}
  else if(m.method==='ui/resource-teardown')send({id:m.id,result:{}});
});
send({id:1,method:'ui/initialize',params:{appInfo:{name:'Dataflare',version:'2.0.0'},appCapabilities:{},protocolVersion:'2026-01-26'}});
</script></html>`;
