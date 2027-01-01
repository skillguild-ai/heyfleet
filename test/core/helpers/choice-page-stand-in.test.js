// Tests for the choice page stand-in of choice-page.js: openPage(...).settled(),
// the page timers on a clock of the stand-in that only the test moves
// (tick(ms), close()), and drawn(page, { n }) and pressAndWait(page, id),
// which wait for settled() and no timer. Written from the requirement and the
// public interface, before the code (2027-01-01).
//
// The pages here are small synthetic ones (one inline script, the element ids
// of PAGE_IDS), plus one test with the real page of core/views.js. The `call`
// of each test is a fake tool server that the test controls with deferreds, so
// a reply can be held while the test checks that the page has not settled.
//
// Reading taken for a timer callback that throws: tick() throws that error
// (same message), after running it. A pending page timer does not count as
// in flight for settled(): a page with an interval still settles.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPage, drawn, pressAndWait, PAGE_IDS } from './choice-page.js';
import { CHOICE_PAGE } from '../../../core/views.js';

// Captured before any test can mock timers.
const realSetImmediate = globalThis.setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const turns = async (n) => {
  for (let i = 0; i < n; i++) await turn();
};

// A hang-safety bound for each test, never a verdict.
const T = { timeout: 60_000 };
const BUDGET = 20_000;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function watch(promise) {
  const w = { settled: false, ok: undefined, value: undefined, error: undefined };
  w.done = Promise.resolve(promise).then(
    (value) => Object.assign(w, { settled: true, ok: true, value }),
    (error) => Object.assign(w, { settled: true, ok: false, error }),
  );
  return w;
}

async function turnsUntil(done, limit = BUDGET) {
  for (let i = 0; i < limit && !done(); i++) await turn();
  return done();
}

// Lets turns go by until the promise settled and asserts that it did, so a
// wait on a real or held timer fails here instead of hanging.
async function within(promise, what, limit = BUDGET) {
  const w = watch(promise);
  await turnsUntil(() => w.settled, limit);
  assert.equal(w.settled, true, `${what} ended within ${limit} event-loop turns, with no timer`);
  return w;
}

// Node's own setTimeout and setInterval on the mock clock, which nobody
// moves: a stand-in that waits on them never wakes.
const holdNodeTimers = (t) => t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });

const ELEMENTS = '<div id="from"></div><div id="text"></div>'
  + '<div id="buttons" hidden><button id="start" type="button">Start</button>'
  + '<button id="do-not" type="button">Do not</button>'
  + '<button id="always" type="button">From now on always start</button></div>'
  + '<div id="line"></div><div id="said"></div>';

// A small page that speaks MCP Apps as the real one does (ui/initialize, then
// initialized; tool-input gives the id). `body` runs inside it with el, post,
// ask, call and onInput (to be set) in scope.
const page = (body) => `<!doctype html>
<html><body>${ELEMENTS}<script>
(function(){
var n=0,open={};
var el=function(i){return document.getElementById(i);};
var post=function(m){m.jsonrpc='2.0';parent.postMessage(m,'*');};
var ask=function(method,params){return new Promise(function(ok,no){var id=++n;open[id]={ok:ok,no:no};post({id:id,method:method,params:params});});};
var call=function(name,args){return ask('tools/call',{name:name,arguments:args});};
var onInput=function(){};
addEventListener('message',function(e){
  var m=e.data;if(!m||m.jsonrpc!=='2.0')return;
  if(m.method){if(m.method==='ui/notifications/tool-input')onInput(m.params.arguments);return;}
  var w=open[m.id];if(!w)return;delete open[m.id];
  if(m.error)w.no(new Error(m.error.message));else w.ok(m.result);
});
${body}
ask('ui/initialize',{}).then(function(){post({method:'ui/notifications/initialized'});});
})();
</script></body></html>`;

// Asks choice_state for its id and draws `said`; a press of start asks
// choice_press and draws its answer; do-not does nothing.
const DRAWING = `
var jobId=null;
var draw=function(r){el('said').textContent=r.structuredContent.said;};
onInput=function(a){jobId=a.id;call('choice_state',{id:jobId}).then(draw,function(e){el('said').textContent='failed: '+e.message;});};
el('start').onclick=function(){call('choice_press',{id:jobId,choice:'start'}).then(draw);};
el('do-not').onclick=function(){};
el('always').onclick=function(){call('choice_state',{id:jobId}).then(draw);};
`;

const stateReply = (said) => ({ result: { structuredContent: { said } } });

