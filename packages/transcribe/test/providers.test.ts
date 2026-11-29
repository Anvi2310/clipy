import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { transcribe } from "../src/index.js";
import { transcribeAssemblyAI } from "../src/providers/assemblyai.js";
import { transcribeDeepgram } from "../src/providers/deepgram.js";
import { transcribeElevenLabs } from "../src/providers/elevenlabs.js";
import { GeminiTranscript, transcribeGemini } from "../src/providers/gemini.js";
import { ProviderError, request, requestJson } from "../src/providers/http.js";
import { transcribeOpenAICompatible } from "../src/providers/openai.js";
import { runInPieces } from "../src/providers/common.js";
import { ffmpeg, hasFfmpeg, audioInput, fakeServer, formData, json, tempDir, wavSeconds, type FakeServer, type Handler } from "./helpers.js";
import { transcribeRevAI } from "../src/providers/revai.js";

const KEY = "fake-test-key-SECRETKEY-123";
const SECRET_TEXT = "the-secret-transcript-words";

let server: FakeServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

/** A failing provider: errors name provider and status, never the key or the body. */
async function expectSafeError(p: Promise<unknown>, provider: string, status: number) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProviderError);
  const msg = (err as Error).message;
  expect(msg).toContain(provider);
  expect(msg).toContain(String(status));
  expect(msg).not.toContain(KEY);
  expect(msg).not.toContain(SECRET_TEXT);
  expect((err as ProviderError).status).toBe(status);
}

describe("openai-compatible", () => {
  it("posts verbose_json with segment timestamps and maps seconds to ms", async () => {
    server = await fakeServer(async (req, res) => {
      json(res, {
        text: "hello world. second",
        language: "english",
        segments: [
          { id: 0, start: 0.5, end: 1.25, text: " hello world." },
          { id: 1, start: 1.5, end: 2.0, text: " second" },
        ],
      });
    });
    const input = await audioInput(3);
    const r = await transcribeOpenAICompatible(input, { baseUrl: `${server.url}/v1/`, apiKey: KEY, model: "whisper-1" });
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 1250, text: "hello world." },
      { startMs: 1500, endMs: 2000, text: "second" },
    ]);
    expect(r.language).toBe("english");
    expect(r.engine).toBe("openai-compatible:whisper-1");
    expect(input.progress.at(-1)).toBe(1);

    const [req] = server.requests;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/v1/audio/transcriptions");
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    const form = await formData(req);
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.getAll("timestamp_granularities[]")).toEqual(["segment"]);
    const file = form.get("file") as File;
    expect(file.name).toBe("audio.wav");
    expect(file.type).toBe("audio/wav");
    expect(file.size).toBe(44 + 3 * 32000);
  });

  it("splits audio over the upload limit at silences and offsets each piece", async () => {
    const seen: number[] = [];
    server = await fakeServer(async (req, res) => {
      const file = (await formData(req)).get("file") as File;
      const dur = wavSeconds(Buffer.from(await file.arrayBuffer()));
      seen.push(dur);
      json(res, { segments: [{ start: 0.5, end: 1.5, text: `piece ${seen.length}` }] });
    });
    // 25 s of audio, 10 s upload limit, silences at 7-8 and 16-17 s.
    const input = await audioInput(25, [
      { startSec: 7, endSec: 8 },
      { startSec: 16, endSec: 17 },
    ]);
    const r = await transcribeOpenAICompatible(input, { baseUrl: server.url, apiKey: KEY, model: "m" }, { maxUploadBytes: 44 + 10 * 32000 });
    expect(seen).toHaveLength(3);
    expect(seen.every((s) => s <= 10)).toBe(true);
    expect(seen.map((s) => Math.round(s * 10) / 10)).toEqual([7.5, 9, 8.5]);
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 1500, text: "piece 1" },
      { startMs: 8000, endMs: 9000, text: "piece 2" },
      { startMs: 17000, endMs: 18000, text: "piece 3" },
    ]);
  });

  it("sends no Authorization header when the key is empty (local servers)", async () => {
    server = await fakeServer((_req, res) => json(res, { text: "just text" }));
    const r = await transcribeOpenAICompatible(await audioInput(2), { baseUrl: server.url, apiKey: "", model: "m" });
    expect(server.requests[0].headers.authorization).toBeUndefined();
    // No segments: one segment over the piece.
    expect(r.segments).toEqual([{ startMs: 0, endMs: 2000, text: "just text" }]);
  });

  it("reports HTTP errors without the key or the body", async () => {
    server = await fakeServer((_req, res) => json(res, { error: { message: `bad key ${KEY} ${SECRET_TEXT}` } }, 401));
    await expectSafeError(transcribeOpenAICompatible(await audioInput(1), { baseUrl: server.url, apiKey: KEY, model: "m" }), "openai-compatible", 401);
  });

  it("reports a clearer 404 error without the key or the body", async () => {
    server = await fakeServer((_req, res) => json(res, { error: { message: `missing ${KEY} ${SECRET_TEXT}` } }, 404));
    const err = await transcribeOpenAICompatible(await audioInput(1), { baseUrl: server.url, apiKey: KEY, model: "m" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(404);
    const msg = (err as Error).message;
    expect(msg).toContain("openai-compatible");
    expect(msg).toContain("404");
    expect(msg).toMatch(/endpoint or model not found/i);
    expect(msg).toMatch(/base URL/i);
    expect(msg).toMatch(/model name/i);
    expect(msg).not.toContain(KEY);
    expect(msg).not.toContain(SECRET_TEXT);
  });

  it.runIf(hasFfmpeg)("works end to end through transcribe() from a media file", async () => {
    server = await fakeServer((_req, res) => json(res, { language: "en", segments: [{ start: 0, end: 1, text: "ok" }] }));
    const dir = tempDir();
    const media = join(dir, "tone.m4a");
    execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=duration=2", "-c:a", "aac", media]);
    const stages = new Set<string>();
    const r = await transcribe(media, { kind: "openai-compatible", baseUrl: server.url, apiKey: KEY, model: "whisper-large-v3-turbo" }, { onProgress: (p) => stages.add(p.stage) });
    expect(r).toEqual({ segments: [{ startMs: 0, endMs: 1000, text: "ok" }], engine: "openai-compatible:whisper-large-v3-turbo", language: "en", gaps: [] });
    expect([...stages]).toEqual(["extract", "transcribe"]);
  });
});

