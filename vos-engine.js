// IPARK V.O.S 기기 단독 엔진 (Web Worker, ES module)
// 접속한 기기의 브라우저 안에서 음성인식과 번역을 실행한다. 마이크 음성과 자막 문장은 기기 밖으로 전송되지 않는다.
// 모델 파일은 홈페이지와 같은 곳(models/)에서 한 번 내려받아 브라우저에 저장해 두고 다시 쓴다.
const post = (m) => self.postMessage(m);
let T = null, model = null, processor = null, tokenizer = null, cfg = null;
let BASE = '', manifest = { files: {} };
let terms = { prompt: '', keywords: [], replace: [], ignore: [], easy: [] };
let repl = [], easy = [], initIds = null, sotId = null;

// ---- 큰 파일은 저장소 크기 제한 때문에 조각(.part0, .part1 …)으로 올려 두었다. 읽을 때 다시 이어 붙인다. ----
// 모델은 '그래프(.onnx) + 가중치(.onnx_data)' 두 파일로 나뉘어 있고, 가중치의 조각은 목록(manifest)의 base 이름으로 올라가 있다.
let ASSET_Q = '';   // 모델 파일 판 번호(브라우저가 예전 조각을 다시 쓰지 않게 주소에 붙인다)
function partsResponse(url, meta) {
  const n = meta.parts, name = url.split('/').pop();
  let next = 0;            // 다음에 꺼낼 조각 번호
  let reader = null, sent = 0, skip = 0, tries = 0, total = 0;   // sent: 지금 조각에서 이미 넘긴 바이트 수
  const q = [];            // 미리 받기 시작한 조각(최대 2개)
  const open = (k) => fetch(`${url}.part${k}${ASSET_Q}`).then((r) => { if (!r.ok) throw new Error(`내려받기 실패(${r.status}): ${name} ${k + 1}/${n}`); return r; });
  const want = () => { while (q.length < 2 && next + q.length < n) { const p = open(next + q.length); p.catch(() => {}); q.push(p); } };
  const stream = new ReadableStream({
    async pull(ctrl) {
      for (;;) {
        try {
          if (!reader) {
            if (next >= n) {
              if (total !== meta.size) ctrl.error(new Error(`내려받기 실패: ${name} 크기가 맞지 않습니다(${total}/${meta.size}).`)); else ctrl.close();
              return;
            }
            want();
            const r = await q.shift(); next++;
            reader = r.body.getReader(); skip = sent;   // 다시 받는 조각이면 이미 넘긴 만큼 건너뛴다
            want();
          }
          const { done, value } = await reader.read();
          if (done) { reader = null; sent = 0; tries = 0; continue; }
          let v = value;
          if (skip > 0) { if (v.length <= skip) { skip -= v.length; continue; } v = v.subarray(skip); skip = 0; }
          sent += v.length; total += v.length;
          ctrl.enqueue(v); return;
        } catch (e) {
          // 연결이 잠깐 끊긴 경우: 받던 조각만 다시 받아 이어 붙인다(조각마다 최대 3번). 휴대폰 회선에서 처음부터 다시 받는 일을 줄인다.
          if (reader) { try { reader.cancel(); } catch (e2) {} reader = null; next--; }
          q.length = 0;
          if (++tries > 3) { ctrl.error(e); return; }
          post({ t: 'warn', msg: `다시 받는 중(${tries}/3): ${name} ${next + 1}/${n}` });
          await new Promise((res) => setTimeout(res, 700 * tries * tries));
        }
      }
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
      return partsResponse(meta.base ? BASE + meta.base : url, meta);
    }
  }
  return fetch(input, init);
}

// ---- 자막 후처리 (PC 엔진의 server.py 와 같은 규칙) ----
const norm = (s) => s.replace(/[\s.,!?~…·\-]/g, '');
let kwLong = [];
function isNoise(text) {
  const t = norm(text);
  if (!t || (terms.prompt && norm(terms.prompt).includes(t))) return true;   // 빈 결과, 또는 안내문을 그대로 뱉은 결과
  for (const p of terms.ignore || []) { const q = norm(p); if (q && t.includes(q) && t.length <= q.length + 2) return true; }
  // 용어 힌트 낱말만 늘어놓은 결과(소음을 힌트로 착각한 경우)
  let rest = t, hits = 0;
  for (const k of kwLong) { if (rest.includes(k)) { rest = rest.split(k).join(''); hits++; } }
  if (hits >= 3 && rest.length <= 2) return true;
  // 용어 힌트의 앞부분만 뱉은 짧은 결과(예: 소음을 듣고 "고소작")
  if (t.length >= 2 && t.length <= 4 && !kwLong.includes(t) && kwLong.some((k) => k.length > t.length && k.startsWith(t))) return true;
  return false;
}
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
  easy = (terms.easy || []).filter((x) => x && x[0]).slice().sort((a, b) => b[0].length - a[0].length);
}
function applyRepl(text) { for (const [re, b] of repl) text = text.replace(re, (m, pre) => pre + b); return text; }

