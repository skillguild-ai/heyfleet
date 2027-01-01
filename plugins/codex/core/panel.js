// The panel of an app, as a page (spec chat-views "The panel of an app" and
// "Where each app shows the choice and the panel"; design.md of the change
// hand-over-jobs-with-trust-per-friend, decisions 18, 26, 40, 43, 44 and 71;
// 2026-12-25).
//
// One MCP App resource, ui://heyfleet/panel.html, drawn below the tool
// open_panel in Codex, GitHub Copilot and Antigravity. Its text is fixed: the
// same on every read, because an app that reads it again and finds a change
// refuses it. What it shows comes only from the page-only tool panel_state,
// asked each time it is drawn, shown again or refreshed, and after each change;
// a change goes through panel_change, which does what `friends` does. The
// panel takes, gives and moves no name; it may free a held non-Orca-home name.
//
// Claude Code draws the same panel with the plugin's mod, in a pane at the
// right (decisions 18 and 70): its tool server lists panel_state and
// panel_change for the mod, and neither open_panel nor the page.

import { readClaudeChat } from './chats.js';
import { SERVER_LOST_LINE, SERVER_LOST_HARNESSES, SERVER_LOST_PATTERN } from './views.js';

export const PANEL_URI = 'ui://heyfleet/panel.html';
export const PANEL_MIME = 'text/html;profile=mcp-app';

// The apps whose plugin offers open_panel and the page. Orca draws its panel
// in its right sidebar. GitHub Copilot was left out from 2026-12-26 and is in
// again since 2026-12-27 (maintainer; decision 76): the loss of its tools after
// an idle unload lies in Copilot itself, with or without the pages.
export const PANEL_HARNESSES = ['codex', 'copilot', 'antigravity'];

// The apps whose panel the plugin's own mod draws: their tool server lists
// the two tools that only a page or a mod calls, panel_state and
// panel_change, for the mod (2026-12-25).
export const PANEL_MOD_HARNESSES = ['claude-code'];

// The switch of the press on a held mailbox row, per app. Codex and Claude
// Code have a candidate means (codex://threads/<chat id>, and
// claude://code/continue?session=<local id>); switched on for Codex after the
// first round of live checks saw it open the right chat (2026-12-26). Orca
// (`orca bot chats open <chat id> --bot <bot id> --focus`) and GitHub Copilot
// (the link ghapp://sessions/<chat id>) switched on after the second round
// saw each press open the chat that holds the name (2026-12-26). Claude Code
// stays off: in the fourth round its pane was drawn, but the mailbox rows were
// drawn as plain text and a press on a held row did nothing, although the
// server gave the link (2026-12-26). Antigravity has no means (decision 44).
// GitHub Copilot's press, seen opening the right chat in the second round,
// was off with its panel from 2026-12-26 and is on again with it since
// 2026-12-27 (maintainer; decision 76).
export const PANEL_PRESS_ON = { codex: true, 'claude-code': false, copilot: true, orca: true };

// Claude Code's press is a link that the app opens itself when the user clicks
// it in the mod's pane, so the plugin starts no program (decision 70). The
// local id is the one that the plugin records for a chat with a name; one
// that is not local_ with letters, digits and dashes gives no link.
const LOCAL_ID = /^local_[A-Za-z0-9-]+$/;
export const CLAUDE_CHAT_LINK = (local) => `claude://code/continue?session=${local}`;

export function claudeChatLink(store, chat) {
  try {
    const local = readClaudeChat(store, chat)?.local;
    return typeof local === 'string' && LOCAL_ID.test(local) ? CLAUDE_CHAT_LINK(local) : null;
  } catch {
    return null;
  }
}

// The link of a held row, per app whose press is a link: (store, chat id) =>
// the link, or null.
export const PANEL_LINKS = { 'claude-code': claudeChatLink };

// The panel tools that the plugin of `harness` lists.
export function panelToolsFor(harness) {
  if (PANEL_HARNESSES.includes(harness)) return PANEL_TOOL_DEFINITIONS;
  if (PANEL_MOD_HARNESSES.includes(harness)) return PANEL_TOOL_DEFINITIONS.filter(({ name }) => name !== 'open_panel');
  return [];
}