describe("deepgram", () => {
  it("posts the raw WAV with a Token header and maps utterances", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [{ detected_language: "en", alternatives: [{ transcript: "x" }] }],
          utterances: [
            { start: 0.25, end: 1.5, transcript: "Hello there." },
            { start: 2, end: 2.75, transcript: "Bye." },
          ],
        },
      }),
    );
    const input = await audioInput(3);
    const r = await transcribeDeepgram(input, { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 250, endMs: 1500, text: "Hello there." },
      { startMs: 2000, endMs: 2750, text: "Bye." },
    ]);
    expect(r.language).toBe("en");
    expect(r.engine).toBe("deepgram:nova-3");
    const [req] = server.requests;
    const url = new URL(req.url, "http://x");
    expect(url.pathname).toBe("/v1/listen");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ model: "nova-3", utterances: "true", detect_language: "true", smart_format: "true" });
    expect(url.searchParams.has("diarize")).toBe(false);
    expect("speaker" in r.segments[0]).toBe(false);
    expect(req.headers.authorization).toBe(`Token ${KEY}`);
    expect(req.headers["content-type"]).toBe("audio/wav");
    expect(req.body.subarray(0, 4).toString()).toBe("RIFF");
    expect(req.body.length).toBe(44 + 3 * 32000);
  });

  it("sends diarize=true and attaches speaker labels on utterances and word fallbacks", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [{ detected_language: "en", alternatives: [{ transcript: "x" }] }],
          utterances: [
            { start: 0.25, end: 1.5, transcript: "Hello there.", speaker: 0 },
            { start: 2, end: 2.75, transcript: "Hi back.", speaker: 1 },
          ],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(3), { apiKey: KEY, baseUrl: server.url, diarize: true });
    expect(r.segments).toEqual([
      { startMs: 250, endMs: 1500, text: "Hello there.", speaker: "0" },
      { startMs: 2000, endMs: 2750, text: "Hi back.", speaker: "1" },
    ]);
    const url = new URL(server.requests[0].url, "http://x");
    expect(url.searchParams.get("diarize")).toBe("true");
  });

  it("splits fallback words by speaker when diarize is enabled", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [
            {
              alternatives: [
                {
                  words: [
                    { word: "hi", punctuated_word: "Hi", start: 0, end: 0.3, speaker: 0 },
                    { word: "sam", punctuated_word: "Sam.", start: 0.3, end: 0.6, speaker: 0 },
                    { word: "hey", punctuated_word: "Hey", start: 0.65, end: 0.9, speaker: 1 },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url, diarize: true });
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 600, text: "Hi Sam.", speaker: "0" },
      { startMs: 650, endMs: 900, text: "Hey", speaker: "1" },
    ]);
  });

  it("does not emit speaker labels when diarize is off even if the answer carries them", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          utterances: [{ start: 0, end: 1, transcript: "Hello.", speaker: 0 }],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url, diarize: false });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 1000, text: "Hello." }]);
    expect("speaker" in r.segments[0]).toBe(false);
    expect(new URL(server.requests[0].url, "http://x").searchParams.has("diarize")).toBe(false);
  });

  it("keeps segment times inside the recording", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [{ alternatives: [{ transcript: "x" }] }],
          utterances: [
            { start: -0.2, end: 1, transcript: "Early." },
            { start: 2.5, end: 3.4, transcript: "Late." },
            { start: 3.5, end: 4, transcript: "Beyond." },
          ],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(3), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 1000, text: "Early." },
      { startMs: 2500, endMs: 3000, text: "Late." },
    ]);
  });

  it("falls back to words when there are no utterances", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [
            {
              alternatives: [
                {
                  words: [
                    { word: "hi", punctuated_word: "Hi", start: 0, end: 0.4 },
                    { word: "you", punctuated_word: "you.", start: 0.4, end: 0.8 },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url, model: "nova-2" });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 800, text: "Hi you." }]);
    expect(r.engine).toBe("deepgram:nova-2");
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { err_msg: SECRET_TEXT }, 402));
    await expectSafeError(transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "deepgram", 402);
  });
});

