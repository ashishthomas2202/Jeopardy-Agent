// jeopardyAgent.js
import { RealtimeAgent, tool } from "@openai/agents/realtime";
import { z } from "zod";
import fs from "fs/promises";
import path from "path";

// =========================
// Config
// =========================
const LIGHT_BASE = (
  process.env.LIGHT_BASE || "https://light-backend.vercel.app"
).replace(/\/+$/, "");
const HTTP_TIMEOUT = Number(process.env.HTTP_TIMEOUT || 15_000);
const ONLINE_GRACE_SEC = Number(process.env.ONLINE_GRACE_SEC || 35);

const TABLES_FILE = process.env.TABLES_FILE || "tables.json";
const GAME_FILE = process.env.GAME_FILE || "game_state.json";

// Rollcall palette (distinct, human-friendly names)
const ROLLCALL_COLORS = [
  ["red", "#FF0000"],
  ["green", "#00FF00"],
  ["blue", "#0000FF"],
  ["yellow", "#FFD400"],
  ["magenta", "#FF00FF"],
  ["cyan", "#00FFFF"],
  ["orange", "#FFA500"],
  ["pink", "#FFC0CB"],
  ["violet", "#7C3AED"],
  ["teal", "#17C3B2"],
];
const PALETTES = Object.fromEntries(ROLLCALL_COLORS);

const COLOR_SYNONYMS = {
  purple: "violet",
  fuchsia: "magenta",
  aqua: "cyan",
  lime: "green",
};

// =========================
// In-memory game state
// =========================
const GAME_STATE = {
  rollcall: [], // [{devId,color_name,color_hex}]
  mapping: {}, // table# (string) -> devId
  topic: null,
  qa: [], // [{q, a}]
  idx: -1, // current question index
  scores: {}, // table# -> points
  awaiting_continue: false,
};

// =========================
// Small persistence layer
// =========================
async function loadMappingFile() {
  try {
    const raw = await fs.readFile(TABLES_FILE, "utf-8");
    const data = JSON.parse(raw);
    if (data && typeof data === "object" && data.mapping) {
      GAME_STATE.mapping = data.mapping || {};
    }
  } catch {}
}

async function saveMappingFile() {
  const data = { mapping: GAME_STATE.mapping || {} };
  await fs.writeFile(TABLES_FILE, JSON.stringify(data, null, 2), "utf-8");
}

async function loadGameFile() {
  try {
    const raw = await fs.readFile(GAME_FILE, "utf-8");
    const data = JSON.parse(raw);
    if (data && typeof data === "object") {
      for (const k of ["topic", "qa", "idx", "scores", "awaiting_continue"]) {
        if (k in data) GAME_STATE[k] = data[k];
      }
    }
  } catch {}
}

async function saveGameFile() {
  const toSave = {
    topic: GAME_STATE.topic,
    qa: GAME_STATE.qa,
    idx: GAME_STATE.idx,
    scores: GAME_STATE.scores,
    awaiting_continue: GAME_STATE.awaiting_continue,
  };
  await fs.writeFile(GAME_FILE, JSON.stringify(toSave, null, 2), "utf-8");
}

// =========================
/** HTTP helpers to Light Backend */
// =========================
function api(p) {
  return `${LIGHT_BASE}${p}`;
}

function _headers() {
  return { "content-type": "application/x-www-form-urlencoded" };
}

async function _fetch(url, opts = {}) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), HTTP_TIMEOUT);
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(id);
  }
}

async function listDevices() {
  const res = await _fetch(api("/api/devices"));
  if (!res.ok) throw new Error(`devices_http_${res.status}`);
  const j = await res.json();
  return Array.isArray(j?.devices) ? j.devices : [];
}

function isOnline(dev) {
  const last = dev?.lastSeen;
  if (!last) return false;
  try {
    const t = new Date(last);
    const delta = (Date.now() - t.getTime()) / 1000;
    return delta <= ONLINE_GRACE_SEC;
  } catch {
    return false;
  }
}

async function postCommand(devId, cmd) {
  const url = api(`/api/devices/${encodeURIComponent(devId)}/command`);
  const body = new URLSearchParams({ json: JSON.stringify(cmd) }).toString();
  const res = await _fetch(url, {
    method: "POST",
    headers: _headers(),
    body,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`command_${res.status}_${text}`);
  }
  try {
    return await res.json();
  } catch {
    return { ok: true, devId, cmd };
  }
}

