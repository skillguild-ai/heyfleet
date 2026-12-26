// The panel of an app, as a page (spec chat-views "The panel of an app" and
// "Where each app shows the choice and the panel"; design.md of the change
// hand-over-jobs-with-trust-per-friend, decisions 18, 26, 40, 43 and 44;
// 2026-12-25).
//
// One MCP App resource, ui://heyfleet/panel.html, drawn below the tool
// open_panel in Codex, GitHub Copilot and Antigravity. Its text is fixed: the
// same on every read, because an app that reads it again and finds a change
// refuses it. What it shows comes only from the page-only tool panel_state,
// asked each time it is drawn, shown again or refreshed, and after each change;
// a change goes through panel_change, which does what `friends` does. The
// panel takes, gives and moves no name.
//
// Claude Code draws the same panel with the plugin's mod, in a pane at the
// right (decisions 18 and 70): its tool server lists panel_state and
// panel_change for the mod, and neither open_panel nor the page.

import { readClaudeChat } from './chats.js';

export const PANEL_URI = 'ui://heyfleet/panel.html';
export const PANEL_MIME = 'text/html;profile=mcp-app';

// The apps whose plugin offers open_panel and the page. Orca draws its panel
// in its right sidebar.
export const PANEL_HARNESSES = ['codex', 'copilot', 'antigravity'];

// The apps whose panel the plugin's own mod draws: their tool server lists
// the two tools that only a page or a mod calls, panel_state and
// panel_change, for the mod (2026-12-25).
export const PANEL_MOD_HARNESSES = ['claude-code'];