describe("assemblyai", () => {
  async function queuedJob(onPoll: Handler) {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.method === "POST") return json(res, { id: "t1", status: "queued" });
      return onPoll(req, res);
    });
    return { apiKey: KEY, baseUrl: server.url };
  }

  it("expires between polls without sending another status request", async () => {
    let polls = 0;
    const config = await queuedJob((_req, res) => {
      polls++;
      json(res, { id: "t1", status: "completed" });
    });
    await expect(transcribeAssemblyAI(await audioInput(1), config, { pollIntervalMs: 200, timeoutMs: 30 }))
      .rejects.toThrow("timed out waiting for the transcript");
    expect(polls).toBe(0);
  });

  it.each(["deadline", "caller"] as const)("interrupts a partial status response on %s cancellation", async (cause) => {
    const controller = new AbortController();
    let responseClosed: Promise<boolean> | undefined;
    const config = await queuedJob((_req, res) => {
      res.write('{"id":"t1",');
      if (cause === "caller") controller.abort();
      // Bound the test even if the client ignores its deadline.
      const finish = setTimeout(() => res.end('"status":"completed"}'), 1000);
      responseClosed = new Promise((resolve) => res.once("close", () => {
        clearTimeout(finish);
        resolve(res.writableEnded);
      }));
    });
    const input = await audioInput(1);
    const result = transcribeAssemblyAI({ ...input, signal: controller.signal }, config, {
      pollIntervalMs: 1,
      timeoutMs: cause === "deadline" ? 200 : 5000,
    });
    if (cause === "caller") await expect(result).rejects.toMatchObject({ name: "AbortError" });
    else await expect(result).rejects.toMatchObject({ name: "ProviderError", message: expect.stringContaining("timed out waiting for the transcript") });
    expect(await responseClosed).toBe(false);
  });

  it("uploads, starts a job, polls, and groups words (ms) into segments", async () => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "https://cdn.example/upload/abc" });
      if (req.url === "/v2/transcript" && req.method === "POST") return json(res, { id: "t1", status: "queued" });
      if (req.url === "/v2/transcript/t1") {
        polls++;
        if (polls < 2) return json(res, { id: "t1", status: "processing" });
        return json(res, {
          id: "t1",
          status: "completed",
          language_code: "en_us",
          words: [
            { text: "One", start: 100, end: 400 },
            { text: "two.", start: 400, end: 3500 },
            { text: "Three", start: 5000, end: 5400 },
          ],
        });
      }
      json(res, {}, 404);
    });
    const input = await audioInput(6);
    const r = await transcribeAssemblyAI(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 3500, text: "One two." },
      { startMs: 5000, endMs: 5400, text: "Three" },
    ]);
    expect(r.language).toBe("en_us");
    expect(r.engine).toBe("assemblyai");
    const [upload, create] = server.requests;
    expect(upload.headers.authorization).toBe(KEY);
    expect(upload.headers["content-type"]).toBe("application/octet-stream");
    expect(upload.body.length).toBe(44 + 6 * 32000);
    expect(create.headers.authorization).toBe(KEY);
    expect(JSON.parse(create.body.toString())).toEqual({ audio_url: "https://cdn.example/upload/abc", language_detection: true });
    expect(polls).toBe(2);
  });

  it("passes the model as speech_models and prefers utterances", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.method === "POST") return json(res, { id: "t2", status: "completed", utterances: [{ text: "Hi.", start: 0, end: 900 }] });
      json(res, {}, 404);
    });
    const r = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url, model: "universal" }, { pollIntervalMs: 5 });
    expect(JSON.parse(server.requests[1].body.toString()).speech_models).toEqual(["universal"]);
    expect(JSON.parse(server.requests[1].body.toString())).not.toHaveProperty("speaker_labels");
    expect(r.segments).toEqual([{ startMs: 0, endMs: 900, text: "Hi." }]);
    expect(r.engine).toBe("assemblyai:universal");
  });

  it("sends speaker_labels when diarize is enabled and keeps speaker on utterances and words", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.method === "POST") {
        return json(res, {
          id: "t-diarize",
          status: "completed",
          utterances: [
            { text: "First turn.", start: 100, end: 1100, speaker: "A" },
            { text: "Second turn.", start: 1200, end: 2200, speaker: "B" },
          ],
        });
      }
      json(res, {}, 404);
    });
    const r = await transcribeAssemblyAI(await audioInput(3), { apiKey: KEY, baseUrl: server.url, diarize: true }, { pollIntervalMs: 5 });
    expect(JSON.parse(server.requests[1].body.toString())).toMatchObject({ speaker_labels: true });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 1100, text: "First turn.", speaker: "A" },
      { startMs: 1200, endMs: 2200, text: "Second turn.", speaker: "B" },
    ]);
  });

  it("splits AssemblyAI words on speaker change when utterances are absent", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      return json(res, {
        id: "t-words",
        status: "completed",
        words: [
          { text: "One", start: 0, end: 200, speaker: "A" },
          { text: "two", start: 200, end: 400, speaker: "B" },
        ],
      });
    });
    const r = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url, diarize: true }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 200, text: "One", speaker: "A" },
      { startMs: 200, endMs: 400, text: "two", speaker: "B" },
    ]);
  });

  it("omits speaker_labels and speaker fields when diarize is off", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      return json(res, {
        id: "t-off",
        status: "completed",
        utterances: [{ text: "Hi.", start: 0, end: 500, speaker: "A" }],
      });
    });
    const r = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url, diarize: false }, { pollIntervalMs: 5 });
    expect(JSON.parse(server.requests[1].body.toString())).not.toHaveProperty("speaker_labels");
    expect(r.segments).toEqual([{ startMs: 0, endMs: 500, text: "Hi." }]);
    expect("speaker" in r.segments[0]).toBe(false);
  });

  it("fails cleanly when the job errors, without the provider's message", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      return json(res, { id: "t3", status: "error", error: SECRET_TEXT });
    });
    const err = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/assemblyai/);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { error: SECRET_TEXT }, 401));
    await expectSafeError(transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "assemblyai", 401);
  });
});