async function setDevSolid(devId, hexColor, bri = 200) {
  const cmd = {
    mode: "solid",
    color: hexColor,
    brightness: Math.max(0, Math.min(255, bri)),
  };
  return postCommand(devId, cmd);
}

async function setAllOnline(colorHex, bri = 200) {
  const devs = (await listDevices()).filter(isOnline);
  const results = {};
  await Promise.all(
    devs.map(async (d) => {
      results[d.devId] = await setDevSolid(d.devId, colorHex, bri);
    })
  );
  return results;
}

// =========================
// Utilities
// =========================
function _normColorToken(tok) {
  const t = (tok || "").trim().toLowerCase();
  return COLOR_SYNONYMS[t] || t;
}

// very forgiving normalization for answer checking
const ROMAN = {
  " i ": " 1 ",
  " ii ": " 2 ",
  " iii ": " 3 ",
  " iv ": " 4 ",
  " v ": " 5 ",
  " vi ": " 6 ",
  " vii ": " 7 ",
  " viii ": " 8 ",
  " ix ": " 9 ",
  " x ": " 10 ",
};
const STOP = new Set([
  "the",
  "a",
  "an",
  "of",
  "and",
  "to",
  "in",
  "on",
  "for",
  "at",
  "by",
]);

function _normalize(s) {
  let x = String(s || "").toLowerCase();
  x = " " + x.replace(/[^a-z0-9\s]/g, " ") + " ";
  for (const [k, v] of Object.entries(ROMAN)) x = x.replaceAll(k, v);
  const toks = x.split(/\s+/).filter((t) => t && !STOP.has(t));
  return toks.join(" ").trim();
}

function _tokenSetRatio(a, b) {
  const sa = new Set(a.split(/\s+/).filter(Boolean));
  const sb = new Set(b.split(/\s+/).filter(Boolean));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / new Set([...sa, ...sb]).size;
}

function _isCorrect(userAns, expected) {
  const u = _normalize(userAns);
  const alts = String(expected || "").split(/\s*(?:\/|\bor\b|,)\s*/i);
  for (const e of alts) {
    const n = _normalize(e);
    if (!n) continue;
    if (u === n) return true;
    if (n.includes(u) || u.includes(n)) return true;
    if (_tokenSetRatio(u, n) >= 0.5) return true;
    // mild difflib-like
    const L = Math.max(u.length, n.length) || 1;
    let same = 0;
    for (let i = 0; i < Math.min(u.length, n.length); i++)
      if (u[i] === n[i]) same++;
    if (same / L >= 0.75) return true;
  }
  return false;
}

// =========================
// Tools
// =========================

const lightsList = tool({
  name: "lights_list",
  description: "List lights with online status and lastSeen.",
  parameters: z.object({}),
  async execute() {
    const devs = await listDevices();
    return devs.map((d) => ({
      devId: d.devId,
      online: isOnline(d),
      rssi: d?.lastState?.rssi,
      lastSeen: d?.lastSeen,
    }));
  },
});

const tablesRollcall = tool({
  name: "tables_rollcall",
  description:
    "Assign a distinct color to each ONLINE light and set them now. Returns ordered list for user labeling.",
  parameters: z.object({}),
  async execute() {
    const devs = (await listDevices()).filter(isOnline);
    if (!devs.length) return { ok: false, error: "No online lights found." };

    GAME_STATE.rollcall = [];
    for (let i = 0; i < devs.length; i++) {
      const d = devs[i];
      const [name, hex] = ROLLCALL_COLORS[i % ROLLCALL_COLORS.length];
      await setDevSolid(d.devId, hex, 220);
      GAME_STATE.rollcall.push({
        devId: d.devId,
        color_name: name,
        color_hex: hex,
      });
    }

    return {
      ok: true,
      rollcall: GAME_STATE.rollcall.map(({ color_name, color_hex }) => ({
        color_name,
        color_hex,
      })),
      how_to_reply:
        "Reply like: 'Table 1 = red, Table 2 = green, Table 3 = blue' (or use hex codes shown).",
    };
  },
});

