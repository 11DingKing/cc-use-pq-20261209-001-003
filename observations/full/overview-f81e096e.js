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
    const feature=kind==='work' ? await Promise.resolve().then(function(){return scans}) : await Promise.resolve().then(function(){return evidence});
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
void start();const key='cargo-handoff-draft-v1';

function readPending(storage) {
  try {
    const raw=JSON.parse(storage.getItem(key));
    if (!raw || !Array.isArray(raw.lines) || raw.lines.length>16) return null;
    const valid=raw.lines.every(line=>/^C\d{5}$/.test(line.barcode) &&
      ['load','receive','hold','release'].includes(line.action) && typeof line.reason==='string');
    if (!valid || !Number.isInteger(raw.at) || raw.at<0 || raw.at>10080) return null;
    return {station:raw.station,at:raw.at,lines:raw.lines,pending:raw.pending ?? null};
  } catch {
    return null;
  }
}

function savePending(storage,draft,pending) {
  try {
    if (draft.lines.length || pending) storage.setItem(key,JSON.stringify({...draft,pending}));
    else storage.removeItem(key);
  } catch {
    // The active workspace remains usable with a blocked storage area.
  }
}

function localStore() {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}function resultRows(report) {
  const rows=report.events.map(item=>[item.barcode,actionLabel[item.action],
    phaseLabel[item.before.phase]+' → '+phaseLabel[item.after.phase],item.leg]);
  if (report.failures?.length) {
    for (const item of report.failures) rows.push([item.barcode,'待核对',item.message,'—']);
  }
  return listTable(['标签','动作','业务结果','航段'],rows);
}

function receipt(view) {
  const piece=node('section','',{id:'completed','data-receipt':view.number});
  piece.append(node('h3','交接已保存 · '+view.number),resultRows(view),
    node('a','下载凭证',{href:'/api/custody/'+view.number+'.csv',download:'',id:'download'}));
  return piece;
}