describe("elevenlabs", () => {
  it("posts multipart with xi-api-key and groups words, skipping spacing", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        language_code: "eng",
        text: "Good morning. Again",
        words: [
          { text: "Good", start: 0.1, end: 0.4, type: "word" },
          { text: " ", start: 0.4, end: 0.45, type: "spacing" },
          { text: "morning.", start: 0.45, end: 3.2, type: "word" },
          { text: "(laughs)", start: 3.3, end: 3.6, type: "audio_event" },
          { text: "Again", start: 5, end: 5.5, type: "word" },
        ],
      }),
    );
    const r = await transcribeElevenLabs(await audioInput(6), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 3200, text: "Good morning." },
      { startMs: 5000, endMs: 5500, text: "Again" },
    ]);
    expect(r.language).toBe("eng");
    expect(r.engine).toBe("elevenlabs:scribe_v2");
    const [req] = server.requests;
    expect(req.url).toBe("/v1/speech-to-text");
    expect(req.headers["xi-api-key"]).toBe(KEY);
    expect(req.headers.authorization).toBeUndefined();
    const form = await formData(req);
    expect(form.get("model_id")).toBe("scribe_v2");
    expect((form.get("file") as File).size).toBe(44 + 6 * 32000);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { detail: SECRET_TEXT }, 422));
    await expectSafeError(transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "elevenlabs", 422);
  });
});

describe("gemini", () => {
  function reply(obj: unknown) {
    return { candidates: [{ content: { parts: [{ text: typeof obj === "string" ? obj : JSON.stringify(obj) }] } }] };
  }

  it("sends the audio inline with a JSON schema and validates the answer", async () => {
    server = await fakeServer((_req, res) =>
      json(res, reply({ language: "de", segments: [{ start: 0.5, end: 2, text: "Guten Tag." }, { start: "00:03", end: "0:04.5", text: "Wie geht's?" }] })),
    );
    const r = await transcribeGemini(await audioInput(5), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 2000, text: "Guten Tag." },
      { startMs: 3000, endMs: 4500, text: "Wie geht's?" },
    ]);
    expect(r.language).toBe("de");
    expect(r.engine).toBe("gemini:gemini-3.5-flash-lite");
    const [req] = server.requests;
    expect(req.url).toBe("/models/gemini-3.5-flash-lite:generateContent");
    expect(req.headers["x-goog-api-key"]).toBe(KEY);
    expect(req.url).not.toContain(KEY);
    const body = JSON.parse(req.body.toString());
    const audio = body.contents[0].parts[0].inline_data;
    expect(audio.mime_type).toBe("audio/wav");
    expect(Buffer.from(audio.data, "base64").length).toBe(44 + 5 * 32000);
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseSchema.required).toEqual(["segments"]);
  });

  it("chunks long audio, offsets each piece and clamps times to the piece", async () => {
    let n = 0;
    server = await fakeServer((_req, res) => {
      n++;
      json(res, reply("```json\n" + JSON.stringify({ segments: [{ start: 1, end: 99, text: `part ${n}` }] }) + "\n```"));
    });
    const input = await audioInput(20, [{ startSec: 9, endSec: 11 }]);
    const r = await transcribeGemini(input, { apiKey: KEY, baseUrl: server.url, model: "gemini-x" }, { maxSec: 12, targetSec: 10 });
    expect(n).toBe(2);
    expect(r.segments).toEqual([
      { startMs: 1000, endMs: 10000, text: "part 1" },
      { startMs: 11000, endMs: 20000, text: "part 2" },
    ]);
  });

  it("rejects an answer that is not the transcript format", async () => {
    server = await fakeServer((_req, res) => json(res, reply({ words: [SECRET_TEXT] })));
    const err = await transcribeGemini(await audioInput(1), { apiKey: KEY, baseUrl: server.url }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/gemini.*did not match/);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { error: { message: SECRET_TEXT } }, 400));
    await expectSafeError(transcribeGemini(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "gemini", 400);
  });

  describe("GeminiTranscript time parsing", () => {
    const seg = (start: unknown, end: unknown = 2) => ({ segments: [{ start, end, text: "x" }] });

    it("accepts the documented forms", () => {
      for (const s of [12, "12", "12.5s", "1:02.5", "01:00:00", " 3 "]) {
        expect(GeminiTranscript.safeParse(seg(s, 100)).success).toBe(true);
      }
    });

    it("rejects a blank time string, matching the Rust port", () => {
      for (const s of ["", " ", "s", " s "]) {
        expect(GeminiTranscript.safeParse(seg(s)).success).toBe(false);
      }
    });

    it("rejects a colon-separated time with any empty part", () => {
      for (const s of ["1:", ":30", " : ", "1::5", "::"]) {
        expect(GeminiTranscript.safeParse(seg(s)).success).toBe(false);
      }
    });

    it("still rejects more than three parts and non-numeric parts", () => {
      for (const s of ["1:2:3:4", "1:bad:3", "abc"]) {
        expect(GeminiTranscript.safeParse(seg(s)).success).toBe(false);
      }
    });
  });
});