// ---- 모델 내려받기 진행 표시 ----
const files = {};
let phase = 'asr', expect = 0;
function onProgress(p) {
  if (!p || !p.file) return;
  if (p.status === 'progress') files[p.file] = { loaded: p.loaded || 0, total: p.total || 0 };
  else if (p.status === 'done' && files[p.file]) files[p.file].loaded = files[p.file].total;
  else if (p.status !== 'initiate' && p.status !== 'download') return;
  let loaded = 0, total = 0;
  for (const f of Object.values(files)) { loaded += f.loaded; total += f.total; }
  post({ t: 'progress', phase, loaded, total, expect });
}

// 점검용: 실행 프로그램(WebAssembly)이 잡은 작업 메모리 크기. 한 번 늘어난 크기는 줄지 않는다.
const wasmMems = [];
function watchMemory() {
  const M = WebAssembly.Memory;
  WebAssembly.Memory = function (d) { const m = new M(d); wasmMems.push(m); return m; };
  WebAssembly.Memory.prototype = M.prototype;
}
function wasmMb() { let n = 0; for (const m of wasmMems) { try { n += m.buffer.byteLength; } catch (e) {} } return Math.round(n / 1048576); }

// ---- 준비: 음성인식 모델 → 자가 점검 → (선택) 번역 모델 → 번역 자가 점검 ----
async function load(c) {
  cfg = c; BASE = c.base || '';
  if (c.terms) { terms = c.terms; }
  buildRepl();
  if (c.manifest) manifest = c.manifest;
  ASSET_Q = manifest.assets ? '?v=' + encodeURIComponent(manifest.assets) : '';
  post({ t: 'stage', phase: 'asr', msg: '실행 프로그램 준비 중…' });
  if (c.debug) watchMemory();
  T = await import(c.lib + 'transformers.min.js');
  const env = T.env;
  env.fetch = vosFetch;
  env.allowLocalModels = false; env.allowRemoteModels = true;
  env.remoteHost = c.modelBase; env.remotePathTemplate = '{model}/';
  const variant = c.device === 'webgpu' ? '.asyncify' : (c.wasmVariant || '');
  env.backends.onnx.wasm.wasmPaths = { mjs: `${c.lib}ort-wasm-simd-threaded${variant}.mjs`, wasm: `${c.lib}ort-wasm-simd-threaded${variant}.wasm` };
  if (c.threads) env.backends.onnx.wasm.numThreads = c.threads;
  post({ t: 'stage', phase: 'asr', msg: '음성인식 모델 준비 중…' });
  phase = 'asr'; expect = c.bytes || 0;
  const t0 = performance.now();
  tokenizer = await T.AutoTokenizer.from_pretrained(c.model, { progress_callback: onProgress });
  processor = await T.AutoProcessor.from_pretrained(c.model, { progress_callback: onProgress });
  model = await T.WhisperForConditionalGeneration.from_pretrained(c.model, { device: c.device, dtype: c.dtype, use_external_data_format: !!c.ext, progress_callback: onProgress });
  const loadMs = performance.now() - t0;
  try { makeProbe(); } catch (e) { Probe = null; }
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
  post({ t: 'stage', phase: 'asr', msg: '음성인식 자가 점검 중…' });
  let st = null, pcm = null;
  if (c.selftest) { try { const r = await fetch(c.selftest.url); if (r.ok) pcm = wavPcm(await r.arrayBuffer()); } catch (e) {} }
  if (pcm) {
    try {
      await run(pcm.subarray(0, 16000));          // 첫 실행은 준비 작업이 섞여 느리다
      const t1 = performance.now();
      const text = await run(pcm);
      const ms = Math.round(performance.now() - t1), t = norm(text);
      // 계산이 틀린 기기는 엉뚱한 글자를 내므로 낱말이 거의 맞지 않는다. 가벼운 모델이 한두 낱말 틀리는 것은 정상으로 본다.
      const hit = c.selftest.expect.filter((w) => t.includes(norm(w))).length;
      st = { ok: hit >= Math.min(2, c.selftest.expect.length), hit, text, ms, sec: Math.round(pcm.length / 1600) / 10 };
    } catch (e) { st = { ok: false, text: '', ms: 0, sec: 0, err: String(e && e.message || e).slice(0, 160) }; }
  } else { await run(new Float32Array(16000)); }
  const out = { t: 'ready', model: c.model, device: c.device, selftest: st, loadMs: Math.round(loadMs), keywords: (terms.keywords || []).length, hint: !!initIds, tr: null };
  if (c.debug) {   // 점검용: 소음만 넣었을 때 무엇을 내놓는지
    const noise = new Float32Array(16000 * 3);
    for (let i = 0; i < noise.length; i++) noise[i] = (Math.random() * 2 - 1) * 0.01;
    const t2 = performance.now(); out.noiseText = await run(noise); out.noiseMs = Math.round(performance.now() - t2); out.noiseDropped = isNoise(out.noiseText);
  }
  if (c.debug) out.wasmMbAsr = wasmMb();
  post({ t: 'asrReady', selftest: st });
  // 음성인식 결과가 틀린 기기에서는 번역 모델을 올리지 않는다(화면이 호환 방식으로 다시 시작한다).
  if (c.tr && c.device === 'webgpu' && !(st && !st.ok)) out.tr = await loadTr(c.tr);
  if (c.debug) out.wasmMb = wasmMb();
  ready = true;
  post(out);
  pump();
}

