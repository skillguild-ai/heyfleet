// The views of a plugin that an app draws by its own means (spec chat-views;
// design.md of the change hand-over-jobs-with-trust-per-friend, decision 18):
// the choice of a job that waits, as an MCP App page below the agent's call of
// `show_choice`.
//
// The page text is fixed: the same string on every read and for every job,
// because an app that reads it again and finds a change draws nothing ("This
// app didn't start", seen in GitHub Copilot, 2026-12-25). Its data comes only
// from the tools that the page alone calls (`choice_state`, `choice_press`),
// which the app does not offer to the agent (`_meta.ui.visibility`). The page
// asks for the state each time it is drawn, because an old page can be pressed
// again after a restart; a press is checked against the record when it
// arrives (core/tools.js).
//
// Each plugin offers `show_choice` only once the live check of its app has
// seen the choice drawn and pressed there (step 11 of that change). Until
// then its switch is off, and `inbox` tells the agent to ask in words.

export const CHOICE_URI = 'ui://heyfleet/choice.html';
export const PAGE_MIME = 'text/html;profile=mcp-app';

// The switch of each plugin. Claude Code draws its choice with the plugin's mod
// (decisions 18 and 70). Switched on for Codex, GitHub Copilot and Orca after
// the first round of live checks saw the choice drawn and pressed there
// (2026-12-26), and for Antigravity after the second round saw it drawn,
// inside a folded tool step, and its Start press start the job (2026-12-26),
// and for Claude Code after the fourth round saw its mod draw the choice under
// each show_choice call and its Start and Do not presses start and refuse the
// jobs (2026-12-26).
// GitHub Copilot was off from 2026-12-26 and is on again since 2026-12-27
// (maintainer; decision 76): a Copilot chat that the app brings back after its
// idle unload can lose its tools, but the cause lies in Copilot itself, with or
// without the pages.
export const CHOICE_SWITCH = Object.freeze({
  'claude-code': true,
  codex: true,
  copilot: true,
  orca: true,
  antigravity: true,
});

// Whether the plugin of `harness` offers the choice; `override` (a boolean)
// is for tests and for the live checks, which run a test build.
export function choiceOn(harness, override) {
  if (typeof override === 'boolean') return override;
  return CHOICE_SWITCH[harness] === true;
}

// What a page says when the app answers its call with "MCP server not
// connected" for Heyfleet's own server. GitHub Copilot does so when a chat
// that it unloaded for being idle is brought back by its own open page: it
// starts the plugin's server only at the chat's next turn, also in a chat that
// is fine (2026-12-27; decisions 76 and 77). So the page asks for a message,
// never for a new chat, and offers to try again.
export const SERVER_LOST_LINE =
  'Heyfleet is not running in this chat at the moment. Send any message in this chat to start it again, then try once more.';
// The apps whose pages carry that advice: only Copilot is known to answer so.
// Each app's server serves its own fixed page (choicePageFor, panelPageFor),
// so the page knows its app even when its first call fails (2026-12-27).
export const SERVER_LOST_HARNESSES = ['copilot'];
// Copilot's error names the server, here `heyfleet` (plugins/copilot/mcp.json);
// a failure of another server, or of a longer name, keeps the page's texts.
// A chat that Copilot brings back by a click in its list, without starting the
// server, answers the page's call with a sentence that names no server (seen
// in a live round, 2026-12-27); it counts too, since the page calls only its
// own server.
const SERVER_ID = 'heyfleet';
export const SERVER_LOST_PATTERN = new RegExp(
  `MCP server not connected: ${SERVER_ID}(?![A-Za-z0-9_-])|This session no longer has this MCP server(?!\\s*[A-Za-z0-9_-])`,
);
const lostAdvice = (harness) => SERVER_LOST_HARNESSES.includes(harness);

const idSchema = { type: 'string', description: 'the id of the job, as inbox gave it' };
const forPageOnly = { ui: { visibility: ['app'] } };

