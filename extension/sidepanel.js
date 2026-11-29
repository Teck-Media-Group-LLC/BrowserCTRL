const api=globalThis.browser?.runtime ? browser : chrome;
const $=id=>document.getElementById(id);
// Shared helpers (ui/ui.js). node() is the only way text reaches the DOM here.
const { node, icon, pill, button: uiButton, callout, emptyState, disclosure, kv, formatClock, agoText, siteName, notify, confirmDialog } = BCUI;
let selected=null, run=null, polling=false;
let pluginReviewTimer = null;
const params=new Map(), bindings=new Map();
// ---- Workflows tab ---------------------------------------------------------
function notice(error){$('notice').textContent=error?.message || String(error || '');}
const RUN_STATE_LABELS={ready:'Ready',running:'Running',paused:'Paused',blocked:'Stopped. Needs a person to check',needs_review:'Needs a person to check',needs_agent:'Needs the agent',completed:'Done',canceled:'Canceled',failed:'Failed'};
function runStateLabel(state){return RUN_STATE_LABELS[state] || String(state ?? '');}
function runStateTone(state){return state==='completed'?'ok':['blocked','needs_review','needs_agent','paused'].includes(state)?'warn':state==='failed'?'danger':state==='running'?'info':'';}
async function request(op,args={}){
  const result=await api.runtime.sendMessage({type:'BROWSERCTRL_FLOW_ADMIN',op,...args});
  if(result?.success!==true)throw Error(result?.error || 'Your agent app is not reachable. Start it, then try again.');
  return result;
}
function handler(id,fn){$(id).addEventListener('click',()=>Promise.resolve().then(fn).catch(notice));}
async function refresh(){
  const result=await request('list'); $('library').replaceChildren();
  for(const flow of result.flows || []){
    const button=node('button',flow.name,'btn flow');button.type='button';button.append(node('small',`${flow.executionMode==='automation-v1'?'Runs here, no agent needed':'Guided by an agent'} · ${flow.steps} steps`));
    button.addEventListener('click',()=>load(flow.name).catch(notice));$('library').append(button);
  }
  if(!result.flows?.length)$('library').append(node('p','No workflows yet. Create one, or import a shared package.','muted'));
  const history=await request('automation',{operation:'runs'});$('runs').replaceChildren();
  for(const item of history.runs || []){
    const button=node('button',`${item.name} · ${runStateLabel(item.state)} (${item.nextStep}/${item.totalSteps})`,'btn flow');button.type='button';
    button.addEventListener('click',async()=>{try{const result=await request('automation',{operation:'status',runId:item.runId});showRun(result.run);$('authorize').checked=false;}catch(e){notice(e);}});$('runs').append(button);
  }
  if(!history.runs?.length)$('runs').append(node('p','Nothing has run yet.','muted'));
  notice('');
}
async function load(name){
  selected=(await request('get',{name})).flow;
  $('definition').value=JSON.stringify(selected,null,2);$('editor-section').hidden=false;$('definition-details').open=true;$('editor-title').textContent=selected.name;
  const executable=selected.executionMode==='automation-v1';$('setup').hidden=!executable;$('save').disabled=!executable;$('export').disabled=!executable;
  $('definition-note').textContent=executable
    ? (selected.verification?.unattendedReplayVerified===false
      ? 'Supervised acceptance required: this automation has not passed an unattended live run. Review its setup, actions and checks before authorizing.'
      : 'Review all actions and literal values before sharing or running.')
    : 'Guided by an agent: this procedure needs an agent. Prose instructions cannot be run automatically.';
  if(executable)await setup();
}
async function setup(){
  params.clear();bindings.clear();$('parameters').replaceChildren();$('bindings').replaceChildren();
  const serialized=JSON.stringify(selected), keys=new Set([...serialized.matchAll(/\{\{([a-zA-Z][a-zA-Z0-9_]*)\}\}/g)].map(m=>m[1]));
  for(const key of keys){const label=node('label',selected.params?.[key]?.description || key,'fld'),input=document.createElement('input');input.type='text';input.autocomplete='off';label.append(input);$('parameters').append(label);params.set(key,input);}
  const tabs=await api.tabs.query({});
  for(const [alias,spec] of Object.entries(selected.bindings)){
    const label=node('label',`${alias} · ${spec.url}`,'fld'), select=document.createElement('select');
    const blank=node('option','Choose a tab');blank.value='';select.append(blank);
    for(const tab of tabs.filter(t=>/^https?:/.test(t.url || ''))){const option=node('option',`${tab.title} · ${tab.url}`);option.value=String(tab.id);select.append(option);}
    label.append(select);$('bindings').append(label);bindings.set(alias,select);
  }
}
function showRun(value){
  notice('');
  run=value;$('run-section').hidden=false;$('run-state').textContent=runStateLabel(run.state);$('run-state').className='pill'+(runStateTone(run.state)?' '+runStateTone(run.state):'');$('run-state').dataset.state=String(run.state ?? '');$('progress').max=run.totalSteps;$('progress').value=run.nextStep;
  $('run-error').textContent=run.error || '';
  $('run-context').textContent=JSON.stringify({runId:run.runId,params:run.params,tabs:run.bindings,guards:run.guards,stopIf:run.stopIf,handoff:run.handoff},null,2);
  $('recoveries').replaceChildren();
  for(const recovery of run.handoff?.allowedRecoveries || []) {
    const button=node('button',`UI recovery: ${recovery.label}`,'btn');button.type='button';
    button.addEventListener('click',async()=>{try{
      if(!$('authorize').checked)throw Error('Review and authorize the recovery first.');
      showRun((await request('automation',{operation:'recover',runId:run.runId,digest:run.digest,recoveryKey:recovery.key,authorize:true})).run);$('authorize').checked=false;
    }catch(e){notice(e);}});$('recoveries').append(button);
  }
  $('steps').replaceChildren();for(const [i,step] of run.steps.entries()){
    const item=node('li',`${step.label} · ${step.target} / ${step.tool}${i<run.nextStep?' ✓':''}`,i<run.nextStep?'done':'');
    if(step.args){const details=document.createElement('details');details.append(node('summary','Action values and checks'),node('pre',JSON.stringify({args:step.args,choose:step.choose,before:step.before,after:step.after,skipIf:step.skipIf,returnToBinding:step.returnToBinding},null,2),'raw'));item.append(details);}
    if(step.recoveries?.length){const details=document.createElement('details');details.append(node('summary',`${step.recoveries.length} reviewed UI recovery choices`),node('pre',JSON.stringify(step.recoveries,null,2),'raw'));item.append(details);}
    $('steps').append(item);
  }
  $('start').disabled=['running','completed','canceled','needs_agent'].includes(run.state);
  $('start').textContent=['paused','blocked','needs_review'].includes(run.state)?'Resume workflow':'Run workflow';
  $('pause-run').disabled=run.state!=='running';$('cancel-run').disabled=['completed','canceled'].includes(run.state);
}
handler('refresh',refresh);
handler('storage-settings',()=>api.runtime.openOptionsPage());
$('definition').addEventListener('input',()=>{$('setup').hidden=true;$('export').disabled=true;$('definition-note').textContent='Unsaved changes. Save before previewing or exporting this definition.';});
handler('new',async()=>{selected=await (await fetch('automation-example.json')).json();$('definition').value=JSON.stringify(selected,null,2);$('editor-section').hidden=false;$('definition-details').open=true;$('editor-title').textContent='New workflow';$('save').disabled=false;$('export').disabled=true;$('setup').hidden=true;});
handler('save',async()=>{const flow=JSON.parse($('definition').value);await request('save-automation',{flow,overwrite:$('overwrite').checked});$('overwrite').checked=false;await refresh();await load(flow.name);});
handler('export',async()=>{
  const result=await request('export-automation',{name:selected.name});
  const name=selected.name;
  await confirmDialog({
    title:'Export this workflow?', iconName:'info', tone:'primary', confirmLabel:'Export', safeLabel:'Do not export',
    body:['Check the file for names, website addresses and other personal data before you share it. Run values and run history are not included.'],
    onConfirm:()=>{
      const url=URL.createObjectURL(new Blob([JSON.stringify(result.bundle,null,2)],{type:'application/json'}));
      const a=document.createElement('a');a.href=url;a.download=`${name}.automation.json`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }
  });
});
$('import-btn').addEventListener('click',()=>$('import').click());
$('import').addEventListener('change',async event=>{try{const file=event.target.files[0];if(!file)return;if(file.size>1048576)throw Error('Package exceeds 1 MB.');const bundle=JSON.parse(await file.text());await request('import-automation',{bundle});await refresh();await load(bundle.definition.name);}catch(e){notice(e);}finally{event.target.value='';}});
handler('preview',async()=>{
  const values=Object.fromEntries([...params].map(([key,input])=>[key,input.value]));
  const tabs=Object.fromEntries([...bindings].map(([alias,select])=>[alias,Number(select.value)]));
  const result=await request('automation',{operation:'preview',name:selected.name,params:values,tabs});showRun(result.run);$('authorize').checked=false;
});
handler('start',async()=>{if(!$('authorize').checked)throw Error('Review and authorize this run first.');showRun((await request('automation',{operation:'start',runId:run.runId,digest:run.digest,authorize:true})).run);$('authorize').checked=false;});
for(const [id,operation] of [['pause-run','pause'],['cancel-run','cancel']])handler(id,async()=>showRun((await request('automation',{operation,runId:run.runId})).run));

// ---- Shell: four tabs, one at a time ---------------------------------------
const TABS=['home','plugins','sessions','workflows'];
let currentTab='home';
function showTab(name){
  currentTab=name;
  for(const tab of TABS){
    $(tab).hidden=tab!==name;
    const nav=$(`${tab}-nav`);
    if(tab===name)nav.setAttribute('aria-current','page'); else nav.removeAttribute('aria-current');
  }
}
function notifyError(error){notify(error,'error');}
async function openSettings(hash=''){
  try{await api.tabs.create({url:api.runtime.getURL('options.html'+hash)});}
  catch{await api.runtime.openOptionsPage();}
}

