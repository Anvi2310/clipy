/**
 * Speechmatics batch API (`/v2/jobs`): upload the audio, poll the job until it
 * is done, read the `json-v2` transcript, and group its words into segments.
 * The job is deleted afterwards so the audio does not stay with the provider.
 */
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { throwIfAborted } from "../audio.js";
import { groupWordsIntoSegments, toTimeline, type TimedWord } from "../chunking.js";
import { uploadProgress, type AudioInput, type EngineOutput } from "./common.js";
import { joinUrl, ProviderError, request, requestJson, sleep } from "./http.js";

export const SPEECHMATICS_BASE_URL = "https://eu1.asr.api.speechmatics.com/v2";

/** Models that pick the language themselves; they reject `language: "auto"` and want `multi`. */
const MULTILINGUAL_MODELS = new Set(["melia-1", "oak-1"]);

/** Speechmatics labels words from a speaker it could not place `UU`. */
const UNKNOWN_SPEAKER = "UU";

const Created = z.object({ id: z.string().min(1) }).passthrough();
/** `GET /jobs/{id}` answers `{ job: { status } }`; a bare `{ status }` is accepted too. */
const JobInfo = z
  .object({ job: z.object({ status: z.string() }).passthrough().optional(), status: z.string().optional() })
  .passthrough()
  .transform((v) => v.job?.status ?? v.status)
  .pipe(z.string());

const Alternative = z
  .object({
    content: z.string(),
    language: z.string().nullish(),
    speaker: z.string().nullish(),
  })
  .passthrough();

const Result = z
  .object({
    type: z.string(),
    start_time: z.number().nullish(),
    end_time: z.number().nullish(),
    attaches_to: z.string().nullish(),
    alternatives: z.array(Alternative).nullish(),
  })
  .passthrough();

const Transcript = z
  .object({
    metadata: z
      .object({
        transcription_config: z.object({ language: z.string().nullish() }).passthrough().nullish(),
        language_pack_info: z.object({ word_delimiter: z.string().nullish() }).passthrough().nullish(),
      })
      .passthrough()
      .nullish(),
    results: z.array(Result),
  })
  .passthrough();

export interface SpeechmaticsLimits {
  pollIntervalMs?: number;
  /** Give up after this long; long recordings take a while to process. */
  timeoutMs?: number;
}

/** The job config sent with the audio. */
export function speechmaticsJobConfig(model: string | undefined, diarize: boolean | undefined): Record<string, unknown> {
  const multilingual = model !== undefined && MULTILINGUAL_MODELS.has(model);
  const transcription: Record<string, unknown> = { language: multilingual ? "multi" : "auto" };
  if (model) transcription.operating_point = model;
  if (diarize) transcription.diarization = "speaker";
  const config: Record<string, unknown> = { type: "transcription", transcription_config: transcription };
  // With `auto`, a job is rejected when no language is identified with enough
  // confidence, which a short or noisy recording can easily cause. Take the
  // best guess instead.
  if (!multilingual) config.language_identification_config = { low_confidence_action: "allow" };
  return config;
}

/**
 * The json-v2 results as timed words. Punctuation is attached the way
 * `attaches_to` says: to the word before it (the usual case), to the word after
 * it, to both (a hyphen joins its neighbours into one word), or to neither.
 */
function extractWords(results: z.infer<typeof Result>[], diarize: boolean | undefined): { words: TimedWord[]; language?: string } {
  const words: TimedWord[] = [];
  const languages = new Map<string, number>();
  let prefix = "";
  let joinNext = false;
  for (const r of results) {
    const alt = r.alternatives?.[0];
    const text = alt?.content ?? "";
    const timed = typeof r.start_time === "number" && typeof r.end_time === "number" && Number.isFinite(r.start_time) && Number.isFinite(r.end_time);
    const previous = words[words.length - 1];
    if (r.type === "word") {
      if (!text.trim() || !timed) continue;
      const start = Math.max(0, r.start_time as number);
      const end = Math.max(r.end_time as number, start);
      if (alt?.language) languages.set(alt.language, (languages.get(alt.language) ?? 0) + 1);
      if (joinNext && previous) {
        previous.text += prefix + text;
        previous.end = Math.max(previous.end, end);
      } else {
        const speaker = alt?.speaker && alt.speaker !== UNKNOWN_SPEAKER ? alt.speaker.trim() : "";
        words.push({ start, end, text: prefix + text, ...(diarize && speaker ? { speaker } : {}) });
      }
      prefix = "";
      joinNext = false;
    } else if (r.type === "punctuation" && text) {
      const side = r.attaches_to ?? "previous";
      if (side === "previous" && previous) previous.text += text;
      else if (side === "both" && previous) {
        previous.text += text;
        joinNext = true;
      } else if (side === "none" && timed) {
        words.push({ start: Math.max(0, r.start_time as number), end: Math.max(r.end_time as number, r.start_time as number), text });
      } else if (side !== "previous") {
        prefix += text;
      }
    }
  }
  let language: string | undefined;
  let best = 0;
  for (const [code, count] of languages) {
    if (count > best) {
      language = code;
      best = count;
    }
  }
  return { words, language };
}

