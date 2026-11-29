import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderError } from "../src/providers/http.js";
import { speechmaticsJobConfig, transcribeSpeechmatics } from "../src/providers/speechmatics.js";
import { audioInput, fakeServer, formData, json, type FakeServer } from "./helpers.js";

const KEY = "fake-test-key-SECRETKEY-123";
const SECRET_TEXT = "the-secret-transcript-words";

let server: FakeServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

const word = (content: string, start: number, end: number, extra: Record<string, unknown> = {}) => ({
  type: "word",
  start_time: start,
  end_time: end,
  alternatives: [{ content, confidence: 0.99, language: "en", speaker: "UU", ...extra }],
});

const punct = (content: string, at: number, attachesTo?: string) => ({
  type: "punctuation",
  start_time: at,
  end_time: at,
  ...(attachesTo ? { attaches_to: attachesTo } : {}),
  is_eos: content === ".",
  alternatives: [{ content, confidence: 1, language: "en", speaker: "UU" }],
});

interface ServerOptions {
  /** Polls that answer `running` before the job reaches `status`. */
  runs?: number;
  status?: string;
  deleteStatus?: number;
}

/** A Speechmatics stand-in that serves one job, `sm-1`, and answers its transcript with `transcript`. */
async function speechmaticsServer(transcript: unknown, opts: ServerOptions = {}) {
  let polls = 0;
  const started = await fakeServer((req, res) => {
    if (req.url === "/jobs/" && req.method === "POST") return json(res, { id: "sm-1" }, 201);
    if (req.url === "/jobs/sm-1" && req.method === "GET") {
      polls++;
      const finished = polls > (opts.runs ?? 1);
      // The job's own error text must never reach an error message.
      return json(res, { job: { id: "sm-1", status: finished ? (opts.status ?? "done") : "running", errors: [{ message: SECRET_TEXT }] } });
    }
    if (req.url === "/jobs/sm-1/transcript?format=json-v2" && req.method === "GET") return json(res, transcript);
    if (req.url === "/jobs/sm-1?force=true" && req.method === "DELETE") return json(res, { job: { id: "sm-1", status: "deleted" } }, opts.deleteStatus ?? 200);
    json(res, {}, 404);
  });
  server = started;
  return { url: started.url, polls: () => polls, requests: started.requests };
}

const wasDeleted = () => server!.requests.some((r) => r.method === "DELETE");
const run = async (url: string, seconds = 2, config: { model?: string; diarize?: boolean } = {}) =>
  transcribeSpeechmatics(await audioInput(seconds), { apiKey: KEY, baseUrl: url, ...config }, { pollIntervalMs: 5 });