// ---- 감시: 한 문장 처리가 비정상적으로 오래 걸리면(그래픽 장치가 멈춘 경우 등) 화면에 알려 엔진을 다시 준비하게 한다. ----
// 화면이 꺼져 있던 시간은 세지 않도록, 실제로 돌아간 시간만 2초씩 센다.
let watchLeft = 0;
setInterval(() => {
  if (watchLeft <= 0) return;
  watchLeft -= 2;
  if (watchLeft <= 0) post({ t: 'broken', msg: '처리가 멈췄습니다(시간 초과).' });
}, 2000);
const watch = (sec) => { watchLeft = sec; };

// ---- 확신도: 받아쓴 낱말마다 모델이 얼마나 확신했는지(평균 로그확률) 잰다. 아주 낮으면 소음을 듣고 지어낸 글일 가능성이 높다. ----
let Probe = null, probeSum = 0, probeN = 0;
function makeProbe() {
  Probe = class extends T.LogitsProcessor {
    _call(input_ids, logits) {
      const d = logits[0].data;   // 음성인식은 한 번에 한 문장만 처리한다
      let max = -Infinity;
      for (let i = 0; i < d.length; i++) if (d[i] > max) max = d[i];
      let s = 0;
      for (let i = 0; i < d.length; i++) s += Math.exp(d[i] - max);
      if (s > 0 && Number.isFinite(s)) { probeSum -= Math.log(s); probeN++; }   // 고른 낱말(값이 가장 큰 것)의 로그확률
      return logits;
    }
  };
}

let last = {};   // 직전 처리의 세부 시간(점검용)
async function run(audio) {
  const ta = performance.now();
  const feats = await processor(audio);
  const tb = performance.now();
  // 말한 길이에 비해 터무니없이 긴 글을 지어내며 오래 도는 일을 막는다(1초에 약 10토큰까지).
  const cap = Math.max(24, Math.min(cfg.maxNewTokens || 200, Math.round(20 + audio.length / 16000 * 10)));
  const opt = { inputs: feats.input_features, max_new_tokens: cap, no_repeat_ngram_size: 4 };
  if (initIds) opt.decoder_input_ids = initIds; else Object.assign(opt, { language: 'ko', task: 'transcribe', return_timestamps: false });
  probeSum = 0; probeN = 0;
  if (Probe) { const lp = new T.LogitsProcessorList(); lp.push(new Probe()); opt.logits_processor = lp; }
  const out = await model.generate(opt);
  const seq = out.sequences || out;
  let ids = Array.from(seq[0].tolist ? seq[0].tolist() : seq[0]).map(Number);
  const k = ids.lastIndexOf(sotId);
  if (k >= 0) ids = ids.slice(k);
  last = { featMs: Math.round(tb - ta), genMs: Math.round(performance.now() - tb), tokens: ids.length, lp: probeN ? Math.round(probeSum / probeN * 100) / 100 : null };
  // 토막의 끝에서 글자가 다 완성되지 못하면 깨진 글자 표시(�)가 섭여 나온다. 지운다.
  return tokenizer.decode(ids, { skip_special_tokens: true }).replace(/\uFFFD+/g, '').trim();
}