// A fake tool server: each call is recorded and answered by `answer`, or
// held until the test resolves it.
function fakeServer(answer) {
  const calls = [];
  const call = (params) => {
    const d = deferred();
    calls.push({ params, ...d });
    if (answer) Promise.resolve().then(() => answer(params)).then(d.resolve, d.reject);
    return d.promise;
  };
  return { calls, call };
}

function open(t, html, { call, answers, toolInput = { id: 'job-1' } } = {}) {
  const p = openPage({ html, call: call ?? fakeServer((params) => stateReply(`said ${params.name}`)).call, toolInput, toolResult: {}, answers });
  t.after(() => p.close());
  return p;
}

const logged = (p) => p.logged.map((args) => args.join(' '));

test('the synthetic page has every element the stand-in needs', () => {
  for (const id of PAGE_IDS) assert.ok(ELEMENTS.includes(`id="${id}"`), id);
});

// ------------------------------------------------------------ settled()

test('settled() resolves once the page is initialized, got its tool input and drew the answered choice_state', T, async (t) => {
  const server = fakeServer((params) => stateReply(`waits: ${params.arguments.id}`));
  const p = open(t, page(DRAWING), { call: server.call, toolInput: { id: 'job-7' } });
  const w = await within(p.settled(), 'settled()');
  assert.equal(w.ok, true, `settled() resolved: ${w.error}`);
  assert.equal(p.els.said.textContent, 'waits: job-7', 'the reply was delivered and drawn');
  assert.equal(p.answered('choice_state').length, 1);
  assert.deepEqual(server.calls.map((c) => c.params.name), ['choice_state']);
});

test('settled() does not resolve while a forwarded tools/call has no reply, and resolves once the reply was delivered and drawn', T, async (t) => {
  const server = fakeServer();
  const p = open(t, page(DRAWING), { call: server.call });
  await turnsUntil(() => server.calls.length === 1);
  assert.equal(server.calls.length, 1, 'set-up: the page asked for the state');
  const w = watch(p.settled());
  await turns(2000);
  assert.equal(w.settled, false, 'settled() waits for the reply');
  server.calls[0].resolve(stateReply('held, then given'));
  await turnsUntil(() => w.settled);
  assert.equal(w.settled, true, 'settled() resolved once the reply was given');
  assert.equal(w.ok, true, `settled() resolved: ${w.error}`);
  assert.equal(p.els.said.textContent, 'held, then given');
});

test('settled() waits for the follow-up of the page: a reply that makes it ask again is not settled until that call was answered', T, async (t) => {
  const server = fakeServer();
  const html = page(`
onInput=function(a){
  call('choice_state',{id:a.id}).then(function(r){return r;}).then(function(){
    return call('choice_state',{id:a.id});
  }).then(function(r){el('said').textContent=r.structuredContent.said;});
};`);
  const p = open(t, html, { call: server.call });
  await turnsUntil(() => server.calls.length === 1);
  const w = watch(p.settled());
  server.calls[0].resolve(stateReply('first'));
  await turnsUntil(() => server.calls.length === 2);
  assert.equal(server.calls.length, 2, 'set-up: the page asked again');
  await turns(2000);
  assert.equal(w.settled, false, 'not settled while the second call has no reply');
  server.calls[1].resolve(stateReply('second'));
  await turnsUntil(() => w.settled);
  assert.equal(w.settled, true);
  assert.equal(w.ok, true, `settled() resolved: ${w.error}`);
  assert.equal(p.els.said.textContent, 'second');
});

test('settled(): a call that rejects is answered with an error that the page gets and handles', T, async (t) => {
  const server = fakeServer(() => {
    throw new Error('server gone');
  });
  const p = open(t, page(DRAWING), { call: server.call });
  const w = await within(p.settled(), 'settled()');
  assert.equal(w.ok, true, `settled() resolved: ${w.error}`);
  assert.equal(p.els.said.textContent, 'failed: server gone');
});

test('settled(): an answer the host gives itself (answers) counts as a reply, delivered and drawn', T, async (t) => {
  const server = fakeServer(() => {
    throw new Error('not forwarded');
  });
  const p = open(t, page(DRAWING), { call: server.call, answers: [['choice_state', stateReply('from the host')]] });
  const w = await within(p.settled(), 'settled()');
  assert.equal(w.ok, true, `settled() resolved: ${w.error}`);
  assert.equal(server.calls.length, 0, 'the call was not forwarded');
  assert.equal(p.answered('choice_state').length, 1);
  assert.equal(p.els.said.textContent, 'from the host');
});

