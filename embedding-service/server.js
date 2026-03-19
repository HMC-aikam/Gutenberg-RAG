/**
 * Local embedding service using Transformers.js (Xenova/all-MiniLM-L6-v2).
 * POST /embed  body: { text: "..." } or { texts: ["...", "..."] }
 * Returns: { embedding: number[] } or { embeddings: number[][] }
 * Dimension: 384
 */
import { pipeline } from '@xenova/transformers';
import Fastify from 'fastify';

const app = Fastify({ logger: true });
const PORT = parseInt(process.env.PORT || '3001', 10);

let extractor;

async function getExtractor() {
  if (!extractor) {
    extractor = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
  }
  return extractor;
}

app.post('/embed', async (request, reply) => {
  const body = request.body || {};
  const text = body.text;
  const texts = body.texts;

  if (texts && Array.isArray(texts)) {
    if (texts.length === 0) return reply.code(400).send({ error: 'texts array is empty' });
    const model = await getExtractor();
    const output = await model(texts, { pooling: 'mean', normalize: true });
    const embeddings = output.tolist ? output.tolist() : Array.isArray(output) ? output : [Array.from(output.data)];
    return { embeddings };
  }

  if (text && typeof text === 'string') {
    const model = await getExtractor();
    const output = await model(text, { pooling: 'mean', normalize: true });
    const list = output.tolist ? output.tolist() : Array.isArray(output) ? output : Array.from(output.data);
    const embedding = Array.isArray(list[0]) ? list[0] : list;
    return { embedding };
  }

  return reply.code(400).send({ error: 'Provide body: { text: "..." } or { texts: ["...", "..."] }' });
});

app.get('/health', async () => ({ status: 'ok' }));

const start = async () => {
  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log('Embedding service on port', PORT);
};

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