const appOnly = { ui: { visibility: ['app'] } };

export const PANEL_TOOL_DEFINITIONS = [
  {
    name: 'open_panel',
    title: 'Heyfleet panel',
    description:
      'Show your user the Heyfleet panel of this app in the chat: who it is and whether it is connected, its address, ' +
      'its friend code, its friends with the setting for their jobs, those who added it, and the mailboxes of this app ' +
      'on this computer. Your user makes changes there. It changes nothing by itself.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri: PANEL_URI },
      'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Heyfleet' },
          { type: 'global', title: 'Heyfleet' },
        ],
      },
    },
  },
  {
    name: 'panel_state',
    description: 'For the page of the Heyfleet panel only: what it shows now.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
    _meta: appOnly,
  },
  {
    name: 'panel_change',
    description: 'For the page of the Heyfleet panel only: a change that the user made there.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'remove', 'jobs', 'open', 'free'], description: 'what the user did' },
        code: { type: 'string', description: 'for add and remove: the whole friend code; for jobs: the friend code of the row shown' },
        address: { type: 'string', description: 'for jobs: the friend, person/machine/app' },
        start: { type: 'string', enum: ['ask', 'at-once'], description: 'for jobs: ask or at-once' },
        mailbox: { type: 'string', description: 'for open: the mailbox, name/chat name; for free: name or name/chat name (default home)' },
        chat: { type: 'string', description: 'for free: the id of the chat shown holding the mailbox' },
      },
      required: ['action'],
    },
    annotations: { readOnlyHint: false },
    _meta: appOnly,
  },
];

export const PANEL_RESOURCE = {
  uri: PANEL_URI,
  name: 'panel',
  mimeType: PANEL_MIME,
  _meta: { ui: { prefersBorder: true } },
};

