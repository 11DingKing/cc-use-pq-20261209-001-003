function node(tag,text='',attrs={}) {
  const element=document.createElement(tag);
  element.textContent=text;
  for (const [name,value] of Object.entries(attrs)) element.setAttribute(name,value);
  return element;
}

function button(text,run,attrs={}) {
  const element=node('button',text,{type:'button',...attrs});
  element.addEventListener('click',run);
  return element;
}

function label(title,control) {
  const wrap=node('label',title);
  wrap.append(control);
  return wrap;
}

function select(id,items) {
  const control=node('select','',{id});
  fill(control,items);
  return control;
}

function fill(control,items) {
  const selected=control.value;
  control.replaceChildren(...items.map(({id,label})=>node('option',label,{value:id})));
  if (items.some(option=>option.id===selected)) control.value=selected;
}

function listTable(headers,rows) {
  const table=node('table');
  const titles=node('tr');
  for (const header of headers) titles.append(node('th',header,{scope:'col'}));
  const thead=node('thead');
  thead.append(titles);
  const tbody=node('tbody');
  for (const values of rows) {
    const row=node('tr');
    for (const value of values) row.append(value instanceof HTMLElement ? value : node('td',String(value)));
    tbody.append(row);
  }
  table.append(thead,tbody);
  return table;
}

async function api(path,{signal,data}={}) {
  const answer=await fetch(path,{
    signal,
    ...(data ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{}),
  });
  const body=await answer.json();
  if (!answer.ok) throw Object.assign(new Error(body.message),body,{status:answer.status});
  return body;
}function minuteText(value) {
  const day=Math.floor(value/1440)+1;
  const hour=Math.floor((value%1440)/60).toString().padStart(2,'0');
  const minutes=(value%60).toString().padStart(2,'0');
  return '第'+day+'日 '+hour+':'+minutes+' UTC';
}

const phaseLabel=Object.freeze({waiting:'待装机',airborne:'已交运',arrived:'中转已收',
  held:'暂停办理',finished:'到站结清'});
const actionLabel=Object.freeze({load:'装机交运',receive:'到站接收',hold:'转暂停',release:'复核解封'});
const kindLabel=Object.freeze({standard:'普货',cool:'温控',priority:'优先'});const list=document.querySelector('#queue');
const form=document.querySelector('#filters');
const status=document.querySelector('#queue-status');
const sheet=document.querySelector('#side');
const scanOpen=document.querySelector('#scan-open');
const recordsOpen=document.querySelector('#records-open');
let filters;
let inFlight;
let generation=0;
let dispose=()=>{};
let restoreFocus;
let revision=-1;

function installOptions() {
  for (const [name,group,text] of [
    ['station','stations','全部站点'],['phase','phases','全部货态'],['kind','kinds','全部货类'],
  ]) {
    fill(document.getElementById(name),[{id:'',label:text},...filters[group]]);
  }
}

function render(data) {
  const stations=new Map(filters.stations.map(row=>[row.id,row.label]));
  const cards=document.createDocumentFragment();
  for (const row of data.rows) {
    const item=node('article','',{'data-cargo':row.id,'data-phase':row.phase});
    const open=button('查看流转',event=>panel('detail',event.currentTarget,row.id),
      {'data-detail':row.id,'aria-label':'查看流转 '+row.title});
    const meta=node('div','',{class:'cargo-meta'});
    meta.append(node('span',row.barcode),node('span',row.leg));
    const text=node('p',kindLabel[row.kind]+' · '+row.pieces+' 箱 · '+stations.get(row.pending));
    item.append(meta,node('h2',row.title),text,node('p',phaseLabel[row.phase],{class:'phase'}),open);
    cards.append(item);
  }
  if (!data.rows.length) cards.append(node('p','没有匹配货件'));
  list.replaceChildren(cards);
  list.dataset.revision=data.revision;
  status.textContent='共 '+data.rows.length+' 票，待装机 '+data.stats.waiting+' 票，暂停 '+data.stats.held+' 票';
}

async function refresh() {
  inFlight?.abort();
  const controller=inFlight=new AbortController();
  const params=new URLSearchParams(['station','kind','phase','term'].map(key=>[key,document.getElementById(key).value]));
  try {
    const data=await api('/api/queue?'+params,{signal:controller.signal});
    if (inFlight!==controller || data.revision<revision) return;
    revision=data.revision;
    render(data);
    if (document.body.dataset.ready!=='true') {
      document.body.dataset.ready='true';
      performance.mark('queue-ready');
    }
  } catch (error) {
    if (error.name!=='AbortError' && inFlight===controller) status.textContent=error.message;
  }
}

function hide() {
  generation++;
  dispose();
  dispose=()=>{};
  if (sheet.open) sheet.close();
  sheet.replaceChildren();
  delete sheet.dataset.mode;
  if (restoreFocus?.isConnected) restoreFocus.focus();
  else if (restoreFocus) scanOpen.focus();
}

async function panel(kind,trigger,id) {
  hide();
  restoreFocus=trigger;
  const turn=generation;
  const heading=node('h2',kind==='work'?'办理交接':kind==='detail'?'货件流转':'交接凭证',{id:'panel-title'});
  const anchor=node('div','',{class:'panel-bar'});
  anchor.append(heading,button('关闭',hide,{id:'dismiss'}));
  const body=node('div');
  body.append(node('p','正在打开',{role:'status'}));
  sheet.replaceChildren(anchor,body);
  sheet.showModal();
  sheet.dataset.mode='loading';
  performance.mark(kind+'-request');
  try {
    const feature=kind==='work' ? await import('./scans-74a5622f.js') : await import('./evidence-8f69511f.js');
    if (turn!==generation) return;
    const context={filters,id,refresh,station:document.querySelector('#station').value};
    dispose=kind==='work' ? feature.openScans(body,context) :
      kind==='detail' ? feature.openDetail(body,context) : feature.openRecords(body,context);
    sheet.dataset.mode=kind;
    performance.mark(kind+'-ready');
  } catch (error) {
    if (turn===generation) body.replaceChildren(node('p',error.message,{role:'alert'}));
  }
}

async function start() {
  try {
    filters=await api('/api/options');
    installOptions();
    await refresh();
    scanOpen.disabled=false;
    recordsOpen.disabled=false;
  } catch (error) {
    status.textContent=error.message;
  }
}

scanOpen.disabled=recordsOpen.disabled=true;
scanOpen.addEventListener('click',event=>panel('work',event.currentTarget));
recordsOpen.addEventListener('click',event=>panel('records',event.currentTarget));
sheet.addEventListener('cancel',event=>{event.preventDefault();hide();});
form.addEventListener('submit',event=>{event.preventDefault();void refresh();});
void start();export{actionLabel as a,button as b,api as c,listTable as d,kindLabel as k,label as l,minuteText as m,node as n,phaseLabel as p,select as s};