describe("network failures", () => {
  it("names the provider when it cannot be reached", async () => {
    const closed = await fakeServer(() => undefined);
    await closed.close();
    const err = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: closed.url }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/^deepgram transcription failed: network error/);
  });

  it("stops when cancelled", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeElevenLabs(input, { apiKey: KEY, baseUrl: server.url });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("timeouts", () => {
  it("leaves no timer when the provider rejects an unfinished upload", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 401 }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const body = new Uint8Array(3 * 64 * 1024);
      await expect(requestJson("deepgram", "http://provider.test", { method: "POST", body })).rejects.toMatchObject({ status: 401 });

      // Fetch can still pull more slices and reach EOF after returning the response.
      const upload = fetchMock.mock.calls[0][1]!.body as ReadableStream<Uint8Array>;
      const reader = upload.getReader();
      while (!(await reader.read()).done) {
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      fetchMock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("gives up on a provider that never answers after the upload, without the key", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const err = await requestJson(
      "deepgram",
      `${server.url}/x`,
      { method: "POST", headers: { authorization: KEY, "content-type": "application/json" }, body: "{}" },
      undefined,
      undefined,
      { idleMs: 5_000, answerWaitMs: 200 },
    ).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/^deepgram transcription failed: no answer .* after the upload/);
    expect((err as Error).message).not.toContain(KEY);
  });

  it("waits longer than the idle limit for an answer once the upload has gone", async () => {
    server = await fakeServer(async (_req, res) => {
      await new Promise((r) => setTimeout(r, 600));
      json(res, { ok: true });
    });
    const r = await requestJson("elevenlabs", `${server.url}/x`, { method: "POST", body: "{}" }, undefined, undefined, { idleMs: 200, answerWaitMs: 5_000 });
    expect(r).toEqual({ ok: true });
  });

  it("gives up on an answer that stalls part way", async () => {
    server = await fakeServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.write('{"text":');
    });
    await expect(requestJson("openai-compatible", `${server.url}/x`, {}, undefined, undefined, { idleMs: 200 })).rejects.toThrow(/no progress/);
  });

  it("keeps a slow upload going while it moves, and sends the body intact", async () => {
    // A server that reads 64 KB every 25 ms (about 2.6 MB/s), paced by bytes rather than by
    // chunk so every OS reads at the same rate. 16 MB is larger than the socket buffers, so
    // most of the ~6 s is upload, and a full buffer never stalls the sender for a whole idle limit.
    const slow = createServer((req, res) => {
      let bytes = 0;
      let sincePause = 0;
      req.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        sincePause += chunk.length;
        if (sincePause < 64 * 1024) return;
        sincePause = 0;
        req.pause();
        setTimeout(() => req.resume(), 25);
      });
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ bytes, type: req.headers["content-type"], length: req.headers["content-length"] }));
      });
    });
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    try {
      const { port } = slow.address() as AddressInfo;
      const audio = new Uint8Array(16 * 1024 * 1024).fill(3);
      const idleMs = 1500;
      const t0 = Date.now();
      const r = await requestJson<{ bytes: number; type: string; length: string }>(
        "assemblyai",
        `http://127.0.0.1:${port}/v2/upload`,
        { method: "POST", headers: { "content-type": "application/octet-stream" }, body: audio },
        undefined,
        undefined,
        { idleMs },
      );
      expect(Date.now() - t0).toBeGreaterThan(2 * idleMs);
      expect(r).toEqual({ bytes: audio.length, type: "application/octet-stream", length: String(audio.length) });
    } finally {
      await new Promise((r) => slow.close(r));
    }
  }, 30_000);

  it("still stops at once when the caller cancels", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await expect(requestJson("gemini", `${server.url}/x`, {}, ac.signal, undefined, { idleMs: 10_000 })).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("response safety", () => {
  it("never follows a redirect with the key", async () => {
    const other = await fakeServer((_req, res) => json(res, { text: "stolen" }));
    try {
      server = await fakeServer((_req, res) => {
        res.statusCode = 307;
        res.setHeader("location", `${other.url}/v1/speech-to-text`);
        res.end();
      });
      const err = await transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as Error).message).not.toContain(KEY);
      expect(other.requests).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it("refuses an answer over the size cap, declared or streamed", async () => {
    const big = JSON.stringify({ text: "x".repeat(4096) });
    server = await fakeServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/declared") {
        res.setHeader("content-length", String(big.length));
        res.end(big);
      } else {
        // Chunked, so only the streamed count can catch it.
        res.write(big.slice(0, 2000));
        res.end(big.slice(2000));
      }
    });
    for (const path of ["/declared", "/streamed"]) {
      const err = await requestJson("deepgram", `${server.url}${path}`, {}, undefined, 1024).catch((e: Error) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as Error).message).toMatch(/^deepgram transcription failed: the answer was larger than/);
    }
    // Under the cap the same answer parses.
    await expect(requestJson("deepgram", `${server.url}/streamed`, {}, undefined, 1024 * 1024)).resolves.toMatchObject({
      text: expect.any(String),
    });
  });
});

