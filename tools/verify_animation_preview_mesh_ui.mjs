import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';

const scratch = path.resolve(process.env.DOJO_CACHE_ROOT || '.tmp', 'animation-mesh');
await fs.mkdir(scratch, { recursive: true });
const dir = await fs.mkdtemp(path.join(scratch, 'ui-'));
let server;
try {
  await build({
    stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
      import React, { useEffect } from 'react';
      import { createRoot } from 'react-dom/client';
      import { useAnimationImportMesh } from './src/ui/browser/useAnimationImportMesh';
      import './src/styles.css';
      const meshes = Array.from({length: 200}, (_, i) => ({path: 'models/Hero_' + i + '.glb', name: 'Hero_' + i, dir: 'models', boneNames: ['root']}));
      const request = {sourceFileName: 'Run.danim', animationNames: ['Run'], meshes};
      const wait = async (check) => {for(let i=0;i<150;i++) {if(check()) return; await new Promise(r=>setTimeout(r,20));} throw Error('Timed out');};
      const check = (value, message) => {if(!value) throw Error(message);};
      function App() {
        const {selectSkeletalMesh, meshDialog} = useAnimationImportMesh();
        useEffect(() => {window.selectMesh = selectSkeletalMesh;}, [selectSkeletalMesh]);
        return <><button id="background">Background</button>{meshDialog}</>;
      }
      const root = createRoot(document.getElementById('root'));
      root.render(<React.StrictMode><App /></React.StrictMode>);
      (async () => {
        await wait(() => window.selectMesh);
        let result = 'pending';
        window.selectMesh(request).then(value => result = value);
        await wait(() => document.querySelector('dialog[open]'));
        const submit = () => document.querySelector('dialog[open] .primary');
        check(submit().disabled, 'Import must be disabled until an explicit choice');
        check(document.activeElement.matches('dialog input'), 'Search receives focus');
        check(document.querySelectorAll('.dojo-picker-option').length < 30, 'Mesh list must be virtualized');
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));
        check(result === 'pending', 'Enter without selection cannot import');
        const input = document.querySelector('dialog input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Hero_199');
        input.dispatchEvent(new Event('input', {bubbles:true}));
        await wait(() => document.querySelectorAll('.dojo-picker-option').length === 1);
        document.querySelector('.dojo-picker-option').click();
        await wait(() => !submit().disabled);
        submit().click();
        await wait(() => result !== 'pending');
        check(result === 'models/Hero_199.glb', 'Selected asset path is returned');
        await wait(() => !document.querySelector('dialog[open]'));
        result = 'pending';
        window.selectMesh({...request, sourceFileName:'Jump.glb'}).then(value => result=value);
        await wait(() => document.querySelector('dialog[open]'));
        check(submit().disabled, 'New source must not inherit the last selection');
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
        await wait(() => result === null);
        await wait(() => !document.querySelector('dialog[open]'));
        result = 'pending';
        window.selectMesh(request).then(value => result=value);
        await wait(() => document.querySelector('dialog[open]'));
        root.unmount();
        await wait(() => result === null);
        document.getElementById('result').textContent = 'PASS: explicit choice, search, virtualization, repeated imports, Escape and unmount cancellation';
        document.getElementById('result').dataset.status = 'pass';
      })().catch(error => {document.getElementById('result').textContent = error.stack; document.getElementById('result').dataset.status='fail';});
    ` },
    outfile: path.join(dir, 'app.js'), bundle: true, format: 'iife', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"development"' }, logLevel: 'silent',
  });
  await fs.writeFile(path.join(dir, 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><pre id="result" data-status="pending"></pre><script src="/app.js"></script></body></html>');
  server = createServer(async (req, res) => {
    const file = req.url === '/app.js' ? 'app.js' : req.url === '/app.css' ? 'app.css' : 'index.html';
    res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
    try { res.end(await fs.readFile(path.join(dir, file))); } catch { res.writeHead(500).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  let dom = '';
  if (process.env.CHROME_CDP_URL) {
    const endpoint = process.env.CHROME_CDP_URL;
    const target = await (await fetch(`${endpoint}/json/new?about:blank`, { method: 'PUT' })).json();
    let socket;
    try {
      socket = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
      let seq = 0;
      const pending = new Map();
      socket.onmessage = ({ data }) => {
        const msg = JSON.parse(data), item = pending.get(msg.id);
        if (!item) return;
        pending.delete(msg.id); clearTimeout(item.timer);
        if (msg.error) item.reject(Error(JSON.stringify(msg.error))); else item.resolve(msg.result);
      };
      const cdp = (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => { pending.delete(id); reject(Error(`CDP timeout: ${method}`)); }, 10000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
      await cdp('Page.navigate', { url });
      for (let i = 0; i < 200; i++) {
        const result = await cdp('Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true });
        dom = result.result.value ?? '';
        if (/data-status="(pass|fail)"/.test(dom)) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } finally {
      socket?.close();
      await fetch(`${endpoint}/json/close/${target.id}`);
    }
  } else {
    const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
      '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${path.join(dir, 'chrome')}`, '--dump-dom', '--virtual-time-budget=8000', url,
    ], { env: { ...process.env, TMPDIR: scratch } });
    let stderr = '';
    chrome.stdout.on('data', data => { dom += data; });
    chrome.stderr.on('data', data => { stderr += data; });
    const code = await new Promise((resolve, reject) => {
      chrome.on('error', reject);
      chrome.on('exit', resolve);
    });
    assert.equal(code, 0, `${stderr}\nSet CHROME_CDP_URL to reuse an existing Chrome debug endpoint.`);
  }
  await fs.writeFile(path.join(dir, 'result.html'), dom);
  assert.match(dom, /data-status="pass"/, dom);
  console.log('PASS: Animation import mesh dialog in Chrome (explicit choice, search, virtualization, repeat/reset, Escape, unmount).');
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await fs.rm(dir, { recursive: true, force: true });
}
