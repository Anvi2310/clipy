import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, configPath, explainConfig, loadConfig, presetProvider, saveConfig, type ModelPreset } from "../src/index.js";

let dir: string;
let file: string;
/** An env that points only at the temp config file, so the real one is never read. */
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "clipy-local-config-"));
  file = join(dir, "nested", "config.json");
  env = { CLIPY_LOCAL_CONFIG: file };
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(value: unknown) {
  saveConfig({}, env); // creates the directory
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

function errorOf(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("expected a ConfigError");
}

describe("configPath", () => {
  it("uses XDG_CONFIG_HOME on Linux, else ~/.config", () => {
    expect(configPath({ HOME: "/home/ana", XDG_CONFIG_HOME: "/xdg" }, "linux")).toBe("/xdg/clipy-local/config.json");
    expect(configPath({ HOME: "/home/ana" }, "linux")).toBe("/home/ana/.config/clipy-local/config.json");
    // The XDG spec says to ignore a relative value.
    expect(configPath({ HOME: "/home/ana", XDG_CONFIG_HOME: "rel" }, "linux")).toBe("/home/ana/.config/clipy-local/config.json");
  });

  it("uses Application Support on macOS", () => {
    expect(configPath({ HOME: "/Users/ana", XDG_CONFIG_HOME: "/xdg" }, "darwin")).toBe(
      "/Users/ana/Library/Application Support/clipy-local/config.json",
    );
  });

  it("uses %APPDATA% on Windows", () => {
    expect(configPath({ APPDATA: "C:\\Users\\ana\\AppData\\Roaming" }, "win32")).toBe(
      "C:\\Users\\ana\\AppData\\Roaming\\clipy-local\\config.json",
    );
    expect(configPath({ USERPROFILE: "C:\\Users\\ana" }, "win32")).toBe(
      "C:\\Users\\ana\\AppData\\Roaming\\clipy-local\\config.json",
    );
  });

  it("lets CLIPY_LOCAL_CONFIG override every platform", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(configPath({ HOME: "/h", APPDATA: "C:\\a", CLIPY_LOCAL_CONFIG: "/tmp/c.json" }, platform)).toBe("/tmp/c.json");
    }
  });
});

describe("loadConfig defaults", () => {
  it("gives rules only and local English transcription when there is no file", () => {
    expect(loadConfig(env)).toEqual({
      model: null,
      modelPreset: null,
      transcription: { kind: "local", model: "english-fast" },
      telemetry: false,
    });
  });

  it("keeps telemetry off whatever the file says", () => {
    writeConfig({ telemetry: true });
    expect(loadConfig(env).telemetry).toBe(false);
  });
});

describe("presets", () => {
  const cases: Array<[ModelPreset, string, string]> = [
    ["openrouter", "https://openrouter.ai/api/v1", "google/gemini-3.1-flash-lite"],
    ["openai", "https://api.openai.com/v1", "gpt-4.1-mini"],
    ["gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-flash"],
    ["groq", "https://api.groq.com/openai/v1", "llama-3.3-70b-versatile"],
  ];
  it.each(cases)("%s has its base URL and default model", (preset, baseUrl, model) => {
    expect(presetProvider(preset, "k")).toMatchObject({ baseUrl, model, apiKey: "k" });
    expect(presetProvider(preset, "k", "other/model").model).toBe("other/model");
  });

  it("sends OpenRouter's attribution headers", () => {
    expect(presetProvider("openrouter", "k").headers).toEqual({ "HTTP-Referer": "https://clipy.online", "X-Title": "Clipy" });
    expect(presetProvider("openai", "k").headers).toBeUndefined();
  });

  it("runs Ollama and LM Studio locally with no key, but needs a model", () => {
    expect(presetProvider("ollama", undefined, "llama3.2")).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "llama3.2" });
    expect(presetProvider("lmstudio", undefined, "qwen")).toEqual({ baseUrl: "http://127.0.0.1:1234/v1", model: "qwen" });
    expect(errorOf(() => presetProvider("ollama")).message).toMatch(/Ollama needs a model name.*CLIPY_MODEL/);
    expect(errorOf(() => presetProvider("lmstudio")).message).toMatch(/LM Studio needs a model name/);
  });

  it("needs a key for hosted providers and a URL for custom", () => {
    expect(errorOf(() => presetProvider("openai")).message).toMatch(/OpenAI needs an API key.*CLIPY_MODEL_API_KEY/);
    expect(errorOf(() => presetProvider("custom", undefined, "m")).message).toMatch(/needs a base URL/);
    expect(presetProvider("custom", undefined, "m", "http://box:8080/v1")).toEqual({ baseUrl: "http://box:8080/v1", model: "m" });
  });

  it("reports a missing Ollama model from the file with the file's path", () => {
    writeConfig({ model: { preset: "ollama" } });
    const error = errorOf(() => loadConfig(env));
    expect(error.message).toMatch(/Ollama needs a model name/);
    expect(error.message).toContain(file);
  });
});