let asrErrors = 0;
async function transcribe(m) {
  const t0 = performance.now();
  try {
    watch(Math.max(90, Math.round(m.pcm.length / 16000 * 12)));
    const raw = await run(m.pcm);
    watch(0);
    asrErrors = 0;
    const ms = Math.round(performance.now() - t0);
    // 소음을 듣고 지어낸 글(상투 문구, 또는 확신도가 아주 낮은 결과)은 자막으로 내지 않는다.
    const unsure = Number.isFinite(cfg.minLogprob) && last.lp !== null && last.lp < cfg.minLogprob;
    if (isNoise(raw) || unsure) { post({ t: 'drop', id: m.id, ms, raw, why: unsure ? 'unsure' : 'noise', dbg: last }); return; }
    const text = applyRepl(raw);
    post({ t: 'final', id: m.id, text, raw, ms, sec: Math.round(m.pcm.length / 160) / 100, dbg: last });
    enqueueTr(m.id, text);
  } catch (e) {
    watch(0);
    post({ t: 'drop', id: m.id });
    const msg = String(e && e.message || e).slice(0, 160);
    // 같은 오류가 이어지면(그래픽 장치를 잃은 경우 등) 화면에 알려 엔진을 다시 준비하게 한다.
    if (++asrErrors >= 2) post({ t: 'broken', msg }); else post({ t: 'error', msg: '전사 오류: ' + msg });
  }
}

// ---- 번역: 한국어 자막 → 선택한 언어. 공개 번역 모델(NLLB-200)을 이 기기 안에서 실행한다. ----
const tr = { on: false, tok: null, model: null, src: 0, tags: {}, langs: [], Steer: null, keep: 2 };
const TR_EOS = 2;
// 언어별로 그 언어의 글자가 나왔는지 본다(그래픽 가속 계산이 틀려 엉뚱한 글자가 나오는 기기를 걸러내기 위함).
const SCRIPT = { vi: /[A-Za-z\u00C0-\u1EF9]/g, en: /[A-Za-z]/g, zh: /[\u4E00-\u9FFF]/g, my: /[\u1000-\u109F]/g, kk: /[\u0400-\u04FF]/g, ru: /[\u0400-\u04FF]/g };
function looksLike(lang, s) {
  const re = SCRIPT[lang]; if (!re) return !!s;
  const all = (s.match(/\p{L}/gu) || []).length, hit = (s.match(re) || []).length;
  return all > 0 && hit / all >= 0.6;
}
// 바꾼 말의 끝 글자에 받침이 있는지에 따라 뒤따르는 조사를 맞춘다(예: 안전대를 → 안전 줄을, 2인 1조로 → 두 사람이 한 팀으로).
// 조사가 틀리면 번역기가 낱말을 다르게 끊어 읽어 엉뚱하게 옮기는 일이 있다.
const JOSA = [['을', '를'], ['은', '는'], ['이', '가'], ['과', '와'], ['으로', '로']];
function fixJosa(word, rest) {
  const c = word.charCodeAt(word.length - 1);
  if (c < 0xAC00 || c > 0xD7A3) return rest;
  const jong = (c - 0xAC00) % 28;
  for (const [withB, noB] of JOSA) {
    for (const j of [withB, noB]) {
      if (rest.startsWith(j) && /^(\s|$|[.,!?])/.test(rest.slice(j.length))) {
        const useB = withB === '으로' ? (jong !== 0 && jong !== 8) : jong !== 0;   // '로'는 ㄹ 받침 뒤에도 그대로 쓴다
        return (useB ? withB : noB) + rest.slice(j.length);
      }
    }
  }
  return rest;
}
function simplify(text) {   // 현장 용어를 번역기가 알아듣는 쉬운 말로 바꾼다(번역 입력에만 적용, 화면의 한국어 자막은 그대로)
  for (const [a, b] of easy) {
    if (!a || !text.includes(a)) continue;
    let out = '', i = 0;
    for (;;) {
      const at = text.indexOf(a, i);
      if (at < 0) { out += text.slice(i); break; }
      const end = at + a.length, pc = at > 0 ? text.charCodeAt(at - 1) : 0;
      // 두 글자 이하의 짧은 용어는 다른 낱말의 일부일 수 있다(예: '준비계획' 안의 '비계', '안전도' 안의 '전도'). 앞 글자가 한글이면 바꾸지 않는다.
      if (a.length <= 2 && pc >= 0xAC00 && pc <= 0xD7A3) { out += text.slice(i, end); i = end; continue; }
      out += text.slice(i, at) + b;
      text = text.slice(0, end) + fixJosa(b, text.slice(end));   // 뒤따르는 조사를 바꾼 말에 맞춘다
      i = end;
    }
    text = out;
  }
  // 아파트 동 번호(예: 16동)는 번역기가 층·구역 등으로 다르게 옮긴다. '16번 건물'로 바꿔 넣는다. (동안·동시 같은 다른 낱말은 제외)
  text = text.replace(/(\d+)동으로/g, '$1번 건물로').replace(/(\d+)동(?!안|시|일|작|원|료|선|절|쪽|력|반|행|바리)/g, '$1번 건물');
  return text;
}
function sentences(text) {   // 문장 단위로 나눈다(문장부호 뒤에 빈칸이 있을 때)
  const p = text.trim().split(/([.!?。])\s+/), out = [];
  for (let i = 0; i < p.length; i += 2) { const s = ((p[i] || '') + (p[i + 1] || '')).trim(); if (s) out.push(s); }
  return out.length ? out : [text.trim()];
}
function setLangs(list) { tr.langs = (list || []).filter((l, i, a) => tr.tags[l] && a.indexOf(l) === i).slice(0, 4); }

