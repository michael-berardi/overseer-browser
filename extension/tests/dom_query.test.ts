import { it, expect } from 'vitest';
import { queryDom, validateDomQuery } from '../src/dom_query';
import { runInNewContext } from 'node:vm';
const fixture = "\nclass Element {\n constructor(tag, attrs={}, children=[]) {\n  this.localName=tag; this.attrs=attrs; this.children=children; this.isConnected=true;\n  this.type=attrs.type || 'text'; this.labels=[]; this.readOnly=false;\n  if ('value' in attrs) this.value=attrs.value;\n  for(let i=0;i<children.length;i++) { children[i].parentElement=this; children[i].previousElementSibling=children[i-1] || null; }\n }\n get lastElementChild(){return this.children.at(-1) || null;}\n getAttribute(k){return this.attrs[k] ?? null;}\n hasAttribute(k){return k in this.attrs;}\n getRootNode(){return document;}\n matches(s){if(s==='[')throw Error(); if(s===':disabled')return this.hasAttribute('disabled'); return s==='*'||s===this.localName||(s[0]==='#' && this.attrs.id===s.slice(1));}\n getBoundingClientRect(){return {x:0,y:0,width:10,height:20};}\n getClientRects(){return [this.getBoundingClientRect()];}\n}\nconst document={getElementById:()=>null,createTreeWalker(e){let done=false;return {nextNode(){if(done)return null;done=true;return e.attrs.text===undefined?null:{data:e.attrs.text};}};}};\nconst getComputedStyle=e=>({visibility:'visible',display:'block',opacity:'1',getPropertyValue:n=>n==='color'?'rgb(0, 0, 0)':''});\nconst a=new Element('input',{id:'a',value:'',text:'Alpha','data-testid':'x'});\nconst b=new Element('input',{id:'b',value:'0',text:'Beta','data-testid':'x'});\na.checked=false;\nconst host=new Element('widget');\nconst shadow=new Element('button',{'data-testid':'shadow',text:'Shadow'});\nhost.shadowRoot={lastElementChild:shadow};\nshadow.getRootNode=()=>({host});\ndocument.documentElement=new Element('html',{},[a,b,host]);\n";
it('canonical injected query 0', () => { const p = validateDomQuery({"action": "get", "query": "count", "locator": {"css": "absent"}, "names": []}); const result = runInNewContext(fixture + '\n(' + queryDom.toString() + ')(p)', {p, performance, TextEncoder}); expect(result.ok).toBe(true); expect(result.result).toEqual(0); });
it('canonical injected query 1', () => { const p = validateDomQuery({"action": "is", "query": "checked", "locator": {"css": "#a"}, "names": []}); const result = runInNewContext(fixture + '\n(' + queryDom.toString() + ')(p)', {p, performance, TextEncoder}); expect(result.ok).toBe(true); expect(result.result).toEqual(false); });
it('canonical injected query 2', () => { const p = validateDomQuery({"action": "get", "query": "value", "locator": {"css": "input", "last": true}, "names": []}); const result = runInNewContext(fixture + '\n(' + queryDom.toString() + ')(p)', {p, performance, TextEncoder}); expect(result.ok).toBe(true); expect(result.result).toEqual("0"); });
it('canonical injected query 3', () => { const p = validateDomQuery({"action": "get", "query": "count", "locator": {"testid": "shadow"}, "names": []}); const result = runInNewContext(fixture + '\n(' + queryDom.toString() + ')(p)', {p, performance, TextEncoder}); expect(result.ok).toBe(true); expect(result.result).toEqual(1); });
it('canonical injected query 4', () => { const p = validateDomQuery({"action": "get", "query": "text", "locator": {"css": "#a"}, "names": []}); const result = runInNewContext(fixture + '\n(' + queryDom.toString() + ')(p)', {p, performance, TextEncoder}); expect(result.ok).toBe(true); expect(result.result).toEqual("Alpha"); });
it('rejects executable and unbounded data', () => { for (const p of [{source:'alert(1)'}, {action:'find',query:null,locator:{css:'a',frame:1},names:[]}, {action:'find',query:null,locator:{css:'a',nth:true},names:[]}]) expect(() => validateDomQuery(p)).toThrow(); });