describe("env vars override the file", () => {
  beforeEach(() => {
    saveConfig(
      {
        model: { preset: "openai", apiKey: "sk-file", model: "gpt-file" },
        transcription: { kind: "deepgram", apiKey: "dg-file" },
      },
      env,
    );
  });

  it("uses the file when no env var is set", () => {
    const config = loadConfig(env);
    expect(config.modelPreset).toBe("openai");
    expect(config.model).toEqual({ baseUrl: "https://api.openai.com/v1", apiKey: "sk-file", model: "gpt-file" });
    expect(config.transcription).toEqual({ kind: "deepgram", apiKey: "dg-file" });
  });

  it("overrides single fields for the same provider", () => {
    const config = loadConfig({ ...env, CLIPY_MODEL: "gpt-env", CLIPY_MODEL_API_KEY: "sk-env", CLIPY_TRANSCRIBE_MODEL: "nova-3" });
    expect(config.model).toMatchObject({ apiKey: "sk-env", model: "gpt-env" });
    expect(config.transcription).toEqual({ kind: "deepgram", apiKey: "dg-file", model: "nova-3" });
  });

  it("ignores empty env vars", () => {
    expect(loadConfig({ ...env, CLIPY_MODEL: "", CLIPY_MODEL_PROVIDER: "  " }).model?.model).toBe("gpt-file");
  });

  it("never sends the saved key to another provider", () => {
    expect(errorOf(() => loadConfig({ ...env, CLIPY_MODEL_PROVIDER: "groq" })).message).toMatch(/Groq needs an API key/);
    const groq = loadConfig({ ...env, CLIPY_MODEL_PROVIDER: "groq", CLIPY_MODEL_API_KEY: "gsk-env" });
    expect(groq.modelPreset).toBe("groq");
    expect(groq.model).toEqual({ baseUrl: "https://api.groq.com/openai/v1", apiKey: "gsk-env", model: "llama-3.3-70b-versatile" });
  });

  it("never sends the saved key to another base URL", () => {
    const moved = { ...env, CLIPY_MODEL_BASE_URL: "http://elsewhere:9000/v1" };
    expect(errorOf(() => loadConfig(moved)).message).toMatch(/OpenAI needs an API key/);
    expect(loadConfig({ ...moved, CLIPY_MODEL_API_KEY: "sk-env" }).model).toEqual({
      baseUrl: "http://elsewhere:9000/v1",
      apiKey: "sk-env",
      model: "gpt-file",
    });
    // The same URL as the preset keeps the saved key.
    expect(loadConfig({ ...env, CLIPY_MODEL_BASE_URL: "https://api.openai.com/v1/" }).model?.apiKey).toBe("sk-file");
  });

  it("switches to a local provider with no key", () => {
    const config = loadConfig({ ...env, CLIPY_MODEL_PROVIDER: "ollama", CLIPY_MODEL: "llama3.2" });
    expect(config.model).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "llama3.2" });
  });

  it("switches transcription and drops the saved key", () => {
    expect(errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE: "assemblyai" })).message).toMatch(
      /assemblyai needs an API key.*CLIPY_TRANSCRIBE_API_KEY/,
    );
    expect(errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE: "revai" })).message).toMatch(
      /revai needs an API key.*CLIPY_TRANSCRIBE_API_KEY/,
    );
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE: "revai", CLIPY_TRANSCRIBE_API_KEY: "rev-key", CLIPY_TRANSCRIBE_MODEL: "machine" }).transcription).toEqual({
      kind: "revai",
      apiKey: "rev-key",
      model: "machine",
    });
    expect(errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE: "speechmatics" })).message).toMatch(
      /speechmatics needs an API key.*CLIPY_TRANSCRIBE_API_KEY/,
    );
    expect(
      loadConfig({ ...env, CLIPY_TRANSCRIBE: "speechmatics", CLIPY_TRANSCRIBE_API_KEY: "sm-key", CLIPY_TRANSCRIBE_MODEL: "enhanced" }).transcription,
    ).toEqual({ kind: "speechmatics", apiKey: "sm-key", model: "enhanced" });
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE: "local" }).transcription).toEqual({ kind: "local", model: "english-fast" });
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE: "none" }).transcription).toEqual({ kind: "none" });
  });

  it("rejects unknown names in env vars", () => {
    expect(errorOf(() => loadConfig({ ...env, CLIPY_MODEL_PROVIDER: "anthropic" })).message).toMatch(
      /CLIPY_MODEL_PROVIDER must be one of openrouter, openai/,
    );
    expect(errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE: "whisper" })).message).toMatch(/CLIPY_TRANSCRIBE must be one of/);
  });

  it("defaults to OpenRouter when only a key is given", () => {
    const config = loadConfig({ CLIPY_LOCAL_CONFIG: join(dir, "absent.json"), CLIPY_MODEL_API_KEY: "sk-or" });
    expect(config.modelPreset).toBe("openrouter");
    expect(config.model?.model).toBe("google/gemini-3.1-flash-lite");
  });
});