/** Best effort: the answer is not waited for on a failure path, and a failed delete never fails the run. */
function deleteJob(base: string, auth: Record<string, string>, id: string): Promise<void> {
  return request(
    "speechmatics",
    joinUrl(base, `jobs/${encodeURIComponent(id)}?force=true`),
    { method: "DELETE", headers: auth },
    undefined,
    { idleMs: 10_000, answerWaitMs: 10_000 },
  ).then(
    (res) => void res.body?.cancel().catch(() => undefined),
    () => undefined,
  );
}

export async function transcribeSpeechmatics(
  input: AudioInput,
  config: { apiKey: string; model?: string; baseUrl?: string; diarize?: boolean },
  limits: SpeechmaticsLimits = {},
): Promise<EngineOutput> {
  const provider = "speechmatics";
  const base = config.baseUrl || SPEECHMATICS_BASE_URL;
  const model = config.model?.trim() || undefined;
  const auth = { Authorization: `Bearer ${config.apiKey}` };
  const pollMs = limits.pollIntervalMs ?? 3000;
  const timeoutMs = limits.timeoutMs ?? 60 * 60 * 1000;
  let reported = 0;
  const report = (fraction: number) => {
    if (fraction > reported) {
      reported = fraction;
      input.onProgress?.(fraction);
    }
  };

  throwIfAborted(input.signal);
  const audio = await readFile(input.wavPath);
  const form = new FormData();
  form.append("config", JSON.stringify(speechmaticsJobConfig(model, config.diarize)));
  form.append("data_file", new Blob([new Uint8Array(audio)], { type: "audio/wav" }), "audio.wav");
  const created = Created.safeParse(
    await requestJson(
      provider,
      joinUrl(base, "jobs/"),
      { method: "POST", headers: auth, body: form },
      input.signal,
      undefined,
      { onUploadProgress: uploadProgress(input.onProgress ? report : undefined, 0.2) },
    ),
  );
  if (!created.success) throw new ProviderError(provider, 200, "unexpected answer shape");
  const id = created.data.id;
  report(0.2);

  const started = Date.now();
  const deadline = new AbortController();
  const timeoutError = new ProviderError(provider, undefined, "timed out waiting for the transcript");
  const pollSignal = input.signal ? AbortSignal.any([input.signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(timeoutError), timeoutMs);
  let transcript: z.infer<typeof Transcript>;
  try {
    const jobUrl = joinUrl(base, `jobs/${encodeURIComponent(id)}`);
    for (;;) {
      await sleep(pollMs, pollSignal);
      const info = JobInfo.safeParse(await requestJson(provider, jobUrl, { headers: auth }, pollSignal));
      if (!info.success) throw new ProviderError(provider, 200, "unexpected answer shape");
      const status = info.data;
      if (status === "done") break;
      if (status === "rejected") throw new ProviderError(provider, undefined, "the provider rejected this audio");
      if (status === "deleted" || status === "expired" || status === "failed") {
        throw new ProviderError(provider, undefined, "the job ended before it finished");
      }
      report(Math.min(0.95, 0.2 + (Date.now() - started) / Math.max(60_000, input.info.durationSec * 300)));
    }
    const parsed = Transcript.safeParse(
      await requestJson(provider, joinUrl(base, `jobs/${encodeURIComponent(id)}/transcript?format=json-v2`), { headers: auth }, pollSignal),
    );
    if (!parsed.success) throw new ProviderError(provider, 200, "unexpected answer shape");
    transcript = parsed.data;
  } catch (err) {
    // The audio is not needed any more, and a job still running would be billed.
    void deleteJob(base, auth, id);
    if (pollSignal.reason === timeoutError) throw timeoutError;
    throw err;
  } finally {
    clearTimeout(timer);
  }
  await deleteJob(base, auth, id);

  const { words, language } = extractWords(transcript.results, config.diarize);
  const delimiter = transcript.metadata?.language_pack_info?.word_delimiter;
  const configured = transcript.metadata?.transcription_config?.language;
  report(1);
  return {
    segments: toTimeline(groupWordsIntoSegments(words, delimiter ?? " "), input.info.durationSec),
    language: language ?? (configured && configured !== "auto" && configured !== "multi" ? configured : undefined),
    engine: `speechmatics${model ? `:${model}` : ""}`,
    gaps: [],
  };
}