export const CHOICE_TOOLS = Object.freeze([
  {
    name: 'show_choice',
    title: 'Heyfleet: the choice of a job',
    description:
      'Show your user the choice of a job that waits for them, in this chat, below this call: who sent it (with their unverified Heyfleet version, or that none was received or recorded), its text, and ' +
      'the buttons Start, Do not and From now on always start. Takes the id of the job; only your user decides. ' +
      'A press records itself; after Start, Heyfleet tells you with a report. Your user may also answer in words.',
    inputSchema: { type: 'object', properties: { id: idSchema }, required: ['id'] },
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: CHOICE_URI, prefersBorder: true } },
  },
  {
    name: 'choice_state',
    title: 'Heyfleet: the state of a job',
    description: 'For the page of the choice only: the state of a job, as the record of this app has it.',
    inputSchema: { type: 'object', properties: { id: idSchema }, required: ['id'] },
    annotations: { readOnlyHint: true },
    _meta: forPageOnly,
  },
  {
    name: 'choice_press',
    title: 'Heyfleet: a press of the user',
    description: 'For the page of the choice only: a press of the user, checked against the record of this app.',
    inputSchema: {
      type: 'object',
      properties: {
        id: idSchema,
        choice: { type: 'string', enum: ['start', 'do-not', 'always'], description: 'the button that was pressed' },
      },
      required: ['id', 'choice'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
    _meta: forPageOnly,
  },
]);

export const CHOICE_TOOL_NAMES = new Set(CHOICE_TOOLS.map(({ name }) => name));

// The apps whose choice the plugin's own mod draws, in the row of the agent's
// call of show_choice: there show_choice names no page and none is served, so
// that the app draws no page whose presses it refuses (Claude Code, decision 70).
export const CHOICE_MOD_HARNESSES = ['claude-code'];
const drawnByMod = (harness) => CHOICE_MOD_HARNESSES.includes(harness);

// The tools of the choice that the plugin of `harness` lists once it is on.
export function choiceToolsFor(harness) {
  if (!drawnByMod(harness)) return CHOICE_TOOLS;
  return CHOICE_TOOLS.map((tool) => {
    if (tool.name !== 'show_choice') return tool;
    const { ui, ...meta } = tool._meta;
    return { ...tool, _meta: meta };
  });
}

// The page of the choice, where the app draws it.
export const choicePagesFor = (harness) => (drawnByMod(harness) ? [] : choiceResources(harness));

// The page. One inline script speaks MCP Apps (postMessage JSON-RPC 2.0) by
// hand, with no library. It reads only what the host and the two tools give it,
// and writes every text with textContent.
const STYLE = `<style>
:root{color-scheme:light dark}
body{font:14px system-ui,sans-serif;margin:12px;line-height:1.4}
#text{white-space:pre-wrap;overflow-wrap:anywhere;max-height:16em;overflow:auto;border-left:3px solid #8884;padding-left:8px;margin:8px 0}
button{font:inherit;padding:6px 12px;margin:0 6px 6px 0;cursor:pointer}
#line,#said{font-size:12px;opacity:.8}
</style>`;