// ---- Reviews tab: site plugins and tools built into websites ----------------
// Snapshot activation synchronously inside a trusted click. No timers, polling,
// content-script messages or programmatic clicks can create this flag.
function pluginActivation(event) {
  return { userActivation: event?.isTrusted === true && navigator.userActivation?.isActive === true, activatedAt: Date.now() };
}
async function pluginRequest(op, args, activation) {
  const result = await api.runtime.sendMessage({ type: 'SITE_PLUGIN_ADMIN', op, ...args, ...activation });
  if (!result?.success) throw Error(result?.error || result?.code || 'That did not work. Try again.');
  return result;
}
// Every admin button snapshots activation from its own click before anything else runs.
function pluginButton(text, fn, className = 'btn sm') {
  const button = node('button', text, className);
  button.type = 'button';
  button.addEventListener('click', event => {
    const activation = pluginActivation(event);
    let outcome;
    try { outcome = fn(activation); } catch (error) { outcome = Promise.reject(error); }
    Promise.resolve(outcome).catch(notifyError);
  });
  return button;
}
function pluginDetails(parent, title, value) {
  const detail = document.createElement('details');
  detail.append(node('summary', title), node('pre', JSON.stringify(value, null, 2), 'raw'));
  parent.append(detail);
}
function pluginPendingGroups(pending, plugins) {
  const byPlugin = new Map();
  for (const item of Array.isArray(pending) ? pending : []) {
    if (!item || (item.status && item.status !== 'proposed')) continue;
    const list = byPlugin.get(item.pluginId) || [];
    list.push(item);
    byPlugin.set(item.pluginId, list);
  }
  const groups = [];
  for (const [pluginId, items] of byPlugin) {
    const plugin = (Array.isArray(plugins) ? plugins : []).find(entry => entry && entry.id === pluginId) || null;
    const history = Array.isArray(plugin?.history) ? plugin.history : [];
    const sorted = [...items].sort((a, b) => a.revision - b.revision);
    const tip = sorted[sorted.length - 1];
    const stackedRevs = Array.isArray(tip.stack?.revisions) ? tip.stack.revisions.filter(n => Number.isSafeInteger(n)) : [];
    const covered = new Set(stackedRevs);
    const describe = revision => {
      const proposed = history.find(entry => entry && entry.revision === revision && entry.decision === 'proposed');
      return { revision, source: proposed?.source || '', reason: proposed?.reason || '', at: proposed?.at || '' };
    };
    groups.push({
      pluginId,
      tip,
      stack: tip.stack || null,
      changes: [...stackedRevs, tip.revision].map(describe),
      olderDrafts: sorted.filter(item => item.revision !== tip.revision && !covered.has(item.revision))
    });
  }
  return groups;
}
function pluginHistoryRows(plugin) {
  return (Array.isArray(plugin?.history) ? plugin.history : []).map(entry => ({
    revision: entry.revision,
    decision: entry.decision || '',
    display: entry.source === 'restore' && entry.decision === 'proposed' ? 'restored' : (entry.decision || ''),
    at: entry.at || '',
    source: entry.source || '',
    reason: entry.reason || ''
  }));
}
function pluginDiffBase(review) {
  if (!review || typeof review !== 'object') return null;
  if (Object.hasOwn(review, 'diffBaseRevision')) return Number.isSafeInteger(review.diffBaseRevision) ? review.diffBaseRevision : null;
  const active = review.local && review.local.active && review.local.active.revision;
  return Number.isSafeInteger(active) ? active : null;
}
function pluginRenderHistory(plugin) {
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = (plugin?.id || 'plugin') + ' · past decisions';
  details.append(summary);
  const body = document.createElement('div');
  body.className = 'body';
  const words = { proposed: 'suggested', approved: 'approved', rejected: 'rejected', superseded: 'replaced by a newer draft', restored: 'restored from an older version' };
  for (const row of pluginHistoryRows(plugin)) {
    const line = document.createElement('p');
    line.textContent = 'Version ' + row.revision + ' · ' + (words[row.display] || row.display || 'updated') + ' · ' + (row.at || 'unknown time') + ' · by ' + (row.source || 'unknown') + ' · ' + (row.reason || 'no reason given');
    body.append(line);
  }
  details.append(body);
  return details;
}
function pluginRenderPending(parent, groups, onReview) {
  parent.replaceChildren();
  if (!groups.length) {
    parent.append(emptyState('check', 'Nothing is waiting for you', 'When an agent suggests a site plugin, or a change to one, it appears here for your decision.'));
    return parent;
  }
  for (const group of groups) {
    const card = node('div', '', 'card attn stack-s');
    const top = node('div', '', 'row top');
    const avatar = node('span', '', 'avatar warn');
    avatar.append(icon('puzzle'));
    const text = node('div', '', 'grow');
    text.append(node('h3', group.pluginId));
    const latest = group.changes[group.changes.length - 1];
    const when = latest && latest.at ? agoText(Date.parse(latest.at)) : '';
    text.append(node('p', (group.changes.length > 1 ? group.changes.length + ' changes sent together' : 'Waiting for your decision') + ' · version ' + group.tip.revision + (when ? ' · ' + when : ''), 't-small muted'));
    top.append(avatar, text);
    card.append(top);
    const review = node('button', 'Review changes', 'btn primary block');
    review.type = 'button';
    if (typeof onReview === 'function') review.addEventListener('click', event => onReview(group.pluginId, group.tip.revision, event));
    card.append(review);
    if (group.changes.length > 1) {
      const details = document.createElement('details');
      details.append(node('summary', 'What was sent (' + group.changes.length + ' changes)'));
      const body = node('div', '', 'body');
      for (const change of group.changes) body.append(node('p', 'Version ' + change.revision + ' · suggested by ' + (change.source || 'an agent') + ' · ' + (change.reason || 'no reason given') + (change.at ? ' · ' + change.at : '')));
      details.append(body);
      card.append(details);
    }
    if (group.olderDrafts.length) {
      const details = document.createElement('details');
      details.append(node('summary', 'Older drafts (' + group.olderDrafts.length + ')'));
      const body = node('div', '', 'body');
      for (const draft of group.olderDrafts) {
        const older = node('button', 'Review older draft (version ' + draft.revision + ')', 'btn sm');
        older.type = 'button';
        if (typeof onReview === 'function') older.addEventListener('click', event => onReview(group.pluginId, draft.revision, event));
        body.append(older);
      }
      details.append(body);
      card.append(details);
    }
    parent.append(card);
  }
  return parent;
}
function pluginReviewDiff(before, after) {
  const names = obj => obj && typeof obj === 'object' && !Array.isArray(obj) ? Object.keys(obj) : [];
  const bucket = (left, right) => {
    const added = [], removed = [], changed = [];
    for (const name of names(right)) {
      if (!left || !Object.hasOwn(left, name)) added.push(name);
      else if (JSON.stringify(left[name]) !== JSON.stringify(right[name])) changed.push(name);
    }
    for (const name of names(left)) if (!right || !Object.hasOwn(right, name)) removed.push(name);
    return { added, removed, changed };
  };
  const signalKey = signal => signal.kind + ':' + (signal.kind === 'attribute' ? signal.name : signal.kind === 'role_name' ? signal.role : signal.kind === 'structural' ? signal.role + (signal.haspopup ? ':' + signal.haspopup : '') : signal.kind);
  const weakened = [];
  for (const name of names(before?.elements)) {
    const next = after?.elements?.[name];
    if (!next) { weakened.push({ element: name, detail: 'element removed' }); continue; }
    for (const signal of before.elements[name].signals || []) {
      const match = (next.signals || []).find(item => signalKey(item) === signalKey(signal));
      if (!match) weakened.push({ element: name, detail: signal.kind + ' signal removed' });
      else if (signal.required === true && match.required !== true) weakened.push({ element: name, detail: signal.kind + ' signal no longer required' });
    }
  }
  const scopeBefore = Array.isArray(before?.siteScope) ? before.siteScope : [];
  const scopeAfter = Array.isArray(after?.siteScope) ? after.siteScope : [];
  return { elements: bucket(before?.elements, after?.elements), verbs: bucket(before?.verbs, after?.verbs), scope: { before: scopeBefore, after: scopeAfter, changed: JSON.stringify(scopeBefore) !== JSON.stringify(scopeAfter) }, weakened };
}
function pluginDiff(before, after, path = '') {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object' || Array.isArray(before) || Array.isArray(after)) return [{ path: path || 'definition', before, after }];
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(key => pluginDiff(before[key], after[key], path ? path + '.' + key : key));
}
function pluginEvidenceText(element, elements) {
  const lines = [];
  if (!element || typeof element !== 'object') return lines;
  const signals = Array.isArray(element.signals) ? element.signals : [];
  const automationNames = ['data-testid', 'data-test', 'data-qa', 'data-cy'];
  const automation = signals.find(signal => signal && signal.kind === 'attribute' && automationNames.includes(signal.name) && typeof signal.value === 'string');
  const attrLabel = signal => signal.name === 'data-testid' ? 'test id' : signal.name;
  if (element.anchor === true && automation) lines.push(element.description + ' is anchored on ' + attrLabel(automation) + ' ' + automation.value + '. An anchor is weaker evidence than an accessible name, and it is kept only when that id matches one visible element.');
  const structural = signals.find(signal => signal && signal.kind === 'structural' && typeof signal.role === 'string');
  const container = structural && typeof element.container === 'string' ? elements?.[element.container] : null;
  if (structural && container) {
    const words = { textbox: 'text box', button: 'button', combobox: 'combo box', searchbox: 'search box', menuitem: 'menu item', menuitemradio: 'menu item', option: 'option', link: 'link' }[structural.role] || structural.role;
    const popup = { menu: ' that opens a menu', listbox: ' that opens a list', tree: ' that opens a tree', grid: ' that opens a grid', dialog: ' that opens a dialog', true: ' that opens a popup' }[structural.haspopup] || '';
    const containerAutomation = (container.signals || []).find(signal => signal && signal.kind === 'attribute' && automationNames.includes(signal.name) && typeof signal.value === 'string');
    const id = containerAutomation ? ' (' + attrLabel(containerAutomation) + ' ' + containerAutomation.value + ')' : '';
    lines.push('the only ' + words + popup + ' inside ' + (container.description || element.container) + id + '. Structural evidence is weaker than an accessible name.');
  }
  return lines;
}
function pluginStepNotes(step, elements) {
  const notes = [];
  const label = name => (elements && elements[name] && elements[name].description) || name;
  const waitMs = Number.isInteger(step && step.waitMs) ? step.waitMs : 5000;
  if (step && step.element) notes.push('Waits up to ' + waitMs + ' ms for ' + label(step.element) + ' if it has not appeared.');
  else if (step && step.checks) notes.push('Waits up to ' + waitMs + ' ms for check targets if they have not appeared.');
  if (step && step.optional === true && step.when && (step.when.state === 'visible' || step.when.state === 'absent')) notes.push('Only if ' + label(step.when.element) + ' is ' + step.when.state + '.');
  return notes;
}
async function pluginReview(pluginId, revision, activation) {
  const review = await pluginRequest('review', { pluginId, revision }, activation);
  stopReviewTimer();
  const root = $('plugin-review'); root.replaceChildren();
  const definition = review.definition;
  const status = review.local.proposals.find(p => p.revision === review.revision)?.status;
  const diffBase = pluginDiffBase(review);
  const stackedRevisions = status === 'proposed' && Array.isArray(review.proposal?.stack?.revisions) ? review.proposal.stack.revisions : [];
  const structured = diffBase != null && review.previousDefinition ? pluginReviewDiff(review.previousDefinition, definition) : null;
  const historyRows = pluginHistoryRows({ history: review.local?.history });
  const provenance = review.proposal?.provenance || {};
  const verbs = Object.entries(definition.verbs || {}).map(([name, verb]) => pluginDescribeVerb(name, verb, definition.elements));
  const weakClues = pluginWeakClues(definition);
  const sends = verbs.some(verb => verb.sensitive || verb.riskyCount > 0);
  const warnings = pluginReviewWarnings({ sends, weakClues, structured });
  const decidable = status === 'proposed' || (status === 'approved' && !review.local.active);

  // 1. Where am I, and what is this?
  root.append(reviewBackButton());
  const head = node('div', '', 'stack-s');
  const pills = node('div', '', 'row wrap');
  pills.append(pill('info', 'puzzle', 'Site plugin'));
  if (stackedRevisions.length) pills.append(pill('warn', 'clock', 'Update · ' + (stackedRevisions.length + 1) + ' changes'));
  else if (status === 'proposed') pills.append(pill('warn', 'clock', diffBase == null ? 'New plugin' : 'Update'));
  else if (review.local.active) pills.append(pill('ok', 'check', 'On'));
  else if (status === 'approved') pills.append(pill('', 'pause', 'Off'));
  head.append(pills);
  const title = node('h1', definition.title);
  title.id = 'review-title';
  title.tabIndex = -1;
  head.append(title);
  head.append(node('p', 'Teaches agents to use ' + (definition.siteScope || []).map(siteName).join(', ') + '. It cannot do anything until you approve it.', 'muted'));
  root.append(head);
  if (status === 'proposed') {
    const rowForTip = historyRows.find(item => item.revision === review.revision && item.decision === 'proposed');
    root.append(callout('info', 'info', '', pluginProposerText(provenance, rowForTip)));
  } else if (!decidable && !review.local.active) {
    root.append(callout('info', 'info', '', 'This version is no longer waiting for a decision.'));
  }

  // 2. What approving allows, in plain steps; risky steps stand out.
  const does = node('section', '', 'card stack-s');
  does.setAttribute('aria-labelledby', 'review-does');
  const doesTitle = node('h2', 'What this will let agents do');
  doesTitle.id = 'review-does';
  does.append(doesTitle);
  if (!verbs.length) does.append(node('p', 'This plugin has no actions.', 'muted'));
  for (const verb of verbs) {
    const block = node('div', '', 'stack-s');
    const verbHead = node('div', '', 'row wrap');
    verbHead.append(node('h3', verb.title));
    if (verb.sensitive || verb.riskyCount) verbHead.append(pill('danger', 'send', 'Sends or changes things'));
    block.append(verbHead);
    if (verb.description) block.append(node('p', verb.description, 't-small muted'));
    block.append(node('p', verb.steps.length + (verb.steps.length === 1 ? ' step:' : ' steps:'), 't-small muted'));
    const list = node('ol', '', 'steps');
    for (const step of verb.steps) {
      const item = node('li', '', step.risky ? 'risky' : '');
      const body = node('div', '', 'stack-s');
      const line = node('span', '', 'row wrap');
      if (step.risky) line.append(icon('send', 'sm'));
      line.append(pluginRenderParts(step.parts));
      if (step.risky) line.append(pill('danger', 'alert', 'Sends'));
      body.append(line);
      if (step.risky) body.append(node('span', step.riskText, 't-small ink'));
      for (const note of step.notes) body.append(node('span', note, 't-small muted'));
      if (!step.known) body.append(node('span', 'The exact step is listed under Technical details.', 't-small muted'));
      item.append(body);
      list.append(item);
    }
    block.append(list);
    does.append(block);
  }
  root.append(does);

  // 3. Where it works.
  const where = node('section', '', 'card stack-s');
  where.setAttribute('aria-labelledby', 'review-where');
  const whereTitle = node('h2', 'Where it works');
  whereTitle.id = 'review-where';
  where.append(whereTitle);
  for (const scope of definition.siteScope || []) {
    const scopeText = pluginScopeText(scope);
    const line = node('div', '', 'row');
    line.append(icon('globe'), node('span', scopeText.text));
    where.append(line);
    if (scopeText.wildcard) where.append(callout('warn', 'alert', 'Wide reach:', 'a wildcard covers every matching website, not just one.'));
  }
  if (structured) where.append(node('p', structured.scope.changed ? 'Where it works changed in this update.' : 'Where it works did not change in this update.', 't-small muted'));
  root.append(where);

  // 4. Warnings first: weaker clues, weakened signals, wider reach.
  if (weakClues.length || (structured && (structured.weakened.length || structured.scope.changed))) {
    const warn = callout('warn', 'alert', '', '');
    warn.classList.add('plugin-weaken');
    const body = warn.lastChild;
    body.append(node('b', weakClues.length ? 'Less certain: ' + weakClues.length + (weakClues.length === 1 ? ' control is' : ' controls are') + ' found by a weaker clue' : 'Check these changes carefully'));
    const lines = node('div', '', 'review-lines stack-s');
    for (const clue of weakClues) lines.append(node('p', clue.text, 'plugin-evidence-weak t-small'));
    if (weakClues.length) lines.append(node('p', 'That works today, but a weaker clue breaks more easily when the website changes. If it does, the plugin stops and tells you rather than guessing.', 't-small'));
    if (structured && structured.scope.changed) lines.append(node('p', 'The websites this plugin works on changed in this update.', 'plugin-weaken t-small'));
    if (structured && structured.weakened.length) {
      lines.append(node('p', 'This update makes it easier for the plugin to pick the wrong control: some clues were removed or are no longer required.', 'plugin-weaken t-small'));
      for (const item of structured.weakened) lines.append(node('p', item.element + ': ' + item.detail, 'plugin-weaken t-small'));
    }
    body.append(lines);
    root.append(warn);
  }

  // 5. What changed, and stacked drafts explained once.
  const changes = document.createElement('details');
  changes.open = Boolean(structured);
  const changeRows = structured ? pluginChangeRows(structured, review.previousDefinition, definition) : [];
  changes.append(node('summary', structured ? 'Changes since the version you approved (' + changeRows.length + ')' : 'Changes'));
  const changeBody = node('div', '', 'body');
  if (!structured) changeBody.append(node('p', 'This is the first version, so there is nothing to compare it with.', 'muted'));
  else if (!changeRows.length) changeBody.append(node('p', 'Nothing differs from the approved version.', 'muted'));
  for (const row of changeRows) {
    const line = node('div', '', 'row top');
    line.append(pill(row.kind === 'added' ? 'ok' : row.kind === 'removed' ? 'danger' : 'warn', '', row.kind === 'added' ? 'Added' : row.kind === 'removed' ? 'Removed' : 'Changed'));
    line.append(node('span', row.what + ': ' + row.label));
    changeBody.append(line);
  }
  if (stackedRevisions.length) {
    const count = stackedRevisions.length + 1;
    changeBody.append(node('p', 'The agent sent this as ' + count + ' drafts in a row. Approving applies all ' + count + ' together; rejecting discards all ' + count + '.', 'muted'));
    const draftList = node('ol');
    for (const rev of [...stackedRevisions, review.revision]) {
      const row = historyRows.find(item => item.revision === rev && item.decision === 'proposed') || historyRows.find(item => item.revision === rev);
      draftList.append(node('li', 'Version ' + rev + ' · suggested by ' + (row?.source || 'an agent') + ' · ' + (row?.reason || 'no reason given') + ' · ' + pluginTimeText(row?.at)));
    }
    changeBody.append(draftList);
  }
  changes.append(changeBody);
  root.append(changes);

  // 6. Technical details: never required to decide, always there to verify.
  const technical = document.createElement('details');
  technical.append(node('summary', 'Technical details'));
  const techBody = node('div', '', 'body');
  techBody.append(kv([
    ['Version', review.revision],
    ['Compared with', diffBase == null ? 'nothing approved yet' : 'approved version ' + diffBase],
    ['Fingerprint', review.digest, 'mono'],
    ['Suggested by', provenance.source || 'unknown'],
    ['Parent version', provenance.parentRevision ?? 'none'],
    ['Reason', provenance.reason || 'none']
  ]));
  for (const [name, element] of Object.entries(definition.elements || {})) {
    const ancestry = []; let current = name;
    while (current) { ancestry.unshift(current); current = definition.elements[current]?.container; }
    pluginDetails(techBody, `Control ${name} · ${ancestry.join(' → ')}`, element);
  }
  for (const verb of verbs) pluginDetails(techBody, `Action ${verb.name}${verb.sensitive ? ' · sensitive' : ''} · ${verb.steps.length} steps`, definition.verbs[verb.name]);
  if (structured) {
    const table = document.createElement('table');
    table.className = 'diff';
    const header = document.createElement('tr'); for (const label of ['Path / affected control or action', 'Before', 'After']) header.append(node('th', label)); table.append(header);
    const changesList = pluginDiff(review.previousDefinition, definition);
    const changedElements = new Set(changesList.filter(change => change.path.startsWith('elements.')).map(change => change.path.split('.')[1]));
    const depends = (name, def) => { for (let current = name; current; current = def.elements[current]?.container) if (changedElements.has(current)) return true; return false; };
    const affected = new Set(changesList.filter(change => change.path.startsWith('verbs.')).map(change => change.path.split('.')[1]));
    for (const def of [review.previousDefinition, definition]) for (const [name, verb] of Object.entries(def.verbs)) {
      const references = [...verb.identityElements, ...verb.guards, ...verb.postconditions, ...verb.steps.flatMap(step => [step, ...(step.before || []), ...(step.after || []), ...(step.checks || [])])];
      if (references.some(ref => depends(typeof ref === 'string' ? ref : ref.element, def))) affected.add(name);
    }
    techBody.append(node('p', 'Affected actions: ' + (changesList.some(change => change.path.startsWith('siteScope')) ? 'all (where it works changed)' : [...affected].join(', ') || 'none')));
    for (const change of changesList) {
      const row = document.createElement('tr'); row.append(node('td', change.path), node('td', JSON.stringify(change.before) ?? '(removed / absent)'), node('td', JSON.stringify(change.after) ?? '(removed / absent)')); table.append(row);
    }
    techBody.append(table);
  }
  pluginDetails(techBody, 'Proposal and local decisions (raw)', { proposal: review.proposal, local: review.local });
  techBody.append(node('p', 'A test run only checks the first conditions. Later steps are verified for real the first time an agent uses them.', 'muted'));
  technical.append(techBody);
  root.append(technical);

  // 7. Acknowledgement (friction only; the trusted click, nonce and fingerprint decide) and consent.
  let ack = null;
  if (decidable && warnings.length) {
    const label = node('label', '', 'callout danger check');
    label.setAttribute('for', 'review-ack');
    ack = document.createElement('input');
    ack.type = 'checkbox';
    ack.id = 'review-ack';
    label.append(ack);
    const text = node('span');
    text.append(node('b', "I've read the warnings above. "), document.createTextNode(pluginAckText(warnings)));
    label.append(text);
    root.append(label);
  }
  if (decidable) root.append(node('p', 'After approving, agents can use these actions without asking you each time, including any that send. Buttons that look destructive, like Delete, still ask you.', 'plugin-consent t-small'));

  // 8. Sticky footer: decision buttons next to the consent, plus a visible countdown.
  const footer = node('div', '', 'footbar review-footer');
  const actions = node('div', '', 'btn-row');
  const countdown = node('p', '', 't-small muted countdown');
  const live = node('span', '', 'sr-only');
  live.setAttribute('aria-live', 'polite');
  let expired = false;
  let approve = null;
  if (decidable) {
    const op = status === 'approved' ? 're_enable' : 'approve';
    if (status === 'proposed') {
      const count = stackedRevisions.length + 1;
      const reject = node('button', count > 1 ? 'Reject all ' + count : 'Reject', 'btn danger-quiet');
      reject.type = 'button';
      reject.prepend(icon('x'));
      reject.addEventListener('click', () => confirmDialog({
        title: count > 1 ? 'Reject these ' + count + ' drafts?' : 'Reject this draft?',
        body: [review.local.active ? 'The version you approved before (version ' + review.local.active.revision + ') stays on and nothing else changes. The agent can suggest again.' : 'Nothing is turned on. The agent can suggest again.'],
        confirmLabel: count > 1 ? 'Reject all ' + count : 'Reject',
        safeLabel: 'Keep reviewing',
        onConfirm: event => {
          // The confirm click is its own fresh gesture; snapshot it here, before any await.
          const clicked = pluginActivation(event);
          return pluginRequest('reject', { pluginId, revision }, clicked).then(() => {
            leaveReview(count > 1 ? 'Rejected all ' + count + ' drafts. Nothing changed for agents.' : 'Rejected. Nothing changed for agents.', 'ok', clicked, pluginId);
          });
        }
      }));
      actions.append(reject);
    }
    approve = pluginButton(op === 'approve' ? (sends ? 'Approve and allow sending' : 'Approve') : 'Turn back on', async clicked => {
      if (ack && !ack.checked) throw Error('Tick the box to confirm you read the warnings.');
      if (expired || Date.now() >= review.expiresAt) throw Error('This review timed out. Press Reopen review to look at it again.');
      await pluginRequest(op, { nonce: review.nonce, digest: review.digest }, clicked);
      leaveReview(op === 'approve' ? 'Approved. Agents can now use ' + definition.title + '.' : definition.title + ' is back on.', 'ok', clicked, pluginId);
    }, 'btn primary');
    approve.prepend(icon('check'));
    if (ack) { approve.disabled = true; ack.addEventListener('change', () => { approve.disabled = !ack.checked || expired; }); }
    actions.append(approve);
    const reopen = pluginButton('Reopen review', clicked => pluginReview(pluginId, revision, clicked), 'btn block');
    reopen.hidden = true;
    footer.append(actions, reopen, countdown, live);
    reviewCountdown(review.expiresAt, {
      text: value => { countdown.textContent = value; },
      say: value => { live.textContent = value; },
      expired: () => {
        expired = true;
        if (approve) approve.disabled = true;
        countdown.textContent = 'This review timed out for your safety.';
        live.textContent = 'This review timed out. Press Reopen review to continue.';
        reopen.hidden = false;
      }
    });
  } else if (review.local.active) {
    footer.append(actions);
  }
  if (review.local.active && !decidable) actions.append(pluginButton('Turn plugin off', async clicked => {
    await pluginRequest('disable', { pluginId }, clicked);
    leaveReview(definition.title + ' is turned off. Agents can no longer use it.', 'ok', clicked, pluginId);
  }, 'btn danger-quiet'));
  if (actions.childNodes.length) root.append(footer);
  openReviewPane();
}
function reviewBackButton() {
  const back = node('button', '', 'btn ghost sm');
  back.type = 'button';
  back.id = 'review-back';
  back.append(document.createTextNode('← All reviews'));
  back.addEventListener('click', () => closeReviewPane());
  return back;
}
function openReviewPane() {
  $('plugin-list-view').hidden = true;
  $('plugin-review').hidden = false;
  const heading = $('review-title');
  if (heading) heading.focus();
  window.scrollTo?.(0, 0);
}
function closeReviewPane() {
  stopReviewTimer();
  $('plugin-review').hidden = true;
  $('plugin-review').replaceChildren();
  $('plugin-list-view').hidden = false;
  $('plugins-title').focus();
}
function stopReviewTimer() { clearInterval(pluginReviewTimer); pluginReviewTimer = null; }
// Visible countdown derived from review.expiresAt. Announced at 30s and 10s only.
function reviewCountdown(expiresAt, view) {
  stopReviewTimer();
  let said30 = false, said10 = false;
  const tick = () => {
    const left = expiresAt - Date.now();
    if (left <= 0) { stopReviewTimer(); view.expired(); return; }
    view.text('This review is valid for another ' + formatClock(left) + '.');
    if (left <= 30000 && !said30) { said30 = true; view.say('30 seconds left on this review.'); }
    if (left <= 10000 && !said10) { said10 = true; view.say('10 seconds left on this review.'); }
  };
  tick();
  if (expiresAt > Date.now()) pluginReviewTimer = setInterval(tick, 1000);
}
function leaveReview(message, kind, activation, pluginId) {
  closeReviewPane();
  if (pluginId) dropPending(pluginId);
  notify(message, kind);
  // Best effort: the gesture may be too old by now, in which case the next click refreshes.
  if (activation) pluginRefresh(activation).catch(() => {});
}
function pluginTimeText(at) {
  const ms = Date.parse(at);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString() : (at || 'unknown time');
}
function pluginRenderParts(parts) {
  const span = node('span');
  for (const part of parts) span.append(part.strong ? node('b', part.text) : document.createTextNode(part.text));
  return span;
}
// ---- Plain-language view models. Pure: no DOM, no messages. All values stay data. ----
const PLUGIN_SEND_WORDS = /\b(send|submit|post|publish|save|delete|remove|pay|purchase|buy|confirm|transfer|invite|share)\b/i;
function pluginElementLabel(elements, name) {
  const description = elements && elements[name] && elements[name].description;
  return typeof description === 'string' && description ? description : String(name || 'a control');
}
function pluginLabelLooksLikeSend(element) {
  const signals = Array.isArray(element && element.signals) ? element.signals : [];
  return signals.some(signal => signal && ['role_name', 'text', 'label'].includes(signal.kind) && typeof (signal.kind === 'role_name' ? signal.name : signal.value) === 'string' && PLUGIN_SEND_WORDS.test(signal.kind === 'role_name' ? signal.name : signal.value));
}
function pluginVerbTitle(name) {
  const text = String(name || '').replace(/_/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : 'Action';
}
// One step as plain parts. A step is risky when the plugin marks it sensitive, or
// when the control it clicks is found by a name like Send/Delete. Never from description prose.
function pluginDescribeStep(step, verb, elements) {
  const el = name => ({ text: pluginElementLabel(elements, name), strong: true });
  const value = (arg, fallback) => {
    if (arg && typeof arg === 'object' && typeof arg.param === 'string') {
      const description = verb && verb.params && verb.params[arg.param] && verb.params[arg.param].description;
      return [{ text: typeof description === 'string' && description ? description : arg.param, strong: true }, { text: ' (chosen by the agent)' }];
    }
    if (typeof arg === 'string') return [{ text: '"' + (arg.length > 60 ? arg.slice(0, 60) + '...' : arg) + '"', strong: true }];
    return [{ text: fallback }];
  };
  const result = { parts: [], risky: false, riskText: '', notes: pluginStepNotes(step, elements).filter(note => !note.startsWith('Waits up to')), known: true };
  if (step && Array.isArray(step.checks)) {
    result.parts = [{ text: 'Check that it worked (' + step.checks.length + (step.checks.length === 1 ? ' check)' : ' checks)') }];
    return result;
  }
  const tool = step && step.tool;
  const target = step && step.element ? el(step.element) : { text: 'a control' };
  if (tool === 'click_element') result.parts = [{ text: 'Click ' }, target];
  else if (tool === 'type_text') result.parts = [{ text: step.args && step.args.mode === 'append' ? 'Add ' : 'Type ' }, ...value(step.args && step.args.text, 'text'), { text: step.args && step.args.mode === 'append' ? ' to the end of ' : ' into ' }, target];
  else if (tool === 'press_key') result.parts = [{ text: 'Press the ' }, { text: String(step.args && step.args.key || 'a key'), strong: true }, { text: ' key' }];
  else if (tool === 'set_checkbox') result.parts = [{ text: step.args && step.args.checked === false ? 'Untick ' : step.args && step.args.checked === true ? 'Tick ' : 'Set ' }, target];
  else if (tool === 'select_option') result.parts = [{ text: 'Choose ' }, ...value(step.args && step.args.value, 'an option'), { text: ' in ' }, target];
  else if (tool === 'wait_for_text') result.parts = [{ text: 'Wait for the text ' }, ...value(step.args && step.args.text, 'to appear'), { text: ' to appear' }];
  else if (tool === 'wait_for_selector') result.parts = [{ text: 'Wait for ' }, target, { text: ' to appear' }];
  else { result.known = false; result.parts = [{ text: 'A step this screen cannot describe (' + String(tool || 'unknown') + ')' }]; }
  if (step && step.sensitive === true) { result.risky = true; result.riskText = 'The plugin marks this step as one that sends or changes something for real.'; }
  else if (tool === 'click_element' && step.element && pluginLabelLooksLikeSend(elements && elements[step.element])) { result.risky = true; result.riskText = 'This control is named like a send, save or delete button.'; }
  else if (tool === 'press_key' && verb && verb.sensitive === true && /(^|\+)Enter$/.test(String(step.args && step.args.key))) { result.risky = true; result.riskText = 'Pressing Enter here can send what was typed.'; }
  return result;
}
function pluginDescribeVerb(name, verb, elements) {
  const steps = (Array.isArray(verb && verb.steps) ? verb.steps : []).map(step => pluginDescribeStep(step, verb, elements));
  return { name, title: pluginVerbTitle(name), description: verb && typeof verb.description === 'string' ? verb.description : '', sensitive: Boolean(verb && verb.sensitive === true), steps, riskyCount: steps.filter(step => step.risky).length };
}
// Controls found by a weaker clue, using the existing evidence text.
function pluginWeakClues(definition) {
  const clues = [];
  const elements = definition && definition.elements || {};
  for (const element of Object.values(elements)) {
    for (const line of pluginEvidenceText(element, elements)) {
      const anchor = line.includes('anchored on');
      clues.push({ kind: anchor ? 'anchor' : 'position', element: element.description || '', text: anchor ? line : (element.description || 'A control') + ': ' + line });
    }
  }
  return clues;
}
function pluginChangeRows(structured, previous, next) {
  const rows = [];
  const label = (kind, name) => pluginElementLabel(next && next[kind], name) !== String(name) ? pluginElementLabel(next && next[kind], name) : pluginElementLabel(previous && previous[kind], name);
  for (const [kind, what, key] of [['added', 'Action', 'verbs'], ['changed', 'Action', 'verbs'], ['removed', 'Action', 'verbs'], ['added', 'Control', 'elements'], ['changed', 'Control', 'elements'], ['removed', 'Control', 'elements']]) {
    for (const name of structured[key][kind]) rows.push({ kind, what, label: key === 'elements' ? label('elements', name) : pluginVerbTitle(name) });
  }
  if (structured.scope.changed) rows.push({ kind: 'changed', what: 'Where it works', label: structured.scope.after.map(siteName).join(', ') || 'no websites' });
  return rows;
}
function pluginScopeText(scope) {
  const text = String(scope || '');
  if (text.includes('*')) return { text: 'Every website matching ' + text, wildcard: true };
  return { text: siteName(text) + ', every page on that website', wildcard: false };
}
function pluginSourceText(source) {
  const known = { agent: 'an agent', picker: 'you, using the control picker', import: 'an imported file', restore: 'a restore of an older version' };
  return known[source] || (source ? String(source) : 'an agent');
}
function pluginProposerText(provenance, row) {
  const source = pluginSourceText(provenance && provenance.source || row && row.source);
  const when = row && row.at ? agoText(Date.parse(row.at)) : '';
  const reason = provenance && provenance.reason || row && row.reason || '';
  return 'Suggested by ' + source + (when ? ', ' + when : '') + '. ' + (reason ? 'Reason given: "' + (reason.length > 300 ? reason.slice(0, 300) + '...' : reason) + '". ' : 'No reason was given. ') + 'Nothing changes until you approve.';
}
function pluginReviewWarnings({ sends, weakClues, structured }) {
  const list = [];
  if (sends) list.push('sends');
  if (weakClues && weakClues.length) list.push('weak');
  if (structured && structured.scope.changed) list.push('scope');
  if (structured && structured.weakened.length) list.push('weakened');
  return list;
}
function pluginAckText(warnings) {
  const parts = [];
  if (warnings.includes('sends')) parts.push('I understand this plugin can send or change things for me.');
  if (warnings.includes('weak')) parts.push('Some controls are found by weaker clues.');
  if (warnings.includes('scope')) parts.push('The websites it works on changed.');
  if (warnings.includes('weakened')) parts.push('Some clues were removed in this update.');
  return parts.join(' ');
}
async function pickNamedElement(pluginId, name, activation) {
  if (!/^[a-z][a-z0-9_]{0,47}$/.test(name) || ['constructor', 'prototype', '__proto__'].includes(name)) throw Error('Control name must be a short lowercase name, like send_button.');
  const result = await api.runtime.sendMessage({ type: 'SITE_PLUGIN_PICK', op: 'pick', pluginId, name, ...activation });
  if (!result?.success) throw Error(result?.error || result?.code || 'Choosing a control did not work. Try again.');
  notify(`Saved as a draft (version ${result.revision}). Nothing is approved or changed yet. Press Refresh to review it.`, 'ok');
}
// ---- Waiting-review state. The count is known only after a trusted click, because
// listing plugins is an admin request. Until then the badge stays hidden. ----
const reviews = { known: false, groups: [], at: 0 };
let reviewSeq = 0;
function updateBadge() {
  const badge = $('review-count');
  const count = reviews.groups.length;
  badge.hidden = !reviews.known || count === 0;
  badge.textContent = String(count);
  badge.setAttribute('aria-label', count + ' waiting');
  $('plugin-pending-title').textContent = reviews.known ? 'Waiting for you (' + count + ')' : 'Waiting for you';
}
function persistReviewHint() {
  // Read-only hint for the popup. It holds plugin ids and a count, no page data.
  try { api.storage?.local?.set?.({ browserctrlReviewHint: { count: reviews.groups.length, ids: reviews.groups.slice(0, 3).map(group => group.pluginId), at: Date.now() } }); } catch { /* the popup just shows no row */ }
}
function renderPendingSection() {
  pluginRenderPending($('plugin-pending'), reviews.groups, onReviewClick);
  updateBadge();
}
function setReviews(groups) {
  reviews.known = true;
  reviews.groups = groups;
  reviews.at = Date.now();
  renderPendingSection();
  persistReviewHint();
  renderHome();
}
function dropPending(pluginId) {
  reviewSeq += 1;
  reviews.groups = reviews.groups.filter(group => group.pluginId !== pluginId);
  reviews.known = true;
  reviews.at = Date.now();
  renderPendingSection();
  persistReviewHint();
  renderHome();
}
function onReviewClick(pluginId, revision, event) {
  const clicked = pluginActivation(event);
  showTab('plugins');
  Promise.resolve(pluginReview(pluginId, revision, clicked)).catch(notifyError);
}
function applyPluginList(result) {
  const select = $('plugin-pick-plugin'), previous = select.value;
  select.replaceChildren();
  for (const plugin of result.plugins || []) { const option = node('option', plugin.id); option.value = plugin.id; select.append(option); }
  if ([...select.options].some(option => option.value === previous)) select.value = previous;
  setReviews(pluginPendingGroups(result.pending, result.plugins));
  const historyRoot = $('plugin-history');
  historyRoot.replaceChildren();
  for (const plugin of result.plugins || []) {
    if (!plugin?.revision && !plugin?.history?.length) continue;
    historyRoot.append(pluginRenderHistory(plugin));
  }
  if (!historyRoot.childNodes.length) historyRoot.append(node('p', 'No decisions yet.', 'muted'));
  const active = $('plugin-active');
  active.replaceChildren();
  const list = node('ul', '', 'list');
  for (const p of result.plugins || []) {
    const approved = p.active?.revision || [...p.proposals].reverse().find(proposal => proposal.status === 'approved')?.revision;
    if (!approved) continue;
    const item = node('li');
    const avatar = node('span', '', 'avatar' + (p.active ? '' : ' mute'));
    avatar.append(icon('puzzle'));
    const text = node('div', '', 'grow');
    text.append(node('span', p.id, 't'), node('span', (p.active ? 'On' : 'Turned off by you') + ' · version ' + approved, 's'));
    item.append(avatar, text, p.active ? pill('ok', 'check', 'On') : pill('', 'pause', 'Off'), pluginButton('Open', clicked => pluginReview(p.id, approved, clicked)));
    list.append(item);
  }
  if (list.childNodes.length) { const card = node('div', '', 'card flat'); card.append(list); active.append(card); }
  else active.append(node('p', 'No approved plugins yet.', 'muted'));
}
// Full refresh (Reviews tab, Refresh button): plugins plus tools built into websites.
async function pluginRefresh(activation) {
  const seq = ++reviewSeq;
  const result = await pluginRequest('list_pending', {}, activation);
  if (seq === reviewSeq) applyPluginList(result);
  try { renderNative(await pluginRequest('native_list', {}, activation)); }
  catch { /* plugin refresh still succeeds when native tools are unavailable */ }
}
// Quiet refresh from any trusted click: keeps the badge and Home current without a button.
async function refreshReviewsQuiet(activation) {
  if (!activation.userActivation) return;
  const seq = ++reviewSeq;
  try {
    const result = await pluginRequest('list_pending', {}, activation);
    if (seq === reviewSeq) applyPluginList(result);
  } catch { /* the gesture may have expired; try again on the next click */ }
}
function nativeShort(fingerprint) { return typeof fingerprint === 'string' ? fingerprint.slice(0, 12) : ''; }
function nativeStatePill(state) {
  if (state === 'approved') return pill('ok', 'check', 'Approved');
  if (state === 'needs_review') return pill('warn', 'alert', 'Changed. Needs your OK again');
  if (state === 'rejected') return pill('danger', 'x', 'Rejected');
  if (state === 'disabled') return pill('', 'pause', 'Off');
  return pill('info', 'info', 'Not reviewed yet');
}
function renderNative(list) {
  const root = $('native-tools');
  root.replaceChildren();
  const tools = Array.isArray(list?.tools) ? list.tools : [];
  $('native-section').querySelector('summary').textContent = 'Tools built into websites' + (tools.length ? ' (' + tools.length + ')' : '');
  if (Array.isArray(list?.watchedOrigins) && list.watchedOrigins.length) root.append(node('p', 'Also looking at: ' + list.watchedOrigins.map(siteName).join(', '), 't-small muted'));
  if (!tools.length) root.append(node('p', 'No tools found yet. Press Look for tools while a website is open.', 'muted'));
  const groups = new Map();
  for (const tool of tools) {
    const key = tool.topOrigin || tool.origin || '(unknown website)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(tool);
  }
  for (const [origin, items] of groups) {
    root.append(node('h3', siteName(origin)));
    for (const tool of items) {
      const article = node('article', '', 'card stack-s');
      const top = node('div', '', 'row wrap');
      top.append(node('strong', tool.name || '', 'ink'), nativeStatePill(tool.state));
      article.append(top);
      if (tool.description) article.append(node('p', tool.description, 't-small muted'));
      const hints = tool.annotations && typeof tool.annotations === 'object' ? tool.annotations : {};
      const flags = node('div', '', 'row wrap');
      if (hints.consequentialHint === true) flags.append(pill('danger', 'alert', 'The website says this changes things'));
      if (tool.crossOrigin) flags.append(pill('warn', 'link', "Comes from a different site than the page you're on"));
      if (flags.childNodes.length) article.append(flags);
      const technical = document.createElement('details');
      technical.append(node('summary', 'Details'));
      const body = node('div', '', 'body');
      const hintText = ['readOnlyHint', 'consequentialHint', 'untrustedContentHint', 'debugging'].filter(key => typeof hints[key] === 'boolean').map(key => key + '=' + hints[key]).join(', ') || 'no annotations';
      body.append(kv([['Version of the tool', nativeShort(tool.schemaFingerprint), 'mono'], ['Website hints', hintText], ['Source', tool.crossOrigin ? 'a different site' : 'same site']]));
      pluginDetails(body, 'What the tool accepts', tool.inputSchema);
      if (tool.state === 'needs_review' && tool.approvedSnapshot && tool.observedSnapshot) {
        const table = document.createElement('table');
        table.className = 'diff';
        const header = document.createElement('tr');
        for (const label of ['Field', 'Approved', 'Now']) header.append(node('th', label));
        table.append(header);
        for (const field of ['description', 'inputSchema', 'annotations']) {
          const row = document.createElement('tr');
          row.append(node('td', field), node('td', JSON.stringify(tool.approvedSnapshot[field])), node('td', JSON.stringify(tool.observedSnapshot[field])));
          table.append(row);
        }
        body.append(table);
      }
      technical.append(body);
      if (tool.state === 'needs_review') article.append(callout('warn', 'alert', 'The website changed this tool since you approved it.', 'Look at what changed before you approve it again.'));
      article.append(technical);
      const actions = node('div', '', 'btn-row');
      actions.append(pluginButton('Review', clicked => nativeReview(tool, clicked), 'btn sm'));
      if (tool.state !== 'rejected') actions.append(pluginButton('Reject', async clicked => { await pluginRequest('native_reject', { origin: tool.origin, name: tool.name }, clicked); renderNative(await pluginRequest('native_list', {}, clicked)); }, 'btn sm danger-quiet'));
      if (tool.state !== 'disabled') actions.append(pluginButton('Turn off', async clicked => { await pluginRequest('native_disable', { origin: tool.origin, name: tool.name }, clicked); renderNative(await pluginRequest('native_list', {}, clicked)); }, 'btn sm'));
      article.append(actions);
      root.append(article);
    }
  }
}
async function nativeReview(tool, activation) {
  const review = await pluginRequest('native_review', { origin: tool.origin, name: tool.name }, activation);
  stopReviewTimer();
  const root = $('plugin-review');
  root.replaceChildren();
  root.append(reviewBackButton());
  const head = node('div', '', 'stack-s');
  const pills = node('div', '', 'row wrap');
  pills.append(pill('info', 'puzzle', 'Tool built into a website'));
  if (review.annotations?.consequentialHint === true) pills.append(pill('danger', 'alert', 'The website says this changes things'));
  head.append(pills);
  const title = node('h1', review.name || '');
  title.id = 'review-title';
  title.tabIndex = -1;
  head.append(title);
  if (review.description) head.append(node('p', review.description, 'muted'));
  root.append(head);
  root.append(kv([['Website', siteName(review.origin)], ['Version of the tool', nativeShort(review.schemaFingerprint), 'mono']]));
  pluginDetails(root, 'What the tool accepts', review.inputSchema);
  let box = null;
  if (review.crossOrigin) {
    const label = node('label', '', 'callout warn check');
    label.setAttribute('for', 'native-cross');
    box = document.createElement('input');
    box.type = 'checkbox';
    box.id = 'native-cross';
    label.append(box, node('span', "This tool comes from " + siteName(review.origin) + ', a different site than the page you are on. Tick to allow it.'));
    root.append(label);
  }
  root.append(node('p', 'Approving records this version of the tool. Buttons that look destructive still ask you.', 'plugin-consent t-small'));
  const footer = node('div', '', 'footbar review-footer');
  const approve = pluginButton('Approve', async clicked => {
    const allowed = box ? box.checked === true : false;
    if (review.crossOrigin && allowed !== true) throw Error('Tick the box to allow a tool from a different site.');
    if (Date.now() >= review.expiresAt) throw Error('This review timed out. Open the tool again.');
    await pluginRequest('native_approve', { nonce: review.nonce, fingerprint: review.schemaFingerprint, crossOriginPermission: allowed }, clicked);
    leaveReview('Approved. Agents can now use this tool.', 'ok', clicked);
  }, 'btn primary');
  approve.prepend(icon('check'));
  const countdown = node('p', '', 't-small muted countdown');
  const live = node('span', '', 'sr-only');
  live.setAttribute('aria-live', 'polite');
  const reopen = pluginButton('Reopen review', clicked => nativeReview(tool, clicked), 'btn block');
  reopen.hidden = true;
  footer.append(approve, reopen, countdown, live);
  root.append(footer);
  openReviewPane();
  reviewCountdown(review.expiresAt, {
    text: value => { countdown.textContent = value; },
    say: value => { live.textContent = value; },
    expired: () => { approve.disabled = true; countdown.textContent = 'This review timed out for your safety.'; live.textContent = 'This review timed out. Press Reopen review to continue.'; reopen.hidden = false; }
  });
}
async function nativeRefresh(activation) {
  const result = await pluginRequest('native_refresh', {}, activation);
  if (result.tools) renderNative(result);
  else renderNative(await pluginRequest('native_list', {}, activation));
  if (result.supported === false) notify('Tools built into websites are not available on the open tab.', 'info');
}
$('plugins-refresh').replaceWith(Object.assign(pluginButton('Refresh', pluginRefresh), { id: 'plugins-refresh' }));
$('native-refresh').replaceWith(Object.assign(pluginButton('Look for tools', nativeRefresh, 'btn'), { id: 'native-refresh' }));
$('native-include').replaceWith(Object.assign(pluginButton('Include website', async activation => {
  const origin = $('native-origin').value.trim();
  if (!origin) throw Error('Type an https address, or localhost.');
  await pluginRequest('native_watch', { origin }, activation);
  notify('Included. Press Look for tools to list what it offers.', 'ok');
}, 'btn'), { id: 'native-include' }));
$('plugin-pick').addEventListener('click', event => {
  const activation = pluginActivation(event);
  Promise.resolve(pickNamedElement($('plugin-pick-plugin').value, $('plugin-pick-element').value.trim(), activation)).catch(notifyError);
});
$('plugins-nav').addEventListener('click', event => {
  showTab('plugins');
  if (!$('plugin-review').hidden && $('plugin-review').childNodes.length) return;
  pluginRefresh(pluginActivation(event)).catch(notifyError);
});

// ---- Agents tab ----------------------------------------------------------------
let sessionCountdown = null;
let sessionsModel = [];
let sessionsSignature = '';
let adminSnapshot = { at: 0, sessions: [] };
async function sessionRequest(op, args, activation) {
  const result = await api.runtime.sendMessage({ type: 'SESSION_ADMIN', op, ...args, ...activation });
  if (!result?.success) throw Error(result?.error || result?.code || 'That did not work. Try again.');
  return result;
}
// Buttons that change a session snapshot activation from their own click.
function sessionButton(text, className, fn) {
  const button = node('button', text, 'btn' + (className ? ' ' + className : ''));
  button.type = 'button';
  button.addEventListener('click', event => {
    const activation = pluginActivation(event);
    let outcome;
    try { outcome = fn(activation); } catch (error) { outcome = Promise.reject(error); }
    Promise.resolve(outcome).catch(notifyError);
  });
  return button;
}
function formatWhen(ms) {
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}
function sessionName(session) {
  return String(session.label || session.clientInfo?.name || session.clientInfo?.host || 'An agent');
}
// Build the agent list from the status the extension already polls (no gesture needed),
// merged with the richer admin list when a click has fetched it recently.
function sessionsFromState(state, tabs, admin, now = Date.now()) {
  const broker = state && state.broker || {};
  const sessions = Array.isArray(broker.sessions) ? broker.sessions : [];
  const leases = Array.isArray(broker.leases) ? broker.leases : [];
  const live = new Map((Array.isArray(tabs) ? tabs : []).filter(tab => Number.isInteger(tab.id)).map(tab => [tab.id, tab]));
  const adminById = new Map(((admin && now - admin.at < 8000 && admin.sessions) || []).map(item => [item.sessionId, item]));
  const result = sessions.filter(item => item && typeof item.sessionId === 'string').map(item => {
    const detached = Boolean(item.state) && item.state !== 'attached';
    const extra = adminById.get(item.sessionId);
    const tabsHeld = leases.filter(lease => lease && lease.sessionId === item.sessionId).map(lease => {
      const tab = live.get(lease.tabId);
      let origin;
      if (tab && tab.url) { try { const url = new URL(tab.url); if (url.protocol === 'http:' || url.protocol === 'https:') origin = url.origin; } catch { /* leave blank */ } }
      return { tabId: lease.tabId, providerId: 'real', title: tab && tab.title || undefined, origin };
    });
    return {
      sessionId: item.sessionId, label: item.label || null, clientInfo: item.clientInfo || {}, providerId: item.providerId || 'real',
      state: detached ? 'detached' : 'connected',
      ...(detached && Number.isFinite(item.resumeDeadline) ? { resumeExpiresAt: item.resumeDeadline } : {}),
      lastActivityAt: item.lastActivityAt ?? item.createdAt, inFlight: Boolean(extra && extra.inFlight === true), tabs: tabsHeld
    };
  });
  // Background-browser agents are not in the extension status; keep them from the last admin list.
  if (admin && now - admin.at < 60000) for (const item of admin.sessions || []) if (item.providerId && item.providerId !== 'real' && !result.some(known => known.sessionId === item.sessionId)) result.push(item);
  return result;
}
function sessionStatus(session, now = Date.now()) {
  if (session.state === 'detached') {
    const left = Number.isFinite(session.resumeExpiresAt) ? session.resumeExpiresAt - now : null;
    return left === null ? { kind: 'warn', icon: 'clock', text: 'Disconnected' } : left > 0 ? { kind: 'warn', icon: 'clock', text: 'Can rejoin for ' + formatClock(left) } : { kind: 'warn', icon: 'clock', text: 'Rejoin window ended' };
  }
  if (session.inFlight === true) return { kind: 'ok', icon: 'check', text: 'Working' };
  const idle = Number.isFinite(session.lastActivityAt) ? now - session.lastActivityAt : Infinity;
  return idle < 60000 ? { kind: 'ok', icon: 'check', text: 'Active' } : { kind: '', icon: 'clock', text: 'Idle' };
}
function tabCountText(count) { return count === 1 ? '1 tab' : count + ' tabs'; }
function endSessionDialog(session) {
  const name = sessionName(session);
  const held = session.tabs.length;
  const detached = session.state === 'detached';
  return confirmDialog({
    title: (detached ? 'End for good: ' : 'Disconnect ') + name + '?',
    body: [
      held ? 'It will lose its ' + tabCountText(held) + ' right away and cannot rejoin. Anything it is doing mid-action may be left half finished.' : 'It cannot rejoin. Anything it is doing mid-action may be left half finished.',
      'You can connect it again later from the agent app; it will start fresh.'
    ],
    confirmLabel: detached ? 'End for good' : 'Disconnect',
    safeLabel: detached ? 'Keep waiting for it' : 'Keep it connected',
    onConfirm: event => {
      // Fresh gesture from the confirm click itself, snapshotted before any await.
      const activation = pluginActivation(event);
      return sessionAct('end', { sessionId: session.sessionId }, activation, name, held);
    }
  });
}
function renderSessions(sessions) {
  const list = $('session-list');
  list.replaceChildren();
  if (sessionCountdown) { clearInterval(sessionCountdown); sessionCountdown = null; }
  const rows = Array.isArray(sessions) ? sessions : [];
  if (!rows.length) {
    const empty = emptyState('bot', 'No agents connected', "When you start an agent app, it appears here. You'll see which tabs it is using and can take them back at any time.");
    list.append(empty);
    return;
  }
  for (const session of rows) {
    const status = sessionStatus(session);
    const name = sessionName(session);
    const card = node('article', '', 'card stack');
    card.setAttribute('aria-label', name);
    const top = node('div', '', 'row top');
    const avatar = node('span', '', 'avatar' + (session.state === 'detached' ? ' mute' : ''));
    avatar.append(icon('bot'));
    const text = node('div', '', 'grow');
    text.append(node('h3', name));
    const sub = [];
    if (session.providerId && session.providerId !== 'real') sub.push('Background browser');
    const last = agoText(session.lastActivityAt);
    if (last) sub.push('last active ' + last);
    text.append(node('p', sub.join(' · '), 't-small muted'));
    const state = pill(status.kind, status.icon, status.text);
    state.classList.add('session-state');
    if (session.state === 'detached' && Number.isFinite(session.resumeExpiresAt)) state.dataset.expires = String(session.resumeExpiresAt);
    top.append(avatar, text, state);
    card.append(top);
    const tabs = Array.isArray(session.tabs) ? session.tabs : [];
    if (session.state === 'detached') card.append(node('p', 'It lost its connection. If it comes back in time it carries on where it left off; if not, its tabs are released automatically.', 't-small muted'));
    if (tabs.length) {
      const box = node('div');
      box.append(node('p', 'Holding ' + tabCountText(tabs.length), 'eyebrow'));
      const tabList = node('div', '', 'tab-box');
      for (const tab of tabs) {
        const row = node('div', '', 'tab-row');
        const label = node('div', '', 'grow');
        label.append(node('span', tab.title || 'Untitled tab', 'ink'), document.createElement('br'), node('span', tab.origin ? siteName(tab.origin) : '', 't-small muted'));
        row.append(label, sessionButton('Take back', 'sm', activation => sessionAct('release_tab', { sessionId: session.sessionId, tabId: tab.tabId, providerId: tab.providerId }, activation, name, 1)));
        tabList.append(row);
      }
      box.append(tabList);
      card.append(box);
    } else card.append(node('p', 'Not holding any tabs right now.', 't-small muted'));
    const actions = node('div', '', 'btn-row');
    if (tabs.length > 1) actions.append(sessionButton('Take back all ' + tabs.length + ' tabs', '', activation => sessionAct('release_tabs', { sessionId: session.sessionId }, activation, name, tabs.length)));
    else if (tabs.length === 1 && session.state === 'detached') actions.append(sessionButton('Take back tab now', '', activation => sessionAct('release_tabs', { sessionId: session.sessionId }, activation, name, 1)));
    const end = node('button', session.state === 'detached' ? 'End for good' : 'Disconnect agent', 'btn danger-quiet');
    end.type = 'button';
    end.addEventListener('click', () => { endSessionDialog(session); });
    actions.append(end);
    card.append(actions);
    list.append(card);
  }
  const tick = () => {
    for (const state of list.querySelectorAll('.session-state[data-expires]')) {
      const left = Number(state.dataset.expires) - Date.now();
      const text = left <= 0 ? 'Rejoin window ended' : 'Can rejoin for ' + formatClock(left);
      const label = state.lastChild;
      if (label && label.nodeType === 3 && label.textContent !== text) label.textContent = text;
    }
  };
  tick();
  sessionCountdown = setInterval(tick, 1000);
}
function updateSessionsView(sessions) {
  const signature = JSON.stringify(sessions.map(item => [item.sessionId, item.label, item.state, item.resumeExpiresAt, item.inFlight, Math.floor((item.lastActivityAt || 0) / 60000), item.tabs.map(tab => [tab.tabId, tab.title, tab.origin])]));
  sessionsModel = sessions;
  if (signature === sessionsSignature) return false;
  if (document.querySelector('dialog[open]')) return false;
  sessionsSignature = signature;
  renderSessions(sessions);
  return true;
}
async function enrichSessionTabs(sessions) {
  let tabs = [];
  try { tabs = await api.tabs.query({}); } catch { tabs = []; }
  const byId = new Map((tabs || []).filter(tab => Number.isInteger(tab.id)).map(tab => [tab.id, tab]));
  return (sessions || []).map(session => ({
    ...session,
    tabs: (session.tabs || []).map(lease => {
      const live = byId.get(lease.tabId);
      let origin = lease.origin;
      if (!origin && live?.url) {
        try { const url = new URL(live.url); if (url.protocol === 'http:' || url.protocol === 'https:') origin = url.origin; } catch { /* keep the broker origin */ }
      }
      return { ...lease, title: lease.title || live?.title || undefined, origin };
    })
  }));
}
// Richer list (includes "working now" and background browsers); needs a trusted click.
async function refreshSessions(activation) {
  const result = await sessionRequest('list', {}, activation);
  adminSnapshot = { at: Date.now(), sessions: await enrichSessionTabs(result.sessions) };
  sessionsSignature = '';
  updateSessionsView(adminSnapshot.sessions);
  renderHome();
}
async function sessionAct(op, args, activation, name, count) {
  await sessionRequest(op, args, activation);
  logActivity(op === 'end' ? name + ' was disconnected by you.' : 'You took back ' + tabCountText(count) + ' from ' + name + '.');
  try { await refreshSessions(activation); }
  catch { sessionsSignature = ''; /* the next poll redraws */ }
  notify(op === 'end' ? 'Disconnected ' + name + '. Its tabs are free and it cannot rejoin.' : 'Took back ' + tabCountText(count) + '. ' + name + ' is still connected.', 'ok');
}
$('sessions-refresh').replaceWith(Object.assign(sessionButton('Refresh', 'sm', refreshSessions), { id: 'sessions-refresh' }));
$('sessions-nav').addEventListener('click', event => {
  showTab('sessions');
  refreshSessions(pluginActivation(event)).catch(() => { /* the live list from the status poll is already showing */ });
});

// ---- Home ------------------------------------------------------------------------
const DEFAULT_ENDPOINT = 'ws://127.0.0.1:8081';
let lastState = null;
let homeSignature = '';
let pairingSaved = null; // null = not read yet
const activity = [];
function logActivity(text) {
  activity.unshift({ at: Date.now(), text });
  activity.length = Math.min(activity.length, 12);
  homeSignature = '';
  renderHome();
}
// Headline for the whole panel: is it on, who is using it, do I need to act?
function homeHeadline(state, agentCount) {
  const connection = state && state.connectionState;
  if (!state) return { title: 'Checking...', sub: '', tone: 'neutral', action: null };
  if (connection === 'CONNECTING') return { title: 'Connecting...', sub: 'Looking for your agent app.', tone: 'neutral', action: null };
  if (connection !== 'ONLINE') return { title: "BrowserCTRL can't reach your agent app", sub: "Agents can't use your browser until this is fixed. Nothing is being controlled right now. Start your agent app, then press Try again.", tone: 'danger', action: 'retry' };
  if (state.paused) return { title: 'Agents are paused', sub: 'They can still look at pages, but they cannot click, type or navigate.', tone: 'warn', action: 'resume' };
  const gate = state.security && state.security.gateMode;
  const safety = gate === 'bypass' ? 'Warning: the risky-button check is turned off.' : gate === 'ask-once' ? 'Risky buttons like Delete or Pay ask you once per website.' : 'Risky buttons like Delete or Pay ask you first.';
  if (agentCount > 0) return { title: agentCount === 1 ? '1 agent active' : agentCount + ' agents active', sub: 'Connected. ' + safety, tone: gate === 'bypass' ? 'danger' : 'ok', action: 'pause' };
  return { title: 'Ready. No agents connected', sub: 'Start your agent app and ask it to use the browser. It will show up here. ' + safety, tone: gate === 'bypass' ? 'danger' : 'ok', action: 'pause' };
}
function connectionPill(state) {
  const connection = state && state.connectionState;
  if (!state) return pill('', 'clock', 'Connecting');
  if (connection === 'CONNECTING') return pill('', 'clock', 'Connecting');
  if (connection !== 'ONLINE') return pill('danger', 'x', 'Not connected');
  if (state.paused) return pill('warn', 'pause', 'Paused');
  return pill('ok', 'check', 'Connected');
}
function applyConnectionPill(state) {
  const target = $('connection');
  const next = connectionPill(state);
  target.className = next.className;
  target.replaceChildren(...next.childNodes);
}
async function setPaused(paused) {
  const state = await api.runtime.sendMessage({ type: 'BROWSERCTRL_SET_PAUSED', paused });
  if (state) applyState(state);
  logActivity(paused ? 'You paused all agents.' : 'You let agents continue.');
}
function renderHome() {
  const state = lastState;
  const agents = sessionsModel;
  const headline = homeHeadline(state, agents.filter(item => item.state === 'connected').length);
  const setupNeeded = pairingSaved === false && Boolean(state) && state.connectionState !== 'ONLINE';
  const signature = JSON.stringify([headline, setupNeeded, reviews.known, reviews.groups.map(group => [group.pluginId, group.tip.revision, group.changes.length]), agents.map(item => [item.sessionId, item.label, item.state, item.tabs.length, Math.floor((item.lastActivityAt || 0) / 60000), item.inFlight]), state && state.security && state.security.summary, activity.map(item => item.at)]);
  if (signature === homeSignature) return;
  if (document.querySelector('dialog[open]')) return;
  homeSignature = signature;

  const title = $('home-title');
  title.textContent = headline.title;
  $('home-sub').textContent = headline.sub;
  const actions = $('home-actions');
  actions.replaceChildren();
  if (headline.action === 'pause') actions.append(uiButton('Pause all', { className: 'caution', icon: 'pause' }));
  if (headline.action === 'resume') actions.append(uiButton('Let agents continue', { className: 'primary', icon: 'play' }));
  if (headline.action === 'retry') actions.append(uiButton('Try again', { className: 'primary', icon: 'plug' }));
  const primary = actions.firstChild;
  if (primary) {
    primary.addEventListener('click', () => {
      const action = headline.action;
      if (action === 'retry') api.runtime.sendMessage({ type: 'BROWSERCTRL_RECONNECT' }, () => { void api.runtime.lastError; setTimeout(poll, 500); });
      else setPaused(action === 'pause').catch(notifyError);
    });
  }
  if (headline.action && headline.action !== 'retry') {
    const view = uiButton('View agents', { icon: 'bot' });
    view.addEventListener('click', event => { showTab('sessions'); refreshSessions(pluginActivation(event)).catch(() => {}); });
    actions.append(view);
  }

  $('setup-card').hidden = !setupNeeded;

  const needs = $('home-needs');
  needs.replaceChildren();
  if (!reviews.known) {
    const card = node('div', '', 'card stack-s');
    card.append(node('p', 'Check whether a site plugin is waiting for your OK.', 't-small muted'));
    card.append(pluginButton('Check for waiting reviews', async activation => {
      const seq = ++reviewSeq;
      const result = await pluginRequest('list_pending', {}, activation);
      if (seq === reviewSeq) applyPluginList(result);
    }, 'btn'));
    needs.append(card);
  }
  for (const group of reviews.groups) {
    const card = node('div', '', 'card attn stack-s');
    const top = node('div', '', 'row top');
    top.append(icon('puzzle', 'lg'));
    const text = node('div', '', 'grow');
    text.append(node('h3', group.pluginId), node('p', 'A site plugin ' + (group.changes.length > 1 ? 'update with ' + group.changes.length + ' changes' : 'is') + ' waiting for your approval. Agents cannot use it until you decide.', 't-small muted'));
    top.append(text);
    const review = node('button', 'Review changes', 'btn primary block');
    review.type = 'button';
    review.addEventListener('click', event => onReviewClick(group.pluginId, group.tip.revision, event));
    card.append(top, review);
    needs.append(card);
  }
  if (reviews.known && !reviews.groups.length) {
    const card = node('div', '', 'card flat');
    const row = node('div', '', 'row pad-row');
    row.append(icon('check'), node('span', 'Nothing needs you right now.'));
    card.append(row);
    needs.append(card);
  }

  const working = $('home-agents');
  working.replaceChildren();
  if (!agents.length) {
    working.append(node('p', state && state.connectionState === 'ONLINE' ? 'No agents are connected right now.' : 'No agents while BrowserCTRL is not connected.', 'muted'));
  } else {
    const card = node('div', '', 'card flat');
    const list = node('ul', '', 'list');
    for (const session of agents) {
      const status = sessionStatus(session);
      const item = node('li');
      const avatar = node('span', '', 'avatar' + (session.state === 'detached' ? ' mute' : ''));
      avatar.append(icon('bot'));
      const text = node('div', '', 'grow');
      const sites = [...new Set(session.tabs.map(tab => tab.origin).filter(Boolean).map(siteName))];
      text.append(node('span', sessionName(session), 't'), node('span', [session.tabs.length ? tabCountText(session.tabs.length) : 'no tabs', sites.slice(0, 2).join(', '), agoText(session.lastActivityAt) ? 'active ' + agoText(session.lastActivityAt) : ''].filter(Boolean).join(' · '), 's'));
      item.append(avatar, text, pill(status.kind, status.icon, status.text));
      list.append(item);
    }
    card.append(list);
    working.append(card);
  }

  $('recent-section').hidden = !activity.length;
  const feed = $('home-activity');
  feed.replaceChildren();
  for (const entry of activity) {
    const item = node('li');
    const time = node('time', new Date(entry.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
    time.dateTime = new Date(entry.at).toISOString();
    item.append(time, node('span', entry.text));
    feed.append(item);
  }
  $('home-access').textContent = state && state.security && state.security.summary ? state.security.summary : 'Open Settings to review which websites agents can use.';
}
function openHomeSettings() { openSettings('#site-access').catch(notifyError); }
$('home-access-change').addEventListener('click', openHomeSettings);
$('setup-sites').addEventListener('click', openHomeSettings);
$('setup-connect').addEventListener('click', async () => {
  const code = $('setup-code').value.trim();
  const problem = $('setup-error');
  problem.textContent = '';
  if (!code) { problem.textContent = 'Paste the pairing code first.'; $('setup-code').focus(); return; }
  const connect = $('setup-connect');
  connect.disabled = true;
  connect.textContent = 'Checking...';
  try {
    const stored = await api.storage.local.get(['browserctrlConnection']);
    const existing = stored && stored.browserctrlConnection || {};
    await api.storage.local.set({ browserctrlConnection: { endpoint: existing.endpoint || DEFAULT_ENDPOINT, pairingToken: code, updatedAt: Date.now() } });
    pairingSaved = true;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 500));
      await poll();
      if (lastState && lastState.connectionState === 'ONLINE') { notify('Connected. Next, choose which websites agents may use.', 'ok'); $('setup-code').value = ''; return; }
    }
    pairingSaved = false;
    problem.textContent = "That code didn't work, or your agent app isn't running. Copy the code again from your agent app and make sure the app is running.";
  } catch (error) {
    problem.textContent = error?.message || 'Could not save the code.';
  } finally {
    connect.disabled = false;
    connect.textContent = 'Connect';
  }
});