function openScans(host,context) {
  const storage=localStore();
  const saved=readPending(storage);
  const station=select('work-station',context.filters.stations);
  if ([...station.options].some(item=>item.value===(saved?.station ?? context.station))) {
    station.value=saved?.station ?? context.station;
  }
  const clock=node('input','',{id:'work-minute',type:'number',min:0,max:10080,value:saved?.at ?? 60});
  const stamp=node('span',minuteText(Number(clock.value)),{id:'work-time'});
  const barcode=node('input','',{id:'barcode',maxlength:24,autocomplete:'off',placeholder:'例如 C10001'});
  const action=select('work-action',Object.entries(actionLabel).map(([id,label])=>({id,label})));
  const reason=select('work-reason',[{id:'damage',label:'包装破损'},{id:'document',label:'单据待查'}]);
  const add=button('加入草稿',addItem,{id:'scan-add'});
  const preview=button('核对交接',review,{id:'preview',class:'primary'});
  const confirm=button('确认整组交接',submit,{id:'confirm',class:'primary'});
  const feedback=node('p','请扫描货件并核对',{id:'scan-status',role:'status'});
  const selection=node('div','',{id:'scanned'});
  const panel=node('div');
  const holder=node('div','',{class:'fields'});
  const controller=new AbortController();
  let lines=saved?.lines ?? [];
  let ready=saved?.pending ?? null;
  let busy=false;
  let ended=false;
  let invalid=false;

  function snapshot() {
    return {station:station.value,at:clock.valueAsNumber,lines:structuredClone(lines)};
  }

  function buttons() {
    if (ended) return;
    for (const input of [station,clock,barcode,action,add,...selection.querySelectorAll('button')]) {
      input.disabled=busy;
    }
    reason.disabled=busy || action.value!=='hold';
    preview.disabled=busy || !lines.length || invalid;
    confirm.disabled=busy || !ready || invalid;
  }

  function edit() {
    ready=null;
    const at=clock.valueAsNumber;
    invalid=!Number.isInteger(at) || at<0 || at>10080;
    stamp.textContent=invalid?'请输入有效的分钟数':minuteText(at);
    panel.replaceChildren();
    feedback.textContent='草稿已变动，请重新核对';
    savePending(storage,snapshot(),ready);
    render();
  }

  function render() {
    selection.replaceChildren();
    if (lines.length) {
      selection.append(listTable(['标签','动作','操作'],lines.map((item,index)=>{
        const cell=node('td');
        cell.append(button('移除',()=>{lines.splice(index,1);edit();},{'aria-label':'移除 '+item.barcode}));
        return [item.barcode,actionLabel[item.action],cell];
      })));
    }
    buttons();
  }

  function addItem() {
    const normalized=barcode.value.normalize('NFKC').trim().toUpperCase();
    if (!/^C\d{5}$/.test(normalized)) {
      feedback.textContent='请扫描形如 C10001 的标签';
      return;
    }
    if (lines.length>=16 || lines.some(row=>row.barcode===normalized)) {
      feedback.textContent=lines.length>=16?'同组最多十六票':'该标签已在草稿中';
      return;
    }
    const value=action.value==='hold' ? reason.value : action.value==='release' ? 'cleared' : '';
    lines.push({barcode:normalized,action:action.value,reason:value});
    barcode.value='';
    edit();
    barcode.focus();
  }

  function explain(view) {
    const result=node('section','',{id:'scan-preview','data-ready':view.ready});
    result.append(resultRows(view));
    panel.replaceChildren(result);
  }

  async function review() {
    busy=true;
    ready=null;
    buttons();
    feedback.textContent='正在核对';
    performance.mark('preview-request');
    try {
      const view=await api('/api/preview',{data:snapshot(),signal:controller.signal});
      if (ended) return;
      explain(view);
      if (view.ready) ready={requestId:'op-'+crypto.randomUUID(),draft:view.draft,proof:view.proof};
      feedback.textContent=view.ready?'已核对，可确认':'有货件暂不能交接';
      savePending(storage,snapshot(),ready);
      performance.mark('preview-ready');
    } catch (error) {
      if (!ended) feedback.textContent=error.message;
    } finally {
      busy=false;
      buttons();
    }
  }

  async function submit() {
    if (!ready) return;
    busy=true;
    buttons();
    feedback.textContent='正在保存整组';
    performance.mark('confirm-request');
    try {
      const view=await api('/api/confirm',{data:ready,signal:controller.signal});
      if (ended) return;
      panel.replaceChildren(receipt(view));
      ready=null;
      lines=[];
      savePending(storage,snapshot(),ready);
      feedback.textContent=view.repeated?'已找回此前保存的凭证':'本组交接已确认';
      render();
      await context.refresh();
      performance.mark('confirm-ready');
    } catch (error) {
      if (ended) return;
      if (error.code==='DRAFT_CHANGED') {
        ready=null;
        explain(error.detail);
        feedback.textContent='货态已有变化，请核对后重新确认';
        savePending(storage,snapshot(),null);
      } else feedback.textContent=error.message;
    } finally {
      busy=false;
      buttons();
    }
  }

  holder.append(label('负责站点',station),label('UTC 业务分钟',clock),stamp);
  host.replaceChildren(holder,label('货件扫码',barcode),label('动作',action),label('暂停原因',reason),add,
    selection,preview,confirm,feedback,panel);
  station.addEventListener('change',edit);
  clock.addEventListener('input',edit);
  action.addEventListener('change',buttons);
  barcode.addEventListener('keydown',event=>{if (event.key==='Enter') addItem();});
  if (ready) feedback.textContent='已恢复核对请求，可按原编号确认或找回结果';
  render();
  return ()=>{ended=true;controller.abort();};
}var scans=/*#__PURE__*/Object.freeze({__proto__:null,openScans:openScans});function stationName(stations,id) {
  return stations.find(item=>item.id===id)?.label ?? id;
}

function showCargo(host,record,stations) {
  const {shipment,position,trail,legs}=record;
  const status=node('p',phaseLabel[position.phase]+' · '+stationName(stations,position.custodian),
    {id:'detail-current','data-phase':position.phase});
  const path=listTable(['航段','发到站','接收窗口'],legs.map(leg=>[
    leg.id,stationName(stations,leg.from)+' → '+stationName(stations,leg.to),
    minuteText(leg.arrival)+' 至 '+minuteText(leg.lastReceive),
  ]));
  const rows=trail.map(item=>[item.number,actionLabel[item.action],
    phaseLabel[item.now],minuteText(item.at),item.reason || '—']);
  host.replaceChildren(node('h3',shipment.title),
    node('p',shipment.barcode+' · '+kindLabel[shipment.kind]+' · '+shipment.pieces+' 箱 · '+shipment.ref),
    status,path,node('h3','已确认流转'),rows.length ? listTable(['凭证','动作','阶段','时刻','原因'],rows) :
      node('p','暂无已确认交接'));
}

