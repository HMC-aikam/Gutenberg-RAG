/**
 * Local LLM module (Ollama). Single place for config, generate, and static prompt.
 * Usage:
 *   const llm = require('./lib/llm');
 *   const text = await llm.generate(llm.STATIC_PROMPT);
 */

const baseUrl = (process.env.OLLAMA_URL || 'http://localhost:11434').replace(/\/$/, '');
const model = process.env.OLLAMA_MODEL || 'llama3.2';

function getConfig() {
  return { baseUrl, model };
}

/**
 * Send a prompt to the local LLM and return the generated text.
 * @param {string} prompt
 * @returns {Promise<string>}
 */
async function generate(prompt) {
  let res;
  try {
    res = await fetch(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt,
        stream: false,
        options: { num_predict: parseInt(process.env.OLLAMA_NUM_PREDICT || '256', 10) || 256 },
      }),
    });
  } catch (err) {
    const code = err.cause?.code || err.code || 'ECONNREFUSED';
    const msg = (err.message === 'fetch failed' || code === 'ECONNREFUSED')
      ? 'Ollama unreachable at ' + baseUrl + '. Is it running? Open the Ollama app from Applications.'
      : (err.message || String(err));
    const e = new Error(msg);
    e.code = code;
    throw e;
  }
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Ollama error: ${res.status} ${err}`);
  }
  const data = await res.json();
  return (data.response || '').trim();
}

/** Static prompt for testing / demo: LLM responds to this without any RAG or user input. */
const STATIC_PROMPT = process.env.LLM_STATIC_PROMPT || `You are a helpful assistant. In one short paragraph, say hello and explain that you are a local LLM running via Ollama.`;

/**
 * Get the LLM's response to the static prompt only.
 * @returns {Promise<{ prompt: string, response: string }>}
 */
async function respondToStaticPrompt() {
  const response = await generate(STATIC_PROMPT);
  return { prompt: STATIC_PROMPT, response };
}

module.exports = {
  getConfig,
  generate,
  STATIC_PROMPT,
  respondToStaticPrompt,
};