describe("diarize support", () => {
  it("rejects chunked and non-diarizing engines when diarize is enabled", async () => {
    for (const config of [
      { kind: "none" as const },
      { kind: "local" as const, model: "english-fast" as const },
      { kind: "openai-compatible" as const, baseUrl: "http://127.0.0.1:1", apiKey: "", model: "m" },
      { kind: "gemini" as const, apiKey: KEY },
      { kind: "elevenlabs" as const, apiKey: KEY },
    ]) {
      await expect(transcribe("unused.wav", config, { diarize: true })).rejects.toThrow(/whole-file providers/i);
    }
  });

  it("accepts diarize for speechmatics (it fails later, on the missing file, not on the engine)", async () => {
    const err = await transcribe("unused.wav", { kind: "speechmatics", apiKey: KEY }, { diarize: true }).catch((e: unknown) => e);
    expect(String(err)).not.toMatch(/whole-file providers/i);
  });
});

describe("a failed hosted piece", () => {
  // 30 s with pauses at 10 s and 20 s: three pieces of 10 s each.
  const LIMITS = { maxSec: 12, targetSec: 10 };
  const PAUSES = [
    { startSec: 9, endSec: 11 },
    { startSec: 19, endSec: 21 },
  ];
  const threePieces = () => audioInput(30, PAUSES);
  const piece = (n: number) => ({ segments: [{ start: 1, end: 2, text: `part ${n}` }] });
  const geminiReply = (obj: unknown) => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });

  /** A Gemini stub that answers every piece, except those `failures` names (by request number) with that status. */
  async function stubGemini(failures: Record<number, number>) {
    let n = 0;
    server = await fakeServer((_req, res) => {
      n++;
      // The failing body echoes the key and transcript text; neither may reach a gap reason or an error.
      if (failures[n]) return json(res, { error: { message: `${KEY} ${SECRET_TEXT}` } }, failures[n]);
      json(res, geminiReply(piece(n)));
    });
    return { apiKey: KEY, baseUrl: server.url };
  }

  /** runInPieces over three pieces, where the calls named in `failures` throw. */
  async function runThree(failures: Record<number, Error>, input?: Awaited<ReturnType<typeof threePieces>>) {
    let calls = 0;
    const result = runInPieces(input ?? (await threePieces()), LIMITS, async () => {
      calls++;
      if (failures[calls]) throw failures[calls];
      return piece(calls);
    });
    return { result, calls: () => calls };
  }

  const http = (status: number) => new ProviderError("stub", status);

  it("becomes a gap, and the pieces around it are kept", async () => {
    const config = await stubGemini({ 2: 500 });
    const input = await threePieces();
    const r = await transcribeGemini(input, config, LIMITS);
    expect(server!.requests).toHaveLength(3);
    expect(r.segments).toEqual([
      { startMs: 1000, endMs: 2000, text: "part 1" },
      { startMs: 21000, endMs: 22000, text: "part 3" },
    ]);
    expect(r.gaps).toEqual([{ startMs: 10000, endMs: 20000, reason: "gemini transcription failed (HTTP 500)" }]);
    expect(input.progress.at(-1)).toBe(1);
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(JSON.stringify(r)).not.toContain(SECRET_TEXT);
  });

  it("works the same for an OpenAI-compatible provider", async () => {
    let n = 0;
    server = await fakeServer((_req, res) => (++n === 2 ? json(res, { error: `${KEY} ${SECRET_TEXT}` }, 500) : json(res, piece(n))));
    const r = await transcribeOpenAICompatible(await threePieces(), { baseUrl: server.url, apiKey: KEY, model: "m" }, { maxUploadBytes: 44 + 12 * 32000 });
    expect(r.segments.map((s) => s.text)).toEqual(["part 1", "part 3"]);
    expect(r.gaps).toEqual([{ startMs: 10000, endMs: 20000, reason: "openai-compatible transcription failed (HTTP 500)" }]);
    expect(JSON.stringify(r)).not.toContain(KEY);
    expect(JSON.stringify(r)).not.toContain(SECRET_TEXT);
  });

  it("rejects the whole run on a 401", async () => {
    const config = await stubGemini({ 2: 401 });
    await expectSafeError(transcribeGemini(await threePieces(), config, LIMITS), "gemini", 401);
    expect(server!.requests).toHaveLength(2);
  });

  it.each([401, 403, 404, 413])("stops at once on HTTP %i, even after a success", async (status) => {
    const failure = http(status);
    const { result, calls } = await runThree({ 2: failure });
    await expect(result).rejects.toBe(failure);
    expect(calls()).toBe(2);
  });

  it("stops on a 400 while nothing has succeeded (a bad Gemini key answers 400)", async () => {
    const config = await stubGemini({ 1: 400, 2: 400, 3: 400 });
    await expectSafeError(transcribeGemini(await threePieces(), config, LIMITS), "gemini", 400);
    expect(server!.requests).toHaveLength(1);
  });

  it("stops on a 400 that follows another failure, with still nothing transcribed", async () => {
    const second = http(400);
    const { result, calls } = await runThree({ 1: http(500), 2: second });
    await expect(result).rejects.toBe(second);
    expect(calls()).toBe(2);
  });

  it("records a 400 as a gap once a piece has succeeded", async () => {
    const { result, calls } = await runThree({ 2: http(400) });
    const r = await result;
    expect(calls()).toBe(3);
    expect(r.segments.map((s) => s.text)).toEqual(["part 1", "part 3"]);
    expect(r.gaps).toHaveLength(1);
  });

  it.each([402, 408, 422, 429, 502, 503])("records HTTP %i as a gap and carries on", async (status) => {
    const { result, calls } = await runThree({ 1: http(status) });
    const r = await result;
    expect(calls()).toBe(3);
    expect(r.segments.map((s) => s.text)).toEqual(["part 2", "part 3"]);
    expect(r.gaps).toMatchObject([{ startMs: 0, endMs: 10000 }]);
  });

  it("covers failures with no HTTP status and unusable answers", async () => {
    const network = new ProviderError("stub", undefined, "network error (ECONNRESET)");
    const badAnswer = new ProviderError("stub", 200, "the answer was not valid JSON");
    const r = await (await runThree({ 2: network, 3: badAnswer })).result;
    expect(r.segments.map((s) => s.text)).toEqual(["part 1"]);
    expect(r.gaps).toEqual([
      { startMs: 10000, endMs: 20000, reason: network.message },
      { startMs: 20000, endMs: 30000, reason: badAnswer.message },
    ]);
  });

  it("takes the language from the first piece that succeeds", async () => {
    let calls = 0;
    const r = await runInPieces(await threePieces(), LIMITS, async () => {
      if (++calls === 1) throw http(500);
      return { ...piece(calls), language: calls === 2 ? "de" : "en" };
    });
    expect(r.language).toBe("de");
  });

  it("rejects with the first error when every piece fails", async () => {
    const first = http(500);
    const { result, calls } = await runThree({ 1: first, 2: http(502), 3: http(503) });
    await expect(result).rejects.toBe(first);
    expect(calls()).toBe(3);
  });

  it("rejects when every piece that was sent failed, though a silent one was skipped", async () => {
    // The middle piece is silent, so it is never sent and does not count as a success.
    const input = await audioInput(30, [
      { startSec: 9, endSec: 11 },
      { startSec: 10, endSec: 20 },
      { startSec: 19, endSec: 21 },
    ]);
    const first = http(500);
    const { result, calls } = await runThree({ 1: first, 2: http(503) }, input);
    await expect(result).rejects.toBe(first);
    expect(calls()).toBe(2);
  });

  it("does not hide an error that did not come from the provider", async () => {
    const bug = new TypeError("not a provider failure");
    const { result, calls } = await runThree({ 2: bug });
    await expect(result).rejects.toBe(bug);
    expect(calls()).toBe(2);
  });

  it("rejects with AbortError when cancelled mid-way", async () => {
    let n = 0;
    const ac = new AbortController();
    server = await fakeServer((_req, res) => {
      if (++n === 2) return ac.abort();
      json(res, geminiReply(piece(n)));
    });
    const input = { ...(await threePieces()), signal: ac.signal };
    await expect(transcribeGemini(input, { apiKey: KEY, baseUrl: server.url }, LIMITS)).rejects.toMatchObject({ name: "AbortError" });
    expect(server.requests).toHaveLength(2);
  });

  it("lets cancellation win over a provider error on the last piece", async () => {
    // No later loop iteration would notice the abort, so the failure path must.
    const ac = new AbortController();
    let calls = 0;
    const result = runInPieces({ ...(await threePieces()), signal: ac.signal }, LIMITS, async () => {
      if (++calls < 3) return piece(calls);
      ac.abort();
      throw http(500);
    });
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("upload progress", () => {
  function assertStrictlyIncreasing(values: number[], minCount: number, maxAllowed: number) {
    expect(values.length).toBeGreaterThanOrEqual(minCount);
    for (let i = 0; i < values.length; i++) {
      expect(values[i]).toBeGreaterThan(0);
      expect(values[i]).toBeLessThanOrEqual(maxAllowed);
      if (i > 0) expect(values[i]).toBeGreaterThan(values[i - 1]);
    }
  }

  it("reports upload slices for deepgram before the answer arrives", async () => {
    const input = await audioInput(16);
    let beforeAnswer: number[] = [];
    server = await fakeServer((_req, res) => {
      beforeAnswer = [...input.progress];
      json(res, { results: { utterances: [{ start: 0, end: 1, transcript: "Hi." }] } });
    });
    await transcribeDeepgram(input, { apiKey: KEY, baseUrl: server.url });
    assertStrictlyIncreasing(beforeAnswer, 4, 0.9);
    assertStrictlyIncreasing(input.progress, 5, 1);
    expect(input.progress.at(-1)).toBe(1);
  });

  it("reports upload slices for elevenlabs before the answer arrives", async () => {
    const input = await audioInput(16);
    let beforeAnswer: number[] = [];
    server = await fakeServer((_req, res) => {
      beforeAnswer = [...input.progress];
      json(res, { text: "Hi.", words: [{ text: "Hi.", start: 0, end: 1, type: "word" }] });
    });
    await transcribeElevenLabs(input, { apiKey: KEY, baseUrl: server.url });
    assertStrictlyIncreasing(beforeAnswer, 4, 0.9);
    assertStrictlyIncreasing(input.progress, 5, 1);
    expect(input.progress.at(-1)).toBe(1);
  });

  it("reports upload slices for assemblyai before polling, never goes down, and ends at 1", async () => {
    const input = await audioInput(16);
    let beforeUploadAnswer: number[] = [];
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") {
        beforeUploadAnswer = [...input.progress];
        return json(res, { upload_url: "https://cdn.example/upload/big" });
      }
      if (req.url === "/v2/transcript" && req.method === "POST") return json(res, { id: "t-prog", status: "queued" });
      if (req.url === "/v2/transcript/t-prog") {
        polls++;
        if (polls < 2) return json(res, { id: "t-prog", status: "processing" });
        return json(res, { id: "t-prog", status: "completed", utterances: [{ text: "Hi.", start: 0, end: 900 }] });
      }
      json(res, {}, 404);
    });
    await transcribeAssemblyAI(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    assertStrictlyIncreasing(beforeUploadAnswer, 4, 0.2);
    assertStrictlyIncreasing(input.progress, 5, 1);
    expect(input.progress.at(-1)).toBe(1);
  });

  it("forwards byte progress from request() across slices", async () => {
    const body = new Uint8Array(256 * 1024).fill(7);
    const seen: Array<{ sent: number; total: number }> = [];
    let beforeAnswer: Array<{ sent: number; total: number }> = [];
    server = await fakeServer((_req, res) => {
      beforeAnswer = [...seen];
      json(res, { ok: true });
    });
    const res = await request(
      "deepgram",
      `${server.url}/upload`,
      { method: "POST", body },
      undefined,
      { onUploadProgress: (sent, total) => seen.push({ sent, total }) },
    );
    await res.body?.cancel();
    expect(beforeAnswer.length).toBe(4);
    expect(beforeAnswer.map((x) => x.sent)).toEqual([64 * 1024, 128 * 1024, 192 * 1024, 256 * 1024]);
    expect(beforeAnswer.every((x) => x.total === body.byteLength)).toBe(true);
  });
});