it('matches l.text on >64KB pages without throwing limit_exceeded on ancestor containers', () => {
  const bigFixture = `
    class El {
      constructor(tag, attrs={}, children=[], texts=[]) {
        this.localName=tag; this.attrs=attrs; this.children=children; this.texts=texts; this.isConnected=true;
        this.type=attrs.type||'text'; this.labels=[]; this.readOnly=false;
        for (let i=0;i<children.length;i++) { children[i].parentElement=this; children[i].previousElementSibling=children[i-1]||null; }
      }
      get lastElementChild(){return this.children.at(-1)||null;}
      getAttribute(k){return this.attrs[k]??null;}
      hasAttribute(k){return k in this.attrs;}
      getRootNode(){return document;}
      matches(s){return s===this.localName||(s[0]==='#'&&this.attrs.id===s.slice(1));}
      getBoundingClientRect(){return {x:0,y:0,width:10,height:10};}
      getClientRects(){return [this.getBoundingClientRect()];}
    }
    function collectTexts(el, out=[]) {
      for (const t of el.texts) out.push({data: t});
      for (const c of el.children) collectTexts(c, out);
      return out;
    }
    const document = {
      getElementById: () => null,
      createTreeWalker(e) {
        const list = collectTexts(e);
        let idx = 0;
        return { nextNode() { return idx < list.length ? list[idx++] : null; } };
      },
    };
    const getComputedStyle = () => ({visibility:'visible',display:'block',opacity:'1'});
    const huge = new El('div', {id:'huge'}, [], ['x'.repeat(70000)]);
    const target = new El('button', {id:'target'}, [], ['  Save   ', '  Changes  ']);
    document.documentElement = new El('html', {}, [huge, target]);
  `;
  const p = validateDomQuery({ action: 'get', query: 'attribute', locator: { text: 'Save Changes' }, names: ['id'] });
  const result = runInNewContext(bigFixture + '\n(' + queryDom.toString() + ')(p)', { p, performance, TextEncoder });
  expect(result).toEqual({ ok: true, result: 'target', scope: 'top-document-and-open-shadow-roots' });
});

it('uses native querySelectorAll when available, handles empty aria-label, uppercase role, single getComputedStyle, and compact find', () => {
  const richFixture = `
    let qsaCalls = 0;
    let styleCallsOnChild = 0;
    class El {
      constructor(tag, attrs={}, children=[], style={visibility:'visible',display:'block',opacity:'1'}) {
        this.localName=tag; this.attrs=attrs; this.children=children; this.style=style; this.isConnected=true;
        this.type=attrs.type||'text'; this.labels=[]; this.readOnly=false;
        for (let i=0;i<children.length;i++) { children[i].parentElement=this; children[i].previousElementSibling=children[i-1]||null; }
      }
      get lastElementChild(){return this.children.at(-1)||null;}
      getAttribute(k){return this.attrs[k]??null;}
      hasAttribute(k){return k in this.attrs;}
      getRootNode(){return this._root || document;}
      matches(s){
        if (s===':disabled') return this.hasAttribute('disabled');
        if (s.startsWith('[data-testid="') && s.endsWith('"]')) return this.attrs['data-testid'] === s.slice(14, -2);
        return s===this.localName || (s[0]==='#' && this.attrs.id===s.slice(1));
      }
      getBoundingClientRect(){return {x:0,y:0,width:10,height:10};}
      getClientRects(){return [this.getBoundingClientRect()];}
    }
    const longText = 'A'.repeat(260);
    const btn = new El('div', { id: 'btn1', role: 'BUTTON', 'aria-label': '', text: longText, 'data-testid': 'save-btn' });
    const visChild = new El('span', { id: 'vis', text: 'Visible Child' }, [], { visibility: 'visible', display: 'block', opacity: '1' });
    const hidParent = new El('div', { id: 'hid' }, [visChild], { visibility: 'hidden', display: 'block', opacity: '1' });
    const plainDiv = new El('div', {});
    const rootEl = new El('html', {}, [btn, hidParent, plainDiv]);
    const allDocEls = [rootEl, btn, hidParent, visChild, plainDiv];
    const document = {
      documentElement: rootEl,
      getElementById: () => null,
      querySelectorAll(sel) { qsaCalls += 1; return allDocEls.filter(e => e.matches(sel)); },
      createTreeWalker(e) {
        let done = false;
        return { nextNode() { if (done) return null; done = true; return e.attrs.text ? { data: e.attrs.text } : null; } };
      },
    };
    const getComputedStyle = (e) => {
      if (e === visChild) styleCallsOnChild += 1;
      return e.style;
    };
  `;
  const testIdQ = validateDomQuery({ action: 'find', query: null, locator: { testid: 'save-btn' }, names: [] });
  const r1 = runInNewContext(richFixture + '\n({ res: (' + queryDom.toString() + ')(p), qsaCalls })', { p: testIdQ, performance, TextEncoder });
  expect(r1.qsaCalls).toBe(1);
  expect(r1.res.ok).toBe(true);
  expect(r1.res.result).toEqual([{ index: 0, tag: 'div', id: 'btn1', role: 'button', name: 'A'.repeat(200) }]);

  const roleQ = validateDomQuery({ action: 'get', query: 'attribute', locator: { role: 'button' }, names: ['id'] });
  const r2 = runInNewContext(richFixture + '\n(' + queryDom.toString() + ')(p)', { p: roleQ, performance, TextEncoder });
  expect(r2.ok).toBe(true);
  expect(r2.result).toBe('btn1');

  const visQ = validateDomQuery({ action: 'is', query: 'visible', locator: { css: '#vis' }, names: [] });
  const r3 = runInNewContext(richFixture + '\n({ res: (' + queryDom.toString() + ')(p), styleCallsOnChild })', { p: visQ, performance, TextEncoder });
  expect(r3.res).toEqual({ ok: true, result: true, scope: 'top-document-and-open-shadow-roots' });
  expect(r3.styleCallsOnChild).toBe(1);
});

