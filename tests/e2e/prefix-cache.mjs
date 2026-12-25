// Ollama's prompt cache, for fixtures: a loaded model re-evaluates from the first character that differs.
// Unrelated prompts still share the chat template's opening tokens, and one token is always evaluated.
const templateTokens = 10;
export function prefixCache() {
    let last = null;
    return {
        // `key` is what forces a reload: the model and its context size.
        evaluate(key, prompt) {
            const total = templateTokens + Math.ceil(prompt.length / 4);
            let shared = 0;
            if (last?.key === key) {
                let same = 0;
                while (same < prompt.length && prompt[same] === last.prompt[same]) same++;
                shared = templateTokens + Math.floor(same / 4);
            }
            last = { key, prompt };
            const cached = Math.min(shared, total - 1);
            return { total, cached, uncached: total - cached };
        },
        unload() { last = null; },
    };
}
