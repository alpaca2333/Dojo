// Real editor + WASM integration checks. Supply a local Chrome CDP endpoint with WebGPU enabled.
// Example: CHROME_CDP_URL=http://127.0.0.1:9222 DOJO_URL=http://127.0.0.1:5173/ npm run verify:cloth-ui
// Uses the shipped sample, saves test edits, then restores exact original bytes. No temporary assets.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
const endpoint = process.env.CHROME_CDP_URL;
if (!endpoint)
  throw Error(
    "Set CHROME_CDP_URL to a local WebGPU-enabled Chrome debug endpoint",
  );
const site = process.env.DOJO_URL || "http://127.0.0.1:5173/";
const performanceFrames = Number(process.env.CLOTH_PERF_FRAMES ?? 60);
assert(
  Number.isInteger(performanceFrames) &&
    performanceFrames >= 2 &&
    performanceFrames <= 600,
);
const out = path.resolve(".tmp/cloth/ui");
fs.mkdirSync(out, { recursive: true });
const clothPath = "cloth/SchoolGirl_Skirt.dcloth.json",
  physicsPath = "physics/SchoolGirl_Body.dphysics.json";
const originals = new Map(
  [clothPath, physicsPath].map((p) => [
    p,
    fs.readFileSync(path.join("assets", p), "utf8"),
  ]),
);
const written = new Map();
const logs = [];
const evidence = {};
function assertClothDrawable(instance) {
  assert(instance, "Visible cloth instance missing");
  for (const key of ["sourceHidden", "outputInheritedVisible", "outputViewVisible", "outputMeshMatchesHandle", "outputMeshMatchesCpuOutput", "simulationEnabled"]) {
    assert.equal(instance[key], true, `Cloth drawable invariant: ${key}`);
  }
  assert.equal(instance.outputHasSkinning, false, "Do not skin the deformed output twice");
  assert(Number.isFinite(instance.outputWorldWriteError) && instance.outputWorldWriteError <= 1e-4,
    "Drawable world positions must match CPU output");
}
async function connect(url, listen = () => {}) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data),
      p = pending.get(m.id);
    if (p) {
      pending.delete(m.id);
      clearTimeout(p.timer);
      m.error ? p.reject(Error(JSON.stringify(m.error))) : p.resolve(m.result);
    } else listen(m);
  };
  return Object.assign(
    (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq,
          timer = setTimeout(() => {
            pending.delete(id);
            reject(Error(`CDP timeout: ${method}`));
          }, 90000);
        pending.set(id, { resolve, reject, timer });
        ws.send(JSON.stringify({ id, method, params }));
      }),
    { close: () => ws.close() },
  );
}
const version = await (await fetch(endpoint + "/json/version")).json();
const browser = await connect(version.webSocketDebuggerUrl);
const { browserContextId } = await browser("Target.createBrowserContext");
let page;
try {
  const { targetId } = await browser("Target.createTarget", {
    browserContextId,
    url: "about:blank",
  });
  page = await connect(
    endpoint.replace("http", "ws") + "/devtools/page/" + targetId,
    (m) => {
      if (
        !["Runtime.exceptionThrown", "Runtime.consoleAPICalled"].includes(
          m.method,
        )
      )
        return;
      const text =
        m.method === "Runtime.consoleAPICalled"
          ? m.params.args.map((a) => a.value ?? a.description).join(" ")
          : JSON.stringify(m.params);
      logs.push(text);
      if (/Cloth ready|panic|error|Error/.test(text))
        console.log(text.slice(0, 1200));
    },
  );
  const js = async (expression) => {
    try {
      const r = await page("Runtime.evaluate", {
        expression: `window.__clothEvaluation=(0,eval)(${JSON.stringify(expression)})`,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.exceptionDetails)
        throw Error(r.result.description || JSON.stringify(r.exceptionDetails));
      return r.result.value;
    } catch (e) {
      throw Error(`${expression.slice(0, 160)}: ${e.message}`, { cause: e });
    }
  };
  const wait = async (expression, ms = 60000) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (await js(expression)) return;
      await sleep(200);
    }
    throw Error(
      `Timed out: ${expression}\n${await js("document.body?.innerText.slice(-1500)")}`,
    );
  };
  const shot = async (name) => {
    const image = await page("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(
      path.join(out, name + ".png"),
      Buffer.from(image.data, "base64"),
    );
  };
  await page("Runtime.enable");
  await page("Page.enable");
  await page("Page.bringToFront");
  await page("Emulation.setDeviceMetricsOverride", {
    width: 1100,
    height: 760,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await page("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.gpuCounts={createBuffer:0,createBindGroup:0,createTexture:0,getCurrentTexture:0};for(const k in gpuCounts){const p=k==='getCurrentTexture'?GPUCanvasContext.prototype:GPUDevice.prototype,f=p[k];p[k]=function(...args){gpuCounts[k]++;return f.apply(this,args)}};`,
  });
  await page("Page.navigate", { url: site });
  await wait(
    `(()=>{for(const canvas of document.querySelectorAll('canvas')){const host=canvas.parentElement;let f=host?.[Object.keys(host).find(k=>k.startsWith('__reactFiber$'))];while(f){const p=f.memoizedProps;if(p?.engine?.kernel)window.testEngine=p.engine;if(p?.onOpenAsset&&p.catalog)window.openAsset=p.onOpenAsset;f=f.return;}}return !!window.openAsset&&!!window.testEngine?.kernel?.isStarted})()`,
  );
  await js(`window.base=${JSON.stringify(new URL(site).pathname)};window.engine=testEngine;
    window.pane=()=>document.querySelector('.dojo-tab-pane:not(.hidden)');
    window.button=text=>[...(pane()?.querySelectorAll('button')??[])].find(b=>b.textContent.trim()===text);
    window.row=text=>[...(pane()?.querySelectorAll('.dojo-prop-row')??[])].find(e=>e.querySelector('.dojo-prop-key-label')?.textContent===text);
    window.open=async path=>{const catalog=await(await fetch(base+'__dojo_assets/list')).json();const entry=catalog.entries.find(e=>e.path===path);if(!entry)throw Error('Missing '+path);openAsset(entry);};
    window.readDoc=async path=>{let error;for(let attempt=0;attempt<6;attempt++){try{const r=await fetch(base+'__dojo_assets/file?path='+encodeURIComponent(path),{cache:'no-store'});if(!r.ok)throw Error('HTTP '+r.status);return await r.json();}catch(e){error=e;await new Promise(r=>setTimeout(r,200*(attempt+1)));}}throw error;};
    window.currentDoc=()=>{const el=pane().querySelector('.dojo-cloth-panel');let f=el[Object.keys(el).find(k=>k.startsWith('__reactFiber$'))];while(f){let s=f.memoizedState;while(s){const v=s.memoizedState;if(v?.version===1&&v.modelPath&&(v.surfaces||v.colliders))return v;s=s.next;}f=f.return;}throw Error('Editor document not found');};
    window.stats=async()=>{const res=await engine.kernel.request({type:'GetClothDiagnostics'},30000);if(!res)throw Error('Cloth diagnostics timeout');return res.instances;};
    window.choose=async(label,value)=>{row(label).querySelector('.dojo-picker-btn').click();await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);const input=document.querySelector('input[placeholder="Filter..."]');if(!input)throw Error('Picker did not open');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);input.dispatchEvent(new Event('input',{bubbles:true}));for(let i=0;i<100;i++){await new Promise(r=>setTimeout(r,100));const item=[...document.querySelectorAll('.dojo-picker-option')].find(e=>e.textContent.trim()===value);if(item){item.click();return;}}throw Error('Picker option missing: '+value+' / '+document.querySelector('.dojo-picker-popup')?.innerText);};
    window.setInputValue=(el,value)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,String(value));el.dispatchEvent(new Event('input',{bubbles:true}));};
    void 0`);
  await js(`open(${JSON.stringify(clothPath)})`);
  await wait(`!!button('Smooth (keep pins)')`);
  await wait(
    `stats().then(s=>s.some(i=>i.owner===${JSON.stringify(clothPath)}&&i.visible&&i.steps>10))`,
  );
  evidence.initial = await js("stats()");
  await shot("cloth-editor");
  // Show toggles must not rebuild/reinitialize the simulation.
  const initial = evidence.initial.find((i) => i.visible);
  assertClothDrawable(initial);
  await js(
    `row('Proxy weights').querySelector('input').click();row('Body collision').querySelector('input').click();`,
  );
  await sleep(400);
  const afterShow = (await js("stats()")).find((i) => i.visible);
  assert.equal(
    afterShow.entity,
    initial.entity,
    "Display toggles must retain the cloth instance",
  );
  assert(afterShow.steps >= initial.steps);
  await js(`choose('Animation','SchoolGirl_Fight_Idle_Root')`);
  await wait(`engine.getSnapshot().currentTime>0.1`);
  await sleep(1000);
  // Pause, small seek and explicit reset.
  await js(`button('Pause').click()`);
  await sleep(500);
  const paused = await js("stats()");
  await sleep(600);
  assert.deepEqual(
    await js("stats()"),
    paused,
    "Paused cloth must not advance or rewrite geometry",
  );
  await js("engine.seekEditorClip(0.333,true)");
  await sleep(400);
  const sought = (await js("stats()")).find((i) => i.visible);
  assert.equal(sought.fixedError, 0);
  assert.equal(sought.steps, 0);
  await js(`button('Reset').click()`);
  await wait("stats().then(s=>s.some(i=>i.visible&&i.steps===0))");
  evidence.reset = await js("stats()");
  assert.equal(evidence.reset.find((i) => i.visible).steps, 0);
  // Paint a real stroke, save it, then undo/save. Original asset bytes restored in finally.
  await js(
    `setInputValue(pane().querySelector('[aria-label="Brush weight"]'),40)`,
  );
  const rect = await js(
    `(()=>{const r=pane().querySelector('canvas[aria-label="Cloth weight painting"]').getBoundingClientRect();return {x:r.x+r.width*.5,y:r.y+r.height*.7}})()`,
  );
  await page("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    clickCount: 1,
    x: rect.x,
    y: rect.y,
  });
  await page("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    clickCount: 1,
    x: rect.x,
    y: rect.y,
  });
  await wait(`!button('Undo').disabled`);
  written.set(clothPath, await js("currentDoc()"));
  await js(`button('Save').click()`);
  await sleep(100);
  await wait(`!!button('Save')&&!button('Save').disabled`);
  const painted = await js(`readDoc(${JSON.stringify(clothPath)})`);
  written.set(clothPath, painted);
  assert.notDeepEqual(
    painted.surfaces[0].vertices.map((v) => v.weight),
    JSON.parse(originals.get(clothPath)).surfaces[0].vertices.map(
      (v) => v.weight,
    ),
  );
  await js(`button('Undo').click()`);
  await sleep(100);
  written.set(clothPath, await js("currentDoc()"));
  await js(`button('Save').click()`);
  await sleep(100);
  await wait(`!!button('Save')&&!button('Save').disabled`);
  const restored = await js(`readDoc(${JSON.stringify(clothPath)})`);
  written.set(clothPath, restored);
  assert.deepEqual(
    restored.surfaces[0].vertices.map((v) => v.weight),
    JSON.parse(originals.get(clothPath)).surfaces[0].vertices.map(
      (v) => v.weight,
    ),
  );
  await js(
    `document.querySelector('[title="assets/${clothPath}"] .dojo-tab-close').click()`,
  );
  await wait(
    `!document.querySelector('[title="assets/${clothPath}"] .dojo-tab-close')`,
  );
  await js(`open(${JSON.stringify(clothPath)})`);
  await wait(`!!button('Open Physics Asset')`);
  assert.deepEqual(await js("currentDoc()"), restored);
  evidence.weightPaintSaveUndoReload = true;
  // Reference frame is persisted with the surface, not inferred from its painted weights.
  assert.equal(restored.surfaces[0].referenceBone, "pelvis");
  await js(`choose('Reference bone','Source vertex skinning')`);
  await wait(`currentDoc().surfaces[0].referenceBone===undefined`);
  await js(`button('Undo').click()`);
  await wait(`currentDoc().surfaces[0].referenceBone==='pelvis'`);
  await js(`choose('Reference bone','spine_01')`);
  await wait(`currentDoc().surfaces[0].referenceBone==='spine_01'`);
  await js(`button('Undo').click()`);
  await wait(`currentDoc().surfaces[0].referenceBone==='pelvis'`);
  written.set(clothPath, await js("currentDoc()"));
  await js(`button('Save').click()`);
  await sleep(100);
  await wait(`!!button('Save')&&!button('Save').disabled`);
  const referenceSaved = await js(`readDoc(${JSON.stringify(clothPath)})`);
  written.set(clothPath, referenceSaved);
  assert.equal(referenceSaved.surfaces[0].referenceBone, "pelvis");
  evidence.referenceBoneUndoSave = true;
  // A pending animation load must not hijack the next tab's shared viewport.
  await js(
    `(async()=>{window.assetManager=(await import(base+'src/engine/assets/DojoAssetManager.ts')).dojoAssetManager;window.originalAnimationLoad=assetManager.loadAnimation;assetManager.loadAnimation=(...args)=>new Promise((resolve,reject)=>{window.releaseAnimationLoad=()=>originalAnimationLoad.apply(assetManager,args).then(resolve,reject)});})()`,
  );
  await js(`choose('Animation','SchoolGirl_Fight_Idle_Root')`);
  await wait(`typeof releaseAnimationLoad==='function'`);
  // Physics Asset creates/selects/edits/saves a bone-bound shape.
  await js(`button('Open Physics Asset').click()`);
  await wait(`!!row('Radius (m)')`);
  await js(
    `releaseAnimationLoad().finally(()=>{assetManager.loadAnimation=originalAnimationLoad})`,
  );
  await sleep(200);
  assert.equal(
    await js("engine.activeEditorClip"),
    null,
    "Late animation load must not replace the Physics tab preview",
  );
  evidence.pendingAnimationIsolation = true;
  await js(`button('+ Collider').click()`);
  await wait(`row('Radius (m)').textContent.includes('0.060')`);
  await js(`choose('Bone','head')`);
  await js(
    `(()=>{const el=row('Shape').querySelector('select');el.value='sphere';el.dispatchEvent(new Event('change',{bubbles:true}));})()`,
  );
  const radiusRect = await js(
    `(()=>{const r=row('Radius (m)').querySelector('.dojo-spinbox').getBoundingClientRect();return {x:r.x+r.width*.5,y:r.y+r.height*.5}})()`,
  );
  await page("Input.dispatchMouseEvent", {
    type: "mousePressed",
    button: "left",
    clickCount: 1,
    ...radiusRect,
  });
  await page("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    button: "left",
    clickCount: 1,
    ...radiusRect,
  });
  await wait(`!!row('Radius (m)').querySelector('input')`);
  await js(`setInputValue(row('Radius (m)').querySelector('input'),0.045)`);
  await sleep(100);
  await js(
    `row('Radius (m)').querySelector('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));`,
  );
  await shot("physics-before-save");
  written.set(physicsPath, await js("currentDoc()"));
  assert.equal(
    written.get(physicsPath).colliders.length,
    JSON.parse(originals.get(physicsPath)).colliders.length + 1,
    "New collider must be in the editor document",
  );
  await js(`button('Save').click()`);
  await sleep(100);
  await wait(`!!button('Save')&&!button('Save').disabled`);
  const physicsEdited = await js(`readDoc(${JSON.stringify(physicsPath)})`);
  written.set(physicsPath, physicsEdited);
  assert.equal(
    physicsEdited.colliders.length,
    JSON.parse(originals.get(physicsPath)).colliders.length + 1,
  );
  assert.equal(physicsEdited.colliders.at(-1).bone, "head");
  assert.equal(physicsEdited.colliders.at(-1).shape, "sphere");
  assert.equal(physicsEdited.colliders.at(-1).radius, 0.045);
  await shot("physics-editor");
  await js(
    `document.querySelector('[title="assets/${physicsPath}"] .dojo-tab-close').click()`,
  );
  await wait(
    `!document.querySelector('[title="assets/${physicsPath}"] .dojo-tab-close')`,
  );
  await js(`open(${JSON.stringify(physicsPath)})`);
  await wait(`!!row('Radius (m)')`);
  assert.deepEqual(await js("currentDoc()"), physicsEdited);
  await js(
    `[...pane().querySelectorAll('.dojo-cloth-panel button')].filter(e=>e.textContent.trim()==='head · sphere').at(-1).click()`,
  );
  await sleep(100);
  await js(`button('Delete').click()`);
  await sleep(100);
  written.set(physicsPath, await js("currentDoc()"));
  await js(`button('Save').click()`);
  await sleep(100);
  await wait(`!!button('Save')&&!button('Save').disabled`);
  const physicsRestored = await js(`readDoc(${JSON.stringify(physicsPath)})`);
  written.set(physicsPath, physicsRestored);
  assert.equal(
    JSON.stringify(physicsRestored),
    JSON.stringify(JSON.parse(originals.get(physicsPath))),
  );
  evidence.physicsEditSaveReloadDelete = true;
  // Return without disk reloading the cloth document and run representative real animation previews.
  await js(`open(${JSON.stringify(clothPath)})`);
  await wait(`!!button('Smooth (keep pins)')`);
  await js(`button('Play')?.click()`);
  evidence.actions = [];
  for (const name of [
    "SchoolGirl_Fight_Idle_Root",
    "SchoolGirl_Run_F_Start_Root",
    "SchoolGirl_Sprint_1_Root",
    "SchoolGirl_Run_F_Stop_Root",
    "SchoolGirl_Skill_DragonKick",
  ]) {
    await js(`choose('Animation',${JSON.stringify(name)})`);
    await wait(
      `stats().then(s=>s.some(i=>i.owner===${JSON.stringify(clothPath)}&&i.visible&&i.steps>0))`,
    );
    await sleep(400);
    const states = await js("stats()"),
      state = states.find((i) => i.visible);
    assertClothDrawable(state);
    assert.equal(state.fixedError, 0);
    assert(state.minRenderBodyGap >= -0.001);
    evidence.actions.push({ name, ...state });
    await shot(name);
  }
  // Same-scene, warmed CPU/GPU resource and frame-interval comparison; not an FPS guarantee.
  await js(
    `choose('Animation','SchoolGirl_Fight_Idle_Root');window.clothDoc=${JSON.stringify(JSON.parse(originals.get(clothPath)))};window.bodyDoc=${JSON.stringify(JSON.parse(originals.get(physicsPath)))};`,
  );
  const measure = () =>
    js(
      `(async()=>{const before={...gpuCounts},d=[];let last=await new Promise(requestAnimationFrame);for(let i=0;i<${performanceFrames};i++){const now=await new Promise(requestAnimationFrame);d.push(now-last);last=now}d.sort((a,b)=>a-b);return {frames:d.length,p50:d[Math.floor(d.length*.5)],p99:d[Math.ceil(d.length*.99)-1],resources:Object.fromEntries(Object.keys(before).map(k=>[k,gpuCounts[k]-before[k]]))}})()`,
    );
  await js(
    `engine.configureClothPreview(${JSON.stringify(clothPath)},{...clothDoc,surfaces:[]},bodyDoc,false,false,false,true)`,
  );
  await sleep(2000);
  await wait(
    `stats().then(s=>!s.some(i=>i.owner===${JSON.stringify(clothPath)}&&i.visible))`,
  );
  await shot("baseline-no-cloth");
  evidence.baseline = await measure();
  await js(
    `engine.configureClothPreview(${JSON.stringify(clothPath)},clothDoc,bodyDoc,false,false,true,true)`,
  );
  await sleep(2000);
  await wait(
    `stats().then(s=>s.some(i=>i.owner===${JSON.stringify(clothPath)}&&i.visible&&i.steps>0))`,
  );
  await shot("simulating-cloth");
  evidence.simulating = await measure();
  // Scene activation retains the last preview owner ID, so owner alone is not an activity check.
  await js(
    `assetManager.loadAnimation=(...args)=>new Promise((resolve,reject)=>{window.releaseAnimationLoad=()=>originalAnimationLoad.apply(assetManager,args).then(resolve,reject)});`,
  );
  await js(`choose('Animation','SchoolGirl_Skill_DragonKick')`);
  // Use the shipped scene, not a manually-spawned test rig, for repeated PIE teardown.
  await js(`open('scenes/SchoolGirl_Locomotion.dscene.json')`);
  await wait(
    `engine.getActiveSceneSession()?.id==='scenes/SchoolGirl_Locomotion.dscene.json'&&engine.getSnapshot().workspaceMode==='scene_editor'`,
  );
  const clipBeforeScene = await js("engine.activeEditorClip?.assetPath");
  await js(
    `releaseAnimationLoad().finally(()=>{assetManager.loadAnimation=originalAnimationLoad})`,
  );
  await sleep(200);
  assert.equal(
    await js("engine.activeEditorClip?.assetPath"),
    clipBeforeScene,
    "Late animation must not alter scene/PIE host playback",
  );
  evidence.pendingSceneIsolation = true;
  evidence.pie = [];
  for (let run = 0; run < 3; run++) {
    await js("engine.enterPlayMode()");
    await wait(`stats().then(s=>s.some(i=>i.pie&&i.steps>0))`);
    await js(
      "engine.kernel.setInput({moveAxisX:0,moveAxisY:1,keysDownMask:1})",
    );
    await sleep(1200);
    await js(
      "engine.kernel.setInput({moveAxisX:1,moveAxisY:0,keysDownMask:1})",
    );
    await sleep(900);
    await js(
      "engine.kernel.setInput({moveAxisX:0,moveAxisY:0,keysDownMask:0})",
    );
    await sleep(600);
    const running = (await js("stats()")).filter((i) => i.pie);
    const expectedPieCount = JSON.parse(originals.get(clothPath)).surfaces
      .length;
    assert.equal(running.length, expectedPieCount);
    for (const inst of running) {
      assertClothDrawable(inst);
      assert.equal(inst.fixedError, 0);
      assert(inst.minRenderBodyGap >= -0.001);
    }
    evidence.pie.push(...running);
    if (run === 0) await shot("schoolgirl-pie");
    await js("engine.pausePlayMode()");
    const paused = (await js("stats()"))
      .filter((i) => i.pie)
      .sort((a, b) => a.entity - b.entity);
    await sleep(600);
    const afterPause = (await js("stats()"))
      .filter((i) => i.pie)
      .sort((a, b) => a.entity - b.entity);
    assert.deepEqual(
      afterPause.map((i) => i.steps),
      paused.map((i) => i.steps),
      "PIE pause must freeze cloth",
    );
    await js("engine.exitPlayMode()");
    await wait("stats().then(s=>!s.some(i=>i.pie))");
  }
  assert.equal(
    new Set(evidence.pie.map((i) => i.entity)).size,
    3 * JSON.parse(originals.get(clothPath)).surfaces.length,
    "Each Play must create fresh instance state",
  );
  assert(
    !logs.some((t) =>
      /panicked at|RuntimeError: unreachable|Caught DeviceLost|Shader compilation error/i.test(
        t,
      ),
    ),
    "Runtime/GPU failure",
  );
  evidence.browser = version.Browser;
  console.log(
    "PASS: cloth editor brush/save/undo, physics editor CRUD, pause/seek/reset, actions, three PIE cycles",
  );
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  fs.writeFileSync(path.join(out, "browser.log"), logs.join("\n"));
  fs.writeFileSync(
    path.join(out, "evidence.json"),
    JSON.stringify(evidence, null, 2),
  );
  page?.close();
  await browser("Target.disposeBrowserContext", { browserContextId });
  browser.close();
  await sleep(1000);
  // Do not overwrite unrelated edits if another editor changed a sample during the test.
  for (const [p, original] of originals) {
    const file = path.join("assets", p),
      current = fs.readFileSync(file, "utf8");
    if (current === original) continue;
    const expected = written.get(p);
    if (
      expected &&
      JSON.stringify(JSON.parse(current)) === JSON.stringify(expected)
    )
      fs.writeFileSync(file, original);
    else
      console.error(
        `Not restoring concurrently changed ${p}; original backup retained`,
      );
    fs.writeFileSync(path.join(out, path.basename(p) + ".original"), original);
  }
}