function openDetail(host,{id,filters}) {
  const controller=new AbortController();
  host.replaceChildren(node('p','正在查询货件',{role:'status'}));
  api('/api/cargo/'+encodeURIComponent(id),{signal:controller.signal}).then(view=>{
    if (controller.signal.aborted) return;
    showCargo(host,view,filters.stations);
    performance.mark('cargo-data-ready');
  }).catch(error=>{
    if (!controller.signal.aborted) host.replaceChildren(node('p',error.message,{role:'alert'}));
  });
  return ()=>controller.abort();
}

function openRecords(host,{station,filters}) {
  const listController=new AbortController();
  const first=node('p','正在读取凭证',{role:'status'});
  const panel=node('section','',{id:'evidence-result'});
  const recent=node('div');
  const balances=node('section','',{id:'station-balance'});
  const choice=select('balance-station',filters.stations);
  if (station) choice.value=station;
  const start=node('input','',{id:'balance-first',type:'number',min:0,max:10080,value:0});
  const end=node('input','',{id:'balance-last',type:'number',min:0,max:10080,value:1440});
  const run=button('核对站点台账',balance,{id:'balance'});
  const field=node('div','',{class:'fields'});
  field.append(label('站点',choice),label('起始分钟',start),label('截止分钟',end),run);
  let request;
  let balanceRequest;
  host.replaceChildren(first,recent,panel,node('h3','站点班次台账'),field,balances);

  async function balance() {
    balanceRequest?.abort();
    const controller=balanceRequest=new AbortController();
    const args=new URLSearchParams({station:choice.value,first:start.value,last:end.value});
    balances.replaceChildren(node('p','正在核对台账'));
    try {
      const view=await api('/api/balance?'+args,{signal:controller.signal});
      if (controller.signal.aborted) return;
      const shifts=view.activity.map(row=>[actionLabel[row.id],row.tickets,row.pieces]);
      const unclosed=view.overdue.map(row=>[phaseLabel[row.id],row.tickets,row.pieces]);
      const exceptions=view.held.map(row=>[row.barcode,row.reason,minuteText(row.since),row.leg]);
      balances.replaceChildren(node('p','台账版本 '+view.revision+' · 本区间正式凭证 '+view.receiptCount+' 份'),
        listTable(['班次动作','票次','箱次'],shifts),
        listTable(['当前逾期货态','票数','箱数'],unclosed),
        listTable(['暂停标签','原因','暂停开始','航段'],exceptions));
      balances.dataset.revision=view.revision;
    } catch (error) {
      if (!controller.signal.aborted) balances.replaceChildren(node('p',error.message,{role:'alert'}));
    }
  }
  async function open(number) {
    request?.abort();
    const controller=request=new AbortController();
    panel.replaceChildren(node('p','正在读取明细'));
    try {
      const selected=await api('/api/custody/'+number,{signal:controller.signal});
      if (controller.signal.aborted) return;
      panel.replaceChildren(node('h3',selected.number),listTable(['标签','动作','结束阶段','责任方'],
        selected.events.map(row=>[row.barcode,actionLabel[row.action],phaseLabel[row.after.phase],
          stationName(filters.stations,row.after.custodian)])),
        node('a','下载凭证',{href:'/api/custody/'+number+'.csv',download:''}));
      panel.dataset.receipt=number;
    } catch (error) {
      if (!controller.signal.aborted) panel.replaceChildren(node('p',error.message,{role:'alert'}));
    }
  }
  api('/api/custody?station='+encodeURIComponent(station),{signal:listController.signal}).then(items=>{
    if (listController.signal.aborted) return;
    first.textContent=items.length?'近 '+items.length+' 份凭证':'该站暂无凭证';
    recent.replaceChildren(...items.map(item=>button(item.number+' · '+item.count+' 票',()=>open(item.number),
      {'data-evidence':item.number})));
    performance.mark('log-data-ready');
  }).catch(error=>{
    if (!listController.signal.aborted) first.textContent=error.message;
  });
  return ()=>{listController.abort();request?.abort();balanceRequest?.abort();};
}var evidence=/*#__PURE__*/Object.freeze({__proto__:null,openDetail:openDetail,openRecords:openRecords});