const KEY='todos:all';
const PALETTE=['#5B8C6E','#6E8CA8','#D08A5C','#A87E9B','#7C9A6E','#C98A8A','#8B86C4','#6FA3A0'];
const CAD={
  now:{sel:'Сразу снова',badge:'повторяется',days:0},
  daily:{sel:'Каждый день',badge:'каждый день',days:1,morning:true},
  semiweekly:{sel:'Несколько раз в неделю',badge:'неск. раз в неделю',days:3},
  weekly:{sel:'Раз в неделю',badge:'раз в неделю',days:7},
  biweekly:{sel:'Раз в 2 недели',badge:'раз в 2 недели',days:14}
};
let tasks=[], cats=[];
let filter='today', selectedCat=null;
const $=s=>document.querySelector(s);

function soft(hex,a){const n=parseInt(hex.slice(1),16);return`rgba(${n>>16&255},${n>>8&255},${n&255},${a})`}
function greeting(){const h=new Date().getHours();
  if(h<6)return'Доброй ночи 🌙';if(h<12)return'Доброе утро ☀️';if(h<18)return'Добрый день 🌿';return'Добрый вечер 🌆'}
function escapeHtml(s){return s.replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
function wakeFrom(c){const d=CAD[c]||CAD.now;if(c==='now'||!d.days)return Date.now();
  if(d.morning){const t=new Date();t.setDate(t.getDate()+1);t.setHours(5,0,0,0);return t.getTime()}
  return Date.now()+d.days*86400000}
function relDays(ts){const d=Math.ceil((ts-Date.now())/86400000);
  if(d<=0)return'скоро';if(d===1)return'завтра';if(d<5)return'через '+d+' дн.';
  if(d<8)return'через неделю';if(d<16)return'через 2 недели';return'через '+d+' дн.'}

const isActive=t=>!t.done&&(!t.wakeAt||t.wakeAt<=Date.now());
const isDormant=t=>!t.done&&t.wakeAt&&t.wakeAt>Date.now();
const todayKey=()=>new Date().toDateString();
const isToday=t=>t.today===todayKey();
function toggleToday(id){const t=tasks.find(x=>x.id===id);if(t){t.today=isToday(t)?null:todayKey();save();render()}}

// Память работает и внутри Claude (window.storage), и в обычном браузере (localStorage)
const store={
  async get(k){
    if(window.storage){try{const r=await window.storage.get(k);return r?r.value:null}catch(e){}}
    try{return localStorage.getItem(k)}catch(e){return null}
  },
  async set(k,v){
    if(window.storage){try{await window.storage.set(k,v);return}catch(e){}}
    try{localStorage.setItem(k,v)}catch(e){console.error('Не удалось сохранить',e)}
  }
};

// ===== Синхронизация между устройствами =====
const SYNCKEY='todos:sync';
let sync={dbUrl:null,id:null};
let pushTimer=null;
function loadSync(){try{const v=localStorage.getItem(SYNCKEY);if(v){const s=JSON.parse(v);sync.dbUrl=s.dbUrl||null;sync.id=s.id||null}}catch(e){}}
function saveSync(){try{localStorage.setItem(SYNCKEY,JSON.stringify(sync))}catch(e){}}
const connected=()=>!!(sync.dbUrl&&sync.id);
const dataUrl=()=>sync.dbUrl+'/lists/'+sync.id+'.json';
function normalizeDb(u){u=(u||'').trim().replace(/\s/g,'');if(!u)return'';
  if(!/^https?:\/\//.test(u))u='https://'+u;u=u.replace(/\/+$/,'').replace(/\.json$/,'');return u}
function genId(){return 's'+Date.now().toString(36)+Math.random().toString(36).slice(2,12)}
function shareCode(){return sync.dbUrl+'|'+sync.id}
function setSyncStat(cls,msg){const el=document.getElementById('syncStat');if(el){el.className='syncstat '+cls;el.textContent=msg}}
function schedulePush(){if(!connected())return;clearTimeout(pushTimer);pushTimer=setTimeout(pushCloud,800)}
async function pushCloud(){
  if(!connected())return false;setSyncStat('wait','синхронизирую…');
  try{const r=await fetch(dataUrl(),{method:'PUT',body:JSON.stringify({tasks,cats,updatedAt:localUpdatedAt})});
    if(!r.ok)throw 0;setSyncStat('ok','✓ синхронизировано');return true;
  }catch(e){setSyncStat('err','нет связи с базой (на устройстве всё сохранено)');return false}
}
async function pullCloud(){
  if(!connected())return;
  try{const r=await fetch(dataUrl());
    if(!r.ok)throw 0;const d=await r.json();
    if(d&&(d.updatedAt||0)>localUpdatedAt){
      tasks=d.tasks||[];cats=d.cats||[];localUpdatedAt=d.updatedAt||Date.now();
      await store.set(KEY,JSON.stringify({tasks,cats,updatedAt:localUpdatedAt}));render();
    }
    setSyncStat('ok','✓ синхронизировано');
  }catch(e){setSyncStat('err','нет связи с базой (на устройстве всё сохранено)');return}
  await pullInbox();
}

// ===== Входящие от Claude (коннектор пишет в /inbox/<id>, а не в сам список) =====
const inboxUrl=()=>sync.dbUrl+'/inbox/'+sync.id+'.json';
let freshIds=new Set(),inboxBusy=false;
function applyOp(e){
  const t=tasks.find(x=>x.id===e.id);if(!t)return false;
  if(e.op==='complete'&&!t.done){completeTask(t);return true}
  if(e.op==='today'&&!t.done){const v=typeof e.today==='string'?e.today:null;if((t.today||null)!==v){t.today=v;return true}}
  return false;
}
async function pullInbox(){
  if(!connected()||inboxBusy)return;inboxBusy=true;
  try{
    const r=await fetch(inboxUrl());if(!r.ok)return;
    const d=await r.json();if(!d||typeof d!=='object')return;
    const keys=Object.keys(d).sort();          // ключи Firebase идут по времени
    let added=0,ops=0;const fresh=[];
    for(const k of keys){const e=d[k];if(e&&e.kind==='op'&&applyOp(e))ops++}
    for(const k of [...keys].reverse()){      // unshift переворачивает — так первое дело окажется сверху
      const e=d[k];if(!e||e.kind==='op')continue;
      const id='in_'+k;if(tasks.some(t=>t.id===id))continue;   // уже влито (например, другим устройством)
      const text=String(e.text||'').trim().slice(0,200);if(!text)continue;
      const cad=CAD[e.cadence]?e.cadence:null;
      tasks.unshift({id,text,note:String(e.note||'').trim().slice(0,120),done:false,important:!!e.important,
        cat:e.cat?findOrCreateCat(String(e.cat)):null,today:typeof e.today==='string'?e.today:null,
        recurring:!!cad,cadence:cad,wakeAt:null,created:e.addedAt||Date.now(),completed:null});
      fresh.push(id);added++;
    }
    if(added||ops){
      localUpdatedAt=Date.now();
      await store.set(KEY,JSON.stringify({tasks,cats,updatedAt:localUpdatedAt}));
      clearTimeout(pushTimer);
      if(!await pushCloud())return;           // не удалось записать список — входящие не трогаем, заберём ещё раз
      fresh.forEach(id=>freshIds.add(id));render();
      setTimeout(()=>{fresh.forEach(id=>freshIds.delete(id))},4000);
      const parts=[];
      if(added)parts.push('Claude добавил '+added+' '+plural(added,'дело','дела','дел'));
      if(ops)parts.push((added?'обновил ':'Claude обновил ')+ops+' '+plural(ops,'дело','дела','дел'));
      toast(parts.join(' · ')+' ✨');
    }
    const patch={};keys.forEach(k=>patch[k]=null); // удалить обработанные одним запросом
    await fetch(inboxUrl(),{method:'PATCH',body:JSON.stringify(patch)});
  }catch(e){}
  finally{inboxBusy=false}
}
async function syncCreate(){
  const el=document.getElementById('dbInput');const dbUrl=normalizeDb(el?el.value:'');
  if(!dbUrl){setSyncStat('err','Вставь ссылку на базу (Database URL) из Firebase');return}
  setSyncStat('wait','включаю…');
  const prev={...sync};sync.dbUrl=dbUrl;sync.id=genId();localUpdatedAt=Date.now();
  try{const r=await fetch(dataUrl(),{method:'PUT',body:JSON.stringify({tasks,cats,updatedAt:localUpdatedAt})});
    if(!r.ok)throw 0;saveSync();renderSync();render();
  }catch(e){sync=prev;setSyncStat('err','Не удалось записать в базу. Проверь ссылку и что правила базы открыты (см. шаг с правилами).')}
}
async function syncJoin(code){
  code=(code||'').trim();if(!code)return;
  const i=code.lastIndexOf('|');if(i<0){setSyncStat('err','Похоже, это не код подключения. Скопируй его целиком с первого устройства.');return}
  const dbUrl=normalizeDb(code.slice(0,i));const id=code.slice(i+1).trim();
  if(!dbUrl||!id){setSyncStat('err','Код неполный. Скопируй его целиком.');return}
  setSyncStat('wait','подключаюсь…');
  const to={dbUrl,id};
  try{
    const d=await fetchList(to);
    const theirs=new Set(((d&&d.tasks)||[]).map(t=>t.id));
    const mineOnly=tasks.filter(t=>!theirs.has(t.id)).length;
    if(d&&theirs.size&&mineOnly){askJoin(to,d);return}        // два разных списка — решает Карина
    await finishJoin(to,theirs.size||!tasks.length?'cloud':'mine');
  }catch(e){setSyncStat('err','Подключиться не вышло. Проверь код и правила базы.')}
}
async function fetchList(to){
  const r=await fetch(to.dbUrl+'/lists/'+to.id+'.json');if(!r.ok)throw 0;return r.json();
}
// Объединить два списка: ничего не выбрасываем, одинаковые активные дела не двоим
function mergeLists(mine,cloud){
  const norm=x=>String(x||'').trim().toLowerCase().replace(/\s+/g,' ');
  const outCats=(cloud.cats||[]).map(c=>({...c})),map={};
  for(const c of mine.cats||[]){
    let k=outCats.find(x=>x.id===c.id)||outCats.find(x=>norm(x.name)===norm(c.name));
    if(!k){k={...c};outCats.push(k)}
    map[c.id]=k.id;
  }
  const order=(mine.cats||[]).map(c=>map[c.id]);             // порядок категорий — как на этом устройстве
  const pos=c=>{const i=order.indexOf(c.id);return i<0?order.length:i};
  outCats.sort((a,b)=>pos(a)-pos(b));
  const outTasks=(cloud.tasks||[]).map(t=>({...t})),ids=new Set(outTasks.map(t=>t.id)),add=[];
  for(const t of mine.tasks||[]){
    if(ids.has(t.id))continue;
    const cat=t.cat?map[t.cat]||null:null;
    const same=!t.done&&outTasks.find(x=>!x.done&&norm(x.text)===norm(t.text)&&(x.cat||null)===cat);
    if(same){                                                // то же дело: дополняем, второе не заводим
      same.important=!!(same.important||t.important);
      if(!same.note)same.note=t.note||'';
      if(t.today)same.today=t.today;
      if(!same.recurring&&t.recurring){same.recurring=true;same.cadence=t.cadence||null;same.wakeAt=t.wakeAt||null}
      continue;
    }
    add.push({...t,cat});
  }
  return{tasks:[...add,...outTasks],cats:outCats};
}
async function finishJoin(to,mode){
  const d=await fetchList(to)||{};                           // свежая копия: пока выбирали, могла измениться
  const mine={tasks,cats,updatedAt:localUpdatedAt};
  if(tasks.length)try{localStorage.setItem('todos:backup',JSON.stringify({at:Date.now(),mine,cloud:d}))}catch(e){}
  let next;
  if(mode==='cloud')next={tasks:d.tasks||[],cats:d.cats||[],updatedAt:d.updatedAt||Date.now()};
  else{
    next={...(mode==='merge'?mergeLists(mine,d):{tasks,cats}),updatedAt:Date.now()};
    const r=await fetch(to.dbUrl+'/lists/'+to.id+'.json',{method:'PUT',body:JSON.stringify(next)});
    if(!r.ok)throw 0;                                        // не записалось — на устройстве всё как было
  }
  clearTimeout(pushTimer);
  tasks=next.tasks;cats=next.cats;localUpdatedAt=next.updatedAt;selectedCat=null;
  await store.set(KEY,JSON.stringify(next));
  sync={...to};saveSync();renderSync();render();
  toast('Синхронизация включена ✓');pullInbox();
}
function askJoin(to,d){
  const w=document.getElementById('joinWrap');if(!w)return;
  const n=l=>{const k=(l||[]).filter(t=>!t.done).length;return k+' '+plural(k,'дело','дела','дел')};
  w.style.display='block';
  w.innerHTML='<p><b>Здесь и в общем списке разные дела.</b><br>На этом устройстве: '+n(tasks)+'. В общем списке: '+n(d.tasks)+'.</p>'+
    '<div class="btnrow"><button class="primary" data-m="merge">Объединить, ничего не терять</button>'+
    '<button class="ghost" data-m="mine">Оставить только дела отсюда</button>'+
    '<button class="ghost" data-m="cloud">Взять только общий список</button></div>';
  setSyncStat('wait','Пока ничего не изменено, выбери вариант');
  let armed=null;
  w.querySelectorAll('[data-m]').forEach(b=>b.onclick=async()=>{
    const m=b.dataset.m;
    if(m!=='merge'&&armed!==m){                              // часть дел пропадёт — переспросить
      armed=m;b.textContent=m==='mine'?'Точно? Общий список заменится везде':'Точно? Дела с этого устройства пропадут';return}
    w.querySelectorAll('button').forEach(x=>x.disabled=true);setSyncStat('wait','подключаюсь…');
    try{await finishJoin(to,m)}
    catch(e){w.querySelectorAll('button').forEach(x=>x.disabled=false);
      setSyncStat('err','Не вышло, дела на этом устройстве не тронуты. Проверь интернет и нажми ещё раз.')}
  });
}
function syncOff(){sync={dbUrl:null,id:null};saveSync();renderSync();render()}
function copyText(t,okmsg){if(navigator.clipboard)navigator.clipboard.writeText(t).then(()=>setSyncStat('ok',okmsg),()=>setSyncStat('err','не удалось скопировать — выдели и скопируй вручную'))}
function copyCode(){copyText(shareCode(),'код подключения скопирован')}
function exportCode(){copyText(JSON.stringify({tasks,cats,updatedAt:localUpdatedAt}),'код списка скопирован — вставь его на другом устройстве')}
async function importCode(text){
  try{const d=JSON.parse((text||'').trim());
    if(!d||!Array.isArray(d.tasks))throw 0;
    tasks=d.tasks;cats=d.cats||[];localUpdatedAt=Date.now();
    await store.set(KEY,JSON.stringify({tasks,cats,updatedAt:localUpdatedAt}));
    schedulePush();render();setSyncStat('ok','список загружен ✓');
  }catch(e){setSyncStat('err','Код не распознан. Скопируй его целиком и попробуй снова.')}
}

function renderSync(){
  const btn=document.getElementById('syncBtn');if(btn)btn.classList.toggle('on',connected());
  const p=document.getElementById('syncPanel');if(!p||p.style.display==='none')return;
  let auto;
  if(connected()){
    auto='<h4>Живая синхронизация включена ✓</h4>'+
      '<p>На втором устройстве открой сайт → ☁︎ → «Второе устройство — по коду» и вставь этот код:</p>'+
      '<div class="codebox"><code id="syncCode"></code><button id="copyCode">копировать</button></div>'+
      '<div class="btnrow"><button class="ghost" id="syncOff">Отключить</button></div>';
  }else{
    auto='<h4>Живая синхронизация (Firebase)</h4>'+
      '<p><b>Первое устройство:</b> вставь ссылку на базу из Firebase (Database URL) и нажми «Включить».</p>'+
      '<input id="dbInput" placeholder="https://...firebasedatabase.app" autocomplete="off">'+
      '<div class="btnrow"><button class="primary" id="syncCreate">Включить</button>'+
      '<button class="ghost" id="syncJoinToggle">Второе устройство — по коду</button></div>'+
      '<div id="joinWrap" style="display:none;margin-top:12px"><input id="joinInput" placeholder="Вставь код подключения" autocomplete="off"><button class="primary" id="syncJoin">Подключить</button></div>';
  }
  const manual='<hr style="border:0;border-top:1px solid var(--line);margin:16px 0">'+
    '<h4>Перенос по коду — запасной способ</h4>'+
    '<p>Работает всегда, без интернета: скопируй код списка на одном устройстве, вставь на другом.</p>'+
    '<div class="btnrow"><button class="ghost" id="expBtn">Скопировать код списка</button>'+
    '<button class="ghost" id="impToggle">Вставить код списка</button></div>'+
    '<div id="impWrap" style="display:none;margin-top:12px"><textarea id="impInput" placeholder="Вставь сюда код списка с другого устройства" style="width:100%;min-height:80px;border:1px solid var(--line);border-radius:10px;padding:9px 11px;font-family:inherit;font-size:.85rem;outline:0;resize:vertical;box-sizing:border-box"></textarea><button class="primary" id="impBtn" style="margin-top:8px">Загрузить</button></div>';
  p.innerHTML='<div class="syncpanel">'+auto+manual+
    '<div class="syncstat '+(connected()?'ok':'wait')+'" id="syncStat">'+(connected()?'✓ синхронизировано':'')+'</div>'+
    '<div class="note-small">Код — ключ к твоему списку, не публикуй его. На каждом устройстве остаётся локальная копия, так что данные не потеряются.</div></div>';
  if(connected()){
    document.getElementById('syncCode').textContent=shareCode();
    document.getElementById('copyCode').onclick=copyCode;
    document.getElementById('syncOff').onclick=syncOff;
  }else{
    document.getElementById('syncCreate').onclick=syncCreate;
    document.getElementById('syncJoinToggle').onclick=()=>{const w=document.getElementById('joinWrap');w.style.display=w.style.display==='none'?'block':'none';if(w.style.display==='block')document.getElementById('joinInput').focus()};
    document.getElementById('syncJoin').onclick=()=>syncJoin(document.getElementById('joinInput').value);
  }
  document.getElementById('expBtn').onclick=exportCode;
  document.getElementById('impToggle').onclick=()=>{const w=document.getElementById('impWrap');w.style.display=w.style.display==='none'?'block':'none';if(w.style.display==='block')document.getElementById('impInput').focus()};
  document.getElementById('impBtn').onclick=()=>importCode(document.getElementById('impInput').value);
}
let localUpdatedAt=0;
async function load(){
  loadSync();
  try{const v=await store.get(KEY);
    if(v){const d=JSON.parse(v);
      if(Array.isArray(d)){tasks=d;cats=[]}else{tasks=d.tasks||[];cats=d.cats||[];localUpdatedAt=d.updatedAt||0}}
  }catch(e){tasks=[];cats=[]}
  const hasToday=tasks.some(t=>isActive(t)&&isToday(t));
  filter=hasToday?'today':'active';
  document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('on',x.dataset.f===filter));
  render();renderSync();
  if(connected())pullCloud();
}
async function save(){
  localUpdatedAt=Date.now();
  await store.set(KEY,JSON.stringify({tasks,cats,updatedAt:localUpdatedAt}));
  schedulePush();
}

function catOf(id){return cats.find(c=>c.id===id)}
function newId(){return Date.now()+''+Math.random().toString(36).slice(2,6)}

function addTask(text){text=text.trim();if(!text)return;
  tasks.unshift({id:newId(),text,note:'',done:false,important:false,cat:selectedCat,
    recurring:false,cadence:null,wakeAt:null,created:Date.now(),completed:null});
  save();render()}

function completeTask(t){
  t.done=true;t.completed=Date.now();
  if(t.recurring){                       // вернуть свежую копию
    tasks.unshift({id:newId(),text:t.text,note:t.note,done:false,important:t.important,
      cat:t.cat,recurring:true,cadence:t.cadence,wakeAt:wakeFrom(t.cadence),
      created:Date.now(),completed:null});
  }
}
function toggle(id){const t=tasks.find(x=>x.id===id);if(!t)return;
  if(!t.done)completeTask(t);
  else{t.done=false;t.completed=null}
  save();render()}

function awaken(id){const t=tasks.find(x=>x.id===id);if(t){t.wakeAt=Date.now();save();render()}}
function star(id){const t=tasks.find(x=>x.id===id);if(t){t.important=!t.important;save();render()}}
function remove(id){tasks=tasks.filter(x=>x.id!==id);save();render()}
function clearDone(){tasks=tasks.filter(x=>!x.done);save();render()}

function addCat(name){name=name.trim();if(!name)return;
  const c={id:'c'+Date.now(),name,color:PALETTE[cats.length%PALETTE.length]};
  cats.push(c);selectedCat=c.id;save();render()}
function renameCat(id,name){const c=catOf(id);if(c&&name.trim()){c.name=name.trim();save();render()}}
function deleteCat(id){tasks.forEach(t=>{if(t.cat===id)t.cat=null});
  cats=cats.filter(c=>c.id!==id);if(selectedCat===id)selectedCat=null;save();render()}

function base(){return selectedCat?tasks.filter(t=>t.cat===selectedCat):tasks}
function visible(){const b=base();
  if(filter==='today')return b.filter(t=>isActive(t)&&isToday(t)).sort((a,c)=>(c.important?1:0)-(a.important?1:0));
  if(filter==='done')return b.filter(t=>t.done);
  if(filter==='important')return b.filter(t=>isActive(t)&&t.important);
  if(filter==='recurring')return b.filter(t=>!t.done&&t.recurring)
    .sort((a,c)=>(isDormant(a)?1:0)-(isDormant(c)?1:0));
  return b.filter(isActive).sort((a,c)=>(c.important?1:0)-(a.important?1:0));}

// ===== Перетаскивание категорий =====
// Мышь: просто потянуть. Палец: подержать и потянуть (обычный свайп листает ряд).
let chipDrag=null,chipClickOff=false;
function chipPress(ev,chip){
  if(ev.button||chipDrag)return;
  const touch=ev.pointerType!=='mouse',box=$('#chips');
  const d=chipDrag={chip,on:false,x:ev.clientX,tx:0,raf:0};
  const maxScroll=box.scrollWidth-box.clientWidth;   // сдвинутая кнопка растягивает ряд, дальше конца не листаем
  const x0=ev.clientX,y0=ev.clientY,pid=ev.pointerId;
  const grab=x0-chip.getBoundingClientRect().left;
  const begin=()=>{if(!chip.isConnected){end(false);return}d.on=true;chip.classList.add('drag');if(touch&&navigator.vibrate)navigator.vibrate(15);tick()};
  const isCat=el=>el&&el.dataset.cat;
  const mid=el=>{const r=el.getBoundingClientRect();return r.left+r.width/2};
  const place=()=>{
    const left=d.x-grab,center=left+chip.offsetWidth/2;
    // двигаем соседей, а не саму кнопку: так палец её не «теряет»
    while(isCat(chip.previousElementSibling)&&center<mid(chip.previousElementSibling))chip.after(chip.previousElementSibling);
    while(isCat(chip.nextElementSibling)&&center>mid(chip.nextElementSibling))chip.before(chip.nextElementSibling);
    d.tx=left-(chip.getBoundingClientRect().left-d.tx);
    chip.style.transform='translateX('+d.tx+'px)';
  };
  const tick=()=>{                               // у края ряд сам прокручивается
    const r=box.getBoundingClientRect();
    if(d.x<r.left+36)box.scrollLeft-=6;else if(d.x>r.right-36)box.scrollLeft=Math.min(maxScroll,box.scrollLeft+6);
    place();d.raf=requestAnimationFrame(tick);
  };
  const timer=touch?setTimeout(begin,350):0;
  const end=keep=>{
    clearTimeout(timer);cancelAnimationFrame(d.raf);
    document.removeEventListener('pointermove',move);document.removeEventListener('pointerup',up);
    document.removeEventListener('pointercancel',cancel);
    chipDrag=null;if(!d.on)return;
    chipClickOff=true;setTimeout(()=>{chipClickOff=false},50);   // чтобы отпускание не сработало как нажатие
    if(keep){
      place();
      const ids=[...box.querySelectorAll('[data-cat]')].map(el=>el.dataset.cat);
      const pos=c=>{const i=ids.indexOf(c.id);return i<0?ids.length:i};
      const before=cats.map(c=>c.id).join();
      cats.sort((a,b)=>pos(a)-pos(b));
      if(cats.map(c=>c.id).join()!==before)save();
    }
    const sl=box.scrollLeft;render();box.scrollLeft=sl;
  };
  const move=e=>{if(e.pointerId!==pid)return;d.x=e.clientX;
    if(d.on)return;
    const far=Math.hypot(e.clientX-x0,e.clientY-y0);
    if(touch){if(far>10)end(false)}else if(far>6)begin()};
  const up=e=>{if(e.pointerId===pid)end(true)};
  const cancel=e=>{if(e.pointerId===pid)end(false)};
  document.addEventListener('pointermove',move);document.addEventListener('pointerup',up);
  document.addEventListener('pointercancel',cancel);
}
$('#chips').addEventListener('touchmove',e=>{if(chipDrag&&chipDrag.on)e.preventDefault()},{passive:false});
$('#chips').addEventListener('contextmenu',e=>{if(chipDrag)e.preventDefault()});
$('#chips').addEventListener('click',e=>{if(chipClickOff){e.stopPropagation();e.preventDefault()}},true);

function renderChips(){
  if(chipDrag&&chipDrag.on)return;               // не перерисовывать ряд под пальцем
  const box=$('#chips');box.innerHTML='';
  const all=document.createElement('button');
  all.className='chip'+(selectedCat===null?' on':'');all.textContent='Все';
  if(selectedCat===null)all.style.background=soft('#5B8C6E',.12);
  all.onclick=()=>{selectedCat=null;render()};box.appendChild(all);
  cats.forEach(c=>{
    const chip=document.createElement('button');
    chip.className='chip'+(selectedCat===c.id?' on':'');chip.title='Нажми — выбрать · ещё раз — изменить или удалить · потяни — переставить';
    chip.dataset.cat=c.id;chip.onpointerdown=e=>chipPress(e,chip);
    chip.innerHTML='<span class="dot" style="background:'+c.color+'"></span>'+escapeHtml(c.name);
    if(selectedCat===c.id){chip.style.background=soft(c.color,.14);chip.style.borderColor=soft(c.color,.35)}
    chip.onclick=()=>{if(selectedCat===c.id){editCat(chip,c)}else{selectedCat=c.id;render()}};
    box.appendChild(chip);
  });
  const add=document.createElement('button');
  add.className='chip addcat';add.textContent='+ категория';add.onclick=()=>newCat(add);
  box.appendChild(add);
}
function newCat(btn){
  const ed=document.createElement('div');ed.className='catedit';
  const i=document.createElement('input');i.placeholder='Название';i.maxLength=24;
  const ok=document.createElement('button');ok.textContent='✓';ok.style.color='var(--sage)';
  ed.append(i,ok);btn.replaceWith(ed);i.focus();
  const done=()=>{if(i.value.trim())addCat(i.value);else render()};
  ok.onclick=done;
  i.addEventListener('keydown',e=>{if(e.key==='Enter')done();if(e.key==='Escape')render()});
  i.addEventListener('blur',()=>setTimeout(()=>{if(document.body.contains(i))done()},120));
}
function editCat(chip,c){
  const ed=document.createElement('div');ed.className='catedit';
  const i=document.createElement('input');i.value=c.name;i.maxLength=24;
  const ok=document.createElement('button');ok.textContent='✓';ok.style.color='var(--sage)';
  const del=document.createElement('button');del.textContent='удалить';del.style.fontSize='.78rem';
  ed.append(i,ok,del);chip.replaceWith(ed);i.focus();i.select();
  ok.onclick=()=>renameCat(c.id,i.value);del.onclick=()=>deleteCat(c.id);
  i.addEventListener('keydown',e=>{if(e.key==='Enter')renameCat(c.id,i.value);if(e.key==='Escape')render()});
  i.addEventListener('blur',()=>setTimeout(()=>{if(document.body.contains(i))renameCat(c.id,i.value)},160));
}

function render(){
  const b=base();
  const active=b.filter(isActive), done=b.filter(t=>t.done);
  $('#greet').textContent=greeting();
  $('#n-today').textContent=b.filter(t=>isActive(t)&&isToday(t)).length||'';
  $('#n-active').textContent=active.length||'';
  $('#n-important').textContent=active.filter(t=>t.important).length||'';
  $('#n-recurring').textContent=b.filter(t=>!t.done&&t.recurring).length||'';
  $('#n-done').textContent=done.length||'';
  $('#syncHint').style.display=!connected()&&tasks.length?'':'none';
  renderChips();

  const doneToday=done.filter(t=>t.completed&&new Date(t.completed).toDateString()===new Date().toDateString()).length;
  const where=selectedCat?' в «'+escapeHtml(catOf(selectedCat).name)+'»':'';
  if(active.length===0&&done.length===0)
    $('#sub').innerHTML=selectedCat?'Здесь пока пусто'+where+'.':'Здесь пока пусто. Запиши первое дело — и оно больше не вертится в голове.';
  else if(active.length===0)$('#sub').innerHTML='Все дела закрыты'+where+'. Можно выдохнуть 🍃';
  else $('#sub').innerHTML='Активных дел'+where+': <b>'+active.length+'</b>'+(doneToday?' · сегодня сделано: '+doneToday:'');

  const items=visible(), list=$('#list');list.innerHTML='';
  if(items.length===0){
    const msgs={active:['🌿','Активных дел нет. Отдыхай или добавь новое.'],
      today:['☀️','На сегодня пока ничего не выбрано. Жми ☀️ у дел, которые хочешь сделать именно сегодня.'],
      important:['⭐','Тут будут дела, которые ты отметишь как важные.'],
      recurring:['🔁','Регулярных дел пока нет. Нажми на любое дело и включи «Повторять».'],
      done:['✨','Выполненные дела появятся здесь.']};
    const[em,p]=msgs[filter];
    list.innerHTML='<div class="empty"><div class="em">'+em+'</div><p>'+p+'</p></div>';
  }else items.forEach(t=>list.appendChild(row(t)));

  $('#footer').style.display=(filter==='done'&&done.length)?'flex':'none';
  if(done.length)$('#progress').textContent='Выполнено '+done.length;
}

function row(t){
  const dormant=isDormant(t);
  const li=document.createElement('li');
  li.className='task'+(t.done?' done':'')+(t.important&&!t.done&&!dormant?' imp':'')+(dormant?' sleep':'')+(freshIds.has(t.id)?' fresh':'');

  // левая иконка
  if(dormant){const m=document.createElement('div');m.className='moon';m.textContent='💤';li.appendChild(m)}
  else{
    const check=document.createElement('button');check.className='check';check.title='Отметить выполненным';
    check.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
    check.onclick=()=>toggle(t.id);li.appendChild(check);
  }

  const body=document.createElement('div');body.className='body';
  const txt=document.createElement('div');txt.className='txt';txt.textContent=t.text;
  txt.title='Нажми, чтобы изменить';txt.onclick=()=>edit(li,t);body.appendChild(txt);
  if(t.note){const n=document.createElement('div');n.className='note';n.textContent=t.note;body.appendChild(n)}

  const meta=document.createElement('div');meta.className='meta';
  const c=catOf(t.cat);
  if(c&&selectedCat===null){const tag=document.createElement('span');tag.className='tag';
    tag.innerHTML='<span class="dot" style="background:'+c.color+'"></span>'+escapeHtml(c.name);meta.appendChild(tag)}
  if(t.recurring&&!t.done&&!dormant){const r=document.createElement('span');r.className='rep';
    r.textContent='🔁 '+(CAD[t.cadence]?CAD[t.cadence].badge:'повторяется');meta.appendChild(r)}
  if(dormant){const s=document.createElement('span');s.className='sleeptxt';
    s.textContent='вернётся '+relDays(t.wakeAt);meta.appendChild(s)}
  if(isToday(t)&&!t.done&&!dormant&&filter!=='today'){const td=document.createElement('span');
    td.className='rep';td.style.color='#B8862A';td.style.background='#FBF1DC';td.textContent='☀️ сегодня';meta.appendChild(td)}
  if(meta.children.length)body.appendChild(meta);

  const acts=document.createElement('div');acts.className='acts';
  if(dormant){
    const back=document.createElement('button');back.className='linkbtn';back.textContent='вернуть сейчас';
    back.onclick=()=>awaken(t.id);acts.appendChild(back);
  }else if(!t.done){
    const sun=document.createElement('button');sun.className='iconbtn sun'+(isToday(t)?' on':'');
    sun.title=isToday(t)?'Убрать из «Сегодня»':'Сделать сегодня';sun.textContent='☀';
    sun.onclick=()=>toggleToday(t.id);acts.appendChild(sun);
    const s=document.createElement('button');s.className='iconbtn star'+(t.important?' on':'');
    s.title='Отметить важным';s.textContent=t.important?'★':'☆';s.onclick=()=>star(t.id);acts.appendChild(s);
  }
  const d=document.createElement('button');d.className='iconbtn';
  d.title=t.recurring&&!t.done?'Прекратить повторять':'Удалить';d.textContent='✕';d.onclick=()=>remove(t.id);
  acts.appendChild(d);

  li.append(body,acts);return li;
}

function edit(li,t){
  const body=li.querySelector('.body');body.innerHTML='';
  const box=document.createElement('div');box.className='editing';
  const i1=document.createElement('input');i1.value=t.text;i1.maxLength=200;
  const i2=document.createElement('input');i2.className='small';i2.value=t.note||'';i2.placeholder='Заметка (необязательно)';i2.maxLength=120;
  const sel=document.createElement('select');sel.className='small';
  sel.innerHTML='<option value="">Без категории</option>'+cats.map(c=>'<option value="'+c.id+'"'+(t.cat===c.id?' selected':'')+'>'+escapeHtml(c.name)+'</option>').join('');

  const reprow=document.createElement('div');reprow.className='reprow';
  const lab=document.createElement('label');
  const cb=document.createElement('input');cb.type='checkbox';cb.checked=!!t.recurring;
  lab.append(cb,document.createTextNode('🔁 Повторять'));
  const cad=document.createElement('select');cad.className='small';
  cad.innerHTML=Object.keys(CAD).map(k=>'<option value="'+k+'"'+((t.cadence||'now')===k?' selected':'')+'>'+CAD[k].sel+'</option>').join('');
  cad.style.display=cb.checked?'':'none';
  cb.onchange=()=>cad.style.display=cb.checked?'':'none';
  reprow.append(lab,cad);

  box.append(i1,i2,sel,reprow);body.appendChild(box);i1.focus();i1.select();
  const done=()=>{
    t.text=i1.value.trim()||t.text;t.note=i2.value.trim();t.cat=sel.value||null;
    const wasRec=t.recurring;t.recurring=cb.checked;
    t.cadence=cb.checked?cad.value:null;
    if(!cb.checked)t.wakeAt=null;
    if(cb.checked&&!wasRec)t.wakeAt=null;     // только что включили — пусть будет активной
    save();render();
  };
  i1.addEventListener('keydown',e=>{if(e.key==='Enter')i2.focus();if(e.key==='Escape')render()});
  i2.addEventListener('keydown',e=>{if(e.key==='Enter')done();if(e.key==='Escape')render()});
  box.addEventListener('focusout',e=>{if(!box.contains(e.relatedTarget))done()});
}

function findOrCreateCat(name){
  name=(name||'').trim();if(!name)return null;
  let c=cats.find(x=>x.name.toLowerCase()===name.toLowerCase());
  if(!c){c={id:'c'+Date.now()+Math.random().toString(36).slice(2,5),name,
    color:PALETTE[cats.length%PALETTE.length]};cats.push(c)}
  return c.id;
}
// ===== Разбор строки «текст | категория | флаги // заметка» =====
// Флаги: ! важное · ☀ сегодня · 🔁день 🔁неск 🔁неделя 🔁2недели 🔁сразу.
// Флаги можно писать и в конце текста или категории (старый формат «текст ! | кат», «текст | кат !»).
const REP_WORDS={
  '':'now','сразу':'now','снова':'now',
  'день':'daily','каждыйдень':'daily','ежедневно':'daily',
  'неск':'semiweekly','несколько':'semiweekly',
  'неделя':'weekly','неделю':'weekly','нед':'weekly',
  '2недели':'biweekly','2нед':'biweekly','двенедели':'biweekly'
};
function flagOf(tok){
  if(/^!+$/.test(tok))return{important:true};
  if(/^☀️?$/u.test(tok))return{today:true};
  const m=tok.match(/^🔁️?(.*)$/u);
  if(m){const w=m[1].toLowerCase().replace(/[\s\-–.]/g,'');if(w in REP_WORDS)return{cadence:REP_WORDS[w]}}
  return null;
}
// Срезает флаги с конца строки (или отовсюду, если all), складывает их в flags; возвращает остаток
function stripFlags(s,flags,all){
  const toks=s.trim().split(/\s+/).filter(Boolean);
  if(all){const rest=[];for(const t of toks){const f=flagOf(t);if(f)Object.assign(flags,f);else rest.push(t)}return rest.join(' ')}
  while(toks.length){const f=flagOf(toks[toks.length-1]);if(!f)break;Object.assign(flags,f);toks.pop()}
  // «текст!» слитно — тоже важное
  const last=toks.length-1;
  if(last>=0&&/[^!]!+$/.test(toks[last])){flags.important=true;toks[last]=toks[last].replace(/!+$/,'')}
  return toks.join(' ');
}
function parseLine(raw){
  let s=(raw||'').trim();
  s=s.replace(/^[\-\*•·•●]+\s*/,'').replace(/^\d+[.)]\s+/,'').replace(/^\[[ xX]?\]\s*/,'').trim(); // маркеры списка
  if(!s)return null;
  let note='';
  const np=s.indexOf('//');
  if(np>-1){note=s.slice(np+2).trim();s=s.slice(0,np).trim()}
  const parts=s.split('|');
  const flags={};
  if(parts.length>2)stripFlags(parts.slice(2).join(' '),flags,true);
  const catName=parts.length>1?stripFlags(parts[1],flags):'';
  const text=stripFlags(parts[0],flags);
  if(!text)return null;
  return{text,catName,note,important:!!flags.important,today:!!flags.today,cadence:flags.cadence||null};
}
// ===== Вставка из Claude: весь ответ → строки → превью карточек =====
// Если в тексте есть блок ```, берём только его строки (пояснения Claude вокруг — мимо).
// Без блока: все строки, кроме заголовков и фраз вроде «Вот твои дела:». Лишнее видно в превью.
function extractLines(text){
  const lines=(text||'').split(/\r?\n/);
  const inBlock=[];let open=false,hasBlock=false;
  for(const l of lines){
    if(/^\s*```/.test(l)){open=!open;hasBlock=true;continue}
    if(open)inBlock.push(l);
  }
  let cand=(hasBlock?inBlock:lines).map(l=>l.trim()).filter(Boolean);
  if(!hasBlock)cand=cand.filter(l=>!/^#/.test(l)&&!/:\s*$/.test(l));
  return cand;
}
let draft=[];
function parseDraft(text){
  draft=[];
  for(const l of extractLines(text)){
    const p=parseLine(l);if(!p)continue;
    let cat=selectedCat;
    if(p.catName){const c=cats.find(x=>x.name.toLowerCase()===p.catName.toLowerCase());cat=c?c.id:'new:'+p.catName}
    draft.push({text:p.text,note:p.note,cat,important:p.important,today:p.today,cadence:p.cadence});
  }
  renderDraft();
}
function plural(n,a,b,c){const m=n%10,h=n%100;return m===1&&h!==11?a:(m>=2&&m<=4&&(h<10||h>=20)?b:c)}
const CAD_SHORT={now:'сразу',daily:'день',semiweekly:'неск.',weekly:'неделя',biweekly:'2 недели'};
function renderDraft(){
  const box=$('#draft');box.innerHTML='';
  const newNames=[...new Set(draft.filter(d=>d.cat&&d.cat.startsWith('new:')).map(d=>d.cat))];
  draft.forEach((d,i)=>{
    const card=document.createElement('div');card.className='dcard'+(d.important?' imp':'');
    const t=document.createElement('input');t.className='dtext';t.value=d.text;t.maxLength=200;
    t.oninput=()=>{d.text=t.value};
    const n=document.createElement('input');n.className='dnote';n.value=d.note;n.placeholder='заметка';n.maxLength=120;
    n.oninput=()=>{d.note=n.value};
    const row=document.createElement('div');row.className='drow';
    const sel=document.createElement('select');
    sel.innerHTML='<option value="">без категории</option>'+
      cats.map(c=>'<option value="'+c.id+'">'+escapeHtml(c.name)+'</option>').join('')+
      newNames.map(v=>'<option value="'+escapeHtml(v)+'">＋ '+escapeHtml(v.slice(4))+'</option>').join('');
    sel.value=d.cat||'';sel.onchange=()=>{d.cat=sel.value||null;renderDraft()};
    const c=d.cat&&!d.cat.startsWith('new:')?catOf(d.cat):null;
    if(c)sel.style.borderColor=soft(c.color,.6);
    const star=document.createElement('button');star.className='dflag'+(d.important?' on star':'');star.textContent=d.important?'★':'☆';
    star.title='Важное';star.onclick=()=>{d.important=!d.important;renderDraft()};
    const sun=document.createElement('button');sun.className='dflag'+(d.today?' on sun':'');sun.textContent='☀';
    sun.title='На сегодня';sun.onclick=()=>{d.today=!d.today;renderDraft()};
    const rep=document.createElement('select');rep.className='drep'+(d.cadence?' on':'');rep.title='Повторять';
    rep.innerHTML='<option value="">🔁</option>'+Object.keys(CAD_SHORT).map(k=>'<option value="'+k+'">🔁 '+CAD_SHORT[k]+'</option>').join('');
    rep.value=d.cadence||'';rep.onchange=()=>{d.cadence=rep.value||null;renderDraft()};
    const del=document.createElement('button');del.className='dflag del';del.textContent='✕';del.title='Не добавлять';
    del.onclick=()=>{draft.splice(i,1);renderDraft()};
    row.append(sel,star,sun,rep,del);
    card.append(t,n,row);box.appendChild(card);
  });
  const btn=$('#bulkAdd');
  btn.disabled=!draft.length;
  $('#bulkPanel').classList.toggle('ready',!!draft.length);
  btn.textContent=draft.length?'Добавить '+draft.length+' '+plural(draft.length,'дело','дела','дел'):'Добавить';
  const ta=$('#bulkText');
  $('#draftHint').textContent=(ta.value.trim()&&!draft.length)?'Не нашла здесь дел. Одно дело в строке: текст | категория | флаги':'';
}
function setFilter(f){filter=f;document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('on',x.dataset.f===f))}
function addDraft(){
  let added=0;const ids=[];
  for(const d of [...draft].reverse()){   // unshift переворачивает — так сверху окажется первое дело из списка
    const text=(d.text||'').trim();if(!text)continue;
    const cat=d.cat&&d.cat.startsWith('new:')?findOrCreateCat(d.cat.slice(4)):(d.cat||null);
    const id=newId();ids.push(id);
    tasks.unshift({id,text,note:(d.note||'').trim(),done:false,important:!!d.important,cat,
      recurring:!!d.cadence,cadence:d.cadence||null,wakeAt:null,today:d.today?todayKey():null,
      created:Date.now(),completed:null});
    added++;
  }
  if(added){
    // показать добавленное: если на текущей вкладке видно не всё, открыть «Все»
    const seen=new Set(visible().map(t=>t.id));
    if(!ids.every(id=>seen.has(id))){selectedCat=null;setFilter('active')}
    ids.forEach(id=>freshIds.add(id));setTimeout(()=>ids.forEach(id=>freshIds.delete(id)),4000);
    save();render();
  }
  return added;
}
let toastTimer=null;
function toast(msg){const el=$('#toast');el.textContent=msg;el.classList.add('show');
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove('show'),2600)}

function closePaste(){draft=[];$('#bulkText').value='';renderDraft();
  $('#bulkPanel').style.display='none';$('#bulkToggle').textContent='📋 Вставить из Claude'}
$('#bulkToggle').onclick=()=>{
  const p=$('#bulkPanel');
  if(p.style.display!=='none'){          // свернуть — не значит выбросить: стирает только «отмена»
    if(!draft.length){closePaste();return}
    p.style.display='none';
    $('#bulkToggle').textContent='📋 Вставить из Claude · ещё не добавлено: '+draft.length;return;
  }
  p.style.display='block';$('#bulkToggle').textContent='⌃ свернуть';if(!draft.length)$('#bulkText').focus();
};
let parseTimer=null;
$('#bulkText').addEventListener('input',()=>{clearTimeout(parseTimer);parseTimer=setTimeout(()=>parseDraft($('#bulkText').value),200)});
$('#bulkText').addEventListener('paste',()=>setTimeout(()=>parseDraft($('#bulkText').value),0));
if(navigator.clipboard&&navigator.clipboard.readText){
  $('#pasteBtn').onclick=async()=>{
    try{const t=await navigator.clipboard.readText();if(t){$('#bulkText').value=t;parseDraft(t)}}
    catch(e){$('#bulkText').focus();toast('Не дали доступ к буферу — вставь вручную')}
  };
}else $('#pasteBtn').style.display='none';
$('#bulkCancel').onclick=closePaste;
$('#bulkAdd').onclick=()=>{const n=addDraft();closePaste();window.scrollTo(0,0);if(n)toast('Добавлено '+n+' '+plural(n,'дело','дела','дел')+' ✓')};

$('#add').onclick=()=>{const i=$('#newtask');addTask(i.value);i.value='';i.focus()};
$('#newtask').addEventListener('keydown',e=>{if(e.key==='Enter'){addTask(e.target.value);e.target.value=''}});
$('#clear').onclick=clearDone;
document.querySelectorAll('.tab').forEach(b=>b.onclick=()=>{
  filter=b.dataset.f;document.querySelectorAll('.tab').forEach(x=>x.classList.remove('on'));
  b.classList.add('on');render();
});

$('#syncHint').onclick=()=>{
  $('#syncPanel').style.display='block';renderSync();
  const w=$('#joinWrap');if(w){w.style.display='block';$('#joinInput').focus()}
};
$('#syncBtn').onclick=()=>{
  const p=$('#syncPanel');const open=p.style.display!=='none';
  p.style.display=open?'none':'block';
  if(!open){renderSync();if(connected())pullCloud()}
};
window.addEventListener('focus',()=>{if(connected())pullCloud()});
setInterval(()=>{if(connected()&&!document.hidden)pullCloud()},25000);


load();