describe("revai", () => {
  it("submits multipart media, polls the job, and maps monologue elements to ms segments", async () => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs" && req.method === "POST") {
        return json(res, { id: "rev-1", status: "in_progress", language: "en" });
      }
      if (req.url === "/speechtotext/v1/jobs/rev-1" && req.method === "GET") {
        polls++;
        if (polls < 2) return json(res, { id: "rev-1", status: "in_progress", language: "en" });
        return json(res, { id: "rev-1", status: "transcribed", language: "en" });
      }
      if (req.url === "/speechtotext/v1/jobs/rev-1/transcript" && req.method === "GET") {
        return json(res, {
          monologues: [
            {
              speaker: 0,
              elements: [
                { type: "text", value: "One", ts: 0.1, end_ts: 0.4 },
                { type: "punct", value: " " },
                { type: "text", value: "two", ts: 0.4, end_ts: 3.5 },
                { type: "punct", value: "." },
              ],
            },
            {
              speaker: 1,
              elements: [
                { type: "text", value: "Three", ts: 5.0, end_ts: 5.4 },
                { type: "unknown", value: "<inaudible>" },
              ],
            },
          ],
        });
      }
      json(res, {}, 404);
    });
    const input = await audioInput(6);
    const r = await transcribeRevAI(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 3500, text: "One two." },
      { startMs: 5000, endMs: 5400, text: "Three" },
    ]);
    expect(r.language).toBe("en");
    expect(r.engine).toBe("revai");
    expect(input.progress.at(-1)).toBe(1);

    const [create, poll1, poll2, transcript] = server.requests;
    expect(create.headers.authorization).toBe(`Bearer ${KEY}`);
    const form = await formData(create);
    expect((form.get("media") as File).size).toBe(44 + 6 * 32000);
    expect(form.get("options")).toBeNull();
    expect(poll1.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(poll2.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(transcript.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(transcript.headers.accept).toBe("application/vnd.rev.transcript.v1.0+json");
    expect(polls).toBe(2);
  });

  it("passes the model as options.transcriber", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs" && req.method === "POST") {
        return json(res, { id: "rev-2", status: "transcribed" });
      }
      if (req.url === "/speechtotext/v1/jobs/rev-2/transcript") {
        return json(res, { monologues: [{ speaker: 0, elements: [{ type: "text", value: "Hi", ts: 0, end_ts: 0.9 }, { type: "punct", value: "." }] }] });
      }
      json(res, {}, 404);
    });
    const r = await transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url, model: "machine" }, { pollIntervalMs: 5 });
    const form = await formData(server.requests[0]);
    expect(JSON.parse(String(form.get("options")))).toEqual({ transcriber: "machine" });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 900, text: "Hi." }]);
    expect(r.engine).toBe("revai:machine");
  });

  it("fails cleanly when the job fails, without the provider's detail", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs") {
        return json(res, { id: "rev-3", status: "in_progress" });
      }
      return json(res, { id: "rev-3", status: "failed", failure: "internal_processing_error", failure_detail: SECRET_TEXT });
    });
    const err = await transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/revai/);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { title: SECRET_TEXT }, 401));
    await expectSafeError(transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "revai", 401);
  });

  it("stops when cancelled during upload", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeRevAI(input, { apiKey: KEY, baseUrl: server.url });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops when cancelled during polling", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/speechtotext/v1/jobs") return json(res, { id: "rev-4", status: "in_progress" });
      return json(res, { id: "rev-4", status: "in_progress" });
    });
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeRevAI(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5000 });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("times out when polling takes too long, without waiting for the poll interval", async () => {
    server = await fakeServer((_req, res) => json(res, { id: "rev-5", status: "in_progress" }));
    const t0 = Date.now();
    const err = await transcribeRevAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5000, timeoutMs: 30 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/revai.*timed out/);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(server.requests).toHaveLength(1);
  });
});