describe("transcription presets", () => {
  it("maps OpenAI and Groq to their OpenAI-compatible endpoints", () => {
    const empty = { CLIPY_LOCAL_CONFIG: join(dir, "absent.json") };
    expect(loadConfig({ ...empty, CLIPY_TRANSCRIBE: "openai", CLIPY_TRANSCRIBE_API_KEY: "sk" }).transcription).toEqual({
      kind: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk",
      model: "whisper-1",
    });
    expect(loadConfig({ ...empty, CLIPY_TRANSCRIBE: "groq", CLIPY_TRANSCRIBE_API_KEY: "gsk" }).transcription).toEqual({
      kind: "openai-compatible",
      baseUrl: "https://api.groq.com/openai/v1",
      apiKey: "gsk",
      model: "whisper-large-v3-turbo",
    });
  });

  it("takes a custom OpenAI-compatible server, which may need no key", () => {
    saveConfig({ transcription: { kind: "openai-compatible", baseUrl: "http://127.0.0.1:8000/v1", model: "large-v3" } }, env);
    expect(loadConfig(env).transcription).toEqual({
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "",
      model: "large-v3",
    });
  });

  it("drops the saved transcription key when the base URL moves", () => {
    saveConfig({ transcription: { kind: "openai", apiKey: "sk-file" } }, env);
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE_BASE_URL: "https://api.openai.com/v1" }).transcription).toMatchObject({
      apiKey: "sk-file",
      model: "whisper-1",
    });
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE_BASE_URL: "http://127.0.0.1:8000/v1", CLIPY_TRANSCRIBE_MODEL: "large-v3" }).transcription).toEqual({
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "",
      model: "large-v3",
    });
  });

  it("refuses CLIPY_TRANSCRIBE_BASE_URL with a keyed provider, without showing the key", () => {
    for (const kind of ["deepgram", "assemblyai", "elevenlabs", "gemini"]) {
      const error = errorOf(() =>
        loadConfig({
          ...env,
          CLIPY_TRANSCRIBE: kind,
          CLIPY_TRANSCRIBE_API_KEY: "sk-secret-123",
          CLIPY_TRANSCRIBE_MODEL: "some-model",
          CLIPY_TRANSCRIBE_BASE_URL: "http://127.0.0.1:8000/v1",
        }),
      );
      expect(error.message, kind).toContain("CLIPY_TRANSCRIBE_BASE_URL");
      expect(error.message, kind).toContain(kind);
      expect(error.message, kind).not.toContain("sk-secret-123");
      expect(error.stack ?? "", kind).not.toContain("sk-secret-123");
    }
  });

  it("picks the multilingual local model", () => {
    saveConfig({ transcription: { kind: "local", model: "multilingual" } }, env);
    expect(loadConfig(env).transcription).toEqual({ kind: "local", model: "multilingual" });
    expect(errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE_MODEL: "huge" })).message).toMatch(/english-fast, multilingual/);
  });

  it("accepts revai in config.json", () => {
    saveConfig({ transcription: { kind: "revai", apiKey: "rev-file-key" } }, env);
    expect(loadConfig(env).transcription).toEqual({ kind: "revai", apiKey: "rev-file-key" });
  });

  it("accepts speechmatics in config.json", () => {
    saveConfig({ transcription: { kind: "speechmatics", apiKey: "sm-file-key", model: "standard" } }, env);
    expect(loadConfig(env).transcription).toEqual({ kind: "speechmatics", apiKey: "sm-file-key", model: "standard" });
  });

  it("refuses a transcription key or hosted model without CLIPY_TRANSCRIBE", () => {
    const missing = { CLIPY_LOCAL_CONFIG: join(dir, "absent.json") };
    const secret = "sk-transcribe-secret-123";

    // No config file (defaults to local)
    const missingFileKeyErr = errorOf(() => loadConfig({ ...missing, CLIPY_TRANSCRIBE_API_KEY: secret }));
    expect(missingFileKeyErr.message).toContain("CLIPY_TRANSCRIBE");
    expect(missingFileKeyErr.message).toContain("CLIPY_TRANSCRIBE_API_KEY");
    expect(missingFileKeyErr.message).not.toContain(secret);

    const missingFileModelErr = errorOf(() => loadConfig({ ...missing, CLIPY_TRANSCRIBE_MODEL: "whisper-1" }));
    expect(missingFileModelErr.message).toContain("CLIPY_TRANSCRIBE");
    expect(missingFileModelErr.message).toMatch(/english-fast, multilingual/);

    // Saved local
    saveConfig({ transcription: { kind: "local" } }, env);
    const savedLocalKeyErr = errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE_API_KEY: secret }));
    expect(savedLocalKeyErr.message).toContain("CLIPY_TRANSCRIBE");
    expect(savedLocalKeyErr.message).not.toContain(secret);

    const savedLocalModelErr = errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE_MODEL: "whisper-1" }));
    expect(savedLocalModelErr.message).toContain("CLIPY_TRANSCRIBE");

    // Saved none
    saveConfig({ transcription: { kind: "none" } }, env);
    const savedNoneKeyErr = errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE_API_KEY: secret }));
    expect(savedNoneKeyErr.message).toContain("CLIPY_TRANSCRIBE");
    expect(savedNoneKeyErr.message).toContain("CLIPY_TRANSCRIBE_API_KEY");
    expect(savedNoneKeyErr.message).not.toContain(secret);

    const savedNoneModelErr = errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE_MODEL: "whisper-1" }));
    expect(savedNoneModelErr.message).toContain("CLIPY_TRANSCRIBE");
    expect(savedNoneModelErr.message).toContain("CLIPY_TRANSCRIBE_MODEL");

    const savedNoneLocalModelErr = errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE_MODEL: "english-fast" }));
    expect(savedNoneLocalModelErr.message).toContain("CLIPY_TRANSCRIBE");

    // Explicit CLIPY_TRANSCRIBE=local with an API key
    const explicitLocalKeyErr = errorOf(() => loadConfig({ ...missing, CLIPY_TRANSCRIBE: "local", CLIPY_TRANSCRIBE_API_KEY: secret }));
    expect(explicitLocalKeyErr.message).toContain("CLIPY_TRANSCRIBE");
    expect(explicitLocalKeyErr.message).toContain("CLIPY_TRANSCRIBE_API_KEY");
    expect(explicitLocalKeyErr.message).not.toContain(secret);
    expect(explicitLocalKeyErr.stack ?? "").not.toContain(secret);

    // Valid local model via env var still works with no file
    expect(loadConfig({ ...missing, CLIPY_TRANSCRIBE_MODEL: "multilingual" }).transcription).toEqual({
      kind: "local",
      model: "multilingual",
    });

    // Blank env vars are still treated as unset
    expect(loadConfig({ ...missing, CLIPY_TRANSCRIBE_API_KEY: "   " }).transcription).toEqual({
      kind: "local",
      model: "english-fast",
    });

    // Explicit CLIPY_TRANSCRIBE=none stays an intentional opt-out
    expect(
      loadConfig({
        ...missing,
        CLIPY_TRANSCRIBE: "none",
        CLIPY_TRANSCRIBE_API_KEY: secret,
        CLIPY_TRANSCRIBE_MODEL: "whisper-1",
      }).transcription,
    ).toEqual({ kind: "none" });
  });
});