async function loadTr(c) {
  const res = { ok: false, err: '', ms: 0, loadMs: 0, sample: {}, langs: [] };
  try {
    for (const k of Object.keys(files)) delete files[k];
    phase = 'tr'; expect = c.bytes || 0;
    post({ t: 'stage', phase: 'tr', msg: '번역 모델 준비 중…' });
    const t0 = performance.now();
    tr.tok = await T.AutoTokenizer.from_pretrained(c.model, { progress_callback: onProgress });
    tr.model = await T.AutoModelForSeq2SeqLM.from_pretrained(c.model, { device: 'webgpu', dtype: c.dtype, use_external_data_format: !!c.ext, progress_callback: onProgress });
    res.loadMs = Math.round(performance.now() - t0);
    const idOf = (t) => Number(tr.tok.convert_tokens_to_ids([t])[0]);
    tr.src = idOf(c.src);
    if (!Number.isInteger(tr.src) || tr.src <= 3) throw new Error('언어 표지를 찾지 못했습니다.');
    tr.tags = {};
    for (const [code, tag] of Object.entries(c.tags || {})) { const id = idOf(tag); if (Number.isInteger(id) && id > 3) tr.tags[code] = id; }
    // 여러 언어를 한 번에 번역한다. 줄마다 첫 낱말을 그 언어 표지로 정하고, 먼저 끝난 줄은 끝 표시만 계속 내게 한다.
    // (이 라이브러리는 번역 모델에 decoder_input_ids 를 넘겨도 쓰지 않고, 모든 줄이 동시에 끝나야 멈춘다)
    tr.Steer = class extends T.LogitsProcessor {
      constructor(first) { super(); this.first = first; }
      _call(input_ids, logits) {
        for (let i = 0; i < input_ids.length; ++i) {
          const ids = input_ids[i], d = logits[i].data;
          if (ids.length === 1) { d.fill(-Infinity); d[this.first[i]] = 0; continue; }
          let done = false;
          for (let k = 2; k < ids.length; k++) if (Number(ids[k]) === TR_EOS) { done = true; break; }
          if (done) { d.fill(-Infinity); d[TR_EOS] = 0; }
        }
        return logits;
      }
    };
    if (Number.isInteger(c.keep)) tr.keep = c.keep;
    setLangs(c.langs);
    const test = tr.langs.length ? tr.langs : Object.keys(tr.tags).slice(0, 1);
    // 자가 점검: 짧은 안전 문장을 번역해 보고, 언어마다 그 언어의 글자가 나오는지와 처리 시간을 확인한다.
    post({ t: 'stage', phase: 'tr', msg: '번역 자가 점검 중…' });
    await trBatch('안전모를 착용하세요.', test.slice(0, 1));   // 첫 실행은 준비 작업이 섞여 느리다
    const t1 = performance.now();
    const outs = await trBatch(simplify('작업 전에 안전모와 안전대를 착용하세요.'), test);
    res.ms = Math.round(performance.now() - t1);
    test.forEach((l, i) => { res.sample[l] = outs[i]; });
    const bad = test.filter((l, i) => !looksLike(l, outs[i]));
    if (bad.length) throw new Error('번역 결과가 올바르지 않습니다(' + bad.join(', ') + ').');
    res.ok = true; res.langs = Object.keys(tr.tags); tr.on = true;
  } catch (e) {
    res.err = String(e && e.message || e).slice(0, 200); tr.on = false;
    try { if (tr.model) await tr.model.dispose(); } catch (e2) {}
    tr.model = null; tr.tok = null;
  }
  return res;
}

