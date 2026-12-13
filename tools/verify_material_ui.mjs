// Non-destructive smoke test. Only opens/closes a dedicated CDP tab; no project writes.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
const endpoint = process.env.CHROME_CDP_URL;
if (!endpoint) throw Error('Set CHROME_CDP_URL to a WebGPU-enabled Chrome CDP endpoint');
const url = process.env.DOJO_URL || 'http://127.0.0.1:5173/';
const target = await (await fetch(`${endpoint}/json/new?about:blank`, {method:'PUT'})).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
try {
  await new Promise((resolve,reject) => {ws.onopen=resolve;ws.onerror=reject;});
  const pending = new Map(); let seq=0;
  // Intercept in this tab only: exercise a real shader substitution without editing source assets.
  const slot = 'models/SchoolGirl/materials/MI_JAP_BODY_07.dmat.json';
  const customPath = 'material_probe.wesl';
  const source = readFileSync('crates/dojo-render/src/shaders/lfp_style.wesl','utf8').replaceAll('return out;', 'out.color = vec4<f32>(0.123456, 0.234567, 0.345678, 1.0); return out;');
  const binding = JSON.parse(readFileSync(`assets/${slot}`,'utf8')); binding.shader = customPath;
  let documentReads = 0, shaderReads = 0;
  ws.onmessage = ({data}) => {
    const m=JSON.parse(data);
    if(m.method === 'Fetch.requestPaused') {
      const isShader = new URL(m.params.request.url).pathname.endsWith('/'+customPath);
      if(isShader) shaderReads++; else documentReads++;
      void call('Fetch.fulfillRequest', {requestId:m.params.requestId,responseCode:200,body:Buffer.from(isShader?source:JSON.stringify(binding)).toString('base64')}); return;
    }
    const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);}
  };
  function call(method,params) {return new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});}
  async function js(expression) {const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);return r.result.value;}
  async function wait(test) {for(let n=0;n<240;n++){if(await js(test))return;await sleep(500);}throw Error(`Timeout: ${test}\n${await js('document.body.innerText.slice(-1200)')}`);}
  await call('Page.enable',{});
  await call('Page.bringToFront',{});
  await call('Fetch.enable',{patterns:[slot,customPath].map(path=>({urlPattern:`*/assets/${path}`}))});
  // Software WebGPU can compile and draw but lack a compositor swapchain in CI.
  // Optional render-to-texture mode replaces presentation only (not shader compilation).
  if (process.env.DOJO_HEADLESS_TEXTURE === '1') await call('Page.addScriptToEvaluateOnNewDocument',{source:`
    const targets=new WeakMap(), proto=GPUCanvasContext.prototype;
    proto.configure=function(config){targets.get(this)?.tex?.destroy();targets.set(this,{config});};
    proto.unconfigure=function(){targets.get(this)?.tex?.destroy();targets.delete(this);};
    proto.getCurrentTexture=function(){const t=targets.get(this),c=t.config,w=Math.max(1,this.canvas.width),h=Math.max(1,this.canvas.height);
      if(!t.tex||t.tex.width!==w||t.tex.height!==h){t.tex?.destroy();t.tex=c.device.createTexture({size:[w,h],format:c.format,usage:c.usage??GPUTextureUsage.RENDER_ATTACHMENT,viewFormats:c.viewFormats??[]});}return t.tex;};`});
  await call('Page.addScriptToEvaluateOnNewDocument',{source:`
    window.probeShaders=[];
    window.probeModes=[];
    const original=GPUDevice.prototype.createShaderModule;
    GPUDevice.prototype.createShaderModule=function(d){
      const module=original.call(this,d);
      if(d.code?.includes('0.123456')&&d.code.includes('0.234567')) {
        window.probeShaders.push(module);
        window.probeModes.push({lfp:d.code.includes('eval_lfp_direct_light'),pbr:d.code.includes('apply_pbr_lighting')});
      }
      return module;
    };`});
  await call('Page.navigate',{url});
  await wait(`(()=>{for(const canvas of document.querySelectorAll('canvas')){const host=canvas.parentElement;for(let f=host?.[Object.keys(host).find(k=>k.startsWith('__reactFiber$'))];f;f=f.return){const p=f.memoizedProps;if(p?.engine?.kernel)window.engine=p.engine;if(p?.onOpenAsset&&p.catalog)window.openEntry=p.onOpenAsset;}}return !!window.openEntry && !!window.engine?.kernel?.isStarted})()`);
  await js(`(async()=>{window.catalog=(await (await fetch(${JSON.stringify(new URL('__dojo_assets/list',url))})).json()).entries})()`);
  assert.equal(await js(`catalog.filter(e=>e.kind==='material' && e.dir==='models/SchoolGirl/materials').length`),13);
  await js(`(() => {
    window.previews = [];
    const send = engine.kernel.sendCommand.bind(engine.kernel);
    engine.kernel.sendCommand = command => {
      if (command.type === 'SpawnPreview') previews.push(command);
      return send(command);
    };
  })()`);
  const editor = `Array.from(document.querySelectorAll('.dojo-material-editor')).find(e => e.offsetWidth > 0)`;
  for (const name of ['Shield', 'Disturbance', 'Shield', 'MI_JAP_BODY_07', 'M_JAP_CORNEA']) {
    const path = await js(`catalog.find(e=>e.kind==='material' && e.name==='${name}').path`);
    await js(`openEntry(catalog.find(e=>e.path===${JSON.stringify(path)}))`);
    await wait(`engine.getPreviewOwnerId() === ${JSON.stringify(path)} && ${editor}?.querySelector('[aria-label="WESL source"] .cm-content')?.offsetWidth > 0`);
    assert.equal(await js(`previews.at(-1)?.assetPath`), path);
    assert.ok(await js(`previews.every(p => p.assetKind === 'material' && p.assetPath === p.ownerId)`));
    if (path === slot) {
      // Inspect actual WESL output, not just the selected UI label or shader defines.
      const previous = await js('engine.getSnapshot().lfpStyle.enabled');
      for (const enabled of [true, false]) {
        await js(`engine.setLFPStyleSettings({enabled:${enabled}})`);
        await wait(`probeModes.some(m=>m.lfp===${enabled} && m.pbr===${!enabled})`);
      }
      await js(`engine.setLFPStyleSettings({enabled:${previous}})`);
      assert.ok(await js('probeModes.every(m=>m.lfp !== m.pbr)'), 'each fragment contains exactly one lighting path');
    }
  }
  const activate = title => js(`Array.from(${editor}.querySelectorAll('.dojo-dock-tab')).find(tab => tab.textContent.trim() === '${title}').closest('.dv-tab').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))`);
  await wait(`${editor}?.querySelector('.dojo-material-details .dojo-segmented-opt.active')?.textContent === 'Blend'`);
  assert.equal(await js(`Number(${editor}.querySelector('[aria-label="Base Color A"] .dojo-spinbox-display').textContent)`), 0.04);
  await js(`(() => {
    const picker = ${editor}.querySelector('[aria-label="Base Color color picker"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(picker, '#808080');
    picker.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await wait(`${editor}.querySelector('[aria-label="Base Color R"] .dojo-spinbox-display').textContent === '0.216'`);
  assert.equal(await js(`Number(${editor}.querySelector('[aria-label="Base Color A"] .dojo-spinbox-display').textContent)`), 0.04);
  await js(`${editor}.querySelector('.dojo-material-details .dojo-prop-reset-btn').click()`);
  await wait(`!${editor}.querySelector('.dojo-material-details .dojo-prop-reset-btn')`);
  await js(`${editor}.querySelector('.dojo-material-details .dojo-segmented-opt:nth-child(2)').click()`);
  await wait(`${editor}.querySelector('.dojo-material-details').innerText.includes('Cutoff')`);
  await js(`${editor}.querySelector('.dojo-material-details .dojo-prop-reset-btn').click()`);
  await wait(`${editor}.querySelector('.dojo-segmented-opt.active').textContent === 'Blend'`);
  await activate('JSON');
  await wait(`${editor}.querySelector('[aria-label="Complete material JSON"] .cm-content')?.textContent.includes('KHR_materials_ior')`);
  await activate('WESL');
  const code = `${editor}.querySelector('.dojo-material-wesl .cm-content')`;
  await wait(`${code}?.offsetWidth > 0 && ${code}.contentEditable === 'false'`);
  assert.ok(await js(`new Set(Array.from(${code}.querySelectorAll('span'), s => getComputedStyle(s).color)).size >= 3`), 'WESL token colors');
  await activate('Details');
  await wait(`${editor}.querySelector('.dojo-material-details')?.offsetWidth > 0`);
  assert.equal(await js(`engine.validateWesl('fn good() {}')`),'');
  assert.ok(await js(`engine.validateWesl('fn broken(')`));
  await wait('window.probeShaders?.length > 0');
  assert.ok(!(await js('document.body.innerText')).includes('Failed to load model'));
  assert.ok(documentReads && shaderReads, 'read slot binding and loaded user WESL');
  assert.deepEqual(await js(`Promise.all(probeShaders.map(s=>s.getCompilationInfo())).then(all=>all.flatMap(i=>i.messages.filter(m=>m.type==='error').map(m=>m.message)))`),[]);
  // Simulate a writable project in this tab only. Never send a file write to the dev server.
  await js(`(() => {
    const original = window.fetch;
    const cornea = catalog.find(e => e.kind === 'material' && e.name === 'M_JAP_CORNEA');
    const path = cornea.path.replace('.dmat.json', '.wesl');
    window.writes = new Map();
    window.fetch = async (input, init) => {
      const u = new URL(input.url ?? input, location.href);
      const key = u.searchParams.get('path');
      if (init?.method === 'PUT') {
        writes.set(key, new TextDecoder().decode(init.body));
        return new Response('');
      }
      if (u.pathname.endsWith('/__dojo_assets/file') && (key === path || writes.has(key))) {
        return writes.has(key) ? new Response(writes.get(key)) : new Response('', { status: 404 });
      }
      const response = await original(input, init);
      if (!u.pathname.endsWith('/__dojo_assets/list') || !writes.has(path)) return response;
      const list = await response.json();
      list.entries.push({ ...cornea, path, kind: 'shader', ext: '.wesl' });
      return Response.json(list);
    };
  })()`);
  await js(`${editor}.querySelector('.dojo-editor-toolbar-left .dojo-btn:not(.dojo-toolbar-save-btn)').click()`);
  await wait(`${code}?.offsetWidth > 0 && ${code}.contentEditable === 'true'`);
  // Offscreen WebGPU never presents the frame that normally releases the startup focus lock.
  if (process.env.DOJO_HEADLESS_TEXTURE === '1') await js(`${code}.closest('[inert]')?.removeAttribute('inert')`);
  await js(`${code}.focus()`);
  await call('Input.insertText', { text: '// inline test\n' });
  await wait(`${code}.textContent.includes('inline test')`);
  await activate('Details');
  await js(`${editor}.querySelector('.dojo-editor-toolbar-left .dojo-btn:not(.dojo-toolbar-save-btn)').click()`);
  await wait(`${code}?.offsetWidth > 0 && ${code}.textContent.includes('inline test')`);
  assert.equal(await js(`Array.from(document.querySelectorAll('.dojo-material-editor')).filter(e=>e.offsetWidth>0).length`), 1);
  await js(`${editor}.querySelector('.dojo-toolbar-save-btn').click()`);
  await wait(`writes.size === 2 && !${editor}.querySelector('.dojo-toolbar-save-btn.dirty')`);
  assert.ok(await js(`Array.from(writes.values()).some(text => text.includes('// inline test'))`));
  console.log('PASS: material dock, colors, alpha, reset, JSON, inline WESL highlighting, fork, edit, save and WebGPU compilation.');
} finally { ws.close(); await fetch(`${endpoint}/json/close/${target.id}`); }