test('a pending page timer does not hold settled(); it runs only when the test ticks', T, async (t) => {
  const html = page(`
onInput=function(a){call('choice_state',{id:a.id}).then(function(r){
  setTimeout(function(){el('said').textContent=r.structuredContent.said;},60000);
});};`);
  const p = open(t, html, { call: fakeServer(() => stateReply('drawn late')).call });
  const w = await within(p.settled(), 'settled()');
  assert.equal(w.ok, true, `settled() resolved: ${w.error}`);
  assert.equal(p.els.said.textContent, '', 'the timer has not run');
  p.tick(59_999);
  assert.equal(p.els.said.textContent, '', 'not before it is due');
  p.tick(1);
  assert.equal(p.els.said.textContent, 'drawn late', 'run by the tick that makes it due');
  const again = await within(p.settled(), 'settled() after the tick');
  assert.equal(again.ok, true);
});

// A press whose call starts only after a few promise turns of the page.
const LATE_PRESS = `${DRAWING}
el('always').onclick=function(){
  Promise.resolve().then(function(){return 1;}).then(function(){return 2;}).then(function(){
    call('choice_press',{id:jobId,choice:'always'}).then(draw);
  });
};`;

test('settled() waits for the follow-up work of the page: a press whose call starts after some promise turns is answered and drawn first', T, async (t) => {
  const server = fakeServer((params) => stateReply(`said ${params.name}`));
  const p = open(t, page(LATE_PRESS), { call: server.call });
  await within(p.settled(), 'settled()');
  p.press('always');
  const w = await within(p.settled(), 'settled() after the press');
  assert.equal(w.ok, true, `settled() resolved: ${w.error}`);
  assert.equal(p.answered('choice_press').length, 1, 'the late call was made and answered');
  assert.equal(p.els.said.textContent, 'said choice_press', 'and its reply drawn');
});

// ------------------------------------------------------------ page timers

test('a page setTimeout runs only when the test moves the stand-in clock, with its extra arguments', T, async (t) => {
  const p = open(t, page(`setTimeout(function(a,b){console.log('fired',a,b);},60000,'x','y');`));
  await within(p.settled(), 'settled()');
  await turns(200);
  assert.deepEqual(logged(p), [], 'nothing runs on real time');
  p.tick(59_999);
  assert.deepEqual(logged(p), []);
  p.tick(1);
  assert.deepEqual(logged(p), ['fired x y']);
  p.tick(120_000);
  assert.deepEqual(logged(p), ['fired x y'], 'a timeout runs once');
});

test('page timers run in time order: an interval again each period, and a timer set by a timer within the window in the same tick', T, async (t) => {
  const p = open(t, page(`
setTimeout(function(){console.log('A50');},50);
var b=0;setInterval(function(w){b++;console.log('B'+(b*20)+w);},20,'!');
setTimeout(function(){console.log('C10');setTimeout(function(){console.log('D25');},15);},10);`));
  await within(p.settled(), 'settled()');
  p.tick(65);
  assert.deepEqual(logged(p), ['C10', 'B20!', 'D25', 'B40!', 'A50', 'B60!']);
  p.tick(15);
  assert.deepEqual(logged(p), ['C10', 'B20!', 'D25', 'B40!', 'A50', 'B60!', 'B80!']);
});

test('a page timer cleared before it is due never runs; clearInterval ends an interval', T, async (t) => {
  const p = open(t, page(`
var gone=setTimeout(function(){console.log('never');},5);clearTimeout(gone);
var later=setTimeout(function(){console.log('never either');},30);
setTimeout(function(){clearTimeout(later);console.log('cleared');},25);
var k=0;var iv=setInterval(function(){k++;console.log('I'+k);if(k===2)clearInterval(iv);},10);`));
  await within(p.settled(), 'settled()');
  p.tick(100);
  assert.deepEqual(logged(p), ['I1', 'I2', 'cleared']);
  p.tick(1000);
  assert.deepEqual(logged(p), ['I1', 'I2', 'cleared']);
});

test('close() drops every page timer', T, async (t) => {
  const p = open(t, page(`
setTimeout(function(){console.log('timeout');},10);
setInterval(function(){console.log('interval');},10);`));
  await within(p.settled(), 'settled()');
  p.close();
  p.tick(1000);
  assert.deepEqual(logged(p), []);
});