const script = (advice) => `
(function(){
var n=0,open=Object.create(null),jobId=null,busy=false,note='';
var el=function(i){return document.getElementById(i);};
var post=function(m){m.jsonrpc='2.0';parent.postMessage(m,'*');};
var ask=function(method,params){return new Promise(function(ok,no){var id=++n;open[id]={ok:ok,no:no};post({id:id,method:method,params:params});});};
var size=function(){var d=document.documentElement;if(d)post({method:'ui/notifications/size-changed',params:{width:d.scrollWidth,height:d.scrollHeight}});};
var say=function(t){el('said').textContent=t;size();};
var setButtons=function(on){el('buttons').hidden=!on;['start','do-not','always'].forEach(function(b){el(b).disabled=!on||busy;});};
var ver=function(s){
  if(s.senderVersionState==='known'&&typeof s.senderVersion==='string'&&s.senderVersion!=='')return ' · Heyfleet '+s.senderVersion+' (unverified)';
  if(s.senderVersionState==='none')return ' · Heyfleet: no valid version received';
  return ' · Heyfleet version not recorded';
};
var draw=function(s){
  var extra=note;note='';
  if(!s||typeof s!=='object'){setButtons(false);say((extra?extra+' ':'')+'Heyfleet gave no state for this job.');return;}
  el('from').textContent=s.app?('From '+s.app+(s.machine?' on '+s.machine:'')+(s.from?' ('+s.from+')':'')+ver(s)):'';
  el('text').textContent=typeof s.text==='string'?s.text:'';
  el('line').textContent=s.state==='waits'&&typeof s.line==='string'?s.line:'';
  setButtons(s.state==='waits');
  say((extra?extra+' ':'')+(typeof s.said==='string'?s.said:''));
};
var stateOf=function(r){
  if(r&&r.structuredContent&&typeof r.structuredContent==='object')return r.structuredContent;
  try{return JSON.parse(r.content[0].text);}catch(e){return null;}
};
var LOST=${advice ? JSON.stringify(SERVER_LOST_LINE) : 'null'};
var lost=function(e){return LOST!==null&&!!e&&typeof e.message==='string'&&${SERVER_LOST_PATTERN}.test(e.message);};
var told=function(t){return LOST!==null&&typeof t==='string'&&t.indexOf(LOST)>=0;};
var showRetry=function(on){var r=el('retry');if(r)r.hidden=!on;};
var call=function(name,args){return ask('tools/call',{name:name,arguments:args}).then(function(r){
  var s=stateOf(r);if(!s&&r&&r.isError)throw new Error((r.content&&r.content[0]&&r.content[0].text)||'refused');return s;});};
var load=function(){if(jobId===null)return;showRetry(false);call('choice_state',{id:jobId}).then(draw,function(e){var extra=note;note='';setButtons(false);
  var t=lost(e)?(told(extra)?'':LOST):'Heyfleet could not be asked: '+e.message;
  say([extra,t].filter(Boolean).join(' '));showRetry(lost(e)||told(extra));});};
var learn=function(id){if(typeof id!=='string'||id===''||jobId===id)return;jobId=id;load();};
var press=function(choice){return function(){
  if(busy||jobId===null)return;busy=true;setButtons(true);say('Sending your choice to Heyfleet...');
  call('choice_press',{id:jobId,choice:choice}).then(function(s){busy=false;if(s&&typeof s==='object'){draw(s);return;}note='Heyfleet gave no clear answer to your press.';load();},function(e){busy=false;note=lost(e)?'Not recorded. '+LOST:'Not recorded: '+e.message+'.';load();});
};};
el('start').onclick=press('start');
el('do-not').onclick=press('do-not');
el('always').onclick=press('always');
if(el('retry'))el('retry').onclick=function(){if(!busy)load();};
addEventListener('message',function(e){
  var m=e.data;if(e.source!==parent||!m||m.jsonrpc!=='2.0')return;
  if(m.method){
    if(m.id!==undefined&&m.id!==null){post(m.method==='ping'||m.method==='ui/resource-teardown'?{id:m.id,result:{}}:{id:m.id,error:{code:-32601,message:'unknown method'}});return;}
    var p=m.params||{};
    if(m.method==='ui/notifications/tool-input'&&p.arguments)learn(p.arguments.id);
    else if(m.method==='ui/notifications/tool-result'){var sc=p.structuredContent;if(sc&&typeof sc==='object')learn(sc.id);}
    return;
  }
  var w=open[m.id];if(!w)return;delete open[m.id];
  if(m.error)w.no(new Error(m.error.message||'error'));else w.ok(m.result);
});
setButtons(false);
say('Asking Heyfleet for the state of this job...');
ask('ui/initialize',{protocolVersion:'2026-01-26',appInfo:{name:'heyfleet-choice',version:'1'},appCapabilities:{}}).then(function(h){
  post({method:'ui/notifications/initialized',params:{}});size();
  var info=h&&h.hostContext&&h.hostContext.toolInfo;
  if(info&&info.tool&&info.tool.arguments)learn(info.tool.arguments.id);
},function(e){say('No link to the app: '+e.message);});
})();`;

const choicePage = (advice) => `<!doctype html>
<html><head><meta charset="utf-8"><title>Heyfleet: a job waits</title>${STYLE}</head>
<body>
<div id="from"></div>
<div id="text"></div>
<div id="buttons" hidden><button id="start" type="button">Start</button><button id="do-not" type="button">Do not</button><button id="always" type="button">From now on always start</button></div>
<div id="line"></div>
<div id="said"></div>
${advice ? '<button id="retry" type="button" hidden>Try again</button>\n' : ''}<script>${script(advice)}</script>
</body></html>`;

// The page of every app but those of SERVER_LOST_HARNESSES, and Copilot's,
// each one fixed string.
export const CHOICE_PAGE = choicePage(false);
const CHOICE_PAGE_LOST_ADVICE = choicePage(true);
export const choicePageFor = (harness) => (lostAdvice(harness) ? CHOICE_PAGE_LOST_ADVICE : CHOICE_PAGE);

export function choiceResources(harness) {
  return [{ uri: CHOICE_URI, name: 'Heyfleet choice', mimeType: PAGE_MIME, text: choicePageFor(harness), _meta: { ui: { prefersBorder: true } } }];
}