// The page: Node built-ins on our side, none in the page; it speaks the MCP
// Apps messages (JSON-RPC over postMessage) by hand. All text that comes from
// the state is set as textContent, never as HTML.
const panelPage = (advice) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Heyfleet</title>
<style>
:root{color-scheme:light dark;
--bg:var(--color-background-primary,Canvas);--fg:var(--color-text-primary,CanvasText);
--muted:var(--color-text-secondary,color-mix(in srgb,var(--fg) 62%,transparent));
--line:var(--color-border-primary,color-mix(in srgb,var(--fg) 13%,transparent));
--soft:color-mix(in srgb,var(--fg) 4%,transparent);--soft2:color-mix(in srgb,var(--fg) 8%,transparent);
--ok:#2f9e66;--warn:#b7791f;--danger:#d14343;
--sans:var(--font-sans,system-ui,-apple-system,"Segoe UI",sans-serif);
--mono:var(--font-mono,ui-monospace,"SF Mono",Menlo,Consolas,monospace);
--r:8px;--r-in:6px}
*{box-sizing:border-box}
html{background:var(--bg)}
body{font:13px/1.45 var(--sans);color:var(--fg);background:var(--bg);margin:0;padding:14px;max-width:640px;-webkit-font-smoothing:antialiased}
.mono{font-family:var(--mono);font-size:12px;letter-spacing:.01em}
header{display:flex;align-items:baseline;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;margin:0 0 12px}
h1{font-size:15px;font-weight:600;letter-spacing:-.01em;margin:0}
#connected{font-size:12px;color:var(--muted);display:flex;align-items:baseline;gap:6px;min-width:0;overflow-wrap:anywhere}
#connected::before{content:"";flex:none;width:7px;height:7px;border-radius:50%;background:var(--muted);transform:translateY(-1px)}
#connected.ok::before{background:var(--ok)}#connected.warn{color:var(--warn)}#connected.warn::before{background:var(--warn)}
section{margin:0 0 18px}
h2{font-size:12px;font-weight:600;color:var(--muted);margin:0 0 6px;letter-spacing:.01em}
.card{border:1px solid var(--line);border-radius:var(--r);padding:12px;display:grid;gap:10px}
.label{font-size:12px;color:var(--muted);margin:0 0 3px}
#address{overflow-wrap:anywhere}
.joined{display:flex;gap:6px;min-width:0}
.joined input{flex:1 1 auto;min-width:0}
input{font:inherit;color:inherit;background:var(--soft);border:1px solid var(--line);border-radius:var(--r-in);padding:6px 9px;outline:none;transition:border-color .15s,background .15s}
input:focus{border-color:color-mix(in srgb,var(--fg) 45%,transparent);background:transparent}
input::placeholder{color:var(--muted);font-family:var(--sans)}
#code{text-overflow:ellipsis}
button{font:inherit;color:inherit;cursor:pointer;border-radius:var(--r-in);border:1px solid var(--line);background:var(--soft);padding:5px 11px;transition:background .15s,border-color .15s,color .15s,transform .1s;white-space:nowrap}
button:hover:not(:disabled){background:var(--soft2)}
button:active:not(:disabled){transform:translateY(1px)}
button:disabled{opacity:.5;cursor:default}
button:focus-visible,.fold:focus-visible,input:focus-visible{outline:2px solid color-mix(in srgb,var(--fg) 55%,transparent);outline-offset:1px}
.solid{background:var(--fg);color:var(--bg);border-color:var(--fg);font-weight:500}
.solid:hover:not(:disabled){background:color-mix(in srgb,var(--fg) 85%,var(--bg))}
.quiet{background:transparent;border-color:transparent;color:var(--muted);padding:4px 8px}
.quiet:hover:not(:disabled){color:var(--fg);background:var(--soft)}
.quiet.danger:hover:not(:disabled){color:var(--danger);background:color-mix(in srgb,var(--danger) 10%,transparent)}
ul{list-style:none;padding:0;margin:0}
.list{display:grid;gap:8px}
.list>li{border:1px solid var(--line);border-radius:var(--r);padding:10px 12px;display:grid;gap:6px;min-width:0}
.list>li.empty,.rows>li.empty{border:0;padding:2px 0;color:var(--muted)}
.head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:2px 8px;min-width:0}
.who{font-weight:500;overflow-wrap:anywhere;min-width:0;flex:1 1 9em}
.who .path{color:var(--muted);font-weight:400}
.tag{flex:none;font-size:11px;color:var(--muted);border:1px solid var(--line);border-radius:4px;padding:0 5px;line-height:17px}
.sub{font-size:12px;color:var(--muted);overflow-wrap:anywhere}
.fold{color:var(--muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;border-radius:3px}
.fold.open{white-space:normal;overflow-wrap:anywhere}
.fold.mono{font-size:11px}
.fold.note{white-space:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2}.fold.note.open{display:block}
.jobs{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.jobs .k{font-size:12px;color:var(--muted);margin-right:2px}
.choice{padding:3px 9px;font-size:12px;background:transparent}
.choice.on{border-color:color-mix(in srgb,var(--fg) 55%,transparent);background:var(--soft2);font-weight:500}
.side{flex:none;display:flex;align-items:center;gap:4px;margin:-4px -8px -4px auto}
.added-row{display:flex;align-items:center;gap:10px;min-width:0}
.added-row>div{flex:1 1 auto;min-width:0;display:grid;gap:3px}
.rows{border:1px solid var(--line);border-radius:var(--r);overflow:hidden}
.rows>li{border-top:1px solid var(--line);min-width:0}
.rows>li:first-child{border-top:0}
.rows>li.empty{padding:8px 12px}
.mb-row{display:flex;align-items:center;gap:8px;min-width:0}
.mb-row>.mb{flex:1 1 auto;min-width:0;width:auto}
.mb-row>.quiet{flex:none;margin-right:6px}
.mb{display:grid;gap:2px;padding:8px 12px;width:100%;text-align:left;border:0;border-radius:0;background:transparent;white-space:normal}
button.mb:hover:not(:disabled){background:var(--soft)}
.mb .line{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.mb .name{font-weight:500;overflow-wrap:anywhere}
.mb .title{font-size:13px;overflow-wrap:anywhere}.mb .title.none{color:var(--muted);font-style:italic}
.mb .where{font-size:12px;color:var(--muted);overflow-wrap:anywhere}.mb .where .mono{font-size:11.5px}
.hint{font-size:12px;color:var(--muted);margin:8px 0 0}
footer{display:flex;align-items:center;justify-content:space-between;gap:10px;border-top:1px solid var(--line);padding-top:10px}
#status{font-size:12px;color:var(--muted);min-height:1em;min-width:0;overflow-wrap:anywhere}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
</style></head><body>
<header><h1 id="who">Heyfleet</h1><div id="connected"></div></header>
<section class="card">
<div><div class="label">Address</div><div id="address" class="mono"></div></div>
<div><div class="label">Friend code</div>
<div class="joined"><input id="code" class="mono" readonly aria-label="Friend code"><button id="copy" class="solid" type="button">Copy</button></div></div>
</section>
<section><h2>Add a friend</h2>
<form id="add" class="joined"><input id="add-code" class="mono" placeholder="the whole friend code of the other app" autocomplete="off" aria-label="Add a friend"><button type="submit">Add</button></form>
</section>
<section><h2>Friends</h2><ul id="friends" class="list"></ul></section>
<section><h2>Added you, not added by you yet</h2><ul id="added" class="list"></ul></section>
<section><h2>Mailboxes of this app on this computer</h2><ul id="mailboxes" class="rows"></ul>
<p class="hint">A name moves to another chat when you tell the agent in that chat.</p></section>
<footer><div id="status" aria-live="polite">Loading</div><button id="refresh" class="quiet" type="button">Refresh</button></footer>
<script>
(function(){
const LABELS={codex:'Codex',copilot:'GitHub Copilot',antigravity:'Antigravity','claude-code':'Claude Code',orca:'Orca'};
let n=0;const open=new Map();
const post=m=>parent.postMessage(Object.assign({jsonrpc:'2.0'},m),'*');
const ask=(method,params)=>new Promise((ok,no)=>{const id=++n;open.set(id,{ok,no});post({id,method,params});});
// The app's theme, where it gives one: light or dark, and its style
// variables (MCP Apps host context), at the start and when it changes.
function applyHost(c){const root=document.documentElement;if(!c||!root||!root.style)return;
 if(c.theme==='light'||c.theme==='dark')root.style.colorScheme=c.theme;
 const v=c.styles&&c.styles.variables;
 if(v&&typeof v==='object'&&root.style.setProperty)for(const k of Object.keys(v))if(k.indexOf('--')===0&&typeof v[k]==='string')root.style.setProperty(k,v[k]);}
addEventListener('message',e=>{const m=e.data;if(e.source!==parent||!m||m.jsonrpc!=='2.0')return;
 if(m.method==='ui/notifications/host-context-changed'&&m.id===undefined){applyHost(m.params);return;}
 if(m.method&&m.id!==undefined){post(m.method==='ping'||m.method==='ui/resource-teardown'?{id:m.id,result:{}}:{id:m.id,error:{code:-32601,message:'unknown method'}});return;}
 const w=open.get(m.id);if(!w)return;open.delete(m.id);m.error?w.no(new Error(m.error.message)):w.ok(m.result);});
const $=id=>document.getElementById(id);
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;};
// A long text folded to one line; a click, Enter or Space shows it whole and
// folds it again. A click that ends a text selection changes nothing, so a
// shown code can be selected and copied (2026-12-26).
const attr=(e,k,v)=>{if(e.setAttribute)e.setAttribute(k,v);};
const selected=()=>{try{return typeof getSelection==='function'&&String(getSelection())!=='';}catch{return false;}};
const fold=(text,cls)=>{const e=el('div',text,'fold'+(cls?' '+cls:''));e.title=text;e.tabIndex=0;
 attr(e,'role','button');attr(e,'aria-expanded','false');
 const flip=()=>{const open=e.className.indexOf(' open')<0;e.className=open?e.className+' open':e.className.replace(' open','');attr(e,'aria-expanded',open?'true':'false');size();};
 e.onclick=()=>{if(!selected())flip();};e.onkeydown=k=>{if(k&&(k.key==='Enter'||k.key===' ')){if(k.preventDefault)k.preventDefault();flip();}};return e;};
// An address with its app last and strongest: person/machine/ quiet.
const who=address=>{const e=el('span','','who');if(!address){e.textContent='(no card yet)';return e;}
 const cut=address.lastIndexOf('/');if(cut<0){e.textContent=address;return e;}
 e.append(el('span',address.slice(0,cut+1),'path'),address.slice(cut+1));return e;};
const size=()=>post({method:'ui/notifications/size-changed',params:{width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight}});
const say=t=>{$('status').textContent=t;size();};
const time=ms=>{const d=new Date(ms),p=x=>String(x).padStart(2,'0');return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes());};
const textOf=r=>(r&&r.content||[]).map(c=>c.text||'').join('');
// In Copilot's page, the app's answer that Heyfleet's server is not
// connected, as an error or as a tool error, is shown as SERVER_LOST_LINE
// (core/views.js; 2026-12-27); Refresh and a refresh when shown try again.
const LOST=${advice ? JSON.stringify(SERVER_LOST_LINE) : 'null'};
const lostText=t=>LOST!==null&&typeof t==='string'&&${SERVER_LOST_PATTERN}.test(t);
const lost=x=>!!x&&lostText(x.message);
async function call(name,args){const r=await ask('tools/call',{name,arguments:args||{}});
 if(r&&r.isError&&!r.structuredContent&&lostText(textOf(r)))throw new Error(textOf(r));
 return r||{};}
// One change at a time: while it runs, every button is off, a refresh
// waits for it, and an answer that a newer request replaced is not drawn
// (2026-12-25).
let busy=false,latest=0,refreshWanted=false,made=[];
function button(label,onclick,cls){const b=el('button',label,cls);b.type='button';b.disabled=busy;b.onclick=()=>{if(!busy)onclick();};made.push(b);return b;}
function setBusy(v){busy=v;for(const b of made)b.disabled=v;$('copy').disabled=v;$('refresh').disabled=v;}
function clearLists(){made=[];$('friends').replaceChildren();$('added').replaceChildren();$('mailboxes').replaceChildren();size();}
function draw(s){
 made=[];
 $('who').textContent='Heyfleet in '+(LABELS[s.app]||s.app);
 $('connected').className=s.connected?'ok':'warn';
 $('connected').textContent=(s.connected?'Connected':'Not connected'+(s.problem?': '+s.problem:''))+(s.codeProblem?' Friend code not available: '+s.codeProblem:'');
 $('address').textContent=s.address||'';
 $('code').value=s.code||'';
 $('friends').replaceChildren(...(s.friends.length?s.friends.map(f=>{
  const li=el('li');const head=el('div','','head');head.append(who(f.address));
  const side=el('div','','side');
  if(f.state!=='friend')side.append(el('span',f.state,'tag'));
  side.append(button('Remove',()=>change({action:'remove',code:f.code}),'quiet danger'));
  head.append(side);li.append(head);
  if(f.account)li.append(el('div','account '+f.account,'sub'));
  li.append(fold(f.code,'mono'));
  if(f.state==='friend'){
   const row=el('div','','jobs');
   row.append(el('span','Jobs:','k'),
    button((f.jobs==='ask'?'● ':'○ ')+'ask me each time',()=>change({action:'jobs',address:f.address,start:'ask',code:f.code}),'choice'+(f.jobs==='ask'?' on':'')),
    button((f.jobs==='at-once'?'● ':'○ ')+'start at once',()=>change({action:'jobs',address:f.address,start:'at-once',code:f.code}),'choice'+(f.jobs==='at-once'?' on':'')));
   li.append(row,fold(s.atOnceLine,'note'));
  }
  return li;}):[el('li','No friends yet','empty')]));
 $('added').replaceChildren(...(s.addedYou.length?s.addedYou.map(a=>{
  const li=el('li');const row=el('div','','added-row');const text=el('div');
  text.append(who(a.address),el('div',(a.account?'account '+a.account+' · ':'')+'came '+time(a.received),'sub'),fold(a.code,'mono'));
  row.append(text,button('Add',()=>change({action:'add',code:a.code}),'solid'));
  li.append(row);
  return li;}):[el('li','Nobody','empty')]));
 $('mailboxes').replaceChildren(...s.mailboxes.map(m=>{
  const li=el('li','','mb-row');const name=m.bot+'/'+m.name;
  const box=m.press?button('',()=>change({action:'open',mailbox:name}),'mb'):el('div','','mb');
  const line=el('div','','line');line.append(el('span',name,'name'));
  if(m.fallback)line.append(el('span','the fallback name','tag'));
  const where=el('div',m.chat!==null?'':'held by no chat','where');
  if(m.chat!==null)where.append(el('span','chat '+m.chat,'mono'),' since '+time(m.since));
  box.append(line);
  if(m.chat!==null&&Object.hasOwn(m,'title'))box.append(typeof m.title==='string'?el('div',m.title,'title'):el('div','no title found','title none'));
  box.append(where);
  li.append(box);
  if(typeof m.chat==='string'&&m.chat!==''&&m.homeChat!==true)li.append(button('Free',()=>change({action:'free',mailbox:name,chat:m.chat}),'quiet danger'));
  return li;}));
 setBusy(busy);
 size();
}
async function refresh(){
 if(busy){refreshWanted=true;return;}
 const mine=++latest;
 try{const r=await call('panel_state');if(mine!==latest)return;
  if(r.structuredContent){draw(r.structuredContent);say('');}else{clearLists();say(textOf(r)||'No answer');}}
 catch(x){if(mine===latest)say(lost(x)?LOST:'No link to the app: '+x.message);}
}
async function change(args){
 if(busy)return;
 const mine=++latest;
 setBusy(true);say('Working');
 try{const r=await call('panel_change',args);const s=r.structuredContent||{};
  const text=(s.result&&s.result.text)||textOf(r);
  if(mine===latest){if(s.state)draw(s.state);else clearLists();}
  say(text+(s.stateError?' The panel could not be refreshed: '+s.stateError:''));}
 catch(x){say(lost(x)?'Not done. '+LOST:'Not done: '+x.message);}
 finally{setBusy(false);if(refreshWanted){refreshWanted=false;refresh();}}
}
$('add').onsubmit=e=>{e.preventDefault();if(busy)return;const code=$('add-code').value.trim();if(code){$('add-code').value='';change({action:'add',code});}};
$('copy').onclick=async()=>{if(busy)return;const c=$('code');c.select();let ok=false;
 try{if(navigator.clipboard&&navigator.clipboard.writeText){await navigator.clipboard.writeText(c.value);ok=true;}}catch{ok=false;}
 if(!ok){try{ok=document.execCommand('copy')===true;}catch{ok=false;}}
 say(ok?'Copied':'Selected: copy it with the keys of your computer');};
$('refresh').onclick=()=>{if(!busy)refresh();};
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')refresh();});
addEventListener('focus',refresh);
ask('ui/initialize',{protocolVersion:'2026-01-26',appInfo:{name:'heyfleet-panel',version:'1'},appCapabilities:{}})
 .then(h=>{applyHost(h&&h.hostContext);post({method:'ui/notifications/initialized',params:{}});return refresh();})
 .catch(x=>say('No link to the app: '+x.message));
})();
</script></body></html>
`;

// The panel of every app but those of SERVER_LOST_HARNESSES, and Copilot's,
// each one fixed string.
export const PANEL_HTML = panelPage(false);
const PANEL_HTML_LOST_ADVICE = panelPage(true);
export const panelPageFor = (harness) => (SERVER_LOST_HARNESSES.includes(harness) ? PANEL_HTML_LOST_ADVICE : PANEL_HTML);