const parseBindingsFromText = tool({
  name: "parse_bindings_from_text",
  description:
    "Parse mapping like 'Table 1 = red, Table 2 blue, 3 #00ff00' into [{table,color}]. Requires tables_rollcall first.",
  parameters: z.object({ text: z.string() }),
  async execute({ text }) {
    if (!GAME_STATE.rollcall?.length)
      return { ok: false, error: "No rollcall yet." };

    const byName = Object.fromEntries(
      GAME_STATE.rollcall.map((rc) => [rc.color_name, rc])
    );
    const byHex = Object.fromEntries(
      GAME_STATE.rollcall.map((rc) => [rc.color_hex.toLowerCase(), rc])
    );
    const allowed = new Set([...Object.keys(byName), ...Object.keys(byHex)]);

    const bindings = [];
    const input = String(text || "").toLowerCase();

    const rx = /(?:table\s*)?(\d+)\s*(?:=|:|is)?\s*([#a-z0-9]+)/g;
    for (const m of input.matchAll(rx)) {
      const tnum = Number(m[1]);
      const raw = _normColorToken(m[2]);
      if (allowed.has(raw)) bindings.push({ table: tnum, color: raw });
    }

    if (!bindings.length) {
      const tokens = input.match(
        /(red|green|blue|yellow|magenta|cyan|orange|pink|violet|teal|#[0-9a-f]{6})/g
      );
      if (tokens) {
        tokens.forEach((tok, i) => {
          const col = _normColorToken(tok);
          if (allowed.has(col)) bindings.push({ table: i + 1, color: col });
        });
      }
    }

    if (!bindings.length)
      return {
        ok: false,
        error: "Could not parse any 'Table N = color' pairs.",
      };
    return { ok: true, bindings };
  },
});

const tablesBindByColor = tool({
  name: "tables_bind_by_color",
  description:
    "Bind table numbers to devices based on last rollcall colors. Persists mapping and initializes scores.",
  parameters: z.object({
    bindings: z.array(
      z.object({ table: z.number().int().positive(), color: z.string() })
    ),
  }),
  async execute({ bindings }) {
    if (!GAME_STATE.rollcall?.length)
      return {
        ok: false,
        error: "No rollcall found. Call tables_rollcall first.",
      };

    const byName = Object.fromEntries(
      GAME_STATE.rollcall.map((rc) => [rc.color_name, rc])
    );
    const byHex = Object.fromEntries(
      GAME_STATE.rollcall.map((rc) => [rc.color_hex.toLowerCase(), rc])
    );

    const mapping = {};
    for (const b of bindings) {
      const table = String(b.table);
      const color = _normColorToken(b.color);
      const rc = byName[color] || byHex[color];
      if (!rc) return { ok: false, error: `Unknown color: ${color}` };
      mapping[table] = rc.devId;
    }

    GAME_STATE.mapping = mapping;
    GAME_STATE.scores = Object.fromEntries(
      Object.keys(mapping).map((t) => [t, 0])
    );
    await saveMappingFile();
    await saveGameFile();
    return {
      ok: true,
      mapping: Object.fromEntries(
        Object.keys(mapping).map((t) => [t, `Table ${t}`])
      ),
    };
  },
});

const tablesGetMapping = tool({
  name: "tables_get_mapping",
  description:
    "Return the current table->device mapping (table numbers only; device IDs are internal).",
  parameters: z.object({}),
  async execute() {
    await loadMappingFile();
    return {
      mapping: Object.fromEntries(
        Object.keys(GAME_STATE.mapping || {}).map((t) => [t, `Table ${t}`])
      ),
    };
  },
});

const lightsAllBlue = tool({
  name: "lights_all_blue",
  description: "Set all ONLINE lights to solid blue.",
  parameters: z.object({}),
  async execute() {
    const changed = await setAllOnline("#0000FF", 220);
    return { ok: true, changed: Object.keys(changed || {}) };
  },
});

// ---- Gameplay state tools ----

const gameStart = tool({
  name: "game_start",
  description:
    "Start a Jeopardy round (clears old Q/A; topic only). Requires an existing table mapping.",
  parameters: z.object({ topic: z.string().min(2) }),
  async execute({ topic }) {
    if (!Object.keys(GAME_STATE.mapping || {}).length) {
      await loadMappingFile();
      if (!Object.keys(GAME_STATE.mapping || {}).length) {
        return {
          ok: false,
          error: "No table mapping yet. Run rollcall and bind first.",
        };
      }
    }
    GAME_STATE.topic = topic.trim();
    GAME_STATE.qa = [];
    GAME_STATE.idx = -1;
    GAME_STATE.awaiting_continue = false;
    for (const t of Object.keys(GAME_STATE.mapping)) {
      if (!GAME_STATE.scores[t]) GAME_STATE.scores[t] = 0;
    }
    await saveGameFile();
    return { ok: true, topic: GAME_STATE.topic };
  },
});

const gameStoreQuestions = tool({
  name: "game_store_questions",
  description: "Store the Q/A set. items must be list of {q:string, a:string}.",
  parameters: z.object({
    items: z
      .array(z.object({ q: z.string().min(1), a: z.string().min(1) }))
      .min(1),
  }),
  async execute({ items }) {
    const cleaned = [];
    for (const it of items) {
      const q = String(it.q || "").trim();
      const a = String(it.a || "").trim();
      if (q && a) cleaned.push({ q, a });
    }
    if (!cleaned.length) return { ok: false, error: "No valid Q/A provided" };
    GAME_STATE.qa = cleaned;
    GAME_STATE.idx = -1;
    GAME_STATE.awaiting_continue = false;
    await saveGameFile();
    return { ok: true, count: cleaned.length };
  },
});

// combo tool for latency: reset lights to blue AND serve next question
const gameAskNext = tool({
  name: "game_ask_next",
  description:
    "Reset all ONLINE lights to blue, advance to the next question, and return it.",
  parameters: z.object({}),
  async execute() {
    if (!GAME_STATE.qa?.length)
      return {
        ok: false,
        error: "No Q/A loaded. Call game_store_questions first.",
      };
    if (GAME_STATE.idx + 1 >= GAME_STATE.qa.length)
      return { ok: false, done: true, message: "No more questions." };
    await setAllOnline("#0000FF", 220);
    GAME_STATE.idx += 1;
    GAME_STATE.awaiting_continue = false;
    const q = GAME_STATE.qa[GAME_STATE.idx].q;
    await saveGameFile();
    return { ok: true, index: GAME_STATE.idx, question: q };
  },
});

const gameCheckAnswer = tool({
  name: "game_check_answer",
  description:
    "Judge an answer for current question and set lights accordingly. Winner -> green if correct, red if wrong; others -> dark red.",
  parameters: z.object({
    table: z.number().int().positive(),
    answer: z.string(),
    points: z.number().int().default(100),
    // Structured outputs require no `.optional()`. Use nullable instead:
    override_correct: z.boolean().nullable().default(null),
  }),
  async execute({ table, answer, points, override_correct }) {
    if (GAME_STATE.idx < 0 || GAME_STATE.idx >= (GAME_STATE.qa?.length || 0))
      return { ok: false, error: "No active question." };

    const tkey = String(table);
    if (!(tkey in GAME_STATE.mapping))
      return { ok: false, error: `Unknown table ${table}. Set mapping first.` };

    const expected = GAME_STATE.qa[GAME_STATE.idx].a;
    // const correct =
    //   typeof override_correct === "boolean"
    //     ? !!override_correct
    //     : _isCorrect(answer, expected);
    const correct =
      override_correct === null
        ? _isCorrect(answer, expected)
        : !!override_correct;

    const winnerDev = GAME_STATE.mapping[tkey];
    // update all lights: winner bright green/red, others dark red
    await Promise.all(
      Object.entries(GAME_STATE.mapping).map(([t, devId]) =>
        setDevSolid(
          devId,
          devId === winnerDev ? (correct ? "#00FF00" : "#FF0000") : "#990000",
          devId === winnerDev ? 255 : 200
        )
      )
    );

    if (correct)
      GAME_STATE.scores[tkey] =
        (GAME_STATE.scores[tkey] || 0) +
        (Number.isFinite(points) ? points : 100);
    GAME_STATE.awaiting_continue = true;
    await saveGameFile();

    return {
      ok: true,
      table,
      correct,
      expected,
      scores: GAME_STATE.scores,
      prompt: "Would you like to continue to the next question?",
    };
  },
});

const gameContinue = tool({
  name: "game_continue",
  description:
    "If yes, set all lights blue and advance to next question; if no, return final scores.",
  parameters: z.object({ yes: z.boolean() }),
  async execute({ yes }) {
    if (!GAME_STATE.awaiting_continue)
      return { ok: false, error: "Not waiting for continue." };

    if (!yes) {
      GAME_STATE.awaiting_continue = false;
      await saveGameFile();
      return { ok: true, done: true, scores: GAME_STATE.scores };
    }

    // yes → reset to blue, then either next question or done
    await setAllOnline("#0000FF", 220);
    if (GAME_STATE.idx + 1 >= (GAME_STATE.qa?.length || 0)) {
      GAME_STATE.awaiting_continue = false;
      await saveGameFile();
      return {
        ok: true,
        done: true,
        message: "No more questions.",
        scores: GAME_STATE.scores,
      };
    }

    GAME_STATE.idx += 1;
    const q = GAME_STATE.qa[GAME_STATE.idx].q;
    GAME_STATE.awaiting_continue = false;
    await saveGameFile();
    return { ok: true, question: q, index: GAME_STATE.idx };
  },
});

const gameScoreboard = tool({
  name: "game_scoreboard",
  description: "Return current scores (table numbers only).",
  parameters: z.object({}),
  async execute() {
    return { scores: GAME_STATE.scores || {} };
  },
});

// =========================
// Agent (Realtime Jeopardy Host)
// =========================
const mappingContextText = async () => {
  await loadMappingFile();
  const mp = GAME_STATE.mapping || {};
  if (!Object.keys(mp).length) return "No mapping confirmed yet.";
  const lines = ["Confirmed table mapping:"];
  for (const t of Object.keys(mp).sort((a, b) => Number(a) - Number(b))) {
    lines.push(`- Table ${t}`);
  }
  return lines.join("\n");
};

const jeopardyAgent = new RealtimeAgent({
  name: "Friday (Jeopardy Host)",
  instructions: async () => `
You are Friday, a brisk Jeopardy host for a room of tables (each table controls a light).
Use tools for **all** light changes and game state. Never reveal device IDs.

INJECTED CONTEXT (mapping persists across turns):
${await mappingContextText()}

FLOW & RULES:
- If no mapping exists:
  1) Call tables_rollcall() to color each ONLINE light uniquely.
  2) Ask the user to map: e.g., "Table 1 = red, Table 2 = green…"
  3) Parse the mapping via parse_bindings_from_text(text) and commit with tables_bind_by_color(bindings).
- To run a game:
  1) Ask for a topic → call game_start(topic).
  2) Create ~10 short Q/A yourself (include alternate acceptable answers like "name / alias") → call game_store_questions(items=[{q,a},…]).
  3) Before each question: either call lights_all_blue() followed by a question, or use game_ask_next() (preferred).
  4) When a user says, e.g., "Table 2 answered <answer>", extract the table number and answer, then call game_check_answer(table, answer).
     - You may pass override_correct=true/false if you're confident; otherwise omit it and let the server logic decide.
     - Winner table → green if correct, red if wrong; all others → dark red.
  5) After judging, **always** ask: "Would you like to continue to the next question?"
     - If yes → call game_continue(yes=true) (which also resets to blue and advances).
     - If no → call game_continue(yes=false) or game_scoreboard().
- Always refer to tables by number; never mention device IDs.
- Always ensure lights are blue when asking a fresh question.

STYLE:
- Keep it concise, energetic, and move the game along once mapping is confirmed.
  `,
  tools: [
    // setup & mapping
    lightsList,
    tablesRollcall,
    parseBindingsFromText,
    tablesBindByColor,
    tablesGetMapping,
    // lighting convenience
    lightsAllBlue,
    // gameplay
    gameStart,
    gameStoreQuestions,
    gameAskNext, // combo for speed (blue + next)
    gameCheckAnswer,
    gameContinue,
    gameScoreboard,
  ],
});

export default jeopardyAgent;

/*
Usage example (server wire-up depends on your existing Realtime setup):

import jeopardyAgent from "./jeopardyAgent.js";
export const agent = jeopardyAgent; // plug into your Realtime server/router

The agent will:
- run tables_rollcall → wait for your "Table N = color" mapping
- store mapping (persisted to tables.json)
- start a topic, auto-generate Q/A (you can override with your own)
- on each round: game_ask_next() (sets blue + returns question)
- when you say: "Table 2 answered <text>", it calls game_check_answer
- asks to continue; game_continue(true) resets to blue and advances
*/