describe("explainConfig", () => {
  it("reports defaults, disabled providers and implicit providers", () => {
    expect(explainConfig(env)).toEqual({
      model: { preset: "default", baseUrl: null, model: null, apiKey: null },
      transcription: { kind: "default", baseUrl: null, model: "default", apiKey: null },
      notes: [],
    });

    saveConfig({ model: null, transcription: { kind: "none" } }, env);
    expect(explainConfig({ ...env, CLIPY_TRANSCRIBE_API_KEY: "unused", CLIPY_TRANSCRIBE_MODEL: "unused" })).toEqual({
      model: { preset: "file", baseUrl: null, model: null, apiKey: null },
      transcription: { kind: "file", baseUrl: null, model: null, apiKey: null },
      notes: [],
    });
    expect(explainConfig({ ...env, CLIPY_MODEL_API_KEY: "key" }).model).toEqual({
      preset: "default", baseUrl: "default", model: "default", apiKey: "env:CLIPY_MODEL_API_KEY",
    });
    expect(explainConfig({ ...env, CLIPY_MODEL_BASE_URL: "http://localhost/v1", CLIPY_MODEL: "local" }).model).toEqual({
      preset: "env:CLIPY_MODEL_BASE_URL", baseUrl: "env:CLIPY_MODEL_BASE_URL", model: "env:CLIPY_MODEL", apiKey: null,
    });
  });

  it("ignores blank env vars and returns only sources, including for saved credentials", () => {
    const savedKey = "fixture-model-file-secret";
    const speechKey = "fixture-speech-file-secret";
    saveConfig({
      model: { preset: "openai", baseUrl: `https://example.com/v1?key=${savedKey}`, apiKey: savedKey, model: "saved-model" },
      transcription: { kind: "deepgram", apiKey: speechKey, model: "nova-3" },
    }, env);
    const explanation = explainConfig({ ...env, CLIPY_MODEL: " ", CLIPY_MODEL_API_KEY: "", CLIPY_TRANSCRIBE: " " });
    expect(explanation).toEqual({
      model: { preset: "file", baseUrl: "file", model: "file", apiKey: "file" },
      transcription: { kind: "file", baseUrl: null, model: "file", apiKey: "file" },
      notes: [],
    });
    expect(JSON.stringify(explanation)).not.toContain(savedKey);
    expect(JSON.stringify(explanation)).not.toContain(speechKey);
  });

  it("explains discarded settings on provider switches, even before a new key is set", () => {
    saveConfig({
      model: { preset: "openai", apiKey: "fixture-model-file-secret", model: "saved-model" },
      transcription: { kind: "deepgram", apiKey: "fixture-speech-file-secret", model: "nova-3" },
    }, env);
    const switched = { ...env, CLIPY_MODEL_PROVIDER: "groq", CLIPY_TRANSCRIBE: "groq" };
    expect(explainConfig(switched)).toEqual({
      model: { preset: "env:CLIPY_MODEL_PROVIDER", baseUrl: "default", model: "default", apiKey: null },
      transcription: { kind: "env:CLIPY_TRANSCRIBE", baseUrl: "default", model: "default", apiKey: null },
      notes: [
        "saved model key not used: CLIPY_MODEL_PROVIDER switched provider",
        "saved model name not used: CLIPY_MODEL_PROVIDER switched provider",
        "saved transcription key not used: CLIPY_TRANSCRIBE switched provider",
        "saved transcription model not used: CLIPY_TRANSCRIBE switched provider",
      ],
    });
    expect(() => loadConfig(switched)).toThrow(ConfigError);
    const modelKey = "fixture-model-env-secret";
    const speechKey = "fixture-speech-env-secret";
    const withKeys = explainConfig({ ...switched, CLIPY_MODEL_API_KEY: modelKey, CLIPY_TRANSCRIBE_API_KEY: speechKey });
    expect(withKeys.model.apiKey).toBe("env:CLIPY_MODEL_API_KEY");
    expect(withKeys.transcription.apiKey).toBe("env:CLIPY_TRANSCRIBE_API_KEY");
    expect(JSON.stringify(withKeys)).not.toContain(modelKey);
    expect(JSON.stringify(withKeys)).not.toContain(speechKey);
  });

  it("keeps saved keys for the same endpoint and explains their removal for a different one", () => {
    saveConfig({
      model: { preset: "openai", apiKey: "saved-key", model: "gpt-file" },
      transcription: { kind: "openai", apiKey: "saved-speech-key", model: "whisper-file" },
    }, env);
    const sameUrl = "https://api.openai.com/v1/";
    const same = explainConfig({ ...env, CLIPY_MODEL_PROVIDER: "openai", CLIPY_MODEL_BASE_URL: sameUrl, CLIPY_TRANSCRIBE_BASE_URL: sameUrl });
    expect(same).toEqual({
      model: { preset: "env:CLIPY_MODEL_PROVIDER", baseUrl: "env:CLIPY_MODEL_BASE_URL", model: "file", apiKey: "file" },
      transcription: { kind: "file", baseUrl: "env:CLIPY_TRANSCRIBE_BASE_URL", model: "file", apiKey: "file" },
      notes: [],
    });
    const otherUrl = "http://localhost:8000/v1";
    const moved = explainConfig({ ...env, CLIPY_MODEL_BASE_URL: otherUrl, CLIPY_TRANSCRIBE_BASE_URL: otherUrl });
    expect(moved).toEqual({
      model: { preset: "file", baseUrl: "env:CLIPY_MODEL_BASE_URL", model: "file", apiKey: null },
      transcription: { kind: "env:CLIPY_TRANSCRIBE_BASE_URL", baseUrl: "env:CLIPY_TRANSCRIBE_BASE_URL", model: "file", apiKey: null },
      notes: [
        "saved model key not used: CLIPY_MODEL_BASE_URL changed the endpoint",
        "saved transcription key not used: CLIPY_TRANSCRIBE_BASE_URL changed the endpoint",
      ],
    });
  });

  it("reports a default transcription model only when the selected endpoint supplies it", () => {
    saveConfig({ transcription: { kind: "openai", apiKey: "saved-speech-key" } }, env);
    expect(explainConfig({ ...env, CLIPY_TRANSCRIBE_BASE_URL: "https://api.openai.com/v1/" }).transcription.model).toBe("default");
    const moved = { ...env, CLIPY_TRANSCRIBE_BASE_URL: "http://localhost/v1" };
    expect(explainConfig(moved).transcription.model).toBeNull();
    expect(explainConfig({ ...moved, CLIPY_TRANSCRIBE_MODEL: "whisper" }).transcription.model).toBe("env:CLIPY_TRANSCRIBE_MODEL");
  });
});