test('page timers are on a clock of the stand-in: moving Node\'s mock clock runs none, tick() runs them', T, async (t) => {
  holdNodeTimers(t);
  const p = open(t, page(`setTimeout(function(){console.log('page timer');},10);`));
  await within(p.settled(), 'settled()');
  t.mock.timers.tick(1000);
  await turns(50);
  assert.deepEqual(logged(p), [], 'not on the process\'s own (mock) timers');
  p.tick(10);
  assert.deepEqual(logged(p), ['page timer']);
});

test('a page timer callback that throws: tick() throws that error', T, async (t) => {
  const p = open(t, page(`setTimeout(function(){throw new Error('page timer failed');},10);`));
  await within(p.settled(), 'settled()');
  assert.throws(() => p.tick(10), { message: 'page timer failed' });
});

// ------------------------------------------------------------ drawn()

test('drawn() resolves once choice_state was answered and said is set, on no timer', T, async (t) => {
  holdNodeTimers(t);
  const p = open(t, page(DRAWING), { call: fakeServer(() => stateReply('the job waits')).call });
  const w = await within(drawn(p), 'drawn()');
  assert.equal(w.ok, true, `drawn() resolved: ${w.error}`);
  assert.equal(p.els.said.textContent, 'the job waits');
  assert.equal(p.answered('choice_state').length, 1);
});

test('drawn() waits for a held choice_state reply', T, async (t) => {
  holdNodeTimers(t);
  const server = fakeServer();
  const p = open(t, page(DRAWING), { call: server.call });
  const w = watch(drawn(p));
  await turnsUntil(() => server.calls.length === 1);
  await turns(2000);
  assert.equal(w.settled, false, 'drawn() waits while the reply is held');
  server.calls[0].resolve(stateReply('given late'));
  await turnsUntil(() => w.settled);
  assert.equal(w.settled, true);
  assert.equal(w.ok, true, `drawn() resolved: ${w.error}`);
  assert.equal(p.els.said.textContent, 'given late');
});

test('drawn() rejects with an AssertionError that names what it waited for when the page settles without asking for the state', T, async (t) => {
  holdNodeTimers(t);
  const p = open(t, page(''));
  const w = await within(drawn(p), 'drawn()');
  assert.equal(w.ok, false, 'drawn() rejected');
  assert.ok(w.error instanceof assert.AssertionError, `an AssertionError, got: ${w.error}`);
  assert.equal(w.error.code, 'ERR_ASSERTION');
  assert.match(w.error.message, /choice_state/, 'it names what it waited for');
});

test('drawn() rejects with an AssertionError when choice_state was answered but said stays empty', T, async (t) => {
  holdNodeTimers(t);
  const html = page(`onInput=function(a){call('choice_state',{id:a.id});};`);
  const p = open(t, html, { call: fakeServer(() => stateReply('not drawn')).call });
  const w = await within(drawn(p), 'drawn()');
  assert.equal(w.ok, false, 'drawn() rejected');
  assert.equal(w.error?.code, 'ERR_ASSERTION', `an AssertionError, got: ${w.error}`);
  assert.equal(p.answered('choice_state').length, 1, 'set-up: the state was answered');
});

test('drawn(page, { n: 2 }) rejects while one choice_state was answered, and resolves after the page asked again', T, async (t) => {
  holdNodeTimers(t);
  let n = 0;
  const p = open(t, page(DRAWING), { call: fakeServer(() => stateReply(`state ${++n}`)).call });
  const first = await within(drawn(p), 'drawn()');
  assert.equal(first.ok, true, `drawn() resolved: ${first.error}`);
  const early = await within(drawn(p, { n: 2 }), 'drawn(page, { n: 2 })');
  assert.equal(early.ok, false, 'only one answered choice_state: rejected');
  assert.equal(early.error?.code, 'ERR_ASSERTION', `an AssertionError, got: ${early.error}`);
  p.press('always'); // asks for the state again
  const second = await within(drawn(p, { n: 2 }), 'drawn(page, { n: 2 })');
  assert.equal(second.ok, true, `drawn(page, { n: 2 }) resolved: ${second.error}`);
  assert.equal(p.els.said.textContent, 'state 2');
});

// ------------------------------------------------------------ pressAndWait()