// ---- Status poll (no gesture needed): connection, agents, tabs ------------------
function applyState(state) {
  if (!state || typeof state !== 'object') return;
  const previous = lastState;
  lastState = state;
  applyConnectionPill(state);
  if (previous && previous.paused !== state.paused && !activityRecentlyLogged(state.paused)) {
    logActivity(state.paused ? 'Agents were paused.' : 'Agents were let continue.');
  }
}
function activityRecentlyLogged(paused) {
  const first = activity[0];
  return Boolean(first) && Date.now() - first.at < 3000 && first.text === (paused ? 'You paused all agents.' : 'You let agents continue.');
}
function diffAgentActivity(before, after) {
  const known = new Map(before.map(item => [item.sessionId, item]));
  const now = new Map(after.map(item => [item.sessionId, item]));
  for (const [id, item] of now) {
    const old = known.get(id);
    if (!old) logActivity(sessionName(item) + ' connected.');
    else if (old.state === 'connected' && item.state === 'detached') logActivity(sessionName(item) + ' lost its connection.');
    else if (old.state === 'detached' && item.state === 'connected') logActivity(sessionName(item) + ' reconnected.');
  }
  for (const [id, item] of known) if (!now.has(id)) logActivity(sessionName(item) + ' disconnected.');
}
async function poll(){
  if(polling)return;
  polling=true;
  try{
    let state=null;
    try{state=await api.runtime.sendMessage({type:'BROWSERCTRL_GET_STATE'});}catch{state=null;}
    if(state&&typeof state==='object'){
      applyState(state);
      let tabs=[];
      try{tabs=await api.tabs.query({});}catch{tabs=[];}
      const before=sessionsModel.slice();
      const sessions=sessionsFromState(state,tabs,adminSnapshot);
      if(pollReady)diffAgentActivity(before,sessions);
      pollReady=true;
      updateSessionsView(sessions);
    } else { applyConnectionPill({connectionState:'OFFLINE'}); }
    renderHome();
    try{if(run?.state==='running')showRun((await request('automation',{operation:'status',runId:run.runId})).run);}catch(e){notice(e);}
  }finally{polling=false;}
}
let pollReady=false;
// ---- Wire-up ---------------------------------------------------------------------
$('home-nav').addEventListener('click', event => { showTab('home'); refreshReviewsQuiet(pluginActivation(event)); });
$('workflows-nav').addEventListener('click', () => { showTab('workflows'); });
// Any trusted click refreshes the waiting-review count if it is stale. Listing plugins
// is an admin request and needs a fresh gesture, so this is the only way it can stay current.
document.addEventListener('click', event => {
  if (!event.isTrusted || (reviews.known && Date.now() - reviews.at < 20000)) return;
  refreshReviewsQuiet(pluginActivation(event));
}, true);
// ---- Teach by recording ----------------------------------------------------------
// Same background messages and storage keys as the toolbar popup (see ui/teach.js).
// "This tab" is the active tab of this panel's own window: its id is passed along so
// the background does not guess from whichever window was focused last.
const teach = BCTeach.create(api);
let teachActive = null;
let teachWarning = '';
let teachWindowId = null;
let teachSignature = '';
function plural(count, word) { return count + ' ' + word + (count === 1 ? '' : 's'); }
function teachWindow() {
  return Promise.resolve().then(() => api.windows?.getCurrent?.()).then(win => { if (Number.isInteger(win?.id)) teachWindowId = win.id; }, () => {}).then(() => teachWindowId);
}
function renderTeach(status) {
  teachActive = status?.active || null;
  const signature = JSON.stringify([teachActive && [teachActive.name, teachActive.eventCount, teachActive.includedTabIds, teachActive.isolation], status?.recordings?.[0] && [status.recordings[0].name, status.recordings[0].eventCount], teachWarning]);
  if (signature === teachSignature) return;
  teachSignature = signature;
  $('teach-status').textContent = teach.statusText(status, teachWarning);
  $('teach-status').classList.toggle('recording', Boolean(teachActive));
  $('teach-count-row').hidden = $('teach-scope-row').hidden = $('teach-scope-actions').hidden = !teachActive;
  if (teachActive) {
    $('teach-count').textContent = String(teachActive.eventCount);
    $('teach-scope').textContent = String(teachActive.includedTabIds?.length || 0);
    $('teach-form').hidden = true;
  } else $('teach-tab-row').hidden = true;
  $('teach-toggle-label').textContent = teachActive ? 'Stop recording' : 'Teach by recording';
  $('teach-toggle').classList.toggle('danger-quiet', Boolean(teachActive));
  $('home-teach').classList.toggle('attn', Boolean(teachActive));
  $('home-teach-text').textContent = teachActive
    ? (teachActive.isolation?.paused ? teach.statusText(status) : 'Recording "' + teachActive.name + '" · ' + plural(Number(teachActive.eventCount) || 0, 'step'))
    : 'Not recording';
  $('home-teach-btn').textContent = teachActive ? 'Stop' : 'Teach by recording';
  $('home-teach-btn').setAttribute('aria-label', teachActive ? 'Stop recording' : 'Teach by recording');
  if (teachActive) refreshTeachTab();
}
async function refreshTeachTab() {
  const windowId = await teachWindow();
  let tabs = [];
  try { tabs = await api.tabs.query(Number.isInteger(windowId) ? { active: true, windowId } : { active: true, currentWindow: true }); } catch { tabs = []; }
  const tab = Array.isArray(tabs) ? tabs[0] : null;
  $('teach-tab-row').hidden = !teachActive || !tab;
  if (tab) $('teach-tab').textContent = tab.title || tab.url || 'This tab';
}
function refreshTeach() { teach.status(renderTeach); }
function stopTeach() {
  teach.stop(({ ok, result, error }) => {
    teachWarning = result?.warning || '';
    teachSignature = '';
    if (!ok) { notify(error, 'error'); return; }
    refreshTeach();
  });
}
function openTeachForm() {
  showTab('workflows');
  if (teachActive) { $('teach-title').focus(); return; }
  $('teach-form').hidden = false;
  $('teach-name').focus();
}
$('teach-toggle').addEventListener('click', () => { if (teachActive) stopTeach(); else openTeachForm(); });
$('home-teach-btn').addEventListener('click', () => { if (teachActive) stopTeach(); else openTeachForm(); });
$('teach-cancel').addEventListener('click', () => { $('teach-form').hidden = true; $('teach-toggle').focus(); });
$('teach-form').addEventListener('submit', event => {
  event.preventDefault();
  teach.start($('teach-name').value.trim(), ({ ok, error }) => {
    if (!ok) { notify(error, 'error'); return; }
    $('teach-form').hidden = true;
    $('teach-name').value = '';
    teachWarning = '';
    teachSignature = '';
    refreshTeach();
    $('teach-toggle').focus();
  });
});
$('teach-include-active').addEventListener('click', async () => {
  const windowId = await teachWindow();
  teach.includeActive(windowId, ({ ok, error }) => { if (!ok) { notify(error, 'error'); return; } teachSignature = ''; refreshTeach(); });
});
$('teach-exclude-active').addEventListener('click', async () => {
  const windowId = await teachWindow();
  teach.excludeActive(windowId, ({ ok, error }) => { if (!ok) { notify(error, 'error'); return; } teachSignature = ''; refreshTeach(); });
});
$('teach-shots').addEventListener('change', event => teach.setShots(event.target.checked));
$('teach-keys').addEventListener('change', event => teach.setKeys(event.target.checked));
function refreshTeachPrefs() { teach.readPrefs(({ shots, keys }) => { $('teach-shots').checked = shots; $('teach-keys').checked = keys; }); }
// Live: the popup (or anything else) changing a recording or its options shows up here
// through storage events; a modest poll covers the rest, and only while the panel is visible.
try {
  api.storage?.onChanged?.addListener?.((changes, area) => {
    if (area && area !== 'local') return;
    if (changes.browserctrlRecShots || changes.browserctrlRecKeys) refreshTeachPrefs();
    if (changes.browserctrlRecordings) refreshTeach();
  });
} catch { /* storage events are an optimisation */ }
setInterval(() => { if (!document.hidden) refreshTeach(); }, 2000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { refreshTeach(); refreshTeachPrefs(); } });
refreshTeach();
refreshTeachPrefs();
try { api.storage?.local?.get?.(['browserctrlConnection'], result => { const saved = result && result.browserctrlConnection; pairingSaved = Boolean(saved && saved.pairingToken); renderHome(); }); } catch { pairingSaved = null; }
showTab('home');
renderHome();
refresh().catch(notice);poll();setInterval(poll,2000);