// The switch of the press on a held mailbox row, per app. Codex and Claude
// Code have a candidate means (codex://threads/<chat id>, and
// claude://code/continue?session=<local id>); switched on for Codex after the
// first round of live checks saw it open the right chat (2026-12-26). Claude
// Code stays off until checked; Copilot, Orca and Antigravity have no built
// press yet (decision 44).
export const PANEL_PRESS_ON = { codex: true, 'claude-code': false };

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
        action: { type: 'string', enum: ['add', 'remove', 'jobs', 'open'], description: 'what the user did' },
        code: { type: 'string', description: 'for add and remove: the whole friend code; for jobs: the friend code of the row shown' },
        address: { type: 'string', description: 'for jobs: the friend, person/machine/app' },
        start: { type: 'string', enum: ['ask', 'at-once'], description: 'for jobs: ask or at-once' },
        mailbox: { type: 'string', description: 'for open: the mailbox, name/chat name' },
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
export const PANEL_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Heyfleet</title>
<style>
:root{color-scheme:light dark}
body{font:14px system-ui,sans-serif;margin:12px;max-width:760px}
h1{font-size:16px;margin:0 0 8px}h2{font-size:14px;margin:16px 0 6px}
button{font:inherit;padding:4px 10px;margin:2px 6px 2px 0;cursor:pointer}
input{font:inherit;padding:4px}
ul{list-style:none;padding:0;margin:0}li{margin:6px 0;padding:6px 0;border-top:1px solid rgba(127,127,127,.25)}
.dim{opacity:.7;font-size:12px}.mono{font-family:ui-monospace,monospace}
.on{font-weight:600}#code{width:100%;max-width:520px}#add-code{width:100%;max-width:520px}
#status{opacity:.75;font-size:12px;margin-top:12px;min-height:1em}
</style></head><body>
<h1 id="who">Heyfleet</h1>
<div id="connected" class="dim"></div>
<h2>Address</h2><div id="address" class="mono"></div>
<h2>Friend code</h2>
<input id="code" class="mono" readonly> <button id="copy" type="button">Copy</button>
<h2>Add a friend</h2>
<form id="add"><input id="add-code" class="mono" placeholder="the whole friend code of the other app" autocomplete="off"> <button type="submit">Add</button></form>
<h2>Friends</h2><ul id="friends"></ul>
<h2>Added you, not added by you yet</h2><ul id="added"></ul>
<h2>Mailboxes of this app on this computer</h2><ul id="mailboxes"></ul>
<div class="dim">A name moves to another chat when you tell the agent in that chat.</div>
<p><button id="refresh" type="button">Refresh</button></p>
<div id="status">Loading</div>
<script>
(function(){
const LABELS={codex:'Codex',copilot:'GitHub Copilot',antigravity:'Antigravity','claude-code':'Claude Code',orca:'Orca'};
let n=0;const open=new Map();
const post=m=>parent.postMessage(Object.assign({jsonrpc:'2.0'},m),'*');
const ask=(method,params)=>new Promise((ok,no)=>{const id=++n;open.set(id,{ok,no});post({id,method,params});});
addEventListener('message',e=>{const m=e.data;if(e.source!==parent||!m||m.jsonrpc!=='2.0')return;
 if(m.method&&m.id!==undefined){post(m.method==='ping'||m.method==='ui/resource-teardown'?{id:m.id,result:{}}:{id:m.id,error:{code:-32601,message:'unknown method'}});return;}
 const w=open.get(m.id);if(!w)return;open.delete(m.id);m.error?w.no(new Error(m.error.message)):w.ok(m.result);});
const $=id=>document.getElementById(id);
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;};
const size=()=>post({method:'ui/notifications/size-changed',params:{width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight}});
const say=t=>{$('status').textContent=t;size();};
const time=ms=>{const d=new Date(ms),p=x=>String(x).padStart(2,'0');return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes());};
const textOf=r=>(r&&r.content||[]).map(c=>c.text||'').join('');
async function call(name,args){const r=await ask('tools/call',{name,arguments:args||{}});return r||{};}
// One change at a time: while it runs, every button is off, a refresh
// waits for it, and an answer that a newer request replaced is not drawn
// (2026-12-25).
let busy=false,latest=0,refreshWanted=false,made=[];
function button(label,onclick){const b=el('button',label);b.type='button';b.disabled=busy;b.onclick=()=>{if(!busy)onclick();};made.push(b);return b;}
function setBusy(v){busy=v;for(const b of made)b.disabled=v;$('copy').disabled=v;$('refresh').disabled=v;}
function clearLists(){made=[];$('friends').replaceChildren();$('added').replaceChildren();$('mailboxes').replaceChildren();size();}
function draw(s){
 made=[];
 $('who').textContent='Heyfleet in '+(LABELS[s.app]||s.app);
 $('connected').textContent=(s.connected?'Connected':'Not connected'+(s.problem?': '+s.problem:''))+(s.codeProblem?' Friend code not available: '+s.codeProblem:'');
 $('address').textContent=s.address||'';
 $('code').value=s.code||'';
 $('friends').replaceChildren(...(s.friends.length?s.friends.map(f=>{
  const li=el('li');
  li.append(el('div',(f.address||'(no card yet)')+(f.account?' — account '+f.account:'')+(f.state!=='friend'?' — '+f.state:'')),el('div',f.code,'mono dim'));
  if(f.state==='friend'){
   const row=el('div');
   row.append(el('span','Jobs: '),
    button((f.jobs==='ask'?'● ':'○ ')+'ask me each time',()=>change({action:'jobs',address:f.address,start:'ask',code:f.code})),
    button((f.jobs==='at-once'?'● ':'○ ')+'start at once',()=>change({action:'jobs',address:f.address,start:'at-once',code:f.code})));
   li.append(row,el('div',s.atOnceLine,'dim'));
  }
  li.append(button('Remove',()=>change({action:'remove',code:f.code})));
  return li;}):[el('li','No friends yet','dim')]));
 $('added').replaceChildren(...(s.addedYou.length?s.addedYou.map(a=>{
  const li=el('li');
  li.append(el('div',(a.address||'(no card yet)')+(a.account?' — account '+a.account:'')+' — came '+time(a.received)),
   el('div',a.code,'mono dim'),button('Add',()=>change({action:'add',code:a.code})));
  return li;}):[el('li','Nobody','dim')]));
 $('mailboxes').replaceChildren(...s.mailboxes.map(m=>{
  const li=el('li');const name=m.bot+'/'+m.name;
  const where=m.chat!==null?'chat '+m.chat+' since '+time(m.since):'held by no chat';
  const text=name+' — '+where+(m.fallback?' — the fallback name':'');
  if(m.press){li.append(button(text,()=>change({action:'open',mailbox:name})));}
  else li.append(el('span',text));
  return li;}));
 setBusy(busy);
 size();
}
async function refresh(){
 if(busy){refreshWanted=true;return;}
 const mine=++latest;
 try{const r=await call('panel_state');if(mine!==latest)return;
  if(r.structuredContent){draw(r.structuredContent);say('');}else{clearLists();say(textOf(r)||'No answer');}}
 catch(x){if(mine===latest)say('No link to the app: '+x.message);}
}
async function change(args){
 if(busy)return;
 const mine=++latest;
 setBusy(true);say('Working');
 try{const r=await call('panel_change',args);const s=r.structuredContent||{};
  const text=(s.result&&s.result.text)||textOf(r);
  if(mine===latest){if(s.state)draw(s.state);else clearLists();}
  say(text+(s.stateError?' The panel could not be refreshed: '+s.stateError:''));}
 catch(x){say('Not done: '+x.message);}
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
 .then(()=>{post({method:'ui/notifications/initialized',params:{}});return refresh();})
 .catch(x=>say('No link to the app: '+x.message));
})();
</script></body></html>
`;