describe("saveConfig", () => {
  it.skipIf(process.platform === "win32")("writes the file with mode 0600", () => {
    saveConfig({ model: { preset: "openrouter", apiKey: "sk-or" } }, env);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    saveConfig({ transcription: { kind: "none" } }, env);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("replaces only the fields it is given and keeps unknown keys", () => {
    writeConfig({ model: { preset: "openrouter", apiKey: "sk-or" }, futureSetting: { a: 1 } });
    saveConfig({ transcription: { kind: "none" } }, env);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      version: 1,
      model: { preset: "openrouter", apiKey: "sk-or" },
      transcription: { kind: "none" },
      futureSetting: { a: 1 },
    });
    saveConfig({ model: null }, env);
    expect(loadConfig(env).model).toBeNull();
  });

  it("refuses an invalid patch without touching the file", () => {
    saveConfig({ model: { preset: "openrouter", apiKey: "sk-or" } }, env);
    const before = readFileSync(file, "utf8");
    const error = errorOf(() => saveConfig({ model: { preset: "nope" as ModelPreset } }, env));
    expect(error.message).toMatch(/"model.preset"/);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("a malformed file", () => {
  it("names the file and position for bad JSON, without quoting it", () => {
    writeConfig('{\n  "model": { "preset": "openai", "apiKey": "sk-secret-123" ,, }\n}');
    const error = errorOf(() => loadConfig(env));
    expect(error.message).toContain(file);
    expect(error.message).toMatch(/not valid JSON at line 2, column \d+/);
    expect(error.message).not.toContain("sk-secret-123");
    expect(error.stack ?? "").not.toContain("sk-secret-123");
  });

  it("names the bad field", () => {
    writeConfig({ model: { preset: "anthropic", apiKey: "sk-secret-123" } });
    const error = errorOf(() => loadConfig(env));
    expect(error.message).toContain(file);
    expect(error.message).toMatch(/"model.preset"/);
    expect(error.message).not.toContain("sk-secret-123");
  });

  it("names a typo inside a section", () => {
    writeConfig({ model: { preset: "openai", apikey: "sk-secret-123" } });
    expect(errorOf(() => loadConfig(env)).message).toMatch(/"model".*apikey/);
  });

  it("names a bad transcription kind", () => {
    writeConfig({ transcription: { kind: "whisper" } });
    expect(errorOf(() => loadConfig(env)).message).toMatch(/"transcription.kind": must be one of none, local/);
  });

  it("says the file must hold an object", () => {
    writeConfig("[1, 2]");
    expect(errorOf(() => loadConfig(env)).message).toMatch(/must contain a JSON object/);
  });

  it("is not overwritten by saveConfig", () => {
    writeConfig("{ broken");
    expect(errorOf(() => saveConfig({ transcription: { kind: "none" } }, env)).message).toMatch(/not valid JSON/);
    expect(readFileSync(file, "utf8")).toBe("{ broken");
  });
});

describe("UTF-8 BOM config files", () => {
  it("loads a config file with a leading UTF-8 BOM", () => {
    writeConfig('\uFEFF{"transcription":{"kind":"none"}}');

    expect(loadConfig(env).transcription).toEqual({
      kind: "none",
    });
  });

  it("updates a BOM-prefixed config and preserves existing settings", () => {
    writeConfig(
      '\uFEFF{"transcription":{"kind":"none"},"futureSetting":{"a":1}}',
    );

    saveConfig(
      { transcription: { kind: "local", model: "multilingual" } },
      env,
    );

    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      version: 1,
      transcription: {
        kind: "local",
        model: "multilingual",
      },
      futureSetting: { a: 1 },
    });
  });

  it("reports the correct position for malformed JSON after a BOM", () => {
    writeConfig('\uFEFF{"version": 1,}');

    const error = errorOf(() => loadConfig(env));

    expect(error.message).toContain(file);
    expect(error.message).toContain(
      "not valid JSON at line 1, column 15",
    );
  });
});