describe("speechmatics", () => {
  it("uploads the config and audio, polls the job, and maps json-v2 words to ms segments", async () => {
    const sm = await speechmaticsServer({
      format: "2.9",
      metadata: { transcription_config: { language: "auto" } },
      results: [word("Hello", 0.1, 0.4), punct(",", 0.4, "previous"), word("world", 0.5, 0.9), punct(".", 0.9), word("Next", 5.0, 5.4)],
    });
    const input = await audioInput(6);
    const r = await transcribeSpeechmatics(input, { apiKey: KEY, baseUrl: sm.url }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 900, text: "Hello, world." },
      { startMs: 5000, endMs: 5400, text: "Next" },
    ]);
    expect(r.language).toBe("en");
    expect(r.engine).toBe("speechmatics");
    expect(input.progress.at(-1)).toBe(1);
    expect(sm.polls()).toBe(2);

    const [create, ...rest] = sm.requests;
    expect(create.headers.authorization).toBe(`Bearer ${KEY}`);
    const form = await formData(create);
    expect(JSON.parse(String(form.get("config")))).toEqual({
      type: "transcription",
      transcription_config: { language: "auto" },
      language_identification_config: { low_confidence_action: "allow" },
    });
    const file = form.get("data_file") as File;
    expect(file.name).toBe("audio.wav");
    expect(file.size).toBe(44 + 6 * 32000);
    expect(rest.map((q) => `${q.method} ${q.url}`)).toEqual([
      "GET /jobs/sm-1",
      "GET /jobs/sm-1",
      "GET /jobs/sm-1/transcript?format=json-v2",
      "DELETE /jobs/sm-1?force=true",
    ]);
    for (const q of rest) expect(q.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("sends the model as operating_point and labels speakers only when diarize is on", async () => {
    const results = [word("Hi", 0, 0.5, { speaker: "S1" }), punct(".", 0.5), word("Hello", 1, 1.5, { speaker: "S2" }), word("again", 1.5, 2, { speaker: "UU" })];
    const sm = await speechmaticsServer({ results });
    const r = await run(sm.url, 3, { model: "enhanced", diarize: true });
    const config = JSON.parse(String((await formData(sm.requests[0])).get("config")));
    expect(config.transcription_config).toEqual({ language: "auto", operating_point: "enhanced", diarization: "speaker" });
    expect(r.engine).toBe("speechmatics:enhanced");
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 500, text: "Hi.", speaker: "S1" },
      { startMs: 1000, endMs: 2000, text: "Hello again", speaker: "S2" },
    ]);

    await server!.close();
    const again = await speechmaticsServer({ results });
    const plain = await run(again.url, 3);
    expect(JSON.parse(String((await formData(again.requests[0])).get("config"))).transcription_config).toEqual({ language: "auto" });
    expect(plain.segments.every((s) => s.speaker === undefined)).toBe(true);
  });

  it("asks the models that detect the language themselves for `multi`, which is what they accept", () => {
    expect(speechmaticsJobConfig("oak-1", false)).toEqual({
      type: "transcription",
      transcription_config: { language: "multi", operating_point: "oak-1" },
    });
    expect(speechmaticsJobConfig("melia-1", true)).toMatchObject({ transcription_config: { language: "multi", diarization: "speaker" } });
    expect(speechmaticsJobConfig("standard", false)).toMatchObject({ transcription_config: { language: "auto" } });
  });

  it("attaches punctuation the way attaches_to says", async () => {
    const sm = await speechmaticsServer({
      results: [
        word("Where", 0, 0.3),
        punct("?", 0.3, "previous"),
        punct("¿", 0.4, "next"),
        word("well", 0.5, 0.7),
        punct("-", 0.7, "both"),
        word("known", 0.7, 1.1),
        punct("...", 1.1),
      ],
    });
    const r = await run(sm.url);
    expect(r.segments).toEqual([{ startMs: 0, endMs: 1100, text: "Where? ¿well-known..." }]);
  });

  it("reports the language most words were in, else the one configured", async () => {
    const mixed = await speechmaticsServer({
      results: [word("a", 0, 0.5, { language: "de" }), word("b", 0.5, 1, { language: "de" }), word("c", 1, 1.5, { language: "en" })],
    });
    expect((await run(mixed.url)).language).toBe("de");
    await server!.close();

    const unlabelled = (language: string) => ({ metadata: { transcription_config: { language } }, results: [{ ...word("a", 0, 0.5), alternatives: [{ content: "a" }] }] });
    const fixed = await speechmaticsServer(unlabelled("fr"));
    expect((await run(fixed.url)).language).toBe("fr");
    await server!.close();

    const auto = await speechmaticsServer(unlabelled("auto"));
    expect((await run(auto.url)).language).toBeUndefined();
  });

  it("joins words with the language pack's delimiter", async () => {
    const sm = await speechmaticsServer({
      metadata: { language_pack_info: { word_delimiter: "" } },
      results: [word("你好", 0, 0.5, { language: "cmn" }), word("世界", 0.5, 1, { language: "cmn" })],
    });
    expect((await run(sm.url)).segments).toEqual([{ startMs: 0, endMs: 1000, text: "你好世界" }]);
  });

  it("skips results with no usable time or text", async () => {
    const sm = await speechmaticsServer({
      results: [
        word("ok", 0, 0.5),
        { type: "word", alternatives: [{ content: "untimed" }] },
        word("  ", 0.6, 0.7),
        { type: "entity", start_time: 0.8, end_time: 0.9, alternatives: [{ content: "ignored" }] },
        word("fine", 1, 1.4),
      ],
    });
    expect((await run(sm.url)).segments).toEqual([{ startMs: 0, endMs: 1400, text: "ok fine" }]);
  });

  it("keeps polling on a status it does not know", async () => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.method === "POST") return json(res, { id: "sm-1" }, 201);
      if (req.url === "/jobs/sm-1" && req.method === "GET") return json(res, { job: { status: ++polls < 3 ? "queued" : "done" } });
      if (req.url?.startsWith("/jobs/sm-1/transcript")) return json(res, { results: [word("late", 0, 0.5)] });
      json(res, {});
    });
    expect((await run(server.url, 1)).segments).toEqual([{ startMs: 0, endMs: 500, text: "late" }]);
    expect(polls).toBe(3);
  });

  it("fails cleanly when the job is rejected, without the provider's detail, and deletes it", async () => {
    const sm = await speechmaticsServer({}, { status: "rejected" });
    const err = await run(sm.url, 1).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/speechmatics.*rejected/);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
    expect((err as Error).message).not.toContain(KEY);
    await vi.waitFor(() => expect(wasDeleted()).toBe(true));
  });

  it("fails when the job was deleted or expired before it finished", async () => {
    for (const status of ["deleted", "expired"]) {
      const sm = await speechmaticsServer({}, { status });
      const err = await run(sm.url, 1).catch((e: Error) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as Error).message).toMatch(/speechmatics.*ended before it finished/);
      await server!.close();
    }
  });

  it("returns the transcript even when deleting the job fails", async () => {
    const sm = await speechmaticsServer({ results: [word("kept", 0, 0.5)] }, { deleteStatus: 500 });
    expect((await run(sm.url, 1)).segments).toEqual([{ startMs: 0, endMs: 500, text: "kept" }]);
    expect(wasDeleted()).toBe(true);
  });

  it("reports HTTP errors without the key or the body", async () => {
    server = await fakeServer((_req, res) => json(res, { error: `bad key ${KEY} ${SECRET_TEXT}` }, 401));
    const err = await run(server.url, 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(401);
    expect((err as Error).message).toContain("speechmatics");
    expect((err as Error).message).not.toContain(KEY);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
  });

  it("reports answers it cannot read", async () => {
    server = await fakeServer((_req, res) => json(res, { unexpected: SECRET_TEXT }, 201));
    const created = await run(server.url, 1).catch((e: Error) => e);
    expect(created).toBeInstanceOf(ProviderError);
    expect((created as Error).message).toMatch(/speechmatics.*unexpected answer shape/);
    expect((created as Error).message).not.toContain(SECRET_TEXT);
    await server.close();

    const sm = await speechmaticsServer({ nope: SECRET_TEXT });
    const transcript = await run(sm.url, 1).catch((e: Error) => e);
    expect((transcript as Error).message).toMatch(/speechmatics.*unexpected answer shape/);
    expect((transcript as Error).message).not.toContain(SECRET_TEXT);
  });

  it("stops when cancelled during upload", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeSpeechmatics(input, { apiKey: KEY, baseUrl: server.url });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops when cancelled during polling, and deletes the job it started", async () => {
    server = await fakeServer((req, res) => {
      if (req.method === "POST") return json(res, { id: "sm-1" }, 201);
      if (req.method === "DELETE") return json(res, {});
      json(res, { job: { status: "running" } });
    });
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeSpeechmatics(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5000 });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(wasDeleted()).toBe(true));
  });

  it("times out when polling takes too long, without waiting for the poll interval", async () => {
    server = await fakeServer((req, res) => (req.method === "POST" ? json(res, { id: "sm-1" }, 201) : json(res, { job: { status: "running" } })));
    const t0 = Date.now();
    const err = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5000, timeoutMs: 30 }).catch(
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/speechmatics.*timed out/);
    expect(Date.now() - t0).toBeLessThan(1000);
    await vi.waitFor(() => expect(wasDeleted()).toBe(true));
  });
});