test('pressAndWait() resolves with the reply of that press once it was answered and the page settled', T, async (t) => {
  holdNodeTimers(t);
  const server = fakeServer();
  const p = open(t, page(DRAWING), { call: server.call });
  await turnsUntil(() => server.calls.length === 1);
  server.calls[0].resolve(stateReply('waits'));
  await within(drawn(p), 'drawn()');
  const w = watch(pressAndWait(p, 'start'));
  await turnsUntil(() => server.calls.length === 2);
  assert.equal(server.calls[1].params.name, 'choice_press');
  assert.deepEqual(server.calls[1].params.arguments, { id: 'job-1', choice: 'start' });
  await turns(2000);
  assert.equal(w.settled, false, 'pressAndWait() waits while the press has no reply');
  const reply = stateReply('started');
  server.calls[1].resolve(reply);
  await turnsUntil(() => w.settled);
  assert.equal(w.settled, true);
  assert.equal(w.ok, true, `pressAndWait() resolved: ${w.error}`);
  assert.deepEqual(w.value, reply, 'the reply of that press');
  assert.deepEqual(w.value, p.answered('choice_press').at(-1).reply);
  assert.equal(p.els.said.textContent, 'started', 'drawn before it resolved');
});

test('pressAndWait() rejects with an AssertionError when the page settles without a new choice_press answer', T, async (t) => {
  holdNodeTimers(t);
  const p = open(t, page(DRAWING));
  await within(drawn(p), 'drawn()');
  const w = await within(pressAndWait(p, 'do-not'), 'pressAndWait()');
  assert.equal(w.ok, false, 'pressAndWait() rejected');
  assert.ok(w.error instanceof assert.AssertionError, `an AssertionError, got: ${w.error}`);
  assert.equal(w.error.code, 'ERR_ASSERTION');
});

test('pressAndWait(): a press the host answers itself (answerNext) counts as its reply', T, async (t) => {
  holdNodeTimers(t);
  const server = fakeServer((params) => stateReply(`said ${params.name}`));
  const p = open(t, page(DRAWING), { call: server.call });
  await within(drawn(p), 'drawn()');
  p.answerNext('choice_press', stateReply('answered by the host'));
  const w = await within(pressAndWait(p, 'start'), 'pressAndWait()');
  assert.equal(w.ok, true, `pressAndWait() resolved: ${w.error}`);
  assert.deepEqual(w.value.result, stateReply('answered by the host').result);
  assert.equal(server.calls.filter((c) => c.params.name === 'choice_press').length, 0, 'not forwarded');
  assert.equal(p.els.said.textContent, 'answered by the host');
});

test('pressAndWait(): a press whose call starts after some promise turns still resolves with its reply', T, async (t) => {
  holdNodeTimers(t);
  const p = open(t, page(LATE_PRESS), { call: fakeServer((params) => stateReply(`said ${params.name}`)).call });
  await within(drawn(p), 'drawn()');
  const w = await within(pressAndWait(p, 'always'), 'pressAndWait()');
  assert.equal(w.ok, true, `pressAndWait() resolved: ${w.error}`);
  assert.deepEqual(w.value, stateReply('said choice_press'));
  assert.equal(p.els.said.textContent, 'said choice_press');
});

// ------------------------------------------------------------ the real page

test('the real page of core/views.js: drawn() and pressAndWait() on no timer', T, async (t) => {
  holdNodeTimers(t);
  const waits = { app: 'Codex', machine: 'a-computer', text: 'build the docs', state: 'waits', line: 'the line under the buttons', said: 'The job waits for your answer.' };
  const started = { ...waits, state: 'started', said: 'Started.' };
  const server = fakeServer((params) => {
    if (params.name === 'choice_state') return { result: { structuredContent: waits } };
    if (params.name === 'choice_press') return { result: { structuredContent: started } };
    return { error: { code: -32601, message: `unknown tool ${params.name}` } };
  });
  const p = open(t, CHOICE_PAGE, { call: server.call, toolInput: { id: 'job-9' } });
  const d = await within(drawn(p), 'drawn()');
  assert.equal(d.ok, true, `drawn() resolved: ${d.error}`);
  assert.equal(p.els.buttons.hidden, false, 'the buttons are shown while the job waits');
  assert.equal(p.els.text.textContent, 'build the docs');
  assert.equal(p.els.said.textContent, waits.said);
  assert.deepEqual(p.toolCalls('choice_state')[0].params.arguments, { id: 'job-9' });

  const w = await within(pressAndWait(p, 'start'), 'pressAndWait()');
  assert.equal(w.ok, true, `pressAndWait() resolved: ${w.error}`);
  assert.deepEqual(w.value, { result: { structuredContent: started } });
  assert.deepEqual(p.toolCalls('choice_press')[0].params.arguments, { id: 'job-9', choice: 'start' });
  assert.equal(p.els.said.textContent, 'Started.');
  assert.equal(p.els.buttons.hidden, true, 'no buttons once the job does not wait');
});