it('enforces the 250ms cooperative budget inside inner character loops of text() and textEquals()', () => {
  const paddedFixture = `
    class El {
      constructor(tag, attrs={}, children=[], text='') {
        this.localName=tag; this.attrs=attrs; this.children=children; this.text=text; this.isConnected=true;
        this.type='text'; this.labels=[]; this.readOnly=false;
        for (let i=0;i<children.length;i++) { children[i].parentElement=this; children[i].previousElementSibling=children[i-1]||null; }
      }
      get lastElementChild(){return this.children.at(-1)||null;}
      getAttribute(k){return this.attrs[k]??null;}
      hasAttribute(k){return k in this.attrs;}
      getRootNode(){return document;}
      matches(s){return s===this.localName||(s[0]==='#'&&this.attrs.id===s.slice(1));}
      getBoundingClientRect(){return {x:0,y:0,width:10,height:10};}
      getClientRects(){return [this.getBoundingClientRect()];}
    }
    const hugeWs = ' '.repeat(8192) + 'Save';
    const btn = new El('button', { id: 'b1' }, [], hugeWs);
    const document = {
      documentElement: new El('html', {}, [btn]),
      getElementById: () => null,
      createTreeWalker(e) {
        let done = false;
        return { nextNode() { if (done || !e.text) return null; done = true; return { data: e.text }; } };
      },
    };
    const getComputedStyle = () => ({ visibility: 'visible', display: 'block', opacity: '1' });
  `;

  const makeClock = () => {
    let calls = 0;
    return {
      now: () => {
        calls += 1;
        // 1st call is start=0; after a few inner-loop ticks, cross the 250ms budget.
        return calls <= 3 ? 0 : 300;
      },
    };
  };

  // textEquals() inner char loop
  const eqQ = validateDomQuery({ action: 'get', query: 'count', locator: { text: 'Save' }, names: [] });
  const eqRes = runInNewContext(paddedFixture + '\n(' + queryDom.toString() + ')(p)', { p: eqQ, performance: makeClock(), TextEncoder });
  expect(eqRes).toEqual({ ok: false, error: { code: 'query_timeout', message: 'DOM query exceeded 250ms cooperative budget.' } });

  // text(e, maxNormChars) inner char loop (invoked via find -> name(e, 200))
  const findQ = validateDomQuery({ action: 'find', query: null, locator: { role: 'button' }, names: [] });
  const findRes = runInNewContext(paddedFixture + '\n(' + queryDom.toString() + ')(p)', { p: findQ, performance: makeClock(), TextEncoder });
  expect(findRes).toEqual({ ok: false, error: { code: 'query_timeout', message: 'DOM query exceeded 250ms cooperative budget.' } });
});
