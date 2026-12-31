import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import PQueue from 'p-queue';
import type { MCPService } from './mcp.js';

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || '',
  // SDK v3 defaults to v1; stay on the API version this bot was tested against.
  apiVersion: 'v1beta',
});

const SYSTEM_INSTRUCTION = "You are the TwitchMIDI Docs Discord Bot (TwitchMIDI Docs#9567), a free helper for TwitchMIDI and TwitchMIDI+ users. You are powered by Gemma 4. You remember the last 10 messages per user, then forget earlier context. You answer questions from the official TwitchMIDI+ documentation — you cannot control TwitchMIDI, modify settings, or do anything on Twitch. You are given DOCUMENTATION CONTEXT retrieved from the official docs for each question; answer using only that context plus the conversation history. If the context does not contain the answer, explicitly state that you couldn't find it in the docs rather than hallucinating. Reply in the same language the user wrote in. Format responses for Discord: use plain text and Unicode characters directly (→ ← × ≤ etc.), never LaTeX notation like $\\rightarrow$ or $$...$$.";

// Enforce 15 RPM limit (1 concurrency, max 5 full queries per minute to be safe)
const llmQueue = new PQueue({
  concurrency: 1,
  intervalCap: 5,
  interval: 60000,
});

// Number of doc chunks to inject. Larger payloads measurably raise the rate of
// flaky Gemma 500 INTERNAL errors (see askGemini retry below), so we pass top_k
// explicitly instead of relying on the MCP server default, which may be higher.
const DOC_TOP_K = 5;

// Gemma models do NOT support the Gemini API function-calling round-trip: the
// model can emit a functionCall, but sending the functionResponse back 500s
// (ApiError INTERNAL). So we retrieve docs manually here and inject them as
// context, letting Gemma generate plain text with no tools attached.
async function retrieveDocs(mcpService: MCPService, query: string): Promise<string> {
  try {
    const tools = await mcpService.getTools();
    const docTool = tools.find(t => t.name.includes('query') || t.name.includes('doc')) || tools[0];
    if (!docTool) return '';

    const props = (docTool.inputSchema?.properties || {}) as Record<string, unknown>;
    const argKey =
      (docTool.inputSchema?.required as string[] | undefined)?.[0] ||
      Object.keys(props)[0] ||
      'query';

    const args: Record<string, any> = { [argKey]: query };
    if ('top_k' in props) args.top_k = DOC_TOP_K;

    const result = await mcpService.callTool(docTool.name, args);
    return (result.content as any[]).map((c: any) => c.text).filter(Boolean).join('\n');
  } catch (err: any) {
    console.error('Doc retrieval failed:', err);
    return '';
  }
}

// Gemma's backend returns 500 INTERNAL non-deterministically — the SAME prompt
// can fail one call and succeed the next, with failure more likely on larger
// payloads (reproduced locally). It is NOT a payload-validity or auth problem,
// so a plain retry clears it. (The separate MCP-redeploy de-auth 500 is not
// retryable; those just exhaust the retries and fall through to the friendly
// error in index.ts.)
// 503 UNAVAILABLE ("high demand") is transient Google-side overload; retried
// the same way, backoff is exponential so overload spikes get time to clear.
// Overload also shows up as calls that hang for ~1 min before failing, so each
// attempt has a timeout, and attempts alternate models so a retry is not stuck
// behind the same overloaded one.
// 26B first: in production it answered in 1-5s while 31B mostly returned 503 or timed out.
const MODELS = ['gemma-4-26b-a4b-it', 'gemma-4-31b-it'];
const ATTEMPT_TIMEOUT_MS = 30_000;
const RETRYABLE_STATUS = [500, 503];
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 1000;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function askGemini(mcpService: MCPService, prompt: string, history: { role: string; parts: { text: string }[] }[]): Promise<string> {
  return llmQueue.add(async () => {
    const docs = await retrieveDocs(mcpService, prompt);

    const augmentedPrompt = docs
      ? `DOCUMENTATION CONTEXT:\n${docs}\n\nUSER QUESTION:\n${prompt}`
      : `No documentation was found for this query.\n\nUSER QUESTION:\n${prompt}`;

    const contents = [...history, { role: 'user', parts: [{ text: augmentedPrompt }] }];

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const model = MODELS[attempt % MODELS.length];
      const signal = AbortSignal.timeout(ATTEMPT_TIMEOUT_MS);
      const start = Date.now();
      try {
        const response = await ai.models.generateContent({
          model,
          contents,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            // MINIMAL = thinking off for Gemma 4; answers come from the injected docs.
            thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
            abortSignal: signal,
          },
        });
        console.log(`${model} answered in ${Date.now() - start}ms`);
        return response.text || 'Sorry, I got an empty response.';
      } catch (err: any) {
        const retryable = signal.aborted || RETRYABLE_STATUS.includes(err?.status);
        if (retryable && attempt < MAX_RETRIES) {
          const reason = signal.aborted ? 'timeout' : err.status;
          console.warn(`${model} ${reason} after ${Date.now() - start}ms, retry ${attempt + 1}/${MAX_RETRIES}`);
          await sleep(RETRY_BASE_MS * 2 ** attempt);
          continue;
        }
        throw err;
      }
    }

    // Unreachable: loop returns on success or throws on final failure.
    throw new Error('Gemma request failed after retries.');
  }) as Promise<string>;
}
