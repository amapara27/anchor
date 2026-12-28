// Stands in for the `ollama` binary when Anchor starts its own server: `ollama serve` on OLLAMA_HOST.
// A prompt of "stream N" answers with N tokens, one every 100 ms. "cut stream N" also logs a cut prompt.
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
const { port, hostname } = new URL(process.env.OLLAMA_HOST);
const model = { name: 'managed:1b', model: 'managed:1b', digest: 'sha256:managed', size: 1024 ** 3, modified_at: new Date().toISOString(), details: { family: 'llama', parameter_size: '1B', quantization_level: 'Q4_K_M' } };
let resident = null;
createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) : {};
    const json = value => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
    if (req.url === '/api/version') return json({ version: '0.12.0' });
    if (req.url === '/api/tags') return json({ models: [model] });
    if (req.url === '/api/ps') return json({ models: resident ? [resident] : [] });
    if (req.url === '/api/show') return json({ details: model.details, model_info: { 'general.architecture': 'llama', 'llama.context_length': 131072, 'llama.block_count': 16, 'llama.attention.head_count': 32, 'llama.attention.head_count_kv': 8, 'llama.embedding_length': 2048 } });
    if (req.url !== '/api/generate' && req.url !== '/api/chat') { res.writeHead(404); return res.end('{"error":"not found"}'); }
    if (body.keep_alive === 0 && body.prompt === '') { resident = null; return json({ done: true }); }
    resident = { ...model, context_length: body.options?.num_ctx ?? 4096 };
    const chat = req.url === '/api/chat';
    const [, cut, tokens] = /^(cut )?stream (\d+)$/.exec(chat ? body.messages.at(-1).content : body.prompt) ?? [];
    const count = Number(tokens ?? 600);
    if (cut) console.error(`time=${new Date().toISOString()} level=WARN source=llama_server.go:344 msg="truncating input prompt" limit=4096 prompt=9120 keep=4 new=4096`);
    res.setHeader('content-type', 'application/x-ndjson');
    for (let i = 0; i < count && !res.destroyed; i++) {
        res.write(JSON.stringify({ ...(chat ? { message: { role: 'assistant', content: 'token ' } } : { response: 'token ' }), done: false }) + '\n');
        await new Promise(r => setTimeout(r, 100));
    }
    if (!res.destroyed) res.end(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '' }, response: '', eval_count: count, eval_duration: count * 1e8, prompt_eval_count: 12, prompt_eval_cached_count: 0, prompt_eval_duration: 1e7, total_duration: count * 1e8, load_duration: 0 }) + '\n');
}).listen(Number(port), hostname, () => writeFileSync(process.env.ANCHOR_E2E_FAKE_OLLAMA_PID, String(process.pid)));
