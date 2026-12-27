// Real CLI processes → isolated HTTP server → SQLite/filesystem → exported evidence.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prefixCache } from './prefix-cache.mjs';
import { terminalDriver } from './terminal.mjs';
import { terminalWorkflows } from './terminal-workflows.mjs';
import { terminalEdges } from './terminal-edges.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = await mkdtemp(path.join(tmpdir(), 'anchor-cli-e2e-'));
const store = path.join(scratch, 'models');
const commands = [], requests = [];
const models = [{ name: 'fixture:1b', digest: 'sha256:fixture', size: 1024 ** 3, details: { family: 'llama', parameter_size: '1B', quantization_level: 'Q4_K_M' } }];
let offline = false, slow = false, terminalStream = false, tagsReady = null, resident = null, step = 'startup', success = false;
const baseArch = { architecture: 'llama', block_count: 16, head_count: 32, head_count_kv: 8, key_length: 64, value_length: 64 };
let arch = baseArch;
// ArchMeta field → GGUF key, where the two differ (the array form of head_count_kv).
const ggufKey = { head_count_kv_layers: 'attention.head_count_kv', nextn_predict_layers: 'nextn_predict_layers', key_length_mla: 'attention.key_length_mla', value_length_mla: 'attention.value_length_mla', ssm_conv_kernel: 'ssm.conv_kernel', ssm_inner_size: 'ssm.inner_size', ssm_state_size: 'ssm.state_size', ssm_group_count: 'ssm.group_count', shortconv_l_cache: 'shortconv.l_cache' };
// ArchMeta → `/api/show`-shaped model_info, GGUF key names and all.
const modelInfo = (a) => Object.fromEntries([['general.architecture', a.architecture], [a.architecture + '.context_length', 131072], ...Object.entries(a).filter(([k, v]) => !['architecture', 'draft', 'draft_num_predict'].includes(k) && v != null).map(([k, v]) => [a.architecture + '.' + (ggufKey[k] ?? (['block_count', 'embedding_length', 'full_attention_interval'].includes(k) ? k : 'attention.' + k)), v])]);
// A header-only GGUF (v3, no tensors) carrying `a`'s metadata: the CLI reads a drafter from disk.
function ggufHeader(a) {
    const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
    const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
    const str = t => Buffer.concat([u64(Buffer.byteLength(t)), Buffer.from(t)]);
    const scalar = v => typeof v === 'boolean' ? Buffer.from([v ? 1 : 0]) : u32(v);
    const kvs = Object.entries(modelInfo(a)).map(([k, v]) => Buffer.concat([str(k),
        typeof v === 'string' ? Buffer.concat([u32(8), str(v)])
        : Array.isArray(v) ? Buffer.concat([u32(9), u32(typeof v[0] === 'boolean' ? 7 : 4), u64(v.length), ...v.map(scalar)])
        : Buffer.concat([u32(4), u32(v)])]));
    return Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(kvs.length), ...kvs]);
}
let chatAnswer = 'Fixture answer';
// `refusal`: a non-200 {"error"} reply. `cutOff`: answers run out of context instead of finishing.
let refusal = null, cutOff = false;
const promptCache = prefixCache();
// registry.ollama.ai double: a model that exists only as a manifest, a config and a GGUF header.
const remote = { layer: 'sha256:' + 'e'.repeat(64), config: 'sha256:' + 'f'.repeat(64), size: 4920753328, down: false };
function registry(req, res) {
    const [, name, kind, ref] = req.url.match(/^\/registry\/([^/]+)\/(manifests|blobs)\/(.+)$/) ?? [];
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (remote.down) return send(503, { errors: [{ code: 'UNAVAILABLE', message: 'service unavailable' }] });
    if (name === 'remote' && kind === 'manifests' && ['7b', 'latest'].includes(ref))
        return send(200, { schemaVersion: 2, config: { mediaType: 'application/vnd.docker.container.image.v1+json', digest: remote.config, size: 485 }, layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: remote.layer, size: remote.size }, { mediaType: 'application/vnd.ollama.image.template', digest: 'sha256:' + 'c'.repeat(64), size: 1429 }] });
    if (kind === 'manifests') return send(404, { errors: [{ code: 'MANIFEST_UNKNOWN', message: 'manifest unknown' }] });
    if (ref === remote.config) return send(200, { model_format: 'gguf', model_family: 'llama', model_families: ['llama'], model_type: '8.0B', file_type: 'Q4_K_M', architecture: 'amd64', os: 'linux' });
    const header = ggufHeader(baseArch);
    res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes 0-${header.length - 1}/${remote.size}` });
    res.end(header);
}
const server = createServer(async (req, res) => {
    try {
        let raw = '';
        for await (const b of req)
            raw += b;
        const body = raw ? JSON.parse(raw) : {};
        requests.push({ route: req.url, body, range: req.headers.range });
        if (req.url.startsWith('/registry/')) return registry(req, res);
        const json = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
        if (offline) {
            res.writeHead(503);
            return res.end('fixture offline');
        }
        if (refusal && ['/api/generate', '/api/chat', '/api/pull', '/api/delete'].includes(req.url) && !(body.keep_alive === 0 && body.prompt === '')) {
            res.writeHead(refusal.status, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ error: refusal.error }));
        }
        if (req.url === '/api/version')
            return json({ version: '0.12.0' });
        if (req.url === '/api/tags') {
            if (tagsReady) await tagsReady;
            return json({ models });
        }
        if (req.url === '/api/show')
            return json({ details: models[0].details, model_info: modelInfo(arch), parameters: arch.draft_num_predict ? 'draft_num_predict ' + arch.draft_num_predict : '' });
        if (req.url === '/api/ps')
            return json({ models: resident ? [resident] : [] });
        if (req.url === '/api/pull') {
            if (body.name === 'invalid:latest')
                return json({ error: 'model not found' });
            if (body.name === 'truncated:1b')
                return res.end(JSON.stringify({ status: 'pulling manifest' }) + '\n' + JSON.stringify({ status: 'downloading', completed: 4, total: 10 }) + '\n');
            const model = { ...models[0], name: body.name };
            models.push(model);
            res.setHeader('content-type', 'application/x-ndjson');
            return res.end(JSON.stringify({ status: 'downloading', completed: 10, total: 10 }) + '\n' + JSON.stringify({ status: 'success' }) + '\n');
        }
        if (req.url === '/api/delete') {
            const i = models.findIndex(m => m.name === body.name);
            if (i >= 0)
                models.splice(i, 1);
            return json({});
        }
        if (req.url === '/api/generate' || req.url === '/api/chat') {
            if (body.keep_alive === 0 && body.prompt === '') {
                resident = null;
                promptCache.unload();
                return json({ done: true });
            }
            const prompt = promptCache.evaluate(body.model + ':' + (body.options?.num_ctx ?? 4096), body.prompt ?? JSON.stringify(body.messages));
            await new Promise(r => setTimeout(r, prompt.uncached * 0.02));
            resident = { name: body.model, digest: 'sha256:fixture', size: 1024 ** 3, context_length: body.options?.num_ctx ?? 4096 };
            res.setHeader('content-type', 'application/x-ndjson');
            const chat = req.url === '/api/chat';
            res.write(JSON.stringify(chat ? { message: { role: 'assistant', thinking: 'Fixture reasoning', content: '' }, done: false } : { response: 'first ', done: false }) + '\n');
            if (terminalStream) await new Promise(r => setTimeout(r, 120));
            res.write(JSON.stringify(chat ? { message: { role: 'assistant', content: chatAnswer }, done: false } : { response: 'answer', done: false }) + '\n');
            await new Promise(r => setTimeout(r, slow ? 1500 : 5));
            if (body.keep_alive === 0) { resident = null; promptCache.unload(); }
            // 900 prompt tokens/s. A capped request runs to its cap; an uncapped one stops by itself unless the context fills.
            if (!res.destroyed)
                res.end(JSON.stringify({ done: true, done_reason: body.options?.num_predict || cutOff ? 'length' : 'stop', message: { content: '' }, response: '', eval_count: body.options?.num_predict ?? 96, eval_duration: 5e8, prompt_eval_count: prompt.total, prompt_eval_cached_count: prompt.cached, prompt_eval_duration: Math.round(prompt.uncached / 900 * 1e9), total_duration: 1e9, load_duration: 0 }) + '\n');
            return;
        }
        res.writeHead(404);
        res.end('unexpected route');
    }
    catch (e) {
        if (!res.destroyed)
            res.destroy(e);
    }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const fixtureHost = 'http://127.0.0.1:' + server.address().port;
const env = { ...process.env, OLLAMA_HOST: fixtureHost, ANCHOR_E2E_REGISTRY_URL: fixtureHost + '/registry', OLLAMA_MODELS: store, ANCHOR_E2E_DATA_DIR: scratch, HF_HOME: path.join(scratch, 'hf'), HF_HUB_CACHE: path.join(scratch, 'hf/hub') };
const binary = path.join(root, 'target/cli-e2e/debug/anchor');
const children = new Set();
async function run(args, { json = false, input = '', code = 0, signalWhen = null, extraEnv = {}, during = null, signal = 'SIGINT' } = {}) {
    const child = spawn(binary, args, { env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '', stderr = '', sent = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 90000);
    // A command that never reads stdin can exit before the write lands; the exit-code assertion still judges it.
    child.stdin.on('error', e => { if (e.code !== 'EPIPE') throw e; });
    child.stdin.end(input);
    let concurrent = Promise.resolve();
    const maybeSignal = () => { if (signalWhen && !sent && (stdout + stderr).includes(signalWhen)) {
        sent = true; concurrent = (async () => { try { if (during) await during(); } finally { child.kill(signal); } })();
        concurrent.catch(() => {});
    } };
    child.stdout.on('data', b => { stdout += b; maybeSignal(); });
    child.stderr.on('data', b => { stderr += b; maybeSignal(); });
    const result = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })); }).finally(() => { clearTimeout(timer); children.delete(child); });
    commands.push({ args, ...result, stdout, stderr });
    await concurrent;
    assert.equal(result.code, code, `${args.join(' ')}\n${stdout}\n${stderr}`);
    if (signalWhen)
        assert(sent, 'must interrupt a running operation');
    return json ? JSON.parse(stdout) : stdout;
}
const checkpoint = name => { step = name; console.log('STEP cli.' + name); };
try {
    checkpoint('isolation-and-sync');
    const paths = await run(['settings', 'paths']);
    assert(paths.includes(scratch));
    await run(['settings', 'paths'], { extraEnv: { ANCHOR_E2E_DATA_DIR: '' }, code: 1 });
    const synced = await run(['models', 'ls', '--json'], { json: true });
    assert.equal(synced.length, 1);
    assert.equal(synced[0].id, 'fixture:1b');
    await run(['models', 'info', 'fixture:1b', '--json'], { json: true });
    checkpoint('hardware-fit-and-catalog');
    const bin = path.join(scratch, 'bin');
    await mkdir(bin);
    const profile = { SPHardwareDataType: [{ machine_name: 'Fixture Mac', chip_type: 'Apple M4', physical_memory: '16 GB', number_processors: 'proc 10:4:6:0' }], SPSoftwareDataType: [{ os_version: 'macOS 27.0.1' }], SPDisplaysDataType: [{ sppci_bus: 'spdisplays_pcie_device', sppci_cores: '64' }, { sppci_bus: 'spdisplays_builtin', sppci_cores: '10' }] };
    await writeFile(path.join(bin, 'system_profiler'), '#!/bin/sh\ncat <<\'JSON\'\n' + JSON.stringify(profile) + '\nJSON\n', { mode: 0o755 });
    const extraEnv = { PATH: bin + path.delimiter + process.env.PATH };
    const hw = await run(['settings', 'hardware', '--refresh', '--json'], { json: true, extraEnv });
    assert.equal(hw.memory_bytes, 16 * 1024 ** 3);
    assert.equal(hw.gpu_cores, 10);
    assert.equal(hw.total_cores, 10);
    assert.equal(hw.os_version, '27.0.1');
    // Metal's recommended working set, which Ollama loads against. A headless CI runner may have no Metal device.
    assert('gpu_memory_limit_bytes' in hw, 'the profile must carry the GPU memory limit');
    if (process.platform === 'darwin' && process.arch === 'arm64' && !process.env.CI)
        assert(hw.gpu_memory_limit_bytes > totalmem() / 2 && hw.gpu_memory_limit_bytes <= totalmem(), 'GPU limit: ' + hw.gpu_memory_limit_bytes);
    const profiles = JSON.parse(await readFile(path.join(root, 'crates/anchor-core/profiles/models.json'), 'utf8'));
    for (const p of profiles) {
        const small = await run(['fit', p.id, '--ctx', '4096', '--json'], { json: true });
        const big = await run(['fit', p.id, '--ctx', '32768', '--json'], { json: true });
        assert(Number.isFinite(small.breakdown.total_needed_gb), p.id);
        assert(big.breakdown.kv_cache_gb >= small.breakdown.kv_cache_gb, p.id + ' KV must not shrink');
        assert(big.breakdown.compute_buffer_gb > small.breakdown.compute_buffer_gb, p.id + ' compute must grow');
        assert(Math.abs(small.breakdown.weights_gb / p.download_gb - 1) < 1e-4, `${p.id}: ${small.breakdown.weights_gb} GiB, catalog says ${p.download_gb}`);
        // Real registry sizes in GiB; the catalog field is GiB too, so a decimal-GB entry is off by 7%.
        const real = { 'llama3.2:1b': 1.2304, 'qwen3:8b': 4.8665, 'command-r:35b': 17.4339 }[p.id];
        if (real) assert(Math.abs(small.breakdown.weights_gb / real - 1) < 0.01, `${p.id}: ${small.breakdown.weights_gb} GiB, really ${real}`);
    }
    for (const args of [['fit', 'phi3.5:3.8b'], ['models', 'catalog']]) {
        const shown = await run(args);
        assert.match(shown, /\b3\.8B\b/, args.join(' '));
        assert.doesNotMatch(shown, /\d\.\d{4,}B/, args.join(' ') + ' prints a raw float');
    }
    const installed = await run(['fit', 'fixture:1b', '--ctx', '32768', '--json'], { json: true });
    assert.equal(installed.breakdown.weights_gb, 1);
    assert.equal(installed.breakdown.kv_cache_gb, 1);
    const quant = await run(['fit', 'fixture:1b', '--quant', 'Q8_0', '--ctx', '32768', '--json'], { json: true });
    assert(Math.abs(quant.breakdown.weights_gb - 1e9 * 8.5 / 8 / 1024 ** 3) < 1e-12);
    await run(['fit', 'fixture:1b', '--ctx', '0'], { code: 1 });
    const fitCases = JSON.parse(await readFile(path.join(root, 'tests/e2e/fixtures/fit.json'), 'utf8'));
    const fixtureManifest = path.join(store, 'manifests/registry.ollama.ai/library/fixture/1b');
    const draftBlob = path.join(store, 'blobs', 'sha256-' + 'd'.repeat(64));
    for (const c of fitCases) {
        arch = c.arch;
        await rm(fixtureManifest, { force: true });
        await rm(draftBlob, { force: true });
        if (c.arch.draft) {
            await mkdir(path.dirname(fixtureManifest), { recursive: true });
            await mkdir(path.dirname(draftBlob), { recursive: true });
            await writeFile(draftBlob, ggufHeader(c.arch.draft));
            await writeFile(fixtureManifest, JSON.stringify({ layers: [{ mediaType: 'application/vnd.ollama.image.draft', digest: 'sha256:' + 'd'.repeat(64) }] }));
        }
        await run(['models', 'ls', '--json'], { json: true });
        for (const [ctx, bytes] of c.windows) {
            const f = await run(['fit', 'fixture:1b', '--ctx', String(ctx), '--json'], { json: true });
            assert.equal(f.kv_source, 'metadata', c.name);
            assert.equal(f.breakdown.kv_cache_gb, bytes / 1024 ** 3, c.name);
            // Ollama proposes batch 512 up to 4K, 1024 up to 32K, 2048 beyond.
            const batch = ctx > 32768 ? 2048 : ctx > 4096 ? 1024 : 512;
            assert.equal(f.breakdown.compute_buffer_gb, ctx * batch * 4 / 1024 ** 3);
        }
    }
    await rm(fixtureManifest, { force: true });
    await rm(draftBlob, { force: true });
    checkpoint('gpu-memory-limit');
    const hardwareCache = path.join(scratch, 'hardware.json');
    const cachedHardware = JSON.parse(await readFile(hardwareCache, 'utf8'));
    arch = baseArch;
    for (const c of JSON.parse(await readFile(path.join(root, 'tests/e2e/fixtures/fit-verdicts.json'), 'utf8'))) {
        models[0].size = c.size_bytes;
        await writeFile(hardwareCache, JSON.stringify({ ...cachedHardware, memory_bytes: c.memory_bytes, gpu_memory_limit_bytes: c.gpu_memory_limit_bytes }));
        await run(['models', 'ls', '--json'], { json: true });
        const args = ['fit', 'fixture:1b', '--ctx', String(c.context)];
        const verdict = await run([...args, '--json'], { json: true });
        assert.equal(verdict.tier, c.tier, c.name);
        assert.equal(verdict.fits, c.tier === 'ok' || c.tier === 'tight', c.name + ': `fits` means all on the GPU');
        assert.equal(/partly on (the )?CPU/i.test(await run(args)), c.tier === 'partly_cpu', c.name + ' in plain output');
    }
    models[0].size = 1024 ** 3;
    await run(['models', 'ls', '--json'], { json: true });
    // Upgrading users have a cache without the limit; it must be profiled again, not read as "unknown".
    const { gpu_memory_limit_bytes: _limit, ...oldHardware } = cachedHardware;
    await writeFile(hardwareCache, JSON.stringify({ ...oldHardware, chip: 'Cached before the GPU limit' }));
    assert.equal((await run(['settings', 'hardware', '--json'], { json: true, extraEnv })).chip, 'Apple M4');
    checkpoint('fit-from-registry');
    let mark = requests.length;
    const uninstalled = await run(['fit', 'remote:7b', '--ctx', '32768', '--json'], { json: true });
    assert.equal(uninstalled.breakdown.weights_gb, remote.size / 1024 ** 3);
    assert.equal(uninstalled.kv_source, 'metadata');
    assert.equal(uninstalled.breakdown.kv_cache_gb, 1);
    assert.notEqual(uninstalled.tier, 'unknown', 'the parameter count comes from the registry too');
    await run(['fit', 'remote', '--json'], { json: true });
    assert(requests.slice(mark).some(r => r.route === '/registry/remote/manifests/latest'), 'an untagged name means :latest');
    assert(!requests.slice(mark).some(r => r.route === '/api/pull'), 'fit must not download the model');
    const headerReads = requests.slice(mark).filter(r => r.route.endsWith(remote.layer));
    assert(headerReads.length && headerReads.every(r => Number(/^bytes=0-(\d+)$/.exec(r.range)?.[1]) < 32 * 1024 ** 2), 'only the front of the weights is read');
    models.push({ ...models[0], name: 'plain:latest' });
    mark = requests.length;
    assert.equal((await run(['fit', 'plain', '--json'], { json: true })).breakdown.weights_gb, 1);
    assert(!requests.slice(mark).some(r => r.route.startsWith('/registry/')), 'an installed :latest answers for its untagged name');
    models.pop();
    await run(['fit', 'remote:nosuchtag'], { code: 1 });
    let failure = commands.at(-1).stderr;
    assert.match(failure, /remote:nosuchtag/);
    assert.match(failure, /not found|no such|does(n't| not) exist/i);
    assert.doesNotMatch(failure, /\bpull\b/i, 'a tag that does not exist cannot be pulled');
    remote.down = true;
    await run(['fit', 'remote:7b'], { code: 1 });
    assert.doesNotMatch(commands.at(-1).stderr, /not found|no such|does(n't| not) exist/i, 'an unreachable registry proves nothing about the tag');
    remote.down = false;
    // A corrupt or hostile header must not drive the per-layer loop: past the
    // layer ceiling the engine falls back to the labelled estimate, instantly.
    arch = { ...baseArch, block_count: 1e12 };
    await run(['models', 'ls', '--json'], { json: true });
    assert.equal((await run(['fit', 'fixture:1b', '--ctx', '32768', '--json'], { json: true })).kv_source, 'estimated');
    arch = baseArch;
    await run(['models', 'ls', '--json'], { json: true });
    await writeFile(path.join(bin, 'system_profiler'), '#!/bin/sh\necho malformed\n', { mode: 0o755 });
    const missing = await run(['settings', 'hardware', '--refresh', '--json'], { json: true, extraEnv });
    assert.equal(missing.memory_bytes, null);
    assert.equal((await run(['fit', 'fixture:1b', '--json'], { json: true })).tier, 'unknown');
    await writeFile(path.join(bin, 'system_profiler'), '#!/bin/sh\ncat <<\'JSON\'\n' + JSON.stringify(profile) + '\nJSON\n', { mode: 0o755 });
    await run(['settings', 'hardware', '--refresh', '--json'], { json: true, extraEnv });
    const scenarios = await run(['bench', 'scenarios', '--json'], { json: true });
    assert.equal(scenarios.length, 9);
    assert.equal(new Set(scenarios.map(s => s.id)).size, 9);
    assert(scenarios.every(s => s.num_ctx >= s.prompt_tokens + s.gen_tokens));
    // The app's copy of the catalog must match the engine's.
    const mirror = [...(await readFile(path.join(root, 'apps/desktop/src/lib/scenarios.ts'), 'utf8')).matchAll(/\{ id: "(\w+)", label: "([^"]+)", promptTokens: (\d+), genTokens: (\d+) \}/g)];
    assert.deepEqual(mirror.map(([, id, label, prompt, gen]) => ({ id, label, prompt_tokens: +prompt, gen_tokens: +gen })), scenarios.map(({ num_ctx, ...s }) => s));
    checkpoint('chat-persistence-and-confirmation');
    await run(['chat', '-m', 'fixture:1b', 'Unicode 🌍 prompt']);
    const conversations = await run(['chat', 'ls', '--json'], { json: true });
    assert.equal(conversations.length, 1);
    const id = conversations[0].id;
    const messages = await run(['chat', 'show', id, '--json'], { json: true });
    assert.equal(messages.length, 2);
    assert.equal(messages[1].thinking, 'Fixture reasoning');
    await run(['chat', '--conversation', id, 'Follow-up']);
    assert.equal((await run(['chat', 'show', id, '--json'], { json: true })).length, 4);
    await run(['chat', 'rename', id, 'Renamed']);
    assert.equal((await run(['chat', 'ls', '--json'], { json: true }))[0].title, 'Renamed');
    await run(['chat', 'rm', id]);
    assert.equal((await run(['chat', 'ls', '--json'], { json: true })).length, 1, 'EOF must decline');
    await run(['chat', 'rm', id, '--yes']);
    assert.deepEqual(await run(['chat', 'show', id, '--json'], { json: true }), []);
    const presets = await run(['settings', 'presets', 'ls', '--json'], { json: true });
    assert.equal(presets.length, 1);
    await run(['settings', 'presets', 'rm', 'default']);
    assert.equal((await run(['settings', 'presets', 'ls', '--json'], { json: true })).length, 1);
    checkpoint('json-presets-regeneration-and-input');
    assert.equal((await run(['settings', 'paths', '--json'], { json: true })).data_dir, scratch);
    assert.equal((await run(['models', 'catalog', '--json'], { json: true })).length, profiles.length);
    const mlxCatalog = await run(['models', 'catalog', '--runtime', 'mlx', '--json'], { json: true });
    assert(mlxCatalog.length > 0 && mlxCatalog.every(m => m.revision.length === 40));
    assert.deepEqual(await run(['models', 'ls', '--runtime', 'mlx', '--json'], { json: true }), []);
    await run(['models', 'pull', 'unknown/model', '--runtime', 'mlx', '--json'], { code: 1 });
    await run(['bench', 'run', 'unknown/model', '--runtime', 'mlx', '--scenario', 'classify', '--json'], { code: 1 });
    await run(['bench', 'run', 'fixture:1b', '--scenario', 'unknown'], { code: 1 });
    await run(['bench', 'top', '--runtime', 'mlx', '--json'], { code: 1 });
    const preset = await run(['settings', 'presets', 'save', 'cli-preset', '--name', 'CLI preset', '--system', 'Answer briefly.', '--temperature', '0.2', '--top-p', '0.8', '--num-ctx', '8192', '--json'], { json: true });
    assert.equal(preset.num_ctx, 8192);
    await run(['settings', 'presets', 'save', 'cli-preset', '--num-ctx', '0'], { code: 1 });
    await run(['settings', 'presets', 'save', 'cli-preset', '--temperature', 'NaN'], { code: 1 });
    await run(['settings', 'presets', 'save', 'cli-preset', '--top-p', '2'], { code: 1 });
    const edited = await run(['settings', 'presets', 'save', 'cli-preset', '--name', 'Edited', '--clear', 'temperature', '--json'], { json: true });
    assert.equal(edited.temperature, null); assert.equal(edited.system, 'Answer briefly.');
    await run(['chat', '-m', 'fixture:1b', '--json'], { code: 1 });
    const answer = await run(['chat', '-m', 'fixture:1b', '--preset', 'cli-preset', '--stdin', '--json'], { json: true, input: 'Multiline\nprompt 🌍' });
    assert.equal(answer.result.response, 'Fixture answer');
    assert.equal(answer.result.thinking, 'Fixture reasoning');
    const chatId = answer.conversation_id;
    let wire = requests.filter(r => r.route === '/api/chat').at(-1).body;
    assert.equal(wire.options.num_ctx, 8192); assert.equal(wire.options.top_p, Math.fround(0.8));
    assert.equal(wire.messages[0].role, 'system'); assert.equal(wire.messages[0].content, 'Answer briefly.');
    await run(['chat', '--conversation', chatId, '--preset', 'default', 'Continue', '--json'], { json: true });
    wire = requests.filter(r => r.route === '/api/chat').at(-1).body;
    assert(!wire.messages.some(m => m.role === 'system'), 'continued preset must actually change');
    await run(['chat', 'preset', chatId, 'cli-preset', '--json'], { json: true });
    const before = await run(['chat', 'show', chatId, '--json'], { json: true });
    await run(['chat', 'regenerate', chatId, '--json'], { json: true });
    const regenerated = await run(['chat', 'show', chatId, '--json'], { json: true });
    assert.equal(regenerated.length, before.length); assert.equal(regenerated.at(-2).content, 'Continue');
    assert.equal(regenerated[0].id, before[0].id, 'regeneration must preserve earlier turns');
    const promptFile = path.join(scratch, 'prompt.txt'); await writeFile(promptFile, 'File prompt 🌍');
    await run(['chat', '--conversation', chatId, '--file', promptFile, '--json'], { json: true });
    await run(['chat', 'preset', chatId, 'missing'], { code: 1 });
    mark = requests.length;
    const humanCompare = await run(['models', 'compare', 'fixture:1b', 'fixture:1b', 'Compare']);
    assert.match(humanCompare, /96 tokens · 192.0 tok\/s.*TTFT [0-9.]+ ms/);
    const compared = requests.slice(mark).filter(r => r.route === '/api/generate' && r.body.prompt === 'Compare');
    assert.equal(compared.length, 2);
    for (const { body } of compared) {
        assert.equal(body.options?.num_predict, undefined, 'no hidden answer cap');
        assert.equal(body.system, undefined, 'no added system prompt');
        assert.deepEqual(body.options, { temperature: 0, seed: 1, presence_penalty: 0, frequency_penalty: 0, repeat_penalty: 1 }, 'both models get the same fixed settings');
    }
    for (const reason of ['stop', 'length']) {
        cutOff = reason === 'length';
        const events = await run(['models', 'compare', 'fixture:1b', 'fixture:1b', 'Compare', '--json'], { json: true });
        assert.deepEqual(events.filter(e => e.kind === 'result').map(e => e.stats.done_reason), [reason, reason]);
    }
    cutOff = false;
    await run(['models', 'compare', 'fixture:1b', 'fixture:1b', '--file', promptFile, '--json'], { json: true });
    const failedCompare = await run(['models', 'compare', 'invalid:latest', 'fixture:1b', 'Compare', '--json'], { json: true, code: 1 });
    assert(failedCompare.some(r => r.kind === 'failed') && failedCompare.some(r => r.kind === 'result'));
    checkpoint('ollama-error-text');
    const memory = 'model requires more system memory (9.1 GiB) than is available (4.2 GiB)';
    for (const [status, error, args] of [
        [500, memory, ['chat', '-m', 'fixture:1b', 'Refused']],
        [500, memory, ['bench', 'run', 'fixture:1b', '--scenario', 'classify']],
        [412, 'pull model manifest: 412: this model requires a newer version of Ollama', ['models', 'pull', 'fixture:newer']],
        [404, "model 'fixture:1b' not found", ['models', 'rm', 'fixture:1b', '--yes']],
    ]) {
        refusal = { status, error };
        await run(args, { code: 1 });
        assert(commands.at(-1).stderr.includes(error), `${args.join(' ')} must report Ollama's own words, got: ${commands.at(-1).stderr}`);
    }
    refusal = { status: 500, error: memory };
    const refusedCompare = await run(['models', 'compare', 'fixture:1b', 'fixture:1b', 'Refused', '--json'], { json: true, code: 1 });
    assert.deepEqual(refusedCompare.filter(e => e.kind === 'failed').map(e => e.message.includes(memory)), [true, true]);
    refusal = null;
    slow = true;
    terminalStream = true;
    await run(['chat', '--conversation', chatId, 'Stop this'], { signalWhen: 'Fixture answer', code: 130, during: async () => {
        const refused = await run(['bench', 'run', 'fixture:1b', '--scenario', 'classify', '--json'], { code: 1 });
        assert.equal(refused, '');
        await run(['chat', 'ls', '--json'], { json: true });
        await run(['models', 'unload', 'fixture:1b', '--json'], { code: 1 });
    } });
    assert.equal((await run(['chat', 'show', chatId, '--json'], { json: true })).at(-1).role, 'assistant');
    await run(['chat', '--conversation', chatId, 'Crash owner'], { signalWhen: 'Fixture answer', signal: 'SIGKILL', code: null });
    await run(['chat', '-m', 'fixture:1b', 'After crash', '--json'], { json: true });
    await run(['models', 'compare', 'fixture:1b', 'fixture:1b', 'Stop comparison', '--json'], { signalWhen: 'loading', code: 130, json: true });
    const sql = statement => execFileSync('sqlite3', [path.join(scratch, 'registry.db'), statement]);
    const copyLatestRun = fields => {
        const columns = String(sql("SELECT name FROM pragma_table_info('bench_runs')")).trim().split('\n');
        sql(`INSERT INTO bench_runs (${columns.join(',')}) SELECT ${columns.map(column => fields[column] ?? column).join(',')} FROM bench_runs ORDER BY updated_at DESC LIMIT 1`);
    };
    sql("CREATE TRIGGER reject_assistant BEFORE INSERT ON messages WHEN NEW.role='assistant' BEGIN SELECT RAISE(ABORT, 'fixture persistence failure'); END;");
    await run(['chat', '-m', 'fixture:1b', 'Save failure', '--json'], { code: 1 });
    sql('DROP TRIGGER reject_assistant;');
    await run(['settings', 'presets', 'rm', 'cli-preset', '--yes', '--json'], { json: true });
    slow = false;
    checkpoint('benchmark-export-replay-and-interruption');
    mark = requests.length;
    const runs = await run(['bench', 'run', 'fixture:1b', '--repeats', 'fast', '--json'], { json: true });
    assert.equal(runs.length, 9);
    assert(runs.every(r => (r.decode_tps_median !== null || r.prompt_id === 'classify') && r.ttft_ms_median !== null), 'GGUF decode is available without a version-specific runner observation');
    // Repeated sentences (and a cut-off last copy) are padding; the lines that remain have to be a task on their own.
    const sentences = text => text.split(/(?<=[.?!])\s+/);
    const taskLines = prompt => {
        const parts = prompt.split(/\n+/).flatMap(sentences).filter(Boolean);
        const padding = parts.filter((part, i) => parts.indexOf(part) !== i);
        return prompt.split(/\n+/)
            .map(line => sentences(line).filter(part => !padding.some(repeated => repeated.startsWith(part))).join(' '))
            .map(line => padding.reduce((text, repeated) => text.replaceAll(repeated, ''), line).trim()).filter(Boolean);
    };
    const pointsUp = sentence => /\babove\b(?! (?:\d|zero\b|the\b|an?\b))/i.test(sentence) && !/\b(ignore|disregard|unrelated|irrelevant|background|padding|filler)\b/i.test(sentence);
    for (const id of ['balanced', 'codegen']) {
        const shape = scenarios.find(s => s.id === id);
        const { prompt } = requests.slice(mark).findLast(r => r.body.options?.num_predict === shape.gen_tokens && r.body.options.num_ctx === shape.num_ctx).body;
        const lines = taskLines(prompt), task = lines.join(' ');
        const reference = lines.findIndex(line => sentences(line).some(pointsUp));
        assert(reference === -1 || lines.slice(0, reference).join(' ').length > 80, `${id} points at repeated filler as its task: ${task}`);
        assert(!/\bquestion\b/i.test(task) || task.includes('?'), `${id} never asks its question: ${task}`);
        assert(prompt.length / 4 > shape.prompt_tokens * 0.7 && prompt.length / 4 < shape.prompt_tokens * 1.15 + 40, `${id} is ${prompt.length} characters for ${shape.prompt_tokens} tokens`);
    }
    const one = await run(['bench', 'run', 'fixture:1b', '--scenario', 'classify', '--repeats', 'fast', '--json'], { json: true });
    assert.equal(one.length, 1); assert.equal(one[0].prompt_id, 'classify');
    // classify is capped at 32 tokens: too few for a decode rate, so it measures TTFT only.
    assert.equal(one[0].decode_tps_median, null);
    assert(one[0].ttft_ms_median > 0);
    const shortRun = await run(['bench', 'run', 'fixture:1b', '--scenario', 'classify', '--repeats', 'fast']);
    assert.match(shortRun + commands.at(-1).stderr, /\b64\b[^\n]*\btokens?\b/, 'say why there is no decode rate');
    // The first token is excluded: 256 tokens over the fixture's 0.5 s.
    assert.equal(runs.find(r => r.prompt_id === 'summarize').decode_tps_median, (256 - 1) / 0.5);
    await run(['bench', 'samples', one[0].id, '--json'], { json: true });
    const sessions = await run(['bench', 'sessions', '--json'], { json: true });
    const session = sessions.find(s => s.outcome === 'completed' && s.planned_attempts === 21);
    assert(session.protocol);
    const report = await run(['bench', 'report', session.id, '--json'], { json: true });
    assert.equal(report.session.id, session.id);
    assert(report.session.config.attempts.every(a => !('request' in a) && !('prompt' in a)), 'report must not bypass content export consent');
    assert(session);
    const evidence = await run(['bench', 'export', session.id, '--include-content'], { json: true });
    assert.equal(evidence.attempts.length, 21);
    assert.equal(evidence.session.formula_version, 3);
    assert(evidence.session.config.prompt_version > 1, 'changed prompt text needs a new prompt version');
    const measured = evidence.attempts.map((a, i) => [evidence.session.config.attempts[a.plan_index], evidence.derived.attempts[i]]).filter(([plan]) => !plan.is_warmup);
    assert.deepEqual(measured.filter(([, m]) => m.counters.prompt_eval_cached_count > 16).map(([plan]) => plan.scenario_id), [], 'measured prompts must not come from the prompt cache');
    const file = path.join(scratch, 'evidence.json');
    await writeFile(file, JSON.stringify(evidence));
    const replay = await run(['bench', 'replay', file], { json: true });
    assert.deepEqual(replay, evidence.derived);
    evidence.derived.attempts = [];
    evidence.derived.scenarios = [];
    await writeFile(file, JSON.stringify(evidence));
    assert.deepEqual(await run(['bench', 'replay', file], { json: true }), replay);
    evidence.session.formula_version = 999;
    await writeFile(file, JSON.stringify(evidence));
    await run(['bench', 'replay', file], { code: 1 });
    // A faster, newer row from the previous method: history only.
    copyLatestRun({ id: "'suite-5-fixture|v5'", suite_version: '5', prompt_id: "'balanced'", decode_tps_median: '99999', updated_at: 'updated_at + 1' });
    assert((await run(['bench', 'ls', '--json'], { json: true })).some(r => r.id === 'suite-5-fixture|v5'));
    for (const scope of [[], ['--scenario', 'balanced'], ['--model', 'fixture:1b']]) {
        const top = await run(['bench', 'top', ...scope, '--json'], { json: true });
        assert(top.length > 0 && top.every(r => r.suite_version > 5), 'the previous method must not rank: ' + scope);
    }
    sql("DELETE FROM bench_runs WHERE id='suite-5-fixture|v5'");
    slow = true;
    await run(['bench', 'run', 'fixture:1b'], { signalWhen: 'warming up', code: 130 });
    slow = false;
    assert((await run(['bench', 'sessions', '--json'], { json: true })).some(s => s.outcome === 'cancelled'));
    checkpoint('model-download-remove-and-offline-recovery');
    await run(['models', 'pull', 'fixture:extra', '--json'], { json: true });
    assert(models.some(m => m.name === 'fixture:extra'));
    await run(['models', 'pull', 'invalid:latest'], { code: 1 });
    await run(['models', 'pull', 'truncated:1b'], { code: 1 });
    assert.notEqual(commands.at(-1).stderr.trim(), '', 'say that the download did not finish');
    await run(['models', 'rm', 'fixture:extra'], { input: 'no\n' });
    assert(models.some(m => m.name === 'fixture:extra'));
    await run(['models', 'rm', 'fixture:extra', '--yes', '--json'], { json: true });
    assert(!models.some(m => m.name === 'fixture:extra'));
    const count = requests.length;
    offline = true;
    const cached = await run(['models', 'ls', '--json'], { json: true });
    assert(cached.some(m => m.id === 'fixture:1b'));
    const readCount = requests.length;
    await run(['bench', 'ls', '--model', 'fixture:1b', '--json'], { json: true });
    await run(['bench', 'top', '--model', 'fixture:1b', '--json'], { json: true });
    await run(['bench', 'samples', '--model', 'fixture:1b', '--json'], { json: true });
    await run(['bench', 'report', session.id, '--json'], { json: true });
    assert.equal(requests.length, readCount, 'saved benchmark inspection must not contact the runtime');
    await run(['models', 'ps', '--json'], { code: 1 });
    const status = await run(['settings', 'server', '--json'], { json: true });
    assert.equal(status.reachable, false);
    assert(!requests.slice(count).some(r => r.route === '/api/generate'), 'read-only status must not generate');
    offline = false;
    checkpoint('ollama-host-defaults');
    // Every request goes to a proxy (this fixture), so none can reach a real server on 11434.
    const proxied = { http_proxy: fixtureHost, https_proxy: fixtureHost, HTTP_PROXY: fixtureHost, HTTPS_PROXY: fixtureHost, NO_PROXY: '', no_proxy: '' };
    // Ollama's own rules (envconfig.Host): 11434 only without a scheme; http and https keep 80 and 443.
    for (const [value, scheme, port] of [
        ['anchor-e2e.invalid', 'http', '11434'], ['anchor-e2e.invalid:4321', 'http', '4321'], ['anchor-e2e.invalid:66000', 'http', '11434'],
        ['http://anchor-e2e.invalid', 'http', '80'], ['http://anchor-e2e.invalid:4321', 'http', '4321'], ['https://anchor-e2e.invalid', 'https', '443'],
    ]) {
        mark = requests.length;
        const { host } = await run(['settings', 'server', '--json'], { json: true, extraEnv: { ...proxied, OLLAMA_HOST: value } });
        const seen = requests.slice(mark).map(r => r.route).filter(route => route.startsWith('http://'));
        for (const address of [host, ...seen]) {
            assert(URL.canParse(address), value + ' became ' + address);
            const url = new URL(address);
            assert.equal(url.hostname, 'anchor-e2e.invalid');
            assert.equal(url.protocol, scheme + ':', value);
            assert.equal(url.port || { 'http:': '80', 'https:': '443' }[url.protocol], port, value);
        }
        if (scheme === 'http') assert(seen.length, 'the request itself must be observed for ' + value);
    }
    checkpoint('started-server-limits-its-prompt-cache');
    for (const [own, expected] of [[undefined, String(Math.min(8192, Math.max(512, totalmem() / 16 / 1024 ** 2)))], ['4096', '4096']]) {
        const seen = path.join(scratch, 'cache-ram.txt'), pidFile = path.join(scratch, 'fake-ollama.pid'), fake = path.join(scratch, 'fake-ollama');
        await writeFile(fake, `#!/bin/sh\nprintf %s "$LLAMA_ARG_CACHE_RAM" > "${seen}"\nexec "${process.execPath}" "${path.join(root, 'tests/e2e/fake-ollama.mjs')}" "$@"\n`, { mode: 0o755 });
        const probe = createServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
        const host = 'http://127.0.0.1:' + probe.address().port; probe.close(); await once(probe, 'close');
        const extraEnv = { OLLAMA_HOST: host, ANCHOR_E2E_OLLAMA_BIN: fake, ANCHOR_E2E_FAKE_OLLAMA_PID: pidFile, LLAMA_ARG_CACHE_RAM: own };
        try {
            await run(['chat', '-m', 'managed:1b', 'stream 1', '--json'], { extraEnv });
            assert.equal(await readFile(seen, 'utf8'), expected, own ? "the user's own limit wins" : 'past prompts are held to a sixteenth of memory');
        } finally { try { process.kill(Number(await readFile(pidFile, 'utf8'))); } catch {} }
    }
    checkpoint('storage-confirmation-and-reclamation');
    await mkdir(path.join(store, 'blobs'), { recursive: true });
    await mkdir(path.join(store, 'manifests'), { recursive: true });
    const blob = path.join(store, 'blobs', 'sha256-' + 'a'.repeat(64));
    await writeFile(blob, 'orphan');
    assert.equal((await run(['storage', 'scan', '--json'], { json: true })).orphaned_bytes, 6);
    await run(['storage', 'clean']);
    assert.equal(await readFile(blob, 'utf8'), 'orphan');
    await run(['storage', 'clean', '--yes', '--json'], { json: true });
    assert.equal((await run(['storage', 'scan', '--json'], { json: true })).orphaned_bytes, 0);
    checkpoint('terminal-progress');
    const terminal = terminalDriver({ root, binary, scratch, env, commands, children });
    slow = true;
    const progress = terminal(['bench', 'run', 'fixture:1b', '--scenario', 'classify', '--repeats', 'fast']);
    await progress.wait('chunks/s');
    await progress.wait('completed classify');
    await progress.finish();
    assert.match(progress.raw, /chunks\/s\r\x1b\[2K(?:Completed repeat|completed|repeat \d+\/\d+)/, 'clear live output before the next permanent status');
    assert(!/chunks\/s(?:completed|repeat|\d\/\d)/.test(progress.raw), 'progress and statuses must not join without a terminal clear');
    await progress.capture('terminal-progress');
    slow = false;
    terminalStream = false;
    checkpoint('terminal-picker');
    for (let i = 0; i < 80; i++) models.push({ ...models[0], name: 'picker:' + String(i).padStart(3, '0') });
    for (let i = 0; i < 100; i++) sql(`INSERT INTO library_models VALUES ('library-${String(i).padStart(3, '0')}', 'fixture library', '[]', '["1b"]', 1, 1, 'today', ${Date.now()});`);
    // What `| head -2` does, made deterministic: the reader is gone before the first line.
    for (const args of [['models', 'browse'], ['models', 'catalog', '--json'], ['fit', 'fixture:1b']]) {
        const child = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
        children.add(child);
        child.stdout.destroy();
        let stderr = '';
        child.stderr.on('data', b => { stderr += b; });
        const [code] = await once(child, 'close');
        children.delete(child);
        assert.equal(stderr, '', args.join(' ') + ' must stop quietly when its reader closes');
        assert.notEqual(code, 101);
    }
    const picker = terminal();
    await picker.waitScreen('Type / for commands');
    assert.match(picker.screen, /\[Ollama\]\s+MLX\s+\/runtime/);
    picker.send('/model\r');
    await picker.waitScreen('Choose a model  1/');
    picker.send('picker:');
    await picker.waitScreen('Choose a model  1/80');
    picker.send('\x1b[6~');
    // Page Down moves one visible page: 18 rows between the header and the ruled prompt at 30 rows.
    await picker.waitScreen('Choose a model  19/80');
    picker.send('\x1b[F\r');
    await picker.waitScreen('Selected picker:079');
    await picker.waitScreen('Type / for commands');
    picker.send('/model\r');
    await picker.waitScreen('Choose a model  1/');
    picker.send('picker:042');
    await picker.waitScreen('Choose a model  1/1');
    picker.resize(18, 60);
    await picker.waitScreen('Choose a model  1/1');
    assert(picker.screen.includes('Enter select · PgUp/Dn · Esc back · /'));
    await picker.capture('terminal-picker-60');
    picker.resize(30, 100);
    await picker.waitScreen('Choose a model  1/1');
    await picker.capture('terminal-picker-100');
    picker.send('\r');
    await picker.waitScreen('Selected picker:042');
    picker.send('/results\r');
    await picker.waitScreen('last measured');
    picker.send('/library\r');
    await picker.waitScreen('Library  1/100');
    picker.send('library-099');
    await picker.waitScreen('Library  1/1');
    await picker.capture('terminal-library-paging');
    picker.send('\x12');
    await picker.waitScreen('Choose runtime');
    picker.send('\x1b[B\r');
    await picker.waitScreen('Active runtime: MLX');
    picker.send('\x03');
    await picker.waitScreen('Press Ctrl-C again to exit');
    picker.send('\x03');
    await picker.finish();
    checkpoint('terminal-slash-navigation');
    const nav = terminal(['tui']);
    await nav.waitScreen('Type / for commands');
    nav.send('/');
    await nav.waitScreen('Slash commands');
    nav.send('res\t');
    await nav.waitScreen('› /results');
    nav.send('\r');
    await nav.waitScreen('last measured');
    nav.send('/mod');
    await nav.waitScreen('/models');
    nav.send('\x1b[B\r');
    await nav.waitScreen('picker:000');
    nav.send('/help\r');
    await nav.waitScreen('Keyboard controls');
    await nav.escape();
    await nav.waitScreen('Installed  1/');
    nav.send('/zzzz\r');
    await nav.waitScreen('Unknown command');
    await nav.escape();
    await nav.waitScreen('Type to filter');
    nav.send('/runtime mlx\r');
    await nav.waitScreen('Active runtime: MLX');
    assert.match(nav.screen, /Ollama\s+\[MLX\]/);
    nav.send('/model\r');
    await nav.waitScreen('No models here.');
    await nav.capture('terminal-slash-menu');
    nav.send('/quit\r');
    await nav.finish();
    checkpoint('terminal-action-focus-transitions');
    const focus = terminal();
    await focus.waitScreen('Type / for commands');
    let releaseTags;
    tagsReady = new Promise(resolve => { releaseTags = resolve; });
    try {
        focus.send('/models\r');
        await focus.waitScreen('Loading…');
        focus.send('\r\t/');
        await focus.waitScreen('Slash commands');
        await focus.waitScreen('Loading…');
        assert(!focus.screen.includes('Choose a row first'));
        await focus.escape();
    } finally {
        releaseTags();
        tagsReady = null;
    }
    await focus.waitScreen('Installed  1/');
    focus.send('picker:042\x1b[Z\x12');
    await focus.waitScreen('Choose runtime');
    await focus.escape();
    await focus.waitScreen('Filter  picker:042');
    await focus.waitGone('Actions ·');
    focus.send('\x1b[Z\x12');
    await focus.waitScreen('Choose runtime');
    focus.send('\x1b[B\r');
    await focus.waitScreen('Active runtime: MLX');
    focus.send('/runtime ollama\r');
    await focus.waitScreen('Active runtime: Ollama');
    focus.send('\x1b[Z/library\r');
    await focus.waitScreen('Library  1/100');
    focus.send('/models\r');
    await focus.waitScreen('Installed  1/' + models.length);
    focus.send('\x1b[Z/results\r');
    await focus.waitScreen('last measured');
    await focus.capture('terminal-focus-transitions');
    focus.send('/quit\r');
    await focus.finish();
    copyLatestRun({ id: "'legacy-fixture|v4'", suite_version: '4', prompt_id: "'short'", updated_at: '1', prefill_tps_median: 'NULL', ttft_ms_median: 'NULL' });
    await terminalWorkflows({ terminal, scratch, run, requests, models, checkpoint, setStream: value => { slow = value; terminalStream = value; } });
    await terminalEdges({ terminal, scratch, run, requests, models, checkpoint,
        setStream: value => { slow = value; terminalStream = value; }, setOffline: value => { offline = value; }, setAnswer: value => { chatAnswer = value; } });
    await run([], { code: 1 });
    await run(['--json'], { code: 1 });
    success = true;
    console.log('CLI E2E passed: isolated processes, complete catalog fit, hardware fallback, chat/presets, benchmark JSON/export/replay/Stop, download/offline recovery and deletion confirmation.');
}
finally {
    for (const c of children)
        c.kill('SIGKILL');
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    const evidence = { step, success, commands, requests };
    const artifact = process.env.ANCHOR_E2E_ARTIFACT_DIR;
    if (artifact) {
        await mkdir(artifact, { recursive: true });
        await writeFile(path.join(artifact, 'cli.json'), JSON.stringify(evidence, null, 2));
    }
    if (success)
        await rm(scratch, { recursive: true, force: true });
    else {
        await writeFile(path.join(scratch, 'evidence.json'), JSON.stringify(evidence, null, 2));
        console.error('CLI failure evidence: ' + scratch);
    }
}
