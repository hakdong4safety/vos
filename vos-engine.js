// IPARK V.O.S 기기 단독 엔진 (Web Worker, ES module)
// 접속한 기기의 브라우저 안에서 음성인식을 실행한다. 마이크 음성은 기기 밖으로 전송되지 않는다.
// 모델 파일은 홈페이지와 같은 곳(models/)에서 한 번 내려받아 브라우저에 저장해 두고 다시 쓴다.
const post = (m) => self.postMessage(m);
let T = null, model = null, processor = null, tokenizer = null, cfg = null;
let BASE = '', manifest = { files: {} };
let terms = { prompt: '', keywords: [], replace: [], ignore: [] };
let repl = [], initIds = null, sotId = null, chain = Promise.resolve();

// ---- 큰 파일은 저장소 크기 제한 때문에 조각(.part0, .part1 …)으로 올려 두었다. 읽을 때 다시 이어 붙인다. ----
function partsResponse(url, meta) {
  const n = meta.parts;
  let i = 0, reader = null;
  const q = [];   // 미리 받기 시작한 조각(최대 2개)
  const want = () => {
    while (q.length < 2 && i + q.length < n) {
      const k = i + q.length;
      const p = fetch(`${url}.part${k}`).then((r) => { if (!r.ok) throw new Error(`내려받기 실패(${r.status}): ${url.split('/').pop()} ${k + 1}/${n}`); return r; });
      p.catch(() => {});
      q.push(p);
    }
  };
  const stream = new ReadableStream({
    async pull(ctrl) {
      try {
        for (;;) {
          if (!reader) {
            want();
            if (!q.length) { ctrl.close(); return; }
            const r = await q.shift(); i++;
            reader = r.body.getReader();
            want();
          }
          const { done, value } = await reader.read();
          if (done) { reader = null; continue; }
          ctrl.enqueue(value); return;
        }
      } catch (e) { ctrl.error(e); }
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-length': String(meta.size), 'content-type': meta.type || 'application/octet-stream' } });
}
async function vosFetch(input, init) {
  const url = String(input && input.url ? input.url : input).split('#')[0].split('?')[0];
  if (BASE && url.startsWith(BASE)) {
    const meta = manifest.files[url.slice(BASE.length)];
    if (meta && meta.parts) {
      let range = null;
      try { range = init && init.headers ? new Headers(init.headers).get('range') : null; } catch (e) {}
      if (range) return new Response(new Uint8Array(1), { status: 206, headers: { 'content-range': `bytes 0-0/${meta.size}`, 'content-length': '1', 'content-type': meta.type || 'application/octet-stream' } });
      return partsResponse(url, meta);
    }
  }
  return fetch(input, init);
}

// ---- 자막 후처리 (PC 엔진의 server.py 와 같은 규칙) ----
const norm = (s) => s.replace(/[\s.,!?~…·\-]/g, '');
function isNoise(text) {
  const t = norm(text);
  if (!t || (terms.prompt && norm(terms.prompt).includes(t))) return true;   // 빈 결과, 또는 안내문을 그대로 뱉은 결과
  for (const p of terms.ignore || []) { const q = norm(p); if (q && t.includes(q) && t.length <= q.length + 2) return true; }
  // 용어 힌트 낱말만 늘어놓은 결과(소음을 힌트로 착각한 경우)
  let rest = t, hits = 0;
  for (const k of kwLong) { if (rest.includes(k)) { rest = rest.split(k).join(''); hits++; } }
  if (hits >= 3 && rest.length <= 2) return true;
  return false;
}
let kwLong = [];
function wavPcm(buf) {   // 16kHz 단일 채널 16비트 WAV → Float32Array
  const v = new DataView(buf); let o = 12;
  while (o + 8 <= v.byteLength) {
    const id = String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3)), len = v.getUint32(o + 4, true);
    if (id === 'data') { const n = Math.floor(Math.min(len, v.byteLength - o - 8) / 2), f = new Float32Array(n); for (let i = 0; i < n; i++) f[i] = v.getInt16(o + 8 + i * 2, true) / 32768; return f; }
    o += 8 + len + (len & 1);
  }
  throw new Error('wav');
}
function buildRepl() {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 단어 첫머리에서만 바꾼다. (예: "합시다" 안의 "시다"는 건드리지 않음)
  repl = (terms.replace || []).slice().sort((a, b) => b[0].length - a[0].length)
    .map(([a, b]) => [new RegExp('(^|[^가-힣A-Za-z])' + esc(a), 'g'), b]);
  kwLong = (terms.keywords || []).map(norm).filter(Boolean).sort((a, b) => b.length - a.length);
}
function applyRepl(text) { for (const [re, b] of repl) text = text.replace(re, (m, pre) => pre + b); return text; }

// ---- 모델 준비 ----
const files = {};
function onProgress(p) {
  if (!p || !p.file) return;
  if (p.status === 'progress') files[p.file] = { loaded: p.loaded || 0, total: p.total || 0 };
  else if (p.status === 'done' && files[p.file]) files[p.file].loaded = files[p.file].total;
  else if (p.status !== 'initiate' && p.status !== 'download') return;
  let loaded = 0, total = 0;
  for (const f of Object.values(files)) { loaded += f.loaded; total += f.total; }
  post({ t: 'progress', loaded, total, expect: cfg.bytes || 0 });
}

async function load(c) {
  cfg = c; BASE = c.base || '';
  if (c.terms) { terms = c.terms; }
  buildRepl();
  if (c.manifest) manifest = c.manifest;
  post({ t: 'stage', msg: '실행 프로그램 준비 중…' });
  T = await import(c.lib + 'transformers.min.js');
  const env = T.env;
  env.fetch = vosFetch;
  env.allowLocalModels = false; env.allowRemoteModels = true;
  env.remoteHost = c.modelBase; env.remotePathTemplate = '{model}/';
  const variant = c.device === 'webgpu' ? '.asyncify' : (c.wasmVariant || '');
  env.backends.onnx.wasm.wasmPaths = { mjs: `${c.lib}ort-wasm-simd-threaded${variant}.mjs`, wasm: `${c.lib}ort-wasm-simd-threaded${variant}.wasm` };
  if (c.threads) env.backends.onnx.wasm.numThreads = c.threads;
  post({ t: 'stage', msg: '음성인식 모델 준비 중…' });
  const t0 = performance.now();
  tokenizer = await T.AutoTokenizer.from_pretrained(c.model, { progress_callback: onProgress });
  processor = await T.AutoProcessor.from_pretrained(c.model, { progress_callback: onProgress });
  model = await T.WhisperForConditionalGeneration.from_pretrained(c.model, { device: c.device, dtype: c.dtype, progress_callback: onProgress });
  const loadMs = performance.now() - t0;
  // 용어 힌트: 안내문과 현장 용어를 '앞선 문맥'으로 넣어 모델이 그 낱말을 우선 알아듣게 한다.
  const g = model.generation_config;
  sotId = g.decoder_start_token_id;
  initIds = null;
  if (c.prompt !== false && (terms.prompt || (terms.keywords || []).length)) {
    try {
      const sop = tokenizer.convert_tokens_to_ids(['<|startofprev|>'])[0];
      const text = ' ' + [terms.prompt, (terms.keywords || []).slice(0, c.maxKeywords || 40).join(', ')].filter(Boolean).join(' ');
      let ids = tokenizer.encode(text, { add_special_tokens: false });
      ids = Array.from(ids.ids || ids.input_ids || ids).map(Number).slice(-200);
      const tail = [sotId, g.lang_to_id['<|ko|>'], g.task_to_id.transcribe, g.no_timestamps_token_id];
      if (Number.isInteger(sop) && tail.every(Number.isInteger)) initIds = [sop, ...ids, ...tail];
    } catch (e) { initIds = null; post({ t: 'warn', msg: '용어 힌트 준비 실패: ' + String(e && e.message || e).slice(0, 100) }); }
  }
  // 자가 점검: 내용을 아는 공개 시험 음성을 받아써 보고, 결과가 맞는지와 처리 시간을 확인한다.
  // (기기에 따라 그래픽 가속 계산이 틀리는 경우를 걸러내기 위함)
  post({ t: 'stage', msg: '자가 점검 중…' });
  let st = null, pcm = null;
  if (c.selftest) { try { const r = await fetch(c.selftest.url); if (r.ok) pcm = wavPcm(await r.arrayBuffer()); } catch (e) {} }
  if (pcm) {
    try {
      await run(pcm.subarray(0, 16000));          // 첫 실행은 준비 작업이 섞여 느리다
      const t1 = performance.now();
      const text = await run(pcm);
      const ms = Math.round(performance.now() - t1), t = norm(text);
      const hit = c.selftest.expect.filter((w) => t.includes(norm(w))).length;
      st = { ok: hit >= Math.min(2, c.selftest.expect.length), text, ms, sec: Math.round(pcm.length / 1600) / 10 };
    } catch (e) { st = { ok: false, text: '', ms: 0, sec: 0, err: String(e && e.message || e).slice(0, 160) }; }
  } else { await run(new Float32Array(16000)); }
  const out = { t: 'ready', model: c.model, device: c.device, selftest: st, loadMs: Math.round(loadMs), keywords: (terms.keywords || []).length, hint: !!initIds };
  if (c.debug) {   // 점검용: 소음만 넣었을 때 무엇을 내놓는지
    const noise = new Float32Array(16000 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = (Math.random() * 2 - 1) * 0.01;
    const t2 = performance.now(); out.noiseText = await run(noise); out.noiseMs = Math.round(performance.now() - t2); out.noiseDropped = isNoise(out.noiseText);
  }
  post(out);
}

let last = {};   // 직전 처리의 세부 시간(점검용)
async function run(audio) {
  const ta = performance.now();
  const feats = await processor(audio);
  const tb = performance.now();
  const opt = { inputs: feats.input_features, max_new_tokens: cfg.maxNewTokens || 200, no_repeat_ngram_size: 4 };
  if (initIds) opt.decoder_input_ids = initIds; else Object.assign(opt, { language: 'ko', task: 'transcribe', return_timestamps: false });
  const out = await model.generate(opt);
  const seq = out.sequences || out;
  let ids = Array.from(seq[0].tolist ? seq[0].tolist() : seq[0]).map(Number);
  const k = ids.lastIndexOf(sotId);
  if (k >= 0) ids = ids.slice(k);
  last = { featMs: Math.round(tb - ta), genMs: Math.round(performance.now() - tb), tokens: ids.length };
  return tokenizer.decode(ids, { skip_special_tokens: true }).trim();
}

async function transcribe(m) {
  const t0 = performance.now();
  try {
    const raw = await run(m.pcm);
    const ms = Math.round(performance.now() - t0);
    if (isNoise(raw)) { post({ t: 'drop', id: m.id, ms, raw, dbg: last }); return; }
    post({ t: 'final', id: m.id, text: applyRepl(raw), raw, ms, sec: Math.round(m.pcm.length / 160) / 100, dbg: last });
  } catch (e) {
    post({ t: 'drop', id: m.id });
    post({ t: 'error', msg: '전사 오류: ' + String(e && e.message || e).slice(0, 160) });
  }
}

self.onmessage = (e) => {
  const m = e.data;
  if (m.t === 'load') chain = chain.then(() => load(m.cfg)).catch((err) => post({ t: 'fail', msg: String(err && err.message || err).slice(0, 300) }));
  else if (m.t === 'audio') chain = chain.then(() => transcribe(m));
  else if (m.t === 'terms') { terms = m.terms; buildRepl(); }
};