async function trBatch(sentence, langs) {
  const e = tr.tok.encode(sentence, { add_special_tokens: false });
  const ids = Array.from(e.ids || e.input_ids || e).map(Number).slice(0, 180);
  const row = [tr.src, ...ids, TR_EOS], B = langs.length, L = row.length;
  const flat = new BigInt64Array(B * L);
  for (let b = 0; b < B; b++) for (let k = 0; k < L; k++) flat[b * L + k] = BigInt(row[k]);
  const lp = new T.LogitsProcessorList(); lp.push(new tr.Steer(langs.map((l) => tr.tags[l])));
  const out = await tr.model.generate({ inputs: new T.Tensor('int64', flat, [B, L]), attention_mask: new T.Tensor('int64', new BigInt64Array(B * L).fill(1n), [B, L]),
    logits_processor: lp, max_new_tokens: Math.min(160, L * 3 + 24), do_sample: false, num_beams: 1, repetition_penalty: 1.15, no_repeat_ngram_size: 3 });
  return tr.tok.batch_decode(out.sequences || out, { skip_special_tokens: true }).map((s) => s.trim());
}

function enqueueTr(id, text) {
  if (!tr.on || !tr.langs.length || !text) return;
  trQ.push({ id, text });
  // 번역이 말보다 느린 기기에서는 밀린 문장을 건너뛰고 최근 문장을 번역한다(자막이 계속 늦어지는 것을 막음).
  while (trQ.length > tr.keep) post({ t: 'tr', id: trQ.shift().id, skip: true });
}
async function translateJob(job) {
  const t0 = performance.now(), langs = tr.langs.slice();
  if (!langs.length) { post({ t: 'tr', id: job.id, skip: true }); return; }
  try {
    // 문장이 번역되는 대로 화면에 보낸다(긴 말도 첫 문장부터 바로 보이게).
    const sents = sentences(simplify(job.text));
    for (let k = 0; k < sents.length; k++) {
      watch(120);
      const r = await trBatch(sents[k], langs);
      watch(0);
      const res = {}; langs.forEach((l, i) => { res[l] = r[i] || ''; });
      post({ t: 'tr', id: job.id, tr: res, part: k, last: k === sents.length - 1, ms: Math.round(performance.now() - t0) });
      while (asrQ.length) await transcribe(asrQ.shift());   // 음성인식이 먼저
    }
  } catch (e) {
    watch(0);
    post({ t: 'tr', id: job.id, skip: true });
    post({ t: 'warn', msg: '번역 오류: ' + String(e && e.message || e).slice(0, 160) });
  }
}

// ---- 작업 순서: 한 번에 하나씩. 음성인식이 항상 먼저이고 번역은 그 사이에 한다. ----
const asrQ = [], trQ = [];
let ready = false, busy = false;
async function pump() {
  if (busy || !ready) return;
  busy = true;
  try {
    for (;;) {
      if (asrQ.length) await transcribe(asrQ.shift());
      else if (tr.on && trQ.length) await translateJob(trQ.shift());
      else break;
    }
  } finally { busy = false; }
}

self.onmessage = (e) => {
  const m = e.data;
  if (m.t === 'load') load(m.cfg).catch((err) => post({ t: 'fail', msg: String(err && err.message || err).slice(0, 300) }));
  else if (m.t === 'audio') { asrQ.push(m); pump(); }
  else if (m.t === 'terms') { terms = m.terms; buildRepl(); }
  else if (m.t === 'langs') { setLangs(m.langs); post({ t: 'langs', langs: tr.langs }); }
  else if (m.t === 'translate') { trQ.push({ id: m.id, text: m.text }); pump(); }   // 점검용: 문장을 직접 번역
};
